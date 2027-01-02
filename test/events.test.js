const { test } = require('node:test')
const assert = require('node:assert/strict')

const errors = []
const noop = () => {}
require.cache[require.resolve('../logger')] = {
  loaded: true,
  exports: {
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: (...args) => errors.push(args),
    fatal: noop,
  },
}
// Some commands load data when they start
globalThis.fetch = async () => {
  throw new Error('No network in tests')
}
process.env.TOKEN = 'x'.repeat(50) // index.js refuses shorter ones

const { Client } = require('discord.js')
let client
Client.prototype.login = async function () {
  client = this
}
require('../index')

test('a slash command whose error can not be answered does not stop the bot', async () => {
  errors.length = 0
  const fail = async () => {
    throw new Error('Unknown interaction')
  }
  client.commands.set('broken', { execute: fail })
  client.emit('interactionCreate', {
    client,
    commandName: 'broken',
    isAutocomplete: () => false,
    isMessageComponent: () => false,
    isModalSubmit: () => false,
    isChatInputCommand: () => true,
    reply: fail,
  })
  // An uncaught error fails the test before this is over
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.match(JSON.stringify(errors), /Error in an event/)
})
