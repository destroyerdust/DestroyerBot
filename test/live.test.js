const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  skip,
  GUILD,
  OTHER_GUILD,
  MINUTE,
  DAY,
  restart,
  channelOf,
  otherOf,
  roleOf,
  addGuild,
  requestsTo,
  follow,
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
const { updateLiveAsync } = require('../utils/guildSettings')
const LiveChannel = require('../models/LiveChannel')
const LivePost = require('../models/LivePost')

test('a stream that starts is posted once, with everything about it', { skip }, async () => {
  await followNinja()
  assert.deepEqual(bot.sent, [])
  const { id, startedAt } = goLive()
  await check()
  await pass(30)
  assert.equal(bot.sent.length, 1)
  const [{ channelId, content, embeds, components, allowed_mentions }] = bot.sent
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
  assert.deepEqual([bot.edits, bot.warnings, bot.errors], [[], [], []])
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
    bot.sent.map(({ embeds }) => embeds[0].url),
    ['https://kick.com/xqc', `https://www.youtube.com/channel/${YOUTUBE_ID}/live`]
  )
  // YouTube has no game and this sample has no picture
  assert.equal(bot.sent[1].embeds[0].fields.length, 1)
  assert.equal(bot.sent[1].embeds[0].image, undefined)
})

test('a youtube Premiere or a scheduled stream is not posted', { skip }, async () => {
  await turnOn()
  await follow('@chess', { platform: 'youtube' })
  await check('youtube')
  const stream = goLive(YOUTUBE_ID, { broadcast: 'upcoming' }, 'youtube')
  await pass(5, 'youtube')
  Object.assign(stream, { broadcast: 'live', isPremiere: true })
  await pass(5, 'youtube')
  assert.equal(bot.sent.length, 0)
  Object.assign(stream, { isPremiere: false, startedAt: Date.now() })
  await pass(5, 'youtube')
  assert.equal(bot.sent.length, 1)
})

test('a scheduled youtube stream is posted although newer uploads hide it', { skip }, async () => {
  await turnOn()
  await follow('@chess', { platform: 'youtube' })
  await check('youtube')
  const stream = goLive(YOUTUBE_ID, { broadcast: 'upcoming' }, 'youtube')
  await pass(5, 'youtube')
  stream.hasNewerUploads = true
  await pass(10, 'youtube')
  assert.equal(bot.sent.length, 0)
  Object.assign(stream, { broadcast: 'live', startedAt: Date.now() })
  await pass(5, 'youtube')
  assert.equal(bot.sent.length, 1)
})

test('the message and the ping can be set, and a title pings nobody', { skip }, async () => {
  const message = '{streamer} {title} {game} {platform} {url} {other}'
  await followNinja({ message, roleId: roleOf(GUILD) })
  goLive('11', { title: '@everyone <@1> {game}' })
  await check()
  const [{ content, allowed_mentions }] = bot.sent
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
  assert.equal(bot.sent[0].content.length, 2000)
  assert.equal(bot.sent[0].embeds[0].title.length, 256)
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
  const byChannel = Object.fromEntries(bot.sent.map((post) => [post.channelId, post]))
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
  bot.requests = []
  await check()
  assert.equal(bot.requests.length, 1)
  assert.equal(bot.sent.length, 30)
  assert.equal(new Set(bot.sent.map(({ channelId }) => channelId)).size, 30)
})

test('many streamers are checked 100 at a time', { skip }, async () => {
  for (let server = 0; server < 6; server++) {
    const guildId = String(3000 + server * 10)
    addGuild(guildId)
    await turnOn({}, guildId)
    for (let i = 0; i < 25; i++) {
      const id = 1000 + server * 25 + i
      bot.accounts.twitch[id] = `streamer${id}`
      await follow(`streamer${id}`, {}, guildId)
    }
  }
  await check()
  bot.requests = []
  minutes(1)
  goLive('1149')
  await check()
  assert.equal(bot.requests.length, 2)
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
    bot.sent.map(({ channelId }) => channelId),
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
  assert.equal(bot.sent.length, 2)
  const third = '2010'
  addGuild(third)
  await turnOn({}, third)
  minutes(6)
  await follow('ninja', {}, third)
  await check()
  assert.equal(bot.sent.length, 2)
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
  assert.equal(bot.sent.length, 1)
  assert.equal(bot.edits.length, 0)
  stop()
  await pass(12)
  assert.equal(bot.edits.length, 1)
  assert.match(bot.edits[0].content, /has ended/)
})

