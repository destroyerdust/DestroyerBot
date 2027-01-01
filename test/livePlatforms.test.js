const { beforeEach, mock, test } = require('node:test')
const assert = require('node:assert/strict')

const SECRETS = ['twitch-secret', 'kick-secret', 'youtube-key', 'token-1', 'token-2', 'stream-key']
const KEYS = {
  TWITCH_CLIENT_ID: 'twitch-id',
  TWITCH_CLIENT_SECRET: 'twitch-secret',
  KICK_CLIENT_ID: 'kick-id',
  KICK_CLIENT_SECRET: 'kick-secret',
  YOUTUBE_API_KEY: 'youtube-key',
}
const fixture = (name) => structuredClone(require(`./fixtures/live/${name}.json`))
const ids = (count) => Array.from({ length: count }, (_, i) => ({ platformId: String(i + 1) }))

let platforms
let requests
let answers

const json = (body, status = 200, headers = {}) => Response.json(body, { status, headers })
const requestsTo = (part) => requests.filter(({ url }) => url.includes(part))

/** Load the platforms again, as after a restart, so no token is left from another test */
function load() {
  for (const path of Object.keys(require.cache)) {
    if (/utils[\\/]livePlatforms/.test(path)) delete require.cache[path]
  }
  platforms = require('../utils/livePlatforms')
}

beforeEach(() => {
  mock.timers.reset()
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-06-15T12:00:00Z') })
  Object.assign(process.env, KEYS)
  requests = []
  let tokens = 0
  answers = {
    'id.twitch.tv/oauth2/token': () =>
      json({ access_token: `token-${++tokens}`, expires_in: 3600, token_type: 'bearer' }),
    'id.kick.com/oauth/token': () =>
      json({ access_token: `token-${++tokens}`, expires_in: 3600, token_type: 'Bearer' }),
    'public/v1/channels': () => json(fixture('kick-channels')),
    'public/v1/users/livestreams': () => json(fixture('kick-livestreams')),
    'youtube/v3/channels': () => json(fixture('youtube-channels')),
    'youtube/v3/playlistItems': () => json(fixture('youtube-playlist')),
    'youtube/v3/videos': () => json(fixture('youtube-videos')),
    'helix/users': () => json(fixture('twitch-users')),
    'helix/streams': () => json(fixture('twitch-streams')),
  }
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), ...options })
    const answer = Object.entries(answers).find(([part]) => String(url).includes(part))?.[1]
    assert.ok(answer, `unexpected request to ${url}`)
    return answer(String(url))
  }
  load()
})

/** Every way the error could reach a log */
function assertNoSecrets(error) {
  const text = [error.message, error.stack, JSON.stringify(error), String(error.cause)].join('\n')
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `${secret} is in the error`)
  assert.doesNotMatch(text, /https?:\/\//)
}

test('twitch is set up only with both keys', () => {
  assert.equal(platforms.twitch.isSetUp(), true)
  delete process.env.TWITCH_CLIENT_SECRET
  assert.equal(platforms.twitch.isSetUp(), false)
})

test('twitch looks up a streamer with an app token', async () => {
  answers['helix/users'] = () => json({ data: [fixture('twitch-users').data[0]] })
  assert.deepEqual(await platforms.twitch.lookUp('twitchdev'), {
    platformId: '141981764',
    name: 'TwitchDev',
  })
  const [token, users] = requests
  assert.equal(token.method, 'POST')
  assert.deepEqual(Object.fromEntries(new URLSearchParams(String(token.body))), {
    client_id: 'twitch-id',
    client_secret: 'twitch-secret',
    grant_type: 'client_credentials',
  })
  assert.equal(users.url, 'https://api.twitch.tv/helix/users?login=twitchdev')
  assert.equal(users.headers.Authorization, 'Bearer token-1')
  assert.equal(users.headers['Client-Id'], 'twitch-id')
  assert.ok(users.signal instanceof AbortSignal)
})

test('an unknown twitch streamer is null', async () => {
  answers['helix/users'] = () => json({ data: [] })
  assert.equal(await platforms.twitch.lookUp('nobody'), null)
})

