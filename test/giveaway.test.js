const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  skip,
  noop,
  GUILD,
  OWNER,
  ADMIN,
  HOST,
  USER,
  FRIEND,
  THIRD,
  CHAT,
  PRIZES,
  LOCKED,
  THREAD,
  HOST_ROLE,
  REQUIRED_ROLE,
  HOUR,
  DAY,
  NOW,
  UNAVAILABLE,
  ENDED,
  LIMIT,
  ENTERED,
  cantPostIn,
  NOT_A_HOST,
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
  checkAt,
  startWithEntries,
  unix,
  bot,
} = require('../test-helpers/giveawayBot')
const mongoose = require('mongoose')
const { getGiveawayAsync, updateGiveawayAsync } = require('../utils/guildSettings')
const { runMigration } = require('../utils/migrateToMongoDB')
const Giveaway = require('../models/Giveaway')
const GiveawayEntry = require('../models/GiveawayEntry')
const GuildSettings = require('../models/GuildSettings')
const { PermissionFlagsBits: Flags, SnowflakeUtil } = require('discord.js')

const BAD_DURATION = 'Use a duration between 1 minute and 60 days, like 2d 6h.'
const ASK_TO_LEAVE = "You're already in this giveaway. Do you want to leave it?"

async function whileMongoIsDown(run) {
  Object.defineProperty(mongoose.connection, 'readyState', { get: () => 0, configurable: true })
  try {
    return await run()
  } finally {
    delete mongoose.connection.readyState
  }
}
const changeHostRole = (action, roleId = HOST_ROLE) =>
  say('giveaway-settings host-role', { action, role: roleId })
const entriesOf = async ({ id }) =>
  (await GiveawayEntry.find({ giveawayId: id })).map(({ userId }) => userId).toSorted()

// Settings

test('nobody but managers hosts at first, and winners get no DM', { skip }, async () => {
  const defaults = { hostRoleIds: [], dmWinners: false }
  assert.deepEqual(await getGiveawayAsync(GUILD), defaults)
  await GuildSettings.create({ guildId: GUILD })
  assert.deepEqual(await getGiveawayAsync(GUILD), defaults)
})

test('admins add and remove host roles', { skip }, async () => {
  assert.equal(await changeHostRole('add'), `Members with <@&${HOST_ROLE}> can run giveaways.`)
  await changeHostRole('add')
  await changeHostRole('add', '6')
  assert.deepEqual((await getGiveawayAsync(GUILD)).hostRoleIds, [HOST_ROLE, '6'])
  assert.equal(
    await changeHostRole('remove'),
    `Members with <@&${HOST_ROLE}> can no longer run giveaways.`
  )
  assert.deepEqual((await getGiveawayAsync(GUILD)).hostRoleIds, ['6'])
  assert.deepEqual(JSON.parse(bot.backup)[GUILD].giveaway.hostRoleIds, ['6'])
})

test('host roles changed at the same moment are all kept', { skip }, async () => {
  await updateGiveawayAsync(GUILD, { hostRoleIds: ['7'] })
  await Promise.all([
    changeHostRole('add'),
    changeHostRole('add', '6'),
    changeHostRole('add', '10'),
    // The web panel writes to MongoDB without the bot's queue
    GuildSettings.collection.updateOne(
      { guildId: GUILD },
      { $addToSet: { 'giveaway.hostRoleIds': '8' } }
    ),
  ])
  const { hostRoleIds } = await getGiveawayAsync(GUILD)
  assert.deepEqual(hostRoleIds.toSorted(), ['10', '5', '6', '7', '8'])
})

test('@everyone and a 26th role are refused as host roles', { skip }, async () => {
  assert.equal(await changeHostRole('add', GUILD), "The host role can't be @everyone.")
  const hostRoleIds = Array.from({ length: 25 }, (_, i) => String(100 + i))
  await updateGiveawayAsync(GUILD, { hostRoleIds })
  assert.equal(await changeHostRole('add'), 'You can have up to 25 host roles. Remove one first.')
  assert.deepEqual((await getGiveawayAsync(GUILD)).hostRoleIds, hostRoleIds)
})

