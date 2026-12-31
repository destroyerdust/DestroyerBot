const { Events } = require('discord.js')
const logger = require('../logger')
const { handleGuildJoined } = require('../utils/leveling')

module.exports = {
  name: Events.GuildAvailable,
  once: false,
  async execute(guild) {
    try {
      await handleGuildJoined(guild)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: guild.id },
        'Error catching up on leveling in a server that is available again'
      )
    }
  },
}
