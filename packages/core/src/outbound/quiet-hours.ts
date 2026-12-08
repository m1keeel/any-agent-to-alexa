export interface QuietHoursWindow {
  start: string
  end: string
  timezone: string
}

const HH_MM_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/

export function parseHhMm(value: string): number {
  if (!HH_MM_PATTERN.test(value)) {
    throw new TypeError(`Invalid HH:MM value: ${value}`)
  }
  const [hours, minutes] = value.split(':')
  return Number(hours) * 60 + Number(minutes)
}

/**
 * Returns the wall-clock minute of `now` in `timezone`. `Intl` is used instead
 * of local date math so DST transitions cannot shift the quiet-hours window.
 */
export function minutesInTimeZone(now: Date, timezone: string): number {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  const parts = formatter.formatToParts(now)
  let hour = 0
  let minute = 0
  for (const part of parts) {
    if (part.type === 'hour') {
      hour = Number(part.value)
    } else if (part.type === 'minute') {
      minute = Number(part.value)
    }
  }
  return hour * 60 + minute
}

/**
 * Evaluates a daily quiet-hours window. `start` is inclusive and `end` is
 * exclusive; `start > end` wraps past midnight (23:00 → 08:00). An empty
 * window (`start === end`) is never quiet.
 */
export function isWithinQuietHours(
  now: Date,
  window: QuietHoursWindow,
): boolean {
  const start = parseHhMm(window.start)
  const end = parseHhMm(window.end)
  if (start === end) {
    return false
  }
  const current = minutesInTimeZone(now, window.timezone)
  if (start < end) {
    return current >= start && current < end
  }
  return current >= start || current < end
}

export function quietHoursActive(
  now: Date,
  config: QuietHoursWindow & { enabled: boolean },
): boolean {
  return config.enabled && isWithinQuietHours(now, config)
}
