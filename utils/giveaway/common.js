/**
 * @fileoverview Texts and small helpers that the giveaway modules share.
 */

const { ChannelType, PermissionFlagsBits } = require('discord.js')
const { isObjectIdOrHexString } = require('mongoose')
const { DAY_MS } = require('../duration')
const Giveaway = require('../../models/Giveaway')
const { getGiveawayAsync } = require('../guildSettings')

const KEEP_MS = 30 * DAY_MS
const OPEN = ['starting', 'active']
const POST_CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement]
const POST_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.ReadMessageHistory,
]

const UNAVAILABLE = 'Giveaways are unavailable right now. Try again later.'
const NOT_A_HOST = "You don't have permission to run giveaways."
const ENDED = 'This giveaway has ended.'
const NO_WINNER = 'No valid entries, so there is no winner.'

const listMembers = (userIds) => userIds.map((id) => `<@${id}>`).join(', ')
const cantPostIn = (channelId) => `I can't post in <#${channelId}>. Check my permissions there.`
const getPostUrl = ({ guildId, channelId, messageId }) =>
  `https://discord.com/channels/${guildId}/${channelId}/${messageId}`

const finishedNow = () => ({ endedAt: new Date(), deleteAt: new Date(Date.now() + KEEP_MS) })

/**
 * Find a giveaway by its ID
 * @param {string} guildId
 * @param {string} giveawayId
 * @returns {Promise<Object|null>}
 */
async function findGiveaway(guildId, giveawayId) {
  return isObjectIdOrHexString(giveawayId) ? Giveaway.findOne({ _id: giveawayId, guildId }) : null
}

/**
 * Check if a member can run giveaways
 * @param {import('discord.js').GuildMember} member
 * @returns {Promise<boolean>}
 */
async function mayHost(member) {
  if (member.permissions.has(PermissionFlagsBits.ManageGuild)) return true
  const { hostRoleIds } = await getGiveawayAsync(member.guild.id)
  return member.roles.cache.hasAny(...hostRoleIds)
}

const isPostChannel = (channel) => POST_CHANNEL_TYPES.includes(channel.type)

function getPostingProblem(guild, channelId) {
  const channel = guild.channels.cache.get(channelId)
  if (channel && isPostChannel(channel)) {
    if (channel.permissionsFor(guild.members.me)?.has(POST_PERMISSIONS)) return null
  }
  return cantPostIn(channelId)
}

module.exports = {
  KEEP_MS,
  OPEN,
  UNAVAILABLE,
  NOT_A_HOST,
  ENDED,
  NO_WINNER,
  listMembers,
  cantPostIn,
  getPostUrl,
  finishedNow,
  findGiveaway,
  mayHost,
  isPostChannel,
  getPostingProblem,
}
