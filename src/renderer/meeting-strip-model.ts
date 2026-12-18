import { guestStalled } from '../main/meeting-contact.js'
import type { MeetingView } from '../main/meeting.js'
import type { DesktopSessionTab, TempReviewerGroupView } from '../main/types.js'

/**
 * What the meeting strip above the terminal shows, worked out without React so it can be tested: which meetings and
 * reviewer runs belong to the visible session, how a meeting and its hidden reviewers become one item, what needs the
 * person, and the short label each chip carries.
 */

/**
 * A meeting an outside agent hosts, with no foreground Desktop tab in it yet: it belongs to no foreground tab, so it
 * shows above every tab until the person adds a session (or hosts/joins from a Desktop tab) or removes it.
 */
export function outsideHostedWithoutTabs(meeting: MeetingView, tabs: readonly DesktopSessionTab[] = []): boolean {
  if (!meeting.hostTabId.startsWith('guest:')) return false
  const isForegroundTab = (tabId: string | undefined): boolean => (
    Boolean(tabId && tabs.some((tab) => tab.id === tabId && !tab.tempReviewer && !tab.reviewer))
  )
  if (isForegroundTab(meeting.hostDesktopTabId)) return false
  if (meeting.participants.some((participant) => !participant.guest && (tabs.length === 0 || isForegroundTab(participant.tabId)))) return false
  if (meeting.participants.some((participant) => isForegroundTab(participant.desktopTabId))) return false
  return true
}

const WSL_JOIN_PRESETS: ReadonlySet<unknown> = new Set(['default', 'trusted-directory', 'full-auto', 'full-access'])
const MAX_JOIN_ROLE_CHARS = 60

/**
 * A WSL Copilot tab that can run the Linux meeting helper: shell access (the same presets as the WSL session tools) and
 * a running CLI. The person pastes the join request there; the desktop never joins or types for a WSL tab.
 */
export function wslJoinEligible(tab: Pick<DesktopSessionTab, 'wslDistro' | 'cli' | 'remote' | 'sideChat' | 'reviewer' | 'tempReviewer'
  | 'sessionPermissionPreset' | 'status'>): boolean {
  return Boolean(tab.wslDistro && !tab.cli && !tab.remote && !tab.sideChat && !tab.reviewer && !tab.tempReviewer
    && WSL_JOIN_PRESETS.has(tab.sessionPermissionPreset) && (tab.status === 'running' || tab.status === 'approval-needed'))
}

/** The one-line request a person sends in a WSL Copilot tab to join: "join meeting K7QF", or "... as tester" with a role. */
export function wslJoinRequest(meetingId: string, role?: string): string {
  // A role is part of a prompt: no control or format characters, one line, and no longer than a meeting role may be.
  const clean = (role ?? '').replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, MAX_JOIN_ROLE_CHARS).trim()
  return `join meeting ${meetingId}${clean ? ` as ${clean}` : ''}`
}

/** The command that gives Claude Code the meeting tools, once; other agents take the same URL in their settings. */
export function meetingToolsSetup(url: string): string {
  return `claude mcp add --transport http copilot-meeting ${url}`
}

const OUTCOME: Record<NonNullable<MeetingView['outcome']>, string> = {
  agreed: 'Closed: everyone agreed',
  ended: 'Closed by the host',
  stopped: 'Stopped',
  'host-left': 'Closed: the host session closed',
}

const SHORT_OUTCOME: Record<NonNullable<MeetingView['outcome']>, string> = {
  agreed: 'agreed',
  ended: 'ended by host',
  stopped: 'stopped',
  'host-left': 'host left',
}

/**
 * "round 3 of 6". Past the round limit (a close vote let through by minor-finding deferral, or rounds the person allowed
 * beyond the highest limit) it says so instead of "round 7 of 6", and calls it a close vote only when it is one.
 */
export function meetingRoundLabel(meeting: Pick<MeetingView, 'round' | 'maxRounds' | 'vote'>): string {
  if (meeting.round <= meeting.maxRounds) return `round ${meeting.round} of ${meeting.maxRounds}`
  return `round ${meeting.round}, ${meeting.vote ? 'a close vote ' : ''}past the ${meeting.maxRounds}-round limit`
}

