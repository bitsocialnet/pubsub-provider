// Load generator of the stress test, run by test/stress/run.sh inside the stress stack (test/stress/docker-compose.yml).
//
// Scenario "users": STRESS_USERS separate users, each one HTTP/1.1 connection to the provider subscribed to one topic,
// like a browser that has no HTTP/2 to the provider. Topics follow a Zipf distribution over STRESS_TOPICS, so a few hot
// topics have hundreds of subscribers and most have a handful. A user that churns leaves and comes back on a new topic.
//
// Scenario "clients": STRESS_CLIENTS clients of @pkcprotocol/kubo-rpc-client, as pkc-js uses it, each subscribed to the
// same STRESS_SUBS_PER_CLIENT topics. A churning subscription unsubscribes and subscribes to its topic again.
//
// In both, the community node publishes a STRESS_MESSAGE_BYTES message to every topic every STRESS_PUBLISH_INTERVAL
// seconds for STRESS_DURATION seconds. Each message carries its publish time and a sequence number per topic, so every
// subscription knows what it should receive and how late it is. The run passes or fails on the criteria in evaluate().
'use strict'
const http = require('http')
const fs = require('fs')
const path = require('path')
const {performance, monitorEventLoopDelay} = require('perf_hooks')
const {Pool} = require('undici')
const {LossTrace} = require('./loss-trace')
const {pacePublishes} = require('./paced-publisher')
const trace = new LossTrace()

const numberEnv = (name, defaultValue) => {
  const value = Number(process.env[name] || defaultValue)
  if (!Number.isFinite(value) || value < 0) {
    throw Error(`${name} must be a non-negative number, got '${process.env[name]}'`)
  }
  return value
}

const config = {
  scenario: process.env.STRESS_SCENARIO || 'users',
  label: process.env.STRESS_LABEL || 'unlabeled',
  pacePublisher: process.env.STRESS_PACE_PUBLISHER === 'true',
  providerUrl: 'http://provider:8000',
  providerAuth: 'Basic ' + Buffer.from('stress:stress').toString('base64'),
  communityApi: 'http://community:5001/api/v0',
  communitySwarmAddress: '/dns4/community/tcp/4001',
  users: numberEnv('STRESS_USERS', 10000),
  topics: numberEnv('STRESS_TOPICS', 500),
  clients: numberEnv('STRESS_CLIENTS', 10),
  subsPerClient: numberEnv('STRESS_SUBS_PER_CLIENT', 1000),
  durationMs: numberEnv('STRESS_DURATION', 1800) * 1000,
  publishIntervalMs: numberEnv('STRESS_PUBLISH_INTERVAL', 5) * 1000,
  messageBytes: numberEnv('STRESS_MESSAGE_BYTES', 1024),
  churnPerMinute: numberEnv('STRESS_CHURN_PER_MINUTE', 0.05),
  rampPerSecond: numberEnv('STRESS_RAMP_PER_SECOND', 200),
  memoryWindowMs: numberEnv('STRESS_MEMORY_WINDOW', 1200) * 1000,
  // a subscription expects a message only if it was ready this long before the message was published: the time for
  // the provider's Kubo to tell the community node it joined the topic
  readyGraceMs: 2000,
  // a message not delivered this long after it was published is lost
  lostAfterMs: 30000,
  // after the last publish, time left for the last messages to arrive
  drainMs: 15000,
  subscribeTimeoutMs: 30000,
  // a load generator that stalls longer than this delays messages itself: the run says nothing about the provider
  maxLoadgenStallMs: 1000,
  // the memory criterion needs a window, after the ramp, long enough to tell growth from noise
  minMemoryWindowMs: 10 * 60 * 1000,
  // a publish not answered by then is failed, so the run's verdict never waits on one for long
  publishTimeoutMs: 20000,
  resultsDir: path.join(__dirname, 'results')
}

if (!['users', 'clients'].includes(config.scenario)) {
  throw Error(`STRESS_SCENARIO must be 'users' or 'clients', got '${config.scenario}'`)
}

