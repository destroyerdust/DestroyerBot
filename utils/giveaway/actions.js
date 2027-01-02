/**
 * @fileoverview Everything that changes the status or the winners of a giveaway.
 */

const { Types } = require('mongoose')
const logger = require('../../logger')
const Giveaway = require('../../models/Giveaway')
const GiveawayEntry = require('../../models/GiveawayEntry')
const { isRefusal } = require('../discordErrors')
const { runInOrder } = require('../runInOrder')
const { scheduleJob } = require('../scheduler')
const {
  KEEP_MS,
  OPEN,
  ENDED,
  cantPostIn,
  finishedNow,
  findGiveaway,
  getPostingProblem,
} = require('./common')
const { renderPost, updatePost, hasPost } = require('./post')
const { pickWinners } = require('./winners')

const END_JOB_TYPE = 'giveaway-end'
const RETRY_MS = 60 * 1000
const MAX_OPEN = 10
const STILL_STARTING =
  "Discord didn't answer. I keep trying to post this giveaway, so don't start it again."

// IDs of giveaways whose winners are being drawn. Nobody can enter these any more
const drawing = new Set()
const isDrawing = ({ id }) => drawing.has(id)

/**
 * Apply a change if the giveaway still matches the filter. Any request from the web panel is done
 * or out of date after that
 * @returns {Promise<Object|null>} The changed giveaway, or null if something else changed it first
 */
function change(filter, changes) {
  return Giveaway.findOneAndUpdate(
    filter,
    { $set: { ...changes, request: null, problem: null } },
    { returnDocument: 'after' }
  )
}

/**
 * Give up on a start or on a request from the web panel
 * @param {import('discord.js').Guild} guild
 * @param {Object} giveaway - As it was before the attempt
 * @param {string} problem
 */
async function refuse(guild, { _id, channelId, request, status }, problem) {
  // Nobody would read the problem, because the host got it as the answer to the command
  if (!request) return Giveaway.deleteOne({ _id, status: 'starting' })
  // The web panel can't show a channel mention
  const name = guild.channels.cache.get(channelId)?.name
  await Giveaway.updateOne(
    { _id, status, 'request.id': request.id },
    {
      $set: {
        problem: problem.replace(`<#${channelId}>`, name ? `#${name}` : 'that channel'),
        request: null,
        ...(status === 'starting' && { status: 'failed', ...finishedNow() }),
      },
    }
  )
}

/** Plan the job that ends a giveaway. If it ended before, the job only updates its post */
function planEnd({ id, guildId }, runAt) {
  return scheduleJob({ type: END_JOB_TYPE, guildId, runAt, data: { giveawayId: id } })
}

async function getStartProblem(guild, { channelId, endsAt }) {
  // The bot was offline for longer than the giveaway
  if (endsAt <= new Date()) {
    return 'The end time passed before I could post this giveaway. Start it again.'
  }
  const open = await Giveaway.countDocuments({ guildId: guild.id, status: { $in: OPEN } })
  // The giveaway itself is already stored, so it counts too
  if (open > MAX_OPEN) return 'This server already has 10 active giveaways. End one first.'
  return getPostingProblem(guild, channelId)
}

/**
 * Post a stored giveaway. One at a time per server, so that two can't pass the limit together
 * @param {import('discord.js').Guild} guild
 * @param {string} giveawayId
 * @returns {Promise<{giveaway?: Object, problem?: string}>}
 */
function start(guild, giveawayId) {
  return runInOrder(`giveaway start ${guild.id}`, async () => {
    const giveaway = await findGiveaway(guild.id, giveawayId)
    if (giveaway?.status !== 'starting') return { problem: ENDED }
    const problem = await getStartProblem(guild, giveaway)
    if (problem) {
      await refuse(guild, giveaway, problem)
      return { problem }
    }
    await planEnd(giveaway, giveaway.endsAt)
    const channel = guild.channels.cache.get(giveaway.channelId)
    let message
    try {
      message = await channel.send({
        ...renderPost(giveaway, 0),
        // If Discord got the post but its answer was lost, a retry doesn't post it again
        nonce: giveaway.id,
        enforceNonce: true,
      })
    } catch (error) {
      // Discord may have the post, so the giveaway stays and the start is tried again
      if (!isRefusal(error)) throw error
      const problem = cantPostIn(giveaway.channelId)
      await refuse(guild, giveaway, problem)
      logger.warn({ guildId: guild.id, giveawayId, error: error.message }, 'Giveaway not posted')
      return { problem }
    }
    const filter = { _id: giveaway._id, status: 'starting' }
    const started = await change(filter, { status: 'active', messageId: message.id })
    return started ? { giveaway: started } : { problem: ENDED }
  })
}

/**
 * Store a giveaway and post it
 * @param {import('discord.js').Guild} guild
 * @param {Object} fields - The fields of models/Giveaway.js that the host picked
 * @returns {Promise<{giveaway?: Object, problem?: string}>}
 */
