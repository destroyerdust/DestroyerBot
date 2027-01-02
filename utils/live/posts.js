/**
 * @fileoverview Posts, updates and finishes the alerts in each server.
 */

const { createHash } = require('node:crypto')
const { RESTJSONErrorCodes } = require('discord.js')
const { MINUTE_MS, DAY_MS } = require('../duration')
const logger = require('../../logger')
const LivePost = require('../../models/LivePost')
const { DUPLICATE_KEY } = require('../database')
const { isRefusal } = require('../discordErrors')
const { getEmbedProblem } = require('../discordHelpers')
const { getLiveAsync } = require('../guildSettings')
const { buildAlert, buildEndedPost, withDefaults } = require('./messages')

const POST_LIFETIME_MS = 7 * DAY_MS
const EDIT_INTERVAL_MS = 5 * MINUTE_MS
const UNCONFIRMED_MS = 2 * MINUTE_MS // Discord remembers a nonce for a few minutes
// Without a connection, nothing reached Discord
const NOT_CONNECTED = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH']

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
    if (isRefusal(error)) return 'refused'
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
    if (error.code === DUPLICATE_KEY) return null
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
  const problem = getEmbedProblem(guild, target)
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

module.exports = { getChannelId, postAlert, updatePost, finishPost }