test('admins turn winner DMs on and off', { skip }, async () => {
  const set = (enabled) => say('giveaway-settings dm-winners', { enabled })
  assert.equal(await set(true), 'Winners also get a DM.')
  assert.equal((await getGiveawayAsync(GUILD)).dmWinners, true)
  assert.equal(await set(false), 'Winners are only pinged in the channel.')
  assert.equal((await getGiveawayAsync(GUILD)).dmWinners, false)
})

test(
  'the status shows every giveaway setting, and host roles that were deleted',
  { skip },
  async () => {
    const status = async () =>
      fieldsOf({ embeds: [(await command('giveaway-settings status')).embed] })
    assert.deepEqual(await status(), { 'Host roles': 'None', 'DM to winners': 'Off' })
    await updateGiveawayAsync(GUILD, { hostRoleIds: [HOST_ROLE, '77'], dmWinners: true })
    assert.deepEqual(await status(), {
      'Host roles': `<@&${HOST_ROLE}>, <@&77> (was deleted)`,
      'DM to winners': 'On',
    })
  }
)

test('the settings command says so while MongoDB is down', { skip }, async () => {
  await whileMongoIsDown(async () => {
    assert.equal(await say('giveaway-settings status'), UNAVAILABLE)
    assert.equal(await changeHostRole('add'), UNAVAILABLE)
    assert.equal(await say('giveaway-settings dm-winners', { enabled: true }), UNAVAILABLE)
  })
})

test('giveaway settings survive the migration from JSON', { skip }, async () => {
  const giveaway = { hostRoleIds: [HOST_ROLE], dmWinners: true }
  bot.backup = JSON.stringify({ [GUILD]: { giveaway } })
  await runMigration()
  assert.deepEqual(await getGiveawayAsync(GUILD), giveaway)
})

test('only the settings command needs Manage Server, and only servers have both', () => {
  const settings = bot.client.commands.get('giveaway-settings').data.toJSON()
  assert.equal(settings.default_member_permissions, String(Flags.ManageGuild))
  assert.deepEqual(settings.contexts, [0])
  // Host roles must see /giveaway, so Discord can't hide it
  const giveaway = bot.client.commands.get('giveaway').data.toJSON()
  assert.equal(giveaway.default_member_permissions ?? null, null)
  assert.deepEqual(giveaway.contexts, [0])
})

test('indexes stop double entries and delete both 30 days after the end', { skip }, async () => {
  const indexesOf = async (model) =>
    Object.fromEntries((await model.collection.indexes()).map((index) => [index.name, index]))
  const giveaways = await indexesOf(Giveaway)
  assert.deepEqual(giveaways.guild_status.key, { guildId: 1, status: 1 })
  assert.equal(giveaways.giveaway_expiry.expireAfterSeconds, 0)
  const entries = await indexesOf(GiveawayEntry)
  assert.equal(entries.giveaway_member.unique, true)
  assert.equal(entries.entry_expiry.expireAfterSeconds, 0)
})

// Starting

