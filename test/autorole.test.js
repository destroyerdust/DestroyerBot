const { beforeEach, test } = require('node:test')
const assert = require('node:assert/strict')

const stub = (path, exports) => {
  require.cache[require.resolve(path)] = { loaded: true, exports }
}
const noop = () => {}
let warnings
stub('../logger', {
  debug: noop,
  info: noop,
  error: (context, message) => assert.fail(`${message}: ${context.error}`),
  warn: (context, message) => warnings.push(message),
})

let connected
stub('../utils/database', { getConnectionStatus: () => connected, connectToDatabase: noop })

let settings
stub('../utils/guildSettings', {
  getWelcomeAsync: async () => ({ enabled: false }),
  getAutoroleAsync: async () => settings,
  updateAutoroleAsync: async (guildId, changes) => {
    settings = { ...settings, ...changes }
  },
})

let jobs
let runJob
const matches = (job, filter) =>
  Object.entries(filter).every(([key, value]) =>
    key === 'data.userId' ? job.data.userId === value : job[key] === value
  )
stub('../utils/scheduler', {
  registerJobHandler: (type, handler) => {
    runJob = handler
  },
  scheduleJob: async (job) => jobs.push(job),
  findJobs: async (filter) => jobs.filter((job) => matches(job, filter)),
  cancelJobs: async (filter) => {
    const before = jobs.length
    jobs = jobs.filter((job) => !matches(job, filter))
    return before - jobs.length
  },
})

stub('../utils/leveling', {
  handleJoin: noop,
  handleUpdate: noop,
  handleLeave: noop,
  handleGuildRemoved: noop,
})
stub('../utils/roleMenu', { handleGuildRemoved: noop })
stub('../utils/birthday', { handleJoinOrLeave: noop, handleGuildRemoved: noop })
stub('../utils/giveaway', { handleGuildRemoved: noop })
stub('../utils/live', { handleGuildRemoved: noop })
stub('../utils/ticket', { handleLeave: noop, handleGuildRemoved: noop })

let saved
stub('../models/GuildSettings', { find: async () => [] })
stub('../models/SavedMemberRoles', {
  findOne: async ({ userId }) =>
    saved.has(userId)
      ? { roleIds: saved.get(userId), deleteOne: async () => saved.delete(userId) }
      : null,
  updateOne: async ({ userId }, { $set, $addToSet }) =>
    saved.set(
      userId,
      $set.roleIds ?? [...new Set([...(saved.get(userId) ?? []), ...$addToSet.roleIds.$each])]
    ),
  deleteMany: async () => saved.clear(),
})

const { Client, Partials, PermissionFlagsBits: Flags } = require('discord.js')
const autorole = require('../commands/admin/autorole')
const { checkWaitingMembers } = require('../utils/autorole')
const eventFiles = [
  'guildMemberAdd',
  'guildMemberAddAutorole',
  'guildMemberUpdate',
  'guildMemberRemove',
  'guildDelete',
].map((file) => require(`../events/${file}`))

const GUILD = '100'
const BOT = '200'
const OWNER = '201'
const ADMIN = '202'
const USER = '300'
const role = (id, position, extra = {}) => ({
  id,
  name: `role ${id}`,
  position,
  permissions: '0',
  managed: false,
  ...extra,
})
const memberData = (id, roles = [], extra = {}) => ({
  user: { id, username: `user${id}`, bot: extra.bot ?? false },
  roles,
  joined_at: new Date().toISOString(),
  pending: false,
  ...extra,
})

let client
let guild
let requests

