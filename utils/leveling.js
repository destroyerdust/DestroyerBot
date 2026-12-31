const { MessageFlags, PermissionFlagsBits } = require('discord.js')
const logger = require('../logger')
const MemberLevel = require('../models/MemberLevel')
const { fetchMember, getRoleProblem } = require('./autorole')
const { getConnectionStatus } = require('./database')
const { getCachedLevelingAsync, getLevelingAsync } = require('./guildSettings')
const { LEVEL_STARTS, MAX_XP, getLevelProgress } = require('./levelCurve')
const { runInOrder } = require('./runInOrder')
const { cancelJobs, findJobs, registerJobHandler, scheduleJob } = require('./scheduler')

const JOB_TYPE = 'leveling-cleanup'
const WEBSITE_CHANGE_JOB_TYPE = 'leveling-rewards'
const CLEANUP_DELAY_MS = 30 * 24 * 60 * 60 * 1000
const END_OF_TIME = new Date(8.64e15)
const MAX_MESSAGE_LENGTH = 2000
const MEMBERS_PER_REQUEST = 100 // Discord's limit
const MEMBERS_PER_PAGE = 10
const UNAVAILABLE = 'Leveling is unavailable right now. Try again later.'

const idsOf = ({ guild, id }) => ({ guildId: guild.id, userId: id })

/**
 * Whether a member is in the server now and has accepted its rules. They can leave or return
 * while a handler waits, so read this when saving, and don't take it from the event
 */
const isInGuild = ({ guild, id }) => {
  const member = guild.members.cache.get(id)
  return Boolean(member) && !member.pending
}

const saveInOrder = ({ guild, id }, save) => runInOrder(`member ${guild.id} ${id}`, save)

function changeMember(member, fields) {
  return saveInOrder(member, () => {
    // Only handleJoin replaces the join date, so the startup check still notices a return
    const joinedAt = { $ifNull: ['$joinedAt', member.joinedAt] }
    const update = [{ $set: { ...fields, joinedAt, inGuild: isInGuild(member) } }]
    return MemberLevel.findOneAndUpdate(idsOf(member), update, {
      upsert: true,
      returnDocument: 'before',
      updatePipeline: true,
    })
  })
}

/**
 * The cooldown is not part of the filter, because the upsert would then try to insert a second
 * document and fail on the unique index.
 */
async function awardXp(member, { xpMin, xpMax, cooldownSeconds }) {
  const amount = xpMin + Math.floor(Math.random() * (xpMax - xpMin + 1))
  const now = Date.now()
  const dueIfLastBy = cooldownSeconds ? new Date(now - cooldownSeconds * 1000) : END_OF_TIME
  const isDue = { $lte: ['$lastXpAt', dueIfLastBy] }
  const xp = { $ifNull: ['$xp', 0] }

  const stored = await changeMember(member, {
    xp: { $cond: [isDue, { $min: [{ $add: [xp, amount] }, MAX_XP] }, xp] },
    lastXpAt: { $cond: [isDue, new Date(now), '$lastXpAt'] },
  })
  const before = stored?.xp ?? 0
  const counted = (stored?.lastXpAt ?? 0) <= dueIfLastBy
  return { before, after: counted ? Math.min(before + amount, MAX_XP) : before }
}

/**
 * Change a member's XP for an admin, within the limits
 * @param {import('discord.js').GuildMember} member
 * @param {'add'|'remove'|'set'} action
 * @param {number} amount
 * @returns {Promise<{before: number, after: number}>} The XP before and after
 */
async function changeXp(member, action, amount) {
  const xp = { $ifNull: ['$xp', 0] }
  const wanted = { add: { $add: [xp, amount] }, remove: { $subtract: [xp, amount] }, set: amount }
  const stored = await changeMember(member, {
    xp: { $max: [0, { $min: [wanted[action], MAX_XP] }] },
  })
  const before = stored?.xp ?? 0
  const after = { add: before + amount, remove: before - amount, set: amount }[action]
  return { before, after: Math.max(0, Math.min(after, MAX_XP)) }
}

/**
 * Move a member to the start of a level for an admin. Adding stops at the maximum level, and
 * changes nothing for a member who is already at or above it
 * @param {import('discord.js').GuildMember} member
 * @param {'add'|'remove'|'set'} action
 * @param {number} amount - Levels, or the new level for 'set'
 * @param {number} maxLevel
 * @returns {Promise<{before: number, after: number}>} The XP before and after
 */
