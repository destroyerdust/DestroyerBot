/**
 * @fileoverview Tells servers when the streamers they follow go live.
 * The settings hold only what admins chose. LiveChannel holds what the bot found out about a
 * channel, once for all servers, and LivePost is the post of one stream in one server.
 */

const { createHash } = require('node:crypto')
const {
  ButtonStyle,
  ComponentType,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  TimestampStyles,
  time,
} = require('discord.js')
const logger = require('../logger')
const GuildSettings = require('../models/GuildSettings')
const LiveChannel = require('../models/LiveChannel')
const LivePost = require('../models/LivePost')
const { getConnectionStatus } = require('./database')
const { deleteLiveAsync, getLiveAsync } = require('./guildSettings')
const { fillPlaceholdersOnce, getChannelProblem } = require('./leveling')
const platforms = require('./livePlatforms')
const { PlatformError } = require('./livePlatforms/request')
const { advance } = require('./liveSession')
const { canPostIn } = require('./roleMenu')
const { runInOrder } = require('./runInOrder')
const { cancelJobs, findJobs, registerJobHandler, scheduleJob } = require('./scheduler')

const JOB_TYPE = 'live-cleanup'
const MINUTE_MS = 60 * 1000
const DAY_MS = 24 * 60 * MINUTE_MS
const CLEANUP_DELAY_MS = 30 * DAY_MS
const POST_LIFETIME_MS = 7 * DAY_MS
const MAX_WAIT_MS = 30 * MINUTE_MS
const EDIT_INTERVAL_MS = 5 * MINUTE_MS
const UNCONFIRMED_MS = 2 * MINUTE_MS // Discord remembers a nonce for a few minutes
const MAX_END_GAP_MS = 15 * MINUTE_MS
const MAX_MESSAGE_LENGTH = 2000
const MAX_TITLE_LENGTH = 256
const COLOR = 0x5865f2

const UNAVAILABLE = 'Live alerts are unavailable right now. Try again later.'

// Errors that a second try would not change
const REFUSALS = [
  RESTJSONErrorCodes.UnknownMessage,
  RESTJSONErrorCodes.UnknownChannel,
  RESTJSONErrorCodes.MissingAccess,
  RESTJSONErrorCodes.MissingPermissions,
]

// Without a connection, nothing reached Discord
const NOT_CONNECTED = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH']

/** Platforms that failed: how often in a row, when to ask again, and what happened */
const waits = new Map()
const refreshTimes = new Map()

const isWaiting = (platform) => waits.get(platform)?.until > Date.now()

/**
 * Ask a platform. After an error it is left alone for a while, longer each time
 * @param {string} platform - A key of the platforms
 * @param {(api: Object) => Promise} run
 * @throws {PlatformError} If the platform fails, or failed a moment ago
 */
async function ask(platform, run) {
  if (isWaiting(platform)) throw new PlatformError(waits.get(platform).message)
  const api = platforms[platform]
  try {
    return await run(api)
  } catch (error) {
    // Only messages that are known to have no keys or links in them
    const message =
      error instanceof PlatformError
        ? error.message
        : `${api.label} sent an unexpected answer (${error.name})`
    const failures = (waits.get(platform)?.failures ?? 0) + 1
    const delay =
      error.retryAfterMs ?? Math.min(api.checkEveryMs * 2 ** (failures - 1), MAX_WAIT_MS)
    const until = Date.now() + delay
    waits.set(platform, { failures, until, message })
    logger.warn({ platform, error: message, until: new Date(until) }, 'A live platform failed')
    throw new PlatformError(message)
  }
}

/**
 * Explain which platforms can't be asked right now
 * @param {string[]} keys - Keys of the platforms
 * @returns {string[]}
 */
function getPlatformProblems(keys) {
  return keys
    .filter((key) => platforms[key].isSetUp() && isWaiting(key))
    .map((key) => {
      const { message, until } = waits.get(key)
      const retryAt = time(new Date(until), TimestampStyles.RelativeTime)
      return `${message}. I'll try again ${retryAt}.`
    })
}

/**
 * Find out what the bot knows about a streamer
 * @param {{platform: string}} streamer
 * @param {Object} [channel] - Their LiveChannel
 * @returns {{state: string, problem: string|null}} The same states as in the web panel
 */
