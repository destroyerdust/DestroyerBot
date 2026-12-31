/**
 * @fileoverview Help command - displays comprehensive bot command information
 * Dynamically generates help content based on registered commands and categories
 */

const {
  SlashCommandBuilder,
  EmbedBuilder,
  MessageFlags,
  InteractionContextType,
  embedLength,
} = require('discord.js')
const BOT_OWNER_ID = process.env.OWNER_ID
const logger = require('../../logger')

/**
 * Command groups in display order, matching the DestroyerBot website
 * @type {Array<{category: string, emoji: string, subcategories: Array<{name: string, commands: string[]}>}>}
 */
const COMMAND_GROUPS = [
  {
    category: 'Server info',
    emoji: 'ℹ️',
    subcategories: [
      { name: 'Server and channels', commands: ['server-info', 'channel-info'] },
      { name: 'Members', commands: ['user-info', 'avatar-info'] },
      { name: 'Roles', commands: ['role-info', 'role-list'] },
    ],
  },
  {
    category: 'Management',
    emoji: '🛡️',
    subcategories: [
      { name: 'Members and messages', commands: ['kick', 'setnick', 'clean'] },
      { name: 'Logs and welcome', commands: ['log', 'welcome'] },
      { name: 'Command access', commands: ['permission', 'togglecommand'] },
    ],
  },
  {
    category: 'Games',
    emoji: '🎮',
    subcategories: [
      { name: 'World of Warcraft', commands: ['rio', 'wow'] },
      { name: 'Cards and dice', commands: ['pokemon', 'archidekt', 'roll'] },
    ],
  },
  {
    category: 'Utility',
    emoji: '🛠️',
    subcategories: [
      { name: 'Bot', commands: ['help', 'ping', 'bot-stats'] },
      { name: 'Weather', commands: ['weather'] },
      { name: 'Owner only', commands: ['3d-print-status'] },
    ],
  },
]

const USAGE_TIPS = {
  name: '💡 Usage Tips',
  value: [
    '• **Slash Commands**: Start with `/` and select from the autocomplete menu',
    '• **Permissions**: Some commands require specific roles or server ownership',
    '• **Context**: Commands work in both servers and direct messages (where applicable)',
    '• **Help**: Each command shows its own help when you start typing it',
  ].join('\n'),
  inline: false,
}

/**
 * Build the fields for one group, splitting lists that exceed the 1024-character field limit
 * @param {string} title - Field title without the command count
 * @param {number} count - Number of commands in the group
 * @param {string[]} lines - Formatted command lines
 * @returns {import('discord.js').APIEmbedField[]}
 */
function buildFields(title, count, lines) {
  const chunks = []
  for (const line of lines) {
    const last = chunks.length - 1
    if (last >= 0 && chunks[last].length + 1 + line.length <= 1024) {
      chunks[last] += `\n${line}`
    } else {
      chunks.push(line)
    }
  }
  return chunks.map((value, index) => ({
    name: index === 0 ? `${title} (${count})` : `${title} (continued)`,
    value,
    inline: false,
  }))
}

/**
 * Help command definition and handler
 * @type {Object}
 */
