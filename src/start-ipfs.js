require('dotenv').config({quiet: true})
const config = require('./config')
const envHttpRouterUrls = process.env.HTTP_ROUTER_URLS ? process.env.HTTP_ROUTER_URLS.split(',').map(url => url.trim().replace(/\/+$/, '')).filter(Boolean) : []
const {startIpfsDaemon} = require('./ipfs-daemon')
const {execFileSync} = require('child_process')
const path = require('path')
// pkcprotocol's build of Kubo, installed with npm (KUBO_BINARY overrides it); downloaded on first use if npm did not
const ipfsBinaryPath = require('@pkcprotocol/kubo').path()
const ipfsDataPath = config.ipfsDataPath
const env = {IPFS_PATH: ipfsDataPath}
// runs a Kubo command; the binary path and the arguments are passed as they are, without a shell
const ipfs = (args, options) => execFileSync(ipfsBinaryPath, args, {env, stdio: 'inherit', ...options})
const ipfsGatewayUseSubdomains = process.env.IPFS_GATEWAY_USE_SUBDOMAINS === 'true' || process.argv.includes('--ipfs-gateway-use-subdomains')
const tcpPortUsed = require('tcp-port-used')
const metrics = require('./prometheus')
// for tests only: no bootstrap peers and no routing, so the node talks only to peers it is told to connect to
const isolatedNetwork = process.env.PUBSUB_PROVIDER_ISOLATED_NETWORK === 'true'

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
const httpRouterUrls = [...new Set([
  'https://peers.pleb.bot',
  'https://routing.lol',
  'https://routerofbitsocial.xyz',
  'https://bsotracker.online',
  ...envHttpRouterUrls,
])]

const start = async () => {
  const versionMessage = ipfs(['version'], {stdio: 'pipe', encoding: 'utf-8'}).trim()
  console.log(`using ${versionMessage} at ${ipfsBinaryPath}`)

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
  setInterval(ipfsGarbageCollect, 60 * 60 * 1000)
}

async function initIpfs() {
  // init ipfs binary
  try {
    ipfs(['init'])
  }
  catch (e) {}

  // a repo left by an older Kubo must be migrated before any config command can open it; does nothing on a current repo
  ipfs(['repo', 'migrate'])

  // custom ipfs settings. A failing command stops startup: the daemon must not start with pubsub or routing unset

  // turn off local discovery because sometimes causes hosting provider to terminate service
  ipfs(['config', 'profile', 'apply', 'server'])

  // config gateway
  let PublicGateways = {
    localhost: {Paths: ['/ipfs', '/ipns'], UseSubdomains: ipfsGatewayUseSubdomains}
  }
  ipfs(['config', 'Addresses.API', `/ip4/${config.ipfsApiMultiaddrHost}/tcp/${ipfsApiPort}`])
  ipfs(['config', 'Addresses.Gateway', `/ip4/${config.ipfsGatewayMultiaddrHost}/tcp/${ipfsGatewayPort}`])
  ipfs(['config', '--json', 'Addresses.Swarm', JSON.stringify(swarmAddresses)])
  ipfs(['config', '--json', 'Gateway.PublicGateways', JSON.stringify(PublicGateways)])

  // pubsub, and IPNS over pubsub (the daemon flags for these are deprecated since Kubo 0.40)
  ipfs(['config', '--json', 'Pubsub.Enabled', 'true'])
  ipfs(['config', '--json', 'Ipns.UsePubsub', 'true'])

  // needed for ipns if-none-match
  ipfs(['config', '--json', 'Gateway.HTTPHeaders.Access-Control-Allow-Headers', '["If-None-Match"]'])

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
  // HTTP routers replace the DHT. A default DHT sweep would still try to
  // announce via the inactive DHT, including on an existing Kubo volume.
  ipfs(['config', '--json', 'Provide.DHT.SweepEnabled', 'false'])
  ipfs(['config', 'Routing.Type', 'custom'])
  ipfs(['config', '--json', 'Routing.Routers', JSON.stringify(httpRoutersConfig)])
  ipfs(['config', '--json', 'Routing.Methods', JSON.stringify(httpRoutersMethodsConfig)])

  if (isolatedNetwork) {
    console.log('PUBSUB_PROVIDER_ISOLATED_NETWORK=true: removing bootstrap peers, routing and the private address filters')
    ipfs(['bootstrap', 'rm', '--all'])
    ipfs(['config', 'Routing.Type', 'none'])
    // the server profile filters private addresses, which are the only ones on a test network
    ipfs(['config', '--json', 'Swarm.AddrFilters', 'null'])
  }

  ipfs(['config', 'show'])
  ipfs(['id'])
}

const startIpfs = () => startIpfsDaemon({
  binaryPath: ipfsBinaryPath,
  args: ['daemon', '--migrate'],
  env,
  onExit: () => metrics.kuboExitsTotal.inc(),
  healthChecks: {
    gateway: async () => {
      const response = await fetch(`${config.ipfsGatewayOrigin}/ipfs/abc`, {signal: AbortSignal.timeout(30000)})
      if (!(await response.text()).includes('invalid cid')) return 'Kubo gateway health check failed'
    },
    rpc: async () => {
      const response = await fetch(`${config.ipfsApiBaseUrl}/config/show`, {method: 'POST', signal: AbortSignal.timeout(30000)})
      if (!(await response.json())?.Identity) return 'Kubo RPC health check failed'
    }
  },
  onHealthCheckFailure: (check, killing) => {
    metrics.kuboHealthcheckFailuresTotal.inc({check})
    if (killing) metrics.kuboHealthcheckKillsTotal.inc({check})
  }
})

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
      ipfs(['repo', 'gc'])
      console.log('ipfs finished garbage collect')
    }
  } catch (e) {
    console.error('failed ipfs garbage collect', e)
  }
}

module.exports = {start, initIpfs}
