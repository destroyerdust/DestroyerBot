const {
  ChannelType,
  EmbedBuilder,
  InteractionContextType,
  SlashCommandBuilder,
} = require('discord.js')
const logger = require('../../logger')
const Giveaway = require('../../models/Giveaway')
const { getConnectionStatus } = require('../../utils/database')
const { parseDuration } = require('../../utils/duration')
const {
  ENDED,
  NOT_A_HOST,
  NO_WINNER,
  UNAVAILABLE,
  askToCancel,
  canPostIn,
  create,
  end,
  findGiveaway,
  getPostUrl,
  handleClick,
  listMembers,
  mayHost,
  reroll,
  timestamp,
} = require('../../utils/giveaway')
const { runCommand } = require('../../utils/runCommand')

const MIN_DURATION_MS = 60 * 1000
const MAX_DURATION_MS = 60 * 24 * 60 * 60 * 1000
const MAX_DAYS = 3650
const MAX_SUGGESTIONS = 25

const findActive = (guildId) => Giveaway.find({ guildId, status: 'active' }).sort({ endsAt: 1 })

const findEnded = (guildId) => Giveaway.find({ guildId, status: 'ended' }).sort({ endedAt: -1 })

/** Subcommands that change one giveaway. They get it from the `giveaway` option */
const giveawaySubcommands = {
  async end({ guild }, giveaway) {
    const { giveaway: ended, problem, wasPostDeleted } = await end(guild, giveaway)
    if (problem) return problem
    const winners = listMembers(ended.winnerIds)
    const result = wasPostDeleted ? 'Its post was deleted, so there is no winner.' : NO_WINNER
    return `Ended **${ended.prize}**. ${winners ? `Winners: ${winners}.` : result}`
  },

  async cancel(interaction, giveaway) {
    return giveaway.status === 'active' ? askToCancel(giveaway) : ENDED
  },

  async reroll({ guild, options }, giveaway) {
    const { newIds, problem } = await reroll(guild, giveaway, options.getUser('user')?.id)
    return problem ?? `Winners: ${listMembers(newIds)}.`
  },
}

const subcommands = {
  async start({ channel, guild, options, user }) {
    const prize = options.getString('prize').trim()
    if (!prize) return 'Write what the prize is.'
    const duration = parseDuration(options.getString('duration'))
    if (duration === null || duration < MIN_DURATION_MS || duration > MAX_DURATION_MS) {
      return 'Use a duration between 1 minute and 60 days, like 2d 6h.'
    }
    const requiredRoleId = options.getRole('required-role')?.id ?? null
    if (requiredRoleId === guild.id) return "The required role can't be @everyone."
    const target = options.getChannel('channel') ?? channel
    if (!canPostIn(target)) {
      return 'Giveaways need a text channel. Pick one with the `channel` option.'
    }

    const { giveaway, problem } = await create(guild, {
      channelId: target.id,
      hostId: user.id,
      prize,
      description: options.getString('description')?.trim() ?? '',
      winnerCount: options.getInteger('winners') ?? 1,
      requiredRoleId,
      minAccountDays: options.getInteger('min-account-days') ?? 0,
      minServerDays: options.getInteger('min-server-days') ?? 0,
      endsAt: new Date(Date.now() + duration),
    })
    if (problem) return problem
    return `Started **${prize}** in <#${target.id}>. It ends ${timestamp(giveaway.endsAt, 'R')}.`
  },

  async list({ guild }) {
    const giveaways = await findActive(guild.id)
    if (giveaways.length === 0) return 'This server has no active giveaways.'
    const lines = giveaways.map(
      (giveaway) =>
        `**${giveaway.prize}**: [open post](${getPostUrl(giveaway)}), ends ${timestamp(giveaway.endsAt, 'R')}`
    )
    const embed = new EmbedBuilder()
      .setTitle('Active giveaways')
      .setColor(0x5865f2)
      .setDescription(lines.join('\n'))
    return { embeds: [embed] }
  },
}