/** Where the meeting stands, in a few words. */
export function meetingStageLabel(meeting: MeetingView, titleOf: (tabId: string) => string): string {
  switch (meeting.stage) {
    case 'waiting': return meeting.participants.length ? 'Waiting for the host' : 'Waiting for someone to join'
    case 'reviewing': {
      const waiting = meeting.waitingFor.map(titleOf)
      const stage = meeting.discussing ? (meeting.coWork ? 'Attendees answering each other' : 'Reviewers answering each other')
        : meeting.vote ? 'Voting' : meeting.coWork ? 'Working' : 'Reviewing'
      return `${stage}${waiting.length ? ` · waiting for ${waiting.join(', ')}` : ''}`
    }
    case 'host': {
      const need = meeting.hostBlock === 'delivery' ? ' · delivery pending'
        : meeting.hostBlock === 'discarded' ? ' · handoff discarded'
        : meeting.hostBlock === 'model' ? ' · model retries exhausted'
        : meeting.hostBlock === 'unanswered' ? ' · automatic reminders exhausted' : ''
      return `Waiting for the host's answer${need}`
    }
    case 'paused': return meeting.pauseReason === 'round-limit' ? `Paused at the ${meeting.maxRounds}-round limit` : 'Paused: the host did not answer'
    case 'closed': return meeting.outcome ? OUTCOME[meeting.outcome] : 'Closed'
  }
}

/**
 * What the meeting's sessions used since they joined: AI credits as the CLI counts them, and premium requests if any. An
 * outside agent's use is billed by its own provider and not known here.
 */
export function formatMeetingCost(cost: MeetingView['cost'], withGuests = false): string {
  const credits = cost.aiCredits > 0 && cost.aiCredits < 0.01 ? '<0.01' : cost.aiCredits.toFixed(2)
  const requests = cost.premiumRequests > 0 ? ` · ${cost.premiumRequests} premium request${cost.premiumRequests === 1 ? '' : 's'}` : ''
  return `${credits} AI credits used${requests}${withGuests ? ' (Copilot sessions only)' : ''}`
}

export type StripItem =
  | {
    kind: 'meeting'
    key: string
    meeting: MeetingView
    /** Its hidden-reviewer run: the one still going, else the one that ended last. */
    run: TempReviewerGroupView | null
    /** Its earlier runs, all ended: shown in its details, removed with it. */
    earlierRuns: TempReviewerGroupView[]
  }
  | { kind: 'run'; key: string; group: TempReviewerGroupView }

export interface StripModel {
  /** Open meetings and runs still going, the ones needing the person first. */
  live: StripItem[]
  /** Closed meetings and ended runs: one entry each, behind the "N ended" chip. */
  history: StripItem[]
}

export interface StripContext {
  meetings: readonly MeetingView[]
  groups: readonly TempReviewerGroupView[]
  tabs: readonly DesktopSessionTab[]
  /** The workspace's active regular tab. */
  activeTabId: string | null
  /** The focused peeked reviewer, so a meeting it joined stays controllable. */
  focusedPeekTabId: string | null
  /** The tab whose reviewer runs show: the active tab, or the host of its side chat or peeked reviewer. */
  peekHostTabId: string | null
  activeProfileId: string | null
  now: number
}

const isHostTab = (meeting: MeetingView, tabId: string): boolean => meeting.hostTabId === tabId || meeting.hostDesktopTabId === tabId
const isParticipantTab = (meeting: MeetingView, tabId: string): boolean => (
  meeting.participants.some((participant) => participant.tabId === tabId || participant.desktopTabId === tabId)
)

/** The meetings the visible session hosts or takes part in, and those an outside agent hosts with no tab in them. */
export function visibleMeetings(context: Pick<StripContext, 'meetings' | 'tabs' | 'activeTabId' | 'focusedPeekTabId'>): MeetingView[] {
  const contextTabIds = [context.focusedPeekTabId, context.activeTabId].filter((id): id is string => Boolean(id))
  if (contextTabIds.length === 0) return []
  return context.meetings.filter((meeting) => (
    contextTabIds.some((id) => isHostTab(meeting, id) || isParticipantTab(meeting, id)) || outsideHostedWithoutTabs(meeting, context.tabs)
  ))
}

