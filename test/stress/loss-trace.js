'use strict'

// One record per publish, shared by every subscription expecting that sequence.
// Retain at most 128 affected publishes and ten sample recipients apiece. The
// load generator's own counters still decide the verdict, even once this fills.
class LossTrace {
  constructor() {
    this.losses = new Map()
    this.maxPublishesPer10ms = 0
    this.bucket = undefined
    this.lastChurnAt = undefined
  }

  publish(topic, seq, publishedAt) {
    const start = publishedAt - publishedAt % 10
    if (this.bucket?.start !== start) this.bucket = {start, count: 0}
    this.maxPublishesPer10ms = Math.max(this.maxPublishesPer10ms, ++this.bucket.count)
    return {topic, seq, publishedAt, lastChurnAt: this.lastChurnAt, bucket: this.bucket, expected: 0}
  }

  lost(message, subscription, reason) {
    let entry = this.losses.get(message)
    if (!entry) {
      if (this.losses.size >= 128) return
      entry = {lost: 0, reasons: {}, recipients: []}
      this.losses.set(message, entry)
    }
    entry.lost++
    entry.reasons[reason] = (entry.reasons[reason] || 0) + 1
    if (entry.recipients.length < 10) {
      entry.recipients.push({id: subscription.id, readyAt: subscription.readyAt})
    }
  }

  // A stream can drop before the publisher answers. A failed request makes
  // the run invalid, but it does not belong in the missing-delivery sample.
  failed(message) {
    this.losses.delete(message)
  }

  summary() {
    return {
      maxPublishesPer10ms: this.maxPublishesPer10ms,
      losses: Array.from(this.losses, ([message, entry]) => ({...message, ...entry}))
    }
  }
}

module.exports = {LossTrace}