const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const topicCount = config.scenario === 'clients' ? config.subsPerClient : config.topics
const topicName = (index) => `stress/${runId}/${index}`
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const log = (...args) => console.log(new Date().toISOString(), ...args)

// latencies in ms, counted per ms up to 2 minutes
class LatencyHistogram {
  constructor() {
    this.counts = new Uint32Array(120001)
    this.count = 0
    this.max = 0
  }
  record(ms) {
    const bucket = Math.max(0, Math.min(this.counts.length - 1, Math.round(ms)))
    this.counts[bucket]++
    this.count++
    this.max = Math.max(this.max, ms)
  }
  percentile(p) {
    if (this.count === 0) return null
    const rank = Math.ceil(this.count * p)
    let seen = 0
    for (let ms = 0; ms < this.counts.length; ms++) {
      seen += this.counts[ms]
      if (seen >= rank) return ms
    }
    return this.counts.length - 1
  }
  summary() {
    return {count: this.count, p50: this.percentile(0.5), p95: this.percentile(0.95), p99: this.percentile(0.99), max: Math.round(this.max)}
  }
}

const stats = {
  subscribe: {attempts: 0, pending: 0, ok: 0, failed: 0, failures: {}, latency: new LatencyHistogram()},
  // subscriptions that ended without the load generator ending them
  dropped: {count: 0, reasons: {}},
  delivery: {latency: new LatencyHistogram(), expected: 0, delivered: 0, unexpected: 0, lost: 0, undetermined: 0},
  publish: {ok: 0, failed: 0, failures: {}, latency: new LatencyHistogram()},
  churned: 0,
  samples: [],
  sampleFailures: 0
}
const countReason = (record, reason) => {
  record[reason] = (record[reason] || 0) + 1
}

// subscriptions, per topic
const topicSubscriptions = Array.from({length: topicCount}, () => new Set())
const topicSequence = new Array(topicCount).fill(0)
let nextSubscriptionId = 0

const newSubscription = (topicIndex, owner) => ({
  id: nextSubscriptionId++,
  topicIndex,
  owner,
  // ready: Kubo answered and messages flow
  readyAt: undefined,
  closing: false,
  // sequence number -> publish record, of messages this subscription should receive
  expected: new Map()
})

const onSubscribeOk = (subscription, startedAt) => {
  stats.subscribe.pending--
  stats.subscribe.ok++
  stats.subscribe.latency.record(performance.now() - startedAt)
  subscription.readyAt = Date.now()
  topicSubscriptions[subscription.topicIndex].add(subscription)
}

const onSubscribeFailed = (subscription, reason) => {
  stats.subscribe.pending--
  stats.subscribe.failed++
  countReason(stats.subscribe.failures, reason)
  subscription.closing = true
}

const onMessage = (subscription, data) => {
  let message
  try {
    message = JSON.parse(Buffer.from(data).toString())
  } catch (e) {
    return
  }
  if (message.run !== runId) return
  stats.delivery.latency.record(Date.now() - message.publishedAt)
  if (message.topic === subscription.topicIndex && subscription.expected.delete(message.seq)) {
    stats.delivery.delivered++
  } else {
    // published before this subscription was ready, or delivered twice
    stats.delivery.unexpected++
  }
}

// stops expecting messages, counting those it should have had by now as lost
const settleExpectations = (subscription, now, all) => {
  for (const [seq, message] of subscription.expected) {
    if (now - message.publishedAt >= config.lostAfterMs) {
      trace.lost(message, subscription, 'timeout')
      stats.delivery.lost++
    } else if (all) {
      stats.delivery.undetermined++
    } else {
      continue
    }
    subscription.expected.delete(seq)
  }
}

// left on purpose (churn): messages still on their way are neither delivered nor lost
const leaveTopic = (subscription) => {
  topicSubscriptions[subscription.topicIndex].delete(subscription)
  settleExpectations(subscription, Date.now(), true)
}

