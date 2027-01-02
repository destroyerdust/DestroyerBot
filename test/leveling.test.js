const { after, before, beforeEach, test } = require('node:test')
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
process.env.MONGO_DATABASE_NAME = 'destroyerbot_leveling_test'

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
const {
  getLevelingAsync,
  updateAutoroleAsync,
  updateLevelingAsync,
} = require('../utils/guildSettings')
const { runMigration } = require('../utils/migrateToMongoDB')
const { runInOrder } = require('../utils/runInOrder')
const { runDueJobs, scheduleJob } = require('../utils/scheduler')
const { startCatchingUp } = require('../utils/catchUp')
const { catchUp, getLevelProgress } = require('../utils/leveling')
const GuildSettings = require('../models/GuildSettings')
const MemberLevel = require('../models/MemberLevel')
const SavedMemberRoles = require('../models/SavedMemberRoles')
const ScheduledJob = require('../models/ScheduledJob')
const {
  ApplicationCommandOptionType: OptionType,
  Client,
  Collection,
  embedLength,
  InteractionResponseType,
  Message,
  MessageType,
  Partials,
  PermissionFlagsBits: Flags,
  RESTJSONErrorCodes,
} = require('discord.js')
const commands = ['utility/rank', 'utility/leaderboard', 'admin/leveling', 'admin/xp'].map((file) =>
  require(`../commands/${file}`)
)
const eventFiles = [
  'guildMemberAdd',
  'guildMemberAddAutorole',
  'guildMemberUpdate',
  'guildMemberRemove',
  'guildAvailable',
  'guildCreate',
  'guildDelete',
  'interactionCreate',
  'messageCreate',
  'messageCreateLeveling',
].map((file) => require(`../events/${file}`))

const BOT = '200'
const OWNER = '201'
const ADMIN = '202'
const USER = '300'
const CHAT = '500'
const LEVELS = '501'
const THREAD = '502'
const REPLY = '8000'
const DEFAULTS = {
  enabled: false,
  xpMin: 15,
  xpMax: 25,
  cooldownSeconds: 60,
  announceMode: 'current',
  announceChannelId: null,
  message: '{user} reached level {level}!',
  excludedChannelIds: [],
  excludedRoleIds: [],
  rewards: [],
  rewardMode: 'keepAll',
  maxLevel: 500,
}

before(async () => {
  if (!skip) await connectToDatabase()
})
after(async () => {
  if (!skip) await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})

let GUILD = '1000'
let client
let guild
let running
let posts
let discordRoles
let memberUpdatesArrive
let inDiscord
let replies
let chunkRequests
let acknowledgements
let deferredFlags

const role = (id, position, extra = {}) => ({
  id,
  name: `role ${id}`,
  position,
  permissions: '0',
  managed: false,
  ...extra,
})
const memberData = (id, roles = [], extra = {}) => ({
  user: { id, username: extra.username ?? `user${id}`, bot: extra.bot ?? false },
  roles,
  joined_at: extra.joinedAt ?? '2026-01-01T00:00:00.000Z',
  pending: extra.pending ?? false,
})
const guildData = (id) => ({
  id,
  name: 'Test server',
  owner_id: OWNER,
  member_count: 4,
  shardId: 0,
  channels: [
    { id: CHAT, type: 0, name: 'chat', permission_overwrites: [] },
    { id: LEVELS, type: 0, name: 'levels', permission_overwrites: [] },
  ],
  threads: [{ id: THREAD, type: 11, name: 'thread', parent_id: CHAT, thread_metadata: {} }],
  roles: [
    role(id, 0, {
      permissions: String(Flags.ViewChannel | Flags.SendMessages | Flags.SendMessagesInThreads),
    }),
    role('1', 1),
    role('2', 2),
    role('3', 3),
    role('4', 4, { managed: true }),
    role('6', 6),
    role('10', 10, { permissions: String(Flags.ManageRoles) }),
    role('11', 11),
  ],
  members: [
    memberData(BOT, ['10'], { bot: true }),
    memberData(OWNER),
    memberData(ADMIN, ['6']),
    memberData(USER),
  ],
})

function answerRequests() {
  const change = (userId, roles) => {
    discordRoles.set(userId, roles)
    if (memberUpdatesArrive) guild.members.cache.get(userId)?._patch({ roles })
    return { roles }
  }
  const has = (userId) =>
    discordRoles.get(userId) ?? [...(guild.members.cache.get(userId)?._roles ?? [])]
  const parts = (route) => route.split('/').slice(4)
  client.rest.get = async (route) => {
    const [userId] = parts(route)
    const known = guild.members.cache.get(userId)
    if (!known && !inDiscord.has(userId)) {
      throw Object.assign(new Error('Unknown Member'), { code: RESTJSONErrorCodes.UnknownMember })
    }
    const { username, bot } = known?.user ?? {}
    const { pending, joinedAt } = known ?? {}
    return memberData(userId, has(userId), { username, bot, pending, joinedAt })
  }
  client.rest.put = async (route) => {
    const [userId, , roleId] = parts(route)
    change(userId, [...new Set([...has(userId), roleId])])
  }
  client.rest.delete = async (route) => {
    if (route.startsWith('/webhooks')) return
    const [userId, , roleId] = parts(route)
    change(
      userId,
      has(userId).filter((id) => id !== roleId)
    )
  }
  client.rest.patch = async (route, { body }) => {
    if (route.startsWith('/webhooks')) return saveReply({ ...body, flags: deferredFlags })
    return change(
      parts(route)[0],
      body.roles.filter((id) => id !== GUILD)
    )
  }
  const send = ({ d }) => {
    chunkRequests.push(d.user_ids.length)
    setImmediate(() =>
      client.ws.handlePacket({
        t: 'GUILD_MEMBERS_CHUNK',
        d: {
          guild_id: d.guild_id,
          nonce: d.nonce,
          members: d.user_ids
            .filter((id) => inDiscord.has(id))
            .map((id) => {
              const { pending, joinedAt } = guild.members.cache.get(id) ?? {}
              return memberData(id, has(id), { pending, joinedAt })
            }),
          not_found: d.user_ids.filter((id) => !inDiscord.has(id)),
          chunk_index: 0,
          chunk_count: 1,
        },
      })
    )
  }
  client.ws.shards.set(0, { id: 0, send })
  const saveReply = ({ content, embeds, flags, components }) => {
    replies.push({ content, embed: embeds?.[0], isPrivate: flags === 64, components })
    return { id: REPLY, channel_id: CHAT, author: { id: BOT } }
  }
  client.rest.post = async (route, { body }) => {
    if (route.startsWith('/webhooks')) return saveReply(body)
    if (route.startsWith('/interactions')) {
      acknowledgements.push(body.type)
      if (body.type === InteractionResponseType.DeferredMessageUpdate) return
      if (body.type === InteractionResponseType.DeferredChannelMessageWithSource) {
        deferredFlags = body.data?.flags
        return
      }
      return { interaction: {}, resource: { type: body.type, message: saveReply(body.data) } }
    }
    const channelId = route.split('/')[2]
    posts.push({ channelId, content: body.content, allowed_mentions: body.allowed_mentions })
    return { id: nextId(), channel_id: channelId, author: { id: BOT }, content: body.content }
  }
}

let lastId = 9000
const nextId = () => String(++lastId)

beforeEach(async () => {
  GUILD = String(Number(GUILD) + 1)
  warnings = []
  errors = []
  backup = '{}'
  running = []
  posts = []
  discordRoles = new Map()
  memberUpdatesArrive = true
  replies = []
  inDiscord = new Set([BOT, OWNER, ADMIN, USER])
  chunkRequests = []
  acknowledgements = []
  client = new Client({ intents: [], partials: [Partials.GuildMember] })
  client.user = { id: BOT }
  client.commands = new Collection(commands.map((command) => [command.data.name, command]))
  guild = client.guilds._add(guildData(GUILD))
  answerRequests()
  for (const event of eventFiles) {
    client.on(event.name, (...args) => running.push(event.execute(...args)))
  }
  if (!skip) {
    await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany()))
  }
})

async function settled() {
  while (running.length > 0) await Promise.all(running.splice(0))
}
function receive({ userId = USER, channelId = CHAT, ...extra } = {}) {
  const member = guild.members.cache.get(userId)
  client.actions.MessageCreate.handle({
    id: nextId(),
    type: MessageType.Default,
    channel_id: channelId,
    guild_id: GUILD,
    content: 'hello',
    author: { id: userId, username: member?.user.username ?? 'someone', bot: member?.user.bot },
    member: { roles: [...(member?._roles ?? [])], joined_at: member?.joinedAt.toISOString() },
    ...extra,
  })
}
async function say(message) {
  receive(message)
  await settled()
}
const turnOn = (changes) => updateLevelingAsync(GUILD, { enabled: true, ...changes })
const earn = (xp, changes) => turnOn({ xpMin: xp, xpMax: xp, cooldownSeconds: 0, ...changes })
const stored = (userId = USER) => MemberLevel.findOne({ guildId: GUILD, userId })
const xpOf = async (userId) => (await stored(userId))?.xp ?? null
const giveXp = (xp, userId = USER, extra = {}) =>
  MemberLevel.create({ guildId: GUILD, userId, xp, ...extra })
const rolesOf = (userId = USER) => (discordRoles.get(userId) ?? []).toSorted()
const giveRoles = (roles, userId = USER) => {
  discordRoles.set(userId, roles)
  guild.members.cache.get(userId)._patch({ roles })
}
async function finishOnly(startEvent) {
  const stillRunning = running.splice(0)
  startEvent()
  await settled()
  running.push(...stillRunning)
}
const leave = (userId = USER) =>
  finishOnly(() =>
    client.actions.GuildMemberRemove.handle(
      { guild_id: GUILD, user: { id: userId } },
      { status: 0 }
    )
  )
