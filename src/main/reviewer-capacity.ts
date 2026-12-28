/** Storage and transport bounds. Only new reservations use the lower, live limits. */
export const MAX_HIDDEN_REVIEWER_SLOTS = 50
export const MAX_REVIEWER_ENTRIES = 16
export const MAX_MEETING_PARTICIPANTS = 16

export const DEFAULT_REVIEWER_LIMITS = {
  hiddenReviewerSlots: 12,
  reviewerListLimit: 8,
  meetingParticipantLimit: 8,
}
export type ReviewerLimits = typeof DEFAULT_REVIEWER_LIMITS

export const REVIEWER_LIMIT_FIELDS = [
  { key: 'hiddenReviewerSlots', label: 'Shared hidden reviewer slots', max: MAX_HIDDEN_REVIEWER_SLOTS },
  { key: 'reviewerListLimit', label: 'Reviewers per list', max: MAX_REVIEWER_ENTRIES },
  { key: 'meetingParticipantLimit', label: 'Participants per meeting', max: MAX_MEETING_PARTICIPANTS },
] as const

export function reviewerLimits(values: Record<string, unknown>, current?: ReviewerLimits): ReviewerLimits {
  const result = { ...DEFAULT_REVIEWER_LIMITS }
  for (const { key, label, max } of REVIEWER_LIMIT_FIELDS) {
    const value = values[key]
    if (current && !(key in values)) result[key] = current[key]
    else if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max) result[key] = value
    else if (current) throw new Error(`${label} must be a whole number from 1 to ${max}.`)
  }
  return result
}

export function reviewerListError(count: number, limits: ReviewerLimits, label = 'The reviewer list'): string | null {
  return count > limits.reviewerListLimit
    ? `${label} has ${count} reviewers. Raise Reviewers per list (currently ${limits.reviewerListLimit}) in Settings → Reviewers.`
    : null
}

export function validateActiveList(count: number, limits: ReviewerLimits, label: string): void {
  const error = reviewerListError(count, limits, label)
  if (error) throw new Error(error)
  if (count > limits.hiddenReviewerSlots) {
    throw new Error(`${label} needs ${count} shared hidden reviewer slots. Raise the limit (currently ${limits.hiddenReviewerSlots}) in Settings → Reviewers.`)
  }
}

export function hiddenSlotError(used: number, limit: number, requested: number): string | null {
  if (requested <= 0 || used + requested <= limit) return null
  return `${used}/${limit} hidden reviewer slots are already in use. ${requested} more requested. Wait for slots to free up or raise Shared hidden reviewer slots in Settings → Reviewers.`
}

export function meetingPlaceError(used: number, limit: number, requested = 1): string | null {
  if (used + requested <= limit) return null
  return `${used}/${limit} meeting places are in use, including invitations. ${requested} more requested. Raise Participants per meeting in Settings → Reviewers or free a place.`
}
