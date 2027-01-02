/**
 * @fileoverview A bot with a small copy of Discord for the giveaway tests. It is outside test/, because
 * Node runs every file in there as a test.
 */

const { after, before, beforeEach, mock } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { basename } = require('node:path')

const uri = process.env.TEST_MONGO_URI
const skip = uri ? false : 'set TEST_MONGO_URI to a throwaway MongoDB to run this'

const noop = () => {}

// What changes during a test. It is one object, because test files can't assign the variables of this one
const bot = {
  warnings: undefined,
  errors: undefined,
  backup: '{}',
  client: undefined,
  guild: undefined,
  posts: undefined,
  directMessages: undefined,
  memberRoles: undefined,
  inDiscord: undefined,
  replies: undefined,
  suggestions: undefined,
  refuse: undefined,
}

require.cache[require.resolve('../logger')] = {
  loaded: true,
  exports: {
    debug: noop,
    info: noop,
    warn: (context, message) => bot.warnings.push(message),
    error: (context, message) => bot.errors.push(`${message}: ${context.error}`),
  },
}
process.env.MONGO_CONNECTION_STRING = uri
// Test files run at the same time, so each one needs its own database
process.env.MONGO_DATABASE_NAME = `destroyerbot_${basename(require.main.filename, '.test.js').replace(/\W/g, '_')}_test`
const { existsSync, readFileSync, renameSync, writeFileSync } = fs
const isBackup = (path) => String(path).endsWith('guildSettings.json')
fs.existsSync = (path) => isBackup(path) || existsSync(path)
fs.readFileSync = (path, ...rest) => (isBackup(path) ? bot.backup : readFileSync(path, ...rest))
fs.renameSync = (path, ...rest) => isBackup(path) || renameSync(path, ...rest)
fs.writeFileSync = (path, data, ...rest) => {
  if (isBackup(path)) bot.backup = data
  else writeFileSync(path, data, ...rest)
}

// The wait before a new entry count is shown. `passTenSeconds` runs it
let countTimers = []
const { setTimeout } = global
global.setTimeout = (run, ms, ...rest) =>
  ms === 10_000 ? countTimers.push(run) : setTimeout(run, ms, ...rest)
const mongoose = require('mongoose')
const { connectToDatabase } = require('../utils/database')
const { catchUp } = require('../utils/giveaway')
const { runDueJobs } = require('../utils/scheduler')
const Giveaway = require('../models/Giveaway')
const GiveawayEntry = require('../models/GiveawayEntry')
const {
  ApplicationCommandOptionType: OptionType,
  Client,
  Collection,
  DiscordAPIError,
  InteractionResponseType,
  Partials,
  PermissionFlagsBits: Flags,
  RESTJSONErrorCodes,
} = require('discord.js')
const commands = ['giveaway', 'giveaway-settings'].map((file) =>
  require(`../commands/admin/${file}`)
)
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
const LIMIT = 'This server already has 10 active giveaways. End one first.'
const NOBODY_LEFT = 'There are no other valid entries to pick from.'
const ENTERED = "You're in this giveaway. Good luck!"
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
let running
let deferredFlags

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
  roles: bot.memberRoles.get(id) ?? [],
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
    bot.client.rest[method] = async (route, { body } = {}) => {
      const error = await bot.refuse(`${method} ${route}`, body)
      if (error) throw error
      return handler(route.split('/').slice(1), body)
    }
  }
  const message = (id, channelId) => ({ id, channel_id: channelId, author: { id: BOT } })
  const saveReply = ({ content, embeds, components, flags }) => {
    bot.replies.push({ content, embed: embeds?.[0], components, isPrivate: flags === 64 })
    return message(nextId(), CHAT)
  }
  const findPost = (id) => {
    if (!bot.posts.has(id)) throw discordError(RESTJSONErrorCodes.UnknownMessage)
    return bot.posts.get(id)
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
        bot.suggestions = body.data.choices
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
      bot.directMessages.push({ userId: channelId.slice(2), ...body })
      return message(nextId(), channelId)
    }
    // Discord returns the first message if the same nonce is sent again
    const same = [...bot.posts].find(([, post]) => body.enforce_nonce && post.nonce === body.nonce)
    const id = same?.[0] ?? nextId()
    if (!same) bot.posts.set(id, { channelId, ...body })
    return message(id, channelId)
  })
  const send = ({ d }) =>
    setImmediate(() =>
      bot.client.ws.handlePacket({
        t: 'GUILD_MEMBERS_CHUNK',
        d: {
          guild_id: GUILD,
          nonce: d.nonce,
          members: d.user_ids.filter((id) => bot.inDiscord.has(id)).map((id) => memberData(id)),
          not_found: d.user_ids.filter((id) => !bot.inDiscord.has(id)),
          chunk_index: 0,
          chunk_count: 1,
        },
      })
    )
  bot.client.ws.shards.set(0, { id: 0, send })
}

