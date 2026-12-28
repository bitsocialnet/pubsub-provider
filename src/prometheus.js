const prefix = 'bitsocial_pubsub_provider_'

const promClient = require('prom-client')
promClient.collectDefaultMetrics({prefix})

const up = new promClient.Gauge({
  name: `${prefix}up`,
  help: '1 = up, 0 = not up',
  registers: [promClient.register]
})
up.set(1)

const labelNames = ['status_code', 'method', 'path']
const httpRequestDurationSeconds = new promClient.Histogram({
  name: `${prefix}http_request_duration_seconds`,
  help: 'duration histogram of http responses labeled with: ' + labelNames.join(', '),
  labelNames,
  buckets: [0.003, 0.03, 0.1, 0.3, 1.5, 10],
  registers: [promClient.register]
})

// pubsub subscriptions proxied to Kubo
const pubsubSubscriptionsActive = new promClient.Gauge({
  name: `${prefix}pubsub_subscriptions_active`,
  help: 'pubsub subscriptions whose client is connected and whose Kubo stream is open',
  registers: [promClient.register]
})
const pubsubSubscribeDurationSeconds = new promClient.Histogram({
  name: `${prefix}pubsub_subscribe_duration_seconds`,
  help: 'time from a client pubsub/sub request to the answer of Kubo, labeled with outcome: ok, refused (Kubo answered with an error status), error (no answer from Kubo), client_gone (the client left first)',
  labelNames: ['outcome'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [promClient.register]
})
const pubsubSubscriptionsEndedTotal = new promClient.Counter({
  name: `${prefix}pubsub_subscriptions_ended_total`,
  help: 'established pubsub subscriptions that ended, labeled with reason: client_closed, kubo_ended, kubo_stream_error (X-Stream-Error trailer), kubo_connection_lost',
  labelNames: ['reason'],
  registers: [promClient.register]
})
const kuboRequestsOpen = new promClient.Gauge({
  name: `${prefix}kubo_requests_open`,
  help: 'pubsub requests from the proxy to Kubo whose connection is still open, labeled with route: sub, pub. More sub requests than active subscriptions means subscriptions are kept open in Kubo for clients that left',
  labelNames: ['route'],
  registers: [promClient.register]
})

// Kubo process
const kuboHealthcheckFailuresTotal = new promClient.Counter({
  name: `${prefix}kubo_healthcheck_failures_total`,
  help: 'failed Kubo healthchecks, labeled with check: rpc, gateway',
  labelNames: ['check'],
  registers: [promClient.register]
})
const kuboHealthcheckKillsTotal = new promClient.Counter({
  name: `${prefix}kubo_healthcheck_kills_total`,
  help: 'times a failed healthcheck killed Kubo, labeled with check: rpc, gateway',
  labelNames: ['check'],
  registers: [promClient.register]
})
const kuboExitsTotal = new promClient.Counter({
  name: `${prefix}kubo_exits_total`,
  help: 'times the Kubo daemon process exited, for any reason. Every exit ends every pubsub subscription',
  registers: [promClient.register]
})

const observeMetrics = (req, res) => {
  const labels = {}
  const timer = httpRequestDurationSeconds.startTimer(labels)
  res.on('finish', () => {
    labels.status_code = res.statusCode ?? 499
    labels.method = req.method
    // remove dynamic params from path label
    labels.path = '/other'
    if (req.url === '/') {
      labels.path = '/'
    } else if (req.url.startsWith('/ipns/')) {
      labels.path = '/ipns'
    } else if (req.url.startsWith('/ipfs/')) {
      labels.path = '/ipfs'
    } else if (req.url.startsWith('/api/v0/pubsub/sub')) {
      labels.path = '/api/v0/pubsub/sub'
    } else if (req.url.startsWith('/api/v0/pubsub/pub')) {
      labels.path = '/api/v0/pubsub/pub'
    } else if (req.url.startsWith('/routing/v1/providers')) {
      labels.path = '/routing/v1/providers'
    }
    timer()
  })
}

const serverMetrics = (server) => {
  server.on('request', (req, res) => {
    observeMetrics(req, res)
  })
}

const sendMetrics = async (req, res) => {
  try {
    const metricsResponse = await promClient.register.metrics()
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8'
    })
    res.write(metricsResponse)    
  }
  catch (e) {
    res.writeHead(404, {
      'Content-Type': 'text/plain; charset=utf-8'
    })
    res.write(e.message)   
  }
  res.end()
}

module.exports = {
  serverMetrics,
  sendMetrics,
  pubsubSubscriptionsActive,
  pubsubSubscribeDurationSeconds,
  pubsubSubscriptionsEndedTotal,
  kuboRequestsOpen,
  kuboHealthcheckFailuresTotal,
  kuboHealthcheckKillsTotal,
  kuboExitsTotal
}
