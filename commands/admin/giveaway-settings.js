const {
  EmbedBuilder,
  InteractionContextType,
  PermissionFlagsBits,
  SlashCommandBuilder,
} = require('discord.js')
const logger = require('../../logger')
const { UNAVAILABLE } = require('../../utils/giveaway')
const { getGiveawayAsync, updateGiveawayAsync } = require('../../utils/guildSettings')
const { runCommand } = require('../../utils/runCommand')

const MAX_HOST_ROLES = 25

const subcommands = {
  async status({ guild }) {
    const { hostRoleIds, dmWinners } = await getGiveawayAsync(guild.id)
    const roles = hostRoleIds.map(
      (id) => `<@&${id}>${guild.roles.cache.has(id) ? '' : ' (was deleted)'}`
    )
    const embed = new EmbedBuilder()
      .setTitle('Giveaway settings')
      .setColor(0x5865f2)
      .setDescription('Members with Manage Server can always run giveaways.')
      .addFields(
        { name: 'Host roles', value: roles.join(', ') || 'None' },
        { name: 'DM to winners', value: dmWinners ? 'On' : 'Off' }
      )
    return { embeds: [embed] }
  },

  async 'host-role'({ guild, options }) {
    const role = options.getRole('role')
    if (options.getString('action') === 'remove') {
      await updateGiveawayAsync(guild.id, { hostRoleIds: role.id }, '$pull')
      return `Members with ${role} can no longer run giveaways.`
    }
    if (role.id === guild.id) return "The host role can't be @everyone."
    const { hostRoleIds } = await getGiveawayAsync(guild.id)
    if (hostRoleIds.length >= MAX_HOST_ROLES && !hostRoleIds.includes(role.id)) {
      return 'You can have up to 25 host roles. Remove one first.'
    }
    // One role at a time, so a change made at the same moment is not lost
    await updateGiveawayAsync(guild.id, { hostRoleIds: role.id }, '$addToSet')
    return `Members with ${role} can run giveaways.`
  },

  async 'dm-winners'({ guild, options }) {
    const dmWinners = options.getBoolean('enabled')
    await updateGiveawayAsync(guild.id, { dmWinners })
    return dmWinners ? 'Winners also get a DM.' : 'Winners are only pinged in the channel.'
  },
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('giveaway-settings')
    .setDescription('Choose who can run giveaways and how winners are told')
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((subcommand) =>
      subcommand.setName('status').setDescription('Show every giveaway setting')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('host-role')
        .setDescription('Let members with a role run giveaways, or stop that')
        .addStringOption((option) =>
          option
            .setName('action')
            .setDescription('What to do with the role')
            .setRequired(true)
            .addChoices({ name: 'add', value: 'add' }, { name: 'remove', value: 'remove' })
        )
        .addRoleOption((option) =>
          option.setName('role').setDescription('The role').setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('dm-winners')
        .setDescription('Also tell winners in a direct message')
        .addBooleanOption((option) =>
          option.setName('enabled').setDescription('Send winners a DM').setRequired(true)
        )
    ),

  async execute(interaction) {
    const { guild, options, user } = interaction
    const subcommand = options.getSubcommand()
    logger.info(
      { guildId: guild.id, subcommand, userId: user.id },
      'Giveaway settings command used'
    )
    await runCommand(
      interaction,
      async (reply) => {
        const answer = await subcommands[subcommand](interaction)
        if (typeof answer === 'string') await reply(answer)
        else await interaction.editReply(answer)
      },
      { unavailable: UNAVAILABLE }
    )
  },
}
