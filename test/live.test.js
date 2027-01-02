const { after, before, beforeEach, mock, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')

const uri = process.env.TEST_MONGO_URI
const skip = uri ? false : 'set TEST_MONGO_URI to a throwaway MongoDB to run this'

const noop = () => {}
let warnings = []
let errors = []
/** Everything that reached the logs, with the structured part */
let logged = []
const log = (list) => (context, message) => {
  logged.push(JSON.stringify(context), String(message))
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
process.env.MONGO_DATABASE_NAME = 'destroyerbot_live_test'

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
const autorole = require('../utils/autorole')
const { startCatchingUp } = require('../utils/catchUp')
const { connectToDatabase } = require('../utils/database')
const {
  DEFAULT_RESTRICTED_COMMANDS,
  addStreamerAsync,
  deleteLiveAsync,
  getLiveAsync,
  removeStreamerAsync,
  updateLiveAsync,
  updateStreamerAsync,
} = require('../utils/guildSettings')
const { runMigration } = require('../utils/migrateToMongoDB')
const { runDueJobs } = require('../utils/scheduler')
const GuildSettings = require('../models/GuildSettings')
const LiveChannel = require('../models/LiveChannel')
const LivePost = require('../models/LivePost')
const ScheduledJob = require('../models/ScheduledJob')
const {
  ApplicationCommandOptionType: OptionType,
  ChannelType,
  Client,
  Collection,
  DiscordAPIError,
  InteractionResponseType,
  PermissionFlagsBits: Flags,
  RESTJSONErrorCodes,
  embedLength,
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
const DEFAULTS = {
  enabled: false,
  channelId: null,
  message: '{streamer} is live on {platform}!',
  roleId: null,
  onEnd: 'edit',
  streamers: [],
}

before(async () => {
  if (!skip) await connectToDatabase()
})
after(async () => {
  if (!skip) await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})

let live
let client
/** What Discord has: messages by ID, and the requests the bot made */
let messages
let sent
let edits
let sendErrors
let editErrors
/** What the platforms have */
let accounts
let streams
let requests
let failures
let replies
let suggestions
let running = []
let lastId = 9000
const nextId = () => String(++lastId)

/** Load the code again, as a restart does. Only MongoDB and Discord keep their state */
function restart() {
  for (const path of Object.keys(require.cache)) {
    if (/utils[\\/]live(Platforms)?[\\/]|admin[\\/]live\.js/.test(path)) delete require.cache[path]
  }
  live = require('../utils/live')
  const command = require('../commands/admin/live')
  client.commands = new Collection([[command.data.name, command]])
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
  client.guilds._add({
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

const discordIsDown = () => Object.assign(new Error('Service Unavailable'), { status: 503 })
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
    replies.push({ content, embeds, isPrivate })
    return answer(nextId(), channelOf(GUILD), { content })
  }
  let isPrivate
  client.rest.post = async (route, { body }) => {
    if (route.startsWith('/webhooks')) return reply(body, body.flags === 64)
    if (route.startsWith('/interactions')) {
      if (body.type === InteractionResponseType.DeferredChannelMessageWithSource) {
        isPrivate = body.data?.flags === 64
      } else suggestions = body.data.choices.map(({ name, value }) => ({ name, value }))
      return
    }
    const channelId = route.split('/')[2]
    const error = sendErrors.shift()
    if (error) throw error
    if (body.enforce_nonce && nonces.has(body.nonce)) {
      return answer(nonces.get(body.nonce), channelId, body)
    }
    const id = nextId()
    nonces.set(body.nonce, id)
    sent.push({ id, channelId, ...body })
    messages.set(id, { channelId, ...body })
    return answer(id, channelId, body)
  }
  client.rest.patch = async (route, { body }) => {
    if (route.startsWith('/webhooks')) return reply(body, isPrivate)
    const [, , channelId, , id] = route.split('/')
    const error = editErrors.shift()
    if (error) throw error
    if (!messages.has(id)) throw discordError('UnknownMessage')
    edits.push({ id, channelId, ...body })
    messages.set(id, { channelId, ...body })
    return answer(id, channelId, body)
  }
  client.rest.delete = async (route) => {
    const id = route.split('/')[4]
    const error = editErrors.shift()
    if (error) throw error
    if (!messages.delete(id)) throw discordError('UnknownMessage')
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
      data: Object.entries(accounts.twitch)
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
      data: Object.entries(accounts.kick)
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
      items: Object.entries(accounts.youtube)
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
  requests.push(String(url))
  const platform = Object.keys(HOSTS).find((key) => hostname.endsWith(HOSTS[key]))
  const failure = failures[platform]?.(String(url))
  if (failure) return failure
  return Object.entries(API).find(([part]) => String(url).includes(part))[1](searchParams)
}
const requestsTo = (part) => requests.filter((url) => url.includes(part))

beforeEach(async () => {
  Object.assign(process.env, SECRETS)
  delete process.env.YOUTUBE_MAX_CHANNELS
  client = new Client({ intents: [] })
  client.user = { id: BOT }
  messages = new Map()
  sent = []
  edits = []
  replies = []
  sendErrors = []
  editErrors = []
  accounts = {
    twitch: { 11: 'Ninja', 12: 'Shroud' },
    kick: { 21: 'xqc' },
    youtube: { UCaaaaaaaaaaaaaaaaaaaaaa: 'Chess' },
  }
  streams = { twitch: {}, kick: {}, youtube: {} }
  requests = []
  failures = {}
  addGuild(GUILD)
  answerDiscord()
  restart()
  for (const event of eventFiles) {
    client.on(event.name, (...args) => running.push(event.execute(...args)))
  }
  mock.timers.reset()
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-06-15T12:00:00Z') })
  warnings = []
  errors = []
  logged = []
  backup = '{}'
  if (!skip) {
    await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany()))
  }
})

const storedBackup = (guildId = GUILD) => JSON.parse(backup)[guildId]?.live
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
const names = async (guildId = GUILD) =>
  (await getLiveAsync(guildId)).streamers.map(({ name }) => name)

test('live alerts are off by default, with the default settings', { skip }, async () => {
  assert.deepEqual(await getLiveAsync(GUILD), DEFAULTS)
  await GuildSettings.create({ guildId: GUILD })
  assert.deepEqual(await getLiveAsync(GUILD), DEFAULTS)
})

test('settings are stored in MongoDB and in the backup', { skip }, async () => {
  await updateLiveAsync(GUILD, { channelId: '5', onEnd: 'delete' })
  assert.equal(await follow('a'), true)
  const expected = { ...DEFAULTS, channelId: '5', onEnd: 'delete', streamers: [streamer('a')] }
  assert.deepEqual(await getLiveAsync(GUILD), expected)
  assert.deepEqual(storedBackup(), expected)
})

test('a change made in the web panel is read at once and backed up', { skip }, async () => {
  await updateLiveAsync(GUILD, { channelId: '5' })
  // The panel can leave out what was never set
  const streamers = [{ platform: 'kick', name: 'b' }]
  await GuildSettings.collection.updateOne(
    { guildId: GUILD },
    { $set: { 'live.streamers': streamers } }
  )
  assert.deepEqual((await getLiveAsync(GUILD)).streamers, [streamer('b', { platform: 'kick' })])
  assert.equal(storedBackup().streamers[0].name, 'b')
})

test('a setting outside the limits is refused', { skip }, async () => {
  for (const changes of [{ onEnd: 'keep' }, { message: 'x'.repeat(1001) }]) {
    await assert.rejects(updateLiveAsync(GUILD, changes), { name: 'ValidationError' })
  }
  assert.deepEqual(await getLiveAsync(GUILD), DEFAULTS)
})

test('live settings survive the migration from JSON', { skip }, async () => {
  const live = { ...DEFAULTS, enabled: true, streamers: [streamer('a', { roleId: '3' })] }
  backup = JSON.stringify({ [GUILD]: { live } })
  await runMigration()
  assert.deepEqual(await getLiveAsync(GUILD), live)
})

test('a streamer is followed once, also under an older name', { skip }, async () => {
  assert.equal(await follow('new'), true)
  assert.equal(await follow('new'), false)
  assert.equal(await addStreamerAsync(GUILD, streamer('newest'), ['newest', 'new']), false)
  assert.equal(await follow('new', { platform: 'kick' }), true)
  assert.deepEqual(await names(), ['new', 'new'])
})

test('streamers added at the same moment never pass the limit of 25', { skip }, async () => {
  const results = await Promise.all(Array.from({ length: 30 }, (_, i) => follow(`name${i}`)))
  assert.equal(results.filter(Boolean).length, 25)
  assert.equal((await names()).length, 25)
})

test('changing one streamer leaves the others alone', { skip }, async () => {
  await follow('a')
  await follow('b')
  await follow('b', { platform: 'kick' })
  const changes = { channelId: '7', message: 'Hi' }
  assert.equal(await updateStreamerAsync(GUILD, streamer('b'), changes), true)
  assert.deepEqual((await getLiveAsync(GUILD)).streamers, [
    streamer('a'),
    streamer('b', changes),
    streamer('b', { platform: 'kick' }),
  ])
  await removeStreamerAsync(GUILD, streamer('b'))
  assert.deepEqual((await getLiveAsync(GUILD)).streamers, [
    streamer('a'),
    streamer('b', { platform: 'kick' }),
  ])
  assert.equal(await updateStreamerAsync(GUILD, streamer('b'), changes), false)
  assert.equal(storedBackup().streamers.length, 2)
})

test('deleting the live settings also deletes them from the backup', { skip }, async () => {
  await follow('a')
  await deleteLiveAsync(GUILD)
  assert.equal((await GuildSettings.findOne({ guildId: GUILD }).lean()).live, undefined)
  assert.equal(storedBackup(), undefined)
  assert.deepEqual(await getLiveAsync(GUILD), DEFAULTS)
})

const indexesOf = async (model) => {
  await model.init()
  return Object.fromEntries((await model.collection.indexes()).map((index) => [index.name, index]))
}

test('a channel is stored once per platform ID and per name', { skip }, async () => {
  const { platform_id: byId, platform_name: byName } = await indexesOf(LiveChannel)
  assert.deepEqual([byId.key, byId.unique], [{ platform: 1, platformId: 1 }, true])
  assert.deepEqual([byName.key, byName.unique], [{ platform: 1, names: 1 }, true])
  const missing = (name) => ({ platform: 'twitch', names: [name], name, problem: 'notFound' })
  await LiveChannel.create(missing('a'), missing('b'))
  await assert.rejects(LiveChannel.create(missing('a')), { code: 11000 })
})

test('a post is stored once per server and stream, and can expire', { skip }, async () => {
  const { guild_stream: unique, post_expiry: expiry } = await indexesOf(LivePost)
  assert.deepEqual(unique.key, { guildId: 1, liveChannelId: 1, streamId: 1 })
  assert.equal(unique.unique, true)
  assert.deepEqual([expiry.key, expiry.expireAfterSeconds], [{ deleteAt: 1 }, 0])
})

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
const check = (platform = 'twitch') => live.checkPlatform(client, platform)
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
const contents = () => sent.map(({ content }) => content)

test('a stream that starts is posted once, with everything about it', { skip }, async () => {
  await followNinja()
  assert.deepEqual(sent, [])
  const { id, startedAt } = goLive()
  await check()
  await pass(30)
  assert.equal(sent.length, 1)
  const [{ channelId, content, embeds, components, allowed_mentions }] = sent
  assert.equal(channelId, channelOf(GUILD))
  assert.equal(content, 'Ninja is live on Twitch!')
  assert.deepEqual(allowed_mentions, { parse: [] })
  const [embed] = embeds
  assert.equal(embed.title, 'Ranked')
  assert.equal(embed.url, 'https://www.twitch.tv/ninja')
  assert.equal(embed.author.name, 'Ninja is live on Twitch')
  assert.equal(embed.image.url, `https://pictures.test/1280x720.jpg?stream=${id}`)
  assert.deepEqual(
    embed.fields.map(({ value }) => value),
    ['Chess', `<t:${Math.floor(startedAt / 1000)}:R>`]
  )
  const [button] = components[0].components
  assert.deepEqual([button.label, button.style, button.url], ['Watch', 5, embed.url])
  assert.deepEqual([edits, warnings, errors], [[], [], []])
})

test('the other platforms post too', { skip }, async () => {
  await turnOn()
  await follow('xqc', { platform: 'kick' })
  await follow('@chess', { platform: 'youtube' })
  await check('kick')
  await check('youtube')
  minutes(1)
  goLive('21', {}, 'kick')
  goLive(YOUTUBE_ID, {}, 'youtube')
  await check('kick')
  await check('youtube')
  assert.deepEqual(contents(), ['xqc is live on Kick!', 'Chess is live on YouTube!'])
  assert.deepEqual(
    sent.map(({ embeds }) => embeds[0].url),
    ['https://kick.com/xqc', `https://www.youtube.com/channel/${YOUTUBE_ID}/live`]
  )
  // YouTube has no game and this sample has no picture
  assert.equal(sent[1].embeds[0].fields.length, 1)
  assert.equal(sent[1].embeds[0].image, undefined)
})

test('a youtube Premiere or a scheduled stream is not posted', { skip }, async () => {
  await turnOn()
  await follow('@chess', { platform: 'youtube' })
  await check('youtube')
  const stream = goLive(YOUTUBE_ID, { broadcast: 'upcoming' }, 'youtube')
  await pass(5, 'youtube')
  Object.assign(stream, { broadcast: 'live', isPremiere: true })
  await pass(5, 'youtube')
  assert.equal(sent.length, 0)
  Object.assign(stream, { isPremiere: false, startedAt: Date.now() })
  await pass(5, 'youtube')
  assert.equal(sent.length, 1)
})

test('a scheduled youtube stream is posted although newer uploads hide it', { skip }, async () => {
  await turnOn()
  await follow('@chess', { platform: 'youtube' })
  await check('youtube')
  const stream = goLive(YOUTUBE_ID, { broadcast: 'upcoming' }, 'youtube')
  await pass(5, 'youtube')
  stream.hasNewerUploads = true
  await pass(10, 'youtube')
  assert.equal(sent.length, 0)
  Object.assign(stream, { broadcast: 'live', startedAt: Date.now() })
  await pass(5, 'youtube')
  assert.equal(sent.length, 1)
})

test('the message and the ping can be set, and a title pings nobody', { skip }, async () => {
  const message = '{streamer} {title} {game} {platform} {url} {other}'
  await followNinja({ message, roleId: roleOf(GUILD) })
  goLive('11', { title: '@everyone <@1> {game}' })
  await check()
  const [{ content, allowed_mentions }] = sent
  assert.equal(
    content,
    `<@&${roleOf(GUILD)}> Ninja @everyone <@1> {game} Chess Twitch https://www.twitch.tv/ninja {other}`
  )
  assert.deepEqual(allowed_mentions, { roles: [roleOf(GUILD)] })
})

test('a long message is cut to what Discord allows', { skip }, async () => {
  await followNinja({ message: '{title}'.repeat(100) })
  goLive('11', { title: 'x'.repeat(300), game: '' })
  await check()
  assert.equal(sent[0].content.length, 2000)
  assert.equal(sent[0].embeds[0].title.length, 256)
})

test('a streamer can have their own channel, message and role', { skip }, async () => {
  await turnOn({ roleId: `${GUILD}9` })
  await follow('ninja')
  const own = { channelId: otherOf(GUILD), message: 'Own', roleId: roleOf(GUILD) }
  await follow('shroud', own)
  await check()
  goLive('11')
  goLive('12')
  await check()
  const byChannel = Object.fromEntries(sent.map((post) => [post.channelId, post]))
  assert.equal(byChannel[otherOf(GUILD)].content, `<@&${roleOf(GUILD)}> Own`)
  assert.deepEqual(byChannel[otherOf(GUILD)].allowed_mentions.roles, [roleOf(GUILD)])
  assert.deepEqual(byChannel[channelOf(GUILD)].allowed_mentions.roles, [`${GUILD}9`])
})

test('30 servers that follow one streamer cost one check', { skip }, async () => {
  for (let i = 0; i < 30; i++) {
    const id = String(3000 + i * 10)
    addGuild(id)
    await turnOn({}, id)
    await follow('ninja', {}, id)
  }
  await check()
  assert.equal(requestsTo('users?login').length, 1)
  assert.equal(await LiveChannel.countDocuments(), 1)
  minutes(1)
  goLive()
  requests = []
  await check()
  assert.equal(requests.length, 1)
  assert.equal(sent.length, 30)
  assert.equal(new Set(sent.map(({ channelId }) => channelId)).size, 30)
})

test('many streamers are checked 100 at a time', { skip }, async () => {
  for (let server = 0; server < 6; server++) {
    const guildId = String(3000 + server * 10)
    addGuild(guildId)
    await turnOn({}, guildId)
    for (let i = 0; i < 25; i++) {
      const id = 1000 + server * 25 + i
      accounts.twitch[id] = `streamer${id}`
      await follow(`streamer${id}`, {}, guildId)
    }
  }
  await check()
  requests = []
  minutes(1)
  goLive('1149')
  await check()
  assert.equal(requests.length, 2)
  assert.deepEqual(contents(), ['streamer1149 is live on Twitch!'])
})

test('a server with alerts off gets none, and costs no checks', { skip }, async () => {
  addGuild(OTHER_GUILD)
  await updateLiveAsync(GUILD, { channelId: channelOf(GUILD) })
  await follow('shroud')
  await turnOn({}, OTHER_GUILD)
  await follow('ninja', {}, OTHER_GUILD)
  await check()
  goLive('11')
  goLive('12')
  await check()
  assert.deepEqual(
    sent.map(({ channelId }) => channelId),
    [channelOf(OTHER_GUILD)]
  )
  assert.ok(requestsTo('helix/streams').every((url) => !url.includes('user_id=12')))
})

test(
  'a stream from before the alerts were turned on is posted only if it is new',
  { skip },
  async () => {
    await follow('ninja')
    await follow('shroud')
    await updateLiveAsync(GUILD, { channelId: channelOf(GUILD) })
    await check()
    await turnOn()
    await check()
    await updateLiveAsync(GUILD, { enabled: false })
    await check()
    goLive('11')
    minutes(5)
    goLive('12')
    minutes(6)
    await turnOn()
    await pass(2)
    assert.deepEqual(contents(), ['Shroud is live on Twitch!'])
  }
)

test(
  'a streamer who is already live is posted only in the first 10 minutes',
  { skip },
  async () => {
    await turnOn()
    goLive('11', { startedAt: Date.now() - 11 * MINUTE })
    goLive('12', { startedAt: Date.now() - 9 * MINUTE })
    await follow('ninja')
    await follow('shroud')
    await check()
    await pass(5)
    assert.deepEqual(contents(), ['Shroud is live on Twitch!'])
  }
)

test('a server that follows a streamer late gets no post of an old stream', { skip }, async () => {
  addGuild(OTHER_GUILD)
  await followNinja()
  goLive()
  await check()
  await turnOn({}, OTHER_GUILD)
  minutes(5)
  await follow('ninja', {}, OTHER_GUILD)
  await check()
  assert.equal(sent.length, 2)
  const third = '2010'
  addGuild(third)
  await turnOn({}, third)
  minutes(6)
  await follow('ninja', {}, third)
  await check()
  assert.equal(sent.length, 2)
})

test('a stream that drops and returns keeps its post, also with a new ID', { skip }, async () => {
  await followNinja()
  goLive()
  await check()
  await pass(20)
  stop()
  await pass(9)
  goLive('11', { id: 'another' })
  await pass(60)
  assert.equal(sent.length, 1)
  assert.equal(edits.length, 0)
  stop()
  await pass(12)
  assert.equal(edits.length, 1)
  assert.match(edits[0].content, /has ended/)
})

test('a finished stream says so, with its length, and pings nobody', { skip }, async () => {
  await followNinja({ roleId: roleOf(GUILD) })
  goLive()
  await check()
  await pass(124)
  stop()
  await pass(10)
  assert.equal(edits.length, 0)
  await pass(1)
  assert.equal(edits.length, 1)
  const [{ id, content, embeds, components, allowed_mentions }] = edits
  assert.equal(id, sent[0].id)
  assert.equal(content, "Ninja's stream on Twitch has ended. It was live for 2h 5m.")
  assert.equal(embeds[0].title, 'Ranked')
  assert.deepEqual(components, [])
  assert.deepEqual(allowed_mentions, { parse: [] })
  const [post] = await posts()
  assert.equal(post.deleteAt.getTime(), Date.now() + 7 * DAY)
  await pass(20)
  assert.equal(edits.length, 1)
})

test('a finished post can be deleted instead', { skip }, async () => {
  await followNinja({ onEnd: 'delete' })
  goLive()
  await check()
  assert.equal(messages.size, 1)
  stop()
  await pass(12)
  assert.equal(messages.size, 0)
  assert.equal(edits.length, 0)
})

test('the next stream gets a new post', { skip }, async () => {
  await followNinja()
  goLive()
  await check()
  stop()
  await pass(12)
  goLive()
  await pass(3)
  assert.equal(sent.length, 2)
  assert.equal(edits.length, 1)
})

test('a new stream after a long break ends the old one', { skip }, async () => {
  await followNinja()
  goLive()
  await check()
  minutes(5)
  await check()
  restart()
  minutes(180)
  goLive()
  await check()
  assert.equal(sent.length, 2)
  // Nobody knows when the first one ended
  assert.deepEqual(
    edits.map(({ id, content }) => [id, content]),
    [[sent[0].id, "Ninja's stream on Twitch has ended."]]
  )
})

test(
  'a stream that began right after the 10 minutes shows the length of the old one',
  { skip },
  async () => {
    await followNinja()
    goLive()
    await check()
    await pass(30)
    stop()
    await pass(10)
    minutes(0.5)
    goLive()
    minutes(0.5)
    await check()
    assert.equal(sent.length, 2)
    assert.equal(edits[0].content, "Ninja's stream on Twitch has ended. It was live for 31m.")
  }
)

test('a stream that ended while the bot was down shows no length', { skip }, async () => {
  await followNinja()
  goLive()
  await check()
  stop()
  restart()
  minutes(300)
  await pass(12)
  assert.equal(edits[0].content, "Ninja's stream on Twitch has ended.")
})

test('a restart after the state was saved still posts, and only once', { skip }, async () => {
  await followNinja()
  const { id } = goLive()
  // What a crash between saving the state and posting leaves behind
  const create = LivePost.create
  LivePost.create = async () => {
    throw new Error('crash')
  }
  await check()
  LivePost.create = create
  assert.equal((await findChannel()).streamId, id)
  assert.equal(sent.length, 0)
  restart()
  minutes(3)
  await pass(5)
  assert.equal(sent.length, 1)
  restart()
  await pass(5)
  assert.equal(sent.length, 1)
})

test(
  'a restart right after posting, before it was stored, does not post again',
  { skip },
  async () => {
    await followNinja()
    goLive()
    await check()
    await LivePost.updateMany({}, { messageId: null })
    restart()
    minutes(1)
    await check()
    // Discord recognises the nonce and answers with the first post
    assert.equal(sent.length, 1)
    assert.equal((await posts())[0].messageId, sent[0].id)
  }
)

test(
  'a post whose answer was lost is not sent again after Discord forgot its nonce',
  { skip },
  async () => {
    await follow('@chess', { platform: 'youtube' })
    await turnOn()
    await check('youtube')
    goLive(YOUTUBE_ID, {}, 'youtube')
    const { post } = client.rest
    client.rest.post = async (...args) => {
      await post(...args)
      client.rest.post = (route) => assert.fail(`sent again: ${route}`)
      throw new DOMException('The operation timed out', 'TimeoutError')
    }
    await check('youtube')
    minutes(5)
    await check('youtube')
    assert.equal(sent.length, 1)
    assert.equal(warnings.length, 1)
  }
)

test('a post is found again if its message could not be stored', { skip }, async (t) => {
  await followNinja()
  goLive()
  t.mock.method(
    LivePost,
    'updateOne',
    async () => {
      throw new Error('MongoDB is down')
    },
    { times: 1 }
  )
  await check()
  assert.equal(sent.length, 1)
  minutes(1)
  await check()
  assert.equal(sent.length, 1)
  assert.equal((await LivePost.findOne()).messageId, sent[0].id)
})

test('an old post that was never confirmed is not sent again', { skip }, async () => {
  await followNinja()
  goLive()
  await check()
  await LivePost.updateMany({}, { messageId: null })
  assert.equal(sent.length, 1)
  client.rest.post = () => assert.fail('sent again')
  restart()
  minutes(4)
  await check()
  assert.deepEqual(warnings, [])
})

test('a stream that began during an outage of the platform is still posted', { skip }, async () => {
  await followNinja()
  failures.twitch = () => json({}, 503)
  goLive()
  await pass(60)
  assert.equal(sent.length, 0)
  delete failures.twitch
  await pass(31)
  assert.equal(sent.length, 1)
})

test(
  'a platform that fails never ends a stream, and is asked less and less',
  { skip },
  async () => {
    await followNinja()
    goLive()
    await check()
    failures.twitch = () => json({}, 500)
    requests = []
    await pass(180)
    assert.equal(edits.length, 0)
    assert.equal((await findChannel()).status, 'live')
    // 1, 2, 4, 8 and 16 minutes, then every half hour
    assert.ok(requests.length >= 8 && requests.length <= 12, `${requests.length} requests`)
    delete failures.twitch
    await pass(31)
    requests = []
    await pass(5)
    assert.equal(requestsTo('helix/streams').length, 5)
  }
)

test('one platform failing does not stop the others', { skip }, async () => {
  await turnOn()
  await follow('ninja')
  await follow('xqc', { platform: 'kick' })
  failures.twitch = () => {
    throw new TypeError('fetch failed')
  }
  await check('twitch')
  await check('kick')
  minutes(1)
  goLive('21', {}, 'kick')
  await check('twitch')
  await check('kick')
  assert.deepEqual(contents(), ['xqc is live on Kick!'])
})

test('after a 429 the bot waits as long as it is told', { skip }, async () => {
  await followNinja()
  failures.twitch = () => json({}, 429, { 'Retry-After': '600' })
  requests = []
  await check()
  await pass(9)
  assert.equal(requests.length, 1)
  delete failures.twitch
  await pass(1)
  assert.equal(requests.length, 2)
})

test('an expired token is renewed without missing a check', { skip }, async () => {
  await followNinja()
  let refused = 0
  failures.twitch = (url) =>
    url.includes('helix/streams') && refused++ === 0 ? json({}, 401) : undefined
  goLive()
  await check()
  assert.equal(sent.length, 1)
  assert.equal(requestsTo('oauth2/token').length, 2)
  assert.deepEqual(warnings, [])
})

test('youtube stops for the day at its daily limit', { skip }, async () => {
  await turnOn()
  await follow('@chess', { platform: 'youtube' })
  await check('youtube')
  failures.youtube = () => json({ error: { errors: [{ reason: 'quotaExceeded' }] } }, 403)
  minutes(5)
  await check('youtube')
  requests = []
  // It is 5 AM in California
  for (let hour = 0; hour < 18; hour++) {
    mock.timers.tick(HOUR)
    await check('youtube')
  }
  assert.equal(requests.length, 0)
  delete failures.youtube
  mock.timers.tick(HOUR)
  goLive(YOUTUBE_ID, {}, 'youtube')
  await check('youtube')
  assert.equal(sent.length, 1)
})

test('no key, token or link reaches the logs', { skip }, async () => {
  await turnOn()
  await follow('ninja')
  await follow('xqc', { platform: 'kick' })
  await follow('@chess', { platform: 'youtube' })
  const broken = [
    (url) => {
      throw new TypeError(`fetch failed for ${url} kick-secret twitch-secret`)
    },
    (url) => json({ url, token: 'twitch-token kick-token youtube-key' }, 401),
    () => new Response('kick-token <html>'),
    () => json({ data: null, items: [{}] }),
  ]
  for (const answer of broken) {
    failures = { twitch: answer, kick: answer, youtube: answer }
    restart()
    for (const platform of ['twitch', 'kick', 'youtube']) await check(platform)
  }
  const text = logged.join('\n')
  assert.ok(warnings.length >= 10)
  assert.doesNotMatch(text, /twitch-secret|kick-secret|youtube-key|twitch-token|kick-token|https?:/)
})

test('a changed title or game updates the post, at most every 5 minutes', { skip }, async () => {
  await followNinja({ message: '{title}' })
  const stream = goLive()
  await check()
  stream.title = 'Second'
  await pass(4)
  assert.equal(edits.length, 0)
  await pass(1)
  assert.equal(edits.length, 1)
  assert.equal(edits[0].content, 'Second')
  assert.equal(edits[0].embeds[0].title, 'Second')
  stream.game = 'Go'
  await pass(4)
  stream.title = 'Third'
  await pass(1)
  assert.equal(edits.length, 2)
  assert.equal(edits[1].embeds[0].fields[0].value, 'Go')
  assert.equal(edits[1].content, 'Third')
  await pass(20)
  assert.equal(edits.length, 2)
})

test('a post that was deleted by hand stays gone', { skip }, async () => {
  await followNinja()
  const stream = goLive()
  await check()
  messages.clear()
  stream.title = 'Second'
  await pass(20)
  stream.title = 'Third'
  await pass(20)
  stop()
  await pass(12)
  assert.equal(sent.length, 1)
  assert.equal(edits.length, 0)
  assert.deepEqual(warnings, [])
})

test('a channel that refuses the post is skipped with a warning, once', { skip }, async () => {
  for (const channelId of ['404', lockedOf(GUILD)]) {
    await LiveChannel.deleteMany()
    await updateLiveAsync(GUILD, { streamers: [] })
    await followNinja({ channelId })
    goLive()
    warnings = []
    await check()
    await pass(3)
    stop()
    await pass(12)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /the channel (was deleted|doesn't let me post)/)
  }
  assert.equal(sent.length, 0)
})

for (const reason of ['MissingPermissions', 'InvalidFormBodyOrContentType']) {
  test(`a post that Discord refuses with ${reason} is not tried again`, { skip }, async () => {
    await followNinja()
    goLive()
    sendErrors = [discordError(reason)]
    await check()
    await pass(5)
    assert.equal(sent.length, 0)
    assert.equal(warnings.length, 1)
  })
}

test('a post that Discord could not take is tried again', { skip }, async () => {
  addGuild(OTHER_GUILD)
  await turnOn({}, OTHER_GUILD)
  await follow('ninja', {}, OTHER_GUILD)
  await followNinja()
  goLive()
  sendErrors = [discordIsDown()]
  await check()
  // The other server is not affected
  assert.equal(sent.length, 1)
  await pass(5)
  assert.equal(sent.length, 2)
  assert.equal(new Set(sent.map(({ channelId }) => channelId)).size, 2)
})

test('a deleted role is left out of the post', { skip }, async () => {
  await followNinja({ roleId: '404' })
  goLive()
  await check()
  assert.equal(sent[0].content, 'Ninja is live on Twitch!')
  assert.deepEqual(sent[0].allowed_mentions, { parse: [] })
  assert.equal(warnings.length, 1)
})

test('an edit that Discord could not take is tried again', { skip }, async () => {
  await followNinja()
  goLive()
  await check()
  stop()
  await pass(10)
  editErrors = [new Error('Discord is down')]
  await pass(1)
  assert.equal(edits.length, 0)
  await pass(1)
  assert.equal(edits.length, 1)
  assert.match(edits[0].content, /It was live for 1m/)
})

test('a server in a Discord outage gets its post afterwards', { skip }, async () => {
  await followNinja()
  const guild = client.guilds.cache.get(GUILD)
  guild.available = false
  goLive()
  await check()
  assert.equal(sent.length, 0)
  guild.available = true
  await pass(1)
  assert.equal(sent.length, 1)
})

test('a server that the bot left gets nothing and costs nothing', { skip }, async () => {
  await followNinja()
  goLive()
  await check()
  client.guilds.cache.delete(GUILD)
  stop()
  await pass(12)
  assert.equal(edits.length, 0)
  assert.ok((await posts())[0].deleteAt)
  requests = []
  await pass(2)
  assert.deepEqual(requests, [])
  assert.equal(await LiveChannel.countDocuments(), 0)
})

test('the post of a server that stopped following is still finished', { skip }, async () => {
  await followNinja()
  goLive()
  await check()
  await removeStreamerAsync(GUILD, { platform: 'twitch', name: 'ninja' })
  await pass(5)
  assert.equal((await findChannel()).status, 'live')
  stop()
  await pass(12)
  assert.match(edits[0].content, /has ended/)
  await pass(1)
  assert.equal(await LiveChannel.countDocuments(), 0)
})

test(
  'a post that could not be finished is tried again after the last unfollow',
  { skip },
  async () => {
    await followNinja()
    goLive()
    await check()
    await removeStreamerAsync(GUILD, { platform: 'twitch', name: 'ninja' })
    stop()
    editErrors = [new Error('Discord is down'), new Error('Discord is down')]
    await pass(13)
    assert.match(edits[0].content, /has ended/)
    await pass(1)
    assert.equal(edits.length, 1)
    assert.equal(await LiveChannel.countDocuments(), 0)
  }
)

test('nothing happens while MongoDB is down', { skip }, async () => {
  await followNinja()
  requests = []
  await whileMongoIsDown(async () => {
    await check()
    await live.catchUp(client)
  })
  assert.deepEqual([requests, warnings], [[], []])
})

test(
  'a name that does not exist is asked about again later, not every minute',
  { skip },
  async () => {
    await turnOn()
    await follow('nobody')
    await check()
    assert.equal((await findChannel('nobody')).problem, 'notFound')
    requests = []
    await pass(58)
    assert.equal(requestsTo('users?login').length, 0)
    accounts.twitch[13] = 'Nobody'
    await pass(2)
    const channel = await findChannel('nobody')
    assert.deepEqual([channel.problem, channel.platformId, channel.name], [null, '13', 'Nobody'])
  }
)

test('a renamed streamer is still followed, under the new name', { skip }, async () => {
  await followNinja()
  accounts.twitch[11] = 'NewNinja'
  await pass(61)
  goLive()
  await pass(1)
  assert.equal(sent[0].content, 'NewNinja is live on Twitch!')
  assert.equal(sent[0].embeds[0].url, 'https://www.twitch.tv/newninja')
  addGuild(OTHER_GUILD)
  await turnOn({}, OTHER_GUILD)
  await follow('newninja', {}, OTHER_GUILD)
  await pass(1)
  assert.equal(await LiveChannel.countDocuments(), 1)
  assert.deepEqual([...(await findChannel()).names], ['ninja', 'newninja'])
  assert.equal(sent.length, 2)
})

test('an account that is gone is noted, until it is back', { skip }, async () => {
  await followNinja()
  const account = accounts.twitch[11]
  delete accounts.twitch[11]
  await pass(61)
  const since = (await findChannel()).failingSince
  assert.ok(since)
  await pass(120)
  assert.deepEqual((await findChannel()).failingSince, since)
  accounts.twitch[11] = account
  await pass(61)
  assert.equal((await findChannel()).failingSince, null)
})

test('a platform without keys is noted, and works once it has them', { skip }, async () => {
  await turnOn()
  await follow('ninja')
  await check()
  delete process.env.TWITCH_CLIENT_ID
  await follow('shroud')
  requests = []
  await pass(2)
  assert.deepEqual(requests, [])
  assert.equal((await findChannel()).problem, 'notSetUp')
  assert.equal((await findChannel('shroud')).problem, 'notSetUp')
  process.env.TWITCH_CLIENT_ID = SECRETS.TWITCH_CLIENT_ID
  await pass(1)
  goLive('11')
  goLive('12')
  await pass(1)
  assert.equal(sent.length, 2)
})

test('youtube follows only as many channels as it may', { skip }, async () => {
  process.env.YOUTUBE_MAX_CHANNELS = '1'
  accounts.youtube.UCbbbbbbbbbbbbbbbbbbbbbb = 'Go'
  await turnOn()
  await follow('@chess', { platform: 'youtube' })
  await check('youtube')
  await follow('@go', { platform: 'youtube' })
  await follow(YOUTUBE_ID, { platform: 'youtube' })
  await check('youtube')
  assert.equal((await findChannel('@go', 'youtube')).problem, 'limit')
  // The ID leads to a channel that is already followed
  assert.equal((await findChannel(YOUTUBE_ID, 'youtube')).problem, null)
  requests = []
  await pass(3, 'youtube')
  assert.equal(requestsTo('forHandle').length, 0)
  for (const name of ['@chess', YOUTUBE_ID]) {
    await removeStreamerAsync(GUILD, { platform: 'youtube', name })
  }
  await pass(1, 'youtube')
  const channel = await findChannel('@go', 'youtube')
  assert.deepEqual([channel.problem, channel.platformId], [null, 'UCbbbbbbbbbbbbbbbbbbbbbb'])
})

const jobs = () => ScheduledJob.find({ type: 'live-cleanup' })

test('the live settings are deleted 30 days after the bot left', { skip }, async () => {
  await turnOn()
  await follow('ninja')
  await updateLiveAsync(OTHER_GUILD, { enabled: true })
  const guild = client.guilds.cache.get(GUILD)
  client.guilds.cache.delete(GUILD)
  await live.handleGuildRemoved(GUILD)
  const [job] = await jobs()
  assert.equal(job.runAt.getTime(), Date.now() + 30 * DAY)
  mock.timers.tick(30 * DAY)
  client.guilds.cache.set(GUILD, guild)
  await runDueJobs(client)
  assert.equal((await names()).length, 1)

  client.guilds.cache.delete(GUILD)
  await live.handleGuildRemoved(GUILD)
  mock.timers.tick(30 * DAY)
  await runDueJobs(client)
  assert.deepEqual(await getLiveAsync(GUILD), DEFAULTS)
  assert.equal((await getLiveAsync(OTHER_GUILD)).enabled, true)
})

test('the live settings are kept if the bot returns', { skip }, async () => {
  await turnOn()
  client.guilds.cache.delete(GUILD)
  await live.catchUp(client)
  await live.catchUp(client)
  assert.equal((await jobs()).length, 1)
  await live.handleGuildJoined(GUILD)
  assert.equal((await jobs()).length, 0)
  await live.catchUp(client)
  addGuild(GUILD)
  await live.catchUp(client)
  assert.equal((await jobs()).length, 0)
})

async function settled() {
  while (running.length > 0) await Promise.all(running.splice(0))
}

test('starting the bot checks each platform, then again on its own timer', { skip }, async (t) => {
  const timers = []
  t.mock.method(globalThis, 'setInterval', (run, ms) => timers.push({ run, ms }))
  process.env.NODE_ENV = 'production'
  await turnOn()
  await follow('ninja')
  await follow('xqc', { platform: 'kick' })
  await follow('@chess', { platform: 'youtube' })
  client.user.username = 'bot'
  delete require.cache[require.resolve('../events/clientReady')]
  const ready = require('../events/clientReady')
  await ready.execute(client)
  mongoose.connection.off('connected', mongoose.connection.listeners('connected').at(-1))
  const isChecked = async () =>
    (await LiveChannel.countDocuments({ lastCheckedAt: { $ne: null } })) === 3
  while (!(await isChecked())) await new Promise((resolve) => setTimeout(resolve, 5))

  goLive()
  goLive('21', {}, 'kick')
  goLive(YOUTUBE_ID, {}, 'youtube')
  requests = []
  minutes(1)
  for (const { run, ms } of timers) if (ms === MINUTE) run()
  while (sent.length < 2) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(requestsTo('playlistItems').length, 0)
  minutes(4)
  for (const { run, ms } of timers) if (ms === 5 * MINUTE) run()
  while (sent.length < 3) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(errors, [])
})

test('the cleanup of other features keeps the planned live cleanup', { skip }, async () => {
  await turnOn()
  await live.handleGuildRemoved(GUILD)
  await autorole.handleGuildRemoved(GUILD)
  assert.equal((await jobs()).length, 1)
})

test('servers that the bot leaves and returns to are noticed', { skip }, async () => {
  await turnOn()
  const guild = client.guilds.cache.get(GUILD)
  client.guilds.cache.delete(GUILD)
  client.emit('guildDelete', guild)
  await settled()
  assert.equal((await jobs()).length, 1)
  client.guilds.cache.set(GUILD, guild)
  client.emit('guildCreate', guild)
  await settled()
  assert.equal((await jobs()).length, 0)

  client.guilds.cache.delete(GUILD)
  await startCatchingUp(client)
  mongoose.connection.off('connected', mongoose.connection.listeners('connected').at(-1))
  assert.equal((await jobs()).length, 1)
})

const interactionData = () => ({
  id: nextId(),
  application_id: BOT,
  token: 'token',
  guild_id: GUILD,
  channel: { id: channelOf(GUILD), type: 0 },
  member: { ...memberData(ADMIN), permissions: '0' },
  entitlements: [],
  authorizing_integration_owners: {},
})
async function command(subcommand, values = {}) {
  const guild = client.guilds.cache.get(GUILD)
  const { options: definitions } = client.commands.get('live').data.toJSON()
  const { options } = definitions.find(({ name }) => name === subcommand)
  const resolved = { roles: {}, channels: {} }
  const given = Object.entries(values).map(([name, value]) => {
    const { type } = options.find((option) => option.name === name)
    if (type === OptionType.Role) {
      const role = guild.roles.cache.get(value)
      resolved.roles[value] = { id: value, name: role.name, position: role.rawPosition }
    }
    if (type === OptionType.Channel) resolved.channels[value] = { id: value, type: 0 }
    return { name, type, value }
  })
  client.actions.InteractionCreate.handle({
    ...interactionData(),
    type: 2,
    data: {
      id: '1',
      name: 'live',
      type: 1,
      options: [{ name: subcommand, type: 1, options: given }],
      resolved,
    },
  })
  await settled()
  const reply = replies.at(-1)
  assert.equal(reply.isPrivate, true)
  return reply
}
const say = async (...args) => (await command(...args)).content
const stored = () => getLiveAsync(GUILD)
const add = (name, values) => say('add', { platform: 'twitch', name, ...values })
const NINJA = 'twitch:ninja'

test('/live add follows a streamer by name or link', { skip }, async () => {
  assert.equal(
    await add('https://www.twitch.tv/NINJA'),
    'Following Ninja on Twitch. Alerts are off. Turn them on with `/live toggle`.'
  )
  assert.deepEqual((await stored()).streamers, [streamer('ninja')])
  assert.equal((await findChannel()).platformId, '11')
  await turnOn()
  const own = { channel: otherOf(GUILD), message: ' Hi ', role: roleOf(GUILD) }
  assert.equal(await add('shroud', own), 'Following Shroud on Twitch.')
  assert.deepEqual(
    (await stored()).streamers[1],
    streamer('shroud', { channelId: otherOf(GUILD), message: 'Hi', roleId: roleOf(GUILD) })
  )
  assert.equal(await say('add', { platform: 'kick', name: 'xqc' }), 'Following xqc on Kick.')
  assert.equal(
    await say('add', { platform: 'youtube', name: 'youtube.com/@Chess/live' }),
    'Following Chess on YouTube.'
  )
})

test('/live add posts a stream that just began, and no older one', { skip }, async () => {
  await turnOn()
  goLive('11', { startedAt: Date.now() - 5 * MINUTE })
  goLive('12', { startedAt: Date.now() - 20 * MINUTE })
  await add('ninja')
  await add('shroud')
  await pass(2)
  assert.deepEqual(contents(), ['Ninja is live on Twitch!'])
})

test('/live add works right after a platform got its keys back', { skip }, async () => {
  await turnOn()
  await add('ninja')
  delete process.env.TWITCH_CLIENT_ID
  await check()
  addGuild(OTHER_GUILD)
  await follow('ninja', {}, OTHER_GUILD)
  await removeStreamerAsync(GUILD, { platform: 'twitch', name: 'ninja' })
  process.env.TWITCH_CLIENT_ID = SECRETS.TWITCH_CLIENT_ID
  assert.equal(await add('ninja'), 'Following Ninja on Twitch.')
})

test('/live add explains every reason to refuse', { skip }, async () => {
  const notFound = (name) =>
    `I couldn't find ${name} on Twitch. Check the spelling or paste the link.`
  assert.equal(await add('nobody'), notFound('nobody'))
  assert.equal(await add('https://kick.com/xqc'), notFound('https://kick.com/xqc'))
  assert.equal(await add('no such name'), notFound('no such name'))
  assert.equal(await add('ninja', { message: ' ' }), "The message can't be empty.")
  assert.equal(await add('ninja', { role: GUILD }), "The role can't be @everyone.")
  assert.deepEqual((await stored()).streamers, [])

  await add('ninja')
  assert.equal(await add('NINJA'), 'You already follow Ninja on Twitch.')
  accounts.twitch[11] = 'NewNinja'
  assert.equal(await add('newninja'), 'You already follow NewNinja on Twitch.')
  assert.equal((await stored()).streamers.length, 1)

  for (let i = 0; i < 24; i++) await follow(`name${i}`)
  const full = 'This server already follows 25 streamers. Remove one first.'
  assert.equal(await add('shroud'), full)

  delete process.env.KICK_CLIENT_SECRET
  const noKeys = "Kick alerts aren't set up on this bot."
  assert.equal(await say('add', { platform: 'kick', name: 'xqc' }), noKeys)
})

test('two admins who add a 25th streamer at once do not pass the limit', { skip }, async () => {
  for (let i = 0; i < 24; i++) await follow(`name${i}`)
  for (const name of ['ninja', 'shroud']) {
    client.actions.InteractionCreate.handle({
      ...interactionData(),
      type: 2,
      data: {
        id: '1',
        name: 'live',
        type: 1,
        options: [
          {
            name: 'add',
            type: 1,
            options: [
              { name: 'platform', type: 3, value: 'twitch' },
              { name: 'name', type: 3, value: name },
            ],
          },
        ],
      },
    })
  }
  await settled()
  assert.equal((await stored()).streamers.length, 25)
  const answers = replies.map(({ content }) => content)
  assert.ok(answers.includes('This server already follows 25 streamers. Remove one first.'))
})

test('/live add keeps to the youtube limit of the bot', { skip }, async () => {
  process.env.YOUTUBE_MAX_CHANNELS = '1'
  accounts.youtube.UCbbbbbbbbbbbbbbbbbbbbbb = 'Golang'
  const addYoutube = (name) => say('add', { platform: 'youtube', name })
  await addYoutube('chess')
  assert.equal(await addYoutube('golang'), "I can't follow more YouTube channels right now.")
  assert.equal((await stored()).streamers.length, 1)
  await say('remove', { streamer: 'youtube:@chess' })
  assert.match(await addYoutube('golang'), /^Following Golang on YouTube/)
})

test(
  '/live add works while the platform is down, and the name is checked later',
  { skip },
  async () => {
    await turnOn()
    failures.twitch = () => json({}, 503)
    assert.equal(
      await add('ninja'),
      "I can't reach Twitch right now. I'll look for ninja there as soon as I can. Check `/live status` later."
    )
    assert.equal(await findChannel(), null)
    delete failures.twitch
    await pass(2)
    assert.equal((await findChannel()).name, 'Ninja')
  }
)

test('/live edit changes what was given, and can go back to the defaults', { skip }, async () => {
  await turnOn()
  await add('ninja')
  const edit = (values) => say('edit', { streamer: NINJA, ...values })
  assert.equal(await edit({}), 'Pick something to change.')
  assert.equal(await edit({ message: 'Hi' }), 'Settings of Ninja saved.')
  assert.equal(
    await edit({ channel: otherOf(GUILD), role: roleOf(GUILD) }),
    'Settings of Ninja saved.'
  )
  const own = { message: 'Hi', channelId: otherOf(GUILD), roleId: roleOf(GUILD) }
  assert.deepEqual((await stored()).streamers, [streamer('ninja', own)])
  assert.equal(await edit({ message: '  ' }), "The message can't be empty.")
  assert.equal(await edit({ role: GUILD }), "The role can't be @everyone.")
  await edit({ 'use-defaults': true, message: 'New' })
  assert.deepEqual((await stored()).streamers, [streamer('ninja', { message: 'New' })])
  await edit({ 'use-defaults': true })
  assert.deepEqual((await stored()).streamers, [streamer('ninja')])
  assert.equal(await edit({ 'use-defaults': false }), 'Pick something to change.')
  const unknown = "You don't follow that streamer. Pick one from the list."
  assert.equal(await say('edit', { streamer: 'twitch:other', message: 'Hi' }), unknown)
})

test('/live remove stops following, also by a typed name', { skip }, async () => {
  await add('ninja')
  await add('shroud')
  assert.equal(await say('remove', { streamer: NINJA }), 'You no longer follow Ninja on Twitch.')
  assert.equal(
    await say('remove', { streamer: 'Shroud' }),
    'You no longer follow Shroud on Twitch.'
  )
  assert.deepEqual((await stored()).streamers, [])
  const unknown = "You don't follow that streamer. Pick one from the list."
  assert.equal(await say('remove', { streamer: NINJA }), unknown)
})

test('a typed name that two platforms have is not guessed', { skip }, async () => {
  accounts.kick[22] = 'ninja'
  await add('ninja')
  await say('add', { platform: 'kick', name: 'ninja' })
  const unknown = "You don't follow that streamer. Pick one from the list."
  assert.equal(await say('remove', { streamer: 'ninja' }), unknown)
  assert.equal((await stored()).streamers.length, 2)
})

test('/live toggle needs a channel', { skip }, async () => {
  const noChannel = 'Pick a channel before turning this on.'
  assert.equal(await say('toggle', { enabled: true }), noChannel)
  await updateLiveAsync(GUILD, { channelId: '404' })
  assert.equal(await say('toggle', { enabled: true }), noChannel)
  assert.equal(
    await say('channel', { channel: channelOf(GUILD) }),
    `Live alerts go to <#${channelOf(GUILD)}>.`
  )
  assert.equal(await say('toggle', { enabled: true }), 'Live alerts are on.')
  assert.equal((await stored()).enabled, true)
  assert.equal(await say('toggle', { enabled: false }), 'Live alerts are off.')
  assert.equal((await stored()).enabled, false)
})

test('/live message, role and on-end change the defaults', { skip }, async () => {
  assert.equal(await say('message', { content: ' {streamer}! ' }), 'Live alert message saved.')
  assert.equal(await say('message', { content: ' ' }), "The message can't be empty.")
  assert.equal(await say('role', { role: roleOf(GUILD) }), `Live alerts ping <@&${roleOf(GUILD)}>.`)
  assert.equal(await say('role', { role: GUILD }), "The role can't be @everyone.")
  assert.equal(await say('on-end', { action: 'delete' }), 'Posts are deleted when the stream ends.')
  const { message, roleId, onEnd } = await stored()
  assert.deepEqual([message, roleId, onEnd], ['{streamer}!', roleOf(GUILD), 'delete'])
  assert.equal(await say('role'), 'Live alerts ping nobody.')
  assert.equal(
    await say('on-end', { action: 'edit' }),
    'Posts are edited to say that the stream ended.'
  )
  assert.deepEqual([(await stored()).roleId, (await stored()).onEnd], [null, 'edit'])
})

const textOf = ({ embeds }) => JSON.stringify(embeds)

test('/live list shows who is live now', { skip }, async () => {
  assert.equal(
    await say('list'),
    "This server doesn't follow anyone yet. Add a streamer with `/live add`."
  )
  await turnOn()
  await add('ninja')
  await add('shroud')
  await follow('later')
  await follow('xqc', { platform: 'kick' })
  goLive()
  await check()
  await LiveChannel.updateOne({ names: 'later' }, { problem: 'notFound' })
  const { embeds } = await command('list')
  assert.deepEqual(embeds[0].description.split('\n'), [
    '**[Ninja](https://www.twitch.tv/ninja)** (Twitch): live now',
    '**Shroud** (Twitch): offline',
    '**later** (Twitch): not found on Twitch. Check the name',
    '**xqc** (Kick): checking',
  ])
})

test('/live status shows every setting and no problem', { skip }, async () => {
  await turnOn({ message: '{title}', roleId: roleOf(GUILD) })
  await add('ninja', { channel: otherOf(GUILD), message: 'Hi', role: roleOf(GUILD) })
  const reply = await command('status')
  const [settings, streamers] = reply.embeds
  const fields = Object.fromEntries(settings.fields.map(({ name, value }) => [name, value]))
  assert.deepEqual(fields, {
    Status: 'On',
    Channel: `<#${channelOf(GUILD)}>`,
    Role: `<@&${roleOf(GUILD)}>`,
    'When a stream ends': 'Edit the post',
    Streamers: '1 of 25',
  })
  assert.equal(settings.description, '**Message**\n{title}')
  assert.equal(
    streamers.description,
    `**Ninja** (Twitch): <#${otherOf(GUILD)}>, <@&${roleOf(GUILD)}>, own message`
  )
})

test('/live status flags everything that does not work', { skip }, async () => {
  await turnOn({ channelId: '404', roleId: `${GUILD}9` })
  await add('ninja')
  await add('shroud', { channel: lockedOf(GUILD) })
  await follow('gone', { roleId: '405' })
  await follow('@chess', { platform: 'youtube' })
  delete accounts.twitch[11]
  failures.youtube = () => json({ error: { errors: [{ reason: 'quotaExceeded' }] } }, 403)
  await check('youtube')
  await pass(61)
  assert.doesNotMatch(textOf(await command('status')), /24 hours/)
  minutes(24 * 60)
  await pass(1)
  const text = textOf(await command('status'))
  for (const expected of [
    '<#404> (was deleted)',
    `<@&${GUILD}9> (can't be pinged without the Mention Everyone permission)`,
    'Ninja is gone from Twitch for more than 24 hours. The account may be deleted or banned.',
    'gone is not found on Twitch. Check the name.',
    `Shroud posts in <#${lockedOf(GUILD)}>, which doesn't let me post embeds.`,
    'gone pings <@&405>, which was deleted.',
  ]) {
    assert.ok(text.includes(expected), `${expected} is not in ${text}`)
  }
})

test('/live status shows a platform that fails and the daily limit', { skip }, async () => {
  await turnOn()
  await follow('ninja')
  await follow('@chess', { platform: 'youtube' })
  failures.youtube = () => json({ error: { errors: [{ reason: 'quotaExceeded' }] } }, 403)
  failures.twitch = () => json({}, 503)
  failures.kick = () => json({}, 503)
  for (const platform of ['twitch', 'kick', 'youtube']) await check(platform)
  const text = textOf(await command('status'))
  const midnight = Date.parse('2027-06-16T07:00:00Z') / 1000
  assert.ok(text.includes(`YouTube's daily limit is reached. I'll try again <t:${midnight}:R>.`))
  assert.match(text, /Twitch answered with status 503\. I'll try again <t:\d+:R>\./)
  assert.doesNotMatch(text, /Kick/)
})

test('/live status and list fit in a message with 25 streamers', { skip }, async () => {
  const long = 'x'.repeat(100)
  await turnOn({ channelId: '404', message: 'm'.repeat(1000), roleId: '405' })
  for (let i = 0; i < 25; i++) {
    const own = {
      platform: 'youtube',
      channelId: '40400000000000000',
      message: 'x',
      roleId: '4050',
    }
    await follow(`@name${i}`, own)
    await LiveChannel.create({
      platform: 'youtube',
      platformId: `UC${i}`,
      names: [`@name${i}`],
      name: `${i}${long}`,
      status: 'live',
      failingSince: i % 2 ? new Date(Date.now() - 2 * DAY) : null,
    })
  }
  for (const name of ['status', 'list']) {
    const { embeds } = await command(name)
    assert.ok(embeds.every(({ description }) => description.length <= 4096))
    const total = embeds.reduce((sum, embed) => sum + embedLength(embed), 0)
    assert.ok(total <= 6000, `${name} has ${total} characters`)
  }
})

test('/live test sends a sample that pings nobody', { skip }, async () => {
  const noChannel = 'Pick a channel first with `/live channel`.'
  assert.equal(await say('test'), noChannel)
  await updateLiveAsync(GUILD, { channelId: lockedOf(GUILD), roleId: roleOf(GUILD) })
  assert.equal(
    await say('test'),
    `I can't post in <#${lockedOf(GUILD)}>: it doesn't let me post embeds.`
  )
  await updateLiveAsync(GUILD, { channelId: channelOf(GUILD) })
  await add('ninja', { channel: otherOf(GUILD), message: 'Own {title}' })
  assert.equal(await say('test'), `I sent a sample alert to <#${channelOf(GUILD)}>.`)
  assert.equal(
    await say('test', { streamer: NINJA }),
    `I sent a sample alert to <#${otherOf(GUILD)}>.`
  )
  assert.deepEqual(contents(), [
    `<@&${roleOf(GUILD)}> Streamer is live on Twitch!`,
    `<@&${roleOf(GUILD)}> Own Sample stream`,
  ])
  assert.ok(sent.every(({ allowed_mentions }) => allowed_mentions.parse.length === 0))
  assert.ok(sent.every(({ allowed_mentions }) => !allowed_mentions.roles))
  assert.equal(sent[1].embeds[0].url, 'https://www.twitch.tv/ninja')
  const unknown = "You don't follow that streamer. Pick one from the list."
  assert.equal(await say('test', { streamer: 'twitch:other' }), unknown)
  await follow('xqc', { platform: 'kick' })
  assert.equal(
    await say('test', { streamer: 'kick:xqc' }),
    "I haven't found xqc on Kick yet. Check `/live status`."
  )
  assert.equal(await LivePost.countDocuments(), 0)
})

async function suggest(value) {
  client.actions.InteractionCreate.handle({
    ...interactionData(),
    type: 4,
    data: {
      id: '1',
      name: 'live',
      type: 1,
      options: [
        { name: 'remove', type: 1, options: [{ name: 'streamer', type: 3, value, focused: true }] },
      ],
    },
  })
  await settled()
  return suggestions
}

test('the streamers of the server are suggested while typing', { skip }, async () => {
  await add('ninja')
  await say('add', { platform: 'kick', name: 'xqc' })
  await say('add', { platform: 'youtube', name: '@chess' })
  await follow('elsewhere', {}, OTHER_GUILD)
  assert.deepEqual(await suggest(''), [
    { name: 'Ninja (Twitch)', value: 'twitch:ninja' },
    { name: 'xqc (Kick)', value: 'kick:xqc' },
    { name: 'Chess (YouTube)', value: 'youtube:@chess' },
  ])
  assert.deepEqual(await suggest('NIN'), [{ name: 'Ninja (Twitch)', value: 'twitch:ninja' }])
  assert.deepEqual(await suggest('kick'), [{ name: 'xqc (Kick)', value: 'kick:xqc' }])
  assert.deepEqual(await suggest('@che'), [{ name: 'Chess (YouTube)', value: 'youtube:@chess' }])
  assert.deepEqual(await whileMongoIsDown(() => suggest('')), [])
})

test('every command says so while MongoDB is down', async () => {
  const message = 'Live alerts are unavailable right now. Try again later.'
  await whileMongoIsDown(async () => {
    assert.equal(await add('ninja'), message)
    for (const name of ['list', 'status', 'test', 'role']) assert.equal(await say(name), message)
  })
})

test('the command is for servers only, and needs Manage Server', () => {
  const data = client.commands.get('live').data.toJSON()
  assert.deepEqual(data.contexts, [0])
  assert.equal(data.default_member_permissions, String(Flags.ManageGuild))
  assert.equal(DEFAULT_RESTRICTED_COMMANDS.has('live'), false)
  const choices = data.options.find(({ name }) => name === 'add').options[0].choices
  assert.deepEqual(
    choices.map(({ name, value }) => [name, value]),
    [
      ['Twitch', 'twitch'],
      ['Kick', 'kick'],
      ['YouTube', 'youtube'],
    ]
  )
})

test('a stream that ends during a Discord outage is finished afterwards', { skip }, async () => {
  await followNinja()
  const guild = client.guilds.cache.get(GUILD)
  goLive()
  await check()
  stop()
  guild.available = false
  await pass(12)
  assert.equal(edits.length, 0)
  guild.available = true
  await pass(1)
  assert.match(edits[0].content, /has ended/)
})

test('a server with alerts off gets no post of a stream that others get', { skip }, async () => {
  addGuild(OTHER_GUILD)
  await updateLiveAsync(OTHER_GUILD, { channelId: channelOf(OTHER_GUILD) })
  await follow('ninja', {}, OTHER_GUILD)
  await followNinja()
  goLive()
  await check()
  assert.deepEqual(
    sent.map(({ channelId }) => channelId),
    [channelOf(GUILD)]
  )
})

test('a failed youtube post is tried again at the next check', { skip }, async () => {
  await turnOn()
  await follow('@chess', { platform: 'youtube' })
  await check('youtube')
  goLive(YOUTUBE_ID, {}, 'youtube')
  sendErrors = [discordIsDown()]
  await check('youtube')
  minutes(5)
  await check('youtube')
  assert.equal(sent.length, 1)
})

test('a name that cannot be looked up does not slow the checks down', { skip }, async () => {
  await followNinja()
  await follow('broken')
  failures.twitch = (url) => (url.includes('login=broken') ? json({}, 500) : undefined)
  await pass(60)
  requests = []
  await pass(10)
  assert.ok(requestsTo('helix/streams').length >= 5)
})

test('two youtube channels looked up at once do not pass the limit', { skip }, async () => {
  process.env.YOUTUBE_MAX_CHANNELS = '1'
  accounts.youtube.UCbbbbbbbbbbbbbbbbbbbbbb = 'Golang'
  await follow('@chess', { platform: 'youtube' })
  await follow('@golang', { platform: 'youtube' })
  const found = await Promise.all(
    ['@chess', '@golang'].map((name) => live.lookUpStreamer(client, 'youtube', name))
  )
  assert.deepEqual(
    found.map(({ problem }) => problem),
    [null, 'limit']
  )
})

test('/live add leaves a platform alone that just asked the bot to wait', { skip }, async () => {
  failures.twitch = () => json({}, 429, { 'Retry-After': '600' })
  await add('ninja')
  requests = []
  assert.match(await add('shroud'), /^I can't reach Twitch right now/)
  assert.deepEqual(requests, [])
})