function describeStreamer({ platform }, channel) {
  const { label } = platforms[platform]
  const problems = {
    notFound: `not found on ${label}. Check the name`,
    limit: `not checked, because I can't follow more ${label} channels right now`,
    notSetUp: `not checked, because ${label} alerts aren't set up on this bot`,
  }
  if (!channel) return { state: 'checking', problem: null }
  if (channel.problem) return { state: channel.problem, problem: problems[channel.problem] }
  if (channel.failingSince && Date.now() - channel.failingSince >= DAY_MS) {
    const problem = `gone from ${label} for more than 24 hours. The account may be deleted or banned`
    return { state: 'failing', problem }
  }
  return { state: channel.status === 'live' ? 'live' : 'offline', problem: null }
}

/**
 * Get what the bot knows about streamers
 * @param {{platform: string, name: string}[]} streamers
 * @returns {Promise<(Object|undefined)[]>} Their LiveChannels, in the same order
 */
async function findChannels(streamers) {
  const names = streamers.map(({ name }) => name)
  const channels = await LiveChannel.find({ names: { $in: names } })
  return streamers.map(({ platform, name }) =>
    channels.find((channel) => channel.platform === platform && channel.names.includes(name))
  )
}

/**
 * Check that the bot can post alerts in a channel
 * @param {import('discord.js').Guild} guild
 * @param {import('discord.js').GuildTextBasedChannel} [channel]
 * @returns {string|null} What is wrong with it, or null
 */
function getPostProblem(guild, channel) {
  const problem = getChannelProblem(guild, channel)
  return problem ?? (canPostIn(guild, channel) ? null : "doesn't let me post embeds")
}

/**
 * Check that the bot can ping a role
 * @param {import('discord.js').Guild} guild
 * @param {string} roleId
 * @returns {string|null} What is wrong with it, or null
 */
function getPingProblem(guild, roleId) {
  const role = guild.roles.cache.get(roleId)
  if (!role) return 'was deleted'
  const canPing =
    role.mentionable || guild.members.me.permissions.has(PermissionFlagsBits.MentionEveryone)
  return canPing ? null : "can't be pinged without the Mention Everyone permission"
}

/**
 * Write the alert of a live stream
 * @param {Object} channel - A LiveChannel
 * @param {{message: string, roleId: string|null}} settings
 * @returns {Object} The message for Discord
 */
function buildAlert(channel, { message, roleId }) {
  const { platform, name, title, game, imageUrl, startedAt } = channel
  const { label, getUrl } = platforms[platform]
  const url = getUrl(channel)
  const text = fillPlaceholdersOnce(message, { streamer: name, title, game, platform: label, url })
  return {
    content: `${roleId ? `<@&${roleId}> ` : ''}${text}`.slice(0, MAX_MESSAGE_LENGTH),
    embeds: [
      {
        author: { name: `${name} is live on ${label}` },
        title: (title.trim() || name).slice(0, MAX_TITLE_LENGTH),
        url,
        color: COLOR,
        fields: [
          ...(game ? [{ name: 'Category', value: game, inline: true }] : []),
          {
            name: 'Started',
            value: time(startedAt, TimestampStyles.RelativeTime),
            inline: true,
          },
        ],
        ...(imageUrl && { image: { url: imageUrl } }),
      },
    ],
    components: [
      {
        type: ComponentType.ActionRow,
        components: [{ type: ComponentType.Button, style: ButtonStyle.Link, label: 'Watch', url }],
      },
    ],
    // The title comes from the streamer, and must not ping anyone
    allowedMentions: roleId ? { roles: [roleId] } : { parse: [] },
  }
}

function formatLength(ms) {
  const minutes = Math.max(1, Math.round(ms / MINUTE_MS))
  const hours = Math.floor(minutes / 60)
  return [hours && `${hours}h`, minutes % 60 && `${minutes % 60}m`].filter(Boolean).join(' ')
}

/**
 * Write what stays of an alert after the stream
 * @param {Object} post - A LivePost
 * @param {Object} channel - Its LiveChannel
 * @param {Object} [session] - The channel while its stream was the one in the post
 */
