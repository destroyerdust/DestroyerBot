const { test } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const {
  skip,
  GUILD,
  HOST,
  USER,
  FRIEND,
  THIRD,
  LOCKED,
  HOUR,
  DAY,
  NOW,
  UNAVAILABLE,
  LIMIT,
  NOBODY_LEFT,
  ENTERED,
  at,
  settled,
  command,
  say,
  enter,
  giveawayData,
  start,
  load,
  postOf,
  fieldsOf,
  winnersOn,
  pinged,
  checkAt,
  restart,
  addEntries,
  startWithEntries,
  endWith,
  holdBack,
  bot,
} = require('../test-helpers/giveawayBot')
const { startCatchingUp } = require('../utils/catchUp')
const { catchUp } = require('../utils/giveaway')
const { runDueJobs } = require('../utils/scheduler')
const Giveaway = require('../models/Giveaway')
const GiveawayEntry = require('../models/GiveawayEntry')
const ScheduledJob = require('../models/ScheduledJob')
const guildDelete = require('../events/guildDelete')

/** What the web panel stores to start a giveaway */
async function startOnWeb(fields) {
  const request = { id: randomUUID(), action: 'start', requestedAt: new Date() }
  const giveaway = await Giveaway.create(giveawayData({ request, ...fields }))
  await planRequest(giveaway)
  return giveaway
}
/** What the web panel stores to change one */
async function askOnWeb({ id }, action, userId = null) {
  const request = { id: randomUUID(), action, userId, requestedAt: new Date() }
  await Giveaway.updateOne({ _id: id }, { $set: { request, problem: null } })
  await planRequest({ id })
}
const planRequest = ({ id }) =>
  ScheduledJob.create({
    type: 'giveaway-request',
    guildId: GUILD,
    runAt: new Date(),
    data: { giveawayId: id },
  })
const jobsOf = ({ id }, type = 'giveaway-end') =>
  ScheduledJob.find({ type, 'data.giveawayId': id }).sort({ runAt: 1 })

// Requests from the web panel

test('a giveaway from the web panel is posted and runs like any other', { skip }, async () => {
  const giveaway = await startOnWeb({ hostId: '999', winnerCount: 2 })
  await runDueJobs(bot.client)
  const { status, request, problem, messageId } = await load(giveaway)
  assert.deepEqual([status, request, problem], ['active', null, null])
  assert.equal(fieldsOf(bot.posts.get(messageId)).Host, '<@999>')
  assert.equal(await enter(giveaway), ENTERED)
  await checkAt(NOW + DAY)
  assert.deepEqual(pinged(), [[USER]])
})

test('a start from the web panel that is refused says why', { skip }, async () => {
  const locked = await startOnWeb({ channelId: LOCKED })
  const gone = await startOnWeb({ channelId: '999' })
  const late = await startOnWeb({ endsAt: new Date(NOW - 1000) })
  await runDueJobs(bot.client)
  for (let i = 0; i < 10; i++) await Giveaway.create(giveawayData({ status: 'active' }))
  const eleventh = await startOnWeb()
  await runDueJobs(bot.client)
  for (const [giveaway, expected] of [
    // The web panel can't show a channel mention
    [locked, "I can't post in #channel502. Check my permissions there."],
    [gone, "I can't post in that channel. Check my permissions there."],
    [late, 'The end time passed before I could post this giveaway. Start it again.'],
    [eleventh, LIMIT],
  ]) {
    const { status, request, problem, endedAt, deleteAt } = await load(giveaway)
    assert.deepEqual([status, request, problem], ['failed', null, expected])
    assert.deepEqual([endedAt.getTime(), deleteAt.getTime()], [NOW, NOW + 30 * DAY])
  }
  assert.equal(bot.posts.size, 0)
})

test('a start whose answer from Discord was lost is not posted twice', { skip }, async () => {
  const giveaway = await startOnWeb()
  const { post } = bot.client.rest
  bot.client.rest.post = async (...args) => {
    await post(...args)
    bot.client.rest.post = post
    throw new Error('socket hang up')
  }
  await runDueJobs(bot.client)
  const waiting = await load(giveaway)
  assert.deepEqual([waiting.status, waiting.request.action], ['starting', 'start'])
  await checkAt(NOW + 30 * 1000)
  const { status, messageId } = await load(giveaway)
  assert.equal(status, 'active')
  assert.deepEqual([...bot.posts.keys()], [messageId])
})

