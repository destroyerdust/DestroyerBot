const { Events } = require('discord.js')
const logger = require('../logger')
const { handleUpdate } = require('../utils/autorole')
const leveling = require('../utils/leveling')

module.exports = {
  name: Events.GuildMemberUpdate,
  once: false,
  async execute(oldMember, newMember) {
    try {
      await handleUpdate(oldMember, newMember)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: newMember.guild.id, userId: newMember.id },
        'Error handling a member update for autorole'
      )
    }

    // After autorole, which sends the full role list
    try {
      await leveling.handleUpdate(oldMember, newMember)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: newMember.guild.id, userId: newMember.id },
        'Error handling a member update for leveling'
      )
    }
  },
}
