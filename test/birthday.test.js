const { mock, test } = require('node:test')
const assert = require('node:assert/strict')
const {
  skip,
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
  settled,
  turnOn,
  lastPost,
  bot,
} = require('../test-helpers/birthdayBot')
const mongoose = require('mongoose')
const { getSlowQueries } = require('../utils/database')
const { getBirthdayAsync, updateBirthdayAsync } = require('../utils/guildSettings')
const { runMigration } = require('../utils/migrateToMongoDB')
const birthdays = require('../utils/birthday')
const { runDueJobs, scheduleJob } = require('../utils/scheduler')
const Birthday = require('../models/Birthday')
const GuildSettings = require('../models/GuildSettings')
const SavedMemberRoles = require('../models/SavedMemberRoles')
const ScheduledJob = require('../models/ScheduledJob')

const DEFAULTS = {
  enabled: false,
  channelId: null,
  message: 'Happy birthday {users}!',
  hour: 9,
  timezone: 'America/New_York',
  roleId: null,
  showAge: true,
}

const at = (time) => mock.timers.setTime(Date.parse(time))

const storedBackup = () => JSON.parse(bot.backup)[GUILD]?.birthday
const born = (userId, month, day, extra) =>
  Birthday.create({ guildId: GUILD, userId, month, day, ...extra })
/** What the bot does in its next minute */
async function check() {
  await birthdays.syncPosts(bot.client)
  await runDueJobs(bot.client)
}
async function checkAt(time) {
  at(time)
  await check()
}
const contents = () => bot.posts.map(({ content }) => content)
const rolesOf = (userId = USER) => bot.discordRoles.get(userId) ?? []
const postJobs = () => ScheduledJob.find({ type: 'birthday-post' }).lean()
const leftAt = async (userId = USER) => (await Birthday.findOne({ guildId: GUILD, userId })).leftAt
async function leave(userId = USER) {
  bot.inDiscord.delete(userId)
  const data = { guild_id: GUILD, user: { id: userId } }
  bot.client.actions.GuildMemberRemove.handle(data, { status: 0 })
  await settled()
}
async function join(userId = USER) {
  bot.inDiscord.add(userId)
  bot.client.emit('guildMemberAdd', bot.guild.members._add(memberData(userId)))
  await settled()
}

test('birthdays are off by default, with the default settings', { skip }, async () => {
  assert.deepEqual(await getBirthdayAsync(GUILD), DEFAULTS)
  await GuildSettings.create({ guildId: GUILD })
  assert.deepEqual(await getBirthdayAsync(GUILD), DEFAULTS)
})

