const { after, before, beforeEach, mock, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')

const uri = process.env.TEST_MONGO_URI
const skip = uri ? false : 'set TEST_MONGO_URI to a throwaway MongoDB to run this'

const noop = () => {}
let warnings
let errors
require.cache[require.resolve('../logger')] = {
  loaded: true,
  exports: {
    debug: noop,
    info: noop,
    warn: (context, message) => warnings.push(message),
    error: (context, message) => errors.push(`${message}: ${context.error}`),
  },
}
process.env.MONGO_CONNECTION_STRING = uri
// Test files run at the same time, so each one needs its own database
process.env.MONGO_DATABASE_NAME = 'destroyerbot_birthday_test'

let backup = '{}'
const { existsSync, readFileSync, renameSync, writeFileSync } = fs
const isBackup = (path) => String(path).endsWith('guildSettings.json')
fs.existsSync = (path) => isBackup(path) || existsSync(path)
fs.readFileSync = (path, ...rest) => (isBackup(path) ? backup : readFileSync(path, ...rest))
fs.renameSync = (path, ...rest) => isBackup(path) || renameSync(path, ...rest)
fs.writeFileSync = (path, data, ...rest) => {
  if (isBackup(path)) backup = data
  else writeFileSync(path, data, ...rest)
}

const mongoose = require('mongoose')
const { connectToDatabase } = require('../utils/database')
const { getBirthdayAsync, updateBirthdayAsync } = require('../utils/guildSettings')
const { runMigration } = require('../utils/migrateToMongoDB')
const birthdays = require('../utils/birthday')
const { runDueJobs, scheduleJob } = require('../utils/scheduler')
const Birthday = require('../models/Birthday')
const GuildSettings = require('../models/GuildSettings')
const SavedMemberRoles = require('../models/SavedMemberRoles')
const ScheduledJob = require('../models/ScheduledJob')
const { Client, Partials, PermissionFlagsBits: Flags, RESTJSONErrorCodes } = require('discord.js')
const eventFiles = [
  'guildMemberAddAutorole',
  'guildMemberRemove',
  'guildAvailable',
  'guildCreate',
  'guildDelete',
].map((file) => require(`../events/${file}`))

const GUILD = '1000'
const BOT = '200'
const OWNER = '201'
const ADMIN = '202'
const USER = '300'
const FRIEND = '301'
const CHANNEL = '500'
const LOCKED = '501'
const BIRTHDAY_ROLE = '1'
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const DEFAULTS = {
  enabled: false,
  channelId: null,
  message: 'Happy birthday {users}!',
  hour: 9,
  timezone: 'America/New_York',
  roleId: null,
  showAge: true,
}

before(async () => {
  if (!skip) await connectToDatabase()
})
after(async () => {
  if (!skip) await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})

let client
let guild
let running
let posts
let sendErrors
let discordRoles
let inDiscord

const role = (id, position, extra = {}) => ({
  id,
  name: `role ${id}`,
  position,
  permissions: '0',
  managed: false,
  ...extra,
})
const memberData = (id, roles = [], extra = {}) => ({
  user: { id, username: `user${id}`, bot: id === BOT },
  roles,
  joined_at: '2026-01-01T00:00:00.000Z',
  pending: false,
  ...extra,
})
const guildData = () => ({
  id: GUILD,
  name: 'Test server',
  owner_id: OWNER,
  member_count: 5,
  shardId: 0,
  channels: [
    { id: CHANNEL, type: 0, name: 'birthdays', permission_overwrites: [] },
    {
      id: LOCKED,
      type: 0,
      name: 'locked',
      permission_overwrites: [{ id: GUILD, type: 0, allow: '0', deny: String(Flags.SendMessages) }],
    },
  ],
  roles: [
    role(GUILD, 0, { permissions: String(Flags.ViewChannel | Flags.SendMessages) }),
    role(BIRTHDAY_ROLE, 1),
    role('4', 4, { managed: true }),
    role('6', 6),
    role('10', 10, { permissions: String(Flags.ManageRoles) }),
    role('11', 11),
  ],
  members: [
    memberData(BOT, ['10']),
    memberData(OWNER),
    memberData(ADMIN, ['6']),
    memberData(USER),
    memberData(FRIEND),
  ],
})

let lastId = 9000
const nextId = () => String(++lastId)

function answerRequests() {
  const rolesFrom = (id) => discordRoles.get(id) ?? []
  const parts = (route) => route.split('/').slice(4)
  client.rest.get = async (route) => {
    const [id] = parts(route)
    if (!inDiscord.has(id)) {
      throw Object.assign(new Error('Unknown Member'), { code: RESTJSONErrorCodes.UnknownMember })
    }
    return memberData(id, rolesFrom(id), { pending: guild.members.cache.get(id)?.pending })
  }
  client.rest.put = async (route) => {
    const [id, , roleId] = parts(route)
    discordRoles.set(id, [...rolesFrom(id), roleId])
  }
  client.rest.delete = async (route) => {
    const [id, , roleId] = parts(route)
    discordRoles.set(
      id,
      rolesFrom(id).filter((held) => held !== roleId)
    )
  }
  client.rest.post = async (route, { body }) => {
    const channelId = route.split('/')[2]
    const error = sendErrors.shift()
    if (error) throw error
    posts.push({ channelId, ...body })
    return { id: nextId(), channel_id: channelId, author: { id: BOT }, content: body.content }
  }
  const send = ({ d }) =>
    setImmediate(() =>
      client.ws.handlePacket({
        t: 'GUILD_MEMBERS_CHUNK',
        d: {
          guild_id: GUILD,
          nonce: d.nonce,
          members: d.user_ids
            .filter((id) => inDiscord.has(id))
            .map((id) => memberData(id, rolesFrom(id))),
          not_found: d.user_ids.filter((id) => !inDiscord.has(id)),
          chunk_index: 0,
          chunk_count: 1,
        },
      })
    )
  client.ws.shards.set(0, { id: 0, send })
}

const at = (time) => mock.timers.setTime(Date.parse(time))

beforeEach(async () => {
  mock.timers.reset()
  // 8 AM in New York, an hour before the default post
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-06-15T12:00:00Z') })
  warnings = []
  errors = []
  backup = '{}'
  running = []
  posts = []
  sendErrors = []
  discordRoles = new Map()
  inDiscord = new Set([BOT, OWNER, ADMIN, USER, FRIEND])
  client = new Client({ intents: [], partials: [Partials.GuildMember] })
  client.user = { id: BOT }
  guild = client.guilds._add(guildData())
  answerRequests()
  for (const event of eventFiles) {
    client.on(event.name, (...args) => running.push(event.execute(...args)))
  }
  if (!skip) {
    await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany()))
  }
})

