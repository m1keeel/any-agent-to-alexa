import { describe, expect, it } from 'vitest'
import {
  isWithinQuietHours,
  minutesInTimeZone,
  parseHhMm,
  quietHoursActive,
} from '../src/outbound/quiet-hours.js'

describe('quiet hours', () => {
  it('parses 24-hour times', () => {
    expect(parseHhMm('00:00')).toBe(0)
    expect(parseHhMm('08:30')).toBe(510)
    expect(parseHhMm('23:59')).toBe(1439)
    expect(() => parseHhMm('24:00')).toThrow(TypeError)
    expect(() => parseHhMm('8:00')).toThrow(TypeError)
  })

  it('evaluates a same-day window with inclusive start and exclusive end', () => {
    const window = { start: '09:00', end: '17:00', timezone: 'UTC' }
    expect(isWithinQuietHours(new Date('2026-01-15T08:59:00Z'), window)).toBe(
      false,
    )
    expect(isWithinQuietHours(new Date('2026-01-15T09:00:00Z'), window)).toBe(
      true,
    )
    expect(isWithinQuietHours(new Date('2026-01-15T12:00:00Z'), window)).toBe(
      true,
    )
    expect(isWithinQuietHours(new Date('2026-01-15T17:00:00Z'), window)).toBe(
      false,
    )
  })

  it('wraps overnight windows past midnight', () => {
    const window = { start: '23:00', end: '08:00', timezone: 'UTC' }
    expect(isWithinQuietHours(new Date('2026-01-15T22:59:00Z'), window)).toBe(
      false,
    )
    expect(isWithinQuietHours(new Date('2026-01-15T23:00:00Z'), window)).toBe(
      true,
    )
    expect(isWithinQuietHours(new Date('2026-01-16T00:00:00Z'), window)).toBe(
      true,
    )
    expect(isWithinQuietHours(new Date('2026-01-16T07:59:00Z'), window)).toBe(
      true,
    )
    expect(isWithinQuietHours(new Date('2026-01-16T08:00:00Z'), window)).toBe(
      false,
    )
  })

  it('converts the instant into the configured IANA timezone', () => {
    expect(minutesInTimeZone(new Date('2026-01-15T02:00:00Z'), 'UTC')).toBe(120)
    expect(
      minutesInTimeZone(new Date('2026-01-15T02:00:00Z'), 'America/New_York'),
    ).toBe(21 * 60)
    const newYorkOvernight = {
      start: '23:00',
      end: '08:00',
      timezone: 'America/New_York',
    }
    expect(
      isWithinQuietHours(new Date('2026-01-15T05:00:00Z'), newYorkOvernight),
    ).toBe(true)
    expect(
      isWithinQuietHours(new Date('2026-01-15T13:00:00Z'), newYorkOvernight),
    ).toBe(false)
  })

  it('treats an empty window as inactive and honors the enabled flag', () => {
    const window = { start: '08:00', end: '08:00', timezone: 'UTC' }
    expect(isWithinQuietHours(new Date('2026-01-15T08:00:00Z'), window)).toBe(
      false,
    )
    const configured = {
      enabled: false,
      start: '23:00',
      end: '08:00',
      timezone: 'UTC',
    }
    expect(quietHoursActive(new Date('2026-01-16T02:00:00Z'), configured)).toBe(
      false,
    )
    expect(
      quietHoursActive(new Date('2026-01-16T02:00:00Z'), {
        ...configured,
        enabled: true,
      }),
    ).toBe(true)
  })

  it('rejects an invalid timezone instead of guessing', () => {
    expect(() =>
      minutesInTimeZone(new Date('2026-01-15T02:00:00Z'), 'Mars/Olympus'),
    ).toThrow(RangeError)
  })
})
