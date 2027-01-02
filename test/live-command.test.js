const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  skip,
  GUILD,
  OTHER_GUILD,
  BOT,
  ADMIN,
  MINUTE,
  DAY,
  SECRETS,
  nextId,
  channelOf,
  lockedOf,
  otherOf,
  roleOf,
  memberData,
  addGuild,
  json,
  streamer,
  follow,
  whileMongoIsDown,
  minutes,
  check,
  pass,
  turnOn,
  goLive,
  findChannel,
  contents,
  settled,
  bot,
} = require('../test-helpers/liveBot')
const {
  DEFAULT_RESTRICTED_COMMANDS,
  getLiveAsync,
  removeStreamerAsync,
  updateLiveAsync,
} = require('../utils/guildSettings')
const LiveChannel = require('../models/LiveChannel')
const LivePost = require('../models/LivePost')
const {
  ApplicationCommandOptionType: OptionType,
  PermissionFlagsBits: Flags,
  embedLength,
} = require('discord.js')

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
  const guild = bot.client.guilds.cache.get(GUILD)
  const { options: definitions } = bot.client.commands.get('live').data.toJSON()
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
  bot.client.actions.InteractionCreate.handle({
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
  const reply = bot.replies.at(-1)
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
  bot.accounts.twitch[11] = 'NewNinja'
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
    bot.client.actions.InteractionCreate.handle({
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
  const answers = bot.replies.map(({ content }) => content)
  assert.ok(answers.includes('This server already follows 25 streamers. Remove one first.'))
})

test('/live add keeps to the youtube limit of the bot', { skip }, async () => {
  process.env.YOUTUBE_MAX_CHANNELS = '1'
  bot.accounts.youtube.UCbbbbbbbbbbbbbbbbbbbbbb = 'Golang'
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
    bot.failures.twitch = () => json({}, 503)
    assert.equal(
      await add('ninja'),
      "I can't reach Twitch right now. I'll look for ninja there as soon as I can. Check `/live status` later."
    )
    assert.equal(await findChannel(), null)
    delete bot.failures.twitch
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
  bot.accounts.kick[22] = 'ninja'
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
  delete bot.accounts.twitch[11]
  bot.failures.youtube = () => json({ error: { errors: [{ reason: 'quotaExceeded' }] } }, 403)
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
  bot.failures.youtube = () => json({ error: { errors: [{ reason: 'quotaExceeded' }] } }, 403)
  bot.failures.twitch = () => json({}, 503)
  bot.failures.kick = () => json({}, 503)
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
  assert.ok(bot.sent.every(({ allowed_mentions }) => allowed_mentions.parse.length === 0))
  assert.ok(bot.sent.every(({ allowed_mentions }) => !allowed_mentions.roles))
  assert.equal(bot.sent[1].embeds[0].url, 'https://www.twitch.tv/ninja')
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
  bot.client.actions.InteractionCreate.handle({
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
  return bot.suggestions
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
  const data = bot.client.commands.get('live').data.toJSON()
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

test('/live add leaves a platform alone that just asked the bot to wait', { skip }, async () => {
  bot.failures.twitch = () => json({}, 429, { 'Retry-After': '600' })
  await add('ninja')
  bot.requests = []
  assert.match(await add('shroud'), /^I can't reach Twitch right now/)
  assert.deepEqual(bot.requests, [])
})
