const { after, before, beforeEach, mock, test } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const { setTimeout: sleep } = require('node:timers/promises')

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

// The wait before a new entry count is shown. `passTenSeconds` runs it
let countTimers = []
const { setTimeout } = global
global.setTimeout = (run, ms, ...rest) =>
  ms === 10_000 ? countTimers.push(run) : setTimeout(run, ms, ...rest)

const mongoose = require('mongoose')
const { startCatchingUp } = require('../utils/catchUp')
const { connectToDatabase } = require('../utils/database')
const { getGiveawayAsync, updateGiveawayAsync } = require('../utils/guildSettings')
const { catchUp, shuffle } = require('../utils/giveaway')
const { runMigration } = require('../utils/migrateToMongoDB')
const { runDueJobs } = require('../utils/scheduler')
const Giveaway = require('../models/Giveaway')
const GiveawayEntry = require('../models/GiveawayEntry')
const GuildSettings = require('../models/GuildSettings')
const ScheduledJob = require('../models/ScheduledJob')
const {
  ApplicationCommandOptionType: OptionType,
  Client,
  Collection,
  DiscordAPIError,
  InteractionResponseType,
  Partials,
  PermissionFlagsBits: Flags,
  RESTJSONErrorCodes,
  SnowflakeUtil,
} = require('discord.js')
const commands = ['giveaway', 'giveaway-settings'].map((file) =>
  require(`../commands/admin/${file}`)
)
const guildDelete = require('../events/guildDelete')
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
const ENDED = 'This giveaway has ended.'
const BAD_DURATION = 'Use a duration between 1 minute and 60 days, like 2d 6h.'
const LIMIT = 'This server already has 10 active giveaways. End one first.'
const NO_WINNER = 'No valid entries, so there is no winner.'
const NOBODY_LEFT = 'There are no other valid entries to pick from.'
const NO_WINNERS_TO_REPLACE = 'This giveaway has no winners to replace.'
const TRY_AGAIN = 'Someone else just changed this giveaway. Try again.'
const ENTERED = "You're in this giveaway. Good luck!"
const ASK_TO_LEAVE = "You're already in this giveaway. Do you want to leave it?"
const cantPostIn = (id) => `I can't post in <#${id}>. Check my permissions there.`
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

const discordError = (code) =>
  new DiscordAPIError({ code, message: `Discord error ${code}` }, code, 403, 'POST', 'url', {})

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
  countTimers = []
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

/** Click a button, and return the private answer */
async function click(customId, { userId = USER, joinedAt } = {}) {
  const from = replies.length
  client.actions.InteractionCreate.handle({
    ...interactionData(userId),
    member: { ...memberData(userId, joinedAt), permissions: '0' },
    type: 3,
    message: { id: '8000', channel_id: CHAT, author: { id: BOT } },
    data: { custom_id: customId, component_type: 2 },
  })
  await settled()
  const answers = replies.slice(from)
  assert.ok(
    answers.every(({ isPrivate }) => isPrivate),
    'every answer is private'
  )
  return answers.at(-1)
}
const enter = async ({ id }, userId, extra) =>
  (await click(`giveaway:enter:${id}`, { userId, ...extra })).content
const passTenSeconds = () => Promise.all(countTimers.splice(0).map((run) => run()))

const giveawayData = (fields) => ({
  guildId: GUILD,
  channelId: CHAT,
  hostId: ADMIN,
  prize: 'Steam key',
  endsAt: new Date(NOW + DAY),
  deleteAt: new Date(NOW + 31 * DAY),
  ...fields,
})
/** Start a giveaway with the command, and return it */
async function start(values, options) {
  const { content } = await command(
    'giveaway start',
    { prize: 'Steam key', duration: '1d', ...values },
    options
  )
  assert.match(content, /^Started /)
  return Giveaway.findOne().sort({ _id: -1 })
}
const load = ({ id }) => Giveaway.findById(id)
const entriesOf = async ({ id }) =>
  (await GiveawayEntry.find({ giveawayId: id })).map(({ userId }) => userId).toSorted()
