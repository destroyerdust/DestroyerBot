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
process.env.MONGO_DATABASE_NAME = 'destroyerbot_giveaway_test'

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
const { getGiveawayAsync, updateGiveawayAsync } = require('../utils/guildSettings')
const { runMigration } = require('../utils/migrateToMongoDB')
const Giveaway = require('../models/Giveaway')
const GiveawayEntry = require('../models/GiveawayEntry')
const GuildSettings = require('../models/GuildSettings')
const {
  ApplicationCommandOptionType: OptionType,
  Client,
  Collection,
  InteractionResponseType,
  Partials,
  PermissionFlagsBits: Flags,
  RESTJSONErrorCodes,
} = require('discord.js')
const commands = ['giveaway-settings'].map((file) => require(`../commands/admin/${file}`))
const eventFiles = ['guildDelete', 'interactionCreate'].map((file) => require(`../events/${file}`))

const GUILD = '1000'
const BOT = '200'
const OWNER = '201'
const ADMIN = '202'
const HOST = '203'
const USER = '300'
const FRIEND = '301'
const THIRD = '302'
const CHAT = '500'
const PRIZES = '501'
const LOCKED = '502'
const THREAD = '503'
const HOST_ROLE = '5'
const REQUIRED_ROLE = '1'
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const NOW = Date.parse('2027-06-15T12:00:00Z')

const UNAVAILABLE = 'Giveaways are unavailable right now. Try again later.'
const NOT_A_HOST = "You don't have permission to run giveaways."

before(async () => {
  if (skip) return
  await connectToDatabase()
  await Promise.all([Giveaway.init(), GiveawayEntry.init()])
})
after(async () => {
  if (!skip) await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})

let client
let guild
let running
let posts // Messages in the channels of the server, by ID
let directMessages
let memberRoles
let inDiscord
let replies
let deferredFlags
let suggestions
let refuse // Gets each request, and returns the error that Discord answers with

const role = (id, position, extra = {}) => ({
  id,
  name: `role ${id}`,
  position,
  permissions: '0',
  managed: false,
  ...extra,
})
const memberData = (id, joinedAt = '2026-01-01T00:00:00.000Z') => ({
  user: { id, username: `user${id}`, bot: id === BOT },
  roles: memberRoles.get(id) ?? [],
  joined_at: joinedAt,
  pending: false,
})
const channel = (id, type = 0, denied = '0') => ({
  id,
  type,
  name: `channel${id}`,
  permission_overwrites: [{ id: GUILD, type: 0, allow: '0', deny: String(denied) }],
})
const guildData = () => ({
  id: GUILD,
  name: 'Test server',
  owner_id: OWNER,
  member_count: 7,
  shardId: 0,
  channels: [channel(CHAT), channel(PRIZES), channel(LOCKED, 0, Flags.EmbedLinks)],
  threads: [{ id: THREAD, type: 11, name: 'thread', parent_id: CHAT, thread_metadata: {} }],
  roles: [
    role(GUILD, 0, {
      permissions: String(
        Flags.ViewChannel | Flags.SendMessages | Flags.EmbedLinks | Flags.ReadMessageHistory
      ),
    }),
    role(REQUIRED_ROLE, 1),
    role(HOST_ROLE, 5),
    role('6', 6, { permissions: String(Flags.ManageGuild) }),
    role('10', 10),
  ],
  members: [BOT, OWNER, ADMIN, HOST, USER, FRIEND, THIRD].map((id) => memberData(id)),
})

const discordError = (code) => Object.assign(new Error(`Discord error ${code}`), { code })

let lastId = 9000
const nextId = () => String(++lastId)

// A small Discord: posts change only through the requests that the bot sends
function answerRequests() {
  const respond = (method, handler) => {
    client.rest[method] = async (route, { body } = {}) => {
      const error = await refuse(`${method} ${route}`, body)
      if (error) throw error
      return handler(route.split('/').slice(1), body)
    }
  }
  const message = (id, channelId) => ({ id, channel_id: channelId, author: { id: BOT } })
  const saveReply = ({ content, embeds, components, flags }) => {
    replies.push({ content, embed: embeds?.[0], components, isPrivate: flags === 64 })
    return message(nextId(), CHAT)
  }
  const findPost = (id) => {
    if (!posts.has(id)) throw discordError(RESTJSONErrorCodes.UnknownMessage)
    return posts.get(id)
  }
  respond('get', ([, channelId, , id]) => {
    findPost(id)
    return message(id, channelId)
  })
  respond('patch', ([kind, channelId, , id], body) => {
    if (kind === 'webhooks') return saveReply({ ...body, flags: deferredFlags })
    Object.assign(findPost(id), body)
    return message(id, channelId)
  })
  respond('post', ([kind, channelId], body) => {
    if (kind === 'webhooks') return saveReply(body)
    if (kind === 'interactions') {
      if (body.type === InteractionResponseType.ApplicationCommandAutocompleteResult) {
        suggestions = body.data.choices
      }
      // A button that updates its message only exists on a private answer
      const isUpdate = body.type === InteractionResponseType.DeferredMessageUpdate
      deferredFlags = isUpdate ? 64 : body.data?.flags
      return
    }
    if (kind === 'users') {
      return { id: `dm${body.recipient_id}`, type: 1, recipients: [{ id: body.recipient_id }] }
    }
    if (channelId.startsWith('dm')) {
      directMessages.push({ userId: channelId.slice(2), ...body })
      return message(nextId(), channelId)
    }
    // Discord returns the first message if the same nonce is sent again
    const same = [...posts].find(([, post]) => body.enforce_nonce && post.nonce === body.nonce)
    const id = same?.[0] ?? nextId()
    if (!same) posts.set(id, { channelId, ...body })
    return message(id, channelId)
  })
  const send = ({ d }) =>
    setImmediate(() =>
      client.ws.handlePacket({
        t: 'GUILD_MEMBERS_CHUNK',
        d: {
          guild_id: GUILD,
          nonce: d.nonce,
          members: d.user_ids.filter((id) => inDiscord.has(id)).map((id) => memberData(id)),
          not_found: d.user_ids.filter((id) => !inDiscord.has(id)),
          chunk_index: 0,
          chunk_count: 1,
        },
      })
    )
  client.ws.shards.set(0, { id: 0, send })
}

