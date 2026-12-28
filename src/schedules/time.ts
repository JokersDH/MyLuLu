const formatterCache = new Map<string, Intl.DateTimeFormat>()

interface ZonedParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone)
  if (cached) return cached
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  formatterCache.set(timeZone, formatter)
  return formatter
}

export function validateTimeZone(timeZone: string): boolean {
  if (!timeZone.trim()) return false
  try {
    formatterFor(timeZone).format(new Date())
    return true
  } catch {
    return false
  }
}

export function defaultTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

function zonedParts(date: Date, timeZone: string): ZonedParts {
  const values: Record<string, string> = {}
  for (const part of formatterFor(timeZone).formatToParts(date)) {
    if (part.type !== 'literal') values[part.type] = part.value
  }
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
    second: Number(values.second),
  }
}

function offsetMs(date: Date, timeZone: string): number {
  const parts = zonedParts(date, timeZone)
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  )
  return asUtc - date.getTime()
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

export function parseLocalDateTime(value: string): { date: string; time: string } | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}):(\d{2})$/.exec(value.trim())
  if (!match) return undefined
  return { date: match[1] ?? '', time: `${match[2]}:${match[3]}` }
}

export function isValidTime(value: string): boolean {
  const match = /^(\d{2}):(\d{2})$/.exec(value)
  if (!match) return false
  const hour = Number(match[1])
  const minute = Number(match[2])
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59
}

export function zonedDateTimeToUtc(
  localDate: string,
  localTime: string,
  timeZone: string,
): Date | undefined {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(localDate)
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(localTime)
  if (!dateMatch || !timeMatch || !isValidTime(localTime)) return undefined
  const year = Number(dateMatch[1])
  const month = Number(dateMatch[2])
  const day = Number(dateMatch[3])
  const hour = Number(timeMatch[1])
  const minute = Number(timeMatch[2])
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0)
  if (!Number.isFinite(guess)) return undefined
  let offset = offsetMs(new Date(guess), timeZone)
  let candidate = new Date(guess - offset)
  const secondOffset = offsetMs(candidate, timeZone)
  if (secondOffset !== offset) {
    offset = secondOffset
    candidate = new Date(guess - offset)
  }
  const actual = zonedParts(candidate, timeZone)
  if (
    actual.year !== year ||
    actual.month !== month ||
    actual.day !== day ||
    actual.hour !== hour ||
    actual.minute !== minute
  ) {
    return undefined
  }
  return candidate
}

function localDatePlusDays(localDate: string, days: number): string | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(localDate)
  if (!match) return undefined
  const shifted = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days),
  )
  if (!Number.isFinite(shifted.getTime())) return undefined
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`
}

export function nextDailyAfter(now: Date, localTime: string, timeZone: string): Date {
  if (!isValidTime(localTime)) throw new RangeError('invalid local time')
  const today = zonedParts(now, timeZone)
  const todayDate = `${today.year}-${pad(today.month)}-${pad(today.day)}`
  for (let offset = 0; offset < 5; offset += 1) {
    const localDate = localDatePlusDays(todayDate, offset)
    if (!localDate) break
    const candidate = zonedDateTimeToUtc(localDate, localTime, timeZone)
    if (candidate && candidate.getTime() > now.getTime()) return candidate
  }
  throw new RangeError('unable to compute next daily occurrence')
}

export function formatZoned(iso: string, timeZone: string): string {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return iso
  const parts = zonedParts(date, timeZone)
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)}`
}
