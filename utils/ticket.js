/**
 * @fileoverview Private tickets between members and staff. Messages stay in Discord, and the ticket
 * in MongoDB only says what state it is in. Commands, buttons and requests from the web panel all
 * go through `act`, which checks the person and runs one action at a time per ticket.
 */

const {
  ButtonStyle,
  ChannelType,
  ComponentType,
  DiscordAPIError,
  MessageFlags,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  TextInputStyle,
  ThreadAutoArchiveDuration,
  escapeMarkdown,
} = require('discord.js')
const { isObjectIdOrHexString } = require('mongoose')
const logger = require('../logger')
const GuildSettings = require('../models/GuildSettings')
const Ticket = require('../models/Ticket')
const { fetchMember } = require('./autorole')
const { getConnectionStatus } = require('./database')
const { getTicketsAsync, updateTicketsAsync } = require('./guildSettings')
const { fetchMembers } = require('./leveling')
const { deletePost, toDiscordEmoji, wasDeleted } = require('./roleMenu')
const { runInOrder } = require('./runInOrder')
const { MAX_RUNS, cancelJobs, registerJobHandler, scheduleJob } = require('./scheduler')
const { buildTranscript } = require('./transcript')

const PANEL_JOB_TYPE = 'ticket-panel'
const REQUEST_JOB_TYPE = 'ticket-request'
const SWEEP_INTERVAL_MS = 5 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const KEEP_MS = 90 * DAY_MS
const KEEP_AFTER_LEAVING_MS = 30 * DAY_MS
const RECENT_MESSAGES = 50 // Enough to skip what the bot wrote after the last person
const MAX_EVENTS = 100
const MAX_BATCH = 100 // Discord's limit for messages in one request
const MAX_REASON_LENGTH = 500
const MAX_FILES = 3 // Discord takes 25 MiB in one message, and a file has up to 8
const PANEL_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.CreatePrivateThreads,
  PermissionFlagsBits.SendMessagesInThreads,
  PermissionFlagsBits.ManageThreads,
]
const TRANSCRIPT_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.AttachFiles,
]

const UNAVAILABLE = 'Tickets are unavailable right now. Try again later.'
const NOT_A_TICKET = 'Use this inside a ticket.'
const NOT_STAFF = 'Only staff can do that.'
const CLOSED = 'This ticket is closed. Reopen it first.'
const CANT_OPEN = "I can't open tickets in that channel. Ask an admin to check my permissions."
const NOT_ALLOWED = "Discord didn't let me do that. Ask an admin to check my permissions."
const GONE = 'The thread of this ticket was deleted, so the ticket is closed.'

const formatDays = (count) => (count === 1 ? '1 day' : `${count} days`)

/**
 * Check if a channel is the private thread of a ticket, without MongoDB
 * @param {import('discord.js').Channel} channel
 * @returns {boolean}
 */
const isTicketThread = (channel) =>
  channel.type === ChannelType.PrivateThread && channel.ownerId === channel.client.user.id

// Discord understood the request and said no, so trying again won't help. Lower codes are timeouts
const isRefusal = (error) => error instanceof DiscordAPIError && error.code >= 10_000

/** The web panel shows problems as plain text, which can't contain a channel mention */
function toPlainText(guild, text) {
  return text.replace(/<#(\d+)>/g, (mention, id) => {
    const channel = guild.channels.cache.get(id)
    return channel ? `#${channel.name}` : 'that channel'
  })
}

/**
 * Explain why the bot can't use a channel
 * @param {import('discord.js').Guild} guild
 * @param {string} channelId
 * @param {bigint[]} needed - Permissions
 * @returns {string|null}
 */
function getChannelProblem(guild, channelId, needed) {
  const channel = guild.channels.cache.get(channelId)
  if (!channel) return `I can't use <#${channelId}>, because it was deleted.`
  const missing = channel.permissionsFor(guild.members.me).missing(needed)
  if (missing.length === 0) return null
  const names = missing.map((name) => name.replace(/([a-z])([A-Z])/g, '$1 $2'))
  return `I can't use <#${channelId}>, because I need these permissions there: ${names.join(', ')}.`
}

const getPanelChannelProblem = (guild, channelId) =>
  getChannelProblem(guild, channelId, PANEL_PERMISSIONS)

const getTranscriptChannelProblem = (guild, channelId) =>
  getChannelProblem(guild, channelId, TRANSCRIPT_PERMISSIONS)

const withEmoji = ({ emoji }) => emoji && { emoji: toDiscordEmoji(emoji) }

/** Draw the message that members click to open a ticket */
function renderPanel({ types, panelTitle, panelDescription }) {
  const embeds = [
    {
      title: panelTitle,
      ...(panelDescription && { description: panelDescription }),
      color: 0x5865f2,
    },
  ]
  if (types.length === 0) return { embeds, components: [] }
  const [type] = types
  const component =
    types.length === 1
      ? {
          type: 2,
          style: ButtonStyle.Primary,
          label: type.name,
          custom_id: `ticket:open:${type.id}`,
          ...withEmoji(type),
        }
      : {
          type: 3,
          custom_id: 'ticket:open',
          placeholder: 'Pick what your ticket is about',
          options: types.map((option) => ({
            label: option.name,
            value: option.id,
            ...(option.description && { description: option.description }),
            ...withEmoji(option),
          })),
        }
  return { embeds, components: [{ type: 1, components: [component] }] }
}

