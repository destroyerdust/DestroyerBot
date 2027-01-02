const { after, before, beforeEach, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { setTimeout: sleep } = require('node:timers/promises')

// Atomic updates can only be proven against a real MongoDB. CI provides one.
const uri = process.env.TEST_MONGO_URI
const skip = uri ? false : 'set TEST_MONGO_URI to a throwaway MongoDB to run this'

const noop = () => {}
let errors
require.cache[require.resolve('../logger')] = {
  loaded: true,
  exports: { debug: noop, info: noop, warn: noop, error: (context) => errors.push(context) },
}
process.env.MONGO_CONNECTION_STRING = uri
process.env.MONGO_DATABASE_NAME = 'destroyerbot_test'

// guildSettings.js keeps its backup in data/. Use a copy in memory, not the real file.
let backup = '{}'
const { readFileSync, writeFileSync } = fs
const isBackup = (path) => String(path).endsWith('guildSettings.json')
fs.readFileSync = (path, ...rest) => (isBackup(path) ? backup : readFileSync(path, ...rest))
fs.writeFileSync = (path, data, ...rest) => {
  if (isBackup(path)) backup = data
  else writeFileSync(path, data, ...rest)
}

const { Collection } = require('discord.js')
const mongoose = require('mongoose')
const { connectToDatabase } = require('../utils/database')
const {
  cancelJobs,
  registerJobHandler,
  runDueJobs,
  scheduleJob,
  startScheduler,
} = require('../utils/scheduler')
const { getAutoroleAsync, updateAutoroleAsync } = require('../utils/guildSettings')
const GuildSettings = require('../models/GuildSettings')
const SavedMemberRoles = require('../models/SavedMemberRoles')
const ScheduledJob = require('../models/ScheduledJob')

const MINUTE = 60 * 1000
const fromNow = (ms) => new Date(Date.now() + ms)
const job = (extra) => ({ type: 'test', guildId: '1', runAt: fromNow(-MINUTE), ...extra })
let client
let runs
let handler

before(async () => {
  if (!skip) await connectToDatabase()
})
after(async () => {
  if (!skip) await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})
beforeEach(async () => {
  client = { guilds: { cache: new Collection([['1', { id: '1', available: true }]]) } }
  errors = []
  runs = []
  handler = noop
  registerJobHandler('test', async (current) => {
    runs.push(current.data.n)
    await handler(current)
  })
  if (!skip) await Promise.all([ScheduledJob.deleteMany(), GuildSettings.deleteMany()])
})

test('missed jobs run in order, and later ones wait', { skip }, async () => {
  await scheduleJob(job({ runAt: fromNow(-MINUTE), data: { n: 2 } }))
  await scheduleJob(job({ runAt: fromNow(-60 * MINUTE), data: { n: 1 } }))
  await scheduleJob(job({ runAt: fromNow(MINUTE), data: { n: 3 } }))
  await scheduleJob(job({ runAt: undefined, status: 'waiting', data: { n: 4 } }))
  await runDueJobs(client)
  assert.deepEqual(runs, [1, 2])
  assert.equal(await ScheduledJob.countDocuments(), 2)
})

test('jobs of an unavailable server wait without using up retries', { skip }, async () => {
  await scheduleJob(job({ data: { n: 1 } }))
  await scheduleJob(job({ guildId: '2', data: { n: 2 } }))
  client.guilds.cache.get('1').available = false
  for (let i = 0; i < 5; i++) await runDueJobs(client)
  assert.deepEqual(runs, [2])
  client.guilds.cache.get('1').available = true
  await runDueJobs(client)
  assert.deepEqual([runs, await ScheduledJob.countDocuments()], [[2, 1], 0])
})

test('checks that run at the same time never run a job twice', { skip }, async () => {
  const numbers = Array.from({ length: 50 }, (_, n) => n)
  await Promise.all(numbers.map((n) => scheduleJob(job({ data: { n } }))))
  await Promise.all(Array.from({ length: 8 }, () => runDueJobs(client)))
  assert.deepEqual(
    runs.sort((a, b) => a - b),
    numbers
  )
})

test('a failing job is retried 3 times, then marked failed and logged', { skip }, async () => {
  handler = () => {
    throw new Error('no luck')
  }
  await scheduleJob(job({ data: { n: 1 } }))
  for (let check = 0; check < 6; check++) {
    await runDueJobs(client)
    await ScheduledJob.updateMany({ status: 'pending' }, { runAt: fromNow(-1) })
  }
  assert.equal(runs.length, 4)
  assert.equal((await ScheduledJob.findOne()).status, 'failed')
  assert.equal(errors.length, 1)
})

test('jobs are checked every 5 seconds, and a failed one waits 30', { skip }, async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() })
  const ran = async (expected) => {
    for (let i = 0; i < 200 && runs.length < expected.length; i++) await sleep(5)
    await sleep(20)
    assert.deepEqual(runs, expected)
  }
  startScheduler(client)
  await ran([])
  await scheduleJob(job({ data: { n: 1 } }))
  handler = async () => {
    handler = noop
    throw new Error('no luck')
  }
  t.mock.timers.tick(5000)
  await ran([1])
  for (let i = 0; i < 5; i++) t.mock.timers.tick(5000)
  await ran([1])
  t.mock.timers.tick(5000)
  await ran([1, 1])
})

