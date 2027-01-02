const { test } = require('node:test')
const assert = require('node:assert/strict')
// First, because it replaces the logger and picks the database
const {
  skip,
  GUILD,
  settings,
  bot,
  HELPER_ROLE,
  REPORT_ROLE,
  supportType,
  reportType,
  say,
  setUp,
  SUPPORT,
  REPORTS,
  settled,
  command,
  id,
  role,
  LOBBY,
  ARCHIVE,
  LOCKED,
  whileMongoIsDown,
  CHAT,
  UNAVAILABLE,
  postPanel,
  panels,
  discordError,
  NOW,
  outage,
  at,
  fieldsOf,
} = require('../test-helpers/ticketBot')
const { updateTicketsAsync } = require('../utils/guildSettings')
const { runMigration } = require('../utils/migrateToMongoDB')
const { runDueJobs } = require('../utils/scheduler')
const GuildSettings = require('../models/GuildSettings')
const ScheduledJob = require('../models/ScheduledJob')
const { PermissionFlagsBits: Flags, RESTJSONErrorCodes: Codes } = require('discord.js')

const DEFAULTS = {
  types: [],
  panelChannelId: null,
  panelMessageId: null,
  panelPostedChannelId: null,
  panelTitle: 'Need help?',
  panelDescription: 'Open a private ticket with our staff.',
  panelProblem: null,
  transcriptChannelId: null,
  maxOpenPerMember: 1,
  autoCloseDays: 7,
  nextNumber: 1,
}

const cantUse = (channelId, permissions) =>
  `I can't use <#${channelId}>, because I need these permissions there: ${permissions}.`

// Settings

test('tickets are off until an admin adds a type', { skip }, async () => {
  assert.deepEqual(await settings(), DEFAULTS)
  await GuildSettings.create({ guildId: GUILD })
  assert.deepEqual(await settings(), DEFAULTS)
})

test('admins add, change and remove types', { skip }, async () => {
  const added = await say('ticket-settings type-add', {
    name: ' Support ',
    'staff-role': HELPER_ROLE,
    description: 'Questions',
    emoji: '🛟',
  })
  assert.equal(
    added,
    `Added **Support**, answered by <@&${HELPER_ROLE}>. Post the message members click with \`/ticket-settings panel\`.`
  )
  await say('ticket-settings type-add', { name: 'Reports', 'staff-role': REPORT_ROLE })
  const [support, reports] = (await settings()).types
  assert.match(support.id, /^[0-9a-f]{8,}$/)
  assert.notEqual(support.id, reports.id)
  assert.deepEqual(support, {
    ...supportType,
    id: support.id,
    description: 'Questions',
    emoji: '🛟',
  })
  assert.deepEqual(reports, { ...reportType, id: reports.id })

  const edit = (values) => say('ticket-settings type-edit', values)
  assert.equal(await edit({ type: support.id }), 'Give at least one option to change.')
  assert.equal(await edit({ type: support.id, name: 'Help' }), 'Saved **Help**.')
  // The name works too, for admins who type it without picking a suggestion
  await edit({ type: 'Help', description: 'Ask us', emoji: '❓' })
  assert.deepEqual((await settings()).types, [
    { ...support, name: 'Help', description: 'Ask us', emoji: '❓' },
    reports,
  ])

  assert.equal(
    await say('ticket-settings type-remove', { type: support.id }),
    'Removed **Help**. Its open tickets stay open, and only members with Manage Server can work on them.'
  )
  assert.deepEqual((await settings()).types, [reports])
  assert.deepEqual(JSON.parse(bot.backup)[GUILD].tickets.types, [reports])
  for (const path of ['type-edit', 'type-remove']) {
    assert.equal(
      await say(`ticket-settings ${path}`, { type: support.id }),
      "That ticket type doesn't exist. Pick one from the list."
    )
  }
})

test('types have limits on their number, name, role and emoji', { skip }, async () => {
  const add = (values) =>
    say('ticket-settings type-add', { name: 'Support', 'staff-role': HELPER_ROLE, ...values })
  assert.equal(await add({ name: '  ' }), "The name can't be empty.")
  assert.equal(await add({ 'staff-role': GUILD }), "The staff role can't be @everyone.")
  const badEmoji = "I can't use that emoji. Pick a standard one or one from this server."
  assert.equal(await add({ emoji: 'nope' }), badEmoji)
  await setUp({ types: Array.from({ length: 9 }, (_, i) => ({ ...supportType, id: `t${i}` })) })
  assert.match(await add(), /^Added /)
  assert.equal(await add(), 'You can have up to 10 ticket types. Remove one first.')
  assert.equal((await settings()).types.length, 10)
  const edit = (values) => say('ticket-settings type-edit', { type: 't1', ...values })
  assert.equal(await edit({ name: ' ' }), "The name can't be empty.")
  assert.equal(await edit({ emoji: 'nope' }), badEmoji)
})

