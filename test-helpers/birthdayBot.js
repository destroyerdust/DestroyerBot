/**
 * @fileoverview A bot with a small copy of Discord for the birthday tests. It is outside test/, because
 * Node runs every file in there as a test.
 */

const { after, before, beforeEach, mock } = require('node:test')
const fs = require('node:fs')
const { basename } = require('node:path')

const uri = process.env.TEST_MONGO_URI
const skip = uri ? false : 'set TEST_MONGO_URI to a throwaway MongoDB to run this'

const noop = () => {}

// What changes during a test. It is one object, because test files can't assign the variables of this one
const bot = {
  warnings: undefined,
  errors: undefined,
  backup: '{}',
  client: undefined,
  guild: undefined,
  posts: undefined,
  sendErrors: undefined,
  discordRoles: undefined,
  inDiscord: undefined,
  replies: undefined,
  suggestions: undefined,
}

require.cache[require.resolve('../logger')] = {
  loaded: true,
  exports: {
    debug: noop,
    info: noop,
    warn: (context, message) => bot.warnings.push(message),
    error: (context, message) => bot.errors.push(`${message}: ${context.error}`),
  },
}
process.env.MONGO_CONNECTION_STRING = uri
// Test files run at the same time, so each one needs its own database
process.env.MONGO_DATABASE_NAME = `destroyerbot_${basename(require.main.filename, '.test.js').replace(/\W/g, '_')}_test`
const { existsSync, readFileSync, renameSync, writeFileSync } = fs
const isBackup = (path) => String(path).endsWith('guildSettings.json')
fs.existsSync = (path) => isBackup(path) || existsSync(path)
fs.readFileSync = (path, ...rest) => (isBackup(path) ? bot.backup : readFileSync(path, ...rest))
fs.renameSync = (path, ...rest) => isBackup(path) || renameSync(path, ...rest)
fs.writeFileSync = (path, data, ...rest) => {
  if (isBackup(path)) bot.backup = data
  else writeFileSync(path, data, ...rest)
}
const mongoose = require('mongoose')
const { connectToDatabase } = require('../utils/database')
const { updateBirthdayAsync } = require('../utils/guildSettings')
const GuildSettings = require('../models/GuildSettings')
const {
  Client,
  Collection,
  InteractionResponseType,
  Partials,
  PermissionFlagsBits: Flags,
  RESTJSONErrorCodes,
} = require('discord.js')
const commands = ['utility/birthday', 'admin/birthday-admin'].map((file) =>
  require(`../commands/${file}`)
)
const eventFiles = [
  'guildMemberAddAutorole',
  'guildMemberRemove',
  'guildAvailable',
  'guildCreate',
  'guildDelete',
  'interactionCreate',
].map((file) => require(`../events/${file}`))

const GUILD = '1000'
const BOT = '200'
const OWNER = '201'
const ADMIN = '202'
const USER = '300'
const FRIEND = '301'
const CHANNEL = '500'
const LOCKED = '501'
const BIRTHDAY_ROLE = '1'

before(async () => {
  if (!skip) await connectToDatabase()
})
after(async () => {
  if (!skip) await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})
let running
let deferredFlags

const role = (id, position, extra = {}) => ({
  id,
  name: `role ${id}`,
  position,
  permissions: '0',
  managed: false,
  ...extra,
})
const memberData = (id, roles = [], extra = {}) => ({
  user: { id, username: `user${id}`, bot: id === BOT },
  roles,
  joined_at: '2026-01-01T00:00:00.000Z',
  pending: false,
  ...extra,
})
const guildData = () => ({
  id: GUILD,
  name: 'Test server',
  owner_id: OWNER,
  member_count: 5,
  shardId: 0,
  channels: [
    { id: CHANNEL, type: 0, name: 'birthdays', permission_overwrites: [] },
    {
      id: LOCKED,
      type: 0,
      name: 'locked',
      permission_overwrites: [{ id: GUILD, type: 0, allow: '0', deny: String(Flags.SendMessages) }],
    },
  ],
  roles: [
    role(GUILD, 0, { permissions: String(Flags.ViewChannel | Flags.SendMessages) }),
    role(BIRTHDAY_ROLE, 1),
    role('4', 4, { managed: true }),
    role('6', 6),
    role('10', 10, { permissions: String(Flags.ManageRoles) }),
    role('11', 11),
  ],
  members: [
    memberData(BOT, ['10']),
    memberData(OWNER),
    memberData(ADMIN, ['6']),
    memberData(USER),
    memberData(FRIEND),
  ],
})