async function join(extra) {
  discordRoles.delete(USER)
  const joinedAt = new Date().toISOString()
  const member = guild.members._add(memberData(USER, [], { joinedAt, ...extra }))
  await finishOnly(() => client.emit('guildMemberAdd', member))
}
function holdCalls(t, object, method) {
  const original = object[method]
  let release
  const mayFinish = new Promise((resolve) => (release = resolve))
  let mocked
  const started = new Promise((resolve) => {
    mocked = t.mock.method(object, method, async (...args) => {
      resolve()
      await mayFinish
      return original.apply(object, args)
    })
  })
  return { started, release, letNewCallsPass: () => mocked.mock.restore() }
}
async function acceptRules() {
  const joinedAt = guild.members.cache.get(USER)?.joinedAt
  client.actions.GuildMemberUpdate.handle(
    { guild_id: GUILD, ...memberData(USER, rolesOf(), { joinedAt }) },
    { status: 0 }
  )
  await settled()
}
const waitForOverlap = () => new Promise((resolve) => setTimeout(resolve, 100))
/** The next task in this queue starts once the catch-up is done */
const caughtUp = () => runInOrder('catch-up', () => {})
const interactionData = (userId) => ({
  id: nextId(),
  application_id: BOT,
  token: 'token',
  guild_id: GUILD,
  channel: { id: CHAT, type: 0 },
  member: { ...memberData(userId, guild.members.cache.get(userId)._roles), permissions: '0' },
  entitlements: [],
  authorizing_integration_owners: {},
})
function startCommand(path, values = {}, userId = ADMIN) {
  const [name, subcommand] = path.slice(1).split(' ')
  const definition = client.commands.get(name).data.toJSON()
  const { options } = subcommand
    ? definition.options.find((option) => option.name === subcommand)
    : definition
  const resolved = { users: {}, members: {}, roles: {}, channels: {} }
  const given = Object.entries(values).map(([key, value]) => {
    const { type } = options.find((option) => option.name === key)
    if (type === OptionType.User) {
      const member = guild.members.cache.get(value)
      const { user } = memberData(value, [], { bot: member?.user.bot })
      resolved.users[value] = user
      const { pending, joinedAt } = member ?? {}
      const { user: _, ...rest } = memberData(value, member?._roles, { pending, joinedAt })
      if (member) resolved.members[value] = rest
    }
    if (type === OptionType.Role) {
      const { name, rawPosition, managed } = guild.roles.cache.get(value)
      resolved.roles[value] = { id: value, name, position: rawPosition, managed }
    }
    if (type === OptionType.Channel) resolved.channels[value] = { id: value, type: 0 }
    return { name: key, type, value }
  })
  client.actions.InteractionCreate.handle({
    ...interactionData(userId),
    type: 2,
    data: {
      id: '1',
      name,
      type: 1,
      options: subcommand ? [{ name: subcommand, type: 1, options: given }] : given,
      resolved,
    },
  })
}
async function command(...args) {
  startCommand(...args)
  await settled()
  return replies.at(-1)
}
async function assertPrivate(expected, ...args) {
  const { content, isPrivate } = await command(...args)
  assert.deepEqual({ content, isPrivate }, { content: expected, isPrivate: true })
}
const inGuild = async (userId) => (await stored(userId)).inGuild
const levelUps = () => posts.map(({ channelId, content }) => [channelId, content])
async function whileMongoIsDown(run) {
  Object.defineProperty(mongoose.connection, 'readyState', { get: () => 0, configurable: true })
  try {
    return await run()
  } finally {
    delete mongoose.connection.readyState
  }
}

const changeInPanel = (changes) =>
  GuildSettings.collection.updateOne(
    { guildId: GUILD },
    {
      $set: Object.fromEntries(
        Object.entries(changes).map(([key, value]) => [`leveling.${key}`, value])
      ),
    },
    { upsert: true }
  )
const storedBackup = () => JSON.parse(backup)[GUILD]?.leveling

test('leveling is off by default, with the default settings', { skip }, async () => {
  assert.deepEqual(await getLevelingAsync(GUILD), DEFAULTS)
  await GuildSettings.create({ guildId: GUILD })
  assert.deepEqual(await getLevelingAsync(GUILD), DEFAULTS)
})

test('settings are stored one by one, in MongoDB and the JSON backup', { skip }, async () => {
  await GuildSettings.create({ guildId: GUILD, disabledCommands: ['roll'] })
  await updateLevelingAsync(GUILD, { rewards: [{ level: 5, roleId: '1' }] })
  await updateLevelingAsync(GUILD, { enabled: true })
  const expected = { ...DEFAULTS, enabled: true, rewards: [{ level: 5, roleId: '1' }] }
  assert.deepEqual(await getLevelingAsync(GUILD), expected)
  assert.deepEqual(storedBackup(), expected)
  const stored = await GuildSettings.findOne({ guildId: GUILD })
  assert.deepEqual([...stored.disabledCommands], ['roll'])
})

test('a change made in the web panel is read at once and backed up', { skip }, async () => {
  await updateLevelingAsync(GUILD, { enabled: true })
  await changeInPanel({ enabled: false, xpMax: 30 })
  const expected = { ...DEFAULTS, xpMax: 30 }
  assert.deepEqual(await getLevelingAsync(GUILD), expected)
  assert.deepEqual(storedBackup(), expected)
})

test('a failed change is reported and does not reach the backup', { skip }, async () => {
  await updateLevelingAsync(GUILD, { xpMax: 30 })
  for (const changes of [
    { xpMax: 1001 },
    { xpMin: 0 },
    { cooldownSeconds: 3601 },
    { announceMode: 'dm' },
    { message: 'x'.repeat(2001) },
    { rewards: [{ level: 501, roleId: '1' }] },
    { rewardMode: 'none' },
    { maxLevel: 0 },
    { maxLevel: 839 },
  ]) {
    await assert.rejects(updateLevelingAsync(GUILD, changes), { name: 'ValidationError' })
  }
  assert.deepEqual(storedBackup(), { ...DEFAULTS, xpMax: 30 })
})

test('leveling settings survive the migration from JSON', { skip }, async () => {
  const leveling = { ...DEFAULTS, enabled: true, rewards: [{ level: 5, roleId: '1' }] }
  backup = JSON.stringify({ [GUILD]: { leveling } })
  await runMigration()
  assert.deepEqual(await getLevelingAsync(GUILD), leveling)
})

test('the level curve is exact at each boundary', () => {
  for (const [xp, level, into, needed] of [
    [0, 0, 0, 100],
    [99, 0, 99, 100],
    [100, 1, 0, 155],
    [254, 1, 154, 155],
    [255, 2, 0, 220],
    [474, 2, 219, 220],
    [475, 3, 0, 295],
    [769, 3, 294, 295],
    [770, 4, 0, 380],
    [1149, 4, 379, 380],
    [1150, 5, 0, 475],
    [1624, 5, 474, 475],
    [1625, 6, 0, 580],
  ]) {
    assert.deepEqual(getLevelProgress(xp), { level, into, needed }, `${xp} XP`)
  }
})

test('no XP is recorded while leveling is off', { skip }, async () => {
  await say()
  await turnOn({ enabled: false })
  await say()
  assert.equal(await MemberLevel.countDocuments(), 0)
})

test('a message earns a random 15 to 25 XP, without a log channel', { skip }, async (t) => {
  await turnOn()
  const random = t.mock.method(Math, 'random', () => 0)
  await say()
  random.mock.mockImplementation(() => 0.9999)
  await say({ userId: ADMIN })
  assert.deepEqual([await xpOf(USER), await xpOf(ADMIN)], [15, 25])
  assert.equal((await stored()).inGuild, true)
})

test('the cooldown decides when the next message counts', { skip }, async () => {
  const lastXpWas = (secondsAgo) =>
    MemberLevel.updateOne({}, { lastXpAt: new Date(Date.now() - secondsAgo * 1000) })
  await earn(10, { cooldownSeconds: 60 })
  await say()
  await say()
  assert.equal(await xpOf(), 10)
  await lastXpWas(58)
  await say()
  assert.equal(await xpOf(), 10)
  await lastXpWas(60)
  await say()
  assert.equal(await xpOf(), 20)
  await say()
  assert.equal(await xpOf(), 20)
})

test('messages that arrive together can not skip the cooldown', { skip }, async () => {
  await earn(10, { cooldownSeconds: 60 })
  for (let i = 0; i < 20; i++) receive()
  await settled()
  assert.deepEqual([await MemberLevel.countDocuments(), await xpOf(), errors], [1, 10, []])
})

test('messages that arrive together lose no XP and level up once', { skip }, async () => {
  await earn(10)
  for (let i = 0; i < 24; i++) receive()
  await settled()
  assert.deepEqual([await MemberLevel.countDocuments(), await xpOf(), errors], [1, 240, []])
  assert.deepEqual(levelUps(), [[CHAT, `<@${USER}> reached level 1!`]])
})

test('without a cooldown, a message saved after a later one still counts', { skip }, async () => {
  await earn(10)
  await giveXp(10, USER, { lastXpAt: new Date(Date.now() + 1000) })
  await say()
  assert.equal(await xpOf(), 20)
})

test('XP stops at one billion', { skip }, async () => {
  await earn(1000)
  await giveXp(999_999_500)
  await say()
  assert.equal(await xpOf(), 1_000_000_000)
})

test('bots, webhooks, system messages and DMs earn nothing', { skip }, async () => {
  await earn(10)
  guild.members._add(memberData('301', [], { bot: true }))
  await say({ userId: '301' })
  await say({ webhook_id: '77' })
  await say({ type: MessageType.UserJoin })
  client.channels._add({ id: '600', type: 1, recipients: [{ id: USER, username: 'user300' }] })
  await say({ channelId: '600', guild_id: undefined, member: undefined })
  assert.equal(await MemberLevel.countDocuments(), 0)
  await say({ type: MessageType.Reply })
  assert.equal(await xpOf(), 10)
})

test('excluded roles, excluded channels and their threads earn nothing', { skip }, async () => {
  await earn(10, { excludedChannelIds: [CHAT], excludedRoleIds: ['6'] })
  await say()
  await say({ channelId: THREAD })
  await say({ channelId: LEVELS, userId: ADMIN })
  assert.equal(await MemberLevel.countDocuments(), 0)
  await say({ channelId: LEVELS })
  await updateLevelingAsync(GUILD, { excludedChannelIds: [] })
  await say({ channelId: THREAD })
  assert.equal(await xpOf(), 20)
})

test('nothing is awarded while MongoDB is down', async () => {
  if (!skip) await earn(10)
  await whileMongoIsDown(say)
  assert.deepEqual(errors, [])
  if (!skip) assert.equal(await MemberLevel.countDocuments(), 0)
})

test('a change in the web panel counts for messages after 30 seconds', { skip }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  await earn(10)
  await say()
  await changeInPanel({ enabled: false })
  await say()
  assert.equal(await xpOf(), 20)
  t.mock.timers.tick(30_000)
  await say()
  assert.equal(await xpOf(), 20)
})

test('a slow settings read does not undo a newer change', { skip }, async (t) => {
  await changeInPanel({ enabled: false })
  const { findOne } = GuildSettings
  const reads = []
  let finishReads
  const readsMayFinish = new Promise((resolve) => (finishReads = resolve))
  t.mock.method(GuildSettings, 'findOne', async (...args) => {
    const read = findOne.apply(GuildSettings, args).exec()
    reads.push(read)
    await readsMayFinish
    return read
  })
  receive()
  await new Promise(setImmediate)
  await Promise.all(reads)
  const changed = earn(10)
  await waitForOverlap()
  finishReads()
  await Promise.all([settled(), changed])
  assert.equal(await xpOf(), null)
  assert.equal(storedBackup().enabled, true)
  t.mock.restoreAll()
  await say()
  assert.equal(await xpOf(), 10)
})

test('the last of two overlapping settings changes wins everywhere', { skip }, async (t) => {
  const { findOneAndUpdate } = GuildSettings
  let answer
  const mayAnswer = new Promise((resolve) => (answer = resolve))
  t.mock.method(
    GuildSettings,
    'findOneAndUpdate',
    async (...args) => {
      const stored = await findOneAndUpdate.apply(GuildSettings, args)
      await mayAnswer
      return stored
    },
    { times: 1 }
  )
  const first = earn(10)
  await waitForOverlap()
  const second = updateLevelingAsync(GUILD, { enabled: false })
  await waitForOverlap()
  answer()
  await Promise.all([first, second])
  assert.equal(storedBackup().enabled, false)
  await say()
  assert.equal(await xpOf(), null)
})

