const { test } = require('node:test')
const assert = require('node:assert/strict')
// First, because it replaces the logger and picks the database
const {
  bot,
  BOT,
  USER,
  CHAT,
  memberData,
  snowflake,
  interactionData,
  panels,
  answerSince,
  skip,
  SUPPORT,
  setUp,
  postPanel,
  REPORTS,
  supportType,
  reportType,
  id,
  GUILD,
  LOBBY,
  HELPER_ROLE,
  REPORT_ROLE,
  NOW,
  fieldsOf,
  FORM,
  open,
  newest,
  eventsOf,
  HELPER,
  FRIEND,
  settings,
  openTicket,
  settled,
  load,
  LOCKED,
  discordError,
  SECRET,
  UNAVAILABLE,
  outage,
  submit,
  whileMongoIsDown,
  OWNER,
  MANAGER,
  REPORTER,
  NOT_STAFF,
  inTicket,
  say,
  HELPER_TWO,
  lastNote,
  command,
  notesIn,
  channel,
  threadOf,
  HOUR,
  DAY,
  at,
  ARCHIVE,
  MINUTE,
  write,
  transcripts,
} = require('../test-helpers/ticketBot')
const { updateTicketsAsync } = require('../utils/guildSettings')
const GuildSettings = require('../models/GuildSettings')
const Ticket = require('../models/Ticket')
const { RESTJSONErrorCodes: Codes, PermissionFlagsBits: Flags } = require('discord.js')

const NOT_A_TICKET = 'Use this inside a ticket.'
const CANT_OPEN = "I can't open tickets in that channel. Ask an admin to check my permissions."

// Opening

/** Click a button or pick from a dropdown, and return the private answer */
async function click(customId, { userId = USER, channelId = CHAT, values, isWaiting = true } = {}) {
  bot.modal = null
  const from = bot.replies.length
  bot.client.actions.InteractionCreate.handle({
    ...interactionData(userId, channelId),
    type: 3,
    message: {
      id: panels()[0]?.id ?? snowflake(),
      channel_id: channelId,
      author: memberData(BOT).user,
    },
    data: { custom_id: customId, component_type: values ? 3 : 2, values },
  })
  return isWaiting ? answerSince(from) : undefined
}

const limitReached = (...tickets) =>
  `You already have ${tickets.length} open: ${tickets.map(({ threadId }) => `<#${threadId}>`).join(', ')}.`

test('a click on the panel asks for a subject and details', { skip }, async () => {
  await setUp()
  await postPanel()
  assert.equal(await click(`ticket:open:${SUPPORT}`), undefined)
  assert.equal(bot.modal.custom_id, `ticket:form:${SUPPORT}`)
  assert.deepEqual(
    bot.modal.components.map(({ label, component }) => [
      label,
      component.custom_id,
      component.style,
      component.max_length,
      component.required,
    ]),
    [
      ['Subject', 'subject', 1, 100, true],
      ['Details', 'details', 2, 1000, true],
    ]
  )
})

test('a pick from the dropdown opens the form and clears the dropdown', { skip }, async () => {
  await setUp({ types: [supportType, reportType] })
  await postPanel()
  bot.calls = []
  await click('ticket:open', { values: [REPORTS] })
  assert.equal(bot.modal.custom_id, `ticket:form:${REPORTS}`)
  // Otherwise Discord keeps the pick, and the member can't pick the same type again
  assert.deepEqual(bot.calls, [`patch /channels/${CHAT}/messages/${panels()[0].id}`])
})

test('a ticket is a private thread with the member and the staff roles', { skip }, async () => {
  await setUp({ types: [{ ...supportType, staffRoleIds: [HELPER_ROLE, id(77), REPORT_ROLE] }] })
  const answer = await open({ channelId: LOBBY })
  const [thread] = bot.threads.values()
  assert.equal(answer, `Your ticket is open: <#${thread.id}>.`)
  assert.deepEqual(
    [thread.parentId, thread.name, thread.type, thread.invitable, thread.autoArchive],
    [LOBBY, 'ticket-0001-alex', 12, false, 10080]
  )
  assert.deepEqual([...thread.members], [BOT, USER])

  const ticket = await newest()
  const [first, ...rest] = thread.messages
  assert.deepEqual(rest, [])
  assert.equal(
    first.content,
    `<@${USER}>, your ticket is open. <@&${HELPER_ROLE}> <@&${REPORT_ROLE}> will answer here.`
  )
  // The mention is what brings the staff into the thread. Nothing in the form can ping
  assert.deepEqual(first.allowed_mentions, { users: [USER], roles: [HELPER_ROLE, REPORT_ROLE] })
  const [{ title, description, fields }] = first.embeds
  assert.deepEqual([title, description], [FORM.subject, FORM.details])
  assert.deepEqual(fieldsOf({ fields }), { Type: 'Support', 'Opened by': `<@${USER}>` })
  assert.deepEqual(
    first.components[0].components.map(({ label, custom_id: customId }) => [label, customId]),
    [
      ['Close', `ticket:close:${ticket.id}`],
      ['Claim', `ticket:claim:${ticket.id}`],
    ]
  )

  const { guildId, number, typeId, typeName, openerId, openerName, subject } = ticket
  assert.deepEqual(
    { guildId, number, typeId, typeName, openerId, openerName, subject },
    {
      guildId: GUILD,
      number: 1,
      typeId: SUPPORT,
      typeName: 'Support',
      openerId: USER,
      openerName: 'alex',
      subject: FORM.subject,
    }
  )
  assert.deepEqual(
    [ticket.status, ticket.waitingOn, ticket.claimedBy, ticket.deleteAt],
    ['open', 'staff', null, null]
  )
  assert.equal(ticket.lastActivityAt.getTime(), NOW)
  assert.deepEqual(await eventsOf(ticket), ['opened alex discord'])
  const stored = JSON.stringify(await Ticket.collection.findOne())
  assert.ok(!stored.includes('I lost my'), 'the details are only in Discord')
})

