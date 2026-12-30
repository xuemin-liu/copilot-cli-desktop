import { deliveryStartAllowed, readDeliveryTarget, type DeliveryGrant, type DeliveryTarget } from './deliver-pr.js'
import { validReviewerOverrides } from './reviewer-settings.js'
import { parseAnyPullRequestInput } from './pr-temp-reviewers.js'
import { isBlockingHead, isPrReviewRecordId } from './pr-review-limit.js'
import { pauseAdvice, pauseNextStep, UNCHECKED_MERGE, type ReviewPauseView } from './pr-review-pause.js'
import type { TempReviewerGroupView } from './types.js'
import type { WslHostPrompt, WslPrAction } from './wsl-protocol.js'
import { fullCommit, reviewRepository } from './wsl-review-repo.js'

/** Never trust a URL supplied by a guest as a remote, including the web port of an SSH remote. */
export function wslPull(pr: string) {
  if (typeof pr !== 'string' || pr.length > 2048) return null
  const match = /^(https?:\/\/[a-zA-Z0-9.-]+(?::\d+)?\/[\w.-]+(?:\/[\w.-]+)*?\/[\w.-]+)\/(?:pulls?|(?:-\/)?merge_requests)\/([1-9]\d{0,8})\/?$/.exec(pr)
  if (!match) return null
  const repository = reviewRepository(match[1]!)
  if (!repository) return null
  try {
    const parsed = parseAnyPullRequestInput(pr)
    if (parsed.number !== Number(match[2]) || !parsed.repository || !parsed.prUrl) return null
    return { repository, number: parsed.number, url: parsed.prUrl, label: parsed.repository }
  } catch { return null }
}

export function validWslPr(action: WslPrAction, validPost: (text: unknown) => boolean): boolean {
  if ('reviewerOverrides' in action && (action.action !== 'start' || !validReviewerOverrides(action.reviewerOverrides))) return false
  switch (action.action) {
    case 'before-push': return action.prompt?.intent === 'deliver-pr' && Number.isSafeInteger(action.prompt.offset) && action.prompt.offset >= 0
    case 'start': {
      const { prompt } = action
      const pr = wslPull(action.pr)
      if (!pr || !fullCommit(action.head) || !fullCommit(action.base)
        || (action.retryOf !== undefined && !isPrReviewRecordId(action.retryOf))
        || !Number.isSafeInteger(prompt?.offset) || prompt.offset < 0) return false
      if (prompt.intent !== 'review-and-fix-pr') return (prompt.intent === 'deliver-pr' || prompt.intent === 'confirm') && !prompt.asked
      const asked = prompt.asked
      return !!asked && (asked.number === null || asked.number === pr.number)
        && (asked.repository === null || (typeof asked.repository === 'string' && asked.repository.toLowerCase() === pr.label.toLowerCase()))
        && (asked.prUrl == null || wslPull(asked.prUrl)?.url === pr.url)
    }
    case 'round': return fullCommit(action.head) && fullCommit(action.base) && validPost(action.text)
    case 'round-limit': return isPrReviewRecordId(action.recordId) && (action.blockingHead === undefined || isBlockingHead(action.blockingHead))
    case 'wait': return Number.isSafeInteger(action.seconds) && action.seconds >= 1 && action.seconds <= 45
    case 'status': case 'finish': case 'stop': return true
    default: return false
  }
}

export function matchesWslPlan(target: DeliveryTarget, post: string): boolean {
  const end = readDeliveryTarget(post)
  return end?.repository === target.repository && end.head === target.head && end.base === target.base
}

/** The foreground WSL host stays in its original turn. Bind the hub's actual agreed proposal
 * to that prompt, retrieved using the private guest seat. Desktop never sends a wake to WSL. */
export function wslDeliveryMatches(grant: DeliveryGrant, offset: number, prompt: WslHostPrompt,
  sessionId: string | null | undefined, profileId: string, now: number, retryOf?: string): boolean {
  return prompt.intent === 'deliver-pr' && prompt.offset === offset && deliveryStartAllowed(grant, now, retryOf)
    && grant.sessionId === sessionId && grant.profileId === profileId
    && !!grant.agreedPost && matchesWslPlan(grant.target, grant.agreedPost)
}