/**
 * The runs the visible session hosts or reviews in, the workspace's untagged runs, and, in history only, finished runs
 * whose host tab has closed (they belong to no tab any more).
 */
export function visibleRuns(context: Pick<StripContext, 'groups' | 'peekHostTabId' | 'activeProfileId'>): TempReviewerGroupView[] {
  const { peekHostTabId, activeProfileId } = context
  return context.groups.filter((group) => (
    (peekHostTabId !== null && (group.hostTabId === peekHostTabId || group.seats.some((seat) => seat.tabId === peekHostTabId)))
    || (activeProfileId !== null && group.profileId === activeProfileId
      && (group.hostTabId === null || (group.stage === 'ended' && group.hostTabClosedAt !== undefined)))
  ))
}

/** The current run first, then the one that ended last. */
function runOrder(a: TempReviewerGroupView, b: TempReviewerGroupView): number {
  if ((a.stage === 'ended') !== (b.stage === 'ended')) return a.stage === 'ended' ? 1 : -1
  return (b.endedAt ?? 0) - (a.endedAt ?? 0)
}

export function buildStripModel(context: StripContext): StripModel {
  const meetings = visibleMeetings(context)
  const runs = visibleRuns(context)
  const merged = new Set<string>()
  const items: StripItem[] = meetings.map((meeting) => {
    const own = runs.filter((group) => group.meetingId === meeting.id).sort(runOrder)
    for (const group of own) merged.add(group.id)
    return { kind: 'meeting', key: `meeting:${meeting.id}`, meeting, run: own[0] ?? null, earlierRuns: own.slice(1) }
  })
  for (const group of runs) if (!merged.has(group.id)) items.push({ kind: 'run', key: `group:${group.id}`, group })
  const finished = (item: StripItem): boolean => item.kind === 'meeting' ? item.meeting.stage === 'closed' : item.group.stage === 'ended'
  const live = items.filter((item) => !finished(item))
  // Attention first; otherwise the order they came in, so chips do not jump about.
  const ordered = [...live.filter((item) => stripAttention(item, context.now) !== null), ...live.filter((item) => stripAttention(item, context.now) === null)]
  return { live: ordered, history: items.filter(finished) }
}

function runAttention(group: TempReviewerGroupView): string | null {
  if (group.stage === 'ended') return null
  if (group.awaitingConsent) return 'needs approval'
  if (group.seats.some((seat) => seat.needsAttention && seat.verdict === 'reviewing')) return 'needs approval'
  const failed = group.seats.filter((seat) => seat.verdict === 'failed' || seat.verdict === 'timed-out' || seat.verdict === 'incomplete').length
  return failed ? `${failed} failed` : null
}

/** What needs the person, in a few words, or null. Shown as text on the chip, not only as a colour. */
export function stripAttention(item: StripItem, now: number): string | null {
  if (item.kind === 'run') return runAttention(item.group)
  const { meeting } = item
  if (meeting.stage === 'closed') return null
  if (meeting.stage === 'paused') return 'paused'
  if (meeting.stage === 'host' && meeting.hostBlock) return 'needs you'
  if (meeting.undelivered?.length) return 'not delivered'
  const run = item.run ? runAttention(item.run) : null
  if (run) return run
  const guests = [meeting.hostGuest, ...meeting.participants.map((participant) => participant.guest)]
  if (guests.some((contact) => contact && guestStalled(contact, now))) return 'agent quiet'
  return null
}

function meetingShortStage(meeting: MeetingView): string {
  switch (meeting.stage) {
    case 'waiting': return meeting.participants.length ? 'waiting for host' : 'waiting to join'
    case 'reviewing': {
      const replied = meeting.participants.filter((participant) => participant.replied).length
      const stage = meeting.discussing ? 'discussing' : meeting.vote ? 'voting' : meeting.coWork ? 'working' : 'reviewing'
      return meeting.participants.length ? `${stage} · ${replied}/${meeting.participants.length} replied` : stage
    }
    case 'host': return 'host answering'
    case 'paused': return meeting.pauseReason === 'round-limit' ? 'at round limit' : 'host silent'
    case 'closed': return meeting.outcome ? SHORT_OUTCOME[meeting.outcome] : 'closed'
  }
}

