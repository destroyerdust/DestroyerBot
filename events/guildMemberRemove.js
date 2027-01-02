const { Events } = require('discord.js')
const logger = require('../logger')
const autorole = require('../utils/autorole')
const birthday = require('../utils/birthday')
const leveling = require('../utils/leveling')
const { runSteps } = require('../utils/runSteps')
const ticket = require('../utils/ticket')

const STEPS = [
  ['Error handling a leaving member for autorole', autorole.handleLeave],
  ['Error handling a leaving member for leveling', leveling.handleLeave],
  ['Error planning the birthday cleanup of a leaving member', birthday.handleJoinOrLeave],
  ['Error telling staff that the member of a ticket left', ticket.handleLeave],
]

module.exports = {
  name: Events.GuildMemberRemove,
  once: false,
  async execute(member) {
    logger.info(`Member left: ${member.user.tag} (${member.user.id}) from ${member.guild.name}`)
    await runSteps(STEPS, member, (error, message) =>
      logger.error({ error: error.message, guildId: member.guild.id, userId: member.id }, message)
    )
  },
}
