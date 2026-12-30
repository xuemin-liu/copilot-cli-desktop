import type { LocalReview } from '../../resources/pr-workflows/local-review-snapshot.mjs'
import { sameReviewerOverrides, type ReviewerOverrides } from './reviewer-settings.js'
import { handleGuestRequest, type GuestCommand, type GuestDeps, type GuestMailbox, type GuestResponse, type GuestSeat } from './meeting-guests.js'
import { selectionKey, validVerification, validWslLocalReview } from './wsl-local-review.js'

/**
 * A Windows Copilot session has no meeting tools, so it cannot host a verified local review the way an MCP host does.
 * Desktop hosts for it: this relay owns a host seat for one conversation of one tab and forwards that tab's helper
 * commands to the guest handler, as the WSL relay does for a Linux session. Nobody holds the seat's token. The seat
 * lives only while the same conversation runs in the same session, and it is never saved.
 */

/** The conversation a relay belongs to: the tab's session object and the CLI session id it is bound to. */
export interface NativeHostOwner { session: object; sessionId: string }

/** How the tab shows in the meeting, and the checkout whose changes it may share. */
export interface NativeHostTab { title: string; tag: string; folder: string }

export interface NativeLocalHostOptions {
  /** The owner is still the live, running, bound conversation of this tab. */
  current(tabId: string, owner: NativeHostOwner): boolean
  /**
   * Asks the person whether this meeting may receive the verified snapshot of `folder` with this selection. Asked for
   * every review: a saved folder permission of ordinary meetings neither answers it nor is written by it. `busy` when
   * another question is on screen or nobody waits for the answer.
   */
  askSharing(tabId: string, seat: GuestSeat, local: LocalReview, wanted: () => boolean, current: () => boolean): Promise<boolean | 'busy'>
  /** Starts the configured hidden reviewers for the seat's meeting, bound to the tab. Its first step holds round one. */
  startReviewers(tabId: string, seat: GuestSeat, overrides?: ReviewerOverrides): Promise<string>
  /** The relay's seat came or went: the tab's strip follows it. */
  changed(): void
}

export interface NativeStart { reviewerOverrides?: ReviewerOverrides | undefined; topic: string; text: string; localReview: unknown }

export type NativeRelayCommand = Extract<GuestCommand, 'next' | 'show' | 'round' | 'propose-close' | 'end' | 'status' | 'retry-reviewer'>

export interface NativeRelayFields {
  text?: string
  seatId?: string
  localReview?: unknown
  show?: { name: string; round: number; offset: number; verifySnapshot?: string }
}

interface Relay {
  owner: NativeHostOwner
  /** Waiting for consent or Git. An identical retry takes this seat up again; a different start replaces it. */
  starting?: { key: string; seat: GuestSeat; local: LocalReview; reviewerOverrides: ReviewerOverrides | undefined }
  seat?: GuestSeat
  /** The untracked selection the person approved with the first snapshot. Later rounds keep it. */
  selection?: string
}

const refuse = (message: string): GuestResponse => ({ ok: false, message })

/** The start's answers that wait for the identical command: nothing failed yet. */
const NATIVE_START_PENDING = /^(?:Nothing was started yet|The call was cancelled)/

/** What `next` waits: below the helper's own request timeout, so an idle poll answers instead of failing. */
export const NATIVE_NEXT_WAIT_SECONDS = 25

export const NATIVE_HOST_ENDED = 'This local review ended with its conversation. Start a new one from a new /review-and-fix-local request.'

export class NativeLocalHosts {
  private readonly relays = new Map<string, Relay>()

  constructor(private readonly mailbox: GuestMailbox, private readonly deps: GuestDeps, private readonly options: NativeLocalHostOptions) {}

  /** The tab's seat, open or closed, when it has one. */
  seatOf(tabId: string): GuestSeat | null { return this.relays.get(tabId)?.seat ?? null }