test('tickets count up in each server', { skip }, async () => {
  await setUp()
  await Ticket.create({
    guildId: id(2000),
    number: 1,
    typeId: 'x',
    typeName: 'x',
    threadId: id(1),
    openerId: USER,
    openerName: 'alex',
    subject: 'Elsewhere',
    lastActivityAt: new Date(),
  })
  await openTicket()
  await openTicket({ userId: FRIEND })
  // The bot asks for the next number, whatever the web panel changes
  await setUp({ maxOpenPerMember: 2 })
  await openTicket()
  assert.deepEqual(
    (await Ticket.find({ guildId: GUILD })).map(({ number }) => number),
    [1, 2, 3]
  )
  assert.equal((await settings()).nextNumber, 4)
  await GuildSettings.updateOne({ guildId: GUILD }, { 'tickets.nextNumber': 12345 })
  const { threadId } = await openTicket({ userId: HELPER })
  assert.equal(bot.threads.get(threadId).name, 'ticket-12345-hana')
})

test('a member at the limit gets links instead of the form', { skip }, async () => {
  await setUp({ maxOpenPerMember: 2 })
  const first = await openTicket()
  await openTicket({ userId: FRIEND })
  await click(`ticket:open:${SUPPORT}`)
  assert.ok(bot.modal)
  const second = await openTicket()
  assert.equal(await click(`ticket:open:${SUPPORT}`), limitReached(first, second))
  assert.equal(bot.modal, null)
  // The form can stay open for hours
  assert.equal(await open(), limitReached(first, second))
  assert.equal(bot.threads.size, 3)
  await Ticket.updateOne({ _id: first.id }, { status: 'closed' })
  await openTicket()
})

test('two forms sent at the same moment open one ticket at the limit', { skip }, async () => {
  await setUp()
  for (let i = 0; i < 3; i++) open({ isWaiting: false })
  open({ userId: FRIEND, isWaiting: false })
  await settled()
  const tickets = await Ticket.find({ openerId: USER })
  assert.equal(tickets.length, 1)
  assert.equal(bot.threads.size, 2)
  const answers = bot.replies.map(({ content }) => content)
  assert.equal(answers.filter((content) => content === limitReached(tickets[0])).length, 2)
})

test('a ticket whose thread was deleted does not count for the limit', { skip }, async () => {
  await setUp()
  const gone = await openTicket()
  // Deleted while it was archived, so Discord did not tell the bot
  bot.client.channels._remove(gone.threadId)
  bot.threads.delete(gone.threadId)
  await click(`ticket:open:${SUPPORT}`)
  assert.ok(bot.modal)
  assert.equal((await load(gone)).status, 'closed')
  const archived = await openTicket()
  bot.client.channels._remove(archived.threadId)
  assert.equal(await click(`ticket:open:${SUPPORT}`), limitReached(archived))
})

test('a type without staff or a removed type opens nothing', { skip }, async () => {
  const noStaff =
    'Nobody can answer this kind of ticket right now. Ask an admin to check its staff roles.'
  const noType = 'This kind of ticket is no longer available. Pick another one.'
  await setUp({
    types: [
      { ...supportType, staffRoleIds: [id(77)] },
      { ...reportType, staffRoleIds: [] },
    ],
  })
  assert.equal(await click(`ticket:open:${SUPPORT}`), noStaff)
  assert.equal(await open(), noStaff)
  assert.equal(await click('ticket:open', { values: [REPORTS] }), noStaff)
  assert.equal(await click('ticket:open:gone'), noType)
  assert.equal(await open({}, 'gone'), noType)
  assert.equal(bot.modal, null)
  assert.equal(bot.threads.size, 0)
})

