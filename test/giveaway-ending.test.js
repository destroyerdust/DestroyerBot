const { test } = require('node:test')
const assert = require('node:assert/strict')
const { setTimeout: sleep } = require('node:timers/promises')
const {
  skip,
  noop,
  GUILD,
  BOT,
  ADMIN,
  HOST,
  USER,
  FRIEND,
  THIRD,
  CHAT,
  PRIZES,
  REQUIRED_ROLE,
  MINUTE,
  HOUR,
  DAY,
  NOW,
  ENDED,
  NOBODY_LEFT,
  cantPostIn,
  NOT_A_HOST,
  channel,
  discordError,
  at,
  command,
  say,
  click,
  enter,
  passTenSeconds,
  giveawayData,
  start,
  load,
  postOf,
  fieldsOf,
  buttonsOf,
  winnersOn,
  announcements,
  pinged,
  checkAt,
  restart,
  addEntries,
  startWithEntries,
  endWith,
  holdBack,
  unix,
  bot,
} = require('../test-helpers/giveawayBot')
const { updateGiveawayAsync } = require('../utils/guildSettings')
const { shuffle } = require('../utils/giveaway')
const { runDueJobs } = require('../utils/scheduler')
const Giveaway = require('../models/Giveaway')
const GiveawayEntry = require('../models/GiveawayEntry')
const ScheduledJob = require('../models/ScheduledJob')
const { PermissionFlagsBits: Flags, RESTJSONErrorCodes } = require('discord.js')

const NO_WINNER = 'No valid entries, so there is no winner.'
const NO_WINNERS_TO_REPLACE = 'This giveaway has no winners to replace.'
const TRY_AGAIN = 'Someone else just changed this giveaway. Try again.'
const mentions = (userIds) => userIds.map((id) => `<@${id}>`).join(', ')
const manyUsers = (count) => Array.from({ length: count }, (_, i) => String(4000 + i))

// Ending

test('a giveaway ends on time, shows its winners and pings only them', { skip }, async () => {
  const giveaway = await startWithEntries({ prize: '@everyone <@300> key', winners: 2 })
  await checkAt(NOW + DAY - 1000)
  assert.equal((await load(giveaway)).status, 'active')
  await checkAt(NOW + DAY)

  const { status, winnerIds, endedAt, deleteAt, announcement } = await load(giveaway)
  assert.deepEqual([status, announcement], ['ended', null])
  assert.equal(new Set(winnerIds).size, 2)
  assert.ok(winnerIds.every((id) => [USER, FRIEND, THIRD].includes(id)))
  assert.deepEqual([endedAt.getTime(), deleteAt.getTime()], [NOW + DAY, NOW + 31 * DAY])

  const post = await postOf(giveaway)
  assert.deepEqual(fieldsOf(post), {
    Ended: `<t:${unix(NOW + DAY)}:F>`,
    Host: `<@${ADMIN}>`,
    Entries: '3',
    Winners: mentions(winnerIds),
  })
  assert.deepEqual(buttonsOf(post), [[`giveaway:enter:${giveaway.id}`, true]])
  const [{ content, channelId, allowed_mentions: allowed }, ...others] = announcements()
  assert.equal(content, `Congratulations ${mentions(winnerIds)}! You won **@everyone <@300> key**.`)
  assert.deepEqual([channelId, allowed], [CHAT, { users: [...winnerIds] }])
  assert.deepEqual([others, bot.directMessages, bot.errors, bot.warnings], [[], [], [], []])
})

test('a host ends a giveaway early, and the timer does not end it again', { skip }, async () => {
  const giveaway = await startWithEntries({ duration: '60d' }, [USER])
  at(NOW + HOUR)
  assert.equal(
    await say('giveaway end', { giveaway: giveaway.id }),
    `Ended **Steam key**. Winners: <@${USER}>.`
  )
  const deleteAt = new Date(NOW + HOUR + 30 * DAY)
  assert.deepEqual((await load(giveaway)).deleteAt, deleteAt)
  assert.deepEqual((await GiveawayEntry.findOne()).deleteAt, deleteAt)
  assert.equal(await say('giveaway end', { giveaway: giveaway.id }), ENDED)
  await checkAt(NOW + 60 * DAY)
  assert.deepEqual(pinged(), [[USER]])
  assert.equal(await winnersOn(giveaway), `<@${USER}>`)
  assert.equal(await ScheduledJob.countDocuments(), 0)
})

