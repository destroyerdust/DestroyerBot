const { test } = require('node:test')
const assert = require('node:assert/strict')
const { advance } = require('../utils/liveSession')

const START = Date.parse('2027-06-15T12:00:00Z')
const at = (minutes) => new Date(START + minutes * 60 * 1000)
const stream = (streamId, startedAt, extra = {}) => ({
  streamId,
  title: 'Title',
  game: 'Chess',
  imageUrl: 'https://x.test/a.jpg',
  startedAt: at(startedAt),
  ...extra,
})
const NEW = {
  status: 'offline',
  streamId: null,
  currentStreamId: null,
  startedAt: null,
  endedAt: null,
  lastLiveAt: null,
  lastCheckedAt: null,
  announceUntil: null,
}

/** Run checks one after another. Each one is [minute, stream or nothing] */
function run(checks, channel = NEW) {
  const steps = []
  for (const [minute, found] of checks) {
    channel = { ...channel, ...advance(channel, found, at(minute)) }
    steps.push(channel)
  }
  return steps
}
const statuses = (steps) => steps.map(({ status }) => status)

test('a channel that stays offline only changes its last check', () => {
  assert.deepEqual(advance(NEW, undefined, at(0)), { lastCheckedAt: at(0) })
})

test('a stream seen starting is announced for 10 minutes from then', () => {
  const [, live] = run([[0], [1, stream('a', 0.5)]])
  assert.equal(live.status, 'live')
  assert.equal(live.streamId, 'a')
  assert.deepEqual(live.startedAt, at(0.5))
  assert.deepEqual(live.announceUntil, at(11))
  assert.deepEqual(live.lastLiveAt, at(1))
  assert.equal(live.title, 'Title')
  assert.equal(live.game, 'Chess')
  assert.equal(live.imageUrl, 'https://x.test/a.jpg')
})

test('the first check announces only a stream that began in the last 10 minutes', () => {
  const [recent] = run([[0, stream('a', -9)]])
  assert.ok(recent.announceUntil > at(0))
  const [old] = run([[0, stream('a', -11)]])
  assert.equal(old.status, 'live')
  assert.ok(old.announceUntil < at(0))
})

test('a stream that began during an outage is still announced', () => {
  const [, live] = run([[0], [180, stream('a', 30)]])
  assert.deepEqual(live.announceUntil, at(190))
})

test('a stream ends 10 minutes after it was last missed', () => {
  const steps = run([[0, stream('a', 0)], [1], [5], [10.9], [11]])
  assert.deepEqual(statuses(steps), ['live', 'ending', 'ending', 'ending', 'offline'])
  assert.deepEqual(steps.at(-1).endedAt, at(1))
  // The posts that have to be finished belong to this stream
  assert.equal(steps.at(-1).streamId, 'a')
  assert.equal(steps.at(-1).currentStreamId, null)
})

test('a stream that returns within 10 minutes is the same session, also with a new ID', () => {
  for (const returned of [stream('a', 0), stream('b', 6)]) {
    const steps = run([[0, stream('a', 0)], [1], [7, returned], [8, returned], [30, returned]])
    assert.deepEqual(statuses(steps), ['live', 'ending', 'live', 'live', 'live'])
    const last = steps.at(-1)
    assert.equal(last.streamId, 'a')
    assert.equal(last.currentStreamId, returned.streamId)
    assert.deepEqual(last.startedAt, at(0))
    assert.deepEqual(last.announceUntil, at(10))
    assert.equal(last.endedAt, null)
  }
})

test('a stream that changes its ID between two checks is the same session', () => {
  const steps = run([
    [0, stream('a', 0)],
    [1, stream('b', 0.5)],
    [60, stream('b', 0.5)],
  ])
  assert.equal(steps.at(-1).streamId, 'a')
})

test('the same stream after an outage is the same session', () => {
  const steps = run([
    [0, stream('a', 0)],
    [90, stream('a', 0)],
  ])
  assert.equal(steps.at(-1).streamId, 'a')
  assert.deepEqual(steps.at(-1).announceUntil, at(10))
  const ending = run([[0, stream('a', 0)], [1], [90, stream('a', 0)]])
  assert.equal(ending.at(-1).status, 'live')
})

test('another stream that began more than 10 minutes after the last one is a new session', () => {
  for (const between of [[], [[1]]]) {
    const steps = run([[0, stream('a', 0)], ...between, [90, stream('b', 30)]])
    const last = steps.at(-1)
    assert.equal(last.status, 'live')
    assert.equal(last.streamId, 'b')
    assert.deepEqual(last.startedAt, at(30))
    assert.deepEqual(last.announceUntil, at(100))
    assert.equal(last.endedAt, null)
  }
})

test('the stream after an ended one is a new session', () => {
  const steps = run([[0, stream('a', 0)], [1], [11], [12, stream('b', 11.5)]])
  assert.equal(steps.at(-1).streamId, 'b')
  assert.deepEqual(steps.at(-1).announceUntil, at(22))
})