// ended without the load generator ending it: counted, and subscribed again after a second, as pkc-js does
const onDropped = (subscription, reason, resubscribe) => {
  if (subscription.closing) return
  subscription.closing = true
  stats.dropped.count++
  countReason(stats.dropped.reasons, reason)
  // the stream is gone: every message it still expected is lost
  topicSubscriptions[subscription.topicIndex].delete(subscription)
  for (const message of subscription.expected.values()) trace.lost(message, subscription, 'dropped')
  stats.delivery.lost += subscription.expected.size
  subscription.expected.clear()
  if (!stopping) setTimeout(resubscribe, 1000)
}

let stopping = false

// scenario "users": one HTTP/1.1 connection per user, read as a browser would
const encodeTopic = (topic) => 'u' + Buffer.from(topic).toString('base64url')

const subscribeUser = (topicIndex) => {
  const subscription = newSubscription(topicIndex)
  stats.subscribe.attempts++
  stats.subscribe.pending++
  const startedAt = performance.now()
  const url = `${config.providerUrl}/api/v0/pubsub/sub?arg=${encodeTopic(topicName(topicIndex))}`
  const req = http.request(url, {method: 'POST', agent: false})
  subscription.close = () => {
    subscription.closing = true
    req.destroy()
  }
  let answered = false
  const timeout = setTimeout(() => {
    if (answered) return
    answered = true
    onSubscribeFailed(subscription, 'timeout')
    req.destroy()
  }, config.subscribeTimeoutMs)
  const resubscribe = () => subscribeUser(topicIndex)

  req.on('response', (res) => {
    if (answered) {
      res.destroy()
      return
    }
    answered = true
    clearTimeout(timeout)
    if (res.statusCode !== 200) {
      onSubscribeFailed(subscription, `status ${res.statusCode}`)
      res.resume()
      return
    }
    onSubscribeOk(subscription, startedAt)
    let buffered = ''
    res.setEncoding('utf8')
    res.on('data', (chunk) => {
      buffered += chunk
      let newline
      while ((newline = buffered.indexOf('\n')) !== -1) {
        const line = buffered.slice(0, newline).trim()
        buffered = buffered.slice(newline + 1)
        if (!line) continue
        try {
          const {data} = JSON.parse(line)
          if (typeof data === 'string') onMessage(subscription, Buffer.from(data.replace(/^u/, ''), 'base64url'))
        } catch (e) {}
      }
    })
    res.on('end', () => onDropped(subscription, 'ended', resubscribe))
    res.on('close', () => onDropped(subscription, 'connection closed', resubscribe))
  })
  req.on('error', (e) => {
    if (!answered) {
      answered = true
      clearTimeout(timeout)
      onSubscribeFailed(subscription, e.code || e.message)
      return
    }
    onDropped(subscription, e.code || e.message, resubscribe)
  })
  req.end()
  return subscription
}

// scenario "clients": @pkcprotocol/kubo-rpc-client, as pkc-js uses it
const subscribeWithClient = async (client, topicIndex) => {
  const subscription = newSubscription(topicIndex, client)
  stats.subscribe.attempts++
  stats.subscribe.pending++
  const startedAt = performance.now()
  const topic = topicName(topicIndex)
  const handler = (message) => onMessage(subscription, message.data)
  const resubscribe = () => subscribeWithClient(client, topicIndex).catch(() => {})
  subscription.close = () => {
    subscription.closing = true
    return client.pubsub.unsubscribe(topic, handler).catch(() => {})
  }
  let timer
  try {
    await Promise.race([
      client.pubsub.subscribe(topic, handler, {
        onError: (error, fatal) => {
          if (fatal) onDropped(subscription, error?.message || 'fatal error', resubscribe)
        }
      }),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(Error('timeout')), config.subscribeTimeoutMs)
      })
    ])
    onSubscribeOk(subscription, startedAt)
  } catch (e) {
    onSubscribeFailed(subscription, e.message === 'timeout' ? 'timeout' : (e.code || e.message))
    client.pubsub.unsubscribe(topic, handler).catch(() => {})
  } finally {
    clearTimeout(timer)
  }
  return subscription
}