test('the level-up message pings only the member and is filled in once', { skip }, async () => {
  guild.members._add(memberData('302', [], { username: '{guild} $& {level}' }))
  await earn(100, { message: '@everyone {username} {user} {guild} {level} {level} {other}' })
  await say({ userId: '302' })
  assert.deepEqual(posts, [
    {
      channelId: CHAT,
      content: '@everyone {guild} $& {level} <@302> Test server 1 1 {other}',
      allowed_mentions: { users: ['302'] },
    },
  ])
})

test('a level-up message is cut to 2000 characters', { skip }, async () => {
  await earn(100, { message: `${'x'.repeat(1993)}{guild}` })
  await say()
  assert.equal(posts[0].content, `${'x'.repeat(1993)}Test se`)
})

test('level-up messages follow the chosen mode', { skip }, async () => {
  await earn(100, { announceMode: 'fixed', announceChannelId: LEVELS, message: '{level}' })
  await say()
  await updateLevelingAsync(GUILD, { announceMode: 'off' })
  await say({ userId: ADMIN })
  await updateLevelingAsync(GUILD, { announceMode: 'current' })
  await say({ userId: OWNER, channelId: THREAD })
  assert.deepEqual(levelUps(), [
    [LEVELS, '1'],
    [THREAD, '1'],
  ])
  assert.equal(await xpOf(ADMIN), 100)
})

test('a level-up message that can not be posted is skipped with a warning', { skip }, async () => {
  const deny = (channelId, flag) =>
    guild.channels.cache.get(channelId).permissionOverwrites.cache.clear() ??
    guild.channels.cache
      .get(channelId)
      ._patch({ permission_overwrites: [{ id: GUILD, type: 0, allow: '0', deny: String(flag) }] })
  const levelUp = async (announceChannelId, userId, channelId) => {
    warnings = []
    await updateLevelingAsync(GUILD, {
      announceMode: announceChannelId ? 'fixed' : 'current',
      announceChannelId,
    })
    await say({ userId, channelId })
    assert.deepEqual([levelUps(), warnings.length, await xpOf(userId)], [[], 1, 100])
  }
  await earn(100)
  await levelUp('999', USER)
  const other = client.guilds._add({ ...guildData('50'), threads: [], channels: [] })
  client.channels._add({ id: '700', type: 0, name: 'other', permission_overwrites: [] }, other)
  await levelUp('700', '303')
  deny(LEVELS, Flags.ViewChannel)
  await levelUp(LEVELS, '304')
  deny(LEVELS, Flags.SendMessages)
  await levelUp(LEVELS, '305')
  deny(CHAT, Flags.SendMessagesInThreads)
  await levelUp(null, '306', THREAD)
  assert.deepEqual(errors, [])
})

const REWARDS = [
  { level: 1, roleId: '1' },
  { level: 2, roleId: '2' },
  { level: 4, roleId: '3' },
  { level: 5, roleId: '6' },
]

test('crossing several levels gives every reward due and one message', { skip }, async () => {
  await earn(1000, { rewards: REWARDS })
  await say()
  assert.deepEqual(rolesOf(), ['1', '2', '3'])
  assert.deepEqual(levelUps(), [[CHAT, `<@${USER}> reached level 4!`]])
})

test('highest only keeps the newest reward and removes the earlier ones', { skip }, async () => {
  giveRoles(['11'])
  await earn(255, { rewards: REWARDS, rewardMode: 'highestOnly' })
  await say()
  assert.deepEqual(rolesOf(), ['11', '2'])
  await say()
  await say()
  await say()
  assert.deepEqual(rolesOf(), ['11', '3'])
})

test('a message that does not reach a new level changes no roles', { skip }, async () => {
  await earn(10, { rewards: REWARDS })
  await giveXp(110)
  await say()
  assert.deepEqual([rolesOf(), posts], [[], []])
})

test('a level-up keeps a higher reward role that was given by hand', { skip }, async () => {
  giveRoles(['6'])
  await earn(255, { rewards: REWARDS, rewardMode: 'highestOnly' })
  await say()
  assert.deepEqual(rolesOf(), ['2', '6'])
})

test('a role linked to two levels stays when it is the highest reward', { skip }, async () => {
  giveRoles(['1', '2'])
  await giveXp(400)
  const rewards = [...REWARDS.slice(0, 2), { level: 3, roleId: '1' }]
  await earn(100, { rewards, rewardMode: 'highestOnly' })
  const removed = []
  const remove = client.rest.delete
  client.rest.delete = async (route) => removed.push(route) && remove(route)
  await say()
  assert.deepEqual([rolesOf(), removed], [['1'], [`/guilds/${GUILD}/members/${USER}/roles/2`]])
})

test(
  'rewards the bot can not give are skipped before the highest is chosen',
  { skip },
  async () => {
    const rewards = [
      { level: 1, roleId: '1' },
      { level: 2, roleId: '4' },
      { level: 3, roleId: '11' },
      { level: 4, roleId: '999' },
    ]
    await earn(1000, { rewards, rewardMode: 'highestOnly' })
    await say()
    assert.deepEqual([rolesOf(), warnings.length, posts.length], [['1'], 3, 1])
  }
)

test('without Manage Roles no role is given and a warning is logged', { skip }, async () => {
  guild.roles.cache.get('10').permissions = guild.roles.cache.get('1').permissions
  await earn(1000, { rewards: REWARDS })
  await say()
  assert.deepEqual([rolesOf(), warnings.length, posts.length], [[], 1, 1])
})

test('a failed role and a failed message do not stop each other or the XP', { skip }, async () => {
  const { put, post } = client.rest
  const fail = async () => {
    throw new Error('Discord said no')
  }
  await earn(255, { rewards: REWARDS })
  client.rest.put = async (route) => (route.endsWith('/1') ? fail() : put(route))
  await say()
  assert.deepEqual([rolesOf(), posts.length, await xpOf()], [['2'], 1, 255])
  client.rest.put = put
  client.rest.post = fail
  await say({ userId: ADMIN })
  client.rest.post = post
  assert.deepEqual([rolesOf(ADMIN), posts.length, await xpOf(ADMIN)], [['1', '2', '6'], 1, 255])
  assert.equal(warnings.length, 2)
})

test('the leaderboard and the one document per member have an index', { skip }, async () => {
  await MemberLevel.init()
  const indexes = await MemberLevel.collection.indexes()
  const key = ({ key, unique }) => [Object.entries(key).flat().join(' '), unique ?? false]
  assert.deepEqual(indexes.slice(1).map(key).sort(), [
    ['guildId 1 inGuild 1 xp -1 userId 1', false],
    ['guildId 1 userId 1', true],
  ])
})

test('a member who leaves is hidden, and gets XP and roles back on return', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  await giveXp(300)
  await leave()
  assert.equal(await inGuild(), false)
  await join()
  assert.deepEqual([await inGuild(), await xpOf(), rolesOf()], [true, 300, ['1', '2']])
  assert.deepEqual(posts, [], 'a return is not a level-up')
})

for (const [name, start] of [
  ['message', () => receive()],
  ['/xp command', () => startCommand('/xp add', { user: USER, amount: 50 })],
]) {
  for (const hasXp of [true, false]) {
    test(
      `a member who leaves during a ${name} stays hidden, ${hasXp ? 'with' : 'without'} earlier XP`,
      { skip },
      async (t) => {
        await changeInPanel({ enabled: true })
        if (hasXp) await giveXp(300)
        const settingsRead = holdCalls(t, GuildSettings, 'findOne')
        start()
        await settingsRead.started
        await new Promise(setImmediate)
        settingsRead.letNewCallsPass()
        const left = leave()
        await waitForOverlap()
        settingsRead.release()
        await left
        await settled()
        assert.ok((await xpOf()) > (hasXp ? 300 : 0))
        assert.equal(await inGuild(), false)
      }
    )
  }
}

test('a member who leaves while autorole is still working stays hidden', { skip }, async (t) => {
  await turnOn()
  await updateAutoroleAsync(GUILD, { enabled: true, roleIds: ['2'] })
  await giveXp(300, USER, { inGuild: false })
  const autorole = holdCalls(t, client.rest, 'put')
  const joined = join()
  await autorole.started
  await leave()
  autorole.release()
  await joined
  assert.equal(await inGuild(), false)
})

test('a member who returns while their roles are being saved is shown', { skip }, async (t) => {
  await turnOn()
  await updateAutoroleAsync(GUILD, { restoreEnabled: true })
  await giveXp(300)
  const roleSave = holdCalls(t, SavedMemberRoles, 'updateOne')
  const left = leave()
  await roleSave.started
  await join()
  roleSave.release()
  await left
  assert.equal(await inGuild(), true)
})

test('an XP change that was already being saved does not undo a leave', { skip }, async (t) => {
  await earn(10)
  await giveXp(300)
  const award = holdCalls(t, MemberLevel, 'findOneAndUpdate')
  receive()
  await award.started
  const left = leave()
  await waitForOverlap()
  award.release()
  await left
  await settled()
  assert.deepEqual([await inGuild(), await xpOf()], [false, 310])
})

test(
  'a return in rules screening while the leave is being saved stays hidden',
  { skip },
  async (t) => {
    await turnOn()
    await updateAutoroleAsync(GUILD, { restoreEnabled: true })
    await giveXp(300)
    const roleSave = holdCalls(t, SavedMemberRoles, 'updateOne')
    const left = leave()
    await roleSave.started
    await join({ pending: true })
    roleSave.release()
    await left
    assert.equal(await inGuild(), false)
  }
)

test('/xp add in rules screening shows no one and gives no roles yet', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  await join({ pending: true })
  await command('/xp add', { user: USER, amount: 300 })
  assert.deepEqual([await xpOf(), await inGuild(), rolesOf()], [300, false, []])
  await acceptRules()
  assert.deepEqual([await inGuild(), rolesOf()], [true, ['1', '2']])
})

test('accepting the rules counts for a member the bot has not seen yet', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  await giveXp(300, USER, { inGuild: false })
  guild.members.cache.delete(USER)
  await acceptRules()
  assert.deepEqual([await inGuild(), rolesOf()], [true, ['1', '2']])
})

test('another update of a member the bot has not seen gives no roles', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  await giveXp(300)
  guild.members.cache.delete(USER)
  await acceptRules()
  assert.deepEqual(rolesOf(), [], 'a moderator may have removed them')
})

test('highest only restores just the highest reward', { skip }, async () => {
  await turnOn({ rewards: REWARDS, rewardMode: 'highestOnly' })
  await giveXp(300)
  await join()
  assert.deepEqual(rolesOf(), ['2'])
})

test('leaving and returning count while leveling is off, without roles', { skip }, async () => {
  await turnOn({ enabled: false, rewards: REWARDS })
  await giveXp(300)
  await leave()
  assert.equal(await inGuild(), false)
  await join()
  assert.deepEqual([await inGuild(), rolesOf()], [true, []])
})

