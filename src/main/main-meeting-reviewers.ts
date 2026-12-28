/**
 * Hidden reviewer seats of a review meeting: launch, join, retry, release and teardown.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import {
  removeReviewerAreaDetailed,
  type ReviewerArea,
  type ReviewerAreaRemovalResult,
} from './pr-review-launch.js'
import {
  driveLinuxReviewer,
  type LinuxReview,
  localReviewNeedsTools,
} from './wsl-local-review.js'
import type { LinuxMeeting } from './wsl-local-review.js'
import { rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { isSameFolder } from './file-view.js'
import type { PtySession } from './pty-session.js'
import { killProcessTree } from './process-tree.js'
import {
  meetingCopilotPrimer,
  MeetingReviewerError,
  type MeetingReviewerGroup,
  type MeetingReviewerSeat,
  meetingSeatStallReason,
} from './meeting-reviewers.js'
import {
  MeetingError,
  type MeetingView,
} from './meeting.js'
import {
  type GuestSeat,
  guestSeatFolder,
} from './meeting-guests.js'
import type { MeetingResponse } from './meeting-session.js'
import type { DesktopSessionTab } from './types.js'
import {
  hiddenSlotError,
  meetingPlaceError,
  reviewerListError,
} from './reviewer-capacity.js'
import type {
  TempReviewerGroup,
  TempReviewerSeat,
} from './pr-temp-reviewers.js'
import type {
  DesktopState,
  WorkspaceProfile,
} from './types.js'
import {
  broadcastState,
  deliveryTiming,
  desktopConfig,
  guestDeps,
  guestMailbox,
  guestMcp,
  linuxReviews,
  meetingGitRunner,
  meetingHub,
  meetingOutbox,
  meetingReviewers,
  tabsState,
  tempReviewers,
  tieredReviews,
  writeAppLog,
  wsl,
} from './main.js'
import {
  operationNotice,
  reviewReservations,
} from './main-workflow-stores.js'
import { launchMeetingReviewerSeatNow } from './main-reviewer-seats.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import { snapshot } from './main-session-windows.js'
import {
  sameSessionRecipient,
  sendSessionTask,
} from './main-desktop-sends.js'
import { closeSessionTab } from './main-session-close.js'
import { meetingTabTags } from './main-other-cli.js'
import {
  lostMeetingDeliveries,
  meetingBlockReason,
  meetingParty,
  meetingPromptSettled,
  meetingReader,
  meetingReaders,
} from './main-meeting-delivery.js'
import {
  guestRoot,
  linuxPulls,
  meetingCapacityError,
  type MeetingRoster,
  meetingRoster,
  reviewSettings,
  wslInvitations,
  type WslReviewerApproval,
  type WslReviewPin,
} from './main-wsl-meetings.js'
import { forgetMeetingSession } from './main-meeting-commands.js'
import { resolveMcpWorkspaceAndTab } from './main-pr-reviewers.js'

export function pullSeatReserved(group: TempReviewerGroup, seat: TempReviewerSeat): boolean {
  return seat.tabId !== null || seat.lifecycle === 'starting' || (linuxPulls.has(group) && seat.lifecycle === 'running')
}

/** Count every tab, including failed seats kept for Peek. During a replacement the old tab
 * can still be closing after its seat switched to starting. They hold one reservation. */
export function hiddenReviewerSlotsInUse(): number {
  const occupied = new Set<string>()
  let used = tieredReviews.slots() + (linuxReviews?.slots().length ?? 0)
  for (const { tempReviewer } of tabsState.tabs) {
    if (!tempReviewer) continue
    used++
    occupied.add(`${tempReviewer.groupId}:${tempReviewer.seatId}`)
  }
  for (const group of tempReviewers.list()) {
    if (group.stage === 'ended') continue
    for (const seat of group.requiredSeats.values()) {
      if (pullSeatReserved(group, seat) && !occupied.has(`${group.id}:${seat.id}`)) used++
    }
  }
  for (const group of meetingReviewers.list()) {
    if (group.stage === 'ended') continue
    for (const seat of group.seats.values()) {
      if ((seat.lifecycle === 'starting' || seat.lifecycle === 'joined') && !occupied.has(`${group.id}:${seat.id}`)) used++
    }
  }
  return used
}

export function reviewerCapacityError(requested: number, listSize?: number, onSlotWait?: () => void): string | null {
  const slots = hiddenSlotError(hiddenReviewerSlotsInUse(), desktopConfig.hiddenReviewerSlots, requested)
  if (slots) onSlotWait?.()
  return slots ?? (listSize === undefined ? null : reviewerListError(listSize, desktopConfig))
}

export function meetingPlaceProblem(meetingId: string, view?: MeetingView): string | null {
  return meetingPlaceError(meetingReviewerPlacesUsed(meetingId, view), desktopConfig.meetingParticipantLimit)
}

/** How long a started reviewer has to take its seat in the meeting before its seat counts as failed. */
const DEFAULT_MEETING_SEAT_JOIN_MS = 4 * 60_000
export function meetingSeatJoinMs(): number {
  const raw = Number(process.env.COPILOT_DESKTOP_MEETING_SEAT_JOIN_MS)
  return Number.isFinite(raw) && raw >= 1_000 && raw <= 60 * 60_000 ? raw : DEFAULT_MEETING_SEAT_JOIN_MS
}
/** One per launch of a seat, by its generation. */
export const meetingSeatJoinTimers = new Map<string, NodeJS.Timeout>()
function clearMeetingSeatJoinTimer(seat: MeetingReviewerSeat): void {
  const timer = meetingSeatJoinTimers.get(seat.generation)
  if (timer) { clearTimeout(timer); meetingSeatJoinTimers.delete(seat.generation) }
}

/**
 * Round 1 opens once no planned seat is still coming up: each has joined, failed, left or been let go. With nobody in,
 * the meeting simply keeps waiting, as a meeting without hidden reviewers does, and the host is told why.
 */
