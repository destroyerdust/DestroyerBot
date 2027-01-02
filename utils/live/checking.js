/**
 * @fileoverview Checks who is live, and makes the alerts match it.
 */

const logger = require('../../logger')
const LiveChannel = require('../../models/LiveChannel')
const LivePost = require('../../models/LivePost')
const { getConnectionStatus } = require('../database')
const platforms = require('../livePlatforms')
const { PlatformError } = require('../livePlatforms/request')
const { advance } = require('../liveSession')
const { runInOrder } = require('../runInOrder')
const { forgetFailures, ask } = require('./asking')
const {
  findFollowers,
  deleteUnfollowed,
  lookUpMissing,
  refreshNames,
  markNotSetUp,
} = require('./channels')
const { postAlert, updatePost, finishPost } = require('./posts')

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

/** Ask which channels are live, once however many servers follow them */
async function checkChannels(client, platform, channels, followers) {
  const wanted = new Set(
    followers.filter(({ settings }) => settings.enabled).map(({ streamer }) => streamer.name)
  )
  const unfinished = new Set(
    (await LivePost.distinct('liveChannelId', { deleteAt: null })).map(String)
  )
  const isWatched = ({ id, status, names }) =>
    status !== 'offline' || unfinished.has(id) || names.some((name) => wanted.has(name))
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
  forgetFailures(platform)
  for (const channel of watched) {
    try {
      await updateChannel(client, channel, streams.get(channel.platformId), followers)
    } catch (error) {
      logger.warn({ platform, error: error.message }, 'Could not update the posts of a stream')
    }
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
    forgetFailures(platform)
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

module.exports = { checkPlatform, startChecking }
