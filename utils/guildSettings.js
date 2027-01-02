const fs = require('node:fs')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const logger = require('../logger')
const GuildSettings = require('../models/GuildSettings')
const { getConnectionStatus } = require('./database')
const { runInOrder } = require('./runInOrder')

const DATA_DIR = path.join(__dirname, '../data')
const SETTINGS_FILE = path.join(DATA_DIR, 'guildSettings.json')

// Commands that are restricted to server owner by default (unless specific roles are assigned)
// NOTE: If you add/remove items here, update any admin commands that reference the same set
// (for example `commands/admin/permission.js`) so the UI/reporting stays consistent.
const DEFAULT_RESTRICTED_COMMANDS = new Set(['kick', 'clean', 'setnick'])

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
// Sections that are never read from the backup, because their features need MongoDB anyway
const SECTION_DEFAULTS = {
  leveling: LEVELING_DEFAULTS,
  birthday: BIRTHDAY_DEFAULTS,
  giveaway: GIVEAWAY_DEFAULTS,
  live: LIVE_DEFAULTS,
  tickets: TICKETS_DEFAULTS,
}
const LEVELING_CACHE_MS = 30 * 1000
const levelingCache = new Map()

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
 * Get settings for a specific guild
 * @param {string} guildId - Guild ID
 * @returns {Object} Guild settings
 */
function getGuildSettings(guildId) {
  const settings = loadSettings()
  if (!settings[guildId]) {
    settings[guildId] = {
      guildId: guildId,
      commandPermissions: {},
      logs: {
        channelId: null,
        messageCreate: true,
        messageDelete: true,
      },
      welcome: {
        enabled: false,
        channelId: null,
        message: 'Welcome to the server!',
      },
    }
    saveSettings(settings)
  }

  // Ensure logs object exists and has defaults
  if (!settings[guildId].logs) {
    settings[guildId].logs = {}
  }
  if (!settings[guildId].logs.channelId) {
    settings[guildId].logs.channelId = null
  }
  if (typeof settings[guildId].logs.messageCreate !== 'boolean') {
    settings[guildId].logs.messageCreate = true
  }
  if (typeof settings[guildId].logs.messageDelete !== 'boolean') {
    settings[guildId].logs.messageDelete = true
  }
  if (typeof settings[guildId].logs.messageUpdate !== 'boolean') {
    settings[guildId].logs.messageUpdate = true
  }
  if (typeof settings[guildId].logs.inviteCreate !== 'boolean') {
    settings[guildId].logs.inviteCreate = true
  }
  if (typeof settings[guildId].logs.inviteDelete !== 'boolean') {
    settings[guildId].logs.inviteDelete = true
  }

  // Ensure welcome object exists and has defaults
  if (!settings[guildId].welcome) {
    settings[guildId].welcome = {}
  }
  if (typeof settings[guildId].welcome.enabled !== 'boolean') {
    settings[guildId].welcome.enabled = false
  }
  if (!settings[guildId].welcome.channelId) {
    settings[guildId].welcome.channelId = null
  }
  if (!settings[guildId].welcome.message) {
    settings[guildId].welcome.message = 'Welcome to the server!'
  }

  return settings[guildId]
}

/**
 * Set role permissions for a command in a guild (saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {string} commandName - Command name
 * @param {string} roleId - Role ID to add
 */
function setCommandRole(guildId, commandName, roleId) {
  // Always save to MongoDB first if connected
  if (getConnectionStatus()) {
    GuildSettings.findOrCreate(guildId)
      .then((guildSettings) => {
        const permissions = guildSettings.commandPermissions || new Map()
        const roleIds = permissions.get(commandName) || []
        if (!roleIds.includes(roleId)) {
          roleIds.push(roleId)
          permissions.set(commandName, roleIds)
          guildSettings.commandPermissions = permissions
          return guildSettings.save()
        }
      })
      .then(() => {
        logger.info(
          { guildId, commandName, roleId },
          'Command role permission added (MongoDB + JSON)'
        )
      })
      .catch((error) => {
        logger.error(
          { error: error.message, guildId, commandName, roleId },
          'Error saving to MongoDB, JSON backup preserved'
        )
      })
  } else {
    logger.debug(
      { guildId, commandName, roleId },
      'Command role permission added (JSON only - MongoDB not connected)'
    )
  }

  // Then save to JSON as backup
  const settings = loadSettings()
  if (!settings[guildId]) {
    settings[guildId] = {
      guildId: guildId,
      commandPermissions: {},
    }
  }
  if (!settings[guildId].commandPermissions[commandName]) {
    settings[guildId].commandPermissions[commandName] = []
  }
  if (!settings[guildId].commandPermissions[commandName].includes(roleId)) {
    settings[guildId].commandPermissions[commandName].push(roleId)
  }
  saveSettings(settings)

  logger.info({ guildId, commandName, roleId }, 'Command role permission added')
}

/**
 * Remove role permissions for a command in a guild (saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {string} commandName - Command name
 * @param {string} roleId - Role ID to remove
 */
function removeCommandRole(guildId, commandName, roleId) {
  // Always save to MongoDB first if connected
  if (getConnectionStatus()) {
    GuildSettings.findOne({ guildId })
      .then((guildSettings) => {
        if (guildSettings?.commandPermissions?.has(commandName)) {
          const permissions = guildSettings.commandPermissions
          const roleIds = permissions.get(commandName).filter((id) => id !== roleId)
          permissions.set(commandName, roleIds)
          guildSettings.commandPermissions = permissions
          return guildSettings.save()
        }
      })
      .then(() => {
        logger.info(
          { guildId, commandName, roleId },
          'Command role permission removed (MongoDB + JSON)'
        )
      })
      .catch((error) => {
        logger.error(
          { error: error.message, guildId, commandName, roleId },
          'Error saving to MongoDB, JSON backup preserved'
        )
      })
  } else {
    logger.debug(
      { guildId, commandName, roleId },
      'Command role permission removed (JSON only - MongoDB not connected)'
    )
  }

  // Then save to JSON as backup
  const settings = loadSettings()
  if (settings[guildId]?.commandPermissions?.[commandName]) {
    settings[guildId].commandPermissions[commandName] = settings[guildId].commandPermissions[
      commandName
    ].filter((id) => id !== roleId)
    saveSettings(settings)
  }

  logger.info({ guildId, commandName, roleId }, 'Command role permission removed')
}

/**
 * Check if a member has permission to use a command
 * @param {string} guildId - Guild ID
 * @param {string} commandName - Command name
 * @param {Object} member - Discord GuildMember object
 * @returns {boolean} True if member has permission
 */
function hasCommandPermission(guildId, commandName, member) {
  // Server owner always has permission to use any command
  if (member.id === member.guild.ownerId) {
    return true
  }

  const guildSettings = getGuildSettings(guildId)
  const allowedRoles = guildSettings.commandPermissions[commandName]

  // If command is in default-restricted list AND no specific roles are configured,
  // deny access (only owner can use, but we already checked that above)
  if (
    DEFAULT_RESTRICTED_COMMANDS.has(commandName) &&
    (!allowedRoles || allowedRoles.length === 0)
  ) {
    return false
  }

  // If no roles are configured (and command is not default-restricted), allow everyone
  if (!allowedRoles || allowedRoles.length === 0) {
    return true
  }

  // Check if member has any of the allowed roles
  const memberRoles = member.roles.cache.map((role) => role.id)
  return allowedRoles.some((roleId) => memberRoles.includes(roleId))
}

/**
 * Reset all permissions for a guild (saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 */
function resetGuildPermissions(guildId) {
  // Always save to MongoDB first if connected
  if (getConnectionStatus()) {
    GuildSettings.findOne({ guildId })
      .then((guildSettings) => {
        if (guildSettings) {
          guildSettings.commandPermissions = new Map()
          return guildSettings.save()
        }
      })
      .then(() => {
        logger.info({ guildId }, 'Guild permissions reset (MongoDB + JSON)')
      })
      .catch((error) => {
        logger.error(
          { error: error.message, guildId },
          'Error saving to MongoDB, JSON backup preserved'
        )
      })
  } else {
    logger.debug({ guildId }, 'Guild permissions reset (JSON only - MongoDB not connected)')
  }

  // Then save to JSON as backup
  const settings = loadSettings()
  if (settings[guildId]) {
    settings[guildId].commandPermissions = {}
    saveSettings(settings)
  }

  logger.info({ guildId }, 'Guild permissions reset')
}

