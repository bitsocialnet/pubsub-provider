const {strict: assert} = require('node:assert')
const {on, once} = require('node:events')
const http = require('node:http')
const WebSocket = require('ws')
const {startBsoProvider} = require('../src/bso-provider')
const {startBsoProviderWs} = require('../src/bso-provider-ws')

const registry = '0x85085e9074542F7608D6B54F1151448f0f54b011'
const multicall3 = '0xcA11bde05977b3631167028862bE2a173976CA11'
const oldRegistry = '0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e'

// viem's text(namehash("a.bso"), "bitsocial") and two-call aggregate3 encoding.
const word = n => n.toString(16).padStart(64, '0')
const node = 'a5107af55274ef874f379f5e1665c6f345f2e3997f87e19e1dc87b682753028b'
const text = '59d1d43c' + node + word(64) + word(9) + Buffer.from('bitsocial').toString('hex').padEnd(64, '0')
const tuple = target => target.slice(2).padStart(64, '0') + word(1) + word(96) + word(132) + text.padEnd(320, '0')
const batch = target => '0x82ad56cb' + word(32) + word(2) + word(64) + word(352) + tuple(registry) + tuple(target)
const call = (to, data = '0x' + text) => ({method: 'eth_call', params: [{to, data}, 'latest']})

describe('.bso RPC proxy', () => {
  let upstream, upstreamWs, httpProxy, wsProxy, socket
  const forwarded = []
  const respond = raw => {
    const request = JSON.parse(raw)
    forwarded.push(request)
    return JSON.stringify({jsonrpc: '2.0', result: '0x01', id: request.id})
  }

  before(async () => {
    upstream = http.createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      res.end(respond(body))
    })
    upstreamWs = new WebSocket.Server({server: upstream})
    upstreamWs.on('connection', peer => peer.on('message', raw => peer.send(respond(raw))))
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    const host = '127.0.0.1:' + upstream.address().port
    httpProxy = startBsoProvider('http://' + host, 0)
    wsProxy = startBsoProviderWs('ws://' + host, 0)
    await once(upstreamWs, 'connection')
    socket = new WebSocket('ws://127.0.0.1:' + wsProxy.address().port)
    await once(socket, 'open')
  })

  after(() => {
    socket?.terminate()
    wsProxy?.close()
    httpProxy?.close()
    upstreamWs?.close()
    upstream?.close()
  })

  const transports = {
    http: async body => {
      const res = await fetch('http://127.0.0.1:' + httpProxy.address().port, {method: 'POST', body})
      const json = await res.json()
      assert.equal(res.status, json.error ? 403 : 200)
      return json
    },
    ws: async body => {
      socket.send(body)
      return JSON.parse((await once(socket, 'message'))[0])
    }
  }

  for (const [transport, send] of Object.entries(transports)) {
    it(transport + ' forwards registry and batch reads and restores the caller ID on cache hits', async () => {
      const start = forwarded.length
      const requests = [call(registry), call(multicall3, batch(registry)), {method: 'eth_chainId'}, {method: 'net_version', params: []}]
      for (const request of requests) {
        for (const id of [0, 'again']) {
          const response = await send(JSON.stringify({jsonrpc: '2.0', id, ...request}))
          assert.deepEqual(response, {jsonrpc: '2.0', result: '0x01', id})
        }
      }
      assert.deepEqual(forwarded.slice(start).map(({id, jsonrpc, ...request}) => request), requests)
    })

    it(transport + ' refuses other targets, missing destinations, overrides and malformed batches', async () => {
      const start = forwarded.length
      const forbidden = [
        call(oldRegistry), call(undefined), call(42), call(multicall3),
        call(multicall3, batch(oldRegistry)), call(multicall3, batch(multicall3)),
        call(multicall3, batch(registry).slice(0, -64)),
        call(multicall3, batch(registry).replace(word(352), word(64))),
        call(multicall3, '0x82ad56cb' + word(32) + 'f'.repeat(64)),
        {method: 'eth_call', params: [{to: multicall3, data: batch(registry), input: batch(oldRegistry)}]},
        {method: 'eth_call', params: [...call(registry).params, {}]},
        {method: 'eth_sendTransaction', params: call(registry).params}
      ]
      for (const request of forbidden) {
        const response = await send(JSON.stringify({jsonrpc: '2.0', id: 7, ...request}))
        assert.equal(response.error.code, 429)
        assert.equal(response.id, 7)
      }
      const invalidId = await send(JSON.stringify({id: {}, ...call(registry)}))
      assert.equal(invalidId.error.code, 429)
      assert.equal(invalidId.id, null)
      assert.equal(forwarded.length, start)
    })
  }
})

it('fails all pending registry reads with their original IDs when the upstream disconnects', async () => {
  const upstream = new WebSocket.Server({port: 0, host: '127.0.0.1'})
  await once(upstream, 'listening')
  const proxy = startBsoProviderWs('ws://127.0.0.1:' + upstream.address().port, 0)
  const [peer] = await once(upstream, 'connection')
  const client = new WebSocket('ws://127.0.0.1:' + proxy.address().port)
  try {
    await once(client, 'open')
    let received = 0
    peer.on('message', () => {
      if (++received === 2) peer.terminate()
    })
    const lookup = call(registry)
    lookup.params[1] = 'safe' // use an uncached block tag
    for (const id of [0, 'second']) {
      client.send(JSON.stringify({jsonrpc: '2.0', id, ...lookup}))
    }
    const replies = []
    for await (const [raw] of on(client, 'message', {signal: AbortSignal.timeout(1500)})) {
      const {id, error} = JSON.parse(raw)
      replies.push([id, error.code])
      if (replies.length === 2) break
    }
    assert.equal(received, 2)
    assert.deepEqual(replies, [[0, -32000], ['second', -32000]])
  }
  finally {
    client.terminate()
    proxy.close()
    upstream.close()
  }
})