test('members without XP are not stored when they join or leave', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  await join()
  await leave()
  assert.equal(await MemberLevel.countDocuments(), 0)
})

test('a member in rules screening gets the roles after accepting', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  await giveXp(300, USER, { inGuild: false })
  await leave()
  await join({ pending: true })
  assert.deepEqual([await inGuild(), rolesOf()], [false, []])
  await acceptRules()
  assert.deepEqual([await inGuild(), rolesOf()], [true, ['1', '2']])
})

test('accepting the rules while the bot is offline still gives the roles', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  await giveXp(300)
  await leave()
  await join({ pending: true })
  await catchUp(client)
  assert.deepEqual(rolesOf(), [], 'still in rules screening')
  guild.members.cache.get(USER)._patch({ pending: false })
  await catchUp(client)
  assert.deepEqual([await inGuild(), rolesOf()], [true, ['1', '2']])
})

test('other member updates give no roles', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  await giveXp(300)
  const update = { guild_id: GUILD, ...memberData(USER), nick: 'new' }
  client.actions.GuildMemberUpdate.handle(update, { status: 0 })
  guild.members.cache.delete(USER)
  client.actions.GuildMemberUpdate.handle(update, { status: 0 })
  await settled()
  assert.deepEqual(rolesOf(), [])
})

test(
  'autorole and leveling both give their roles on join and after the rules',
  { skip },
  async () => {
    memberUpdatesArrive = false
    await turnOn({ rewards: [{ level: 1, roleId: '1' }] })
    await updateAutoroleAsync(GUILD, { enabled: true, roleIds: ['2', '3'] })
    await giveXp(300)
    await join()
    assert.deepEqual(rolesOf(), ['1', '2', '3'])

    await leave()
    await join({ pending: true })
    assert.deepEqual(rolesOf(), [])
    await acceptRules()
    assert.deepEqual(rolesOf(), ['1', '2', '3'])
  }
)

test('autorole keeps a reward role that is given at the same moment', { skip }, async () => {
  await turnOn({ rewards: [{ level: 1, roleId: '1' }] })
  await updateAutoroleAsync(GUILD, { enabled: true, roleIds: ['2'] })
  const { patch, put } = client.rest
  let started
  let finish
  const hasStarted = new Promise((resolve) => (started = resolve))
  const mayFinish = new Promise((resolve) => (finish = resolve))
  const holdFor = (isAutorole, send) => async (route, options) => {
    if (isAutorole(route)) {
      started()
      await mayFinish
    }
    return send(route, options)
  }
  client.rest.patch = holdFor((route) => route.endsWith(`/members/${USER}`), patch)
  client.rest.put = holdFor((route) => route.endsWith('/roles/2'), put)

  const job = { type: 'autorole', guildId: GUILD, runAt: new Date(), data: { userId: USER } }
  await scheduleJob(job)
  const autorole = runDueJobs(client)
  await hasStarted
  await command('/xp add', { user: USER, amount: 100 })
  finish()
  await autorole
  assert.deepEqual(rolesOf(), ['1', '2'])
})

test('a failure in autorole or leveling does not stop the other', { skip }, async () => {
  await turnOn({ rewards: [{ level: 1, roleId: '1' }] })
  await updateAutoroleAsync(GUILD, { enabled: true, roleIds: ['2', '3'] })
  await giveXp(300)
  const { put } = client.rest
  client.rest.put = async (route) => {
    if (route.endsWith('/2')) throw new Error('Discord said no')
    return put(route)
  }
  await join()
  assert.deepEqual([rolesOf(), errors.length], [['1', '3'], 1])
  client.rest.put = put

  const { findOneAndUpdate, updateOne } = MemberLevel
  MemberLevel.findOneAndUpdate = MemberLevel.updateOne = async () => {
    throw new Error('MongoDB said no')
  }
  await join()
  await leave()
  Object.assign(MemberLevel, { findOneAndUpdate, updateOne })
  assert.deepEqual([rolesOf(), errors.length], [['2', '3'], 3])
})

test('the startup check corrects who is in the server, 100 at a time', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  const ids = Array.from({ length: 250 }, (_, i) => String(40_000 + i))
  await MemberLevel.insertMany(
    ids.map((userId, i) => ({ guildId: GUILD, userId, xp: 100, inGuild: i % 2 === 0 }))
  )
  const present = ids.slice(0, 120)
  for (const id of present) inDiscord.add(id)
  await catchUp(client)
  assert.deepEqual(chunkRequests, [100, 100, 50])
  const shown = await MemberLevel.find({ inGuild: true }).sort({ userId: 1 })
  assert.deepEqual(
    shown.map(({ userId }) => userId),
    present
  )
  assert.deepEqual(rolesOf(ids[1]), ['1'], 'returned while the bot was offline')
  assert.deepEqual(rolesOf(ids[0]), [], 'never left')
})

test('a server whose cleanup fails does not stop the startup check', { skip }, async (t) => {
  await turnOn()
  inDiscord.add(USER)
  await MemberLevel.insertMany([
    { guildId: 'left', userId: USER, xp: 100 },
    { guildId: GUILD, userId: USER, xp: 100, inGuild: false },
  ])
  t.mock.method(ScheduledJob, 'create', async () => {
    throw new Error('MongoDB is busy')
  })
  await catchUp(client)
  assert.equal(await inGuild(), true)
  assert.equal(warnings.length, 1)
})

test('a member who returns during the startup check is shown', { skip }, async () => {
  await turnOn()
  await giveXp(100)
  const others = Array.from({ length: 100 }, (_, i) => String(40_000 + i))
  await MemberLevel.insertMany(others.map((userId) => ({ guildId: GUILD, userId, xp: 100 })))
  guild.members.cache.delete(USER)
  inDiscord.delete(USER)
  const { send } = client.ws.shards.get(0)
  client.ws.shards.get(0).send = async (packet) => {
    if (chunkRequests.length === 1) await join()
    send(packet)
  }
  await catchUp(client)
  assert.deepEqual(chunkRequests, [100, 1])
  assert.equal(await inGuild(), true)
})

for (const pending of [false, true]) {
  test(
    `leaving and returning while the bot was offline is noticed, ${pending ? 'before' : 'after'} the rules`,
    { skip },
    async () => {
      await earn(300, { rewards: REWARDS })
      await say()
      const returned = { joinedAt: '2026-02-02T00:00:00.000Z', pending }
      discordRoles.set(USER, [])
      guild.members.cache.delete(USER)
      guild.members._add(memberData(USER, [], returned))
      await catchUp(client)
      assert.deepEqual([await inGuild(), rolesOf()], pending ? [false, []] : [true, ['1', '2']])
    }
  )
}

test(
  'a message before the startup check does not hide that a member returned',
  { skip },
  async () => {
    await earn(300, { rewards: REWARDS, cooldownSeconds: 60 })
    await say()
    discordRoles.set(USER, [])
    guild.members.cache.delete(USER)
    guild.members._add(memberData(USER, [], { joinedAt: '2026-02-02T00:00:00.000Z' }))
    await say()
    await catchUp(client)
    assert.deepEqual(rolesOf(), ['1', '2'])
  }
)

test('the startup check gives no roles to members who stayed', { skip }, async () => {
  await earn(300, { rewards: REWARDS })
  await say()
  giveRoles([])
  await catchUp(client)
  assert.deepEqual(rolesOf(), [], 'a moderator removed them')
})

function stopCatchingUpAfter(t) {
  const before = mongoose.connection.listeners('connected')
  t.after(() => {
    for (const listener of mongoose.connection.listeners('connected')) {
      if (!before.includes(listener)) mongoose.connection.off('connected', listener)
    }
  })
}

test(
  'rules accepted while MongoDB is down count for autorole once it is back',
  { skip },
  async (t) => {
    stopCatchingUpAfter(t)
    await turnOn({ rewards: [{ level: 1, roleId: '1' }] })
    await updateAutoroleAsync(GUILD, { enabled: true, roleIds: ['2'] })
    await giveXp(100)
    await join({ pending: true })
    memberUpdatesArrive = false
    await whileMongoIsDown(async () => {
      await startCatchingUp(client)
      await acceptRules()
    })
    assert.deepEqual(rolesOf(), [])
    const autorole = holdCalls(t, client.rest, 'put')
    mongoose.connection.emit('connected')
    await autorole.started
    await waitForOverlap()
    autorole.release()
    await caughtUp()
    assert.deepEqual(rolesOf(), ['1', '2'], 'autorole did not undo the reward role')
  }
)

test(
  'the members of a server that restores roles are loaded once MongoDB is back',
  { skip },
  async (t) => {
    stopCatchingUpAfter(t)
    await updateAutoroleAsync(GUILD, { restoreEnabled: true })
    const fetch = t.mock.method(guild.members, 'fetch', async () => guild.members.cache)
    await whileMongoIsDown(() => startCatchingUp(client))
    assert.equal(fetch.mock.callCount(), 0)
    mongoose.connection.emit('connected')
    await caughtUp()
    assert.equal(fetch.mock.callCount(), 1)
  }
)

test('the startup check runs once MongoDB is back', { skip }, async (t) => {
  stopCatchingUpAfter(t)
  await turnOn()
  await giveXp(100)
  guild.members.cache.delete(USER)
  inDiscord.delete(USER)
  await whileMongoIsDown(() => startCatchingUp(client))
  assert.equal(await inGuild(), true)
  mongoose.connection.emit('connected')
  await caughtUp()
  assert.equal(await inGuild(), false)
})

test('a server that was unavailable is checked once it is back', { skip }, async () => {
  await turnOn()
  await giveXp(100)
  guild.members.cache.delete(USER)
  inDiscord.delete(USER)
  client.emit('guildAvailable', guild)
  await settled()
  assert.equal(await inGuild(), false)
})

test('a failed startup check leaves the server unchanged', { skip }, async () => {
  const ids = Array.from({ length: 150 }, (_, i) => String(40_000 + i))
  await MemberLevel.insertMany(ids.map((userId) => ({ guildId: GUILD, userId, xp: 100 })))
  await giveXp(100, USER, { inGuild: false })
  const { send } = client.ws.shards.get(0)
  client.ws.shards.get(0).send = (packet) => {
    if (chunkRequests.length === 1) throw new Error('The connection was lost')
    send(packet)
  }
  await catchUp(client)
  assert.equal(await MemberLevel.countDocuments({ inGuild: true }), 150)
  assert.equal(warnings.length, 1)

  guild.available = false
  chunkRequests = []
  await catchUp(client)
  assert.deepEqual(chunkRequests, [])
})

test('starting the bot runs the check', { skip }, async (t) => {
  t.mock.method(global, 'setInterval', noop)
  process.env.NODE_ENV = 'production'
  await giveXp(100, '40001')
  client.user.username = 'bot'
  await require('../events/clientReady').execute(client)
  assert.equal(await inGuild('40001'), false)
  assert.deepEqual(errors, [])
})

test('members who left while the bot was not in the server are hidden', { skip }, async () => {
  await giveXp(100, '40001')
  client.emit('guildCreate', guild)
  await settled()
  assert.equal(await inGuild('40001'), false)
})