  /** The open review this conversation hosts, or null when it hosts none or is not the one that started it. */
  openSeatOf(tabId: string, owner: NativeHostOwner): GuestSeat | null {
    const relay = this.relays.get(tabId)
    const seat = relay?.seat
    return relay && seat && seat.closed === null && relay.owner.session === owner.session && relay.owner.sessionId === owner.sessionId
      && this.options.current(tabId, relay.owner) ? seat : null
  }

  /** The tab hosts an open local review, or is starting one. */
  hosting(tabId: string): boolean {
    const relay = this.relays.get(tabId)
    return !!relay && (relay.seat?.closed === null || relay.starting?.seat.closed === null)
  }

  /** The tab whose relay drives this seat, while its conversation is the live one. */
  private live(tabId: string, seat: GuestSeat): boolean {
    const relay = this.relays.get(tabId)
    return !!relay && seat.closed === null && (relay.seat === seat || relay.starting?.seat === seat) && this.options.current(tabId, relay.owner)
  }

  /** The guest deps as this relay's seat gets them. `nativeLocalHost` exists nowhere else. */
  private hostDeps(tabId: string): GuestDeps {
    const deps = this.deps
    return {
      ...deps,
      start: (seat, ...rest) => this.live(tabId, seat) ? deps.start(seat, ...rest) : { error: NATIVE_HOST_ENDED },
      post: (seat, ...rest) => this.live(tabId, seat) ? deps.post(seat, ...rest) : refuse(NATIVE_HOST_ENDED),
      approveChanges: async (seat, wanted = () => true) => {
        const relay = this.relays.get(tabId)
        const local = relay?.starting?.seat === seat ? relay.starting.local : null
        // Only the opening snapshot is asked about. Later rounds are covered by it while the selection stays.
        // The question is shared by every identical call waiting on it, so its answer stands while the seat's start is
        // pending and the conversation live, whatever became of the call that first asked (wanted() counts the waiters).
        const current = (): boolean => this.live(tabId, seat) && this.relays.get(tabId)?.starting?.seat === seat
        if (!local || !current() || !wanted()) return 'denied'
        const answer = await this.options.askSharing(tabId, seat, local, wanted, current)
        // A "no" ends this start however the call that asked fared (answered, timed out, disconnected): the tab must
        // not stay taken by a start nobody will finish. Only this seat's start, and only while it is still the pending one.
        if (answer === false) this.dropStart(tabId, seat, 'Sharing declined. Stop this local review.')
        if (!current()) return 'denied'
        return answer === 'busy' ? 'busy' : answer === true ? 'allowed' : 'denied'
      },
      nativeLocalHost: { live: (seat) => this.live(tabId, seat) },
      changes: async (seat, readSignal, local) => {
        const relay = this.relays.get(tabId)
        if (!local || !this.live(tabId, seat) || readSignal?.aborted) throw new Error(NATIVE_HOST_ENDED)
        if (relay?.selection !== selectionKey(local)) throw new Error('The selected new files changed. Start a new local review for another selection.')
        return deps.changes(seat, readSignal, local)
      },
    }
  }