export function settleMeetingReviewerGate(group: MeetingReviewerGroup): void {
  if (group.stage !== 'starting' || !meetingReviewers.settled(group)) return
  group.stage = 'active'
  if (meetingReviewers.joinedCount(group) === 0) {
    group.notice = group.linuxReview ? 'No Linux reviewer joined. Check the seat errors and Retry. Sign-off requires all configured reviewers.' : group.chat
      ? 'No background session joined the chat. Retry a session or stop the chat.'
      : `No hidden reviewer joined meeting ${group.meetingId}. Retry a seat here, or have an agent join with "join meeting ${group.meetingId}".`
  }
  meetingHub.release(group.meetingId)
  broadcastState()
}

/**
 * A managed seat's meeting seat is gone by a road other than its session ending: its agent left, the person removed it
 * in the meeting strip, or the meeting took it out for its silence. The run says so, and the seat can be started again.
 * Its session may well be running still; the tab stays for the person to look at.
 */
export function onMeetingReviewerSeatGone(guestSeatId: string, why: string): void {
  const found = meetingReviewers.seatByGuest(guestSeatId)
  if (!found || found.group.stage === 'ended') return
  const { group, seat } = found
  if (!meetingReviewers.seatExited(seat, seat.generation, why)) return
  void releaseMeetingReviewerSeat(seat, why, { keepTab: true }).then(() => {
    settleMeetingReviewerGate(group)
    broadcastState()
  })
}

/** A managed seat's agent took its seat in the meeting. */
export function onMeetingReviewerJoined(guestSeatId: string): void {
  const found = meetingReviewers.seatByGuest(guestSeatId)
  if (!found || !meetingReviewers.seatJoined(guestSeatId)) return
  clearMeetingSeatJoinTimer(found.seat)
  settleMeetingReviewerGate(found.group)
  broadcastState()
}

const meetingSeatLaunchesInFlight = new Map<string, { settled: Promise<void>; controller: AbortController }>()
const meetingSeatAreaWork = new Map<string, Promise<unknown>>()
const meetingSeatTabCloses = new Map<string, Promise<void>>()

function meetingSeatAreaKey(seat: Pick<MeetingReviewerSeat, 'groupId' | 'id'>): string {
  return `${seat.groupId}:${seat.id}`
}

export function withMeetingSeatArea<T>(seat: Pick<MeetingReviewerSeat, 'groupId' | 'id'>, work: () => Promise<T>): Promise<T> {
  const key = meetingSeatAreaKey(seat)
  const previous = meetingSeatAreaWork.get(key) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(work)
  const tail = next.catch(() => {})
  meetingSeatAreaWork.set(key, tail)
  void tail.then(() => { if (meetingSeatAreaWork.get(key) === tail) meetingSeatAreaWork.delete(key) })
  return next
}

function abortMeetingSeatLaunch(seat: Pick<MeetingReviewerSeat, 'generation'>): Promise<void> | null {
  const inFlight = meetingSeatLaunchesInFlight.get(seat.generation)
  if (!inFlight) return null
  inFlight.controller.abort()
  return inFlight.settled
}

function closeMeetingReviewerSeatTabOnly(seat: MeetingReviewerSeat): Promise<void> {
  const key = meetingSeatAreaKey(seat)
  const tabId = seat.tabId
  seat.tabId = null
  const previous = meetingSeatTabCloses.get(key) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(async () => {
    if (!tabId) return
    const managed = managedTabs.get(tabId)
    // A session that has not spawned yet has no process to kill, and closing its tab waits behind its start. Stopping it
    // here aborts that start, so its CLI is not launched for a seat that is already over.
    const stopping = managed?.session.stop().catch(() => {})
    const pid = managed?.session.processId ?? tabsState.tabs.find((tab) => tab.id === tabId)?.processId ?? null
    if (process.platform === 'win32') await stopping
    else if (pid && pid > 1) await killProcessTree(pid).catch(() => {})
    if (tabsState.tabs.some((tab) => tab.id === tabId)) await closeSessionTab(tabId).catch(() => {})
  })
  meetingSeatTabCloses.set(key, next)
  void next.finally(() => {
    if (meetingSeatTabCloses.get(key) === next) meetingSeatTabCloses.delete(key)
  })
  return next
}

/**
 * Take back what one launch of a seat holds: its meeting seat, its tab and its folder. Each part is taken once, so this
 * may be called again for the same launch (an exit, then the close of the meeting). Tab closure always runs outside the
 * per-seat area queue so `closeSessionTab` -> `releaseMeetingReviewerSeat` maintains a strict one-way lock order.
 */
export async function releaseMeetingReviewerSeat(
  seat: MeetingReviewerSeat,
  why: string,
  options: { keepTab?: boolean; fromLaunchCatch?: boolean; fromCloseTab?: boolean } = {},
): Promise<void> {
  clearMeetingSeatJoinTimer(seat)
  stopMeetingCopilotWatch(seat.generation)
  const pendingLaunch = abortMeetingSeatLaunch(seat)
  const linux = seat.stopLinux?.()
  const guestSeatId = seat.guestSeatId
  seat.guestSeatId = null
  // A Copilot seat is in the meeting as its tab. It leaves here, before anything is awaited, whether its tab stays for
  // the person to look at or is closed next: a round or a vote opened during that close must not count it.
  if (!guestSeatId && seat.cli === 'copilot' && seat.tabId) forgetMeetingSession(seat.tabId)
  if (guestSeatId) {
    guestMailbox.close(guestSeatId, why)
    // The hub counts a voter who leaves mid-vote as one who did not agree.
    meetingHub.leave(guestSeatId)
    void rm(guestSeatFolder(guestRoot(), guestSeatId), { recursive: true, force: true }).catch(() => {})
  }
  await linux
  if (options.keepTab) return
  if (!options.fromCloseTab) {
    await closeMeetingReviewerSeatTabOnly(seat)
    if (pendingLaunch && !options.fromLaunchCatch) {
      await pendingLaunch
      await closeMeetingReviewerSeatTabOnly(seat)
    }
  } else if (pendingLaunch && !options.fromLaunchCatch) {
    await pendingLaunch
  }
  await withMeetingSeatArea(seat, async () => {
    const area = seat.area
    seat.area = null
    if (!area) return
    const store = reviewReservations()
    const runner = await meetingGitRunner().catch(() => null)
    const removal = await removeReviewerAreaDetailed(area, runner).catch((error): ReviewerAreaRemovalResult => ({ outcome: 'kept', reason: 'git-failed', detail: error instanceof Error ? error.message : String(error) }))
    if (removal.outcome === 'removed') {
      if (seat.launchId) await store?.release(seat.launchId).catch(() => {})
    } else {
      if (seat.launchId) await store?.keep(seat.launchId, removal.reason === 'detached' ? removal.detachedAt : undefined).catch(() => {})
      seat.keptCheckoutPath = area.checkout
    }
  })
}