/**
 * Set the log channel for a guild (saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {string} channelId - Channel ID to set as log channel
 */
function setLogChannel(guildId, channelId) {
  // Always save to MongoDB first if connected
  if (getConnectionStatus()) {
    GuildSettings.findOrCreate(guildId)
      .then((guildSettings) => {
        guildSettings.logs = guildSettings.logs || {}
        guildSettings.logs.channelId = channelId
        return guildSettings.save()
      })
      .then(() => {
        logger.info({ guildId, channelId }, 'Log channel set (MongoDB + JSON)')
      })
      .catch((error) => {
        logger.error(
          { error: error.message, guildId, channelId },
          'Error saving to MongoDB, JSON backup preserved'
        )
      })
  } else {
    logger.debug({ guildId, channelId }, 'Log channel set (JSON only - MongoDB not connected)')
  }

  // Then save to JSON as backup
  const settings = loadSettings()
  if (!settings[guildId]) {
    settings[guildId] = {
      guildId: guildId,
      commandPermissions: {},
      logs: {
        channelId: null,
        messageCreate: true,
        messageDelete: true,
      },
    }
  }
  settings[guildId].logs = settings[guildId].logs || {}
  settings[guildId].logs.channelId = channelId
  saveSettings(settings)

  logger.info({ guildId, channelId }, 'Log channel set')
}

/**
 * Get the log channel for a guild
 * @param {string} guildId - Guild ID
 * @returns {string|null} Log channel ID or null if not set
 */
function getLogChannel(guildId) {
  const guildSettings = getGuildSettings(guildId)
  return guildSettings.logs?.channelId || null
}

/**
 * Set whether to log message creates for a guild (saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {boolean} enable - True to enable, false to disable
 */
function setLogMessageCreate(guildId, enable) {
  // Always save to MongoDB first if connected
  if (getConnectionStatus()) {
    GuildSettings.findOrCreate(guildId)
      .then((guildSettings) => {
        guildSettings.logs = guildSettings.logs || {}
        guildSettings.logs.messageCreate = enable
        return guildSettings.save()
      })
      .then(() => {
        logger.info({ guildId, enable }, 'Log message create setting updated (MongoDB + JSON)')
      })
      .catch((error) => {
        logger.error(
          { error: error.message, guildId, enable },
          'Error saving to MongoDB, JSON backup preserved'
        )
      })
  } else {
    logger.debug(
      { guildId, enable },
      'Log message create setting updated (JSON only - MongoDB not connected)'
    )
  }

  // Then save to JSON as backup
  const settings = loadSettings()
  if (!settings[guildId]) {
    settings[guildId] = {
      guildId: guildId,
      commandPermissions: {},
      logs: {
        channelId: null,
        messageCreate: true,
        messageDelete: true,
      },
    }
  }
  settings[guildId].logs = settings[guildId].logs || {}
  settings[guildId].logs.messageCreate = enable
  saveSettings(settings)

  logger.info({ guildId, enable }, 'Log message create setting updated')
}

/**
 * Get whether to log message creates for a guild
 * @param {string} guildId - Guild ID
 * @returns {boolean} True if enabled
 */
function getLogMessageCreate(guildId) {
  const guildSettings = getGuildSettings(guildId)
  return guildSettings.logs?.messageCreate ?? true
}

/**
 * Set whether to log message deletes for a guild (saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {boolean} enable - True to enable, false to disable
 */
function setLogMessageDelete(guildId, enable) {
  // Always save to MongoDB first if connected
  if (getConnectionStatus()) {
    GuildSettings.findOrCreate(guildId)
      .then((guildSettings) => {
        guildSettings.logs = guildSettings.logs || {}
        guildSettings.logs.messageDelete = enable
        return guildSettings.save()
      })
      .then(() => {
        logger.info({ guildId, enable }, 'Log message delete setting updated (MongoDB + JSON)')
      })
      .catch((error) => {
        logger.error(
          { error: error.message, guildId, enable },
          'Error saving to MongoDB, JSON backup preserved'
        )
      })
  } else {
    logger.debug(
      { guildId, enable },
      'Log message delete setting updated (JSON only - MongoDB not connected)'
    )
  }

  // Then save to JSON as backup
  const settings = loadSettings()
  if (!settings[guildId]) {
    settings[guildId] = {
      guildId: guildId,
      commandPermissions: {},
      logs: {
        channelId: null,
        messageCreate: true,
        messageDelete: true,
      },
    }
  }
  settings[guildId].logs = settings[guildId].logs || {}
  settings[guildId].logs.messageDelete = enable
  saveSettings(settings)

  logger.info({ guildId, enable }, 'Log message delete setting updated')
}

/**
 * Get whether to log message deletes for a guild
 * @param {string} guildId - Guild ID
 * @returns {boolean} True if enabled
 */
function getLogMessageDelete(guildId) {
  const guildSettings = getGuildSettings(guildId)
  return guildSettings.logs?.messageDelete ?? true
}

/**
 * Set whether to log message updates for a guild (saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {boolean} enable - True to enable, false to disable
 */
function setLogMessageUpdate(guildId, enable) {
  // Always save to MongoDB first if connected
  if (getConnectionStatus()) {
    GuildSettings.findOrCreate(guildId)
      .then((guildSettings) => {
        guildSettings.logs = guildSettings.logs || {}
        guildSettings.logs.messageUpdate = enable
        return guildSettings.save()
      })
      .then(() => {
        logger.info({ guildId, enable }, 'Log message update setting updated (MongoDB + JSON)')
      })
      .catch((error) => {
        logger.error(
          { error: error.message, guildId, enable },
          'Error saving to MongoDB, JSON backup preserved'
        )
      })
  } else {
    logger.debug(
      { guildId, enable },
      'Log message update setting updated (JSON only - MongoDB not connected)'
    )
  }

  // Then save to JSON as backup
  const settings = loadSettings()
  if (!settings[guildId]) {
    settings[guildId] = {
      guildId: guildId,
      commandPermissions: {},
      logs: {
        channelId: null,
        messageCreate: true,
        messageDelete: true,
        messageUpdate: true,
        inviteCreate: true,
      },
    }
  }
  settings[guildId].logs = settings[guildId].logs || {}
  settings[guildId].logs.messageUpdate = enable
  saveSettings(settings)

  logger.info({ guildId, enable }, 'Log message update setting updated')
}

/**
 * Get whether to log message updates for a guild
 * @param {string} guildId - Guild ID
 * @returns {boolean} True if enabled
 */
function getLogMessageUpdate(guildId) {
  const guildSettings = getGuildSettings(guildId)
  return guildSettings.logs?.messageUpdate ?? true
}

/**
 * Set whether to log invite creates for a guild (saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {boolean} enable - True to enable, false to disable
 */
function setLogInviteCreate(guildId, enable) {
  // Always save to MongoDB first if connected
  if (getConnectionStatus()) {
    GuildSettings.findOrCreate(guildId)
      .then((guildSettings) => {
        guildSettings.logs = guildSettings.logs || {}
        guildSettings.logs.inviteCreate = enable
        return guildSettings.save()
      })
      .then(() => {
        logger.info({ guildId, enable }, 'Log invite create setting updated (MongoDB + JSON)')
      })
      .catch((error) => {
        logger.error(
          { error: error.message, guildId, enable },
          'Error saving to MongoDB, JSON backup preserved'
        )
      })
  } else {
    logger.debug(
      { guildId, enable },
      'Log invite create setting updated (JSON only - MongoDB not connected)'
    )
  }

  // Then save to JSON as backup
  const settings = loadSettings()
  if (!settings[guildId]) {
    settings[guildId] = {
      guildId: guildId,
      commandPermissions: {},
      logs: {
        channelId: null,
        messageCreate: true,
        messageDelete: true,
        messageUpdate: true,
        inviteCreate: true,
      },
    }
  }
  settings[guildId].logs = settings[guildId].logs || {}
  settings[guildId].logs.inviteCreate = enable
  saveSettings(settings)

  logger.info({ guildId, enable }, 'Log invite create setting updated')
}