/** Change the posted panel. Returns false if someone deleted it */
async function editPanel(guild, { channelId, messageId }, settings) {
  const channel = guild.channels.cache.get(channelId)
  if (!channel) return false
  try {
    await channel.messages.edit(messageId, renderPanel(settings))
    return true
  } catch (error) {
    if (wasDeleted(error)) return false
    throw error
  }
}

async function drawPanel(guild, settings) {
  const { types, panelChannelId, panelMessageId, panelPostedChannelId } = settings
  const oldPost = { channelId: panelPostedChannelId, messageId: panelMessageId }
  if (!panelChannelId) {
    await deletePost(guild, oldPost)
    await updateTicketsAsync(guild.id, { panelMessageId: null, panelPostedChannelId: null })
    return {}
  }
  const isHere = panelMessageId && panelPostedChannelId === panelChannelId
  if (isHere && (await editPanel(guild, oldPost, settings))) return { result: 'Updated' }

  if (types.length === 0) {
    return { problem: 'Add a ticket type first with `/ticket-settings type-add`.' }
  }
  const problem = getPanelChannelProblem(guild, panelChannelId)
  if (problem) return { problem }
  const channel = guild.channels.cache.get(panelChannelId)
  const { id: messageId } = await channel.send(renderPanel(settings))
  await updateTicketsAsync(guild.id, {
    panelMessageId: messageId,
    panelPostedChannelId: panelChannelId,
  })
  if (!panelMessageId || isHere) return { result: 'Posted' }
  await deletePost(guild, oldPost)
  return { result: 'Moved' }
}

function explainPanelRefusal(error, channelId) {
  // Everything else in the panel is checked before it is saved
  if (error.code === RESTJSONErrorCodes.InvalidFormBodyOrContentType) {
    return "Discord didn't accept it. Check the emoji of each ticket type."
  }
  return `I can't post the panel in <#${channelId}>. Check my permissions there.`
}

/**
 * Post, move or change the panel, so that it matches the settings. Safe to repeat
 * @param {import('discord.js').Guild} guild
 * @returns {Promise<{result?: 'Posted'|'Moved'|'Updated', problem?: string}>}
 */
function syncPanel(guild) {
  return runInOrder(`ticket panel ${guild.id}`, async () => {
    const settings = await getTicketsAsync(guild.id)
    let answer
    try {
      answer = await drawPanel(guild, settings)
    } catch (error) {
      if (!isRefusal(error)) throw error
      answer = { problem: explainPanelRefusal(error, settings.panelChannelId) }
      logger.warn({ guildId: guild.id, error: error.message }, 'Ticket panel not posted')
    }
    const panelProblem = answer.problem ? toPlainText(guild, answer.problem) : null
    if (panelProblem !== settings.panelProblem) await updateTicketsAsync(guild.id, { panelProblem })
    return answer
  })
}

/**
 * Find a ticket by its ID
 * @param {string} guildId
 * @param {string} ticketId
 * @returns {Promise<Object|null>}
 */
async function findTicket(guildId, ticketId) {
  return isObjectIdOrHexString(ticketId) ? Ticket.findOne({ _id: ticketId, guildId }) : null
}

/**
 * Apply a change if the ticket still matches the filter. Any request from the web panel is done or
 * out of date after that
 * @returns {Promise<Object|null>} The changed ticket, or null if something else changed it first
 */
function change(filter, changes, event) {
  return Ticket.findOneAndUpdate(
    filter,
    {
      $set: { ...changes, request: null, problem: null },
      $push: { events: { $each: [{ ...event, at: new Date() }], $slice: -MAX_EVENTS } },
    },
    { returnDocument: 'after' }
  )
}

const closedBy = ({ id, name }, closeReason) => ({
  status: 'closed',
  closedAt: new Date(),
  closedBy: { id, name },
  closeReason,
  deleteAt: new Date(Date.now() + KEEP_MS),
})

const getBotActor = ({ client: { user } }) => ({ id: user.id, name: user.username, via: 'auto' })

/** Close a ticket whose thread someone deleted. There is nothing left to save */
async function closeWithoutThread(guild, { _id, number }) {
  const { via, ...by } = getBotActor(guild)
  const changes = closedBy(by, 'The thread was deleted.')
  const closed = await change({ _id, status: 'open' }, changes, { action: 'closed', by, via })
  if (!closed) return
  logger.warn(
    { guildId: guild.id, ticketId: String(_id), number },
    'A ticket was closed without a transcript, because its thread was deleted'
  )
}

/** Get the thread, also if it is archived. Throws if it was deleted */
const findThread = (guild, { threadId }) => guild.channels.fetch(threadId)

/**
 * Work on a ticket. One task at a time, and each one reads the ticket first
 * @param {import('discord.js').Guild} guild
 * @param {string} ticketId
 * @param {(ticket: Object) => Promise<Object|undefined>} task - Its own errors about other channels
 * must not get out, because an unknown channel means that the thread was deleted
 * @returns {Promise<{answer?: string, problem?: string}>}
 */
