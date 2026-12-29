import type { TargetAdvance } from './pr-review-retention.js'
import type { ReviewPair } from './pr-review-revision.js'

/** Presentation and author guidance only. The obsolete round stays ineligible for approval. */
export interface ReviewPause {
  state: 'checking' | 'missing' | 'unverified' | 'old-git' | 'conflict' | 'clean' | 'updated' | 'rewritten' | 'closed' | 'retargeted'
  live?: ReviewPair
  /** Once a conflict was proved, a later check must prove the resolution. */
  conflictSeen?: true
  blocked?: 'capacity' | 'configuration' | 'authorization'
}

export interface ReviewPauseView extends ReviewPause {
  waitingForSeats: boolean
  atLimit: boolean
}

/** A forge flag can still describe the previous merge. Only Git tested these two commits. */
export function checkedPause(pair: ReviewPair, advance: TargetAdvance | undefined, previous?: ReviewPause): ReviewPause {
  const state = advance?.ancestry === 'rewritten' ? 'rewritten'
    : advance?.ancestry === 'missing' ? 'missing'
      : advance?.ancestry !== 'ancestor' || advance.merge === 'unknown' ? 'unverified' : advance.merge
  return { state, live: { head: pair.head, base: pair.base },
    ...(state === 'conflict' || previous?.conflictSeen ? { conflictSeen: true } : {}) }
}

export function canReviewUpdate(pause: ReviewPause): boolean {
  return pause.state === 'clean' || pause.state === 'updated' || (pause.state === 'old-git' && !pause.conflictSeen)
}

export function requiresReviewStop(pause: ReviewPause): boolean {
  return pause.state === 'closed' || pause.state === 'retargeted' || pause.state === 'rewritten'
}

export const UNCHECKED_MERGE = 'Git could not check the merge. Verify it separately before merging.'

/** Fixed wording also safe for the Linux helper. Keep paths, comments and forge errors out of it. */
export function pauseAdvice(pause: ReviewPause & { atLimit?: boolean }): string {
  if (pause.atLimit && !requiresReviewStop(pause)) {
    if (pause.state === 'conflict') return 'The live revision has a merge conflict.'
    if (pause.state === 'clean') return 'The updated revision merges cleanly.'
    return 'The PR revision changed. The previous verdicts no longer apply.'
  }
  switch (pause.state) {
    case 'closed': return 'The PR is no longer open. Stop this review.'
    case 'retargeted': return 'The PR repository or branches changed. Stop this review and verify the intended PR with the person.'
    case 'rewritten': return 'Target history was rewritten. Stop this run, ask the person and start a new review on the verified revision only with their agreement.'
    case 'checking': return 'Desktop is checking the updated target.'
    case 'missing': return 'The author needs to fetch both PR branches and check again to verify the updated target.'
    case 'unverified': return 'Desktop could not verify the updated target. The author should check PR access, both branches and Git, then check again.'
    case 'conflict': return 'Waiting for the author to push a resolution'
    case 'old-git': return pause.conflictSeen
      ? 'The author needs Git 2.38 or later to verify the resolution. Update Git and check again.'
      : 'This Git version could not check the merge. The author can request a fresh review of the live revision.'
    case 'clean': return 'The updated revision merges cleanly. Waiting for the author to request a fresh round for all reviewers.'
    case 'updated': return 'The PR revision changed. The author should verify the live branches and request a fresh round for all reviewers.'
  }
}

export function pauseNextStep(pause: ReviewPauseView): string {
  if (requiresReviewStop(pause)) return pauseAdvice(pause)
  if (pause.atLimit) return 'Review round limit reached. The author must record the handoff on the PR once all reviewers finish.'
  if (pause.waitingForSeats) return 'Wait for all reviewers to finish before the author pushes or requests a new round.'
  switch (pause.blocked) {
    case 'capacity': return 'Waiting for reviewer slots. The author should verify both branches again when slots are available.'
    case 'configuration': return 'Reviewer startup checks blocked the new round. The author should check the checkout and CLI configuration.'
    case 'authorization': return 'The author needs the original authorized review session to start the next round.'
  }
  return 'Retry and Dismiss are unavailable for the previous revision. Reviewer controls return in the next round.'
}
