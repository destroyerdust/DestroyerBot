/**
 * @fileoverview Picks random members who entered a giveaway.
 */

const { randomInt } = require('node:crypto')
const GiveawayEntry = require('../../models/GiveawayEntry')
const { fetchMembers } = require('../discordHelpers')

const MAX_BATCH = 100 // Discord's limit for members in one request
/** Put items in a random order (Fisher-Yates) */
function shuffle(items) {
  const shuffled = [...items]
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
  }
  return shuffled
}

/**
 * Pick random members who entered in time, are still in the server and still have the required role
 * @returns {Promise<string[]>} Fewer than `count` if there are not enough
 */
async function pickWinners(guild, giveaway, count, excludedIds = []) {
  const { _id: giveawayId, endedAt, endsAt, requiredRoleId } = giveaway
  const entries = await GiveawayEntry.find(
    {
      giveawayId,
      userId: { $nin: excludedIds },
      enteredAt: { $lte: new Date(Math.min(endsAt, endedAt ?? Date.now())) },
    },
    'userId'
  ).lean()
  const left = shuffle(entries.map(({ userId }) => userId))
  const winnerIds = []
  while (winnerIds.length < count && left.length > 0) {
    const batch = left.splice(0, MAX_BATCH)
    // Asked from Discord, because members can leave or lose the role while the bot is offline
    const members = await fetchMembers(guild, batch)
    const isValid = (member) =>
      member && !member.user.bot && (!requiredRoleId || member.roles.cache.has(requiredRoleId))
    winnerIds.push(...batch.filter((id) => isValid(members.get(id))))
  }
  return winnerIds.slice(0, count)
}

module.exports = { shuffle, pickWinners }
