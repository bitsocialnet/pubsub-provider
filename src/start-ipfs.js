require('dotenv').config({quiet: true})
const config = require('./config')
const envHttpRouterUrls = process.env.HTTP_ROUTER_URLS ? process.env.HTTP_ROUTER_URLS.split(',').map(url => url.trim()) : []
const Debug = require('debug')
const debugIpfs = require('debug')(`${config.debugNamespace}:ipfs`)
const {execSync, spawn} = require('child_process')
const path = require('path')
const ipfsBinaryPath = path.join(__dirname, '..', 'bin', 'ipfs')
const ipfsDataPath = config.ipfsDataPath
const env = {IPFS_PATH: ipfsDataPath}
const fs = require('fs-extra')
const https = require('https')
const ProgressBar = require('progress')
const decompress = require('@xhmikosr/decompress').default
const ipfsGatewayUseSubdomains = process.env.IPFS_GATEWAY_USE_SUBDOMAINS === 'true' || process.argv.includes('--ipfs-gateway-use-subdomains')
const tcpPortUsed = require('tcp-port-used')
const metrics = require('./prometheus')
// for tests only: no bootstrap peers and no routing, so the node talks only to peers it is told to connect to
const isolatedNetwork = process.env.PUBSUB_PROVIDER_ISOLATED_NETWORK === 'true'

const architecture = require('os').arch()
let ipfsClientArchitecture
if (architecture === 'ia32') {
  ipfsClientArchitecture = '386'
} else if (architecture === 'x64') {
  ipfsClientArchitecture = 'amd64'
} else if (architecture === 'arm64') {
  ipfsClientArchitecture = 'arm64'
} else if (architecture === 'arm') {
  ipfsClientArchitecture = 'arm'
} else {
  throw Error(`ipfs doesn't support architecture '${architecture}'`)
}
const ipfsClientVersion = '0.34.1'
const ipfsClientFileName = `kubo_v${ipfsClientVersion}_linux-${ipfsClientArchitecture}.tar.gz`
const kuboDownloadBaseUrls = [
  'https://dist.ipfs.tech/kubo',
  'https://dist.ipfs.io/kubo',
  'https://github.com/ipfs/kubo/releases/download'
]
const configuredKuboDownloadUrls = (process.env.PUBSUB_PROVIDER_KUBO_DOWNLOAD_URLS || '').split(',').map(url => url.trim()).filter(Boolean)
const ipfsClientLinuxUrls = (configuredKuboDownloadUrls.length ? configuredKuboDownloadUrls : kuboDownloadBaseUrls)
  .map(getKuboDownloadUrl)
const kuboDownloadAttempts = parsePositiveInteger(process.env.PUBSUB_PROVIDER_KUBO_DOWNLOAD_ATTEMPTS, 5)
const kuboDownloadTimeoutMs = parsePositiveInteger(process.env.PUBSUB_PROVIDER_KUBO_DOWNLOAD_TIMEOUT_MS, 10 * 60 * 1000)
const ipfsApiPort = config.ipfsApiPort
const ipfsGatewayPort = config.ipfsGatewayPort
const swarmAddresses = [
  `/ip4/0.0.0.0/tcp/${config.ipfsSwarmPort}`,
  `/ip6/::/tcp/${config.ipfsSwarmPort}`,
  `/ip4/0.0.0.0/udp/${config.ipfsSwarmPort}/webrtc-direct`,
  `/ip4/0.0.0.0/udp/${config.ipfsSwarmPort}/quic-v1`,
  `/ip4/0.0.0.0/udp/${config.ipfsSwarmPort}/quic-v1/webtransport`,
  `/ip6/::/udp/${config.ipfsSwarmPort}/webrtc-direct`,
  `/ip6/::/udp/${config.ipfsSwarmPort}/quic-v1`,
  `/ip6/::/udp/${config.ipfsSwarmPort}/quic-v1/webtransport`
]

// list of http routers to use
const httpRouterUrls = [
  'https://routing.lol',
  'https://peers.pleb.bot',
  'https://peers.plebpubsub.xyz',
  'https://peers.forumindex.com',
  ...envHttpRouterUrls,
]