/**
 * Take every one of these seats out of the meeting now, in this turn of the event loop: their sessions are told to stop,
 * their meeting seats are closed and they leave the hub, all before anything is awaited. A run that is stopped while its first round is held releases that
 * round right after; without this the seats still waiting for their teardown would be sent the post the person just
 * stopped them from getting.
 */
function revokeMeetingReviewerSeats(seats: readonly MeetingReviewerSeat[], why: string): void {
  for (const seat of seats) {
    clearMeetingSeatJoinTimer(seat)
    stopMeetingCopilotWatch(seat.generation)
    abortMeetingSeatLaunch(seat)
    void seat.stopLinux?.()
    // Every session is told to stop now, also one that has not spawned yet: the teardown below takes the seats one
    // after another, and a CLI must not start for a seat that is waiting its turn to be torn down.
    if (seat.tabId) void managedTabs.get(seat.tabId)?.session.stop().catch(() => {})
    const guestSeatId = seat.guestSeatId
    seat.guestSeatId = null
    // A Copilot seat is in the meeting as its tab.
    if (!guestSeatId && seat.cli === 'copilot' && seat.tabId) forgetMeetingSession(seat.tabId)
    if (!guestSeatId) continue
    guestMailbox.close(guestSeatId, why)
    meetingHub.leave(guestSeatId)
    void rm(guestSeatFolder(guestRoot(), guestSeatId), { recursive: true, force: true }).catch(() => {})
  }
}

async function teardownMeetingReviewerSeats(seats: readonly MeetingReviewerSeat[], why: string): Promise<void> {
  // One after another: each removes a worktree of the same repository.
  for (const seat of seats) await releaseMeetingReviewerSeat(seat, why).catch((error) => writeAppLog(`Could not close a meeting reviewer seat: ${String(error)}`).catch(() => {}))
  broadcastState()
}

/** Every run whose meeting is no longer open is over. Called on each change of the hub; ending a run twice does nothing. */
export function reapMeetingReviewers(): void {
  for (const group of meetingReviewers.list()) {
    if (group.stage === 'ended' || meetingHub.isOpen(group.meetingId)) continue
    deliveryTiming?.mark(group.hostTabId, 'plan-settled')
    const seats = meetingReviewers.end(group.id, 'closed')
    revokeMeetingReviewerSeats(seats, 'The meeting is closed.')
    void teardownMeetingReviewerSeats(seats, 'The meeting is closed.')
      .then(() => deliveryTiming?.mark(group.hostTabId, 'plan-release'))
  }
}

/** The hidden Copilot seat that is in a meeting as this tab, if it is one. */
export function meetingCopilotSeatOf(tabId: string): { group: MeetingReviewerGroup; seat: MeetingReviewerSeat } | null {
  const found = meetingReviewers.seatByTabId(tabId)
  return found && found.group.stage !== 'ended' && found.seat.cli === 'copilot' && found.seat.lifecycle === 'joined' ? found : null
}

/** The meeting took a hidden Copilot seat out after two rounds without a reply (a turn that never ended, for one). */
export function onMeetingCopilotSeatSilent(tabId: string): void {
  const found = meetingCopilotSeatOf(tabId)
  if (!found) return
  const { group, seat } = found
  if (!meetingReviewers.seatExited(seat, seat.generation, `The meeting took it out after two rounds without a reply${meetingBlockReason(tabId) ? `: ${meetingBlockReason(tabId)}` : '.'} Look at its tab with Peek, then Retry or Dismiss.`)) return
  void releaseMeetingReviewerSeat(seat, 'This reviewer did not reply for two rounds.', { keepTab: true }).then(() => {
    settleMeetingReviewerGate(group)
    broadcastState()
  })
}

/**
 * A hidden Copilot seat's tab changed to another conversation (someone chose one in Peek). The seat is the conversation
 * the desktop started for it and no other: one still starting fails, and one in the meeting has left it.
 */
export function onMeetingCopilotSeatSwitched(tabId: string): void {
  const found = meetingReviewers.seatByTabId(tabId)
  if (!found || found.group.stage === 'ended' || found.seat.cli !== 'copilot') return
  const { group, seat } = found
  const changed = seat.lifecycle === 'starting'
    ? meetingReviewers.failSeat(seat, seat.generation, 'Its tab changed to another conversation before it joined. Retry starts a new session, or Dismiss.')
    : seat.lifecycle === 'joined' && meetingReviewers.seatExited(seat, seat.generation, 'Its tab changed to another conversation, so it left the meeting. Retry starts a new session, or Dismiss.')
  if (!changed) return
  meetingReaders.get(tabId)?.cancelExpectedDesktopPrompt()
  void releaseMeetingReviewerSeat(seat, 'This reviewer\'s tab changed to another conversation.', { keepTab: true }).then(() => {
    settleMeetingReviewerGate(group)
    broadcastState()
  })
}

