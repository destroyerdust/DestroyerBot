const mongoose = require('mongoose')
const logger = require('../logger')
const { checkWaitingMembers, loadMembersForRestore } = require('./autorole')
const birthday = require('./birthday')
const giveaway = require('./giveaway')
const leveling = require('./leveling')
const live = require('./live')
const roleMenu = require('./roleMenu')
const { runInOrder } = require('./runInOrder')
const ticket = require('./ticket')

const STEPS = [
  ['members who were in rules screening', checkWaitingMembers],
  ['member lists for restoring roles', loadMembersForRestore],
  ['leveling', leveling.catchUp],
  ['role menus', roleMenu.catchUp],
  ['birthdays', birthday.catchUp],
  ['giveaways', giveaway.catchUp],
  ['live alerts', live.catchUp],
  ['tickets', ticket.catchUp],
]

async function catchUp(client) {
  for (const [name, run] of STEPS) {
    try {
      await run(client)
    } catch (error) {
      logger.warn({ error: error.message }, `Could not catch up on ${name}`)
    }
  }
}

/**
 * Catch up on what happened while the bot or MongoDB was down, now and each time MongoDB comes back
 * @param {import('discord.js').Client} client
 */
async function startCatchingUp(client) {
  const run = () => runInOrder('catch-up', () => catchUp(client))
  mongoose.connection.on('connected', run)
  await run()
}

module.exports = { startCatchingUp }
