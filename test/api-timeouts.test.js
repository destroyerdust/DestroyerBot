const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

const stub = (path, exports) => {
  require.cache[require.resolve(path)] = { exports, loaded: true }
}
// The real logger loads .env with override, which would replace the test values below.
const noop = () => {}
stub('../logger', { trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop })
// The real module writes linked decks to data/ and MongoDB.
const savedDecks = []
stub('../utils/archidektUserDecks', {
  upsertUserDeckAsync: async (...args) => savedDecks.push(args),
})
Object.assign(process.env, {
  OWNER_ID: 'owner',
  MINI_API: 'http://printer.test/status',
  NOMINATIM_CONTACT: 'test@example.com',
  PIRATE_WEATHER_API_KEY: 'key',
  BLIZZARD_CLIENT_ID: 'id',
  BLIZZARD_CLIENT_SECRET: 'secret',
})

// Run timeouts 50 times faster, so a 5 second limit takes 100 ms.
const SPEEDUP = 50
const realSetTimeout = globalThis.setTimeout
const realAbortTimeout = AbortSignal.timeout.bind(AbortSignal)
const realFetch = globalThis.fetch
globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms / SPEEDUP, ...args)
AbortSignal.timeout = (ms) => {
  assert.ok(ms <= 5000, `${ms} ms is over the 5 second limit`)
  return realAbortTimeout(ms / SPEEDUP)
}

const STALL = Symbol('no response')
const STALL_BODY = Symbol('headers, then a body that never ends')
const API = {
  nominatim: [{ lat: '1', lon: '2', display_name: 'Testville' }],
  'oauth/token': { access_token: 'token' },
  'wow/realm/': { connected_realm: { href: 'https://x/connected-realm/1' } },
  'en/cards?': [{ id: 'card-1', localId: '1', name: 'Pikachu' }],
  'en/series': [{ id: 'base', name: 'Base' }],
}
let overrides = {}

const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.slice(1))
  const find = (routes) => Object.entries(routes).find(([part]) => url.includes(part))?.[1]
  const reply = find(overrides) ?? find(API)
  if (reply === STALL) return
  res.writeHead(reply ? 200 : 404, { 'Content-Type': 'application/json' })
  if (reply === STALL_BODY) return res.write('{"id":')
  res.end(JSON.stringify(reply ?? {}))
})

const commands = {}
before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  globalThis.fetch = (url, init) =>
    realFetch(`http://127.0.0.1:${server.address().port}/${encodeURIComponent(url)}`, init)
  overrides = { 'en/series': STALL }
  for (const path of [
    'weather/weather',
    'games/wow',
    'games/rio',
    'games/archidekt',
    'hardware/3d-print-status',
    'pokemon/pokemon',
  ]) {
    const command = require(`../commands/${path}`)
    commands[command.data.name] = command
  }
})
after(() => {
  server.closeAllConnections()
  server.close()
})

async function run(name, options, routes) {
  overrides = routes
  const get = (key) => options[key] ?? null
  const interaction = {
    user: { id: 'owner', username: 'tester' },
    deferred: false,
    options: { getSubcommand: () => options.sub, getString: get, getInteger: get, getBoolean: get },
    deferReply: async () => {
      interaction.deferred = true
    },
    reply: async () => assert.fail('reply() can miss the 3 second Discord limit'),
    editReply: async (payload) => {
      assert.ok(interaction.deferred, 'editReply() needs a deferred reply')
      interaction.answer = payload.content ?? payload.embeds?.[0].toJSON().title ?? payload
    },
  }
  let guard
  const stillWaiting = new Promise((_, reject) => {
    guard = realSetTimeout(() => reject(new Error('the command is still waiting')), 1500)
  })
  try {
    await Promise.race([commands[name].execute(interaction), stillWaiting])
  } catch (error) {
    interaction.error = error
  } finally {
    clearTimeout(guard)
  }
  return interaction
}

const NO_WEATHER = "Couldn't get the weather. Try again later."
const NO_REALM = "Couldn't get realm information."
const NO_CARD = "Couldn't get card data. Try again later."
const REALM = { sub: 'realm', realm: 'Stormrage' }

for (const [title, name, options, routes, answer] of [
  // First, because pokemonApi.js requests the series list on load and caches it.
  [
    'Pokemon series list',
    'pokemon',
    { sub: 'series', series: 'base' },
    { 'en/series': STALL },
    NO_CARD,
  ],
  ['weather geocoding', 'weather', { location: 'x' }, { nominatim: STALL }, NO_WEATHER],
  ['weather forecast', 'weather', { location: 'x' }, { pirateweather: STALL }, NO_WEATHER],
  ['WoW sign-in', 'wow', REALM, { 'oauth/token': STALL }, NO_REALM],
  ['WoW realm', 'wow', REALM, { 'wow/realm/': STALL }, NO_REALM],
  ['WoW connected realm', 'wow', REALM, { 'wow/connected-realm/': STALL }, NO_REALM],
  [
    'WoW token',
    'wow',
    { sub: 'token' },
    { 'wow/token/': STALL },
    "Couldn't get the WoW Token price.",
  ],
  [
    'Raider.IO',
    'rio',
    { sub: 'affixes', region: 'us' },
    { 'raider.io': STALL },
    "Couldn't get data from Raider.IO.",
  ],
  [
    'Pokemon series details',
    'pokemon',
    { sub: 'series', series: 'base' },
    { 'series/base': STALL },
    'Base',
  ],
  ['Pokemon search', 'pokemon', { sub: 'search', query: 'a' }, { 'en/cards?': STALL }, NO_CARD],
  ['Pokemon card', 'pokemon', { sub: 'search', query: 'b' }, { 'cards/card-1': STALL }, NO_CARD],
  ['Pokemon random card', 'pokemon', { sub: 'random' }, { random: STALL }, NO_CARD],
]) {
  test(`${title}: a stalled API ends in a reply`, async () => {
    const interaction = await run(name, options, routes)
    assert.equal(interaction.error, undefined)
    assert.equal(interaction.answer, answer)
  })
}

for (const [title, stall] of [
  ['no response', STALL],
  ['an unfinished response', STALL_BODY],
]) {
  test(`Archidekt link: ${title} ends in a reply and saves no deck`, async () => {
    const interaction = await run('archidekt', { sub: 'link', deck_id: 1 }, { archidekt: stall })
    assert.equal(interaction.error, undefined)
    assert.deepEqual(savedDecks, [])
    assert.match(interaction.answer, /^Couldn't link that deck/)
  })
}

test('3D printer: a stalled API fails after deferring, so the error reply still works', async () => {
  const interaction = await run('3d-print-status', {}, { 'printer.test': STALL })
  assert.equal(interaction.error?.name, 'TimeoutError')
  assert.equal(interaction.deferred, true)
})

test('3D printer: the status is sent as the deferred reply', async () => {
  const interaction = await run('3d-print-status', {}, { 'printer.test': { time_est: 60 } })
  assert.equal(interaction.error, undefined)
  assert.equal(interaction.answer, 'Mini+ status')
})
