const { randomBytes } = require('node:crypto')
const {
  ChannelType,
  EmbedBuilder,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} = require('discord.js')
const logger = require('../../logger')
const { getConnectionStatus } = require('../../utils/database')
const { wasDeleted } = require('../../utils/discordErrors')
const { isUsableEmoji } = require('../../utils/discordHelpers')
const { formatDays } = require('../../utils/duration')
const {
  getTicketsAsync,
  updateTicketTypeAsync,
  updateTicketsAsync,
} = require('../../utils/guildSettings')
const { runCommand } = require('../../utils/runCommand')
const {
  UNAVAILABLE,
  getPanelChannelProblem,
  getTranscriptChannelProblem,
  syncPanel,
} = require('../../utils/ticket')

const MAX_TYPES = 10
const MAX_STAFF_ROLES = 10
// Discord adds the members of a mentioned role to a private thread only below this
const LARGE_ROLE_MEMBERS = 100
const TYPES_PER_MESSAGE = 5 // Ten long ones don't fit in the 6,000 characters of one message

const NO_SUCH_TYPE = "That ticket type doesn't exist. Pick one from the list."
const ADD_A_TYPE = 'Add a ticket type first with `/ticket-settings type-add`.'
const ONLY_MANAGERS =
  'Anyone who can manage threads in that channel can also see every ticket, so check who can.'

/** Save a change of the types, and show it on the panel */
async function saveAndSync(guild, save, answer) {
  await save
  const { problem } = await syncPanel(guild)
  return problem ? `${answer} The panel didn't change: ${problem}` : answer
}

/** Check the options that `type-add` and `type-edit` share */
async function getTypeProblem(guild, { name, emoji }) {
  if (name === '') return "The name can't be empty."
  if (emoji && !(await isUsableEmoji(guild, emoji))) {
    return "I can't use that emoji. Pick a standard one or one from this server."
  }
}

const readTypeOptions = (options) =>
  Object.fromEntries(
    ['name', 'description', 'emoji']
      .map((name) => [name, options.getString(name)?.trim()])
      .filter(([, value]) => value !== undefined)
  )

/** Subcommands that change one type. They get it from the `type` option */
const typeSubcommands = {
  async 'type-edit'({ guild, options }, type) {
    const changes = readTypeOptions(options)
    if (Object.keys(changes).length === 0) return 'Give at least one option to change.'
    const problem = await getTypeProblem(guild, changes)
    if (problem) return problem
    return saveAndSync(
      guild,
      updateTicketTypeAsync(guild.id, type.id, changes),
      `Saved **${changes.name ?? type.name}**.`
    )
  },

  async 'type-remove'({ guild }, type) {
    return saveAndSync(
      guild,
      updateTicketsAsync(guild.id, { types: { id: type.id } }, '$pull'),
      `Removed **${type.name}**. Its open tickets stay open, and only members with Manage Server can work on them.`
    )
  },

  async 'staff-role'({ guild, options }, { id, name, staffRoleIds }) {
    const role = options.getRole('role')
    const change = (roleIds, operator) =>
      updateTicketTypeAsync(guild.id, id, { staffRoleIds: roleIds }, operator)
    // Discord's role picker doesn't show deleted roles, so nobody could remove them
    const deletedIds = staffRoleIds.filter((roleId) => !guild.roles.cache.has(roleId))
    if (deletedIds.length > 0) await change({ $in: deletedIds }, '$pull')
    const others = staffRoleIds.filter(
      (roleId) => roleId !== role.id && !deletedIds.includes(roleId)
    )

    if (options.getString('action') === 'remove') {
      await change(role.id, '$pull')
      const warning =
        others.length === 0 ? " No staff role is left, so members can't open this type." : ''
      return `Members with ${role} can no longer answer **${name}** tickets.${warning}`
    }
    if (role.id === guild.id) return "The staff role can't be @everyone."
    if (others.length >= MAX_STAFF_ROLES) {
      return 'A type can have up to 10 staff roles. Remove one first.'
    }
    await change(role.id, '$addToSet')
    return `Members with ${role} can answer **${name}** tickets.`
  },
}

const describeAutoClose = (days) =>
  `after ${formatDays(days)} without a message, with a warning ${days === 1 ? 12 : 24} hours before`

