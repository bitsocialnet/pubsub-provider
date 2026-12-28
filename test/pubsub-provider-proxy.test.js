const http = require('http')
const {expect} = require('chai')

// config reads env at require time, so load the module after the mock kubo rpc is listening
const requireWithEnv = (env, modulePath) => {
  const previousEnv = {}
  for (const name in env) {
    previousEnv[name] = process.env[name]
    process.env[name] = env[name]
  }
  try {
    delete require.cache[require.resolve('../src/config')]
    delete require.cache[require.resolve(modulePath)]
    return require(modulePath)
  }
  finally {
    for (const name in previousEnv) {
      if (previousEnv[name] === undefined) {
        delete process.env[name]
      }
      else {
        process.env[name] = previousEnv[name]
      }
    }
  }
}

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const close = (server) => new Promise((resolve) => {
  server.closeAllConnections()
  server.close(() => resolve())
})
const waitFor = (emitter, event) => new Promise((resolve) => emitter.once(event, resolve))

describe('pubsub provider proxy', () => {
  let kubo, proxy, onKuboRequest

  before(async () => {
    kubo = http.createServer((req, res) => onKuboRequest(req, res))
    await listen(kubo)
    const {proxyPubsubProvider} = requireWithEnv({KUBO_RPC_URL: `http://127.0.0.1:${kubo.address().port}/api/v0`}, '../src/pubsub-provider')
    proxy = http.createServer((req, res) => proxyPubsubProvider(req, res))
    await listen(proxy)
  })

  after(async () => {
    await close(proxy)
    await close(kubo)
  })

  // open a subscription through the proxy and resolve once the first message arrives
  const subscribe = () => new Promise((resolve, reject) => {
    const req = http.request({
      method: 'POST',
      hostname: '127.0.0.1',
      port: proxy.address().port,
      path: '/api/v0/pubsub/sub?arg=test-topic'
    }, (res) => {
      res.on('error', () => {})
      res.once('data', () => resolve({req, res}))
    })
    req.on('error', reject)
    req.end()
  })

  // kubo sends the stream headers and a first message, then keeps the stream open
  const holdSubscription = () => new Promise((resolve) => {
    onKuboRequest = (req, res) => {
      res.writeHead(200, {'content-type': 'application/json', 'x-chunked-output': '1'})
      res.write('{"data":"first"}\n')
      resolve({req, res})
    }
  })

  it('proxies a complete kubo response', async () => {
    onKuboRequest = (req, res) => {
      res.writeHead(200, {'content-type': 'application/json'})
      res.end('{"ok":true}')
    }
    const res = await new Promise((resolve, reject) => {
      const req = http.request({method: 'POST', hostname: '127.0.0.1', port: proxy.address().port, path: '/api/v0/pubsub/pub?arg=test-topic'}, resolve)
      req.on('error', reject)
      req.end()
    })
    let body = ''
    res.on('data', (chunk) => {body += chunk})
    await waitFor(res, 'end')
    expect(res.statusCode).to.equal(200)
    expect(res.headers['access-control-allow-origin']).to.equal('*')
    expect(body).to.equal('{"ok":true}')
  })

  it('streams each post body once through a burst, including chunked uploads', async () => {
    const received = []
    onKuboRequest = (req, res) => {
      const parts = []
      req.on('data', chunk => parts.push(chunk))
      req.on('end', () => {
        received.push(req.url)
        res.end(Buffer.concat(parts))
      })
    }
    const paths = Array.from({length: 24}, (_, i) => '/api/v0/pubsub/pub?arg=topic' + i)
    const results = await Promise.all(paths.map((path, i) => new Promise((resolve, reject) => {
      const body = Buffer.alloc(96 * 1024 + i, i)
      const req = http.request({
        method: 'POST', hostname: '127.0.0.1', port: proxy.address().port, path,
        headers: i % 2 ? {'content-length': body.length} : {}
      }, res => {
        const parts = []
        res.on('data', chunk => parts.push(chunk))
        res.on('error', reject)
        res.on('end', () => resolve([res.statusCode, Buffer.concat(parts).equals(body)]))
      })
      req.on('error', reject)
      req.write(body.subarray(0, 10))
      req.end(body.subarray(10))
    })))
    for (const result of results) expect(result).to.deep.equal([200, true])
    expect(received).to.have.members(paths)
  })

  it('resets the client stream when kubo closes a subscription mid-stream', async () => {
    const kuboStream = holdSubscription()
    const client = await subscribe()
    const {res: kuboRes} = await kuboStream

    // kubo dies: the chunked response never completes
    const clientClosed = waitFor(client.res, 'close')
    kuboRes.socket.destroy()
    await clientClosed
    expect(client.res.complete).to.equal(false)
  })

  it('resets the client stream when kubo resets a subscription connection mid-stream', async () => {
    const kuboStream = holdSubscription()
    const client = await subscribe()
    const {res: kuboRes} = await kuboStream

    const clientClosed = waitFor(client.res, 'close')
    kuboRes.socket.resetAndDestroy()
    await clientClosed
    expect(client.res.complete).to.equal(false)
  })

  it('closes the kubo subscription when the client disconnects', async () => {
    const kuboStream = holdSubscription()
    const client = await subscribe()
    const {res: kuboRes} = await kuboStream

    const kuboClosed = waitFor(kuboRes, 'close')
    client.req.destroy()
    await kuboClosed
    expect(kuboRes.writableFinished).to.equal(false)
  })

  it('closes the kubo request when the client disconnects before kubo responds', async () => {
    const kuboRequest = new Promise((resolve) => {
      onKuboRequest = (req, res) => resolve({req, res})
    })
    const req = http.request({method: 'POST', hostname: '127.0.0.1', port: proxy.address().port, path: '/api/v0/pubsub/sub?arg=test-topic'})
    req.on('error', () => {})
    req.end()
    const {res: kuboRes} = await kuboRequest

    const kuboClosed = waitFor(kuboRes, 'close')
    req.destroy()
    await kuboClosed
  })
})

