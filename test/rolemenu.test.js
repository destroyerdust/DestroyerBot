const { after, before, beforeEach, test } = require('node:test')
const assert = require('node:assert/strict')

const uri = process.env.TEST_MONGO_URI
const skip = uri ? false : 'set TEST_MONGO_URI to a throwaway MongoDB to run this'

const noop = () => {}
let warnings
let errors
require.cache[require.resolve('../logger')] = {
  loaded: true,
  exports: {
    debug: noop,
    info: noop,
    warn: (context, message) => warnings.push(message),
    error: (context, message) => errors.push(`${message}: ${context.error}`),
  },
}
process.env.MONGO_CONNECTION_STRING = uri
// Test files run at the same time, so each one needs its own database
process.env.MONGO_DATABASE_NAME = 'destroyerbot_rolemenu_test'

const mongoose = require('mongoose')
const { connectToDatabase } = require('../utils/database')
const { runDueJobs } = require('../utils/scheduler')
const { catchUp, planRoleChange, renderMenu } = require('../utils/roleMenu')
const RoleMenu = require('../models/RoleMenu')
const ScheduledJob = require('../models/ScheduledJob')
const messages = require('./fixtures/roleMenuMessages.json')
const {
  ApplicationCommandOptionType: OptionType,
  Client,
  Collection,
  ComponentType,
  InteractionResponseType,
  Partials,
  PermissionFlagsBits: Flags,
  RESTJSONErrorCodes,
} = require('discord.js')
const rolemenu = require('../commands/admin/rolemenu')
const eventFiles = ['guildCreate', 'guildDelete', 'interactionCreate'].map((file) =>
  require(`../events/${file}`)
)

const BOT = '200'
const OWNER = '201'
const ADMIN = '202'
const USER = '300'
const CHAT = '500'
const GAMES = '501'
const LOCKED = '502'
const NO_EMBEDS = '503'
const EMOJI = '123456789012345678'
const DAY = 24 * 60 * 60 * 1000

const CANT_GIVE = "I can't give out that role. Move my role above it, or pick another."
const LIMIT = "You've reached the limit of 25."
const UNAVAILABLE = 'Role menus are unavailable right now. Try again later.'
const INACTIVE = 'This menu is no longer active.'
const NOT_IN_MENU = 'That role is no longer in this menu.'
const BAD_EMOJI = "I can't use that emoji. Pick a standard one or one from this server."
const FAILED = 'Something went wrong. Try again.'

before(async () => {
  if (!skip) await connectToDatabase()
})
after(async () => {
  if (!skip) await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})

let GUILD = '5000'
let client
let guild
let running
let calls
let posts
let memberRoles
let emojis
let replies
let acknowledgements
let refuse

const role = (id, position, extra = {}) => ({
  id,
  name: `role ${id}`,
  position,
  permissions: '0',
  managed: false,
  ...extra,
})
const memberData = (id) => ({
  user: { id, username: `user${id}`, bot: id === BOT },
  roles: memberRoles.get(id) ?? [],
  joined_at: '2026-01-01T00:00:00.000Z',
})
const deny = (flags) => [{ id: GUILD, type: 0, allow: '0', deny: String(flags) }]
const channel = (id, permission_overwrites = []) => ({
  id,
  type: 0,
  name: `channel${id}`,
  permission_overwrites,
})
const discordError = (code) => Object.assign(new Error(`Discord error ${code}`), { code })

let lastId = 9000
const nextId = () => String(++lastId)

// A small Discord: posts and member roles change only through the requests that the bot sends
function answerRequests() {
  const respond = (method, handler) => {
    client.rest[method] = async (route, { body } = {}) => {
      const isReply = route.startsWith('/webhooks') || route.startsWith('/interactions')
      const call = `${method} ${route}`
      if (!isReply) calls.push(call)
      const code = await refuse(call)
      if (code) throw discordError(code)
      return handler(route.split('/').slice(1), body)
    }
  }
  const saveReply = (body) => {
    replies.push(body)
    return { id: '8000', channel_id: CHAT, author: { id: BOT } }
  }
  const findPost = (id) => {
    if (!posts.has(id)) throw discordError(RESTJSONErrorCodes.UnknownMessage)
    return posts.get(id)
  }
  respond('get', ([, , kind, id]) => {
    if (kind === 'members') return memberData(id)
    if (!emojis.has(id)) throw discordError(RESTJSONErrorCodes.UnknownEmoji)
    return { id, name: 'car', roles: [], animated: false }
  })
  respond('put', ([, , , userId, , roleId]) => {
    memberRoles.set(userId, [...new Set([...(memberRoles.get(userId) ?? []), roleId])])
  })
  respond('delete', ([kind, , , id, , roleId]) => {
    if (kind === 'channels') {
      findPost(id)
      posts.delete(id)
    } else {
      memberRoles.set(
        id,
        memberRoles.get(id).filter((other) => other !== roleId)
      )
    }
  })
  respond('patch', ([kind, channelId, , id], body) => {
    if (kind === 'webhooks') return saveReply({ ...body, isEdit: true })
    Object.assign(findPost(id), body)
    return { id, channel_id: channelId, author: { id: BOT } }
  })
  respond('post', ([kind, channelId], body) => {
    if (kind === 'webhooks') return saveReply(body)
    if (kind === 'interactions') {
      acknowledgements.push(body.type)
      const isAnswer = body.type === InteractionResponseType.ChannelMessageWithSource
      return isAnswer ? saveReply(body.data) : undefined
    }
    const id = nextId()
    posts.set(id, { channelId, embeds: body.embeds, components: body.components })
    return { id, channel_id: channelId, author: { id: BOT } }
  })
}

