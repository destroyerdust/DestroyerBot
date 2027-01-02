/**
 * @fileoverview Autorole configuration command
 * Lets server administrators choose the roles that new members and bots get.
 */

const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  InteractionContextType,
  MessageFlags,
  EmbedBuilder,
} = require('discord.js')
const { getAutoroleAsync, updateAutoroleAsync } = require('../../utils/guildSettings')
const { deleteSavedRoles, loadMembers } = require('../../utils/autorole')
const { getRoleProblem } = require('../../utils/discordHelpers')
const logger = require('../../logger')

const MAX_ROLES = 5
const MAX_DELAY_MINUTES = 7 * 24 * 60

const addRoleOptions = (subcommand) =>
  subcommand
    .addRoleOption((option) => option.setName('role').setDescription('The role').setRequired(true))
    .addStringOption((option) =>
      option
        .setName('for')
        .setDescription('Who gets the role (default: members)')
        .addChoices({ name: 'members', value: 'members' }, { name: 'bots', value: 'bots' })
    )

/**
 * Add a role, or explain why that isn't possible
 * @returns {Promise<string>} The reply
 */
async function addRole(interaction, settings, field, target) {
  const { guild, member } = interaction
  const role = interaction.options.getRole('role')

  if (getRoleProblem(guild, role.id)) {
    return "I can't give out that role. Move my role above it, or pick another."
  }
  if (guild.ownerId !== member.id && member.roles.highest.comparePositionTo(role) <= 0) {
    return 'You can only pick roles below your own highest role.'
  }

  const roleIds = settings[field].filter((id) => guild.roles.cache.has(id))
  if (roleIds.includes(role.id)) return `New ${target} already get ${role}.`
  if (roleIds.length >= MAX_ROLES) return 'You can have up to 5 roles here. Remove one first.'

  await updateAutoroleAsync(guild.id, { [field]: [...roleIds, role.id] })
  return `New ${target} will get ${role}.${settings.enabled ? '' : ' Autorole is off. Turn it on with `/autorole toggle`.'}`
}

/**
 * Remove a role. Deleted roles can't be picked in Discord, so they are cleared here too
 * @returns {Promise<string>} The reply
 */
async function removeRole(interaction, settings, field, target) {
  const { guild } = interaction
  const role = interaction.options.getRole('role')
  if (!settings[field].includes(role.id)) return `New ${target} don't get ${role}.`

  const roleIds = settings[field].filter((id) => id !== role.id && guild.roles.cache.has(id))
  await updateAutoroleAsync(guild.id, { [field]: roleIds })
  return `New ${target} will no longer get ${role}.`
}

/**
 * Build the overview of every setting and problem
 * @returns {EmbedBuilder}
 */
function buildStatus(guild, settings) {
  const listRoles = (roleIds) =>
    roleIds
      .map((id) => {
        const problem = getRoleProblem(guild, id)
        return problem ? `<@&${id}> (problem: it ${problem})` : `<@&${id}>`
      })
      .join('\n') || 'None'

  const embed = new EmbedBuilder()
    .setTitle('Autorole settings')
    .setColor(0x5865f2)
    .addFields(
      { name: 'Status', value: settings.enabled ? 'Enabled' : 'Disabled', inline: true },
      {
        name: 'Delay',
        value: settings.delayMinutes ? `${settings.delayMinutes} min` : 'None',
        inline: true,
      },
      { name: 'Restore old roles', value: settings.restoreEnabled ? 'On' : 'Off', inline: true },
      { name: 'Roles for members', value: listRoles(settings.roleIds) },
      { name: 'Roles for bots', value: listRoles(settings.botRoleIds) }
    )
  if (!guild.members.me.permissions.has(PermissionFlagsBits.ManageRoles)) {
    embed.setDescription("I can't give out any roles, because I don't have Manage Roles.")
  }
  return embed
}

/**
 * Autorole configuration command
 * @type {import('discord.js').Command}
 */
module.exports = {
  data: new SlashCommandBuilder()
    .setName('autorole')
    .setDescription('Give new members roles automatically')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((subcommand) =>
      subcommand.setName('status').setDescription('Show every autorole setting and any problems')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('toggle')
        .setDescription('Turn autorole on or off')
        .addBooleanOption((option) =>
          option.setName('enabled').setDescription('Give roles to new members').setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      addRoleOptions(subcommand.setName('add').setDescription('Add a role to give out'))
    )
    .addSubcommand((subcommand) =>
      addRoleOptions(subcommand.setName('remove').setDescription('Stop giving out a role'))
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('delay')
        .setDescription('Wait before giving roles to new members')
        .addIntegerOption((option) =>
          option
            .setName('minutes')
            .setDescription('Minutes to wait. 0 turns the delay off, 10080 is 7 days')
            .setRequired(true)
            .setMinValue(0)
            .setMaxValue(MAX_DELAY_MINUTES)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('restore')
        .setDescription('Give returning members their old roles back')
        .addBooleanOption((option) =>
          option
            .setName('enabled')
            .setDescription('Restore old roles, except admin and moderation roles')
            .setRequired(true)
        )
    ),

  /**
   * Executes the autorole configuration command
   * @async
   * @param {import('discord.js').CommandInteraction} interaction - The command interaction
   * @returns {Promise<void>}
   */
  async execute(interaction) {
    const { guild, options } = interaction
    const subcommand = options.getSubcommand()
    const context = { guildId: guild.id, subcommand, userId: interaction.user.id }
    const reply = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral })
    logger.info(context, 'Autorole command used')

    try {
      const settings = await getAutoroleAsync(guild.id)

      if (subcommand === 'status') {
        return await interaction.reply({
          embeds: [buildStatus(guild, settings)],
          flags: MessageFlags.Ephemeral,
        })
      }

      if (subcommand === 'toggle') {
        const enabled = options.getBoolean('enabled')
        if (enabled && settings.roleIds.length + settings.botRoleIds.length === 0) {
          return await reply('Add a role before turning this on.')
        }
        await updateAutoroleAsync(guild.id, { enabled })
        return await reply(`Autorole ${enabled ? 'enabled' : 'disabled'}.`)
      }

      if (subcommand === 'delay') {
        const delayMinutes = options.getInteger('minutes')
        await updateAutoroleAsync(guild.id, { delayMinutes })
        return await reply(
          delayMinutes
            ? `New members will wait ${delayMinutes} min for their roles.`
            : 'New members will get their roles right away.'
        )
      }

      if (subcommand === 'restore') {
        const restoreEnabled = options.getBoolean('enabled')
        await updateAutoroleAsync(guild.id, { restoreEnabled })
        if (restoreEnabled) loadMembers(guild)
        else await deleteSavedRoles(guild.id)
        return await reply(
          restoreEnabled
            ? 'Returning members will get their old roles back, except admin and moderation roles.'
            : 'Old roles will not be restored. Saved roles were deleted.'
        )
      }

      const target = options.getString('for') ?? 'members'
      const field = target === 'bots' ? 'botRoleIds' : 'roleIds'
      const changeRole = subcommand === 'add' ? addRole : removeRole
      return await reply(await changeRole(interaction, settings, field, target))
    } catch (error) {
      logger.error(
        { ...context, error: error.message, stack: error.stack },
        'Error updating autorole settings'
      )
      if (!interaction.replied) await reply("Couldn't update autorole settings.")
    }
  },
}