/**
 * Get whether to log invite creates for a guild
 * @param {string} guildId - Guild ID
 * @returns {boolean} True if enabled
 */
function getLogInviteCreate(guildId) {
  const guildSettings = getGuildSettings(guildId)
  return guildSettings.logs?.inviteCreate ?? true
}

/**
 * Set whether to log invite deletes for a guild (saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {boolean} enable - True to enable, false to disable
 */
function setLogInviteDelete(guildId, enable) {
  // Always save to MongoDB first if connected
  if (getConnectionStatus()) {
    GuildSettings.findOrCreate(guildId)
      .then((guildSettings) => {
        guildSettings.logs = guildSettings.logs || {}
        guildSettings.logs.inviteDelete = enable
        return guildSettings.save()
      })
      .then(() => {
        logger.info({ guildId, enable }, 'Log invite delete setting updated (MongoDB + JSON)')
      })
      .catch((error) => {
        logger.error(
          { error: error.message, guildId, enable },
          'Error saving to MongoDB, JSON backup preserved'
        )
      })
  } else {
    logger.debug(
      { guildId, enable },
      'Log invite delete setting updated (JSON only - MongoDB not connected)'
    )
  }

  // Then save to JSON as backup
  const settings = loadSettings()
  if (!settings[guildId]) {
    settings[guildId] = {
      guildId: guildId,
      commandPermissions: {},
      logs: {
        channelId: null,
        messageCreate: true,
        messageDelete: true,
        messageUpdate: true,
        inviteCreate: true,
        inviteDelete: true,
      },
    }
  }
  settings[guildId].logs = settings[guildId].logs || {}
  settings[guildId].logs.inviteDelete = enable
  saveSettings(settings)

  logger.info({ guildId, enable }, 'Log invite delete setting updated')
}

/**
 * Get whether to log invite deletes for a guild
 * @param {string} guildId - Guild ID
 * @returns {boolean} True if enabled
 */
function getLogInviteDelete(guildId) {
  const guildSettings = getGuildSettings(guildId)
  return guildSettings.logs?.inviteDelete ?? true
}

/**
 * Set whether welcome messages are enabled for a guild (saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {boolean} enable - True to enable, false to disable
 */
function setWelcomeEnabled(guildId, enable) {
  // Always save to MongoDB first if connected
  if (getConnectionStatus()) {
    GuildSettings.findOrCreate(guildId)
      .then((guildSettings) => {
        guildSettings.welcome = guildSettings.welcome || {}
        guildSettings.welcome.enabled = enable
        return guildSettings.save()
      })
      .then(() => {
        logger.info({ guildId, enable }, 'Welcome enabled setting updated (MongoDB + JSON)')
      })
      .catch((error) => {
        logger.error(
          { error: error.message, guildId, enable },
          'Error saving to MongoDB, JSON backup preserved'
        )
      })
  } else {
    logger.debug(
      { guildId, enable },
      'Welcome enabled setting updated (JSON only - MongoDB not connected)'
    )
  }

  // Then save to JSON as backup
  const settings = loadSettings()
  if (!settings[guildId]) {
    settings[guildId] = {
      guildId: guildId,
      commandPermissions: {},
      logs: {
        channelId: null,
        messageCreate: true,
        messageDelete: true,
      },
      welcome: {
        enabled: false,
        channelId: null,
        message: 'Welcome to the server!',
      },
    }
  }
  settings[guildId].welcome = settings[guildId].welcome || {}
  settings[guildId].welcome.enabled = enable
  saveSettings(settings)

  logger.info({ guildId, enable }, 'Welcome enabled setting updated')
}

/**
 * Get whether welcome messages are enabled for a guild
 * @param {string} guildId - Guild ID
 * @returns {boolean} True if enabled
 */
function getWelcomeEnabled(guildId) {
  const guildSettings = getGuildSettings(guildId)
  return guildSettings.welcome?.enabled ?? false
}

/**
 * Set the welcome channel for a guild (saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {string} channelId - Channel ID to set as welcome channel
 */
function setWelcomeChannel(guildId, channelId) {
  // Always save to MongoDB first if connected
  if (getConnectionStatus()) {
    GuildSettings.findOrCreate(guildId)
      .then((guildSettings) => {
        guildSettings.welcome = guildSettings.welcome || {}
        guildSettings.welcome.channelId = channelId
        return guildSettings.save()
      })
      .then(() => {
        logger.info({ guildId, channelId }, 'Welcome channel set (MongoDB + JSON)')
      })
      .catch((error) => {
        logger.error(
          { error: error.message, guildId, channelId },
          'Error saving to MongoDB, JSON backup preserved'
        )
      })
  } else {
    logger.debug({ guildId, channelId }, 'Welcome channel set (JSON only - MongoDB not connected)')
  }

  // Then save to JSON as backup
  const settings = loadSettings()
  if (!settings[guildId]) {
    settings[guildId] = {
      guildId: guildId,
      commandPermissions: {},
      logs: {
        channelId: null,
        messageCreate: true,
        messageDelete: true,
      },
      welcome: {
        enabled: false,
        channelId: null,
        message: 'Welcome to the server!',
      },
    }
  }
  settings[guildId].welcome = settings[guildId].welcome || {}
  settings[guildId].welcome.channelId = channelId
  saveSettings(settings)

  logger.info({ guildId, channelId }, 'Welcome channel set')
}

/**
 * Get the welcome channel for a guild
 * @param {string} guildId - Guild ID
 * @returns {string|null} Welcome channel ID or null if not set
 */
function getWelcomeChannel(guildId) {
  const guildSettings = getGuildSettings(guildId)
  return guildSettings.welcome?.channelId || null
}

/**
 * Set the welcome message for a guild (saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {string} message - Welcome message to set
 */
function setWelcomeMessage(guildId, message) {
  // Always save to MongoDB first if connected
  if (getConnectionStatus()) {
    GuildSettings.findOrCreate(guildId)
      .then((guildSettings) => {
        guildSettings.welcome = guildSettings.welcome || {}
        guildSettings.welcome.message = message
        return guildSettings.save()
      })
      .then(() => {
        logger.info({ guildId, message }, 'Welcome message set (MongoDB + JSON)')
      })
      .catch((error) => {
        logger.error(
          { error: error.message, guildId, message },
          'Error saving to MongoDB, JSON backup preserved'
        )
      })
  } else {
    logger.debug({ guildId, message }, 'Welcome message set (JSON only - MongoDB not connected)')
  }

  // Then save to JSON as backup
  const settings = loadSettings()
  if (!settings[guildId]) {
    settings[guildId] = {
      guildId: guildId,
      commandPermissions: {},
      logs: {
        channelId: null,
        messageCreate: true,
        messageDelete: true,
      },
      welcome: {
        enabled: false,
        channelId: null,
        message: 'Welcome to the server!',
      },
    }
  }
  settings[guildId].welcome = settings[guildId].welcome || {}
  settings[guildId].welcome.message = message
  saveSettings(settings)

  logger.info({ guildId, message }, 'Welcome message set')
}

/**
 * Get the welcome message for a guild
 * @param {string} guildId - Guild ID
 * @returns {string} Welcome message
 */
function getWelcomeMessage(guildId) {
  const guildSettings = getGuildSettings(guildId)
  return guildSettings.welcome?.message || 'Welcome to the server!'
}

// ===== MONGO DB FUNCTIONS =====

/**
 * Get settings for a specific guild (async, MongoDB primary)
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object>} Guild settings
 */