test('the web panel ends, cancels and rerolls', { skip }, async () => {
  const ended = await startWithEntries({}, [USER])
  const cancelled = await startWithEntries()
  await Giveaway.updateOne({ _id: ended.id }, { problem: 'An older problem' })
  await askOnWeb(ended, 'end')
  await askOnWeb(cancelled, 'cancel')
  await runDueJobs(bot.client)
  const states = await Promise.all([ended, cancelled].map(load))
  assert.deepEqual(
    states.map(({ status, request, problem }) => [status, request, problem]),
    [
      ['ended', null, null],
      ['cancelled', null, null],
    ]
  )
  assert.equal(await winnersOn(cancelled), 'This giveaway was cancelled.')

  await addEntries(ended, [FRIEND])
  await askOnWeb(ended, 'reroll')
  await runDueJobs(bot.client)
  assert.deepEqual([...(await load(ended)).winnerIds], [FRIEND])
  await addEntries(ended, [THIRD])
  await askOnWeb(ended, 'reroll', FRIEND)
  await runDueJobs(bot.client)
  assert.deepEqual(pinged(), [[USER], [FRIEND], [THIRD]])
})

test('a request that runs again after a crash is not done twice', { skip }, async () => {
  const giveaway = await endWith([USER], { entries: [FRIEND, THIRD, HOST] })
  await askOnWeb(giveaway, 'reroll')
  await runDueJobs(bot.client)
  const { winnerIds } = await load(giveaway)
  // The bot stopped after the reroll, before it deleted the job
  await planRequest(giveaway)
  await runDueJobs(bot.client)
  assert.deepEqual((await load(giveaway)).winnerIds, winnerIds)
  // Two runs of the same job at the same moment
  await askOnWeb(giveaway, 'reroll')
  await planRequest(giveaway)
  await Promise.all([runDueJobs(bot.client), runDueJobs(bot.client)])
  const after = await load(giveaway)
  assert.deepEqual([after.pastWinnerIds.length, after.request, after.problem], [2, null, null])
  assert.deepEqual(pinged(), [[USER], [...winnerIds], [...after.winnerIds]])
})

test('a request that is refused leaves its reason for the web panel', { skip }, async () => {
  const giveaway = await endWith([USER])
  await askOnWeb(giveaway, 'reroll')
  await runDueJobs(bot.client)
  const { status, winnerIds, request, problem } = await load(giveaway)
  assert.deepEqual([status, [...winnerIds], request, problem], ['ended', [USER], null, NOBODY_LEFT])
})

test('a request that keeps failing is given up after the retries', { skip }, async () => {
  const giveaway = await startWithEntries({}, [USER])
  const starting = await startOnWeb()
  await askOnWeb(giveaway, 'end')
  bot.refuse = (call) => / .channels.500/.test(call) && new Error('Service Unavailable')
  for (let i = 0; i < 3; i++) await checkAt(NOW + i * 30 * 1000)
  assert.equal((await load(giveaway)).request.action, 'end')
  await checkAt(NOW + 90 * 1000)
  const { status, request, problem } = await load(giveaway)
  assert.deepEqual([status, request, problem], ['active', null, UNAVAILABLE])
  const failed = await load(starting)
  assert.deepEqual([failed.status, failed.request, failed.problem], ['failed', null, UNAVAILABLE])
  assert.equal(bot.errors.length, 2)
})

test('the end time wins over a request that waits', { skip }, async () => {
  const giveaway = await startWithEntries({}, [USER])
  at(NOW + DAY)
  await askOnWeb(giveaway, 'cancel')
  await ScheduledJob.updateMany({ type: 'giveaway-end' }, { runAt: new Date(NOW) })
  await runDueJobs(bot.client)
  const { status, request, problem } = await load(giveaway)
  assert.deepEqual([status, request, problem], ['ended', null, null])
})

// Restarts and servers that the bot leaves

test('a giveaway that should have ended while the bot was offline ends', { skip }, async () => {
  const giveaway = await startWithEntries({ winners: 2 }, [USER])
  await addEntries(giveaway, [FRIEND], { enteredAt: new Date(NOW + DAY + 1000) })
  await ScheduledJob.deleteMany()
  at(NOW + 3 * DAY)
  await restart()
  const { status, winnerIds, endedAt, deleteAt } = await load(giveaway)
  assert.deepEqual([status, [...winnerIds]], ['ended', [USER]], 'late entries do not count')
  assert.deepEqual([endedAt.getTime(), deleteAt.getTime()], [NOW + 3 * DAY, NOW + 33 * DAY])
  assert.deepEqual(pinged(), [[USER]])
})

test('a restart updates the entry count and plans a missing end', { skip }, async () => {
  const giveaway = await startWithEntries()
  await ScheduledJob.deleteMany()
  await restart()
  assert.equal(fieldsOf(await postOf(giveaway)).Entries, '3')
  await restart()
  const jobs = await jobsOf(giveaway)
  assert.deepEqual(
    jobs.map(({ runAt }) => runAt.getTime()),
    [NOW + DAY]
  )
})

