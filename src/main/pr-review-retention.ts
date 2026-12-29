/**
 * Whether a completed review still holds after only its target branch advanced. Used when the "require re-review" setting
 * is off. The reviewers approved one exact head and base; nothing here presents the newer base as reviewed.
 */
import type { GitRunner } from './git-runner.js'
import { ReviewMoved, reviewRefs, revisionChange, type ReviewEvidence, type ReviewIdentity, type ReviewPair, type ReviewRefs } from './pr-review-revision.js'

/** The reviewed pair stays as approved. `liveBase` is only the target tip the same head was confirmed to merge into. */
export interface RetainedReview { reviewedHead: string; reviewedBase: string; liveBase: string }

export interface TargetAdvance {
  ancestry: 'ancestor' | 'rewritten' | 'missing' | 'unknown'
  merge: 'clean' | 'conflict' | 'old-git' | 'unknown'
}

/**
 * The review was not retained. `review`: the PR changed, so the approval is void for good. `setting`: the person asks for
 * a fresh review. `retry`: nothing was proven either way. The text holds only fixed wording and commit ids, so a WSL guest may see it.
 */
export class RetentionRefused extends Error {
  constructor(message: string, readonly needs: 'review' | 'setting' | 'retry',
    readonly causeOfMove?: { state: 'conflict' | 'rewritten'; live: ReviewPair }) { super(message) }
}

/**
 * Judge the exact pair locally. A forge can keep reporting "mergeable" from a merge it tested against an older base.
 * Never fetches: the author fetches the target first. `merge-tree --write-tree` touches no ref, index or working file.
 */
export async function inspectTargetAdvance(runner: GitRunner, cwd: string, from: string, pair: ReviewPair): Promise<TargetAdvance> {
  const run = async (...args: string[]) => {
    const result = await runner.run({ cwd, args, kind: 'read', disableHooks: true, timeoutMs: 30_000, maxStdoutBytes: 64_000,
      environment: { extra: { GIT_NO_REPLACE_OBJECTS: '1' } } })
    return result.timedOut || result.cancelled || result.stdoutTruncated ? null : result.exitCode
  }
  for (const commit of [from, pair.base, pair.head]) {
    const found = await run('cat-file', '-e', commit + '^{commit}')
    if (found !== 0) return { ancestry: found === null ? 'unknown' : 'missing', merge: 'unknown' }
  }
  const ancestor = await run('merge-base', '--is-ancestor', from, pair.base)
  if (ancestor !== 0) return { ancestry: ancestor === 1 ? 'rewritten' : 'unknown', merge: 'unknown' }
  const merged = await run('merge-tree', '--write-tree', '--no-messages', pair.base, pair.head)
  // Git before 2.38 does not know --write-tree and answers with its usage text.
  return { ancestry: 'ancestor', merge: merged === 0 ? 'clean' : merged === 1 ? 'conflict' : merged === 129 ? 'old-git' : 'unknown' }
}

export function requireCleanAdvance(advance: TargetAdvance | undefined, from: string, live: ReviewPair): void {
  const target = `The target branch advanced from ${from} to ${live.base}`
  switch (advance?.ancestry) {
    case 'ancestor': break
    case 'rewritten':
      throw new RetentionRefused(`The target branch history was rewritten: ${live.base} does not contain ${from}.`, 'review',
        { state: 'rewritten', live })
    case 'missing':
      throw new RetentionRefused(`${target}, but these commits are not all in this checkout. Fetch both PR branches from origin.`, 'retry')
    default:
      throw new RetentionRefused(`${target}, but Git could not check its history.`, 'retry')
  }
  switch (advance.merge) {
    case 'clean': return
    case 'conflict':
      throw new RetentionRefused(`${target}, and head ${live.head} now conflicts with it.`, 'review', { state: 'conflict', live })
    case 'old-git':
      throw new RetentionRefused(`${target}. Checking that it merges cleanly needs Git 2.38 or later. Update Git, or review the live revision again.`, 'retry')
    default:
      throw new RetentionRefused(`${target}, but Git could not check that it merges cleanly.`, 'retry')
  }
}

const CONFIRM_ATTEMPTS = 3
const CONFIRM_PAUSE_MS = 1500

/**
 * The last read before a review is accepted for `pair`. The forge computes mergeability lazily after its first read, so
 * an unknown answer is read again a few times. A target that moved once more only needs another try.
 */
export async function confirmLivePair(options: {
  target: ReviewIdentity
  pair: ReviewPair
  read: () => Promise<ReviewEvidence>
  origin: ((refs: ReviewRefs) => Promise<ReviewPair>) | null
  mergeable: boolean
  pause?: (ms: number) => Promise<void>
}): Promise<void> {
  const { target, pair, read, origin, mergeable } = options
  const pause = options.pause ?? (ms => new Promise<void>(resolve => { setTimeout(resolve, ms) }))
  for (let attempt = 1; ; attempt++) {
    const evidence = await read()
    const refs = reviewRefs(target, evidence)
    if (!refs || !evidence.supported) throw new RetentionRefused('Desktop cannot verify this PR on its host.', 'retry')
    const live = evidence.snapshot
    const drift = origin && revisionChange(live, await origin(refs))
    let problem: RetentionRefused
    if (drift) problem = new RetentionRefused('The forge and origin report different branch tips.', 'retry')
    else if (live.head !== pair.head) problem = new RetentionRefused(`The PR head changed from ${pair.head} to ${live.head}.`, 'review')
    else if (live.base !== pair.base) problem = new RetentionRefused(`The target branch moved again, to ${live.base}, during this check.`, 'retry')
    else if (!mergeable || live.mergeable === true) return
    // The exact merge was clean, so a forge that disagrees may still be answering for an older base.
    else if (live.mergeable === false) problem = new RetentionRefused('The PR host reports that this PR cannot be merged cleanly.', 'retry')
    else problem = new RetentionRefused('The PR host has not confirmed yet that this PR can be merged.', 'retry')
    if (attempt === CONFIRM_ATTEMPTS) throw problem
    await pause(CONFIRM_PAUSE_MS)
  }
}

/** What the author does next. An ended run cannot advance its group, and its delivery authorization may be used up. */
export function retentionAdvice(error: RetentionRefused | ReviewMoved, ended: boolean): string {
  if (error instanceof RetentionRefused && error.needs === 'retry') {
    return `${error.message} The review was not retained. Retry finish with outcome "approved" shortly. If this persists, get a fresh review of the live revision.`
  }
  return ended
    ? `${error.message} The approval no longer covers this PR and its reviewers have exited. Start a new review of the live revision. In native Copilot and WSL, leave the PR open and ask the person for a new message naming it.`
    : error.message
}
