const { after, before, beforeEach, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')

// Atomic updates can only be proven against a real MongoDB. CI provides one.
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
process.env.MONGO_DATABASE_NAME = 'destroyerbot_leveling_test'

// guildSettings.js keeps its backup in data/. Use a copy in memory, not the real file.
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
const { getLevelingAsync, updateLevelingAsync } = require('../utils/guildSettings')
const { runMigration } = require('../utils/migrateToMongoDB')
const GuildSettings = require('../models/GuildSettings')

const GUILD = '100'
const DEFAULTS = {
  enabled: false,
  xpMin: 15,
  xpMax: 25,
  cooldownSeconds: 60,
  announceMode: 'current',
  announceChannelId: null,
  message: '{user} reached level {level}!',
  excludedChannelIds: [],
  excludedRoleIds: [],
  rewards: [],
  rewardMode: 'keepAll',
}

before(async () => {
  if (!skip) await connectToDatabase()
})
after(async () => {
  if (!skip) await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})
beforeEach(async () => {
  warnings = []
  errors = []
  backup = '{}'
  if (!skip) await GuildSettings.deleteMany()
})

// What the web panel does: it writes to MongoDB only
const changeInPanel = (changes) =>
  GuildSettings.collection.updateOne(
    { guildId: GUILD },
    {
      $set: Object.fromEntries(
        Object.entries(changes).map(([key, value]) => [`leveling.${key}`, value])
      ),
    },
    { upsert: true }
  )
const storedBackup = () => JSON.parse(backup)[GUILD]?.leveling

test('leveling is off by default, with the default settings', { skip }, async () => {
  assert.deepEqual(await getLevelingAsync(GUILD), DEFAULTS)
  await GuildSettings.create({ guildId: GUILD })
  assert.deepEqual(await getLevelingAsync(GUILD), DEFAULTS)
})

test('settings are stored one by one, in MongoDB and the JSON backup', { skip }, async () => {
  await GuildSettings.create({ guildId: GUILD, disabledCommands: ['roll'] })
  await updateLevelingAsync(GUILD, { rewards: [{ level: 5, roleId: '1' }] })
  await updateLevelingAsync(GUILD, { enabled: true })
  const expected = { ...DEFAULTS, enabled: true, rewards: [{ level: 5, roleId: '1' }] }
  assert.deepEqual(await getLevelingAsync(GUILD), expected)
  assert.deepEqual(storedBackup(), expected)
  const stored = await GuildSettings.findOne({ guildId: GUILD })
  assert.deepEqual([...stored.disabledCommands], ['roll'])
})

test('a change made in the web panel is read at once and backed up', { skip }, async () => {
  await updateLevelingAsync(GUILD, { enabled: true })
  await changeInPanel({ enabled: false, xpMax: 30 })
  const expected = { ...DEFAULTS, xpMax: 30 }
  assert.deepEqual(await getLevelingAsync(GUILD), expected)
  assert.deepEqual(storedBackup(), expected)
})

test('a failed change is reported and does not reach the backup', { skip }, async () => {
  await updateLevelingAsync(GUILD, { xpMax: 30 })
  for (const changes of [
    { xpMax: 1001 },
    { xpMin: 0 },
    { cooldownSeconds: 3601 },
    { announceMode: 'dm' },
    { message: 'x'.repeat(2001) },
    { rewards: [{ level: 501, roleId: '1' }] },
    { rewardMode: 'none' },
  ]) {
    await assert.rejects(updateLevelingAsync(GUILD, changes), { name: 'ValidationError' })
  }
  assert.deepEqual(storedBackup(), { ...DEFAULTS, xpMax: 30 })
})

test('leveling settings survive the migration from JSON', { skip }, async () => {
  const leveling = { ...DEFAULTS, enabled: true, rewards: [{ level: 5, roleId: '1' }] }
  backup = JSON.stringify({ [GUILD]: { leveling } })
  await runMigration()
  assert.deepEqual(await getLevelingAsync(GUILD), leveling)
})