test('everyone valid wins if there are fewer than the number of winners', { skip }, async () => {
  const giveaway = await startWithEntries({ winners: 20 })
  await checkAt(NOW + DAY)
  assert.deepEqual((await load(giveaway)).winnerIds.toSorted(), [USER, FRIEND, THIRD])
})

test('without entries there is no winner and no announcement', { skip }, async () => {
  const giveaway = await start()
  assert.equal(
    await say('giveaway end', { giveaway: giveaway.id }),
    `Ended **Steam key**. ${NO_WINNER}`
  )
  assert.equal(await winnersOn(giveaway), NO_WINNER)
  assert.deepEqual(announcements(), [])
})

test('members who left or lost the role, and bots, do not win', { skip }, async () => {
  for (const userId of [USER, FRIEND, BOT]) bot.memberRoles.set(userId, [REQUIRED_ROLE])
  const entries = [USER, FRIEND, THIRD, BOT]
  const giveaway = await startWithEntries({ winners: 4, 'required-role': REQUIRED_ROLE }, entries)
  bot.inDiscord.delete(FRIEND)
  await checkAt(NOW + DAY)
  assert.deepEqual([...(await load(giveaway)).winnerIds], [USER])

  const empty = await startWithEntries({ 'required-role': REQUIRED_ROLE }, [THIRD])
  await say('giveaway end', { giveaway: empty.id })
  assert.equal(await winnersOn(empty), NO_WINNER)
})

test('the search for winners goes on after 100 members who left', { skip }, async () => {
  const giveaway = await startWithEntries({ winners: 2 }, [...manyUsers(250), USER, FRIEND])
  await checkAt(NOW + DAY)
  assert.deepEqual((await load(giveaway)).winnerIds.toSorted(), [USER, FRIEND])
})

test('every order of the entries is equally likely', () => {
  const counts = new Map()
  for (let i = 0; i < 12_000; i++) {
    const order = shuffle(['a', 'b', 'c']).join('')
    counts.set(order, (counts.get(order) ?? 0) + 1)
  }
  assert.deepEqual([...counts.keys()].sort(), ['abc', 'acb', 'bac', 'bca', 'cab', 'cba'])
  // 2000 each, and 300 is 7 times the standard deviation
  for (const [order, count] of counts) assert.ok(Math.abs(count - 2000) < 300, `${order} ${count}`)
})

test('the timer and a host who end at the same moment pick winners once', { skip }, async () => {
  const giveaway = await startWithEntries({ winners: 1 }, [...manyUsers(40), USER])
  for (const id of manyUsers(40)) bot.inDiscord.add(id)
  at(NOW + DAY)
  // Both have seen that it is active before either of them goes on
  const arrived = []
  bot.refuse = (call) => {
    if (!call.startsWith('get /channels')) return
    return new Promise((resolve) => {
      arrived.push(resolve)
      if (arrived.length === 2) arrived.forEach((go) => go())
    })
  }
  const [, answer] = await Promise.all([
    runDueJobs(bot.client),
    say('giveaway end', { giveaway: giveaway.id }),
  ])
  const { winnerIds } = await load(giveaway)
  assert.equal(winnerIds.length, 1)
  assert.ok([ENDED, `Ended **Steam key**. Winners: <@${winnerIds[0]}>.`].includes(answer))
  assert.deepEqual(pinged(), [[...winnerIds]])
  assert.equal(await winnersOn(giveaway), `<@${winnerIds[0]}>`)
})

test('of two ends at the same moment, one is told that it already ended', { skip }, async () => {
  const giveaway = await startWithEntries()
  const end = () => command('giveaway end', { giveaway: giveaway.id })
  const from = bot.replies.length
  await Promise.all([end(), end(), end()])
  const answers = bot.replies.slice(from).map(({ content }) => content)
  assert.equal(answers.filter((content) => content === ENDED).length, 2)
  assert.equal(announcements().length, 1)
})

