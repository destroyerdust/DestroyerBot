const fs = require('node:fs')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const logger = require('../logger')
const GuildSettings = require('../models/GuildSettings')
const { getConnectionStatus } = require('./database')
const { runInOrder } = require('./runInOrder')

const DATA_DIR = path.join(__dirname, '../data')
const SETTINGS_FILE = path.join(DATA_DIR, 'guildSettings.json')

// Only the server owner can use these, unless a role is set for them
const DEFAULT_RESTRICTED_COMMANDS = new Set(['kick', 'clean', 'setnick'])

const LOG_DEFAULTS = {
  channelId: null,
  messageCreate: true,
  messageDelete: true,
  messageUpdate: true,
  inviteCreate: true,
  inviteDelete: true,
}
const WELCOME_DEFAULTS = { enabled: false, channelId: null, message: 'Welcome to the server!' }

const AUTOROLE_DEFAULTS = {
  enabled: false,
  roleIds: [],
  botRoleIds: [],
  delayMinutes: 0,
  restoreEnabled: false,
}

const LEVELING_DEFAULTS = {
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
  maxLevel: 500,
}
const BIRTHDAY_DEFAULTS = {
  enabled: false,
  channelId: null,
  message: 'Happy birthday {users}!',
  hour: 9,
  timezone: 'America/New_York',
  roleId: null,
  showAge: true,
}
const GIVEAWAY_DEFAULTS = { hostRoleIds: [], dmWinners: false }
const LIVE_DEFAULTS = {
  enabled: false,
  channelId: null,
  message: '{streamer} is live on {platform}!',
  roleId: null,
  onEnd: 'edit',
  streamers: [],
}
const MAX_STREAMERS = 25
const TICKETS_DEFAULTS = {
  types: [],
  panelChannelId: null,
  panelTitle: 'Need help?',
  panelDescription: 'Open a private ticket with our staff.',
  transcriptChannelId: null,
  maxOpenPerMember: 1,
  autoCloseDays: 7,
  nextNumber: 1,
  panelMessageId: null,
  panelPostedChannelId: null,
  panelProblem: null,
}
const SECTION_DEFAULTS = {
  logs: LOG_DEFAULTS,
  welcome: WELCOME_DEFAULTS,
  autorole: AUTOROLE_DEFAULTS,
  leveling: LEVELING_DEFAULTS,
  birthday: BIRTHDAY_DEFAULTS,
  giveaway: GIVEAWAY_DEFAULTS,
  live: LIVE_DEFAULTS,
  tickets: TICKETS_DEFAULTS,
}
const BACKED_UP = ['commandPermissions', 'disabledCommands', ...Object.keys(SECTION_DEFAULTS)]
const LEVELING_CACHE_MS = 30 * 1000
const levelingCache = new Map()
// Reads that did not start yet, by server
const waitingReads = new Map()

// Ensure data directory exists for backup JSON file
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true })
  logger.info('Created data directory')
}

// Ensure settings file exists as backup
if (!fs.existsSync(SETTINGS_FILE)) {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify({}, null, 2))
  logger.info('Created guildSettings.json backup file')
}

/**
 * Load all guild settings from JSON file
 * @returns {Object} All guild settings
 */
function loadSettings() {
  try {
    const data = fs.readFileSync(SETTINGS_FILE, 'utf8')
    return JSON.parse(data)
  } catch (error) {
    logger.error({ error: error.message }, 'Error loading guild settings')
    return {}
  }
}

/**
 * Save all guild settings to JSON file
 * @param {Object} settings - Settings object to save
 */
function saveSettings(settings) {
  try {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2))
    logger.debug('Guild settings saved successfully')
  } catch (error) {
    logger.error({ error: error.message }, 'Error saving guild settings')
  }
}

/**
 * Migrate existing JSON data from flat structures to nested objects
 */
