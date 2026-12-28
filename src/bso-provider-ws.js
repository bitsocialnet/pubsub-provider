require('dotenv').config({quiet: true})
const WebSocket = require('ws')
const net = require('net')
const Debug = require('debug')
const debug = Debug('pubsub-provider:bso-provider-ws')
const {isAllowedBsoRequest, forbiddenBsoResponse, encodeBsoRequest} = require('./bso-rpc')

const cacheMaxAge = 1000 * 60 * 5
const port = 29425
const unavailable = {jsonrpc: '2.0', error: {code: -32000, message: 'Chain provider unavailable'}}

const QuickLRU = require('quick-lru').default

const startBsoProviderWs = (chainProviderUrl = process.env.ETH_PROVIDER_URL_WS, listenPort = port) => {
  const cache = new QuickLRU({maxSize: 10000, maxAge: cacheMaxAge})
  if (!chainProviderUrl) {
    return
  }

  const onChainProviderMessage = {}
  let chainProviderSocket, reconnectTimer
  let closed = false
  const createChainProviderSocket = () => {
    // start chain provider websocket connection
    chainProviderSocket = new WebSocket(chainProviderUrl)
    chainProviderSocket.on('open', () => {
      debug('connected to chain provider websocket')
    })
    chainProviderSocket.on('close', () => {
      // A replacement socket cannot deliver replies for requests sent on this one.
      for (const reply of Object.values(onChainProviderMessage)) reply(unavailable)
      if (closed) return
      debug('disconnected from chain provider websocket, reconnecting in 5s...')
      reconnectTimer = setTimeout(createChainProviderSocket, 5000)
    })
    chainProviderSocket.on('error', (error) => {
      console.error('chain provider websocket error:', error)
    })
    chainProviderSocket.on('message', (message) => {
      message = message.toString()
      let jsonMessage
      try {
        jsonMessage = JSON.parse(message)
      }
      catch (e) {
        debug(`couldn't parse chain provider websocket message: '${message}'`)
        return
      }
      debug('received from chain provider', jsonMessage)

      // proxy message from chain provider to the websocket client
      if (Number.isSafeInteger(jsonMessage?.id) && onChainProviderMessage[jsonMessage.id]) {
        onChainProviderMessage[jsonMessage.id](jsonMessage)
      }
    })
  }
  const chainProviderSocketStates = {
    undefined: 'missing-chain-provider-url',
    0: 'connecting',
    1: 'open',
    2: 'closing',
    3: 'closed'
  }
  const getChainProviderSocketState = () => chainProviderSocketStates[chainProviderSocket?.readyState]

  createChainProviderSocket()

  // start websocket server
  const server = new WebSocket.Server({
    port: listenPort,
    host: '127.0.0.1',
    // The resolver's 100 kB calldata limit can expand to 485 kB with ABI offsets and hex encoding.
    maxPayload: 512 * 1024
  })
  server.on('listening', () => {
    console.log(`.bso websocket proxy server listening on port ${server.address().port}`)
  })
  server.on('close', () => {
    closed = true
    clearTimeout(reconnectTimer)
    chainProviderSocket.terminate()
  })

  let nextJsonRpcId = 0
  server.on('connection', (clientSocket, req) => {
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress

    debug('websocket client connected', ip)
    clientSocket.on('message', (message) => {
      message = message.toString()
      let jsonMessage
      try {
        jsonMessage = JSON.parse(message)
      }
      catch (e) {
        debug(`couldn't parse websocket client message: '${message}'`)
        return
      }

      if (!isAllowedBsoRequest(jsonMessage)) {
        debug('received from websocket client', jsonMessage, 'forbidden')
        clientSocket.send(forbiddenBsoResponse(jsonMessage?.id))
        return
      }

      const cacheKey = JSON.stringify([jsonMessage.method, jsonMessage.params])
      const cached = cache.get(cacheKey)
      debug('received from websocket client', jsonMessage, {cached: !!cached, chainProviderSocketState: getChainProviderSocketState()}, ip)
      if (cached) {
        clientSocket.send(JSON.stringify({...cached, id: jsonMessage.id}))
        return
      }

      if (chainProviderSocket.readyState !== WebSocket.OPEN) {
        clientSocket.send(JSON.stringify({...unavailable, id: jsonMessage.id}))
        return
      }

      const id = nextJsonRpcId++
      const timeout = setTimeout(() => onChainProviderMessage[id](unavailable), 1000 * 60 * 10).unref()
      onChainProviderMessage[id] = (chainProviderMessageJson) => {
        clearTimeout(timeout)
        delete onChainProviderMessage[id]
        // cache successful response
        if (!chainProviderMessageJson.error) {
          cache.set(cacheKey, chainProviderMessageJson)
        }

        // proxy message from chain provider to the websocket client
        if (clientSocket.readyState === WebSocket.OPEN) {
          clientSocket.send(JSON.stringify({...chainProviderMessageJson, id: jsonMessage.id}))
        }
      }
      chainProviderSocket.send(encodeBsoRequest({...jsonMessage, id}))
    })
    clientSocket.on('close', () => {
      debug('websocket client disconnected', ip)
    })
    clientSocket.on('error', (error) => {
      console.error('websocket client error:', error, ip)
    })
  })
  server.getChainProviderSocketState = getChainProviderSocketState
  return server
}

// use this function in the proxy script
const proxyBsoProviderWs = (req, socket, head) => {
  const targetSocket = net.connect(port, '127.0.0.1', () => {
    // write head
    targetSocket.write(
      `GET ${req.url} HTTP/1.1\r\n` +
      Object.entries(req.headers).map(([key, value]) => `${key}: ${value}`).join('\r\n') + '\r\n\r\n'
    )
    // proxy
    socket.pipe(targetSocket).pipe(socket)
  })
  targetSocket.on('error', (err) => {
    console.error('proxy target error:', err)
    socket.destroy()
  })
  socket.on('error', (err) => {
    console.error('proxy client error:', err)
    targetSocket.destroy()
  })
}

module.exports = {proxyBsoProviderWs, startBsoProviderWs}
