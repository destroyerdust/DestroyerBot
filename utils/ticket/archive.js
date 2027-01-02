/**
 * @fileoverview Saves the transcript of a ticket in the channel that the server picked.
 */

const { PermissionFlagsBits } = require('discord.js')
const logger = require('../../logger')
const { isRefusal } = require('../discordErrors')
const { getTicketsAsync } = require('../guildSettings')
const { buildTranscript } = require('../transcript')
const { formatNumber, getPermissionProblem } = require('./common')

const MAX_BATCH = 100 // Discord's limit for messages in one request
const MAX_FILES = 3 // Discord takes 25 MiB in one message, and a file has up to 8

const TRANSCRIPT_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.AttachFiles,
]

const getTranscriptChannelProblem = (guild, channelId) =>
  getPermissionProblem(guild, channelId, TRANSCRIPT_PERMISSIONS)

const describeReason = (reason) => (reason ? ` Reason: ${reason}` : '')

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

module.exports = { getTranscriptChannelProblem, describeReason, saveTranscript }
