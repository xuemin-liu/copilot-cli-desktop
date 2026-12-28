/** Main-process reviewer accounting. Read the shared registries only inside functions (see main.ts). */
import type {
  MeetingReviewerGroup,
  MeetingReviewerSeat,
} from './meeting-reviewers.js'
import { guestStalled } from './meeting-contact.js'
import { spawnNodePty } from './node-pty-backend.js'
import type {
  TempReviewerGroup,
  TempReviewerSeat,
} from './pr-temp-reviewers.js'
import { hiddenSlotError } from './reviewer-capacity.js'
import {
  observeReviewerPty,
  ReviewerReleaseHistory,
  type ReviewerSlot,
} from './reviewer-slots.js'
import { sessionCliLabel } from './session-cli.js'
import type { TempReviewerTabInfo } from './types.js'
import {
  type WslClient,
  WslReviewerCleanupError,
} from './wsl-client.js'
import {
  broadcastState,
  guestMailbox,
  meetingReviewers,
  tempReviewers,
  tieredReviews,
} from './main.js'
import {
  desktopConfig,
  linuxReviews,
  setTabsState,
  tabsState,
} from './main-variables.js'
import { guestsReadyAt } from './main-session-reopen.js'
import { shuttingDown } from './main-state.js'

type Seat = MeetingReviewerSeat | TempReviewerSeat
type Owner = Pick<ReviewerSlot, 'run' | 'reviewer'>
type Launch = Owner & { tabId: string | null }
const keyOf = (seat: Pick<Seat, 'groupId' | 'id'>) => seat.groupId + ':' + seat.id
const history = new ReviewerReleaseHistory()

// The registry can drop a seat and even its tab before the process exits. Keep just the owner until then.
// During a serialized handover the waiting replacement and its predecessor share the same key.
const launches = new Map<string, Launch>()
const unconfirmed = new Map<string, ReviewerSlot>()
const refusedHandover = new WeakMap<Seat, { generation: string; round: number | undefined; message: string }>()

// PR seats are mutable. An overtaken Retry can leave before consuming its refusal.
function handoverError(seat: Seat): string | undefined {
  const refusal = refusedHandover.get(seat)
  if (refusal?.generation === seat.generation && refusal.round === tempReviewers.group(seat.groupId)?.round) return refusal.message
}

function owner(groupId: string, id: string, cli: Seat['cli'], meetingId?: string, prNumber?: number | null, chat?: boolean): Owner {
  const run = meetingId ? (chat ? 'Chat ' : 'Meeting ') + meetingId
    : (prNumber ? 'PR #' + prNumber : 'PR') + ' · ' + groupId.slice(0, 8)
  const seat = /^[a-f0-9]{8}-/i.test(id) ? id.slice(0, 8) : id
  const suffix = id !== cli && /^[a-zA-Z0-9_-]{1,80}$/.test(seat) ? ' · ' + seat : ''
  return { run, reviewer: sessionCliLabel(cli) + suffix }
}

function tabOwner(info: TempReviewerTabInfo): Owner {
  return owner(info.groupId, info.seatId, info.cli, info.meetingId, info.prNumber, meetingReviewers.group(info.groupId)?.chat)
}

export function assertReviewerStopped(seat: Seat): void {
  if (launches.has(keyOf(seat))) throw new Error('The previous reviewer has not confirmed exit. Wait for it to stop, then Retry.')
  const refusal = handoverError(seat)
  if (refusal) {
    refusedHandover.delete(seat)
    throw new Error(refusal)
  }
}