const postOf = async (giveaway) => posts.get((await load(giveaway)).messageId)
const fieldsOf = ({ embeds: [{ fields }] }) =>
  Object.fromEntries(fields.map(({ name, value }) => [name, value]))
const buttonsOf = ({ components }) =>
  components.flatMap((row) => row.components).map(({ custom_id: id, disabled }) => [id, !!disabled])
const winnersOn = async (giveaway) => fieldsOf(await postOf(giveaway)).Winners
/** Messages that announce winners, without the posts of the giveaways themselves */
const announcements = () => [...posts.values()].filter(({ content }) => content)
const pinged = () => announcements().map(({ allowed_mentions: { users } }) => users)
const mentions = (userIds) => userIds.map((id) => `<@${id}>`).join(', ')

/** What the bot does in its next check at a time */
async function checkAt(time) {
  at(time)
  await runDueJobs(client)
}
/** Start the bot again, and let it catch up */
async function restart() {
  startBot()
  await catchUp(client)
  await runDueJobs(client)
}
const addEntries = ({ id, deleteAt }, userIds, fields) =>
  GiveawayEntry.insertMany(
    userIds.map((userId) => ({ giveawayId: id, userId, deleteAt, ...fields }))
  )
async function startWithEntries(values, userIds = [USER, FRIEND, THIRD]) {
  const giveaway = await start(values)
  await addEntries(giveaway, userIds)
  return giveaway
}
/** A giveaway that ended, with these winners */
async function endWith(winnerIds, { entries = winnerIds, ...values } = {}) {
  const giveaway = await startWithEntries({ winners: winnerIds.length, ...values }, winnerIds)
  await say('giveaway end', { giveaway: giveaway.id })
  await addEntries(
    giveaway,
    entries.filter((id) => !winnerIds.includes(id))
  )
  const ended = await load(giveaway)
  assert.deepEqual(ended.winnerIds.toSorted(), winnerIds.toSorted())
  return ended
}
const manyUsers = (count) => Array.from({ length: count }, (_, i) => String(4000 + i))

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
/** Hold back a request to Discord until `release` is called */
function holdBack(start) {
  let release
  const held = new Promise((resolve) => (release = resolve))
  const reached = new Promise((resolve) => {
    refuse = async (call) => {
      if (!call.startsWith(start)) return
      refuse = noop
      resolve()
      await held
    }
  })
  return { reached, release }
}
const jobsOf = ({ id }, type = 'giveaway-end') =>
  ScheduledJob.find({ type, 'data.giveawayId': id }).sort({ runAt: 1 })

const unix = (time) => Math.floor(time / 1000)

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
  backup = JSON.stringify({ [GUILD]: { giveaway } })
  await runMigration()
  assert.deepEqual(await getGiveawayAsync(GUILD), giveaway)
})

test('only the settings command needs Manage Server, and only servers have both', () => {
  const settings = client.commands.get('giveaway-settings').data.toJSON()
  assert.equal(settings.default_member_permissions, String(Flags.ManageGuild))
  assert.deepEqual(settings.contexts, [0])
  // Host roles must see /giveaway, so Discord can't hide it
  const giveaway = client.commands.get('giveaway').data.toJSON()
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
  const post = posts.get(giveaway.messageId)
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
  const { options } = client.commands.get('giveaway').data.toJSON().options[0]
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
  const answers = replies.map(({ content }) => content)
  assert.equal(answers.filter((content) => content.startsWith('Started')).length, 1)
  assert.equal(answers.filter((content) => content === LIMIT).length, 2)
  assert.equal(await Giveaway.countDocuments({ guildId: GUILD }), 13)
  assert.equal(posts.size, 1)
})