function buildEndedPost(post, channel, session) {
  const { label, getUrl } = platforms[channel.platform]
  const { startedAt, lastLiveAt, endedAt } = session ?? {}
  // After a longer gap, nobody knows when the stream ended
  const length =
    endedAt && endedAt - lastLiveAt <= MAX_END_GAP_MS ? formatLength(endedAt - startedAt) : null
  return {
    content:
      `${channel.name}'s stream on ${label} has ended.` +
      (length ? ` It was live for ${length}.` : ''),
    embeds: [
      {
        author: { name: `${channel.name} was live on ${label}` },
        title: (post.title.trim() || channel.name).slice(0, MAX_TITLE_LENGTH),
        url: getUrl(channel),
        color: COLOR,
        fields: [
          ...(post.game ? [{ name: 'Category', value: post.game, inline: true }] : []),
          ...(length ? [{ name: 'Length', value: length, inline: true }] : []),
        ],
      },
    ],
    components: [],
    allowedMentions: { parse: [] },
  }
}

const withDefaults = ({ message, roleId }, settings) => ({
  message: message ?? settings.message,
  roleId: roleId ?? settings.roleId,
})
const getChannelId = (streamer, settings) => streamer.channelId ?? settings.channelId

/** Never touch a post again. MongoDB deletes the record later */
const finish = (filter) =>
  LivePost.updateMany(filter, { $set: { deleteAt: new Date(Date.now() + POST_LIFETIME_MS) } })

/**
 * Run a request about a post, and sort its errors
 * @returns {Promise<'done'|'refused'|'failed'|'unanswered'>} 'refused' if trying again is pointless,
 * 'unanswered' if Discord may have done it
 */
async function tryRequest(context, run) {
  try {
    await run()
    return 'done'
  } catch (error) {
    // An admin who deletes a post doesn't want it, so that is no problem
    if (error.code !== RESTJSONErrorCodes.UnknownMessage) {
      logger.warn({ ...context, error: error.message }, 'Live alert failed')
    }
    if (REFUSALS.includes(error.code)) return 'refused'
    return error.status || NOT_CONNECTED.includes(error.code) ? 'failed' : 'unanswered'
  }
}

async function createPost(guild, channel, channelId) {
  try {
    return await LivePost.create({
      guildId: guild.id,
      liveChannelId: channel._id,
      streamId: channel.streamId,
      channelId,
      title: channel.title,
      game: channel.game,
      editedAt: new Date(),
    })
  } catch (error) {
    if (error.code === 11000) return null
    throw error
  }
}

/**
 * Post an alert. The record is stored first, so a crash can't lead to a second post
 */
async function postAlert({ guild, settings, streamer }, channel, unconfirmed) {
  if (Date.now() >= channel.announceUntil) return
  // A crash came between the record and its message ID. Later than this, it could be a second post
  if (unconfirmed && Date.now() - unconfirmed.editedAt > UNCONFIRMED_MS) return
  const channelId = getChannelId(streamer, settings)
  const post = unconfirmed ?? (await createPost(guild, channel, channelId))
  if (!post) return

  const context = { guildId: guild.id, channelId, platform: channel.platform }
  const target = guild.channels.cache.get(channelId)
  const problem = getPostProblem(guild, target)
  if (problem) {
    logger.warn(context, `Live alert skipped: the channel ${problem}`)
    await finish({ _id: post._id })
    return
  }
  const { message, roleId } = withDefaults(streamer, settings)
  const isRoleMissing = roleId && !guild.roles.cache.has(roleId)
  if (isRoleMissing) logger.warn({ ...context, roleId }, 'Live alert without its role: it is gone')

  const nonce = createHash('sha256')
    .update(`${guild.id}:${channel.id}:${channel.streamId}`)
    .digest('hex')
  let posted
  const result = await tryRequest(context, async () => {
    posted = await target.send({
      ...buildAlert(channel, { message, roleId: isRoleMissing ? null : roleId }),
      // If Discord got the post but its answer was lost, the next try doesn't post it again
      nonce: nonce.slice(0, 25),
      enforceNonce: true,
    })
  })
  if (result === 'done') {
    await LivePost.updateOne({ _id: post._id }, { $set: { channelId, messageId: posted.id } })
  }
  if (result === 'refused') await finish({ _id: post._id })
  // The record of an unanswered one stays, because the post may be there
  if (result === 'failed') await LivePost.deleteOne({ _id: post._id })
}

