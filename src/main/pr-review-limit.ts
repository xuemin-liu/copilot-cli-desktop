export const DEFAULT_PR_REVIEW_ROUNDS = 9
export const MIN_PR_REVIEW_ROUNDS = 1
export const MAX_PR_REVIEW_ROUNDS = 30

export function isPrReviewMaxRounds(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_PR_REVIEW_ROUNDS && value <= MAX_PR_REVIEW_ROUNDS
}

export const DEFAULT_PR_REVIEWER_TIMEOUT_MINUTES = 45
export const MAX_PR_REVIEWER_TIMEOUT_MINUTES = 120

export function isPrReviewerTimeoutMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_PR_REVIEWER_TIMEOUT_MINUTES
}

export function prReviewerTimeoutOverrideMs(value: string | undefined): number | null {
  const ms = Number(value)
  // Larger delays overflow Node's timer and fire almost immediately.
  return ms >= 500 && ms <= 2_147_483_647 ? Math.round(ms) : null
}

export type PrReviewerFinishOutcome = 'approved' | 'stopped' | 'round-limit'

export interface PrReviewerFinishOptions {
  /** Author attestation of a verified blocker on the note's live revision. */
  blockingHead?: string
  confirmedRemoteTags?: boolean
  recordId?: string
  confirmedRemoteRecord?: boolean
}

export function isBlockingHead(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)
}

export function isPrReviewRecordId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && !/[^a-zA-Z0-9_-]/.test(value)
}