function withTicket(guild, ticketId, task) {
  return runInOrder(`ticket ${ticketId}`, async () => {
    const ticket = await findTicket(guild.id, ticketId)
    if (!ticket) return { problem: NOT_A_TICKET }
    try {
      return (await task(ticket)) ?? {}
    } catch (error) {
      if (!isRefusal(error)) throw error
      if (error.code === RESTJSONErrorCodes.UnknownChannel) {
        await closeWithoutThread(guild, ticket)
        return { problem: GONE }
      }
      logger.warn({ guildId: guild.id, ticketId, error: error.message }, 'Discord refused a change')
      return { problem: NOT_ALLOWED }
    }
  })
}

const hasRoleFor = ({ staffRoleIds }, member) => member.roles.cache.hasAny(...staffRoleIds)
const isManager = (member) => member.permissions.has(PermissionFlagsBits.ManageGuild)

/**
 * Work out what a person is in a ticket. If its type was removed, only managers are staff
 * @param {{ticket: Object, type: Object|undefined, member: import('discord.js').GuildMember}} context
 * @returns {{isStaff: boolean, isOpener: boolean}}
 */
function getAccess({ ticket, type, member }) {
  return {
    isStaff: isManager(member) || Boolean(type && hasRoleFor(type, member)),
    isOpener: ticket.openerId === member.id,
  }
}

async function findType(guildId, typeId) {
  const { types } = await getTicketsAsync(guildId)
  return types.find(({ id }) => id === typeId)
}

/**
 * Find out which tickets a member is staff for
 * @returns {Promise<Object|null>} A filter for the tickets, or null if there are none
 */
async function getStaffFilter(member) {
  const guildId = member.guild.id
  if (isManager(member)) return { guildId }
  const { types } = await getTicketsAsync(guildId)
  const typeIds = types.filter((type) => hasRoleFor(type, member)).map(({ id }) => id)
  return typeIds.length > 0 ? { guildId, typeId: { $in: typeIds } } : null
}

/**
 * Write in the thread what happened. The change is saved by then, so a problem is only logged
 * @param {import('discord.js').ThreadChannel} thread
 * @param {string} content
 * @param {string[]} [pinged] - User IDs
 */
async function postNote(thread, content, pinged) {
  try {
    await thread.send({
      content,
      allowedMentions: pinged ? { users: pinged } : { parse: [] },
    })
  } catch (error) {
    if (error.code === RESTJSONErrorCodes.UnknownChannel) throw error
    logger.warn(
      { guildId: thread.guildId, threadId: thread.id, error: error.message },
      'Could not write in a ticket'
    )
  }
}

/** Read every message of a thread, the oldest first */
async function readMessages(thread) {
  const messages = []
  let batch
  do {
    const before = messages.at(-1)?.id
    batch = await thread.messages.fetch({ limit: MAX_BATCH, before, cache: false })
    messages.push(...batch.values())
  } while (batch.size === MAX_BATCH)
  return messages.reverse()
}

/**
 * Post the transcript, if the server keeps them
 * @returns {Promise<string|null>} Why it could not be posted
 */
async function saveTranscript(guild, ticket, thread, actor, reason) {
  const { transcriptChannelId } = await getTicketsAsync(guild.id)
  if (!transcriptChannelId) return null
  const cantSave = `I can't save the transcript in <#${transcriptChannelId}>, so this ticket stays open. Ask an admin to check my permissions there.`
  if (getTranscriptChannelProblem(guild, transcriptChannelId)) return cantSave
  // Without this permission Discord sends an empty list instead of an error
  if (!thread.permissionsFor(guild.members.me).has(PermissionFlagsBits.ReadMessageHistory)) {
    return `I can't read the messages of this ticket, so it stays open. Ask an admin to check my permissions in <#${thread.parentId}>.`
  }

  const number = formatNumber(ticket.number)
  const title = `Ticket #${number}: ${ticket.subject}`
  const pages = buildTranscript(title, await readMessages(thread))
  const files = pages.map((page, index) => ({
    attachment: Buffer.from(page),
    name: `ticket-${number}${pages.length > 1 ? `-${index + 1}` : ''}.html`,
  }))
  const channel = guild.channels.cache.get(transcriptChannelId)
  const content = `Ticket #${number} (${ticket.typeName}) from <@${ticket.openerId}>, closed by <@${actor.id}>.${describeReason(reason)}`
  try {
    while (files.length > 0) {
      await channel.send({
        content,
        files: files.splice(0, MAX_FILES),
        allowedMentions: { parse: [] },
      })
    }
  } catch (error) {
    if (!isRefusal(error)) throw error
    logger.warn({ guildId: guild.id, error: error.message }, 'Could not save a transcript')
    return cantSave
  }
  return null
}

const describeReason = (reason) => (reason ? ` Reason: ${reason}` : '')

const toEvent = (action, { id, name, via }, userId = null) => ({
  action,
  by: { id, name },
  via,
  userId,
})

/**
 * What can be done with a ticket. Each one gets the ticket as it is now, and runs inside withTicket.
 * A problem is also shown in the web panel, so it has names instead of mentions
 */