test('a crash between picking and announcing keeps the picked winners', { skip }, async () => {
  const giveaway = await startWithEntries({ prize: 'Key' })
  // What is stored at that moment: the winner, and a job whose claim expires later
  await Giveaway.updateOne(
    { _id: giveaway.id },
    {
      status: 'ended',
      endedAt: new Date(NOW + DAY),
      winnerIds: [FRIEND],
      announcement: { nonce: 'a'.repeat(24), isReroll: false, userIds: [FRIEND] },
    }
  )
  await ScheduledJob.updateMany({}, { status: 'running', attempts: 1 })
  at(NOW + DAY + MINUTE)
  await restart()
  assert.deepEqual(pinged(), [[FRIEND]])
  assert.equal(await winnersOn(giveaway), `<@${FRIEND}>`)
  const { winnerIds, announcement } = await load(giveaway)
  assert.deepEqual([[...winnerIds], announcement], [[FRIEND], null])
  await checkAt(NOW + 2 * DAY)
  assert.equal(announcements().length, 1)
})

test('a crash right after the announcement does not ping twice', { skip }, async (t) => {
  await updateGiveawayAsync(GUILD, { dmWinners: true })
  const giveaway = await startWithEntries({}, [USER])
  t.mock.method(Giveaway, 'updateOne', async () => {
    throw new Error('connection lost')
  })
  await checkAt(NOW + DAY)
  assert.ok((await load(giveaway)).announcement)
  t.mock.restoreAll()
  await restart()
  assert.deepEqual(pinged(), [[USER]])
  assert.equal((await load(giveaway)).announcement, null)
  assert.deepEqual(
    bot.directMessages.map(({ userId }) => userId),
    [USER]
  )
})

test('winners are told later if Discord is down at the end', { skip }, async () => {
  const giveaway = await startWithEntries({}, [USER])
  // A timeout has a number as its code too, but it is not an answer from Discord
  const timeout = new DOMException('The operation timed out', 'TimeoutError')
  bot.refuse = (call) => call.startsWith('patch /channels') && timeout
  const answer = await say('giveaway end', { giveaway: giveaway.id })
  assert.equal(answer, `Ended **Steam key**. Winners: <@${USER}>.`)
  assert.deepEqual(announcements(), [])
  for (let minute = 1; minute <= 10; minute++) await checkAt(NOW + minute * MINUTE)
  bot.refuse = noop
  await checkAt(NOW + 11 * MINUTE)
  assert.deepEqual(pinged(), [[USER]])
  assert.equal(await winnersOn(giveaway), `<@${USER}>`)
  assert.deepEqual(bot.errors, [])
})

test('entries expire with their giveaway, also if the first try fails', { skip }, async (t) => {
  const giveaway = await startWithEntries({ duration: '60d' }, [USER, FRIEND])
  t.mock.method(
    GiveawayEntry,
    'updateMany',
    async () => {
      throw new Error('MongoDB is down')
    },
    { times: 1 }
  )
  await say('giveaway end', { giveaway: giveaway.id })
  await checkAt(NOW + MINUTE)
  const { deleteAt } = await load(giveaway)
  assert.equal(deleteAt.getTime(), NOW + 30 * DAY)
  const expiries = await GiveawayEntry.distinct('deleteAt', { giveawayId: giveaway.id })
  assert.deepEqual(expiries, [deleteAt])
  assert.equal(pinged().length, 1)
})

test('a giveaway still ends after Discord was down for a long time', { skip }, async () => {
  const giveaway = await startWithEntries({}, [USER])
  bot.refuse = (call) => call.startsWith('get /channels') && new Error('Service Unavailable')
  for (let minute = 0; minute < 20; minute++) await checkAt(NOW + DAY + minute * MINUTE)
  assert.equal((await load(giveaway)).status, 'active')
  bot.refuse = noop
  await checkAt(NOW + DAY + 21 * MINUTE)
  assert.deepEqual(pinged(), [[USER]])
})