/** A hidden reviewer's process ended. Its seat leaves the meeting; its tab stays for the person to look at until the run ends. */
export function onMeetingReviewerExit(tabId: string, status: 'completed' | 'crashed'): void {
  const found = meetingReviewers.seatByTabId(tabId)
  if (!found || found.group.stage === 'ended') return
  const { group, seat } = found
  const wasJoined = seat.lifecycle === 'joined'
  if (!meetingReviewers.seatExited(seat, seat.generation, wasJoined
    ? `Its session ${status === 'crashed' ? 'crashed' : 'ended'} before the meeting closed.`
    : `Its session ${status === 'crashed' ? 'crashed' : 'ended'} before it joined the meeting.`)) return
  void releaseMeetingReviewerSeat(seat, 'This reviewer\'s session ended.', { keepTab: true }).then(() => {
    settleMeetingReviewerGate(group)
    broadcastState()
  })
}

/** The commit a meeting's reviewers are pinned to: the project's HEAD, or null where there is none to check out. */
export async function meetingReviewCommit(folder: string): Promise<{ project: string; commit: string | null }> {
  const runner = await meetingGitRunner().catch(() => null)
  if (!runner) return { project: resolve(folder), commit: null }
  const read = async (args: string[]): Promise<string | null> => {
    const result = await runner.run({ cwd: folder, args, kind: 'read', disableHooks: true, timeoutMs: 30_000, maxStdoutBytes: 64_000 }).catch(() => null)
    const text = result && result.exitCode === 0 ? result.stdout.toString('utf8').trim() : ''
    return text || null
  }
  const top = await read(['rev-parse', '--show-toplevel'])
  if (!top) return { project: resolve(folder), commit: null }
  const head = await read(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
  return { project: resolve(top), commit: head && /^[a-f0-9]{40,64}$/.test(head) ? head : null }
}

/** A Copilot host's own tab: its workspace and the folder its session works in. */
export function resolveMeetingHostTab(tabId: string): { ok: true; profile: WorkspaceProfile; hostTab: DesktopSessionTab | null; checkoutFolder: string } | { ok: false; message: string } {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId && !candidate.wslDistro && !candidate.remote && !candidate.sideChat && !candidate.tempReviewer && !candidate.reviewer)
  const profile = tab ? desktopConfig.profiles.find((candidate) => candidate.id === tab.workspaceProfileId && !candidate.general) : undefined
  if (!tab || !profile || profile.wsl) return { ok: false, message: 'This tab is not in a project workspace.' }
  return { ok: true, profile, hostTab: tab, checkoutFolder: managedTabs.get(tab.id)?.session.sessionCwd ?? tab.worktree?.path ?? tab.launchWorktreePath ?? profile.path }
}

export async function meetingPreflight(profile: WorkspaceProfile, local: boolean, hostTabId?: string): Promise<string | null> {
  try {
    const { reviewers } = await meetingRoster(profile)
    return meetingCapacityError(reviewers.length, 0, hostTabId)
      ?? (local && localReviewNeedsTools(reviewers) && !guestMcp.url() ? 'Desktop meeting tools are unavailable.' : null)
  } catch (error) { return error instanceof Error ? error.message : 'Could not resolve reviewers.' }
}

// Only a tagged Desktop tab or an OS-identified Antigravity process can speak for a host.
// A folder supplied by a local MCP client cannot identify that process.
export function boundReviewHost(tag: string | null) {
  const id = tag && meetingTabTags.get(tag)
  if (!id) return null
  const resolved = resolveMeetingHostTab(id)
  const session = managedTabs.get(id)?.session
  if (!resolved.ok || !session || session.status !== 'running') return null
  const { profile, checkoutFolder: folder } = resolved
  const conversation = resolved.hostTab?.lastSessionId
  const current = () => {
    const live = resolveMeetingHostTab(id)
    return !!tag && meetingTabTags.get(tag) === id && managedTabs.get(id)?.session === session && session.status === 'running'
      && live.ok && live.profile.id === profile.id && live.checkoutFolder === folder
      && (!conversation || live.hostTab?.lastSessionId === conversation)
  }
  return { id, profile, folder, current }
}

export async function prepareMcpReview(tag: string | null, folder: string | null, local: boolean) {
  const host = boundReviewHost(tag)
  if (!tag || !host) return 'Start reviewers from a running Desktop project tab.'
  if (folder && !await isSameFolder(host.folder, folder)) return 'Use the checkout of the current Desktop tab.'
  const settings = reviewSettings(host.profile)
  const problem = await meetingPreflight(host.profile, local, local ? undefined : host.id)
  if (problem) return problem
  const current = (seat: GuestSeat) => {
    if (!host.current()) return false
    if (!seat.meetingId) {
      const profile = desktopConfig.profiles.find(p => p.id === host.profile.id)
      return !!profile && reviewSettings(profile) === settings
    }
    const group = meetingReviewers.forMeeting(seat.meetingId)
    return group?.hostTabId === host.id && group.stage !== 'ended' && group.seats.size > 0
  }
  return host.current() ? { tag, current } : 'The review host changed.'
}

/** Includes places reserved for hidden reviewers before their invitations exist. */
export function meetingReviewerPlacesUsed(meetingId: string, view = meetingHub.views().find(meeting => meeting.id === meetingId)): number {
  // The hub can publish a participant synchronously, just before the mailbox marks its seat joined.
  const places = new Set(view?.participants.map(party => party.tabId))
  for (const seat of guestMailbox.seatsOf(meetingId)) if (seat.kind === 'reviewer' && !seat.joined) places.add(seat.id)
  const group = meetingReviewers.forMeeting(meetingId)
  for (const seat of group?.seats.values() ?? []) {
    if (seat.lifecycle === 'starting' && !seat.guestSeatId) places.add(seat.tabId ?? seat.generation)
  }
  const linux = [...(wslInvitations.get(meetingId)?.values() ?? [])].filter(invitation => invitation.pending).length
  return places.size + linux
}

/**
 * Hold the first round before resolving the reviewer entries so nobody sees it alone while Desktop starts the group.
 * The host gets the result while reviewers launch.
 */
