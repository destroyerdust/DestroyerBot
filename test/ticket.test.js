const { after, afterEach, before, beforeEach, mock, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')

const uri = process.env.TEST_MONGO_URI
const skip = uri ? false : 'set TEST_MONGO_URI to a throwaway MongoDB to run this'

// What people write in these tests. None of it may reach the logs
const SECRET = 'top-secret'

let warnings
let errors
let logLines = []
const log = (list) => (context, message) => {
  logLines.push(JSON.stringify([context, context?.stack, context?.requestBody, message]))
  list?.().push(message)
}
require.cache[require.resolve('../logger')] = {
  loaded: true,
  exports: {
    debug: log(),
    info: log(),
    warn: log(() => warnings),
    error: log(() => errors),
  },
}
process.env.MONGO_CONNECTION_STRING = uri
// Test files run at the same time, so each one needs its own database
process.env.MONGO_DATABASE_NAME = 'destroyerbot_ticket_test'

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
const { startCatchingUp } = require('../utils/catchUp')
const { UNLOGGED_COLLECTIONS, connectToDatabase } = require('../utils/database')
const { getTicketsAsync, updateTicketsAsync } = require('../utils/guildSettings')
const { catchUp, sweep } = require('../utils/ticket')
const { runMigration } = require('../utils/migrateToMongoDB')
const { runDueJobs } = require('../utils/scheduler')
const GuildSettings = require('../models/GuildSettings')
const ScheduledJob = require('../models/ScheduledJob')
const Ticket = require('../models/Ticket')
const {
  ApplicationCommandOptionType: OptionType,
  Client,
  Collection,
  DiscordAPIError,
  InteractionResponseType,
  Partials,
  PermissionFlagsBits: Flags,
  RESTJSONErrorCodes: Codes,
  SnowflakeUtil,
} = require('discord.js')
const commands = ['admin/ticket-settings', 'utility/ticket'].map((file) =>
  require(`../commands/${file}`)
)
const eventFiles = [
  'channelDelete',
  'guildAvailable',
  'guildCreate',
  'guildDelete',
  'guildMemberRemove',
  'interactionCreate',
  'messageCreate',
  'messageCreateTicket',
  'messageDelete',
  'messageUpdate',
  'threadDelete',
].map((file) => require(`../events/${file}`))

const id = (number) => String(100_000_000_000_000_000n + BigInt(number))
const GUILD = id(1000)
const BOT = id(200)
const OWNER = id(201)
const MANAGER = id(202)
const HELPER = id(203) // Staff for SUPPORT
const HELPER_TWO = id(204)
const REPORTER = id(205) // Staff for REPORTS only
const USER = id(300)
const FRIEND = id(301)
const CHAT = id(500)
const LOBBY = id(501)
const ARCHIVE = id(502)
const LOCKED = id(503)
const HELPER_ROLE = id(5)
const REPORT_ROLE = id(6)
const MANAGER_ROLE = id(8)
const BOT_ROLE = id(10)
const SUPPORT = 'aaaa1111'
const REPORTS = 'bbbb2222'
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const NOW = Date.parse('2027-06-15T12:00:00Z')

const UNAVAILABLE = 'Tickets are unavailable right now. Try again later.'
const NOT_STAFF = 'Only staff can do that.'
const NOT_A_TICKET = 'Use this inside a ticket.'
const CANT_OPEN = "I can't open tickets in that channel. Ask an admin to check my permissions."

const DEFAULTS = {
  types: [],
  panelChannelId: null,
  panelMessageId: null,
  panelPostedChannelId: null,
  panelTitle: 'Need help?',
  panelDescription: 'Open a private ticket with our staff.',
  panelProblem: null,
  transcriptChannelId: null,
  maxOpenPerMember: 1,
  autoCloseDays: 7,
  nextNumber: 1,
}
const supportType = {
  id: SUPPORT,
  name: 'Support',
  description: '',
  emoji: null,
  staffRoleIds: [HELPER_ROLE],
}
const reportType = { ...supportType, id: REPORTS, name: 'Reports', staffRoleIds: [REPORT_ROLE] }

before(async () => {
  if (skip) return
  await connectToDatabase()
  await Ticket.init()
})
after(async () => {
  if (!skip) await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})

let client
let guild
let running
let posts // Messages in normal channels, by ID
let threads // Threads with their messages, by ID
let memberRoles
let memberNames
let inDiscord
let replies
let modal
let deferredFlags
let suggestions
let calls // Every request that changes something, in order
let refuse // Gets each request, and returns the error that Discord answers with

const role = (roleId, position, extra = {}) => ({
  id: roleId,
  name: `role ${roleId}`,
  position,
  permissions: '0',
  managed: false,
  mentionable: false,
  ...extra,
})
const memberData = (userId) => ({
  user: {
    id: userId,
    username: memberNames.get(userId) ?? `user${Number(BigInt(userId) % 1000n)}`,
    bot: userId === BOT,
  },
  roles: memberRoles.get(userId) ?? [],
  joined_at: '2026-01-01T00:00:00.000Z',
  pending: false,
})
const channel = (channelId, denied = 0n) => ({
  id: channelId,
  type: 0,
  name: `channel${Number(BigInt(channelId) % 1000n)}`,
  permission_overwrites: [{ id: GUILD, type: 0, allow: '0', deny: String(denied) }],
})
const guildData = () => ({
  id: GUILD,
  name: 'Test server',
  owner_id: OWNER,
  member_count: 7,
  shardId: 0,
  channels: [
    channel(CHAT),
    channel(LOBBY),
    channel(ARCHIVE, Flags.ViewChannel),
    channel(LOCKED, Flags.CreatePrivateThreads | Flags.AttachFiles),
  ],
  // Discord sends only the threads that are not archived
  threads: [...threads.values()].filter(({ archived }) => !archived).map(threadData),
  roles: [
    role(GUILD, 0, {
      permissions: String(
        Flags.ViewChannel |
          Flags.SendMessages |
          Flags.SendMessagesInThreads |
          Flags.CreatePrivateThreads |
          Flags.ManageThreads |
          Flags.EmbedLinks |
          Flags.AttachFiles |
          Flags.ReadMessageHistory |
          Flags.MentionEveryone
      ),
    }),
    role(HELPER_ROLE, 5),
    role(REPORT_ROLE, 6),
    role(MANAGER_ROLE, 8, { permissions: String(Flags.ManageGuild) }),
    role(BOT_ROLE, 10, { permissions: String(Flags.ViewChannel) }),
  ],
  members: [...inDiscord].map(memberData),
})
// The bot may see the private channel for transcripts
const letBotSee = (data) => {
  const archive = data.channels.find((found) => found.id === ARCHIVE)
  archive.permission_overwrites.push({
    id: BOT,
    type: 1,
    allow: String(Flags.ViewChannel),
    deny: '0',
  })
  return data
}

const threadData = (thread) => ({
  id: thread.id,
  type: 12,
  guild_id: GUILD,
  name: thread.name,
  parent_id: thread.parentId,
  owner_id: BOT,
  thread_metadata: {
    archived: thread.archived,
    locked: thread.locked,
    invitable: thread.invitable,
    auto_archive_duration: thread.autoArchive,
    archive_timestamp: new Date(NOW).toISOString(),
  },
  member: { user_id: BOT, join_timestamp: new Date(NOW).toISOString(), flags: 0 },
})

/** An error like the real ones, which carry the whole request */
const discordError = (code, body) =>
  new DiscordAPIError({ code, message: `Discord error ${code}` }, code, 403, 'POST', 'url', {
    files: [],
    body,
  })
const outage = () => new Error('Service Unavailable')

// Newer ones are always higher, which discord.js can't promise for thousands at the same moment
let lastId = 0n
const snowflake = () => String((BigInt(Date.now() - Number(SnowflakeUtil.epoch)) << 22n) + ++lastId)

// A small Discord: posts and threads change only through the requests that the bot sends
function answerRequests() {
  const respond = (method, handler) => {
    client.rest[method] = async (route, { body, files, query } = {}) => {
      const call = `${method} ${route}`
      const error = await refuse(call, body)
      if (error) throw error
      if (method !== 'get' && !/interactions|webhooks/.test(route)) calls.push(call)
      return handler(route.split('/').slice(1), { body, files, query })
    }
  }
  const message = (messageId, channelId) => ({
    id: messageId,
    channel_id: channelId,
    author: memberData(BOT).user,
  })
  const saveReply = ({ content, embeds, components, flags }) => {
    replies.push({ content, embed: embeds?.[0], embeds, components, isPrivate: flags === 64 })
    return message(snowflake(), CHAT)
  }
  const findChannel = (channelId) => {
    const found = threads.get(channelId) ?? guild.channels.cache.get(channelId)
    if (!found || (found.isThread?.() && !threads.has(channelId))) {
      throw discordError(Codes.UnknownChannel)
    }
    return found
  }
  const findPost = (channelId, postId) => {
    findChannel(channelId)
    if (posts.get(postId)?.channelId !== channelId) throw discordError(Codes.UnknownMessage)
    return posts.get(postId)
  }
  const findThread = (threadId) => {
    findChannel(threadId)
    return threads.get(threadId)
  }

  respond('get', ([kind, channelId, rest, postId], { query }) => {
    if (kind === 'guilds') {
      const userId = postId
      if (!inDiscord.has(userId)) throw discordError(Codes.UnknownMember)
      return memberData(userId)
    }
    if (!rest) return threadData(findThread(channelId))
    if (postId) {
      findPost(channelId, postId)
      return message(postId, channelId)
    }
    const beforeId = query.get('before')
    return findThread(channelId)
      .messages.filter((found) => !beforeId || BigInt(found.id) < BigInt(beforeId))
      .toReversed()
      .slice(0, Number(query.get('limit')))
  })
  respond('patch', ([kind, channelId, rest, postId], { body }) => {
    if (kind === 'webhooks') return saveReply({ ...body, flags: deferredFlags })
    if (rest) {
      Object.assign(findPost(channelId, postId), body)
      return message(postId, channelId)
    }
    const thread = findThread(channelId)
    if (thread.archived && body.archived !== false) throw discordError(50083)
    Object.assign(thread, JSON.parse(JSON.stringify(body)))
    return threadData(thread)
  })
  respond('put', ([, threadId, , userId]) => {
    const thread = findThread(threadId)
    if (thread.archived) throw discordError(50083)
    thread.members.add(userId)
  })
  respond('delete', ([, channelId, kind, targetId]) => {
    if (kind === 'thread-members') return void findThread(channelId).members.delete(targetId)
    if (kind === 'messages') {
      findPost(channelId, targetId)
      posts.delete(targetId)
      return
    }
    findThread(channelId)
    threads.delete(channelId)
  })
  respond('post', ([kind, channelId, rest], { body, files }) => {
    if (kind === 'webhooks') return saveReply(body)
    if (kind === 'interactions') {
      if (body.type === InteractionResponseType.ApplicationCommandAutocompleteResult) {
        suggestions = body.data.choices
      }
      if (body.type === InteractionResponseType.Modal) modal = body.data
      if (body.type === InteractionResponseType.ChannelMessageWithSource) saveReply(body.data)
      deferredFlags = body.data?.flags
      return
    }
    if (rest === 'threads') {
      const thread = {
        id: snowflake(),
        parentId: channelId,
        name: body.name,
        type: body.type,
        invitable: body.invitable,
        autoArchive: body.auto_archive_duration,
        archived: false,
        locked: false,
        members: new Set([BOT]),
        messages: [],
      }
      threads.set(thread.id, thread)
      return threadData(thread)
    }
    findChannel(channelId)
    const postId = snowflake()
    const thread = threads.get(channelId)
    if (!thread) {
      posts.set(postId, { channelId, ...body, files })
      return message(postId, channelId)
    }
    thread.archived = false
    const timestamp = new Date().toISOString()
    const data = JSON.parse(JSON.stringify({ ...message(postId, channelId), ...body, timestamp }))
    thread.messages.push(data)
    return data
  })
  client.ws.shards.set(0, {
    id: 0,
    send: ({ d }) =>
      setImmediate(() =>
        client.ws.handlePacket({
          t: 'GUILD_MEMBERS_CHUNK',
          d: {
            guild_id: GUILD,
            nonce: d.nonce,
            members: d.user_ids.filter((userId) => inDiscord.has(userId)).map(memberData),
            not_found: d.user_ids.filter((userId) => !inDiscord.has(userId)),
            chunk_index: 0,
            chunk_count: 1,
          },
        })
      ),
  })
}

const at = (time) => mock.timers.setTime(time)

beforeEach(async () => {
  mock.timers.reset()
  mock.timers.enable({ apis: ['Date'], now: NOW })
  warnings = []
  errors = []
  logLines = []
  backup = '{}'
  running = []
  posts = new Map()
  threads = new Map()
  replies = []
  calls = []
  refuse = () => {}
  memberNames = new Map([
    [USER, 'alex'],
    [HELPER, 'hana'],
    [HELPER_TWO, 'theo'],
    [MANAGER, 'mona'],
  ])
  memberRoles = new Map([
    [BOT, [BOT_ROLE]],
    [MANAGER, [MANAGER_ROLE]],
    [HELPER, [HELPER_ROLE]],
    [HELPER_TWO, [HELPER_ROLE]],
    [REPORTER, [REPORT_ROLE]],
  ])
  inDiscord = new Set([BOT, OWNER, MANAGER, HELPER, HELPER_TWO, REPORTER, USER, FRIEND])
  startBot()
  if (!skip) {
    await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany()))
  }
})
afterEach(() => {
  assert.ok(!logLines.join('\n').includes(SECRET), 'nothing that people wrote is in the logs')
})