function migrateSettings() {
  try {
    const settings = loadSettings()
    let hasChanges = false

    for (const guildId in settings) {
      const guild = settings[guildId]

      // Migrate log settings from flat to nested
      if (
        guild.logChannel !== undefined ||
        guild.logMessageCreate !== undefined ||
        guild.logMessageDelete !== undefined
      ) {
        // Initialize logs object if it doesn't exist
        if (!guild.logs) {
          guild.logs = {}
        }

        // Migrate flat properties to nested
        if (guild.logChannel !== undefined) {
          guild.logs.channelId = guild.logChannel
          delete guild.logChannel
        }
        if (guild.logMessageCreate !== undefined) {
          guild.logs.messageCreate = guild.logMessageCreate
          delete guild.logMessageCreate
        }
        if (guild.logMessageDelete !== undefined) {
          guild.logs.messageDelete = guild.logMessageDelete
          delete guild.logMessageDelete
        }
        if (guild.logMessageUpdate !== undefined) {
          guild.logs.messageUpdate = guild.logMessageUpdate
          delete guild.logMessageUpdate
        }
        if (guild.logInviteCreate !== undefined) {
          guild.logs.inviteCreate = guild.logInviteCreate
          delete guild.logInviteCreate
        }
        if (guild.logInviteDelete !== undefined) {
          guild.logs.inviteDelete = guild.logInviteDelete
          delete guild.logInviteDelete
        }

        hasChanges = true
        logger.info({ guildId }, 'Migrated log settings from flat to nested structure')
      }

      // Migrate welcome settings from flat to nested
      if (
        guild.welcomeEnabled !== undefined ||
        guild.welcomeChannel !== undefined ||
        guild.welcomeMessage !== undefined
      ) {
        // Initialize welcome object if it doesn't exist
        if (!guild.welcome) {
          guild.welcome = {}
        }

        // Migrate flat properties to nested, but keep nested ones, because they are newer
        if (guild.welcomeEnabled !== undefined) {
          guild.welcome.enabled ??= guild.welcomeEnabled
          delete guild.welcomeEnabled
        }
        if (guild.welcomeChannel !== undefined) {
          guild.welcome.channelId ??= guild.welcomeChannel
          delete guild.welcomeChannel
        }
        if (guild.welcomeMessage !== undefined) {
          guild.welcome.message ??= guild.welcomeMessage
          delete guild.welcomeMessage
        }

        hasChanges = true
        logger.info({ guildId }, 'Migrated welcome settings from flat to nested structure')
      }
    }

    if (hasChanges) {
      saveSettings(settings)
      logger.info('Completed migration of settings to nested structures')
    }
  } catch (error) {
    logger.error({ error: error.message }, 'Error migrating settings')
  }
}

// Run migration on module load
migrateSettings()

/**
 * Copy what MongoDB has to the backup. The web panel only writes to MongoDB, and a migration moves
 * the backup away. What MongoDB doesn't have stays, because then only the backup can restore it
 * @param {string} guildId - Guild ID
 * @param {Object|null} document - From MongoDB
 * @returns {Object} The stored settings, without defaults
 */
function syncBackup(guildId, document) {
  if (!document) return {}
  const stored = document.toObject({ flattenMaps: true })
  delete stored.logs?._id
  delete stored.welcome?._id
  const known = BACKED_UP.filter((key) => stored[key] !== undefined)
  const settings = loadSettings()
  const backup = settings[guildId]
  // Through JSON, because the file has no keys for undefined values
  const current = JSON.parse(
    JSON.stringify({
      ...backup,
      guildId,
      ...Object.fromEntries(known.map((key) => [key, stored[key]])),
    })
  )
  if (!isDeepStrictEqual(current, backup)) {
    settings[guildId] = current
    saveSettings(settings)
  }
  return stored
}

// One task at a time per server, so an old read never replaces a newer change in the backup
const runForGuild = (guildId, task) => runInOrder(`settings ${guildId}`, task)

/**
 * Read the settings of a server from MongoDB. Reads that wait for the same server share one query,
 * because every message needs the settings
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object>} The stored settings, without defaults. Don't change them
 * @throws If MongoDB can't be read
 */