export async function startMeetingReviewers(options: { meetingId: string; desktopTag: string | null; folder: string | null; hostTabId?: string
  /** A Copilot tab's verified local review: the checkout the person approved, and a failure worded as a coverage gap. */
  checkout?: string; localReview?: boolean
  wsl?: { profile: WorkspaceProfile; hostTab: DesktopSessionTab; pin: WslReviewPin; approval: WslReviewerApproval }
}): Promise<string> {
  const { meetingId } = options
  const chat = meetingHub.isChat(meetingId)
  if (meetingHub.isCoWork(meetingId)) return 'Invite co-work attendees manually.'
  if (!meetingHub.hold(meetingId)) return 'Hidden reviewers were not started: the meeting already has reviewers.'
  const refuse = (reason: string): string => {
    if (chat) {
      meetingHub.closeChat(meetingId, reason)
      return reason
    }
    meetingHub.release(meetingId)
    if (options.wsl?.pin.local) operationNotice('Private Linux review could not start: ' + reason)
    if (options.wsl?.pin.local || options.localReview) return `Local review coverage gap: ${reason} End this meeting without sign-off.`
    return `Hidden reviewers were not started: ${reason} Add reviewers by telling an agent "join meeting ${meetingId}".`
  }
  const resolved = options.wsl ? { ok: true as const, profile: options.wsl.profile, hostTab: options.wsl.hostTab, checkoutFolder: options.wsl.pin.project }
    : options.hostTabId !== undefined
    ? resolveMeetingHostTab(options.hostTabId)
    : await resolveMcpWorkspaceAndTab(options.desktopTag, options.folder ?? undefined).catch((error) => ({ ok: false as const, message: String(error) }))
  if (!resolved.ok) return refuse(`${resolved.message.replace(/ when calling pr_reviewers_start\.?$/, '.').replace(/, then call pr_reviewers_start\.?$/, '.')}`)
  if (!meetingHub.isOpen(meetingId)) { meetingHub.release(meetingId); return 'The meeting closed before its reviewers could start.' }
  const { profile } = resolved
  let roster: MeetingRoster
  try {
    roster = options.wsl?.approval.roster ?? await meetingRoster(profile)
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error))
  }
  const { reviewers, allowAll } = roster
  if (!meetingHub.isOpen(meetingId)) { meetingHub.release(meetingId); return 'The meeting closed before its reviewers could start.' }
  const limit = meetingCapacityError(reviewers.length, meetingReviewerPlacesUsed(meetingId), resolved.hostTab?.id)
  if (limit) return refuse(limit)
  let group: MeetingReviewerGroup
  try {
    group = meetingReviewers.create({ meetingId, hostTabId: resolved.hostTab?.id ?? null, profileId: profile.id, projectPath: options.checkout ?? resolved.checkoutFolder, reviewers, allowAll, chat })
  } catch (error) {
    if (error instanceof MeetingReviewerError) return refuse(error.message)
    meetingHub.release(meetingId)
    throw error
  }
  if (!chat && !options.localReview) deliveryTiming?.mark(group.hostTabId, 'plan-start')
  broadcastState()
  void runMeetingReviewers(group, profile, options.wsl?.pin).catch((error) => {
    const reason = error instanceof Error ? error.message : String(error)
    if (chat) { meetingHub.closeChat(meetingId, `Background sessions could not start. ${reason}`); return }
    const seats = meetingReviewers.end(group.id, 'stopped', `Hidden reviewers could not be started: ${reason}`)
    revokeMeetingReviewerSeats(seats, 'This reviewer was not started.')
    meetingHub.release(meetingId)
    void teardownMeetingReviewerSeats(seats, 'This reviewer was not started.')
  })
  return `Hidden reviewer sessions for meeting ${meetingId}: ${reviewers.map((reviewer) => reviewer.label).join(', ')}. Round 1 opens when each has joined or failed, so your first replies take a few minutes; ${options.hostTabId !== undefined ? 'the helper\'s status command' : 'meeting_status'} shows the seats.`
}

async function runMeetingReviewers(group: MeetingReviewerGroup, profile: WorkspaceProfile, wslPin?: WslReviewPin): Promise<void> {
  const over = (): boolean => shuttingDown() || group.stage === 'ended' || !meetingHub.isOpen(group.meetingId)
  const pinned = wslPin ?? await meetingReviewCommit(group.projectPath)
  if (over()) return
  group.projectPath = pinned.project
  group.commit = pinned.commit
  if (wslPin?.meeting) group.linuxMeeting = wslPin.meeting
  if (wslPin?.local) group.linuxReview = wslPin.local
  if (wslPin?.review) group.wslReviewCurrent = wslPin.review.current
  group.stage = 'starting'
  broadcastState()
  for (const seat of [...group.seats.values()]) {
    if (over()) return
    if (group.seats.get(seat.id) !== seat || seat.lifecycle !== 'starting') continue
    const generation = seat.generation
    try {
      await launchMeetingReviewerSeat(group, seat, profile)
    } catch (error) {
      if (meetingReviewers.failSeat(seat, generation, error instanceof Error ? error.message : String(error))) {
        await releaseMeetingReviewerSeat(seat, 'This reviewer could not be started.')
      }
    }
    broadcastState()
  }
  settleMeetingReviewerGate(group)
}

async function launchMeetingReviewerSeat(group: MeetingReviewerGroup, seat: MeetingReviewerSeat, profile: WorkspaceProfile): Promise<void> {
  const controller = new AbortController()
  const generation = seat.generation
  const run = launchMeetingReviewerSeatNow(group, seat, profile, controller.signal)
  const entry = { settled: run.then(() => {}, () => {}), controller }
  meetingSeatLaunchesInFlight.set(generation, entry)
  try {
    await run
  } finally {
    if (meetingSeatLaunchesInFlight.get(generation) === entry) meetingSeatLaunchesInFlight.delete(generation)
  }
}

