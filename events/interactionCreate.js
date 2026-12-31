const { MessageFlags, Events } = require('discord.js')
const logger = require('../logger')
const { hasCommandPermissionAsync } = require('../utils/guildSettings')

/**
 * Send a click, dropdown choice or form to the command named at the start of its custom ID,
 * such as `rolemenu:<menuId>:<roleId>`
 */
async function routeComponent(interaction) {
  const { client, customId, guildId, user } = interaction
  // Without a colon, the command that sent the button is waiting for the click itself
  if (!customId.includes(':')) return

  const [prefix, ...args] = customId.split(':')
  try {
    const command = client.commands.get(prefix)
    if (!command?.handleComponent) throw new Error('No command handles this custom ID')
    await command.handleComponent(interaction, args)
  } catch (error) {
    const context = { customId, guildId, userId: user.id }
    logger.error({ ...context, error: error.message, stack: error.stack }, 'Component error')
    const answer = { content: 'Something went wrong. Try again.', flags: MessageFlags.Ephemeral }
    try {
      if (interaction.replied || interaction.deferred) await interaction.followUp(answer)
      else await interaction.reply(answer)
    } catch (replyError) {
      // Any member can click, so an expired click must not stop the bot
      logger.warn({ ...context, error: replyError.message }, 'Could not answer a component')
    }
  }
}

module.exports = {
  name: Events.InteractionCreate,
  once: false,
  async execute(interaction) {
    const client = interaction.client

    // Handle autocomplete interactions
    if (interaction.isAutocomplete()) {
      const command = client.commands.get(interaction.commandName)
      if (!command || !command.autocomplete) return

      try {
        await command.autocomplete(interaction)
      } catch (error) {
        logger.error({ error: error.message, stack: error.stack }, 'Autocomplete error')
      }
      return
    }

    if (interaction.isMessageComponent() || interaction.isModalSubmit()) {
      await routeComponent(interaction)
      return
    }

    if (!interaction.isChatInputCommand()) return

    const command = client.commands.get(interaction.commandName)

    if (!command) return

    // Check permissions for guild commands (skip for DMs)
    if (interaction.guild && interaction.member) {
      try {
        const hasPermission = await hasCommandPermissionAsync(
          interaction.guild.id,
          interaction.commandName,
          interaction.member
        )

        if (!hasPermission) {
          logger.warn(
            {
              guildId: interaction.guild.id,
              userId: interaction.user.id,
              username: interaction.user.tag,
              commandName: interaction.commandName,
            },
            'User blocked from using command due to permissions'
          )
          return interaction.reply({
            content: "You don't have permission to use this command.",
            flags: MessageFlags.Ephemeral,
          })
        }
      } catch (error) {
        logger.error(
          { error: error.message, guildId: interaction.guild.id },
          'Error checking command permissions'
        )
        return interaction.reply({
          content: "Couldn't check permissions. Try again.",
          flags: MessageFlags.Ephemeral,
        })
      }
    }

    try {
      await command.execute(interaction)
    } catch (error) {
      logger.error(error)
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp({
          content: 'Something went wrong running this command.',
          flags: MessageFlags.Ephemeral,
        })
      } else {
        await interaction.reply({
          content: 'Something went wrong running this command.',
          flags: MessageFlags.Ephemeral,
        })
      }
    }
  },
}
