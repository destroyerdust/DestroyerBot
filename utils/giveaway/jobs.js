/**
 * @fileoverview Giveaway work that starts without a person: planned ends, requests from the web panel, restarts and
 * servers that the bot left.
 */

const { DAY_MS } = require('../duration')
const logger = require('../../logger')
const Giveaway = require('../../models/Giveaway')
const GiveawayEntry = require('../../models/GiveawayEntry')
const { getConnectionStatus } = require('../database')
const { MAX_RUNS, cancelJobs, registerJobHandler, scheduleJob } = require('../scheduler')
const { OPEN, UNAVAILABLE, finishedNow, findGiveaway } = require('./common')
const { updatePost } = require('./post')
const {
  END_JOB_TYPE,
  refuse,
  planEnd,
  start,
  runOrRetry,
  showEnd,
  end,
  cancel,
  reroll,
} = require('./actions')

const REQUEST_JOB_TYPE = 'giveaway-request'
async function runEndJob({ guildId, data: { giveawayId } }, client) {
  const guild = client.guilds.cache.get(guildId)
  const giveaway = guild && (await findGiveaway(guildId, giveawayId))
  if (!giveaway) return
  await runOrRetry(giveaway, async () => {
    if (giveaway.status === 'starting') await start(guild, giveawayId)
    else if (giveaway.status !== 'active') await showEnd(guild, giveaway)
    else if (giveaway.endsAt <= new Date()) await end(guild, giveaway)
    else await updatePost(guild, giveawayId)
  })
}

const requests = {
  start: (guild, { id }) => start(guild, id),
  end,
  cancel,
  reroll: (guild, giveaway) => reroll(guild, giveaway, giveaway.request.userId),
}

/** Do what the web panel asked for. Without a request it was done before, or is out of date */
async function runRequest({ guildId, attempts, data: { giveawayId } }, client) {
  const guild = client.guilds.cache.get(guildId)
  const giveaway = guild && (await findGiveaway(guildId, giveawayId))
  if (!giveaway?.request) return
  let problem
  try {
    ;({ problem } = await requests[giveaway.request.action](guild, giveaway))
  } catch (error) {
    if (attempts < MAX_RUNS) throw error
    logger.error(
      { guildId, giveawayId, action: giveaway.request.action, error: error.message },
      'A giveaway request from the web panel failed'
    )
    problem = UNAVAILABLE
  }
  if (problem) await refuse(guild, giveaway, problem)
}

/**
 * Cancel the giveaways of a server that the bot left
 * @param {string} guildId
 */
async function handleGuildRemoved(guildId) {
  if (!getConnectionStatus()) return
  await cancelJobs({ type: { $in: [END_JOB_TYPE, REQUEST_JOB_TYPE] }, guildId })
  const isOpen = { guildId, status: { $in: OPEN } }
  const giveawayIds = await Giveaway.distinct('_id', isOpen)
  const finished = finishedNow()
  await Giveaway.updateMany(isOpen, { $set: { status: 'cancelled', ...finished } })
  await Giveaway.updateMany({ guildId }, { $set: { request: null, announcement: null } })
  await GiveawayEntry.updateMany(
    { giveawayId: { $in: giveawayIds } },
    { $set: { deleteAt: finished.deleteAt } }
  )
}

/**
 * Plan the work that a crash or a removed bot left behind. The jobs wait for servers that are
 * unavailable
 * @param {import('discord.js').Client} client
 */
async function catchUp(client) {
  if (!getConnectionStatus()) return
  const unfinished = await Giveaway.find({
    $or: [
      { status: { $in: OPEN } },
      { request: { $ne: null } },
      { announcement: { $ne: null } },
      // The bot may have stopped before it updated the post
      { endedAt: { $gte: new Date(Date.now() - DAY_MS) } },
    ],
  })
  for (const giveaway of unfinished) {
    const { id, guildId, endsAt, request, status } = giveaway
    if (!client.guilds.cache.has(guildId)) {
      await handleGuildRemoved(guildId)
      continue
    }
    const data = { giveawayId: id }
    await cancelJobs({
      type: { $in: [END_JOB_TYPE, REQUEST_JOB_TYPE] },
      guildId,
      'data.giveawayId': id,
    })
    const now = new Date()
    if (request) await scheduleJob({ type: REQUEST_JOB_TYPE, guildId, runAt: now, data })
    await planEnd(giveaway, now)
    if (OPEN.includes(status) && endsAt > now) await planEnd(giveaway, endsAt)
  }
}

registerJobHandler(END_JOB_TYPE, runEndJob)
registerJobHandler(REQUEST_JOB_TYPE, runRequest)

module.exports = { handleGuildRemoved, catchUp }