export async function launchLinuxReviewer(group: MeetingReviewerGroup, seat: MeetingReviewerSeat, profile: WorkspaceProfile,
  review: LinuxReview | LinuxMeeting, cancelled: () => boolean) {
  const local = 'code' in review ? undefined : review.attached(guestMailbox)
  const validate = () => 'code' in review ? review.validate() : review.validate(local!)
  const hostHead = await validate()
  if (!profile.wsl || cancelled()) throw new Error('The WSL review was cancelled.')
  const controller = new AbortController()
  const { signal } = controller
  const generation = seat.generation
  const current = () => !signal.aborted && group.stage !== 'ended' && group.seats.get(seat.id) === seat
    && seat.generation === generation && meetingHub.isOpen(group.meetingId)
  const failed = (error: unknown) => {
    if (!current()) return
    const reason = error instanceof Error ? error.message : 'Linux reviewer disconnected. Retry the seat.'
    if (!meetingReviewers.seatExited(seat, generation, reason)) return
    void releaseMeetingReviewerSeat(seat, reason).then(() => { settleMeetingReviewerGate(group); broadcastState() })
  }
  // Before open resolves, its rejection owns the startup diagnostic. The connection
  // may have failed before any request was sent to Linux.
  let sent = false, opened = false
  const client = wsl.reviewer({ ...profile.wsl, root: group.projectPath }, () => {
    if (opened) failed(new Error('Linux reviewer disconnected. Retry the seat.'))
  })
  let checkout = '/tmp/copilot-local-review-*'
  const close = async () => {
    controller.abort()
    try { if (sent) await client.call({ op: 'reviewer-close' }) }
    catch {
      const message = 'Could not confirm Linux reviewer cleanup in ' + profile.wsl!.name + '. Inspect ' + checkout + '.'
      group.notice = message
      operationNotice(message)
      void writeAppLog(message).catch(() => {})
    } finally { client.close() }
  }
  let stopping: Promise<void> | undefined
  seat.stopLinux = () => stopping ??= close()
  const { model, reasoningEffort } = seat.cli === 'copilot' ? seat.launch : seat.config
  const reviewer = { id: seat.id, cli: seat.cli, ...(model ? { model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) }
  const path = await client.call('code' in review ? { op: 'reviewer-open', code: review.code, reviewer, ...(hostHead ? { hostHead } : {}) }
    : { op: 'reviewer-open', pin: review.pin, local: local!, reviewer }, () => {
    if (cancelled() || signal.aborted) throw new Error('Linux reviewer startup cancelled.')
    sent = true
  })
  opened = true
  if (typeof path !== 'string' || !/^\/tmp\/copilot-local-review-[a-zA-Z0-9]{6}$/.test(path)) throw new Error('Invalid Linux reviewer checkout.')
  checkout = path
  await validate()
  if (client.closed || cancelled() || (!('code' in review) && review.attached(guestMailbox).snapshot !== local!.snapshot)) throw new Error('Review changed during launch. Retry this seat.')
  const { seat: guest } = guestMailbox.invite(group.meetingId, seat.label, null, { managed: true, granted: !group.chat, wsl: true })
  seat.guestSeatId = guest.id
  seat.guestName = guest.name
  const error = guestDeps.join(guest, true)
  if (error) throw new Error(error)
  guestMailbox.joined(guest)
  void driveLinuxReviewer(guestMailbox, guestDeps, guest, review, signal, current,
    turn => client.call({ op: 'reviewer-turn', turn })).catch(failed)
}

/** How long a meeting message may wait to be typed into a hidden Copilot reviewer before its seat counts as lost. */
const DEFAULT_MEETING_SEAT_DELIVERY_MS = 3 * 60_000
function meetingSeatDeliveryMs(): number {
  const raw = Number(process.env.COPILOT_DESKTOP_MEETING_SEAT_DELIVERY_MS)
  return Number.isFinite(raw) && raw >= 1_000 && raw <= 60 * 60_000 ? raw : DEFAULT_MEETING_SEAT_DELIVERY_MS
}
/** One per joined Copilot seat, by its generation. */
const meetingCopilotWatches = new Map<string, NodeJS.Timeout>()
function stopMeetingCopilotWatch(generation: string): void {
  const timer = meetingCopilotWatches.get(generation)
  if (timer) { clearInterval(timer); meetingCopilotWatches.delete(generation) }
}

/**
 * A hidden Copilot reviewer gets its messages typed into its prompt, and nobody is looking at that tab. A message that
 * has not reached it for this long would hold its round: one that cannot be typed (a dialog, an approval, a session
 * that changed) holds it to its timeout, and one that was typed and never recorded holds it until the person settles
 * the handoff. So the seat leaves the meeting with the reason, for every delivery and not only the first. The tab stays
 * for Peek. This asks what the hub asks before it counts a reviewer as not asked.
 */
function watchMeetingCopilotDeliveries(group: MeetingReviewerGroup, seat: MeetingReviewerSeat, tabId: string): void {
  const generation = seat.generation
  const limit = meetingSeatDeliveryMs()
  let since: number | null = null
  stopMeetingCopilotWatch(generation)
  const timer = setInterval(() => {
    if (seat.generation !== generation || seat.lifecycle !== 'joined' || seat.tabId !== tabId || group.stage === 'ended') { stopMeetingCopilotWatch(generation); return }
    const why = meetingSeatStallReason({
      waiting: meetingOutbox.undelivered(tabId, group.meetingId),
      lost: lostMeetingDeliveries().some((item) => item.tabId === tabId && item.meetingId === group.meetingId),
      blockReason: meetingBlockReason(tabId),
    })
    if (why === null) { since = null; return }
    since ??= Date.now()
    if (Date.now() - since < limit) return
    stopMeetingCopilotWatch(generation)
    if (!meetingReviewers.seatExited(seat, generation, `A meeting message did not reach it for ${Math.max(1, Math.round(limit / 60_000))} minute(s): ${why} Look at its tab with Peek, then Retry or Dismiss.`)) return
    void releaseMeetingReviewerSeat(seat, 'A meeting message could not reach this reviewer.', { keepTab: true }).then(() => broadcastState())
  }, Math.min(5_000, Math.max(250, Math.floor(limit / 4))))
  timer.unref?.()
  meetingCopilotWatches.set(generation, timer)
}

export class MeetingTrustDeclined extends Error {}

/** The PTY checks the exact cwd, active choice and unchanged screen before sending input. */
export async function trustReviewerFolderOnce(session: PtySession, current: () => boolean): Promise<void> {
  if (!current()) return
  const prompt = await session.settledMeetingFolderTrust()
  if (!current() || !prompt) return
  if (prompt !== 'once' || !session.acceptMeetingFolderOnce()) {
    throw new MeetingTrustDeclined('Could not verify one-time Copilot trust for the reviewer checkout.')
  }
}

/** The first prompt, then the join, each as soon as the session can take it and both within the seat's join bound. */
export async function joinMeetingCopilotSeat(group: MeetingReviewerGroup, seat: MeetingReviewerSeat, tabId: string, session: PtySession, area: ReviewerArea, launchSessionId: string | null, cancelled: () => boolean): Promise<void> {
  const generation = seat.generation
  const joinMs = meetingSeatJoinMs()
  let deadline = Date.now() + joinMs
  const minutes = Math.max(1, Math.round(joinMs / 60_000))
  // The conversation the first prompt went to, and how many desktop prompts its reader had recorded before it.
  let primed: { sessionId: string; promptsBefore: number } | null = null
  // A removed seat already has a cleanup owner. Revocation alone leaves the gate waiting
  // for this join, so the launch failure handler must release its tab and settle the seat.
  const stopped = () => {
    if (!cancelled()) return false
    if (group.stage !== 'ended' && group.seats.get(seat.id) === seat && seat.generation === generation
      && seat.lifecycle === 'starting' && group.wslReviewCurrent?.() === false) {
      throw new MeetingTrustDeclined('The WSL host disconnected while Copilot was joining.')
    }
    return true
  }
  for (;;) {
    if (stopped()) return
    const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
    if (!tab || managedTabs.get(tabId)?.session !== session || tab.status === 'crashed' || tab.status === 'completed') return
    const reader = meetingReader(tabId)
    if (!primed) {
      // The conversation this launch was started with, when the CLI takes an id for it: no other one is primed. (A
      // change the tab has published already failed the seat; this is the one it has not published yet.)
      if (launchSessionId !== null && ((tab.lastSessionId !== null && tab.lastSessionId !== launchSessionId) || (session.lastSessionId !== null && session.lastSessionId !== launchSessionId))) {
        throw new Error('Its tab changed to another conversation before it joined. Retry starts a new session, or Dismiss.')
      }
      if (session.meetingFolderTrust) {
        const current = () => !cancelled() && seat.tabId === tabId && managedTabs.get(tabId)?.session === session && session.acceptsInput
          && (launchSessionId === null || session.lastSessionId === launchSessionId)
        await trustReviewerFolderOnce(session, current)
        continue
      }
      if (tab.lastSessionId && sameSessionRecipient(tabId, session, tab.lastSessionId) && meetingPromptSettled(tabId)) {
        const text = meetingCopilotPrimer({ meetingId: group.meetingId, checkout: area.checkout, commit: group.commit, chat: group.chat === true })
        const promptsBefore = reader.desktopPromptCount
        const sessionId = tab.lastSessionId
        // The ids the tab and the terminal hold are cached: a conversation chosen in the CLI a moment ago may not have
        // reached them. So the recipient is read afresh, as the meeting's own deliveries do, and that reading stops
        // holding with any input, output or binding change before the paste.
        const verified = await session.prepareMeetingDelivery(sessionId)
        if (stopped()) return
        const sameRecipient = (): boolean => managedTabs.get(tabId)?.session === session && tabsState.tabs.find((candidate) => candidate.id === tabId)?.lastSessionId === sessionId
        // The desktop's own turn: a prompt the person did not type authorizes nothing (starting a meeting, for one).
        reader.expectDesktopPrompt(text)
        const sent = sendSessionTask(tabId, text, false, {
          beforePaste: () => sameRecipient() && verified(),
          beforeEnter: () => sameRecipient() && session.sessionBindingReady && session.lastSessionId === sessionId && !cancelled(),
          aborted: () => { reader.cancelExpectedDesktopPrompt(); primed = null },
        })
        if (sent.result === 'sent') primed = { sessionId, promptsBefore }
        else reader.cancelExpectedDesktopPrompt()
      }
    } else if (tab.lastSessionId !== primed.sessionId) {
      // Someone chose another conversation in this tab (Peek): the meeting's messages would go to that one.
      reader.cancelExpectedDesktopPrompt()
      throw new Error('Its tab changed to another conversation before it joined. Retry starts a new session, or Dismiss.')
    } else if (reader.desktopPromptCount > primed.promptsBefore && meetingBlockReason(tabId) === null) {
      // That session recorded the first prompt as the desktop's, and would take a message now.
      break
    }
    if (Date.now() >= deadline) {
      if (primed) reader.cancelExpectedDesktopPrompt()
      throw new Error(primed
        ? `It was not ready for meeting messages within ${minutes} minute(s): ${meetingBlockReason(tabId) ?? (reader.desktopPromptCount > primed.promptsBefore ? 'unknown' : 'Its session did not record its first prompt.')} Look at its tab with Peek, then Retry or Dismiss.`
        : `Its session did not reach a prompt within ${minutes} minute(s). Look at its tab with Peek, then Retry or Dismiss.`)
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 250))
  }
  try {
    meetingHub.join({ ...meetingParty(tabId), ...(group.chat ? { title: seat.label } : {}) }, group.meetingId, { reserved: true, role: null, ...(seat.replacement ? { nextRound: true } : {}), ...(group.chat ? { chatSeat: true } : {}) })
  } catch (error) {
    if (error instanceof MeetingError) throw new Error(`It could not join: ${error.message}`)
    throw error
  }
  if (!meetingReviewers.markJoined(seat, generation)) { forgetMeetingSession(tabId); return }
  watchMeetingCopilotDeliveries(group, seat, tabId)
  settleMeetingReviewerGate(group)
  broadcastState()
}

