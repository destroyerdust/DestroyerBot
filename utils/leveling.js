/**
 * @fileoverview XP for messages, levels, and the messages and roles that come with them.
 */

const { MessageFlags, PermissionFlagsBits } = require('discord.js')
const logger = require('../logger')
const MemberLevel = require('../models/MemberLevel')
const { getRoleProblem } = require('./autorole')
const { getConnectionStatus } = require('./database')
const { getCachedLevelingAsync, getLevelingAsync } = require('./guildSettings')
const { cancelJobs, findJobs, registerJobHandler, scheduleJob } = require('./scheduler')

const JOB_TYPE = 'leveling-cleanup'
const CLEANUP_DELAY_MS = 30 * 24 * 60 * 60 * 1000
const MAX_XP = 1_000_000_000
const MAX_MESSAGE_LENGTH = 2000
const MEMBERS_PER_REQUEST = 100 // Discord's limit
const MEMBERS_PER_PAGE = 10
const UNAVAILABLE = 'Leveling is unavailable right now. Try again later.'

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
 * The cooldown is not part of the filter, because the upsert would then try to insert a second
 * document and fail on the unique index.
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
 * Change a member's XP for an admin, within the limits
 * @param {{guildId: string, userId: string}} ids
 * @param {'add'|'remove'|'set'} action
 * @param {number} amount
 * @returns {Promise<{before: number, after: number}>} The XP before and after
 */
async function changeXp(ids, action, amount) {
  const xp = { $ifNull: ['$xp', 0] }
  const wanted = { add: { $add: [xp, amount] }, remove: { $subtract: [xp, amount] }, set: amount }
  const stored = await changeMember(ids, {
    xp: { $max: [0, { $min: [wanted[action], MAX_XP] }] },
  })
  const before = stored?.xp ?? 0
  const after = { add: before + amount, remove: before - amount, set: amount }[action]
  return { before, after: Math.max(0, Math.min(after, MAX_XP)) }
}

/**
 * Delete a member's XP
 * @param {{guildId: string, userId: string}} ids
 * @returns {Promise<number>} The XP they had
 */
async function resetXp(ids) {
  return (await MemberLevel.findOneAndDelete(ids))?.xp ?? 0
}

/**
 * Give a member the reward roles of their level, and remove the ones that no longer fit.
 * Roles change one at a time, because discord.js sends the full role list for several,
 * which could undo a role that autorole just gave.
 * @param {import('discord.js').GuildMember} member
 * @param {number} level
 * @param {Object} settings - Leveling settings
 * @param {boolean} [wasLowered] - Also remove roles above the level. Otherwise those are kept,
 * because someone may have given them by hand
 */