const at = (time) => mock.timers.setTime(time)

beforeEach(async () => {
  mock.timers.reset()
  mock.timers.enable({ apis: ['Date'], now: NOW })
  warnings = []
  errors = []
  backup = '{}'
  running = []
  posts = new Map()
  directMessages = []
  replies = []
  refuse = noop
  memberRoles = new Map([
    [BOT, ['10']],
    [ADMIN, ['6']],
    [HOST, [HOST_ROLE]],
  ])
  inDiscord = new Set([BOT, OWNER, ADMIN, HOST, USER, FRIEND, THIRD])
  startBot()
  if (!skip) {
    await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany()))
  }
})

function startBot() {
  client = new Client({ intents: [], partials: [Partials.GuildMember] })
  client.user = { id: BOT }
  client.commands = new Collection(commands.map((command) => [command.data.name, command]))
  guild = client.guilds._add(guildData())
  answerRequests()
  for (const event of eventFiles) {
    client.on(event.name, (...args) => running.push(event.execute(...args)))
  }
}

async function settled() {
  while (running.length > 0) await Promise.all(running.splice(0))
}
const interactionData = (userId, channelId = CHAT) => ({
  id: nextId(),
  application_id: BOT,
  token: 'token',
  guild_id: GUILD,
  channel: { id: channelId, type: guild.channels.cache.get(channelId).type },
  member: { ...memberData(userId), permissions: '0' },
  entitlements: [],
  authorizing_integration_owners: {},
})

/** Run `/name subcommand`, and return the last answer */
async function command(path, values = {}, { userId = ADMIN, channelId, focused } = {}) {
  const [name, subcommand] = path.split(' ')
  const { options } = client.commands
    .get(name)
    .data.toJSON()
    .options.find((option) => option.name === subcommand)
  const resolved = { roles: {}, channels: {}, users: {}, members: {} }
  const given = Object.entries(values).map(([optionName, value]) => {
    const { type } = options.find((option) => option.name === optionName)
    if (type === OptionType.Role) {
      const { name: roleName, rawPosition } = guild.roles.cache.get(value)
      resolved.roles[value] = { id: value, name: roleName, position: rawPosition }
    }
    if (type === OptionType.Channel) resolved.channels[value] = { id: value, type: 0 }
    if (type === OptionType.User) resolved.users[value] = memberData(value).user
    return { name: optionName, type, value, focused: optionName === focused }
  })
  client.actions.InteractionCreate.handle({
    ...interactionData(userId, channelId),
    type: focused ? 4 : 2,
    data: {
      id: '1',
      name,
      type: 1,
      options: [{ name: subcommand, type: 1, options: given }],
      resolved,
    },
  })
  await settled()
  const answer = replies.at(-1)
  if (!focused) assert.ok(answer.isPrivate, 'every answer is private')
  return answer
}
const say = async (...args) => (await command(...args)).content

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
  assert.deepEqual(JSON.parse(backup)[GUILD].giveaway.hostRoleIds, ['6'])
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

test('the settings command says so while MongoDB is down', { skip }, async () => {
  await whileMongoIsDown(async () => {
    assert.equal(await changeHostRole('add'), UNAVAILABLE)
    assert.equal(await say('giveaway-settings dm-winners', { enabled: true }), UNAVAILABLE)
  })
})

test('giveaway settings survive the migration from JSON', { skip }, async () => {
  const giveaway = { hostRoleIds: [HOST_ROLE], dmWinners: true }
  backup = JSON.stringify({ [GUILD]: { giveaway } })
  await runMigration()
  assert.deepEqual(await getGiveawayAsync(GUILD), giveaway)
})

test('only the settings command needs Manage Server, and only servers have both', () => {
  const settings = client.commands.get('giveaway-settings').data.toJSON()
  assert.equal(settings.default_member_permissions, String(Flags.ManageGuild))
  assert.deepEqual(settings.contexts, [0])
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