function startBot() {
  client = new Client({ intents: [], partials: [Partials.GuildMember] })
  client.user = { id: BOT, username: 'DestroyerBot' }
  client.commands = new Collection(commands.map((command) => [command.data.name, command]))
  guild = client.guilds._add(letBotSee(guildData()))
  answerRequests()
  for (const event of eventFiles) {
    client.on(event.name, (...args) => running.push(event.execute(...args)))
  }
}

async function settled() {
  while (running.length > 0) await Promise.all(running.splice(0))
}
const interactionData = (userId, channelId) => ({
  id: snowflake(),
  application_id: BOT,
  token: 'token',
  guild_id: GUILD,
  channel: threads.has(channelId) ? threadData(threads.get(channelId)) : { id: channelId, type: 0 },
  member: { ...memberData(userId), permissions: '0' },
  entitlements: [],
  authorizing_integration_owners: {},
})

/** Run `/name subcommand`, and return the last answer */
async function command(
  path,
  values = {},
  { userId = MANAGER, channelId = CHAT, focused, isWaiting = true } = {}
) {
  const [name, subcommand] = path.split(' ')
  const { options = [] } = client.commands
    .get(name)
    .data.toJSON()
    .options.find((option) => option.name === subcommand)
  const resolved = { roles: {}, channels: {}, users: {}, members: {} }
  const given = Object.entries(values).map(([optionName, value]) => {
    const { type } = options.find((option) => option.name === optionName)
    if (type === OptionType.Role) resolved.roles[value] = role(value, 1)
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
  if (!isWaiting) return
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

const fieldsOf = ({ fields }) => Object.fromEntries(fields.map(({ name, value }) => [name, value]))
const settings = () => getTicketsAsync(GUILD)
/** Save settings, with one support type unless others are given */
const setUp = (changes = {}) => updateTicketsAsync(GUILD, { types: [supportType], ...changes })
const cantUse = (channelId, permissions) =>
  `I can't use <#${channelId}>, because I need these permissions there: ${permissions}.`

// Settings

test('tickets are off until an admin adds a type', { skip }, async () => {
  assert.deepEqual(await settings(), DEFAULTS)
  await GuildSettings.create({ guildId: GUILD })
  assert.deepEqual(await settings(), DEFAULTS)
})

test('admins add, change and remove types', { skip }, async () => {
  const added = await say('ticket-settings type-add', {
    name: ' Support ',
    'staff-role': HELPER_ROLE,
    description: 'Questions',
    emoji: '🛟',
  })
  assert.equal(
    added,
    `Added **Support**, answered by <@&${HELPER_ROLE}>. Post the message members click with \`/ticket-settings panel\`.`
  )
  await say('ticket-settings type-add', { name: 'Reports', 'staff-role': REPORT_ROLE })
  const [support, reports] = (await settings()).types
  assert.match(support.id, /^[0-9a-f]{8,}$/)
  assert.notEqual(support.id, reports.id)
  assert.deepEqual(support, {
    ...supportType,
    id: support.id,
    description: 'Questions',
    emoji: '🛟',
  })
  assert.deepEqual(reports, { ...reportType, id: reports.id })

  const edit = (values) => say('ticket-settings type-edit', values)
  assert.equal(await edit({ type: support.id }), 'Give at least one option to change.')
  assert.equal(await edit({ type: support.id, name: 'Help' }), 'Saved **Help**.')
  // The name works too, for admins who type it without picking a suggestion
  await edit({ type: 'Help', description: 'Ask us', emoji: '❓' })
  assert.deepEqual((await settings()).types, [
    { ...support, name: 'Help', description: 'Ask us', emoji: '❓' },
    reports,
  ])

  assert.equal(
    await say('ticket-settings type-remove', { type: support.id }),
    'Removed **Help**. Its open tickets stay open, and only members with Manage Server can work on them.'
  )
  assert.deepEqual((await settings()).types, [reports])
  assert.deepEqual(JSON.parse(backup)[GUILD].tickets.types, [reports])
  for (const path of ['type-edit', 'type-remove']) {
    assert.equal(
      await say(`ticket-settings ${path}`, { type: support.id }),
      "That ticket type doesn't exist. Pick one from the list."
    )
  }
})

test('types have limits on their number, name, role and emoji', { skip }, async () => {
  const add = (values) =>
    say('ticket-settings type-add', { name: 'Support', 'staff-role': HELPER_ROLE, ...values })
  assert.equal(await add({ name: '  ' }), "The name can't be empty.")
  assert.equal(await add({ 'staff-role': GUILD }), "The staff role can't be @everyone.")
  const badEmoji = "I can't use that emoji. Pick a standard one or one from this server."
  assert.equal(await add({ emoji: 'nope' }), badEmoji)
  await setUp({ types: Array.from({ length: 9 }, (_, i) => ({ ...supportType, id: `t${i}` })) })
  assert.match(await add(), /^Added /)
  assert.equal(await add(), 'You can have up to 10 ticket types. Remove one first.')
  assert.equal((await settings()).types.length, 10)
  const edit = (values) => say('ticket-settings type-edit', { type: 't1', ...values })
  assert.equal(await edit({ name: ' ' }), "The name can't be empty.")
  assert.equal(await edit({ emoji: 'nope' }), badEmoji)
})

test('changes to two types at the same moment are both kept', { skip }, async () => {
  await setUp({ types: [supportType, reportType] })
  const edit = (values) => command('ticket-settings type-edit', values, { isWaiting: false })
  edit({ type: SUPPORT, name: 'Help' })
  edit({ type: REPORTS, name: 'Safety' })
  command(
    'ticket-settings staff-role',
    { type: SUPPORT, action: 'add', role: REPORT_ROLE },
    { isWaiting: false }
  )
  await settled()
  const [first, second] = (await settings()).types
  assert.deepEqual([first.name, second.name], ['Help', 'Safety'])
  assert.deepEqual(first.staffRoleIds, [HELPER_ROLE, REPORT_ROLE])
})

test('admins add and remove staff roles', { skip }, async () => {
  await setUp({ types: [{ ...supportType, staffRoleIds: [HELPER_ROLE, id(77)] }] })
  const change = (action, roleId) =>
    say('ticket-settings staff-role', { type: SUPPORT, action, role: roleId })
  const roles = async () => (await settings()).types[0].staffRoleIds
  assert.equal(
    await change('add', REPORT_ROLE),
    `Members with <@&${REPORT_ROLE}> can answer **Support** tickets.`
  )
  assert.deepEqual(await roles(), [HELPER_ROLE, REPORT_ROLE], 'the deleted role is gone too')
  await change('add', REPORT_ROLE)
  assert.deepEqual(await roles(), [HELPER_ROLE, REPORT_ROLE])
  assert.equal(await change('add', GUILD), "The staff role can't be @everyone.")
  assert.equal(
    await change('remove', REPORT_ROLE),
    `Members with <@&${REPORT_ROLE}> can no longer answer **Support** tickets.`
  )
  assert.equal(
    await change('remove', HELPER_ROLE),
    `Members with <@&${HELPER_ROLE}> can no longer answer **Support** tickets. No staff role is left, so members can't open this type.`
  )
  assert.deepEqual(await roles(), [])
})

test('a type has up to 10 staff roles', { skip }, async () => {
  const staffRoleIds = Array.from({ length: 10 }, (_, i) => id(20 + i))
  for (const roleId of staffRoleIds) guild.roles._add(role(roleId, 1))
  await setUp({ types: [{ ...supportType, staffRoleIds }] })
  assert.equal(
    await say('ticket-settings staff-role', { type: SUPPORT, action: 'add', role: HELPER_ROLE }),
    'A type can have up to 10 staff roles. Remove one first.'
  )
  assert.deepEqual((await settings()).types[0].staffRoleIds, staffRoleIds)
})

test('admins set the transcript channel, the limit and automatic closing', { skip }, async () => {
  const transcripts = (values) => say('ticket-settings transcripts', values)
  assert.equal(await transcripts({ channel: ARCHIVE }), `Transcripts go to <#${ARCHIVE}>.`)
  assert.equal((await settings()).transcriptChannelId, ARCHIVE)
  assert.equal(await transcripts({ channel: LOCKED }), cantUse(LOCKED, 'Attach Files'))
  assert.equal((await settings()).transcriptChannelId, ARCHIVE)
  assert.equal(
    await transcripts({ channel: LOBBY }),
    `Transcripts go to <#${LOBBY}>. Everyone can see that channel, so pick a private one if your tickets are private.`
  )
  assert.equal(await transcripts({}), 'Transcripts are off.')
  assert.equal((await settings()).transcriptChannelId, null)

  const limit = (count) => say('ticket-settings limit', { count })
  assert.equal(await limit(5), 'Members can have 5 open tickets.')
  assert.equal(await limit(1), 'Members can have 1 open ticket.')
  const autoClose = (days) => say('ticket-settings auto-close', { days })
  assert.equal(
    await autoClose(30),
    'Tickets close after 30 days without a message, with a warning 24 hours before.'
  )
  assert.equal(
    await autoClose(1),
    'Tickets close after 1 day without a message, with a warning 12 hours before.'
  )
  assert.equal((await settings()).autoCloseDays, 1)
  assert.equal(await autoClose(0), 'Inactive tickets stay open.')
  assert.deepEqual(await settings(), { ...DEFAULTS, autoCloseDays: 0 })
})

test('types are suggested by name', { skip }, async () => {
  await setUp({ types: [supportType, reportType] })
  const options = { focused: 'type' }
  await command('ticket-settings type-remove', { type: 'REP' }, options)
  assert.deepEqual(
    suggestions.map(({ name, value }) => [name, value]),
    [['Reports', REPORTS]]
  )
  await command('ticket-settings staff-role', { type: '' }, options)
  assert.equal(suggestions.length, 2)
  await whileMongoIsDown(() => command('ticket-settings type-edit', { type: '' }, options))
  assert.deepEqual(suggestions, [])
})

test('the settings command says so while MongoDB is down', { skip }, async () => {
  await whileMongoIsDown(async () => {
    for (const [path, values] of [
      ['status', {}],
      ['type-add', { name: 'Support', 'staff-role': HELPER_ROLE }],
      ['type-edit', { type: SUPPORT, name: 'Help' }],
      ['type-remove', { type: SUPPORT }],
      ['staff-role', { type: SUPPORT, action: 'add', role: HELPER_ROLE }],
      ['panel', { channel: CHAT }],
      ['transcripts', {}],
      ['limit', { count: 2 }],
      ['auto-close', { days: 2 }],
    ]) {
      assert.equal(await say(`ticket-settings ${path}`, values), UNAVAILABLE, path)
    }
  })
})

test('ticket settings survive the migration from JSON', { skip }, async () => {
  const tickets = { ...DEFAULTS, types: [supportType], maxOpenPerMember: 3, nextNumber: 12 }
  backup = JSON.stringify({ [GUILD]: { tickets } })
  await runMigration()
  assert.deepEqual(await settings(), tickets)
})

test('the settings command needs Manage Server and works only in servers', () => {
  const data = client.commands.get('ticket-settings').data.toJSON()
  assert.equal(data.default_member_permissions, String(Flags.ManageGuild))
  assert.deepEqual(data.contexts, [0])
})

// The panel

const ONLY_MANAGERS =
  'Anyone who can manage threads in that channel can also see every ticket, so check who can.'
const postPanel = (values) => say('ticket-settings panel', { channel: CHAT, ...values })
const panels = () => [...posts].map(([postId, post]) => ({ id: postId, ...post }))
const requestPanel = async () => {
  await ScheduledJob.create({ type: 'ticket-panel', guildId: GUILD, runAt: new Date() })
  await runDueJobs(client)
}

test('the panel has a button for one type and a dropdown for several', { skip }, async () => {
  await setUp({ types: [{ ...supportType, emoji: '🛟' }] })
  assert.equal(
    await postPanel({ title: 'Ask us', description: 'We are here.' }),
    `Posted the ticket panel in <#${CHAT}>. ${ONLY_MANAGERS}`
  )
  const [panel] = panels()
  assert.equal(panel.channelId, CHAT)
  assert.deepEqual(panel.embeds, [
    { title: 'Ask us', description: 'We are here.', color: 0x5865f2 },
  ])
  assert.deepEqual(panel.components, [
    {
      type: 1,
      components: [
        {
          type: 2,
          style: 1,
          label: 'Support',
          custom_id: `ticket:open:${SUPPORT}`,
          emoji: { name: '🛟' },
        },
      ],
    },
  ])
  const saved = await settings()
  assert.deepEqual(
    [saved.panelChannelId, saved.panelMessageId, saved.panelTitle, saved.panelDescription],
    [CHAT, panel.id, 'Ask us', 'We are here.']
  )

  await say('ticket-settings type-add', {
    name: 'Reports',
    'staff-role': REPORT_ROLE,
    description: 'Report someone',
  })
  const [
    {
      components: [
        {
          components: [dropdown],
        },
      ],
      id: panelId,
    },
  ] = panels()
  assert.equal(panelId, panel.id, 'the post was changed, not replaced')
  const [, reports] = (await settings()).types
  assert.deepEqual(dropdown, {
    type: 3,
    custom_id: 'ticket:open',
    placeholder: 'Pick what your ticket is about',
    options: [
      { label: 'Support', value: SUPPORT, emoji: { name: '🛟' } },
      { label: 'Reports', value: reports.id, description: 'Report someone' },
    ],
  })
  await say('ticket-settings type-remove', { type: SUPPORT })
  await say('ticket-settings type-remove', { type: reports.id })
  assert.deepEqual(panels()[0].components, [], 'nothing to click without types')
})

test(
  'the panel moves to another channel, and is posted again if it was deleted',
  { skip },
  async () => {
    await setUp()
    await postPanel()
    assert.equal(
      await postPanel({ channel: LOBBY }),
      `Moved the ticket panel to <#${LOBBY}>. ${ONLY_MANAGERS}`
    )
    assert.deepEqual(
      panels().map(({ channelId }) => channelId),
      [LOBBY]
    )
    assert.equal(
      await postPanel({ channel: LOBBY, title: 'New title' }),
      `Updated the ticket panel in <#${LOBBY}>. ${ONLY_MANAGERS}`
    )
    assert.equal(panels()[0].embeds[0].title, 'New title')
    posts.clear()
    assert.match(await postPanel({ channel: LOBBY }), /^Posted /)
    assert.equal((await settings()).panelMessageId, panels()[0].id)
  }
)

test('a panel that cannot work is refused, and nothing is saved', { skip }, async () => {
  assert.equal(await postPanel(), 'Add a ticket type first with `/ticket-settings type-add`.')
  await setUp()
  assert.equal(await postPanel({ channel: LOCKED }), cantUse(LOCKED, 'Create Private Threads'))
  assert.equal(await postPanel({ title: ' ' }), "The title can't be empty.")
  assert.deepEqual(await settings(), { ...DEFAULTS, types: [supportType] })
  assert.equal(posts.size, 0)
})

test('the admin reads why Discord refused the panel', { skip }, async () => {
  await setUp()
  refuse = (call) => call.startsWith('post /channels') && discordError(Codes.MissingPermissions)
  const cantPost = `I can't post the panel in <#${CHAT}>. Check my permissions there.`
  assert.equal(await postPanel(), cantPost)
  assert.equal((await settings()).panelProblem, cantPost.replace(`<#${CHAT}>`, '#channel500'))
  refuse = () => {}
  await postPanel()
  assert.equal((await settings()).panelProblem, null)
  refuse = (call) =>
    call.startsWith('patch /channels') && discordError(Codes.InvalidFormBodyOrContentType)
  assert.equal(
    await say('ticket-settings type-edit', { type: SUPPORT, name: 'Help' }),
    "Saved **Help**. The panel didn't change: Discord didn't accept it. Check the emoji of each ticket type."
  )
})

test('the web panel posts, moves and removes the panel', { skip }, async () => {
  await setUp({ panelChannelId: CHAT })
  await requestPanel()
  const first = panels()[0]
  assert.equal((await settings()).panelMessageId, first.id)
  // The web panel only changes the channel, and the bot finds the old post
  await updateTicketsAsync(GUILD, { panelChannelId: LOBBY })
  await requestPanel()
  const [moved, ...rest] = panels()
  assert.deepEqual([moved.channelId, rest], [LOBBY, []])
  assert.equal((await settings()).panelMessageId, moved.id)

  await updateTicketsAsync(GUILD, { panelChannelId: LOCKED })
  await requestPanel()
  const blocked = await settings()
  assert.equal(
    blocked.panelProblem,
    "I can't use #channel503, because I need these permissions there: Create Private Threads."
  )
  assert.deepEqual([blocked.panelMessageId, posts.size], [moved.id, 1], 'the old post still works')
  await updateTicketsAsync(GUILD, { panelChannelId: id(999) })
  await requestPanel()
  assert.equal((await settings()).panelProblem, "I can't use that channel, because it was deleted.")

  await updateTicketsAsync(GUILD, { panelChannelId: null })
  await requestPanel()
  const removed = await settings()
  assert.deepEqual([removed.panelMessageId, removed.panelProblem, posts.size], [null, null, 0])
})

test('a panel that keeps failing tells the web panel', { skip }, async () => {
  await setUp({ panelChannelId: CHAT })
  refuse = (call) => call.startsWith('post /channels') && outage()
  await requestPanel()
  for (let i = 1; i < 3; i++) {
    at(NOW + i * 30 * 1000)
    await runDueJobs(client)
  }
  assert.equal((await settings()).panelProblem, null)
  at(NOW + 90 * 1000)
  await runDueJobs(client)
  assert.equal((await settings()).panelProblem, UNAVAILABLE)
})

test('the status shows every setting and every problem', { skip }, async () => {
  const status = async () => {
    const from = replies.length
    await command('ticket-settings status')
    const answers = replies.slice(from)
    assert.ok(answers.every(({ isPrivate }) => isPrivate))
    return answers.map(({ embed }) => embed)
  }
  const [empty, noTypes] = await status()
  assert.equal(empty.description, '**Need help?**\nOpen a private ticket with our staff.')
  assert.deepEqual(fieldsOf(empty), {
    Panel: 'Not posted',
    Transcripts: 'Off',
    'Open tickets per member': '1',
    'Automatic closing': 'After 7 days without a message, with a warning 24 hours before',
  })
  assert.equal(noTypes.description, 'None. Members can only open tickets after you add a type.')

  await setUp({
    types: [
      {
        ...supportType,
        emoji: '🛟',
        description: 'Questions',
        staffRoleIds: [HELPER_ROLE, id(77)],
      },
      { ...reportType, staffRoleIds: [id(78)] },
    ],
    transcriptChannelId: LOCKED,
    autoCloseDays: 0,
  })
  await postPanel()
  // The bot can only ping a role that allows it, or with Mention Everyone
  const everyone = guild.roles.cache.get(GUILD)
  everyone.permissions = everyone.permissions.remove(Flags.MentionEveryone)
  const [general, types] = await status()
  const { panelMessageId } = await settings()
  const link = `[Open post](https://discord.com/channels/${GUILD}/${CHAT}/${panelMessageId})`
  assert.deepEqual(fieldsOf(general), {
    Panel: `<#${CHAT}>, ${link}`,
    Transcripts: `<#${LOCKED}>\n⚠️ ${cantUse(LOCKED, 'Attach Files')} Tickets can't be closed until this works.`,
    'Open tickets per member': '1',
    'Automatic closing': 'Off',
  })
  assert.deepEqual(fieldsOf(types), {
    '🛟 Support': [
      'Questions',
      `Staff: <@&${HELPER_ROLE}>, <@&${id(77)}> (deleted)`,
      `⚠️ I can't ping <@&${HELPER_ROLE}>, so its members don't see new tickets. Allow everyone to mention it, or give me Mention Everyone.`,
    ].join('\n'),
    Reports: [
      `Staff: <@&${id(78)}> (deleted)`,
      "⚠️ No staff role is left, so members can't open this type.",
    ].join('\n'),
  })

  posts.clear()
  const [afterDelete] = await status()
  assert.equal(
    fieldsOf(afterDelete).Panel,
    `<#${CHAT}>\n⚠️ The post was deleted. Post it again with \`/ticket-settings panel\`.`
  )
  await updateTicketsAsync(GUILD, { panelChannelId: id(999), panelProblem: 'Anything' })
  assert.match(fieldsOf((await status())[0]).Panel, /because it was deleted\.$/)
})

test(
  'the status fits in Discord messages when everything is as long as it can be',
  { skip },
  async () => {
    const roleIds = Array.from({ length: 10 }, (_, i) => id(20 + i))
    await setUp({
      types: Array.from({ length: 10 }, (_, i) => ({
        id: `t${i}`,
        name: 'n'.repeat(80),
        description: 'd'.repeat(100),
        emoji: `<a:${'e'.repeat(32)}:${id(1)}>`,
        staffRoleIds: roleIds,
      })),
      panelTitle: 't'.repeat(100),
      panelDescription: 'p'.repeat(2000),
    })
    const { embedLength } = require('discord.js')
    await command('ticket-settings status')
    for (const { embeds } of replies) {
      assert.ok(embeds.reduce((sum, embed) => sum + embedLength(embed), 0) <= 6000)
      for (const { fields = [] } of embeds) {
        assert.ok(fields.every(({ name, value }) => name.length <= 256 && value.length <= 1024))
      }
    }
  }
)

// Opening

/** Click a button or pick from a dropdown, and return the private answer */
async function click(customId, { userId = USER, channelId = CHAT, values, isWaiting = true } = {}) {
  modal = null
  const from = replies.length
  client.actions.InteractionCreate.handle({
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
/** Send a form, and return the private answer */
async function submit(
  customId,
  fields,
  { userId = USER, channelId = CHAT, isWaiting = true } = {}
) {
  const from = replies.length
  client.actions.InteractionCreate.handle({
    ...interactionData(userId, channelId),
    type: 5,
    data: {
      custom_id: customId,
      components: Object.entries(fields).map(([name, value], i) => ({
        type: 18,
        id: 2 * i,
        component: { type: 4, id: 2 * i + 1, custom_id: name, value },
      })),
    },
  })
  return isWaiting ? answerSince(from) : undefined
}
async function answerSince(from) {
  await settled()
  const answers = replies.slice(from)
  assert.ok(
    answers.every(({ isPrivate }) => isPrivate),
    'every answer is private'
  )
  return answers.at(-1)?.content
}
const FORM = { subject: `Help ${SECRET} *me*`, details: `I lost my ${SECRET} @everyone` }
const open = (options, typeId = SUPPORT) => submit(`ticket:form:${typeId}`, FORM, options)
const newest = () => Ticket.findOne().sort({ _id: -1 })
/** Open a ticket, and return it */
async function openTicket(options, typeId) {
  assert.match(await open(options, typeId), /^Your ticket is open: <#\d+>\.$/)
  return newest()
}
const load = (ticket) => Ticket.findById(ticket.id)
const threadOf = ({ threadId }) => threads.get(threadId)
const textsIn = (ticket) => threadOf(ticket).messages.map(({ content }) => content)
const eventsOf = async (ticket) =>
  (await load(ticket)).events.map(({ action, by, via, userId }) =>
    [action, by.name, via, userId].filter(Boolean).join(' ')
  )
const limitReached = (...tickets) =>
  `You already have ${tickets.length} open: ${tickets.map(({ threadId }) => `<#${threadId}>`).join(', ')}.`

test('a click on the panel asks for a subject and details', { skip }, async () => {
  await setUp()
  await postPanel()
  assert.equal(await click(`ticket:open:${SUPPORT}`), undefined)
  assert.equal(modal.custom_id, `ticket:form:${SUPPORT}`)
  assert.deepEqual(
    modal.components.map(({ label, component }) => [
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
  calls = []
  await click('ticket:open', { values: [REPORTS] })
  assert.equal(modal.custom_id, `ticket:form:${REPORTS}`)
  // Otherwise Discord keeps the pick, and the member can't pick the same type again
  assert.deepEqual(calls, [`patch /channels/${CHAT}/messages/${panels()[0].id}`])
})

test('a ticket is a private thread with the member and the staff roles', { skip }, async () => {
  await setUp({ types: [{ ...supportType, staffRoleIds: [HELPER_ROLE, id(77), REPORT_ROLE] }] })
  const answer = await open({ channelId: LOBBY })
  const [thread] = threads.values()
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
  assert.equal(threads.get(threadId).name, 'ticket-12345-hana')
})

test('a member at the limit gets links instead of the form', { skip }, async () => {
  await setUp({ maxOpenPerMember: 2 })
  const first = await openTicket()
  await openTicket({ userId: FRIEND })
  await click(`ticket:open:${SUPPORT}`)
  assert.ok(modal)
  const second = await openTicket()
  assert.equal(await click(`ticket:open:${SUPPORT}`), limitReached(first, second))
  assert.equal(modal, null)
  // The form can stay open for hours
  assert.equal(await open(), limitReached(first, second))
  assert.equal(threads.size, 3)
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
  assert.equal(threads.size, 2)
  const answers = replies.map(({ content }) => content)
  assert.equal(answers.filter((content) => content === limitReached(tickets[0])).length, 2)
})

test('a ticket whose thread was deleted does not count for the limit', { skip }, async () => {
  await setUp()
  const gone = await openTicket()
  // Deleted while it was archived, so Discord did not tell the bot
  client.channels._remove(gone.threadId)
  threads.delete(gone.threadId)
  await click(`ticket:open:${SUPPORT}`)
  assert.ok(modal)
  assert.equal((await load(gone)).status, 'closed')
  const archived = await openTicket()
  client.channels._remove(archived.threadId)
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
  assert.equal(modal, null)
  assert.equal(threads.size, 0)
})

test('a channel where the bot cannot make threads opens nothing', { skip }, async () => {
  await setUp()
  assert.equal(await click(`ticket:open:${SUPPORT}`, { channelId: LOCKED }), CANT_OPEN)
  assert.equal(await open({ channelId: LOCKED }), CANT_OPEN)
  refuse = (call, body) =>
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
    refuse = (call) => call.startsWith(start) && !call.endsWith('/threads') && error
    assert.equal(await open(), expected)
    assert.deepEqual([threads.size, await Ticket.countDocuments()], [0, 0])
  }
  refuse = () => {}
  // The number is taken, so the ticket can't be stored
  await setUp({ maxOpenPerMember: 5 })
  const existing = await openTicket()
  await GuildSettings.updateOne({ guildId: GUILD }, { 'tickets.nextNumber': existing.number })
  assert.equal(await open(), UNAVAILABLE)
  assert.deepEqual([...threads.keys()], [existing.threadId])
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
  assert.equal(threads.size, 0)
})

test('opening says so while MongoDB is down', { skip }, async () => {
  await setUp()
  await whileMongoIsDown(async () => {
    assert.equal(await click(`ticket:open:${SUPPORT}`), UNAVAILABLE)
    assert.equal(await open(), UNAVAILABLE)
  })
  assert.equal(threads.size, 0)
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

// Working on a ticket

/** Run `/ticket subcommand` inside a ticket */
const inTicket = (ticket, subcommand, userId, values) =>
  say(`ticket ${subcommand}`, values, { userId, channelId: ticket.threadId })
const notesIn = (ticket) => textsIn(ticket).slice(1)
const lastNote = (ticket) => threadOf(ticket).messages.at(-1)
/** Write a message as a person, in the thread and to the bot */
async function write(ticket, userId, content, extra = {}) {
  const timestamp = new Date().toISOString()
  const data = {
    id: snowflake(),
    type: 0,
    channel_id: ticket.threadId,
    author: memberData(userId).user,
    content,
    timestamp,
    attachments: [],
    embeds: [],
    ...extra,
  }
  threadOf(ticket).messages.push(data)
  const { user, ...member } = memberData(userId)
  client.actions.MessageCreate.handle({ ...data, guild_id: GUILD, member })
  await settled()
  return user
}
const attachment = (filename, url) => ({ id: snowflake(), filename, url, proxy_url: url, size: 1 })
const transcripts = () => [...posts.values()].filter(({ channelId }) => channelId === ARCHIVE)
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
      const name = `${action} by ${memberNames.get(userId) ?? userId}`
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
  const from = replies.length
  const options = { channelId: ticket.threadId, isWaiting: false }
  command('ticket claim', {}, { userId: HELPER, ...options })
  click(`ticket:claim:${ticket.id}`, { userId: HELPER_TWO, ...options })
  await settled()
  const winner = (await load(ticket)).claimedBy.name
  assert.deepEqual(
    replies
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

  client.actions.ChannelUpdate.handle({ ...channel(CHAT, Flags.ViewChannel), guild_id: GUILD })
  assert.equal(
    await change('add', FRIEND),
    "user301 can't see the channel of this ticket, so I can't add them."
  )
})

test('closing without a transcript channel locks and archives the thread', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  let answerBeforeLock
  refuse = (call) => {
    if (call === `patch /channels/${ticket.threadId}`) answerBeforeLock = replies.at(-1).content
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
  assert.equal(posts.size, 0)
})

test('the close button asks for a reason', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  const options = { channelId: ticket.threadId }
  assert.equal(await click(`ticket:close:${ticket.id}`, options), undefined)
  assert.equal(modal.custom_id, `ticket:close-form:${ticket.id}`)
  const [{ label, component }] = modal.components
  assert.deepEqual(
    [label, component.custom_id, component.required, component.max_length],
    ['Reason (optional)', 'reason', false, 500]
  )
  assert.equal(await submit(modal.custom_id, { reason: ' Thanks! ' }, options), 'Ticket closed.')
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
    calls = []
    await inTicket(ticket, 'close', HELPER, { reason: 'Solved' })
    const important = calls.filter((call) => /^(post .*messages|patch)/.test(call))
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
    refuse = (call, body) =>
      call.startsWith(`post /channels/${ARCHIVE}`) && (code ? discordError(code, body) : outage())
    assert.equal(await close(), answer)
    await isUntouched()
  }
  refuse = () => {}
  // Without this permission Discord answers with an empty list instead of an error
  client.actions.ChannelUpdate.handle({
    ...channel(CHAT, Flags.ReadMessageHistory),
    guild_id: GUILD,
  })
  assert.equal(
    await close(),
    "I can't read the messages of this ticket, so it stays open. Ask an admin to check my permissions in <#" +
      `${CHAT}>.`
  )
  await isUntouched()
  client.actions.ChannelUpdate.handle({ ...channel(CHAT), guild_id: GUILD })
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
  client.channels._remove(ticket.threadId)
  threads.delete(ticket.threadId)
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
    return suggestions.map(({ name, value }) => [name, value])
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
    threads.delete(ticket.threadId)
    const options = { userId: HELPER, channelId: ticket.threadId }
    warnings = []
    const payload = action === 'claim' ? click(`ticket:claim:${ticket.id}`, options) : null
    assert.equal(payload ? await payload : await say(`ticket ${action}`, values, options), gone)
    const { status, closedBy, deleteAt } = await load(ticket)
    assert.deepEqual(
      [status, closedBy.id, deleteAt.getTime()],
      ['closed', BOT, NOW + 90 * DAY],
      action
    )
    assert.equal((await eventsOf(ticket)).at(-1), 'closed DestroyerBot auto')
    assert.deepEqual(warnings, [
      'A ticket was closed without a transcript, because its thread was deleted',
    ])
  }
  assert.deepEqual(transcripts(), [])
})

test('an action that Discord refuses changes nothing and says so', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  refuse = (call, body) => call.startsWith('put ') && discordError(Codes.MissingAccess, body)
  assert.equal(
    await inTicket(ticket, 'add', HELPER, { user: FRIEND }),
    "Discord didn't let me do that. Ask an admin to check my permissions."
  )
  assert.equal((await eventsOf(ticket)).length, 1)
})

test('a note that cannot be posted does not undo the work', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  refuse = (call, body) =>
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
  const data = client.commands.get('ticket').data.toJSON()
  // Members close their own ticket with it, so Discord can't hide it
  assert.equal(data.default_member_permissions ?? null, null)
  assert.deepEqual(data.contexts, [0])
})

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
  client.actions.MessageCreate.handle(data)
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
    assert.deepEqual(await stateOf(ticket), [waitingOn, time, null], memberNames.get(userId))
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
    client.actions.MessageUpdate.handle({ ...data, content: `Edited ${SECRET}` })
    const { old, updated } = client.actions.MessageUpdate.handle({ ...data, content: 'Again' })
    client.emit('messageUpdate', old, updated)
    await settled()
    client.actions.MessageDelete.handle({ ...data, guild_id: GUILD })
    await settled()
  }
  await write(ticket, USER, `A report about ${SECRET}`)
  await changeAndDelete(threadOf(ticket).messages.at(-1))
  assert.equal(posts.size, 0)
  await changeAndDelete(await writeIn(CHAT, 'Hello'))
  assert.deepEqual(
    [...posts.values()].map(({ embeds: [{ title }] }) => title),
    ['Message created', 'Message edited', 'Message deleted']
  )
})

// Automatic closing

const sweepAt = async (time) => {
  at(time)
  await sweep(client)
}
const warningAt = (time) =>
  `<@${USER}>, nobody has written here for a while. This ticket closes <t:${time / 1000}:R>. Write a message to keep it open.`
/** Start the bot again, and let it catch up */
async function restart() {
  startBot()
  await catchUp(client)
  await sweep(client)
}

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
  refuse = async (call) => {
    if (call !== `post /channels/${ARCHIVE}/messages`) return
    refuse = () => {}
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
    client.removeAllListeners()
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
  refuse = (call) => call === `post /channels/${ticket.threadId}/messages` && outage()
  await sweepAt(NOW + 6 * DAY)
  assert.deepEqual([notesIn(ticket).length, notesIn(other).length], [0, 1])
  assert.equal((await load(ticket)).warnedAt, null)
  refuse = () => {}
  guild.available = false
  await sweepAt(NOW + 6 * DAY + 5 * MINUTE)
  assert.equal(notesIn(ticket).length, 0)
  guild.available = true
  await whileMongoIsDown(() => sweep(client))
  await sweep(client)
  assert.deepEqual(notesIn(ticket), [warningAt(NOW + 7 * DAY + 5 * MINUTE)])
})

test('a closed ticket that was not locked before a crash is locked later', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  refuse = (call) => call.startsWith('patch /channels') && outage()
  assert.equal(await inTicket(ticket, 'close', HELPER), 'Ticket closed.')
  assert.equal(threadOf(ticket).locked, false)
  refuse = () => {}
  at(NOW + 3 * DAY)
  await restart()
  assert.deepEqual([threadOf(ticket).locked, threadOf(ticket).archived], [true, true])
  calls = []
  await sweep(client)
  assert.deepEqual(calls, [])
})