test('a finished stream says so, with its length, and pings nobody', { skip }, async () => {
  await followNinja({ roleId: roleOf(GUILD) })
  goLive()
  await check()
  await pass(124)
  stop()
  await pass(10)
  assert.equal(bot.edits.length, 0)
  await pass(1)
  assert.equal(bot.edits.length, 1)
  const [{ id, content, embeds, components, allowed_mentions }] = bot.edits
  assert.equal(id, bot.sent[0].id)
  assert.equal(content, "Ninja's stream on Twitch has ended. It was live for 2h 5m.")
  assert.equal(embeds[0].title, 'Ranked')
  assert.deepEqual(components, [])
  assert.deepEqual(allowed_mentions, { parse: [] })
  const [post] = await posts()
  assert.equal(post.deleteAt.getTime(), Date.now() + 7 * DAY)
  await pass(20)
  assert.equal(bot.edits.length, 1)
})

test('a finished post can be deleted instead', { skip }, async () => {
  await followNinja({ onEnd: 'delete' })
  goLive()
  await check()
  assert.equal(bot.messages.size, 1)
  stop()
  await pass(12)
  assert.equal(bot.messages.size, 0)
  assert.equal(bot.edits.length, 0)
})

test('the next stream gets a new post', { skip }, async () => {
  await followNinja()
  goLive()
  await check()
  stop()
  await pass(12)
  goLive()
  await pass(3)
  assert.equal(bot.sent.length, 2)
  assert.equal(bot.edits.length, 1)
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
  assert.equal(bot.sent.length, 2)
  // Nobody knows when the first one ended
  assert.deepEqual(
    bot.edits.map(({ id, content }) => [id, content]),
    [[bot.sent[0].id, "Ninja's stream on Twitch has ended."]]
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
    assert.equal(bot.sent.length, 2)
    assert.equal(bot.edits[0].content, "Ninja's stream on Twitch has ended. It was live for 31m.")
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
  assert.equal(bot.edits[0].content, "Ninja's stream on Twitch has ended.")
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
  assert.equal(bot.sent.length, 0)
  restart()
  minutes(3)
  await pass(5)
  assert.equal(bot.sent.length, 1)
  restart()
  await pass(5)
  assert.equal(bot.sent.length, 1)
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
    assert.equal(bot.sent.length, 1)
    assert.equal((await posts())[0].messageId, bot.sent[0].id)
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
    const { post } = bot.client.rest
    bot.client.rest.post = async (...args) => {
      await post(...args)
      bot.client.rest.post = (route) => assert.fail(`sent again: ${route}`)
      throw new DOMException('The operation timed out', 'TimeoutError')
    }
    await check('youtube')
    minutes(5)
    await check('youtube')
    assert.equal(bot.sent.length, 1)
    assert.equal(bot.warnings.length, 1)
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
  assert.equal(bot.sent.length, 1)
  minutes(1)
  await check()
  assert.equal(bot.sent.length, 1)
  assert.equal((await LivePost.findOne()).messageId, bot.sent[0].id)
})

test('an old post that was never confirmed is not sent again', { skip }, async () => {
  await followNinja()
  goLive()
  await check()
  await LivePost.updateMany({}, { messageId: null })
  assert.equal(bot.sent.length, 1)
  bot.client.rest.post = () => assert.fail('sent again')
  restart()
  minutes(4)
  await check()
  assert.deepEqual(bot.warnings, [])
})
