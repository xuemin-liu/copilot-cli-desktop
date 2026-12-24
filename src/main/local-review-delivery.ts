import { localSnapshotId, type LocalReview } from '../../resources/pr-workflows/local-review-snapshot.mjs'
import type { GuestMailbox, GuestResponse, GuestSeat } from './meeting-guests.js'
import type { MeetingView } from './meeting.js'
import type { MeetingReviewerGroup, MeetingReviewerSeat } from './meeting-reviewers.js'

export function validLocalReview(value: unknown): value is LocalReview {
  const local = value as Partial<LocalReview> | null
  return typeof local?.snapshot === 'string' && /^[a-f0-9]{64}$/.test(local.snapshot)
    && Array.isArray(local.untracked) && local.untracked.length <= 100
    && local.untracked.every(path => typeof path === 'string' && path.length > 0 && path.length <= 4096)
}

type Progress = { round: number; snapshot: string; end: number; length: number; replied: boolean }
export type ReviewRound = { view: MeetingView; group: MeetingReviewerGroup }

/**
 * What a hidden Copilot reviewer's pages are counted under: its live session object, or null when the seat has none
 * that may count now. A Copilot seat is no guest seat. It reads through its tab's helper and answers in its own turn.
 */
export type NativeReader = (seat: MeetingReviewerSeat) => object | null

// Receipts live only as long as the actual seats. A restart or replacement cannot inherit coverage.
export class LocalReviewDelivery {
  private readonly hosts = new WeakMap<GuestSeat, string>()
  // Keyed by a guest seat, or by the session object of a hidden Copilot reviewer.
  private readonly pages = new WeakMap<object, Progress>()

  attach(host: GuestSeat, snapshot: string): void { this.hosts.set(host, snapshot) }
  active(host: GuestSeat): boolean { return this.hosts.has(host) }
  snapshot(host: GuestSeat): string | undefined { return this.hosts.get(host) }

  page(seat: object, round: number, text: string, offset: number, end: number): void {
    const snapshot = localSnapshotId(text)
    if (!snapshot) return
    const old = this.pages.get(seat)
    if (old && old.round === round && old.snapshot === snapshot) {
      if (offset <= old.end) old.end = Math.max(old.end, end)
    } else if (offset === 0) {
      this.pages.set(seat, { round, snapshot, end, length: text.length, replied: false })
    }
  }

  reply(seat: object, round: number): void {
    const read = this.pages.get(seat)
    if (read?.round === round && read.end === read.length) read.replied = true
  }

  verify(mailbox: GuestMailbox, host: GuestSeat, current: ReviewRound | null, round: number, text: string, expected: unknown, native?: NativeReader): GuestResponse {
    const snapshot = localSnapshotId(text)
    if (!snapshot || snapshot !== expected || this.hosts.get(host) !== snapshot) {
      return { ok: false, message: 'Wrong, incomplete or stale local review material. Refresh the snapshot.' }
    }
    if (!current || current.view.stage !== 'host' || current.view.round !== round || current.view.vote
      || current.view.hostTabId !== host.id || current.group.stage !== 'active') {
      return { ok: false, message: 'Verify only the current review round after all replies, before voting.' }
    }
    const { view, group } = current
    const covered = (seat: object): boolean => {
      const read = this.pages.get(seat)
      return read?.round === round && read.snapshot === snapshot && read.end === text.length && (seat === host || read.replied)
    }
    const reviewers = group.configuredSeatIds.map(id => {
      const seat = group.seats.get(id)
      if (!seat) return { id, label: 'dismissed', delivered: false }
      if (seat.cli === 'copilot' && !group.linuxReview) {
        const reader = seat.lifecycle === 'joined' && seat.tabId ? native?.(seat) ?? null : null
        const delivered = !!(reader && view.participants.some(p => p.tabId === seat.tabId && p.replied) && covered(reader))
        return { id: seat.id, label: seat.label, delivered }
      }
      const guest = seat.guestSeatId && mailbox.seat(seat.guestSeatId)
      const delivered = !!(guest && guest.managed && !guest.closed && seat.lifecycle === 'joined'
        && view.participants.some(p => p.tabId === guest.id && p.replied) && covered(guest))
      return { id: seat.id, label: seat.label, delivered }
    })
    const hostRead = covered(host)
    // Compare the checkout pinned when reviewers launched with the manifest inside the verified digest.
    const manifest = JSON.parse(text.split('\n', 2)[1]!)
    const complete = hostRead && !!group.commit && group.commit === manifest.head && reviewers.length > 0 && reviewers.length === view.participants.length
      && reviewers.every(reviewer => reviewer.delivered)
    return { ok: true, message: JSON.stringify({ snapshot, round, head: group.commit, hostRead, reviewers, complete }) }
  }
}