// Deleted threads, and members and servers that leave

test('a ticket closes when its thread is deleted by hand', { skip }, async () => {
  await setUp({ transcriptChannelId: ARCHIVE, maxOpenPerMember: 2 })
  const ticket = await openTicket()
  const other = await openTicket()
  const deleteThread = async ({ threadId }) => {
    threads.delete(threadId)
    client.actions.ThreadDelete.handle({ id: threadId, guild_id: GUILD })
    await settled()
  }
  await deleteThread(ticket)
  const { status, closeReason } = await load(ticket)
  assert.deepEqual([status, closeReason], ['closed', 'The thread was deleted.'])
  assert.deepEqual(await eventsOf(ticket), ['opened alex discord', 'closed DestroyerBot auto'])
  assert.deepEqual(warnings, [
    'A ticket was closed without a transcript, because its thread was deleted',
  ])
  assert.equal((await load(other)).status, 'open')
  await inTicket(other, 'close', HELPER)
  await deleteThread(other)
  assert.equal(warnings.length, 1, 'closed tickets can lose their thread')
  assert.equal((await eventsOf(other)).length, 2)
})

test('tickets close when their channel is deleted', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  const other = await openTicket({ userId: FRIEND, channelId: LOBBY })
  threads.delete(ticket.threadId)
  client.actions.ChannelDelete.handle({ id: CHAT, guild_id: GUILD })
  await settled()
  assert.equal((await load(ticket)).status, 'closed')
  assert.equal((await load(other)).status, 'open')
})

