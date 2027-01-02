/**
 * @fileoverview Shared scheduler for work that must survive a restart.
 * Jobs live in MongoDB. Each feature registers one handler for its job type.
 * A job that is cut off by a crash runs again, so handlers must be safe to repeat.
 */

const logger = require('../logger')
const ScheduledJob = require('../models/ScheduledJob')
const { connectToDatabase, getConnectionStatus } = require('./database')

const CHECK_INTERVAL_MS = 5 * 1000
const RETRY_MS = 30 * 1000
const CLAIM_MS = 5 * 60 * 1000
const MAX_RUNS = 4 // The first run and 3 retries

const handlers = new Map()

/**
 * Register the function that runs jobs of one type
 * @param {string} type - Job type
 * @param {(job: Object, client: import('discord.js').Client) => Promise<void>} handler
 */
function registerJobHandler(type, handler) {
  handlers.set(type, handler)
}

/**
 * Store a job
 * @param {{type: string, guildId: string, runAt?: Date, status?: string, data?: Object}} job
 */
async function scheduleJob(job) {
  await ScheduledJob.create(job)
}

/**
 * Cancel every job that matches a filter
 * @param {Object} filter - MongoDB filter, for example `{ guildId }`
 * @returns {Promise<number>} How many jobs were cancelled
 */
async function cancelJobs(filter) {
  const { deletedCount } = await ScheduledJob.deleteMany(filter)
  return deletedCount
}

/**
 * Find stored jobs
 * @param {Object} filter - MongoDB filter
 * @returns {Promise<Object[]>}
 */
function findJobs(filter) {
  return ScheduledJob.find(filter)
}

/**
 * Claim the next due job in one atomic update, so two checks can't run the same job.
 * An expired claim counts as due, because the process that held it stopped.
 * During a Discord outage the jobs of a server wait, so they don't use up their retries.
 */
function claimDueJob(client) {
  const now = Date.now()
  const unavailable = client.guilds.cache.filter(({ available }) => !available)
  return ScheduledJob.findOneAndUpdate(
    {
      type: { $in: [...handlers.keys()] },
      guildId: { $nin: [...unavailable.keys()] },
      status: { $in: ['pending', 'running'] },
      runAt: { $lte: new Date(now) },
    },
    { $set: { status: 'running', runAt: new Date(now + CLAIM_MS) }, $inc: { attempts: 1 } },
    { sort: { runAt: 1 }, returnDocument: 'after' }
  )
}

async function runJob(job, client) {
  const context = { jobId: job.id, type: job.type, guildId: job.guildId, attempts: job.attempts }
  // A claim is only ours while the attempt count is unchanged
  const claim = { _id: job._id, attempts: job.attempts }

  try {
    if (job.attempts > MAX_RUNS) throw new Error('The job never finished')
    await handlers.get(job.type)(job, client)
    await ScheduledJob.deleteOne(claim)
  } catch (error) {
    const failed = job.attempts >= MAX_RUNS
    if (failed) logger.error({ ...context, error: error.message }, 'Scheduled job failed')
    else logger.warn({ ...context, error: error.message }, 'Scheduled job will be retried')
    await ScheduledJob.updateOne(claim, {
      $set: failed
        ? { status: 'failed' }
        : { status: 'pending', runAt: new Date(Date.now() + RETRY_MS) },
    })
  }
}

/**
 * Run every job that is due. Does nothing while MongoDB is down
 * @param {import('discord.js').Client} client
 */
async function runDueJobs(client) {
  try {
    if (!getConnectionStatus()) await connectToDatabase()
    if (!getConnectionStatus()) return
    let job
    while ((job = await claimDueJob(client))) await runJob(job, client)
  } catch (error) {
    logger.warn({ error: error.message }, 'Could not check for scheduled jobs')
  }
}

/**
 * Catch up on missed jobs, then check every 5 seconds
 * @param {import('discord.js').Client} client
 */
function startScheduler(client) {
  runDueJobs(client)
  setInterval(() => runDueJobs(client), CHECK_INTERVAL_MS)
}

module.exports = {
  MAX_RUNS,
  registerJobHandler,
  scheduleJob,
  cancelJobs,
  findJobs,
  runDueJobs,
  startScheduler,
}
