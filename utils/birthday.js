/**
 * @fileoverview Members' birthdays, the daily post and the birthday role.
 * The settings in MongoDB decide when a server's next post goes out. syncPosts compares them with
 * the planned jobs every minute, so whoever changes a setting never has to touch a job.
 */

const { isDeepStrictEqual } = require('node:util')
const { PermissionFlagsBits } = require('discord.js')
const logger = require('../logger')
const Birthday = require('../models/Birthday')
const GuildSettings = require('../models/GuildSettings')
const SavedMemberRoles = require('../models/SavedMemberRoles')
const { MONTHS, checkDate, getAge, getBirthdaysOn } = require('./birthdayDates')
const { getConnectionStatus } = require('./database')
const {
  fetchMember,
  getRoleProblem,
  fetchMembers,
  fillPlaceholdersOnce,
  getChannelProblem,
} = require('./discordHelpers')
const { getBirthdayAsync } = require('./guildSettings')
const { runInOrder } = require('./runInOrder')
const { cancelJobs, findJobs, registerJobHandler, scheduleJob } = require('./scheduler')
const { getNextDate, getHourStart, getToday } = require('./zonedDates')

const POST_JOB_TYPE = 'birthday-post'
const ROLE_REMOVAL_JOB_TYPE = 'birthday-role-removal'
const SYNC_INTERVAL_MS = 60 * 1000
const ROLE_DURATION_MS = 24 * 60 * 60 * 1000
const REMOVAL_RETRY_MS = 60 * 60 * 1000
const UPCOMING_LENGTH = 10
const MAX_MESSAGE_LENGTH = 2000
const MAX_MENTIONS = 100 // Discord's limit for allowed_mentions

const UNAVAILABLE = 'Birthdays are unavailable right now. Try again later.'

const formatDate = ({ month, day }) => `${MONTHS[month - 1]} ${day}`

/**
 * Add the options that setBirthday reads
 * @param {import('discord.js').SlashCommandSubcommandBuilder} subcommand
 */
function addDateOptions(subcommand) {
  return subcommand
    .addIntegerOption((option) =>
      option
        .setName('month')
        .setDescription('The month')
        .setRequired(true)
        .addChoices(MONTHS.map((name, index) => ({ name, value: index + 1 })))
    )
    .addIntegerOption((option) =>
      option
        .setName('day')
        .setDescription('The day of the month')
        .setRequired(true)
        .setMinValue(1)
        .setMaxValue(31)
    )
    .addIntegerOption((option) =>
      option.setName('year').setDescription('The birth year, only needed to show an age')
    )
}

/**
 * Check and save the birthday that someone entered. The member's privacy settings are kept
 * @param {{guildId: string, userId: string}} ids
 * @param {import('discord.js').CommandInteractionOptionResolver} options
 * @returns {Promise<{problem: string|null, date: string}>} What is wrong with it, and the date as text
 */
async function setBirthday(ids, options) {
  const month = options.getInteger('month')
  const day = options.getInteger('day')
  const year = options.getInteger('year')
  const { timezone } = await getBirthdayAsync(ids.guildId)
  const problem = checkDate({ month, day, year }, getToday(timezone))
  if (!problem) {
    await Birthday.updateOne(ids, { $set: { month, day, year, leftAt: null } }, { upsert: true })
  }
  return { problem, date: `${formatDate({ month, day })}${year ? `, ${year}` : ''}` }
}

/**
 * Delete a birthday
 * @param {{guildId: string, userId: string}} ids
 * @returns {Promise<boolean>} Whether there was one
 */
async function removeBirthday(ids) {
  return (await Birthday.deleteOne(ids)).deletedCount > 0
}

/**
 * Change who can see what
 * @param {{guildId: string, userId: string}} ids
 * @param {{showAge?: boolean, hidden?: boolean}} changes
 * @returns {Promise<Object|null>} The birthday, or null if none is saved
 */
function setPrivacy(ids, changes) {
  return Birthday.findOneAndUpdate(ids, { $set: changes }, { returnDocument: 'after' })
}

/**
 * Find the birthday of a member who is in the server
 * @param {{guildId: string, userId: string}} ids
 * @returns {Promise<Object|null>}
 */