/** Called by each temporary tab, including one-shot launches. A late callback owns only its original tab. */
export function reviewerPty(tabId: string) {
  return observeReviewerPty(spawnNodePty, () => {
    const info = tabsState.tabs.find(tab => tab.id === tabId)?.tempReviewer
    if (!info) throw new Error('This reviewer tab has closed.')
    const key = info.groupId + ':' + info.seatId
    if (launches.has(key)) throw new Error('The previous reviewer has not confirmed exit. Wait for it to stop, then Retry.')
    const launch = { ...tabOwner(info), tabId }
    launches.set(key, launch)
    return () => {
      if (launches.get(key) !== launch) return
      launches.delete(key)
      const endedAt = Date.now()
      setTabsState({ ...tabsState, tabs: tabsState.tabs.map(tab => tab.id === tabId && tab.tempReviewer === info
        ? { ...tab, tempReviewer: { ...info, endedAt } } : tab) })
      // Let the PTY finish delivering this event first. Its normal listeners may already have been removed.
      queueMicrotask(() => { if (!shuttingDown()) broadcastState() })
    }
  })
}

/** A disconnected Linux worker can outlive its connection. Only a separately admitted launch may replace it. */
export function holdLinuxReviewer(group: MeetingReviewerGroup | TempReviewerGroup, seat: Seat) {
  assertReviewerStopped(seat)
  const key = keyOf(seat)
  const generation = seat.generation
  const label = 'meetingId' in group ? owner(group.id, seat.id, seat.cli, group.meetingId, null, group.chat)
    : owner(group.id, seat.id, seat.cli, undefined, group.prNumber)
  const launch = { ...label, tabId: null }
  launches.set(key, launch)
  return (confirmed: boolean) => {
    if (launches.get(key) !== launch) return
    if (!confirmed) {
      // Retry or a round change can already be waiting to inherit this slot. Reserve another one
      // synchronously or fail that handover. Leave unrelated, previously admitted starts alone.
      const waiting = 'meetingId' in group ? group.seats.get(seat.id) : group.requiredSeats.get(seat.id)
      if (waiting?.lifecycle === 'starting') {
        const error = hiddenSlotError(hiddenReviewerSlotsInUse(), desktopConfig.hiddenReviewerSlots, 1)
        if (error) refusedHandover.set(waiting, {
          generation: waiting.generation, round: 'meetingId' in group ? undefined : group.round,
          message: 'Linux reviewer cleanup is unconfirmed. ' + error,
        })
      }
      unconfirmed.set(generation, {
        ...label, reviewer: label.reviewer + ' · ' + generation.slice(0, 8), held: true, state: 'Disconnected',
        reason: 'Linux cleanup unconfirmed. Retry needs another slot. Verify the session ended in Linux before restarting Desktop.',
      })
      history.transfer(key, generation)
    }
    launches.delete(key)
    if (!shuttingDown()) broadcastState()
  }
}

/** Even an error reply to reviewer-close follows the pending turn. A local rejection or a dropped link does not. */
export async function closeLinuxReviewer(client: WslClient, sent: boolean, release: ((confirmed: boolean) => void) | undefined,
  warn: () => void): Promise<void> {
  let confirmed = !sent
  try {
    if (sent) await client.call({ op: 'reviewer-close' })
    confirmed = true
  } catch (error) {
    confirmed = error instanceof WslReviewerCleanupError
    warn()
  } finally {
    client.close()
    release?.(confirmed)
  }
}

function seatSlot(label: Owner, seat: Seat, held: boolean, retained: boolean, quiet: boolean): ReviewerSlot {
  const state = seat.lifecycle
  const failed = state === 'failed' || state === 'left' || state === 'timed-out' || state === 'incomplete'
  if (!held && retained) return { ...label, held, state: 'Retained for inspection',
    reason: (failed ? 'Failed or left. ' : state === 'running' ? 'Review verification pending. ' : '') + 'Session ended. Peek remains available.' }
  if (state === 'stopped') return held
    ? { ...label, held, state: 'Stopping', reason: 'Waiting for confirmed session exit.' }
    : { ...label, held, state: 'Stopped', reason: 'Stopped without a verdict. Retry needs a free slot.' }
  if (failed) return { ...label, held, state: state === 'left' ? 'Disconnected' : 'Failed',
    reason: held ? 'Session may still be running. Retry, Dismiss or stop the run.' : 'No live session. Retry needs a free slot.' }
  if (!held || state === 'approved' || state === 'findings') return { ...label, held, state: 'Completed',
    reason: held ? 'Review posted. The session still needs to exit.' : 'No live session.' }
  if (state === 'starting') return { ...label, held, state: 'Launching', reason: 'Reserved while starting or replacing the reviewer.' }
  if (quiet) return { ...label, held, state: 'Quiet', reason: 'No recent contact. The session may still be running.' }
  return { ...label, held, state: 'Active', reason: 'Reviewer session in use.' }
}