const storedBackup = () => JSON.parse(backup)[GUILD]?.birthday
async function settled() {
  while (running.length > 0) await Promise.all(running.splice(0))
}
const turnOn = (changes) =>
  updateBirthdayAsync(GUILD, { enabled: true, channelId: CHANNEL, ...changes })
const born = (userId, month, day, extra) =>
  Birthday.create({ guildId: GUILD, userId, month, day, ...extra })
/** What the bot does in its next minute */
async function check() {
  await birthdays.syncPosts(client)
  await runDueJobs(client)
}
async function checkAt(time) {
  at(time)
  await check()
}
const contents = () => posts.map(({ content }) => content)
const rolesOf = (userId = USER) => discordRoles.get(userId) ?? []
const postJobs = () => ScheduledJob.find({ type: 'birthday-post' }).lean()
const lastPost = async () => (await GuildSettings.findOne({ guildId: GUILD })).lastBirthdayPost
const leftAt = async (userId = USER) => (await Birthday.findOne({ guildId: GUILD, userId })).leftAt
async function leave(userId = USER) {
  inDiscord.delete(userId)
  const data = { guild_id: GUILD, user: { id: userId } }
  client.actions.GuildMemberRemove.handle(data, { status: 0 })
  await settled()
}
async function join(userId = USER) {
  inDiscord.add(userId)
  client.emit('guildMemberAdd', guild.members._add(memberData(userId)))
  await settled()
}

test('birthdays are off by default, with the default settings', { skip }, async () => {
  assert.deepEqual(await getBirthdayAsync(GUILD), DEFAULTS)
  await GuildSettings.create({ guildId: GUILD })
  assert.deepEqual(await getBirthdayAsync(GUILD), DEFAULTS)
})

test('settings are stored one by one, next to the leveling backup', { skip }, async () => {
  backup = JSON.stringify({ [GUILD]: { leveling: { xpMin: 3 } } })
  await updateBirthdayAsync(GUILD, { channelId: '5' })
  await updateBirthdayAsync(GUILD, { enabled: true })
  const expected = { ...DEFAULTS, channelId: '5', enabled: true }
  assert.deepEqual(await getBirthdayAsync(GUILD), expected)
  assert.deepEqual(storedBackup(), expected)
  assert.deepEqual(JSON.parse(backup)[GUILD].leveling, { xpMin: 3 })
})

