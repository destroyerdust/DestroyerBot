const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const UNITS = { m: MINUTE_MS, h: HOUR_MS, d: DAY_MS, w: 7 * DAY_MS }

/**
 * Read a duration such as `2d 6h`. Each of w, d, h and m can be used once
 * @param {string} text
 * @returns {number|null} Milliseconds, or null if it can't be read
 */
function parseDuration(text) {
  if (!/^\s*(\d+\s*[wdhm]\s*)+$/i.test(text)) return null
  const parts = [...text.toLowerCase().matchAll(/(\d+)\s*([wdhm])/g)]
  if (new Set(parts.map(([, , unit]) => unit)).size < parts.length) return null
  return parts.reduce((total, [, amount, unit]) => total + amount * UNITS[unit], 0)
}

const formatDays = (count) => (count === 1 ? '1 day' : `${count} days`)

module.exports = { MINUTE_MS, DAY_MS, parseDuration, formatDays }