test('a giveaway is posted with its prize, rules, host and end time', { skip }, async () => {
  const answer = await say('giveaway start', {
    prize: ' Steam key ',
    duration: '2d 6h',
    winners: 3,
    channel: PRIZES,
    description: 'Any game, @everyone!',
    'required-role': REQUIRED_ROLE,
    'min-account-days': 30,
    'min-server-days': 1,
  })
  const endsAt = NOW + 2 * DAY + 6 * HOUR
  assert.equal(answer, `Started **Steam key** in <#${PRIZES}>. It ends <t:${unix(endsAt)}:R>.`)
  const giveaway = await Giveaway.findOne()
  assert.deepEqual(
    [giveaway.status, giveaway.hostId, giveaway.endsAt.getTime(), giveaway.deleteAt.getTime()],
    ['active', ADMIN, endsAt, endsAt + 30 * DAY]
  )
  const post = bot.posts.get(giveaway.messageId)
  const [{ title, description }] = post.embeds
  assert.deepEqual(
    [post.channelId, title, description],
    [PRIZES, 'Steam key', 'Any game, @everyone!']
  )
  assert.deepEqual(fieldsOf(post), {
    Ends: `<t:${unix(endsAt)}:F> (<t:${unix(endsAt)}:R>)`,
    Host: `<@${ADMIN}>`,
    Winners: '3',
    Entries: '0',
    'Who can enter': [
      `Members with the <@&${REQUIRED_ROLE}> role`,
      'Accounts that are at least 30 days old',
      'Members who have been in this server for 1 day',
    ].join('\n'),
  })
  assert.deepEqual(buttonsOf(post), [[`giveaway:enter:${giveaway.id}`, false]])
  assert.deepEqual(post.allowed_mentions, { parse: [] })
})

test(
  'a giveaway has one winner, no rules and the current channel by default',
  { skip },
  async () => {
    const giveaway = await start({}, { channelId: PRIZES })
    const post = await postOf(giveaway)
    assert.equal(post.channelId, PRIZES)
    const { Winners: winners, 'Who can enter': rules } = fieldsOf(post)
    assert.deepEqual([winners, rules], ['1', undefined])
  }
)

test('durations run from 1 minute to 60 days', { skip }, async () => {
  const startFor = (duration) => say('giveaway start', { prize: 'Key', duration })
  for (const duration of ['59d 23h 61m', '61d', '0m', 'soon', '', '999999999999999999999w']) {
    assert.equal(await startFor(duration), BAD_DURATION, duration)
  }
  assert.equal(await Giveaway.countDocuments(), 0)
  for (const duration of ['1m', '60d']) assert.match(await startFor(duration), /^Started /)
})

test('an empty prize and @everyone as required role are refused', { skip }, async () => {
  const startWith = (values) => say('giveaway start', { prize: 'Key', duration: '1d', ...values })
  assert.equal(await startWith({ prize: '  ' }), 'Write what the prize is.')
  assert.equal(await startWith({ 'required-role': GUILD }), "The required role can't be @everyone.")
  assert.equal(await Giveaway.countDocuments(), 0)
})

test('the command has the same limits as the web panel', () => {
  const { options } = bot.client.commands.get('giveaway').data.toJSON().options[0]
  const limits = options
    .map((option) => [option.name, option.max_length ?? option.max_value, option.min_value])
    .filter(([, max]) => max)
  assert.deepEqual(limits, [
    ['prize', 100, undefined],
    ['winners', 20, 1],
    ['description', 2000, undefined],
    ['min-account-days', 3650, 0],
    ['min-server-days', 3650, 0],
  ])
})

test('an 11th giveaway is refused, also while others are starting', { skip }, async () => {
  for (let i = 0; i < 9; i++) await Giveaway.create(giveawayData({ status: 'active' }))
  for (const status of ['ended', 'cancelled', 'failed']) {
    await Giveaway.create(giveawayData({ status }))
  }
  await Giveaway.create(giveawayData({ guildId: '2000', status: 'active' }))
  const startOne = () => command('giveaway start', { prize: 'Key', duration: '1d' })
  await Promise.all([startOne(), startOne(), startOne()])
  const answers = bot.replies.map(({ content }) => content)
  assert.equal(answers.filter((content) => content.startsWith('Started')).length, 1)
  assert.equal(answers.filter((content) => content === LIMIT).length, 2)
  assert.equal(await Giveaway.countDocuments({ guildId: GUILD }), 13)
  assert.equal(bot.posts.size, 1)
})