test('threads that were deleted while the bot was offline are noticed', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  threads.delete(ticket.threadId)
  await restart()
  assert.equal((await load(ticket)).status, 'closed')
})

test('the thread says when the member left the server', { skip }, async () => {
  memberNames.set(USER, '*alex*')
  await setUp({ maxOpenPerMember: 2 })
  const ticket = await openTicket()
  const closed = await openTicket()
  await inTicket(closed, 'close', HELPER)
  const other = await openTicket({ userId: FRIEND })
  const from = threadOf(closed).messages.length
  const note = '**\\*alex\\*** left the server. This ticket stays open for staff.'
  inDiscord.delete(USER)
  const left = { guild_id: GUILD, user: memberData(USER).user }
  client.actions.GuildMemberRemove.handle(left, { status: 0 })
  await settled()
  assert.deepEqual(notesIn(ticket), [note])
  assert.deepEqual(notesIn(other), [])
  assert.equal(threadOf(closed).messages.length, from)
  assert.equal((await load(ticket)).status, 'open')
  await restart()
  assert.deepEqual(notesIn(ticket), [note], 'the catch-up does not repeat it')

  inDiscord.delete(FRIEND)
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
  client.actions.GuildDelete.handle({ id: GUILD })
  await settled()
  const removed = [NOW + 30 * DAY, NOW + 30 * DAY, NOW + DAY]
  assert.deepEqual(await deletions(), removed)
  at(NOW + 5 * DAY)
  await catchUp(client)
  assert.deepEqual(await deletions(), removed, 'the 30 days do not start again')

  guild = client.guilds._add(letBotSee(guildData()))
  client.emit('guildCreate', guild)
  await settled()
  assert.deepEqual(await deletions(), [null, NOW + 30 * DAY, NOW + DAY])

  // The bot was removed and came back while it was offline
  client.guilds.cache.delete(GUILD)
  await catchUp(client)
  assert.equal((await deletions())[0], NOW + 35 * DAY)
  await restart()
  assert.equal((await deletions())[0], null)
})