test('twitch finds the live streams of many streamers, 100 per request', async () => {
  const live = await platforms.twitch.check(ids(250))
  assert.equal(requestsTo('helix/streams').length, 3)
  assert.equal(requestsTo('oauth2/token').length, 1)
  const first = new URL(requestsTo('helix/streams')[0].url).searchParams
  assert.equal(first.getAll('user_id').length, 100)
  assert.equal(first.get('first'), '100')
  // The second stream of the sample is not of type "live"
  assert.deepEqual([...live.keys()], ['141981764'])
  const { imageUrl, ...stream } = live.get('141981764')
  assert.deepEqual(stream, {
    streamId: '40952121085',
    title: 'Building a bot <@1> @everyone',
    game: 'Software and Game Development',
    startedAt: new Date('2027-06-15T11:55:00Z'),
  })
  assert.match(imageUrl, /live_user_twitchdev-1280x720\.jpg\?stream=40952121085$/)
})

test('twitch gives the current names, and leaves out accounts that are gone', async () => {
  const names = await platforms.twitch.refresh(['141981764', '552120296', '3'])
  // A name in another script is not part of the link, so the login is shown instead
  assert.deepEqual(
    [...names],
    [
      ['141981764', 'TwitchDev'],
      ['552120296', 'hanryang1125'],
    ]
  )
  assert.equal(platforms.twitch.getUrl({ name: 'TwitchDev' }), 'https://www.twitch.tv/twitchdev')
})

test('a token is kept until it expires', async () => {
  await platforms.twitch.check(ids(1))
  mock.timers.tick(58 * 60 * 1000)
  await platforms.twitch.check(ids(1))
  assert.equal(requestsTo('oauth2/token').length, 1)
  mock.timers.tick(2 * 60 * 1000)
  await platforms.twitch.check(ids(1))
  assert.equal(requestsTo('oauth2/token').length, 2)
})

test('a token that the platform refuses is replaced once', async () => {
  answers['helix/streams'] = () =>
    requests.at(-1).headers.Authorization === 'Bearer token-1'
      ? json({ error: 'Unauthorized', status: 401 }, 401)
      : json(fixture('twitch-streams'))
  assert.equal((await platforms.twitch.check(ids(1))).size, 1)
  assert.equal(requestsTo('oauth2/token').length, 2)

  answers['helix/streams'] = () => json({ message: 'token-2 is invalid' }, 401)
  await assert.rejects(platforms.twitch.check(ids(1)), (error) => {
    assertNoSecrets(error)
    return error.status === 401
  })
  assert.equal(requestsTo('helix/streams').length, 4)
})

test('a rate limit says how long to wait', async () => {
  const resetsAt = Date.now() / 1000 + 42
  answers['helix/streams'] = () => json({}, 429, { 'Ratelimit-Reset': String(resetsAt) })
  await assert.rejects(platforms.twitch.check(ids(1)), { status: 429, retryAfterMs: 42000 })
  answers['helix/streams'] = () => json({}, 429, { 'Retry-After': '7' })
  await assert.rejects(platforms.twitch.check(ids(1)), { status: 429, retryAfterMs: 7000 })
  answers['helix/streams'] = () => json({}, 429)
  await assert.rejects(platforms.twitch.check(ids(1)), { status: 429, retryAfterMs: null })
})

test('a kick stream without a category has no game', async () => {
  const sample = fixture('kick-livestreams')
  sample.data[0].category = null
  answers['public/v1/users/livestreams'] = () => json(sample)
  assert.equal((await platforms.kick.check(ids(1))).get('123').game, '')
})

test('no failure carries a key, a token, a link or an answer', async () => {
  const failures = {
    'refused key': ['id.twitch.tv', () => json({ message: 'twitch-secret is invalid' }, 403)],
    'server error': ['helix/streams', () => json({ key: 'stream-key' }, 500)],
    'answer that is no JSON': ['helix/streams', () => new Response('stream-key https://x.test')],
    'no connection': [
      'helix/streams',
      (url) => {
        throw new TypeError(`fetch failed for ${url} with token-1`, { cause: new Error(url) })
      },
    ],
    'no answer': [
      'helix/streams',
      () => {
        throw new DOMException('The operation was aborted', 'TimeoutError')
      },
    ],
  }
  for (const [name, [part, answer]] of Object.entries(failures)) {
    const original = answers[part]
    answers = { [part]: answer, ...answers, [part]: answer }
    load()
    await assert.rejects(platforms.twitch.check(ids(1)), (error) => {
      assertNoSecrets(error)
      assert.match(error.message, /^Twitch /, name)
      return true
    })
    answers[part] = original
    if (!original) delete answers[part]
  }
})

