export const DEFAULT_PR_REVIEW_ROUNDS = 9
export const MIN_PR_REVIEW_ROUNDS = 1
export const MAX_PR_REVIEW_ROUNDS = 30

export function isPrReviewMaxRounds(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_PR_REVIEW_ROUNDS && value <= MAX_PR_REVIEW_ROUNDS
}

export type PrReviewerFinishOutcome = 'approved' | 'stopped' | 'round-limit'

export interface PrReviewerFinishOptions {
  confirmedRemoteTags?: boolean
  recordId?: string
  confirmedRemoteRecord?: boolean
}

export function isPrReviewRecordId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value)
}
