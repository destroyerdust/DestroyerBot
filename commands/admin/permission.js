/**
 * @fileoverview Permission command - manage role-based command access control
 * Allows administrators to set which roles can use specific commands
 */

const {
  SlashCommandBuilder,
  EmbedBuilder,
  PermissionFlagsBits,
  InteractionContextType,
} = require('discord.js')
const {
  getGuildSettingsAsync,
  resetGuildPermissionsAsync,
  setCommandRoleAsync,
  removeCommandRoleAsync,
  DEFAULT_RESTRICTED_COMMANDS,
} = require('../../utils/guildSettings')
const logger = require('../../logger')

/**
 * Permission configuration command module
 * @type {import('discord.js').Command}
 */
module.exports = {
  data: new SlashCommandBuilder()
    .setName('permission')
    .setDescription('Manage command role permissions for this server')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((subcommand) =>
      subcommand.setName('list').setDescription('List all command role permissions for this server')
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('reset').setDescription('Reset all command role permissions to defaults')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set')
        .setDescription('Set which role can use a specific command')
        .addStringOption((option) =>
          option
            .setName('command')
            .setDescription('Select a command from the list')
            .setRequired(true)
            .setAutocomplete(true)
        )
        .addRoleOption((option) =>
          option
            .setName('role')
            .setDescription('The role that should have access to this command')
            .setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('remove')
        .setDescription('Remove a role from a specific command')
        .addStringOption((option) =>
          option
            .setName('command')
            .setDescription('Select a command from the list')
            .setRequired(true)
            .setAutocomplete(true)
        )
        .addRoleOption((option) =>
          option
            .setName('role')
            .setDescription('The role to remove from this command')
            .setRequired(true)
        )
    ),

  async autocomplete(interaction) {
    const focusedValue = interaction.options.getFocused().toLowerCase()

    // Get all command names from the bot, excluding the permission command itself
    const commands = interaction.client.commands
    const excludedCommands = ['permission']
    const commandNames = Array.from(commands.keys()).filter(
      (name) => !excludedCommands.includes(name)
    )

    // Filter commands based on user input
    const filtered = commandNames
      .filter((name) => name.toLowerCase().includes(focusedValue))
      .slice(0, 25) // Discord limits to 25 choices
      .map((name) => ({ name: name, value: name }))

    await interaction.respond(filtered)
  },

  async execute(interaction) {
    const subcommand = interaction.options.getSubcommand()

    switch (subcommand) {
      case 'list':
        return await handleList(interaction)
      case 'reset':
        return await handleReset(interaction)
      case 'set':
        return await handleSet(interaction)
      case 'remove':
        return await handleRemove(interaction)
      default:
        await interaction.reply({
          content: 'Unknown subcommand.',
          ephemeral: true,
        })
    }
  },
}

async function handleList(interaction) {
  logger.info(
    {
      guildId: interaction.guild.id,
      executedBy: interaction.user.tag,
    },
    'Listing command permissions'
  )

  try {
    const guildSettings = await getGuildSettingsAsync(interaction.guild.id)
    const permissions = guildSettings.commandPermissions
    const disabledCommands = guildSettings.disabledCommands ?? []

    const embed = new EmbedBuilder()
      .setTitle('Command permissions')
      .setDescription('Commands that are restricted or disabled in this server')
      .setColor(0x5865f2)
      .setTimestamp()

    // Collect all commands with permissions, disabled status, or that are default-restricted
    const allCommands = new Map()

    // Add configured commands
    for (const [commandName, roleIds] of Object.entries(permissions)) {
      allCommands.set(commandName, {
        roles: roleIds,
        disabled: disabledCommands.includes(commandName),
      })
    }

    // Add disabled commands that don't have role configurations
    for (const commandName of disabledCommands) {
      if (!allCommands.has(commandName)) {
        allCommands.set(commandName, { roles: [], disabled: true })
      }
    }

    // Without roles, default-restricted commands are for the owner. Null stands for that
    for (const commandName of DEFAULT_RESTRICTED_COMMANDS) {
      if (!allCommands.get(commandName)?.roles.length) {
        allCommands.set(commandName, {
          roles: null,
          disabled: disabledCommands.includes(commandName),
        })
      }
    }

    if (allCommands.size === 0) {
      embed.setDescription(
        'No command permissions are set. Default-restricted commands such as `/kick` are server owner only.'
      )
    } else {
      // Sort commands: disabled first, then by name
      const sortedCommands = Array.from(allCommands.entries()).sort((a, b) => {
        if (a[1].disabled && !b[1].disabled) return -1
        if (!a[1].disabled && b[1].disabled) return 1
        return a[0].localeCompare(b[0])
      })

      for (const [commandName, config] of sortedCommands) {
        const { roles, disabled } = config
        const statusText = disabled ? ' (disabled)' : ''

        if (roles === null) {
          // Default-restricted command with no specific roles
          embed.addFields({
            name: `/${commandName}${statusText}`,
            value: 'Server owner only (default)',
            inline: false,
          })
        } else if (roles.length === 0) {
          embed.addFields({
            name: `/${commandName}${statusText}`,
            value: 'Everyone',
            inline: false,
          })
        } else {
          const rolesMentions = roles
            .map((roleId) => {
              const role = interaction.guild.roles.cache.get(roleId)
              return role ? `<@&${roleId}>` : `Unknown Role (${roleId})`
            })
            .join(', ')
          embed.addFields({
            name: `/${commandName}${statusText}`,
            value: `Restricted to: ${rolesMentions}`,
            inline: false,
          })
        }
      }
    }

    embed.setFooter({
      text: `Requested by ${interaction.user.tag}`,
      iconURL: interaction.user.displayAvatarURL(),
    })

    await interaction.reply({ embeds: [embed], ephemeral: true })

    logger.info(
      {
        guildId: interaction.guild.id,
        permissionCount: Object.keys(permissions).length,
      },
      'Command permissions listed successfully'
    )
  } catch (error) {
    logger.error(
      {
        error: error.message,
        stack: error.stack,
        guildId: interaction.guild.id,
      },
      'Error listing command permissions'
    )
    await interaction.reply({
      content: "Couldn't list permissions.",
      ephemeral: true,
    })
  }
}

async function handleReset(interaction) {
  logger.info(
    {
      guildId: interaction.guild.id,
      executedBy: interaction.user.tag,
    },
    'Resetting command permissions'
  )

  try {
    await resetGuildPermissionsAsync(interaction.guild.id)

    await interaction.reply({
      content:
        'Role restrictions cleared. Default-restricted commands such as `/kick` are server owner only again.',
      ephemeral: true,
    })

    logger.info(
      {
        guildId: interaction.guild.id,
        success: true,
      },
      'Command permissions reset successfully'
    )
  } catch (error) {
    logger.error(
      {
        error: error.message,
        stack: error.stack,
        guildId: interaction.guild.id,
      },
      'Error resetting command permissions'
    )
    await interaction.reply({
      content: "Couldn't reset permissions.",
      ephemeral: true,
    })
  }
}

async function handleSet(interaction) {
  const commandName = interaction.options.getString('command')
  const role = interaction.options.getRole('role')

  logger.info(
    {
      guildId: interaction.guild.id,
      commandName,
      roleId: role.id,
      roleName: role.name,
      executedBy: interaction.user.tag,
    },
    'Setting command role permission'
  )

  try {
    await setCommandRoleAsync(interaction.guild.id, commandName, role.id)

    await interaction.reply({
      content: `${role} can now use \`/${commandName}\`.`,
      ephemeral: true,
    })

    logger.info(
      {
        guildId: interaction.guild.id,
        commandName,
        roleId: role.id,
        success: true,
      },
      'Command role permission set successfully'
    )
  } catch (error) {
    logger.error(
      {
        error: error.message,
        stack: error.stack,
        guildId: interaction.guild.id,
        commandName,
        roleId: role.id,
      },
      'Error setting command role permission'
    )
    await interaction.reply({
      content: "Couldn't set the permission.",
      ephemeral: true,
    })
  }
}

async function handleRemove(interaction) {
  const commandName = interaction.options.getString('command')
  const role = interaction.options.getRole('role')

  logger.info(
    {
      guildId: interaction.guild.id,
      commandName,
      roleId: role.id,
      roleName: role.name,
      executedBy: interaction.user.tag,
    },
    'Removing command role permission'
  )

  try {
    await removeCommandRoleAsync(interaction.guild.id, commandName, role.id)

    await interaction.reply({
      content: `Removed ${role} from \`/${commandName}\`.`,
      ephemeral: true,
    })

    logger.info(
      {
        guildId: interaction.guild.id,
        commandName,
        roleId: role.id,
        success: true,
      },
      'Command role permission removed successfully'
    )
  } catch (error) {
    logger.error(
      {
        error: error.message,
        stack: error.stack,
        guildId: interaction.guild.id,
        commandName,
        roleId: role.id,
      },
      'Error removing command role permission'
    )
    await interaction.reply({
      content: "Couldn't remove the permission.",
      ephemeral: true,
    })
  }
}