beforeEach(async () => {
  GUILD = String(Number(GUILD) + 1)
  warnings = []
  errors = []
  running = []
  calls = []
  posts = new Map()
  memberRoles = new Map([
    [BOT, ['10']],
    [ADMIN, ['6']],
  ])
  emojis = new Set([EMOJI])
  replies = []
  acknowledgements = []
  refuse = () => null
  startBot()
  if (!skip) await Promise.all([RoleMenu.deleteMany(), ScheduledJob.deleteMany()])
})

function startBot() {
  client = new Client({ intents: [], partials: [Partials.GuildMember] })
  client.user = { id: BOT }
  client.commands = new Collection([['rolemenu', rolemenu]])
  guild = client.guilds._add({
    id: GUILD,
    name: 'Test server',
    owner_id: OWNER,
    member_count: 4,
    shardId: 0,
    channels: [
      channel(CHAT),
      channel(GAMES),
      channel(LOCKED, deny(Flags.SendMessages)),
      channel(NO_EMBEDS, deny(Flags.EmbedLinks)),
    ],
    emojis: [],
    roles: [
      role(GUILD, 0, {
        permissions: String(Flags.ViewChannel | Flags.SendMessages | Flags.EmbedLinks),
      }),
      role('1', 1),
      role('2', 2),
      role('3', 3),
      role('4', 4, { managed: true }),
      role('6', 6),
      role('7', 7),
      role('10', 10, { permissions: String(Flags.ManageRoles) }),
      role('11', 11),
    ],
    members: [BOT, OWNER, ADMIN, USER].map(memberData),
  })
  answerRequests()
  for (const event of eventFiles) {
    client.on(event.name, (...args) => running.push(event.execute(...args)))
  }
}

async function settled() {
  while (running.length > 0) await Promise.all(running.splice(0))
}
const interactionData = (userId) => ({
  id: nextId(),
  application_id: BOT,
  token: 'token',
  guild_id: GUILD,
  channel: { id: CHAT, type: 0 },
  member: { ...memberData(userId), permissions: '0' },
  entitlements: [],
  authorizing_integration_owners: {},
})

function startCommand(subcommand, values = {}, userId = ADMIN) {
  const { options } = rolemenu.data.toJSON().options.find(({ name }) => name === subcommand)
  const resolved = { roles: {}, channels: {} }
  const given = Object.entries(values).map(([name, value]) => {
    const { type } = options.find((option) => option.name === name)
    if (type === OptionType.Role) {
      const { name: roleName, rawPosition, managed } = guild.roles.cache.get(value)
      resolved.roles[value] = { id: value, name: roleName, position: rawPosition, managed }
    }
    if (type === OptionType.Channel) resolved.channels[value] = { id: value, type: 0 }
    return { name, type, value }
  })
  client.actions.InteractionCreate.handle({
    ...interactionData(userId),
    type: 2,
    data: {
      id: '1',
      name: 'rolemenu',
      type: 1,
      options: [{ name: subcommand, type: 1, options: given }],
      resolved,
    },
  })
}
async function command(...args) {
  startCommand(...args)
  await settled()
  return replies.at(-1)
}
const say = async (...args) => (await command(...args)).content

function startClick(customId, { userId = USER, values, messageId = '8000' } = {}) {
  client.actions.InteractionCreate.handle({
    ...interactionData(userId),
    type: 3,
    message: { id: messageId, channel_id: CHAT, author: { id: BOT } },
    data: {
      custom_id: customId,
      component_type: values ? ComponentType.StringSelect : ComponentType.Button,
      values,
    },
  })
}
/** Click, and return the private answers the member got */
async function click(...args) {
  replies = []
  startClick(...args)
  await settled()
  const answers = replies.filter(({ isEdit }) => !isEdit)
  assert.ok(
    answers.every(({ flags }) => flags === 64),
    'every answer is private'
  )
  return answers.map(({ content }) => content).join('|')
}

const createMenu = (menu = {}) =>
  RoleMenu.create({
    guildId: GUILD,
    title: 'Games',
    createdBy: ADMIN,
    ...menu,
    roles: (menu.roles ?? ['1', '2', '3']).map((roleId) => ({ roleId, label: `role ${roleId}` })),
  })
const load = (menu) => RoleMenu.findById(menu.id)
const roleIdsOf = async (menu) => (await load(menu)).roles.map(({ roleId }) => roleId)
const rolesOf = (userId = USER) => (memberRoles.get(userId) ?? []).toSorted()
const postOf = async (menu) => posts.get((await load(menu)).messageId)
const buttonIds = (post) =>
  post.components.flatMap(({ components }) => components.map(({ custom_id }) => custom_id))
