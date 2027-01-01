const { Events } = require('discord.js')

module.exports = {
  name: Events.GuildMemberRemove,
  once: false,
  async execute(member) {
    const logger = require('../logger')
    const { handleLeave } = require('../utils/autorole')
    const birthday = require('../utils/birthday')
    const leveling = require('../utils/leveling')
    const ticket = require('../utils/ticket')
    logger.info(`Member left: ${member.user.tag} (${member.user.id}) from ${member.guild.name}`)

    try {
      await handleLeave(member)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: member.guild.id, userId: member.id },
        'Error handling a leaving member for autorole'
      )
    }

    try {
      await leveling.handleLeave(member)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: member.guild.id, userId: member.id },
        'Error handling a leaving member for leveling'
      )
    }

    try {
      await birthday.handleJoinOrLeave(member)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: member.guild.id, userId: member.id },
        'Error planning the birthday cleanup of a leaving member'
      )
    }

    try {
      await ticket.handleLeave(member)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: member.guild.id, userId: member.id },
        'Error telling staff that the member of a ticket left'
      )
    }
  },
}