async function create(guild, fields) {
  const deleteAt = new Date(fields.endsAt.getTime() + KEEP_MS)
  const giveaway = await Giveaway.create({ ...fields, guildId: guild.id, deleteAt })
  let result = { problem: STILL_STARTING }
  await runOrRetry(giveaway, async () => {
    result = await start(guild, giveaway.id)
  })
  return result
}

/** Run a task for a stored giveaway. If it fails, the end job finishes the work later */
async function runOrRetry(giveaway, task) {
  try {
    await task()
  } catch (error) {
    logger.warn(
      { guildId: giveaway.guildId, giveawayId: giveaway.id, error: error.message },
      'Could not finish a giveaway, trying again in a minute'
    )
    await planEnd(giveaway, new Date(Date.now() + RETRY_MS))
  }
}

const createAnnouncement = (userIds, isReroll) => ({
  nonce: String(new Types.ObjectId()),
  isReroll,
  userIds,
})

/** Do what follows from the end of a giveaway. Safe to repeat */
async function showEnd(guild, { _id, id, deleteAt }) {
  await GiveawayEntry.updateMany({ giveawayId: _id }, { $set: { deleteAt } })
  await updatePost(guild, id)
}

/** Save the end of an active giveaway, and show it */
async function finish(guild, giveaway, changes) {
  const filter = { _id: giveaway._id, status: 'active' }
  const finished = await change(filter, { ...changes, ...finishedNow() })
  if (!finished) return { problem: ENDED }
  await runOrRetry(finished, () => showEnd(guild, finished))
  return { giveaway: finished }
}

/**
 * End a giveaway and pick its winners
 * @param {import('discord.js').Guild} guild
 * @param {Object} giveaway
 * @returns {Promise<{giveaway?: Object, problem?: string, wasPostDeleted?: boolean}>}
 */
async function end(guild, giveaway) {
  if (giveaway.status !== 'active') return { problem: ENDED }
  drawing.add(giveaway.id)
  try {
    return await drawAndFinish(guild, giveaway)
  } finally {
    drawing.delete(giveaway.id)
  }
}

async function drawAndFinish(guild, giveaway) {
  const wasPostDeleted = !(await hasPost(guild, giveaway))
  const winnerIds = wasPostDeleted ? [] : await pickWinners(guild, giveaway, giveaway.winnerCount)
  const result = await finish(guild, giveaway, {
    status: 'ended',
    winnerIds,
    announcement: winnerIds.length > 0 ? createAnnouncement(winnerIds, false) : null,
  })
  if (result.giveaway && wasPostDeleted) {
    logger.warn(
      { guildId: guild.id, giveawayId: giveaway.id },
      'A giveaway ended without winners, because its post was deleted'
    )
  }
  return { ...result, wasPostDeleted }
}

/**
 * End a giveaway without winners
 * @param {import('discord.js').Guild} guild
 * @param {Object} giveaway
 * @returns {Promise<{giveaway?: Object, problem?: string}>}
 */
const cancel = (guild, giveaway) => finish(guild, giveaway, { status: 'cancelled' })

/**
 * Replace one winner, or all of them
 * @param {import('discord.js').Guild} guild
 * @param {Object} giveaway
 * @param {string|null} [userId] - The winner to replace, or nothing for all of them
 * @returns {Promise<{giveaway?: Object, problem?: string}>}
 */
async function reroll(guild, giveaway, userId) {
  const { status, pastWinnerIds, winnerCount } = giveaway
  if (OPEN.includes(status)) return { problem: 'This giveaway is still running. End it first.' }
  if (status !== 'ended') return { problem: 'This giveaway has no winners to replace.' }
  const winnerIds = [...giveaway.winnerIds]
  if (userId && !winnerIds.includes(userId)) {
    return { problem: "That member isn't a current winner of this giveaway." }
  }
  const problem = getPostingProblem(guild, giveaway.channelId)
  if (problem) return { problem }
  // The new announcement would replace one that was not sent yet
  if (giveaway.announcement) await updatePost(guild, giveaway.id)
  const count = userId ? 1 : winnerCount
  const newIds = await pickWinners(guild, giveaway, count, [...winnerIds, ...pastWinnerIds])
  if (newIds.length === 0) return { problem: 'There are no other valid entries to pick from.' }
  const replacedIds = userId ? [userId] : winnerIds
  const changed = await change(
    { _id: giveaway._id, status, winnerIds, announcement: null },
    {
      winnerIds: userId ? winnerIds.map((id) => (id === userId ? newIds[0] : id)) : newIds,
      pastWinnerIds: [...pastWinnerIds, ...replacedIds],
      announcement: createAnnouncement(newIds, true),
    }
  )
  if (!changed) return { problem: 'Someone else just changed this giveaway. Try again.' }
  await runOrRetry(changed, () => updatePost(guild, changed.id))
  return { giveaway: changed, newIds }
}

module.exports = {
  END_JOB_TYPE,
  isDrawing,
  refuse,
  planEnd,
  start,
  create,
  runOrRetry,
  showEnd,
  end,
  cancel,
  reroll,
}