async function getGuildSettingsAsync(guildId) {
  try {
    if (getConnectionStatus()) {
      // Try MongoDB first
      const settings = await GuildSettings.findOrCreate(guildId)
      return {
        guildId: settings.guildId,
        commandPermissions: Object.fromEntries(settings.commandPermissions || new Map()),
        disabledCommands: settings.disabledCommands || [],
        logChannel: settings.logs?.channelId,
        logMessageCreate: settings.logs?.messageCreate,
        logMessageDelete: settings.logs?.messageDelete,
        logMessageUpdate: settings.logs?.messageUpdate,
        logInviteCreate: settings.logs?.inviteCreate,
        logInviteDelete: settings.logs?.inviteDelete,
        welcomeEnabled: settings.welcome?.enabled,
        welcomeChannel: settings.welcome?.channelId,
        welcomeMessage: settings.welcome?.message,
      }
    } else {
      // Fallback to JSON
      logger.warn('MongoDB not connected, falling back to JSON')
      return getGuildSettings(guildId)
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId },
      'Error getting guild settings from MongoDB, falling back to JSON'
    )
    return getGuildSettings(guildId)
  }
}

/**
 * Set role permissions for a command in a guild (async, saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {string} commandName - Command name
 * @param {string} roleId - Role ID to add
 */
async function setCommandRoleAsync(guildId, commandName, roleId) {
  try {
    // Save to MongoDB first if connected
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOrCreate(guildId)
      const permissions = settings.commandPermissions || new Map()
      const roleIds = permissions.get(commandName) || []
      if (!roleIds.includes(roleId)) {
        roleIds.push(roleId)
        permissions.set(commandName, roleIds)
        settings.commandPermissions = permissions
        await settings.save()
      }
      logger.info(
        { guildId, commandName, roleId },
        'Command role permission added (MongoDB + JSON)'
      )
    } else {
      logger.warn('MongoDB not connected, saved to JSON only')
    }

    // Then update JSON backup
    const settings = loadSettings()
    if (!settings[guildId]) {
      settings[guildId] = {
        guildId: guildId,
        commandPermissions: {},
      }
    }
    if (!settings[guildId].commandPermissions[commandName]) {
      settings[guildId].commandPermissions[commandName] = []
    }
    if (!settings[guildId].commandPermissions[commandName].includes(roleId)) {
      settings[guildId].commandPermissions[commandName].push(roleId)
    }
    saveSettings(settings)
  } catch (error) {
    logger.error(
      { error: error.message, guildId, commandName, roleId },
      'Error setting command role, saved to JSON only'
    )
    // Ensure JSON is updated even if MongoDB fails
    const settings = loadSettings()
    if (!settings[guildId]) {
      settings[guildId] = {
        guildId: guildId,
        commandPermissions: {},
      }
    }
    if (!settings[guildId].commandPermissions[commandName]) {
      settings[guildId].commandPermissions[commandName] = []
    }
    if (!settings[guildId].commandPermissions[commandName].includes(roleId)) {
      settings[guildId].commandPermissions[commandName].push(roleId)
    }
    saveSettings(settings)
  }
}

/**
 * Remove role permissions for a command in a guild (async, saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {string} commandName - Command name
 * @param {string} roleId - Role ID to remove
 */
async function removeCommandRoleAsync(guildId, commandName, roleId) {
  try {
    // Always update JSON backup first
    removeCommandRole(guildId, commandName, roleId)

    // Then update MongoDB if connected
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOne({ guildId })
      if (settings?.commandPermissions?.has(commandName)) {
        const permissions = settings.commandPermissions
        const roleIds = permissions.get(commandName).filter((id) => id !== roleId)
        permissions.set(commandName, roleIds)
        settings.commandPermissions = permissions
        await settings.save()
      }
      logger.info(
        { guildId, commandName, roleId },
        'Command role permission removed (MongoDB + JSON)'
      )
    } else {
      logger.warn('MongoDB not connected, saved to JSON only')
    }

    // Then update JSON backup
    removeCommandRole(guildId, commandName, roleId)
  } catch (error) {
    logger.error(
      { error: error.message, guildId, commandName, roleId },
      'Error removing command role (async)'
    )
    // Fallback to sync version which handles JSON
    removeCommandRole(guildId, commandName, roleId)
  }
}

/**
 * Check if a command is disabled in a guild (async, MongoDB primary)
 * @param {string} guildId - Guild ID
 * @param {string} commandName - Command name
 * @returns {Promise<boolean>} True if command is disabled
 */
async function isCommandDisabledAsync(guildId, commandName) {
  try {
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOne({ guildId })
      return settings?.disabledCommands?.includes(commandName) || false
    } else {
      // Fallback to JSON - check if disabledCommands exists
      const settings = loadSettings()
      return settings[guildId]?.disabledCommands?.includes(commandName) || false
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId, commandName },
      'Error checking command disabled status in MongoDB, falling back to JSON'
    )
    const settings = loadSettings()
    return settings[guildId]?.disabledCommands?.includes(commandName) || false
  }
}

/**
 * Disable a command in a guild (async, saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {string} commandName - Command name
 */
async function disableCommandAsync(guildId, commandName) {
  try {
    // Always update JSON backup first
    const settings = loadSettings()
    if (!settings[guildId]) {
      settings[guildId] = { guildId, commandPermissions: {}, disabledCommands: [] }
    }
    if (!settings[guildId].disabledCommands) {
      settings[guildId].disabledCommands = []
    }
    if (!settings[guildId].disabledCommands.includes(commandName)) {
      settings[guildId].disabledCommands.push(commandName)
      saveSettings(settings)
    }

    // Then update MongoDB if connected
    if (getConnectionStatus()) {
      const mongoSettings = await GuildSettings.findOrCreate(guildId)
      if (!mongoSettings.disabledCommands.includes(commandName)) {
        mongoSettings.disabledCommands.push(commandName)
        await mongoSettings.save()
      }
      logger.info({ guildId, commandName }, 'Command disabled (MongoDB + JSON)')
    } else {
      logger.warn('MongoDB not connected, saved to JSON only')
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId, commandName },
      'Error disabling command, saved to JSON only'
    )
    // Ensure JSON is updated even if MongoDB fails
    const settings = loadSettings()
    if (!settings[guildId]) {
      settings[guildId] = { guildId, commandPermissions: {}, disabledCommands: [] }
    }
    if (!settings[guildId].disabledCommands) {
      settings[guildId].disabledCommands = []
    }
    if (!settings[guildId].disabledCommands.includes(commandName)) {
      settings[guildId].disabledCommands.push(commandName)
      saveSettings(settings)
    }
  }
}

/**
 * Enable a command in a guild (async, saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {string} commandName - Command name
 */
async function enableCommandAsync(guildId, commandName) {
  try {
    // Always update JSON backup first
    const settings = loadSettings()
    if (settings[guildId]?.disabledCommands?.includes(commandName)) {
      settings[guildId].disabledCommands = settings[guildId].disabledCommands.filter(
        (cmd) => cmd !== commandName
      )
      saveSettings(settings)
    }

    // Then update MongoDB if connected
    if (getConnectionStatus()) {
      const mongoSettings = await GuildSettings.findOne({ guildId })
      if (mongoSettings?.disabledCommands?.includes(commandName)) {
        mongoSettings.disabledCommands = mongoSettings.disabledCommands.filter(
          (cmd) => cmd !== commandName
        )
        await mongoSettings.save()
      }
      logger.info({ guildId, commandName }, 'Command enabled (MongoDB + JSON)')
    } else {
      logger.warn('MongoDB not connected, saved to JSON only')
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId, commandName },
      'Error enabling command, saved to JSON only'
    )
    // Ensure JSON is updated even if MongoDB fails
    const settings = loadSettings()
    if (settings[guildId]?.disabledCommands?.includes(commandName)) {
      settings[guildId].disabledCommands = settings[guildId].disabledCommands.filter(
        (cmd) => cmd !== commandName
      )
      saveSettings(settings)
    }
  }
}

/**
 * Check if a member has permission to use a command (async, MongoDB primary)
 * @param {string} guildId - Guild ID
 * @param {string} commandName - Command name
 * @param {Object} member - Discord GuildMember object
 * @returns {Promise<boolean>} True if member has permission
 */