/** Subcommands for the whole server. They get its ticket settings */
const subcommands = {
  async 'type-add'({ guild, options }, { types, panelChannelId }) {
    const role = options.getRole('staff-role')
    const fields = readTypeOptions(options)
    // shortcut: two types added at the same moment, here and in the web panel, can pass the limit
    // by one. Check it in the update if that ever matters
    if (types.length >= MAX_TYPES) return 'You can have up to 10 ticket types. Remove one first.'
    if (role.id === guild.id) return "The staff role can't be @everyone."
    const problem = await getTypeProblem(guild, fields)
    if (problem) return problem
    const type = { id: randomBytes(6).toString('hex'), ...fields, staffRoleIds: [role.id] }
    const hint = panelChannelId
      ? ''
      : ' Post the message members click with `/ticket-settings panel`.'
    return saveAndSync(
      guild,
      updateTicketsAsync(guild.id, { types: type }, '$push'),
      `Added **${type.name}**, answered by ${role}.${hint}`
    )
  },

  async panel({ guild, options }, { types }) {
    const { id: panelChannelId } = options.getChannel('channel')
    const title = options.getString('title')?.trim()
    const description = options.getString('description')?.trim()
    if (types.length === 0) return ADD_A_TYPE
    if (title === '') return "The title can't be empty."
    const channelProblem = getPanelChannelProblem(guild, panelChannelId)
    if (channelProblem) return channelProblem
    await updateTicketsAsync(guild.id, {
      panelChannelId,
      ...(title && { panelTitle: title }),
      ...(description !== undefined && { panelDescription: description }),
    })
    const { problem, result } = await syncPanel(guild)
    if (problem) return problem
    const place = result === 'Moved' ? 'to' : 'in'
    return `${result} the ticket panel ${place} <#${panelChannelId}>. ${ONLY_MANAGERS}`
  },

  async transcripts({ guild, options }) {
    const transcriptChannelId = options.getChannel('channel')?.id ?? null
    const problem = transcriptChannelId && getTranscriptChannelProblem(guild, transcriptChannelId)
    if (problem) return problem
    await updateTicketsAsync(guild.id, { transcriptChannelId })
    if (!transcriptChannelId) return 'Transcripts are off.'
    const isPublic = guild.channels.cache
      .get(transcriptChannelId)
      .permissionsFor(guild.roles.everyone)
      .has(PermissionFlagsBits.ViewChannel)
    const warning = isPublic
      ? ' Everyone can see that channel, so pick a private one if your tickets are private.'
      : ''
    return `Transcripts go to <#${transcriptChannelId}>.${warning}`
  },

  async limit({ guild, options }) {
    const maxOpenPerMember = options.getInteger('count')
    await updateTicketsAsync(guild.id, { maxOpenPerMember })
    return `Members can have ${maxOpenPerMember} open ${maxOpenPerMember === 1 ? 'ticket' : 'tickets'}.`
  },

  async 'auto-close'({ guild, options }) {
    const autoCloseDays = options.getInteger('days')
    await updateTicketsAsync(guild.id, { autoCloseDays })
    return autoCloseDays === 0
      ? 'Inactive tickets stay open.'
      : `Tickets close ${describeAutoClose(autoCloseDays)}.`
  },
}

const warning = (problem) => (problem ? `\n⚠️ ${problem}` : '')

async function wasPanelDeleted(guild, { panelMessageId, panelPostedChannelId }) {
  try {
    await guild.channels.cache
      .get(panelPostedChannelId)
      ?.messages.fetch({ message: panelMessageId, force: true })
    return false
  } catch (error) {
    if (wasDeleted(error)) return true
    throw error
  }
}

async function describePanel(guild, settings) {
  const { panelChannelId, panelMessageId, panelPostedChannelId, panelProblem } = settings
  if (!panelChannelId) return 'Not posted'
  const problem = getPanelChannelProblem(guild, panelChannelId)
  if (problem) return `<#${panelChannelId}>${warning(problem)}`
  if (!panelMessageId) return `<#${panelChannelId}>, not posted${warning(panelProblem)}`
  if (await wasPanelDeleted(guild, settings)) {
    return `<#${panelChannelId}>${warning('The post was deleted. Post it again with `/ticket-settings panel`.')}`
  }
  const url = `https://discord.com/channels/${guild.id}/${panelPostedChannelId}/${panelMessageId}`
  return `<#${panelChannelId}>, [Open post](${url})${warning(panelProblem)}`
}