test('a server that is available again catches up on its tickets', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  threads.delete(ticket.threadId)
  client.channels._remove(ticket.threadId)
  guild.available = false
  await catchUp(client)
  assert.equal((await load(ticket)).status, 'open')
  guild.available = true
  client.emit('guildAvailable', guild)
  await settled()
  assert.equal((await load(ticket)).status, 'closed')
})

test('the shared catch-up includes tickets', { skip }, async () => {
  await setUp()
  const ticket = await openTicket()
  threads.delete(ticket.threadId)
  startBot()
  await startCatchingUp(client)
  mongoose.connection.off('connected', mongoose.connection.listeners('connected').at(-1))
  assert.equal((await load(ticket)).status, 'closed')
})

test('the query logs leave out tickets', () => {
  assert.ok(UNLOGGED_COLLECTIONS.includes(Ticket.collection.name))
})

// Requests from the web panel

const planRequest = ({ id: ticketId }) =>
  ScheduledJob.create({
    type: 'ticket-request',
    guildId: GUILD,
    runAt: new Date(),
    data: { ticketId },
  })
/** What the web panel stores to change a ticket */
async function askOnWeb(ticket, action, userId = HELPER, extra = {}) {
  const request = {
    id: snowflake(),
    action,
    by: { id: userId, name: 'Name on the website' },
    requestedAt: new Date(),
    ...extra,
  }
  await Ticket.updateOne({ _id: ticket.id }, { $set: { request, problem: null } })
  await planRequest(ticket)
}
async function doOnWeb(...args) {
  await askOnWeb(...args)
  await runDueJobs(client)
  const { problem, request } = await load(args[0])
  assert.equal(request, null)
  return problem
}

