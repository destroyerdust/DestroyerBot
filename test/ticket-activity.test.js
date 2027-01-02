const { test } = require('node:test')
const assert = require('node:assert/strict')
// First, because it replaces the logger and picks the database
const {
  bot,
  GUILD,
  USER,
  memberData,
  snowflake,
  settled,
  load,
  skip,
  SECRET,
  MANAGER,
  HELPER,
  HELPER_TWO,
  REPORTER,
  FRIEND,
  MINUTE,
  NOW,
  supportType,
  reportType,
  at,
  setUp,
  openTicket,
  write,
  id,
  BOT,
  CHAT,
  HOUR,
  LOBBY,
  threadOf,
  ARCHIVE,
  DAY,
  eventsOf,
  notesIn,
  lastNote,
  transcripts,
  restart,
  LOCKED,
  outage,
  whileMongoIsDown,
  inTicket,
  guildData,
  letBotSee,
  startBot,
} = require('../test-helpers/ticketBot')
const mongoose = require('mongoose')
const { startCatchingUp } = require('../utils/catchUp')
const { UNLOGGED_COLLECTIONS } = require('../utils/database')
const { updateTicketsAsync } = require('../utils/guildSettings')
const { sweep, catchUp } = require('../utils/ticket')
const GuildSettings = require('../models/GuildSettings')
const Ticket = require('../models/Ticket')

// Messages in a ticket

/** Write a message in a normal channel */
async function writeIn(channelId, content) {
  const data = {
    id: snowflake(),
    type: 0,
    channel_id: channelId,
    guild_id: GUILD,
    author: memberData(USER).user,
    content,
    timestamp: new Date().toISOString(),
    attachments: [],
    embeds: [],
  }
  bot.client.actions.MessageCreate.handle(data)
  await settled()
  return data
}

const stateOf = async (ticket) => {
  const { waitingOn, lastActivityAt, warnedAt } = await load(ticket)
  return [waitingOn, lastActivityAt.getTime(), warnedAt]
}

test('a ticket waits on whoever did not write last', { skip }, async () => {
  await setUp({ types: [supportType, reportType] })
  const ticket = await openTicket()
  const steps = [
    [HELPER, 'member'],
    [USER, 'staff'],
    [MANAGER, 'member'],
    [FRIEND, 'staff'], // Added by staff
    [HELPER_TWO, 'member'],
    [REPORTER, 'staff'], // Staff for another type
  ]
  for (const [i, [userId, waitingOn]] of steps.entries()) {
    const time = NOW + (i + 1) * MINUTE
    at(time)
    await Ticket.updateOne({ _id: ticket.id }, { warnedAt: new Date() })
    await write(ticket, userId, `Hello ${SECRET}`)
    assert.deepEqual(await stateOf(ticket), [waitingOn, time, null], bot.memberNames.get(userId))
  }
  assert.ok(!JSON.stringify(await Ticket.collection.findOne()).includes('Hello'))
})

test('staff who open a ticket are the member in it', { skip }, async () => {
  await setUp()
  const ticket = await openTicket({ userId: HELPER })
  await write(ticket, HELPER_TWO, 'How can I help?')
  assert.equal((await stateOf(ticket))[0], 'member')
  await write(ticket, HELPER, 'My keyboard broke')
  assert.equal((await stateOf(ticket))[0], 'staff')
})

test('an older message that is handled late changes nothing', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  at(NOW + 2 * MINUTE)
  await write(ticket, HELPER, 'Try this')
  at(NOW + MINUTE)
  await write(ticket, USER, 'Hello?')
  assert.deepEqual(await stateOf(ticket), ['member', NOW + 2 * MINUTE, null])
})

test('bots, system messages and closed tickets do not count as activity', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  at(NOW + HOUR)
  await write(ticket, BOT, 'Beep')
  await write(ticket, HELPER, '', { type: 1, mentions: [] })
  await write(ticket, HELPER, 'From a webhook', { webhook_id: id(1) })
  assert.deepEqual(await stateOf(ticket), ['staff', NOW, null])
  await Ticket.updateOne({ _id: ticket.id }, { status: 'closed' })
  await write(ticket, HELPER, 'Hi')
  assert.deepEqual(await stateOf(ticket), ['staff', NOW, null])
  await writeIn(CHAT, 'Not in a ticket')
})