test('changes to two types at the same moment are both kept', { skip }, async () => {
  await setUp({ types: [supportType, reportType] })
  const edit = (values) => command('ticket-settings type-edit', values, { isWaiting: false })
  edit({ type: SUPPORT, name: 'Help' })
  edit({ type: REPORTS, name: 'Safety' })
  command(
    'ticket-settings staff-role',
    { type: SUPPORT, action: 'add', role: REPORT_ROLE },
    { isWaiting: false }
  )
  await settled()
  const [first, second] = (await settings()).types
  assert.deepEqual([first.name, second.name], ['Help', 'Safety'])
  assert.deepEqual(first.staffRoleIds, [HELPER_ROLE, REPORT_ROLE])
})

test('admins add and remove staff roles', { skip }, async () => {
  await setUp({ types: [{ ...supportType, staffRoleIds: [HELPER_ROLE, id(77)] }] })
  const change = (action, roleId) =>
    say('ticket-settings staff-role', { type: SUPPORT, action, role: roleId })
  const roles = async () => (await settings()).types[0].staffRoleIds
  assert.equal(
    await change('add', REPORT_ROLE),
    `Members with <@&${REPORT_ROLE}> can answer **Support** tickets.`
  )
  assert.deepEqual(await roles(), [HELPER_ROLE, REPORT_ROLE], 'the deleted role is gone too')
  await change('add', REPORT_ROLE)
  assert.deepEqual(await roles(), [HELPER_ROLE, REPORT_ROLE])
  assert.equal(await change('add', GUILD), "The staff role can't be @everyone.")
  assert.equal(
    await change('remove', REPORT_ROLE),
    `Members with <@&${REPORT_ROLE}> can no longer answer **Support** tickets.`
  )
  assert.equal(
    await change('remove', HELPER_ROLE),
    `Members with <@&${HELPER_ROLE}> can no longer answer **Support** tickets. No staff role is left, so members can't open this type.`
  )
  assert.deepEqual(await roles(), [])
})

test('a type has up to 10 staff roles', { skip }, async () => {
  const staffRoleIds = Array.from({ length: 10 }, (_, i) => id(20 + i))
  for (const roleId of staffRoleIds) bot.guild.roles._add(role(roleId, 1))
  await setUp({ types: [{ ...supportType, staffRoleIds }] })
  assert.equal(
    await say('ticket-settings staff-role', { type: SUPPORT, action: 'add', role: HELPER_ROLE }),
    'A type can have up to 10 staff roles. Remove one first.'
  )
  assert.deepEqual((await settings()).types[0].staffRoleIds, staffRoleIds)
})

test('admins set the transcript channel, the limit and automatic closing', { skip }, async () => {
  const transcripts = (values) => say('ticket-settings transcripts', values)
  assert.equal(await transcripts({ channel: ARCHIVE }), `Transcripts go to <#${ARCHIVE}>.`)
  assert.equal((await settings()).transcriptChannelId, ARCHIVE)
  assert.equal(await transcripts({ channel: LOCKED }), cantUse(LOCKED, 'Attach Files'))
  assert.equal((await settings()).transcriptChannelId, ARCHIVE)
  assert.equal(
    await transcripts({ channel: LOBBY }),
    `Transcripts go to <#${LOBBY}>. Everyone can see that channel, so pick a private one if your tickets are private.`
  )
  assert.equal(await transcripts({}), 'Transcripts are off.')
  assert.equal((await settings()).transcriptChannelId, null)

  const limit = (count) => say('ticket-settings limit', { count })
  assert.equal(await limit(5), 'Members can have 5 open tickets.')
  assert.equal(await limit(1), 'Members can have 1 open ticket.')
  const autoClose = (days) => say('ticket-settings auto-close', { days })
  assert.equal(
    await autoClose(30),
    'Tickets close after 30 days without a message, with a warning 24 hours before.'
  )
  assert.equal(
    await autoClose(1),
    'Tickets close after 1 day without a message, with a warning 12 hours before.'
  )
  assert.equal((await settings()).autoCloseDays, 1)
  assert.equal(await autoClose(0), 'Inactive tickets stay open.')
  assert.deepEqual(await settings(), { ...DEFAULTS, autoCloseDays: 0 })
})

