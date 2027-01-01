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
const { connectToDatabase } = require('../utils/database')
const {
  addStreamerAsync,
  deleteLiveAsync,
  getLiveAsync,
  removeStreamerAsync,
  updateLiveAsync,
  updateStreamerAsync,
} = require('../utils/guildSettings')
const { runMigration } = require('../utils/migrateToMongoDB')
const GuildSettings = require('../models/GuildSettings')
const LiveChannel = require('../models/LiveChannel')
const LivePost = require('../models/LivePost')

const GUILD = '1000'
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

beforeEach(async () => {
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