test('kick is set up only with both keys', () => {
  assert.equal(platforms.kick.isSetUp(), true)
  delete process.env.KICK_CLIENT_ID
  assert.equal(platforms.kick.isSetUp(), false)
})

test('kick looks up a streamer with an app token', async () => {
  assert.deepEqual(await platforms.kick.lookUp('john-doe'), { platformId: '123', name: 'john-doe' })
  const [token, channels] = requests
  assert.equal(token.url, 'https://id.kick.com/oauth/token')
  assert.equal(new URLSearchParams(String(token.body)).get('client_id'), 'kick-id')
  assert.equal(channels.url, 'https://api.kick.com/public/v1/channels?slug=john-doe')
  assert.equal(channels.headers.Authorization, 'Bearer token-1')
  answers['public/v1/channels'] = () => json({ data: [], message: 'OK' })
  assert.equal(await platforms.kick.lookUp('nobody'), null)
})

test('kick finds the live streams of many streamers, 100 per request', async () => {
  const live = await platforms.kick.check(ids(150))
  const sent = requestsTo('users/livestreams')
  assert.deepEqual(
    sent.map(({ url }) => new URL(url).searchParams.getAll('user_id').length),
    [100, 50]
  )
  assert.deepEqual(
    [...live],
    [
      [
        '123',
        {
          streamId: '123e4567-e89b-12d3-a456-426614174000',
          title: 'My first stream',
          game: 'Just Chatting',
          imageUrl: 'https://images.kick.com/video_thumbnails/abc/def/720.webp',
          startedAt: new Date('2027-06-15T11:55:00Z'),
        },
      ],
    ]
  )
})

test('kick gives the current names, 50 per request', async () => {
  const names = await platforms.kick.refresh(ids(60).map(({ platformId }) => platformId))
  const sent = requestsTo('public/v1/channels')
  assert.deepEqual(
    sent.map(({ url }) => new URL(url).searchParams.getAll('broadcaster_user_id').length),
    [50, 10]
  )
  assert.deepEqual([...names], [['123', 'john-doe']])
  assert.equal(platforms.kick.getUrl({ name: 'john-doe' }), 'https://kick.com/john-doe')
})

const YOUTUBE_ID = 'UC_x5XG1OV2P6uZZ5FSM9Ttw'
const channel = (platformId = YOUTUBE_ID, currentStreamId = null) => ({
  platformId,
  currentStreamId,
})
const videos = (...names) =>
  json({ items: fixture('youtube-videos').items.filter(({ id }) => names.includes(id)) })

test('youtube is set up only with a key, and limits how many channels it follows', () => {
  assert.equal(platforms.youtube.isSetUp(), true)
  delete process.env.YOUTUBE_API_KEY
  assert.equal(platforms.youtube.isSetUp(), false)

  delete process.env.YOUTUBE_MAX_CHANNELS
  assert.equal(platforms.youtube.getMaxChannels(), 30)
  process.env.YOUTUBE_MAX_CHANNELS = '5'
  assert.equal(platforms.youtube.getMaxChannels(), 5)
  delete process.env.YOUTUBE_MAX_CHANNELS
})

test('youtube looks up a handle or a channel ID', async () => {
  const expected = { platformId: YOUTUBE_ID, name: 'Google for Developers' }
  assert.deepEqual(await platforms.youtube.lookUp('@googledevelopers'), expected)
  assert.deepEqual(await platforms.youtube.lookUp(YOUTUBE_ID), expected)
  const [byHandle, byId] = requests.map(({ url }) => new URL(url).searchParams)
  assert.equal(byHandle.get('forHandle'), '@googledevelopers')
  assert.equal(byHandle.get('key'), 'youtube-key')
  assert.equal(byId.get('id'), YOUTUBE_ID)
  // YouTube leaves the list out when nothing was found
  answers['youtube/v3/channels'] = () => json({ pageInfo: { totalResults: 0 } })
  assert.equal(await platforms.youtube.lookUp('@nobody'), null)
})

