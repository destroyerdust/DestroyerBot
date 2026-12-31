const { Events } = require('discord.js')
const logger = require('../logger')
const { handleJoin } = require('../utils/autorole')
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

    // After autorole, which sends the full role list
    try {
      await leveling.handleJoin(member)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: member.guild.id, userId: member.id },
        'Error handling a new member for leveling'
      )
    }
  },
}
