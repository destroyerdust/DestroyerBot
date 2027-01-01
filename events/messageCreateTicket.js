const { Events } = require('discord.js')
const logger = require('../logger')
const { handleMessage } = require('../utils/ticket')

module.exports = {
  name: Events.MessageCreate,
  once: false,
  async execute(message) {
    try {
      await handleMessage(message)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: message.guildId, threadId: message.channelId },
        'Error saving who wrote last in a ticket'
      )
    }
  },
}
