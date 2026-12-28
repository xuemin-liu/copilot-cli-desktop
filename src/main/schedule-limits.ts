/** Desktop-wide limits for prompts in existing Copilot sessions, shared by the store and both session windows. */
export const DEFAULT_SCHEDULE_LIMITS = {
  maxActive: 50,
  maxPerSession: 10,
  minEveryMinutes: 5,
  maxEveryMinutes: 7 * 1_440,
  horizonDays: 30,
  lateGraceMinutes: 2,
}
export type ScheduleLimits = typeof DEFAULT_SCHEDULE_LIMITS

export const SCHEDULE_LIMIT_FIELDS = [
  { key: 'maxActive', label: 'Active schedules across Desktop', min: 1, max: 200 },
  { key: 'maxPerSession', label: 'Active schedules per session', min: 1, max: 50 },
  { key: 'minEveryMinutes', label: 'Minimum interval (minutes)', min: 2, max: 43_200 },
  { key: 'maxEveryMinutes', label: 'Maximum interval (minutes)', min: 2, max: 43_200 },
  { key: 'horizonDays', label: 'First-run horizon (days)', min: 1, max: 90 },
  { key: 'lateGraceMinutes', label: 'Late-run grace (minutes)', min: 1, max: 60 },
] as const

/** Validate a complete replacement. Never combine fields from separate preference writes. */
export function scheduleLimitsError(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== SCHEDULE_LIMIT_FIELDS.length)
    return 'Provide all six schedule limits together.'
  const limits = value as ScheduleLimits
  for (const { key, label, min, max } of SCHEDULE_LIMIT_FIELDS) {
    const number = limits[key]
    if (!Object.hasOwn(limits, key) || !Number.isInteger(number) || number < min || number > max)
      return `${label} must be a whole number from ${min} to ${max}.`
  }
  if (limits.maxPerSession > limits.maxActive) return 'The per-session limit cannot exceed the Desktop total.'
  if (limits.minEveryMinutes > limits.maxEveryMinutes) return 'The minimum interval cannot exceed the maximum.'
  if (limits.maxEveryMinutes > limits.horizonDays * 1_440) return 'The maximum interval must fit within the first-run horizon.'
  if (limits.lateGraceMinutes >= limits.minEveryMinutes) return 'Late-run grace must be shorter than the minimum interval.'
  return null
}

export function scheduleQuotaReason(
  schedules: readonly { state: string; sessionId: string }[], sessionId: string | null, limits: ScheduleLimits,
): string | null {
  const active = schedules.filter(row => row.state === 'active')
  if (active.length >= limits.maxActive)
    return `There are ${active.length} active schedules across Desktop. To add one, the count must be below ${limits.maxActive}.`
  const count = active.filter(row => row.sessionId === sessionId).length
  if (count >= limits.maxPerSession)
    return `This conversation has reached the limit of ${limits.maxPerSession} active schedules per session. End a schedule or raise the limit to add more.`
  return null
}