function describeTranscripts(guild, { transcriptChannelId }) {
  if (!transcriptChannelId) return 'Off'
  const problem = getTranscriptChannelProblem(guild, transcriptChannelId)
  const effect = problem && `${problem} Tickets can't be closed until this works.`
  return `<#${transcriptChannelId}>${warning(effect)}`
}

/** @returns {Promise<Set<string>>} IDs of the roles that Discord doesn't add to a ticket */
async function findLargeRoles(guild) {
  try {
    const counts = await guild.roles.fetchMemberCounts()
    return new Set(counts.filter((count) => count >= LARGE_ROLE_MEMBERS).keys())
  } catch (error) {
    // The other settings are still worth showing
    logger.warn({ guildId: guild.id, error: error.message }, 'Could not count the members of roles')
    return new Set()
  }
}

function describeType(guild, { description, staffRoleIds }, panelChannel, largeRoleIds) {
  const mention = (roleId) => `<@&${roleId}>`
  const roles = staffRoleIds.map((roleId) => guild.roles.cache.get(roleId)).filter(Boolean)
  const canPingAll = (panelChannel ?? guild.channels.cache.first())
    ?.permissionsFor(guild.members.me)
    .has(PermissionFlagsBits.MentionEveryone)
  const silent = canPingAll ? [] : roles.filter(({ mentionable }) => !mentionable)
  const list = staffRoleIds.map((roleId) => {
    if (!guild.roles.cache.has(roleId)) return `${mention(roleId)} (deleted)`
    return largeRoleIds.has(roleId) ? `${mention(roleId)} (100+ members)` : mention(roleId)
  })
  const problems = [
    roles.length === 0 && "No staff role is left, so members can't open this type.",
    silent.length > 0 &&
      `I can't ping ${silent.map(({ id }) => mention(id)).join(', ')}, so its members don't see new tickets. Allow everyone to mention it, or give me Mention Everyone.`,
    roles.some(({ id }) => largeRoleIds.has(id)) &&
      "Discord doesn't add roles with 100 or more members to tickets, so those members don't see new ones. Use smaller roles.",
  ]
  return `${description && `${description}\n`}Staff: ${list.join(', ') || 'None'}${problems.map(warning).join('')}`
}

/** @returns {Promise<EmbedBuilder[]>} One for each message */
async function buildStatus(guild, settings) {
  const { types, autoCloseDays, maxOpenPerMember, panelDescription, panelTitle } = settings
  const general = new EmbedBuilder()
    .setTitle('Ticket settings')
    .setColor(0x5865f2)
    .setDescription(`**${panelTitle}**\n${panelDescription}`)
    .addFields(
      { name: 'Panel', value: await describePanel(guild, settings) },
      { name: 'Transcripts', value: describeTranscripts(guild, settings) },
      { name: 'Open tickets per member', value: String(maxOpenPerMember), inline: true },
      {
        name: 'Automatic closing',
        value: autoCloseDays === 0 ? 'Off' : describeAutoClose(autoCloseDays).replace('a', 'A'),
        inline: true,
      }
    )
  const createTypes = () => new EmbedBuilder().setTitle('Ticket types').setColor(0x5865f2)
  if (types.length === 0) {
    const text = 'None. Members can only open tickets after you add a type.'
    return [general, createTypes().setDescription(text)]
  }
  const panelChannel = guild.channels.cache.get(settings.panelChannelId)
  const largeRoleIds = await findLargeRoles(guild)
  const fields = types.map((type) => ({
    name: [type.emoji, type.name].filter(Boolean).join(' '),
    value: describeType(guild, type, panelChannel, largeRoleIds),
  }))
  const embeds = [general]
  while (fields.length > 0) {
    embeds.push(createTypes().addFields(fields.splice(0, TYPES_PER_MESSAGE)))
  }
  return embeds
}

async function showStatus(interaction, settings) {
  const [first, ...rest] = await buildStatus(interaction.guild, settings)
  await interaction.editReply({ embeds: [first] })
  for (const embed of rest) {
    await interaction.followUp({ embeds: [embed], flags: MessageFlags.Ephemeral })
  }
}