test('a channel where the bot cannot post is refused, and nothing is kept', { skip }, async () => {
  const startIn = (channelId) =>
    say('giveaway start', { prize: 'Key', duration: '1d', channel: channelId })
  assert.equal(await startIn(LOCKED), cantPostIn(LOCKED))
  bot.refuse = (call) => call === `post /channels/${CHAT}/messages` && discordError(50013)
  assert.equal(await startIn(CHAT), cantPostIn(CHAT))
  // An end would come up to 60 days later, when the thread is archived and can't be edited
  assert.equal(
    await say('giveaway start', { prize: 'Key', duration: '1d' }, { channelId: THREAD }),
    'Giveaways need a text channel. Pick one with the `channel` option.'
  )
  assert.equal(await Giveaway.countDocuments(), 0)
  assert.equal(bot.posts.size, 0)
})

test('a start that Discord does not answer is tried again, and posted once', { skip }, async () => {
  const { post } = bot.client.rest
  let isLost = true
  bot.client.rest.post = async (route, options) => {
    const answer = await post(route, options)
    if (!isLost || route !== `/channels/${CHAT}/messages`) return answer
    isLost = false
    throw new Error('socket hang up')
  }
  assert.equal(
    await say('giveaway start', { prize: 'Key', duration: '1d' }),
    "Discord didn't answer. I keep trying to post this giveaway, so don't start it again."
  )
  bot.refuse = (call) => call.startsWith('post /channels') && new Error('Service Unavailable')
  await checkAt(NOW + 60 * 1000)
  assert.equal((await Giveaway.findOne()).status, 'starting')
  bot.refuse = noop
  await checkAt(NOW + 2 * 60 * 1000)
  const { status, messageId } = await Giveaway.findOne()
  assert.equal(status, 'active')
  assert.deepEqual([...bot.posts.keys()], [messageId])
})

test('only managers and host roles run giveaways', { skip }, async () => {
  const giveaway = await start()
  await updateGiveawayAsync(GUILD, { hostRoleIds: [HOST_ROLE] })
  const attempts = [
    ['giveaway start', { prize: 'Key', duration: '1d' }],
    ['giveaway end', { giveaway: giveaway.id }],
    ['giveaway cancel', { giveaway: giveaway.id }],
    ['giveaway reroll', { giveaway: giveaway.id }],
    ['giveaway list', {}],
  ]
  for (const [path, values] of attempts) {
    assert.equal(await say(path, values, { userId: USER }), NOT_A_HOST, path)
  }
  assert.equal((await load(giveaway)).status, 'active')
  for (const userId of [OWNER, ADMIN, HOST]) await start({}, { userId })

  const options = { userId: USER, focused: 'giveaway' }
  await command('giveaway end', { giveaway: '' }, options)
  assert.deepEqual(bot.suggestions, [], 'the prizes of hidden channels are not suggested')
  await changeHostRole('remove')
  assert.equal(await say('giveaway list', {}, { userId: HOST }), NOT_A_HOST)
})

test('the list shows running giveaways with links, soonest end first', { skip }, async () => {
  assert.equal(await say('giveaway list'), 'This server has no active giveaways.')
  await start({ prize: 'Later', duration: '2d', channel: PRIZES })
  await start({ prize: 'Sooner', duration: '1d' })
  await Giveaway.create(giveawayData({ status: 'ended', prize: 'Old' }))
  await Giveaway.create(giveawayData({ status: 'active', prize: 'Other', guildId: '2000' }))
  const { embed } = await command('giveaway list')
  const [first, second] = [...bot.posts.keys()]
  const link = (channelId, id) =>
    `[open post](https://discord.com/channels/1000/${channelId}/${id})`
  assert.equal(
    embed.description,
    [
      `**Sooner**: ${link(CHAT, second)}, ends <t:${unix(NOW + DAY)}:R>`,
      `**Later**: ${link(PRIZES, first)}, ends <t:${unix(NOW + 2 * DAY)}:R>`,
    ].join('\n')
  )
})