async function run(interaction) {
  const { guild, member, options } = interaction
  // During a Discord outage every channel and role would look deleted
  if (!getConnectionStatus() || !guild.available) return UNAVAILABLE
  if (!(await mayHost(member))) return NOT_A_HOST
  const subcommand = options.getSubcommand()
  if (subcommands[subcommand]) return subcommands[subcommand](interaction)
  const giveaway = await findGiveaway(guild.id, options.getString('giveaway'))
  if (!giveaway) return "That giveaway doesn't exist. Pick one from the list."
  return giveawaySubcommands[subcommand](interaction, giveaway)
}

const giveawayOption = (option) =>
  option.setName('giveaway').setDescription('The giveaway').setRequired(true).setAutocomplete(true)

const daysOption = (name, description) => (option) =>
  option.setName(name).setDescription(description).setMinValue(0).setMaxValue(MAX_DAYS)

module.exports = {
  // Visible to everyone, because Discord doesn't know the host roles. execute checks them
  data: new SlashCommandBuilder()
    .setName('giveaway')
    .setDescription('Run giveaways and pick random winners')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((subcommand) =>
      subcommand
        .setName('start')
        .setDescription('Post a giveaway that members can enter')
        .addStringOption((option) =>
          option
            .setName('prize')
            .setDescription('What members can win')
            .setRequired(true)
            .setMaxLength(100)
        )
        .addStringOption((option) =>
          option
            .setName('duration')
            .setDescription('How long it runs, such as 2d 6h. From 1 minute to 60 days')
            .setRequired(true)
        )
        .addIntegerOption((option) =>
          option
            .setName('winners')
            .setDescription('The number of winners (default: 1)')
            .setMinValue(1)
            .setMaxValue(20)
        )
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('Where to post it (default: this channel)')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        )
        .addStringOption((option) =>
          option
            .setName('description')
            .setDescription('The text under the prize')
            .setMaxLength(2000)
        )
        .addRoleOption((option) =>
          option.setName('required-role').setDescription('Only members with this role can enter')
        )
        .addIntegerOption(
          daysOption('min-account-days', 'How many days old a Discord account must be')
        )
        .addIntegerOption(
          daysOption('min-server-days', 'How many days a member must have been in this server')
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('end')
        .setDescription('End a giveaway now and pick its winners')
        .addStringOption(giveawayOption)
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('cancel')
        .setDescription('End a giveaway without winners')
        .addStringOption(giveawayOption)
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('reroll')
        .setDescription('Pick new winners for a giveaway that ended')
        .addStringOption(giveawayOption)
        .addUserOption((option) =>
          option.setName('user').setDescription('The winner to replace (default: all of them)')
        )
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('list').setDescription('List the active giveaways')
    ),

  async autocomplete(interaction) {
    const { guild, member, options } = interaction
    if (!getConnectionStatus() || !(await mayHost(member))) return interaction.respond([])
    const typed = options.getFocused().toLowerCase()
    const ended = options.getSubcommand() === 'reroll' ? await findEnded(guild.id) : []
    // Running ones are last for a reroll, so that a host who picks one reads why it can't be done
    const giveaways = [...ended, ...(await findActive(guild.id))]
    await interaction.respond(
      giveaways
        .filter(({ prize }) => prize.toLowerCase().includes(typed))
        .slice(0, MAX_SUGGESTIONS)
        .map(({ id, prize }) => ({ name: prize, value: id }))
    )
  },

  async execute(interaction) {
    const { guild, options, user } = interaction
    const subcommand = options.getSubcommand()
    logger.info({ guildId: guild.id, subcommand, userId: user.id }, 'Giveaway command used')
    await runCommand(
      interaction,
      async () => {
        const answer = await run(interaction)
        await interaction.editReply(typeof answer === 'string' ? { content: answer } : answer)
      },
      { unavailable: UNAVAILABLE }
    )
  },

  handleComponent: handleClick,
}