async function changeLevel(member, action, amount, maxLevel) {
  const getNewLevel = {
    add: (level) => Math.min(level + amount, maxLevel),
    remove: (level) => Math.max(0, level - amount),
    set: () => amount,
  }[action]
  const newXpByLevel = LEVEL_STARTS.map((_, level) => LEVEL_STARTS[getNewLevel(level)])
  const neverLowers = action === 'add'

  const xp = { $ifNull: ['$xp', 0] }
  const reached = { $filter: { input: LEVEL_STARTS, cond: { $lte: ['$$this', xp] } } }
  const level = { $subtract: [{ $size: reached }, 1] }
  const stored = await changeMember(member, {
    xp: { $max: [neverLowers ? xp : 0, { $arrayElemAt: [newXpByLevel, level] }] },
  })
  const before = stored?.xp ?? 0
  const newXp = newXpByLevel[getLevelProgress(before).level]
  return { before, after: Math.max(neverLowers ? before : 0, newXp) }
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
 * Give a member the reward roles of their current XP, and remove the ones that no longer fit.
 * Updates of one member run one after another. It only logs a failure
 * @param {import('discord.js').GuildMember} member
 * @param {Object} settings - Leveling settings
 * @param {boolean} [wasLowered] - Also remove roles above the level. Otherwise those are kept,
 * because someone may have given them by hand
 */
async function updateRewardRoles(member, settings, wasLowered = false) {
  try {
    await updateRewardRolesOrThrow(member, settings, wasLowered)
  } catch (error) {
    logger.warn({ ...idsOf(member), error: error.message }, 'Reward roles failed')
  }
}

async function updateRewardRolesOrThrow({ guild, id }, settings, wasLowered) {
  if (settings.rewards.length === 0) return
  await runInOrder(`rewards ${guild.id} ${id}`, () =>
    applyRewardRoles(guild, id, settings, wasLowered)
  )
}

/**
 * Roles change one at a time, because discord.js sends the full role list for several,
 * which could undo a role that autorole just gave.
 */
async function applyRewardRoles(guild, userId, settings, wasLowered) {
  const context = { guildId: guild.id, userId }
  if (!guild.members.me.permissions.has(PermissionFlagsBits.ManageRoles)) {
    logger.warn(context, 'Reward roles skipped: the bot has no Manage Roles permission')
    return
  }

  // The cache misses role changes that Discord has not reported back yet
  const member = await fetchMember(guild, userId)
  if (!member || member.pending) return
  const { level } = getLevelProgress(
    (await MemberLevel.findOne({ guildId: guild.id, userId }))?.xp ?? 0
  )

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

  const failures = []
  const change = async (action, roleIds) => {
    for (const roleId of new Set(roleIds)) {
      try {
        await member.roles[action](roleId, 'Leveling')
      } catch (error) {
        failures.push(`Could not ${action} role ${roleId}: ${error.message}`)
      }
    }
  }
  const current = [...member.roles.cache.keys()]
  await change(
    'add',
    keep.filter((roleId) => !current.includes(roleId))
  )
  await change(
    'remove',
    outdated.filter((roleId) => current.includes(roleId) && !keep.includes(roleId))
  )
  if (failures.length > 0) throw new Error(failures.join('. '))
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

const fillPlaceholdersOnce = (template, values) =>
  template.replace(/\{(\w+)\}/g, (placeholder, key) =>
    Object.hasOwn(values, key) ? values[key] : placeholder
  )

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

  const values = { user: `${author}`, username: author.username, guild: guild.name, level }
  const content = fillPlaceholdersOnce(settings.message, values)
  try {
    await channel.send({
      content: content.slice(0, MAX_MESSAGE_LENGTH),
      allowedMentions: { users: [author.id] },
    })
  } catch (error) {
    logger.warn({ ...context, error: error.message }, 'Level-up message failed')
  }
}

const isChannelOrParentExcluded = ({ id, parentId }, { excludedChannelIds }) =>
  excludedChannelIds.includes(id) || excludedChannelIds.includes(parentId)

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
  if (isChannelOrParentExcluded(channel, settings)) return
  if (settings.excludedRoleIds.some((id) => member.roles.cache.has(id))) return

  const { before, after } = await awardXp(member, settings)
  const { level } = getLevelProgress(after)
  if (level === getLevelProgress(before).level) return
  await Promise.all([announceLevel(message, level, settings), updateRewardRoles(member, settings)])
}

/**
 * Show a returning member again, and give back the reward roles they had earned.
 * A member in rules screening stays hidden until handleUpdate or the startup check sees that
 * they accepted the rules
 * @param {import('discord.js').GuildMember} member
 */
async function handleJoin(member) {
  if (!getConnectionStatus()) return
  const stored = await saveInOrder(member, () =>
    MemberLevel.findOneAndUpdate(idsOf(member), {
      $set: { inGuild: isInGuild(member), joinedAt: member.joinedAt },
    })
  )
  if (!stored || member.pending) return

  const settings = await getCachedLevelingAsync(member.guild.id)
  if (settings.enabled) await updateRewardRoles(member, settings)
}

/**
 * Continue once a member accepts the server rules
 * @param {import('discord.js').GuildMember|import('discord.js').PartialGuildMember} oldMember
 * @param {import('discord.js').GuildMember} newMember
 */
async function handleUpdate(oldMember, newMember) {
  if (newMember.pending || oldMember.pending === false || !getConnectionStatus()) return
  // The old state is unknown for a member the bot had not seen. Only a hidden one was waiting
  const wasWaiting =
    oldMember.pending || (await MemberLevel.exists({ ...idsOf(newMember), inGuild: false }))
  if (wasWaiting) await handleJoin(newMember)
}