let lastId = 9000
const nextId = () => String(++lastId)

function answerRequests() {
  const rolesFrom = (id) => bot.discordRoles.get(id) ?? []
  const parts = (route) => route.split('/').slice(4)
  bot.client.rest.get = async (route) => {
    const [id] = parts(route)
    if (!bot.inDiscord.has(id)) {
      throw Object.assign(new Error('Unknown Member'), { code: RESTJSONErrorCodes.UnknownMember })
    }
    return memberData(id, rolesFrom(id), { pending: bot.guild.members.cache.get(id)?.pending })
  }
  bot.client.rest.put = async (route) => {
    const [id, , roleId] = parts(route)
    bot.discordRoles.set(id, [...new Set([...rolesFrom(id), roleId])])
  }
  bot.client.rest.delete = async (route) => {
    if (route.startsWith('/webhooks')) return
    const [id, , roleId] = parts(route)
    bot.discordRoles.set(
      id,
      rolesFrom(id).filter((held) => held !== roleId)
    )
  }
  const saveReply = ({ content, embeds, flags }) => {
    bot.replies.push({ content, embed: embeds?.[0], isPrivate: flags === 64 })
    return { id: nextId(), channel_id: CHANNEL, author: { id: BOT } }
  }
  bot.client.rest.patch = async (route, { body }) => saveReply({ ...body, flags: deferredFlags })
  bot.client.rest.post = async (route, { body }) => {
    if (route.startsWith('/webhooks')) return saveReply(body)
    if (route.startsWith('/interactions')) {
      if (body.type === InteractionResponseType.DeferredChannelMessageWithSource) {
        deferredFlags = body.data?.flags
      } else bot.suggestions = body.data.choices.map(({ value }) => value)
      return
    }
    const channelId = route.split('/')[2]
    const error = bot.sendErrors.shift()
    if (error) throw error
    bot.posts.push({ channelId, ...body })
    return { id: nextId(), channel_id: channelId, author: { id: BOT }, content: body.content }
  }
  const send = ({ d }) =>
    setImmediate(() =>
      bot.client.ws.handlePacket({
        t: 'GUILD_MEMBERS_CHUNK',
        d: {
          guild_id: GUILD,
          nonce: d.nonce,
          members: d.user_ids
            .filter((id) => bot.inDiscord.has(id))
            .map((id) => memberData(id, rolesFrom(id))),
          not_found: d.user_ids.filter((id) => !bot.inDiscord.has(id)),
          chunk_index: 0,
          chunk_count: 1,
        },
      })
    )
  bot.client.ws.shards.set(0, { id: 0, send })
}

beforeEach(async () => {
  mock.timers.reset()
  // 8 AM in New York, an hour before the default post
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-06-15T12:00:00Z') })
  bot.warnings = []
  bot.errors = []
  bot.backup = '{}'
  running = []
  bot.posts = []
  bot.sendErrors = []
  bot.replies = []
  bot.discordRoles = new Map()
  bot.inDiscord = new Set([BOT, OWNER, ADMIN, USER, FRIEND])
  bot.client = new Client({ intents: [], partials: [Partials.GuildMember] })
  bot.client.user = { id: BOT }
  bot.client.commands = new Collection(commands.map((command) => [command.data.name, command]))
  bot.guild = bot.client.guilds._add(guildData())
  answerRequests()
  for (const event of eventFiles) {
    bot.client.on(event.name, (...args) => running.push(event.execute(...args)))
  }
  if (!skip) {
    await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany()))
  }
})
async function settled() {
  while (running.length > 0) await Promise.all(running.splice(0))
}
const turnOn = (changes) =>
  updateBirthdayAsync(GUILD, { enabled: true, channelId: CHANNEL, ...changes })
const lastPost = async () => (await GuildSettings.findOne({ guildId: GUILD })).lastBirthdayPost

module.exports = {
  bot,
  skip,
  commands,
  GUILD,
  BOT,
  OWNER,
  ADMIN,
  USER,
  FRIEND,
  CHANNEL,
  LOCKED,
  BIRTHDAY_ROLE,
  memberData,
  guildData,
  nextId,
  settled,
  turnOn,
  lastPost,
}