async function whileMongoIsDown(run) {
  Object.defineProperty(mongoose.connection, 'readyState', { get: () => 0, configurable: true })
  try {
    return await run()
  } finally {
    delete mongoose.connection.readyState
  }
}
const changeElsewhere = (menu) =>
  RoleMenu.updateOne({ _id: menu.id }, { $set: { title: 'Web' }, $inc: { __v: 1 } })
async function posted(menu) {
  const created = await createMenu(menu)
  await command('post', { menu: created.id, channel: CHAT })
  return created
}

// Drawing and planning

for (const { name, menu, message } of messages) {
  test(`the post is the same as the web panel's: ${name}`, () => {
    assert.deepEqual(renderMenu(menu), message)
  })
}

test('25 roles fit in one message with either style', () => {
  const roles = Array.from({ length: 25 }, (_, i) => ({ roleId: String(i), label: `${i}` }))
  const buttons = renderMenu({ id: 'a', title: 'T', style: 'buttons', mode: 'several', roles })
  assert.deepEqual(
    buttons.components.map(({ components }) => components.length),
    [5, 5, 5, 5, 5]
  )
  const { components } = renderMenu({ id: 'a', title: 'T', style: 'dropdown', mode: 'one', roles })
  assert.equal(components[0].components[0].options.length, 25)
})

test('a click adds, removes or swaps roles', () => {
  const plan = (mode, pickedIds, heldIds) =>
    planRoleChange({ mode, menuRoleIds: ['1', '2', '3'], pickedIds, heldIds })
  assert.deepEqual(plan('several', ['1', '2'], ['2', '9']), { add: ['1'], remove: ['2'] })
  assert.deepEqual(plan('one', ['1'], ['9']), { add: ['1'], remove: [] })
  assert.deepEqual(plan('one', ['1'], ['2', '9']), { add: ['1'], remove: ['2'] })
  assert.deepEqual(plan('one', ['1'], ['1', '9']), { add: [], remove: ['1'] })
  // They got these before the menu was limited to one role
  assert.deepEqual(plan('one', ['1'], ['1', '2', '3']), { add: [], remove: ['1', '2', '3'] })
  // A dropdown from before the change can still send several
  assert.deepEqual(plan('one', ['1', '2'], []), { add: ['1'], remove: [] })
})

// The shared router

test('clicks go to the command named in the custom ID', async () => {
  const received = []
  client.commands.set('ticket', { handleComponent: async (_, args) => received.push(args) })
  assert.equal(await click('ticket:close:42'), '')
  assert.deepEqual(received, [['close', '42']])
})

test('forms are routed like clicks', async () => {
  const received = []
  client.commands.set('ticket', { handleComponent: async (_, args) => received.push(args) })
  client.actions.InteractionCreate.handle({
    ...interactionData(USER),
    type: 5,
    data: { custom_id: 'ticket:open', components: [] },
  })
  await settled()
  assert.deepEqual(received, [['open']])
})

test('an unknown prefix gets a private answer and is logged', async () => {
  client.commands.set('ping', {})
  for (const customId of ['nothing:1', 'ping:1', ':']) {
    assert.equal(await click(customId), FAILED)
  }
  assert.deepEqual(errors, Array(3).fill('Component error: No command handles this custom ID'))
})

test('a handler that throws gets a private answer, before and after acknowledging', async () => {
  client.commands.set('early', {
    handleComponent: async () => {
      throw new Error('early')
    },
  })
  client.commands.set('late', {
    handleComponent: async (interaction) => {
      await interaction.deferUpdate()
      throw new Error('late')
    },
  })
  assert.equal(await click('early:1'), FAILED)
  assert.equal(await click('late:1'), FAILED)
  assert.deepEqual(errors, ['Component error: early', 'Component error: late'])
})

test('a click that expired is logged and does not stop the bot', async () => {
  refuse = (call) => call.includes('/callback') && RESTJSONErrorCodes.UnknownInteraction
  assert.equal(await click('rolemenu:x:1'), '')
  assert.equal(errors.length, 1)
  assert.deepEqual(warnings, ['Could not answer a component'])
})

test('a button without a colon is left to the command that waits for it', async () => {
  assert.equal(await click('xp-reset-confirm'), '')
  assert.deepEqual([acknowledgements, errors], [[], []])
})

// Clicks

test('a button adds the role, and removes it on the next click', { skip }, async () => {
  const menu = await createMenu()
  memberRoles.set(USER, ['7'])
  assert.equal(await click(`rolemenu:${menu.id}:1`), 'Added <@&1>.')
  assert.deepEqual(rolesOf(), ['1', '7'])
  assert.equal(await click(`rolemenu:${menu.id}:1`), 'Removed <@&1>.')
  assert.deepEqual(rolesOf(), ['7'])
  assert.deepEqual(acknowledgements, Array(2).fill(InteractionResponseType.DeferredMessageUpdate))
})

test('answers never ping the role', { skip }, async () => {
  const menu = await createMenu()
  await click(`rolemenu:${menu.id}:1`)
  assert.deepEqual(replies[0].allowed_mentions.parse, [])
})

