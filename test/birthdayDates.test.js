const { test } = require('node:test')
const assert = require('node:assert/strict')
const { checkDate, getAge, getBirthdaysOn } = require('../utils/birthdayDates')
const { getNextDate, getHourStart, getToday, isKnownTimezone } = require('../utils/zonedDates')

const NEW_YORK = 'America/New_York'
const postTime = (date, hour, timezone) => getHourStart(date, { hour, timezone }).toISOString()

test('dates that do not exist and unlikely birth years are refused', () => {
  const noDate = "That date doesn't exist. Check the day and month."
  const badYear = 'Check the birth year and try again.'
  const tooYoung = 'Members must be at least 13 to use Discord. Check the year, or leave it out.'
  for (const [month, day, year, expected] of [
    [4, 30, null, null],
    [4, 31, null, noDate],
    [2, 29, null, null],
    [2, 30, null, noDate],
    [2, 29, 2004, null],
    [2, 29, 2005, noDate],
    [2, 29, 1900, badYear],
    [12, 0, null, noDate],
    [6, 15, 2028, badYear],
    [6, 15, 1907, null],
    [6, 15, 1906, badYear],
    [6, 15, 2014, null],
    [6, 16, 2014, tooYoung],
    [1, 1, 2027, tooYoung],
    [12, 31, 2027, tooYoung],
  ]) {
    assert.equal(checkDate({ month, day, year }, '2027-06-15'), expected, `${year}-${month}-${day}`)
  }
})

test('February 29 is celebrated on February 28 in other years', () => {
  const leapDay = { month: 2, day: 29 }
  assert.deepEqual(getBirthdaysOn('2027-02-28'), [{ month: 2, day: 28 }, leapDay])
  assert.deepEqual(getBirthdaysOn('2028-02-28'), [{ month: 2, day: 28 }])
  assert.deepEqual(getBirthdaysOn('2028-02-29'), [leapDay])
  assert.deepEqual(getBirthdaysOn('2027-03-01'), [{ month: 3, day: 1 }])
})

test('the age changes on the day that is celebrated', () => {
  const ageOn = (date, birthday) => getAge(birthday, date)
  const summer = { month: 6, day: 15, year: 2000 }
  assert.deepEqual([ageOn('2027-06-14', summer), ageOn('2027-06-15', summer)], [26, 27])
  const leapDay = { month: 2, day: 29, year: 2000 }
  assert.deepEqual([ageOn('2027-02-27', leapDay), ageOn('2027-02-28', leapDay)], [26, 27])
  assert.deepEqual([ageOn('2028-02-28', leapDay), ageOn('2028-02-29', leapDay)], [27, 28])
  assert.equal(ageOn('2027-06-15', { ...summer, year: null }), null)
})

test('only named timezones are known', () => {
  for (const name of [NEW_YORK, 'Asia/Kolkata', 'Asia/Calcutta', 'UTC']) {
    assert.equal(isKnownTimezone(name), true, name)
  }
  for (const name of ['', '+05:00', 'Mars/Olympus', 'New York']) {
    assert.equal(isKnownTimezone(name), false, name)
  }
})

test('the next post is today until today is done, in the timezone of the server', () => {
  const now = new Date('2027-06-15T02:00:00Z')
  assert.equal(getToday(NEW_YORK, now), '2027-06-14')
  assert.equal(getNextDate(NEW_YORK, null, now), '2027-06-14')
  assert.equal(getNextDate(NEW_YORK, '2027-06-10', now), '2027-06-14')
  assert.equal(getNextDate(NEW_YORK, '2027-06-14', now), '2027-06-15')
  // The server moved west after its post
  assert.equal(getNextDate(NEW_YORK, '2027-06-15', now), '2027-06-16')
  assert.equal(getNextDate('UTC', '2027-12-31', new Date('2027-12-31T12:00Z')), '2028-01-01')
})

test('the post keeps its local hour when the clocks change', () => {
  assert.equal(postTime('2027-03-13', 9, NEW_YORK), '2027-03-13T14:00:00.000Z')
  assert.equal(postTime('2027-03-14', 9, NEW_YORK), '2027-03-14T13:00:00.000Z')
  assert.equal(postTime('2027-11-06', 9, NEW_YORK), '2027-11-06T13:00:00.000Z')
  assert.equal(postTime('2027-11-07', 9, NEW_YORK), '2027-11-07T14:00:00.000Z')
})

test('skipped and repeated hours give one moment on the same day', () => {
  // 2 AM is skipped, so 3 AM
  assert.equal(postTime('2027-03-14', 2, NEW_YORK), '2027-03-14T07:00:00.000Z')
  // 1 AM happens twice, so the first
  assert.equal(postTime('2027-11-07', 1, NEW_YORK), '2027-11-07T05:00:00.000Z')
  // The day has no 11 PM in Greenland, so 10 PM
  assert.equal(postTime('2027-03-27', 23, 'America/Nuuk'), '2027-03-28T00:00:00.000Z')
})

test('timezones far from UTC and with part of an hour are exact', () => {
  assert.equal(postTime('2027-06-15', 0, 'Pacific/Kiritimati'), '2027-06-14T10:00:00.000Z')
  assert.equal(postTime('2027-06-15', 23, 'Pacific/Pago_Pago'), '2027-06-16T10:00:00.000Z')
  assert.equal(postTime('2027-06-15', 9, 'Asia/Kathmandu'), '2027-06-15T03:15:00.000Z')
})
