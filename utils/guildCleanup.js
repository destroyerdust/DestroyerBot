const logger = require('../logger')
const { getConnectionStatus } = require('./database')
const { cancelJobs, findJobs, registerJobHandler, scheduleJob } = require('./scheduler')

const DELAY_MS = 30 * 24 * 60 * 60 * 1000

/**
 * Delete what a feature stored about a server 30 days after the bot left it, unless the bot returns
 * @param {Object} feature
 * @param {string} feature.type - Job type
 * @param {(filter?: Object) => Promise<string[]>} feature.findGuildIds - The servers it has data of
 * @param {(guildId: string) => Promise} feature.deleteData
 */
function createGuildCleanup({ type, findGuildIds, deleteData }) {
  /**
   * Plan the cleanup of a server that the bot left
   * @param {string} guildId
   */
  async function handleGuildRemoved(guildId) {
    if (!getConnectionStatus()) return
    await cancelJobs({ type, guildId })
    if ((await findGuildIds({ guildId })).length === 0) return
    await scheduleJob({ type, guildId, runAt: new Date(Date.now() + DELAY_MS) })
  }

  /**
   * Keep the data of a server that the bot returned to
   * @param {string} guildId
   */
  async function handleGuildJoined(guildId) {
    if (getConnectionStatus()) await cancelJobs({ type, guildId })
  }

  /**
   * Catch up on servers that the bot joined or left while it was offline
   * @param {import('discord.js').Client} client
   */
  async function catchUp(client) {
    if (!getConnectionStatus()) return
    await cancelJobs({ type, guildId: { $in: [...client.guilds.cache.keys()] } })
    for (const guildId of await findGuildIds()) {
      if (client.guilds.cache.has(guildId)) continue
      try {
        const planned = await findJobs({ type, guildId, status: { $ne: 'failed' } })
        if (planned.length === 0) await handleGuildRemoved(guildId)
      } catch (error) {
        logger.warn({ guildId, type, error: error.message }, 'Could not plan a cleanup')
      }
    }
  }

  registerJobHandler(type, async ({ guildId }, client) => {
    if (!client.guilds.cache.has(guildId)) await deleteData(guildId)
  })

  return { handleGuildRemoved, handleGuildJoined, catchUp }
}

module.exports = { createGuildCleanup }
