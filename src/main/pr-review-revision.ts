import { matchesDeliveryPull, type DeliveryTarget } from './deliver-pr.js'
import type { GitRunner } from './git-runner.js'
import type { ForgePullEvidenceSnapshot } from './pr-forge-evidence.js'

export interface ReviewRefs { headRef: string; baseRef: string }
export interface ReviewPair { head: string; base: string }
export interface ReviewIdentity { prNumber: number | null; refs?: ReviewRefs; deliveryTarget?: DeliveryTarget }
export type ReviewEvidence = { supported: true; snapshot: ForgePullEvidenceSnapshot } | { supported: false }

/** A positive observation of movement is different from an unavailable forge. */
export class ReviewMoved extends Error {
  constructor(message: string, readonly action: 'advance' | 'stop' | 'verify' = 'advance', readonly live?: ReviewPair) {
    super(message)
  }

  notice(atLimit: boolean): string {
    if (this.action !== 'advance') return this.message + ' Call pr_reviewers_finish with outcome "stopped".'
    return this.message + (atLimit
      ? ' After all seats settle, record the round-limit handoff on the live revision.'
      : ' After all seats settle, check the PR branches and advance the whole group on the live revision.')
  }
}

export function reviewRefs(target: ReviewIdentity, evidence: ReviewEvidence): ReviewRefs | undefined {
  if (!evidence.supported) {
    if (target.refs || target.deliveryTarget) throw new Error('Cannot verify this PR on its original host.')
    return undefined // Manual verification on hosts without a supported API.
  }
  const live = evidence.snapshot
  const pull = live.pull
  if (!live.open || live.merged) throw new ReviewMoved('The PR is no longer open.', 'stop')
  if (!live.sameRepo || !pull || pull.number !== target.prNumber || !pull.headRef || !pull.baseRef
    || !pull.baseRepo || pull.headRepo.toLowerCase() !== pull.baseRepo.toLowerCase()) {
    throw new ReviewMoved('Could not confirm the same-repository PR and its branches. External forks cannot be reviewed here.', 'verify')
  }
  if (target.refs && (target.refs.headRef !== pull.headRef || target.refs.baseRef !== pull.baseRef)) {
    throw new ReviewMoved('The PR source or target branch changed. Check the intended branches before restarting review.', 'verify')
  }
  if (target.deliveryTarget && !matchesDeliveryPull(live, target.deliveryTarget, pull.number, live.head, live.base)) {
    throw new Error('The host could not verify the agreed PR author, repository and branches.')
  }
  return { headRef: pull.headRef, baseRef: pull.baseRef }
}

export function revisionChange(expected: ReviewPair, live: ReviewPair): string | undefined {
  if (expected.head !== live.head || expected.base !== live.base) {
    return `Requested head ${expected.head} and base ${expected.base}, but the live branches are at head ${live.head} and base ${live.base}.`
  }
}

/** A remote-tracking ref containing a commit is enough for the config scan,
 * but cannot establish that either named remote branch still points there. */
export async function originReviewTips(runner: GitRunner, cwd: string, origin: string, refs: ReviewRefs): Promise<ReviewPair> {
  const head = 'refs/heads/' + refs.headRef
  const base = 'refs/heads/' + refs.baseRef
  const result = await runner.run({ cwd, args: ['ls-remote', '--heads', '--', origin, head, base],
    kind: 'network', disableHooks: true, timeoutMs: 30_000, maxStdoutBytes: 64_000 })
  if (result.exitCode !== 0 || result.timedOut || result.cancelled || result.stdoutTruncated) {
    throw new Error('Could not verify both live branches on origin. Check Git access and retry.')
  }
  const tips = new Map<string, string>()
  for (const line of result.stdout.toString('utf8').split(/\r?\n/)) {
    const [sha, name] = line.split('\t')
    if (name !== head && name !== base) continue
    if (!sha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) || tips.has(name)) throw new Error('Invalid branch listing from origin.')
    tips.set(name, sha)
  }
  if (!tips.has(head) || !tips.has(base)) throw new Error('Both PR branches must exist on origin. Fetch and check the PR before retrying.')
  return { head: tips.get(head)!, base: tips.get(base)! }
}

/** Do not consume a round or change the request on a stale read. Pin the first
 * branch names across a bounded refresh, even when a retarget keeps the same SHA. */
export async function confirmReviewRevision(
  target: ReviewIdentity,
  request: ReviewPair,
  read: () => Promise<ReviewEvidence>,
  origin: ((refs: ReviewRefs) => Promise<ReviewPair>) | null,
): Promise<ReviewRefs | undefined> {
  let pin = target
  for (let attempt = 0; ; attempt++) {
    const evidence = await read()
    const refs = reviewRefs(pin, evidence)
    if (!refs || !evidence.supported) return undefined
    pin = { ...target, refs }
    const disagreement = origin && revisionChange(evidence.snapshot, await origin(refs))
    const moved = revisionChange(request, evidence.snapshot)
    if (!disagreement && !moved) return refs
    if (attempt === 0) continue
    if (disagreement) throw new Error('Forge and origin disagree. ' + disagreement + ' Refresh both branches before retrying.')
    const { head, base } = evidence.snapshot
    throw new ReviewMoved(moved + ' Fetch the branches and use the current pair.', 'advance', { head, base })
  }
}