test('a channel where the bot cannot make threads opens nothing', { skip }, async () => {
  await setUp()
  assert.equal(await click(`ticket:open:${SUPPORT}`, { channelId: LOCKED }), CANT_OPEN)
  assert.equal(await open({ channelId: LOCKED }), CANT_OPEN)
  bot.refuse = (call, body) =>
    call.endsWith('/threads') && discordError(Codes.MaximumActiveThreads, body)
  assert.equal(await open(), CANT_OPEN)
  assert.equal(await Ticket.countDocuments(), 0)
})

test('an opening that fails halfway leaves nothing behind', { skip }, async () => {
  await setUp()
  const attempts = [
    ['put ', discordError(Codes.MissingAccess), CANT_OPEN],
    ['put ', outage(), UNAVAILABLE],
    ['post /channels', discordError(Codes.MissingPermissions, { content: SECRET }), CANT_OPEN],
  ]
  for (const [start, error, expected] of attempts) {
    bot.refuse = (call) => call.startsWith(start) && !call.endsWith('/threads') && error
    assert.equal(await open(), expected)
    assert.deepEqual([bot.threads.size, await Ticket.countDocuments()], [0, 0])
  }
  bot.refuse = () => {}
  // The number is taken, so the ticket can't be stored
  await setUp({ maxOpenPerMember: 5 })
  const existing = await openTicket()
  await GuildSettings.updateOne({ guildId: GUILD }, { 'tickets.nextNumber': existing.number })
  assert.equal(await open(), UNAVAILABLE)
  assert.deepEqual([...bot.threads.keys()], [existing.threadId])
  assert.equal(await Ticket.countDocuments(), 1)
})

test('a form with only spaces opens nothing', { skip }, async () => {
  await setUp()
  for (const fields of [
    { subject: ' ', details: 'Help' },
    { subject: 'Help', details: ' \n' },
  ]) {
    assert.equal(
      await submit(`ticket:form:${SUPPORT}`, fields),
      'Write a subject and some details.'
    )
  }
  assert.equal(bot.threads.size, 0)
})

test('opening says so while MongoDB is down', { skip }, async () => {
  await setUp()
  await whileMongoIsDown(async () => {
    assert.equal(await click(`ticket:open:${SUPPORT}`), UNAVAILABLE)
    assert.equal(await open(), UNAVAILABLE)
  })
  assert.equal(bot.threads.size, 0)
})

test('indexes keep tickets unique and delete old ones', { skip }, async () => {
  const indexes = Object.fromEntries(
    (await Ticket.collection.indexes()).map((index) => [index.name, index])
  )
  assert.equal(indexes.guild_number.unique, true)
  assert.equal(indexes.thread.unique, true)
  assert.deepEqual(indexes.guild_status_activity.key, { guildId: 1, status: 1, lastActivityAt: 1 })
  assert.equal(indexes.ticket_expiry.expireAfterSeconds, 0)
})

const attachment = (filename, url) => ({ id: snowflake(), filename, url, proxy_url: url, size: 1 })
const filesOf = (post) => post.files.map(({ name, data }) => [name, data.toString()])

test('each action is only for the right people', { skip }, async () => {
  await setUp({ types: [supportType, reportType], maxOpenPerMember: 5 })
  const actions = [
    ['claim', {}],
    ['unclaim', {}],
    ['add', { user: FRIEND }],
    ['remove', { user: FRIEND }],
    ['close', {}],
    ['reopen', null],
  ]
  // The opener may only close, and everyone else who is not staff may do nothing
  const allowed = {
    [USER]: ['close'],
    [FRIEND]: [],
    [REPORTER]: [],
    [HELPER]: actions.map(([action]) => action),
    [MANAGER]: actions.map(([action]) => action),
    [OWNER]: actions.map(([action]) => action),
  }
  for (const [userId, can] of Object.entries(allowed)) {
    const ticket = await openTicket()
    await inTicket(ticket, 'add', HELPER, { user: FRIEND })
    for (const [action, values] of actions) {
      const isAllowed = can.includes(action)
      if (action === 'unclaim' && !isAllowed) await inTicket(ticket, 'claim', HELPER)
      if (action === 'reopen' && !can.includes('close')) await inTicket(ticket, 'close', HELPER)
      const stored = JSON.stringify(await load(ticket))
      const answer = await inTicket(
        ticket,
        action,
        userId,
        values ?? { ticket: String(ticket.number) }
      )
      const name = `${action} by ${bot.memberNames.get(userId) ?? userId}`
      assert.equal(answer === NOT_STAFF, !isAllowed, `${name}: ${answer}`)
      assert.equal(JSON.stringify(await load(ticket)) === stored, !isAllowed, name)
    }
  }
})