  /** Opens the review: a host seat for the tab, the person's answer, the verified snapshot, then the reviewers. */
  async start(tabId: string, owner: NativeHostOwner, tab: NativeHostTab, request: NativeStart, signal?: AbortSignal): Promise<GuestResponse> {
    if (!this.deps.ready()) return refuse('Desktop is still starting. Try again shortly.')
    if (!validWslLocalReview(request.localReview)) {
      return refuse('The -LocalReview file must hold exactly {"snapshot":"<64 hex characters>","untracked":[...]} with repository-relative paths.')
    }
    const local = request.localReview
    let relay = this.relays.get(tabId)
    if (relay && (relay.owner.session !== owner.session || relay.owner.sessionId !== owner.sessionId)) {
      this.end(tabId, NATIVE_HOST_ENDED)
      relay = undefined
    }
    if (relay?.seat?.closed === null) return refuse(`Finish meeting ${relay.seat.meetingId} first.`)
    const key = JSON.stringify([request.topic, request.text, local])
    if (relay?.starting?.seat.closed === null && relay.starting.key === key
      && !sameReviewerOverrides(relay.starting.reviewerOverrides, request.reviewerOverrides)) {
      return refuse('The pending local review used a different reviewer list. Repeat the original request.')
    }
    if (relay?.starting && (relay.starting.key !== key || relay.starting.seat.closed !== null)) {
      this.mailbox.close(relay.starting.seat.id, 'Superseded by a different start.')
      delete relay.starting
    }
    if (!relay) {
      relay = { owner }
      this.relays.set(tabId, relay)
    }
    if (!relay.starting) {
      // The token is dropped here: only this relay ever speaks for the seat.
      const { seat } = this.mailbox.invite('', tab.title, null, { kind: 'host', folder: tab.folder, granted: false, native: true })
      this.mailbox.setDesktopTag(seat, tab.tag)
      relay.starting = { key, seat, local, reviewerOverrides: request.reviewerOverrides }
      relay.selection = selectionKey(local)
      // A closed seat of an earlier review is replaced now, not when the person may yet decline.
      delete relay.seat
    }
    const { seat } = relay.starting
    // Capture this before waiting. By the time a waiter wakes, the owner may have timed out
    // with a sharing question still open. Only the owner decides what happens to the seat.
    const waiting = this.mailbox.startRunning(seat.id)
    const result = await handleGuestRequest(this.mailbox, this.hostDeps(tabId), seat, 'start',
      { topic: request.topic, text: request.text, localReview: local }, signal, 'helper')
    if (waiting) return result
    const mine = this.relays.get(tabId) === relay && relay.starting?.seat === seat
    if (!result.ok || !seat.meetingId) {
      // An answer still to come (a question on the person's screen or a read) waits for the
      // identical command, as its message says. Anything else, the person's "Don't allow" above all, ends this start,
      // so the tab is free again.
      const pending = seat.closed === null && (!!signal?.aborted || this.mailbox.startRunning(seat.id) || NATIVE_START_PENDING.test(result.message))
      if (mine && !pending) this.dropStart(tabId, seat, 'This local review did not start.')
      return result
    }
    if (!mine || !this.options.current(tabId, relay.owner)) {
      this.deps.end(seat)
      this.mailbox.close(seat.id, NATIVE_HOST_ENDED)
      if (mine) this.relays.delete(tabId)
      this.options.changed()
      return refuse(NATIVE_HOST_ENDED)
    }
    delete relay.starting
    relay.seat = seat
    this.options.changed()
    // No await between the open meeting and this call: its first step holds round one for the reviewers.
    const reviewers = await this.options.startReviewers(tabId, seat, request.reviewerOverrides)
      .catch(error => `Local review coverage gap: hidden reviewers could not be started: ${error instanceof Error ? error.message : String(error)} End this meeting without sign-off.`)
    return { ok: true, message: `${result.message} ${reviewers}` }
  }