async function updatePost({ guild, settings, streamer }, channel, post) {
  const { title, game } = channel
  if (post.title === title && post.game === game) return
  if (Date.now() - post.editedAt < EDIT_INTERVAL_MS) return
  const context = { guildId: guild.id, channelId: post.channelId, platform: channel.platform }
  const result = await tryRequest(context, () =>
    guild.channels.cache
      .get(post.channelId)
      ?.messages.edit(post.messageId, buildAlert(channel, withDefaults(streamer, settings)))
  )
  if (result === 'refused') await finish({ _id: post._id })
  if (result === 'done') {
    await LivePost.updateOne({ _id: post._id }, { $set: { title, game, editedAt: new Date() } })
  }
}

async function finishPost(client, post, channel, session) {
  const guild = client.guilds.cache.get(post.guildId)
  // In a Discord outage the channels are missing. The next check tries again
  if (guild && !guild.available) return
  const target = guild?.channels.cache.get(post.channelId)
  if (target && post.messageId) {
    const { onEnd } = await getLiveAsync(post.guildId)
    const context = { guildId: guild.id, channelId: target.id, platform: channel.platform }
    const result = await tryRequest(context, () =>
      onEnd === 'delete'
        ? target.messages.delete(post.messageId)
        : target.messages.edit(post.messageId, buildEndedPost(post, channel, session))
    )
    if (result === 'failed' || result === 'unanswered') return
  }
  await finish({ _id: post._id })
}

/**
 * Save what a check found about a channel, then make the posts in every server match it
 */
async function updateChannel(client, before, stream, followers) {
  const channel = await LiveChannel.findByIdAndUpdate(
    before._id,
    { $set: advance(before, stream, new Date()) },
    { returnDocument: 'after' }
  )
  if (!channel) return

  const { streamId, status } = channel
  const posts = await LivePost.find({
    liveChannelId: channel._id,
    $or: [{ deleteAt: null }, { streamId }],
  })
  const isOver = (post) => status === 'offline' || post.streamId !== streamId
  const tasks = posts
    .filter((post) => !post.deleteAt && isOver(post))
    .map((post) => {
      const session = [channel, before].find((state) => state.streamId === post.streamId)
      return finishPost(client, post, channel, session)
    })

  if (status === 'live') {
    for (const follower of followers) {
      const { guild, settings, streamer } = follower
      if (!settings.enabled || !guild.available || !channel.names.includes(streamer.name)) continue
      const post = posts.find((old) => old.guildId === guild.id && old.streamId === streamId)
      if (post?.deleteAt) continue
      tasks.push(
        post?.messageId ? updatePost(follower, channel, post) : postAlert(follower, channel, post)
      )
    }
  }
  const failed = (await Promise.allSettled(tasks)).find(({ status }) => status === 'rejected')
  if (failed) throw failed.reason
}

/**
 * Get every streamer that the servers follow on a platform
 * @returns {Promise<{guild: import('discord.js').Guild, settings: Object, streamer: Object}[]>}
 */
async function findFollowers(client, platform) {
  const stored = await GuildSettings.find({ 'live.streamers.platform': platform }, 'guildId live')
  return stored.flatMap(({ guildId, live }) => {
    const guild = client.guilds.cache.get(guildId)
    if (!guild) return []
    return live.streamers
      .filter((streamer) => streamer.platform === platform)
      .map((streamer) => ({ guild, settings: live, streamer }))
  })
}

/** A channel that is still live is kept until its posts are finished */
async function deleteUnfollowed(platform, followers) {
  const names = followers.map(({ streamer }) => streamer.name)
  const unfollowed = { platform, status: 'offline', names: { $nin: names } }
  const ids = await LiveChannel.distinct('_id', unfollowed)
  if (ids.length === 0) return
  await finish({ liveChannelId: { $in: ids }, deleteAt: null })
  await LiveChannel.deleteMany({ ...unfollowed, _id: { $in: ids } })
}