test('types are suggested by name', { skip }, async () => {
  await setUp({ types: [supportType, reportType] })
  const options = { focused: 'type' }
  await command('ticket-settings type-remove', { type: 'REP' }, options)
  assert.deepEqual(
    bot.suggestions.map(({ name, value }) => [name, value]),
    [['Reports', REPORTS]]
  )
  await command('ticket-settings staff-role', { type: '' }, options)
  assert.equal(bot.suggestions.length, 2)
  await whileMongoIsDown(() => command('ticket-settings type-edit', { type: '' }, options))
  assert.deepEqual(bot.suggestions, [])
})

test('the settings command says so while MongoDB is down', { skip }, async () => {
  await whileMongoIsDown(async () => {
    for (const [path, values] of [
      ['status', {}],
      ['type-add', { name: 'Support', 'staff-role': HELPER_ROLE }],
      ['type-edit', { type: SUPPORT, name: 'Help' }],
      ['type-remove', { type: SUPPORT }],
      ['staff-role', { type: SUPPORT, action: 'add', role: HELPER_ROLE }],
      ['panel', { channel: CHAT }],
      ['transcripts', {}],
      ['limit', { count: 2 }],
      ['auto-close', { days: 2 }],
    ]) {
      assert.equal(await say(`ticket-settings ${path}`, values), UNAVAILABLE, path)
    }
  })
})

test('ticket settings survive the migration from JSON', { skip }, async () => {
  const tickets = { ...DEFAULTS, types: [supportType], maxOpenPerMember: 3, nextNumber: 12 }
  bot.backup = JSON.stringify({ [GUILD]: { tickets } })
  await runMigration()
  assert.deepEqual(await settings(), tickets)
})

test('the settings command needs Manage Server and works only in servers', () => {
  const data = bot.client.commands.get('ticket-settings').data.toJSON()
  assert.equal(data.default_member_permissions, String(Flags.ManageGuild))
  assert.deepEqual(data.contexts, [0])
})

// The panel

const ONLY_MANAGERS =
  'Anyone who can manage threads in that channel can also see every ticket, so check who can.'

const requestPanel = async () => {
  await ScheduledJob.create({ type: 'ticket-panel', guildId: GUILD, runAt: new Date() })
  await runDueJobs(bot.client)
}

test('the panel has a button for one type and a dropdown for several', { skip }, async () => {
  await setUp({ types: [{ ...supportType, emoji: '🛟' }] })
  assert.equal(
    await postPanel({ title: 'Ask us', description: 'We are here.' }),
    `Posted the ticket panel in <#${CHAT}>. ${ONLY_MANAGERS}`
  )
  const [panel] = panels()
  assert.equal(panel.channelId, CHAT)
  assert.deepEqual(panel.embeds, [
    { title: 'Ask us', description: 'We are here.', color: 0x5865f2 },
  ])
  assert.deepEqual(panel.components, [
    {
      type: 1,
      components: [
        {
          type: 2,
          style: 1,
          label: 'Support',
          custom_id: `ticket:open:${SUPPORT}`,
          emoji: { name: '🛟' },
        },
      ],
    },
  ])
  const saved = await settings()
  assert.deepEqual(
    [saved.panelChannelId, saved.panelMessageId, saved.panelTitle, saved.panelDescription],
    [CHAT, panel.id, 'Ask us', 'We are here.']
  )

  await say('ticket-settings type-add', {
    name: 'Reports',
    'staff-role': REPORT_ROLE,
    description: 'Report someone',
  })
  const [
    {
      components: [
        {
          components: [dropdown],
        },
      ],
      id: panelId,
    },
  ] = panels()
  assert.equal(panelId, panel.id, 'the post was changed, not replaced')
  const [, reports] = (await settings()).types
  assert.deepEqual(dropdown, {
    type: 3,
    custom_id: 'ticket:open',
    placeholder: 'Pick what your ticket is about',
    options: [
      { label: 'Support', value: SUPPORT, emoji: { name: '🛟' } },
      { label: 'Reports', value: reports.id, description: 'Report someone' },
    ],
  })
  await say('ticket-settings type-remove', { type: SUPPORT })
  await say('ticket-settings type-remove', { type: reports.id })
  assert.deepEqual(panels()[0].components, [], 'nothing to click without types')
})

test(
  'the panel moves to another channel, and is posted again if it was deleted',
  { skip },
  async () => {
    await setUp()
    await postPanel()
    assert.equal(
      await postPanel({ channel: LOBBY }),
      `Moved the ticket panel to <#${LOBBY}>. ${ONLY_MANAGERS}`
    )
    assert.deepEqual(
      panels().map(({ channelId }) => channelId),
      [LOBBY]
    )
    assert.equal(
      await postPanel({ channel: LOBBY, title: 'New title' }),
      `Updated the ticket panel in <#${LOBBY}>. ${ONLY_MANAGERS}`
    )
    assert.equal(panels()[0].embeds[0].title, 'New title')
    bot.posts.clear()
    assert.match(await postPanel({ channel: LOBBY }), /^Posted /)
    assert.equal((await settings()).panelMessageId, panels()[0].id)
  }
)