test('settings are stored one by one, next to the leveling backup', { skip }, async () => {
  bot.backup = JSON.stringify({ [GUILD]: { leveling: { xpMin: 3 } } })
  await updateBirthdayAsync(GUILD, { channelId: '5' })
  await updateBirthdayAsync(GUILD, { enabled: true })
  const expected = { ...DEFAULTS, channelId: '5', enabled: true }
  assert.deepEqual(await getBirthdayAsync(GUILD), expected)
  assert.deepEqual(storedBackup(), expected)
  assert.deepEqual(JSON.parse(bot.backup)[GUILD].leveling, { xpMin: 3 })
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
  bot.backup = JSON.stringify({ [GUILD]: { birthday } })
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

test('birthdays on the same day share one post that pings only them', { skip }, async () => {
  await turnOn()
  await born(USER, 6, 15)
  await born(FRIEND, 6, 15, { hidden: true })
  await born(ADMIN, 6, 16)
  await check()
  assert.deepEqual(bot.posts, [])
  await checkAt('2027-06-15T13:00:00Z')
  await checkAt('2027-06-15T13:01:00Z')
  assert.equal(bot.posts.length, 1)
  const [{ channelId, content, allowed_mentions }] = bot.posts
  assert.equal(channelId, CHANNEL)
  assert.equal(content, `Happy birthday <@${USER}> and <@${FRIEND}>!`)
  assert.deepEqual(allowed_mentions.users, [USER, FRIEND])
  assert.equal(allowed_mentions.parse, undefined)
  await checkAt('2027-06-16T13:00:00Z')
  assert.deepEqual(contents().slice(1), [`Happy birthday <@${ADMIN}>!`])
})

test('nothing is posted while birthdays are off or nobody has one', { skip }, async () => {
  await born(USER, 6, 15)
  await turnOn({ enabled: false })
  await checkAt('2027-06-15T13:00:00Z')
  await turnOn()
  await Birthday.deleteMany()
  await checkAt('2027-06-15T13:01:00Z')
  assert.deepEqual([bot.posts, bot.warnings, bot.errors], [[], [], []])
})

test('the post follows daylight saving', { skip }, async () => {
  await turnOn()
  await born(USER, 3, 13)
  await born(FRIEND, 3, 14)
  await checkAt('2027-03-13T13:59:00Z')
  assert.equal(bot.posts.length, 0)
  await checkAt('2027-03-13T14:00:00Z')
  assert.equal(bot.posts.length, 1)
  await checkAt('2027-03-14T12:59:00Z')
  assert.equal(bot.posts.length, 1)
  await checkAt('2027-03-14T13:00:00Z')
  assert.equal(bot.posts.length, 2)
})

test('February 29 is posted on February 28 in other years', { skip }, async () => {
  await turnOn()
  await born(USER, 2, 29)
  await checkAt('2027-02-28T15:00:00Z')
  await checkAt('2027-03-01T15:00:00Z')
  await checkAt('2028-02-28T15:00:00Z')
  assert.equal(bot.posts.length, 1)
  await checkAt('2028-02-29T15:00:00Z')
  assert.equal(bot.posts.length, 2)
})

test(
  'turning birthdays on late posts at once, and off and on posts nothing',
  { skip },
  async () => {
    await born(USER, 6, 15)
    at('2027-06-15T20:00:00Z')
    await turnOn()
    await check()
    assert.equal(bot.posts.length, 1)
    await turnOn({ enabled: false })
    await check()
    await turnOn()
    await check()
    assert.equal(bot.posts.length, 1)
  }
)

test('moving the time moves the next post, but never repeats a day', { skip }, async () => {
  await turnOn()
  await born(USER, 6, 15)
  await born(FRIEND, 6, 16)
  await check()
  await updateBirthdayAsync(GUILD, { hour: 11 })
  // The job of 9 AM is due before the bot moved it
  at('2027-06-15T13:00:00Z')
  await runDueJobs(bot.client)
  assert.equal(bot.posts.length, 0)
  await check()
  assert.equal((await postJobs())[0].runAt.toISOString(), '2027-06-15T15:00:00.000Z')
  await checkAt('2027-06-15T15:00:00Z')
  assert.equal(bot.posts.length, 1)

  await updateBirthdayAsync(GUILD, { hour: 20 })
  await checkAt('2027-06-16T00:00:00Z')
  assert.equal(bot.posts.length, 1)
  // It is still June 15 in Honolulu, and already June 16 in Tokyo
  await updateBirthdayAsync(GUILD, { hour: 0, timezone: 'Pacific/Honolulu' })
  await check()
  assert.equal(bot.posts.length, 1)
  await updateBirthdayAsync(GUILD, { timezone: 'Asia/Tokyo' })
  await check()
  assert.equal(bot.posts.length, 2)
  await updateBirthdayAsync(GUILD, { timezone: 'America/New_York' })
  await checkAt('2027-06-16T13:00:00Z')
  assert.equal(bot.posts.length, 2)
  assert.equal((await postJobs()).length, 1)
})

test(
  'after downtime the post is late on the same day, and skipped on the next',
  { skip },
  async () => {
    await turnOn()
    await born(USER, 6, 15)
    await born(FRIEND, 6, 16)
    await check()
    at('2027-06-16T03:59:00Z')
    await runDueJobs(bot.client)
    assert.equal(bot.posts.length, 1)
    await check()
    // Down for all of June 16
    at('2027-06-17T04:00:00Z')
    await runDueJobs(bot.client)
    await check()
    assert.equal(bot.posts.length, 1)
    assert.equal((await postJobs())[0].data.date, '2027-06-17')
  }
)

test('two jobs for the same day post once', { skip }, async () => {
  await turnOn()
  await born(USER, 6, 15)
  at('2027-06-15T13:00:00Z')
  const job = {
    type: 'birthday-post',
    guildId: GUILD,
    runAt: new Date(),
    data: { date: '2027-06-15' },
  }
  await Promise.all(Array.from({ length: 10 }, () => scheduleJob(job)))
  await Promise.all(Array.from({ length: 10 }, () => runDueJobs(bot.client)))
  assert.equal(bot.posts.length, 1)
})

test(
  'a failed send is retried with the same nonce, and given up after 3 retries',
  { skip },
  async () => {
    await turnOn({ roleId: BIRTHDAY_ROLE })
    await born(USER, 6, 15)
    await born(FRIEND, 6, 16)
    bot.sendErrors = [new Error('Discord is down')]
    await checkAt('2027-06-15T13:00:00Z')
    assert.deepEqual([bot.posts.length, await lastPost(), rolesOf()], [0, null, []])
    await checkAt('2027-06-15T13:01:00Z')
    assert.deepEqual([bot.posts.length, await lastPost()], [1, '2027-06-15'])
    assert.deepEqual([bot.posts[0].nonce, bot.posts[0].enforce_nonce], [`${GUILD}06-15`, true])

    bot.sendErrors = Array.from({ length: 4 }, () => new Error('Discord is down'))
    for (let minute = 10; minute < 20; minute++) await checkAt(`2027-06-16T13:${minute}:00Z`)
    assert.equal(bot.posts.length, 1)
    assert.equal(bot.sendErrors.length, 0)
    assert.equal(bot.errors.length, 1)
    assert.deepEqual((await postJobs()).map(({ data }) => data.date).sort(), [
      '2027-06-16',
      '2027-06-17',
    ])
    // The failed job is cleaned up with the next plan
    await checkAt('2027-06-17T13:00:00Z')
    await check()
    assert.deepEqual(
      (await postJobs()).map(({ data }) => data.date),
      ['2027-06-18']
    )
  }
)

test('a crash after claiming the day posts nothing more that day', { skip }, async () => {
  await turnOn()
  await born(USER, 6, 15)
  await check()
  await GuildSettings.updateOne({ guildId: GUILD }, { lastBirthdayPost: '2027-06-15' })
  await ScheduledJob.updateMany({}, { status: 'running', attempts: 1 })
  await checkAt('2027-06-15T13:05:00Z')
  await check()
  assert.equal(bot.posts.length, 0)
  assert.equal((await postJobs())[0].data.date, '2027-06-16')
})

test('ages are shown only if the member and the server allow it', () => {
  const settings = { ...DEFAULTS, message: '{users} in {guild}' }
  const birthday = { userId: USER, month: 6, day: 15, year: 2000, showAge: true }
  const post = (changes, extra) =>
    birthdays.buildPost(
      bot.guild,
      { ...settings, ...changes },
      [{ ...birthday, ...extra }],
      '2027-06-15'
    ).content
  assert.equal(post(), `<@${USER}> (27) in Test server`)
  for (const hidden of [
    post({ showAge: false }),
    post({}, { showAge: false }),
    post({}, { year: null }),
  ]) {
    assert.equal(hidden, `<@${USER}> in Test server`)
  }
})

test('a post lists as many names as fit, and pings only those', () => {
  const many = (length) =>
    Array.from({ length }, (_, i) => ({ userId: String(10n ** 18n + BigInt(i)), showAge: false }))
  const build = (count, message = DEFAULTS.message) =>
    birthdays.buildPost(bot.guild, { ...DEFAULTS, message }, many(count), '2027-06-15')

  assert.match(build(3).content, /^Happy birthday <@\d+>, <@\d+> and <@\d+>!$/)
  assert.equal(build(1, 'Party time').content, 'Party time\n<@1000000000000000000>')
  for (const [count, message] of [
    [150, DEFAULTS.message],
    [150, `${'x'.repeat(990)} {users}`],
    [1, '{users}'.repeat(142)],
  ]) {
    const { content, allowedMentions } = build(count, message)
    assert.ok(content.length <= 2000)
    assert.ok(allowedMentions.users.length <= 100)
    if (count > 1) {
      const shown = content.match(/<@\d+>/g)
      assert.equal(shown.length, allowedMentions.users.length)
      assert.ok(content.includes(` and ${count - shown.length} more`))
    }
  }
})

test(
  'a deleted or locked channel is skipped with a warning, and the role is given',
  { skip },
  async () => {
    await born(USER, 6, 15)
    await born(FRIEND, 6, 16)
    await turnOn({ channelId: LOCKED, roleId: BIRTHDAY_ROLE })
    await checkAt('2027-06-15T13:00:00Z')
    assert.deepEqual(rolesOf(USER), [BIRTHDAY_ROLE])
    await turnOn({ channelId: '999' })
    await checkAt('2027-06-16T13:00:00Z')
    assert.deepEqual(bot.posts, [])
    assert.deepEqual(rolesOf(FRIEND), [BIRTHDAY_ROLE])
    assert.deepEqual(bot.warnings, [
      "Birthday post skipped: the channel doesn't let me post",
      'Birthday post skipped: the channel was deleted',
    ])
  }
)

test(
  'the birthday role is removed after 24 hours, even if the setting changed',
  { skip },
  async () => {
    await turnOn({ roleId: BIRTHDAY_ROLE })
    await born(USER, 6, 15)
    await checkAt('2027-06-15T13:00:00Z')
    assert.deepEqual(rolesOf(), [BIRTHDAY_ROLE])
    await updateBirthdayAsync(GUILD, { roleId: null, enabled: false })
    await checkAt('2027-06-16T12:59:00Z')
    assert.deepEqual(rolesOf(), [BIRTHDAY_ROLE])
    await checkAt('2027-06-16T13:00:00Z')
    assert.deepEqual(rolesOf(), [])
  }
)

test('a member who already had the role keeps it', { skip }, async () => {
  await turnOn({ roleId: BIRTHDAY_ROLE })
  await born(USER, 6, 15)
  bot.discordRoles.set(USER, [BIRTHDAY_ROLE])
  await checkAt('2027-06-15T13:00:00Z')
  await checkAt('2027-06-17T13:00:00Z')
  assert.deepEqual(rolesOf(), [BIRTHDAY_ROLE])
})

test(
  'a role that can not be given is skipped, and only an unclear error keeps its removal',
  { skip },
  async (t) => {
    for (const [userId, day, roleId] of [
      [USER, 15, '11'],
      [FRIEND, 16, '4'],
      [ADMIN, 17, '999'],
      [OWNER, 18, BIRTHDAY_ROLE],
    ]) {
      await born(userId, 6, day)
      await turnOn({ roleId })
      if (roleId === BIRTHDAY_ROLE) {
        t.mock.method(bot.client.rest, 'put', async () => {
          throw new Error('Missing Permissions')
        })
      }
      await checkAt(`2027-06-${day}T13:00:00Z`)
    }
    assert.equal(bot.posts.length, 4)
    assert.deepEqual(bot.warnings, [
      'Birthday role skipped: it is not below my role',
      'Birthday role skipped: it is managed by an integration',
      'Birthday role skipped: it was deleted',
      'Birthday role failed',
    ])
    // Discord can give a role and still answer with an error
    const removals = await ScheduledJob.find({ type: 'birthday-role-removal' })
    assert.deepEqual(
      removals.map(({ data }) => data),
      [{ userId: OWNER, roleId: BIRTHDAY_ROLE }]
    )
  }
)

test('a role that can not be removed is tried again until it is gone', { skip }, async (t) => {
  await turnOn({ roleId: BIRTHDAY_ROLE })
  await born(USER, 6, 15)
  await checkAt('2027-06-15T13:00:00Z')
  const { mock: refused } = t.mock.method(bot.client.rest, 'delete', async () => {
    throw new Error('Discord is down')
  })
  for (let hour = 13; hour < 20; hour++) await checkAt(`2027-06-16T${hour}:00:00Z`)
  assert.equal(refused.callCount(), 7)
  assert.deepEqual(rolesOf(), [BIRTHDAY_ROLE])
  refused.restore()
  await checkAt('2027-06-16T20:00:00Z')
  assert.deepEqual(rolesOf(), [])
  assert.equal(await ScheduledJob.countDocuments({ type: 'birthday-role-removal' }), 0)
  assert.ok(!bot.warnings.join().includes(USER))
  assert.deepEqual(bot.errors, [])
})

test('a birthday corrected to the next day keeps the role for 24 hours', { skip }, async () => {
  await turnOn({ roleId: BIRTHDAY_ROLE })
  await born(USER, 6, 15)
  await checkAt('2027-06-15T13:00:30Z')
  await Birthday.updateOne({ userId: USER }, { day: 16 })
  // The first removal is due 30 seconds after the second post
  await checkAt('2027-06-16T13:00:00Z')
  await checkAt('2027-06-16T13:01:00Z')
  await checkAt('2027-06-17T12:59:00Z')
  assert.deepEqual([bot.posts.length, rolesOf()], [2, [BIRTHDAY_ROLE]])
  await checkAt('2027-06-17T13:01:00Z')
  assert.deepEqual(rolesOf(), [])
})

test('the slow query list leaves out everything that shows a birthday', { skip }, async (t) => {
  const { db } = mongoose.connection
  t.after(() => db.command({ profile: 0 }))
  const names = ['birthdays', 'scheduledjobs', 'savedmemberroles', 'guildsettings']
  for (const name of names) {
    await db.collection(name).insertOne({ guildId: 'slow', userId: 'slow', type: 'slow' })
  }
  await db.command({ profile: 1, slowms: 100 })
  await Promise.all(
    names.map((name) =>
      db.collection(name).findOne({ $where: 'this.guildId !== "slow" || sleep(150) || true' })
    )
  )
  const found = await getSlowQueries()
  assert.deepEqual([...new Set(found.map(({ ns }) => ns.split('.')[1]))], ['guildsettings'])
})

test('a role that autorole saved for a member who left is not given back', { skip }, async () => {
  await turnOn({ roleId: BIRTHDAY_ROLE })
  await born(USER, 6, 15)
  await checkAt('2027-06-15T13:00:00Z')
  await leave()
  await SavedMemberRoles.create({ guildId: GUILD, userId: USER, roleIds: [BIRTHDAY_ROLE, '6'] })
  await checkAt('2027-06-16T13:00:00Z')
  assert.deepEqual([...(await SavedMemberRoles.findOne()).roleIds], ['6'])
  assert.deepEqual(bot.errors, [])
})

test('members who left are not celebrated, and return with their birthday', { skip }, async () => {
  await turnOn()
  await born(USER, 6, 15)
  await leave()
  const left = await leftAt()
  assert.equal(left.toISOString(), '2027-06-15T12:00:00.000Z')
  assert.equal(await birthdays.findBirthday({ guildId: GUILD, userId: USER }), null)
  assert.deepEqual(await birthdays.getUpcoming(GUILD, '2027-06-15'), [])
  await checkAt('2027-06-15T13:00:00Z')
  assert.equal(bot.posts.length, 0)
  await birthdays.catchUp(bot.client)
  assert.deepEqual(await leftAt(), left, 'the 30 days do not start again')
  await join()
  assert.equal(await leftAt(), null)
})

test('leaving and joining while offline is noticed at startup', { skip }, async () => {
  await turnOn()
  await born(USER, 6, 15)
  await born(FRIEND, 6, 15, { leftAt: new Date() })
  await Birthday.create({ guildId: '2000', userId: USER, month: 6, day: 15 })
  bot.inDiscord.delete(USER)
  bot.guild.members.cache.delete(USER)
  await checkAt('2027-06-15T13:00:00Z')
  assert.deepEqual(contents(), [`Happy birthday <@${FRIEND}>!`])
  await birthdays.catchUp(bot.client)
  assert.ok(await leftAt(USER))
  assert.equal(await leftAt(FRIEND), null)
  assert.ok((await Birthday.findOne({ guildId: '2000' })).leftAt)
})

test('a removed bot stops its jobs, and keeps the birthdays if it returns', { skip }, async () => {
  await turnOn({ roleId: BIRTHDAY_ROLE })
  await born(USER, 6, 15)
  await born(FRIEND, 6, 20)
  await checkAt('2027-06-15T13:00:00Z')
  await check()
  bot.client.guilds.cache.delete(GUILD)
  bot.client.emit('guildDelete', bot.guild)
  await settled()
  await check()
  assert.equal(await ScheduledJob.countDocuments({ type: /^birthday/ }), 0)
  assert.ok(await leftAt(FRIEND))

  bot.inDiscord.delete(FRIEND)
  bot.guild = bot.client.guilds._add({ ...guildData(), members: [memberData(BOT, ['10'])] })
  bot.client.emit('guildCreate', bot.guild)
  await settled()
  assert.equal(await leftAt(USER), null)
  assert.ok(await leftAt(FRIEND))
})

test('the upcoming list starts today, wraps around and has 10 entries', { skip }, async () => {
  const dates = [
    [6, 14],
    [6, 15],
    [12, 31],
    [1, 1],
    [2, 29],
    [7, 1],
    [6, 20],
    [8, 1],
    [9, 1],
    [10, 1],
    [11, 1],
    [3, 1],
  ]
  for (const [i, [month, day]] of dates.entries()) await born(String(400 + i), month, day)
  await born('450', 6, 15, { hidden: true })
  const upcoming = await birthdays.getUpcoming(GUILD, '2027-06-15')
  assert.deepEqual(
    upcoming.map(({ month, day }) => `${month}-${day}`),
    ['6-15', '6-20', '7-1', '8-1', '9-1', '10-1', '11-1', '12-31', '1-1', '2-29']
  )
})
