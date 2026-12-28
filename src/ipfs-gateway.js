const config = require('./config')
const debugGateway = require('debug')(`${config.debugNamespace}:ipfs-gateway`)
const fetch = globalThis.fetch

// cli args
const ipfsGatewayUseSubdomains = process.env.IPFS_GATEWAY_USE_SUBDOMAINS === 'true' || process.argv.includes('--ipfs-gateway-use-subdomains')

const {CID} = require('multiformats/cid')
const QuickLRU = require('quick-lru').default
const maxSize = 32 * 1024 * 1024
const bitsocialErrorMessage = 'this ipfs gateway only serves Bitsocial content'
const ipfsApiUrl = config.ipfsApiBaseUrl
const ipfsGatewayUrl = config.ipfsGatewayOrigin
const redirectOnly = Symbol('gateway redirect')
const mutableRequest = Symbol('mutable request')
// Refresh only on demand. A name is never a blanket validation for its children.
const validatedRoots = new QuickLRU({maxSize: 5000, maxAge: 60_000})

const rewriteIpfsGatewaySubdomainsHost = (proxy) => {
  proxy.on('proxyRes', (proxyRes, req, res) => {
    if (req[mutableRequest]) {
      // The gateway sees an immutable path, but the client requested a name.
      proxyRes.headers['cache-control'] = 'no-cache'
      delete proxyRes.headers.expires
    }
    if (!ipfsGatewayUseSubdomains) return
    proxyRes.headers['access-control-allow-origin'] = '*' // fix error 'has been blocked by CORS policy'
    proxyRes.headers['access-control-allow-headers'] = '*' // if-none-match won't work without it

    if (!req[redirectOnly]) {
      res.writeHead(proxyRes.statusCode, proxyRes.headers)
      proxyRes.pipe(res)
      return
    }

    if (proxyRes.statusCode < 300 || proxyRes.statusCode >= 400 || !proxyRes.headers.location) {
      proxyRes.resume()
      res.writeHead(502).end('Expected a subdomain redirect')
      return
    }

    // wait for body
    let body = ''
    proxyRes.on('data', (chunk) => {body += chunk})
    proxyRes.on('end', () => {
      // rewrite 'localhost' in redirect header
      const location = proxyRes.headers.location
      const rewrittenLocation = location.replace('localhost', req.headers.host).replace('http://', 'https://')
      // rewrite 'localhost' in redirect body
      const rewrittenBody = body.replace(location, rewrittenLocation)

      // proxy headers
      Object.keys(proxyRes.headers).forEach((header) => res.setHeader(header, proxyRes.headers[header]))
      res.setHeader('location', rewrittenLocation)
      res.setHeader('content-length', Buffer.byteLength(rewrittenBody))
      res.statusCode = 301

      // fix error 'CORS preflight did not succeed'
      if (req.method === 'OPTIONS') {
        res.statusCode = 204
      }

      // proxy body
      res.end(rewrittenBody)
    })
  })
}

