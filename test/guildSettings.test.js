const { after, before, beforeEach, describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')

const uri = process.env.TEST_MONGO_URI
const skip = uri ? false : 'set TEST_MONGO_URI to a throwaway MongoDB to run this'

// The real logger loads .env with override, which would replace the test values below
const noop = () => {}
require.cache[require.resolve('../logger')] = {
  loaded: true,
  exports: { trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop },
}
process.env.MONGO_CONNECTION_STRING = uri
// Test files run at the same time, so each one needs its own database
process.env.MONGO_DATABASE_NAME = 'destroyerbot_guild_settings_test'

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

const { Collection } = require('discord.js')
const mongoose = require('mongoose')
const { connectToDatabase } = require('../utils/database')
const { runMigration } = require('../utils/migrateToMongoDB')
const interactionCreate = require('../events/interactionCreate')
const clean = require('../commands/utility/clean')
const permission = require('../commands/admin/permission')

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

const readWelcome = async ({
  getWelcomeEnabledAsync,
  getWelcomeChannelAsync,
  getWelcomeMessageAsync,
}) => ({
  enabled: await getWelcomeEnabledAsync(GUILD),
  channelId: await getWelcomeChannelAsync(GUILD),
  message: await getWelcomeMessageAsync(GUILD),
})
const WELCOME = { enabled: true, channelId: CHANNEL, message: 'Hi {user}' }

beforeEach(() => {
  backup = '{}'
})

describe('while MongoDB is down', () => {
  test('welcome settings survive a restart', async () => {
    // Every message asks for the log channel, also in a server without settings
    await settings.getLogChannelAsync(GUILD)
    await settings.setWelcomeChannelAsync(GUILD, WELCOME.channelId)
    await settings.setWelcomeMessageAsync(GUILD, WELCOME.message)
    await settings.setWelcomeEnabledAsync(GUILD, true)
    assert.deepEqual(await readWelcome(restart()), WELCOME)
  })

  test('a restart keeps newer welcome settings over old fields in the same backup', async () => {
    const old = { welcomeEnabled: false, welcomeChannel: null, welcomeMessage: 'Old' }
    backup = JSON.stringify({ [GUILD]: { ...old, welcome: WELCOME } })
    assert.deepEqual(await readWelcome(restart()), WELCOME)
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
    assert.deepEqual(
      {
        channelId: await settings.getLogChannelAsync(GUILD),
        messageCreate: await settings.getLogMessageCreateAsync(GUILD),
        messageDelete: await settings.getLogMessageDeleteAsync(GUILD),
        messageUpdate: await settings.getLogMessageUpdateAsync(GUILD),
        inviteCreate: await settings.getLogInviteCreateAsync(GUILD),
        inviteDelete: await settings.getLogInviteDeleteAsync(GUILD),
      },
      logs
    )
    assert.deepEqual(await readWelcome(settings), WELCOME)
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