async function hasCommandPermissionAsync(guildId, commandName, member) {
  try {
    // Server owner always has permission to use any command
    if (member.id === member.guild.ownerId) {
      return true
    }

    // Check if command is disabled first
    if (await isCommandDisabledAsync(guildId, commandName)) {
      return false
    }

    // Get guild settings
    const guildSettings = await getGuildSettingsAsync(guildId)
    const allowedRoles = guildSettings.commandPermissions[commandName]

    // If command is in default-restricted list AND no specific roles are configured,
    // deny access (only owner can use, but we already checked that above)
    if (
      DEFAULT_RESTRICTED_COMMANDS.has(commandName) &&
      (!allowedRoles || allowedRoles.length === 0)
    ) {
      return false
    }

    // If no roles are configured (and command is not default-restricted), allow everyone
    if (!allowedRoles || allowedRoles.length === 0) {
      return true
    }

    // Check if member has any of the allowed roles
    const memberRoles = member.roles.cache.map((role) => role.id)
    return allowedRoles.some((roleId) => memberRoles.includes(roleId))
  } catch (error) {
    logger.error(
      { error: error.message, guildId, commandName },
      'Error checking command permission in MongoDB, falling back to JSON'
    )
    return hasCommandPermission(guildId, commandName, member)
  }
}

/**
 * Reset all permissions for a guild (async, saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 */
async function resetGuildPermissionsAsync(guildId) {
  try {
    // Always update JSON backup first
    resetGuildPermissions(guildId)

    // Then update MongoDB if connected
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOne({ guildId })
      if (settings) {
        settings.commandPermissions = new Map()
        await settings.save()
      }
      logger.info({ guildId }, 'Guild permissions reset (MongoDB + JSON)')
    } else {
      logger.warn('MongoDB not connected, saved to JSON only')
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId },
      'Error resetting guild permissions, saved to JSON only'
    )
    // Ensure JSON is updated even if MongoDB fails
    resetGuildPermissions(guildId)
  }
}

/**
 * Set the log channel for a guild (async, saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {string} channelId - Channel ID to set as log channel
 */
async function setLogChannelAsync(guildId, channelId) {
  try {
    // Always update JSON backup first
    setLogChannel(guildId, channelId)

    // Then update MongoDB if connected
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOrCreate(guildId)
      settings.logs = settings.logs || {}
      settings.logs.channelId = channelId
      await settings.save()
      logger.info({ guildId, channelId }, 'Log channel set (MongoDB + JSON)')
    } else {
      logger.warn('MongoDB not connected, saved to JSON only')
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId, channelId },
      'Error setting log channel, saved to JSON only'
    )
    // Ensure JSON is updated even if MongoDB fails
    setLogChannel(guildId, channelId)
  }
}

/**
 * Get the log channel for a guild (async, MongoDB primary)
 * @param {string} guildId - Guild ID
 * @returns {Promise<string|null>} Log channel ID or null if not set
 */
async function getLogChannelAsync(guildId) {
  try {
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOne({ guildId })
      return settings?.logs?.channelId || null
    } else {
      // Fallback to JSON
      logger.warn('MongoDB not connected, using JSON fallback')
      return getLogChannel(guildId)
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId },
      'Error getting log channel from MongoDB, falling back to JSON'
    )
    return getLogChannel(guildId)
  }
}

/**
 * Set whether to log message creates for a guild (async, saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {boolean} enable - True to enable, false to disable
 */
async function setLogMessageCreateAsync(guildId, enable) {
  try {
    // Always update JSON backup first
    setLogMessageCreate(guildId, enable)

    // Then update MongoDB if connected
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOrCreate(guildId)
      settings.logs = settings.logs || {}
      settings.logs.messageCreate = enable
      await settings.save()
      logger.info({ guildId, enable }, 'Log message create setting updated (MongoDB + JSON)')
    } else {
      logger.warn('MongoDB not connected, saved to JSON only')
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId, enable },
      'Error setting log message create, saved to JSON only'
    )
    // Ensure JSON is updated even if MongoDB fails
    setLogMessageCreate(guildId, enable)
  }
}

/**
 * Get whether to log message creates for a guild (async, MongoDB primary)
 * @param {string} guildId - Guild ID
 * @returns {Promise<boolean>} True if enabled
 */
async function getLogMessageCreateAsync(guildId) {
  try {
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOne({ guildId })
      return settings?.logs?.messageCreate ?? true
    } else {
      // Fallback to JSON
      logger.warn('MongoDB not connected, using JSON fallback')
      return getLogMessageCreate(guildId)
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId },
      'Error getting log message create from MongoDB, falling back to JSON'
    )
    return getLogMessageCreate(guildId)
  }
}

/**
 * Set whether to log message deletes for a guild (async, saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {boolean} enable - True to enable, false to disable
 */
async function setLogMessageDeleteAsync(guildId, enable) {
  try {
    // Always update JSON backup first
    setLogMessageDelete(guildId, enable)

    // Then update MongoDB if connected
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOrCreate(guildId)
      settings.logs = settings.logs || {}
      settings.logs.messageDelete = enable
      await settings.save()
      logger.info({ guildId, enable }, 'Log message delete setting updated (MongoDB + JSON)')
    } else {
      logger.warn('MongoDB not connected, saved to JSON only')
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId, enable },
      'Error setting log message delete, saved to JSON only'
    )
    // Ensure JSON is updated even if MongoDB fails
    setLogMessageDelete(guildId, enable)
  }
}

/**
 * Get whether to log message deletes for a guild (async, MongoDB primary)
 * @param {string} guildId - Guild ID
 * @returns {Promise<boolean>} True if enabled
 */
async function getLogMessageDeleteAsync(guildId) {
  try {
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOne({ guildId })
      return settings?.logs?.messageDelete ?? true
    } else {
      // Fallback to JSON
      logger.warn('MongoDB not connected, using JSON fallback')
      return getLogMessageDelete(guildId)
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId },
      'Error getting log message delete from MongoDB, falling back to JSON'
    )
    return getLogMessageDelete(guildId)
  }
}

/**
 * Set whether to log message updates for a guild (async, saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {boolean} enable - True to enable, false to disable
 */
async function setLogMessageUpdateAsync(guildId, enable) {
  try {
    // Always update JSON backup first
    setLogMessageUpdate(guildId, enable)

    // Then update MongoDB if connected
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOrCreate(guildId)
      settings.logs = settings.logs || {}
      settings.logs.messageUpdate = enable
      await settings.save()
      logger.info({ guildId, enable }, 'Log message update setting updated (MongoDB + JSON)')
    } else {
      logger.warn('MongoDB not connected, saved to JSON only')
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId, enable },
      'Error setting log message update, saved to JSON only'
    )
    // Ensure JSON is updated even if MongoDB fails
    setLogMessageUpdate(guildId, enable)
  }
}

/**
 * Get whether to log message updates for a guild (async, MongoDB primary)
 * @param {string} guildId - Guild ID
 * @returns {Promise<boolean>} True if enabled
 */
async function getLogMessageUpdateAsync(guildId) {
  try {
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOne({ guildId })
      return settings?.logs?.messageUpdate ?? true
    } else {
      // Fallback to JSON
      logger.warn('MongoDB not connected, using JSON fallback')
      return getLogMessageUpdate(guildId)
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId },
      'Error getting log message update from MongoDB, falling back to JSON'
    )
    return getLogMessageUpdate(guildId)
  }
}

/**
 * Set whether to log invite creates for a guild (async, saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {boolean} enable - True to enable, false to disable
 */
async function setLogInviteCreateAsync(guildId, enable) {
  try {
    // Always update JSON backup first
    setLogInviteCreate(guildId, enable)

    // Then update MongoDB if connected
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOrCreate(guildId)
      settings.logs = settings.logs || {}
      settings.logs.inviteCreate = enable
      await settings.save()
      logger.info({ guildId, enable }, 'Log invite create setting updated (MongoDB + JSON)')
    } else {
      logger.warn('MongoDB not connected, saved to JSON only')
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId, enable },
      'Error setting log invite create, saved to JSON only'
    )
    // Ensure JSON is updated even if MongoDB fails
    setLogInviteCreate(guildId, enable)
  }
}