;(async () => {
  // download or upgrade
  if (!fs.pathExistsSync(ipfsBinaryPath)) {
    console.log('downloading ipfs... might take a few minutes')
    await downloadIpfs()
  } else {
    console.log(`using Kubo binary at ${ipfsBinaryPath}`)
  }
  const versionMessage = execSync(`${ipfsBinaryPath} version`, {env, encoding: 'utf-8'}).trim()
  if (!versionMessage.includes(ipfsClientVersion)) {
    console.log(`${versionMessage}, downloading version ${ipfsClientVersion}... might take a few minutes`)
    fs.removeSync(ipfsBinaryPath)
    fs.removeSync(ipfsDataPath)
    await downloadIpfs()
  }

  await initIpfs()

  const startIpfsAutoRestart = async () => {
    let pendingStart = false
    const start = async () => {
      if (pendingStart) {
        return
      }
      pendingStart = true
      try {
        const started = await tcpPortUsed.check(ipfsApiPort, config.ipfsApiUrl.hostname)
        if (!started) {
          await startIpfs()
        }
      } catch (e) {
        console.log('failed starting ipfs', e)
      }
      pendingStart = false
    }

    // retry starting ipfs every 1 second,
    // in case it was started by another client that shut down and shut down ipfs with it
    start()
    setInterval(() => {
      start()
    }, 1000)
  }
  startIpfsAutoRestart()
})().catch((e) => {
  console.error('failed to start bundled Kubo', e)
  process.exit(1)
})

function getKuboDownloadUrl(urlOrBaseUrl) {
  if (urlOrBaseUrl.includes(ipfsClientFileName)) {
    return urlOrBaseUrl
  }
  return `${urlOrBaseUrl.replace(/\/$/, '')}/v${ipfsClientVersion}/${ipfsClientFileName}`
}

