import type { SpawnPtyFn } from './pty-backend.js'

/** A reservation and a review outcome have separate lifetimes. Only these display fields go to Settings. */
export interface ReviewerSlot {
  run: string
  reviewer: string
  state: 'Launching' | 'Active' | 'Failed' | 'Quiet' | 'Disconnected' | 'Stopping' | 'Stopped' | 'Completed' | 'Retained for inspection' | 'Released'
  held: boolean
  reason: string
}

export interface TimedReviewerSlot extends ReviewerSlot {
  finishedAt: number | null
  releasedAt: number | null
}

export interface ReviewerUsage {
  hiddenReviewerSlotsInUse: number
  reviewerSlots: TimedReviewerSlot[]
  recentReleases: TimedReviewerSlot[]
}

/** Sample transitions even with Settings closed. Never use the history to decide admission. */
export class ReviewerReleaseHistory {
  private previous = new Map<string, TimedReviewerSlot>()
  private recent: TimedReviewerSlot[] = []

  /** A disconnected Linux launch still owns a slot when its original seat becomes available for Retry. */
  transfer(from: string, to: string): void {
    const prior = this.previous.get(from)
    if (prior?.held) this.previous.set(to, prior)
    this.previous.delete(from)
  }

  observe(slots: ReadonlyMap<string, ReviewerSlot>, now: number): ReviewerUsage {
    const current = new Map<string, TimedReviewerSlot>()
    const release = (slot: ReviewerSlot, finishedAt: number) => {
      const released = { ...slot, held: false, finishedAt, releasedAt: Math.max(finishedAt, now) }
      this.recent = [released, ...this.recent.slice(0, 19)]
      return released
    }
    for (const [key, slot] of slots) {
      const prior = this.previous.get(key)
      // A quiet guest may be working. Only an observed departure starts its release timer.
      const finished = !slot.held || slot.state === 'Completed' || slot.state === 'Failed' || slot.state === 'Stopping' || slot.state === 'Disconnected'
      const finishedAt = finished ? prior?.finishedAt ?? now : null
      const releasedAt = slot.held ? null : prior?.releasedAt ?? now
      current.set(key, !slot.held && prior?.held
        ? release(slot, finishedAt ?? now)
        : { ...slot, finishedAt, releasedAt })
    }
    for (const [key, prior] of this.previous) {
      if (prior.held && !current.has(key)) release({ ...prior, state: 'Released', reason: 'Reservation ended.' }, prior.finishedAt ?? now)
    }
    this.previous = current
    const reviewerSlots = [...current.values()]
    return { hiddenReviewerSlotsInUse: reviewerSlots.filter(slot => slot.held).length, reviewerSlots, recentReleases: this.recent }
  }
}

/**
 * Attach to the backend before PtySession can cancel startup. Its EventEmitter listeners can be removed
 * while a timed-out stop is still waiting for a real process exit. A failed spawn has no such event.
 */
export function observeReviewerPty(spawn: SpawnPtyFn, starting: () => () => void): SpawnPtyFn {
  return async (...args) => {
    const release = starting()
    let ended = false
    const finish = () => {
      if (ended) return
      ended = true
      release()
    }
    let pty
    try {
      pty = await spawn(...args)
    } catch (error) {
      finish()
      throw error
    }
    pty.onExit(finish)
    // On Windows, buffered output delays onExit until a reader attaches. A cancelled startup
    // never installs that reader, but the backend can still confirm that the console closed.
    void pty.closed?.then(finish, () => { /* A rejected close is not proof of exit. */ })
    void pty.ready?.catch(finish)
    return pty
  }
}