const actions = {
  async claim(guild, { _id, threadId }, actor) {
    const { id, name } = actor
    const filter = { _id, status: 'open', claimedBy: null }
    const claimed = await change(filter, { claimedBy: { id, name } }, toEvent('claimed', actor))
    if (!claimed) {
      const { claimedBy, status } = await Ticket.findById(_id)
      if (status !== 'open') return { problem: CLOSED }
      const who = claimedBy.id === id ? 'You' : claimedBy.name
      return { problem: `${who} already claimed this.` }
    }
    await postNote(await findThread(guild, { threadId }), `<@${id}> is handling this ticket.`)
    return { answer: 'You claimed this ticket.' }
  },

  async unclaim(guild, { _id, claimedBy, status, threadId }, actor) {
    if (status !== 'open') return { problem: CLOSED }
    if (!claimedBy) return { problem: 'Nobody has claimed this.' }
    await change({ _id, status }, { claimedBy: null }, toEvent('unclaimed', actor))
    await postNote(
      await findThread(guild, { threadId }),
      `<@${claimedBy.id}> no longer handles this ticket. It is open for other staff.`
    )
    return { answer: 'Nobody handles this ticket now.' }
  },

  async add(guild, { _id, status, threadId }, actor, { userId }) {
    if (status !== 'open') return { problem: CLOSED }
    const member = await fetchMember(guild, userId)
    if (!member) return { problem: "That user isn't in this server." }
    const thread = await findThread(guild, { threadId })
    if (!thread.permissionsFor(member).has(PermissionFlagsBits.ViewChannel)) {
      return {
        problem: `${member.displayName} can't see the channel of this ticket, so I can't add them.`,
      }
    }
    await wakeThread(thread)
    await thread.members.add(userId)
    await change({ _id, status }, {}, toEvent('added', actor, userId))
    await postNote(thread, `<@${actor.id}> added <@${userId}>.`)
    return { answer: `Added <@${userId}>.` }
  },

  async remove(guild, { _id, openerId, status, threadId }, actor, { userId }) {
    if (status !== 'open') return { problem: CLOSED }
    if (userId === openerId) {
      return { problem: "You can't remove the person who opened the ticket." }
    }
    const thread = await findThread(guild, { threadId })
    await wakeThread(thread)
    await thread.members.remove(userId)
    await change({ _id, status }, {}, toEvent('removed', actor, userId))
    await postNote(thread, `<@${actor.id}> removed <@${userId}>.`)
    return { answer: `Removed <@${userId}>.` }
  },

  /** With `quietSince`, the ticket stays open if someone writes before it is closed */
  async close(guild, ticket, actor, { reason, quietSince }) {
    if (ticket.status !== 'open') return { problem: 'This ticket is already closed.' }
    const thread = await findThread(guild, ticket)
    const problem = await saveTranscript(guild, ticket, thread, actor, reason)
    if (problem) return { problem }
    const filter = {
      _id: ticket._id,
      status: 'open',
      ...(quietSince && { lastActivityAt: quietSince }),
    }
    const closed = await change(filter, closedBy(actor, reason), toEvent('closed', actor))
    if (!closed) return {}
    await postNote(thread, `<@${actor.id}> closed this ticket.${describeReason(reason)}`)
    return { answer: 'Ticket closed.', isClosed: true }
  },

  async reopen(guild, { _id, openerId, status, threadId }, actor) {
    if (status !== 'closed') return { problem: 'This ticket is already open.' }
    const thread = await findThread(guild, { threadId })
    // First, so that a failure leaves a closed ticket that can be reopened again
    await thread.edit({ archived: false, locked: false })
    await change(
      { _id, status },
      {
        status: 'open',
        closedAt: null,
        closedBy: null,
        closeReason: '',
        deleteAt: null,
        lastActivityAt: new Date(),
        warnedAt: null,
      },
      toEvent('reopened', actor)
    )
    const note = `<@${openerId}>, <@${actor.id}> reopened this ticket. You can write here again.`
    await postNote(thread, note, [openerId])
    return { answer: `Reopened <#${threadId}>.` }
  },
}

/** Discord archives a quiet thread after a week, and allows no changes to its people then */
const wakeThread = (thread) => thread.archived && thread.edit({ archived: false })

/**
 * Do what a person asks for, if they may. Call `lockClosedThread` after the answer if `isClosed`
 * @param {import('discord.js').Guild} guild
 * @param {string} ticketId
 * @param {keyof actions} action
 * @param {Object} options
 * @param {import('discord.js').GuildMember} options.member - With the roles they have now
 * @param {'discord'|'web'} options.via
 * @param {string} [options.reason] - For `close`
 * @param {string|null} [options.userId] - For `add` and `remove`
 * @returns {Promise<{answer?: string, problem?: string, isClosed?: boolean}>}
 */
function act(guild, ticketId, action, { member, via, reason = '', userId = null }) {
  return withTicket(guild, ticketId, async (ticket) => {
    const type = await findType(guild.id, ticket.typeId)
    const { isOpener, isStaff } = getAccess({ ticket, type, member })
    if (!isStaff && !(action === 'close' && isOpener)) return { problem: NOT_STAFF }
    const actor = { id: member.id, name: member.displayName, via }
    return actions[action](guild, ticket, actor, { reason, userId })
  })
}

/**
 * Lock and archive the thread of a closed ticket. Comes after the answer, because a message opens an
 * archived thread again. If it fails, the next sweep tries again
 * @param {import('discord.js').Guild} guild
 * @param {string} ticketId
 */
async function lockClosedThread(guild, ticketId) {
  try {
    await withTicket(guild, ticketId, async (ticket) => {
      if (ticket.status !== 'closed') return
      const thread = await findThread(guild, ticket)
      await thread.edit({ locked: true, archived: true })
    })
  } catch (error) {
    logger.warn({ guildId: guild.id, ticketId, error: error.message }, 'Could not lock a ticket')
  }
}

