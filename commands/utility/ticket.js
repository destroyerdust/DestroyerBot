const {
  EmbedBuilder,
  InteractionContextType,
  SlashCommandBuilder,
  escapeMarkdown,
} = require('discord.js')
const logger = require('../../logger')
const Ticket = require('../../models/Ticket')
const { getConnectionStatus } = require('../../utils/database')
const { runCommand } = require('../../utils/runCommand')
const {
  MAX_REASON_LENGTH,
  NOT_A_TICKET,
  NOT_STAFF,
  UNAVAILABLE,
  act,
  formatNumber,
  getStaffFilter,
  handleComponent,
  lockClosedThread,
} = require('../../utils/ticket')

const MAX_SUGGESTIONS = 25
const MAX_LISTED = 25
const MAX_LIST_LENGTH = 4000 // Discord allows 4,096, and the last line says how many are left out

// Members write subjects and names, so they can't be allowed to look like a link
const escapeText = (text) => escapeMarkdown(text).replace(/[[\]]/g, '\\$&')
const timestamp = (date) => `<t:${Math.floor(date.getTime() / 1000)}:R>`

const describeTicket = (ticket) => {
  const { closedAt, closedBy, guildId, lastActivityAt, number, openerName, status } = ticket
  const { claimedBy, subject, threadId, typeName, waitingOn } = ticket
  const url = `https://discord.com/channels/${guildId}/${threadId}`
  const details =
    status === 'open'
      ? [
          `waiting on ${waitingOn}`,
          claimedBy && `claimed by ${escapeText(claimedBy.name)}`,
          timestamp(lastActivityAt),
        ]
      : [`closed by ${escapeText(closedBy.name)}`, timestamp(closedAt)]
  return `[#${formatNumber(number)} ${escapeText(openerName)}](${url}): ${escapeText(subject)}. ${[escapeText(typeName), ...details].filter(Boolean).join(', ')}`
}

const ORDER = {
  // 'staff' comes after 'member' in the alphabet
  open: { waitingOn: -1, lastActivityAt: 1 },
  closed: { closedAt: -1 },
}

async function list({ member, options }) {
  const status = options.getString('status') ?? 'open'
  const staffFilter = await getStaffFilter(member)
  if (!staffFilter) return NOT_STAFF
  const filter = { ...staffFilter, status }
  const count = await Ticket.countDocuments(filter)
  if (count === 0) return `There are no ${status} tickets.`
  const tickets = await Ticket.find(filter).sort(ORDER[status]).limit(MAX_LISTED)
  const lines = tickets.map(describeTicket)
  while (lines.join('\n').length > MAX_LIST_LENGTH) lines.pop()
  if (lines.length < count) lines.push(`and ${count - lines.length} more`)
  const embed = new EmbedBuilder()
    .setTitle(status === 'open' ? 'Open tickets' : 'Closed tickets')
    .setColor(0x5865f2)
    .setDescription(lines.join('\n'))
  return { embeds: [embed] }
}

/** Find the ticket that a subcommand is about: the one of this thread, or the picked one */
function findTicket({ channelId, guild, options }, subcommand) {
  if (subcommand !== 'reopen') return Ticket.findOne({ guildId: guild.id, threadId: channelId })
  const number = Number(options.getString('ticket').replace('#', ''))
  return Number.isInteger(number) ? Ticket.findOne({ guildId: guild.id, number }) : null
}

async function run(interaction, subcommand) {
  const { guild, member, options } = interaction
  const ticket = await findTicket(interaction, subcommand)
  if (!ticket) {
    const problem =
      subcommand === 'reopen' ? "That ticket doesn't exist. Pick one from the list." : NOT_A_TICKET
    return { problem }
  }
  const result = await act(guild, ticket.id, subcommand, {
    member,
    via: 'discord',
    reason: options.getString('reason')?.trim(),
    userId: options.getUser('user')?.id,
  })
  return { ...result, ticketId: ticket.id }
}

const userOption = (description) => (option) =>
  option.setName('user').setDescription(description).setRequired(true)

module.exports = {
  // Visible to everyone, because members can close their own ticket. `act` checks each action
  data: new SlashCommandBuilder()
    .setName('ticket')
    .setDescription('Close, claim and reopen private tickets, and choose who is in them')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((subcommand) =>
      subcommand
        .setName('close')
        .setDescription('Close this ticket and save its transcript')
        .addStringOption((option) =>
          option
            .setName('reason')
            .setDescription('Why it is closed. Everyone in the ticket sees it')
            .setMaxLength(MAX_REASON_LENGTH)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('claim').setDescription('Show that you are handling this ticket')
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('unclaim').setDescription('Leave this ticket to other staff')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('reopen')
        .setDescription('Open a closed ticket again')
        .addStringOption((option) =>
          option
            .setName('ticket')
            .setDescription('The ticket, or its number')
            .setRequired(true)
            .setAutocomplete(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('add')
        .setDescription('Let someone else see and write in this ticket')
        .addUserOption(userOption('The person to add'))
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('remove')
        .setDescription('Take someone out of this ticket')
        .addUserOption(userOption('The person to remove'))
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('list')
        .setDescription('List the tickets that you can answer')
        .addStringOption((option) =>
          option
            .setName('status')
            .setDescription('Which tickets to show (default: open)')
            .addChoices({ name: 'open', value: 'open' }, { name: 'closed', value: 'closed' })
        )
    ),

  async autocomplete(interaction) {
    const filter = getConnectionStatus() && (await getStaffFilter(interaction.member))
    if (!filter) return interaction.respond([])
    const typed = interaction.options.getFocused().toLowerCase()
    const tickets = await Ticket.find({ ...filter, status: 'closed' })
      .select('number openerName subject')
      .sort(ORDER.closed)
      .lean()
    await interaction.respond(
      tickets
        .map(({ number, openerName, subject }) => ({
          name: `#${formatNumber(number)} ${openerName}: ${subject}`.slice(0, 100),
          value: String(number),
        }))
        .filter(({ name }) => name.toLowerCase().includes(typed))
        .slice(0, MAX_SUGGESTIONS)
    )
  },

  async execute(interaction) {
    const { guild, options, user } = interaction
    const subcommand = options.getSubcommand()
    logger.info({ guildId: guild.id, subcommand, userId: user.id }, 'Ticket command used')
    await runCommand(
      interaction,
      async (reply) => {
        // During a Discord outage every channel and role would look deleted
        if (!getConnectionStatus() || !guild.available) return reply(UNAVAILABLE)
        if (subcommand === 'list') {
          const answer = await list(interaction)
          await interaction.editReply(typeof answer === 'string' ? { content: answer } : answer)
          return
        }
        const { answer, problem, isClosed, ticketId } = await run(interaction, subcommand)
        await reply(problem ?? answer)
        if (isClosed) await lockClosedThread(guild, ticketId)
      },
      { unavailable: UNAVAILABLE }
    )
  },

  handleComponent,
}
