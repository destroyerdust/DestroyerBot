const { Events } = require('discord.js')

module.exports = {
  name: Events.GuildDelete,
  once: false,
  async execute(guild) {
    const logger = require('../logger')
    const { handleGuildRemoved } = require('../utils/autorole')
    logger.info(`Left guild: ${guild.name} (${guild.id})`)

    try {
      await handleGuildRemoved(guild.id)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: guild.id },
        'Error deleting jobs and saved roles of a server'
      )
    }
  },
}