test('a panel that cannot work is refused, and nothing is saved', { skip }, async () => {
  assert.equal(await postPanel(), 'Add a ticket type first with `/ticket-settings type-add`.')
  await setUp()
  assert.equal(await postPanel({ channel: LOCKED }), cantUse(LOCKED, 'Create Private Threads'))
  assert.equal(await postPanel({ title: ' ' }), "The title can't be empty.")
  assert.deepEqual(await settings(), { ...DEFAULTS, types: [supportType] })
  assert.equal(bot.posts.size, 0)
})

test('the admin reads why Discord refused the panel', { skip }, async () => {
  await setUp()
  bot.refuse = (call) => call.startsWith('post /channels') && discordError(Codes.MissingPermissions)
  const cantPost = `I can't post the panel in <#${CHAT}>. Check my permissions there.`
  assert.equal(await postPanel(), cantPost)
  assert.equal((await settings()).panelProblem, cantPost.replace(`<#${CHAT}>`, '#channel500'))
  bot.refuse = () => {}
  await postPanel()
  assert.equal((await settings()).panelProblem, null)
  bot.refuse = (call) =>
    call.startsWith('patch /channels') && discordError(Codes.InvalidFormBodyOrContentType)
  assert.equal(
    await say('ticket-settings type-edit', { type: SUPPORT, name: 'Help' }),
    "Saved **Help**. The panel didn't change: Discord didn't accept it. Check the emoji of each ticket type."
  )
})

test('the web panel posts, moves and removes the panel', { skip }, async () => {
  await setUp({ panelChannelId: CHAT })
  await requestPanel()
  const first = panels()[0]
  assert.equal((await settings()).panelMessageId, first.id)
  // The web panel only changes the channel, and the bot finds the old post
  await updateTicketsAsync(GUILD, { panelChannelId: LOBBY })
  await requestPanel()
  const [moved, ...rest] = panels()
  assert.deepEqual([moved.channelId, rest], [LOBBY, []])
  assert.equal((await settings()).panelMessageId, moved.id)

  await updateTicketsAsync(GUILD, { panelChannelId: LOCKED })
  await requestPanel()
  const blocked = await settings()
  assert.equal(
    blocked.panelProblem,
    "I can't use #channel503, because I need these permissions there: Create Private Threads."
  )
  assert.deepEqual(
    [blocked.panelMessageId, bot.posts.size],
    [moved.id, 1],
    'the old post still works'
  )
  await updateTicketsAsync(GUILD, { panelChannelId: id(999) })
  await requestPanel()
  assert.equal((await settings()).panelProblem, "I can't use that channel, because it was deleted.")

  await updateTicketsAsync(GUILD, { panelChannelId: null })
  await requestPanel()
  const removed = await settings()
  assert.deepEqual([removed.panelMessageId, removed.panelProblem, bot.posts.size], [null, null, 0])
})

test('a panel that keeps failing tells the web panel', { skip }, async () => {
  await setUp({ panelChannelId: CHAT })
  bot.refuse = (call) => call.startsWith('post /channels') && outage()
  await requestPanel()
  for (let i = 1; i < 3; i++) {
    at(NOW + i * 30 * 1000)
    await runDueJobs(bot.client)
  }
  assert.equal((await settings()).panelProblem, null)
  at(NOW + 90 * 1000)
  await runDueJobs(bot.client)
  assert.equal((await settings()).panelProblem, UNAVAILABLE)
})

