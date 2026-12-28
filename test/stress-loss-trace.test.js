const {expect} = require('chai')
const {LossTrace} = require('./stress/loss-trace')

describe('stress loss diagnostics', () => {
  it('distinguishes partial loss from a whole missing publish and captures the burst and churn time', () => {
    const trace = new LossTrace()
    trace.lastChurnAt = 900
    const a = trace.publish(0, 9, 1000)
    a.expected = 3
    const b = trace.publish(1, 9, 1009)
    b.expected = 1
    trace.lastChurnAt = 1010
    trace.publish(2, 9, 1010)
    trace.lost(a, {id: 20, readyAt: 12}, 'timeout')
    trace.lost(a, {id: 30, readyAt: 13}, 'dropped')
    trace.lost(b, {id: 1, readyAt: 14}, 'drain')
    const summary = trace.summary()
    expect(summary.maxPublishesPer10ms).to.equal(2)
    expect(summary.losses[0]).to.deep.equal({
      topic: 0, seq: 9, publishedAt: 1000, lastChurnAt: 900, bucket: {start: 1000, count: 2},
      expected: 3, lost: 2, reasons: {timeout: 1, dropped: 1},
      recipients: [{id: 20, readyAt: 12}, {id: 30, readyAt: 13}]
    })
    expect(summary.losses[1]).to.include({topic: 1, expected: 1, lost: 1})
    expect(summary.losses[1].reasons).to.deep.equal({drain: 1})
  })

  it('discards a sample when publication fails after a subscription drops', () => {
    const trace = new LossTrace()
    const first = trace.publish(0, 9, 1000)
    trace.lost(first, {id: 20, readyAt: 12}, 'dropped')
    trace.failed(first)
    expect(trace.summary().losses).to.deep.equal([])
  })

  it('bounds retained samples and keeps counting losses on already sampled publishes', () => {
    const trace = new LossTrace()
    const first = trace.publish(0, 0, 0)
    trace.lost(first, {id: 0}, 'timeout')
    for (let n = 1; n <= 200; n++) trace.lost(trace.publish(0, n, n * 100), {id: 1}, 'timeout')
    for (let id = 1; id <= 500; id++) trace.lost(first, {id}, 'timeout')
    const {losses} = trace.summary()
    expect(losses).to.have.length(128)
    expect(losses[0].lost).to.equal(501)
    expect(losses[0].recipients).to.have.length(10)
  })
})