async function readStored(guildId) {
  if (!getConnectionStatus()) throw new Error('MongoDB is not connected')
  const waiting = waitingReads.get(guildId)
  if (waiting) return waiting
  const read = runForGuild(guildId, async () => {
    waitingReads.delete(guildId)
    return syncBackup(guildId, await GuildSettings.findOne({ guildId }))
  })
  waitingReads.set(guildId, read)
  return read
}

/**
 * Change the settings of a server in one update, in MongoDB and then in the backup
 * @param {string} guildId - Guild ID
 * @param {Object} update - For MongoDB
 * @param {Object} [options]
 * @param {Object} [options.filter] - Only change settings that match this
 * @param {(stored: Object) => void} [options.onSaved] - Runs before the next read or change
 * @returns {Promise<boolean>} Whether the settings matched the filter
 * @throws If MongoDB can't be written
 */
async function changeStored(guildId, update, { filter, onSaved } = {}) {
  if (!getConnectionStatus()) throw new Error('MongoDB is not connected')
  const isSaved = await runForGuild(guildId, async () => {
    const document = await GuildSettings.findOneAndUpdate({ guildId, ...filter }, update, {
      upsert: !filter,
      runValidators: true,
      returnDocument: 'after',
    })
    if (!document) return false
    const stored = syncBackup(guildId, document)
    onSaved?.(stored)
    return true
  })
  if (isSaved) logger.info({ guildId, update }, 'Guild settings updated (MongoDB + JSON)')
  return isSaved
}

/** Read the settings of a server, from the backup if MongoDB can't be read */
async function readStoredOrBackup(guildId) {
  try {
    return await readStored(guildId)
  } catch (error) {
    logger.warn({ guildId, error: error.message }, 'Settings are read from the JSON backup')
    return loadSettings()[guildId] ?? {}
  }
}

/**
 * Change the settings of a server, only in the backup if MongoDB can't be written
 * @param {string} guildId - Guild ID
 * @param {Object} update - For MongoDB
 * @param {(backup: Object) => void} changeBackup - Makes the same change to the server's backup
 */
async function changeStoredOrBackup(guildId, update, changeBackup) {
  try {
    await changeStored(guildId, update)
  } catch (error) {
    logger.error({ guildId, error: error.message }, 'Settings are only saved to the JSON backup')
    const settings = loadSettings()
    settings[guildId] = { guildId, commandPermissions: {}, ...settings[guildId] }
    changeBackup(settings[guildId])
    saveSettings(settings)
  }
}

const fillDefaults = (section, stored) =>
  Object.fromEntries(
    Object.entries(SECTION_DEFAULTS[section]).map(([key, value]) => [
      key,
      stored[section]?.[key] ?? value,
    ])
  )

const prefixKeys = (prefix, changes) =>
  Object.fromEntries(Object.entries(changes).map(([key, value]) => [`${prefix}.${key}`, value]))

// Logs, welcome messages, autorole and command permissions work from the backup while MongoDB is down

const getSectionOrBackup = async (guildId, section) =>
  fillDefaults(section, await readStoredOrBackup(guildId))

const updateSectionOrBackup = (guildId, section, changes) =>
  changeStoredOrBackup(guildId, { $set: prefixKeys(section, changes) }, (backup) => {
    backup[section] = { ...backup[section], ...changes }
  })

/**
 * Get the log settings for a guild
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object>} Log settings with defaults filled in
 */
const getLogsAsync = (guildId) => getSectionOrBackup(guildId, 'logs')

/**
 * Change some log settings for a guild
 * @param {string} guildId - Guild ID
 * @param {Object} changes - The log settings to change
 */
const updateLogsAsync = (guildId, changes) => updateSectionOrBackup(guildId, 'logs', changes)

/**
 * Get the welcome settings for a guild
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object>} Welcome settings with defaults filled in
 */
async function getWelcomeAsync(guildId) {
  const welcome = await getSectionOrBackup(guildId, 'welcome')
  // The web panel can save an empty message, which Discord refuses
  return { ...welcome, message: welcome.message || WELCOME_DEFAULTS.message }
}