const getLiveRoleIds = (guild, { staffRoleIds }) =>
  staffRoleIds.filter((roleId) => guild.roles.cache.has(roleId))

/** Check the thread of each ticket, because a deleted one must not keep a member at the limit */
async function findOpenTickets(guild, openerId) {
  const open = []
  for (const ticket of await Ticket.find({ guildId: guild.id, openerId, status: 'open' })) {
    const { problem } = await withTicket(guild, ticket.id, async (current) => {
      await findThread(guild, current)
    })
    if (problem !== GONE) open.push(ticket)
  }
  return open
}

/** Explain why a member can't open a ticket, or return null */
async function getOpenProblem({ channel, guild, user }, { types, maxOpenPerMember }, typeId) {
  const type = types.find(({ id }) => id === typeId)
  if (!type) return 'This kind of ticket is no longer available. Pick another one.'
  if (getLiveRoleIds(guild, type).length === 0) {
    return 'Nobody can answer this kind of ticket right now. Ask an admin to check its staff roles.'
  }
  const isOpen = { guildId: guild.id, openerId: user.id, status: 'open' }
  if ((await Ticket.countDocuments(isOpen)) >= maxOpenPerMember) {
    const open = await findOpenTickets(guild, user.id)
    if (open.length >= maxOpenPerMember) {
      const links = open.map(({ threadId }) => `<#${threadId}>`).join(', ')
      return `You already have ${open.length} open: ${links}.`
    }
  }
  return getPanelChannelProblem(guild, channel.id) && CANT_OPEN
}

/** Show the form, or explain why there is none. Discord allows a form only as the first answer */
async function askForDetails(interaction, [buttonTypeId]) {
  const { guild } = interaction
  const typeId = buttonTypeId ?? interaction.values[0]
  const refuse = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral })
  if (!getConnectionStatus() || !guild.available) return refuse(UNAVAILABLE)
  const settings = await getTicketsAsync(guild.id)
  const problem = await getOpenProblem(interaction, settings, typeId)
  if (problem) await refuse(problem)
  else {
    await interaction.showModal({
      customId: `ticket:form:${typeId}`,
      title: 'Open a ticket',
      components: [
        createTextInput('subject', 'Subject', { style: TextInputStyle.Short, maxLength: 100 }),
        createTextInput('details', 'Details', { style: TextInputStyle.Paragraph, maxLength: 1000 }),
      ],
    })
  }
  if (!buttonTypeId) await clearDropdown(interaction, settings)
}

const createTextInput = (customId, label, options) => ({
  type: ComponentType.Label,
  label,
  component: { type: ComponentType.TextInput, customId, required: true, ...options },
})

/** Discord keeps a member's pick until the dropdown is drawn again, and ignores the same pick */
async function clearDropdown({ guild, message }, settings) {
  try {
    await message.edit(renderPanel(settings))
  } catch (error) {
    logger.warn({ guildId: guild.id, error: error.message }, 'Could not redraw the ticket panel')
  }
}

/** Take the next number in one update, so that two tickets never get the same */
async function takeNumber(guildId) {
  const next = { $add: [{ $ifNull: ['$tickets.nextNumber', 1] }, 1] }
  const { tickets } = await GuildSettings.findOneAndUpdate(
    { guildId },
    [{ $set: { 'tickets.nextNumber': next } }],
    { returnDocument: 'after', updatePipeline: true }
  )
  return tickets.nextNumber - 1
}

const formatNumber = (number) => String(number).padStart(4, '0')

/** Write the first message. Its mention of the staff roles brings their members into the thread */
function renderFirstMessage({ id, openerId, subject, typeName }, details, roleIds) {
  const createButton = (action, label, style) => ({
    type: ComponentType.Button,
    style,
    label,
    custom_id: `ticket:${action}:${id}`,
  })
  return {
    content: `<@${openerId}>, your ticket is open. ${roleIds.map((roleId) => `<@&${roleId}>`).join(' ')} will answer here.`,
    embeds: [
      {
        title: subject,
        description: details,
        color: 0x5865f2,
        fields: [
          { name: 'Type', value: typeName, inline: true },
          { name: 'Opened by', value: `<@${openerId}>`, inline: true },
        ],
      },
    ],
    components: [
      {
        type: ComponentType.ActionRow,
        components: [
          createButton('close', 'Close', ButtonStyle.Danger),
          createButton('claim', 'Claim', ButtonStyle.Primary),
        ],
      },
    ],
    allowedMentions: { users: [openerId], roles: roleIds },
  }
}

async function createThread(channel, number, user) {
  return channel.threads.create({
    name: `ticket-${formatNumber(number)}-${user.username}`,
    type: ChannelType.PrivateThread,
    invitable: false,
    autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
  })
}