async function hasRoom(client, platform) {
  const max = platforms[platform].getMaxChannels?.()
  if (!max) return true
  await deleteUnfollowed(platform, await findFollowers(client, platform))
  return (await LiveChannel.countDocuments({ platform, platformId: { $ne: null } })) < max
}

/**
 * Find a streamer on their platform, and store the result for all servers
 * @param {import('discord.js').Client} client
 * @param {string} platform
 * @param {string} name - From parseStreamer
 * @returns {Promise<Object>} The LiveChannel, with a `problem` if it can't be checked
 * @throws {PlatformError} If the platform can't be asked
 */
function lookUpStreamer(client, platform, name) {
  return runInOrder(`live lookup ${platform}`, async () => {
    const found = await ask(platform, (api) => api.lookUp(name))
    const now = new Date()
    let changes = { problem: 'notFound', name, lastCheckedAt: now }
    if (found) {
      const known = await LiveChannel.findOne({ platform, platformId: found.platformId })
      if (known) {
        await LiveChannel.deleteOne({ platform, names: name, platformId: null })
        return LiveChannel.findByIdAndUpdate(
          known._id,
          {
            $set: { name: found.name, problem: null, failingSince: null },
            $addToSet: { names: name },
          },
          { returnDocument: 'after' }
        )
      }
      changes = (await hasRoom(client, platform))
        ? { ...found, problem: null, lastCheckedAt: null }
        : { name: found.name, problem: 'limit', lastCheckedAt: now }
    }
    return LiveChannel.findOneAndUpdate(
      { platform, names: { $elemMatch: { $eq: name } } },
      { $set: changes, $setOnInsert: { names: [name] } },
      { upsert: true, returnDocument: 'after' }
    )
  })
}

/** Look up names that are new, and the ones that failed, after a while */
async function lookUpMissing(client, platform, channels, followers) {
  const isDue = async ({ problem, lastCheckedAt }) => {
    if (problem === 'limit') return hasRoom(client, platform)
    const isLate = Date.now() - lastCheckedAt >= platforms[platform].refreshEveryMs
    return problem === 'notSetUp' || (problem === 'notFound' && isLate)
  }
  const found = []
  for (const name of new Set(followers.map(({ streamer }) => streamer.name))) {
    const channel = channels.find(({ names }) => names.includes(name))
    if (channel && !(await isDue(channel))) continue
    found.push(await lookUpStreamer(client, platform, name))
  }
  return found
}

/** Ask which channels are live, once however many servers follow them */
async function checkChannels(client, platform, channels, followers) {
  const wanted = new Set(
    followers.filter(({ settings }) => settings.enabled).map(({ streamer }) => streamer.name)
  )
  const isWatched = ({ status, names }) =>
    status !== 'offline' || names.some((name) => wanted.has(name))
  const checkable = channels.filter(({ problem }) => !problem)

  // The bot doesn't know what these do. When alerts are turned on, an old stream must stay quiet
  const idle = checkable.filter((channel) => channel.lastCheckedAt && !isWatched(channel))
  if (idle.length > 0) {
    const ids = idle.map(({ _id }) => _id)
    await LiveChannel.updateMany({ _id: { $in: ids } }, { $set: { lastCheckedAt: null } })
  }

  const watched = checkable.filter(isWatched)
  if (watched.length === 0) return
  const streams = await ask(platform, (api) => api.check(watched))
  waits.delete(platform)
  for (const channel of watched) {
    try {
      await updateChannel(client, channel, streams.get(channel.platformId), followers)
    } catch (error) {
      logger.warn({ platform, error: error.message }, 'Could not update the posts of a stream')
    }
  }
}

/** Read the names again now and then, for streamers who renamed or lost their account */
async function refreshNames(platform) {
  if (Date.now() < refreshTimes.get(platform)) return
  const channels = await LiveChannel.find({ platform, platformId: { $ne: null } })
  if (channels.length > 0) {
    const ids = channels.map(({ platformId }) => platformId)
    const names = await ask(platform, (api) => api.refresh(ids))
    for (const channel of channels) {
      const name = names.get(channel.platformId)
      channel.set(
        name ? { name, failingSince: null } : { failingSince: channel.failingSince ?? new Date() }
      )
      await channel.save()
    }
  }
  refreshTimes.set(platform, Date.now() + platforms[platform].refreshEveryMs)
}