function findBirthday(ids) {
  return Birthday.findOne({ ...ids, leftAt: null })
}

/**
 * Get the next birthdays of members who aren't hidden
 * @param {string} guildId
 * @param {string} today
 * @returns {Promise<Object[]>}
 */
async function getUpcoming(guildId, today) {
  const [, month, day] = today.split('-').map(Number)
  const find = (dates, limit) =>
    Birthday.find({ guildId, hidden: false, leftAt: null, $or: dates })
      .sort({ month: 1, day: 1, userId: 1 })
      .limit(limit)
  const thisYear = await find(
    [{ month: { $gt: month } }, { month, day: { $gte: day } }],
    UPCOMING_LENGTH
  )
  const missing = UPCOMING_LENGTH - thisYear.length
  if (missing === 0) return thisYear
  return [
    ...thisYear,
    ...(await find([{ month: { $lt: month } }, { month, day: { $lt: day } }], missing)),
  ]
}

/**
 * Get a member's age, if they and the server both show it
 * @returns {number|null}
 */
function getShownAge(birthday, settings, date) {
  return birthday.showAge && settings.showAge ? getAge(birthday, date) : null
}

/**
 * Write the post for everyone with a birthday on a date. Names that don't fit are counted instead
 * @param {import('discord.js').Guild} guild
 * @param {Object} settings - Birthday settings
 * @param {Object[]} birthdays - At least one
 * @param {string} date
 * @returns {{content: string, allowedMentions: {users: string[]}}}
 */
function buildPost(guild, settings, birthdays, date) {
  const names = birthdays.map((birthday) => {
    const age = getShownAge(birthday, settings, date)
    return `<@${birthday.userId}>${age === null ? '' : ` (${age})`}`
  })
  const template = settings.message.includes('{users}')
    ? settings.message
    : `${settings.message}\n{users}`
  const write = (shown) => {
    const left = names.length - shown
    const parts = [...names.slice(0, shown), ...(left > 0 ? [`${left} more`] : [])]
    const users = [parts.slice(0, -1).join(', '), parts.at(-1)].filter(Boolean).join(' and ')
    return fillPlaceholdersOnce(template, { users, guild: guild.name })
  }

  let shown = Math.min(names.length, MAX_MENTIONS)
  while (shown > 1 && write(shown).length > MAX_MESSAGE_LENGTH) shown--
  return {
    content: write(shown).slice(0, MAX_MESSAGE_LENGTH),
    allowedMentions: { users: birthdays.slice(0, shown).map(({ userId }) => userId) },
  }
}

/**
 * Plan the next post of every server, or move it after a settings change
 * @param {import('discord.js').Client} client
 */
async function syncPosts(client) {
  if (!getConnectionStatus()) return
  const servers = await GuildSettings.find(
    { 'birthday.enabled': true },
    'guildId birthday lastBirthdayPost'
  )
  const jobs = await findJobs({ type: POST_JOB_TYPE })
  for (const { guildId, birthday, lastBirthdayPost } of servers) {
    if (!client.guilds.cache.get(guildId)?.available) continue
    try {
      const planned = jobs.filter((job) => job.guildId === guildId)
      await planPost(guildId, birthday, lastBirthdayPost, planned)
    } catch (error) {
      logger.warn({ guildId, error: error.message }, 'Could not plan a birthday post')
    }
  }
}

async function planPost(guildId, { hour, timezone }, lastBirthdayPost, jobs) {
  if (jobs.some(({ status }) => status === 'running')) return
  // A day whose post failed for good is not planned again
  const failedDates = jobs.filter(({ status }) => status === 'failed').map(({ data }) => data.date)
  const doneDate = [lastBirthdayPost ?? '', ...failedDates].sort().at(-1)

  // Compared by settings, because the run time of a job that waits for a retry also changes
  const data = { date: getNextDate(timezone, doneDate, new Date()), hour, timezone }
  if (jobs.some((job) => job.status === 'pending' && isDeepStrictEqual(job.data, data))) return
  await cancelJobs({
    type: POST_JOB_TYPE,
    guildId,
    status: { $ne: 'running' },
    'data.date': { $ne: doneDate },
  })
  await scheduleJob({
    type: POST_JOB_TYPE,
    guildId,
    runAt: getHourStart(data.date, { hour, timezone }),
    data,
  })
}