const RUN_OUTCOME: Record<NonNullable<TempReviewerGroupView['outcome']>, string> = {
  approved: 'approved', merged: 'merged', closed: 'closed', stopped: 'stopped', 'round-limit': 'round limit reached',
}

function runShortStage(group: TempReviewerGroupView): string {
  if (group.sessionChat) return group.stage === 'ended' ? 'closed' : group.stage === 'starting' ? 'starting…' : 'background sessions'
  if (group.stage === 'ended') return group.outcome ? RUN_OUTCOME[group.outcome] : 'ended'
  if (group.stage === 'starting') return 'starting…'
  if (group.meetingId !== undefined) {
    const joined = group.seats.filter((seat) => seat.verdict === 'reviewing').length
    return `${joined}/${group.seats.length} in`
  }
  const approved = group.seats.filter((seat) => seat.verdict === 'approved').length
  return `R${group.round} · ${approved}/${group.seats.length} approved`
}

/** The chip's short name: what the item is and where it stands. The full sentence is its tooltip and its details. */
export function stripItemLabel(item: StripItem): string {
  if (item.kind === 'meeting') {
    const { meeting } = item
    const round = meeting.round <= meeting.maxRounds ? `R${meeting.round}/${meeting.maxRounds}` : `R${meeting.round} (past ${meeting.maxRounds})`
    return `${meeting.coWork ? 'Co-work' : 'Meeting'} ${meeting.id} · ${round} · ${meetingShortStage(meeting)}`
  }
  const { group } = item
  const name = group.meetingId !== undefined && !group.sessionChat ? `Reviewers · ${group.prLabel}` : group.prLabel
  return `${name} · ${runShortStage(group)}`
}

/** The ids a history entry (or several) removes from the strip at once: a meeting with all its runs, or a run. */
export function stripHideRequest(items: readonly StripItem[]): { meetings: string[]; groups: string[] } {
  const meetings: string[] = []
  const groups: string[] = []
  for (const item of items) {
    if (item.kind === 'run') {
      groups.push(item.group.id)
      continue
    }
    meetings.push(item.meeting.id)
    for (const group of [item.run, ...item.earlierRuns]) if (group && group.stage === 'ended') groups.push(group.id)
  }
  return { meetings, groups }
}

/** What a screen reader hears when something starts needing the person: one line per item. */
export function stripAnnouncement(
  items: readonly StripItem[], now: number,
  attentionOf: (item: StripItem) => string | null = (item) => stripAttention(item, now),
): string {
  return items.flatMap((item) => {
    const attention = attentionOf(item)
    return attention ? [`${item.kind === 'meeting' ? `Meeting ${item.meeting.id}` : item.group.prLabel}: ${attention}.`] : []
  }).join(' ')
}

export interface StripMountState {
  /** The workspace and tab the strip has shown for: it stays there, even with nothing left in it. */
  sticky: string | null
  /** The person cleared these themselves on this workspace and tab: the strip goes now, without waiting for them. */
  released: { mountKey: string; keys: ReadonlySet<string> } | null
}

/**
 * Whether the strip shows. Once it has shown for a workspace and tab it stays, even when everything in it expires, so
 * the terminal is never resized at a moment the person did not choose; it goes on a switch to a tab with nothing in it,
 * or at once when the person clears the last of it. A focus change inside the same tab (a peeked reviewer) never removes
 * it, but may show it the first time.
 *
 * The person's clear is kept only while it is pending (every item still listed is one they removed): once the items are
 * gone, or anything else arrives, it is dropped, so a later expiry on this tab keeps the strip like any other.
 */
export function stripMount(current: StripMountState, mountKey: string, itemKeys: readonly string[]): { mounted: boolean } & StripMountState {
  const pending = current.released
  const hasItems = itemKeys.length > 0
  const releasedHere = pending !== null && pending.mountKey === mountKey && itemKeys.every((key) => pending.keys.has(key))
  const released = releasedHere && hasItems ? pending : null
  const sticky = releasedHere ? (current.sticky === mountKey ? null : current.sticky)
    : hasItems ? mountKey
    : current.sticky === mountKey ? current.sticky : null
  return { mounted: (hasItems && !releasedHere) || sticky === mountKey, sticky, released }
}
