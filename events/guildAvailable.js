const { Events } = require('discord.js')
const logger = require('../logger')
const birthday = require('../utils/birthday')
const leveling = require('../utils/leveling')
const { runSteps } = require('../utils/runSteps')
const ticket = require('../utils/ticket')

const STEPS = [
  ['Error catching up on leveling in a server that is available again', leveling.handleGuildJoined],
  [
    'Error catching up on birthdays in a server that is available again',
    birthday.handleGuildJoined,
  ],
  ['Error catching up on tickets in a server that is available again', ticket.handleGuildJoined],
]

module.exports = {
  name: Events.GuildAvailable,
  once: false,
  async execute(guild) {
    await runSteps(STEPS, guild, (error, message) =>
      logger.error({ error: error.message, guildId: guild.id }, message)
    )
  },
}