// Entering and leaving

test('a click enters once, and a second click offers to leave', { skip }, async () => {
  const giveaway = await start()
  assert.equal(await enter(giveaway), ENTERED)
  const [entry] = await GiveawayEntry.find()
  assert.deepEqual(entry.deleteAt, giveaway.deleteAt)
  const question = await click(`giveaway:enter:${giveaway.id}`)
  assert.equal(question.content, ASK_TO_LEAVE)
  const leave = `giveaway:leave:${giveaway.id}`
  assert.deepEqual(buttonsOf(question), [[leave, false]])
  assert.deepEqual(await entriesOf(giveaway), [USER])

  const left = await click(leave)
  assert.deepEqual([left.content, left.components], ['You left this giveaway.', []])
  assert.deepEqual(await entriesOf(giveaway), [])
  assert.equal((await click(leave)).content, "You're not in this giveaway.")
  assert.equal(await enter(giveaway), ENTERED)
})

test('a member who clicks fast counts once', { skip }, async () => {
  const giveaway = await start()
  await Promise.all(Array.from({ length: 6 }, () => enter(giveaway)))
  const answers = bot.replies.slice(1).map(({ content }) => content)
  assert.equal(answers.filter((content) => content === ENTERED).length, 1)
  assert.equal(answers.filter((content) => content === ASK_TO_LEAVE).length, 5)
  assert.deepEqual(await entriesOf(giveaway), [USER])
})

test('the entry count is public, and updated once every 10 seconds', { skip }, async () => {
  const giveaway = await start()
  const entries = async () => fieldsOf(await postOf(giveaway)).Entries
  let edits = 0
  bot.refuse = (call) => void (call.startsWith('patch /channels') && edits++)
  await enter(giveaway, USER)
  await enter(giveaway, FRIEND)
  await enter(giveaway, THIRD)
  assert.deepEqual([await entries(), edits], ['0', 0])
  await passTenSeconds()
  assert.deepEqual([await entries(), edits], ['3', 1])
  await click(`giveaway:leave:${giveaway.id}`, { userId: THIRD })
  await passTenSeconds()
  assert.deepEqual([await entries(), edits], ['2', 2])
  await enter(giveaway, USER)
  await passTenSeconds()
  assert.equal(edits, 2, 'a click that changes nothing needs no update')
})

test('a required role is needed to enter, but not to leave', { skip }, async () => {
  const giveaway = await start({ 'required-role': REQUIRED_ROLE })
  assert.equal(await enter(giveaway), `You need the <@&${REQUIRED_ROLE}> role to enter.`)
  bot.memberRoles.set(USER, [REQUIRED_ROLE])
  assert.equal(await enter(giveaway), ENTERED)
  bot.memberRoles.delete(USER)
  assert.equal(await enter(giveaway), ASK_TO_LEAVE)
})

test('new accounts and new members have to wait', { skip }, async () => {
  const giveaway = await start({ duration: '60d', 'min-account-days': 30, 'min-server-days': 7 })
  const accountFrom = (time) => String(SnowflakeUtil.generate({ timestamp: time }))
  const isoDate = (time) => new Date(time).toISOString()
  const enterAs = (createdAt, joinedAt) =>
    enter(giveaway, accountFrom(createdAt), { joinedAt: isoDate(joinedAt) })
  const tooYoung = 'Your account must be at least 30 days old to enter.'
  const tooNew = 'You must have been in this server for 7 days to enter.'
  assert.equal(await enterAs(NOW - 30 * DAY + 1000, NOW - 8 * DAY), tooYoung)
  assert.equal(await enterAs(NOW - 30 * DAY, NOW - 7 * DAY + 1000), tooNew)
  assert.equal(await GiveawayEntry.countDocuments(), 0)
  assert.equal(await enterAs(NOW - 30 * DAY, NOW - 7 * DAY), ENTERED)
})