test('staff claim, give back, change people, close and reopen on the web', { skip }, async () => {
  await setUp({ transcriptChannelId: ARCHIVE })
  const ticket = await openTicket()
  await Ticket.updateOne({ _id: ticket.id }, { problem: 'An older problem' })
  assert.equal(await doOnWeb(ticket, 'claim'), null)
  const { claimedBy } = await load(ticket)
  assert.deepEqual([claimedBy.id, claimedBy.name], [HELPER, 'hana'])
  assert.equal(lastNote(ticket).content, `<@${HELPER}> is handling this ticket.`)
  await doOnWeb(ticket, 'unclaim')
  // Discord archived the quiet thread, and doesn't let anyone in until it is open again
  threadOf(ticket).archived = true
  client.channels.cache.get(ticket.threadId).archived = true
  await doOnWeb(ticket, 'add', HELPER, { userId: FRIEND })
  assert.ok(threadOf(ticket).members.has(FRIEND))
  await doOnWeb(ticket, 'remove', HELPER, { userId: FRIEND })
  assert.ok(!threadOf(ticket).members.has(FRIEND))
  await doOnWeb(ticket, 'close', MANAGER, { reason: 'Solved' })
  assert.equal((await load(ticket)).closeReason, 'Solved')
  assert.equal(threadOf(ticket).locked, true)
  assert.match(transcripts()[0].content, /Reason: Solved$/)
  assert.equal(await doOnWeb(ticket, 'reopen'), null)
  assert.equal(threadOf(ticket).locked, false)
  assert.deepEqual(await eventsOf(ticket), [
    'opened alex discord',
    'claimed hana web',
    'unclaimed hana web',
    `added hana web ${FRIEND}`,
    `removed hana web ${FRIEND}`,
    'closed mona web',
    'reopened hana web',
  ])
})