const DAY = 24 * 60 * 60 * 1000
const jobs = () => ScheduledJob.find({ type: 'leveling-cleanup' }).sort({ guildId: 1 })
const runCleanup = async () => {
  await ScheduledJob.updateMany({}, { runAt: new Date(Date.now() - 1000) })
  await runDueJobs(client)
}
const botLeaves = async () => {
  client.actions.GuildDelete.handle({ id: GUILD })
  await settled()
}
const isIn30Days = (job) => Math.abs(job.runAt - Date.now() - 30 * DAY) < 5000

test('XP is deleted 30 days after the bot leaves, and settings are kept', { skip }, async () => {
  await turnOn()
  await giveXp(300)
  await MemberLevel.create({ guildId: '1', userId: USER, xp: 50 })
  await botLeaves()
  const [job] = await jobs()
  assert.ok(isIn30Days(job))
  await runDueJobs(client)
  assert.equal(await xpOf(), 300)
  await runCleanup()
  assert.equal(await xpOf(), null)
  assert.equal(await MemberLevel.countDocuments({ guildId: '1' }), 1)
  assert.equal((await getLevelingAsync(GUILD)).enabled, true)
})

test('the bot coming back cancels the cleanup', { skip }, async () => {
  await giveXp(300)
  await botLeaves()
  guild = client.guilds._add(guildData(GUILD))
  client.emit('guildCreate', guild)
  await settled()
  assert.deepEqual([(await jobs()).length, await inGuild()], [0, true])
})

test('a cleanup does nothing while the bot is in the server', { skip }, async () => {
  await giveXp(300)
  await botLeaves()
  client.guilds._add(guildData(GUILD))
  await runCleanup()
  assert.equal(await xpOf(), 300)
})

test('the cleanup is planned even if the autorole step fails', { skip }, async (t) => {
  await giveXp(300)
  await scheduleJob({ type: 'leveling-cleanup', guildId: GUILD, runAt: new Date() })
  const fail = async () => {
    throw new Error('MongoDB said no')
  }
  t.mock.method(ScheduledJob, 'deleteMany', fail, { times: 1 })
  await botLeaves()
  const planned = await jobs()
  assert.equal(errors.length, 1)
  assert.equal(planned.length, 1)
  assert.ok(isIn30Days(planned[0]))
})

test('the startup check plans missing cleanups and cancels wrong ones', { skip }, async () => {
  for (const guildId of ['1', '2', '3', GUILD]) {
    await MemberLevel.create({ guildId, userId: USER, xp: 50 })
  }
  const soon = new Date(Date.now() + DAY)
  const cleanup = (extra) => scheduleJob({ type: 'leveling-cleanup', runAt: soon, ...extra })
  await cleanup({ guildId: '2' })
  await cleanup({ guildId: '3', status: 'failed' })
  await cleanup({ guildId: GUILD })
  await catchUp(client)
  const planned = await jobs()
  assert.deepEqual(
    planned.map((job) => [job.guildId, job.status, isIn30Days(job)]),
    [
      ['1', 'pending', true],
      ['2', 'pending', false],
      ['3', 'pending', true],
    ]
  )
})

const OFF = 'Leveling is turned off in this server.'
const UNAVAILABLE = 'Leveling is unavailable right now. Try again later.'
const values = ({ embed }) =>
  Object.fromEntries(embed.fields.map(({ name, value }) => [name, value]))

test('/rank shows level, XP, XP to the next level and position', { skip }, async () => {
  await turnOn()
  await giveXp(1300)
  await giveXp(2000, ADMIN)
  const reply = await command('/rank', { user: USER })
  assert.equal(reply.isPrivate, false)
  assert.equal(reply.embed.title, 'Rank of user300')
  assert.deepEqual(values(reply), {
    Level: '5',
    XP: '1,300',
    'XP to level 6': '325',
    Position: '#2',
  })
  assert.equal(values(await command('/rank')).Position, '#1', 'without a user it is your own')
})

test('/rank says when a member has no XP', { skip }, async () => {
  await turnOn()
  await assertPrivate("user300 hasn't earned any XP yet.", '/rank', { user: USER })
  await giveXp(0)
  await assertPrivate("user300 hasn't earned any XP yet.", '/rank', { user: USER })
  await giveXp(500, BOT)
  await assertPrivate("user200 hasn't earned any XP yet.", '/rank', { user: BOT })
})

test('/leaderboard and /rank agree, also about ties and hidden members', { skip }, async () => {
  await turnOn()
  const xp = { 399: 500, 305: 500, 1301: 500, 307: 900, 308: 10, 309: 0, 310: 700, 311: 499 }
  for (const [userId, amount] of Object.entries(xp).reverse()) {
    guild.members._add(memberData(userId))
    await giveXp(amount, userId, { inGuild: userId !== '310' })
  }
  const { embed, isPrivate } = await command('/leaderboard')
  assert.equal(isPrivate, false)
  assert.equal(
    embed.description,
    [
      '**1.** <@307>: level 4, 900 XP',
      '**2.** <@1301>: level 3, 500 XP',
      '**3.** <@305>: level 3, 500 XP',
      '**4.** <@399>: level 3, 500 XP',
      '**5.** <@311>: level 3, 499 XP',
      '**6.** <@308>: level 0, 10 XP',
    ].join('\n')
  )
  const order = ['307', '1301', '305', '399', '311', '308']
  for (const [index, user] of order.entries()) {
    assert.equal(values(await command('/rank', { user })).Position, `#${index + 1}`)
  }
})

test(
  '/leaderboard shows ten members per page, and the last page past the end',
  { skip },
  async () => {
    await turnOn()
    for (let i = 1; i <= 23; i++) await giveXp(1000 - i, String(400 + i))
    const page = async (number) => {
      const { embed } = await command('/leaderboard', number && { page: number })
      const positions = [...embed.description.matchAll(/\*\*(\d+)\.\*\* <@(\d+)>/g)]
      assert.ok(positions.every(([, position, id]) => Number(id) === 400 + Number(position)))
      return [Number(positions[0][1]), positions.length, embed.footer.text]
    }
    assert.deepEqual(await page(), [1, 10, 'Page 1 of 3'])
    assert.deepEqual(await page(2), [11, 10, 'Page 2 of 3'])
    assert.deepEqual(await page(3), [21, 3, 'Page 3 of 3'])
    assert.deepEqual(await page(9_000_000), [21, 3, 'Page 3 of 3'])
  }
)

test('an empty leaderboard gets a short reply', { skip }, async () => {
  await turnOn()
  await giveXp(0)
  await assertPrivate('Nobody has earned any XP yet.', '/leaderboard')
})

test('/rank and /leaderboard say when leveling is off', { skip }, async () => {
  await giveXp(300)
  await assertPrivate(OFF, '/rank')
  await assertPrivate(OFF, '/leaderboard')
})

test('/rank and /leaderboard say when MongoDB is down', async () => {
  await whileMongoIsDown(async () => {
    await assertPrivate(UNAVAILABLE, '/rank')
    await assertPrivate(UNAVAILABLE, '/leaderboard')
  })
})

const optionsOf = (path) => {
  const [name, subcommand] = path.split(' ')
  const json = client.commands.get(name).data.toJSON()
  const { options } = subcommand ? json.options.find((option) => option.name === subcommand) : json
  return options.map((option) =>
    [
      option.name,
      OptionType[option.type],
      option.required ? 'required' : 'optional',
      option.min_value ?? option.min_length,
      option.max_value ?? option.max_length,
      option.choices?.map(({ name, value }) => `${name}=${value}`).join(),
      option.channel_types?.join(),
    ]
      .filter((part) => part !== undefined)
      .join(' ')
  )
}
const MANAGE_GUILD = String(Flags.ManageGuild)
const settings = () => getLevelingAsync(GUILD)

test('the commands have the right options and access', () => {
  assert.deepEqual(
    client.commands.map(({ data }) => [
      data.name,
      data.contexts,
      data.default_member_permissions ?? null,
    ]),
    [
      ['rank', [0], null],
      ['leaderboard', [0], null],
      ['leveling', [0], MANAGE_GUILD],
      ['xp', [0], MANAGE_GUILD],
    ]
  )
  assert.deepEqual(optionsOf('rank'), ['user User optional'])
  assert.deepEqual(optionsOf('leaderboard'), ['page Integer optional 1'])
  const subcommands = client.commands.get('leveling').data.toJSON().options
  assert.deepEqual(
    subcommands.map(({ name }) => [name, ...optionsOf(`leveling ${name}`)]),
    [
      ['status'],
      ['toggle', 'enabled Boolean required'],
      [
        'xp',
        'min Integer optional 1 1000',
        'max Integer optional 1 1000',
        'cooldown Integer optional 0 3600',
      ],
      [
        'announce',
        'mode String required current channel=current,fixed channel=fixed,off=off',
        'channel Channel optional 0',
      ],
      ['message', 'content String required 1 2000'],
      [
        'exclude-channel',
        'action String required add=add,remove=remove',
        'channel Channel required 0',
      ],
      ['exclude-role', 'action String required add=add,remove=remove', 'role Role required'],
      ['reward-set', 'level Integer required 1 500', 'role Role required'],
      ['reward-remove', 'level Integer required 1 500'],
      ['reward-mode', 'mode String required keep all=keepAll,highest only=highestOnly'],
      ['max-level', 'level Integer required 1 838'],
    ]
  )
})

test('/xp has the right options', () => {
  const amount = (min) => `amount Integer required ${min} 1000000000`
  const unit = 'unit String optional XP=xp,Levels=levels'
  assert.deepEqual(optionsOf('xp add'), ['user User required', amount(1), unit])
  assert.deepEqual(optionsOf('xp remove'), ['user User required', amount(1), unit])
  assert.deepEqual(optionsOf('xp set'), ['user User required', amount(0), unit])
  assert.deepEqual(optionsOf('xp reset'), ['user User optional'])
})

test('/leveling toggle turns XP on and off at once', { skip }, async () => {
  await say()
  await assertPrivate('Leveling enabled.', '/leveling toggle', { enabled: true })
  await say()
  const earned = await xpOf()
  assert.ok(earned >= 15 && earned <= 25)
  await assertPrivate('Leveling disabled.', '/leveling toggle', { enabled: false })
  await say({ userId: ADMIN })
  assert.equal(await xpOf(ADMIN), null)
})

test('/leveling xp changes only what is given', { skip }, async () => {
  const numbers = async () => {
    const { xpMin, xpMax, cooldownSeconds } = await settings()
    return [xpMin, xpMax, cooldownSeconds]
  }
  const done = (range, cooldown) =>
    `Members earn ${range} XP per message, with a ${cooldown} second cooldown.`
  await assertPrivate(done('10 to 25', 60), '/leveling xp', { min: 10 })
  await assertPrivate(done('10 to 40', 90), '/leveling xp', { max: 40, cooldown: 90 })
  assert.deepEqual(await numbers(), [10, 40, 90])
  await assertPrivate('Members earn 40 XP per message, without a cooldown.', '/leveling xp', {
    min: 40,
    cooldown: 0,
  })

  const tooHigh = "Minimum XP can't be higher than maximum XP."
  await assertPrivate(tooHigh, '/leveling xp', { min: 41 })
  await assertPrivate(tooHigh, '/leveling xp', { max: 39 })
  await assertPrivate(tooHigh, '/leveling xp', { min: 100, max: 50 })
  await assertPrivate('Give at least one of min, max or cooldown.', '/leveling xp')
  assert.deepEqual(await numbers(), [40, 40, 0])
})