beforeEach(() => {
  warnings = []
  jobs = []
  saved = new Map()
  connected = true
  settings = {
    enabled: true,
    roleIds: ['1', '2'],
    botRoleIds: [],
    delayMinutes: 0,
    restoreEnabled: false,
  }
  client = new Client({ intents: [], partials: [Partials.GuildMember] })
  client.user = { id: BOT }
  requests = []
  client.rest.put = async (route) => requests.push(route)
  guild = client.guilds._add({
    id: GUILD,
    name: 'Test server',
    owner_id: OWNER,
    member_count: 3,
    channels: [],
    roles: [
      role(GUILD, 0),
      role('1', 1),
      role('2', 2),
      role('3', 3),
      role('4', 4, { managed: true }),
      role('5', 5, { permissions: String(Flags.BanMembers) }),
      role('6', 6),
      role('10', 10, { permissions: String(Flags.ManageRoles) }),
      role('11', 11),
    ],
    members: [memberData(BOT, ['10'], { bot: true }), memberData(OWNER), memberData(ADMIN, ['6'])],
  })
  guild.members.fetch = async () => guild.members.cache
  for (const event of eventFiles) client.on(event.name, event.execute)
})

const emit = (name, ...args) => Promise.all(client.listeners(name).map((run) => run(...args)))
async function join(extra, id = USER) {
  const member = guild.members._add(memberData(id, [], extra))
  await emit('guildMemberAdd', member)
  return member
}
async function acceptRules() {
  const member = guild.members.cache.get(USER)
  const old = member._clone()
  member.pending = false
  await emit('guildMemberUpdate', old, member)
}
const leave = async (id = USER) => {
  const member = guild.members.cache.get(id)
  guild.members.cache.delete(id)
  await emit('guildMemberRemove', member)
}
const discordHas = (member) => {
  guild.members.fetch = async () => {
    if (!member) throw Object.assign(new Error('Unknown Member'), { code: 10007 })
    return guild.members._add(member)
  }
}
const runWaitingJob = async (member = memberData(USER)) => {
  discordHas(member)
  await runJob(jobs.shift(), client)
}
const given = () => requests.map((route) => route.split('/').at(-1))

test('a new member gets every role, with welcome messages off', async () => {
  await join()
  const member = `/guilds/${GUILD}/members/${USER}`
  assert.deepEqual(requests, [`${member}/roles/1`, `${member}/roles/2`])
})

test('roles the member already has are not sent again', async () => {
  await join({ roles: ['1', '3'] })
  assert.deepEqual(given(), ['2'])
})

test('nothing happens while autorole is off', async () => {
  settings.enabled = false
  await join()
  await join({ pending: true }, '301')
  assert.deepEqual([requests, jobs], [[], []])
})

test('a member in rules screening gets roles only after accepting', async () => {
  await join({ pending: true })
  assert.deepEqual(given(), [])
  await acceptRules()
  assert.deepEqual(given(), ['1', '2'])
})

test('accepting the rules is noticed for a member the bot has not seen since a restart', async () => {
  await join({ pending: true })
  guild.members.cache.delete(USER)
  const done = new Promise((resolve) => client.once('guildMemberUpdate', resolve))
  client.actions.GuildMemberUpdate.handle({ guild_id: GUILD, ...memberData(USER) }, { status: 0 })
  await done
  await new Promise(setImmediate)
  assert.deepEqual(given(), ['1', '2'])
})

test('rules accepted while the bot was offline are noticed at startup', async () => {
  await join({ pending: true })
  discordHas(memberData(USER, [], { pending: true }))
  await checkWaitingMembers(client)
  assert.deepEqual([given(), jobs.length], [[], 1])
  discordHas(memberData(USER))
  await checkWaitingMembers(client)
  assert.deepEqual([given(), jobs.length], [['1', '2'], 0])
})

test('a member who left during screening while the bot was offline is forgotten', async () => {
  await join({ pending: true })
  discordHas(null)
  await checkWaitingMembers(client)
  assert.deepEqual([given(), jobs], [[], []])
})

test('an update of an older member the bot has not seen changes nothing', async () => {
  client.actions.GuildMemberUpdate.handle({ guild_id: GUILD, ...memberData(USER) }, { status: 0 })
  await new Promise(setImmediate)
  assert.deepEqual(given(), [])
})