/**
 * Take a day, so it can never be posted again
 * @returns {Promise<{undo: () => Promise}|null>} Null if the day or a later one was taken before
 */
async function claimDay(guildId, date) {
  const before = await GuildSettings.findOneAndUpdate(
    { guildId, $or: [{ lastBirthdayPost: null }, { lastBirthdayPost: { $lt: date } }] },
    { $set: { lastBirthdayPost: date } },
    { returnDocument: 'before' }
  )
  if (!before) return null
  const undo = () =>
    GuildSettings.updateOne(
      { guildId, lastBirthdayPost: date },
      { $set: { lastBirthdayPost: before.lastBirthdayPost } }
    )
  return { undo }
}

async function findBirthdaysInServer(guild, date) {
  const birthdays = await Birthday.find({ guildId: guild.id, $or: getBirthdaysOn(date) }).sort({
    userId: 1,
  })
  // Asked from Discord, because members can leave while the bot is offline
  const members = await fetchMembers(
    guild,
    birthdays.map(({ userId }) => userId)
  )
  return { birthdays: birthdays.filter(({ userId }) => members.has(userId)), members }
}

async function runPost({ guildId, data: { date } }, client) {
  const guild = client.guilds.cache.get(guildId)
  if (!guild) return
  const stored = await GuildSettings.findOne({ guildId, 'birthday.enabled': true })
  if (!stored) return
  const { birthday: settings, lastBirthdayPost } = stored
  // The day is over, or the settings changed since the job was planned. syncPosts plans the next post
  const now = new Date()
  if (getNextDate(settings.timezone, lastBirthdayPost, now) !== date) return
  if (getHourStart(date, settings) > now) return

  const { birthdays, members } = await findBirthdaysInServer(guild, date)
  const claim = await claimDay(guildId, date)
  if (!claim || birthdays.length === 0) return

  try {
    await sendPost(guild, settings, birthdays, date)
  } catch (error) {
    await claim.undo()
    throw error
  }
  if (settings.roleId) await giveBirthdayRole(guild, settings.roleId, [...members.values()])
}

async function sendPost(guild, settings, birthdays, date) {
  const channel = guild.channels.cache.get(settings.channelId)
  const problem = getChannelProblem(guild, channel)
  if (problem) {
    logger.warn(
      { guildId: guild.id, channelId: settings.channelId },
      `Birthday post skipped: the channel ${problem}`
    )
    return
  }
  await channel.send({
    ...buildPost(guild, settings, birthdays, date),
    // If Discord got the post but its answer was lost, a retry doesn't post it again
    nonce: `${guild.id}${date.slice(5)}`,
    enforceNonce: true,
  })
}

/**
 * Give the birthday role, and plan its removal. Problems are only logged, because a retry would
 * need to post again
 */
async function giveBirthdayRole(guild, roleId, members) {
  const problem = guild.members.me.permissions.has(PermissionFlagsBits.ManageRoles)
    ? getRoleProblem(guild, roleId)
    : "can't be given without the Manage Roles permission"
  if (problem) {
    logger.warn({ guildId: guild.id, roleId }, `Birthday role skipped: it ${problem}`)
    return
  }

  for (const member of members) {
    if (member.pending) continue
    try {
      // Set if the bot gave the role itself, for a birthday that was corrected to a later day
      const planned = await findJobs({
        type: ROLE_REMOVAL_JOB_TYPE,
        guildId: guild.id,
        'data.userId': member.id,
        'data.roleId': roleId,
      })
      if (member.roles.cache.has(roleId) && planned.length === 0) continue
      // Stored first and kept after an error, because Discord can give the role and still fail to answer
      await scheduleJob({
        type: ROLE_REMOVAL_JOB_TYPE,
        guildId: guild.id,
        runAt: new Date(Date.now() + ROLE_DURATION_MS),
        data: { userId: member.id, roleId },
      })
      await cancelJobs({ _id: { $in: planned.map(({ _id }) => _id) } })
      await member.roles.add(roleId, 'Birthday')
    } catch (error) {
      logger.warn({ guildId: guild.id, roleId, error: error.message }, 'Birthday role failed')
    }
  }
}

