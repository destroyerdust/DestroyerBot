const mongoose = require('mongoose')

const personSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    name: { type: String, required: true },
  },
  { _id: false }
)

const eventSchema = new mongoose.Schema(
  {
    action: {
      type: String,
      enum: ['opened', 'claimed', 'unclaimed', 'closed', 'reopened', 'added', 'removed'],
      required: true,
    },
    by: { type: personSchema, required: true },
    via: { type: String, enum: ['discord', 'web', 'auto'], required: true },
    // Who was added or removed
    userId: { type: String, default: null },
    at: { type: Date, required: true },
  },
  { _id: false }
)

const requestSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    action: {
      type: String,
      enum: ['claim', 'unclaim', 'close', 'reopen', 'add', 'remove'],
      required: true,
    },
    by: { type: personSchema, required: true },
    reason: { type: String, default: '' },
    // Who to add or remove
    userId: { type: String, default: null },
    requestedAt: { type: Date, required: true },
  },
  { _id: false }
)

// The web panel has the same model. Messages and the details from the form stay in Discord
const ticketSchema = new mongoose.Schema(
  {
    guildId: { type: String, required: true },
    number: { type: Number, required: true },
    typeId: { type: String, required: true },
    // Kept for after the type is removed
    typeName: { type: String, required: true },
    threadId: { type: String, required: true },
    openerId: { type: String, required: true },
    openerName: { type: String, required: true },
    subject: { type: String, required: true },
    status: { type: String, enum: ['open', 'closed'], default: 'open' },
    // 'staff' if the member wrote last
    waitingOn: { type: String, enum: ['staff', 'member'], default: 'staff' },
    claimedBy: { type: personSchema, default: null },
    // The last message from a person, in Discord or in the web panel
    lastActivityAt: { type: Date, required: true },
    // When the bot wrote that the ticket will close soon
    warnedAt: { type: Date, default: null },
    closedAt: { type: Date, default: null },
    closedBy: { type: personSchema, default: null },
    closeReason: { type: String, default: '' },
    // The last 100
    events: { type: [eventSchema], default: [] },
    // Whether the thread says that the opener left the server. Only the bot uses this
    openerLeft: { type: Boolean, default: false },
    // Set by the web panel, and cleared by the bot in the same update that applies it
    request: { type: requestSchema, default: null },
    // Why the last request from the web panel could not be done. Null after a success
    problem: { type: String, default: null },
    // 90 days after closing, or 30 days after the bot left the server
    deleteAt: { type: Date, default: null },
  },
  { timestamps: true }
)

ticketSchema.index({ guildId: 1, number: 1 }, { name: 'guild_number', unique: true })
ticketSchema.index({ threadId: 1 }, { name: 'thread', unique: true })
ticketSchema.index({ guildId: 1, status: 1, lastActivityAt: 1 }, { name: 'guild_status_activity' })
ticketSchema.index({ openerId: 1, guildId: 1, status: 1 }, { name: 'opener_guild_status' })
ticketSchema.index({ deleteAt: 1 }, { name: 'ticket_expiry', expireAfterSeconds: 0 })

module.exports = mongoose.model('Ticket', ticketSchema)
