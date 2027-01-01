/**
 * @fileoverview The state of a ticket and everything that changes it. Commands, buttons and requests
 * from the web panel all go through `act`, which checks the person and runs one action at a time per
 * ticket.
 */

const { PermissionFlagsBits, RESTJSONErrorCodes } = require('discord.js')
const { isObjectIdOrHexString } = require('mongoose')
const logger = require('../../logger')
const Ticket = require('../../models/Ticket')
const { fetchMember } = require('../autorole')
const { isRefusal } = require('../discordErrors')
const { runInOrder } = require('../runInOrder')
const { getAccess, findType } = require('./access')
const { describeReason, saveTranscript } = require('./archive')
const { DAY_MS, NOT_A_TICKET, NOT_STAFF } = require('./common')

const KEEP_MS = 90 * DAY_MS
const MAX_EVENTS = 100
const CLOSED = 'This ticket is closed. Reopen it first.'
const NOT_ALLOWED = "Discord didn't let me do that. Ask an admin to check my permissions."
const GONE = 'The thread of this ticket was deleted, so the ticket is closed.'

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

const toEvent = (action, { id, name, via }, userId = null) => ({
  action,
  by: { id, name },
  via,
  userId,
})

/** Discord archives a quiet thread after a week, and allows no changes to its people then */
const wakeThread = (thread) => thread.archived && thread.edit({ archived: false })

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
 * @param {string} [options.requestId] - Do nothing if this is no longer the request on the ticket
 * @returns {Promise<{answer?: string, problem?: string, isClosed?: boolean}>}
 */
function act(guild, ticketId, action, { member, via, reason = '', userId = null, requestId }) {
  return withTicket(guild, ticketId, async (ticket) => {
    if (requestId && ticket.request?.id !== requestId) return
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

module.exports = {
  GONE,
  findTicket,
  getBotActor,
  closeWithoutThread,
  findThread,
  withTicket,
  postNote,
  actions,
  act,
  lockClosedThread,
}
