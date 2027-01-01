/**
 * The platforms that can be followed. Every file here exports:
 * - label: the platform's name
 * - checkEveryMs, refreshEveryMs: how often to check for streams, and to read names again
 * - isSetUp(): whether the bot has its keys
 * - lookUp(name) -> { platformId, name } or null, with a name from parseStreamer
 * - refresh(platformIds) -> Map of platformId to name, without the accounts that are gone
 * - check(channels) -> Map of platformId to stream, with only the channels that are live
 * - getUrl(channel): the link to the stream
 * - getMaxChannels(): only if the platform limits how many channels the bot can follow
 */
module.exports = {
  twitch: require('./twitch'),
  kick: require('./kick'),
  youtube: require('./youtube'),
}
