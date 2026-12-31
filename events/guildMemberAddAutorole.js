const { Events } = require('discord.js')
const logger = require('../logger')
const { handleJoin } = require('../utils/autorole')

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
  },
}
