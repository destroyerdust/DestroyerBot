const { mock, test } = require('node:test')
const assert = require('node:assert/strict')
const {
  skip,
  GUILD,
  OTHER_GUILD,
  HOUR,
  SECRETS,
  restart,
  channelOf,
  lockedOf,
  addGuild,
  discordError,
  json,
  requestsTo,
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
  bot,
} = require('../test-helpers/liveBot')
const { removeStreamerAsync, updateLiveAsync } = require('../utils/guildSettings')
const LiveChannel = require('../models/LiveChannel')

const discordIsDown = () => Object.assign(new Error('Service Unavailable'), { status: 503 })

test('a stream that began during an outage of the platform is still posted', { skip }, async () => {
  await followNinja()
  bot.failures.twitch = () => json({}, 503)
  goLive()
  await pass(60)
  assert.equal(bot.sent.length, 0)
  delete bot.failures.twitch
  await pass(31)
  assert.equal(bot.sent.length, 1)
})

test(
  'a platform that fails never ends a stream, and is asked less and less',
  { skip },
  async () => {
    await followNinja()
    goLive()
    await check()
    bot.failures.twitch = () => json({}, 500)
    bot.requests = []
    await pass(180)
    assert.equal(bot.edits.length, 0)
    assert.equal((await findChannel()).status, 'live')
    // 1, 2, 4, 8 and 16 minutes, then every half hour
    assert.ok(
      bot.requests.length >= 8 && bot.requests.length <= 12,
      `${bot.requests.length} requests`
    )
    delete bot.failures.twitch
    await pass(31)
    bot.requests = []
    await pass(5)
    assert.equal(requestsTo('helix/streams').length, 5)
  }
)

test('one platform failing does not stop the others', { skip }, async () => {
  await turnOn()
  await follow('ninja')
  await follow('xqc', { platform: 'kick' })
  bot.failures.twitch = () => {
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
  bot.failures.twitch = () => json({}, 429, { 'Retry-After': '600' })
  bot.requests = []
  await check()
  await pass(9)
  assert.equal(bot.requests.length, 1)
  delete bot.failures.twitch
  await pass(1)
  assert.equal(bot.requests.length, 2)
})

test('an expired token is renewed without missing a check', { skip }, async () => {
  await followNinja()
  let refused = 0
  bot.failures.twitch = (url) =>
    url.includes('helix/streams') && refused++ === 0 ? json({}, 401) : undefined
  goLive()
  await check()
  assert.equal(bot.sent.length, 1)
  assert.equal(requestsTo('oauth2/token').length, 2)
  assert.deepEqual(bot.warnings, [])
})

test('youtube stops for the day at its daily limit', { skip }, async () => {
  await turnOn()
  await follow('@chess', { platform: 'youtube' })
  await check('youtube')
  bot.failures.youtube = () => json({ error: { errors: [{ reason: 'quotaExceeded' }] } }, 403)
  minutes(5)
  await check('youtube')
  bot.requests = []
  // It is 5 AM in California
  for (let hour = 0; hour < 18; hour++) {
    mock.timers.tick(HOUR)
    await check('youtube')
  }
  assert.equal(bot.requests.length, 0)
  delete bot.failures.youtube
  mock.timers.tick(HOUR)
  goLive(YOUTUBE_ID, {}, 'youtube')
  await check('youtube')
  assert.equal(bot.sent.length, 1)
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
    bot.failures = { twitch: answer, kick: answer, youtube: answer }
    restart()
    for (const platform of ['twitch', 'kick', 'youtube']) await check(platform)
  }
  const text = bot.logged.join('\n')
  assert.ok(bot.warnings.length >= 10)
  assert.doesNotMatch(text, /twitch-secret|kick-secret|youtube-key|twitch-token|kick-token|https?:/)
})

test('a changed title or game updates the post, at most every 5 minutes', { skip }, async () => {
  await followNinja({ message: '{title}' })
  const stream = goLive()
  await check()
  stream.title = 'Second'
  await pass(4)
  assert.equal(bot.edits.length, 0)
  await pass(1)
  assert.equal(bot.edits.length, 1)
  assert.equal(bot.edits[0].content, 'Second')
  assert.equal(bot.edits[0].embeds[0].title, 'Second')
  stream.game = 'Go'
  await pass(4)
  stream.title = 'Third'
  await pass(1)
  assert.equal(bot.edits.length, 2)
  assert.equal(bot.edits[1].embeds[0].fields[0].value, 'Go')
  assert.equal(bot.edits[1].content, 'Third')
  await pass(20)
  assert.equal(bot.edits.length, 2)
})

test('a post that was deleted by hand stays gone', { skip }, async () => {
  await followNinja()
  const stream = goLive()
  await check()
  bot.messages.clear()
  stream.title = 'Second'
  await pass(20)
  stream.title = 'Third'
  await pass(20)
  stop()
  await pass(12)
  assert.equal(bot.sent.length, 1)
  assert.equal(bot.edits.length, 0)
  assert.deepEqual(bot.warnings, [])
})

