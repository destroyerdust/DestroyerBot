/**
 * @fileoverview What the bot knows about the streamers that servers follow.
 */

const { DAY_MS } = require('../duration')
const GuildSettings = require('../../models/GuildSettings')
const LiveChannel = require('../../models/LiveChannel')
const LivePost = require('../../models/LivePost')
const platforms = require('../livePlatforms')
const { runInOrder } = require('../runInOrder')
const { ask } = require('./asking')

const refreshTimes = new Map()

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

/** A channel is kept until its stream is over and its posts are finished */
async function deleteUnfollowed(platform, followers) {
  const names = followers.map(({ streamer }) => streamer.name)
  const unfollowed = { platform, status: 'offline', names: { $nin: names } }
  const unfinished = await LivePost.distinct('liveChannelId', { deleteAt: null })
  await LiveChannel.deleteMany({ ...unfollowed, _id: { $nin: unfinished } })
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

module.exports = {
  describeStreamer,
  findChannels,
  findFollowers,
  deleteUnfollowed,
  lookUpStreamer,
  lookUpMissing,
  refreshNames,
  markNotSetUp,
}
