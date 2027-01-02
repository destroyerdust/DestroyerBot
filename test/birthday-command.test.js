const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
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
  nextId,
  settled,
  turnOn,
  lastPost,
  bot,
} = require('../test-helpers/birthdayBot')
const mongoose = require('mongoose')
const { getBirthdayAsync } = require('../utils/guildSettings')
const Birthday = require('../models/Birthday')
const {
  ApplicationCommandOptionType: OptionType,
  PermissionFlagsBits: Flags,
} = require('discord.js')

const interactionData = (userId) => ({
  id: nextId(),
  application_id: BOT,
  token: 'token',
  guild_id: GUILD,
  channel: { id: CHANNEL, type: 0 },
  member: { ...memberData(userId, bot.guild.members.cache.get(userId)._roles), permissions: '0' },
  entitlements: [],
  authorizing_integration_owners: {},
})
async function command(path, values = {}, userId = path.includes('admin') ? ADMIN : USER) {
  const [name, subcommand] = path.slice(1).split(' ')
  const definition = bot.client.commands.get(name).data.toJSON()
  const { options } = definition.options.find((option) => option.name === subcommand)
  const resolved = { users: {}, members: {}, roles: {}, channels: {} }
  const given = Object.entries(values).map(([key, value]) => {
    const { type } = options.find((option) => option.name === key)
    if (type === OptionType.User) {
      const { user, ...rest } = memberData(value)
      resolved.users[value] = user
      if (bot.guild.members.cache.has(value)) resolved.members[value] = rest
    }
    if (type === OptionType.Role) {
      const { name, rawPosition, managed } = bot.guild.roles.cache.get(value)
      resolved.roles[value] = { id: value, name, position: rawPosition, managed }
    }
    if (type === OptionType.Channel) resolved.channels[value] = { id: value, type: 0 }
    return { name: key, type, value }
  })
  bot.client.actions.InteractionCreate.handle({
    ...interactionData(userId),
    type: 2,
    data: {
      id: '1',
      name,
      type: 1,
      options: [{ name: subcommand, type: 1, options: given }],
      resolved,
    },
  })
  await settled()
  return bot.replies.at(-1)
}
async function assertReply(expected, isPrivate, ...args) {
  const reply = await command(...args)
  assert.deepEqual([reply.content, reply.isPrivate], [expected, isPrivate])
}
const assertPrivate = (expected, ...args) => assertReply(expected, true, ...args)
const assertPublic = (expected, ...args) => assertReply(expected, false, ...args)
async function whileMongoIsDown(run) {
  Object.defineProperty(mongoose.connection, 'readyState', { get: () => 0, configurable: true })
  try {
    return await run()
  } finally {
    delete mongoose.connection.readyState
  }
}
const NOTHING_TO_SHOW = `user${USER} has no birthday to show.`

test('members save, view and delete their own birthday', { skip }, async () => {
  await assertPrivate(NOTHING_TO_SHOW, '/birthday show')
  await assertPrivate(
    'Your birthday is saved as June 15, 2000. Your age is only shown if you turn that on with `/birthday privacy`.',
    '/birthday set',
    { month: 6, day: 15, year: 2000 }
  )
  await assertPublic(`user${USER}'s birthday is June 15.`, '/birthday show')
  await assertPublic(`user${USER}'s birthday is June 15.`, '/birthday show', { user: USER }, FRIEND)
  await assertPrivate('Your birthday is saved as July 1.', '/birthday set', { month: 7, day: 1 })
  assert.equal((await Birthday.findOne()).year, null)
  await assertPrivate('Your birthday was deleted.', '/birthday remove')
  await assertPrivate("You haven't saved a birthday.", '/birthday remove')
  assert.equal(await Birthday.countDocuments(), 0)
})

test('a bad date is explained and changes nothing', { skip }, async () => {
  await command('/birthday set', { month: 6, day: 15 })
  const noDate = "That date doesn't exist. Check the day and month."
  await assertPrivate(noDate, '/birthday set', { month: 4, day: 31 })
  await assertPrivate(noDate, '/birthday-admin set', { user: USER, month: 4, day: 31 })
  await assertPrivate('Check the birth year and try again.', '/birthday set', {
    month: 6,
    day: 15,
    year: 2028,
  })
  const stored = await Birthday.find().lean()
  assert.deepEqual(
    stored.map(({ month, day, year }) => [month, day, year]),
    [[6, 15, null]]
  )
})