module.exports = {
  /**
   * Command data for Discord.js slash command registration
   * Uses modern SlashCommandBuilder API with context restrictions
   */
  data: new SlashCommandBuilder()
    .setName('help')
    .setDescription('Display comprehensive information about all available bot commands')
    .setContexts([
      InteractionContextType.Guild,
      InteractionContextType.BotDM,
      InteractionContextType.PrivateChannel,
    ]), // Modern context array syntax (Discord.js v14+)

  /**
   * Execute the help command
   * @param {import('discord.js').ChatInputCommandInteraction} interaction - The interaction object
   * @returns {Promise<void>}
   */
  async execute(interaction) {
    // Input validation - ensure interaction is valid
    if (!interaction || !interaction.isChatInputCommand()) {
      logger.error('Invalid interaction received in help command')
      return
    }

    const client = interaction.client

    // Log the help request
    logger.info(
      {
        requestedBy: interaction.user.id,
        requestedByName: interaction.user.username,
        guildId: interaction.guild?.id,
        channelId: interaction.channel?.id,
      },
      `Help command requested by ${interaction.user.username}`
    )

    try {
      // Check if user is bot owner for restricted commands
      const isBotOwner = interaction.user.id === BOT_OWNER_ID

      // Format each visible command, keyed by name
      const commandLines = new Map()
      client.commands.forEach((command, name) => {
        // Skip 3d-print-status command for non-owners
        if (name === '3d-print-status' && !isBotOwner) {
          return
        }

        const description = command.data.description || 'No description available'
        commandLines.set(name, `\`/${name}\`: ${description}`)
      })
      const totalCommands = commandLines.size

      // Take each group's commands in display order; whatever is left over belongs in "Other"
      const groupedFields = []
      const shownCategories = new Set()
      for (const { category, emoji, subcategories } of COMMAND_GROUPS) {
        for (const { name, commands } of subcategories) {
          const lines = commands
            .filter((cmd) => commandLines.has(cmd))
            .map((cmd) => commandLines.get(cmd))
          if (lines.length === 0) continue

          commands.forEach((cmd) => commandLines.delete(cmd))
          shownCategories.add(category)
          groupedFields.push(...buildFields(`${emoji} ${category}: ${name}`, lines.length, lines))
        }
      }
      const otherLines = [...commandLines.values()]
      if (otherLines.length > 0) shownCategories.add('Other')

      // Build help embed with modern EmbedBuilder API
      const embed = new EmbedBuilder()
        .setTitle('🤖 Bot Commands & Features')
        .setDescription(
          'Here are all available slash commands organized by category. Use `/command-name` to execute any command.'
        )
        .setColor(0x5865f2) // Discord blurple
        .setFooter({
          text: `Total commands: ${totalCommands} • Requested by ${interaction.user.username}`,
          iconURL: interaction.user.displayAvatarURL({ size: 16 }),
        })
        .setTimestamp()

      // "Other" is the only group that can grow, so trim it if the embed would exceed Discord's limits
      let fields
      let hidden = 0
      do {
        const lines = otherLines.slice(0, otherLines.length - hidden)
        if (hidden > 0) lines.push(`…and ${hidden} more`)
        fields = [
          ...groupedFields,
          ...buildFields('📋 Other', otherLines.length, lines),
          USAGE_TIPS,
        ]
      } while (
        (fields.length > 25 || embedLength({ ...embed.data, fields }) > 6000) &&
        ++hidden <= otherLines.length
      )
      embed.addFields(fields)

      // Send the help embed
      await interaction.reply({
        embeds: [embed],
        flags: MessageFlags.Ephemeral, // Modern ephemeral syntax (Discord.js v14+)
      })

      logger.info(
        {
          requestedBy: interaction.user.username,
          totalCommands,
          categoriesCount: shownCategories.size,
          embedSent: true,
          ephemeral: true,
        },
        'Help information sent successfully'
      )
    } catch (error) {
      // Enhanced error handling with structured logging
      logger.error(
        {
          error: error.message,
          stack: error.stack,
          userId: interaction.user?.id,
          guildId: interaction.guild?.id,
          timestamp: new Date().toISOString(),
        },
        'Help command failed'
      )

      // Provide user-friendly error response
      const errorEmbed = new EmbedBuilder()
        .setTitle('❌ Help Unavailable')
        .setColor(0xff0000)
        .setDescription('Unable to load command information at this time.')
        .addFields({
          name: '🔍 Try Again',
          value: 'Please try the help command again in a few moments.',
          inline: false,
        })
        .setTimestamp()
        .setFooter({ text: 'Help system' })

      try {
        await interaction.reply({
          embeds: [errorEmbed],
          flags: MessageFlags.Ephemeral,
        })
      } catch (replyError) {
        logger.error('Failed to send error response:', replyError)
      }
    }
  },
}