/**
 * Change some welcome settings for a guild
 * @param {string} guildId - Guild ID
 * @param {Object} changes - The welcome settings to change
 */
const updateWelcomeAsync = (guildId, changes) => updateSectionOrBackup(guildId, 'welcome', changes)

/**
 * Get the autorole settings for a guild
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object>} Autorole settings with defaults filled in
 */
const getAutoroleAsync = (guildId) => getSectionOrBackup(guildId, 'autorole')

/**
 * Change some autorole settings for a guild
 * @param {string} guildId - Guild ID
 * @param {Object} changes - The autorole settings to change
 */
const updateAutoroleAsync = (guildId, changes) =>
  updateSectionOrBackup(guildId, 'autorole', changes)

/**
 * Get the roles of each command and the turned-off commands
 * @param {string} guildId - Guild ID
 * @returns {Promise<{commandPermissions: Object<string, string[]>, disabledCommands: string[]}>}
 */
async function getPermissionsAsync(guildId) {
  const { commandPermissions = {}, disabledCommands = [] } = await readStoredOrBackup(guildId)
  return { commandPermissions, disabledCommands }
}

/**
 * Let a role use a command
 * @param {string} guildId - Guild ID
 * @param {string} commandName - Command name
 * @param {string} roleId - Role ID
 */
const setCommandRoleAsync = (guildId, commandName, roleId) =>
  changeStoredOrBackup(
    guildId,
    { $addToSet: { [`commandPermissions.${commandName}`]: roleId } },
    ({ commandPermissions }) => {
      const roleIds = commandPermissions[commandName] ?? []
      commandPermissions[commandName] = [...new Set([...roleIds, roleId])]
    }
  )

/**
 * Stop a role from using a command
 * @param {string} guildId - Guild ID
 * @param {string} commandName - Command name
 * @param {string} roleId - Role ID
 */
const removeCommandRoleAsync = (guildId, commandName, roleId) =>
  changeStoredOrBackup(
    guildId,
    { $pull: { [`commandPermissions.${commandName}`]: roleId } },
    ({ commandPermissions }) => {
      const roleIds = commandPermissions[commandName] ?? []
      commandPermissions[commandName] = roleIds.filter((id) => id !== roleId)
    }
  )

/**
 * Remove the roles of every command
 * @param {string} guildId - Guild ID
 */
const resetGuildPermissionsAsync = (guildId) =>
  changeStoredOrBackup(guildId, { $set: { commandPermissions: {} } }, (backup) => {
    backup.commandPermissions = {}
  })

/**
 * Turn a command off
 * @param {string} guildId - Guild ID
 * @param {string} commandName - Command name
 */
const disableCommandAsync = (guildId, commandName) =>
  changeStoredOrBackup(guildId, { $addToSet: { disabledCommands: commandName } }, (backup) => {
    backup.disabledCommands = [...new Set([...(backup.disabledCommands ?? []), commandName])]
  })

/**
 * Turn a command on again
 * @param {string} guildId - Guild ID
 * @param {string} commandName - Command name
 */
const enableCommandAsync = (guildId, commandName) =>
  changeStoredOrBackup(guildId, { $pull: { disabledCommands: commandName } }, (backup) => {
    backup.disabledCommands = (backup.disabledCommands ?? []).filter((name) => name !== commandName)
  })

/**
 * Check if a member has permission to use a command
 * @param {string} guildId - Guild ID
 * @param {string} commandName - Command name
 * @param {import('discord.js').GuildMember} member
 * @returns {Promise<boolean>}
 */
async function hasCommandPermissionAsync(guildId, commandName, member) {
  if (member.id === member.guild.ownerId) return true
  const { commandPermissions, disabledCommands } = await getPermissionsAsync(guildId)
  if (disabledCommands.includes(commandName)) return false
  const roleIds = commandPermissions[commandName] ?? []
  if (roleIds.length === 0) return !DEFAULT_RESTRICTED_COMMANDS.has(commandName)
  return member.roles.cache.hasAny(...roleIds)
}

