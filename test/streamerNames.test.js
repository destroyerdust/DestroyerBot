const { test } = require('node:test')
const assert = require('node:assert/strict')
const { parseStreamer } = require('../utils/streamerNames')
const cases = require('./fixtures/streamerNames.json')

for (const { platform, input, name } of cases) {
  test(`${platform} reads "${input}" as ${name}`, () => {
    assert.equal(parseStreamer(platform, input), name)
    // The settings store this form, so reading it again must not change it
    if (name) assert.equal(parseStreamer(platform, name), name)
  })
}
