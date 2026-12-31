/**
 * @fileoverview Gives members their starting roles, and gives returning members their old roles.
 * Every path ends in grantRoles, which uses the settings at that moment.
 */

const { PermissionFlagsBits, RESTJSONErrorCodes } = require('discord.js')
const logger = require('../logger')
const GuildSettings = require('../models/GuildSettings')
const SavedMemberRoles = require('../models/SavedMemberRoles')
const { getConnectionStatus } = require('./database')
const { getAutoroleAsync } = require('./guildSettings')
const { cancelJobs, findJobs, registerJobHandler, scheduleJob } = require('./scheduler')

const JOB_TYPE = 'autorole'

// An old role with any of these is never given back
const NEVER_RESTORED = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageWebhooks,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ManageNicknames,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.ModerateMembers,
  PermissionFlagsBits.MentionEveryone,
]

// Members in rules screening who joined while MongoDB was down
const waitingInMemory = new Set()
// Servers whose full member list was requested since startup
const loadedGuilds = new Set()

const memberKey = (member) => `${member.guild.id}:${member.id}`
const memberJobs = (member) => ({
  type: JOB_TYPE,
  guildId: member.guild.id,
  'data.userId': member.id,
})

/**
 * Explain why the bot can't give out a role
 * @param {import('discord.js').Guild} guild
 * @param {string} roleId
 * @returns {string|null} The reason, or null if the role is fine
 */
function getRoleProblem(guild, roleId) {
  const role = guild.roles.cache.get(roleId)
  if (!role) return 'was deleted'
  if (role.id === guild.id) return 'is @everyone'
  if (role.managed) return 'is managed by an integration'
  if (guild.members.me.roles.highest.comparePositionTo(role) <= 0) return 'is not below my role'
  return null
}

/**
 * Load every member of a server once. Discord doesn't say which roles a leaving member had,
 * so they can only be saved for members the bot already knows.
 * @param {import('discord.js').Guild} guild
 */
async function loadMembers(guild) {
  if (loadedGuilds.has(guild.id)) return
  loadedGuilds.add(guild.id)
  try {
    await guild.members.fetch()
  } catch (error) {
    loadedGuilds.delete(guild.id)
    logger.warn({ guildId: guild.id, error: error.message }, 'Could not load the member list')
  }
}

/**
 * Get a member from Discord, not from the cache
 * @returns {Promise<import('discord.js').GuildMember|null>} Null if they left
 */
async function fetchMember(guild, userId) {
  try {
    return await guild.members.fetch({ user: userId, force: true })
  } catch (error) {
    const gone = [RESTJSONErrorCodes.UnknownMember, RESTJSONErrorCodes.UnknownUser]
    if (gone.includes(error.code)) return null
    throw error
  }
}

/**
 * Load the members of every server that restores old roles
 * @param {import('discord.js').Client} client
 */
async function loadMembersForRestore(client) {
  if (!getConnectionStatus()) return
  const servers = await GuildSettings.find({ 'autorole.restoreEnabled': true }, 'guildId')
  for (const { guildId } of servers) {
    const guild = client.guilds.cache.get(guildId)
    if (guild) await loadMembers(guild)
  }
}

/**
 * Give a member every role they should have now. One role per request, because a full role list
 * can undo a change made at the same moment
 * @param {import('discord.js').GuildMember} member
 * @param {Object} settings - Autorole settings
 */
async function grantRoles(member, settings) {
  const { guild } = member
  const context = { guildId: guild.id, userId: member.id }
  if (!guild.members.me.permissions.has(PermissionFlagsBits.ManageRoles)) {
    logger.warn(context, 'Autorole skipped: the bot has no Manage Roles permission')
    return
  }

  const saved =
    settings.restoreEnabled && !member.user.bot && getConnectionStatus()
      ? await SavedMemberRoles.findOne({ guildId: guild.id, userId: member.id })
      : null
  const oldRoleIds = (saved?.roleIds ?? []).filter(
    (id) => !guild.roles.cache.get(id)?.permissions.any(NEVER_RESTORED)
  )
  const newRoleIds = member.user.bot ? settings.botRoleIds : settings.roleIds

  const roleIds = [...new Set([...newRoleIds, ...oldRoleIds])].filter((roleId) => {
    const problem = getRoleProblem(guild, roleId)
    if (problem) logger.warn({ ...context, roleId }, `Autorole skipped a role: it ${problem}`)
    return !problem && !member.roles.cache.has(roleId)
  })

  if (roleIds.length > 0) {
    const results = await Promise.allSettled(roleIds.map((id) => member.roles.add(id, 'Autorole')))
    const failed = results.find(({ status }) => status === 'rejected')
    if (failed) throw failed.reason
    logger.info({ ...context, roleIds }, 'Autorole gave roles')
  }
  if (saved) await saved.deleteOne()
}

/**
 * Give the roles now, or schedule them if there is a delay. Bots skip the delay
 */
