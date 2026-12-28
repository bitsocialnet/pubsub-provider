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

// A pipelined response may have no socket until the previous one finishes.
// On some Node versions only the request is closed when the peer leaves.
const disconnected = (req, res) =>
  req.socket?.destroyed || req.readableAborted || res.destroyed || res.socket?.destroyed || res.writableEnded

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
      cancel()
      if (disconnected(req, res)) continue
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
    const cancel = () => {
      waiting.delete(entry)
      req.off('close', onRequestClose)
      res.off('close', cancel)
    }
    const onRequestClose = () => {
      if (disconnected(req, res)) cancel()
    }
    const entry = {req, res, queuedAt: now(), cancel}
    waiting.add(entry)
    req.once('close', onRequestClose)
    res.once('close', cancel)
  }
}

module.exports = {withPublishQueue}