test('the buttons check the person too', { skip }, async () => {
  await setUp({ types: [supportType, reportType] })
  const ticket = await openTicket()
  const options = (userId) => ({ userId, channelId: ticket.threadId })
  const claim = (userId) => click(`ticket:claim:${ticket.id}`, options(userId))
  const close = (userId) =>
    submit(`ticket:close-form:${ticket.id}`, { reason: '' }, options(userId))
  assert.equal(await claim(USER), NOT_STAFF)
  assert.equal(await claim(REPORTER), NOT_STAFF)
  assert.equal(await close(FRIEND), NOT_STAFF)
  assert.equal(await close(REPORTER), NOT_STAFF)
  assert.equal(await claim(HELPER), 'You claimed this ticket.')
  assert.equal((await load(ticket)).claimedBy.id, HELPER)
  assert.equal(await close(USER), 'Ticket closed.')
  assert.equal((await load(ticket)).status, 'closed')
})

test('only managers can work on a ticket whose type was removed', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  await say('ticket-settings type-remove', { type: SUPPORT })
  assert.equal(await inTicket(ticket, 'claim', HELPER), NOT_STAFF)
  assert.equal(await inTicket(ticket, 'claim', MANAGER), 'You claimed this ticket.')
  assert.equal(await inTicket(ticket, 'close', USER), 'Ticket closed.')
})

test('commands outside a ticket say so', { skip }, async () => {
  await setUp()
  for (const [subcommand, values] of [
    ['claim', {}],
    ['unclaim', {}],
    ['close', {}],
    ['add', { user: FRIEND }],
    ['remove', { user: FRIEND }],
  ]) {
    assert.equal(await say(`ticket ${subcommand}`, values), NOT_A_TICKET, subcommand)
  }
  const foreign = await Ticket.create({
    guildId: id(2000),
    number: 1,
    typeId: SUPPORT,
    typeName: 'Support',
    threadId: id(1),
    openerId: USER,
    openerName: 'alex',
    subject: 'Elsewhere',
    lastActivityAt: new Date(),
  })
  assert.equal(await click(`ticket:claim:${foreign.id}`, { userId: MANAGER }), NOT_A_TICKET)
  assert.equal(await click('ticket:claim:nonsense', { userId: MANAGER }), NOT_A_TICKET)
})

test('staff claim a ticket and give it back', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  assert.equal(await inTicket(ticket, 'unclaim', HELPER), 'Nobody has claimed this.')
  assert.equal(await inTicket(ticket, 'claim', HELPER), 'You claimed this ticket.')
  const { claimedBy } = await load(ticket)
  assert.deepEqual([claimedBy.id, claimedBy.name], [HELPER, 'hana'])
  assert.equal(lastNote(ticket).content, `<@${HELPER}> is handling this ticket.`)
  assert.deepEqual(lastNote(ticket).allowed_mentions, { parse: [] })
  assert.equal(await inTicket(ticket, 'claim', HELPER), 'You already claimed this.')
  assert.equal(await inTicket(ticket, 'claim', MANAGER), 'hana already claimed this.')

  assert.equal(await inTicket(ticket, 'unclaim', HELPER_TWO), 'Nobody handles this ticket now.')
  assert.equal((await load(ticket)).claimedBy, null)
  assert.equal(
    lastNote(ticket).content,
    `<@${HELPER}> no longer handles this ticket. It is open for other staff.`
  )
  assert.deepEqual(await eventsOf(ticket), [
    'opened alex discord',
    'claimed hana discord',
    'unclaimed theo discord',
  ])
})

test('the first of two staff who claim at once wins', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  const from = bot.replies.length
  const options = { channelId: ticket.threadId, isWaiting: false }
  command('ticket claim', {}, { userId: HELPER, ...options })
  click(`ticket:claim:${ticket.id}`, { userId: HELPER_TWO, ...options })
  await settled()
  const winner = (await load(ticket)).claimedBy.name
  assert.deepEqual(
    bot.replies
      .slice(from)
      .map(({ content }) => content)
      .toSorted(),
    ['You claimed this ticket.', `${winner} already claimed this.`]
  )
  assert.equal(notesIn(ticket).length, 1)
})

test('staff add and remove people', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  const change = (action, user) => inTicket(ticket, action, HELPER, { user })
  assert.equal(await change('add', FRIEND), `Added <@${FRIEND}>.`)
  assert.ok(threadOf(ticket).members.has(FRIEND))
  assert.equal(lastNote(ticket).content, `<@${HELPER}> added <@${FRIEND}>.`)
  assert.deepEqual(lastNote(ticket).allowed_mentions, { parse: [] })
  assert.equal(await change('remove', FRIEND), `Removed <@${FRIEND}>.`)
  assert.ok(!threadOf(ticket).members.has(FRIEND))
  assert.equal(await change('remove', USER), "You can't remove the person who opened the ticket.")
  assert.ok(threadOf(ticket).members.has(USER))
  assert.equal(await change('add', id(999)), "That user isn't in this server.")
  assert.deepEqual(await eventsOf(ticket), [
    'opened alex discord',
    `added hana discord ${FRIEND}`,
    `removed hana discord ${FRIEND}`,
  ])

  bot.client.actions.ChannelUpdate.handle({ ...channel(CHAT, Flags.ViewChannel), guild_id: GUILD })
  assert.equal(
    await change('add', FRIEND),
    "user301 can't see the channel of this ticket, so I can't add them."
  )
})

