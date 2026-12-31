const { Events } = require('discord.js')
const logger = require('../logger')
const { handleMessage } = require('../utils/leveling')

module.exports = {
  name: Events.MessageCreate,
  once: false,
  async execute(message) {
    try {
      await handleMessage(message)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: message.guildId, userId: message.author.id },
        'Error giving XP for a message'
      )
    }
  },
}
