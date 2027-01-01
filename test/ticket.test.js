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
const { connectToDatabase } = require('../utils/database')
const { getTicketsAsync, updateTicketsAsync } = require('../utils/guildSettings')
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
const commands = ['admin/ticket-settings'].map((file) => require(`../commands/${file}`))
const eventFiles = ['interactionCreate'].map((file) => require(`../events/${file}`))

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

const snowflake = () => String(SnowflakeUtil.generate())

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
    const data = { ...message(postId, channelId), ...body, timestamp: new Date().toISOString() }
    thread.messages.push(data)
    return { ...data, components: [] }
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