test('/leveling xp checks against a change just made in the web panel', { skip }, async () => {
  await say()
  await changeInPanel({ xpMin: 30, xpMax: 50 })
  await assertPrivate("Minimum XP can't be higher than maximum XP.", '/leveling xp', { max: 25 })
})

test('/leveling announce sets the mode, and fixed needs a channel', { skip }, async () => {
  const saved = async () => {
    const { announceMode, announceChannelId } = await settings()
    return [announceMode, announceChannelId]
  }
  await assertPrivate('Pick a channel for level-up messages.', '/leveling announce', {
    mode: 'fixed',
  })
  assert.deepEqual(await saved(), ['current', null])
  await assertPrivate(`Level-up messages go to <#${LEVELS}>.`, '/leveling announce', {
    mode: 'fixed',
    channel: LEVELS,
  })
  assert.deepEqual(await saved(), ['fixed', LEVELS])
  await assertPrivate('Level-up messages are off.', '/leveling announce', { mode: 'off' })
  assert.equal((await saved())[0], 'off')
  await assertPrivate(
    'Level-up messages go to the channel the member is chatting in.',
    '/leveling announce',
    { mode: 'current' }
  )
  assert.equal((await saved())[0], 'current')
})

test('/leveling message is trimmed and can not be blank', { skip }, async () => {
  await assertPrivate('Level-up message saved.', '/leveling message', { content: '  Well done! ' })
  assert.equal((await settings()).message, 'Well done!')
  await assertPrivate("The message can't be empty.", '/leveling message', { content: '   ' })
  assert.equal((await settings()).message, 'Well done!')
})

test(
  '/leveling exclude-channel and exclude-role keep a list without doubles',
  { skip },
  async () => {
    const change = (action, extra) =>
      'channel' in extra
        ? ['/leveling exclude-channel', { action, ...extra }]
        : ['/leveling exclude-role', { action, ...extra }]
    for (const [extra, mention, field, id] of [
      [{ channel: CHAT }, `<#${CHAT}>`, 'excludedChannelIds', CHAT],
      [{ role: '6' }, '<@&6>', 'excludedRoleIds', '6'],
    ]) {
      await assertPrivate(`${mention} no longer earns XP.`, ...change('add', extra))
      await assertPrivate(`${mention} is already excluded.`, ...change('add', extra))
      assert.deepEqual((await settings())[field], [id])
      await assertPrivate(`${mention} earns XP again.`, ...change('remove', extra))
      await assertPrivate(`${mention} isn't excluded.`, ...change('remove', extra))
      assert.deepEqual((await settings())[field], [])
    }
  }
)

test('exclusions stop at 25, not counting deleted ones', { skip }, async () => {
  const roleIds = Array.from({ length: 25 }, (_, i) => String(2000 + i))
  for (const id of roleIds) guild.roles._add(role(id, 1))
  await updateLevelingAsync(GUILD, { excludedRoleIds: roleIds })
  const add = ['/leveling exclude-role', { action: 'add', role: '1' }]
  await assertPrivate('You can exclude up to 25 roles. Remove one first.', ...add)
  guild.roles.cache.delete('2000')
  await assertPrivate('<@&1> no longer earns XP.', ...add)
  assert.deepEqual((await settings()).excludedRoleIds, [...roleIds.slice(1), '1'])
})

test('/leveling reward-set links one role per level, in level order', { skip }, async () => {
  const set = (level, roleId) => ['/leveling reward-set', { level, role: roleId }]
  await assertPrivate('Members get <@&2> at level 10.', ...set(10, '2'))
  await assertPrivate('Members get <@&1> at level 5.', ...set(5, '1'))
  await assertPrivate('Members get <@&3> at level 10.', ...set(10, '3'))
  const rewards = [
    { level: 5, roleId: '1' },
    { level: 10, roleId: '3' },
  ]
  assert.deepEqual((await settings()).rewards, rewards)

  await assertPrivate('Level 7 has no reward.', '/leveling reward-remove', { level: 7 })
  assert.deepEqual((await settings()).rewards, rewards)
  await assertPrivate('Level 5 no longer has a reward.', '/leveling reward-remove', { level: 5 })
  assert.deepEqual((await settings()).rewards, rewards.slice(1))
})

test('/leveling reward-set refuses roles that can not be given', { skip }, async () => {
  const cannotGive = "I can't give out that role. Move my role above it, or pick another."
  const tooHigh = 'You can only pick roles below your own highest role.'
  const set = (roleId, userId) => ['/leveling reward-set', { level: 1, role: roleId }, userId]
  for (const id of ['11', '10', '4', GUILD]) await assertPrivate(cannotGive, ...set(id, OWNER))
  await assertPrivate(cannotGive, ...set('11'))
  await assertPrivate(tooHigh, ...set('6'))
  assert.deepEqual((await settings()).rewards, [])
  await assertPrivate('Members get <@&6> at level 1.', ...set('6', OWNER))
})

test('/leveling reward-set stops at 25 rewards, but can replace one', { skip }, async () => {
  const rewards = Array.from({ length: 25 }, (_, i) => ({ level: i + 1, roleId: '1' }))
  await updateLevelingAsync(GUILD, { rewards })
  await assertPrivate('You can have up to 25 rewards. Remove one first.', '/leveling reward-set', {
    level: 26,
    role: '2',
  })
  await assertPrivate('Members get <@&2> at level 25.', '/leveling reward-set', {
    level: 25,
    role: '2',
  })
})

test('/leveling reward-mode changes the mode', { skip }, async () => {
  await assertPrivate('Members keep only their highest reward role.', '/leveling reward-mode', {
    mode: 'highestOnly',
  })
  assert.equal((await settings()).rewardMode, 'highestOnly')
  await assertPrivate('Members keep all their reward roles.', '/leveling reward-mode', {
    mode: 'keepAll',
  })
  assert.equal((await settings()).rewardMode, 'keepAll')
})

test('/leveling max-level sets the maximum level managers can give', { skip }, async () => {
  for (const level of [1, 838]) {
    await assertPrivate(`The maximum level managers can give is ${level}.`, '/leveling max-level', {
      level,
    })
    assert.equal((await settings()).maxLevel, level)
  }
})

test('/leveling status shows every setting, also ones from the web panel', { skip }, async () => {
  await command('/leveling status')
  await changeInPanel({
    enabled: true,
    xpMin: 5,
    xpMax: 9,
    cooldownSeconds: 30,
    announceMode: 'fixed',
    announceChannelId: LEVELS,
    message: 'Nice, {user}',
    excludedChannelIds: [CHAT],
    excludedRoleIds: ['6'],
    rewards: [{ level: 5, roleId: '1' }],
    rewardMode: 'highestOnly',
    maxLevel: 80,
  })
  const reply = await command('/leveling status')
  assert.equal(reply.isPrivate, true)
  assert.deepEqual(values(reply), {
    Status: 'Enabled',
    'XP per message': '5 to 9',
    Cooldown: '30 s',
    'Level-up messages': `<#${LEVELS}>`,
    'Reward mode': 'Highest only',
    'Maximum level': '80',
    'Excluded channels': `<#${CHAT}>`,
    'Excluded roles': '<@&6>',
  })
  assert.equal(
    reply.embed.description,
    '**Rewards**\nLevel 5: <@&1>\n\n**Level-up message**\nNice, {user}'
  )
})

