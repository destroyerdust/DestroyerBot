/**
 * @fileoverview A bot with a small copy of Discord for the ticket tests. It is outside test/, because
 * Node runs every file in there as a test.
 */

const { after, afterEach, before, beforeEach, mock } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { basename } = require('node:path')
const uri = process.env.TEST_MONGO_URI
const skip = uri ? false : 'set TEST_MONGO_URI to a throwaway MongoDB to run this'
// What changes during a test. It is one object, because test files can't assign the variables of this one
const bot = {}

// What people write in these tests. None of it may reach the logs
const SECRET = 'top-secret'

bot.logLines = []

const log = (list) => (context, message) => {
  bot.logLines.push(JSON.stringify([context, context?.stack, context?.requestBody, message]))
  list?.().push(message)
}

require.cache[require.resolve('../logger')] = {
  loaded: true,
  exports: {
    debug: log(),
    info: log(),
    warn: log(() => bot.warnings),
    error: log(() => bot.errors),
  },
}

process.env.MONGO_CONNECTION_STRING = uri

// Test files run at the same time, so each one needs its own database
process.env.MONGO_DATABASE_NAME = `destroyerbot_${basename(require.main.filename, '.test.js')}`

bot.backup = '{}'
const { existsSync, readFileSync, renameSync, writeFileSync } = fs
const isBackup = (path) => String(path).endsWith('guildSettings.json')
fs.existsSync = (path) => isBackup(path) || existsSync(path)
fs.readFileSync = (path, ...rest) => (isBackup(path) ? bot.backup : readFileSync(path, ...rest))
fs.renameSync = (path, ...rest) => isBackup(path) || renameSync(path, ...rest)

fs.writeFileSync = (path, data, ...rest) => {
  if (isBackup(path)) bot.backup = data
  else writeFileSync(path, data, ...rest)
}

