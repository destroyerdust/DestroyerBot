/**
 * @fileoverview Does what the web panel asks for. It stores a request on the ticket and plans a job.
 */

const logger = require('../../logger')
const Ticket = require('../../models/Ticket')
const { MAX_RUNS, cancelJobs, registerJobHandler, scheduleJob } = require('../scheduler')
const { findTicket, act, lockClosedThread } = require('./actions')
const { UNAVAILABLE, NOT_STAFF, toPlainText } = require('./common')
const { fetchMember } = require('../discordHelpers')

const REQUEST_JOB_TYPE = 'ticket-request'

/** Do what the web panel asked for. Without a request it was done before, or is out of date */
async function runRequest({ guildId, attempts, data: { ticketId } }, client) {
  const guild = client.guilds.cache.get(guildId)
  const ticket = guild && (await findTicket(guildId, ticketId))
  if (!ticket?.request) return
  const { id, action, by, reason, userId } = ticket.request
  let result
  try {
    // Asked from Discord, because they can lose the role after the web panel checked it
    const member = await fetchMember(guild, by.id)
    result = member
      ? await act(guild, ticketId, action, { member, via: 'web', reason, userId, requestId: id })
      : { problem: NOT_STAFF }
  } catch (error) {
    if (attempts < MAX_RUNS) throw error
    logger.error(
      { guildId, ticketId, action, error: error.message },
      'A ticket request from the web panel failed'
    )
    result = { problem: UNAVAILABLE }
  }
  if (result.problem) {
    const problem = toPlainText(guild, result.problem)
    await Ticket.updateOne(
      { _id: ticketId, 'request.id': id },
      { $set: { request: null, problem } }
    )
  }
  if (result.isClosed) await lockClosedThread(guild, ticketId)
}

/** Plan requests again whose job got lost, for example because the web panel stopped */
async function planRequests() {
  for (const { id: ticketId, guildId } of await Ticket.find({ request: { $ne: null } })) {
    await cancelJobs({ type: REQUEST_JOB_TYPE, guildId, 'data.ticketId': ticketId })
    await scheduleJob({
      type: REQUEST_JOB_TYPE,
      guildId,
      runAt: new Date(),
      data: { ticketId },
    })
  }
}

registerJobHandler(REQUEST_JOB_TYPE, runRequest)

module.exports = { REQUEST_JOB_TYPE, planRequests }
