/**
 * @fileoverview The post of a giveaway, and the messages to its winners.
 */

const { ButtonStyle, time } = require('discord.js')
const logger = require('../../logger')
const Giveaway = require('../../models/Giveaway')
const GiveawayEntry = require('../../models/GiveawayEntry')
const { isRefusal, wasDeleted } = require('../discordErrors')
const { formatDays } = require('../duration')
const { getGiveawayAsync } = require('../guildSettings')
const { runInOrder } = require('../runInOrder')
const { OPEN, NO_WINNER, listMembers, getPostUrl, findGiveaway } = require('./common')

function describeWinners({ status, winnerCount, winnerIds }) {
  if (OPEN.includes(status)) return String(winnerCount)
  if (status === 'cancelled') return 'This giveaway was cancelled.'
  return listMembers(winnerIds) || NO_WINNER
}

/**
 * Draw the Discord message of a giveaway
 * @param {Object} giveaway
 * @param {number} entryCount
 * @returns {{embeds: Object[], components: Object[], allowedMentions: Object}}
 */
function renderPost(giveaway, entryCount) {
  const { status, description, requiredRoleId, minAccountDays, minServerDays } = giveaway
  const isOpen = OPEN.includes(status)
  const rules = [
    requiredRoleId && `Members with the <@&${requiredRoleId}> role`,
    minAccountDays > 0 && `Accounts that are at least ${formatDays(minAccountDays)} old`,
    minServerDays > 0 && `Members who have been in this server for ${formatDays(minServerDays)}`,
  ].filter(Boolean)
  const fields = [
    isOpen
      ? {
          name: 'Ends',
          value: `${time(giveaway.endsAt, 'F')} (${time(giveaway.endsAt, 'R')})`,
        }
      : { name: 'Ended', value: time(giveaway.endedAt, 'F') },
    { name: 'Host', value: `<@${giveaway.hostId}>`, inline: true },
    { name: 'Entries', value: String(entryCount), inline: true },
    { name: 'Winners', value: describeWinners(giveaway), inline: isOpen },
  ]
  if (isOpen && rules.length > 0) fields.push({ name: 'Who can enter', value: rules.join('\n') })
  const button = {
    type: 2,
    style: ButtonStyle.Primary,
    label: 'Enter',
    custom_id: `giveaway:enter:${giveaway.id}`,
    disabled: !isOpen,
  }
  return {
    embeds: [
      { title: giveaway.prize, ...(description && { description }), color: 0x5865f2, fields },
    ],
    components: [{ type: 1, components: [button] }],
    allowedMentions: { parse: [] },
  }
}

async function drawPost(guild, giveaway) {
  const channel = guild.channels.cache.get(giveaway.channelId)
  const entryCount = await GiveawayEntry.countDocuments({ giveawayId: giveaway._id })
  try {
    await channel?.messages.edit(giveaway.messageId, renderPost(giveaway, entryCount))
  } catch (error) {
    if (!isRefusal(error)) throw error
    if (wasDeleted(error)) return
    logger.warn(
      { guildId: guild.id, giveawayId: giveaway.id, error: error.message },
      'Could not update the post of a giveaway'
    )
  }
}

async function announceWinners(guild, { id, announcement, channelId, prize }) {
  const { isReroll, nonce, userIds } = announcement
  const warn = (error) =>
    logger.warn(
      { guildId: guild.id, giveawayId: id, error },
      'Could not announce the winners of a giveaway'
    )
  const channel = guild.channels.cache.get(channelId)
  if (!channel) return warn('The channel was deleted')
  try {
    await channel.send({
      content: `${isReroll ? 'There was a reroll. ' : ''}Congratulations ${listMembers(userIds)}! You won **${prize}**.`,
      allowedMentions: { users: [...userIds] },
      // If Discord got it but its answer was lost, a retry doesn't ping again
      nonce,
      enforceNonce: true,
    })
  } catch (error) {
    if (!isRefusal(error)) throw error
    warn(error.message)
  }
}

async function sendDms(guild, giveaway, userIds) {
  const { dmWinners } = await getGiveawayAsync(guild.id)
  if (!dmWinners) return
  for (const userId of userIds) {
    try {
      await guild.client.users.send(userId, {
        content: `You won **${giveaway.prize}** in ${guild.name}! ${getPostUrl(giveaway)}`,
        allowedMentions: { parse: [] },
      })
    } catch (error) {
      // Most often the member allows no DMs. The ping in the channel is the main notice
      logger.info({ guildId: guild.id, giveawayId: giveaway.id, error: error.message }, 'DM failed')
    }
  }
}

/**
 * Draw the post of a giveaway again, and tell winners who were not told yet. Safe to repeat
 * @param {import('discord.js').Guild} guild
 * @param {string} giveawayId
 */
function updatePost(guild, giveawayId) {
  // In order and read inside, so an old entry count never replaces a newer state
  return runInOrder(`giveaway post ${giveawayId}`, async () => {
    const giveaway = await findGiveaway(guild.id, giveawayId)
    if (!giveaway?.messageId) return
    await drawPost(guild, giveaway)
    if (!giveaway.announcement) return
    const { nonce, userIds } = giveaway.announcement
    await announceWinners(guild, giveaway)
    await Giveaway.updateOne(
      { _id: giveaway._id, 'announcement.nonce': nonce },
      { $set: { announcement: null } }
    )
    await sendDms(guild, giveaway, userIds)
  })
}

async function hasPost(guild, { channelId, messageId }) {
  const channel = guild.channels.cache.get(channelId)
  if (!channel) return false
  try {
    await channel.messages.fetch({ message: messageId, force: true })
    return true
  } catch (error) {
    if (!isRefusal(error)) throw error
    return !wasDeleted(error)
  }
}

module.exports = { renderPost, updatePost, hasPost }