test('a channel where the bot cannot post is refused, and nothing is kept', { skip }, async () => {
  const startIn = (channelId) =>
    say('giveaway start', { prize: 'Key', duration: '1d', channel: channelId })
  assert.equal(await startIn(LOCKED), cantPostIn(LOCKED))
  refuse = (call) => call === `post /channels/${CHAT}/messages` && discordError(50013)
  assert.equal(await startIn(CHAT), cantPostIn(CHAT))
  // An end would come up to 60 days later, when the thread is archived and can't be edited
  assert.equal(
    await say('giveaway start', { prize: 'Key', duration: '1d' }, { channelId: THREAD }),
    'Giveaways need a text channel. Pick one with the `channel` option.'
  )
  assert.equal(await Giveaway.countDocuments(), 0)
  assert.equal(posts.size, 0)
})

test('a start that Discord does not answer is tried again, and posted once', { skip }, async () => {
  const { post } = client.rest
  let isLost = true
  client.rest.post = async (route, options) => {
    const answer = await post(route, options)
    if (!isLost || route !== `/channels/${CHAT}/messages`) return answer
    isLost = false
    throw new Error('socket hang up')
  }
  assert.equal(
    await say('giveaway start', { prize: 'Key', duration: '1d' }),
    "Discord didn't answer. I keep trying to post this giveaway, so don't start it again."
  )
  refuse = (call) => call.startsWith('post /channels') && new Error('Service Unavailable')
  await checkAt(NOW + 60 * 1000)
  assert.equal((await Giveaway.findOne()).status, 'starting')
  refuse = noop
  await checkAt(NOW + 2 * 60 * 1000)
  const { status, messageId } = await Giveaway.findOne()
  assert.equal(status, 'active')
  assert.deepEqual([...posts.keys()], [messageId])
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
  assert.deepEqual(suggestions, [], 'the prizes of hidden channels are not suggested')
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
  const [first, second] = [...posts.keys()]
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
  const answers = replies.slice(1).map(({ content }) => content)
  assert.equal(answers.filter((content) => content === ENTERED).length, 1)
  assert.equal(answers.filter((content) => content === ASK_TO_LEAVE).length, 5)
  assert.deepEqual(await entriesOf(giveaway), [USER])
})

test('the entry count is public, and updated once every 10 seconds', { skip }, async () => {
  const giveaway = await start()
  const entries = async () => fieldsOf(await postOf(giveaway)).Entries
  let edits = 0
  refuse = (call) => void (call.startsWith('patch /channels') && edits++)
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
  memberRoles.set(USER, [REQUIRED_ROLE])
  assert.equal(await enter(giveaway), ENTERED)
  memberRoles.delete(USER)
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
    assert.deepEqual(suggestions, [])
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
  refuse = (call) => call.startsWith('get /channels') && new Error('Service Unavailable')
  assert.equal(await endIt(), UNAVAILABLE)
  refuse = noop
  assert.equal(await enter(giveaway, THIRD), ENTERED, 'an end that failed closes nothing')

  const shard = client.ws.shards.get(0)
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
  assert.deepEqual(errors, ['Error answering a giveaway button: connection lost'])
})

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
  assert.deepEqual([others, directMessages, errors, warnings], [[], [], [], []])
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
  for (const userId of [USER, FRIEND, BOT]) memberRoles.set(userId, [REQUIRED_ROLE])
  const entries = [USER, FRIEND, THIRD, BOT]
  const giveaway = await startWithEntries({ winners: 4, 'required-role': REQUIRED_ROLE }, entries)
  inDiscord.delete(FRIEND)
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
  for (const id of manyUsers(40)) inDiscord.add(id)
  at(NOW + DAY)
  // Both have seen that it is active before either of them goes on
  const arrived = []
  refuse = (call) => {
    if (!call.startsWith('get /channels')) return
    return new Promise((resolve) => {
      arrived.push(resolve)
      if (arrived.length === 2) arrived.forEach((go) => go())
    })
  }
  const [, answer] = await Promise.all([
    runDueJobs(client),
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
  const from = replies.length
  await Promise.all([end(), end(), end()])
  const answers = replies.slice(from).map(({ content }) => content)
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
    directMessages.map(({ userId }) => userId),
    [USER]
  )
})

