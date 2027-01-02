const { Events } = require('discord.js')

module.exports = {
  name: Events.GuildMemberAdd,
  once: false,
  async execute(member) {
    const logger = require('../logger')
    const { getWelcomeAsync } = require('../utils/guildSettings')

    logger.info(`Member joined: ${member.user.tag} (${member.user.id}) in ${member.guild.name}`)

    try {
      const welcome = await getWelcomeAsync(member.guild.id)
      if (!welcome.enabled) return

      if (!welcome.channelId) {
        logger.warn({ guildId: member.guild.id }, 'Welcome enabled but no channel set')
        return
      }

      // Fetch the channel
      const channel = await member.guild.channels.fetch(welcome.channelId)
      if (!channel || !channel.isTextBased()) {
        logger.warn(
          { guildId: member.guild.id, channelId: welcome.channelId },
          'Welcome channel not found or not text-based'
        )
        return
      }

      // Replace placeholders in the message
      let message = welcome.message
        .replace(/{user}/g, member.user.toString())
        .replace(/{username}/g, member.user.username)
        .replace(/{guild}/g, member.guild.name)

      // Send the welcome message
      await channel.send(message)
      logger.info(
        { guildId: member.guild.id, channelId: welcome.channelId },
        'Welcome message sent'
      )
    } catch (error) {
      logger.error(
        { error: error.message, guildId: member.guild.id },
        'Error sending welcome message'
      )
    }
  },
}