test('a giveaway whose post or channel was deleted ends without winners', { skip }, async () => {
  const first = await startWithEntries()
  bot.posts.delete(first.messageId)
  await checkAt(NOW + DAY)
  const second = await startWithEntries({ channel: PRIZES })
  bot.guild.channels.cache.delete(PRIZES)
  assert.equal(
    await say('giveaway end', { giveaway: second.id }),
    'Ended **Steam key**. Its post was deleted, so there is no winner.'
  )
  for (const giveaway of [first, second]) {
    const { status, winnerIds } = await load(giveaway)
    assert.deepEqual([status, [...winnerIds]], ['ended', []])
  }
  assert.deepEqual(announcements(), [])
  const warning = 'A giveaway ended without winners, because its post was deleted'
  assert.deepEqual(bot.warnings, [warning, warning])
})

test('a channel that the bot lost access to does not stop the end', { skip }, async () => {
  const giveaway = await startWithEntries({}, [USER])
  bot.refuse = (call) =>
    /^\w+ .channels.500/.test(call) && discordError(RESTJSONErrorCodes.MissingAccess)
  await checkAt(NOW + DAY)
  const { status, winnerIds, announcement } = await load(giveaway)
  assert.deepEqual([status, [...winnerIds], announcement], ['ended', [USER], null])
  assert.deepEqual(bot.warnings, [
    'Could not update the post of a giveaway',
    'Could not announce the winners of a giveaway',
  ])
  assert.equal(await ScheduledJob.countDocuments(), 0)
})

test('winners get a DM if that is on, and a closed DM stops nothing', { skip }, async () => {
  await updateGiveawayAsync(GUILD, { dmWinners: true })
  const giveaway = await startWithEntries({ winners: 3 })
  bot.refuse = (call) => call === `post /channels/dm${FRIEND}/messages` && discordError(50007)
  await checkAt(NOW + DAY)
  assert.deepEqual(bot.directMessages.map(({ userId }) => userId).toSorted(), [USER, THIRD])
  const link = `https://discord.com/channels/1000/500/${giveaway.messageId}`
  assert.equal(bot.directMessages[0].content, `You won **Steam key** in Test server! ${link}`)
  assert.deepEqual(bot.directMessages[0].allowed_mentions, { parse: [] })
  assert.equal(pinged()[0].length, 3)
  assert.equal((await load(giveaway)).announcement, null)
})

test('an entry count that arrives after the end does not reopen the post', { skip }, async () => {
  const giveaway = await start()
  await enter(giveaway, USER)
  await say('giveaway end', { giveaway: giveaway.id })
  await passTenSeconds()
  assert.equal(await winnersOn(giveaway), `<@${USER}>`)

  // The count is on its way to Discord when the giveaway ends
  const second = await start()
  await enter(second, USER)
  const edit = holdBack('patch /channels')
  const count = passTenSeconds()
  await edit.reached
  const end = say('giveaway end', { giveaway: second.id })
  await Promise.race([end, sleep(100)])
  edit.release()
  await Promise.all([count, end])
  assert.equal(await winnersOn(second), `<@${USER}>`)
  assert.deepEqual(buttonsOf(await postOf(second)), [[`giveaway:enter:${second.id}`, true]])
  assert.equal(announcements().length, 2)
})

// Cancelling

test('a host cancels a giveaway after a confirmation', { skip }, async () => {
  const giveaway = await startWithEntries()
  const question = await command('giveaway cancel', { giveaway: giveaway.id })
  assert.equal(question.content, "This ends **Steam key** without a winner. It can't be undone.")
  const button = `giveaway:cancel:${giveaway.id}`
  assert.deepEqual(buttonsOf(question), [[button, false]])
  assert.equal((await load(giveaway)).status, 'active')

  assert.equal((await click(button, { userId: USER })).content, NOT_A_HOST)
  assert.equal((await load(giveaway)).status, 'active')

  const answer = await click(button, { userId: ADMIN })
  assert.deepEqual([answer.content, answer.components], ['Cancelled **Steam key**.', []])
  const { status, winnerIds, endedAt } = await load(giveaway)
  assert.deepEqual([status, [...winnerIds], endedAt.getTime()], ['cancelled', [], NOW])
  const post = await postOf(giveaway)
  assert.equal(fieldsOf(post).Winners, 'This giveaway was cancelled.')
  assert.deepEqual(buttonsOf(post), [[`giveaway:enter:${giveaway.id}`, true]])
  assert.equal(await enter(giveaway), ENDED)
  await checkAt(NOW + DAY)
  assert.deepEqual(announcements(), [])
})