/** One source of truth for Settings, capacity checks, Retry and new PR rounds. */
function reviewerSlots(now: number, details = false) {
  const slots = new Map(unconfirmed)
  const stopping = (key: string, label: Owner, reason: string) => {
    slots.set(key, { ...label, held: true, state: 'Stopping', reason })
  }
  for (const [key, launch] of launches) {
    stopping(key, { run: launch.run, reviewer: launch.reviewer }, launch.tabId === null
      ? 'Waiting for Linux reviewer cleanup.' : 'Waiting for confirmed process exit.')
  }
  const retained = new Set<string>()
  for (const { tempReviewer: info } of tabsState.tabs) {
    if (!info) continue
    const key = info.groupId + ':' + info.seatId
    if (info.endedAt !== undefined) retained.add(key)
    else if (!slots.has(key)) stopping(key, tabOwner(info), 'Waiting for the session to start or stop.')
  }
  const contacts = new Map(details ? guestMailbox.views().map(guest => [guest.id, guest]) : [])
  function add(seat: Seat, label: Owner) {
    const key = keyOf(seat)
    const held = slots.has(key) || (seat.lifecycle === 'starting' && !handoverError(seat))
    const contact = 'guestSeatId' in seat && seat.guestSeatId ? contacts.get(seat.guestSeatId) : undefined
    if (unconfirmed.has(seat.generation) && !held) return
    slots.set(key, seatSlot(label, seat, held, retained.has(key), !!contact && guestStalled(contact, now, guestsReadyAt)))
  }
  for (const group of tempReviewers.list()) {
    if (group.stage === 'ended') continue
    for (const seat of group.requiredSeats.values()) add(seat, owner(group.id, seat.id, seat.cli, undefined, group.prNumber))
  }
  for (const group of meetingReviewers.list()) {
    if (group.stage === 'ended') continue
    for (const seat of group.seats.values()) add(seat, owner(group.id, seat.id, seat.cli, group.meetingId, null, group.chat))
  }
  for (const { id, phase, slots: count } of tieredReviews.reservations()) {
    for (let index = 1; index <= count; index++) {
      slots.set('tiered:' + id + ':' + index, { run: 'Tiered PR · ' + id.slice(0, 8), reviewer: 'Slot ' + index,
        held: true, state: phase === 'preparing' ? 'Launching' : 'Active', reason: 'Reserved for concurrent review across waves.' })
    }
  }
  for (const id of linuxReviews?.slots() ?? []) {
    const ref = /^([\w.-]+\/[\w.-]+)\/(\d+)$/.exec(id)
    slots.set('linux:' + id, { run: ref ? 'Linux PR ' + ref[1] + ' #' + ref[2] : 'Linux PR', reviewer: 'Sequential reviewers',
      held: true, state: 'Active', reason: 'Reserved through Linux job cleanup.' })
  }
  return slots
}

export function reviewerSeatReserved(seat: Seat): boolean {
  return reviewerSlots(Date.now()).get(keyOf(seat))?.held === true
}

export function hiddenReviewerSlotsInUse(): number {
  let count = 0
  for (const slot of reviewerSlots(Date.now()).values()) if (slot.held) count++
  return count
}

export function reviewerUsage() {
  const now = Date.now()
  return history.observe(reviewerSlots(now, true), now)
}