/** Store the ticket, and bring in the member and the staff. If a step fails, undo them all */
async function fillThread({ guild, member, user }, type, { details, number, subject, thread }) {
  const by = { id: user.id, name: member.displayName }
  const now = new Date()
  try {
    const ticket = await Ticket.create({
      guildId: guild.id,
      number,
      typeId: type.id,
      typeName: type.name,
      threadId: thread.id,
      openerId: user.id,
      openerName: by.name,
      subject,
      lastActivityAt: now,
      events: [{ action: 'opened', by, via: 'discord', at: now }],
    })
    await thread.members.add(user.id)
    await thread.send(renderFirstMessage(ticket, details, getLiveRoleIds(guild, type)))
  } catch (error) {
    const undone = await Promise.allSettled([
      Ticket.deleteOne({ threadId: thread.id }),
      thread.delete(),
    ])
    for (const { reason } of undone.filter(({ status }) => status === 'rejected')) {
      logger.warn({ guildId: guild.id, error: reason.message }, 'Could not undo a ticket')
    }
    throw error
  }
}

/**
 * Open a ticket with the answers from the form. One at a time per member, so that two forms can't
 * pass the limit together
 * @returns {Promise<string>} The answer
 */
function openTicket(interaction, typeId) {
  const { channel, fields, guild, user } = interaction
  const subject = fields.getTextInputValue('subject').trim()
  const details = fields.getTextInputValue('details').trim()
  if (!subject || !details) return 'Write a subject and some details.'
  return runInOrder(`ticket opening ${guild.id} ${user.id}`, async () => {
    const settings = await getTicketsAsync(guild.id)
    const problem = await getOpenProblem(interaction, settings, typeId)
    if (problem) return problem
    const type = settings.types.find(({ id }) => id === typeId)
    const number = await takeNumber(guild.id)
    try {
      const thread = await createThread(channel, number, user)
      await fillThread(interaction, type, { details, number, subject, thread })
      return `Your ticket is open: <#${thread.id}>.`
    } catch (error) {
      if (!isRefusal(error)) throw error
      logger.warn({ guildId: guild.id, error: error.message }, 'Could not open a ticket')
      return CANT_OPEN
    }
  })
}

const askForReason = (interaction, [ticketId]) =>
  interaction.showModal({
    customId: `ticket:close-form:${ticketId}`,
    title: 'Close this ticket',
    components: [
      createTextInput('reason', 'Reason (optional)', {
        style: TextInputStyle.Paragraph,
        maxLength: MAX_REASON_LENGTH,
        required: false,
      }),
    ],
  })

/** Forms and buttons that answer after a short wait */
const clicks = {
  form: async (interaction, [typeId]) => ({ answer: await openTicket(interaction, typeId) }),

  claim: ({ guild, member }, [ticketId]) =>
    act(guild, ticketId, 'claim', { member, via: 'discord' }),

  'close-form': ({ fields, guild, member }, [ticketId]) =>
    act(guild, ticketId, 'close', {
      member,
      via: 'discord',
      reason: fields.getTextInputValue('reason').trim(),
    }),
}

async function answerClick(interaction, action, args) {
  const { guild, user } = interaction
  if (!getConnectionStatus() || !guild.available) return { problem: UNAVAILABLE }
  try {
    return await clicks[action](interaction, args)
  } catch (error) {
    logger.error(
      { guildId: guild.id, userId: user.id, action, error: error.message },
      'Error answering a ticket button or form'
    )
    return { problem: UNAVAILABLE }
  }
}

/**
 * Handle a click on a button, a pick from the dropdown or a form
 * @param {import('discord.js').MessageComponentInteraction|import('discord.js').ModalSubmitInteraction} interaction
 * @param {string[]} args - The action, and the ID of a type or ticket
 */
async function handleComponent(interaction, [action, ...args]) {
  if (action === 'open') return askForDetails(interaction, args)
  if (action === 'close') return askForReason(interaction, args)
  await interaction.deferReply({ flags: MessageFlags.Ephemeral })
  const { answer, problem, isClosed } = await answerClick(interaction, action, args)
  await interaction.editReply({ content: problem ?? answer })
  if (isClosed) await lockClosedThread(interaction.guild, args[0])
}

const isFromPerson = ({ author, system, webhookId }) => !author.bot && !webhookId && !system

/** Save who wrote last, and start the time before the ticket closes again */
async function saveActivity(guild, ticket, message) {
  const type = await findType(guild.id, ticket.typeId)
  const member = message.member ?? (await fetchMember(guild, message.author.id))
  const { isStaff, isOpener } = member ? getAccess({ ticket, type, member }) : {}
  const { createdAt } = message
  const updated = await Ticket.findOneAndUpdate(
    // A sweep can handle an older message after a newer one
    { _id: ticket._id, status: 'open', lastActivityAt: { $lte: createdAt } },
    {
      $set: {
        lastActivityAt: createdAt,
        waitingOn: isStaff && !isOpener ? 'member' : 'staff',
        warnedAt: null,
      },
    },
    { returnDocument: 'after' }
  )
  return updated ?? Ticket.findById(ticket._id)
}

/**
 * Handle a new message in any channel
 * @param {import('discord.js').Message} message
 */
async function handleMessage(message) {
  const { channel, guild } = message
  if (!guild || !isTicketThread(channel) || !isFromPerson(message)) return
  if (!getConnectionStatus()) return
  await runInOrder(`ticket message ${channel.id}`, async () => {
    const isOpen = { guildId: guild.id, threadId: channel.id, status: 'open' }
    const ticket = await Ticket.findOne(isOpen)
    if (ticket) await saveActivity(guild, ticket, message)
  })
}