test('closing without a transcript channel locks and archives the thread', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  let answerBeforeLock
  bot.refuse = (call) => {
    if (call === `patch /channels/${ticket.threadId}`) answerBeforeLock = bot.replies.at(-1).content
  }
  at(NOW + HOUR)
  assert.equal(
    await inTicket(ticket, 'close', HELPER, { reason: `Solved ${SECRET}` }),
    'Ticket closed.'
  )
  assert.equal(answerBeforeLock, 'Ticket closed.', 'an answer could open the archived thread again')
  assert.deepEqual([threadOf(ticket).locked, threadOf(ticket).archived], [true, true])
  assert.equal(
    lastNote(ticket).content,
    `<@${HELPER}> closed this ticket. Reason: Solved ${SECRET}`
  )
  const { status, closedAt, closedBy, closeReason, deleteAt } = await load(ticket)
  assert.deepEqual(
    [status, closedAt.getTime(), closedBy.name, closeReason, deleteAt.getTime()],
    ['closed', NOW + HOUR, 'hana', `Solved ${SECRET}`, NOW + HOUR + 90 * DAY]
  )
  assert.equal(await inTicket(ticket, 'close', HELPER), 'This ticket is already closed.')
  const closed = 'This ticket is closed. Reopen it first.'
  for (const [action, values] of [
    ['claim', {}],
    ['unclaim', {}],
    ['add', { user: FRIEND }],
    ['remove', { user: FRIEND }],
  ]) {
    assert.equal(await inTicket(ticket, action, HELPER, values), closed, action)
  }
  assert.deepEqual(await eventsOf(ticket), ['opened alex discord', 'closed hana discord'])
  assert.equal(bot.posts.size, 0)
})

test('the close button asks for a reason', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  const options = { channelId: ticket.threadId }
  assert.equal(await click(`ticket:close:${ticket.id}`, options), undefined)
  assert.equal(bot.modal.custom_id, `ticket:close-form:${ticket.id}`)
  const [{ label, component }] = bot.modal.components
  assert.deepEqual(
    [label, component.custom_id, component.required, component.max_length],
    ['Reason (optional)', 'reason', false, 500]
  )
  assert.equal(
    await submit(bot.modal.custom_id, { reason: ' Thanks! ' }, options),
    'Ticket closed.'
  )
  assert.equal(lastNote(ticket).content, `<@${USER}> closed this ticket. Reason: Thanks!`)
})

test(
  'a transcript has every message, escaped, and is posted before the lock',
  { skip },
  async () => {
    await setUp({ transcriptChannelId: ARCHIVE })
    const ticket = await openTicket()
    for (let i = 0; i < 250; i++) {
      at(NOW + (i + 1) * MINUTE)
      await write(ticket, i % 2 ? HELPER : USER, `Message ${i}. ${SECRET}`)
    }
    await write(ticket, USER, `<script>alert("1")</script> <@${HELPER}>`, {
      attachments: [
        attachment('"><img src=x onerror=alert(1)>.png', 'https://cdn.example/a.png?ex=1&is=2'),
        attachment('b.png', 'javascript:alert(1)'),
      ],
    })
    bot.calls = []
    await inTicket(ticket, 'close', HELPER, { reason: 'Solved' })
    const important = bot.calls.filter((call) => /^(post .*messages|patch)/.test(call))
    assert.deepEqual(important, [
      `post /channels/${ARCHIVE}/messages`,
      `post /channels/${ticket.threadId}/messages`,
      `patch /channels/${ticket.threadId}`,
    ])

    const [post, ...others] = transcripts()
    assert.deepEqual(others, [])
    assert.equal(
      post.content,
      `Ticket #0001 (Support) from <@${USER}>, closed by <@${HELPER}>. Reason: Solved`
    )
    assert.deepEqual(post.allowed_mentions, { parse: [] })
    const [[name, html], ...rest] = filesOf(post)
    assert.deepEqual([name, rest], ['ticket-0001.html', []])
    const numbers = [...html.matchAll(/Message (\d+)\./g)].map(([, number]) => Number(number))
    assert.deepEqual(
      numbers,
      Array.from({ length: 250 }, (_, i) => i)
    )
    assert.ok(html.includes(FORM.details), 'the first message has the form')
    assert.match(html, /<b>hana<\/b> \(@hana, \d+\)/)
    assert.match(html, /2027-06-15 12:01:00 UTC/)
    assert.ok(html.includes('&lt;script&gt;alert(&quot;1&quot;)&lt;/script&gt; @hana'))
    assert.ok(html.includes('href="https://cdn.example/a.png?ex=1&amp;is=2"'))
    assert.doesNotMatch(html, /<script|<img|javascript:/)
  }
)