test('a change made in the web panel is read at once and backed up', { skip }, async () => {
  await updateBirthdayAsync(GUILD, { hour: 8 })
  await GuildSettings.collection.updateOne({ guildId: GUILD }, { $set: { 'birthday.hour': 20 } })
  assert.equal((await getBirthdayAsync(GUILD)).hour, 20)
  assert.equal(storedBackup().hour, 20)
})

test(
  'a setting outside the limits is refused and does not reach the backup',
  { skip },
  async () => {
    await updateBirthdayAsync(GUILD, { hour: 8 })
    for (const changes of [{ hour: 24 }, { hour: -1 }, { message: 'x'.repeat(1001) }]) {
      await assert.rejects(updateBirthdayAsync(GUILD, changes), { name: 'ValidationError' })
    }
    assert.deepEqual(storedBackup(), { ...DEFAULTS, hour: 8 })
  }
)

test('birthday settings survive the migration from JSON', { skip }, async () => {
  const birthday = { ...DEFAULTS, enabled: true, channelId: '5', roleId: '1' }
  backup = JSON.stringify({ [GUILD]: { birthday } })
  await runMigration()
  assert.deepEqual(await getBirthdayAsync(GUILD), birthday)
})

test('birthdays are unique per member and expire 30 days after leaving', { skip }, async () => {
  await Birthday.init()
  const indexes = await Birthday.collection.indexes()
  const byName = Object.fromEntries(indexes.map((index) => [index.name, index]))
  assert.equal(byName.guild_member.unique, true)
  assert.deepEqual(byName.guild_date.key, { guildId: 1, month: 1, day: 1 })
  assert.deepEqual(byName.left_expiry.key, { leftAt: 1 })
  assert.equal(byName.left_expiry.expireAfterSeconds, 30 * 24 * 60 * 60)
})

test('birthdays on the same day share one post that pings only them', { skip }, async () => {
  await turnOn()
  await born(USER, 6, 15)
  await born(FRIEND, 6, 15, { hidden: true })
  await born(ADMIN, 6, 16)
  await check()
  assert.deepEqual(posts, [])
  await checkAt('2027-06-15T13:00:00Z')
  await checkAt('2027-06-15T13:01:00Z')
  assert.equal(posts.length, 1)
  const [{ channelId, content, allowed_mentions }] = posts
  assert.equal(channelId, CHANNEL)
  assert.equal(content, `Happy birthday <@${USER}> and <@${FRIEND}>!`)
  assert.deepEqual(allowed_mentions.users, [USER, FRIEND])
  assert.equal(allowed_mentions.parse, undefined)
  await checkAt('2027-06-16T13:00:00Z')
  assert.deepEqual(contents().slice(1), [`Happy birthday <@${ADMIN}>!`])
})

test('nothing is posted while birthdays are off or nobody has one', { skip }, async () => {
  await born(USER, 6, 15)
  await turnOn({ enabled: false })
  await checkAt('2027-06-15T13:00:00Z')
  await turnOn()
  await Birthday.deleteMany()
  await checkAt('2027-06-15T13:01:00Z')
  assert.deepEqual([posts, warnings, errors], [[], [], []])
})

test('the post follows daylight saving', { skip }, async () => {
  await turnOn()
  await born(USER, 3, 13)
  await born(FRIEND, 3, 14)
  await checkAt('2027-03-13T13:59:00Z')
  assert.equal(posts.length, 0)
  await checkAt('2027-03-13T14:00:00Z')
  assert.equal(posts.length, 1)
  await checkAt('2027-03-14T12:59:00Z')
  assert.equal(posts.length, 1)
  await checkAt('2027-03-14T13:00:00Z')
  assert.equal(posts.length, 2)
})

test('February 29 is posted on February 28 in other years', { skip }, async () => {
  await turnOn()
  await born(USER, 2, 29)
  await checkAt('2027-02-28T15:00:00Z')
  await checkAt('2027-03-01T15:00:00Z')
  await checkAt('2028-02-28T15:00:00Z')
  assert.equal(posts.length, 1)
  await checkAt('2028-02-29T15:00:00Z')
  assert.equal(posts.length, 2)
})

