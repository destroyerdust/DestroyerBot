/**
 * @fileoverview Tells servers when the streamers they follow go live.
 * The settings hold only what admins chose. LiveChannel holds what the bot found out about a
 * channel, once for all servers, and LivePost is the post of one stream in one server.
 */

const GuildSettings = require('../../models/GuildSettings')
const { createGuildCleanup } = require('../guildCleanup')
const { deleteLiveAsync } = require('../guildSettings')
const { checkPlatform, startChecking } = require('./checking')
const { getPlatformProblems } = require('./asking')
const { describeStreamer, findChannels, lookUpStreamer } = require('./channels')
const { getPingProblem, buildAlert, withDefaults } = require('./messages')
const { getChannelId } = require('./posts')

const UNAVAILABLE = 'Live alerts are unavailable right now. Try again later.'

const cleanup = createGuildCleanup({
  type: 'live-cleanup',
  findGuildIds: (filter) =>
    GuildSettings.distinct('guildId', { ...filter, live: { $exists: true } }),
  deleteData: deleteLiveAsync,
})

module.exports = {
  UNAVAILABLE,
  getPlatformProblems,
  describeStreamer,
  findChannels,
  getPingProblem,
  buildAlert,
  withDefaults,
  getChannelId,
  lookUpStreamer,
  checkPlatform,
  startChecking,
  ...cleanup,
}