test('a transcript that is too big becomes several files', { skip }, async () => {
  await setUp({ transcriptChannelId: ARCHIVE })
  const ticket = await openTicket()
  // Each `"` takes 6 characters in HTML, so one message is 24 kB and eleven files are needed
  const thread = threadOf(ticket)
  const [first] = thread.messages
  for (let i = 0; i < 3600; i++) {
    const content = `Message ${i}. ${'"'.repeat(4000)}`
    thread.messages.push({ ...first, id: snowflake(), content, embeds: [], components: [] })
  }
  assert.equal(await inTicket(ticket, 'close', HELPER), 'Ticket closed.')
  const saved = transcripts()
  assert.deepEqual(
    saved.map(({ files }) => files.length),
    [3, 3, 3, 2],
    'Discord takes up to 25 MiB in one message'
  )
  const files = saved.flatMap(filesOf)
  assert.deepEqual(
    files.map(([name]) => name),
    Array.from({ length: 11 }, (_, i) => `ticket-0001-${i + 1}.html`)
  )
  assert.ok(files.every(([, html]) => Buffer.byteLength(html) <= 8 * 1024 * 1024))
  const numbers = files.flatMap(([, html]) => [...html.matchAll(/Message (\d+)\./g)])
  assert.ok(numbers.every(([, number], i) => Number(number) === i))
  assert.equal(numbers.length, 3600)
})

test('a ticket stays open if its transcript cannot be posted', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  const cantSave = (channelId) =>
    `I can't save the transcript in <#${channelId}>, so this ticket stays open. Ask an admin to check my permissions there.`
  const close = () => inTicket(ticket, 'close', HELPER)
  const isUntouched = async () => {
    const { status, closedAt, events } = await load(ticket)
    assert.deepEqual([status, closedAt, events.length], ['open', null, 1])
    assert.deepEqual([threadOf(ticket).locked, threadOf(ticket).archived], [false, false])
    assert.deepEqual(notesIn(ticket), [])
  }
  for (const channelId of [LOCKED, id(999)]) {
    await updateTicketsAsync(GUILD, { transcriptChannelId: channelId })
    assert.equal(await close(), cantSave(channelId))
    await isUntouched()
  }
  await updateTicketsAsync(GUILD, { transcriptChannelId: ARCHIVE })
  for (const [code, answer] of [
    [Codes.MissingPermissions, cantSave(ARCHIVE)],
    // The channel was just deleted. This must not look like a deleted ticket
    [Codes.UnknownChannel, cantSave(ARCHIVE)],
    [null, UNAVAILABLE],
  ]) {
    bot.refuse = (call, body) =>
      call.startsWith(`post /channels/${ARCHIVE}`) && (code ? discordError(code, body) : outage())
    assert.equal(await close(), answer)
    await isUntouched()
  }
  bot.refuse = () => {}
  // Without this permission Discord answers with an empty list instead of an error
  bot.client.actions.ChannelUpdate.handle({
    ...channel(CHAT, Flags.ReadMessageHistory),
    guild_id: GUILD,
  })
  assert.equal(
    await close(),
    "I can't read the messages of this ticket, so it stays open. Ask an admin to check my permissions in <#" +
      `${CHAT}>.`
  )
  await isUntouched()
  bot.client.actions.ChannelUpdate.handle({ ...channel(CHAT), guild_id: GUILD })
  assert.equal(await close(), 'Ticket closed.')
})

test(
  'a transcript keeps text that was forwarded from a place the bot cannot see',
  { skip },
  async () => {
    await setUp({ transcriptChannelId: ARCHIVE })
    const ticket = await openTicket()
    const original = { type: 0, content: 'You <b>lost</b>', attachments: [], embeds: [] }
    await write(ticket, USER, '', {
      message_reference: { type: 1, channel_id: id(9998), message_id: id(9999) },
      message_snapshots: [{ message: { ...original, timestamp: new Date().toISOString() } }],
    })
    await inTicket(ticket, 'close', HELPER)
    const [[, html]] = filesOf(transcripts()[0])
    assert.match(html, /Forwarded:<\/p>\s*<p>You &lt;b&gt;lost&lt;\/b&gt;/)
  }
)