test(
  'turning birthdays on late posts at once, and off and on posts nothing',
  { skip },
  async () => {
    await born(USER, 6, 15)
    at('2027-06-15T20:00:00Z')
    await turnOn()
    await check()
    assert.equal(posts.length, 1)
    await turnOn({ enabled: false })
    await check()
    await turnOn()
    await check()
    assert.equal(posts.length, 1)
  }
)

test('moving the time moves the next post, but never repeats a day', { skip }, async () => {
  await turnOn()
  await born(USER, 6, 15)
  await born(FRIEND, 6, 16)
  await check()
  await updateBirthdayAsync(GUILD, { hour: 11 })
  // The job of 9 AM is due before the bot moved it
  at('2027-06-15T13:00:00Z')
  await runDueJobs(client)
  assert.equal(posts.length, 0)
  await check()
  assert.equal((await postJobs())[0].runAt.toISOString(), '2027-06-15T15:00:00.000Z')
  await checkAt('2027-06-15T15:00:00Z')
  assert.equal(posts.length, 1)

  await updateBirthdayAsync(GUILD, { hour: 20 })
  await checkAt('2027-06-16T00:00:00Z')
  assert.equal(posts.length, 1)
  // It is still June 15 in Honolulu, and already June 16 in Tokyo
  await updateBirthdayAsync(GUILD, { hour: 0, timezone: 'Pacific/Honolulu' })
  await check()
  assert.equal(posts.length, 1)
  await updateBirthdayAsync(GUILD, { timezone: 'Asia/Tokyo' })
  await check()
  assert.equal(posts.length, 2)
  await updateBirthdayAsync(GUILD, { timezone: 'America/New_York' })
  await checkAt('2027-06-16T13:00:00Z')
  assert.equal(posts.length, 2)
  assert.equal((await postJobs()).length, 1)
})

test(
  'after downtime the post is late on the same day, and skipped on the next',
  { skip },
  async () => {
    await turnOn()
    await born(USER, 6, 15)
    await born(FRIEND, 6, 16)
    await check()
    at('2027-06-16T03:59:00Z')
    await runDueJobs(client)
    assert.equal(posts.length, 1)
    await check()
    // Down for all of June 16
    at('2027-06-17T04:00:00Z')
    await runDueJobs(client)
    await check()
    assert.equal(posts.length, 1)
    assert.equal((await postJobs())[0].data.date, '2027-06-17')
  }
)

test('two jobs for the same day post once', { skip }, async () => {
  await turnOn()
  await born(USER, 6, 15)
  at('2027-06-15T13:00:00Z')
  const job = {
    type: 'birthday-post',
    guildId: GUILD,
    runAt: new Date(),
    data: { date: '2027-06-15' },
  }
  await Promise.all(Array.from({ length: 10 }, () => scheduleJob(job)))
  await Promise.all(Array.from({ length: 10 }, () => runDueJobs(client)))
  assert.equal(posts.length, 1)
})

test(
  'a failed send is retried with the same nonce, and given up after 3 retries',
  { skip },
  async () => {
    await turnOn({ roleId: BIRTHDAY_ROLE })
    await born(USER, 6, 15)
    await born(FRIEND, 6, 16)
    sendErrors = [new Error('Discord is down')]
    await checkAt('2027-06-15T13:00:00Z')
    assert.deepEqual([posts.length, await lastPost(), rolesOf()], [0, null, []])
    await checkAt('2027-06-15T13:01:00Z')
    assert.deepEqual([posts.length, await lastPost()], [1, '2027-06-15'])
    assert.deepEqual([posts[0].nonce, posts[0].enforce_nonce], [`${GUILD}06-15`, true])

    sendErrors = Array.from({ length: 4 }, () => new Error('Discord is down'))
    for (let minute = 10; minute < 20; minute++) await checkAt(`2027-06-16T13:${minute}:00Z`)
    assert.equal(posts.length, 1)
    assert.equal(sendErrors.length, 0)
    assert.equal(errors.length, 1)
    assert.deepEqual((await postJobs()).map(({ data }) => data.date).sort(), [
      '2027-06-16',
      '2027-06-17',
    ])
    // The failed job is cleaned up with the next plan
    await checkAt('2027-06-17T13:00:00Z')
    await check()
    assert.deepEqual(
      (await postJobs()).map(({ data }) => data.date),
      ['2027-06-18']
    )
  }
)

