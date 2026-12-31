const mongoose = require('mongoose')

const THIRTY_DAYS_IN_SECONDS = 30 * 24 * 60 * 60

const birthdaySchema = new mongoose.Schema({
  guildId: { type: String, required: true },
  userId: { type: String, required: true },
  month: { type: Number, required: true },
  day: { type: Number, required: true },
  year: { type: Number, default: null },
  showAge: { type: Boolean, default: false },
  hidden: { type: Boolean, default: false },
  // When the member or the bot left the server. Null while both are in it
  leftAt: { type: Date, default: null },
})

birthdaySchema.index({ guildId: 1, userId: 1 }, { name: 'guild_member', unique: true })
birthdaySchema.index({ guildId: 1, month: 1, day: 1 }, { name: 'guild_date' })
// Birthdays without a date in leftAt never expire
birthdaySchema.index(
  { leftAt: 1 },
  { name: 'left_expiry', expireAfterSeconds: THIRTY_DAYS_IN_SECONDS }
)

module.exports = mongoose.model('Birthday', birthdaySchema)
