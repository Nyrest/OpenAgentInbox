const minute = 60_000
const day = 24 * 60 * minute

export function toDatetimeLocal(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date)
  const value = (type: string) => parts.find(part => part.type === type)!.value
  return `${value('year')}-${value('month')}-${value('day')}T${value('hour')}:${value('minute')}`
}

export type ScheduleTime = { local: string; instant?: Date }

export function inOneHour(now: Date, timeZone: string): ScheduleTime {
  const instant = new Date(now.getTime() + 60 * minute)
  return { local: toDatetimeLocal(instant, timeZone), instant }
}

export function scheduleInstant(schedule: ScheduleTime, timeZone: string) {
  return schedule.instant ?? fromDatetimeLocal(schedule.local, timeZone)
}

export function tomorrowAtNine(now: Date, timeZone: string): string {
  const today = toDatetimeLocal(now, timeZone).slice(0, 10)
  const tomorrow = new Date(Date.parse(today + 'T00:00Z') + day)
  return tomorrow.toISOString().slice(0, 10) + 'T09:00'
}

export function fromDatetimeLocal(value: string, timeZone: string): Date {
  // Treat wall clock minutes as UTC coordinates to measure the offsets on either side.
  const wall = Date.parse(value + 'Z')
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 16) !== value) return new Date(NaN)
  const local = (ms: number) => Date.parse(toDatetimeLocal(new Date(ms), timeZone) + 'Z')
  const candidate = (probe: number) => wall - (local(probe) - probe)
  const before = candidate(wall - day)
  const after = candidate(wall + day)
  // The pre-transition offset yields the earlier instant during a fold.
  if (local(before) === wall) return new Date(before)
  if (local(after) === wall) return new Date(after)

  // A gap brackets the transition. Find its first valid minute.
  let low = after / minute
  let high = before / minute
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2)
    if (local(mid * minute) < wall) low = mid
    else high = mid
  }
  return new Date(high * minute)
}
