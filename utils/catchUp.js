const mongoose = require('mongoose')
const logger = require('../logger')
const { checkWaitingMembers, loadMembersForRestore } = require('./autorole')
const leveling = require('./leveling')
const roleMenu = require('./roleMenu')
const { runInOrder } = require('./runInOrder')

// One after another, because autorole sends a member's full role list and could undo a reward role
// that leveling gives at the same time
const STEPS = [
  ['members who were in rules screening', checkWaitingMembers],
  ['member lists for restoring roles', loadMembersForRestore],
  ['leveling', leveling.catchUp],
  ['role menus', roleMenu.catchUp],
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