test('a crash after claiming the day posts nothing more that day', { skip }, async () => {
  await turnOn()
  await born(USER, 6, 15)
  await check()
  await GuildSettings.updateOne({ guildId: GUILD }, { lastBirthdayPost: '2027-06-15' })
  await ScheduledJob.updateMany({}, { status: 'running', attempts: 1 })
  await checkAt('2027-06-15T13:05:00Z')
  await check()
  assert.equal(posts.length, 0)
  assert.equal((await postJobs())[0].data.date, '2027-06-16')
})

test('ages are shown only if the member and the server allow it', () => {
  const settings = { ...DEFAULTS, message: '{users} in {guild}' }
  const birthday = { userId: USER, month: 6, day: 15, year: 2000, showAge: true }
  const post = (changes, extra) =>
    birthdays.buildPost(
      guild,
      { ...settings, ...changes },
      [{ ...birthday, ...extra }],
      '2027-06-15'
    ).content
  assert.equal(post(), `<@${USER}> (27) in Test server`)
  for (const hidden of [
    post({ showAge: false }),
    post({}, { showAge: false }),
    post({}, { year: null }),
  ]) {
    assert.equal(hidden, `<@${USER}> in Test server`)
  }
})

test('a post lists as many names as fit, and pings only those', () => {
  const many = (length) =>
    Array.from({ length }, (_, i) => ({ userId: String(10n ** 18n + BigInt(i)), showAge: false }))
  const build = (count, message = DEFAULTS.message) =>
    birthdays.buildPost(guild, { ...DEFAULTS, message }, many(count), '2027-06-15')

  assert.match(build(3).content, /^Happy birthday <@\d+>, <@\d+> and <@\d+>!$/)
  assert.equal(build(1, 'Party time').content, 'Party time\n<@1000000000000000000>')
  for (const [count, message] of [
    [150, DEFAULTS.message],
    [150, `${'x'.repeat(990)} {users}`],
    [1, '{users}'.repeat(142)],
  ]) {
    const { content, allowedMentions } = build(count, message)
    assert.ok(content.length <= 2000)
    assert.ok(allowedMentions.users.length <= 100)
    if (count > 1) {
      const shown = content.match(/<@\d+>/g)
      assert.equal(shown.length, allowedMentions.users.length)
      assert.ok(content.includes(` and ${count - shown.length} more`))
    }
  }
})

test(
  'a deleted or locked channel is skipped with a warning, and the role is given',
  { skip },
  async () => {
    await born(USER, 6, 15)
    await born(FRIEND, 6, 16)
    await turnOn({ channelId: LOCKED, roleId: BIRTHDAY_ROLE })
    await checkAt('2027-06-15T13:00:00Z')
    assert.deepEqual(rolesOf(USER), [BIRTHDAY_ROLE])
    await turnOn({ channelId: '999' })
    await checkAt('2027-06-16T13:00:00Z')
    assert.deepEqual(posts, [])
    assert.deepEqual(rolesOf(FRIEND), [BIRTHDAY_ROLE])
    assert.deepEqual(warnings, [
      "Birthday post skipped: the channel doesn't let me post",
      'Birthday post skipped: the channel was deleted',
    ])
  }
)

test(
  'the birthday role is removed after 24 hours, even if the setting changed',
  { skip },
  async () => {
    await turnOn({ roleId: BIRTHDAY_ROLE })
    await born(USER, 6, 15)
    await checkAt('2027-06-15T13:00:00Z')
    assert.deepEqual(rolesOf(), [BIRTHDAY_ROLE])
    await updateBirthdayAsync(GUILD, { roleId: null, enabled: false })
    await checkAt('2027-06-16T12:59:00Z')
    assert.deepEqual(rolesOf(), [BIRTHDAY_ROLE])
    await checkAt('2027-06-16T13:00:00Z')
    assert.deepEqual(rolesOf(), [])
  }
)

test('a member who already had the role keeps it', { skip }, async () => {
  await turnOn({ roleId: BIRTHDAY_ROLE })
  await born(USER, 6, 15)
  discordRoles.set(USER, [BIRTHDAY_ROLE])
  await checkAt('2027-06-15T13:00:00Z')
  await checkAt('2027-06-17T13:00:00Z')
  assert.deepEqual(rolesOf(), [BIRTHDAY_ROLE])
})

