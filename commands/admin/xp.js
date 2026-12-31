const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  SlashCommandBuilder,
  PermissionFlagsBits,
  InteractionContextType,
} = require('discord.js')
const { getLevelingAsync } = require('../../utils/guildSettings')
const {
  MAX_XP,
  UNAVAILABLE,
  changeLevel,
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
        .setDescription('How much XP, or how many levels')
        .setRequired(true)
        .setMinValue(minAmount)
        .setMaxValue(MAX_XP)
    )
    .addStringOption((option) =>
      option
        .setName('unit')
        .setDescription('What the amount counts (default: XP)')
        .addChoices({ name: 'XP', value: 'xp' }, { name: 'Levels', value: 'levels' })
    )

async function confirmServerReset(interaction) {
  const { guild } = interaction
  const question = await interaction.editReply({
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
  })
  const click = await question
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
  await click.deferUpdate()
  const answer = (content) => click.editReply({ content, components: [] })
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
  try {
    await answer('All XP was deleted.')
  } finally {
    await removeOldRewardRoles(guild, stored, settings)
  }
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('xp')
    .setDescription('Change the XP and levels of members')
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((subcommand) =>
      addMemberOptions(subcommand.setName('add').setDescription('Give a member XP or levels'), 1)
    )
    .addSubcommand((subcommand) =>
      addMemberOptions(
        subcommand.setName('remove').setDescription('Take XP or levels from a member'),
        1
      )
    )
    .addSubcommand((subcommand) =>
      addMemberOptions(subcommand.setName('set').setDescription("Set a member's XP or level"), 0)
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('reset')
        .setDescription('Delete the XP of a member, or of the whole server')
        .addUserOption((option) =>
          option.setName('user').setDescription('The member (default: the whole server)')
        )
    ),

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
        const hadXp = (await resetXp(ids)) > 0
        if (!hadXp && !member) return reply(`${user.username} hasn't earned any XP yet.`)
        await reply(
          hadXp
            ? `The XP of ${user.username} was reset.`
            : `${user.username} has no XP. Any reward roles they still have will be removed.`
        )
        // Also without XP, because Discord may have refused to remove the roles last time
        if (member) await updateRewardRoles(member, settings, true)
        return
      }

      if (!member) return reply(`${user.username} isn't in this server.`)
      const amount = options.getInteger('amount')
      const isLevels = options.getString('unit') === 'levels'
      if (isLevels && action === 'set' && amount > settings.maxLevel) {
        return reply(
          `The maximum level you can set is ${settings.maxLevel}. Change it with \`/leveling max-level\`.`
        )
      }
      const { before, after } = isLevels
        ? await changeLevel(member, action, amount, settings.maxLevel)
        : await changeXp(member, action, amount)
      const { level } = getLevelProgress(after)
      // Before the roles, because those can take longer than Discord waits for a reply
      await reply(
        `${user.username} now has ${after.toLocaleString('en-US')} XP and is level ${level}.`
      )
      await updateRewardRoles(member, settings, after < before)
    })
  },
}