// The other features need MongoDB anyway. Their functions never use the backup, and throw if
// MongoDB can't be read or written

const getSectionAsync = async (guildId, section) => fillDefaults(section, await readStored(guildId))

/**
 * @param {string} guildId - Guild ID
 * @param {string} section - A key of SECTION_DEFAULTS
 * @param {Object} changes - The settings to change
 * @param {Object} [options] - The ones of `changeStored`
 * @param {string} [options.operator] - How MongoDB applies the changes, such as `$addToSet` for a list
 * @returns {Promise<boolean>} Whether the settings matched the filter
 */
const updateSectionAsync = (guildId, section, changes, { operator = '$set', ...options } = {}) =>
  changeStored(guildId, { [operator]: prefixKeys(section, changes) }, options)

/**
 * Get the leveling settings for a guild, never from the cache
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object>} Leveling settings with defaults filled in
 */
const getLevelingAsync = (guildId) => getSectionAsync(guildId, 'leveling')

function cacheLeveling(guildId, leveling) {
  const entry = { leveling, expiresAt: Date.now() + LEVELING_CACHE_MS }
  levelingCache.set(guildId, entry)
  leveling.catch(() => {
    if (levelingCache.get(guildId) === entry) levelingCache.delete(guildId)
  })
  return leveling
}

/**
 * Get leveling settings that are up to 30 seconds old, because every message needs them
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object>} Leveling settings with defaults filled in
 */
function getCachedLevelingAsync(guildId) {
  const cached = levelingCache.get(guildId)
  if (cached?.expiresAt > Date.now()) return cached.leveling

  return cacheLeveling(guildId, getLevelingAsync(guildId))
}

/**
 * Change some leveling settings for a guild
 * @param {string} guildId - Guild ID
 * @param {Object} changes - The leveling settings to change
 */
const updateLevelingAsync = (guildId, changes) =>
  updateSectionAsync(guildId, 'leveling', changes, {
    onSaved: (stored) => cacheLeveling(guildId, Promise.resolve(fillDefaults('leveling', stored))),
  })

/**
 * Get the birthday settings for a guild
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object>} Birthday settings with defaults filled in
 */
const getBirthdayAsync = (guildId) => getSectionAsync(guildId, 'birthday')

/**
 * Change some birthday settings for a guild
 * @param {string} guildId - Guild ID
 * @param {Object} changes - The birthday settings to change
 */
const updateBirthdayAsync = (guildId, changes) => updateSectionAsync(guildId, 'birthday', changes)

/**
 * Get the giveaway settings for a guild
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object>} Giveaway settings with defaults filled in
 */
const getGiveawayAsync = (guildId) => getSectionAsync(guildId, 'giveaway')

/**
 * Change some giveaway settings for a guild
 * @param {string} guildId - Guild ID
 * @param {Object} changes - The giveaway settings to change
 * @param {string} [operator] - `$addToSet` or `$pull` to change one entry of a list
 */
const updateGiveawayAsync = (guildId, changes, operator) =>
  updateSectionAsync(guildId, 'giveaway', changes, { operator })

/**
 * Get the live alert settings for a guild
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object>} Live alert settings with defaults filled in
 */
const getLiveAsync = (guildId) => getSectionAsync(guildId, 'live')

/**
 * Change some live alert settings for a guild
 * @param {string} guildId - Guild ID
 * @param {Object} changes - The live alert settings to change, except the streamers
 */
const updateLiveAsync = (guildId, changes) => updateSectionAsync(guildId, 'live', changes)

/**
 * Follow a streamer. One atomic update, so a change made at the same moment is not lost
 * @param {string} guildId - Guild ID
 * @param {Object} streamer - An entry of `streamers`
 * @param {string[]} names - Every name of this streamer, including old ones
 * @returns {Promise<boolean>} False if the server already follows them or has no room left
 * @throws If MongoDB can't be written
 */
