const mongoose = require('mongoose')
const { MAX_LEVEL } = require('../utils/levelCurve')

const logSettingsSchema = new mongoose.Schema({
  channelId: {
    type: String,
    default: null,
  },
  messageCreate: {
    type: Boolean,
    default: true,
  },
  messageDelete: {
    type: Boolean,
    default: true,
  },
  messageUpdate: {
    type: Boolean,
    default: true,
  },
  inviteCreate: {
    type: Boolean,
    default: true,
  },
  inviteDelete: {
    type: Boolean,
    default: true,
  },
})

const welcomeSettingsSchema = new mongoose.Schema({
  enabled: {
    type: Boolean,
    default: false,
  },
  channelId: {
    type: String,
    default: null,
  },
  message: {
    type: String,
    default: 'Welcome to the server!',
  },
})

const autoroleSettingsSchema = new mongoose.Schema(
  {
    enabled: { type: Boolean, default: false },
    roleIds: { type: [String], default: [] },
    botRoleIds: { type: [String], default: [] },
    delayMinutes: { type: Number, default: 0, min: 0, max: 10080 },
    restoreEnabled: { type: Boolean, default: false },
  },
  { _id: false }
)

const levelingSettingsSchema = new mongoose.Schema(
  {
    enabled: { type: Boolean, default: false },
    xpMin: { type: Number, default: 15, min: 1, max: 1000 },
    xpMax: { type: Number, default: 25, min: 1, max: 1000 },
    cooldownSeconds: { type: Number, default: 60, min: 0, max: 3600 },
    announceMode: { type: String, enum: ['current', 'fixed', 'off'], default: 'current' },
    announceChannelId: { type: String, default: null },
    message: { type: String, default: '{user} reached level {level}!', maxlength: 2000 },
    excludedChannelIds: { type: [String], default: [] },
    excludedRoleIds: { type: [String], default: [] },
    rewards: {
      type: [
        new mongoose.Schema(
          {
            level: { type: Number, required: true, min: 1, max: 500 },
            roleId: { type: String, required: true },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    rewardMode: { type: String, enum: ['keepAll', 'highestOnly'], default: 'keepAll' },
    maxLevel: { type: Number, default: 500, min: 1, max: MAX_LEVEL },
  },
  { _id: false }
)

const birthdaySettingsSchema = new mongoose.Schema(
  {
    enabled: { type: Boolean, default: false },
    channelId: { type: String, default: null },
    message: { type: String, default: 'Happy birthday {users}!', maxlength: 1000 },
    hour: { type: Number, default: 9, min: 0, max: 23 },
    timezone: { type: String, default: 'America/New_York' },
    roleId: { type: String, default: null },
    showAge: { type: Boolean, default: true },
  },
  { _id: false }
)

const giveawaySettingsSchema = new mongoose.Schema(
  {
    hostRoleIds: { type: [String], default: [] },
    dmWinners: { type: Boolean, default: false },
  },
  { _id: false }
)

const liveSettingsSchema = new mongoose.Schema(
  {
    enabled: { type: Boolean, default: false },
    channelId: { type: String, default: null },
    message: { type: String, default: '{streamer} is live on {platform}!', maxlength: 1000 },
    roleId: { type: String, default: null },
    onEnd: { type: String, enum: ['edit', 'delete'], default: 'edit' },
    streamers: {
      type: [
        new mongoose.Schema(
          {
            platform: { type: String, required: true },
            name: { type: String, required: true },
            // Null means that the setting of the server counts
            channelId: { type: String, default: null },
            message: { type: String, default: null, maxlength: 1000 },
            roleId: { type: String, default: null },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
  },
  { _id: false }
)

const ticketTypeSchema = new mongoose.Schema(
  {
    // Made where the type is added, so that its tickets survive a new name
    id: { type: String, required: true },
    name: { type: String, required: true, maxlength: 80 },
    description: { type: String, default: '', maxlength: 100 },
    emoji: { type: String, default: null },
    staffRoleIds: { type: [String], default: [] },
  },
  { _id: false }
)

const ticketSettingsSchema = new mongoose.Schema(
  {
    types: { type: [ticketTypeSchema], default: [] },
    panelChannelId: { type: String, default: null },
    panelTitle: { type: String, default: 'Need help?', maxlength: 100 },
    panelDescription: {
      type: String,
      default: 'Open a private ticket with our staff.',
      maxlength: 2000,
    },
    transcriptChannelId: { type: String, default: null },
    maxOpenPerMember: { type: Number, default: 1, min: 1, max: 5 },
    // 0 turns it off
    autoCloseDays: { type: Number, default: 7, min: 0, max: 30 },
    // Only the bot changes the fields below
    nextNumber: { type: Number, default: 1 },
    panelMessageId: { type: String, default: null },
    // Where that message is. The web panel can pick another panelChannelId before the bot moves it
    panelPostedChannelId: { type: String, default: null },
    // Why the panel could not be posted, for the web panel. Null after a success
    panelProblem: { type: String, default: null },
  },
  { _id: false }
)

const guildSettingsSchema = new mongoose.Schema(
  {
    guildId: {
      type: String,
      required: true,
      unique: true,
    },
    commandPermissions: {
      type: Map,
      of: [String], // Array of role IDs
      default: {},
    },
    disabledCommands: {
      type: [String], // Array of command names
      default: [],
    },
    logs: logSettingsSchema,
    welcome: welcomeSettingsSchema,
    autorole: autoroleSettingsSchema,
    leveling: levelingSettingsSchema,
    birthday: birthdaySettingsSchema,
    giveaway: giveawaySettingsSchema,
    live: liveSettingsSchema,
    tickets: ticketSettingsSchema,
    // The last day whose birthdays were posted, as YYYY-MM-DD in the server's timezone
    lastBirthdayPost: { type: String, default: null },
  },
  {
    timestamps: true, // Adds createdAt and updatedAt
  }
)

// Create optimized indexes for better query performance
// Note: guildId index is automatically created by unique: true constraint

// Essential single-field indexes for frequent queries
guildSettingsSchema.index({ disabledCommands: 1 }, { name: 'disabled_commands' })
guildSettingsSchema.index({ 'logs.channelId': 1 }, { name: 'log_channel' })
guildSettingsSchema.index({ 'welcome.channelId': 1 }, { name: 'welcome_channel' })

// Critical compound indexes for common query patterns
guildSettingsSchema.index(
  {
    guildId: 1,
    disabledCommands: 1,
  },
  { name: 'guild_disabled_commands' }
)

guildSettingsSchema.index(
  {
    guildId: 1,
    'logs.channelId': 1,
  },
  { name: 'guild_log_channel' }
)

guildSettingsSchema.index(
  {
    guildId: 1,
    'welcome.enabled': 1,
    'welcome.channelId': 1,
  },
  { name: 'guild_welcome_settings' }
)

// Permission query optimization with partial index
guildSettingsSchema.index(
  {
    guildId: 1,
    commandPermissions: 1,
  },
  {
    name: 'guild_command_permissions',
    partialFilterExpression: {
      commandPermissions: { $exists: true, $ne: {} },
    },
  }
)

// Sparse indexes for optional features (only index active configurations)
guildSettingsSchema.index(
  {
    'logs.channelId': 1,
  },
  {
    name: 'active_log_channels',
    sparse: true,
    partialFilterExpression: {
      'logs.channelId': { $ne: null },
    },
  }
)

guildSettingsSchema.index(
  {
    'welcome.channelId': 1,
  },
  {
    name: 'active_welcome_channels',
    sparse: true,
    partialFilterExpression: {
      'welcome.enabled': true,
      'welcome.channelId': { $ne: null },
    },
  }
)

// Query performance indexes for maintenance and analytics
guildSettingsSchema.index(
  {
    updatedAt: 1,
    guildId: 1,
  },
  { name: 'recent_updates' }
)

guildSettingsSchema.index(
  {
    createdAt: 1,
  },
  { name: 'creation_date' }
)

// Static method to find or create guild settings
guildSettingsSchema.statics.findOrCreate = async function (guildId) {
  let settings = await this.findOne({ guildId })
  if (!settings) {
    settings = new this({ guildId })
    await settings.save()
  }
  return settings
}

module.exports = mongoose.model('GuildSettings', guildSettingsSchema)