test('winners are told later if Discord is down at the end', { skip }, async () => {
  const giveaway = await startWithEntries({}, [USER])
  // A timeout has a number as its code too, but it is not an answer from Discord
  const timeout = new DOMException('The operation timed out', 'TimeoutError')
  refuse = (call) => call.startsWith('patch /channels') && timeout
  const answer = await say('giveaway end', { giveaway: giveaway.id })
  assert.equal(answer, `Ended **Steam key**. Winners: <@${USER}>.`)
  assert.deepEqual(announcements(), [])
  for (let minute = 1; minute <= 10; minute++) await checkAt(NOW + minute * MINUTE)
  refuse = noop
  await checkAt(NOW + 11 * MINUTE)
  assert.deepEqual(pinged(), [[USER]])
  assert.equal(await winnersOn(giveaway), `<@${USER}>`)
  assert.deepEqual(errors, [])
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
  refuse = (call) => call.startsWith('get /channels') && new Error('Service Unavailable')
  for (let minute = 0; minute < 20; minute++) await checkAt(NOW + DAY + minute * MINUTE)
  assert.equal((await load(giveaway)).status, 'active')
  refuse = noop
  await checkAt(NOW + DAY + 21 * MINUTE)
  assert.deepEqual(pinged(), [[USER]])
})

test('a giveaway whose post or channel was deleted ends without winners', { skip }, async () => {
  const first = await startWithEntries()
  posts.delete(first.messageId)
  await checkAt(NOW + DAY)
  const second = await startWithEntries({ channel: PRIZES })
  guild.channels.cache.delete(PRIZES)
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
  assert.deepEqual(warnings, [warning, warning])
})

test('a channel that the bot lost access to does not stop the end', { skip }, async () => {
  const giveaway = await startWithEntries({}, [USER])
  refuse = (call) =>
    /^\w+ .channels.500/.test(call) && discordError(RESTJSONErrorCodes.MissingAccess)
  await checkAt(NOW + DAY)
  const { status, winnerIds, announcement } = await load(giveaway)
  assert.deepEqual([status, [...winnerIds], announcement], ['ended', [USER], null])
  assert.deepEqual(warnings, [
    'Could not update the post of a giveaway',
    'Could not announce the winners of a giveaway',
  ])
  assert.equal(await ScheduledJob.countDocuments(), 0)
})

test('winners get a DM if that is on, and a closed DM stops nothing', { skip }, async () => {
  await updateGiveawayAsync(GUILD, { dmWinners: true })
  const giveaway = await startWithEntries({ winners: 3 })
  refuse = (call) => call === `post /channels/dm${FRIEND}/messages` && discordError(50007)
  await checkAt(NOW + DAY)
  assert.deepEqual(directMessages.map(({ userId }) => userId).toSorted(), [USER, THIRD])
  const link = `https://discord.com/channels/1000/500/${giveaway.messageId}`
  assert.equal(directMessages[0].content, `You won **Steam key** in Test server! ${link}`)
  assert.deepEqual(directMessages[0].allowed_mentions, { parse: [] })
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
  for (const id of [USER, FRIEND, THIRD]) memberRoles.set(id, [REQUIRED_ROLE])
  const giveaway = await endWith([USER], {
    entries: [FRIEND, THIRD],
    'required-role': REQUIRED_ROLE,
  })
  memberRoles.delete(FRIEND)
  inDiscord.delete(THIRD)
  const reroll = () => say('giveaway reroll', { giveaway: giveaway.id })
  assert.equal(await reroll(), NOBODY_LEFT)
  memberRoles.set(FRIEND, [REQUIRED_ROLE])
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
  const from = replies.length
  const reroll = () => command('giveaway reroll', { giveaway: giveaway.id })
  await Promise.all([reroll(), reroll()])
  const answers = replies.slice(from).map(({ content }) => content)
  assert.equal(answers.filter((content) => content === TRY_AGAIN).length, 1)
  const { winnerIds, pastWinnerIds } = await load(giveaway)
  assert.deepEqual([winnerIds.length, [...pastWinnerIds]], [1, [USER]])
  assert.deepEqual(pinged(), [[USER], [...winnerIds]])
})