test('the status shows every setting and every problem', { skip }, async () => {
  const status = async () => {
    const from = bot.replies.length
    await command('ticket-settings status')
    const answers = bot.replies.slice(from)
    assert.ok(answers.every(({ isPrivate }) => isPrivate))
    return answers.map(({ embed }) => embed)
  }
  const [empty, noTypes] = await status()
  assert.equal(empty.description, '**Need help?**\nOpen a private ticket with our staff.')
  assert.deepEqual(fieldsOf(empty), {
    Panel: 'Not posted',
    Transcripts: 'Off',
    'Open tickets per member': '1',
    'Automatic closing': 'After 7 days without a message, with a warning 24 hours before',
  })
  assert.equal(noTypes.description, 'None. Members can only open tickets after you add a type.')

  await setUp({
    types: [
      {
        ...supportType,
        emoji: '🛟',
        description: 'Questions',
        staffRoleIds: [HELPER_ROLE, id(77)],
      },
      { ...reportType, staffRoleIds: [id(78)] },
    ],
    transcriptChannelId: LOCKED,
    autoCloseDays: 0,
  })
  await postPanel()
  // The bot can only ping a role that allows it, or with Mention Everyone
  const everyone = bot.guild.roles.cache.get(GUILD)
  everyone.permissions = everyone.permissions.remove(Flags.MentionEveryone)
  const [general, types] = await status()
  const { panelMessageId } = await settings()
  const link = `[Open post](https://discord.com/channels/${GUILD}/${CHAT}/${panelMessageId})`
  assert.deepEqual(fieldsOf(general), {
    Panel: `<#${CHAT}>, ${link}`,
    Transcripts: `<#${LOCKED}>\n⚠️ ${cantUse(LOCKED, 'Attach Files')} Tickets can't be closed until this works.`,
    'Open tickets per member': '1',
    'Automatic closing': 'Off',
  })
  assert.deepEqual(fieldsOf(types), {
    '🛟 Support': [
      'Questions',
      `Staff: <@&${HELPER_ROLE}>, <@&${id(77)}> (deleted)`,
      `⚠️ I can't ping <@&${HELPER_ROLE}>, so its members don't see new tickets. Allow everyone to mention it, or give me Mention Everyone.`,
    ].join('\n'),
    Reports: [
      `Staff: <@&${id(78)}> (deleted)`,
      "⚠️ No staff role is left, so members can't open this type.",
    ].join('\n'),
  })

  bot.posts.clear()
  const [afterDelete] = await status()
  assert.equal(
    fieldsOf(afterDelete).Panel,
    `<#${CHAT}>\n⚠️ The post was deleted. Post it again with \`/ticket-settings panel\`.`
  )
  await updateTicketsAsync(GUILD, { panelChannelId: id(999), panelProblem: 'Anything' })
  assert.match(fieldsOf((await status())[0]).Panel, /because it was deleted\.$/)
})

test('the status warns about staff roles that are too large for a ticket', { skip }, async () => {
  await setUp({
    types: [
      { ...supportType, staffRoleIds: [HELPER_ROLE, REPORT_ROLE] },
      { ...reportType, staffRoleIds: [REPORT_ROLE] },
    ],
  })
  const typeFields = async () => {
    await command('ticket-settings status')
    return fieldsOf(bot.replies.at(-1).embed)
  }
  bot.memberCounts = { [HELPER_ROLE]: 100, [REPORT_ROLE]: 99 }
  assert.deepEqual(await typeFields(), {
    Support: [
      `Staff: <@&${HELPER_ROLE}> (100+ members), <@&${REPORT_ROLE}>`,
      "⚠️ Discord doesn't add roles with 100 or more members to tickets, so those members don't see new ones. Use smaller roles.",
    ].join('\n'),
    Reports: `Staff: <@&${REPORT_ROLE}>`,
  })

  bot.refuse = (call) => call.endsWith('/member-counts') && outage()
  assert.equal((await typeFields()).Support, `Staff: <@&${HELPER_ROLE}>, <@&${REPORT_ROLE}>`)
})

test(
  'the status fits in Discord messages when everything is as long as it can be',
  { skip },
  async () => {
    // IDs as long as they can get, of roles that are too large and can't be pinged
    const roleIds = Array.from({ length: 10 }, (_, i) => `1844674407370955160${i}`)
    for (const roleId of roleIds) bot.guild.roles._add(role(roleId, 1))
    bot.memberCounts = Object.fromEntries(roleIds.map((roleId) => [roleId, 100]))
    const everyone = bot.guild.roles.cache.get(GUILD)
    everyone.permissions = everyone.permissions.remove(Flags.MentionEveryone)
    await setUp({
      types: Array.from({ length: 10 }, (_, i) => ({
        id: `t${i}`,
        name: 'n'.repeat(80),
        description: 'd'.repeat(100),
        emoji: `<a:${'e'.repeat(32)}:${id(1)}>`,
        staffRoleIds: roleIds,
      })),
      panelTitle: 't'.repeat(100),
      panelDescription: 'p'.repeat(2000),
    })
    const { embedLength } = require('discord.js')
    await command('ticket-settings status')
    for (const { embeds } of bot.replies) {
      assert.ok(embeds.reduce((sum, embed) => sum + embedLength(embed), 0) <= 6000)
      for (const { fields = [] } of embeds) {
        assert.ok(fields.every(({ name, value }) => name.length <= 256 && value.length <= 1024))
      }
    }
  }
)
