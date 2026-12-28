const http = require('http')
const httpProxy = require('http-proxy')
require('dotenv').config({quiet: true})
const Debug = require('debug')
const debug = Debug('pubsub-provider:bso-provider')
const streamify = require('stream-array')
const {isAllowedBsoRequest, forbiddenBsoResponse, encodeBsoRequest} = require('./bso-rpc')

const cacheMaxAge = 1000 * 60 * 5

const port = 29553
const noChainProviderUrlErrorMessage = `env variable 'ETH_PROVIDER_URL' not defined`

const QuickLRU = require('quick-lru').default

// start proxy
const proxy = httpProxy.createProxyServer({})

// rewrite the request
proxy.on('proxyReq', function(proxyReq, req, res, options) {
  // remove headers that could potentially cause an ipfs 403 error
  proxyReq.removeHeader('CF-IPCountry')
  proxyReq.removeHeader('X-Forwarded-For')
  proxyReq.removeHeader('CF-RAY')
  proxyReq.removeHeader('X-Forwarded-Proto')
  proxyReq.removeHeader('CF-Visitor')
  proxyReq.removeHeader('sec-ch-ua')
  proxyReq.removeHeader('sec-ch-ua-mobile')
  proxyReq.removeHeader('user-agent')
  proxyReq.removeHeader('origin')
  proxyReq.removeHeader('sec-fetch-site')
  proxyReq.removeHeader('sec-fetch-mode')
  proxyReq.removeHeader('sec-fetch-dest')
  proxyReq.removeHeader('referer')
  proxyReq.removeHeader('CF-Connecting-IP')
  proxyReq.removeHeader('CDN-Loop')

  // easier caching logic without encoding
  proxyReq.removeHeader('Accept-Encoding')

  // fix bug where path name has extra / added after
  proxyReq.path = options.target.path
})
proxy.on('error', (e, req, res) => {
  console.error(e)
  // if not ended, will hang forever
  res.statusCode = 502
  res.setHeader('Content-Type', 'text/plain')
  res.end(`502 Bad Gateway: ${e.message}`)
})
proxy.on('proxyRes', async (proxyRes, req, res) => {
  // cache response
  if (proxyRes.statusCode === 200) {
    try {
      const chunks = await getBodyChunks(proxyRes)
      const response = JSON.parse(Buffer.concat(chunks).toString())
      if (!response.error) req.responseCache?.set(req.cacheKey, response)
    }
    catch (e) {}
  }
})
proxy.on('upgrade', (req, socket, head) => {
  // proxy.ws(req, socket, head)
  debug('ws upgrade')
})

// start server
const startBsoProvider = (chainProviderUrl = process.env.ETH_PROVIDER_URL, listenPort = port) => {
  const cache = new QuickLRU({maxSize: 10000, maxAge: cacheMaxAge})
  const server = http.createServer()

  // never timeout the keep alive connection
  server.keepAliveTimeout = 0

  server.on('request', async (req, res) => {
    // unrelated endpoints
    if (req.url === '/service-worker.js' || req.url === '/manifest.json' || req.url === '/favicon.ico') {
      res.end()
      return
    }

    if (!chainProviderUrl) {
      debug(req.method, req.url, req.headers, noChainProviderUrlErrorMessage)
      res.statusCode = 500
      res.end(noChainProviderUrlErrorMessage)
      return
    }

    // fix error 'has been blocked by CORS policy'
    res.setHeader('Access-Control-Allow-Origin', '*')

    // fix preflight cors
    if (req.method === 'OPTIONS') {
      debug(req.method, req.url, req.headers)
      res.setHeader('Access-Control-Allow-Methods', 'POST')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
      res.writeHead(204).end()
      return
    }

    let body
    try {
      body = JSON.parse(Buffer.concat(await getBodyChunks(req)).toString())
    }
    catch (e) {
      debug(req.method, req.url, req.headers, 'failed parsing body')
      res.end()
      return
    }

    if (!isAllowedBsoRequest(body)) {
      debug(req.method, req.url, req.headers, body, 'forbidden')
      res.statusCode = 403
      res.end(forbiddenBsoResponse(body?.id))
      return
    }

    // handle cache
    req.responseCache = cache
    req.cacheKey = JSON.stringify([body.method, body.params])
    const cached = cache.get(req.cacheKey)
    debug(req.method, req.url, req.headers, body, `cached: ${!!cached}`)
    if (cached) {
      res.setHeader('Content-Type', 'application/json')
      res.statusCode = 200
      res.end(JSON.stringify({...cached, id: body.id}))
      return
    }
    const payload = Buffer.from(encodeBsoRequest(body))
    req.headers['content-length'] = String(payload.length)
    delete req.headers['transfer-encoding']

    // Revalidate after five minutes so updates to name records become visible.
    res.setHeader('Cache-Control', 'public, max-age=300, must-revalidate')

    proxy.web(req, res, {
      target: chainProviderUrl,
      buffer: streamify([payload]),
      // the proxy changes the host to localhost without changeOrigin
      changeOrigin: true,
    })
  })
  server.on('error', console.error)
  server.listen(listenPort, '127.0.0.1', () => {
    console.log(`.bso proxy server listening on port ${server.address().port}`)
  })
  return server
}

const getBodyChunks = (req) => new Promise((resolve, reject) => {
  let body = ''
  const chunks = []
  req.on('data', (data) => {
    body += data
    chunks.push(data)
    // Too much POST data, kill the connection!
    // 1e6 === 1 * Math.pow(10, 6) === 1 * 1000000 ~~~ 1MB
    if (body.length > 1e6) {
      req.connection.destroy()
      return reject(Error('body too big'))
    }
  })
  req.on('end', () => {
    resolve(chunks)
  })
  setTimeout(resolve, 5000).unref()
})

// use this function in the proxy script
const proxyBsoProvider = (proxy, req, res) => {
  proxy.web(req, res, {target: `http://127.0.0.1:${port}`})
}

module.exports = {proxyBsoProvider, startBsoProvider}
