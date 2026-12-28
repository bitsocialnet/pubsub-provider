const {expect} = require('chai')
const {pacePublishes} = require('./stress/paced-publisher')

function run({durationMs, intervalMs = 5000, topics = 1000, stall = 0, stallAt = 1200}) {
  let time = 0
  let stalled = false
  let timer
  const events = []
  const finished = pacePublishes({
    durationMs, intervalMs, topics,
    now: () => time,
    publish: topic => events.push({time, topic}),
    schedule: (callback, delay) => {
      expect(timer).to.be.undefined
      timer = {callback, delay}
    }
  })
  while (timer) {
    const {callback, delay} = timer
    timer = undefined
    time += delay
    if (!stalled && time >= stallAt) {
      stalled = true
      time += stall
    }
    callback()
  }
  return finished.then(summary => ({...summary, events}))
}

describe('paced publisher comparison', () => {
  it('sends one per topic every five seconds when on time, including a partial cycle', async () => {
    const {sent, planned, events} = await run({durationMs: 12001})
    expect(sent).to.equal(2401)
    expect(planned).to.equal(sent)
    expect(events.every(({time, topic}, i) => topic === i % 1000 && time === 5 * i)).to.equal(true)
  })

  it('catches up from a 220 ms stall without losing, reordering or permanently clustering sends', async () => {
    const {sent, planned, events} = await run({durationMs: 15000, stall: 220})
    expect({sent, planned}).to.deep.equal({sent: 3000, planned: 3000})
    expect(events[240].time).to.equal(1420)
    expect(events.every(({time, topic}, i) =>
      topic === i % 1000 && (i === 0 || time - events[i - 1].time >= 2.5))).to.equal(true)
    expect(events[1240].time).to.equal(6200)
  })

  it('includes the last scheduled messages when paused just before the end', async () => {
    const {sent, planned, events} = await run({durationMs: 5000, stall: 220, stallAt: 4990})
    expect({sent, planned}).to.deep.equal({sent: 1000, planned: 1000})
    expect(events[999].time).to.be.greaterThan(5000)
  })

  it('reports an incomplete window if the generator cannot keep up', async () => {
    const {sent, planned} = await run({durationMs: 5000, stall: 2000, stallAt: 4500})
    expect({sent, planned}).to.deep.equal({sent: 900, planned: 1000})
  })

  it('refuses invalid timing settings', () => {
    expect(() => pacePublishes({topics: 0, durationMs: 100, intervalMs: 1})).to.throw(/positive/)
    expect(() => pacePublishes({topics: 500, durationMs: 15, intervalMs: 0})).to.throw(/positive/)
  })
})