test('a web request is checked again with the roles of this moment', { skip }, async () => {
  await setUp({ types: [supportType, reportType] })
  const ticket = await openTicket()
  await askOnWeb(ticket, 'claim')
  // Lost after the web panel checked it. The bot still has the old roles in its cache
  memberRoles.set(HELPER, [])
  await runDueJobs(client)
  const refused = await load(ticket)
  assert.deepEqual([refused.claimedBy, refused.request, refused.problem], [null, null, NOT_STAFF])
  assert.deepEqual(notesIn(ticket), [])
  inDiscord.delete(HELPER_TWO)
  assert.equal(await doOnWeb(ticket, 'close', HELPER_TWO), NOT_STAFF)
  for (const action of ['claim', 'close', 'add', 'remove', 'reopen']) {
    assert.equal(await doOnWeb(ticket, action, REPORTER, { userId: FRIEND }), NOT_STAFF, action)
  }
  assert.equal((await load(ticket)).status, 'open')
  assert.equal(await doOnWeb(ticket, 'claim', MANAGER), null)
})

test('a refused web request leaves its reason as plain text', { skip }, async () => {
  await setUp({ transcriptChannelId: LOCKED })
  const ticket = await openTicket()
  await inTicket(ticket, 'claim', HELPER)
  assert.equal(await doOnWeb(ticket, 'claim', MANAGER), 'hana already claimed this.')
  assert.equal(
    await doOnWeb(ticket, 'remove', HELPER, { userId: USER }),
    "You can't remove the person who opened the ticket."
  )
  assert.equal(
    await doOnWeb(ticket, 'close'),
    "I can't save the transcript in #channel503, so this ticket stays open. Ask an admin to check my permissions there."
  )
  assert.equal((await load(ticket)).status, 'open')
  await updateTicketsAsync(GUILD, { transcriptChannelId: null })
  assert.equal(await doOnWeb(ticket, 'close'), null)
  assert.equal(await doOnWeb(ticket, 'claim'), 'This ticket is closed. Reopen it first.')
  threads.delete(ticket.threadId)
  assert.equal(
    await doOnWeb(ticket, 'reopen'),
    'The thread of this ticket was deleted, so the ticket is closed.'
  )
})