function parsePositiveInteger(value, defaultValue) {
  const parsed = Number.parseInt(value, 10)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : defaultValue
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function initIpfs() {
  // init ipfs binary
  try {
    execSync(`${ipfsBinaryPath} init`, {env, stdio: 'inherit'})
  }
  catch (e) {}

  // custom ipfs settings
  try {
    // turn off local discovery because sometimes causes hosting provider to terminate service
    execSync(`${ipfsBinaryPath} config profile apply server`, {env, stdio: 'inherit'})

    // config gateway
    let PublicGateways = {
      localhost: {Paths: ['/ipfs', '/ipns'], UseSubdomains: ipfsGatewayUseSubdomains}
    }
    execSync(`${ipfsBinaryPath} config Addresses.API /ip4/${config.ipfsApiMultiaddrHost}/tcp/${ipfsApiPort}`, {env, stdio: 'inherit'})
    execSync(`${ipfsBinaryPath} config Addresses.Gateway /ip4/${config.ipfsGatewayMultiaddrHost}/tcp/${ipfsGatewayPort}`, {env, stdio: 'inherit'})
    execSync(`${ipfsBinaryPath} config --json Addresses.Swarm '${JSON.stringify(swarmAddresses)}'`, {env, stdio: 'inherit'})
    execSync(`${ipfsBinaryPath} config  --json Gateway.PublicGateways '${JSON.stringify(PublicGateways)}'`, {env, stdio: 'inherit'})

    // needed for ipns if-none-match
    execSync(`${ipfsBinaryPath} config  --json Gateway.HTTPHeaders.Access-Control-Allow-Headers '["If-None-Match"]'`, {env, stdio: 'inherit'})

    // create http routers config
    const httpRoutersConfig = {
      HttpRoutersParallel: {Type: 'parallel', Parameters: {Routers: []}},
      HttpRouterNotSupported: {Type: 'http', Parameters: {Endpoint: 'http://kubonotsupported'}}
    }
    for (const [i, httpRouterUrl] of httpRouterUrls.entries()) {
      const RouterName = `HttpRouter${i+1}`
      httpRoutersConfig[RouterName] = {Type: 'http', Parameters: {
        Endpoint: httpRouterUrl,
        // MaxProvideBatchSize: 1000, // default 100
        // MaxProvideConcurrency: 1 // default GOMAXPROCS
      }}
      httpRoutersConfig.HttpRoutersParallel.Parameters.Routers[i] = {
        RouterName: RouterName,
        IgnoreErrors : true, // If any of the routers fails, the output will be an error by default. To avoid any error at the output, you must ignore all router errors.
        Timeout: '10s'
      }
    }

    const httpRoutersMethodsConfig = {
      'find-providers': {RouterName: 'HttpRoutersParallel'},
      provide: {RouterName: 'HttpRoutersParallel'},
      // not supported by the configured HTTP routers
      'find-peers': {RouterName: 'HttpRouterNotSupported'},
      'get-ipns': {RouterName: 'HttpRouterNotSupported'},
      'put-ipns': {RouterName: 'HttpRouterNotSupported'}
    }
    execSync(`${ipfsBinaryPath} config Routing.Type custom`, {env, stdio: 'inherit'})
    execSync(`${ipfsBinaryPath} config  --json Routing.Routers '${JSON.stringify(httpRoutersConfig)}'`, {env, stdio: 'inherit'})
    execSync(`${ipfsBinaryPath} config  --json Routing.Methods '${JSON.stringify(httpRoutersMethodsConfig)}'`, {env, stdio: 'inherit'})

    if (isolatedNetwork) {
      console.log('PUBSUB_PROVIDER_ISOLATED_NETWORK=true: removing bootstrap peers, routing and the private address filters')
      execSync(`${ipfsBinaryPath} bootstrap rm --all`, {env, stdio: 'inherit'})
      execSync(`${ipfsBinaryPath} config Routing.Type none`, {env, stdio: 'inherit'})
      // the server profile filters private addresses, which are the only ones on a test network
      execSync(`${ipfsBinaryPath} config --json Swarm.AddrFilters null`, {env, stdio: 'inherit'})
    }

    execSync(`${ipfsBinaryPath} config show`, {env, stdio: 'inherit'})
    execSync(`${ipfsBinaryPath} id`, {env, stdio: 'inherit'})
  }
  catch (e) {
    console.log(e)
  }
}

const startIpfs = () => new Promise((resolve, reject) => {
  // started without a shell, so that ipfsProcess is Kubo itself: its pid is Kubo's and 'exit' means Kubo exited
  const ipfsProcess = spawn(ipfsBinaryPath, ['daemon', '--migrate', '--enable-pubsub-experiment', '--enable-namesys-pubsub'], {
    env: {...process.env, IPFS_PATH: ipfsDataPath}
  })
  console.log(`ipfs daemon process started with pid ${ipfsProcess.pid}`)
  let lastError
  ipfsProcess.stderr.on('data', (data) => {
    lastError = data.toString()
    console.error(data.toString())
  })
  ipfsProcess.stdin.on('data', debugIpfs)
  ipfsProcess.stdout.on('data', (data) => {
    data = data.toString()
    debugIpfs(data)
    if (data.includes('Daemon is ready')) {
      resolve()
    }
  })
  ipfsProcess.on('error', console.error)
  let exited = false
  let forceKillTimer
  ipfsProcess.on('exit', () => {
    exited = true
    clearTimeout(forceKillTimer)
    process.off('exit', tryKill)
    metrics.kuboExitsTotal.inc()
    // the next start makes its own healthchecks: without this every restart added a pair, which also killed stale pids
    clearInterval(gatewayHealthcheck)
    clearInterval(rpcHealthcheck)
    console.error(`ipfs process with pid ${ipfsProcess.pid} exited`)
    reject(Error(lastError))
  })
  // SIGTERM lets Kubo shut down cleanly. A Kubo that hangs instead gets SIGKILL 30 s later: its healthchecks stop when
  // it exits, so nothing else would kill it again, and the port it holds would keep a new one from starting
  function tryKill() {
    if (exited) return
    ipfsProcess.kill('SIGTERM')
    if (!forceKillTimer) {
      forceKillTimer = setTimeout(() => {
        if (exited) return
        console.log(`ipfs process with pid ${ipfsProcess.pid} still running 30s after SIGTERM, sending SIGKILL`)
        ipfsProcess.kill('SIGKILL')
      }, 30 * 1000)
    }
  }
  process.on('exit', tryKill)

  // healthcheck on gateway, sometimes stops working and needs restart, dont know why
  const gatewayHealthcheck = setInterval(async () => {
    let res
    try {
      res = await fetch(`${config.ipfsGatewayOrigin}/ipfs/abc`).then(res => res.text())
    }
    catch (e) {}
    if (!res?.match('invalid cid')) {
      console.log(`ipfs gateway healthcheck failed, response '${res}', killing ipfs...`)
      metrics.kuboHealthcheckFailuresTotal.inc({check: 'gateway'})
      metrics.kuboHealthcheckKillsTotal.inc({check: 'gateway'})
      tryKill()
    }
  }, 1000 * 60)

  // healthcheck on kubo rpc, sometimes stops working and needs restart, dont know why
  const rpcHealthcheck = setInterval(async () => {
    let res
    try {
      res = await fetch(`${config.ipfsApiBaseUrl}/config/show`, {method: 'POST'}).then(res => res.json())
    }
    catch (e) {}
    if (!res?.Identity) {
      console.log(`kubo rpc healthcheck failed, response '${JSON.stringify(res)}', killing ipfs...`)
      metrics.kuboHealthcheckFailuresTotal.inc({check: 'rpc'})
      metrics.kuboHealthcheckKillsTotal.inc({check: 'rpc'})
      tryKill()
    }
  }, 1000 * 60)
})

async function downloadIpfs() {
  const downloadWithProgress = (url, redirectCount = 0) =>
    new Promise((resolve, reject) => {
      const split = url.split('/')
      const fileName = split[split.length - 1]
      const chunks = []
      const req = https.request(url, {
        headers: {
          'User-Agent': `bitsocial-pubsub-provider/${require('../package.json').version}`
        }
      })
      req.on('response', (res) => {
        // handle redirects
        if (res.statusCode >= 300 && res.statusCode < 400) {
          if (!res.headers.location) {
            reject(Error(`download redirected without a location header from ${url}`))
            return
          }
          if (redirectCount >= 5) {
            reject(Error(`too many redirects while downloading ${url}`))
            return
          }
          res.resume()
          const redirectUrl = new URL(res.headers.location, url).toString()
          resolve(downloadWithProgress(redirectUrl, redirectCount + 1))
          return
        }

        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume()
          reject(Error(`download failed with HTTP ${res.statusCode} from ${url}`))
          return
        }

        const len = parseInt(res.headers['content-length'], 10)
        console.log()
        const bar = Number.isFinite(len) && len > 0
          ? new ProgressBar(`  ${fileName} [:bar] :rate/bps :percent :etas`, {
            complete: '=',
            incomplete: ' ',
            width: 20,
            total: len,
          })
          : null
        res.on('data', (chunk) => {
          chunks.push(chunk)
          if (bar) {
            bar.tick(chunk.length)
          }
        })
        res.on('error', reject)
        res.on('end', () => {
          console.log('\n')
          resolve(Buffer.concat(chunks))
        })
      })
      req.on('error', reject)
      req.setTimeout(kuboDownloadTimeoutMs, () => {
        req.destroy(Error(`download timed out after ${kuboDownloadTimeoutMs}ms from ${url}`))
      })
      req.end()
    })

  const downloadFromMirrors = async (urls) => {
    let lastError
    for (let attempt = 1; attempt <= kuboDownloadAttempts; attempt++) {
      for (const url of urls) {
        try {
          console.log(`downloading Kubo from ${url} (attempt ${attempt}/${kuboDownloadAttempts})`)
          return await downloadWithProgress(url)
        } catch (e) {
          lastError = e
          console.error(`failed downloading Kubo from ${url}: ${e.message}`)
        }
      }
      if (attempt < kuboDownloadAttempts) {
        const delayMs = Math.min(30 * 1000, 1000 * 2 ** (attempt - 1))
        console.log(`retrying Kubo download in ${Math.round(delayMs / 1000)}s`)
        await sleep(delayMs)
      }
    }
    throw lastError || Error('failed downloading Kubo')
  }

  // official kubo downloads need to be extracted
  const downloadAndExtract = async (urls, destinationPath) => {
    const destinationFolderPath = path.dirname(destinationPath)
    const binName = path.basename(destinationPath)
    const binPath = destinationPath
    if (fs.pathExistsSync(binPath)) {
      return
    }
    const downloadPath = path.join(destinationFolderPath, ipfsClientFileName)
    const file = await downloadFromMirrors(urls)
    fs.ensureDirSync(destinationFolderPath)
    await fs.writeFile(downloadPath, file)
    await decompress(downloadPath, destinationFolderPath)
    const extractedPath = path.join(destinationFolderPath, 'kubo')
    const extractedBinPath = path.join(extractedPath, binName)
    fs.moveSync(extractedBinPath, binPath)
    fs.removeSync(extractedPath)
    fs.removeSync(downloadPath)
  }

  await downloadAndExtract(ipfsClientLinuxUrls, ipfsBinaryPath)
}

// garbage collect ipfs if disk space is low every 1h
const checkDiskSpace = require('check-disk-space').default
const ipfsGarbageCollect = async () => {
  const root = process.platform === 'win32' ? path.parse(process.cwd()).root : '/'
  const thresholdPercent = 20
  try {
    const {free, size} = await checkDiskSpace(root)
    const percentFree = (free / size) * 100
    if (percentFree < thresholdPercent) {
      console.log('ipfs start garbage collect', {free, size, percentFree})
      execSync(`${ipfsBinaryPath} repo gc`, {env, stdio: 'inherit'})
      console.log('ipfs finished garbage collect')
    }
  } catch (e) {
    console.error('failed ipfs garbage collect', e)
  }
}
setInterval(ipfsGarbageCollect, 60 * 60 * 1000)