async function grantAfterDelay(member, settings) {
  if (member.user.bot || settings.delayMinutes === 0) return grantRoles(member, settings)

  if (!getConnectionStatus()) {
    logger.warn(
      { guildId: member.guild.id, userId: member.id },
      'Autorole skipped: a delay needs MongoDB, which is down'
    )
    return
  }
  await scheduleJob({
    type: JOB_TYPE,
    guildId: member.guild.id,
    runAt: new Date(Date.now() + settings.delayMinutes * 60 * 1000),
    data: { userId: member.id },
  })
}

async function waitForRules(member) {
  if (!getConnectionStatus()) {
    waitingInMemory.add(memberKey(member))
    return
  }
  await scheduleJob({
    type: JOB_TYPE,
    guildId: member.guild.id,
    status: 'waiting',
    data: { userId: member.id },
  })
}

/**
 * Handle a new member
 * @param {import('discord.js').GuildMember} member
 */
async function handleJoin(member) {
  const settings = await getAutoroleAsync(member.guild.id)
  if (settings.restoreEnabled) loadMembers(member.guild)
  if (!settings.enabled) return

  // Left over if they were here before and left while the bot was offline
  if (getConnectionStatus()) await cancelJobs(memberJobs(member))

  if (member.pending && !member.user.bot) await waitForRules(member)
  else await grantAfterDelay(member, settings)
}

/**
 * Continue once a member accepts the server rules. After a restart the old state is unknown,
 * so the waiting job decides, not the event alone.
 * @param {import('discord.js').GuildMember|import('discord.js').PartialGuildMember} oldMember
 * @param {import('discord.js').GuildMember} newMember
 */
async function handleUpdate(oldMember, newMember) {
  if (newMember.pending || oldMember.pending === false) return

  const wasWaiting =
    waitingInMemory.delete(memberKey(newMember)) ||
    (getConnectionStatus() &&
      (await cancelJobs({ ...memberJobs(newMember), status: 'waiting' })) > 0)
  if (!wasWaiting) return

  const settings = await getAutoroleAsync(newMember.guild.id)
  if (settings.enabled) await grantAfterDelay(newMember, settings)
}

/**
 * Catch up on members who accepted the rules or left while the bot or MongoDB was down
 * @param {import('discord.js').Client} client
 */
async function checkWaitingMembers(client) {
  if (!getConnectionStatus()) return
  for (const job of await findJobs({ type: JOB_TYPE, status: 'waiting' })) {
    const guild = client.guilds.cache.get(job.guildId)
    if (!guild?.available) continue
    try {
      const member = await fetchMember(guild, job.data.userId)
      if (!member) await cancelJobs({ _id: job._id })
      else await handleUpdate({}, member)
    } catch (error) {
      logger.warn(
        { guildId: guild.id, userId: job.data.userId, error: error.message },
        'Could not check a member who was in rules screening'
      )
    }
  }
}

/**
 * Cancel what a leaving member was waiting for, and save their roles if restoring is on
 * @param {import('discord.js').GuildMember|import('discord.js').PartialGuildMember} member
 */
async function handleLeave(member) {
  waitingInMemory.delete(memberKey(member))
  if (!getConnectionStatus()) return
  const cancelled = await cancelJobs(memberJobs(member))

  const { restoreEnabled } = await getAutoroleAsync(member.guild.id)
  if (!restoreEnabled || member.user.bot) return

  const ids = { guildId: member.guild.id, userId: member.id }
  if (member.partial) {
    logger.warn(ids, 'Could not save roles: the bot never saw this member')
    loadMembers(member.guild) // Restoring was turned on in the web panel
    return
  }
  const roleIds = member.roles.cache
    .filter((role) => !role.managed && role.id !== member.guild.id)
    .map((role) => role.id)
  // If they left before getting their old roles back, keep those too
  const update = cancelled
    ? { $addToSet: { roleIds: { $each: roleIds } }, $set: { savedAt: new Date() } }
    : { $set: { roleIds, savedAt: new Date() } }
  await SavedMemberRoles.updateOne(ids, update, { upsert: true })
}

/**
 * Delete every saved role of a server
 * @param {string} guildId
 */
async function deleteSavedRoles(guildId) {
  if (getConnectionStatus()) await SavedMemberRoles.deleteMany({ guildId })
}

/**
 * Clean up after the bot leaves a server
 * @param {string} guildId
 */
async function handleGuildRemoved(guildId) {
  if (!getConnectionStatus()) return
  await cancelJobs({ guildId })
  await deleteSavedRoles(guildId)
}

registerJobHandler(JOB_TYPE, async (job, client) => {
  const guild = client.guilds.cache.get(job.guildId)
  if (!guild) return
  if (!guild.available) throw new Error('The server is unavailable')

  const settings = await getAutoroleAsync(job.guildId)
  if (!settings.enabled) return

  const member = await fetchMember(guild, job.data.userId)
  if (!member) return
  // They left and returned while the bot was offline
  if (member.pending) await waitForRules(member)
  else await grantRoles(member, settings)
})

module.exports = {
  fetchMember,
  getRoleProblem,
  loadMembers,
  loadMembersForRestore,
  handleJoin,
  handleUpdate,
  checkWaitingMembers,
  handleLeave,
  handleGuildRemoved,
  deleteSavedRoles,
}
