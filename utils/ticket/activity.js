/**
 * @fileoverview Keeps track of who wrote last, and closes tickets in which nobody writes.
 */

const logger = require('../../logger')
const Ticket = require('../../models/Ticket')
const { fetchMember } = require('../autorole')
const { getConnectionStatus } = require('../database')
const { getTicketsAsync } = require('../guildSettings')
const { runInOrder } = require('../runInOrder')
const { getAccess, findType } = require('./access')
const {
  getBotActor,
  findThread,
  withTicket,
  postNote,
  actions,
  lockClosedThread,
} = require('./actions')
const { HOUR_MS, DAY_MS, formatDays, isTicketThread, toPlainText } = require('./common')

const SWEEP_INTERVAL_MS = 5 * 60 * 1000
const RECENT_MESSAGES = 50 // Enough to skip what the bot wrote after the last person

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

module.exports = { handleMessage, readMissedMessages, sweep, startSweeping }
