const mongoose = require('mongoose')

const livePostSchema = new mongoose.Schema({
  guildId: { type: String, required: true },
  liveChannelId: { type: mongoose.Schema.Types.ObjectId, required: true },
  streamId: { type: String, required: true },
  channelId: { type: String, default: null },
  // Null until Discord accepted the post
  messageId: { type: String, default: null },
  // What the post shows
  title: { type: String, default: '' },
  game: { type: String, default: '' },
  editedAt: { type: Date, required: true },
  // Set once the post is finished and must not be touched again
  deleteAt: { type: Date, default: null },
})

// Stops a second post for the same stream
livePostSchema.index(
  { guildId: 1, liveChannelId: 1, streamId: 1 },
  { name: 'guild_stream', unique: true }
)
livePostSchema.index({ liveChannelId: 1, deleteAt: 1 }, { name: 'channel_open' })
// Posts without a date in deleteAt never expire
livePostSchema.index({ deleteAt: 1 }, { name: 'post_expiry', expireAfterSeconds: 0 })

module.exports = mongoose.model('LivePost', livePostSchema)
