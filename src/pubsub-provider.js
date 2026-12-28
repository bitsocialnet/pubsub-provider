const http = require('http')
const https = require('https')
const {URL} = require('url')
const config = require('./config')
const debug = require('debug')(`${config.debugNamespace}:pubsub-provider`)
const metrics = require('./prometheus')
const {withPublishQueue} = require('./publish-queue')

// NOTE: don't use http-proxy module for pubsub because it doesn't trigger kubo.pubsub.subscribe onError

const proxyTarget = new URL(config.ipfsApiOrigin)
const {request: httpRequest} = proxyTarget.protocol === 'https:' ? https : http

// measures a proxied pubsub request without changing how it is proxied
const observePubsubRequest = (req, res) => {
  const isSub = req.url.startsWith('/api/v0/pubsub/sub')
  const route = isSub ? 'sub' : 'pub'
  const stopSubscribeTimer = isSub ? metrics.pubsubSubscribeDurationSeconds.startTimer() : undefined
  let answered = false
  let established = false
  let ended = false

  const answer = (outcome) => {
    if (!isSub || answered) return
    answered = true
    stopSubscribeTimer({outcome})
    if (outcome === 'ok') {
      established = true
      metrics.pubsubSubscriptionsActive.inc()
    }
  }
  const end = (reason) => {
    if (!established || ended) return
    ended = true
    metrics.pubsubSubscriptionsActive.dec()
    metrics.pubsubSubscriptionsEndedTotal.inc({reason})
  }

  res.on('close', () => {
    // the response did not finish: the client went away before Kubo ended the stream
    if (!res.writableFinished) {
      answer('client_gone')
      end('client_closed')
    }
  })

  return {
    onKuboRequest: (proxyReq) => {
      metrics.kuboRequestsOpen.inc({route})
      proxyReq.on('close', () => metrics.kuboRequestsOpen.dec({route}))
      proxyReq.on('error', () => {
        answer('error')
        end('kubo_connection_lost')
      })
    },
    onKuboResponse: (proxyRes) => {
      answer(proxyRes.statusCode >= 200 && proxyRes.statusCode < 300 ? 'ok' : 'refused')
      proxyRes.on('end', () => end(proxyRes.trailers?.['x-stream-error'] ? 'kubo_stream_error' : 'kubo_ended'))
      proxyRes.on('close', () => {
        if (!proxyRes.complete) end('kubo_connection_lost')
      })
    }
  }
}

const forwardPubsubRequest = (req, res) => {
  debug(req.method, req.url, req.rawHeaders)
  const observed = observePubsubRequest(req, res)

  const reqHeaders = {...req.headers}

  // delete proxying related headers
  delete reqHeaders['host']
  delete reqHeaders['connection']

  // remove headers that could potentially cause an ipfs 403 error
  delete reqHeaders['cf-ipcountry']
  delete reqHeaders['cf-ray']
  delete reqHeaders['x-forwarded-proto']
  delete reqHeaders['x-forwarded-for']
  delete reqHeaders['cf-visitor']
  delete reqHeaders['sec-ch-ua']
  delete reqHeaders['sec-ch-ua-mobile']
  delete reqHeaders['user-agent']
  delete reqHeaders['origin']
  delete reqHeaders['sec-fetch-site']
  delete reqHeaders['sec-fetch-mode']
  delete reqHeaders['sec-fetch-dest']
  delete reqHeaders['referer']
  delete reqHeaders['cf-connecting-ip']
  delete reqHeaders['cdn-loop']

  const requestOptions = {
    hostname: proxyTarget.hostname,
    port: proxyTarget.port,
    path: req.url,
    method: req.method,
    headers: reqHeaders
  }
  const proxyReq = httpRequest(requestOptions, (proxyRes) => {
    observed.onKuboResponse(proxyRes)
    proxyRes.on('error', (e) => {
      debug('proxy res error:', e.message)
      respondWithError(502, `Bad Gateway: ${e.message}`)
    })

    // fix error 'has been blocked by CORS policy'
    const resHeaders = {...proxyRes.headers}
    resHeaders['access-control-allow-origin'] = '*'

    res.writeHead(proxyRes.statusCode, resHeaders)
    res.flushHeaders() // send http headers right away, without it kubo.pubsub.subscribe onError not triggered
    proxyRes.pipe(res)
  })
  observed.onKuboRequest(proxyReq)
  proxyReq.on('error', (e) => {
    debug('proxy req error:', e.message)
    respondWithError(500, `Internal Server Error: ${e.message}`)
  })

  // the client left before the response ended: end the request to Kubo too, which ends the subscription in Kubo.
  // Otherwise it stays open, with its connection to Kubo, until Kubo restarts
  res.on('close', () => {
    if (!res.writableFinished) {
      proxyReq.destroy()
    }
  })

  // once the headers are sent, an error can only cut the response short
  function respondWithError(statusCode, message) {
    if (res.destroyed) return
    if (res.headersSent) {
      res.destroy()
      return
    }
    res.writeHead(statusCode)
    res.end(message)
  }
  req.pipe(proxyReq)
}

const proxyPubsubProvider = withPublishQueue(forwardPubsubRequest)

module.exports = {proxyPubsubProvider}
