import { expect, test } from 'bun:test'
import { fromDatetimeLocal, inOneHour, scheduleInstant, toDatetimeLocal, tomorrowAtNine } from './zoned-time'

test('one hour preserves the exact second occurrence until replaced by wall time', () => {
  const zone = 'America/New_York'
  const now = new Date('2026-11-01T05:30:30Z')
  const preset = inOneHour(now, zone)
  expect(preset.local).toBe('2026-11-01T01:30')
  expect(scheduleInstant(preset, zone)).toEqual(new Date('2026-11-01T06:30:30Z'))
  expect(scheduleInstant({ local: preset.local }, zone)).toEqual(new Date('2026-11-01T05:30Z'))
  expect(scheduleInstant({ local: tomorrowAtNine(now, zone) }, zone)).toEqual(new Date('2026-11-02T14:00Z'))
})

test('wall minutes round trip across midnight and fractional hour offsets', () => {
  const now = new Date('2026-12-25T17:00Z')
  for (const [zone, local, tomorrow] of [
    ['Asia/Singapore', '2026-12-26T01:00', '2026-12-27T09:00'],
    ['Asia/Kolkata', '2026-12-25T22:30', '2026-12-26T09:00'],
    ['UTC', '2026-12-25T17:00', '2026-12-26T09:00'],
  ] as const) {
    expect(toDatetimeLocal(now, zone)).toBe(local)
    expect(fromDatetimeLocal(local, zone)).toEqual(now)
    expect(tomorrowAtNine(now, zone)).toBe(tomorrow)
  }
})

test('New York spring gap advances to the first valid minute', () => {
  const zone = 'America/New_York'
  expect(fromDatetimeLocal('2026-03-08T01:59', zone)).toEqual(new Date('2026-03-08T06:59Z'))
  for (const time of ['02:00', '02:37', '02:59', '03:00']) {
    expect(fromDatetimeLocal('2026-03-08T' + time, zone)).toEqual(new Date('2026-03-08T07:00Z'))
  }
  const tomorrow = tomorrowAtNine(new Date('2026-03-08T04:30Z'), zone)
  expect(fromDatetimeLocal(tomorrow, zone)).toEqual(new Date('2026-03-08T13:00Z'))
})

test('New York autumn fold selects the earlier occurrence', () => {
  const zone = 'America/New_York'
  const earlier = new Date('2026-11-01T05:30Z')
  const later = new Date('2026-11-01T06:30Z')
  expect(toDatetimeLocal(later, zone)).toBe(toDatetimeLocal(earlier, zone))
  expect(fromDatetimeLocal('2026-11-01T01:30', zone)).toEqual(earlier)
  expect(fromDatetimeLocal('2026-11-01T02:00', zone)).toEqual(new Date('2026-11-01T07:00Z'))
})