  /** One command of the hosting conversation, in the guest handler's fixed fields. Nothing else is forwarded. */
  async command(tabId: string, owner: NativeHostOwner, command: NativeRelayCommand, request: NativeRelayFields, signal?: AbortSignal): Promise<GuestResponse> {
    const relay = this.relays.get(tabId)
    const seat = relay?.seat
    // end also cancels a start still waiting for its identical retry, so the tab is never held by one.
    const pendingStart = relay?.starting?.seat
    if (command === 'end' && relay && !seat && pendingStart && relay.owner.session === owner.session && relay.owner.sessionId === owner.sessionId) {
      this.dropStart(tabId, pendingStart, 'This local review was cancelled before it started.')
      return { ok: true, message: 'The local review that was starting is cancelled. Nothing was shared.' }
    }
    if (!relay || !seat) {
      return refuse(relay?.starting ? 'The local review has not started yet. Repeat the same start command first.' : 'This conversation hosts no local review. Start one from a /review-and-fix-local request.')
    }
    if (relay.owner.session !== owner.session || relay.owner.sessionId !== owner.sessionId || (seat.closed === null && !this.options.current(tabId, relay.owner))) {
      this.end(tabId, NATIVE_HOST_ENDED)
      return refuse(NATIVE_HOST_ENDED)
    }
    const open = seat.closed === null && this.deps.isOpen(seat.meetingId)
    let fields: Record<string, unknown> = {}
    if (command === 'show') {
      const show = request.show
      if (!show) return refuse('Use show -Name post|changes|replies|transcript -Round <n>.')
      if (show.verifySnapshot !== undefined && (!validVerification(show.name, show.offset, show.verifySnapshot) || !open || !this.mailbox.localReview.active(seat))) {
        return refuse('Verify the changes of the current round of a live local review: show -Name changes -Round <n> -VerifySnapshot <snapshot id>.')
      }
      fields = { name: show.name, round: show.round, offset: show.offset, ...(show.verifySnapshot !== undefined ? { verifySnapshot: show.verifySnapshot } : {}) }
    } else if (command === 'round') {
      if (!open) return handleGuestRequest(this.mailbox, this.hostDeps(tabId), seat, 'status', {}, signal, 'helper')
      if (!validWslLocalReview(request.localReview)) return refuse('Each local review round needs a fresh descriptor: round -File <answer.md> -LocalReview <descriptor.json>.')
      if (selectionKey(request.localReview) !== relay.selection) return refuse('The selected new files changed. Keep the approved selection, or end this review and start a new one.')
      fields = { text: request.text ?? '', localReview: request.localReview }
    } else if (request.localReview !== undefined) {
      return refuse('Only start and round take -LocalReview.')
    } else if (command === 'propose-close') fields = { text: request.text ?? '' }
    else if (command === 'retry-reviewer') fields = { seatId: request.seatId ?? '' }
    else if (command === 'next') fields = { wait: NATIVE_NEXT_WAIT_SECONDS }
    const result = await handleGuestRequest(this.mailbox, this.hostDeps(tabId), seat, command, fields, signal, 'helper')
    if (seat.closed !== null) this.options.changed()
    return result
  }

  /** A start that will not open its meeting lets the tab go. Only the start of that seat: a newer one is left alone. */
  private dropStart(tabId: string, seat: GuestSeat, reason: string): void {
    const relay = this.relays.get(tabId)
    if (!relay || relay.starting?.seat !== seat) return
    if (seat.closed === null) this.mailbox.close(seat.id, reason)
    delete relay.starting
    if (!relay.seat) this.relays.delete(tabId)
    this.options.changed()
  }

  /** The conversation is over (tab closed, restarted, or switched to another conversation): so is its review. */
  end(tabId: string, reason = NATIVE_HOST_ENDED): void {
    const relay = this.relays.get(tabId)
    if (!relay) return
    this.relays.delete(tabId)
    if (relay.starting && relay.starting.seat.closed === null) this.mailbox.close(relay.starting.seat.id, reason)
    if (relay.seat?.closed === null) {
      this.deps.end(relay.seat)
      this.mailbox.close(relay.seat.id, reason)
    }
    this.options.changed()
  }

  /**
   * The tab turns to another meeting. False while it hosts an open review, which has to end first; otherwise a start
   * still waiting and a closed seat kept for its last reading are let go.
   */
  release(tabId: string): boolean {
    const relay = this.relays.get(tabId)
    if (!relay) return true
    if (relay.seat?.closed === null) return false
    this.relays.delete(tabId)
    if (relay.starting && relay.starting.seat.closed === null) this.mailbox.close(relay.starting.seat.id, 'Superseded by another meeting.')
    this.options.changed()
    return true
  }
}