test('a channel that refuses the post is skipped with a warning, once', { skip }, async () => {
  for (const channelId of ['404', lockedOf(GUILD)]) {
    await LiveChannel.deleteMany()
    await updateLiveAsync(GUILD, { streamers: [] })
    await followNinja({ channelId })
    goLive()
    bot.warnings = []
    await check()
    await pass(3)
    stop()
    await pass(12)
    assert.equal(bot.warnings.length, 1)
    assert.match(bot.warnings[0], /the channel (was deleted|doesn't let me post)/)
  }
  assert.equal(bot.sent.length, 0)
})

for (const reason of ['MissingPermissions', 'InvalidFormBodyOrContentType']) {
  test(`a post that Discord refuses with ${reason} is not tried again`, { skip }, async () => {
    await followNinja()
    goLive()
    bot.sendErrors = [discordError(reason)]
    await check()
    await pass(5)
    assert.equal(bot.sent.length, 0)
    assert.equal(bot.warnings.length, 1)
  })
}

test('a post that Discord could not take is tried again', { skip }, async () => {
  addGuild(OTHER_GUILD)
  await turnOn({}, OTHER_GUILD)
  await follow('ninja', {}, OTHER_GUILD)
  await followNinja()
  goLive()
  bot.sendErrors = [discordIsDown()]
  await check()
  // The other server is not affected
  assert.equal(bot.sent.length, 1)
  await pass(5)
  assert.equal(bot.sent.length, 2)
  assert.equal(new Set(bot.sent.map(({ channelId }) => channelId)).size, 2)
})

test('a deleted role is left out of the post', { skip }, async () => {
  await followNinja({ roleId: '404' })
  goLive()
  await check()
  assert.equal(bot.sent[0].content, 'Ninja is live on Twitch!')
  assert.deepEqual(bot.sent[0].allowed_mentions, { parse: [] })
  assert.equal(bot.warnings.length, 1)
})

test('an edit that Discord could not take is tried again', { skip }, async () => {
  await followNinja()
  goLive()
  await check()
  stop()
  await pass(10)
  bot.editErrors = [new Error('Discord is down')]
  await pass(1)
  assert.equal(bot.edits.length, 0)
  await pass(1)
  assert.equal(bot.edits.length, 1)
  assert.match(bot.edits[0].content, /It was live for 1m/)
})

test('a server in a Discord outage gets its post afterwards', { skip }, async () => {
  await followNinja()
  const guild = bot.client.guilds.cache.get(GUILD)
  guild.available = false
  goLive()
  await check()
  assert.equal(bot.sent.length, 0)
  guild.available = true
  await pass(1)
  assert.equal(bot.sent.length, 1)
})

test('a server that the bot left gets nothing and costs nothing', { skip }, async () => {
  await followNinja()
  goLive()
  await check()
  bot.client.guilds.cache.delete(GUILD)
  stop()
  await pass(12)
  assert.equal(bot.edits.length, 0)
  assert.ok((await posts())[0].deleteAt)
  bot.requests = []
  await pass(2)
  assert.deepEqual(bot.requests, [])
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
  assert.match(bot.edits[0].content, /has ended/)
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
    bot.editErrors = [new Error('Discord is down'), new Error('Discord is down')]
    await pass(13)
    assert.match(bot.edits[0].content, /has ended/)
    await pass(1)
    assert.equal(bot.edits.length, 1)
    assert.equal(await LiveChannel.countDocuments(), 0)
  }
)

test('nothing happens while MongoDB is down', { skip }, async () => {
  await followNinja()
  bot.requests = []
  await whileMongoIsDown(async () => {
    await check()
    await bot.live.catchUp(bot.client)
  })
  assert.deepEqual([bot.requests, bot.warnings], [[], []])
})

test(
  'a name that does not exist is asked about again later, not every minute',
  { skip },
  async () => {
    await turnOn()
    await follow('nobody')
    await check()
    assert.equal((await findChannel('nobody')).problem, 'notFound')
    bot.requests = []
    await pass(58)
    assert.equal(requestsTo('users?login').length, 0)
    bot.accounts.twitch[13] = 'Nobody'
    await pass(2)
    const channel = await findChannel('nobody')
    assert.deepEqual([channel.problem, channel.platformId, channel.name], [null, '13', 'Nobody'])
  }
)

test('a renamed streamer is still followed, under the new name', { skip }, async () => {
  await followNinja()
  bot.accounts.twitch[11] = 'NewNinja'
  await pass(61)
  goLive()
  await pass(1)
  assert.equal(bot.sent[0].content, 'NewNinja is live on Twitch!')
  assert.equal(bot.sent[0].embeds[0].url, 'https://www.twitch.tv/newninja')
  addGuild(OTHER_GUILD)
  await turnOn({}, OTHER_GUILD)
  await follow('newninja', {}, OTHER_GUILD)
  await pass(1)
  assert.equal(await LiveChannel.countDocuments(), 1)
  assert.deepEqual([...(await findChannel()).names], ['ninja', 'newninja'])
  assert.equal(bot.sent.length, 2)
})

test('an account that is gone is noted, until it is back', { skip }, async () => {
  await followNinja()
  const account = bot.accounts.twitch[11]
  delete bot.accounts.twitch[11]
  await pass(61)
  const since = (await findChannel()).failingSince
  assert.ok(since)
  await pass(120)
  assert.deepEqual((await findChannel()).failingSince, since)
  bot.accounts.twitch[11] = account
  await pass(61)
  assert.equal((await findChannel()).failingSince, null)
})

test('a platform without keys is noted, and works once it has them', { skip }, async () => {
  await turnOn()
  await follow('ninja')
  await check()
  delete process.env.TWITCH_CLIENT_ID
  await follow('shroud')
  bot.requests = []
  await pass(2)
  assert.deepEqual(bot.requests, [])
  assert.equal((await findChannel()).problem, 'notSetUp')
  assert.equal((await findChannel('shroud')).problem, 'notSetUp')
  process.env.TWITCH_CLIENT_ID = SECRETS.TWITCH_CLIENT_ID
  await pass(1)
  goLive('11')
  goLive('12')
  await pass(1)
  assert.equal(bot.sent.length, 2)
})

test('youtube follows only as many channels as it may', { skip }, async () => {
  process.env.YOUTUBE_MAX_CHANNELS = '1'
  bot.accounts.youtube.UCbbbbbbbbbbbbbbbbbbbbbb = 'Go'
  await turnOn()
  await follow('@chess', { platform: 'youtube' })
  await check('youtube')
  await follow('@go', { platform: 'youtube' })
  await follow(YOUTUBE_ID, { platform: 'youtube' })
  await check('youtube')
  assert.equal((await findChannel('@go', 'youtube')).problem, 'limit')
  // The ID leads to a channel that is already followed
  assert.equal((await findChannel(YOUTUBE_ID, 'youtube')).problem, null)
  bot.requests = []
  await pass(3, 'youtube')
  assert.equal(requestsTo('forHandle').length, 0)
  for (const name of ['@chess', YOUTUBE_ID]) {
    await removeStreamerAsync(GUILD, { platform: 'youtube', name })
  }
  await pass(1, 'youtube')
  const channel = await findChannel('@go', 'youtube')
  assert.deepEqual([channel.problem, channel.platformId], [null, 'UCbbbbbbbbbbbbbbbbbbbbbb'])
})

test('a stream that ends during a Discord outage is finished afterwards', { skip }, async () => {
  await followNinja()
  const guild = bot.client.guilds.cache.get(GUILD)
  goLive()
  await check()
  stop()
  guild.available = false
  await pass(12)
  assert.equal(bot.edits.length, 0)
  guild.available = true
  await pass(1)
  assert.match(bot.edits[0].content, /has ended/)
})

test('a server with alerts off gets no post of a stream that others get', { skip }, async () => {
  addGuild(OTHER_GUILD)
  await updateLiveAsync(OTHER_GUILD, { channelId: channelOf(OTHER_GUILD) })
  await follow('ninja', {}, OTHER_GUILD)
  await followNinja()
  goLive()
  await check()
  assert.deepEqual(
    bot.sent.map(({ channelId }) => channelId),
    [channelOf(GUILD)]
  )
})

test('a failed youtube post is tried again at the next check', { skip }, async () => {
  await turnOn()
  await follow('@chess', { platform: 'youtube' })
  await check('youtube')
  goLive(YOUTUBE_ID, {}, 'youtube')
  bot.sendErrors = [discordIsDown()]
  await check('youtube')
  minutes(5)
  await check('youtube')
  assert.equal(bot.sent.length, 1)
})

test('a name that cannot be looked up does not slow the checks down', { skip }, async () => {
  await followNinja()
  await follow('broken')
  bot.failures.twitch = (url) => (url.includes('login=broken') ? json({}, 500) : undefined)
  await pass(60)
  bot.requests = []
  await pass(10)
  assert.ok(requestsTo('helix/streams').length >= 5)
})

test('two youtube channels looked up at once do not pass the limit', { skip }, async () => {
  process.env.YOUTUBE_MAX_CHANNELS = '1'
  bot.accounts.youtube.UCbbbbbbbbbbbbbbbbbbbbbb = 'Golang'
  await follow('@chess', { platform: 'youtube' })
  await follow('@golang', { platform: 'youtube' })
  const found = await Promise.all(
    ['@chess', '@golang'].map((name) => bot.live.lookUpStreamer(bot.client, 'youtube', name))
  )
  assert.deepEqual(
    found.map(({ problem }) => problem),
    [null, 'limit']
  )
})
