const { Events } = require('discord.js')

module.exports = {
  name: Events.GuildDelete,
  once: false,
  async execute(guild) {
    const logger = require('../logger')
    const { handleGuildRemoved } = require('../utils/autorole')
    const birthday = require('../utils/birthday')
    const giveaway = require('../utils/giveaway')
    const leveling = require('../utils/leveling')
    const live = require('../utils/live')
    const roleMenu = require('../utils/roleMenu')
    const ticket = require('../utils/ticket')
    logger.info(`Left guild: ${guild.name} (${guild.id})`)

    try {
      await handleGuildRemoved(guild.id)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: guild.id },
        'Error deleting jobs and saved roles of a server'
      )
    }

    try {
      await leveling.handleGuildRemoved(guild.id)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: guild.id },
        'Error planning the leveling cleanup of a server'
      )
    }

    try {
      await roleMenu.handleGuildRemoved(guild.id)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: guild.id },
        'Error planning the role menu cleanup of a server'
      )
    }

    try {
      await birthday.handleGuildRemoved(guild.id)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: guild.id },
        'Error planning the birthday cleanup of a server'
      )
    }

    try {
      await giveaway.handleGuildRemoved(guild.id)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: guild.id },
        'Error cancelling the giveaways of a server'
      )
    }

    try {
      await live.handleGuildRemoved(guild.id)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: guild.id },
        'Error planning the live alert cleanup of a server'
      )
    }

    try {
      await ticket.handleGuildRemoved(guild.id)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: guild.id },
        'Error planning the ticket cleanup of a server'
      )
    }
  },
}
