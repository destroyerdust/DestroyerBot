const mongoose = require('mongoose')

const requestSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    action: { type: String, enum: ['start', 'end', 'cancel', 'reroll'], required: true },
    // The winner to replace, or null for all of them
    userId: { type: String, default: null },
    requestedAt: { type: Date, required: true },
  },
  { _id: false }
)

const announcementSchema = new mongoose.Schema(
  {
    nonce: { type: String, required: true, maxlength: 25 },
    isReroll: { type: Boolean, default: false },
    userIds: { type: [String], default: [] },
  },
  { _id: false }
)

// The web panel has the same model
const giveawaySchema = new mongoose.Schema(
  {
    guildId: { type: String, required: true },
    channelId: { type: String, required: true },
    hostId: { type: String, required: true },
    prize: { type: String, required: true },
    messageId: { type: String, default: null },
    description: { type: String, default: '' },
    winnerCount: { type: Number, default: 1, min: 1, max: 20 },
    requiredRoleId: { type: String, default: null },
    minAccountDays: { type: Number, default: 0, min: 0 },
    minServerDays: { type: Number, default: 0, min: 0 },
    // The planned end
    endsAt: { type: Date, required: true },
    // Only the bot changes this after the web panel stores 'starting'
    status: {
      type: String,
      enum: ['starting', 'active', 'ended', 'cancelled', 'failed'],
      default: 'starting',
    },
    winnerIds: { type: [String], default: [] },
    pastWinnerIds: { type: [String], default: [] },
    endedAt: { type: Date, default: null },
    // Set by the web panel, and cleared by the bot in the same update that applies it
    request: { type: requestSchema, default: null },
    // Why the last request from the web panel could not be done. Null after a success
    problem: { type: String, default: null },
    // Winners who still have to be told. Set in the same update that picks them
    announcement: { type: announcementSchema, default: null },
    // 30 days after the end
    deleteAt: { type: Date, required: true },
  },
  { timestamps: true }
)

giveawaySchema.index({ guildId: 1, status: 1 }, { name: 'guild_status' })
giveawaySchema.index({ deleteAt: 1 }, { name: 'giveaway_expiry', expireAfterSeconds: 0 })

module.exports = mongoose.model('Giveaway', giveawaySchema)
