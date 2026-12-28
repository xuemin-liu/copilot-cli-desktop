import { validateWorkspaceReviewerEntries, type ReviewerEntry } from './reviewer-settings.js'
import { MAX_REVIEWER_ENTRIES, reviewerListError, validateActiveList, type ReviewerLimits } from './reviewer-capacity.js'
import type { CliModelOption } from './cli-model-catalog.js'

export const REVIEW_TIERS = ['existing', 'lite', 'balanced', 'max'] as const
export const TIERED_REVIEW_CLIS = ['claude', 'codex'] as const
export type ReviewTier = typeof REVIEW_TIERS[number]
export const REVIEW_TIER_LABEL: Record<ReviewTier, string> = {
  existing: 'Existing', lite: 'Lite', balanced: 'Balanced', max: 'Max',
}

export interface TieredReviewSettings {
  tier: ReviewTier
  reviewers: ReviewerEntry[]
  checker: ReviewerEntry | null
  concurrency: number | null
  quorum: number | null
  timeoutMinutes: number | null
}

export const DEFAULT_TIERED_REVIEW: TieredReviewSettings = {
  tier: 'existing', reviewers: [], checker: null, concurrency: null, quorum: null, timeoutMinutes: null,
}

export function tierDefaults(tier: ReviewTier) {
  switch (tier) {
    case 'lite': return { seats: 4, quorum: 2, timeoutMinutes: 10 }
    case 'balanced': return { seats: 3, quorum: 1, timeoutMinutes: 15 }
    case 'max': return { seats: 8, quorum: 1, timeoutMinutes: 25 }
    case 'existing': return { seats: 0, quorum: 1, timeoutMinutes: 10 }
  }
}

export const usesChecker = (tier: ReviewTier): boolean => tier === 'balanced' || tier === 'max'

export function invalidTieredModel(entry: ReviewerEntry, models: readonly CliModelOption[]): string | null {
  if (!entry.model || entry.model === 'auto') return 'Select an explicit model for this reviewer'
  const model = models.find(model => model.id === entry.model)
  if (!model) return 'The selected model is unavailable for this CLI'
  if (entry.reasoningEffort && entry.reasoningEffort !== 'default' && model.efforts && !model.efforts.includes(entry.reasoningEffort)) {
    return 'This model does not support the selected effort'
  }
  return null
}

export function validateTieredReview(value: unknown): TieredReviewSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid PR review settings')
  const fields = value as Record<string, unknown>
  const { tier, reviewers, checker } = fields
  if (!REVIEW_TIERS.includes(tier as ReviewTier)) throw new Error('Choose a PR review tier')
  const setting = (key: string, max: number): number | null => {
    const number = fields[key]
    if (number === null || number === undefined) return null
    if (typeof number !== 'number' || !Number.isInteger(number) || number < 1 || number > max) {
      throw new Error(`${key} must be between 1 and ${max}`)
    }
    return number
  }
  return {
    tier: tier as ReviewTier,
    reviewers: validateWorkspaceReviewerEntries(reviewers),
    checker: checker == null ? null : validateWorkspaceReviewerEntries([checker])[0]!,
    concurrency: setting('concurrency', MAX_REVIEWER_ENTRIES),
    quorum: setting('quorum', MAX_REVIEWER_ENTRIES),
    timeoutMinutes: setting('timeoutMinutes', 60),
  }
}

/** Check the number of simultaneous seats. A tier can run a longer list in waves. */
export function validateTierCapacity(settings: TieredReviewSettings, limits: ReviewerLimits, label: string): void {
  if (settings.tier === 'existing') return
  const error = reviewerListError(settings.reviewers.length, limits, label)
  if (error) throw new Error(error)
  const defaults = tierDefaults(settings.tier)
  if (settings.tier === 'lite' && (settings.quorum ?? defaults.quorum) > limits.reviewerListLimit) {
    throw new Error(`${label} requires more votes than Reviewers per list (${limits.reviewerListLimit}).`)
  }
  validateActiveList(Math.min(settings.concurrency ?? defaults.seats, settings.reviewers.length), limits, label)
}

export function normalizeTieredReview(value: unknown): TieredReviewSettings | undefined {
  try { return validateTieredReview(value) } catch { return undefined }
}

export function tieredReviewPlan(settings: TieredReviewSettings) {
  const defaults = tierDefaults(settings.tier)
  const { reviewers, tier } = settings
  const checker = usesChecker(tier) ? settings.checker : null
  if (!reviewers.length) throw new Error('Add reviewers in Settings before starting this tier')
  if (usesChecker(tier) && !checker) throw new Error('Assign a checker in Settings before starting this tier')
  const quorum = tier === 'lite' ? settings.quorum ?? defaults.quorum : 1
  if (quorum > reviewers.length) throw new Error('Lite quorum exceeds the number of assigned reviewers')
  return {
    tier, reviewers, checker, quorum,
    concurrency: Math.min(settings.concurrency ?? defaults.seats, reviewers.length),
    timeoutMs: (settings.timeoutMinutes ?? defaults.timeoutMinutes) * 60_000,
  }
}