async function run(interaction, settings) {
  const { guild, options } = interaction
  const subcommand = options.getSubcommand()
  if (subcommands[subcommand]) return subcommands[subcommand](interaction, settings)
  const value = options.getString('type').trim()
  // The name works too, for admins who type it without picking a suggestion
  const { types } = settings
  const type = types.find(({ id }) => id === value) ?? types.find(({ name }) => name === value)
  return type ? typeSubcommands[subcommand](interaction, type) : NO_SUCH_TYPE
}

const typeOption = (option) =>
  option.setName('type').setDescription('The ticket type').setRequired(true).setAutocomplete(true)

const addTypeTexts = (subcommand) =>
  subcommand
    .addStringOption((option) =>
      option
        .setName('description')
        .setDescription('The text under the name, shown if there are several types')
        .setMaxLength(100)
    )
    .addStringOption((option) =>
      option.setName('emoji').setDescription('A standard emoji, or one from this server')
    )

const nameOption = (required) => (option) =>
  option
    .setName('name')
    .setDescription('What the ticket is about, such as Support')
    .setRequired(required)
    .setMaxLength(80)

module.exports = {
  data: new SlashCommandBuilder()
    .setName('ticket-settings')
    .setDescription('Choose how members open tickets and who answers them')
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((subcommand) =>
      subcommand.setName('status').setDescription('Show every ticket setting and any problems')
    )
    .addSubcommand((subcommand) =>
      addTypeTexts(
        subcommand
          .setName('type-add')
          .setDescription('Add a ticket type')
          .addStringOption(nameOption(true))
          .addRoleOption((option) =>
            option
              .setName('staff-role')
              .setDescription('The role that answers these tickets')
              .setRequired(true)
          )
      )
    )
    .addSubcommand((subcommand) =>
      addTypeTexts(
        subcommand
          .setName('type-edit')
          .setDescription('Change the name, description or emoji of a ticket type')
          .addStringOption(typeOption)
          .addStringOption(nameOption(false))
      )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('type-remove')
        .setDescription('Remove a ticket type. Its open tickets stay open')
        .addStringOption(typeOption)
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('staff-role')
        .setDescription('Let members with a role answer a ticket type, or stop that')
        .addStringOption(typeOption)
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
        .setName('panel')
        .setDescription('Post the message members click to open a ticket, or move it')
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('The channel. Tickets become private threads in it')
            .setRequired(true)
            .addChannelTypes(ChannelType.GuildText)
        )
        .addStringOption((option) =>
          option
            .setName('title')
            .setDescription('The title of the message (default: no change)')
            .setMaxLength(100)
        )
        .addStringOption((option) =>
          option
            .setName('description')
            .setDescription('The text under the title (default: no change)')
            .setMaxLength(2000)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('transcripts')
        .setDescription('Choose where closed tickets are saved')
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('A private staff channel. Leave it empty to turn transcripts off')
            .addChannelTypes(ChannelType.GuildText)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('limit')
        .setDescription('Set how many open tickets a member can have')
        .addIntegerOption((option) =>
          option
            .setName('count')
            .setDescription('From 1 to 5')
            .setRequired(true)
            .setMinValue(1)
            .setMaxValue(5)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('auto-close')
        .setDescription('Close tickets in which nobody writes')
        .addIntegerOption((option) =>
          option
            .setName('days')
            .setDescription('The days without a message, up to 30. 0 turns this off')
            .setRequired(true)
            .setMinValue(0)
            .setMaxValue(30)
        )
    ),

  async autocomplete(interaction) {
    if (!getConnectionStatus()) return interaction.respond([])
    const typed = interaction.options.getFocused().toLowerCase()
    const { types } = await getTicketsAsync(interaction.guildId)
    await interaction.respond(
      types
        .filter(({ name }) => name.toLowerCase().includes(typed))
        .map(({ id, name }) => ({ name, value: id }))
    )
  },

  async execute(interaction) {
    const { guild, options, user } = interaction
    const subcommand = options.getSubcommand()
    logger.info({ guildId: guild.id, subcommand, userId: user.id }, 'Ticket settings command used')
    await runCommand(
      interaction,
      async () => {
        // During a Discord outage every channel and role would look deleted
        if (!guild.available) return UNAVAILABLE
        const settings = await getTicketsAsync(guild.id)
        return subcommand === 'status'
          ? showStatus(interaction, settings)
          : run(interaction, settings)
      },
      { unavailable: UNAVAILABLE }
    )
  },
}