/**
 * Hide a member who left. Their XP is kept
 * @param {import('discord.js').GuildMember|import('discord.js').PartialGuildMember} member
 */
async function handleLeave(member) {
  if (!getConnectionStatus()) return
  await saveInOrder(member, () =>
    MemberLevel.updateOne(idsOf(member), { $set: { inGuild: isInGuild(member) } })
  )
}

/**
 * Get members from Discord, not from the cache
 * @param {import('discord.js').Guild} guild
 * @param {string[]} userIds
 * @returns {Promise<Map<string, import('discord.js').GuildMember>>} Without the ones who left
 */
async function fetchMembers(guild, userIds) {
  const members = new Map()
  for (let i = 0; i < userIds.length; i += MEMBERS_PER_REQUEST) {
    const user = userIds.slice(i, i + MEMBERS_PER_REQUEST)
    for (const [id, member] of await guild.members.fetch({ user })) members.set(id, member)
  }
  return members
}

async function checkMembers(guild) {
  const stored = await MemberLevel.find({ guildId: guild.id }, 'userId inGuild joinedAt').lean()
  await fetchMembers(
    guild,
    stored.map(({ userId }) => userId)
  )
  for (const { userId, inGuild, joinedAt } of stored) {
    const ids = { guild, id: userId }
    const member = guild.members.cache.get(userId)
    if (!isInGuild(ids)) {
      if (inGuild) await handleLeave(ids)
    } else if (!inGuild || (joinedAt && joinedAt.getTime() !== member.joinedTimestamp)) {
      await handleJoin(member)
    }
  }
}

/**
 * Plan to delete a server's XP 30 days after the bot left
 * @param {string} guildId
 */
async function handleGuildRemoved(guildId) {
  if (!getConnectionStatus()) return
  await cancelJobs({ type: JOB_TYPE, guildId })
  await scheduleJob({
    type: JOB_TYPE,
    guildId,
    runAt: new Date(Date.now() + CLEANUP_DELAY_MS),
  })
}

/**
 * Keep the XP of a server that was added or became available again, and catch up on its members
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
  // Moved away first, so XP that members earn from now on is neither deleted nor missed. If the
  // bot stops here, the startup check plans to delete these like the XP of a server it left
  const trash = `${guildId} reset ${Date.now()}`
  await MemberLevel.updateMany({ guildId }, { $set: { guildId: trash } })
  const stored = await MemberLevel.find({ guildId: trash, inGuild: true }, 'userId xp').lean()
  await MemberLevel.deleteMany({ guildId: trash })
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
  for (const member of (await fetchMembers(guild, userIds)).values()) {
    await updateRewardRoles(member, settings, true)
  }
}

const ranked = (guildId) => ({ guildId, inGuild: true, xp: { $gt: 0 } })
const RANK_ORDER = { xp: -1, userId: 1 }
const aheadInRankOrder = ({ xp, userId }) => ({
  $or: [{ xp: { $gt: xp } }, { xp, userId: { $lt: userId } }],
})

/**
 * Get a member's XP and position
 * @param {string} guildId
 * @param {string} userId
 * @returns {Promise<{xp: number, position: number}|null>} Null if they are not on the leaderboard
 */
async function getRank(guildId, userId) {
  const stored = await MemberLevel.findOne({ ...ranked(guildId), userId })
  if (!stored) return null
  const ahead = await MemberLevel.countDocuments({
    ...ranked(guildId),
    ...aheadInRankOrder(stored),
    userId: { $ne: userId },
  })
  return { xp: stored.xp, position: ahead + 1 }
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
 * @param {{isPublic?: boolean}} [options] - Whether `interaction.editReply` is public
 */
async function runLevelingCommand(interaction, run, { isPublic = false } = {}) {
  await interaction.deferReply(isPublic ? {} : { flags: MessageFlags.Ephemeral })
  const reply = async (content) => {
    if (!isPublic) return interaction.editReply({ content })
    // Discord can't make a public answer private later
    await interaction.deleteReply()
    return interaction.followUp({ content, flags: MessageFlags.Ephemeral })
  }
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

async function updateRewardRolesAfterWebsiteChange({ guildId, data }, client) {
  const guild = client.guilds.cache.get(guildId)
  if (!guild) return

  const settings = await getLevelingAsync(guildId)
  if (!settings.enabled) return
  await updateRewardRolesOrThrow({ guild, id: data.userId }, settings, data.wasLowered)
}
registerJobHandler(WEBSITE_CHANGE_JOB_TYPE, updateRewardRolesAfterWebsiteChange)

module.exports = {
  MAX_XP,
  UNAVAILABLE,
  getChannelProblem,
  fillPlaceholdersOnce,
  fetchMembers,
  getLevelProgress,
  getRank,
  getLeaderboard,
  runLevelingCommand,
  changeXp,
  changeLevel,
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
