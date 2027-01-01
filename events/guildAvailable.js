const { Events } = require('discord.js')
const logger = require('../logger')
const birthday = require('../utils/birthday')
const { handleGuildJoined } = require('../utils/leveling')
const ticket = require('../utils/ticket')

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

    try {
      await birthday.handleGuildJoined(guild)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: guild.id },
        'Error catching up on birthdays in a server that is available again'
      )
    }

    try {
      await ticket.handleGuildJoined(guild)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: guild.id },
        'Error catching up on tickets in a server that is available again'
      )
    }
  },
}