async function removeBirthdayRole({ guildId, data: { userId, roleId } }, client) {
  const guild = client.guilds.cache.get(guildId)
  if (!guild) return
  // Autorole would give it back for good to a member who left with the role
  await SavedMemberRoles.updateOne({ guildId, userId }, { $pull: { roleIds: roleId } })
  try {
    const member = await fetchMember(guild, userId)
    if (member?.roles.cache.has(roleId)) await member.roles.remove(roleId, 'Birthday is over')
  } catch (error) {
    // The scheduler gives up after a few minutes, which would leave the role on for good
    logger.warn(
      { guildId, roleId, error: error.message },
      'Could not remove a birthday role, trying again in an hour'
    )
    await scheduleJob({
      type: ROLE_REMOVAL_JOB_TYPE,
      guildId,
      runAt: new Date(Date.now() + REMOVAL_RETRY_MS),
      data: { userId, roleId },
    })
  }
}

/**
 * Save whether a member is in the server now. Read when saving, because they can leave or return
 * while the event waits. Birthdays of members who left are deleted after 30 days
 * @param {{guild: import('discord.js').Guild, id: string}} member
 */
function savePresence({ guild, id }) {
  return runInOrder(`birthday ${guild.id} ${id}`, async () => {
    const ids = { guildId: guild.id, userId: id }
    if (guild.members.cache.has(id)) await Birthday.updateOne(ids, { $set: { leftAt: null } })
    else await Birthday.updateOne({ ...ids, leftAt: null }, { $set: { leftAt: new Date() } })
  })
}

/**
 * Handle a member who joined or left
 * @param {import('discord.js').GuildMember|import('discord.js').PartialGuildMember} member
 */
async function handleJoinOrLeave(member) {
  if (getConnectionStatus()) await savePresence(member)
}

/**
 * Start the 30 days after which the birthdays of a server are deleted
 * @param {string} guildId
 */
async function handleGuildRemoved(guildId) {
  if (!getConnectionStatus()) return
  await cancelJobs({ type: { $in: [POST_JOB_TYPE, ROLE_REMOVAL_JOB_TYPE] }, guildId })
  await Birthday.updateMany({ guildId, leftAt: null }, { $set: { leftAt: new Date() } })
}

/**
 * Catch up on the members of a server that was added or became available again
 * @param {import('discord.js').Guild} guild
 */
async function handleGuildJoined(guild) {
  if (!getConnectionStatus()) return
  const stored = await Birthday.find({ guildId: guild.id }, 'userId leftAt').lean()
  const members = await fetchMembers(
    guild,
    stored.map(({ userId }) => userId)
  )
  for (const { userId, leftAt } of stored) {
    if (members.has(userId) === Boolean(leftAt)) await savePresence({ guild, id: userId })
  }
}

/**
 * Catch up on members and servers that came or left while the bot was offline
 * @param {import('discord.js').Client} client
 */
async function catchUp(client) {
  if (!getConnectionStatus()) return
  for (const guildId of await Birthday.distinct('guildId')) {
    const guild = client.guilds.cache.get(guildId)
    try {
      if (!guild) await handleGuildRemoved(guildId)
      else if (guild.available) await handleGuildJoined(guild)
    } catch (error) {
      logger.warn({ guildId, error: error.message }, 'Could not catch up on birthdays')
    }
  }
}

/**
 * Plan the posts now, then every minute
 * @param {import('discord.js').Client} client
 */
function startPlanningPosts(client) {
  const sync = () =>
    runInOrder('birthday posts', () => syncPosts(client)).catch((error) =>
      logger.warn({ error: error.message }, 'Could not plan the birthday posts')
    )
  sync()
  setInterval(sync, SYNC_INTERVAL_MS)
}

registerJobHandler(POST_JOB_TYPE, runPost)
registerJobHandler(ROLE_REMOVAL_JOB_TYPE, removeBirthdayRole)

module.exports = {
  UNAVAILABLE,
  formatDate,
  addDateOptions,
  setBirthday,
  removeBirthday,
  setPrivacy,
  findBirthday,
  getUpcoming,
  getShownAge,
  buildPost,
  syncPosts,
  handleJoinOrLeave,
  handleGuildRemoved,
  handleGuildJoined,
  catchUp,
  startPlanningPosts,
}