// The hub records the agreed proposal at close, before its meeting history ages out.
// Grants are keyed by the private host seat, never by a tab id supplied by the helper.
export class WslDelivery {
  private active?: { grant: DeliveryGrant; seat: string; offset: number }
  constructor(private readonly grants: Map<string, DeliveryGrant>) {}

  arm(grant: DeliveryGrant, seat: string, offset: number): void {
    this.clear()
    this.active = { grant, seat, offset }
    this.grants.set(seat, grant)
  }

  authorized(prompt: WslHostPrompt, sessionId: string | null | undefined, profileId: string, retryOf?: string): DeliveryGrant | null {
    const active = this.active
    return active && this.grants.get(active.seat) === active.grant
      && wslDeliveryMatches(active.grant, active.offset, prompt, sessionId, profileId, Date.now(), retryOf) ? active.grant : null
  }

  clear(): void {
    if (this.active && this.grants.get(this.active.seat) === this.active.grant) this.grants.delete(this.active.seat)
    delete this.active
  }
}

function retained(value: unknown) {
  const { reviewedHead, reviewedBase, liveBase } = (value ?? {}) as Record<string, string>
  return [reviewedHead, reviewedBase, liveBase].every(sha => fullCommit(sha)) ? { reviewedHead, reviewedBase, liveBase } : null
}

function safePause(value?: ReviewPauseView) {
  if (!value || !['checking', 'missing', 'unverified', 'old-git', 'conflict', 'clean', 'updated', 'rewritten', 'closed', 'retargeted'].includes(value.state)) return
  const { state, live, blocked } = value
  const pause: ReviewPauseView = {
    state, waitingForSeats: value.waitingForSeats === true, atLimit: value.atLimit === true,
    ...(live && fullCommit(live.head) && fullCommit(live.base) && { live: { head: live.head, base: live.base } }),
    ...(value.conflictSeen === true && { conflictSeen: true }),
    ...(blocked && ['capacity', 'configuration', 'authorization'].includes(blocked) && { blocked }),
  }
  return { ...pause, advice: pauseAdvice(pause), nextStep: pauseNextStep(pause) }
}

export const WSL_REVIEWER_NOTICE = 'WSL does not check model availability or model-specific effort support. Verify the selected Linux CLIs support these choices.'

/** Exclude Windows paths, host credentials, tab references and free-form diagnostics. */
export function wslPrStatus(payload: string, overrides = false): string {
  const { done, outcome, retryOf, roundLimit, dismissedReviewerTags, allSeatsSettledForRound, allApprovedCurrentHead,
    skippedSeatsForHead, expectedReviewerTags, requireExactReviewerTags, minorDeferral, obsolete, rereviewOnTargetAdvance, retainedReview, group } = JSON.parse(payload)
  const { repository, prLabel, prNumber, prUrl, head, base, stage, round, seats, awaitingConsent } = group as TempReviewerGroupView
  return JSON.stringify({ ...(overrides && { reviewerNotice: WSL_REVIEWER_NOTICE }), done, outcome, retryOf, roundLimit, dismissedReviewerTags, allSeatsSettledForRound, allApprovedCurrentHead,
    skippedSeatsForHead, expectedReviewerTags, requireExactReviewerTags, minorDeferral, obsolete: Boolean(obsolete),
    rereviewOnTargetAdvance: rereviewOnTargetAdvance === true, retainedReview: retained(retainedReview),
    group: { repository, prLabel, prNumber, prUrl, head, base, stage, round, outcome, awaitingConsent, pause: safePause(group.pause),
      ...(group.notice === UNCHECKED_MERGE && { notice: UNCHECKED_MERGE }),
      seats: seats.map(({ id, label, tag, cli, verdict, checkedOut, needsAttention, error, explained }) => ({
        id, label, tag, cli, verdict, checkedOut: fullCommit(checkedOut) ? checkedOut : null, needsAttention,
        ...(explained === true && { explained: true }),
        error: error ? 'Inspect this reviewer in Desktop.' : null,
      })) } })
}