test('the delay starts after the rules are accepted', async () => {
  settings.delayMinutes = 10
  await join({ pending: true })
  assert.equal(jobs[0].runAt, undefined)
  const before = Date.now()
  await acceptRules()
  assert.deepEqual(given(), [])
  assert.equal(jobs.length, 1)
  assert.ok(Math.abs(jobs[0].runAt - before - 10 * 60 * 1000) < 5000)
  await runWaitingJob()
  assert.deepEqual(given(), ['1', '2'])
})

test('a delayed job uses the current settings, and does nothing once autorole is off', async () => {
  settings.delayMinutes = 10
  await join()
  await join({}, '301')
  settings = { ...settings, roleIds: ['3'] }
  await runWaitingJob()
  settings = { ...settings, enabled: false }
  await runWaitingJob()
  assert.deepEqual(given(), ['3'])
})

test('a delayed job waits if the member returned and has not accepted the rules', async () => {
  settings.delayMinutes = 10
  await join()
  await runWaitingJob(memberData(USER, [], { pending: true }))
  assert.deepEqual(given(), [])
  await acceptRules()
  assert.deepEqual([given(), jobs.length], [[], 1])
  await runWaitingJob()
  assert.deepEqual(given(), ['1', '2'])
})

test('leaving cancels the job, and a job for a missing member ends quietly', async () => {
  settings.delayMinutes = 10
  await join()
  await leave()
  assert.deepEqual(jobs, [])
  await join()
  await runWaitingJob(null)
  assert.deepEqual(given(), [])
})

test('joining again replaces the job from the last time', async () => {
  settings.delayMinutes = 10
  await join()
  await join()
  assert.equal(jobs.length, 1)
})

test('bots get only the bot roles, without screening or delay', async () => {
  settings.delayMinutes = 10
  await join({ bot: true, pending: true })
  assert.deepEqual([requests, jobs], [[], []])
  settings.botRoleIds = ['3']
  await join({ bot: true, pending: true }, '301')
  assert.deepEqual(given(), ['3'])
})

test('roles that cannot be given are skipped with a warning', async () => {
  settings.roleIds = ['1', '4', '11', '999']
  await join()
  assert.deepEqual(given(), ['1'])
  assert.equal(warnings.length, 3)
})

test('without Manage Roles nothing is sent and a warning is logged', async () => {
  guild.roles.cache.get('10').permissions = guild.roles.cache.get('1').permissions
  await join()
  assert.deepEqual(given(), [])
  assert.equal(warnings.length, 1)
})

test('while MongoDB is down, roles are given only if there is no delay', async () => {
  connected = false
  await join()
  await join({ pending: true }, USER)
  await acceptRules()
  assert.deepEqual(given(), ['1', '2', '1', '2'])
  settings.delayMinutes = 10
  await join({}, '301')
  assert.equal(requests.length, 4)
  assert.match(warnings.at(-1), /MongoDB/)
})

test('old roles come back once, without admin or moderation roles', async () => {
  settings.restoreEnabled = true
  guild.members._add(memberData(USER, ['3', '4', '5', '6']))
  await leave()
  guild.roles.cache.get('6').permissions = guild.roles.cache.get('5').permissions
  await join()
  assert.deepEqual(given(), ['1', '2', '3'])
  assert.equal(saved.size, 0)
})

test('old roles are not saved or restored while restoring is off', async () => {
  guild.members._add(memberData(USER, ['3']))
  await leave()
  assert.equal(saved.size, 0)
  saved.set(USER, ['3'])
  await join()
  assert.deepEqual(given(), ['1', '2'])
})

test('leaving during the delay keeps the old roles that were not restored yet', async () => {
  settings = { ...settings, restoreEnabled: true, delayMinutes: 10 }
  saved.set(USER, ['3'])
  await join()
  await leave()
  assert.deepEqual(saved.get(USER), ['3'])
})