test('an age is shown once the member and the server allow it', { skip }, async () => {
  await command('/birthday set', { month: 6, day: 15, year: 2000 })
  await assertPrivate('Your age is shown, if this server allows it.', '/birthday privacy', {
    'show-age': true,
  })
  await assertPublic(`user${USER}'s birthday is June 15. Age: 27.`, '/birthday show')
  await command('/birthday set', { month: 6, day: 16, year: 2000 })
  await assertPublic(`user${USER}'s birthday is June 16. Age: 26.`, '/birthday show')
  await assertPrivate('Ages are hidden in this server.', '/birthday-admin show-age', {
    enabled: false,
  })
  await assertPublic(`user${USER}'s birthday is June 16.`, '/birthday show')
})

test('a hidden member looks the same as one without a birthday', { skip }, async () => {
  const noBirthdays = 'No birthdays saved yet. Add yours with `/birthday set`.'
  await assertPrivate('Save your birthday first with `/birthday set`.', '/birthday privacy', {
    hidden: true,
  })
  await assertPrivate(noBirthdays, '/birthday upcoming')
  await command('/birthday set', { month: 6, day: 15 })
  await assertPrivate('Choose at least one of show-age or hidden.', '/birthday privacy')
  await assertPrivate(
    "You don't appear in `/birthday show` and `/birthday upcoming`. You still get the birthday post and role.",
    '/birthday privacy',
    { hidden: true }
  )
  await assertPrivate(NOTHING_TO_SHOW, '/birthday show', { user: USER }, FRIEND)
  await assertPrivate(noBirthdays, '/birthday upcoming')
  await assertPrivate(`user${USER}'s birthday is June 15.`, '/birthday show')
  await command('/birthday privacy', { hidden: false })
  const { embed, isPrivate } = await command('/birthday upcoming')
  assert.deepEqual([embed.description, isPrivate], [`**June 15:** <@${USER}>`, false])
})

test('admins set and remove birthdays of members', { skip }, async () => {
  await assertPrivate(`<@${USER}>'s birthday is saved as June 15.`, '/birthday-admin set', {
    user: USER,
    month: 6,
    day: 15,
  })
  await assertPrivate("That user isn't in this server.", '/birthday-admin set', {
    user: '999',
    month: 6,
    day: 15,
  })
  await assertPrivate(`<@${USER}>'s birthday was deleted.`, '/birthday-admin remove', {
    user: USER,
  })
  await assertPrivate(`<@${USER}> has no birthday saved.`, '/birthday-admin remove', { user: USER })
})

test('every setting can be changed with a command', { skip }, async () => {
  const noChannel = 'Pick a channel before turning this on.'
  await assertPrivate(noChannel, '/birthday-admin toggle', { enabled: true })
  await command('/birthday-admin channel', { channel: CHANNEL })
  await assertPrivate('Birthday posts are on.', '/birthday-admin toggle', { enabled: true })
  await command('/birthday-admin message', { content: ' Hooray {users} ' })
  await assertPrivate("The message can't be empty.", '/birthday-admin message', { content: ' ' })
  await command('/birthday-admin time', { hour: 0, timezone: 'Europe/Paris' })
  await assertPrivate('Birthday posts go out at 18:00, Europe/Paris.', '/birthday-admin time', {
    hour: 18,
  })
  await assertPrivate(
    "I don't know that timezone. Pick one from the list.",
    '/birthday-admin time',
    { hour: 1, timezone: 'Mars' }
  )
  await command('/birthday-admin role', { role: BIRTHDAY_ROLE })
  await command('/birthday-admin show-age', { enabled: false })
  assert.deepEqual(await getBirthdayAsync(GUILD), {
    enabled: true,
    channelId: CHANNEL,
    message: 'Hooray {users}',
    hour: 18,
    timezone: 'Europe/Paris',
    roleId: BIRTHDAY_ROLE,
    showAge: false,
  })
  await assertPrivate('Members get no birthday role.', '/birthday-admin role')
  assert.equal((await getBirthdayAsync(GUILD)).roleId, null)
})

