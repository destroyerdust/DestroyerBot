const mongoose = require('mongoose')

// There is no level here, because it follows from the XP
const memberLevelSchema = new mongoose.Schema({
  guildId: { type: String, required: true },
  userId: { type: String, required: true },
  xp: { type: Number, default: 0 },
  lastXpAt: { type: Date, default: null },
  inGuild: { type: Boolean, default: true },
})

memberLevelSchema.index({ guildId: 1, userId: 1 }, { name: 'guild_member', unique: true })
memberLevelSchema.index({ guildId: 1, inGuild: 1, xp: -1, userId: 1 }, { name: 'leaderboard' })

module.exports = mongoose.model('MemberLevel', memberLevelSchema)