test('a job cut off by a crash runs again once its claim expires', { skip }, async () => {
  await scheduleJob(job({ status: 'running', attempts: 1, runAt: fromNow(MINUTE), data: { n: 1 } }))
  await runDueJobs(client)
  assert.deepEqual(runs, [])
  await ScheduledJob.updateMany({}, { runAt: fromNow(-1) })
  await runDueJobs(client)
  assert.deepEqual(runs, [1])
  assert.equal(await ScheduledJob.countDocuments(), 0)
})

test('cancelled jobs and jobs without a handler do not run', { skip }, async () => {
  await scheduleJob(job({ data: { userId: 'a' } }))
  await scheduleJob(job({ type: 'other' }))
  assert.equal(await cancelJobs({ type: 'test', guildId: '1', 'data.userId': 'a' }), 1)
  await runDueJobs(client)
  assert.deepEqual(runs, [])
  assert.equal(await ScheduledJob.countDocuments(), 1)
})

test('saved roles are unique per member and expire after 90 days', { skip }, async () => {
  await SavedMemberRoles.init()
  const indexes = await SavedMemberRoles.collection.indexes()
  const byName = Object.fromEntries(indexes.map((index) => [index.name, index]))
  assert.equal(byName.guild_member.unique, true)
  assert.equal(byName.saved_roles_expiry.expireAfterSeconds, 90 * 24 * 60 * 60)
})

test('autorole settings are stored one by one, next to the other settings', { skip }, async () => {
  await GuildSettings.create({ guildId: '1', disabledCommands: ['roll'] })
  await updateAutoroleAsync('1', { roleIds: ['5'] })
  await updateAutoroleAsync('1', { enabled: true })
  assert.deepEqual(await getAutoroleAsync('1'), {
    enabled: true,
    roleIds: ['5'],
    botRoleIds: [],
    delayMinutes: 0,
    restoreEnabled: false,
  })
  assert.deepEqual([...(await GuildSettings.findOne({ guildId: '1' })).disabledCommands], ['roll'])
})

test('a change made in the web panel reaches the bot and the JSON backup', { skip }, async () => {
  await updateAutoroleAsync('1', { enabled: true })
  await GuildSettings.collection.updateOne(
    { guildId: '1' },
    { $set: { 'autorole.enabled': false, 'autorole.delayMinutes': 5 } }
  )
  assert.equal((await getAutoroleAsync('1')).enabled, false)
  const stored = JSON.parse(backup)['1'].autorole
  assert.deepEqual([stored.enabled, stored.delayMinutes], [false, 5])

  const written = backup
  backup += ' '
  await getAutoroleAsync('1')
  assert.equal(backup, `${written} `, 'an equal backup is not written again')
})