const at = (time) => mock.timers.setTime(time)

beforeEach(async () => {
  mock.timers.reset()
  mock.timers.enable({ apis: ['Date'], now: NOW })
  bot.warnings = []
  bot.errors = []
  bot.backup = '{}'
  running = []
  countTimers = []
  bot.posts = new Map()
  bot.directMessages = []
  bot.replies = []
  bot.refuse = noop
  bot.memberRoles = new Map([
    [BOT, ['10']],
    [ADMIN, ['6']],
    [HOST, [HOST_ROLE]],
  ])
  bot.inDiscord = new Set([BOT, OWNER, ADMIN, HOST, USER, FRIEND, THIRD])
  startBot()
  if (!skip) {
    await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany()))
  }
})

function startBot() {
  bot.client = new Client({ intents: [], partials: [Partials.GuildMember] })
  bot.client.user = { id: BOT }
  bot.client.commands = new Collection(commands.map((command) => [command.data.name, command]))
  bot.guild = bot.client.guilds._add(guildData())
  answerRequests()
  for (const event of eventFiles) {
    bot.client.on(event.name, (...args) => running.push(event.execute(...args)))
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
  channel: { id: channelId, type: bot.guild.channels.cache.get(channelId).type },
  member: { ...memberData(userId), permissions: '0' },
  entitlements: [],
  authorizing_integration_owners: {},
})

/** Run `/name subcommand`, and return the last answer */
async function command(path, values = {}, { userId = ADMIN, channelId, focused } = {}) {
  const [name, subcommand] = path.split(' ')
  const { options } = bot.client.commands
    .get(name)
    .data.toJSON()
    .options.find((option) => option.name === subcommand)
  const resolved = { roles: {}, channels: {}, users: {}, members: {} }
  const given = Object.entries(values).map(([optionName, value]) => {
    const { type } = options.find((option) => option.name === optionName)
    if (type === OptionType.Role) {
      const { name: roleName, rawPosition } = bot.guild.roles.cache.get(value)
      resolved.roles[value] = { id: value, name: roleName, position: rawPosition }
    }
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
  await settled()
  const answer = bot.replies.at(-1)
  if (!focused) assert.ok(answer.isPrivate, 'every answer is private')
  return answer
}
const say = async (...args) => (await command(...args)).content

/** Click a button, and return the private answer */
async function click(customId, { userId = USER, joinedAt } = {}) {
  const from = bot.replies.length
  bot.client.actions.InteractionCreate.handle({
    ...interactionData(userId),
    member: { ...memberData(userId, joinedAt), permissions: '0' },
    type: 3,
    message: { id: '8000', channel_id: CHAT, author: { id: BOT } },
    data: { custom_id: customId, component_type: 2 },
  })
  await settled()
  const answers = bot.replies.slice(from)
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
const postOf = async (giveaway) => bot.posts.get((await load(giveaway)).messageId)
const fieldsOf = ({ embeds: [{ fields }] }) =>
  Object.fromEntries(fields.map(({ name, value }) => [name, value]))
const buttonsOf = ({ components }) =>
  components.flatMap((row) => row.components).map(({ custom_id: id, disabled }) => [id, !!disabled])
const winnersOn = async (giveaway) => fieldsOf(await postOf(giveaway)).Winners
/** Messages that announce winners, without the posts of the giveaways themselves */
const announcements = () => [...bot.posts.values()].filter(({ content }) => content)
const pinged = () => announcements().map(({ allowed_mentions: { users } }) => users)

/** What the bot does in its next check at a time */
async function checkAt(time) {
  at(time)
  await runDueJobs(bot.client)
}
/** Start the bot again, and let it catch up */
async function restart() {
  startBot()
  await catchUp(bot.client)
  await runDueJobs(bot.client)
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
/** Hold back a request to Discord until `release` is called */
function holdBack(start) {
  let release
  const held = new Promise((resolve) => (release = resolve))
  const reached = new Promise((resolve) => {
    bot.refuse = async (call) => {
      if (!call.startsWith(start)) return
      bot.refuse = noop
      resolve()
      await held
    }
  })
  return { reached, release }
}

const unix = (time) => Math.floor(time / 1000)

module.exports = {
  bot,
  skip,
  noop,
  GUILD,
  BOT,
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
  MINUTE,
  HOUR,
  DAY,
  NOW,
  UNAVAILABLE,
  ENDED,
  LIMIT,
  NOBODY_LEFT,
  ENTERED,
  cantPostIn,
  NOT_A_HOST,
  channel,
  discordError,
  at,
  settled,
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
  winnersOn,
  announcements,
  pinged,
  checkAt,
  restart,
  addEntries,
  startWithEntries,
  endWith,
  holdBack,
  unix,
}