test('a dropdown toggles every picked role, and is drawn again', { skip }, async () => {
  const menu = await createMenu({ style: 'dropdown' })
  memberRoles.set(USER, ['2'])
  const answer = await click(`rolemenu:${menu.id}`, { values: ['1', '2', '3'] })
  assert.equal(answer, 'Added <@&1>, <@&3>. Removed <@&2>.')
  assert.deepEqual(rolesOf(), ['1', '3'])
  const [redrawn] = replies.filter(({ isEdit }) => isEdit)
  assert.deepEqual(redrawn.components, renderMenu(menu).components)
})

test('a refused dropdown choice is drawn again too', { skip }, async () => {
  const menu = await createMenu({ style: 'dropdown', requiredRoleId: '7', roles: ['1', '11'] })
  const pick = (id) => click(`rolemenu:${menu.id}`, { values: [id] })
  const redraws = () => replies.filter(({ isEdit }) => isEdit).length
  assert.match(await pick('1'), /^You need the/)
  assert.equal(redraws(), 1)
  memberRoles.set(USER, ['7'])
  assert.equal(await pick('11'), CANT_GIVE)
  assert.equal(redraws(), 1)
})

test('a dropdown choice that fails halfway is drawn again too', { skip }, async () => {
  const menu = await createMenu({ style: 'dropdown', mode: 'one' })
  memberRoles.set(USER, ['2'])
  refuse = (call) => call.startsWith('put') && 500
  assert.equal(await click(`rolemenu:${menu.id}`, { values: ['1'] }), FAILED)
  assert.equal(replies.filter(({ isEdit }) => isEdit).length, 1)
  assert.equal(errors.length, 1)
})

test('a dropdown choice does not put an older menu back on the post', { skip }, async () => {
  const menu = await createMenu({ style: 'dropdown' })
  refuse = async (call) => {
    if (call.startsWith('put')) await changeElsewhere(menu)
  }
  await click(`rolemenu:${menu.id}`, { values: ['1'] })
  const [redrawn] = replies.filter(({ isEdit }) => isEdit)
  assert.equal(redrawn.embeds[0].title, 'Web')
})

test('"one" mode swaps the role', { skip }, async () => {
  const menu = await createMenu({ mode: 'one' })
  memberRoles.set(USER, ['1', '7'])
  assert.equal(await click(`rolemenu:${menu.id}:2`), 'Added <@&2>. Removed <@&1>.')
  assert.deepEqual(rolesOf(), ['2', '7'])
})

test('"one" mode leaves one role after fast clicks on different roles', { skip }, async () => {
  const menu = await createMenu({ mode: 'one' })
  for (const id of ['1', '2', '3']) startClick(`rolemenu:${menu.id}:${id}`)
  await settled()
  assert.deepEqual(rolesOf(), ['3'])
})

test('"one" mode adds nothing if the old role stays', { skip }, async () => {
  const menu = await createMenu({ mode: 'one' })
  memberRoles.set(USER, ['1'])
  refuse = (call) => call.startsWith('delete') && RESTJSONErrorCodes.MissingPermissions
  assert.equal(await click(`rolemenu:${menu.id}:2`), CANT_GIVE)
  assert.deepEqual(rolesOf(), ['1'])

  refuse = () => null
  guild.roles.cache.get('1').rawPosition = 20 // Someone moved it above the bot
  assert.equal(await click(`rolemenu:${menu.id}:2`), CANT_GIVE)
  assert.deepEqual(rolesOf(), ['1'])
})

test('the required role is checked with Discord on every click', { skip }, async () => {
  const menu = await createMenu({ requiredRoleId: '7' })
  assert.equal(await click(`rolemenu:${menu.id}:1`), 'You need the <@&7> role to use this menu.')
  assert.deepEqual(rolesOf(), [])
  memberRoles.set(USER, ['7'])
  assert.equal(await click(`rolemenu:${menu.id}:1`), 'Added <@&1>.')
  memberRoles.set(USER, [])
  assert.equal(await click(`rolemenu:${menu.id}:1`), 'You need the <@&7> role to use this menu.')
})

test('a deleted required role keeps the menu blocked', { skip }, async () => {
  const menu = await createMenu({ requiredRoleId: '999' })
  assert.match(await click(`rolemenu:${menu.id}:1`), /^You need the/)
  assert.equal(await say('edit', { menu: menu.id, 'clear-required-role': true }), 'Saved Games.')
  assert.equal(await click(`rolemenu:${menu.id}:1`), 'Added <@&1>.')
})

test('an old post cannot give out a role that was removed from the menu', { skip }, async () => {
  const menu = await posted()
  await command('remove-role', { menu: menu.id, role: '1' })
  assert.equal(await click(`rolemenu:${menu.id}:1`), NOT_IN_MENU)
  assert.deepEqual(rolesOf(), [])
  const [redrawn] = replies.filter(({ isEdit }) => isEdit)
  assert.deepEqual(buttonIds(redrawn), [`rolemenu:${menu.id}:2`, `rolemenu:${menu.id}:3`])
})

test('a deleted role is dropped from the menu', { skip }, async () => {
  const menu = await createMenu()
  guild.roles.cache.delete('1')
  assert.equal(await click(`rolemenu:${menu.id}:1`), 'That role no longer exists.')
  assert.deepEqual(await roleIdsOf(menu), ['2', '3'])
})