/** Ask Discord for messages that the bot missed while it was offline */
async function readMissedMessages(guild, ticket, thread) {
  const recent = await thread.messages.fetch({ limit: RECENT_MESSAGES, cache: false })
  const last = recent.find(
    (message) => isFromPerson(message) && message.createdAt > ticket.lastActivityAt
  )
  return last ? saveActivity(guild, ticket, last) : ticket
}

/** Warn about an open ticket in which nobody writes, or close it if the warning is old enough */
async function checkActivity(guild, ticket, { days, notice }) {
  if (ticket.status !== 'open') return
  const { _id, id, openerId } = ticket
  const thread = await findThread(guild, ticket)
  const { lastActivityAt, warnedAt } = await readMissedMessages(guild, ticket, thread)
  const now = Date.now()
  const warnFrom = lastActivityAt.getTime() + days * DAY_MS - notice
  if (now < warnFrom) return
  // An older warning is from before the admin allowed more time
  if (!warnedAt || warnedAt < warnFrom) {
    const closesAt = Math.floor((now + notice) / 1000)
    await thread.send({
      content: `<@${openerId}>, nobody has written here for a while. This ticket closes <t:${closesAt}:R>. Write a message to keep it open.`,
      allowedMentions: { users: [openerId] },
      // If Discord got it but its answer was lost, the next sweep doesn't post it again
      nonce: id,
      enforceNonce: true,
    })
    await Ticket.updateOne({ _id, lastActivityAt }, { $set: { warnedAt: new Date(now) } })
    return
  }
  if (now < warnedAt.getTime() + notice) return

  const reason = `Nobody wrote here for ${formatDays(days)}.`
  const result = await actions.close(guild, ticket, getBotActor(guild), {
    reason,
    quietSince: lastActivityAt,
  })
  if (result.problem) {
    await postNote(thread, result.problem)
    // Wait as long as after a warning, so that the note doesn't come every 5 minutes
    const problem = toPlainText(guild, result.problem)
    await Ticket.updateOne({ _id }, { $set: { warnedAt: new Date(now), problem } })
  }
  return result
}

async function sweepServer(guild) {
  // The bot stopped or Discord failed before the thread of a closed ticket was locked
  const active = guild.channels.cache.filter(
    (channel) => isTicketThread(channel) && !channel.archived
  )
  const closed = await Ticket.find({
    guildId: guild.id,
    status: 'closed',
    threadId: { $in: [...active.keys()] },
  })
  for (const { id } of closed) await lockClosedThread(guild, id)

  const { autoCloseDays: days } = await getTicketsAsync(guild.id)
  if (days === 0) return
  const notice = days === 1 ? 12 * HOUR_MS : DAY_MS
  const due = await Ticket.find({
    guildId: guild.id,
    status: 'open',
    lastActivityAt: { $lte: new Date(Date.now() - days * DAY_MS + notice) },
  })
  for (const { id } of due) {
    try {
      const { isClosed } = await withTicket(guild, id, (ticket) =>
        checkActivity(guild, ticket, { days, notice })
      )
      if (isClosed) await lockClosedThread(guild, id)
    } catch (error) {
      logger.warn(
        { guildId: guild.id, ticketId: id, error: error.message },
        'Could not check an inactive ticket'
      )
    }
  }
}

/**
 * Warn about and close tickets in which nobody writes. Compares each ticket with the settings, so
 * nobody has to plan anything after a message, a changed setting or a restart
 * @param {import('discord.js').Client} client
 */
async function sweep(client) {
  if (!getConnectionStatus()) return
  for (const guildId of await Ticket.distinct('guildId')) {
    const guild = client.guilds.cache.get(guildId)
    if (!guild?.available) continue
    try {
      await sweepServer(guild)
    } catch (error) {
      logger.warn({ guildId, error: error.message }, 'Could not check the tickets of a server')
    }
  }
}

/**
 * Check for inactive tickets now, then every 5 minutes
 * @param {import('discord.js').Client} client
 */
function startSweeping(client) {
  const run = () =>
    runInOrder('ticket sweep', () => sweep(client)).catch((error) =>
      logger.warn({ error: error.message }, 'Could not check for inactive tickets')
    )
  run()
  setInterval(run, SWEEP_INTERVAL_MS)
}

/**
 * Close the ticket of a thread that someone deleted
 * @param {import('discord.js').ThreadChannel} thread
 */
async function handleThreadDelete(thread) {
  if (!isTicketThread(thread) || !getConnectionStatus()) return
  const { guild, id: threadId } = thread
  const ticket = await Ticket.findOne({ guildId: guild.id, threadId, status: 'open' })
  if (ticket) await withTicket(guild, ticket.id, (current) => closeWithoutThread(guild, current))
}

/**
 * Close the tickets of a deleted channel. Discord does not report the threads in it
 * @param {import('discord.js').GuildChannel} channel
 */
async function handleChannelDelete({ guild, type }) {
  if (type !== ChannelType.GuildText || !getConnectionStatus()) return
  for (const { id } of await Ticket.find({ guildId: guild.id, status: 'open' })) {
    await withTicket(guild, id, async (ticket) => {
      await findThread(guild, ticket)
    })
  }
}

async function noteOpenerLeft(guild, ticket) {
  const thread = await findThread(guild, ticket)
  const name = escapeMarkdown(ticket.openerName)
  await postNote(thread, `**${name}** left the server. This ticket stays open for staff.`)
  await Ticket.updateOne({ _id: ticket._id }, { $set: { openerLeft: true } })
}