test('two people who close at once post one transcript', { skip }, async () => {
  await setUp({ transcriptChannelId: ARCHIVE })
  const ticket = await openTicket()
  const options = { channelId: ticket.threadId, isWaiting: false }
  command('ticket close', {}, { userId: HELPER, ...options })
  submit(`ticket:close-form:${ticket.id}`, { reason: '' }, options)
  await settled()
  assert.equal(transcripts().length, 1)
  assert.deepEqual(notesIn(ticket).length, 1)
  assert.equal((await eventsOf(ticket)).length, 2)
})

test('staff reopen a ticket, and the member is told', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  const reopen = (value, userId = HELPER) => say('ticket reopen', { ticket: value }, { userId })
  assert.equal(await reopen('1'), 'This ticket is already open.')
  await inTicket(ticket, 'close', USER)
  at(NOW + DAY)
  assert.equal(await reopen('1', USER), NOT_STAFF)
  assert.equal(await reopen('1', REPORTER), NOT_STAFF)
  assert.equal(await reopen('#0001'), `Reopened <#${ticket.threadId}>.`)
  assert.deepEqual([threadOf(ticket).locked, threadOf(ticket).archived], [false, false])
  assert.equal(
    lastNote(ticket).content,
    `<@${USER}>, <@${HELPER}> reopened this ticket. You can write here again.`
  )
  assert.deepEqual(lastNote(ticket).allowed_mentions, { users: [USER] })
  const { status, closedAt, closedBy, closeReason, deleteAt, lastActivityAt } = await load(ticket)
  assert.deepEqual(
    [status, closedAt, closedBy, closeReason, deleteAt, lastActivityAt.getTime()],
    ['open', null, null, '', null, NOW + DAY]
  )
  for (const value of ['2', 'nonsense', '']) {
    assert.equal(
      await reopen(value),
      "That ticket doesn't exist. Pick one from the list.",
      `"${value}"`
    )
  }
  await inTicket(ticket, 'close', USER)
  bot.client.channels._remove(ticket.threadId)
  bot.threads.delete(ticket.threadId)
  const gone = 'The thread of this ticket was deleted, so the ticket is closed.'
  assert.equal(await reopen('1'), gone)
  assert.equal((await load(ticket)).status, 'closed')
})

test('closed tickets are suggested to staff of their type', { skip }, async () => {
  await setUp({ types: [supportType, reportType], maxOpenPerMember: 5 })
  const first = await openTicket()
  const second = await openTicket({ userId: FRIEND }, REPORTS)
  await openTicket()
  await inTicket(first, 'close', MANAGER)
  at(NOW + HOUR)
  await inTicket(second, 'close', MANAGER)
  const suggest = async (userId, text = '') => {
    await command('ticket reopen', { ticket: text }, { userId, focused: 'ticket' })
    return bot.suggestions.map(({ name, value }) => [name, value])
  }
  const firstChoice = [`#0001 alex: ${FORM.subject}`, '1']
  const secondChoice = [`#0002 user301: ${FORM.subject}`, '2']
  assert.deepEqual(await suggest(MANAGER), [secondChoice, firstChoice])
  assert.deepEqual(await suggest(HELPER), [firstChoice])
  assert.deepEqual(await suggest(REPORTER), [secondChoice])
  assert.deepEqual(await suggest(USER), [])
  assert.deepEqual(await suggest(MANAGER, 'ALEX'), [firstChoice])
  assert.deepEqual(await suggest(MANAGER, '#0002'), [secondChoice])
  await whileMongoIsDown(async () => assert.deepEqual(await suggest(MANAGER), []))
  await Ticket.updateOne({ _id: first.id }, { subject: 'x'.repeat(100) })
  assert.ok((await suggest(HELPER))[0][0].length <= 100)
})

test('the list shows tickets of the own types, the longest waiting first', { skip }, async () => {
  await setUp({ types: [supportType, reportType], maxOpenPerMember: 5 })
  const list = async (userId, values) => {
    const { content, embed } = await command('ticket list', values, { userId })
    return content ?? [embed.title, ...embed.description.split('\n')]
  }
  assert.equal(await list(HELPER), 'There are no open tickets.')
  assert.equal(await list(USER), NOT_STAFF)
  const older = await openTicket()
  at(NOW + HOUR)
  const newer = await openTicket({ userId: FRIEND })
  const report = await openTicket({}, REPORTS)
  at(NOW + 2 * HOUR)
  const answered = await openTicket()
  await Ticket.updateOne(
    { _id: answered.id },
    { waitingOn: 'member', lastActivityAt: new Date(NOW) }
  )
  await Ticket.updateOne({ _id: newer.id }, { subject: '[Hi](https://evil.example) *you*' })
  await inTicket(newer, 'claim', HELPER_TWO)

  const line = ({ threadId }, number, name, rest, time) =>
    `[#${number} ${name}](https://discord.com/channels/${GUILD}/${threadId}): ${rest}, <t:${time / 1000}:R>`
  const subject = `Help ${SECRET} \\*me\\*`
  assert.deepEqual(await list(HELPER), [
    'Open tickets',
    line(older, '0001', 'alex', `${subject}. Support, waiting on staff`, NOW),
    line(
      newer,
      '0002',
      'user301',
      '\\[Hi\\](https://evil.example) \\*you\\*. Support, waiting on staff, claimed by theo',
      NOW + HOUR
    ),
    line(answered, '0004', 'alex', `${subject}. Support, waiting on member`, NOW),
  ])
  assert.equal((await list(REPORTER)).length, 2)
  assert.equal((await list(MANAGER)).length, 5)
  await inTicket(report, 'close', REPORTER)
  await inTicket(older, 'close', HELPER)
  assert.deepEqual(await list(REPORTER, { status: 'closed' }), [
    'Closed tickets',
    line(report, '0003', 'alex', `${subject}. Reports, closed by user205`, NOW + 2 * HOUR),
  ])
  assert.equal((await list(MANAGER, { status: 'closed' })).length, 3)
})