test('a click on a role the bot cannot give out changes nothing', { skip }, async () => {
  const menu = await createMenu({ roles: ['4', '11', GUILD] })
  for (const id of ['4', '11', GUILD]) {
    assert.equal(await click(`rolemenu:${menu.id}:${id}`), CANT_GIVE)
  }
  assert.deepEqual(rolesOf(), [])
})

test('a click on a deleted, foreign or made-up menu is inactive', { skip }, async () => {
  const foreign = await createMenu({ guildId: '1' })
  for (const id of ['65f0000000000000000000a1', 'x', '', foreign.id]) {
    assert.equal(await click(`rolemenu:${id}:1`), INACTIVE)
  }
  assert.deepEqual(rolesOf(), [])
})

test('clicks work after a restart', { skip }, async () => {
  const menu = await posted()
  startBot()
  assert.equal(await click(`rolemenu:${menu.id}:1`), 'Added <@&1>.')
})

test('clicks and commands say when MongoDB is down', async () => {
  await whileMongoIsDown(async () => {
    assert.equal(await click('rolemenu:65f0000000000000000000a1:1'), UNAVAILABLE)
    assert.equal(await say('list'), UNAVAILABLE)
  })
})

test('clicks and commands say when MongoDB fails halfway', { skip }, async (t) => {
  const menu = await createMenu()
  t.mock.method(RoleMenu, 'findOne', async () => {
    throw new Error('connection lost')
  })
  assert.equal(await click(`rolemenu:${menu.id}:1`), UNAVAILABLE)
  assert.equal(await say('edit', { menu: menu.id, title: 'New' }), UNAVAILABLE)
})

// The command

test('an admin can create, fill, post, edit, move and delete a menu', { skip }, async () => {
  assert.equal(
    await say('create', { title: ' Games ', description: 'Pick some', mode: 'one' }),
    'Created Games. Add roles with `/rolemenu add-role`.'
  )
  const menu = await RoleMenu.findOne({ guildId: GUILD })
  assert.deepEqual(
    [menu.title, menu.description, menu.style, menu.mode, menu.requiredRoleId, menu.createdBy],
    ['Games', 'Pick some', 'buttons', 'one', null, ADMIN]
  )

  const target = { menu: menu.id }
  assert.equal(await say('add-role', { ...target, role: '1' }), 'Added <@&1> to Games.')
  assert.equal(
    await say('add-role', { ...target, role: '2', label: 'Two', emoji: '🎮' }),
    'Added <@&2> to Games.'
  )
  assert.equal(await say('post', { ...target, channel: CHAT }), `Posted Games in <#${CHAT}>.`)
  const { messageId } = await load(menu)
  assert.deepEqual(
    posts.get(messageId).components[0].components.map(({ label, emoji }) => [label, emoji?.name]),
    [
      ['role 1', undefined],
      ['Two', '🎮'],
    ]
  )

  assert.equal(await say('edit', { ...target, title: 'New', style: 'dropdown' }), 'Saved New.')
  assert.equal(posts.get(messageId).embeds[0].title, 'New')
  assert.equal(posts.get(messageId).components[0].components[0].type, 3)

  assert.equal(await say('post', { ...target, channel: GAMES }), `Moved New to <#${GAMES}>.`)
  assert.deepEqual(
    [...posts.values()].map(({ channelId }) => channelId),
    [GAMES]
  )

  await answerDelete(menu, 'rolemenu-delete-confirm')
  assert.equal(replies.at(-1).content, 'Deleted New.')
  assert.deepEqual(replies.at(-1).components, [])
  assert.equal(await load(menu), null)
  assert.equal(posts.size, 0)
  assert.equal(await click(`rolemenu:${menu.id}:1`), INACTIVE)
})