test('a reroll is refused while the bot cannot announce the winner', { skip }, async () => {
  const giveaway = await endWith([USER], { entries: [FRIEND] })
  await guild.channels.cache.get(CHAT).permissionOverwrites.cache.clear()
  client.actions.ChannelUpdate.handle({ ...channel(CHAT, 0, Flags.SendMessages), guild_id: GUILD })
  assert.equal(await say('giveaway reroll', { giveaway: giveaway.id }), cantPostIn(CHAT))
  assert.deepEqual([...(await load(giveaway)).winnerIds], [USER])
})

test('a reroll before the winners were told does not skip anyone', { skip }, async () => {
  const giveaway = await startWithEntries({ winners: 2 }, [USER, FRIEND])
  refuse = (call, body) => body?.content?.startsWith('Congrat') && new Error('Service Unavailable')
  await say('giveaway end', { giveaway: giveaway.id })
  assert.deepEqual(pinged(), [])
  refuse = noop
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
    return suggestions.map(({ name }) => name)
  }
  assert.deepEqual(await suggest('end', 'KEY'), ['Key for soon', 'Key for later'])
  assert.equal(suggestions[0].value, soon.id)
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

// Requests from the web panel

test('a giveaway from the web panel is posted and runs like any other', { skip }, async () => {
  const giveaway = await startOnWeb({ hostId: '999', winnerCount: 2 })
  await runDueJobs(client)
  const { status, request, problem, messageId } = await load(giveaway)
  assert.deepEqual([status, request, problem], ['active', null, null])
  assert.equal(fieldsOf(posts.get(messageId)).Host, '<@999>')
  assert.equal(await enter(giveaway), ENTERED)
  await checkAt(NOW + DAY)
  assert.deepEqual(pinged(), [[USER]])
})

test('a start from the web panel that is refused says why', { skip }, async () => {
  const locked = await startOnWeb({ channelId: LOCKED })
  const gone = await startOnWeb({ channelId: '999' })
  const late = await startOnWeb({ endsAt: new Date(NOW - 1000) })
  await runDueJobs(client)
  for (let i = 0; i < 10; i++) await Giveaway.create(giveawayData({ status: 'active' }))
  const eleventh = await startOnWeb()
  await runDueJobs(client)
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
  assert.equal(posts.size, 0)
})

test('a start whose answer from Discord was lost is not posted twice', { skip }, async () => {
  const giveaway = await startOnWeb()
  const { post } = client.rest
  client.rest.post = async (...args) => {
    await post(...args)
    client.rest.post = post
    throw new Error('socket hang up')
  }
  await runDueJobs(client)
  const waiting = await load(giveaway)
  assert.deepEqual([waiting.status, waiting.request.action], ['starting', 'start'])
  await checkAt(NOW + 30 * 1000)
  const { status, messageId } = await load(giveaway)
  assert.equal(status, 'active')
  assert.deepEqual([...posts.keys()], [messageId])
})

test('the web panel ends, cancels and rerolls', { skip }, async () => {
  const ended = await startWithEntries({}, [USER])
  const cancelled = await startWithEntries()
  await Giveaway.updateOne({ _id: ended.id }, { problem: 'An older problem' })
  await askOnWeb(ended, 'end')
  await askOnWeb(cancelled, 'cancel')
  await runDueJobs(client)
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
  await runDueJobs(client)
  assert.deepEqual([...(await load(ended)).winnerIds], [FRIEND])
  await addEntries(ended, [THIRD])
  await askOnWeb(ended, 'reroll', FRIEND)
  await runDueJobs(client)
  assert.deepEqual(pinged(), [[USER], [FRIEND], [THIRD]])
})

test('a request that runs again after a crash is not done twice', { skip }, async () => {
  const giveaway = await endWith([USER], { entries: [FRIEND, THIRD, HOST] })
  await askOnWeb(giveaway, 'reroll')
  await runDueJobs(client)
  const { winnerIds } = await load(giveaway)
  // The bot stopped after the reroll, before it deleted the job
  await planRequest(giveaway)
  await runDueJobs(client)
  assert.deepEqual((await load(giveaway)).winnerIds, winnerIds)
  // Two runs of the same job at the same moment
  await askOnWeb(giveaway, 'reroll')
  await planRequest(giveaway)
  await Promise.all([runDueJobs(client), runDueJobs(client)])
  const after = await load(giveaway)
  assert.deepEqual([after.pastWinnerIds.length, after.request, after.problem], [2, null, null])
  assert.deepEqual(pinged(), [[USER], [...winnerIds], [...after.winnerIds]])
})

test('a request that is refused leaves its reason for the web panel', { skip }, async () => {
  const giveaway = await endWith([USER])
  await askOnWeb(giveaway, 'reroll')
  await runDueJobs(client)
  const { status, winnerIds, request, problem } = await load(giveaway)
  assert.deepEqual([status, [...winnerIds], request, problem], ['ended', [USER], null, NOBODY_LEFT])
})

test('a request that keeps failing is given up after the retries', { skip }, async () => {
  const giveaway = await startWithEntries({}, [USER])
  const starting = await startOnWeb()
  await askOnWeb(giveaway, 'end')
  refuse = (call) => / .channels.500/.test(call) && new Error('Service Unavailable')
  for (let i = 0; i < 3; i++) await checkAt(NOW + i * 30 * 1000)
  assert.equal((await load(giveaway)).request.action, 'end')
  await checkAt(NOW + 90 * 1000)
  const { status, request, problem } = await load(giveaway)
  assert.deepEqual([status, request, problem], ['active', null, UNAVAILABLE])
  const failed = await load(starting)
  assert.deepEqual([failed.status, failed.request, failed.problem], ['failed', null, UNAVAILABLE])
  assert.equal(errors.length, 2)
})

test('the end time wins over a request that waits', { skip }, async () => {
  const giveaway = await startWithEntries({}, [USER])
  at(NOW + DAY)
  await askOnWeb(giveaway, 'cancel')
  await ScheduledJob.updateMany({ type: 'giveaway-end' }, { runAt: new Date(NOW) })
  await runDueJobs(client)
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
  await catchUp(client)
  post.release()
  await starting
  await runDueJobs(client)
  await checkAt(NOW + DAY)
  assert.equal((await Giveaway.findOne()).status, 'ended')
  assert.equal(posts.size, 1)
})

test('a restart draws a post that was not updated after the end', { skip }, async () => {
  const giveaway = await start()
  await Giveaway.updateOne({ _id: giveaway.id }, { status: 'cancelled', endedAt: new Date(NOW) })
  // The way the bot does it at startup, with the other features
  await startCatchingUp(client)
  await runDueJobs(client)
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
  assert.equal(posts.size, 4)
})

test('a server that is unavailable keeps its giveaways', { skip }, async () => {
  const giveaway = await startWithEntries({}, [USER])
  guild.available = false
  assert.equal(await say('giveaway end', { giveaway: giveaway.id }), UNAVAILABLE)
  assert.equal(await enter(giveaway), UNAVAILABLE)
  await checkAt(NOW + DAY)
  assert.equal((await load(giveaway)).status, 'active')
  guild.available = true
  await runDueJobs(client)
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
  client.guilds.cache.delete(GUILD)
  client.emit('guildDelete', guild)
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
  client.guilds.cache.delete(GUILD)
  await guildDelete.execute(guild)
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
