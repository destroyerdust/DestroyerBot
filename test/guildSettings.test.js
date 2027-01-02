const { after, before, beforeEach, describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { setTimeout: sleep } = require('node:timers/promises')

const uri = process.env.TEST_MONGO_URI
const skip = uri ? false : 'set TEST_MONGO_URI to a throwaway MongoDB to run this'

// The real logger loads .env with override, which would replace the test values below
const noop = () => {}
let errors = []
const error = (...args) => errors.push(args)
require.cache[require.resolve('../logger')] = {
  loaded: true,
  exports: { trace: noop, debug: noop, info: noop, warn: noop, error, fatal: noop },
}
process.env.MONGO_CONNECTION_STRING = uri
// Test files run at the same time, so each one needs its own database
process.env.MONGO_DATABASE_NAME = 'destroyerbot_guild_settings_test'

let backup = '{}'
let backupWrites = 0
const { existsSync, readFileSync, renameSync, writeFileSync } = fs
const isBackup = (path) => String(path).endsWith('guildSettings.json')
fs.existsSync = (path) => isBackup(path) || existsSync(path)
fs.readFileSync = (path, ...rest) => (isBackup(path) ? backup : readFileSync(path, ...rest))
fs.renameSync = (path, ...rest) => isBackup(path) || renameSync(path, ...rest)
fs.writeFileSync = (path, data, ...rest) => {
  if (isBackup(path)) {
    backup = data
    backupWrites++
  } else writeFileSync(path, data, ...rest)
}

const { Collection } = require('discord.js')
const mongoose = require('mongoose')
const { connectToDatabase } = require('../utils/database')
const { runMigration } = require('../utils/migrateToMongoDB')
const interactionCreate = require('../events/interactionCreate')
const clean = require('../commands/utility/clean')
const permission = require('../commands/admin/permission')
const togglecommand = require('../commands/admin/togglecommand')
const GuildSettings = require('../models/GuildSettings')

const settingsPath = require.resolve('../utils/guildSettings')
const settings = require(settingsPath)

const GUILD = '100'
const OWNER = '1'
const MEMBER = '2'
const BOT = '3'
const CHANNEL = '200'
const MODERATOR = '300'

/** Load the settings module again, like a restart of the bot does */
const restart = () => {
  delete require.cache[settingsPath]
  return require(settingsPath)
}

const WELCOME = { enabled: true, channelId: CHANNEL, message: 'Hi {user}' }

beforeEach(() => {
  backup = '{}'
  errors = []
})

describe('while MongoDB is down', () => {
  test('welcome settings survive a restart', async () => {
    // Every message asks for the log settings, also in a server without settings
    await settings.getLogsAsync(GUILD)
    for (const [key, value] of Object.entries(WELCOME)) {
      await settings.updateWelcomeAsync(GUILD, { [key]: value })
    }
    assert.deepEqual(await restart().getWelcomeAsync(GUILD), WELCOME)
  })

  test('a restart keeps newer welcome settings over old fields in the same backup', async () => {
    const old = { welcomeEnabled: false, welcomeChannel: null, welcomeMessage: 'Old' }
    backup = JSON.stringify({ [GUILD]: { ...old, welcome: WELCOME } })
    assert.deepEqual(await restart().getWelcomeAsync(GUILD), WELCOME)
  })

  test('command permissions work in a backup that has none yet', async () => {
    backup = JSON.stringify({ [GUILD]: { welcome: WELCOME } })
    await settings.setCommandRoleAsync(GUILD, 'ping', MODERATOR)
    await settings.disableCommandAsync(GUILD, 'log')
    assert.deepEqual(await settings.getPermissionsAsync(GUILD), {
      commandPermissions: { ping: [MODERATOR] },
      disabledCommands: ['log'],
    })
    assert.deepEqual(await settings.getWelcomeAsync(GUILD), WELCOME)
  })

  const listPermissions = async () => {
    let fields
    await permission.execute({
      guild: { id: GUILD, roles: { cache: new Map([[MODERATOR, {}]]) } },
      user: { tag: 'owner', displayAvatarURL: () => 'https://cdn.test/avatar.png' },
      options: { getSubcommand: () => 'list' },
      reply: async ({ embeds }) => {
        fields = embeds[0].toJSON().fields
      },
    })
    return Object.fromEntries(fields.map(({ name, value }) => [name, value]))
  }

  test('the permission list shows who can use a command after its last role is removed', async () => {
    for (const name of ['clean', 'ping']) {
      await settings.setCommandRoleAsync(GUILD, name, MODERATOR)
    }
    assert.equal((await listPermissions())['/clean'], `Restricted to: <@&${MODERATOR}>`)
    for (const name of ['clean', 'ping']) {
      await settings.removeCommandRoleAsync(GUILD, name, MODERATOR)
    }
    assert.deepEqual(await listPermissions(), {
      '/clean': 'Server owner only (default)',
      '/kick': 'Server owner only (default)',
      '/ping': 'Everyone',
      '/setnick': 'Server owner only (default)',
    })
  })

  test('/togglecommand status shows who can use a command without roles', async () => {
    const readStatus = async (commandName) => {
      let answer
      await togglecommand.execute({
        client: { commands: new Map([[commandName, {}]]) },
        guild: { id: GUILD },
        user: { tag: 'owner' },
        options: { getSubcommand: () => 'status', getString: () => commandName },
        reply: async ({ content }) => {
          answer = content
        },
      })
      return answer
    }
    assert.equal(await readStatus('clean'), '`/clean` is enabled.\nServer owner only (default).')
    assert.equal(await readStatus('ping'), '`/ping` is enabled.\nNo role restrictions.')
  })
})

describe('with MongoDB', { skip }, () => {
  before(connectToDatabase)
  beforeEach(() => mongoose.connection.dropDatabase())
  after(async () => {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  })

  test('log and welcome settings survive the migration from JSON', async () => {
    const logs = {
      channelId: CHANNEL,
      messageCreate: false,
      messageDelete: true,
      messageUpdate: false,
      inviteCreate: true,
      inviteDelete: false,
    }
    backup = JSON.stringify({ [GUILD]: { logs, welcome: WELCOME } })
    await runMigration()
    assert.deepEqual(await settings.getLogsAsync(GUILD), logs)
    assert.deepEqual(await settings.getWelcomeAsync(GUILD), WELCOME)
  })

  test('a restore keeps logs and welcome messages off after the dashboard turned them off', async () => {
    await settings.updateLogsAsync(GUILD, { channelId: CHANNEL })
    await settings.updateWelcomeAsync(GUILD, WELCOME)
    // The dashboard only writes to MongoDB
    await GuildSettings.updateOne(
      { guildId: GUILD },
      { $set: { 'logs.channelId': null, 'welcome.enabled': false } }
    )
    await settings.getLogsAsync(GUILD) // The next message in the server
    await mongoose.connection.dropDatabase()
    await runMigration()
    assert.equal((await settings.getLogsAsync(GUILD)).channelId, null)
    assert.equal((await settings.getWelcomeAsync(GUILD)).enabled, false)
  })

  test('reading settings from an empty database does not overwrite the backup', async () => {
    const stored = {
      logs: { channelId: CHANNEL },
      welcome: WELCOME,
      autorole: { enabled: true, roleIds: [MODERATOR] },
      leveling: { enabled: true, xpMin: 3 },
    }
    backup = JSON.stringify({ [GUILD]: stored })
    await settings.getLogsAsync(GUILD)
    await settings.getAutoroleAsync(GUILD)
    await settings.getLevelingAsync(GUILD)
    assert.deepEqual(JSON.parse(backup)[GUILD], stored)
  })

  test('roles and turned-off commands still apply when MongoDB goes down', async () => {
    await settings.setCommandRoleAsync(GUILD, 'log', MODERATOR)
    await settings.disableCommandAsync(GUILD, 'ping')
    backup = '{}' // A migration moves the file away
    await settings.getLogsAsync(GUILD) // The next message in the server
    const member = { id: MEMBER, guild: { ownerId: OWNER }, roles: { cache: new Collection() } }
    await mongoose.disconnect()
    try {
      assert.equal(await settings.hasCommandPermissionAsync(GUILD, 'log', member), false)
      assert.equal(await settings.hasCommandPermissionAsync(GUILD, 'ping', member), false)
    } finally {
      await mongoose.connect(uri, { dbName: process.env.MONGO_DATABASE_NAME })
    }
  })

  test('the first settings of a server are saved without an error', async () => {
    const guildIds = Array.from({ length: 10 }, (_, index) => `new-${index}`)
    for (const guildId of guildIds) await settings.updateLogsAsync(guildId, { channelId: CHANNEL })
    assert.equal(await GuildSettings.countDocuments({ 'logs.channelId': CHANNEL }), 10)
    assert.deepEqual(errors, [])
  })

  test('a message does not write the backup again when nothing changed', async () => {
    await settings.updateLogsAsync(GUILD, { channelId: CHANNEL })
    await settings.getLogsAsync(GUILD)
    const writes = backupWrites
    await settings.getLogsAsync(GUILD)
    assert.equal(backupWrites, writes)
  })

  /** Hold back MongoDB's next answer to a method, so that what starts later can finish first */
  const delayNext = (t, method) => {
    const { collection } = GuildSettings
    const run = collection[method].bind(collection)
    const answerLate = async (...args) => {
      const answer = await run(...args)
      await sleep(50)
      return answer
    }
    t.mock.method(collection, method, answerLate, { times: 1 })
  }

  test('a read that overlaps a change does not undo it in the backup', async (t) => {
    await settings.updateAutoroleAsync(GUILD, { enabled: true })
    delayNext(t, 'findOne')
    await Promise.all([
      settings.getLogsAsync(GUILD),
      settings.disableCommandAsync(GUILD, 'ping'),
      settings.updateAutoroleAsync(GUILD, { enabled: false }),
    ])
    const { disabledCommands, autorole } = JSON.parse(backup)[GUILD]
    assert.deepEqual([disabledCommands, autorole.enabled], [['ping'], false])
  })

  test('many messages at once need few database queries', async (t) => {
    const { mock } = t.mock.method(GuildSettings.collection, 'findOne')
    await Promise.all(Array.from({ length: 50 }, () => settings.getLogsAsync(GUILD)))
    assert.ok(mock.callCount() <= 2, `${mock.callCount()} queries`)
  })

  const runClean = async (roleIds) => {
    const deleted = []
    const answers = []
    const answer = async (payload) => answers.push(payload.content ?? payload)
    const message = {
      author: { id: BOT },
      createdTimestamp: Date.now(),
      delete: async () => deleted.push('message'),
    }
    await interactionCreate.execute({
      client: { commands: new Map([['clean', clean]]) },
      commandName: 'clean',
      guild: {
        id: GUILD,
        ownerId: OWNER,
        members: { me: { id: BOT, permissionsIn: () => ({ has: () => true }) } },
      },
      member: {
        id: MEMBER,
        guild: { ownerId: OWNER },
        roles: { cache: new Collection(roleIds.map((id) => [id, { id }])) },
      },
      user: { id: MEMBER, tag: 'member', username: 'member' },
      channel: {
        id: CHANNEL,
        messages: { fetch: async () => new Collection([['400', message]]) },
      },
      options: { getInteger: () => null },
      isAutocomplete: () => false,
      isMessageComponent: () => false,
      isModalSubmit: () => false,
      isChatInputCommand: () => true,
      deferReply: async () => {},
      reply: answer,
      editReply: answer,
    })
    return { deleted: deleted.length, answers }
  }

  test('/clean works for an allowed role when the JSON backup is missing', async () => {
    await settings.setCommandRoleAsync(GUILD, 'clean', MODERATOR)
    backup = '{}'
    assert.deepEqual(await runClean([MODERATOR]), {
      deleted: 1,
      answers: ['Deleted 1 bot message in this channel.'],
    })
    assert.deepEqual(await runClean([]), {
      deleted: 0,
      answers: ["You don't have permission to use this command."],
    })
  })
})
