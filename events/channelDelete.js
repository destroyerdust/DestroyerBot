const { Events } = require('discord.js')
const logger = require('../logger')
const { handleChannelDelete } = require('../utils/ticket')

module.exports = {
  name: Events.ChannelDelete,
  once: false,
  async execute(channel) {
    try {
      await handleChannelDelete(channel)
    } catch (error) {
      logger.error(
        { error: error.message, guildId: channel.guildId, channelId: channel.id },
        'Error closing the tickets of a deleted channel'
      )
    }
  },
}
