const { test } = require('node:test')
const assert = require('node:assert/strict')
// First, because it replaces the logger and picks the database
const {
  GUILD,
  HELPER,
  snowflake,
  bot,
  load,
  skip,
  MANAGER,
  FRIEND,
  ARCHIVE,
  setUp,
  openTicket,
  threadOf,
  eventsOf,
  lastNote,
  transcripts,
  HELPER_TWO,
  REPORTER,
  NOT_STAFF,
  supportType,
  reportType,
  notesIn,
  USER,
  LOCKED,
  inTicket,
  SECRET,
  NOW,
  UNAVAILABLE,
  outage,
  at,
  settled,
  restart,
} = require('../test-helpers/ticketBot')
const { updateTicketsAsync } = require('../utils/guildSettings')
const { runDueJobs } = require('../utils/scheduler')
const ScheduledJob = require('../models/ScheduledJob')
const Ticket = require('../models/Ticket')

// Requests from the web panel

const planRequest = ({ id: ticketId }) =>
  ScheduledJob.create({
    type: 'ticket-request',
    guildId: GUILD,
    runAt: new Date(),
    data: { ticketId },
  })

/** What the web panel stores to change a ticket */
async function askOnWeb(ticket, action, userId = HELPER, extra = {}) {
  const request = {
    id: snowflake(),
    action,
    by: { id: userId, name: 'Name on the website' },
    requestedAt: new Date(),
    ...extra,
  }
  await Ticket.updateOne({ _id: ticket.id }, { $set: { request, problem: null } })
  await planRequest(ticket)
}

async function doOnWeb(...args) {
  await askOnWeb(...args)
  await runDueJobs(bot.client)
  const { problem, request } = await load(args[0])
  assert.equal(request, null)
  return problem
}

test('staff claim, give back, change people, close and reopen on the web', { skip }, async () => {
  await setUp({ transcriptChannelId: ARCHIVE })
  const ticket = await openTicket()
  await Ticket.updateOne({ _id: ticket.id }, { problem: 'An older problem' })
  assert.equal(await doOnWeb(ticket, 'claim'), null)
  const { claimedBy } = await load(ticket)
  assert.deepEqual([claimedBy.id, claimedBy.name], [HELPER, 'hana'])
  assert.equal(lastNote(ticket).content, `<@${HELPER}> is handling this ticket.`)
  await doOnWeb(ticket, 'unclaim')
  // Discord archived the quiet thread, and doesn't let anyone in until it is open again
  threadOf(ticket).archived = true
  bot.client.channels.cache.get(ticket.threadId).archived = true
  await doOnWeb(ticket, 'add', HELPER, { userId: FRIEND })
  assert.ok(threadOf(ticket).members.has(FRIEND))
  await doOnWeb(ticket, 'remove', HELPER, { userId: FRIEND })
  assert.ok(!threadOf(ticket).members.has(FRIEND))
  await doOnWeb(ticket, 'close', MANAGER, { reason: 'Solved' })
  assert.equal((await load(ticket)).closeReason, 'Solved')
  assert.equal(threadOf(ticket).locked, true)
  assert.match(transcripts()[0].content, /Reason: Solved$/)
  assert.equal(await doOnWeb(ticket, 'reopen'), null)
  assert.equal(threadOf(ticket).locked, false)
  assert.deepEqual(await eventsOf(ticket), [
    'opened alex discord',
    'claimed hana web',
    'unclaimed hana web',
    `added hana web ${FRIEND}`,
    `removed hana web ${FRIEND}`,
    'closed mona web',
    'reopened hana web',
  ])
})

test('a web request is checked again with the roles of this moment', { skip }, async () => {
  await setUp({ types: [supportType, reportType] })
  const ticket = await openTicket()
  await askOnWeb(ticket, 'claim')
  // Lost after the web panel checked it. The bot still has the old roles in its cache
  bot.memberRoles.set(HELPER, [])
  await runDueJobs(bot.client)
  const refused = await load(ticket)
  assert.deepEqual([refused.claimedBy, refused.request, refused.problem], [null, null, NOT_STAFF])
  assert.deepEqual(notesIn(ticket), [])
  bot.inDiscord.delete(HELPER_TWO)
  assert.equal(await doOnWeb(ticket, 'close', HELPER_TWO), NOT_STAFF)
  for (const action of ['claim', 'close', 'add', 'remove', 'reopen']) {
    assert.equal(await doOnWeb(ticket, action, REPORTER, { userId: FRIEND }), NOT_STAFF, action)
  }
  assert.equal((await load(ticket)).status, 'open')
  assert.equal(await doOnWeb(ticket, 'claim', MANAGER), null)
})