test('a long list fits in one message and says how many are left out', { skip }, async () => {
  await setUp()
  await Ticket.insertMany(
    Array.from({ length: 30 }, (_, i) => ({
      guildId: GUILD,
      number: i + 1,
      typeId: SUPPORT,
      typeName: 'n'.repeat(80),
      threadId: id(5000 + i),
      openerId: USER,
      openerName: '*'.repeat(32),
      subject: '*'.repeat(100),
      claimedBy: { id: HELPER, name: '*'.repeat(32) },
      lastActivityAt: new Date(),
    }))
  )
  const { embed } = await command('ticket list', {}, { userId: HELPER })
  assert.ok(embed.description.length <= 4096)
  const shown = embed.description.split('\n').length - 1
  assert.ok(shown >= 5)
  assert.ok(embed.description.endsWith(`\nand ${30 - shown} more`))
})

test('work on a ticket whose thread was deleted closes it', { skip }, async () => {
  await setUp({ maxOpenPerMember: 5, transcriptChannelId: ARCHIVE })
  const gone = 'The thread of this ticket was deleted, so the ticket is closed.'
  for (const [action, values] of [
    ['claim', {}],
    ['add', { user: FRIEND }],
    ['close', {}],
  ]) {
    const ticket = await openTicket()
    bot.threads.delete(ticket.threadId)
    const options = { userId: HELPER, channelId: ticket.threadId }
    bot.warnings = []
    const payload = action === 'claim' ? click(`ticket:claim:${ticket.id}`, options) : null
    assert.equal(payload ? await payload : await say(`ticket ${action}`, values, options), gone)
    const { status, closedBy, deleteAt } = await load(ticket)
    assert.deepEqual(
      [status, closedBy.id, deleteAt.getTime()],
      ['closed', BOT, NOW + 90 * DAY],
      action
    )
    assert.equal((await eventsOf(ticket)).at(-1), 'closed DestroyerBot auto')
    assert.deepEqual(bot.warnings, [
      'A ticket was closed without a transcript, because its thread was deleted',
    ])
  }
  assert.deepEqual(transcripts(), [])
})

test('an action that Discord refuses changes nothing and says so', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  bot.refuse = (call, body) => call.startsWith('put ') && discordError(Codes.MissingAccess, body)
  assert.equal(
    await inTicket(ticket, 'add', HELPER, { user: FRIEND }),
    "Discord didn't let me do that. Ask an admin to check my permissions."
  )
  assert.equal((await eventsOf(ticket)).length, 1)
})

test('a note that cannot be posted does not undo the work', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  bot.refuse = (call, body) =>
    call.startsWith('post /channels') && discordError(Codes.MissingPermissions, body)
  assert.equal(await inTicket(ticket, 'claim', HELPER), 'You claimed this ticket.')
  assert.equal((await load(ticket)).claimedBy.id, HELPER)
})

test('the ticket command says so while MongoDB is down', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  await whileMongoIsDown(async () => {
    for (const [subcommand, values] of [
      ['claim', {}],
      ['unclaim', {}],
      ['close', {}],
      ['add', { user: FRIEND }],
      ['remove', { user: FRIEND }],
      ['list', {}],
      ['reopen', { ticket: '1' }],
    ]) {
      assert.equal(await inTicket(ticket, subcommand, HELPER, values), UNAVAILABLE, subcommand)
    }
    const options = { userId: HELPER, channelId: ticket.threadId }
    assert.equal(await click(`ticket:claim:${ticket.id}`, options), UNAVAILABLE)
  })
})

test('anyone can see the ticket command, and only servers have it', () => {
  const data = bot.client.commands.get('ticket').data.toJSON()
  // Members close their own ticket with it, so Discord can't hide it
  assert.equal(data.default_member_permissions ?? null, null)
  assert.deepEqual(data.contexts, [0])
})
