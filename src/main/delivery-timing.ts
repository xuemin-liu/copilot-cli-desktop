import { appendTiming, deliveryKey, type DesktopEvent, type TimingEvent, type TimingReason } from '../../resources/pr-workflows/delivery-timing.mjs'
import type { TempReviewerGroup } from './pr-temp-reviewers.js'
import type { ReviewPair } from './pr-review-revision.js'

type Fields = Omit<DesktopEvent, 'source' | 'run' | 'at' | 'event'>
type Host = string | null | undefined
type Revision = ReviewPair & { reportedBase?: string }
type Review = Pick<TempReviewerGroup, 'hostTabId' | 'prNumber' | 'round' | 'head' | 'base' | 'retryOf' | 'obsolete'>

/** Created only for the opt-in pilot. Never await storage on a launch or a verdict.
 * The host lookup expires with the original automation, including on new user input. */
export class DeliveryTiming {
  private readonly rounds = new WeakMap<Review, { round: number; settled: boolean; obsolete: boolean; timedOut: boolean }>()
  private pending = Promise.resolve()
  private queued = 0

  constructor(private readonly root: () => string,
    private readonly worktree: (tabId: string) => string | undefined,
    private readonly write: (root: string, row: DesktopEvent) => Promise<boolean> = appendTiming) {}

  private record(name: string, event: TimingEvent, fields: Fields, at = Date.now()): void {
    if (this.queued >= 256) return
    const row = { source: 'desktop' as const, run: deliveryKey(name), at, event, ...fields }
    this.queued++
    this.pending = this.pending.then(async () => {
      try { await this.write(this.root(), row) } catch { /* Missing samples never affect the workflow. */ }
      finally { this.queued-- }
    })
  }

  flush(): Promise<void> { return this.pending }

  start(name: string, queued: number, worker: number): void {
    this.record(name, 'queued', {}, queued)
    this.record(name, 'worker', {}, worker)
  }

  mark(host: Host, event: TimingEvent, fields: Fields = {}): void {
    if (!host) return
    try {
      const name = this.worktree(host)
      if (name) this.record(name, event, fields)
    } catch { /* A missing tab or failed lookup cannot interfere with review. */ }
  }

  revision(host: Host, pr: number | null, request: ReviewPair, observed: Revision): void {
    if (pr) this.mark(host, 'revision', { pr, requestedHead: request.head, requestedBase: request.base,
      head: observed.head, base: observed.base, ...(observed.reportedBase ? { reportedBase: observed.reportedBase } : {}) })
  }

  begin(group: Review, previous?: ReviewPair): void {
    if (!group.prNumber) return
    const { head, base, round } = group
    const reason: TimingReason = !previous ? group.retryOf ? 'blocker' : 'initial'
      : head !== previous.head ? base !== previous.base ? 'both' : 'head'
      : base !== previous.base ? 'base' : 'repeat'
    this.rounds.set(group, { round, settled: false, obsolete: false, timedOut: false })
    this.mark(group.hostTabId, 'pr-start', { pr: group.prNumber, round, reason, head, base })
  }

  observe(group: TempReviewerGroup, settled: boolean): void {
    const state = this.rounds.get(group)
    if (!state || group.stage === 'ended' || state.round !== group.round || !group.prNumber) return
    const fields = { pr: group.prNumber, round: group.round }
    if (group.obsolete && !state.obsolete) {
      state.obsolete = true
      this.mark(group.hostTabId, 'pr-obsolete', fields)
    }
    if (!state.timedOut && [...group.requiredSeats.values()].some(seat => seat.lifecycle === 'timed-out')) {
      state.timedOut = true
      this.mark(group.hostTabId, 'review-timeout', fields)
    }
    if (settled && !state.settled) this.mark(group.hostTabId, 'pr-settled', fields)
    state.settled = settled
  }
}
