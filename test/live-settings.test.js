const { mock, test } = require('node:test')
const assert = require('node:assert/strict')
const {
  skip,
  GUILD,
  OTHER_GUILD,
  MINUTE,
  DAY,
  addGuild,
  requestsTo,
  streamer,
  follow,
  YOUTUBE_ID,
  minutes,
  turnOn,
  goLive,
  settled,
  bot,
} = require('../test-helpers/liveBot')
const mongoose = require('mongoose')
const autorole = require('../utils/autorole')
const { startCatchingUp } = require('../utils/catchUp')
const {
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

const DEFAULTS = {
  enabled: false,
  channelId: null,
  message: '{streamer} is live on {platform}!',
  roleId: null,
  onEnd: 'edit',
  streamers: [],
}

const storedBackup = (guildId = GUILD) => JSON.parse(bot.backup)[guildId]?.live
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
  bot.backup = JSON.stringify({ [GUILD]: { live } })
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

const jobs = () => ScheduledJob.find({ type: 'live-cleanup' })

test('the live settings are deleted 30 days after the bot left', { skip }, async () => {
  await turnOn()
  await follow('ninja')
  await updateLiveAsync(OTHER_GUILD, { enabled: true })
  const guild = bot.client.guilds.cache.get(GUILD)
  bot.client.guilds.cache.delete(GUILD)
  await bot.live.handleGuildRemoved(GUILD)
  const [job] = await jobs()
  assert.equal(job.runAt.getTime(), Date.now() + 30 * DAY)
  mock.timers.tick(30 * DAY)
  bot.client.guilds.cache.set(GUILD, guild)
  await runDueJobs(bot.client)
  assert.equal((await names()).length, 1)

  bot.client.guilds.cache.delete(GUILD)
  await bot.live.handleGuildRemoved(GUILD)
  mock.timers.tick(30 * DAY)
  await runDueJobs(bot.client)
  assert.deepEqual(await getLiveAsync(GUILD), DEFAULTS)
  assert.equal((await getLiveAsync(OTHER_GUILD)).enabled, true)
})

test('the live settings are kept if the bot returns', { skip }, async () => {
  await turnOn()
  bot.client.guilds.cache.delete(GUILD)
  await bot.live.catchUp(bot.client)
  await bot.live.catchUp(bot.client)
  assert.equal((await jobs()).length, 1)
  await bot.live.handleGuildJoined(GUILD)
  assert.equal((await jobs()).length, 0)
  await bot.live.catchUp(bot.client)
  addGuild(GUILD)
  await bot.live.catchUp(bot.client)
  assert.equal((await jobs()).length, 0)
})

test('starting the bot checks each platform, then again on its own timer', { skip }, async (t) => {
  const timers = []
  t.mock.method(globalThis, 'setInterval', (run, ms) => timers.push({ run, ms }))
  process.env.NODE_ENV = 'production'
  await turnOn()
  await follow('ninja')
  await follow('xqc', { platform: 'kick' })
  await follow('@chess', { platform: 'youtube' })
  bot.client.user.username = 'bot'
  delete require.cache[require.resolve('../events/clientReady')]
  const ready = require('../events/clientReady')
  await ready.execute(bot.client)
  mongoose.connection.off('connected', mongoose.connection.listeners('connected').at(-1))
  const isChecked = async () =>
    (await LiveChannel.countDocuments({ lastCheckedAt: { $ne: null } })) === 3
  while (!(await isChecked())) await new Promise((resolve) => setTimeout(resolve, 5))

  goLive()
  goLive('21', {}, 'kick')
  goLive(YOUTUBE_ID, {}, 'youtube')
  bot.requests = []
  minutes(1)
  for (const { run, ms } of timers) if (ms === MINUTE) run()
  while (bot.sent.length < 2) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(requestsTo('playlistItems').length, 0)
  minutes(4)
  for (const { run, ms } of timers) if (ms === 5 * MINUTE) run()
  while (bot.sent.length < 3) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(bot.errors, [])
})

test('the cleanup of other features keeps the planned live cleanup', { skip }, async () => {
  await turnOn()
  await bot.live.handleGuildRemoved(GUILD)
  await autorole.handleGuildRemoved(GUILD)
  assert.equal((await jobs()).length, 1)
})

test('servers that the bot leaves and returns to are noticed', { skip }, async () => {
  await turnOn()
  const guild = bot.client.guilds.cache.get(GUILD)
  bot.client.guilds.cache.delete(GUILD)
  bot.client.emit('guildDelete', guild)
  await settled()
  assert.equal((await jobs()).length, 1)
  bot.client.guilds.cache.set(GUILD, guild)
  bot.client.emit('guildCreate', guild)
  await settled()
  assert.equal((await jobs()).length, 0)

  bot.client.guilds.cache.delete(GUILD)
  await startCatchingUp(bot.client)
  mongoose.connection.off('connected', mongoose.connection.listeners('connected').at(-1))
  assert.equal((await jobs()).length, 1)
})
