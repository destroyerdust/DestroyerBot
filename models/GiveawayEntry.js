const mongoose = require('mongoose')

const giveawayEntrySchema = new mongoose.Schema({
  giveawayId: { type: mongoose.Schema.Types.ObjectId, required: true },
  userId: { type: String, required: true },
  enteredAt: { type: Date, default: Date.now },
  // The same day as the giveaway
  deleteAt: { type: Date, required: true },
})

giveawayEntrySchema.index({ giveawayId: 1, userId: 1 }, { name: 'giveaway_member', unique: true })
giveawayEntrySchema.index({ deleteAt: 1 }, { name: 'entry_expiry', expireAfterSeconds: 0 })

module.exports = mongoose.model('GiveawayEntry', giveawayEntrySchema)
