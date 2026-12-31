/**
 * @fileoverview Date rules for birthdays, without Discord or MongoDB.
 * Dates are YYYY-MM-DD strings in the server's timezone, so they can be compared as text.
 * The web panel's api/_lib/birthday.js must accept the same timezones.
 */

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]

const twoDigits = (number) => String(number).padStart(2, '0')
const isLeapYear = (year) => new Date(Date.UTC(year, 1, 29)).getUTCDate() === 29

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
 * Get the day a birthday is celebrated in a year. February 29 moves to February 28 without a leap day
 * @returns {string} MM-DD
 */
function getCelebratedDay({ month, day }, year) {
  const isMissing = month === 2 && day === 29 && !isLeapYear(year)
  return `${twoDigits(month)}-${twoDigits(isMissing ? 28 : day)}`
}

/**
 * Get the birthdays that are celebrated on a date
 * @param {string} date
 * @returns {{month: number, day: number}[]}
 */
function getBirthdaysOn(date) {
  const [year, month, day] = date.split('-').map(Number)
  const onDate = [{ month, day }]
  if (month === 2 && day === 28 && !isLeapYear(year)) onDate.push({ month: 2, day: 29 })
  return onDate
}

/**
 * Get someone's age on a date
 * @param {{month: number, day: number, year: number|null}} birthday
 * @param {string} date
 * @returns {number|null} Null without a birth year
 */
function getAge({ month, day, year }, date) {
  if (!year) return null
  const currentYear = Number(date.slice(0, 4))
  const hadBirthday = date.slice(5) >= getCelebratedDay({ month, day }, currentYear)
  return currentYear - year - (hadBirthday ? 0 : 1)
}

/**
 * Check a birthday that someone entered
 * @param {{month: number, day: number, year: number|null}} birthday
 * @param {string} today
 * @returns {string|null} What is wrong with it, or null
 */
function checkDate({ month, day, year }, today) {
  // Without a year, February 29 is allowed
  const lastDay = new Date(Date.UTC(year ?? 2000, month, 0)).getUTCDate()
  const currentYear = Number(today.slice(0, 4))
  if (year !== null && (year > currentYear || year < currentYear - 120)) {
    return 'Check the birth year and try again.'
  }
  if (day < 1 || day > lastDay) return "That date doesn't exist. Check the day and month."
  if (year !== null && getAge({ month, day, year }, today) < 13) {
    return 'Members must be at least 13 to use Discord. Check the year, or leave it out.'
  }
  return null
}

/**
 * Get the day of the next post: today, or the day after the last one if that is later
 * @param {string} timezone
 * @param {string|null} doneDate - The last day that needs no post any more
 * @param {Date} now
 * @returns {string}
 */
function getNextDate(timezone, doneDate, now) {
  const today = getToday(timezone, now)
  if (!doneDate || doneDate < today) return today
  return new Date(Date.parse(doneDate) + DAY).toISOString().slice(0, 10)
}

/**
 * Get the moment of the post on a day. When the clocks skip the hour, it is the next hour of that
 * day, or else the last one. When an hour happens twice, it is the first
 * @param {string} date
 * @param {{hour: number, timezone: string}} settings
 * @returns {Date}
 */
function getPostTime(date, { hour, timezone }) {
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

module.exports = {
  MONTHS,
  getToday,
  isKnownTimezone,
  getBirthdaysOn,
  getAge,
  checkDate,
  getNextDate,
  getPostTime,
}