async function answerDelete(menu, customId, whileOpen = noop) {
  replies = []
  startCommand('delete', { menu: menu.id })
  while (replies.length === 0) await new Promise(setImmediate)
  await new Promise(setImmediate)
  assert.match(replies[0].content, /can't be undone/)
  await whileOpen()
  startClick(customId, { userId: ADMIN })
  await settled()
}

test('the delete question tells menus with the same title apart', { skip }, async () => {
  const menu = await posted()
  const draft = await createMenu({ roles: ['1'] })
  await answerDelete(menu, 'rolemenu-delete-cancel')
  assert.match(
    replies[0].content,
    new RegExp(`^This deletes Games \\(3 roles, posted in <#${CHAT}>\\)`)
  )
  await answerDelete(draft, 'rolemenu-delete-cancel')
  assert.match(replies[0].content, /^This deletes Games \(1 role, not posted\)/)
})

test('cancelling a delete keeps the menu', { skip }, async () => {
  const menu = await posted()
  await answerDelete(menu, 'rolemenu-delete-cancel')
  assert.equal(replies.at(-1).content, 'Cancelled. The menu was not deleted.')
  assert.ok(await postOf(menu))
  assert.deepEqual(errors, [])
})

test('deleting removes the post that was moved while the question was open', { skip }, async () => {
  const menu = await posted()
  await answerDelete(menu, 'rolemenu-delete-confirm', async () => {
    const id = nextId()
    posts = new Map([[id, {}]])
    await RoleMenu.updateOne({ _id: menu.id }, { channelId: GAMES, messageId: id })
  })
  assert.equal(posts.size, 0)
})

test('only roles below the bot and the admin can be added', { skip }, async () => {
  const menu = await createMenu({ roles: [] })
  const add = (id, userId) => say('add-role', { menu: menu.id, role: id }, userId)
  const TOO_HIGH = 'You can only pick roles below your own highest role.'
  for (const id of ['4', '10', '11', GUILD]) assert.equal(await add(id, OWNER), CANT_GIVE)
  assert.equal(await add('6'), TOO_HIGH)
  assert.equal(await add('7'), TOO_HIGH)
  assert.deepEqual(await roleIdsOf(menu), [])
  assert.equal(await add('7', OWNER), 'Added <@&7> to Games.')
})

test('an admin cannot open a menu that has a role above their own', { skip }, async () => {
  const TOO_HIGH =
    "This menu has a role that isn't below your own highest role, so you can't change who can use it."
  const menu = await createMenu({ roles: ['1', '7'], requiredRoleId: '11' })
  const target = { menu: menu.id }
  for (const [subcommand, values] of [
    ['edit', { 'clear-required-role': true }],
    ['edit', { 'required-role': '6', title: 'Mine' }],
    ['post', { channel: CHAT }],
  ]) {
    assert.equal(await say(subcommand, { ...target, ...values }), TOO_HIGH)
  }
  const { title, requiredRoleId } = await load(menu)
  assert.deepEqual([title, requiredRoleId, posts.size], ['Games', '11', 0])

  assert.equal(await say('edit', { ...target, title: 'New', 'required-role': '11' }), 'Saved New.')
  assert.equal(await say('post', { ...target, channel: CHAT }, OWNER), `Posted New in <#${CHAT}>.`)
  await say('remove-role', { ...target, role: '7' })
  assert.equal(await say('edit', { ...target, 'clear-required-role': true }), 'Saved New.')
})

test('nothing is dropped while the server is unavailable', { skip }, async () => {
  const menu = await createMenu()
  guild.available = false
  guild.roles.cache.clear()
  assert.equal(await click(`rolemenu:${menu.id}:1`), UNAVAILABLE)
  assert.equal(await say('edit', { menu: menu.id, title: 'New' }), UNAVAILABLE)
  assert.deepEqual(await roleIdsOf(menu), ['1', '2', '3'])
})

test('emoji are checked with Discord, not with the cache', { skip }, async () => {
  const menu = await createMenu({ roles: [] })
  const add = () => say('add-role', { menu: menu.id, role: '1', emoji: `<:car:${EMOJI}>` })
  emojis.clear()
  assert.equal(await add(), BAD_EMOJI)
  emojis.add(EMOJI) // Uploaded after the bot started
  assert.match(await add(), /^Added/)
  emojis.clear()
  assert.equal(await add(), BAD_EMOJI)
})

test('adding a role again changes its label or emoji', { skip }, async () => {
  const menu = await posted()
  const add = (values) => say('add-role', { menu: menu.id, role: '1', ...values })
  assert.equal(await add(), '<@&1> is already in this menu.')
  assert.equal(await add({ label: 'First' }), 'Updated <@&1> in Games.')
  assert.equal(await add({ emoji: `<:car:${EMOJI}>` }), 'Updated <@&1> in Games.')
  assert.deepEqual(await roleIdsOf(menu), ['1', '2', '3'])
  const [first] = (await postOf(menu)).components[0].components
  assert.deepEqual([first.label, first.emoji.id], ['First', EMOJI])
})

test('only standard emoji and emoji of this server are accepted', { skip }, async () => {
  const menu = await createMenu({ roles: [] })
  const add = (emoji) => say('add-role', { menu: menu.id, role: '1', emoji })
  for (const emoji of ['x', ':car:', '🎮🎮', '1', '<:other:999999999999999999>']) {
    assert.equal(await add(emoji), BAD_EMOJI, emoji)
  }
  assert.deepEqual(await roleIdsOf(menu), [])
  for (const emoji of ['🎮', '❤️', '❤', '👨‍👩‍👧', '🇩🇪', '1️⃣']) {
    assert.match(await add(emoji), /^(Added|Updated)/, emoji)
  }
})

test('a menu holds 25 roles and a server 25 menus', { skip }, async () => {
  for (let i = 100; i < 125; i++) guild.roles._add(role(String(i), 1))
  const ids = Array.from({ length: 25 }, (_, i) => String(100 + i))
  const menu = await createMenu({ roles: ids.slice(1) })
  assert.match(await say('add-role', { menu: menu.id, role: '100' }), /^Added/)
  assert.equal(await say('add-role', { menu: menu.id, role: '1' }), LIMIT)
  assert.equal((await roleIdsOf(menu)).length, 25)

  await Promise.all(Array.from({ length: 23 }, () => createMenu()))
  await createMenu({ guildId: '1' })
  assert.match(await say('create', { title: 'Last' }), /^Created/)
  assert.equal(await say('create', { title: 'Too many' }), LIMIT)
  assert.equal(await RoleMenu.countDocuments({ guildId: GUILD }), 25)
})

test('a role that was deleted in Discord does not take up room', { skip }, async () => {
  const menu = await createMenu({
    roles: ['1', ...Array.from({ length: 24 }, (_, i) => String(800 + i))],
  })
  assert.match(await say('add-role', { menu: menu.id, role: '2' }), /^Added/)
  assert.deepEqual(await roleIdsOf(menu), ['1', '2'])
})

test('a menu is only posted when that can work', { skip }, async () => {
  const empty = await createMenu({ roles: [] })
  assert.equal(
    await say('post', { menu: empty.id, channel: CHAT }),
    'Add at least one role before posting this menu.'
  )
  const menu = await createMenu()
  for (const id of [LOCKED, NO_EMBEDS]) {
    assert.equal(
      await say('post', { menu: menu.id, channel: id }),
      `I can't post in <#${id}>. Check my permissions there.`
    )
  }
  refuse = (call) => call.startsWith('post /channels') && RESTJSONErrorCodes.MissingAccess
  assert.match(await say('post', { menu: menu.id, channel: CHAT }), /^I can't post in/)
  refuse = (call) =>
    call.startsWith('post /channels') && RESTJSONErrorCodes.InvalidFormBodyOrContentType
  assert.equal(await say('post', { menu: menu.id, channel: CHAT }), BAD_EMOJI)
  assert.equal((await load(menu)).messageId, null)
})

test('a menu is not posted while the bot has no Manage Roles', { skip }, async () => {
  const menu = await createMenu()
  guild.roles.cache.get('10').permissions = guild.roles.cache.get('1').permissions
  assert.equal(
    await say('post', { menu: menu.id, channel: CHAT }),
    "I can't give out any roles, because I don't have Manage Roles."
  )
  assert.equal(posts.size, 0)
})

test('a failed move keeps the old post', { skip }, async () => {
  const menu = await posted()
  const { messageId } = await load(menu)
  refuse = (call) => call.startsWith('post /channels') && RESTJSONErrorCodes.MissingAccess
  await command('post', { menu: menu.id, channel: GAMES })
  assert.deepEqual([...posts.keys()], [messageId])
  assert.equal((await load(menu)).messageId, messageId)
})

test('a new post is taken back if the menu changed meanwhile', { skip }, async () => {
  const menu = await posted()
  const { messageId } = await load(menu)
  refuse = async (call) => {
    if (call.startsWith('post /channels')) await changeElsewhere(menu)
  }
  await command('post', { menu: menu.id, channel: GAMES })
  assert.equal(replies.at(-1).content, 'Someone else just changed this menu. Try again.')
  assert.deepEqual([...posts.keys()], [messageId])
})

test('a post that was deleted by hand can be posted again', { skip }, async () => {
  const menu = await posted()
  posts.clear()
  assert.equal(
    await say('edit', { menu: menu.id, title: 'New' }),
    'Saved New. Its post was deleted, so post the menu again.'
  )
  const { title, channelId, messageId } = await load(menu)
  assert.deepEqual([title, channelId, messageId], ['New', null, null])
  assert.equal(await say('post', { menu: menu.id, channel: CHAT }), `Posted New in <#${CHAT}>.`)
  assert.equal(posts.size, 1)
})

test('a menu whose channel was deleted counts as not posted', { skip }, async () => {
  const menu = await posted()
  guild.channels.cache.delete(CHAT)
  assert.match(await say('edit', { menu: menu.id, mode: 'one' }), /post the menu again\.$/)
  assert.equal((await load(menu)).messageId, null)
})

test('an edit is kept when the post cannot be changed', { skip }, async () => {
  const menu = await posted()
  refuse = (call) => call.startsWith('patch /channels') && RESTJSONErrorCodes.MissingAccess
  assert.equal(
    await say('edit', { menu: menu.id, title: 'New' }),
    `Saved New. The post didn't change: I can't post in <#${CHAT}>. Check my permissions there.`
  )
  const { title, channelId } = await load(menu)
  assert.deepEqual([title, channelId], ['New', CHAT])
})

test('an edit is reported as saved when Discord fails', { skip }, async () => {
  const menu = await posted()
  refuse = (call) => call.startsWith('patch /channels') && 500
  assert.equal(
    await say('edit', { menu: menu.id, title: 'New' }),
    "Saved New. The post didn't change: Something went wrong. Edit the menu again later."
  )
  assert.equal(errors.length, 1)
  refuse = () => null
  assert.equal(await say('edit', { menu: menu.id, title: 'New' }), 'Saved New.')
  assert.equal((await postOf(menu)).embeds[0].title, 'New')
})

test('edit changes only the given options', { skip }, async () => {
  const menu = await createMenu({ description: 'Text', requiredRoleId: '7' })
  const edit = (values) => say('edit', { menu: menu.id, ...values })
  assert.equal(await edit(), 'Give at least one option to change.')
  assert.equal(await edit({ title: '  ' }), "The title can't be empty.")
  assert.equal(await edit({ 'required-role': GUILD }), "The required role can't be @everyone.")
  assert.equal(
    await edit({ 'required-role': '1', 'clear-required-role': true }),
    'Pick a required role or clear it, not both.'
  )
  await edit({ mode: 'one' })
  const { title, description, mode, requiredRoleId } = await load(menu)
  assert.deepEqual([title, description, mode, requiredRoleId], ['Games', 'Text', 'one', '7'])
})

test('a change made elsewhere at the same moment is not overwritten', { skip }, async (t) => {
  const menu = await createMenu()
  const findOne = RoleMenu.findOne
  t.mock.method(RoleMenu, 'findOne', async (...args) => {
    const found = await findOne.apply(RoleMenu, args)
    await changeElsewhere(menu)
    return found
  })
  assert.equal(
    await say('remove-role', { menu: menu.id, role: '1' }),
    'Someone else just changed this menu. Try again.'
  )
  const { title, roles } = await load(menu)
  assert.deepEqual([title, roles.length], ['Web', 3])
})

test('menus are found by title too, but never in another server', { skip }, async () => {
  const foreign = await createMenu({ guildId: '1', title: 'Foreign' })
  await createMenu()
  assert.equal(await say('remove-role', { menu: 'Games', role: '7' }), "<@&7> isn't in this menu.")
  for (const value of [foreign.id, 'Foreign', 'nope']) {
    assert.equal(
      await say('edit', { menu: value, title: 'Mine' }),
      "That menu doesn't exist. Pick one from the list."
    )
  }
})

test('list links every post, also with 25 long titles', { skip }, async () => {
  assert.equal(await say('list'), 'This server has no role menus.')
  const menu = await posted()
  const { messageId } = await load(menu)
  await createMenu({ title: 'Draft', roles: ['1'] })
  const { embeds } = await command('list')
  assert.equal(
    embeds[0].description,
    '**Draft** (1 role): not posted\n' +
      `**Games** (3 roles): [open post](https://discord.com/channels/${GUILD}/${CHAT}/${messageId})`
  )

  const id = '1'.repeat(20)
  await RoleMenu.deleteMany()
  for (let i = 0; i < 25; i++) {
    await createMenu({ title: 'x'.repeat(100), channelId: id, messageId: id, roles: ['1', '2'] })
  }
  const long = (await command('list')).embeds
  assert.equal(long.map(({ description }) => description.split('\n').length).join(), '13,12')
  assert.ok(long.every(({ description }) => description.length <= 4096))
  assert.ok(
    long.reduce((sum, embed) => sum + embed.title.length + embed.description.length, 0) <= 6000
  )
})

test('autocomplete lists the menus of this server by title', { skip }, async () => {
  const menu = await createMenu()
  await createMenu({ title: 'Pings' })
  await createMenu({ guildId: '1', title: 'Games elsewhere' })
  const suggest = async (typed) => {
    let choices
    await rolemenu.autocomplete({
      guildId: GUILD,
      options: { getFocused: () => typed },
      respond: async (value) => (choices = value),
    })
    return choices
  }
  assert.deepEqual(await suggest('gAm'), [{ name: 'Games', value: menu.id }])
  assert.deepEqual(
    (await suggest('')).map(({ name }) => name),
    ['Games', 'Pings']
  )
  assert.deepEqual(await whileMongoIsDown(() => suggest('')), [])
})

// Cleanup

const leave = async () => {
  client.guilds.cache.delete(GUILD)
  client.emit('guildDelete', guild)
  await settled()
}
const jobs = () => ScheduledJob.find({ guildId: GUILD, type: 'rolemenu-cleanup' })
const makeJobDue = () => ScheduledJob.updateMany({ guildId: GUILD }, { runAt: new Date(0) })

test('menus are deleted 30 days after the bot left', { skip }, async () => {
  await createMenu()
  const other = await createMenu({ guildId: '1' })
  await leave()
  const [job] = await jobs()
  assert.ok(Math.abs(job.runAt - Date.now() - 30 * DAY) < DAY)
  await runDueJobs(client)
  assert.equal(await RoleMenu.countDocuments({ guildId: GUILD }), 1)
  await makeJobDue()
  await runDueJobs(client)
  assert.equal(await RoleMenu.countDocuments({ guildId: GUILD }), 0)
  assert.ok(await load(other))
})

test('menus are kept if the bot returns, even while it was offline', { skip }, async () => {
  await createMenu()
  await leave()
  client.guilds.cache.set(GUILD, guild)
  client.emit('guildCreate', guild)
  await settled()
  assert.equal((await jobs()).length, 0)

  await leave()
  client.guilds.cache.set(GUILD, guild)
  await catchUp(client)
  assert.equal((await jobs()).length, 0)

  await leave()
  client.guilds.cache.set(GUILD, guild)
  await makeJobDue()
  await runDueJobs(client)
  assert.equal(await RoleMenu.countDocuments({ guildId: GUILD }), 1)
})

test('leaving while offline is noticed once', { skip }, async () => {
  await createMenu()
  client.guilds.cache.delete(GUILD)
  await catchUp(client)
  const [first] = await jobs()
  await catchUp(client)
  assert.deepEqual(
    (await jobs()).map(({ id }) => id),
    [first.id]
  )
})
