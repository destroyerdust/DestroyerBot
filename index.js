require('dotenv').config()
const fs = require('node:fs')
const path = require('node:path')
const { Client, Collection, GatewayIntentBits, Partials } = require('discord.js')
const token = process.env.TOKEN
const logger = require('./logger')

logger.info('Starting DestroyerBot...')

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildPresences,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildInvites,
    GatewayIntentBits.MessageContent,
  ],
  // Without this, updates and leave events are skipped for members the bot has not seen yet
  partials: [Partials.GuildMember],
})

client.commands = new Collection()
const commandsPath = path.join(__dirname, 'commands')

const getAllJsFiles = (dirPath, relativePath = '') => {
  let files = []
  const items = fs.readdirSync(dirPath, { withFileTypes: true })
  for (const item of items) {
    const fullPath = path.join(dirPath, item.name)
    const relPath = path.join(relativePath, item.name)
    if (item.isDirectory()) {
      files = files.concat(getAllJsFiles(fullPath, relPath))
    } else if (item.name.endsWith('.js')) {
      files.push(relPath)
    }
  }
  return files
}

const commandFiles = getAllJsFiles(commandsPath)

for (const file of commandFiles) {
  const filePath = path.join(commandsPath, file)
  const command = require(filePath)
  client.commands.set(command.data.name, command)
}

logger.info(`Loaded ${client.commands.size} commands.`)

const eventsPath = path.join(__dirname, 'events')
const eventFiles = fs.readdirSync(eventsPath).filter((file) => file.endsWith('.js'))

for (const file of eventFiles) {
  const filePath = path.join(eventsPath, file)
  const event = require(filePath)
  // Nothing else catches an error here, and it would stop the bot
  const execute = async (...args) => {
    try {
      await event.execute(...args)
    } catch (error) {
      logger.error(
        { error: error.message, stack: error.stack, eventName: event.name },
        'Error in an event'
      )
    }
  }
  if (event.once) {
    logger.debug({ eventName: event.name, eventFile: file }, 'Loading event as once')
    client.once(event.name, execute)
  } else {
    logger.debug({ eventName: event.name, eventFile: file }, 'Loading event as on')
    client.on(event.name, execute)
  }
}

logger.info(`Loaded ${eventFiles.length} events.`)

logger.info('Attempting to log in with the provided token...')

// Debug: Check if token exists and is valid format
if (!token) {
  logger.error('No TOKEN found in environment variables. Please check your .env file.')
  process.exit(1)
}

if (token === 'your_discord_bot_token_here') {
  logger.error(
    'TOKEN is still set to placeholder value. Please update .env with your real Discord bot token from https://discord.com/developers/applications'
  )
  process.exit(1)
}

if (typeof token !== 'string' || token.length < 50) {
  logger.error(
    'TOKEN appears to be invalid (wrong format or too short). Discord bot tokens should be ~59 characters long.'
  )
  process.exit(1)
}

logger.debug(`Token format validation passed (length: ${token.length})`)

client.login(token)