test('a giveaway that ended while the question was open stays ended', { skip }, async () => {
  const giveaway = await startWithEntries({}, [USER])
  await command('giveaway cancel', { giveaway: giveaway.id })
  await checkAt(NOW + DAY)
  const answer = await click(`giveaway:cancel:${giveaway.id}`, { userId: ADMIN })
  assert.equal(answer.content, ENDED)
  assert.equal(await say('giveaway cancel', { giveaway: giveaway.id }), ENDED)
  assert.equal((await load(giveaway)).status, 'ended')
  assert.equal(await winnersOn(giveaway), `<@${USER}>`)
})

// Rerolling

test('a reroll replaces every winner, and never picks an earlier one', { skip }, async () => {
  const giveaway = await endWith([USER, FRIEND], { entries: [THIRD, HOST, ADMIN] })
  const reroll = () => say('giveaway reroll', { giveaway: giveaway.id })
  assert.match(await reroll(), /^Winners: <@\d+>, <@\d+>\.$/)
  const second = await load(giveaway)
  assert.equal(second.winnerIds.length, 2)
  assert.ok(second.winnerIds.every((id) => [THIRD, HOST, ADMIN].includes(id)))
  assert.deepEqual(second.pastWinnerIds.toSorted(), [USER, FRIEND])
  assert.equal(await winnersOn(giveaway), mentions(second.winnerIds))
  assert.deepEqual(pinged()[1], [...second.winnerIds])
  assert.equal(
    announcements()[1].content,
    `There was a reroll. Congratulations ${mentions(second.winnerIds)}! You won **Steam key**.`
  )

  await reroll()
  const third = await load(giveaway)
  assert.equal(third.winnerIds.length, 1, 'only one valid entry was left')
  assert.equal(new Set([...third.pastWinnerIds, ...third.winnerIds]).size, 5)
  assert.equal(await reroll(), NOBODY_LEFT)
  assert.deepEqual((await load(giveaway)).winnerIds, third.winnerIds, 'the last winner stays')
  assert.equal(announcements().length, 3)
})

test('a reroll of one winner keeps the others', { skip }, async () => {
  const giveaway = await endWith([USER, FRIEND], { entries: [THIRD] })
  const rerollOne = (user) => say('giveaway reroll', { giveaway: giveaway.id, user })
  assert.equal(await rerollOne(THIRD), "That member isn't a current winner of this giveaway.")
  assert.equal(await rerollOne(FRIEND), `Winners: ${mentions([THIRD])}.`)
  const { winnerIds, pastWinnerIds } = await load(giveaway)
  assert.deepEqual([winnerIds.toSorted(), [...pastWinnerIds]], [[USER, THIRD], [FRIEND]])
  assert.deepEqual(pinged()[1], [THIRD])
  assert.equal(await rerollOne(USER), NOBODY_LEFT)
})

test('a reroll checks the required role and who is still there', { skip }, async () => {
  for (const id of [USER, FRIEND, THIRD]) bot.memberRoles.set(id, [REQUIRED_ROLE])
  const giveaway = await endWith([USER], {
    entries: [FRIEND, THIRD],
    'required-role': REQUIRED_ROLE,
  })
  bot.memberRoles.delete(FRIEND)
  bot.inDiscord.delete(THIRD)
  const reroll = () => say('giveaway reroll', { giveaway: giveaway.id })
  assert.equal(await reroll(), NOBODY_LEFT)
  bot.memberRoles.set(FRIEND, [REQUIRED_ROLE])
  assert.equal(await reroll(), `Winners: <@${FRIEND}>.`)
})

test('a reroll needs a giveaway that ended', { skip }, async () => {
  const giveaway = await startWithEntries()
  const reroll = () => say('giveaway reroll', { giveaway: giveaway.id })
  assert.equal(await reroll(), 'This giveaway is still running. End it first.')
  await click(`giveaway:cancel:${giveaway.id}`, { userId: ADMIN })
  assert.equal(await reroll(), NO_WINNERS_TO_REPLACE)
  assert.deepEqual([...(await load(giveaway)).winnerIds], [])
})