// Zipf over the topics: topic i is picked with a probability proportional to 1 / (i + 1)
const zipfCumulative = (() => {
  const weights = Array.from({length: topicCount}, (_, i) => 1 / (i + 1))
  const total = weights.reduce((a, b) => a + b, 0)
  let sum = 0
  return weights.map(weight => (sum += weight / total))
})()
const pickZipfTopic = () => {
  const r = Math.random()
  let low = 0
  let high = zipfCumulative.length - 1
  while (low < high) {
    const mid = (low + high) >> 1
    if (zipfCumulative[mid] < r) low = mid + 1
    else high = mid
  }
  return low
}

// publishing, from the community node
const communityPool = new Pool(new URL(config.communityApi).origin, {connections: 64})
const boundary = '----stress-boundary'

let publishesInFlight = 0
const publish = async (topicIndex) => {
  publishesInFlight++
  try {
    await publishOnce(topicIndex)
  } finally {
    publishesInFlight--
  }
}
const publishOnce = async (topicIndex) => {
  const seq = ++topicSequence[topicIndex]
  const publishedAt = Date.now()
  const header = JSON.stringify({run: runId, topic: topicIndex, seq, publishedAt, pad: ''})
  const message = JSON.stringify({run: runId, topic: topicIndex, seq, publishedAt, pad: 'x'.repeat(Math.max(0, config.messageBytes - header.length))})
  const record = trace.publish(topicIndex, seq, publishedAt)
  const expecting = []
  for (const subscription of topicSubscriptions[topicIndex]) {
    if (!subscription.closing && subscription.readyAt <= publishedAt - config.readyGraceMs) {
      subscription.expected.set(seq, record)
      record.expected++
      expecting.push(subscription)
    }
  }
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="message"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    Buffer.from(message),
    Buffer.from(`\r\n--${boundary}--\r\n`)
  ])
  const startedAt = performance.now()
  try {
    const res = await communityPool.request({
      path: `/api/v0/pubsub/pub?arg=${encodeTopic(topicName(topicIndex))}`,
      method: 'POST',
      headers: {'content-type': `multipart/form-data; boundary=${boundary}`},
      body,
      // the whole request, time queued in the pool included
      signal: AbortSignal.timeout(config.publishTimeoutMs)
    })
    const text = await res.body.text()
    if (res.statusCode !== 200) throw Error(`status ${res.statusCode} ${text.slice(0, 200)}`)
    stats.publish.ok++
    stats.publish.latency.record(performance.now() - startedAt)
    stats.delivery.expected += expecting.length
  } catch (e) {
    // never published: nobody should receive it
    trace.failed(record)
    stats.publish.failed++
    countReason(stats.publish.failures, e.message.slice(0, 120))
    for (const subscription of expecting) subscription.expected.delete(seq)
  }
}

// RPC helpers
const rpc = async (base, command, {auth} = {}) => {
  const res = await fetch(`${base}/${command}`, {method: 'POST', headers: auth ? {authorization: auth} : {}, signal: AbortSignal.timeout(10000)})
  const text = await res.text()
  if (!res.ok) throw Error(`${command}: status ${res.status} ${text.slice(0, 200)}`)
  return JSON.parse(text)
}
const providerRpc = (command) => rpc(`${config.providerUrl}/api/v0`, command, {auth: config.providerAuth})
const communityRpc = (command) => rpc(config.communityApi, command)

const waitFor = async (name, check, timeoutMs) => {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      return await check()
    } catch (e) {
      lastError = e
      await sleep(1000)
    }
  }
  throw Error(`${name} not ready after ${timeoutMs / 1000}s: ${lastError?.message}`)
}