test('MongoDB that comes back during a start does not lose the end', { skip }, async () => {
  const post = holdBack('post /channels')
  const starting = say('giveaway start', { prize: 'Key', duration: '1d' })
  await post.reached
  await catchUp(bot.client)
  post.release()
  await starting
  await runDueJobs(bot.client)
  await checkAt(NOW + DAY)
  assert.equal((await Giveaway.findOne()).status, 'ended')
  assert.equal(bot.posts.size, 1)
})

test('a restart draws a post that was not updated after the end', { skip }, async () => {
  const giveaway = await start()
  await Giveaway.updateOne({ _id: giveaway.id }, { status: 'cancelled', endedAt: new Date(NOW) })
  // The way the bot does it at startup, with the other features
  await startCatchingUp(bot.client)
  await runDueJobs(bot.client)
  assert.equal(await winnersOn(giveaway), 'This giveaway was cancelled.')
})

test('a restart finishes starts and requests that lost their job', { skip }, async () => {
  const fromDiscord = await Giveaway.create(giveawayData())
  const fromWeb = await startOnWeb()
  const running = await startWithEntries({}, [USER])
  await askOnWeb(running, 'end')
  await ScheduledJob.deleteMany({ type: 'giveaway-request' })
  await restart()
  const states = await Promise.all([fromDiscord, fromWeb, running].map(load))
  assert.deepEqual(
    states.map(({ status, request }) => [status, request]),
    [
      ['active', null],
      ['active', null],
      ['ended', null],
    ]
  )
  assert.equal(bot.posts.size, 4)
})

test('a server that is unavailable keeps its giveaways', { skip }, async () => {
  const giveaway = await startWithEntries({}, [USER])
  bot.guild.available = false
  assert.equal(await say('giveaway end', { giveaway: giveaway.id }), UNAVAILABLE)
  assert.equal(await enter(giveaway), UNAVAILABLE)
  await checkAt(NOW + DAY)
  assert.equal((await load(giveaway)).status, 'active')
  bot.guild.available = true
  await runDueJobs(bot.client)
  assert.deepEqual(pinged(), [[USER]])
})

const assertCancelled = async (giveaway, time) => {
  const { status, endedAt, deleteAt, request } = await load(giveaway)
  assert.deepEqual([status, request], ['cancelled', null])
  assert.deepEqual([endedAt.getTime(), deleteAt.getTime()], [time, time + 30 * DAY])
}

test('a bot that is removed cancels the giveaways of that server', { skip }, async () => {
  const giveaway = await startWithEntries({ duration: '60d' })
  const ended = await endWith([HOST])
  await askOnWeb(ended, 'reroll')
  const other = await Giveaway.create(giveawayData({ guildId: '2000', status: 'active' }))
  at(NOW + HOUR)
  bot.client.guilds.cache.delete(GUILD)
  bot.client.emit('guildDelete', bot.guild)
  await settled()
  await assertCancelled(giveaway, NOW + HOUR)
  const entries = await GiveawayEntry.find({ giveawayId: giveaway.id })
  assert.ok(entries.every(({ deleteAt }) => deleteAt.getTime() === NOW + HOUR + 30 * DAY))
  const { status, deleteAt, request } = await load(ended)
  assert.deepEqual([status, deleteAt, request], ['ended', ended.deleteAt, null])
  assert.equal((await load(other)).status, 'active')
  assert.equal(await ScheduledJob.countDocuments({ type: /^giveaway/ }), 0)
})

test('a bot that is removed while it posts a giveaway does not start it', { skip }, async () => {
  const post = holdBack('post /channels')
  const starting = command('giveaway start', { prize: 'Key', duration: '1d' })
  await post.reached
  bot.client.guilds.cache.delete(GUILD)
  await guildDelete.execute(bot.guild)
  post.release()
  await starting
  await assertCancelled(await Giveaway.findOne(), NOW)
})

test('a bot that was removed while offline cancels them at startup', { skip }, async () => {
  const fields = { guildId: '2000', endsAt: new Date(NOW + 60 * DAY) }
  const active = await Giveaway.create(giveawayData({ ...fields, status: 'active' }))
  const request = { id: randomUUID(), action: 'start', requestedAt: new Date() }
  const starting = await Giveaway.create(giveawayData({ ...fields, request }))
  await restart()
  await assertCancelled(active, NOW)
  await assertCancelled(starting, NOW)
  assert.equal(await ScheduledJob.countDocuments({ guildId: '2000' }), 0)
})