/**
 * Get whether to log invite creates for a guild (async, MongoDB primary)
 * @param {string} guildId - Guild ID
 * @returns {Promise<boolean>} True if enabled
 */
async function getLogInviteCreateAsync(guildId) {
  try {
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOne({ guildId })
      return settings?.logs?.inviteCreate ?? true
    } else {
      // Fallback to JSON
      logger.warn('MongoDB not connected, using JSON fallback')
      return getLogInviteCreate(guildId)
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId },
      'Error getting log invite create from MongoDB, falling back to JSON'
    )
    return getLogInviteCreate(guildId)
  }
}

/**
 * Set whether to log invite deletes for a guild (async, saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {boolean} enable - True to enable, false to disable
 */
async function setLogInviteDeleteAsync(guildId, enable) {
  try {
    // Always update JSON backup first
    setLogInviteDelete(guildId, enable)

    // Then update MongoDB if connected
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOrCreate(guildId)
      settings.logs = settings.logs || {}
      settings.logs.inviteDelete = enable
      await settings.save()
      logger.info({ guildId, enable }, 'Log invite delete setting updated (MongoDB + JSON)')
    } else {
      logger.warn('MongoDB not connected, saved to JSON only')
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId, enable },
      'Error setting log invite delete, saved to JSON only'
    )
    // Ensure JSON is updated even if MongoDB fails
    setLogInviteDelete(guildId, enable)
  }
}

/**
 * Get whether to log invite deletes for a guild (async, MongoDB primary)
 * @param {string} guildId - Guild ID
 * @returns {Promise<boolean>} True if enabled
 */
async function getLogInviteDeleteAsync(guildId) {
  try {
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOne({ guildId })
      return settings?.logs?.inviteDelete ?? true
    } else {
      // Fallback to JSON
      logger.warn('MongoDB not connected, using JSON fallback')
      return getLogInviteDelete(guildId)
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId },
      'Error getting log invite delete from MongoDB, falling back to JSON'
    )
    return getLogInviteDelete(guildId)
  }
}

/**
 * Set whether welcome messages are enabled for a guild (async, saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {boolean} enable - True to enable, false to disable
 */
async function setWelcomeEnabledAsync(guildId, enable) {
  try {
    // Always update JSON backup first
    setWelcomeEnabled(guildId, enable)

    // Then update MongoDB if connected
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOrCreate(guildId)
      settings.welcome = settings.welcome || {}
      settings.welcome.enabled = enable
      await settings.save()
      logger.info({ guildId, enable }, 'Welcome enabled setting updated (MongoDB + JSON)')
    } else {
      logger.warn('MongoDB not connected, saved to JSON only')
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId, enable },
      'Error setting welcome enabled, saved to JSON only'
    )
    // Ensure JSON is updated even if MongoDB fails
    setWelcomeEnabled(guildId, enable)
  }
}

/**
 * Get whether welcome messages are enabled for a guild (async, MongoDB primary)
 * @param {string} guildId - Guild ID
 * @returns {Promise<boolean>} True if enabled
 */
async function getWelcomeEnabledAsync(guildId) {
  try {
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOne({ guildId })
      return settings?.welcome?.enabled ?? false
    } else {
      // Fallback to JSON
      logger.warn('MongoDB not connected, using JSON fallback')
      return getWelcomeEnabled(guildId)
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId },
      'Error getting welcome enabled from MongoDB, falling back to JSON'
    )
    return getWelcomeEnabled(guildId)
  }
}

/**
 * Set the welcome channel for a guild (async, saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {string} channelId - Channel ID to set as welcome channel
 */
async function setWelcomeChannelAsync(guildId, channelId) {
  try {
    // Save to MongoDB first if connected
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOrCreate(guildId)
      settings.welcome = settings.welcome || {}
      settings.welcome.channelId = channelId
      await settings.save()
      logger.info({ guildId, channelId }, 'Welcome channel set (MongoDB + JSON)')
    } else {
      logger.warn('MongoDB not connected, saved to JSON only')
    }

    // Then update JSON backup
    const settings = loadSettings()
    if (!settings[guildId]) {
      settings[guildId] = {
        guildId: guildId,
        commandPermissions: {},
        logs: {
          channelId: null,
          messageCreate: true,
          messageDelete: true,
        },
        welcome: {
          enabled: false,
          channelId: null,
          message: 'Welcome to the server!',
        },
      }
    }
    settings[guildId].welcome = settings[guildId].welcome || {}
    settings[guildId].welcome.channelId = channelId
    saveSettings(settings)
  } catch (error) {
    logger.error(
      { error: error.message, guildId, channelId },
      'Error setting welcome channel, saved to JSON only'
    )
    // Ensure JSON is updated even if MongoDB fails
    const settings = loadSettings()
    if (!settings[guildId]) {
      settings[guildId] = {
        guildId: guildId,
        commandPermissions: {},
        logs: {
          channelId: null,
          messageCreate: true,
          messageDelete: true,
        },
        welcome: {
          enabled: false,
          channelId: null,
          message: 'Welcome to the server!',
        },
      }
    }
    settings[guildId].welcome = settings[guildId].welcome || {}
    settings[guildId].welcome.channelId = channelId
    saveSettings(settings)
  }
}

/**
 * Get the welcome channel for a guild (async, MongoDB primary)
 * @param {string} guildId - Guild ID
 * @returns {Promise<string|null>} Welcome channel ID or null if not set
 */
async function getWelcomeChannelAsync(guildId) {
  try {
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOne({ guildId })
      return settings?.welcome?.channelId || null
    } else {
      // Fallback to JSON
      logger.warn('MongoDB not connected, using JSON fallback')
      return getWelcomeChannel(guildId)
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId },
      'Error getting welcome channel from MongoDB, falling back to JSON'
    )
    return getWelcomeChannel(guildId)
  }
}

/**
 * Set the welcome message for a guild (async, saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {string} message - Welcome message to set
 */
async function setWelcomeMessageAsync(guildId, message) {
  try {
    // Always update JSON backup first
    setWelcomeMessage(guildId, message)

    // Then update MongoDB if connected
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOrCreate(guildId)
      settings.welcome = settings.welcome || {}
      settings.welcome.message = message
      await settings.save()
      logger.info({ guildId, message }, 'Welcome message set (MongoDB + JSON)')
    } else {
      logger.warn('MongoDB not connected, saved to JSON only')
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId, message },
      'Error setting welcome message, saved to JSON only'
    )
    // Ensure JSON is updated even if MongoDB fails
    setWelcomeMessage(guildId, message)
  }
}

/**
 * Get the welcome message for a guild (async, MongoDB primary)
 * @param {string} guildId - Guild ID
 * @returns {Promise<string>} Welcome message
 */
async function getWelcomeMessageAsync(guildId) {
  try {
    if (getConnectionStatus()) {
      const settings = await GuildSettings.findOne({ guildId })
      return settings?.welcome?.message || 'Welcome to the server!'
    } else {
      // Fallback to JSON
      logger.warn('MongoDB not connected, using JSON fallback')
      return getWelcomeMessage(guildId)
    }
  } catch (error) {
    logger.error(
      { error: error.message, guildId },
      'Error getting welcome message from MongoDB, falling back to JSON'
    )
    return getWelcomeMessage(guildId)
  }
}

// ===== OPTIMIZED QUERY FUNCTIONS =====

/**
 * Get guild settings with projection for covered queries (optimized for performance)
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object|null>} Guild settings with only frequently accessed fields
 */
async function getGuildSettingsOptimized(guildId) {
  try {
    if (!getConnectionStatus()) {
      return getGuildSettings(guildId)
    }

    // Use projection to create covered query (can be satisfied by index only)
    const settings = await GuildSettings.findOne(
      { guildId },
      {
        guildId: 1,
        disabledCommands: 1,
        'logs.channelId': 1,
        'logs.messageCreate': 1,
        'logs.messageDelete': 1,
        'logs.messageUpdate': 1,
        'logs.inviteCreate': 1,
        'logs.inviteDelete': 1,
        'welcome.enabled': 1,
        'welcome.channelId': 1,
        'welcome.message': 1,
        commandPermissions: 1,
      }
    )

    return settings
  } catch (error) {
    logger.error(
      { error: error.message, guildId },
      'Error getting optimized guild settings, falling back to standard query'
    )
    return getGuildSettings(guildId)
  }
}

