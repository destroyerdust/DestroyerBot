/**
 * @fileoverview Asks the platforms, and leaves one that fails alone for a while.
 */

const { TimestampStyles, time } = require('discord.js')
const { MINUTE_MS } = require('../duration')
const logger = require('../../logger')
const platforms = require('../livePlatforms')
const { PlatformError } = require('../livePlatforms/request')

const MAX_WAIT_MS = 30 * MINUTE_MS
/** Platforms that failed: how often in a row, when to ask again, and what happened */
const waits = new Map()

/** Call this after the platform answered */
const forgetFailures = (platform) => waits.delete(platform)

const isWaiting = (platform) => waits.get(platform)?.until > Date.now()

/**
 * Ask a platform. After an error it is left alone for a while, longer each time
 * @param {string} platform - A key of the platforms
 * @param {(api: Object) => Promise} run
 * @throws {PlatformError} If the platform fails, or failed a moment ago
 */
async function ask(platform, run) {
  if (isWaiting(platform)) throw new PlatformError(waits.get(platform).message)
  const api = platforms[platform]
  try {
    return await run(api)
  } catch (error) {
    // Only messages that are known to have no keys or links in them
    const message =
      error instanceof PlatformError
        ? error.message
        : `${api.label} sent an unexpected answer (${error.name})`
    const failures = (waits.get(platform)?.failures ?? 0) + 1
    const delay =
      error.retryAfterMs ?? Math.min(api.checkEveryMs * 2 ** (failures - 1), MAX_WAIT_MS)
    const until = Date.now() + delay
    waits.set(platform, { failures, until, message })
    logger.warn({ platform, error: message, until: new Date(until) }, 'A live platform failed')
    throw new PlatformError(message)
  }
}

/**
 * Explain which platforms can't be asked right now
 * @param {string[]} keys - Keys of the platforms
 * @returns {string[]}
 */
function getPlatformProblems(keys) {
  return keys
    .filter((key) => platforms[key].isSetUp() && isWaiting(key))
    .map((key) => {
      const { message, until } = waits.get(key)
      const retryAt = time(new Date(until), TimestampStyles.RelativeTime)
      return `${message}. I'll try again ${retryAt}.`
    })
}

module.exports = { forgetFailures, ask, getPlatformProblems }
