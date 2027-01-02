const { test } = require('node:test')
const assert = require('node:assert/strict')
const { parseDuration } = require('../utils/duration')

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

test('durations are read in any order, spacing and case', () => {
  for (const [text, expected] of [
    ['1m', MINUTE],
    ['90m', 90 * MINUTE],
    ['2d 6h', 2 * DAY + 6 * HOUR],
    ['6h 2d', 2 * DAY + 6 * HOUR],
    ['2d6h', 2 * DAY + 6 * HOUR],
    ['  1W 2 D 3h 4M ', 9 * DAY + 3 * HOUR + 4 * MINUTE],
    ['60d', 60 * DAY],
    ['0m', 0],
  ]) {
    assert.equal(parseDuration(text), expected, text)
  }
})

test('anything else is not a duration', () => {
  for (const text of [
    '',
    '   ',
    '5',
    'd',
    '1d 5',
    '5 1d',
    '1d, 2h',
    '-1d',
    '1.5h',
    '2 days',
    '1y',
    '30s',
    'soon',
    '1h 1h',
    '1d 2h 3d',
  ]) {
    assert.equal(parseDuration(text), null, text)
  }
})
