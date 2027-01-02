/**
 * @fileoverview Toggle Command - enable or disable commands for the server
 * Allows administrators to turn commands on/off for their server
 */

const { SlashCommandBuilder, PermissionFlagsBits, InteractionContextType } = require('discord.js')
const {
  disableCommandAsync,
  enableCommandAsync,
  isCommandDisabledAsync,
  getGuildSettingsAsync,
  DEFAULT_RESTRICTED_COMMANDS,
} = require('../../utils/guildSettings')
const logger = require('../../logger')

// Commands that cannot be disabled (admin commands)
const PROTECTED_COMMANDS = new Set(['togglecommand', 'permission', 'log', 'welcome'])

/**
 * Toggle command module
 * @type {import('discord.js').Command}
 */
module.exports = {
  data: new SlashCommandBuilder()
    .setName('togglecommand')
    .setDescription('Enable or disable commands for this server')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((subcommand) =>
      subcommand
        .setName('enable')
        .setDescription('Enable a command for this server')
        .addStringOption((option) =>
          option
            .setName('command')
            .setDescription('Select a command to enable')
            .setRequired(true)
            .setAutocomplete(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('disable')
        .setDescription('Disable a command for this server')
        .addStringOption((option) =>
          option
            .setName('command')
            .setDescription('Select a command to disable')
            .setRequired(true)
            .setAutocomplete(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('status')
        .setDescription('Check the status of a command')
        .addStringOption((option) =>
          option
            .setName('command')
            .setDescription('Select a command to check')
            .setRequired(true)
            .setAutocomplete(true)
        )
    ),
  /**
   * Autocomplete handler for command option
   * @async
   * @param {import('discord.js').AutocompleteInteraction} interaction - The autocomplete interaction
   * @returns {Promise<void>}
   */
  async autocomplete(interaction) {
    const focusedValue = interaction.options.getFocused().toLowerCase()

    // Get all command names from the bot, excluding protected admin commands
    const commands = interaction.client.commands
    const commandNames = Array.from(commands.keys()).filter((name) => !PROTECTED_COMMANDS.has(name))

    // Filter commands based on user input
    const filtered = commandNames
      .filter((name) => name.toLowerCase().includes(focusedValue))
      .slice(0, 25) // Discord limits to 25 choices
      .map((name) => ({ name: name, value: name }))

    await interaction.respond(filtered)
  },
  /**
   * Executes the togglecommand command
   * @async
   * @param {import('discord.js').CommandInteraction} interaction - The command interaction
   * @returns {Promise<void>}
   */
  async execute(interaction) {
    const subcommand = interaction.options.getSubcommand()
    const commandName = interaction.options.getString('command')
    const guildId = interaction.guild.id

    logger.info(
      {
        guildId,
        subcommand,
        commandName,
        executedBy: interaction.user.tag,
      },
      'Toggling command status'
    )

    // Check if command exists
    if (!interaction.client.commands.has(commandName)) {
      return interaction.reply({
        content: `\`/${commandName}\` does not exist.`,
        ephemeral: true,
      })
    }

    // Check if command is protected
    if (PROTECTED_COMMANDS.has(commandName)) {
      return interaction.reply({
        content: `\`/${commandName}\` is a protected admin command and can't be disabled.`,
        ephemeral: true,
      })
    }

    try {
      if (subcommand === 'enable') {
        await enableCommandAsync(guildId, commandName)
        await interaction.reply({
          content: `Enabled \`/${commandName}\` for this server.`,
          ephemeral: true,
        })
        logger.info({ guildId, commandName }, 'Command enabled for guild')
      } else if (subcommand === 'disable') {
        await disableCommandAsync(guildId, commandName)
        await interaction.reply({
          content: `Disabled \`/${commandName}\` for this server. The server owner and users with the right roles can still use admin commands.`,
          ephemeral: true,
        })
        logger.info({ guildId, commandName }, 'Command disabled for guild')
      } else if (subcommand === 'status') {
        const isDisabled = await isCommandDisabledAsync(guildId, commandName)
        const status = isDisabled ? 'disabled' : 'enabled'

        // Get current permissions info
        const guildSettings = await getGuildSettingsAsync(guildId)
        const permissions = guildSettings.commandPermissions[commandName] || []

        let permissionInfo = ''
        if (permissions.length > 0) {
          permissionInfo = `\nRestricted to: ${permissions.map((roleId) => `<@&${roleId}>`).join(', ')}`
        } else if (DEFAULT_RESTRICTED_COMMANDS.has(commandName)) {
          permissionInfo = '\nServer owner only (default).'
        } else {
          permissionInfo = '\nNo role restrictions.'
        }

        await interaction.reply({
          content: `\`/${commandName}\` is ${status}.${permissionInfo}`,
          ephemeral: true,
        })
      }
    } catch (error) {
      logger.error(
        {
          error: error.message,
          stack: error.stack,
          guildId,
          subcommand,
          commandName,
        },
        'Error toggling command status'
      )
      await interaction.reply({
        content: "Couldn't update the command status.",
        ephemeral: true,
      })
    }
  },
}