test('messages in tickets do not go to the message log', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  await GuildSettings.updateOne({ guildId: GUILD }, { 'logs.channelId': LOBBY })
  const changeAndDelete = async (data) => {
    bot.client.actions.MessageUpdate.handle({ ...data, content: `Edited ${SECRET}` })
    const { old, updated } = bot.client.actions.MessageUpdate.handle({ ...data, content: 'Again' })
    bot.client.emit('messageUpdate', old, updated)
    await settled()
    bot.client.actions.MessageDelete.handle({ ...data, guild_id: GUILD })
    await settled()
  }
  await write(ticket, USER, `A report about ${SECRET}`)
  await changeAndDelete(threadOf(ticket).messages.at(-1))
  assert.equal(bot.posts.size, 0)
  await changeAndDelete(await writeIn(CHAT, 'Hello'))
  assert.deepEqual(
    [...bot.posts.values()].map(({ embeds: [{ title }] }) => title),
    ['Message created', 'Message edited', 'Message deleted']
  )
})

// Automatic closing

const sweepAt = async (time) => {
  at(time)
  await sweep(bot.client)
}

const warningAt = (time) =>
  `<@${USER}>, nobody has written here for a while. This ticket closes <t:${time / 1000}:R>. Write a message to keep it open.`

test('an inactive ticket gets a warning, and closes 24 hours later', { skip }, async () => {
  await setUp({ transcriptChannelId: ARCHIVE })
  const ticket = await openTicket()
  await sweepAt(NOW + 6 * DAY - 1)
  assert.deepEqual(notesIn(ticket), [])
  await sweepAt(NOW + 6 * DAY)
  await sweepAt(NOW + 6 * DAY + 5 * MINUTE)
  assert.deepEqual(notesIn(ticket), [warningAt(NOW + 7 * DAY)], 'one warning')
  assert.deepEqual(lastNote(ticket).allowed_mentions, { users: [USER] })
  await sweepAt(NOW + 7 * DAY - 1)
  assert.equal((await load(ticket)).status, 'open')
  await sweepAt(NOW + 7 * DAY)
  const { status, closeReason, deleteAt } = await load(ticket)
  assert.deepEqual(
    [status, closeReason, deleteAt.getTime()],
    ['closed', 'Nobody wrote here for 7 days.', NOW + 97 * DAY]
  )
  assert.deepEqual(await eventsOf(ticket), ['opened alex discord', 'closed DestroyerBot auto'])
  assert.deepEqual([threadOf(ticket).locked, threadOf(ticket).archived], [true, true])
  assert.equal(transcripts().length, 1)
})

test('a message from a person restarts the timer', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  await sweepAt(NOW + 6 * DAY)
  const wroteAt = NOW + 6 * DAY + HOUR
  at(wroteAt)
  await write(ticket, USER, 'Still here')
  await sweepAt(NOW + 7 * DAY)
  await sweepAt(wroteAt + 6 * DAY - 1)
  assert.equal(notesIn(ticket).length, 2, 'the warning and the message')
  await sweepAt(wroteAt + 6 * DAY)
  assert.equal(notesIn(ticket).at(-1), warningAt(wroteAt + 7 * DAY))
  await sweepAt(wroteAt + 7 * DAY)
  assert.equal((await load(ticket)).status, 'closed')
})

test('a message during the automatic close keeps the ticket open', { skip }, async () => {
  await setUp({ transcriptChannelId: ARCHIVE })
  const ticket = await openTicket()
  await sweepAt(NOW + 6 * DAY)
  bot.refuse = async (call) => {
    if (call !== `post /channels/${ARCHIVE}/messages`) return
    bot.refuse = () => {}
    await write(ticket, USER, 'Wait!')
  }
  await sweepAt(NOW + 7 * DAY)
  assert.equal(transcripts().length, 1)
  assert.equal((await load(ticket)).status, 'open')
  assert.deepEqual(await stateOf(ticket), ['staff', NOW + 7 * DAY, null])
  assert.deepEqual([threadOf(ticket).locked, threadOf(ticket).archived], [false, false])
  assert.equal(notesIn(ticket).at(-1), 'Wait!')
})

test('the time follows the settings, and 0 turns it off', { skip }, async () => {
  await setUp({ autoCloseDays: 0 })
  const ticket = await openTicket()
  await sweepAt(NOW + 60 * DAY)
  assert.deepEqual(notesIn(ticket), [])
  at(NOW + 60 * DAY)
  await write(ticket, USER, 'Hello?')
  const start = NOW + 60 * DAY
  await updateTicketsAsync(GUILD, { autoCloseDays: 1 })
  await sweepAt(start + 12 * HOUR - 1)
  assert.equal(notesIn(ticket).length, 1)
  await sweepAt(start + 12 * HOUR)
  assert.equal(notesIn(ticket).at(-1), warningAt(start + DAY))
  // The warning is out of date once the admin allows more time
  await updateTicketsAsync(GUILD, { autoCloseDays: 30 })
  await sweepAt(start + 20 * DAY)
  assert.equal(notesIn(ticket).length, 2)
  await sweepAt(start + 30 * DAY)
  assert.equal(notesIn(ticket).at(-1), warningAt(start + 31 * DAY))
  await sweepAt(start + 31 * DAY)
  const { closeReason } = await load(ticket)
  assert.equal(closeReason, 'Nobody wrote here for 30 days.')
})