test('youtube finds a live stream, but no Premiere and no scheduled stream', async () => {
  const live = await platforms.youtube.check([channel()])
  assert.deepEqual(
    [...live],
    [
      [
        YOUTUBE_ID,
        {
          streamId: 'livestream1',
          title: 'A live stream',
          game: '',
          imageUrl: 'https://i.ytimg.com/vi/livestream1/maxresdefault_live.jpg',
          startedAt: new Date('2027-06-15T11:55:00Z'),
        },
      ],
    ]
  )
  const playlist = new URL(requestsTo('playlistItems')[0].url).searchParams
  assert.equal(playlist.get('playlistId'), 'UU_x5XG1OV2P6uZZ5FSM9Ttw')
  assert.equal(
    platforms.youtube.getUrl(channel()),
    `https://www.youtube.com/channel/${YOUTUBE_ID}/live`
  )

  answers['youtube/v3/videos'] = () => videos('premiere001', 'scheduled01')
  assert.equal((await platforms.youtube.check([channel()])).size, 0)
})

test('youtube costs one unit per channel and one per 50 videos', async () => {
  let upload = 0
  answers['youtube/v3/playlistItems'] = () =>
    json({ items: [1, 2].map(() => ({ contentDetails: { videoId: `video${++upload}` } })) })
  answers['youtube/v3/videos'] = () => json({ items: [] })
  await platforms.youtube.check(Array.from({ length: 30 }, (_, i) => channel(`UC${i}`)))
  assert.equal(requestsTo('playlistItems').length, 30)
  assert.deepEqual(
    requestsTo('v3/videos').map(({ url }) => new URL(url).searchParams.get('id').split(',').length),
    [50, 10]
  )
})

test('youtube keeps asking about the stream that is live after newer uploads', async () => {
  answers['youtube/v3/playlistItems'] = () =>
    json({ items: [{ contentDetails: { videoId: 'scheduled01' } }] })
  answers['youtube/v3/videos'] = (url) => videos(...new URL(url).searchParams.get('id').split(','))
  assert.equal((await platforms.youtube.check([channel()])).size, 0)
  const live = await platforms.youtube.check([channel(YOUTUBE_ID, 'livestream1')])
  assert.equal(live.get(YOUTUBE_ID).streamId, 'livestream1')
})

test('youtube stays with the stream it knows when a channel has two', async () => {
  const sample = fixture('youtube-videos')
  const [, known] = sample.items
  sample.items = [{ ...structuredClone(known), id: 'second00001' }, known]
  answers['youtube/v3/videos'] = () => json(sample)
  const live = await platforms.youtube.check([channel(YOUTUBE_ID, 'livestream1')])
  assert.equal(live.get(YOUTUBE_ID).streamId, 'livestream1')
  sample.items.reverse()
  assert.equal(
    (await platforms.youtube.check([channel(YOUTUBE_ID, 'livestream1')])).get(YOUTUBE_ID).streamId,
    'livestream1'
  )
})

test('a youtube channel without uploads is not live, and no error', async () => {
  answers['youtube/v3/playlistItems'] = () =>
    json({ error: { errors: [{ reason: 'playlistNotFound' }] } }, 404)
  assert.equal((await platforms.youtube.check([channel()])).size, 0)
  assert.equal(requestsTo('v3/videos').length, 0)
})

test('youtube waits until midnight in California once its daily limit is reached', async () => {
  answers['youtube/v3/playlistItems'] = () => json(fixture('youtube-quota'), 403)
  await assert.rejects(platforms.youtube.check([channel()]), (error) => {
    assertNoSecrets(error)
    assert.equal(error.message, "YouTube's daily limit is reached")
    const until = new Date(Date.now() + error.retryAfterMs)
    assert.equal(until.toISOString(), '2027-06-16T07:00:00.000Z')
    return true
  })
  answers['youtube/v3/playlistItems'] = () => json({ message: 'youtube-key' }, 403)
  await assert.rejects(platforms.youtube.check([channel()]), (error) => {
    assertNoSecrets(error)
    return error.status === 403 && error.retryAfterMs === null
  })
})

test('youtube gives the current names', async () => {
  const names = await platforms.youtube.refresh([YOUTUBE_ID, 'UCgone'])
  assert.deepEqual([...names], [[YOUTUBE_ID, 'Google for Developers']])
  assert.equal(new URL(requests[0].url).searchParams.get('id'), `${YOUTUBE_ID},UCgone`)
})
