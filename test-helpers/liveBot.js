/**
 * @fileoverview A bot with a small copy of Discord for the live alert tests. It is outside test/, because
 * Node runs every file in there as a test.
 */

const { after, before, beforeEach, mock } = require('node:test')
const fs = require('node:fs')
const { basename } = require('node:path')

const uri = process.env.TEST_MONGO_URI
const skip = uri ? false : 'set TEST_MONGO_URI to a throwaway MongoDB to run this'

// What changes during a test. It is one object, because test files can't assign the variables of this one
const bot = {
  warnings: [],
  errors: [],
  /** Everything that reached the logs, with the structured part */
  logged: [],
  backup: '{}',
  live: undefined,
  client: undefined,
  /** What Discord has: messages by ID, and the requests the bot made */
  messages: undefined,
  sent: undefined,
  edits: undefined,
  sendErrors: undefined,
  editErrors: undefined,
  /** What the platforms have */
  accounts: undefined,
  requests: undefined,
  failures: undefined,
  replies: undefined,
  suggestions: undefined,
}

const log = (list) => (context, message) => {
  bot.logged.push(JSON.stringify(context), String(message))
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
const mongoose = require('mongoose')
const { connectToDatabase } = require('../utils/database')
const { addStreamerAsync, updateLiveAsync } = require('../utils/guildSettings')
const LiveChannel = require('../models/LiveChannel')
const LivePost = require('../models/LivePost')
const {
  ChannelType,
  Client,
  Collection,
  DiscordAPIError,
  InteractionResponseType,
  PermissionFlagsBits: Flags,
  RESTJSONErrorCodes,
} = require('discord.js')

const eventFiles = ['guildCreate', 'guildDelete', 'interactionCreate'].map((file) =>
  require(`../events/${file}`)
)

const GUILD = '1000'
const OTHER_GUILD = '2000'
const BOT = '200'
const OWNER = '201'
const ADMIN = '202'
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const SECRETS = {
  TWITCH_CLIENT_ID: 'twitch-id',
  TWITCH_CLIENT_SECRET: 'twitch-secret',
  KICK_CLIENT_ID: 'kick-id',
  KICK_CLIENT_SECRET: 'kick-secret',
  YOUTUBE_API_KEY: 'youtube-key',
}

before(async () => {
  if (!skip) await connectToDatabase()
})
after(async () => {
  if (!skip) await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})
let streams
let running = []
let lastId = 9000
const nextId = () => String(++lastId)

/** Load the code again, as a restart does. Only MongoDB and Discord keep their state */
function restart() {
  for (const path of Object.keys(require.cache)) {
    if (/utils[\\/]live(Platforms)?[\\/]|admin[\\/]live\.js/.test(path)) delete require.cache[path]
  }
  bot.live = require('../utils/live')
  const command = require('../commands/admin/live')
  bot.client.commands = new Collection([[command.data.name, command]])
}

const channelOf = (guildId) => `${guildId}5`
const lockedOf = (guildId) => `${guildId}6`
const otherOf = (guildId) => `${guildId}7`
const roleOf = (guildId) => `${guildId}8`
const memberData = (id, roles = []) => ({
  user: { id, username: `user${id}`, bot: id === BOT },
  roles,
  joined_at: '2026-01-01T00:00:00.000Z',
})
const POSTING = Flags.ViewChannel | Flags.SendMessages | Flags.EmbedLinks
const textChannel = (id, denied) => ({
  id,
  type: ChannelType.GuildText,
  name: `channel${id}`,
  permission_overwrites: denied ? [{ id: BOT, type: 1, allow: '0', deny: String(denied) }] : [],
})
const addGuild = (id, permissions = POSTING) =>
  bot.client.guilds._add({
    id,
    name: `Server ${id}`,
    owner_id: OWNER,
    shardId: 0,
    channels: [
      textChannel(channelOf(id)),
      textChannel(lockedOf(id), Flags.EmbedLinks),
      textChannel(otherOf(id)),
    ],
    roles: [
      { id, name: '@everyone', position: 0, permissions: String(permissions) },
      { id: roleOf(id), name: 'Streams', position: 1, permissions: '0', mentionable: true },
      { id: `${id}9`, name: 'Quiet', position: 2, permissions: '0', mentionable: false },
    ],
    members: [memberData(BOT), memberData(OWNER), memberData(ADMIN)],
  })
const discordError = (name, message = 'Discord said no') => {
  const code = RESTJSONErrorCodes[name]
  return new DiscordAPIError({ code, message }, code, 403, 'POST', 'url', {})
}

function answerDiscord() {
  const nonces = new Map()
  const answer = (id, channelId, body) => ({
    id,
    channel_id: channelId,
    author: { id: BOT },
    content: body.content,
  })
  const reply = ({ content, embeds }, isPrivate) => {
    bot.replies.push({ content, embeds, isPrivate })
    return answer(nextId(), channelOf(GUILD), { content })
  }
  let isPrivate
  bot.client.rest.post = async (route, { body }) => {
    if (route.startsWith('/webhooks')) return reply(body, body.flags === 64)
    if (route.startsWith('/interactions')) {
      if (body.type === InteractionResponseType.DeferredChannelMessageWithSource) {
        isPrivate = body.data?.flags === 64
      } else bot.suggestions = body.data.choices.map(({ name, value }) => ({ name, value }))
      return
    }
    const channelId = route.split('/')[2]
    const error = bot.sendErrors.shift()
    if (error) throw error
    if (body.enforce_nonce && nonces.has(body.nonce)) {
      return answer(nonces.get(body.nonce), channelId, body)
    }
    const id = nextId()
    nonces.set(body.nonce, id)
    bot.sent.push({ id, channelId, ...body })
    bot.messages.set(id, { channelId, ...body })
    return answer(id, channelId, body)
  }
  bot.client.rest.patch = async (route, { body }) => {
    if (route.startsWith('/webhooks')) return reply(body, isPrivate)
    const [, , channelId, , id] = route.split('/')
    const error = bot.editErrors.shift()
    if (error) throw error
    if (!bot.messages.has(id)) throw discordError('UnknownMessage')
    bot.edits.push({ id, channelId, ...body })
    bot.messages.set(id, { channelId, ...body })
    return answer(id, channelId, body)
  }
  bot.client.rest.delete = async (route) => {
    const id = route.split('/')[4]
    const error = bot.editErrors.shift()
    if (error) throw error
    if (!bot.messages.delete(id)) throw discordError('UnknownMessage')
  }
}

const json = (body, status = 200, headers) => Response.json(body, { status, headers })
const iso = (date) => new Date(date).toISOString()
/** The streams of the accounts in a request */
const liveOf = (platform, ids) =>
  ids.filter((id) => streams[platform][id]).map((id) => [id, streams[platform][id]])

const API = {
  'id.twitch.tv': () => json({ access_token: 'twitch-token', expires_in: 5000000 }),
  'id.kick.com': () => json({ access_token: 'kick-token', expires_in: 5000000 }),
  'helix/users': (query) =>
    json({
      data: Object.entries(bot.accounts.twitch)
        .filter(([id, name]) => {
          const login = name.toLowerCase()
          return query.getAll('login').includes(login) || query.getAll('id').includes(id)
        })
        .map(([id, name]) => ({ id, login: name.toLowerCase(), display_name: name })),
    }),
  'helix/streams': (query) =>
    json({
      data: liveOf('twitch', query.getAll('user_id')).map(([userId, stream]) => ({
        id: stream.id,
        user_id: userId,
        type: 'live',
        title: stream.title,
        game_name: stream.game,
        started_at: iso(stream.startedAt),
        thumbnail_url: 'https://pictures.test/{width}x{height}.jpg',
      })),
    }),
  'public/v1/channels': (query) =>
    json({
      data: Object.entries(bot.accounts.kick)
        .filter(
          ([id, slug]) =>
            query.getAll('slug').includes(slug) || query.getAll('broadcaster_user_id').includes(id)
        )
        .map(([id, slug]) => ({ broadcaster_user_id: Number(id), slug })),
    }),
  'users/livestreams': (query) =>
    json({
      data: liveOf('kick', query.getAll('user_id')).map(([userId, stream]) => ({
        id: stream.id,
        broadcaster_user: { id: Number(userId) },
        title: stream.title,
        category: { name: stream.game },
        started_at: iso(stream.startedAt),
        thumbnail: 'https://pictures.test/kick.webp',
      })),
    }),
  'youtube/v3/channels': (query) =>
    json({
      items: Object.entries(bot.accounts.youtube)
        .filter(
          ([id, name]) =>
            query.get('forHandle') === `@${name.toLowerCase()}` ||
            query.get('id')?.split(',').includes(id)
        )
        .map(([id, title]) => ({ id, snippet: { title } })),
    }),
  'youtube/v3/playlistItems': (query) => {
    const stream = streams.youtube[query.get('playlistId').replace('UU', 'UC')]
    const isListed = stream && !stream.hasNewerUploads
    return json({ items: isListed ? [{ contentDetails: { videoId: stream.id } }] : [] })
  },
  'youtube/v3/videos': (query) =>
    json({
      items: Object.entries(streams.youtube)
        .filter(([, { id }]) => query.get('id').split(',').includes(id))
        .map(([channelId, stream]) => ({
          id: stream.id,
          snippet: {
            channelId,
            title: stream.title,
            liveBroadcastContent: stream.broadcast ?? 'live',
            thumbnails: {},
          },
          contentDetails: stream.isPremiere ? {} : { duration: 'P0D' },
          liveStreamingDetails: {
            scheduledStartTime: iso(stream.startedAt),
            ...(stream.broadcast !== 'upcoming' && { actualStartTime: iso(stream.startedAt) }),
          },
        })),
    }),
}
const HOSTS = { twitch: 'twitch.tv', kick: 'kick.com', youtube: 'googleapis.com' }

globalThis.fetch = async (url) => {
  const { hostname, searchParams } = new URL(url)
  bot.requests.push(String(url))
  const platform = Object.keys(HOSTS).find((key) => hostname.endsWith(HOSTS[key]))
  const failure = bot.failures[platform]?.(String(url))
  if (failure) return failure
  return Object.entries(API).find(([part]) => String(url).includes(part))[1](searchParams)
}
const requestsTo = (part) => bot.requests.filter((url) => url.includes(part))

beforeEach(async () => {
  Object.assign(process.env, SECRETS)
  delete process.env.YOUTUBE_MAX_CHANNELS
  bot.client = new Client({ intents: [] })
  bot.client.user = { id: BOT }
  bot.messages = new Map()
  bot.sent = []
  bot.edits = []
  bot.replies = []
  bot.sendErrors = []
  bot.editErrors = []
  bot.accounts = {
    twitch: { 11: 'Ninja', 12: 'Shroud' },
    kick: { 21: 'xqc' },
    youtube: { UCaaaaaaaaaaaaaaaaaaaaaa: 'Chess' },
  }
  streams = { twitch: {}, kick: {}, youtube: {} }
  bot.requests = []
  bot.failures = {}
  addGuild(GUILD)
  answerDiscord()
  restart()
  for (const event of eventFiles) {
    bot.client.on(event.name, (...args) => running.push(event.execute(...args)))
  }
  mock.timers.reset()
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-06-15T12:00:00Z') })
  bot.warnings = []
  bot.errors = []
  bot.logged = []
  bot.backup = '{}'
  if (!skip) {
    await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany()))
  }
})
const streamer = (name, extra = {}) => ({
  platform: 'twitch',
  name,
  channelId: null,
  message: null,
  roleId: null,
  ...extra,
})
const follow = (name, extra, guildId = GUILD) =>
  addStreamerAsync(guildId, streamer(name, extra), [name])

