const { Events } = require('discord.js')

module.exports = {
  name: Events.GuildCreate,
  once: false,
  async execute(guild) {
    const logger = require('../logger')
    const birthday = require('../utils/birthday')
    const { handleGuildJoined } = require('../utils/leveling')
    const live = require('../utils/live')
    const roleMenu = require('../utils/roleMenu')
    const ticket = require('../utils/ticket')
    logger.info(`Joined new guild: ${guild.name} (${guild.id}) with ${guild.memberCount} members`)

    try {
      await handleGuildJoined(guild)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: guild.id },
        'Error catching up on leveling in a new server'
      )
    }

    try {
      await roleMenu.handleGuildJoined(guild.id)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: guild.id },
        'Error keeping the role menus of a new server'
      )
    }

    try {
      await birthday.handleGuildJoined(guild)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: guild.id },
        'Error keeping the birthdays of a new server'
      )
    }

    try {
      await live.handleGuildJoined(guild.id)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: guild.id },
        'Error keeping the live alerts of a new server'
      )
    }

    try {
      await ticket.handleGuildJoined(guild)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: guild.id },
        'Error keeping the tickets of a new server'
      )
    }
  },
}