// provider metrics: memory of the proxy (node) and of Kubo, and the provider's own pubsub and Kubo counters
const parsePrometheus = (text) => {
  const values = {}
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue
    const match = line.match(/^(\S+?)(\{.*\})?\s+(\S+)$/)
    if (match) values[match[1] + (match[2] || '')] = Number(match[3])
  }
  return values
}
const readProviderMetrics = async () => {
  const [proxyText, kuboText] = await Promise.all([
    fetch(`${config.providerUrl}/metrics`, {signal: AbortSignal.timeout(10000)}).then(res => res.text()),
    fetch(`${config.providerUrl}/debug/metrics/prometheus`, {headers: {authorization: config.providerAuth}, signal: AbortSignal.timeout(10000)}).then(res => res.text())
  ])
  const proxy = parsePrometheus(proxyText)
  const kubo = parsePrometheus(kuboText)
  const p = 'bitsocial_pubsub_provider_'
  const sum = (prefix) => Object.entries(proxy).filter(([key]) => key.startsWith(prefix)).reduce((total, [, value]) => total + value, 0)
  return {
    proxyRssBytes: proxy[`${p}process_resident_memory_bytes`],
    kuboRssBytes: kubo.process_resident_memory_bytes,
    subscriptionsActive: proxy[`${p}pubsub_subscriptions_active`],
    kuboSubRequestsOpen: proxy[`${p}kubo_requests_open{route="sub"}`],
    kuboExits: sum(`${p}kubo_exits_total`),
    healthcheckFailures: sum(`${p}kubo_healthcheck_failures_total`),
    healthcheckKills: sum(`${p}kubo_healthcheck_kills_total`)
  }
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

// rampDoneMs / runEndMs: when every first subscription was open, and when publishing stopped, in ms since the start.
// Returns the criteria, and the reasons the run cannot be judged, if any
const evaluate = (startMetrics, endMetrics, rampDoneMs, runEndMs) => {
  const invalidReasons = []
  const subscribe = stats.subscribe
  const criteria = []
  const add = (name, threshold, value, pass, note) => criteria.push({name, threshold, value, pass, ...(note ? {note} : {})})

  add('subscribes resolved', '100%', subscribe.attempts ? `${(subscribe.ok / subscribe.attempts * 100).toFixed(2)}% (${subscribe.failed} failed, ${subscribe.pending} pending)` : 'none', subscribe.attempts > 0 && subscribe.ok === subscribe.attempts)
  const subscribeP99 = subscribe.latency.percentile(0.99)
  add('subscribe p99', '< 5000 ms', subscribeP99, subscribeP99 !== null && subscribeP99 < 5000)
  add('lost messages', '0', stats.delivery.lost, stats.delivery.lost === 0 && stats.delivery.expected > 0)
  const deliveryP99 = stats.delivery.latency.percentile(0.99)
  add('delivery p99', '< 1000 ms', deliveryP99, deliveryP99 !== null && deliveryP99 < 1000)
  const kuboExits = endMetrics.kuboExits - startMetrics.kuboExits
  add('Kubo restarts', '0', kuboExits, kuboExits === 0)

  // the window starts a minute after the ramp at the earliest, so it compares steady states and not the ramp
  // measured against the run's real length, not its last sample: missing samples must not shorten the window
  const end = runEndMs
  const windowStart = Math.max(end - config.memoryWindowMs, rampDoneMs + 60000)
  if (end - windowStart < config.minMemoryWindowMs) {
    add('memory growth', '< 10%', 'skipped', true, `less than ${config.minMemoryWindowMs / 60000} minutes of run after the ramp`)
  } else {
    const memory = (sample) => sample.proxyRssBytes + sample.kuboRssBytes
    const measured = stats.samples.filter(s => Number.isFinite(memory(s)))
    const first = measured.filter(s => s.t >= windowStart && s.t < windowStart + 60000).map(memory)
    const last = measured.filter(s => s.t > end - 60000).map(memory)
    if (first.length === 0 || last.length === 0) {
      add('memory growth', '< 10%', 'not measured', false, `no memory sample in the first or last minute of the window (${stats.sampleFailures} metrics reads failed)`)
      invalidReasons.push(`memory was not measured at the start or end of its window: ${stats.sampleFailures} reads of the provider metrics failed`)
    } else {
      const growth = (median(last) - median(first)) / median(first) * 100
      add('memory growth', '< 10%', `${growth.toFixed(1)}% over the last ${Math.round((end - windowStart) / 60000)} min`, growth < 10)
    }
  }
  return {criteria, invalidReasons}
}

// how long the load generator's own event loop was blocked, so its stalls are not blamed on the provider
const eventLoopDelay = monitorEventLoopDelay({resolution: 20})
eventLoopDelay.enable()
let loadgenMaxStallMs = 0

const main = async () => {
  log(`run ${runId}, scenario ${config.scenario}, label ${config.label}`)
  await waitFor('community node', () => communityRpc('id'), 120000)
  await waitFor('provider', () => providerRpc('id'), 300000)
  const communityId = (await communityRpc('id')).ID
  const communityAddress = `${config.communitySwarmAddress}/p2p/${communityId}`
  const connect = () => providerRpc(`swarm/connect?arg=${encodeURIComponent(communityAddress)}`)
  await waitFor('swarm connection to the community node', connect, 60000)
  log(`provider connected to community node ${communityId}`)
  // reconnect if the connection drops: a dropped connection shows up as lost messages
  const reconnectTimer = setInterval(() => connect().catch(e => log('reconnect failed:', e.message)), 15000)

  const startMetrics = await readProviderMetrics()
  const startedAt = Date.now()
  const sample = async () => {
    try {
      const metrics = await readProviderMetrics()
      const active = topicSubscriptions.reduce((total, set) => total + set.size, 0)
      const loadgenStallMs = Math.round(eventLoopDelay.max / 1e6)
      eventLoopDelay.reset()
      loadgenMaxStallMs = Math.max(loadgenMaxStallMs, loadgenStallMs)
      stats.samples.push({t: Date.now() - startedAt, loadgenActive: active, loadgenStallMs, loadgenHeapBytes: process.memoryUsage().heapUsed, ...metrics})
    } catch (e) {
      stats.sampleFailures++
      log('reading provider metrics failed:', e.message)
    }
  }
  const sampleTimer = setInterval(sample, 10000)

  // publish every topic every interval, spread evenly over the interval
  const publishTimers = []
  let paced
  if (config.pacePublisher) {
    log('Diagnostic comparison only: paced publishing after stalls')
    paced = pacePublishes({topics: topicCount, intervalMs: config.publishIntervalMs, durationMs: config.durationMs, publish})
  } else {
    for (let topicIndex = 0; topicIndex < topicCount; topicIndex++) {
      const offset = Math.floor(topicIndex * config.publishIntervalMs / topicCount)
      publishTimers.push(setTimeout(() => {
        publish(topicIndex)
        publishTimers.push(setInterval(() => publish(topicIndex), config.publishIntervalMs))
      }, offset))
    }
  }

  // subscribe, at most STRESS_RAMP_PER_SECOND new subscriptions a second
  const subscriptions = []
  const clients = []
  if (config.scenario === 'users') {
    for (let i = 0; i < config.users && !stopping; i++) {
      subscriptions.push(subscribeUser(pickZipfTopic()))
      if ((i + 1) % Math.max(1, Math.round(config.rampPerSecond / 10)) === 0) await sleep(100)
    }
  } else {
    const {create} = await import('@pkcprotocol/kubo-rpc-client')
    for (let c = 0; c < config.clients; c++) clients.push(create({url: `${config.providerUrl}/api/v0`}))
    const pending = []
    let started = 0
    for (let topicIndex = 0; topicIndex < config.subsPerClient; topicIndex++) {
      for (const client of clients) {
        pending.push(subscribeWithClient(client, topicIndex).then(subscription => subscriptions.push(subscription)))
        if (++started % Math.max(1, Math.round(config.rampPerSecond / 10)) === 0) await sleep(100)
      }
    }
    await Promise.all(pending)
  }
  const rampDoneMs = Date.now() - startedAt
  log(`ramp done after ${((Date.now() - startedAt) / 1000).toFixed(0)}s: ${stats.subscribe.ok} subscribed, ${stats.subscribe.failed} failed`)

  // churn: every minute, a share of the subscriptions leave and come back
  const churnTimer = setInterval(() => {
    const live = topicSubscriptions.flatMap(set => [...set])
    const count = Math.round(live.length * config.churnPerMinute)
    for (let i = 0; i < count; i++) {
      const subscription = live.splice(Math.floor(Math.random() * live.length), 1)[0]
      if (!subscription || subscription.closing) continue
      trace.lastChurnAt = Date.now()
      stats.churned++
      leaveTopic(subscription)
      subscription.close()
      if (config.scenario === 'users') subscribeUser(pickZipfTopic())
      else subscribeWithClient(subscription.owner, subscription.topicIndex).catch(() => {})
    }
  }, 60000)

  // count messages that never came as lost while running, so a long run does not keep them all
  const settleTimer = setInterval(() => {
    const now = Date.now()
    for (const set of topicSubscriptions) for (const subscription of set) settleExpectations(subscription, now, false)
  }, 10000)

  const progressTimer = setInterval(() => {
    const last = stats.samples[stats.samples.length - 1] || {}
    const mb = (bytes) => bytes ? `${Math.round(bytes / 1048576)} MB` : '?'
    log(`t=${Math.round((Date.now() - startedAt) / 1000)}s subscribed=${topicSubscriptions.reduce((t, s) => t + s.size, 0)} ` +
      `provider active=${last.subscriptionsActive} kubo sub requests=${last.kuboSubRequestsOpen} ` +
      `delivered=${stats.delivery.delivered} lost=${stats.delivery.lost} dropped=${stats.dropped.count} ` +
      `publish failed=${stats.publish.failed} memory proxy=${mb(last.proxyRssBytes)} kubo=${mb(last.kuboRssBytes)} kubo exits=${(last.kuboExits ?? 0) - startMetrics.kuboExits}`)
  }, 30000)

  await sleep(Math.max(0, startedAt + config.durationMs - Date.now()))
  for (const timer of publishTimers) {
    clearTimeout(timer)
    clearInterval(timer)
  }
  clearInterval(churnTimer)
  const cadence = paced ? await paced : undefined
  const runEndMs = Date.now() - startedAt
  await sample()
  clearInterval(sampleTimer)
  log(`publishing stopped, waiting ${config.drainMs / 1000}s for the last messages`)
  await sleep(config.drainMs)
  stopping = true
  // subscribes still in flight (from churn or a resubscribe) succeed or time out before the run is judged
  const pendingDeadline = Date.now() + config.subscribeTimeoutMs + 2000
  while (stats.subscribe.pending > 0 && Date.now() < pendingDeadline) await sleep(200)
  // publishes still in flight settle (they time out after publishTimeoutMs) so a late failure counts
  const publishDeadline = Date.now() + config.publishTimeoutMs + 5000
  while (publishesInFlight > 0 && Date.now() < publishDeadline) await sleep(200)
  // counted now: one that settles later (during the metrics read) was still not done by the deadline
  const unsettledPublishes = publishesInFlight
  // a stall during the drain delays the last messages too
  loadgenMaxStallMs = Math.max(loadgenMaxStallMs, Math.round(eventLoopDelay.max / 1e6))
  clearInterval(settleTimer)
  clearInterval(progressTimer)
  clearInterval(reconnectTimer)
  const endMetrics = await readProviderMetrics()
  for (const set of topicSubscriptions) {
    for (const subscription of set) {
      // still waiting on a message after the drain: lost
      for (const message of subscription.expected.values()) trace.lost(message, subscription, 'drain')
      stats.delivery.lost += subscription.expected.size
      subscription.expected.clear()
    }
  }

  const {criteria, invalidReasons} = evaluate(startMetrics, endMetrics, rampDoneMs, runEndMs)
  // the workload itself must have run as configured, or the criteria say nothing about the provider
  if (loadgenMaxStallMs > config.maxLoadgenStallMs) {
    invalidReasons.push(`the load generator stalled for ${loadgenMaxStallMs} ms (more than ${config.maxLoadgenStallMs} ms): rerun on a less loaded machine`)
  }
  if (unsettledPublishes > 0) {
    invalidReasons.push(`${unsettledPublishes} publishes to the community node did not settle by the deadline`)
  }
  if (stats.publish.failed > 0) {
    invalidReasons.push(`${stats.publish.failed} publishes to the community node failed: the configured load was not sent`)
  }
  if (cadence && cadence.sent !== cadence.planned) {
    invalidReasons.push(`paced publisher sent ${cadence.sent} of ${cadence.planned} scheduled messages`)
  }
  const valid = invalidReasons.length === 0
  const pass = valid && criteria.every(c => c.pass)
  const verdict = !valid ? 'INVALID' : pass ? 'PASS' : 'FAIL'
  const report = {
    label: config.label,
    scenario: config.scenario,
    runId,
    pass,
    verdict,
    loadgenMaxStallMs,
    diagnostics: {...trace.summary(), cadence},
    invalidReasons,
    criteria,
    config: {...config, providerAuth: undefined},
    subscribe: {...stats.subscribe, latency: stats.subscribe.latency.summary()},
    dropped: stats.dropped,
    delivery: {...stats.delivery, latency: stats.delivery.latency.summary()},
    publish: {...stats.publish, latency: stats.publish.latency.summary()},
    churned: stats.churned,
    provider: {
      kuboExits: endMetrics.kuboExits - startMetrics.kuboExits,
      healthcheckFailures: endMetrics.healthcheckFailures - startMetrics.healthcheckFailures,
      healthcheckKills: endMetrics.healthcheckKills - startMetrics.healthcheckKills,
      atEnd: endMetrics
    },
    samples: stats.samples
  }
  fs.mkdirSync(config.resultsDir, {recursive: true})
  const file = path.join(config.resultsDir, `${config.label}-${config.scenario}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  fs.writeFileSync(file, JSON.stringify(report, null, 2))

  console.log(`\n${config.scenario}: ${verdict} (${config.label})`)
  for (const reason of invalidReasons) console.log(`  INVALID: ${reason}`)
  for (const c of criteria) console.log(`  ${c.pass ? 'ok  ' : 'FAIL'} ${c.name}: ${c.value} (needs ${c.threshold})${c.note ? `, ${c.note}` : ''}`)
  console.log(`  subscribe latency ms: ${JSON.stringify(report.subscribe.latency)}`)
  console.log(`  delivery latency ms: ${JSON.stringify(report.delivery.latency)}`)
  console.log(`  messages: expected ${stats.delivery.expected}, delivered ${stats.delivery.delivered}, lost ${stats.delivery.lost}, unexpected ${stats.delivery.unexpected}, undetermined ${stats.delivery.undetermined}`)
  console.log(`  dropped subscriptions: ${stats.dropped.count} ${JSON.stringify(stats.dropped.reasons)}, churned: ${stats.churned}`)
  console.log(`  publishes: ${stats.publish.ok} ok, ${stats.publish.failed} failed ${JSON.stringify(stats.publish.failures)}`)
  console.log(`  provider at end: ${JSON.stringify(endMetrics)}`)
  console.log(`  report: test/stress/results/${path.basename(file)}`)

  for (const subscription of subscriptions) subscription.close?.()
  await Promise.all(clients.map(client => client.close?.().catch(() => {})))
  await communityPool.close()
  process.exit(!valid ? 3 : pass ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(2)
})