/**
 * Tell staff that the member of their ticket left
 * @param {import('discord.js').GuildMember|import('discord.js').PartialGuildMember} member
 */
async function handleLeave({ guild, id: openerId }) {
  if (!getConnectionStatus()) return
  for (const { id } of await Ticket.find({ guildId: guild.id, openerId, status: 'open' })) {
    await withTicket(guild, id, (ticket) => noteOpenerLeft(guild, ticket))
  }
}

/** Do what the web panel asked for. Without a request it was done before, or is out of date */
async function runRequest({ guildId, attempts, data: { ticketId } }, client) {
  const guild = client.guilds.cache.get(guildId)
  const ticket = guild && (await findTicket(guildId, ticketId))
  if (!ticket?.request) return
  const { id, action, by, reason, userId } = ticket.request
  let result
  try {
    // Asked from Discord, because they can lose the role after the web panel checked it
    const member = await fetchMember(guild, by.id)
    result = member
      ? await act(guild, ticketId, action, { member, via: 'web', reason, userId })
      : { problem: NOT_STAFF }
  } catch (error) {
    if (attempts < MAX_RUNS) throw error
    logger.error(
      { guildId, ticketId, action, error: error.message },
      'A ticket request from the web panel failed'
    )
    result = { problem: UNAVAILABLE }
  }
  if (result.problem) {
    const problem = toPlainText(guild, result.problem)
    await Ticket.updateOne(
      { _id: ticketId, 'request.id': id },
      { $set: { request: null, problem } }
    )
  }
  if (result.isClosed) await lockClosedThread(guild, ticketId)
}

/** Plan requests again whose job got lost, for example because the web panel stopped */
async function planRequests() {
  for (const { id: ticketId, guildId } of await Ticket.find({ request: { $ne: null } })) {
    await cancelJobs({ type: REQUEST_JOB_TYPE, guildId, 'data.ticketId': ticketId })
    await scheduleJob({
      type: REQUEST_JOB_TYPE,
      guildId,
      runAt: new Date(),
      data: { ticketId },
    })
  }
}

/**
 * Plan to delete the tickets of a server 30 days after the bot left
 * @param {string} guildId
 */
async function handleGuildRemoved(guildId) {
  if (!getConnectionStatus()) return
  const deleteAt = new Date(Date.now() + KEEP_AFTER_LEAVING_MS)
  await Ticket.updateMany({ guildId, deleteAt: null }, { $set: { deleteAt } })
  // Closed tickets that would be deleted later
  await Ticket.updateMany({ guildId }, { $min: { deleteAt }, $set: { request: null } })
}

/**
 * Keep the open tickets of a server, and catch up on what the bot missed
 * @param {import('discord.js').Guild} guild
 */
async function handleGuildJoined(guild) {
  if (!getConnectionStatus()) return
  const isOpen = { guildId: guild.id, status: 'open' }
  await Ticket.updateMany(isOpen, { $set: { deleteAt: null } })
  const open = await Ticket.find(isOpen)
  const members = await fetchMembers(guild, [...new Set(open.map(({ openerId }) => openerId))])
  for (const { id } of open) {
    try {
      await withTicket(guild, id, async (ticket) => {
        await readMissedMessages(guild, ticket, await findThread(guild, ticket))
        if (!ticket.openerLeft && !members.has(ticket.openerId)) await noteOpenerLeft(guild, ticket)
      })
    } catch (error) {
      logger.warn(
        { guildId: guild.id, ticketId: id, error: error.message },
        'Could not catch up on a ticket'
      )
    }
  }
}

/**
 * Catch up on requests, threads, messages, members and servers that changed while the bot was offline
 * @param {import('discord.js').Client} client
 */
async function catchUp(client) {
  if (!getConnectionStatus()) return
  for (const guildId of await Ticket.distinct('guildId')) {
    const guild = client.guilds.cache.get(guildId)
    try {
      if (!guild) await handleGuildRemoved(guildId)
      else if (guild.available) await handleGuildJoined(guild)
    } catch (error) {
      logger.warn({ guildId, error: error.message }, 'Could not catch up on tickets')
    }
  }
  await planRequests()
}

async function runPanelJob({ guildId, attempts }, client) {
  const guild = client.guilds.cache.get(guildId)
  if (!guild) return
  try {
    await syncPanel(guild)
  } catch (error) {
    if (attempts < MAX_RUNS) throw error
    logger.error({ guildId, error: error.message }, 'The ticket panel could not be posted')
    await updateTicketsAsync(guildId, { panelProblem: UNAVAILABLE })
  }
}

registerJobHandler(PANEL_JOB_TYPE, runPanelJob)
registerJobHandler(REQUEST_JOB_TYPE, runRequest)

module.exports = {
  UNAVAILABLE,
  NOT_A_TICKET,
  NOT_STAFF,
  MAX_REASON_LENGTH,
  getPanelChannelProblem,
  getTranscriptChannelProblem,
  syncPanel,
  formatDays,
  formatNumber,
  isTicketThread,
  getStaffFilter,
  act,
  lockClosedThread,
  handleComponent,
  handleMessage,
  sweep,
  startSweeping,
  handleThreadDelete,
  handleChannelDelete,
  handleLeave,
  handleGuildRemoved,
  handleGuildJoined,
  catchUp,
}
