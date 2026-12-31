const { after, before, beforeEach, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')

// Atomic updates can only be proven against a real MongoDB. CI provides one.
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

// guildSettings.js keeps its backup in data/. Use a copy in memory, not the real file.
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
const { runDueJobs, scheduleJob } = require('../utils/scheduler')
const { catchUp, getLevelProgress } = require('../utils/leveling')
const GuildSettings = require('../models/GuildSettings')
const MemberLevel = require('../models/MemberLevel')
const ScheduledJob = require('../models/ScheduledJob')
const { Client, MessageType, Partials, PermissionFlagsBits: Flags } = require('discord.js')
const eventFiles = [
  'guildMemberAdd',
  'guildMemberAddAutorole',
  'guildMemberUpdate',
  'guildMemberRemove',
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
}

before(async () => {
  if (!skip) await connectToDatabase()
})
after(async () => {
  if (!skip) await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})

// The settings cache outlives a test, so every test uses a new server
let GUILD = '1000'
let client
let guild
let running
let posts
let discordRoles
let gateway
let inDiscord
let chunkRequests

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
  joined_at: new Date().toISOString(),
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

// Discord's side: which roles everyone has, and what was posted
function answerRequests() {
  const change = (userId, roles) => {
    discordRoles.set(userId, roles)
    if (gateway) guild.members.cache.get(userId)?._patch({ roles })
    return { roles }
  }
  const has = (userId) =>
    discordRoles.get(userId) ?? [...(guild.members.cache.get(userId)?._roles ?? [])]
  const parts = (route) => route.split('/').slice(4)
  client.rest.put = async (route) => {
    const [userId, , roleId] = parts(route)
    change(userId, [...new Set([...has(userId), roleId])])
  }
  client.rest.delete = async (route) => {
    const [userId, , roleId] = parts(route)
    change(
      userId,
      has(userId).filter((id) => id !== roleId)
    )
  }
  client.rest.patch = async (route, { body }) =>
    change(
      parts(route)[0],
      body.roles.filter((id) => id !== GUILD)
    )
  // Discord answers a request for members with the ones that are in the server
  const send = ({ d }) => {
    chunkRequests.push(d.user_ids.length)
    setImmediate(() =>
      client.ws.handlePacket({
        t: 'GUILD_MEMBERS_CHUNK',
        d: {
          guild_id: d.guild_id,
          nonce: d.nonce,
          members: d.user_ids.filter((id) => inDiscord.has(id)).map((id) => memberData(id)),
          not_found: d.user_ids.filter((id) => !inDiscord.has(id)),
          chunk_index: 0,
          chunk_count: 1,
        },
      })
    )
  }
  client.ws.shards.set(0, { id: 0, send })
  client.rest.post = async (route, { body }) => {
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
  gateway = true
  inDiscord = new Set([BOT, OWNER, ADMIN, USER])
  chunkRequests = []
  client = new Client({ intents: [], partials: [Partials.GuildMember] })
  client.user = { id: BOT }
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
    member: { roles: [...(member?._roles ?? [])], joined_at: new Date().toISOString() },
    ...extra,
  })
}
async function say(message) {
  receive(message)
  await settled()
}
const turnOn = (changes) => updateLevelingAsync(GUILD, { enabled: true, ...changes })
// Every message earns this much
const earn = (xp, changes) => turnOn({ xpMin: xp, xpMax: xp, cooldownSeconds: 0, ...changes })
const stored = (userId = USER) => MemberLevel.findOne({ guildId: GUILD, userId })
const xpOf = async (userId) => (await stored(userId))?.xp ?? null
const giveXp = (xp, userId = USER, extra = {}) =>
  MemberLevel.create({ guildId: GUILD, userId, xp, ...extra })
const rolesOf = (userId = USER) => (discordRoles.get(userId) ?? []).toSorted()
const giveRoles = (roles, userId = USER) => guild.members.cache.get(userId)._patch({ roles })
async function leave(userId = USER) {
  client.actions.GuildMemberRemove.handle({ guild_id: GUILD, user: { id: userId } }, { status: 0 })
  await settled()
}
async function join(extra) {
  discordRoles.delete(USER)
  const member = guild.members._add(memberData(USER, [], extra))
  client.emit('guildMemberAdd', member)
  await settled()
}
async function acceptRules() {
  client.actions.GuildMemberUpdate.handle({ guild_id: GUILD, ...memberData(USER) }, { status: 0 })
  await settled()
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

// What the web panel does: it writes to MongoDB only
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
  // A channel the bot knows from another server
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
  assert.deepEqual([await inGuild(), rolesOf()], [true, []])
  await acceptRules()
  assert.deepEqual(rolesOf(), ['1', '2'])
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
    // Discord's member updates arrive late, so the bot still sees the old roles
    gateway = false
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

test('a failure in autorole or leveling does not stop the other', { skip }, async () => {
  await turnOn({ rewards: [{ level: 1, roleId: '1' }] })
  await updateAutoroleAsync(GUILD, { enabled: true, roleIds: ['2', '3'] })
  await giveXp(300)
  const { patch } = client.rest
  client.rest.patch = async () => {
    throw new Error('Discord said no')
  }
  await join()
  assert.deepEqual([rolesOf(), errors.length], [['1'], 1])
  client.rest.patch = patch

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

  // An unavailable server is not asked
  guild.available = false
  chunkRequests = []
  await catchUp(client)
  assert.deepEqual(chunkRequests, [])
})

test('starting the bot runs the check', { skip }, async (t) => {
  // The scheduler and the performance check never stop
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
  // Left over from an earlier time the bot left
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
