const { Events } = require('discord.js')
const logger = require('../logger')
const { handleJoin } = require('../utils/autorole')
const birthday = require('../utils/birthday')
const leveling = require('../utils/leveling')

module.exports = {
  name: Events.GuildMemberAdd,
  once: false,
  async execute(member) {
    try {
      await handleJoin(member)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: member.guild.id, userId: member.id },
        'Error giving roles to a new member'
      )
    }

    try {
      await leveling.handleJoin(member)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: member.guild.id, userId: member.id },
        'Error handling a new member for leveling'
      )
    }

    try {
      await birthday.handleJoinOrLeave(member)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: member.guild.id, userId: member.id },
        'Error keeping the birthday of a returning member'
      )
    }
  },
}