test('/leveling status flags everything that does not work', { skip }, async () => {
  const deny = { id: GUILD, type: 0, allow: '0', deny: String(Flags.SendMessages) }
  guild.channels.cache.get(LEVELS)._patch({ permission_overwrites: [deny] })
  await updateLevelingAsync(GUILD, {
    announceMode: 'fixed',
    announceChannelId: LEVELS,
    excludedChannelIds: ['998'],
    excludedRoleIds: ['997'],
    rewards: [
      { level: 1, roleId: '999' },
      { level: 2, roleId: '4' },
      { level: 3, roleId: '11' },
    ],
  })
  const reply = await command('/leveling status')
  assert.equal(values(reply)['Level-up messages'], `<#${LEVELS}> (doesn't let me post)`)
  assert.equal(values(reply)['Excluded channels'], '<#998> (was deleted)')
  assert.equal(values(reply)['Excluded roles'], '<@&997> (was deleted)')
  assert.match(reply.embed.description, /Level 1: <@&999> \(was deleted\)/)
  assert.match(reply.embed.description, /Level 2: <@&4> \(is managed/)
  assert.match(reply.embed.description, /Level 3: <@&11> \(is not below my role\)/)

  await updateLevelingAsync(GUILD, { announceChannelId: '996' })
  guild.roles.cache.get('10').permissions = guild.roles.cache.get('1').permissions
  const broken = await command('/leveling status')
  assert.equal(values(broken)['Level-up messages'], '<#996> (was deleted)')
  assert.match(broken.embed.description, /I don't have Manage Roles/)
})

test('/leveling status fits in an embed with every list full', { skip }, async () => {
  const ids = Array.from({ length: 25 }, (_, i) => String(10n ** 19n + BigInt(i)))
  for (const id of ids) guild.roles._add(role(id, 1, { managed: true }))
  await updateLevelingAsync(GUILD, {
    message: 'x'.repeat(2000),
    announceMode: 'fixed',
    announceChannelId: ids[0],
    excludedChannelIds: ids,
    excludedRoleIds: ids.map((id) => `2${id.slice(1)}`),
    rewards: ids.map((roleId, i) => ({ level: 476 + i, roleId })),
  })
  guild.roles.cache.get('10').permissions = guild.roles.cache.get('1').permissions
  const { embed } = await command('/leveling status')
  assert.ok(embed.description.length <= 4096)
  assert.ok(embed.fields.every(({ value }) => value.length <= 1024))
  assert.ok(embedLength(embed) <= 6000)
  for (const id of ids) assert.ok(embed.description.includes(id))
})

test('/leveling says when MongoDB is down, and changes nothing', async () => {
  if (!skip) await turnOn()
  await whileMongoIsDown(async () => {
    await assertPrivate(UNAVAILABLE, '/leveling status')
    await assertPrivate(UNAVAILABLE, '/leveling toggle', { enabled: false })
  })
  if (!skip) assert.equal((await settings()).enabled, true)
})

test('/leveling does not report a failed save as success', { skip }, async (t) => {
  await turnOn()
  t.mock.method(GuildSettings, 'findOneAndUpdate', async () => {
    throw new Error('MongoDB said no')
  })
  await assertPrivate(UNAVAILABLE, '/leveling toggle', { enabled: false })
  assert.deepEqual([(await settings()).enabled, storedBackup().enabled], [true, true])
})

test('/xp add, remove and set change XP between 0 and one billion', { skip }, async () => {
  await turnOn()
  const change = (name, amount) => [`/xp ${name}`, { user: USER, amount }]
  await assertPrivate('user300 now has 300 XP and is level 2.', ...change('add', 300))
  await assertPrivate('user300 now has 1,300 XP and is level 5.', ...change('add', 1000))
  await assertPrivate('user300 now has 1,200 XP and is level 5.', ...change('remove', 100))
  await assertPrivate('user300 now has 0 XP and is level 0.', ...change('remove', 5000))
  await assertPrivate('user300 now has 999 XP and is level 4.', ...change('set', 999))
  const max = 1_000_000_000
  const { content } = await command(...change('add', max))
  assert.match(content, /^user300 now has 1,000,000,000 XP and is level \d+\.$/)
  assert.equal(await xpOf(), max)
  await assertPrivate('user300 now has 0 XP and is level 0.', ...change('set', 0))
  assert.equal(await xpOf(), 0)
})

test('/xp changes that arrive together with messages lose nothing', { skip }, async () => {
  await earn(1, { announceMode: 'off' })
  for (let i = 0; i < 10; i++) {
    startCommand('/xp add', { user: USER, amount: 100 })
    receive()
  }
  await settled()
  assert.deepEqual([await xpOf(), await MemberLevel.countDocuments(), errors], [1010, 1, []])
})

test('/xp updates reward roles without a level-up message', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  await command('/xp add', { user: USER, amount: 800 })
  assert.deepEqual(rolesOf(), ['1', '2', '3'])
  await command('/xp set', { user: USER, amount: 300 })
  assert.deepEqual(rolesOf(), ['1', '2'])
  await command('/xp remove', { user: USER, amount: 100 })
  assert.deepEqual(rolesOf(), ['1'])
  await command('/xp reset', { user: USER })
  assert.deepEqual(rolesOf(), [])
  assert.deepEqual(posts, [])
})

const LEVEL_500 = 213_996_250
const LEVEL_838 = 996_664_825
const levels = (name, amount) => [`/xp ${name}`, { user: USER, amount, unit: 'levels' }]
const nowHas = (xp, level) =>
  `user300 now has ${xp.toLocaleString('en-US')} XP and is level ${level}.`

test('/xp with levels lands at the start of the new level', { skip }, async () => {
  await turnOn()
  await assertPrivate(nowHas(100, 1), ...levels('add', 1))
  for (const [xp, name, amount, after, level] of [
    [99, 'add', 1, 100, 1],
    [100, 'add', 1, 255, 2],
    [254, 'add', 1, 255, 2],
    [254, 'add', 4, 1150, 5],
    [255, 'remove', 1, 100, 1],
    [254, 'remove', 1, 0, 0],
    [50, 'remove', 1, 0, 0],
    [1200, 'remove', 1_000_000_000, 0, 0],
    [1200, 'set', 5, 1150, 5],
    [50, 'set', 2, 255, 2],
    [1200, 'set', 0, 0, 0],
  ]) {
    await command('/xp set', { user: USER, amount: xp })
    await assertPrivate(nowHas(after, level), ...levels(name, amount))
    assert.equal(await xpOf(), after, `${name} ${amount} at ${xp} XP`)
  }
})

test('/xp with the unit XP is the same as without a unit', { skip }, async () => {
  await turnOn()
  await assertPrivate(nowHas(300, 2), '/xp add', { user: USER, amount: 300, unit: 'xp' })
})

test('/xp stops at the maximum level and never lowers someone past it', { skip }, async () => {
  await turnOn()
  await assertPrivate(nowHas(LEVEL_500, 500), ...levels('set', 500))
  await assertPrivate(nowHas(LEVEL_500, 500), ...levels('add', 1))

  await changeInPanel({ maxLevel: 5 })
  const refused = 'The maximum level you can set is 5. Change it with `/leveling max-level`.'
  await assertPrivate(refused, ...levels('set', 6))
  assert.equal(await xpOf(), LEVEL_500)
  await assertPrivate(nowHas(LEVEL_500, 500), ...levels('add', 10))
  await assertPrivate(nowHas(212_726_195, 499), ...levels('remove', 1))

  await command('/xp set', { user: USER, amount: 1200 })
  await assertPrivate(nowHas(1200, 5), ...levels('add', 1))
  await command('/xp set', { user: USER, amount: 800 })
  await assertPrivate(nowHas(1150, 5), ...levels('add', 10))
  await assertPrivate(nowHas(1650, 6), '/xp add', { user: USER, amount: 500 })
})

test('/xp can give level 838, the highest under one billion XP', { skip }, async () => {
  await turnOn({ maxLevel: 838 })
  await assertPrivate(nowHas(LEVEL_838, 838), ...levels('set', 838))
  await command('/xp set', { user: USER, amount: 0 })
  await assertPrivate(nowHas(LEVEL_838, 838), ...levels('add', 1_000_000_000))
})

test('chatting passes the maximum level', { skip }, async () => {
  await earn(200, { maxLevel: 1, announceMode: 'off' })
  await command(...levels('set', 1))
  await say()
  assert.equal(await xpOf(), 300)
})

test('level changes that arrive together with messages lose nothing', { skip }, async () => {
  await earn(1, { announceMode: 'off' })
  for (let i = 0; i < 10; i++) {
    startCommand(...levels('add', 1))
    receive()
  }
  await settled()
  const { level, into } = getLevelProgress(await xpOf())
  assert.equal(level, 10)
  assert.ok(into <= 10)
  assert.deepEqual([await MemberLevel.countDocuments(), errors], [1, []])
  await say()
  assert.equal(getLevelProgress(await xpOf()).into, into + 1)
})

test('/xp with levels updates reward roles without a level-up message', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  await command(...levels('add', 4))
  assert.deepEqual(rolesOf(), ['1', '2', '3'])
  await command(...levels('remove', 2))
  assert.deepEqual(rolesOf(), ['1', '2'])
  await command(...levels('set', 1))
  assert.deepEqual(rolesOf(), ['1'])
  assert.deepEqual(posts, [])
})

const changeOnWebsite = (wasLowered) =>
  scheduleJob({
    type: 'leveling-rewards',
    guildId: GUILD,
    runAt: new Date(),
    status: 'pending',
    data: { userId: USER, wasLowered },
  })
const jobsLeft = () => ScheduledJob.countDocuments()

test('a change on the website updates the reward roles', { skip }, async () => {
  for (const [rewardMode, raised, lowered] of [
    ['keepAll', ['1', '2', '3'], ['1']],
    ['highestOnly', ['3'], ['1']],
  ]) {
    await turnOn({ rewards: REWARDS, rewardMode })
    giveRoles([])
    await MemberLevel.deleteMany()
    await giveXp(800)
    await changeOnWebsite(false)
    await runDueJobs(client)
    assert.deepEqual(rolesOf(), raised, rewardMode)

    await MemberLevel.updateOne({ userId: USER }, { xp: 100 })
    await changeOnWebsite(true)
    await changeOnWebsite(true)
    await runDueJobs(client)
    assert.deepEqual(rolesOf(), lowered, rewardMode)

    await MemberLevel.deleteMany()
    await changeOnWebsite(true)
    await runDueJobs(client)
    assert.deepEqual(rolesOf(), [], rewardMode)
  }
  assert.deepEqual([posts, await jobsLeft(), warnings], [[], 0, []])
})

test('raising XP on the website keeps a higher role given by hand', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  giveRoles(['6'])
  await giveXp(100)
  await changeOnWebsite(false)
  await runDueJobs(client)
  assert.deepEqual(rolesOf(), ['1', '6'])
})

test('a website change does nothing for a member who left', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  await giveXp(800)
  inDiscord.delete(USER)
  await leave()
  await changeOnWebsite(false)
  await runDueJobs(client)
  assert.deepEqual([rolesOf(), await jobsLeft(), warnings], [[], 0, []])
})

test('a website change does nothing while leveling is off', { skip }, async () => {
  await updateLevelingAsync(GUILD, { rewards: REWARDS })
  await giveXp(800)
  await changeOnWebsite(false)
  await runDueJobs(client)
  assert.deepEqual([rolesOf(), await jobsLeft()], [[], 0])
})

test('a website change waits while the server is unavailable', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  await giveXp(800)
  await changeOnWebsite(false)
  guild.available = false
  for (let i = 0; i < 5; i++) await runCleanup()
  assert.deepEqual([rolesOf(), await jobsLeft()], [[], 1])
  guild.available = true
  await runCleanup()
  assert.deepEqual([rolesOf(), await jobsLeft()], [['1', '2', '3'], 0])
})

test('a website change is tried again when Discord refuses a role change', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  giveRoles(['6'])
  await giveXp(800)
  await changeOnWebsite(true)
  const { put, delete: remove } = client.rest
  const fail = async () => {
    throw new Error('Discord said no')
  }
  client.rest.put = async (route) => (route.endsWith('/1') ? fail() : put(route))
  client.rest.delete = fail
  await runDueJobs(client)
  assert.deepEqual([rolesOf(), await jobsLeft()], [['2', '3', '6'], 1])
  Object.assign(client.rest, { put, delete: remove })
  await runCleanup()
  assert.deepEqual([rolesOf(), await jobsLeft()], [['1', '2', '3'], 0])
})

test('a website change is tried again when Discord does not answer', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  await giveXp(800)
  await changeOnWebsite(false)
  const { get } = client.rest
  client.rest.get = async () => {
    throw new Error('Discord is down')
  }
  await runDueJobs(client)
  assert.deepEqual([rolesOf(), await jobsLeft()], [[], 1])
  client.rest.get = get
  await runCleanup()
  assert.deepEqual([rolesOf(), await jobsLeft()], [['1', '2', '3'], 0])
})

test('lowering XP while reward roles are being given leaves none behind', { skip }, async () => {
  await earn(800, { rewards: REWARDS })
  const { put } = client.rest
  let finishGrant
  const grantMayFinish = new Promise((resolve) => (finishGrant = resolve))
  const grantStarted = new Promise((resolve) => {
    client.rest.put = async (route) => {
      if (route.endsWith('/2')) {
        resolve()
        await grantMayFinish
      }
      return put(route)
    }
  })
  receive()
  await grantStarted
  startCommand('/xp set', { user: USER, amount: 0 })
  while (replies.length === 0) await new Promise(setImmediate)
  await waitForOverlap()
  finishGrant()
  await settled()
  assert.deepEqual(rolesOf(), [])
})

test('lowering XP removes a role that the bot has not seen yet', { skip }, async () => {
  memberUpdatesArrive = false
  await earn(100, { rewards: REWARDS })
  await say()
  assert.deepEqual(rolesOf(), ['1'])
  await command('/xp set', { user: USER, amount: 0 })
  assert.deepEqual(rolesOf(), [])
})

