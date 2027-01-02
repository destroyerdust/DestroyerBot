/**
 * @fileoverview Keeps tickets right when threads, channels, members or servers go away or come back.
 */

const { ChannelType, escapeMarkdown } = require('discord.js')
const logger = require('../../logger')
const Ticket = require('../../models/Ticket')
const { getConnectionStatus } = require('../database')
const { fetchMembers } = require('../leveling')
const { cancelJobs } = require('../scheduler')
const { closeWithoutThread, findThread, withTicket, postNote } = require('./actions')
const { readMissedMessages } = require('./activity')
const { DAY_MS, isTicketThread } = require('./common')
const { REQUEST_JOB_TYPE, planRequests } = require('./requests')

const KEEP_AFTER_LEAVING_MS = 30 * DAY_MS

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

/**
 * Plan to delete the tickets of a server 30 days after the bot left
 * @param {string} guildId
 */
async function handleGuildRemoved(guildId) {
  if (!getConnectionStatus()) return
  await cancelJobs({ type: REQUEST_JOB_TYPE, guildId })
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

module.exports = {
  handleThreadDelete,
  handleChannelDelete,
  handleLeave,
  handleGuildRemoved,
  handleGuildJoined,
  catchUp,
}