async function addStreamerAsync(guildId, streamer, names) {
  await GuildSettings.updateOne({ guildId }, { $setOnInsert: { guildId } }, { upsert: true })
  const isSame = { platform: streamer.platform, name: { $in: names } }
  const filter = {
    'live.streamers': { $not: { $elemMatch: isSame } },
    [`live.streamers.${MAX_STREAMERS - 1}`]: { $exists: false },
  }
  return updateSectionAsync(guildId, 'live', { streamers: streamer }, { operator: '$push', filter })
}

/**
 * Change some settings of one streamer
 * @param {string} guildId - Guild ID
 * @param {{platform: string, name: string}} streamer
 * @param {Object} changes
 * @returns {Promise<boolean>} False if the server doesn't follow them
 * @throws If MongoDB can't be written
 */
function updateStreamerAsync(guildId, { platform, name }, changes) {
  const update = Object.entries(changes).map(([key, value]) => [`streamers.$.${key}`, value])
  const filter = { 'live.streamers': { $elemMatch: { platform, name } } }
  return updateSectionAsync(guildId, 'live', Object.fromEntries(update), { filter })
}

/**
 * Stop following a streamer
 * @param {string} guildId - Guild ID
 * @param {{platform: string, name: string}} streamer
 * @throws If MongoDB can't be written
 */
const removeStreamerAsync = (guildId, { platform, name }) =>
  updateSectionAsync(guildId, 'live', { streamers: { platform, name } }, { operator: '$pull' })

/**
 * Delete the live alert settings of a guild from MongoDB and from the backup
 * @param {string} guildId - Guild ID
 */
async function deleteLiveAsync(guildId) {
  await runForGuild(guildId, async () => {
    await GuildSettings.updateOne({ guildId }, { $unset: { live: 1 } })
    const settings = loadSettings()
    delete settings[guildId]?.live
    saveSettings(settings)
  })
}

/**
 * Get the ticket settings for a guild
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object>} Ticket settings with defaults filled in
 */
const getTicketsAsync = (guildId) => getSectionAsync(guildId, 'tickets')

/**
 * Change some ticket settings for a guild
 * @param {string} guildId - Guild ID
 * @param {Object} changes - The ticket settings to change
 * @param {string} [operator] - `$push`, `$addToSet` or `$pull` to change one entry of a list
 */
const updateTicketsAsync = (guildId, changes, operator) =>
  updateSectionAsync(guildId, 'tickets', changes, { operator })

/**
 * Change one ticket type without touching the others, which the web panel can change at the same
 * moment. Does nothing if the type was removed
 * @param {string} guildId - Guild ID
 * @param {string} typeId - The ID of the type
 * @param {Object} changes - The fields of the type to change
 * @param {string} [operator] - `$addToSet` or `$pull` to change one entry of a list
 */
const updateTicketTypeAsync = (guildId, typeId, changes, operator) =>
  updateSectionAsync(guildId, 'tickets', prefixKeys('types.$', changes), {
    operator,
    filter: { 'tickets.types.id': typeId },
  })

module.exports = {
  getLogsAsync,
  updateLogsAsync,
  getWelcomeAsync,
  updateWelcomeAsync,
  getAutoroleAsync,
  updateAutoroleAsync,
  getPermissionsAsync,
  setCommandRoleAsync,
  removeCommandRoleAsync,
  resetGuildPermissionsAsync,
  disableCommandAsync,
  enableCommandAsync,
  hasCommandPermissionAsync,
  getLevelingAsync,
  getCachedLevelingAsync,
  updateLevelingAsync,
  getBirthdayAsync,
  updateBirthdayAsync,
  getGiveawayAsync,
  updateGiveawayAsync,
  getLiveAsync,
  updateLiveAsync,
  addStreamerAsync,
  updateStreamerAsync,
  removeStreamerAsync,
  deleteLiveAsync,
  getTicketsAsync,
  updateTicketsAsync,
  updateTicketTypeAsync,
  DEFAULT_RESTRICTED_COMMANDS,
  MAX_STREAMERS,
}
