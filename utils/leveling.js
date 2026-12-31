/**
 * @fileoverview XP for messages, levels, and the messages and roles that come with them.
 */

const { PermissionFlagsBits } = require('discord.js')
const logger = require('../logger')
const MemberLevel = require('../models/MemberLevel')
const { getRoleProblem } = require('./autorole')
const { getConnectionStatus } = require('./database')
const { getCachedLevelingAsync } = require('./guildSettings')

const MAX_XP = 1_000_000_000
const MAX_MESSAGE_LENGTH = 2000

/**
 * Split an XP total into a level and the progress to the next one
 * @param {number} xp
 * @returns {{level: number, into: number, needed: number}} `into` of the `needed` XP are earned
 */
function getLevelProgress(xp) {
  let level = 0
  let into = xp
  let needed = 100
  while (into >= needed) {
    into -= needed
    level++
    needed = 5 * level ** 2 + 50 * level + 100
  }
  return { level, into, needed }
}

/**
 * Change a member's XP in one atomic update
 * @param {{guildId: string, userId: string}} ids
 * @param {Object} fields - MongoDB expressions for the new values
 * @returns {Promise<Object|null>} The document from before the change
 */
function changeMember(ids, fields) {
  return MemberLevel.findOneAndUpdate(ids, [{ $set: { ...fields, inGuild: true } }], {
    upsert: true,
    returnDocument: 'before',
    updatePipeline: true,
  })
}

/**
 * Add XP for a message, unless the member is still in the cooldown.
 * The cooldown is not part of the filter, because an upsert would then insert a second document.
 * @returns {Promise<{before: number, after: number}>} The XP before and after
 */
async function awardXp(ids, { xpMin, xpMax, cooldownSeconds }) {
  const amount = xpMin + Math.floor(Math.random() * (xpMax - xpMin + 1))
  const now = Date.now()
  // Without a cooldown, a message that is saved out of order must still count
  const latest = new Date(cooldownSeconds ? now - cooldownSeconds * 1000 : 8.64e15)
  const isDue = { $lte: ['$lastXpAt', latest] }
  const xp = { $ifNull: ['$xp', 0] }

  const stored = await changeMember(ids, {
    xp: { $cond: [isDue, { $min: [{ $add: [xp, amount] }, MAX_XP] }, xp] },
    lastXpAt: { $cond: [isDue, new Date(now), '$lastXpAt'] },
  })
  const before = stored?.xp ?? 0
  const counted = (stored?.lastXpAt ?? 0) <= latest
  return { before, after: counted ? Math.min(before + amount, MAX_XP) : before }
}

/**
 * Give a member the reward roles of their level, and remove the ones that no longer fit.
 * Roles change one at a time, because discord.js sends the full role list for several,
 * which could undo a role that autorole just gave.
 * @param {import('discord.js').GuildMember} member
 * @param {number} level
 * @param {Object} settings - Leveling settings
 */
async function updateRewardRoles(member, level, settings) {
  if (settings.rewards.length === 0) return
  const { guild } = member
  const context = { guildId: guild.id, userId: member.id }
  if (!guild.members.me.permissions.has(PermissionFlagsBits.ManageRoles)) {
    logger.warn(context, 'Reward roles skipped: the bot has no Manage Roles permission')
    return
  }

  const rewards = settings.rewards
    .filter(({ roleId }) => {
      const problem = getRoleProblem(guild, roleId)
      if (problem) logger.warn({ ...context, roleId }, `Reward role skipped: it ${problem}`)
      return !problem
    })
    .sort((a, b) => a.level - b.level)
  const earned = rewards.filter((reward) => reward.level <= level).map(({ roleId }) => roleId)
  const keep = settings.rewardMode === 'highestOnly' ? earned.slice(-1) : earned

  const change = async (action, roleIds) => {
    for (const roleId of new Set(roleIds)) {
      try {
        await member.roles[action](roleId, 'Leveling')
      } catch (error) {
        logger.warn({ ...context, roleId, action, error: error.message }, 'Reward role failed')
      }
    }
  }
  const has = (roleId) => member.roles.cache.has(roleId)
  await change(
    'add',
    keep.filter((roleId) => !has(roleId))
  )
  await change(
    'remove',
    earned.filter((roleId) => has(roleId) && !keep.includes(roleId))
  )
}

/**
 * Explain why the bot can't post level-up messages in a channel
 * @param {import('discord.js').Guild} guild
 * @param {import('discord.js').GuildChannel|undefined} channel
 * @returns {string|null} The reason, or null if the channel is fine
 */
function getChannelProblem(guild, channel) {
  if (!channel) return 'was deleted'
  const canPost = channel
    .permissionsFor(guild.members.me)
    ?.has([
      PermissionFlagsBits.ViewChannel,
      channel.isThread()
        ? PermissionFlagsBits.SendMessagesInThreads
        : PermissionFlagsBits.SendMessages,
    ])
  return canPost ? null : "doesn't let me post"
}

/**
 * Post the level-up message where the settings say
 */
async function announceLevel(message, level, settings) {
  if (settings.announceMode === 'off') return
  const { author, guild } = message
  const channel =
    settings.announceMode === 'fixed'
      ? guild.channels.cache.get(settings.announceChannelId)
      : message.channel
  const context = { guildId: guild.id, userId: author.id, channelId: channel?.id }
  const problem = getChannelProblem(guild, channel)
  if (problem) {
    logger.warn(context, `Level-up message skipped: the channel ${problem}`)
    return
  }

  // All at once, so a placeholder in a name is not filled in
  const values = { user: `${author}`, username: author.username, guild: guild.name, level }
  const content = settings.message.replace(
    /\{(user|username|guild|level)\}/g,
    (placeholder, key) => values[key]
  )
  try {
    await channel.send({
      content: content.slice(0, MAX_MESSAGE_LENGTH),
      allowedMentions: { users: [author.id] },
    })
  } catch (error) {
    logger.warn({ ...context, error: error.message }, 'Level-up message failed')
  }
}

/**
 * Give XP for a message, and announce and reward a new level
 * @param {import('discord.js').Message} message
 */
async function handleMessage(message) {
  const { author, channel, guild, member } = message
  if (!guild || !member || author.bot || message.webhookId || message.system) return
  if (!getConnectionStatus()) return

  const settings = await getCachedLevelingAsync(guild.id)
  if (!settings.enabled) return
  // Threads follow their parent channel
  const channelIds = [channel.id, channel.parentId]
  if (channelIds.some((id) => settings.excludedChannelIds.includes(id))) return
  if (settings.excludedRoleIds.some((id) => member.roles.cache.has(id))) return

  const { before, after } = await awardXp({ guildId: guild.id, userId: author.id }, settings)
  const { level } = getLevelProgress(after)
  if (level === getLevelProgress(before).level) return
  await Promise.all([
    announceLevel(message, level, settings),
    updateRewardRoles(member, level, settings),
  ])
}

module.exports = { getLevelProgress, handleMessage }