test('a web request that runs again after a crash is not done twice', { skip }, async () => {
  await setUp({ transcriptChannelId: ARCHIVE })
  const ticket = await openTicket()
  await askOnWeb(ticket, 'close')
  await planRequest(ticket)
  await Promise.all([runDueJobs(client), runDueJobs(client)])
  await planRequest(ticket)
  await runDueJobs(client)
  assert.equal(transcripts().length, 1)
  const { events, problem } = await load(ticket)
  assert.deepEqual([events.length, problem], [2, null])
})

test('a web request that keeps failing is given up after the retries', { skip }, async () => {
  await setUp({ transcriptChannelId: ARCHIVE })
  const ticket = await openTicket()
  await askOnWeb(ticket, 'close', HELPER, { reason: SECRET })
  refuse = (call) => call.startsWith(`post /channels/${ARCHIVE}`) && outage()
  for (let i = 0; i < 3; i++) {
    at(NOW + i * 30 * 1000)
    await runDueJobs(client)
    assert.equal((await load(ticket)).request.action, 'close')
  }
  at(NOW + 90 * 1000)
  await runDueJobs(client)
  const { problem, request, status } = await load(ticket)
  assert.deepEqual([problem, request, status], [UNAVAILABLE, null, 'open'])
  assert.deepEqual(errors, ['A ticket request from the web panel failed'])
})

test('a restart plans requests whose job got lost', { skip }, async () => {
  await setUp({ maxOpenPerMember: 2 })
  const ticket = await openTicket()
  const other = await openTicket()
  await askOnWeb(ticket, 'claim')
  await ScheduledJob.deleteMany()
  await askOnWeb(other, 'claim')
  await restart()
  assert.equal(await ScheduledJob.countDocuments({ type: 'ticket-request' }), 2)
  await runDueJobs(client)
  assert.equal((await load(ticket)).claimedBy.id, HELPER)
  assert.equal((await load(other)).claimedBy.id, HELPER)
  await askOnWeb(ticket, 'unclaim')
  client.actions.GuildDelete.handle({ id: GUILD })
  await settled()
  assert.equal((await load(ticket)).request, null)
  assert.equal(await ScheduledJob.countDocuments({ type: 'ticket-request' }), 0)
})