describe('publishes arriving together', () => {
  const {EventEmitter} = require('node:events')
  const {withPublishQueue} = require('../src/publish-queue')

  function fixture() {
    const sent = []
    const ticks = []
    const requests = new Map()
    let time = 0
    const handle = withPublishQueue(req => sent.push(req.id), {
      now: () => time,
      schedule: (callback, delay) => ticks.push({callback, delay})
    })
    function arrive(id, route = 'pub', method = 'POST') {
      const req = Object.assign(new EventEmitter(), {id, method, url: '/api/v0/pubsub/' + route + '?arg=one'})
      requests.set(id, req)
      const res = new EventEmitter()
      res.writeHead = (status, headers) => { res.status = status; res.headers = headers }
      res.end = () => { res.writableEnded = true }
      handle(req, res)
      return res
    }
    function tick(lateBy = 0) {
      expect(ticks).to.have.length(1)
      const {callback, delay} = ticks.shift()
      time += delay + lateBy
      callback()
    }
    return {sent, ticks, requests, arrive, tick}
  }

  it('starts a small burst immediately and keeps FIFO order after an event loop stall', () => {
    const {sent, ticks, arrive, tick} = fixture()
    for (let i = 0; i < 13; i++) arrive(i)
    expect(sent).to.deep.equal([0, 1, 2, 3])
    expect(ticks[0].delay).to.equal(2)
    tick(220)
    expect(sent).to.deep.equal([0, 1, 2, 3, 4, 5, 6, 7])
    tick()
    expect(sent).to.have.length(12)
    tick()
    arrive(13)
    expect(sent).to.deep.equal(Array.from({length: 14}, (_, i) => i))
    tick()
    expect(ticks).to.have.length(0)
  })

  it('bypasses subscriptions and preflights even when full', () => {
    const {sent, arrive} = fixture()
    for (let i = 0; i < 260; i++) arrive(i)
    arrive('subscription', 'sub')
    arrive('preflight', 'pub', 'OPTIONS')
    expect(sent).to.deep.equal([0, 1, 2, 3, 'subscription', 'preflight'])
  })

  it('rejects overflow explicitly and frees capacity as soon as a queued client leaves', () => {
    const {sent, arrive, tick} = fixture()
    const clients = Array.from({length: 260}, (_, i) => arrive(i))
    const excess = arrive(260)
    expect(excess.status).to.equal(503)
    expect(excess.headers['retry-after']).to.equal('1')
    expect(excess.headers['access-control-allow-origin']).to.equal('*')
    expect(excess.writableEnded).to.equal(true)
    clients[4].emit('close')
    expect(arrive(261).status).to.equal(undefined)
    for (let i = 0; i < 64; i++) tick()
    expect(sent).to.have.length(260)
    expect(sent).not.to.include(4)
    expect(sent).not.to.include(260)
    expect(sent.at(-1)).to.equal(261)
    expect(clients[5].listenerCount('close')).to.equal(0)
  })

  it('releases pending capacity on a request close but keeps a fully received post', () => {
    const {sent, requests, arrive, tick} = fixture()
    for (let i = 0; i < 260; i++) arrive(i)
    const closed = requests.get(4)
    closed.socket = {destroyed: true}
    closed.emit('close')
    const complete = requests.get(5)
    complete.socket = {destroyed: false}
    complete.complete = true
    complete.emit('close')
    expect(arrive(260).status).to.equal(undefined)
    expect(arrive(261).status).to.equal(503)
    tick()
    expect(sent).to.deep.equal([0, 1, 2, 3, 5, 6, 7, 8])
    expect(requests.get(6).listenerCount('close')).to.equal(0)
  })

  it('does not forward a queued pipelined post after its client disconnects', async () => {
    const {connect} = require('node:net')
    const sent = []
    const ticks = []
    const handle = withPublishQueue(req => sent.push(req.url), {
      schedule: callback => ticks.push(callback)
    })
    let last
    const received = new Promise(resolve => { last = resolve })
    const listener = http.createServer((req, res) => {
      handle(req, res)
      if (req.url.endsWith('=4')) last(req)
    })
    await listen(listener)
    const socket = connect(listener.address().port, '127.0.0.1')
    try {
      socket.write(Array.from({length: 5}, (_, i) =>
        'POST /api/v0/pubsub/pub?arg=' + i + ' HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1\r\n\r\nx'
      ).join(''))
      const req = await received
      expect(sent).to.have.length(4)
      const disconnected = waitFor(req.socket, 'close')
      socket.destroy()
      await disconnected
      ticks.shift()()
      expect(sent).to.have.length(4)
    } finally {
      socket.destroy()
      await close(listener)
    }
  })

  it('skips disconnected clients even if the close callback has not run yet', () => {
    const {sent, requests, arrive, tick} = fixture()
    for (let i = 0; i < 4; i++) arrive(i)
    arrive(4).destroyed = true
    arrive(5).socket = {destroyed: true}
    arrive(6)
    requests.get(6).socket = {destroyed: true}
    arrive(7)
    tick()
    expect(sent).to.deep.equal([0, 1, 2, 3, 7])
  })

  it('does not send stale requests after a long pause or keep them queued', () => {
    const {sent, arrive, tick, ticks} = fixture()
    for (let i = 0; i < 4; i++) arrive(i)
    const stale = arrive(4)
    tick(1000)
    expect(stale.status).to.equal(503)
    expect(stale.listenerCount('close')).to.equal(0)
    expect(ticks).to.have.length(0)
    arrive(5)
    expect(sent).to.deep.equal([0, 1, 2, 3, 5])
  })
})