/** Remove a reviewer folder no seat holds any more, and settle its reservation. */
export async function discardMeetingReviewerArea(area: ReviewerArea, launchId: string): Promise<void> {
  const store = reviewReservations()
  const runner = await meetingGitRunner().catch(() => null)
  const removal = await removeReviewerAreaDetailed(area, runner).catch((): ReviewerAreaRemovalResult => ({ outcome: 'kept', reason: 'git-failed' }))
  if (removal.outcome === 'removed') await store?.release(launchId).catch(() => {})
  else await store?.keep(launchId, removal.reason === 'detached' ? removal.detachedAt : undefined).catch(() => {})
}

/** The reviewer controls in the meeting strip's details, for a meeting's run. */
export async function meetingReviewerAction(group: MeetingReviewerGroup, action: unknown, payload: unknown, windowSessionId?: string): Promise<DesktopState> {
  if (action === 'dismiss-ended') {
    meetingReviewers.forgetEnded(group.id)
    broadcastState()
    return snapshot(windowSessionId)
  }
  if (action === 'stop') {
    if (group.chat) {
      meetingHub.closeChat(group.meetingId, 'You stopped the chat.')
      return snapshot(windowSessionId)
    }
    const seats = meetingReviewers.end(group.id, 'stopped', 'Stopped by you. The meeting goes on without hidden reviewers.')
    // All of them leave the meeting before the held round is released for whoever else is there.
    revokeMeetingReviewerSeats(seats, 'The person stopped the hidden reviewers.')
    meetingHub.release(group.meetingId)
    await teardownMeetingReviewerSeats(seats, 'The person stopped the hidden reviewers.')
    return snapshot(windowSessionId)
  }
  if (typeof payload !== 'string') throw new Error('Invalid reviewer seat')
  if (action === 'dismiss') {
    const removed = meetingReviewers.dismiss(group.id, payload)
    if (group.stage === 'ended') {
      if (group.chat) meetingHub.closeChat(group.meetingId, 'You dismissed all background sessions.')
      else meetingHub.release(group.meetingId)
    }
    await releaseMeetingReviewerSeat(removed, 'The person removed this reviewer.')
    settleMeetingReviewerGate(group)
    broadcastState()
    return snapshot(windowSessionId)
  }
  if (action === 'retry') {
    await retryMeetingReviewer(group, payload, 'ui')
    return snapshot(windowSessionId)
  }
  throw new Error('Invalid temporary reviewer action')
}

