const { Events } = require('discord.js')
const logger = require('../logger')
const autorole = require('../utils/autorole')
const birthday = require('../utils/birthday')
const giveaway = require('../utils/giveaway')
const leveling = require('../utils/leveling')
const live = require('../utils/live')
const roleMenu = require('../utils/roleMenu')
const { runSteps } = require('../utils/runSteps')
const ticket = require('../utils/ticket')

const STEPS = [
  ['Error deleting the autorole jobs and saved roles of a server', autorole.handleGuildRemoved],
  ['Error planning the leveling cleanup of a server', leveling.handleGuildRemoved],
  ['Error planning the role menu cleanup of a server', roleMenu.handleGuildRemoved],
  ['Error planning the birthday cleanup of a server', birthday.handleGuildRemoved],
  ['Error cancelling the giveaways of a server', giveaway.handleGuildRemoved],
  ['Error planning the live alert cleanup of a server', live.handleGuildRemoved],
  ['Error planning the ticket cleanup of a server', ticket.handleGuildRemoved],
]

module.exports = {
  name: Events.GuildDelete,
  once: false,
  async execute(guild) {
    logger.info(`Left guild: ${guild.name} (${guild.id})`)
    await runSteps(STEPS, guild.id, (error, message) =>
      logger.error({ error: error.message, guildId: guild.id }, message)
    )
  },
}