/**
 * Check multiple command permissions in a single optimized query
 * @param {string} guildId - Guild ID
 * @param {Array<string>} commandNames - Array of command names to check
 * @param {Object} member - Discord GuildMember object
 * @returns {Promise<Object>} Object with command names as keys and boolean permission values
 */
async function checkMultiplePermissions(guildId, commandNames, member) {
  try {
    const settings = await getGuildSettingsOptimized(guildId)

    if (!settings) {
      // Guild not found, deny all permissions
      return Object.fromEntries(commandNames.map((name) => [name, false]))
    }

    // Process all permission checks in memory for better performance
    const results = {}
    for (const commandName of commandNames) {
      results[commandName] = hasCommandPermissionFromSettings(settings, commandName, member)
    }

    return results
  } catch (error) {
    logger.error(
      { error: error.message, guildId, commandNames },
      'Error checking multiple permissions, falling back to individual checks'
    )

    // Fallback to individual checks
    const results = {}
    for (const commandName of commandNames) {
      results[commandName] = await hasCommandPermissionAsync(guildId, commandName, member)
    }
    return results
  }
}

/**
 * Check permission using pre-loaded settings object (for batch operations)
 * @param {Object} settings - Guild settings object from getGuildSettingsOptimized
 * @param {string} commandName - Command name
 * @param {Object} member - Discord GuildMember object
 * @returns {boolean} True if member has permission
 */
function hasCommandPermissionFromSettings(settings, commandName, member) {
  // Server owner always has permission
  if (member.id === member.guild.ownerId) {
    return true
  }

  // Check if command is disabled
  if (settings.disabledCommands?.includes(commandName)) {
    return false
  }

  const allowedRoles = settings.commandPermissions?.get(commandName)

  // If command is in default-restricted list AND no specific roles are configured,
  // deny access (only owner can use)
  if (
    DEFAULT_RESTRICTED_COMMANDS.has(commandName) &&
    (!allowedRoles || allowedRoles.length === 0)
  ) {
    return false
  }

  // If no roles are configured (and command is not default-restricted), allow everyone
  if (!allowedRoles || allowedRoles.length === 0) {
    return true
  }

  // Check if member has any of the allowed roles
  const memberRoles = member.roles.cache.map((role) => role.id)
  return allowedRoles.some((roleId) => memberRoles.includes(roleId))
}

/**
 * Batch update multiple guild settings in a single transaction
 * @param {string} guildId - Guild ID
 * @param {Object} updates - Object containing settings to update
 * @returns {Promise<Object>} Update result
 */
async function batchUpdateGuildSettings(guildId, updates) {
  try {
    if (!getConnectionStatus()) {
      throw new Error('Database not connected')
    }

    const settings = await GuildSettings.findOne({ guildId })
    if (!settings) {
      throw new Error(`Guild settings not found for guild: ${guildId}`)
    }

    // Apply updates
    if (updates.commandPermissions !== undefined) {
      settings.commandPermissions = updates.commandPermissions
    }
    if (updates.disabledCommands !== undefined) {
      settings.disabledCommands = updates.disabledCommands
    }
    if (updates.logs !== undefined) {
      settings.logs = { ...settings.logs, ...updates.logs }
    }
    if (updates.welcome !== undefined) {
      settings.welcome = { ...settings.welcome, ...updates.welcome }
    }

    await settings.save()
    logger.info({ guildId, updates: Object.keys(updates) }, 'Batch guild settings update completed')

    return settings
  } catch (error) {
    logger.error({ error: error.message, guildId, updates }, 'Error in batch guild settings update')
    throw error
  }
}

/**
 * Get multiple guilds' settings in a single query (for bulk operations)
 * @param {Array<string>} guildIds - Array of guild IDs
 * @returns {Promise<Map>} Map of guildId -> settings object
 */
async function getMultipleGuildSettings(guildIds) {
  try {
    if (!getConnectionStatus()) {
      // Fallback to individual JSON lookups
      const results = new Map()
      for (const guildId of guildIds) {
        results.set(guildId, getGuildSettings(guildId))
      }
      return results
    }

    const settings = await GuildSettings.find(
      { guildId: { $in: guildIds } },
      {
        guildId: 1,
        disabledCommands: 1,
        'logs.channelId': 1,
        'logs.messageCreate': 1,
        'logs.messageDelete': 1,
        'logs.messageUpdate': 1,
        'logs.inviteCreate': 1,
        'logs.inviteDelete': 1,
        'welcome.enabled': 1,
        'welcome.channelId': 1,
        'welcome.message': 1,
        commandPermissions: 1,
      }
    )

    // Convert to Map for easy lookup
    const results = new Map()
    settings.forEach((setting) => {
      results.set(setting.guildId, setting)
    })

    // Fill in missing guilds with defaults
    for (const guildId of guildIds) {
      if (!results.has(guildId)) {
        results.set(guildId, getGuildSettings(guildId))
      }
    }

    return results
  } catch (error) {
    logger.error(
      { error: error.message, guildIds },
      'Error getting multiple guild settings, falling back to individual queries'
    )

    // Fallback to individual queries
    const results = new Map()
    for (const guildId of guildIds) {
      results.set(guildId, await getGuildSettingsAsync(guildId))
    }
    return results
  }
}

/**
 * Get the autorole settings from the JSON backup
 * @param {string} guildId - Guild ID
 * @returns {Object} Autorole settings with defaults filled in
 */
function getAutorole(guildId) {
  return { ...AUTOROLE_DEFAULTS, ...loadSettings()[guildId]?.autorole }
}

/**
 * Save the autorole settings to the JSON backup
 * @param {string} guildId - Guild ID
 * @param {Object} autorole - All autorole settings
 */
function saveAutorole(guildId, autorole) {
  const settings = loadSettings()
  settings[guildId] = { guildId, commandPermissions: {}, ...settings[guildId], autorole }
  saveSettings(settings)
}

/**
 * Get the autorole settings for a guild (async, MongoDB primary)
 * The web panel only writes to MongoDB, so a backup that differs is updated here.
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object>} Autorole settings with defaults filled in
 */
async function getAutoroleAsync(guildId) {
  const backup = getAutorole(guildId)
  try {
    if (!getConnectionStatus()) {
      logger.warn('MongoDB not connected, using JSON fallback')
      return backup
    }
    const settings = await GuildSettings.findOne({ guildId })
    const autorole = { ...AUTOROLE_DEFAULTS, ...settings?.autorole?.toObject() }
    if (!isDeepStrictEqual(autorole, backup)) saveAutorole(guildId, autorole)
    return autorole
  } catch (error) {
    logger.error(
      { error: error.message, guildId },
      'Error getting autorole settings from MongoDB, falling back to JSON'
    )
    return backup
  }
}

/**
 * Change some autorole settings for a guild (async, saves to both MongoDB and JSON)
 * @param {string} guildId - Guild ID
 * @param {Object} changes - The autorole settings to change
 */
async function updateAutoroleAsync(guildId, changes) {
  saveAutorole(guildId, { ...getAutorole(guildId), ...changes })
  try {
    if (!getConnectionStatus()) {
      logger.warn('MongoDB not connected, saved to JSON only')
      return
    }
    const update = Object.entries(changes).map(([key, value]) => [`autorole.${key}`, value])
    await GuildSettings.updateOne(
      { guildId },
      { $set: Object.fromEntries(update) },
      { upsert: true, runValidators: true }
    )
    logger.info({ guildId, changes }, 'Autorole settings updated (MongoDB + JSON)')
  } catch (error) {
    logger.error(
      { error: error.message, guildId },
      'Error updating autorole settings, saved to JSON only'
    )
  }
}

