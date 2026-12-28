import assert from 'node:assert/strict'
import test from 'node:test'

import {
  formatZoned,
  isValidTime,
  nextDailyAfter,
  validateTimeZone,
  zonedDateTimeToUtc,
} from '../src/schedules/time.js'

test('converts wall-clock times in explicit time zones to UTC', () => {
  assert.equal(
    zonedDateTimeToUtc('2026-12-30', '09:00', 'Asia/Shanghai')?.toISOString(),
    '2026-12-30T01:00:00.000Z',
  )
  assert.equal(
    zonedDateTimeToUtc('2026-01-15', '09:00', 'America/New_York')?.toISOString(),
    '2026-01-15T14:00:00.000Z',
  )
  assert.equal(
    zonedDateTimeToUtc('2026-07-15', '09:00', 'America/New_York')?.toISOString(),
    '2026-07-15T13:00:00.000Z',
  )
  assert.equal(zonedDateTimeToUtc('2026-02-30', '09:00', 'UTC'), undefined)
  assert.equal(zonedDateTimeToUtc('2026-12-30', '25:00', 'UTC'), undefined)
})

test('computes the next daily occurrence in the stored time zone', () => {
  const before = new Date('2026-12-29T00:00:00.000Z') // 08:00 Shanghai
  assert.equal(
    nextDailyAfter(before, '09:00', 'Asia/Shanghai').toISOString(),
    '2026-12-29T01:00:00.000Z',
  )
  const after = new Date('2026-12-29T02:00:00.000Z') // 10:00 Shanghai
  assert.equal(
    nextDailyAfter(after, '09:00', 'Asia/Shanghai').toISOString(),
    '2026-12-30T01:00:00.000Z',
  )
  const newYork = new Date('2026-12-29T00:00:00.000Z')
  assert.equal(
    nextDailyAfter(newYork, '09:00', 'America/New_York').toISOString(),
    '2026-12-29T14:00:00.000Z',
  )
})

test('validates times and zones and formats stored instants in the plan time zone', () => {
  assert.equal(isValidTime('00:00'), true)
  assert.equal(isValidTime('23:59'), true)
  assert.equal(isValidTime('24:00'), false)
  assert.equal(isValidTime('9:00'), false)
  assert.equal(validateTimeZone('Asia/Shanghai'), true)
  assert.equal(validateTimeZone('Not/AZone'), false)
  assert.equal(formatZoned('2026-12-30T01:00:00.000Z', 'Asia/Shanghai'), '2026-12-30 09:00')
  assert.equal(formatZoned('2026-12-30T14:00:00.000Z', 'America/New_York'), '2026-12-30 09:00')
  assert.throws(() => nextDailyAfter(new Date(), 'bad', 'UTC'), RangeError)
})