const mongoose = require('mongoose')
const { connectToDatabase } = require('../utils/database')
const { getTicketsAsync, updateTicketsAsync } = require('../utils/guildSettings')
const { catchUp, sweep } = require('../utils/ticket')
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
    username: bot.memberNames.get(userId) ?? `user${Number(BigInt(userId) % 1000n)}`,
    bot: userId === BOT,
  },
  roles: bot.memberRoles.get(userId) ?? [],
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
  threads: [...bot.threads.values()].filter(({ archived }) => !archived).map(threadData),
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
  members: [...bot.inDiscord].map(memberData),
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
    bot.client.rest[method] = async (route, { body, files, query } = {}) => {
      const call = `${method} ${route}`
      const error = await bot.refuse(call, body)
      if (error) throw error
      if (method !== 'get' && !/interactions|webhooks/.test(route)) bot.calls.push(call)
      return handler(route.split('/').slice(1), { body, files, query })
    }
  }
  const message = (messageId, channelId) => ({
    id: messageId,
    channel_id: channelId,
    author: memberData(BOT).user,
  })
  const saveReply = ({ content, embeds, components, flags }) => {
    bot.replies.push({ content, embed: embeds?.[0], embeds, components, isPrivate: flags === 64 })
    return message(snowflake(), CHAT)
  }
  const findChannel = (channelId) => {
    const found = bot.threads.get(channelId) ?? bot.guild.channels.cache.get(channelId)
    if (!found || (found.isThread?.() && !bot.threads.has(channelId))) {
      throw discordError(Codes.UnknownChannel)
    }
    return found
  }
  const findPost = (channelId, postId) => {
    findChannel(channelId)
    if (bot.posts.get(postId)?.channelId !== channelId) throw discordError(Codes.UnknownMessage)
    return bot.posts.get(postId)
  }
  const findThread = (threadId) => {
    findChannel(threadId)
    return bot.threads.get(threadId)
  }

  respond('get', ([kind, channelId, rest, postId], { query }) => {
    if (kind === 'guilds') {
      if (rest === 'roles') return bot.memberCounts
      const userId = postId
      if (!bot.inDiscord.has(userId)) throw discordError(Codes.UnknownMember)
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
    if (kind === 'webhooks') return saveReply({ ...body, flags: bot.deferredFlags })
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
      bot.posts.delete(targetId)
      return
    }
    findThread(channelId)
    bot.threads.delete(channelId)
  })
  respond('post', ([kind, channelId, rest], { body, files }) => {
    if (kind === 'webhooks') return saveReply(body)
    if (kind === 'interactions') {
      if (body.type === InteractionResponseType.ApplicationCommandAutocompleteResult) {
        bot.suggestions = body.data.choices
      }
      if (body.type === InteractionResponseType.Modal) bot.modal = body.data
      if (body.type === InteractionResponseType.ChannelMessageWithSource) saveReply(body.data)
      bot.deferredFlags = body.data?.flags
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
      bot.threads.set(thread.id, thread)
      return threadData(thread)
    }
    findChannel(channelId)
    const postId = snowflake()
    const thread = bot.threads.get(channelId)
    if (!thread) {
      bot.posts.set(postId, { channelId, ...body, files })
      return message(postId, channelId)
    }
    thread.archived = false
    const timestamp = new Date().toISOString()
    const data = JSON.parse(JSON.stringify({ ...message(postId, channelId), ...body, timestamp }))
    thread.messages.push(data)
    return data
  })
  bot.client.ws.shards.set(0, {
    id: 0,
    send: ({ d }) =>
      setImmediate(() =>
        bot.client.ws.handlePacket({
          t: 'GUILD_MEMBERS_CHUNK',
          d: {
            guild_id: GUILD,
            nonce: d.nonce,
            members: d.user_ids.filter((userId) => bot.inDiscord.has(userId)).map(memberData),
            not_found: d.user_ids.filter((userId) => !bot.inDiscord.has(userId)),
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
  bot.warnings = []
  bot.errors = []
  bot.logLines = []
  bot.backup = '{}'
  bot.running = []
  bot.posts = new Map()
  bot.threads = new Map()
  bot.replies = []
  bot.calls = []
  bot.refuse = () => {}
  bot.memberCounts = {}
  bot.memberNames = new Map([
    [USER, 'alex'],
    [HELPER, 'hana'],
    [HELPER_TWO, 'theo'],
    [MANAGER, 'mona'],
  ])
  bot.memberRoles = new Map([
    [BOT, [BOT_ROLE]],
    [MANAGER, [MANAGER_ROLE]],
    [HELPER, [HELPER_ROLE]],
    [HELPER_TWO, [HELPER_ROLE]],
    [REPORTER, [REPORT_ROLE]],
  ])
  bot.inDiscord = new Set([BOT, OWNER, MANAGER, HELPER, HELPER_TWO, REPORTER, USER, FRIEND])
  startBot()
  if (!skip) {
    await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany()))
  }
})

afterEach(() => {
  assert.ok(!bot.logLines.join('\n').includes(SECRET), 'nothing that people wrote is in the logs')
})

function startBot() {
  bot.client = new Client({ intents: [], partials: [Partials.GuildMember] })
  bot.client.user = { id: BOT, username: 'DestroyerBot' }
  bot.client.commands = new Collection(commands.map((command) => [command.data.name, command]))
  bot.guild = bot.client.guilds._add(letBotSee(guildData()))
  answerRequests()
  for (const event of eventFiles) {
    bot.client.on(event.name, (...args) => bot.running.push(event.execute(...args)))
  }
}

async function settled() {
  while (bot.running.length > 0) await Promise.all(bot.running.splice(0))
}

const interactionData = (userId, channelId) => ({
  id: snowflake(),
  application_id: BOT,
  token: 'token',
  guild_id: GUILD,
  channel: bot.threads.has(channelId)
    ? threadData(bot.threads.get(channelId))
    : { id: channelId, type: 0 },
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
  const { options = [] } = bot.client.commands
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
  bot.client.actions.InteractionCreate.handle({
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
  const answer = bot.replies.at(-1)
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

const postPanel = (values) => say('ticket-settings panel', { channel: CHAT, ...values })
const panels = () => [...bot.posts].map(([postId, post]) => ({ id: postId, ...post }))

/** Send a form, and return the private answer */
async function submit(
  customId,
  fields,
  { userId = USER, channelId = CHAT, isWaiting = true } = {}
) {
  const from = bot.replies.length
  bot.client.actions.InteractionCreate.handle({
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
  const answers = bot.replies.slice(from)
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
const threadOf = ({ threadId }) => bot.threads.get(threadId)
const textsIn = (ticket) => threadOf(ticket).messages.map(({ content }) => content)

const eventsOf = async (ticket) =>
  (await load(ticket)).events.map(({ action, by, via, userId }) =>
    [action, by.name, via, userId].filter(Boolean).join(' ')
  )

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
  bot.client.actions.MessageCreate.handle({ ...data, guild_id: GUILD, member })
  await settled()
  return user
}

const transcripts = () => [...bot.posts.values()].filter(({ channelId }) => channelId === ARCHIVE)

/** Start the bot again, and let it catch up */
async function restart() {
  startBot()
  await catchUp(bot.client)
  await sweep(bot.client)
}

module.exports = {
  skip,
  GUILD,
  settings,
  bot,
  HELPER_ROLE,
  REPORT_ROLE,
  supportType,
  reportType,
  say,
  setUp,
  SUPPORT,
  REPORTS,
  settled,
  command,
  id,
  role,
  LOBBY,
  ARCHIVE,
  LOCKED,
  whileMongoIsDown,
  CHAT,
  UNAVAILABLE,
  postPanel,
  panels,
  discordError,
  NOW,
  outage,
  at,
  fieldsOf,
  BOT,
  USER,
  memberData,
  snowflake,
  interactionData,
  answerSince,
  FORM,
  open,
  newest,
  eventsOf,
  HELPER,
  FRIEND,
  openTicket,
  load,
  SECRET,
  submit,
  OWNER,
  MANAGER,
  REPORTER,
  NOT_STAFF,
  inTicket,
  HELPER_TWO,
  lastNote,
  notesIn,
  channel,
  threadOf,
  HOUR,
  DAY,
  MINUTE,
  write,
  transcripts,
  restart,
  guildData,
  letBotSee,
  startBot,
}
