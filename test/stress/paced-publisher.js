'use strict'

// Diagnostic comparison for the normal per-topic timers. One clock keeps the
// intended order after an event-loop pause. Catch up at up to twice the
// usual rate instead of launching every overdue publish in the same tick.
function pacePublishes({topics, intervalMs, durationMs, publish, now = () => performance.now(), schedule = setTimeout}) {
  if (!Number.isSafeInteger(topics) || topics <= 0 || !Number.isFinite(intervalMs) || intervalMs <= 0 ||
      !Number.isFinite(durationMs) || durationMs <= 0) throw Error('Paced publishing needs positive topics, interval and duration')
  const gap = intervalMs / topics
  const planned = Math.ceil(durationMs * topics / intervalMs)
  const start = now()
  const limit = start + durationMs + 1000
  let sent = 0

  return new Promise(resolve => {
    const next = () => {
      const current = now()
      if (current >= limit) return resolve({sent, planned})
      publish(sent % topics)
      if (++sent === planned) return resolve({sent, planned})
      const due = Math.max(start + sent * gap, current + gap / 2)
      schedule(next, Math.max(1, Math.ceil(Math.min(limit, due) - now())))
    }
    next()
  })
}

module.exports = {pacePublishes}
