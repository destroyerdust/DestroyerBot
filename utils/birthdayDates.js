/**
 * @fileoverview Date rules for birthdays, without Discord or MongoDB.
 * Dates are the strings of zonedDates.js.
 */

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

module.exports = {
  MONTHS,
  getBirthdaysOn,
  getAge,
  checkDate,
}
