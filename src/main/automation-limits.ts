/** A null daily limit is an explicit choice. Never interpret a missing setting as unlimited. */
export type DailyLimit = number | null
export const DEFAULT_DAILY_LIMIT = 3
export const DEFAULT_CONCURRENCY = 2
export const MAX_CONCURRENCY = 20
export const UTC_DAY = 86_400_000

export interface ProjectCapacity {
  limit: number
  version: string
  active: number
  tabLimit: number
}

export function validDailyLimit(value: unknown): value is DailyLimit {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
}

export function validConcurrency(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_CONCURRENCY
}

export function increasedLimit(before: DailyLimit, after: DailyLimit): boolean {
  return before !== null && (after === null || after > before)
}

export function startsToday(rule: { day: number; dayLaunches: number }, day = Math.floor(Date.now() / UTC_DAY)): number {
  return rule.day === day ? rule.dayLaunches : 0
}
