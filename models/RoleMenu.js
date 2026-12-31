const mongoose = require('mongoose')

const menuRoleSchema = new mongoose.Schema(
  {
    roleId: { type: String, required: true },
    label: { type: String, required: true },
    emoji: { type: String, default: null },
  },
  { _id: false }
)

const roleMenuSchema = new mongoose.Schema(
  {
    guildId: { type: String, required: true },
    title: { type: String, required: true },
    description: { type: String, default: '' },
    style: { type: String, enum: ['buttons', 'dropdown'], default: 'buttons' },
    mode: { type: String, enum: ['several', 'one'], default: 'several' },
    requiredRoleId: { type: String, default: null },
    // In display order
    roles: { type: [menuRoleSchema], default: [] },
    // Both are set while the menu is posted, and both are null otherwise
    channelId: { type: String, default: null },
    messageId: { type: String, default: null },
    createdBy: { type: String, required: true },
  },
  {
    timestamps: true,
    // The web panel edits the same menus. Saving a menu that changed since it was loaded throws
    optimisticConcurrency: true,
  }
)

roleMenuSchema.index({ guildId: 1 }, { name: 'guild_role_menus' })

module.exports = mongoose.model('RoleMenu', roleMenuSchema)
