const { beforeEach, test } = require('node:test')
const assert = require('node:assert/strict')

const noop = () => {}
require.cache[require.resolve('../logger')] = {
  loaded: true,
  exports: { trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop },
}
const LOG_CHANNEL = '9'
require.cache[require.resolve('../utils/guildSettings')] = {
  loaded: true,
  exports: {
    getLogChannelAsync: async () => LOG_CHANNEL,
    getLogMessageCreateAsync: async () => true,
    getLogMessageDeleteAsync: async () => true,
  },
}

const messageCreate = require('../events/messageCreate')
const messageDelete = require('../events/messageDelete')

let sent
beforeEach(() => {
  sent = []
})

const readLoggedContent = async (event, content) => {
  const logChannel = { send: async ({ embeds }) => sent.push(embeds[0].toJSON()) }
  await event.execute({
    id: '1',
    content,
    createdTimestamp: 0,
    author: { id: '2', tag: 'member', bot: false },
    channel: { id: '3', name: 'general', isThread: () => false },
    guild: {
      id: '4',
      channels: { cache: new Map([[LOG_CHANNEL, logChannel]]) },
      members: { me: { permissions: { has: () => false } } },
    },
  })
  return sent[0].fields.find(({ name }) => name === 'Content').value
}

// A longer field throws before anything is logged
test('a message that is too long for a field is logged up to the limit', async () => {
  const long = 'x'.repeat(1025)
  assert.equal(await readLoggedContent(messageCreate, long), 'x'.repeat(1024))
  sent = []
  assert.equal(await readLoggedContent(messageDelete, long), 'x'.repeat(1024))
})

// Discord refuses empty fields
test('a message with only an image is logged', async () => {
  assert.equal(await readLoggedContent(messageCreate, ''), '*No content*')
})