test('after a long downtime a member still gets the full warning time', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  // Discord archived the thread by itself, so the bot does not know it after the start
  threadOf(ticket).archived = true
  at(NOW + 40 * DAY)
  await restart()
  assert.deepEqual(notesIn(ticket), [warningAt(NOW + 41 * DAY)])
  assert.equal((await load(ticket)).status, 'open')
  at(NOW + 41 * DAY - 1)
  await restart()
  assert.equal((await load(ticket)).status, 'open')
  at(NOW + 41 * DAY)
  await restart()
  assert.equal((await load(ticket)).status, 'closed')
})

test('messages from while the bot was offline count', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  await sweepAt(NOW + 6 * DAY)
  // The bot is offline, so it gets no event
  const offline = async (time, userId) => {
    at(time)
    bot.client.removeAllListeners()
    await write(ticket, userId, 'Any news?')
  }
  await offline(NOW + 6 * DAY + HOUR, USER)
  await offline(NOW + 6 * DAY + 2 * HOUR, HELPER)
  await write(ticket, BOT, 'Beep')
  at(NOW + 8 * DAY)
  await restart()
  assert.deepEqual(await stateOf(ticket), ['member', NOW + 6 * DAY + 2 * HOUR, null])
  assert.equal((await load(ticket)).status, 'open')
  // Also if the event got lost while the bot was running
  await offline(NOW + 12 * DAY, USER)
  await sweepAt(NOW + 13 * DAY)
  assert.deepEqual(await stateOf(ticket), ['staff', NOW + 12 * DAY, null])
  assert.equal(notesIn(ticket).filter((text) => text.includes('closes')).length, 1)
})

test('a ticket that cannot be closed says so once a day', { skip }, async () => {
  await setUp({ transcriptChannelId: LOCKED })
  const ticket = await openTicket()
  await sweepAt(NOW + 6 * DAY)
  await sweepAt(NOW + 7 * DAY)
  await sweepAt(NOW + 7 * DAY + 5 * MINUTE)
  const cantSave = (channelName) =>
    `I can't save the transcript in ${channelName}, so this ticket stays open. Ask an admin to check my permissions there.`
  assert.deepEqual(notesIn(ticket).slice(1), [cantSave(`<#${LOCKED}>`)])
  const { status, problem } = await load(ticket)
  assert.deepEqual([status, problem], ['open', cantSave('#channel503')])
  await sweepAt(NOW + 8 * DAY)
  assert.equal(notesIn(ticket).length, 3)
  await updateTicketsAsync(GUILD, { transcriptChannelId: ARCHIVE })
  await sweepAt(NOW + 9 * DAY)
  const closed = await load(ticket)
  assert.deepEqual([closed.status, closed.problem], ['closed', null])
})

test('the sweep tries again after an outage, and skips unavailable servers', { skip }, async () => {
  await setUp({ maxOpenPerMember: 2 })
  const ticket = await openTicket()
  const other = await openTicket()
  bot.refuse = (call) => call === `post /channels/${ticket.threadId}/messages` && outage()
  await sweepAt(NOW + 6 * DAY)
  assert.deepEqual([notesIn(ticket).length, notesIn(other).length], [0, 1])
  assert.equal((await load(ticket)).warnedAt, null)
  bot.refuse = () => {}
  bot.guild.available = false
  await sweepAt(NOW + 6 * DAY + 5 * MINUTE)
  assert.equal(notesIn(ticket).length, 0)
  bot.guild.available = true
  await whileMongoIsDown(() => sweep(bot.client))
  await sweep(bot.client)
  assert.deepEqual(notesIn(ticket), [warningAt(NOW + 7 * DAY + 5 * MINUTE)])
})

test('a closed ticket that was not locked before a crash is locked later', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  bot.refuse = (call) => call.startsWith('patch /channels') && outage()
  assert.equal(await inTicket(ticket, 'close', HELPER), 'Ticket closed.')
  assert.equal(threadOf(ticket).locked, false)
  bot.refuse = () => {}
  at(NOW + 3 * DAY)
  await restart()
  assert.deepEqual([threadOf(ticket).locked, threadOf(ticket).archived], [true, true])
  bot.calls = []
  await sweep(bot.client)
  assert.deepEqual(bot.calls, [])
})

// Deleted threads, and members and servers that leave