test(
  'a role that can not be given is skipped, and leaves no removal behind',
  { skip },
  async (t) => {
    for (const [userId, day, roleId] of [
      [USER, 15, '11'],
      [FRIEND, 16, '4'],
      [ADMIN, 17, '999'],
      [OWNER, 18, BIRTHDAY_ROLE],
    ]) {
      await born(userId, 6, day)
      await turnOn({ roleId })
      if (roleId === BIRTHDAY_ROLE) {
        t.mock.method(client.rest, 'put', async () => {
          throw new Error('Missing Permissions')
        })
      }
      await checkAt(`2027-06-${day}T13:00:00Z`)
    }
    assert.equal(posts.length, 4)
    assert.deepEqual(warnings, [
      'Birthday role skipped: it is not below my role',
      'Birthday role skipped: it is managed by an integration',
      'Birthday role skipped: it was deleted',
      'Birthday role failed',
    ])
    assert.equal(await ScheduledJob.countDocuments({ type: 'birthday-role-removal' }), 0)
  }
)

test('a role that autorole saved for a member who left is not given back', { skip }, async () => {
  await turnOn({ roleId: BIRTHDAY_ROLE })
  await born(USER, 6, 15)
  await checkAt('2027-06-15T13:00:00Z')
  await leave()
  await SavedMemberRoles.create({ guildId: GUILD, userId: USER, roleIds: [BIRTHDAY_ROLE, '6'] })
  await checkAt('2027-06-16T13:00:00Z')
  assert.deepEqual([...(await SavedMemberRoles.findOne()).roleIds], ['6'])
  assert.deepEqual(errors, [])
})

test('members who left are not celebrated, and return with their birthday', { skip }, async () => {
  await turnOn()
  await born(USER, 6, 15)
  await leave()
  const left = await leftAt()
  assert.equal(left.toISOString(), '2027-06-15T12:00:00.000Z')
  assert.equal(await birthdays.findBirthday({ guildId: GUILD, userId: USER }), null)
  assert.deepEqual(await birthdays.getUpcoming(GUILD, '2027-06-15'), [])
  await checkAt('2027-06-15T13:00:00Z')
  assert.equal(posts.length, 0)
  await birthdays.catchUp(client)
  assert.deepEqual(await leftAt(), left, 'the 30 days do not start again')
  await join()
  assert.equal(await leftAt(), null)
})

test('leaving and joining while offline is noticed at startup', { skip }, async () => {
  await turnOn()
  await born(USER, 6, 15)
  await born(FRIEND, 6, 15, { leftAt: new Date() })
  await Birthday.create({ guildId: '2000', userId: USER, month: 6, day: 15 })
  inDiscord.delete(USER)
  guild.members.cache.delete(USER)
  await checkAt('2027-06-15T13:00:00Z')
  assert.deepEqual(contents(), [`Happy birthday <@${FRIEND}>!`])
  await birthdays.catchUp(client)
  assert.ok(await leftAt(USER))
  assert.equal(await leftAt(FRIEND), null)
  assert.ok((await Birthday.findOne({ guildId: '2000' })).leftAt)
})

test('a removed bot stops its jobs, and keeps the birthdays if it returns', { skip }, async () => {
  await turnOn({ roleId: BIRTHDAY_ROLE })
  await born(USER, 6, 15)
  await born(FRIEND, 6, 20)
  await checkAt('2027-06-15T13:00:00Z')
  await check()
  client.guilds.cache.delete(GUILD)
  client.emit('guildDelete', guild)
  await settled()
  await check()
  assert.equal(await ScheduledJob.countDocuments({ type: /^birthday/ }), 0)
  assert.ok(await leftAt(FRIEND))

  inDiscord.delete(FRIEND)
  guild = client.guilds._add({ ...guildData(), members: [memberData(BOT, ['10'])] })
  client.emit('guildCreate', guild)
  await settled()
  assert.equal(await leftAt(USER), null)
  assert.ok(await leftAt(FRIEND))
})

test('the upcoming list starts today, wraps around and has 10 entries', { skip }, async () => {
  const dates = [
    [6, 14],
    [6, 15],
    [12, 31],
    [1, 1],
    [2, 29],
    [7, 1],
    [6, 20],
    [8, 1],
    [9, 1],
    [10, 1],
    [11, 1],
    [3, 1],
  ]
  for (const [i, [month, day]] of dates.entries()) await born(String(400 + i), month, day)
  await born('450', 6, 15, { hidden: true })
  const upcoming = await birthdays.getUpcoming(GUILD, '2027-06-15')
  assert.deepEqual(
    upcoming.map(({ month, day }) => `${month}-${day}`),
    ['6-15', '6-20', '7-1', '8-1', '9-1', '10-1', '11-1', '12-31', '1-1', '2-29']
  )
})