/** Resolve the meeting from the authenticated party, never from a workspace, display tab or supplied meeting id. */
export function retryHostedReviewer(partyId: string, seatId: string, expected?: Pick<MeetingReviewerSeat, 'generation' | 'lifecycle'> | null): MeetingResponse {
  const meeting = meetingHub.meetingOf(partyId)
  if (!meeting || meeting.role !== 'host' || meetingHub.isChat(meeting.id) || meetingHub.isCoWork(meeting.id)) {
    return { ok: false, message: 'Only the host of an open review meeting can retry a hidden reviewer.' }
  }
  const group = meetingReviewers.forMeeting(meeting.id)
  if (!group || group.chat) return { ok: false, message: 'This meeting has no active hidden reviewer run.' }
  if (!seatId) return { ok: false, message: 'Specify a reviewer seat ID from meeting status.' }
  const current = group.seats.get(seatId)
  if (expected !== undefined && (current?.generation !== expected?.generation || current?.lifecycle !== expected?.lifecycle)) {
    return { ok: false, message: 'This reviewer seat changed while the retry was pending. Check meeting status.' }
  }
  try {
    // Keep the helper queue free for status and end while Desktop prepares the checkout and starts the CLI.
    void retryMeetingReviewer(group, seatId, 'host').catch((error) => {
      void writeAppLog(`Meeting reviewer retry failed: ${String(error)}`).catch(() => {})
    })
    return { ok: true, message: `Retry started for seat ${seatId}. Check meeting status for the outcome.` }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/** Validate and claim synchronously so callers see rejections before any background work begins. */
function retryMeetingReviewer(group: MeetingReviewerGroup, seatId: string, caller: 'ui' | 'host'): Promise<void> {
  if (shuttingDown() || !meetingHub.isOpen(group.meetingId)) throw new Error('The meeting is closed.')
  if (group.wslReviewCurrent?.() === false) throw new Error('The WSL host or reviewer settings changed. Start a new review.')
  const profile = desktopConfig.profiles.find((candidate) => candidate.id === group.profileId)
  if (!profile) throw new Error('Workspace profile is no longer available')
  // A seat that still has its tab keeps that slot through the retry; one without a tab needs a free one, like a start.
  const current = group.seats.get(seatId)
  if (current && current.lifecycle !== 'starting' && current.lifecycle !== 'joined') {
    const error = reviewerCapacityError(current.tabId === null ? 1 : 0) ?? meetingPlaceProblem(group.meetingId)
    if (error) throw new Error(error)
  }
  const { previous, next } = meetingReviewers.replace(group.id, seatId, caller)
  broadcastState()
  return restartMeetingReviewer(group, previous, next, profile)
}

async function restartMeetingReviewer(group: MeetingReviewerGroup, previous: MeetingReviewerSeat, next: MeetingReviewerSeat, profile: WorkspaceProfile): Promise<void> {
  try {
    await releaseMeetingReviewerSeat(previous, 'This reviewer was started again.')
    if (group.wslReviewCurrent?.() === false) throw new Error('The WSL host disconnected.')
    if (group.stage === 'ended' || group.seats.get(next.id) !== next || next.lifecycle !== 'starting'
      || shuttingDown() || !meetingHub.isOpen(group.meetingId)) return
    await launchMeetingReviewerSeat(group, next, profile)
  } catch (error) {
    if (meetingReviewers.failSeat(next, next.generation, error instanceof Error ? error.message : String(error))) {
      await releaseMeetingReviewerSeat(next, 'This reviewer could not be started.')
    }
    throw error
  } finally {
    settleMeetingReviewerGate(group)
    broadcastState()
  }
}