test('leaving the server deletes its jobs and saved roles', async () => {
  settings.delayMinutes = 10
  await join()
  saved.set(USER, ['3'])
  await emit('guildDelete', guild)
  assert.deepEqual([jobs, saved.size], [[], 0])
})

async function command(subcommand, values = {}, userId = ADMIN) {
  let answer
  await autorole.execute({
    guild,
    member: guild.members.cache.get(userId),
    user: { id: userId },
    options: {
      getSubcommand: () => subcommand,
      getRole: () => guild.roles.cache.get(values.role),
      getString: () => values.for ?? null,
      getBoolean: () => values.enabled,
      getInteger: () => values.minutes,
    },
    reply: async (payload) => {
      assert.equal(payload.flags, 64, 'admin replies are private')
      answer = payload.content ?? payload.embeds[0].toJSON()
    },
  })
  return answer
}

test('/autorole add and remove change the member and bot roles', async () => {
  await command('add', { role: '3' })
  await command('add', { role: '3', for: 'bots' })
  assert.deepEqual([settings.roleIds, settings.botRoleIds], [['1', '2', '3'], ['3']])
  await command('remove', { role: '1' })
  await command('remove', { role: '3', for: 'bots' })
  assert.deepEqual([settings.roleIds, settings.botRoleIds], [['2', '3'], []])
})

test('/autorole add refuses roles the bot cannot give', async () => {
  for (const id of ['11', '10', '4', GUILD]) {
    assert.equal(
      await command('add', { role: id }, OWNER),
      "I can't give out that role. Move my role above it, or pick another."
    )
  }
  assert.deepEqual(settings.roleIds, ['1', '2'])
})

test('/autorole add refuses roles at or above the highest role of the admin, except for the owner', async () => {
  const refused = 'You can only pick roles below your own highest role.'
  assert.equal(await command('add', { role: '6' }), refused)
  assert.deepEqual(settings.roleIds, ['1', '2'])
  await command('add', { role: '6' }, OWNER)
  assert.deepEqual(settings.roleIds, ['1', '2', '6'])
})

test('/autorole add stops at 5 roles, not counting deleted ones', async () => {
  settings.roleIds = ['1', '2', '3', '5', '6']
  guild.roles.cache.set('7', guild.roles.cache.get('3')._clone())
  guild.roles.cache.get('7').id = '7'
  assert.equal(
    await command('add', { role: '7' }, OWNER),
    'You can have up to 5 roles here. Remove one first.'
  )
  settings.roleIds = ['1', '2', '3', '5', '999']
  await command('add', { role: '6' }, OWNER)
  assert.deepEqual(settings.roleIds, ['1', '2', '3', '5', '6'])
})

test('/autorole toggle needs a role first', async () => {
  settings = { ...settings, enabled: false, roleIds: [] }
  assert.equal(await command('toggle', { enabled: true }), 'Add a role before turning this on.')
  assert.equal(settings.enabled, false)
  settings.botRoleIds = ['1']
  await command('toggle', { enabled: true })
  assert.equal(settings.enabled, true)
})

test('/autorole delay and restore save, and turning restore off deletes saved roles', async () => {
  await command('delay', { minutes: 60 })
  await command('restore', { enabled: true })
  assert.deepEqual([settings.delayMinutes, settings.restoreEnabled], [60, true])
  saved.set(USER, ['3'])
  await command('restore', { enabled: false })
  assert.deepEqual([settings.restoreEnabled, saved.size], [false, 0])
})

test('/autorole status shows deleted roles and a missing Manage Roles permission', async () => {
  settings.roleIds = ['1', '999']
  guild.roles.cache.get('10').permissions = guild.roles.cache.get('1').permissions
  const embed = await command('status')
  assert.match(embed.description, /Manage Roles/)
  assert.match(embed.fields[3].value, /<@&1>\n<@&999> \(problem: it was deleted\)/)
})