test('a ticket closes when its thread is deleted by hand', { skip }, async () => {
  await setUp({ transcriptChannelId: ARCHIVE, maxOpenPerMember: 2 })
  const ticket = await openTicket()
  const other = await openTicket()
  const deleteThread = async ({ threadId }) => {
    bot.threads.delete(threadId)
    bot.client.actions.ThreadDelete.handle({ id: threadId, guild_id: GUILD })
    await settled()
  }
  await deleteThread(ticket)
  const { status, closeReason } = await load(ticket)
  assert.deepEqual([status, closeReason], ['closed', 'The thread was deleted.'])
  assert.deepEqual(await eventsOf(ticket), ['opened alex discord', 'closed DestroyerBot auto'])
  assert.deepEqual(bot.warnings, [
    'A ticket was closed without a transcript, because its thread was deleted',
  ])
  assert.equal((await load(other)).status, 'open')
  await inTicket(other, 'close', HELPER)
  await deleteThread(other)
  assert.equal(bot.warnings.length, 1, 'closed tickets can lose their thread')
  assert.equal((await eventsOf(other)).length, 2)
})

test('tickets close when their channel is deleted', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  const other = await openTicket({ userId: FRIEND, channelId: LOBBY })
  bot.threads.delete(ticket.threadId)
  bot.client.actions.ChannelDelete.handle({ id: CHAT, guild_id: GUILD })
  await settled()
  assert.equal((await load(ticket)).status, 'closed')
  assert.equal((await load(other)).status, 'open')
})

test('threads that were deleted while the bot was offline are noticed', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  bot.threads.delete(ticket.threadId)
  await restart()
  assert.equal((await load(ticket)).status, 'closed')
})

test('the thread says when the member left the server', { skip }, async () => {
  bot.memberNames.set(USER, '*alex*')
  await setUp({ maxOpenPerMember: 2 })
  const ticket = await openTicket()
  const closed = await openTicket()
  await inTicket(closed, 'close', HELPER)
  const other = await openTicket({ userId: FRIEND })
  const from = threadOf(closed).messages.length
  const note = '**\\*alex\\*** left the server. This ticket stays open for staff.'
  bot.inDiscord.delete(USER)
  const left = { guild_id: GUILD, user: memberData(USER).user }
  bot.client.actions.GuildMemberRemove.handle(left, { status: 0 })
  await settled()
  assert.deepEqual(notesIn(ticket), [note])
  assert.deepEqual(notesIn(other), [])
  assert.equal(threadOf(closed).messages.length, from)
  assert.equal((await load(ticket)).status, 'open')
  await restart()
  assert.deepEqual(notesIn(ticket), [note], 'the catch-up does not repeat it')

  bot.inDiscord.delete(FRIEND)
  await restart()
  await restart()
  assert.deepEqual(notesIn(other), [
    '**user301** left the server. This ticket stays open for staff.',
  ])
})

test('tickets are deleted 30 days after the bot leaves, unless it returns', { skip }, async () => {
  await setUp({ maxOpenPerMember: 3 })
  const ticket = await openTicket()
  const closed = await openTicket()
  const old = await openTicket()
  await inTicket(closed, 'close', HELPER)
  await inTicket(old, 'close', HELPER)
  await Ticket.updateOne({ _id: old.id }, { deleteAt: new Date(NOW + DAY) })
  const deletions = () =>
    Promise.all(
      [ticket, closed, old].map(async (stored) => (await load(stored)).deleteAt?.getTime() ?? null)
    )
  bot.client.actions.GuildDelete.handle({ id: GUILD })
  await settled()
  const removed = [NOW + 30 * DAY, NOW + 30 * DAY, NOW + DAY]
  assert.deepEqual(await deletions(), removed)
  at(NOW + 5 * DAY)
  await catchUp(bot.client)
  assert.deepEqual(await deletions(), removed, 'the 30 days do not start again')

  bot.guild = bot.client.guilds._add(letBotSee(guildData()))
  bot.client.emit('guildCreate', bot.guild)
  await settled()
  assert.deepEqual(await deletions(), [null, NOW + 30 * DAY, NOW + DAY])

  // The bot was removed and came back while it was offline
  bot.client.guilds.cache.delete(GUILD)
  await catchUp(bot.client)
  assert.equal((await deletions())[0], NOW + 35 * DAY)
  await restart()
  assert.equal((await deletions())[0], null)
})

test('a server that is available again catches up on its tickets', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  bot.threads.delete(ticket.threadId)
  bot.client.channels._remove(ticket.threadId)
  bot.guild.available = false
  await catchUp(bot.client)
  assert.equal((await load(ticket)).status, 'open')
  bot.guild.available = true
  bot.client.emit('guildAvailable', bot.guild)
  await settled()
  assert.equal((await load(ticket)).status, 'closed')
})

test('the shared catch-up includes tickets', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  bot.threads.delete(ticket.threadId)
  startBot()
  await startCatchingUp(bot.client)
  mongoose.connection.off('connected', mongoose.connection.listeners('connected').at(-1))
  assert.equal((await load(ticket)).status, 'closed')
})

test('the query logs leave out tickets', () => {
  assert.ok(UNLOGGED_COLLECTIONS.includes(Ticket.collection.name))
})
