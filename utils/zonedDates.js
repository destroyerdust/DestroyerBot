/**
 * @fileoverview Days and hours in a timezone, without Discord or MongoDB.
 * Dates are YYYY-MM-DD strings in that timezone, so they can be compared as text.
 * The web panel's api/_lib/birthday.js must accept the same timezones.
 */

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * Get a function that tells the date and hour in a timezone
 * @param {string} timezone
 * @returns {(instant: Date|number) => {date: string, hour: number}}
 */
function createClock(timezone) {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
  })
  return (instant) => {
    const parts = format.formatToParts(instant).map(({ type, value }) => [type, value])
    const { year, month, day, hour } = Object.fromEntries(parts)
    return { date: `${year}-${month}-${day}`, hour: Number(hour) }
  }
}

const getToday = (timezone, now = new Date()) => createClock(timezone)(now).date

/**
 * Whether a timezone has a name that Node knows. Fixed offsets such as +05:00 don't count
 * @param {string} name
 * @returns {boolean}
 */
function isKnownTimezone(name) {
  try {
    createClock(name)
    return /^[a-z]/i.test(name)
  } catch {
    return false
  }
}

/**
 * Get the next day that still needs something: today, or the day after the last one if that is later
 * @param {string} timezone
 * @param {string|null} doneDate - The last day that is done
 * @param {Date} now
 * @returns {string}
 */
function getNextDate(timezone, doneDate, now) {
  const today = getToday(timezone, now)
  if (!doneDate || doneDate < today) return today
  return new Date(Date.parse(doneDate) + DAY).toISOString().slice(0, 10)
}

/**
 * Get the moment an hour starts on a day. When the clocks skip the hour, it is the next hour of that
 * day, or else the last one. When an hour happens twice, it is the first
 * @param {string} date
 * @param {{hour: number, timezone: string}} when
 * @returns {Date}
 */
function getHourStart(date, { hour, timezone }) {
  const readClock = createClock(timezone)
  // The day starts first at UTC+14 and ends last at UTC-12. Offsets are multiples of 15 minutes
  const start = Date.parse(date) - 14 * HOUR
  const end = Date.parse(date) + 36 * HOUR
  let lastHour = null
  let lastHourStart = start
  for (let time = start; time < end; time += 15 * MINUTE) {
    const local = readClock(time)
    if (local.date !== date) continue
    if (local.hour >= hour) return new Date(time)
    if (local.hour !== lastHour) {
      lastHour = local.hour
      lastHourStart = time
    }
  }
  return new Date(lastHourStart)
}

module.exports = { getToday, isKnownTimezone, getNextDate, getHourStart }
