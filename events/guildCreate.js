const { Events } = require('discord.js')

module.exports = {
  name: Events.GuildCreate,
  once: false,
  async execute(guild) {
    const logger = require('../logger')
    const { handleGuildJoined } = require('../utils/leveling')
    logger.info(`Joined new guild: ${guild.name} (${guild.id}) with ${guild.memberCount} members`)

    try {
      await handleGuildJoined(guild)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: guild.id },
        'Error catching up on leveling in a new server'
      )
    }
  },
}