test('two rerolls at the same moment pick one new winner', { skip }, async () => {
  const giveaway = await endWith([USER], { entries: [FRIEND, THIRD, HOST] })
  const from = bot.replies.length
  const reroll = () => command('giveaway reroll', { giveaway: giveaway.id })
  await Promise.all([reroll(), reroll()])
  const answers = bot.replies.slice(from).map(({ content }) => content)
  assert.equal(answers.filter((content) => content === TRY_AGAIN).length, 1)
  const { winnerIds, pastWinnerIds } = await load(giveaway)
  assert.deepEqual([winnerIds.length, [...pastWinnerIds]], [1, [USER]])
  assert.deepEqual(pinged(), [[USER], [...winnerIds]])
})

test('a reroll is refused while the bot cannot announce the winner', { skip }, async () => {
  const giveaway = await endWith([USER], { entries: [FRIEND] })
  await bot.guild.channels.cache.get(CHAT).permissionOverwrites.cache.clear()
  bot.client.actions.ChannelUpdate.handle({
    ...channel(CHAT, 0, Flags.SendMessages),
    guild_id: GUILD,
  })
  assert.equal(await say('giveaway reroll', { giveaway: giveaway.id }), cantPostIn(CHAT))
  assert.deepEqual([...(await load(giveaway)).winnerIds], [USER])
})

test('a reroll before the winners were told does not skip anyone', { skip }, async () => {
  const giveaway = await startWithEntries({ winners: 2 }, [USER, FRIEND])
  bot.refuse = (call, body) =>
    body?.content?.startsWith('Congrat') && new Error('Service Unavailable')
  await say('giveaway end', { giveaway: giveaway.id })
  assert.deepEqual(pinged(), [])
  bot.refuse = noop
  await addEntries(giveaway, [THIRD])
  await say('giveaway reroll', { giveaway: giveaway.id, user: USER })
  const [first, second] = pinged()
  assert.deepEqual([first.toSorted(), second], [[USER, FRIEND], [THIRD]])
})

test('suggestions fit the command and the typed text', { skip }, async () => {
  const add = (prize, fields) => Giveaway.create(giveawayData({ prize, ...fields }))
  await add('Key for later', { status: 'active', endsAt: new Date(NOW + 2 * DAY) })
  const soon = await add('Key for soon', { status: 'active' })
  await add('Mug', { status: 'active' })
  await add('Old key', { status: 'ended', endedAt: new Date(NOW - 2 * DAY) })
  await add('Newer key', { status: 'ended', endedAt: new Date(NOW - DAY) })
  await add('Cancelled key', { status: 'cancelled' })
  await add('Foreign key', { status: 'active', guildId: '2000' })
  const suggest = async (subcommand, text) => {
    await command(`giveaway ${subcommand}`, { giveaway: text }, { focused: 'giveaway' })
    return bot.suggestions.map(({ name }) => name)
  }
  assert.deepEqual(await suggest('end', 'KEY'), ['Key for soon', 'Key for later'])
  assert.equal(bot.suggestions[0].value, soon.id)
  assert.deepEqual(await suggest('cancel', 'mug'), ['Mug'])
  // Running ones are last, so that a host who picks one reads why it can't be rerolled
  assert.deepEqual(await suggest('reroll', 'key'), [
    'Newer key',
    'Old key',
    'Key for soon',
    'Key for later',
  ])
  for (let i = 0; i < 30; i++) await add(`Bulk ${i}`, { status: 'ended', endedAt: new Date(NOW) })
  assert.equal((await suggest('reroll', '')).length, 25)
})

test('a giveaway that does not exist is refused', { skip }, async () => {
  const other = await Giveaway.create(giveawayData({ guildId: '2000', status: 'active' }))
  for (const subcommand of ['end', 'cancel', 'reroll']) {
    for (const id of ['Steam key', '65f0000000000000000000a1', other.id]) {
      assert.equal(
        await say(`giveaway ${subcommand}`, { giveaway: id }),
        "That giveaway doesn't exist. Pick one from the list."
      )
    }
  }
  assert.equal((await load(other)).status, 'active')
})
