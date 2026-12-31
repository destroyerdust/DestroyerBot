const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readdirSync } = require('node:fs')
const { join } = require('node:path')

// The real logger loads .env with override, which would replace OWNER_ID and read real tokens.
const noop = () => {}
require.cache[require.resolve('../logger')] = {
  exports: { trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop },
}
process.env.OWNER_ID = 'owner'

const { Collection, MessageFlags, embedLength } = require('discord.js')
const help = require('../commands/utility/help')

const commandsPath = join(__dirname, '..', 'commands')
const commandFiles = readdirSync(commandsPath, { recursive: true }).filter((f) => f.endsWith('.js'))
const allCommands = commandFiles.map((file) => require(join(commandsPath, file)))

const REGULAR_LAYOUT = [
  ['ℹ️ Server info: Server and channels (2)', 'server-info', 'channel-info'],
  ['ℹ️ Server info: Members (2)', 'user-info', 'avatar-info'],
  ['ℹ️ Server info: Roles (2)', 'role-info', 'role-list'],
  ['🛡️ Management: Members and messages (3)', 'kick', 'setnick', 'clean'],
  ['🛡️ Management: Logs and welcome (2)', 'log', 'welcome'],
  ['🛡️ Management: Command access (2)', 'permission', 'togglecommand'],
  ['🎮 Games: World of Warcraft (2)', 'rio', 'wow'],
  ['🎮 Games: Cards and dice (3)', 'pokemon', 'archidekt', 'roll'],
  ['🛠️ Utility: Bot (3)', 'help', 'ping', 'bot-stats'],
  ['🛠️ Utility: Weather (1)', 'weather'],
]
const OWNER_FIELD = ['🛠️ Utility: Owner only (1)', '3d-print-status']
const TIPS_FIELD = ['💡 Usage Tips']

const fakeCommand = (name, description = 'Test command') => ({ data: { name, description } })

async function renderHelp(userId, commands) {
  let reply
  await help.execute({
    isChatInputCommand: () => true,
    client: { commands: new Collection(commands.map((command) => [command.data.name, command])) },
    user: { id: userId, username: 'tester', displayAvatarURL: () => 'https://example.com/a.png' },
    reply: async (payload) => {
      reply = payload
    },
  })
  assert.equal(reply.flags, MessageFlags.Ephemeral)
  const embed = reply.embeds[0].toJSON()
  const layout = embed.fields.map(({ name, value }) => [
    name,
    ...[...value.matchAll(/^`\/(.+?)`: /gm)].map((match) => match[1]),
  ])
  return { embed, layout }
}

test('every command file is in the grouping exactly once', async () => {
  const { layout } = await renderHelp('owner', allCommands)
  const grouped = layout.filter(([name]) => !name.startsWith('📋 Other')).flatMap((f) => f.slice(1))
  assert.deepEqual(grouped.sort(), allCommands.map((command) => command.data.name).sort())
})

test('a regular user gets the website layout without 3d-print-status', async () => {
  const { embed, layout } = await renderHelp('someone-else', [...allCommands].reverse())
  assert.deepEqual(layout, [...REGULAR_LAYOUT, TIPS_FIELD])
  assert.doesNotMatch(JSON.stringify(embed), /3d-print-status/)
  assert.match(embed.footer.text, /^Total commands: 22 /)
})

test('the owner also gets 3d-print-status', async () => {
  const { embed, layout } = await renderHelp('owner', allCommands)
  assert.deepEqual(layout, [...REGULAR_LAYOUT, OWNER_FIELD, TIPS_FIELD])
  assert.match(embed.footer.text, /^Total commands: 23 /)
})

test('an unknown command lands in Other and empty subcategories are skipped', async () => {
  const { layout } = await renderHelp('someone-else', [fakeCommand('mystery'), fakeCommand('ping')])
  assert.deepEqual(layout, [
    ['🛠️ Utility: Bot (1)', 'ping'],
    ['📋 Other (1)', 'mystery'],
    TIPS_FIELD,
  ])
})

test('a large Other group is split and trimmed to fit the Discord limits', async () => {
  const unknown = Array.from({ length: 75 }, (_, i) => fakeCommand(`unknown-${i}`, 'x'.repeat(100)))
  const { embed, layout } = await renderHelp('owner', [...allCommands, ...unknown])
  assert.ok(embed.fields.length <= 25)
  assert.ok(embed.fields.every((field) => field.value.length <= 1024))
  assert.ok(embedLength(embed) <= 6000)
  assert.match(embed.footer.text, /^Total commands: 98 /)

  const other = layout.filter(([name]) => name.startsWith('📋 Other'))
  assert.equal(other[0][0], '📋 Other (75)')
  assert.equal(other[1][0], '📋 Other (continued)')
  const shown = other.flatMap((field) => field.slice(1)).length
  assert.ok(shown > 0)
  assert.ok(embed.fields.at(-2).value.endsWith(`\n…and ${75 - shown} more`))
  assert.deepEqual(layout.at(-1), TIPS_FIELD)
})
