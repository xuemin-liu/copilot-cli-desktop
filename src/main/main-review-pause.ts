/** Observe an interrupted review. Only the author's round command can launch reviewers or change the round. */
import {
  broadcastState,
  loadForgeEvidenceForGroup,
  meetingGitRunner,
  tempReviewers,
} from './main.js'
import {
  currentOriginTips,
  refreshLinuxPull,
} from './main-pr-reviewers.js'
import { shuttingDown } from './main-state.js'
import { linuxPulls } from './main-wsl-meetings.js'
import { hasReviewExplanation } from './pr-forge-evidence.js'
import {
  checkedPause,
  pauseAdvice,
  requiresReviewStop,
  type ReviewPause,
} from './pr-review-pause.js'
import { inspectTargetAdvance } from './pr-review-retention.js'
import {
  ReviewMoved,
  reviewRefs,
  revisionChange,
} from './pr-review-revision.js'
import {
  prReviewRoundLimitReached,
  type TempReviewerGroup,
} from './pr-temp-reviewers.js'

interface Watch {
  round: number
  pending?: Promise<void>
  checkAgain?: boolean
  nextRead: number
  attempts: number
  timer?: NodeJS.Timeout
}

const watches = new WeakMap<TempReviewerGroup, Watch>()
const delays = [2_000, 10_000, 30_000]

function publish(group: TempReviewerGroup, pause: ReviewPause): void {
  // A rewrite can be discovered here by a later observation, at admission, or on a refused finish.
  if (pause.state === 'rewritten') group.obsolete = new ReviewMoved(pauseAdvice(pause), 'verify').notice(false)
  group.pause = group.pause?.conflictSeen ? { ...pause, conflictSeen: true } : pause
  tempReviewers.wakeAll()
  broadcastState()
}

/** Keep the first refusal unless a later observation requires stopping. No observation can restore approval. */
export function pauseReview(group: TempReviewerGroup, change: ReviewMoved, proof?: ReviewPause): void {
  if (group.stage === 'ended' || (group.pause && requiresReviewStop(group.pause))) return
  if (!group.obsolete || change.action !== 'advance') group.obsolete = change.notice(prReviewRoundLimitReached(group))
  const live = change.live
  const state = change.action === 'stop' ? 'closed' : change.action === 'verify' ? 'retargeted' : 'checking'
  if (!proof && group.pause && state === 'checking' && (!live || (group.pause.live && !revisionChange(group.pause.live, live)))) {
    void refreshReviewPause(group)
    return
  }
  const previous = watches.get(group)
  clearTimeout(previous?.timer)
  watches.delete(group)
  publish(group, proof ?? { state, ...(live && { live }) })
  void refreshReviewPause(group)
}

export function blockReviewRound(group: TempReviewerGroup, blocked: NonNullable<ReviewPause['blocked']>): void {
  if (group.stage === 'active' && group.pause && !requiresReviewStop(group.pause)) {
    publish(group, { ...group.pause, blocked })
    void refreshReviewPause(group)
  }
}

async function checkPause(group: TempReviewerGroup, current: () => boolean): Promise<void> {
  const linux = linuxPulls.get(group)
  const seats = [...group.requiredSeats.values()].filter(seat => !seat.explained && seat.lifecycle === 'incomplete')
  const metadataOnly = !seats.length
  const loaded = linux
    ? { supported: true as const, ...await refreshLinuxPull(linux, metadataOnly, true, group.base, !!group.pause?.conflictSeen) }
    : await loadForgeEvidenceForGroup(group, { liveBranchTips: true, metadataOnly })
  if (!current()) return
  const refs = reviewRefs(group, loaded)
  if (!refs || !loaded.supported) throw new Error('PR unavailable')
  const { snapshot } = loaded
  const live = { head: snapshot.head, base: snapshot.base }
  const changedTarget = live.base !== group.base || group.pause?.conflictSeen
  let advance = loaded.advance
  if (!linux) {
    const runner = await meetingGitRunner()
    if (!runner || !current()) throw new Error('Git unavailable')
    if (changedTarget) advance = await inspectTargetAdvance(runner, group.projectPath, group.base, live)
    if (!current()) return
    // A push can race the merge check. Never present its result as being about a newer pair.
    if (revisionChange(live, await currentOriginTips(group, runner, refs))) throw new Error('Branches moved')
  }
  if (!current()) return
  for (const seat of seats) {
    if (hasReviewExplanation(snapshot, group, seat)) seat.explained = true
  }
  const pause: ReviewPause = changedTarget ? checkedPause(live, advance, group.pause) : { state: 'updated', live }
  if (group.pause?.blocked && (group.pause.blocked === 'capacity' || (group.pause.live && !revisionChange(group.pause.live, live)))) {
    pause.blocked = group.pause.blocked
  }
  publish(group, pause)
}

/** A bounded burst covers delayed forge evidence. Later author status/wait calls and Check again can refresh it.
 * Do not hold a command queue, fetch commits, or retry an obsolete seat here. */
export function refreshReviewPause(group: TempReviewerGroup, manual = false): Promise<void> | undefined {
  if (!group.obsolete || group.stage === 'ended' || shuttingDown()
    || (group.pause && requiresReviewStop(group.pause))) return
  let watch = watches.get(group)
  if (!watch || watch.round !== group.round) {
    watch = { round: group.round, nextRead: 0, attempts: 0 }
    watches.set(group, watch)
  }
  if (watch.pending) {
    // A push can land after this read took its snapshot. Remember one explicit recheck even after the burst.
    if (manual) watch.checkAgain = true
    return watch.pending
  }
  if (!manual && Date.now() < watch.nextRead) return
  clearTimeout(watch.timer)
  const current = () => watches.get(group) === watch && watch.round === group.round && group.stage !== 'ended' && !shuttingDown()
  watch.pending = checkPause(group, current).catch(error => {
    if (!current()) return
    if (error instanceof ReviewMoved) pauseReview(group, error)
    else publish(group, { state: 'unverified' })
  }).finally(() => {
    if (!current()) return
    delete watch.pending
    if (watch.checkAgain) {
      delete watch.checkAgain
      return refreshReviewPause(group, true)
    }
    const delay = delays[watch.attempts++]
    watch.nextRead = Date.now() + (delay ?? 15_000)
    if (delay) {
      watch.timer = setTimeout(() => { if (current()) void refreshReviewPause(group, true) }, delay)
      watch.timer.unref()
    }
  })
  return watch.pending
}
