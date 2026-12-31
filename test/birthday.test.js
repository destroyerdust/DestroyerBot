const { after, before, beforeEach, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')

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
process.env.MONGO_DATABASE_NAME = 'destroyerbot_birthday_test'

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
const { getBirthdayAsync, updateBirthdayAsync } = require('../utils/guildSettings')
const { runMigration } = require('../utils/migrateToMongoDB')
const Birthday = require('../models/Birthday')
const GuildSettings = require('../models/GuildSettings')

const GUILD = '1000'
const DEFAULTS = {
  enabled: false,
  channelId: null,
  message: 'Happy birthday {users}!',
  hour: 9,
  timezone: 'America/New_York',
  roleId: null,
  showAge: true,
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
  if (!skip) {
    await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany()))
  }
})

const storedBackup = () => JSON.parse(backup)[GUILD]?.birthday

test('birthdays are off by default, with the default settings', { skip }, async () => {
  assert.deepEqual(await getBirthdayAsync(GUILD), DEFAULTS)
  await GuildSettings.create({ guildId: GUILD })
  assert.deepEqual(await getBirthdayAsync(GUILD), DEFAULTS)
})

test('settings are stored one by one, next to the leveling backup', { skip }, async () => {
  backup = JSON.stringify({ [GUILD]: { leveling: { xpMin: 3 } } })
  await updateBirthdayAsync(GUILD, { channelId: '5' })
  await updateBirthdayAsync(GUILD, { enabled: true })
  const expected = { ...DEFAULTS, channelId: '5', enabled: true }
  assert.deepEqual(await getBirthdayAsync(GUILD), expected)
  assert.deepEqual(storedBackup(), expected)
  assert.deepEqual(JSON.parse(backup)[GUILD].leveling, { xpMin: 3 })
})

test('a change made in the web panel is read at once and backed up', { skip }, async () => {
  await updateBirthdayAsync(GUILD, { hour: 8 })
  await GuildSettings.collection.updateOne({ guildId: GUILD }, { $set: { 'birthday.hour': 20 } })
  assert.equal((await getBirthdayAsync(GUILD)).hour, 20)
  assert.equal(storedBackup().hour, 20)
})

test(
  'a setting outside the limits is refused and does not reach the backup',
  { skip },
  async () => {
    await updateBirthdayAsync(GUILD, { hour: 8 })
    for (const changes of [{ hour: 24 }, { hour: -1 }, { message: 'x'.repeat(1001) }]) {
      await assert.rejects(updateBirthdayAsync(GUILD, changes), { name: 'ValidationError' })
    }
    assert.deepEqual(storedBackup(), { ...DEFAULTS, hour: 8 })
  }
)

test('birthday settings survive the migration from JSON', { skip }, async () => {
  const birthday = { ...DEFAULTS, enabled: true, channelId: '5', roleId: '1' }
  backup = JSON.stringify({ [GUILD]: { birthday } })
  await runMigration()
  assert.deepEqual(await getBirthdayAsync(GUILD), birthday)
})

test('birthdays are unique per member and expire 30 days after leaving', { skip }, async () => {
  await Birthday.init()
  const indexes = await Birthday.collection.indexes()
  const byName = Object.fromEntries(indexes.map((index) => [index.name, index]))
  assert.equal(byName.guild_member.unique, true)
  assert.deepEqual(byName.guild_date.key, { guildId: 1, month: 1, day: 1 })
  assert.deepEqual(byName.left_expiry.key, { leftAt: 1 })
  assert.equal(byName.left_expiry.expireAfterSeconds, 30 * 24 * 60 * 60)
})