test('a level-up gives no roles if the XP was lowered in the meantime', { skip }, async (t) => {
  await earn(800, { rewards: REWARDS })
  const { findOneAndUpdate } = MemberLevel
  let finishAward
  const awardMayFinish = new Promise((resolve) => (finishAward = resolve))
  const awardSaved = new Promise((resolve) => {
    t.mock.method(
      MemberLevel,
      'findOneAndUpdate',
      async (...args) => {
        const before = await findOneAndUpdate.apply(MemberLevel, args)
        resolve()
        await awardMayFinish
        return before
      },
      { times: 1 }
    )
  })
  receive()
  await awardSaved
  startCommand('/xp set', { user: USER, amount: 0 })
  await waitForOverlap()
  finishAward()
  await settled()
  assert.equal(await xpOf(), 0)
  assert.deepEqual(rolesOf(), [])
})

test('/xp add keeps a higher reward role that was given by hand', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  giveRoles(['6'])
  await command('/xp add', { user: USER, amount: 300 })
  assert.deepEqual(rolesOf(), ['1', '2', '6'])
  await command('/xp remove', { user: USER, amount: 1 })
  assert.deepEqual(rolesOf(), ['1', '2'])
})

test('lowering XP gives the right role with highest only', { skip }, async () => {
  await turnOn({ rewards: REWARDS, rewardMode: 'highestOnly' })
  await command('/xp set', { user: USER, amount: 800 })
  assert.deepEqual(rolesOf(), ['3'])
  await command('/xp set', { user: USER, amount: 300 })
  assert.deepEqual(rolesOf(), ['2'])
})

test('lowering XP keeps a role that is also linked to a lower level', { skip }, async () => {
  await turnOn({ rewards: [...REWARDS.slice(0, 2), { level: 4, roleId: '1' }] })
  await command('/xp set', { user: USER, amount: 800 })
  await command('/xp set', { user: USER, amount: 100 })
  assert.deepEqual(rolesOf(), ['1'])
})

test('/xp refuses bots and users who are not in the server', { skip }, async () => {
  await turnOn()
  await giveXp(300, '399', { inGuild: false })
  for (const name of ['add', 'remove', 'set']) {
    const path = `/xp ${name}`
    await assertPrivate("Bots can't earn XP.", path, { user: BOT, amount: 5 })
    await assertPrivate("user399 isn't in this server.", path, { user: '399', amount: 5 })
  }
  await assertPrivate("Bots can't earn XP.", '/xp reset', { user: BOT })
  assert.deepEqual([await xpOf('399'), await xpOf(BOT)], [300, null])
})

test('/xp reset also works for a member who left', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  await giveXp(300, '399', { inGuild: false })
  await assertPrivate('The XP of user399 was reset.', '/xp reset', { user: '399' })
  await assertPrivate("user399 hasn't earned any XP yet.", '/xp reset', { user: '399' })
  assert.deepEqual([await xpOf('399'), errors, warnings], [null, [], []])
})

test('/xp needs leveling to be on', { skip }, async () => {
  await giveXp(300)
  await assertPrivate(OFF, '/xp add', { user: USER, amount: 5 })
  await assertPrivate(OFF, '/xp reset', { user: USER })
  await assertPrivate(OFF, '/xp reset')
  assert.equal(await xpOf(), 300)
})

test('/xp says when MongoDB is down', async () => {
  await whileMongoIsDown(async () => {
    await assertPrivate(UNAVAILABLE, '/xp add', { user: USER, amount: 5 })
    await assertPrivate(UNAVAILABLE, '/xp reset')
  })
})

const click = (customId, userId = ADMIN) =>
  client.actions.InteractionCreate.handle({
    ...interactionData(userId),
    type: 3,
    message: { id: REPLY, channel_id: CHAT, author: { id: BOT } },
    data: { custom_id: customId, component_type: 2 },
  })
async function startReset() {
  startCommand('/xp reset')
  while (replies.length === 0) await new Promise(setImmediate)
  await new Promise(setImmediate)
  const [question] = replies
  assert.equal(question.isPrivate, true)
  assert.match(question.content, /every member/)
  assert.deepEqual(
    question.components[0].components.map(({ label }) => label),
    ['Delete all XP', 'Cancel']
  )
  const [confirm, cancel] = question.components[0].components
  return { confirm: confirm.custom_id, cancel: cancel.custom_id }
}

test('/xp reset for the whole server deletes all XP and reward roles', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  await MemberLevel.create({ guildId: '1', userId: USER, xp: 50 })
  await giveXp(300)
  await giveXp(100, ADMIN)
  await giveXp(99, OWNER)
  await giveXp(500, '399', { inGuild: false })
  const unseen = Array.from({ length: 120 }, (_, i) => String(40_000 + i))
  for (const id of unseen) {
    inDiscord.add(id)
    discordRoles.set(id, ['1'])
  }
  await MemberLevel.insertMany(unseen.map((userId) => ({ guildId: GUILD, userId, xp: 100 })))
  giveRoles(['1', '2'])
  giveRoles(['1', '6'], ADMIN)
  giveRoles(['3'], OWNER)

  const { confirm } = await startReset()
  click(confirm)
  await settled()
  assert.deepEqual([replies[1].content, replies[1].components], ['All XP was deleted.', []])
  assert.equal(await MemberLevel.countDocuments({ guildId: GUILD }), 0)
  assert.equal(await MemberLevel.countDocuments({ guildId: '1' }), 1)
  assert.deepEqual([rolesOf(USER), rolesOf(ADMIN)], [[], []])
  assert.deepEqual(rolesOf(OWNER), ['3'], 'never reached a reward level')
  assert.ok(unseen.every((id) => rolesOf(id).length === 0))
  assert.deepEqual(chunkRequests, [100, 22])
  assert.deepEqual(errors, [])
})

test('a member who earns XP again during the reset keeps the new role', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  await giveXp(300)
  giveRoles(['1', '2'])
  const { send } = client.ws.shards.get(0)
  client.ws.shards.get(0).send = async (packet) => {
    await giveXp(100)
    send(packet)
  }
  const { confirm } = await startReset()
  click(confirm)
  await settled()
  assert.deepEqual(rolesOf(), ['1'])
})

test('only the admin who asked can confirm the reset', { skip }, async () => {
  await turnOn()
  await giveXp(300)
  const { confirm, cancel } = await startReset()
  click(confirm, OWNER)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual([await xpOf(), replies.length], [300, 1])
  click(cancel)
  await settled()
  assert.deepEqual([await xpOf(), replies[1].content], [300, 'Cancelled. No XP was deleted.'])
})

test('a reset that is not confirmed in time does nothing', { skip }, async (t) => {
  await turnOn()
  await giveXp(300)
  // The same collector with a shorter wait, because discord.js keeps its own setTimeout
  const { createMessageComponentCollector } = Message.prototype
  let waited
  t.mock.method(Message.prototype, 'createMessageComponentCollector', function (options) {
    waited = options.time
    return createMessageComponentCollector.call(this, { ...options, time: 20 })
  })
  const { confirm } = await startReset()
  await settled()
  assert.equal(waited, 60_000)
  assert.deepEqual(
    [replies[1].content, replies[1].components],
    ['This took too long. No XP was deleted.', []]
  )
  click(confirm)
  await settled()
  assert.equal(await xpOf(), 300)
})

test('a reset while MongoDB is down says so', { skip }, async () => {
  await turnOn()
  await giveXp(300)
  const { confirm } = await startReset()
  await whileMongoIsDown(async () => {
    click(confirm)
    await settled()
  })
  assert.deepEqual([replies[1].content, replies[1].components], [UNAVAILABLE, []])
  assert.equal(await xpOf(), 300)
})

test('XP and reward roles match when a member levels up during the reset', { skip }, async (t) => {
  await earn(20, { rewards: REWARDS })
  await giveXp(85)
  const { confirm } = await startReset()
  const deletion = holdCalls(t, MemberLevel, 'deleteMany')
  click(confirm)
  await deletion.started
  await finishOnly(() => receive())
  deletion.release()
  await settled()
  const { level } = getLevelProgress((await xpOf()) ?? 0)
  assert.equal(rolesOf().includes('1'), level >= 1)
})

test('the confirmation is acknowledged before any XP is deleted', { skip }, async (t) => {
  await turnOn()
  await giveXp(300)
  const { confirm } = await startReset()
  acknowledgements = []
  const settingsRead = holdCalls(t, GuildSettings, 'findOne')
  click(confirm)
  await settingsRead.started
  const beforeDatabase = [...acknowledgements]
  settingsRead.release()
  await settled()
  assert.deepEqual(beforeDatabase, [InteractionResponseType.DeferredMessageUpdate])
  assert.equal(await xpOf(), null)
})

test('reward roles are removed even if the reset result cannot be shown', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  await giveXp(300)
  giveRoles(['1', '2'])
  const { confirm } = await startReset()
  const { patch, post } = client.rest
  const failForReplies = (send) => async (route, options) => {
    if (options.body?.content === 'All XP was deleted.' || options.body?.data?.content) {
      throw new Error('Discord said no')
    }
    return send(route, options)
  }
  client.rest.patch = failForReplies(patch)
  client.rest.post = failForReplies(post)
  click(confirm)
  await settled()
  assert.deepEqual([await xpOf(), rolesOf()], [null, []])
})

test('/xp reset tries again to remove roles that Discord kept', { skip }, async () => {
  await turnOn({ rewards: REWARDS })
  await giveXp(300)
  giveRoles(['1', '2'])
  const { delete: remove } = client.rest
  client.rest.delete = async (route) => {
    if (route.startsWith('/guilds')) throw new Error('Discord said no')
    return remove(route)
  }
  await command('/xp reset', { user: USER })
  assert.deepEqual(rolesOf(), ['1', '2'])
  client.rest.delete = remove
  await command('/xp reset', { user: USER })
  assert.deepEqual(rolesOf(), [])
})

test('two reward changes at the same time are both kept', { skip }, async () => {
  await turnOn()
  startCommand('/leveling reward-set', { level: 1, role: '1' }, OWNER)
  startCommand('/leveling reward-set', { level: 2, role: '2' }, OWNER)
  await settled()
  assert.deepEqual((await getLevelingAsync(GUILD)).rewards, REWARDS.slice(0, 2))
})

test('a member is never ahead of themselves in the ranking', { skip }, async (t) => {
  await earn(10)
  await giveXp(100)
  const count = holdCalls(t, MemberLevel, 'countDocuments')
  startCommand('/rank', { user: USER })
  await count.started
  await finishOnly(() => receive())
  count.release()
  await settled()
  const position = replies.at(-1).embed.fields.find(({ name }) => name === 'Position')
  assert.equal(position.value, '#1')
})

test('every command answers Discord before it uses leveling data', { skip }, async (t) => {
  await turnOn()
  await giveXp(300)
  for (const [path, values, isPrivate] of [
    ['/rank', { user: USER }, false],
    ['/leaderboard', {}, false],
    ['/xp add', { user: USER, amount: 5 }, true],
    ['/leveling status', {}, true],
  ]) {
    acknowledgements = []
    const reply = await command(path, values)
    assert.deepEqual(
      acknowledgements,
      [InteractionResponseType.DeferredChannelMessageWithSource],
      path
    )
    assert.equal(reply.isPrivate, isPrivate, path)
  }
})
