const mongoose = require('mongoose')

const NINETY_DAYS_IN_SECONDS = 90 * 24 * 60 * 60

const savedMemberRolesSchema = new mongoose.Schema({
  guildId: { type: String, required: true },
  userId: { type: String, required: true },
  roleIds: { type: [String], default: [] },
  savedAt: { type: Date, default: Date.now },
})

savedMemberRolesSchema.index({ guildId: 1, userId: 1 }, { name: 'guild_member', unique: true })
savedMemberRolesSchema.index(
  { savedAt: 1 },
  { name: 'saved_roles_expiry', expireAfterSeconds: NINETY_DAYS_IN_SECONDS }
)

// The web panel deletes from this collection, so the name is fixed
module.exports = mongoose.model('SavedMemberRoles', savedMemberRolesSchema, 'savedmemberroles')