async function markNotSetUp(platform, followers) {
  const problem = 'notSetUp'
  await LiveChannel.updateMany({ platform, problem: { $ne: problem } }, { $set: { problem } })
  const known = new Set(await LiveChannel.distinct('names', { platform }))
  for (const name of new Set(followers.map(({ streamer }) => streamer.name))) {
    if (!known.has(name)) await LiveChannel.create({ platform, names: [name], name, problem })
  }
}

/**
 * Check every followed streamer of a platform, and post, update or finish alerts
 * @param {import('discord.js').Client} client
 * @param {string} platform - A key of the platforms
 */
async function checkPlatform(client, platform) {
  if (!getConnectionStatus()) return
  const followers = await findFollowers(client, platform)
  await deleteUnfollowed(platform, followers)
  if (!platforms[platform].isSetUp()) {
    await markNotSetUp(platform, followers)
    return
  }
  await LiveChannel.updateMany(
    { platform, problem: 'notSetUp', platformId: { $ne: null } },
    { $set: { problem: null } }
  )
  try {
    const channels = await LiveChannel.find({ platform })
    // Known channels first, so a lookup that fails doesn't hold them up
    await checkChannels(client, platform, channels, followers)
    const found = await lookUpMissing(client, platform, channels, followers)
    await checkChannels(client, platform, found, followers)
    await refreshNames(platform)
    waits.delete(platform)
  } catch (error) {
    // ask() logged it, and stops the next checks for a while
    if (!(error instanceof PlatformError)) throw error
  }
}

/**
 * Check every platform now, then on its own timer
 * @param {import('discord.js').Client} client
 */
function startChecking(client) {
  for (const [platform, { checkEveryMs }] of Object.entries(platforms)) {
    const check = () =>
      runInOrder(`live ${platform}`, () => checkPlatform(client, platform)).catch((error) =>
        logger.warn({ platform, error: error.message }, 'Could not check for live streams')
      )
    check()
    setInterval(check, checkEveryMs)
  }
}

/**
 * Plan to delete a server's live settings 30 days after the bot left
 * @param {string} guildId
 */
async function handleGuildRemoved(guildId) {
  if (!getConnectionStatus()) return
  await cancelJobs({ type: JOB_TYPE, guildId })
  if (!(await GuildSettings.exists({ guildId, live: { $exists: true } }))) return
  await scheduleJob({
    type: JOB_TYPE,
    guildId,
    runAt: new Date(Date.now() + CLEANUP_DELAY_MS),
  })
}

/**
 * Keep the live settings of a server that the bot returned to
 * @param {string} guildId
 */
async function handleGuildJoined(guildId) {
  if (getConnectionStatus()) await cancelJobs({ type: JOB_TYPE, guildId })
}

/**
 * Catch up on servers the bot joined or left while it was offline
 * @param {import('discord.js').Client} client
 */
async function catchUp(client) {
  if (!getConnectionStatus()) return
  await cancelJobs({ type: JOB_TYPE, guildId: { $in: [...client.guilds.cache.keys()] } })
  for (const guildId of await GuildSettings.distinct('guildId', { live: { $exists: true } })) {
    if (client.guilds.cache.has(guildId)) continue
    const planned = await findJobs({ type: JOB_TYPE, guildId, status: { $ne: 'failed' } })
    if (planned.length === 0) await handleGuildRemoved(guildId)
  }
}

registerJobHandler(JOB_TYPE, async ({ guildId }, client) => {
  if (!client.guilds.cache.has(guildId)) await deleteLiveAsync(guildId)
})

module.exports = {
  UNAVAILABLE,
  getPlatformProblems,
  describeStreamer,
  findChannels,
  getPostProblem,
  getPingProblem,
  buildAlert,
  withDefaults,
  getChannelId,
  lookUpStreamer,
  checkPlatform,
  startChecking,
  handleGuildRemoved,
  handleGuildJoined,
  catchUp,
}
