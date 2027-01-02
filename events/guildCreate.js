const { Events } = require('discord.js')
const logger = require('../logger')
const birthday = require('../utils/birthday')
const leveling = require('../utils/leveling')
const live = require('../utils/live')
const roleMenu = require('../utils/roleMenu')
const { runSteps } = require('../utils/runSteps')
const ticket = require('../utils/ticket')

const STEPS = [
  ['Error catching up on leveling in a new server', leveling.handleGuildJoined],
  ['Error keeping the role menus of a new server', ({ id }) => roleMenu.handleGuildJoined(id)],
  ['Error keeping the birthdays of a new server', birthday.handleGuildJoined],
  ['Error keeping the live alerts of a new server', ({ id }) => live.handleGuildJoined(id)],
  ['Error keeping the tickets of a new server', ticket.handleGuildJoined],
]

module.exports = {
  name: Events.GuildCreate,
  once: false,
  async execute(guild) {
    logger.info(`Joined new guild: ${guild.name} (${guild.id}) with ${guild.memberCount} members`)
    await runSteps(STEPS, guild, (error, message) =>
      logger.error({ error: error.message, guildId: guild.id }, message)
    )
  },
}
