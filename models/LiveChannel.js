const mongoose = require('mongoose')

// A followed channel, shared by all servers. Only the bot writes it, the web panel reads it
const liveChannelSchema = new mongoose.Schema({
  platform: { type: String, required: true },
  // Every name that leads here, as the settings store it. Old ones stay, for channels that were renamed
  names: { type: [String], required: true },
  platformId: { type: String, default: null },
  // The name to show
  name: { type: String, required: true },
  // Why the bot can't check it
  problem: { type: String, enum: ['notFound', 'limit', 'notSetUp', null], default: null },
  // 'ending' means that the stream stopped less than 10 minutes ago and may come back
  status: { type: String, enum: ['offline', 'live', 'ending'], default: 'offline' },
  // The first stream ID of the session. Posts belong to it, also when the stream drops and returns
  streamId: { type: String, default: null },
  // The stream ID that was live at the last check
  currentStreamId: { type: String, default: null },
  title: { type: String, default: '' },
  game: { type: String, default: '' },
  imageUrl: { type: String, default: null },
  startedAt: { type: Date, default: null },
  endedAt: { type: Date, default: null },
  lastLiveAt: { type: Date, default: null },
  // Servers that have no post yet get one until then
  announceUntil: { type: Date, default: null },
  // The last check for a stream, or the last lookup of a name that was not found
  lastCheckedAt: { type: Date, default: null },
  // Since when the platform doesn't know the account any more
  failingSince: { type: Date, default: null },
})

liveChannelSchema.index(
  { platform: 1, platformId: 1 },
  {
    name: 'platform_id',
    unique: true,
    partialFilterExpression: { platformId: { $type: 'string' } },
  }
)
liveChannelSchema.index({ platform: 1, names: 1 }, { name: 'platform_name', unique: true })

module.exports = mongoose.model('LiveChannel', liveChannelSchema)