test('only roles that the bot and the admin can give are accepted', { skip }, async () => {
  const cantGive = "I can't give out that role. Move my role above it, or pick another."
  for (const id of [GUILD, '4', '11']) {
    await assertPrivate(cantGive, '/birthday-admin role', { role: id }, OWNER)
  }
  const tooHigh = 'You can only pick roles below your own highest role.'
  await assertPrivate(tooHigh, '/birthday-admin role', { role: '6' })
  await assertPrivate(
    `Members get <@&6> for 24 hours.`,
    '/birthday-admin role',
    { role: '6' },
    OWNER
  )
})

test('status shows every setting and what no longer works', { skip }, async () => {
  const fields = async () => {
    const { embed } = await command('/birthday-admin status')
    return Object.fromEntries(embed.fields.map(({ name, value }) => [name, value]))
  }
  assert.deepEqual(await fields(), {
    Status: 'Off',
    Channel: 'None',
    Time: '09:00, America/New_York',
    Role: 'None',
    Ages: 'Shown for members who allow it',
  })
  await turnOn({ channelId: LOCKED, roleId: '11', showAge: false })
  assert.deepEqual(await fields(), {
    Status: 'On',
    Channel: `<#${LOCKED}> (doesn't let me post)`,
    Time: '09:00, America/New_York',
    Role: '<@&11> (is not below my role)',
    Ages: 'Hidden',
  })
  await turnOn({ channelId: '999', roleId: '998' })
  const { Channel, Role } = await fields()
  assert.deepEqual([Channel, Role], ['<#999> (was deleted)', '<@&998> (was deleted)'])
})

test('the sample post pings nobody and does not count as the post', { skip }, async () => {
  await assertPrivate(
    'Pick a channel first with `/birthday-admin channel`.',
    '/birthday-admin test'
  )
  await turnOn({ channelId: LOCKED })
  await assertPrivate(
    `I can't post in <#${LOCKED}>: it doesn't let me post.`,
    '/birthday-admin test'
  )
  await turnOn()
  await assertPrivate(`I sent a sample post to <#${CHANNEL}>.`, '/birthday-admin test')
  assert.equal(bot.posts[0].content, `Happy birthday <@${ADMIN}> (25)!`)
  assert.deepEqual(bot.posts[0].allowed_mentions, { parse: [] })
  assert.equal(await lastPost(), null)
})

test('timezones are suggested while typing', async () => {
  const suggest = async (value) => {
    bot.client.actions.InteractionCreate.handle({
      ...interactionData(ADMIN),
      type: 4,
      data: {
        id: '1',
        name: 'birthday-admin',
        type: 1,
        options: [
          { name: 'time', type: 1, options: [{ name: 'timezone', type: 3, value, focused: true }] },
        ],
      },
    })
    await settled()
    return bot.suggestions
  }
  assert.deepEqual(await suggest('new york'), ['America/New_York'])
  assert.deepEqual(await suggest('utc'), ['UTC'])
  assert.deepEqual(await suggest('Asia/Kolkata'), ['Asia/Kolkata'])
  assert.deepEqual(await suggest('nowhere'), [])
  assert.equal((await suggest('')).length, 25)
})

test('every command says so while MongoDB is down', async () => {
  await whileMongoIsDown(async () => {
    for (const path of [
      '/birthday show',
      '/birthday upcoming',
      '/birthday remove',
      '/birthday-admin status',
    ]) {
      await assertPrivate('Birthdays are unavailable right now. Try again later.', path)
    }
  })
})

test('the commands are for servers only, and the admin one needs Manage Server', () => {
  const [member, admin] = commands.map(({ data }) => data.toJSON())
  assert.deepEqual([member.contexts, admin.contexts], [[0], [0]])
  assert.equal(member.default_member_permissions, undefined)
  assert.equal(admin.default_member_permissions, String(Flags.ManageGuild))
})
