/**
 * @fileoverview Texts and small helpers that the ticket modules share.
 */

const { ChannelType, ComponentType } = require('discord.js')

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const UNAVAILABLE = 'Tickets are unavailable right now. Try again later.'
const NOT_A_TICKET = 'Use this inside a ticket.'
const NOT_STAFF = 'Only staff can do that.'
const CANT_OPEN = "I can't open tickets in that channel. Ask an admin to check my permissions."
const MAX_REASON_LENGTH = 500

const formatDays = (count) => (count === 1 ? '1 day' : `${count} days`)

const formatNumber = (number) => String(number).padStart(4, '0')

/**
 * Check if a channel is the private thread of a ticket, without MongoDB
 * @param {import('discord.js').Channel} channel
 * @returns {boolean}
 */
const isTicketThread = (channel) =>
  channel.type === ChannelType.PrivateThread && channel.ownerId === channel.client.user.id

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

const createTextInput = (customId, label, options) => ({
  type: ComponentType.Label,
  label,
  component: { type: ComponentType.TextInput, customId, required: true, ...options },
})

module.exports = {
  HOUR_MS,
  DAY_MS,
  UNAVAILABLE,
  NOT_A_TICKET,
  NOT_STAFF,
  CANT_OPEN,
  MAX_REASON_LENGTH,
  formatDays,
  formatNumber,
  isTicketThread,
  toPlainText,
  getChannelProblem,
  createTextInput,
}
