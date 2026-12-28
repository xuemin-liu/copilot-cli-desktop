/** Limits for review meetings between sessions; kept apart from meeting.ts so the Settings window can use them. */
export const DEFAULT_MEETING_MAX_ROUNDS = 6
export const MAX_MEETING_MAX_ROUNDS = 30
export const DEFAULT_MEETING_ROUND_TIMEOUT_MINUTES = 10
export const MAX_MEETING_ROUND_TIMEOUT_MINUTES = 120
export const DEFAULT_MEETING_SEAT_TIMEOUTS = {
  meetingSeatJoinMinutes: 4,
  meetingSeatDeliveryMinutes: 3,
}
export const MAX_MEETING_SEAT_MINUTES = 60

export function isMeetingSeatMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_MEETING_SEAT_MINUTES
}

/** Preserve the original millisecond overrides, including sub-minute and fractional values.
 * Only the parsed state goes to Settings. Never persist an override or expose an invalid value. */
export type MeetingSeatOverride = number | 'invalid' | null

export function meetingSeatOverride(raw: string | undefined): MeetingSeatOverride {
  if (raw === undefined) return null
  const ms = Number(raw)
  return Number.isFinite(ms) && ms >= 1_000 && ms <= MAX_MEETING_SEAT_MINUTES * 60_000 ? ms : 'invalid'
}

export function meetingSeatTimeoutMs(minutes: number, override: MeetingSeatOverride): number {
  return typeof override === 'number' ? override : minutes * 60_000
}

export function formatMeetingSeatTimeout(ms: number): string {
  if (ms % 60_000 === 0) return `${ms / 60_000} minute${ms === 60_000 ? '' : 's'}`
  if (ms % 1_000 === 0) return `${ms / 1_000} second${ms === 1_000 ? '' : 's'}`
  return `${ms} ms`
}

export function isMeetingMaxRounds(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_MEETING_MAX_ROUNDS
}

export function normalizeMeetingMaxRounds(value: unknown): number {
  return isMeetingMaxRounds(value) ? value : DEFAULT_MEETING_MAX_ROUNDS
}

export function isMeetingRoundTimeoutMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_MEETING_ROUND_TIMEOUT_MINUTES
}

export function normalizeMeetingRoundTimeoutMinutes(value: unknown): number {
  return isMeetingRoundTimeoutMinutes(value) ? value : DEFAULT_MEETING_ROUND_TIMEOUT_MINUTES
}
