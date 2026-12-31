/**
 * @fileoverview Lets server administrators change the XP of members.
 */

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  SlashCommandBuilder,
  PermissionFlagsBits,
  InteractionContextType,
  MessageFlags,
} = require('discord.js')
const { getLevelingAsync } = require('../../utils/guildSettings')
const {
  MAX_XP,
  UNAVAILABLE,
  changeXp,
  getLevelProgress,
  removeOldRewardRoles,
  resetServer,
  resetXp,
  runLevelingCommand,
  updateRewardRoles,
} = require('../../utils/leveling')

const CONFIRM_MS = 60 * 1000

const addMemberOptions = (subcommand, minAmount) =>
  subcommand
    .addUserOption((option) =>
      option.setName('user').setDescription('The member').setRequired(true)
    )
    .addIntegerOption((option) =>
      option
        .setName('amount')
        .setDescription('How much XP')
        .setRequired(true)
        .setMinValue(minAmount)
        .setMaxValue(MAX_XP)
    )

/**
 * Delete all XP of the server, once the admin has confirmed it
 * @param {import('discord.js').ChatInputCommandInteraction} interaction
 */
async function confirmServerReset(interaction) {
  const { guild } = interaction
  const response = await interaction.reply({
    content: "This deletes the XP of every member in this server. It can't be undone.",
    components: [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId('xp-reset-confirm')
          .setLabel('Delete all XP')
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId('xp-reset-cancel')
          .setLabel('Cancel')
          .setStyle(ButtonStyle.Secondary)
      ),
    ],
    flags: MessageFlags.Ephemeral,
    withResponse: true,
  })
  const click = await response.resource.message
    .awaitMessageComponent({
      filter: ({ user }) => user.id === interaction.user.id,
      time: CONFIRM_MS,
    })
    .catch(() => null)
  if (!click) {
    await interaction.editReply({
      content: 'This took too long. No XP was deleted.',
      components: [],
    })
    return
  }
  const answer = (content) => click.update({ content, components: [] })
  if (click.customId !== 'xp-reset-confirm') {
    await answer('Cancelled. No XP was deleted.')
    return
  }

  let settings
  let stored
  try {
    settings = await getLevelingAsync(guild.id)
    stored = await resetServer(guild.id)
  } catch (error) {
    await answer(UNAVAILABLE)
    throw error
  }
  await answer('All XP was deleted.')
  await removeOldRewardRoles(guild, stored, settings)
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('xp')
    .setDescription('Change the XP of members')
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((subcommand) =>
      addMemberOptions(subcommand.setName('add').setDescription('Give a member XP'), 1)
    )
    .addSubcommand((subcommand) =>
      addMemberOptions(subcommand.setName('remove').setDescription('Take XP from a member'), 1)
    )
    .addSubcommand((subcommand) =>
      addMemberOptions(subcommand.setName('set').setDescription("Set a member's XP"), 0)
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('reset')
        .setDescription('Delete the XP of a member, or of the whole server')
        .addUserOption((option) =>
          option.setName('user').setDescription('The member (default: the whole server)')
        )
    ),

  /**
   * @param {import('discord.js').ChatInputCommandInteraction} interaction
   */
  execute(interaction) {
    return runLevelingCommand(interaction, async (settings, reply) => {
      const { guild, options } = interaction
      const action = options.getSubcommand()
      const user = options.getUser('user')
      if (!user) return confirmServerReset(interaction)
      if (user.bot) return reply("Bots can't earn XP.")

      const ids = { guildId: guild.id, userId: user.id }
      const member = options.getMember('user')
      if (action === 'reset') {
        if ((await resetXp(ids)) === 0) return reply(`${user.username} hasn't earned any XP yet.`)
        await reply(`The XP of ${user.username} was reset.`)
        if (member) await updateRewardRoles(member, 0, settings, true)
        return
      }

      if (!member) return reply(`${user.username} isn't in this server.`)
      const { before, after } = await changeXp(ids, action, options.getInteger('amount'))
      const { level } = getLevelProgress(after)
      // Before the roles, because those can take longer than Discord waits for a reply
      await reply(
        `${user.username} now has ${after.toLocaleString('en-US')} XP and is level ${level}.`
      )
      await updateRewardRoles(member, level, settings, after < before)
    })
  },
}