test(
  'nobody enters or leaves after the end time, even before the bot ended it',
  { skip },
  async () => {
    const giveaway = await start()
    await enter(giveaway, USER)
    at(NOW + DAY)
    assert.equal(await enter(giveaway, FRIEND), ENDED)
    assert.equal((await click(`giveaway:leave:${giveaway.id}`)).content, ENDED)
    assert.deepEqual(await entriesOf(giveaway), [USER])
  }
)

test('buttons of giveaways that are gone say that it ended', { skip }, async () => {
  const other = await Giveaway.create(giveawayData({ guildId: '2000', status: 'active' }))
  for (const id of ['65f0000000000000000000a1', 'x', other.id]) {
    assert.equal(await enter({ id }), ENDED, id)
  }
  assert.equal(await GiveawayEntry.countDocuments(), 0)
})

test('clicks and commands say so while MongoDB is down', { skip }, async () => {
  const giveaway = await start()
  await whileMongoIsDown(async () => {
    assert.equal(await enter(giveaway), UNAVAILABLE)
    for (const [path, values] of [
      ['giveaway start', { prize: 'Key', duration: '1d' }],
      ['giveaway end', { giveaway: giveaway.id }],
      ['giveaway list', {}],
    ]) {
      assert.equal(await say(path, values), UNAVAILABLE, path)
    }
    await command('giveaway end', { giveaway: '' }, { focused: 'giveaway' })
    assert.deepEqual(bot.suggestions, [])
  })
})

test('a click while the giveaway is being ended leaves no entry', { skip }, async (t) => {
  const giveaway = await start()
  const { create } = GiveawayEntry
  t.mock.method(GiveawayEntry, 'create', async (...args) => {
    await say('giveaway end', { giveaway: giveaway.id })
    return create.apply(GiveawayEntry, args)
  })
  assert.equal(await enter(giveaway), ENDED)
  assert.equal(await GiveawayEntry.countDocuments(), 0)
})

test('a click that is stored after the end time leaves no entry', { skip }, async (t) => {
  const giveaway = await start()
  const { create } = GiveawayEntry
  t.mock.method(GiveawayEntry, 'create', async (...args) => {
    at(NOW + DAY + 1)
    return create.apply(GiveawayEntry, args)
  })
  assert.equal(await enter(giveaway), ENDED)
  assert.equal(await GiveawayEntry.countDocuments(), 0)
})

test('nobody enters while the winners of an early end are drawn', { skip }, async () => {
  const giveaway = await startWithEntries({ winners: 2 }, [USER])
  const endIt = () => say('giveaway end', { giveaway: giveaway.id })
  bot.refuse = (call) => call.startsWith('get /channels') && new Error('Service Unavailable')
  assert.equal(await endIt(), UNAVAILABLE)
  bot.refuse = noop
  assert.equal(await enter(giveaway, THIRD), ENTERED, 'an end that failed closes nothing')

  const shard = bot.client.ws.shards.get(0)
  const { send } = shard
  let answer
  shard.send = async (packet) => {
    shard.send = send
    answer = await enter(giveaway, FRIEND)
    send(packet)
  }
  await endIt()
  assert.equal(answer, ENDED)
  assert.deepEqual((await load(giveaway)).winnerIds.sort(), [USER, THIRD].sort())
  assert.deepEqual((await entriesOf(giveaway)).sort(), [USER, THIRD].sort())
})

test('a database error during a click is answered too', { skip }, async (t) => {
  const giveaway = await start()
  t.mock.method(GiveawayEntry, 'create', async () => {
    throw new Error('connection lost')
  })
  assert.equal(await enter(giveaway), UNAVAILABLE)
  assert.deepEqual(bot.errors, ['Error answering a giveaway button: connection lost'])
})