test('a web request that a Discord action overtakes is dropped', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  await askOnWeb(ticket, 'close')
  // The bot has read the request and asks Discord about the person, when someone else is faster
  bot.refuse = async (call) => {
    if (!call.startsWith('get /guilds')) return
    bot.refuse = () => {}
    await Ticket.updateOne({ _id: ticket.id }, { $set: { request: null } })
  }
  await runDueJobs(bot.client)
  const { status, problem } = await load(ticket)
  assert.deepEqual([status, problem], ['open', null])
})

test('a refused web request leaves its reason as plain text', { skip }, async () => {
  await setUp({ transcriptChannelId: LOCKED })
  const ticket = await openTicket()
  await inTicket(ticket, 'claim', HELPER)
  assert.equal(await doOnWeb(ticket, 'claim', MANAGER), 'hana already claimed this.')
  assert.equal(
    await doOnWeb(ticket, 'remove', HELPER, { userId: USER }),
    "You can't remove the person who opened the ticket."
  )
  assert.equal(
    await doOnWeb(ticket, 'close'),
    "I can't save the transcript in #channel503, so this ticket stays open. Ask an admin to check my permissions there."
  )
  assert.equal((await load(ticket)).status, 'open')
  await updateTicketsAsync(GUILD, { transcriptChannelId: null })
  assert.equal(await doOnWeb(ticket, 'close'), null)
  assert.equal(await doOnWeb(ticket, 'claim'), 'This ticket is closed. Reopen it first.')
  bot.threads.delete(ticket.threadId)
  assert.equal(
    await doOnWeb(ticket, 'reopen'),
    'The thread of this ticket was deleted, so the ticket is closed.'
  )
})

test('a web request that runs again after a crash is not done twice', { skip }, async () => {
  await setUp({ transcriptChannelId: ARCHIVE })
  const ticket = await openTicket()
  await askOnWeb(ticket, 'close')
  await planRequest(ticket)
  await Promise.all([runDueJobs(bot.client), runDueJobs(bot.client)])
  await planRequest(ticket)
  await runDueJobs(bot.client)
  assert.equal(transcripts().length, 1)
  const { events, problem } = await load(ticket)
  assert.deepEqual([events.length, problem], [2, null])
})

test('a web request that keeps failing is given up after the retries', { skip }, async () => {
  await setUp({ transcriptChannelId: ARCHIVE })
  const ticket = await openTicket()
  await askOnWeb(ticket, 'close', HELPER, { reason: SECRET })
  bot.refuse = (call) => call.startsWith(`post /channels/${ARCHIVE}`) && outage()
  for (let i = 0; i < 3; i++) {
    at(NOW + i * 30 * 1000)
    await runDueJobs(bot.client)
    assert.equal((await load(ticket)).request.action, 'close')
  }
  at(NOW + 90 * 1000)
  await runDueJobs(bot.client)
  const { problem, request, status } = await load(ticket)
  assert.deepEqual([problem, request, status], [UNAVAILABLE, null, 'open'])
  assert.deepEqual(bot.errors, ['A ticket request from the web panel failed'])
})

test('a restart plans requests whose job got lost', { skip }, async () => {
  await setUp({ maxOpenPerMember: 2 })
  const ticket = await openTicket()
  const other = await openTicket()
  await askOnWeb(ticket, 'claim')
  await ScheduledJob.deleteMany()
  await askOnWeb(other, 'claim')
  await restart()
  assert.equal(await ScheduledJob.countDocuments({ type: 'ticket-request' }), 2)
  await runDueJobs(bot.client)
  assert.equal((await load(ticket)).claimedBy.id, HELPER)
  assert.equal((await load(other)).claimedBy.id, HELPER)
  await askOnWeb(ticket, 'unclaim')
  bot.client.actions.GuildDelete.handle({ id: GUILD })
  await settled()
  assert.equal((await load(ticket)).request, null)
  assert.equal(await ScheduledJob.countDocuments({ type: 'ticket-request' }), 0)
})
