const {execFileSync} = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {expect} = require('chai')

it('loads the provider routes together from a cold process without listening on import', () => {
  // A dynamic import of QuickLRU racing its first require fails on Node 24.
  // Loading suites one at a time in one Mocha process can hide the race.
  execFileSync(process.execPath, ['-e', `
    require('./src/sns-provider')
    require('./src/bso-provider')
    require('./src/bso-provider-ws')
    require('./src/ipfs-gateway')
    require('./src/http-routing-provider')
  `], {cwd: path.join(__dirname, '..'), timeout: 5000})
})

describe('bundled Kubo configuration', function () {
  this.timeout(60_000)

  it('disables the DHT sweep for HTTP routing and keeps custom routers without duplicate entries', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-kubo-'))
    try {
      // Only run the setup commands, never the daemon or a public peer.
      execFileSync(process.execPath, ['-e', "require('./src/start-ipfs').initIpfs().catch(error => { console.error(error.message); process.exitCode = 1 })"], {
        cwd: path.join(__dirname, '..'),
        env: {
          ...process.env,
          IPFS_PATH: dir,
          PUBSUB_PROVIDER_ISOLATED_NETWORK: 'false',
          HTTP_ROUTER_URLS: 'https://routerofbitsocial.xyz/, https://custom.invalid'
        },
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout: 55_000
      })
      const config = JSON.parse(fs.readFileSync(path.join(dir, 'config'), 'utf8'))
      expect(config.Routing.Type).to.equal('custom')
      expect(config.Provide?.DHT?.SweepEnabled).to.equal(false)
      const routers = config.Routing.Routers
      const urls = routers.HttpRoutersParallel.Parameters.Routers.map(({RouterName}) => routers[RouterName].Parameters.Endpoint)
      expect(urls).to.include.members(['https://peers.pleb.bot', 'https://routing.lol', 'https://routerofbitsocial.xyz', 'https://custom.invalid'])
      expect(new Set(urls).size).to.equal(urls.length)
      expect(config.Routing.Methods.provide.RouterName).to.equal('HttpRoutersParallel')
    } finally {
      fs.rmSync(dir, {recursive: true, force: true})
    }
  })
})
