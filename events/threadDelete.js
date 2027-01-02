const { Events } = require('discord.js')
const logger = require('../logger')
const { handleThreadDelete } = require('../utils/ticket')

module.exports = {
  name: Events.ThreadDelete,
  once: false,
  async execute(thread) {
    try {
      await handleThreadDelete(thread)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: thread.guildId, threadId: thread.id },
        'Error closing the ticket of a deleted thread'
      )
    }
  },
}