function readSectionAndSyncBackup(guildId, section, stored) {
  const defaults = SECTION_DEFAULTS[section]
  const current = { ...defaults, ...stored?.[section]?.toObject() }
  const settings = loadSettings()
  const backup = { ...defaults, ...settings[guildId]?.[section] }
  if (!isDeepStrictEqual(current, backup)) {
    settings[guildId] = {
      guildId,
      commandPermissions: {},
      ...settings[guildId],
      [section]: current,
    }
    saveSettings(settings)
  }
  return current
}

async function getSectionAsync(guildId, section) {
  if (!getConnectionStatus()) throw new Error('MongoDB is not connected')
  return runInOrder(`${section} settings ${guildId}`, async () =>
    readSectionAndSyncBackup(guildId, section, await GuildSettings.findOne({ guildId }))
  )
}

/**
 * Save to MongoDB, then to JSON
 * @param {string} guildId - Guild ID
 * @param {string} section - A key of SECTION_DEFAULTS
 * @param {Object} changes - The settings to change
 * @param {Object} [options]
 * @param {(settings: Object) => void} [options.onSaved] - Runs before the next read or change of the section
 * @param {string} [options.operator] - How MongoDB applies the changes, such as `$addToSet` for a list
 * @param {Object} [options.filter] - Only change settings that match this
 * @returns {Promise<boolean>} Whether the settings matched the filter
 */
async function updateSectionAsync(
  guildId,
  section,
  changes,
  { onSaved, operator = '$set', filter } = {}
) {
  if (!getConnectionStatus()) throw new Error('MongoDB is not connected')
  const update = Object.entries(changes).map(([key, value]) => [`${section}.${key}`, value])
  const isSaved = await runInOrder(`${section} settings ${guildId}`, async () => {
    const stored = await GuildSettings.findOneAndUpdate(
      { guildId, ...filter },
      { [operator]: Object.fromEntries(update) },
      { upsert: !filter, runValidators: true, returnDocument: 'after' }
    )
    if (!stored) return false
    const settings = readSectionAndSyncBackup(guildId, section, stored)
    onSaved?.(settings)
    return true
  })
  if (isSaved) {
    logger.info({ guildId, section, operator, changes }, 'Guild settings updated (MongoDB + JSON)')
  }
  return isSaved
}

/**
 * Get the leveling settings for a guild from MongoDB, never from the backup or the cache
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object>} Leveling settings with defaults filled in
 * @throws If MongoDB can't be read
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
 * @throws If MongoDB can't be read
 */
function getCachedLevelingAsync(guildId) {
  const cached = levelingCache.get(guildId)
  if (cached?.expiresAt > Date.now()) return cached.leveling

  return cacheLeveling(guildId, getLevelingAsync(guildId))
}

/**
 * Change some leveling settings for a guild (async, saves to MongoDB, then to JSON)
 * @param {string} guildId - Guild ID
 * @param {Object} changes - The leveling settings to change
 * @throws If MongoDB can't be written
 */
const updateLevelingAsync = (guildId, changes) =>
  updateSectionAsync(guildId, 'leveling', changes, {
    onSaved: (leveling) => cacheLeveling(guildId, Promise.resolve(leveling)),
  })

/**
 * Get the birthday settings for a guild from MongoDB, never from the backup
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object>} Birthday settings with defaults filled in
 * @throws If MongoDB can't be read
 */
const getBirthdayAsync = (guildId) => getSectionAsync(guildId, 'birthday')

/**
 * Change some birthday settings for a guild (async, saves to MongoDB, then to JSON)
 * @param {string} guildId - Guild ID
 * @param {Object} changes - The birthday settings to change
 * @throws If MongoDB can't be written
 */
const updateBirthdayAsync = (guildId, changes) => updateSectionAsync(guildId, 'birthday', changes)

/**
 * Get the giveaway settings for a guild from MongoDB, never from the backup
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object>} Giveaway settings with defaults filled in
 * @throws If MongoDB can't be read
 */
const getGiveawayAsync = (guildId) => getSectionAsync(guildId, 'giveaway')

/**
 * Change some giveaway settings for a guild (async, saves to MongoDB, then to JSON)
 * @param {string} guildId - Guild ID
 * @param {Object} changes - The giveaway settings to change
 * @param {string} [operator] - `$addToSet` or `$pull` to change one entry of a list
 * @throws If MongoDB can't be written
 */
const updateGiveawayAsync = (guildId, changes, operator) =>
  updateSectionAsync(guildId, 'giveaway', changes, { operator })

/**
 * Get the live alert settings for a guild from MongoDB, never from the backup
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object>} Live alert settings with defaults filled in
 * @throws If MongoDB can't be read
 */
const getLiveAsync = (guildId) => getSectionAsync(guildId, 'live')

/**
 * Change some live alert settings for a guild (async, saves to MongoDB, then to JSON)
 * @param {string} guildId - Guild ID
 * @param {Object} changes - The live alert settings to change, except the streamers
 * @throws If MongoDB can't be written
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
  await runInOrder(`live settings ${guildId}`, async () => {
    await GuildSettings.updateOne({ guildId }, { $unset: { live: 1 } })
    const settings = loadSettings()
    delete settings[guildId]?.live
    saveSettings(settings)
  })
}

/**
 * Get the ticket settings for a guild from MongoDB, never from the backup
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object>} Ticket settings with defaults filled in
 * @throws If MongoDB can't be read
 */
const getTicketsAsync = (guildId) => getSectionAsync(guildId, 'tickets')

/**
 * Change some ticket settings for a guild (async, saves to MongoDB, then to JSON)
 * @param {string} guildId - Guild ID
 * @param {Object} changes - The ticket settings to change
 * @param {string} [operator] - `$push`, `$addToSet` or `$pull` to change one entry of a list
 * @throws If MongoDB can't be written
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
 * @throws If MongoDB can't be written
 */
const updateTicketTypeAsync = (guildId, typeId, changes, operator) =>
  updateSectionAsync(
    guildId,
    'tickets',
    Object.fromEntries(Object.entries(changes).map(([key, value]) => [`types.$.${key}`, value])),
    { operator, filter: { 'tickets.types.id': typeId } }
  )

module.exports = {
  // Legacy JSON-based functions (for backward compatibility)
  loadSettings,
  saveSettings,
  getGuildSettings,
  setCommandRole,
  removeCommandRole,
  hasCommandPermission,
  resetGuildPermissions,
  setLogChannel,
  getLogChannel,
  setLogMessageCreate,
  getLogMessageCreate,
  setLogMessageDelete,
  getLogMessageDelete,
  setLogMessageUpdate,
  getLogMessageUpdate,
  setLogInviteCreate,
  getLogInviteCreate,
  setLogInviteDelete,
  getLogInviteDelete,
  setWelcomeEnabled,
  getWelcomeEnabled,
  setWelcomeChannel,
  getWelcomeChannel,
  setWelcomeMessage,
  getWelcomeMessage,

  // New async MongoDB-based functions
  getGuildSettingsAsync,
  setCommandRoleAsync,
  removeCommandRoleAsync,
  isCommandDisabledAsync,
  disableCommandAsync,
  enableCommandAsync,
  hasCommandPermissionAsync,
  resetGuildPermissionsAsync,
  setLogChannelAsync,
  getLogChannelAsync,
  setLogMessageCreateAsync,
  getLogMessageCreateAsync,
  setLogMessageDeleteAsync,
  getLogMessageDeleteAsync,
  setLogMessageUpdateAsync,
  getLogMessageUpdateAsync,
  setLogInviteCreateAsync,
  getLogInviteCreateAsync,
  setLogInviteDeleteAsync,
  getLogInviteDeleteAsync,
  setWelcomeEnabledAsync,
  getWelcomeEnabledAsync,
  setWelcomeChannelAsync,
  getWelcomeChannelAsync,
  setWelcomeMessageAsync,
  getWelcomeMessageAsync,
  getAutoroleAsync,
  updateAutoroleAsync,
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

  // Optimized query functions for many guilds
  getGuildSettingsOptimized,
  checkMultiplePermissions,
  hasCommandPermissionFromSettings,
  batchUpdateGuildSettings,
  getMultipleGuildSettings,

  // Constants
  DEFAULT_RESTRICTED_COMMANDS,
  MAX_STREAMERS,
}