async function updateRewardRoles(member, level, settings, wasLowered = false) {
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
  const outdated = wasLowered ? rewards.map(({ roleId }) => roleId) : earned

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
    outdated.filter((roleId) => has(roleId) && !keep.includes(roleId))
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

/**
 * Show a returning member again, and give back the reward roles they had earned.
 * A member in rules screening gets the roles later, from handleUpdate
 * @param {import('discord.js').GuildMember} member
 */
async function handleJoin(member) {
  if (!getConnectionStatus()) return
  const guildId = member.guild.id
  const stored = await MemberLevel.findOneAndUpdate(
    { guildId, userId: member.id },
    { $set: { inGuild: true } }
  )
  if (!stored || member.pending) return

  const settings = await getCachedLevelingAsync(guildId)
  if (settings.enabled) await updateRewardRoles(member, getLevelProgress(stored.xp).level, settings)
}

/**
 * Continue once a member accepts the server rules
 * @param {import('discord.js').GuildMember|import('discord.js').PartialGuildMember} oldMember
 * @param {import('discord.js').GuildMember} newMember
 */
async function handleUpdate(oldMember, newMember) {
  if (oldMember.pending && !newMember.pending) await handleJoin(newMember)
}

/**
 * Hide a member who left. Their XP is kept
 * @param {import('discord.js').GuildMember|import('discord.js').PartialGuildMember} member
 */
async function handleLeave(member) {
  if (!getConnectionStatus()) return
  await MemberLevel.updateOne(
    { guildId: member.guild.id, userId: member.id },
    { $set: { inGuild: false } }
  )
}

/**
 * Ask Discord for members. The ones who are not in the server are missing from the result
 * @param {import('discord.js').Guild} guild
 * @param {string[]} userIds
 * @returns {Promise<Map<string, import('discord.js').GuildMember>>}
 * @throws If Discord doesn't answer
 */
async function fetchMembers(guild, userIds) {
  const members = new Map()
  for (let i = 0; i < userIds.length; i += MEMBERS_PER_REQUEST) {
    const user = userIds.slice(i, i + MEMBERS_PER_REQUEST)
    for (const [id, member] of await guild.members.fetch({ user })) members.set(id, member)
  }
  return members
}

/**
 * Catch up on members of a server who left or returned while the bot was away
 * @param {import('discord.js').Guild} guild
 */
async function checkMembers(guild) {
  const stored = await MemberLevel.find({ guildId: guild.id }, 'userId inGuild').lean()
  const members = await fetchMembers(
    guild,
    stored.map(({ userId }) => userId)
  )
  const left = stored.filter(({ userId, inGuild }) => inGuild && !members.has(userId))
  await MemberLevel.updateMany(
    { guildId: guild.id, userId: { $in: left.map(({ userId }) => userId) } },
    { $set: { inGuild: false } }
  )
  for (const { userId, inGuild } of stored) {
    if (!inGuild && members.has(userId)) await handleJoin(members.get(userId))
  }
}

/**
 * Plan to delete a server's XP 30 days after the bot left
 * @param {string} guildId
 */
async function handleGuildRemoved(guildId) {
  if (!getConnectionStatus()) return
  // One from an earlier time would run too soon
  await cancelJobs({ type: JOB_TYPE, guildId })
  await scheduleJob({
    type: JOB_TYPE,
    guildId,
    runAt: new Date(Date.now() + CLEANUP_DELAY_MS),
  })
}

/**
 * Keep the XP of a server the bot was added to again, and catch up on its members
 * @param {import('discord.js').Guild} guild
 */
async function handleGuildJoined(guild) {
  if (!getConnectionStatus()) return
  await cancelJobs({ type: JOB_TYPE, guildId: guild.id })
  await checkMembers(guild)
}

/**
 * Catch up on everything that happened while the bot was offline
 * @param {import('discord.js').Client} client
 */
async function catchUp(client) {
  if (!getConnectionStatus()) return
  await cancelJobs({ type: JOB_TYPE, guildId: { $in: [...client.guilds.cache.keys()] } })
  for (const guildId of await MemberLevel.distinct('guildId')) {
    const guild = client.guilds.cache.get(guildId)
    try {
      if (guild) {
        if (guild.available) await checkMembers(guild)
        continue
      }
      const planned = await findJobs({ type: JOB_TYPE, guildId, status: { $ne: 'failed' } })
      if (planned.length === 0) await handleGuildRemoved(guildId)
    } catch (error) {
      logger.warn({ guildId, error: error.message }, 'Could not catch up on leveling')
    }
  }
}

/**
 * Delete all XP of a server
 * @param {string} guildId
 * @returns {Promise<{userId: string, xp: number}[]>} What the members in the server had
 */
async function resetServer(guildId) {
  const stored = await MemberLevel.find({ guildId, inGuild: true }, 'userId xp').lean()
  await MemberLevel.deleteMany({ guildId })
  return stored
}

/**
 * Remove the reward roles that members had before their server was reset
 * @param {import('discord.js').Guild} guild
 * @param {{userId: string, xp: number}[]} stored
 * @param {Object} settings - Leveling settings
 */
async function removeOldRewardRoles(guild, stored, settings) {
  const lowest = Math.min(...settings.rewards.map(({ level }) => level))
  const userIds = stored
    .filter(({ xp }) => getLevelProgress(xp).level >= lowest)
    .map(({ userId }) => userId)
  for (const [userId, member] of await fetchMembers(guild, userIds)) {
    // This can take a while in a large server, so they may have earned a role again
    const current = await MemberLevel.findOne({ guildId: guild.id, userId })
    await updateRewardRoles(member, getLevelProgress(current?.xp ?? 0).level, settings, true)
  }
}

// Who is on the leaderboard, in which order. /rank must follow the same rules
const ranked = (guildId) => ({ guildId, inGuild: true, xp: { $gt: 0 } })
const RANK_ORDER = { xp: -1, userId: 1 }

/**
 * Get a member's XP and position
 * @param {string} guildId
 * @param {string} userId
 * @returns {Promise<{xp: number, position: number}|null>} Null if they are not on the leaderboard
 */
async function getRank(guildId, userId) {
  const stored = await MemberLevel.findOne({ ...ranked(guildId), userId })
  if (!stored) return null
  const { xp } = stored
  const ahead = await MemberLevel.countDocuments({
    ...ranked(guildId),
    $or: [{ xp: { $gt: xp } }, { xp, userId: { $lt: userId } }],
  })
  return { xp, position: ahead + 1 }
}

/**
 * Get one page of the leaderboard, or the last page if there are fewer
 * @param {string} guildId
 * @param {number} wantedPage - Starts at 1
 * @returns {Promise<{page: number, pages: number, members: Object[]}>}
 */
async function getLeaderboard(guildId, wantedPage) {
  const pages = Math.ceil((await MemberLevel.countDocuments(ranked(guildId))) / MEMBERS_PER_PAGE)
  const page = Math.max(1, Math.min(wantedPage, pages))
  const skipped = (page - 1) * MEMBERS_PER_PAGE
  const stored = await MemberLevel.find(ranked(guildId))
    .sort(RANK_ORDER)
    .skip(skipped)
    .limit(MEMBERS_PER_PAGE)
  const members = stored.map(({ userId, xp }, index) => ({
    userId,
    xp,
    position: skipped + index + 1,
  }))
  return { page, pages, members }
}

/**
 * Run a command that needs leveling to be on, and tell the user when it is off or unavailable
 * @param {import('discord.js').ChatInputCommandInteraction} interaction
 * @param {(settings: Object, reply: (content: string) => Promise) => Promise} run - `reply` is private
 */
async function runLevelingCommand(interaction, run) {
  const reply = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral })
  try {
    const settings = await getLevelingAsync(interaction.guild.id)
    if (!settings.enabled) await reply('Leveling is turned off in this server.')
    else await run(settings, reply)
  } catch (error) {
    logger.error(
      { guildId: interaction.guild.id, command: interaction.commandName, error: error.message },
      'Error running a leveling command'
    )
    if (!interaction.replied) await reply(UNAVAILABLE)
  }
}

registerJobHandler(JOB_TYPE, async ({ guildId }, client) => {
  if (!client.guilds.cache.has(guildId)) await MemberLevel.deleteMany({ guildId })
})

module.exports = {
  MAX_XP,
  UNAVAILABLE,
  getChannelProblem,
  getLevelProgress,
  getRank,
  getLeaderboard,
  runLevelingCommand,
  changeXp,
  resetXp,
  resetServer,
  removeOldRewardRoles,
  updateRewardRoles,
  handleMessage,
  handleJoin,
  handleUpdate,
  handleLeave,
  handleGuildRemoved,
  handleGuildJoined,
  catchUp,
}
