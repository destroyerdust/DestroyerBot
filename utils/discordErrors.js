const { DiscordAPIError, RESTJSONErrorCodes } = require('discord.js')

/**
 * Whether Discord understood a request and said no, so trying again won't help. Lower codes are
 * timeouts and outages, and errors of MongoDB have codes of their own
 * @param {Error} error
 * @returns {boolean}
 */
const isRefusal = (error) => error instanceof DiscordAPIError && error.code >= 10_000

/**
 * Whether a request failed because someone deleted the message or its channel
 * @param {Error} error
 * @returns {boolean}
 */
const wasDeleted = ({ code }) =>
  [RESTJSONErrorCodes.UnknownMessage, RESTJSONErrorCodes.UnknownChannel].includes(code)

module.exports = { isRefusal, wasDeleted }