const proxyIpfsGateway = async (proxy, req, res) => {
  debugGateway(req.method, req.headers.host, req.url, req.rawHeaders)

  // kubo doesn't handle OPTIONS optimally at the moment
  // until fixed, send response ourselves
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': '*',
      'access-control-allow-methods': 'GET, HEAD, OPTIONS',
      'access-control-max-age': '86400', // cache for 24h, browsers don't allow large values
      'content-length': '0',
    })
    res.end()
    return
  }

  // Only serve the same UnixFS representation the content check reads.
  const queryAt = req.url.indexOf('?')
  const query = queryAt < 0 ? '' : req.url.slice(queryAt)
  const pathname = queryAt < 0 ? req.url : req.url.slice(0, queryAt)
  const accept = req.headers.accept || ''
  if (new URLSearchParams(query).has('format') || /application\/(?:vnd\.(?:ipld|ipfs)\.|x-tar)/i.test(accept)) {
    res.writeHead(406, {'access-control-allow-origin': '*'})
    res.end('Only the original Bitsocial JSON representation is available')
    return
  }

  const subdomains = req.headers.host?.split('.') || []
  const isSubdomain = subdomains[1] === 'ipfs' || subdomains[1] === 'ipns'
  const [, protocol, root, ...rest] = pathname.split('/')
  const namespace = isSubdomain ? subdomains[1] : protocol
  const name = isSubdomain ? subdomains[0] : root
  if (!name || !['ipfs', 'ipns'].includes(namespace) || !/^[a-z0-9._-]+$/i.test(name)) {
    res.writeHead(400).end('Invalid gateway path')
    return
  }
  const headers = {host: 'localhost', accept: '*/*'}
  if (ipfsGatewayUseSubdomains && !isSubdomain) {
    // Only the redirect is allowed here. The redirected request is validated below.
    req[redirectOnly] = true
    proxy.web(req, res, {target: ipfsGatewayUrl, headers, selfHandleResponse: true})
    return
  }

  let subPath
  try {
    const encoded = (isSubdomain ? pathname : rest.join('/')).replace(/^\/+|\/+$/g, '')
    subPath = decodeURIComponent(encoded)
    if (subPath.split('/').some(part => part === '.' || part === '..')) throw Error('Invalid segment')
  } catch {
    res.writeHead(400).end('Invalid gateway path')
    return
  }

  const ipnsName = namespace === 'ipns' ? name : undefined
  const cached = ipnsName && !subPath ? validatedRoots.get(ipnsName) : undefined
  let ipfsPath = cached
  if (!ipfsPath) {
    try {
      const rootPath = ipnsName ? await resolveIpnsPath(ipnsName) : name
      ipfsPath = subPath ? `${rootPath}/${subPath}` : rootPath
      // Ask for one extra byte. A complete valid JSON prefix must not make
      // a larger object eligible for delivery.
      const fetched = await fetchTextWithTimeout(
        `${ipfsApiUrl}/cat?arg=${encodeURIComponent(ipfsPath)}&length=${maxSize + 1}`,
        {method: 'POST'}, maxSize
      )
      if (fetched.status < 200 || fetched.status >= 300) {
        res.writeHead(fetched.status >= 400 ? fetched.status : 502).end(bitsocialErrorMessage)
        return
      }
      let json
      try { json = JSON.parse(fetched.text) } catch {}
      if (!isBitsocialJson(json)) {
        res.writeHead(403).end(bitsocialErrorMessage)
        return
      }
      if (ipnsName && !subPath) validatedRoots.set(ipnsName, ipfsPath)
    } catch (error) {
      debugGateway('Kubo content check failed', error.message)
      const status = error.code === 'TOO_LARGE' ? 413 : error.name === 'AbortError' ? 504 : 502
      res.writeHead(status).end()
      return
    }
  }

  // Pin an IPNS lookup to the verified immutable path. Resolving the name
  // again in the gateway could serve a newer, unchecked record.
  if (ipnsName) req[mutableRequest] = true
  const [cid, ...parts] = ipfsPath.split('/')
  const suffix = parts.map(encodeURIComponent).join('/')
  if (isSubdomain) {
    let hostCid
    try { hostCid = CID.parse(cid).toV1().toString() } catch {
      res.writeHead(502).end('Invalid IPFS target')
      return
    }
    headers.host = `${hostCid}.ipfs.localhost`
    req.url = '/' + suffix + query
  } else {
    req.url = '/ipfs/' + cid + (suffix ? '/' + suffix : '') + query
  }
  proxy.web(req, res, {target: ipfsGatewayUrl, headers, selfHandleResponse: ipfsGatewayUseSubdomains})
}

// Check the whole resolved target, including any path embedded in the IPNS record.
const resolveIpnsPath = async name => {
  const {status, text} = await fetchTextWithTimeout(
    `${ipfsApiUrl}/name/resolve?arg=${encodeURIComponent(name)}&nocache=true`,
    {method: 'POST'}, 1024 * 1024
  )
  if (status !== 200) throw Error('IPNS resolution failed')
  const path = JSON.parse(text).Path
  if (typeof path !== 'string' || !/^\/ipfs\/[a-z0-9]+(?:\/|$)/i.test(path) ||
      path.split('/').some(part => part === '.' || part === '..')) throw Error('Invalid IPNS target')
  return path.slice('/ipfs/'.length).replace(/\/+$/, '')
}

const isBitsocialJson = json => json?.signature || json?.comments || typeof json?.allPostCount === 'number'

let maxTime = 180_000
// Bound the response even if a Kubo endpoint disregards the requested length.
// The deadline covers the body too, including a stalled later block.
const fetchTextWithTimeout = async (url, options, maxBytes) => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), maxTime)
  try {
    const response = await fetch(url, {signal: controller.signal, ...options})
    const chunks = []
    let size = 0
    for await (const chunk of response.body || []) {
      size += chunk.length
      if (size > maxBytes) throw Object.assign(Error('Record exceeds the byte limit'), {code: 'TOO_LARGE'})
      chunks.push(chunk)
    }
    return {status: response.status, text: Buffer.concat(chunks, size).toString('utf8')}
  } finally {
    clearTimeout(timer)
  }
}

module.exports = {
  proxyIpfsGateway,
  rewriteIpfsGatewaySubdomainsHost,
  _private: {
    setFetchTimeoutForTests: (ms) => {
      maxTime = ms
    }
  }
}