async function whileMongoIsDown(run) {
  Object.defineProperty(mongoose.connection, 'readyState', { get: () => 0, configurable: true })
  try {
    return await run()
  } finally {
    delete mongoose.connection.readyState
  }
}
const YOUTUBE_ID = 'UCaaaaaaaaaaaaaaaaaaaaaa'
const minutes = (count) => mock.timers.tick(count * MINUTE)
const check = (platform = 'twitch') => bot.live.checkPlatform(bot.client, platform)
/** Let time pass with a check every minute */
async function pass(count, platform) {
  for (let i = 0; i < count; i++) {
    minutes(1)
    await check(platform)
  }
}
const turnOn = (changes, guildId = GUILD) =>
  updateLiveAsync(guildId, { enabled: true, channelId: channelOf(guildId), ...changes })
function goLive(id = '11', extra = {}, platform = 'twitch') {
  const stream = { id: `stream${nextId()}`, title: 'Ranked', game: 'Chess', startedAt: Date.now() }
  return (streams[platform][id] = { ...stream, ...extra })
}
function stop(id = '11', platform = 'twitch') {
  delete streams[platform][id]
}
/** A server that follows Ninja, and was already checked once */
async function followNinja(changes) {
  await turnOn(changes)
  await follow('ninja')
  await check()
  minutes(1)
}
const findChannel = (name = 'ninja', platform = 'twitch') =>
  LiveChannel.findOne({ platform, names: name })
const posts = () => LivePost.find().lean()
const contents = () => bot.sent.map(({ content }) => content)

async function settled() {
  while (running.length > 0) await Promise.all(running.splice(0))
}

module.exports = {
  bot,
  skip,
  GUILD,
  OTHER_GUILD,
  BOT,
  ADMIN,
  MINUTE,
  HOUR,
  DAY,
  SECRETS,
  nextId,
  restart,
  channelOf,
  lockedOf,
  otherOf,
  roleOf,
  memberData,
  addGuild,
  discordError,
  json,
  requestsTo,
  streamer,
  follow,
  whileMongoIsDown,
  YOUTUBE_ID,
  minutes,
  check,
  pass,
  turnOn,
  goLive,
  stop,
  followNinja,
  findChannel,
  posts,
  contents,
  settled,
}
