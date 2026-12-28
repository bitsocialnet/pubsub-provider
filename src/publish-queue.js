'use strict'

// Gossipsub can discard a burst even after Kubo answers every publish with
// HTTP 200. Spread starts, without holding a slot for a slow upload. Use one
// clock so an event-loop pause cannot release all waiting requests at once.
const batchSize = 4
const batchIntervalMs = 2
const maxWaiting = 256
const maxWaitMs = 1000

const busy = res => {
  res.writeHead(503, {
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'Retry-After',
    'cache-control': 'no-store',
    'connection': 'close',
    'retry-after': '1'
  })
  res.end('Publish queue busy. Try again later.')
}

function withPublishQueue(forward, {schedule = setTimeout, now = () => performance.now()} = {}) {
  const waiting = new Set()
  let available = batchSize

  const start = (req, res) => {
    if (available === batchSize) schedule(refill, batchIntervalMs)
    available--
    forward(req, res)
  }

  const refill = () => {
    available = batchSize
    for (const entry of waiting) {
      if (!available) break
      const {req, res, cancel, queuedAt} = entry
      waiting.delete(entry)
      res.off('close', cancel)
      if (res.destroyed || res.socket?.destroyed || res.writableEnded) continue
      if (now() - queuedAt >= maxWaitMs) {
        busy(res)
        continue
      }
      start(req, res)
    }
  }

  return (req, res) => {
    if (req.method !== 'POST' || !req.url.startsWith('/api/v0/pubsub/pub')) return forward(req, res)
    if (available) return start(req, res)
    if (waiting.size >= maxWaiting) return busy(res)
    // Keep the request paused until forward() pipes it to Kubo.
    const entry = {req, res, queuedAt: now(), cancel: () => waiting.delete(entry)}
    waiting.add(entry)
    res.once('close', entry.cancel)
  }
}

module.exports = {withPublishQueue}
