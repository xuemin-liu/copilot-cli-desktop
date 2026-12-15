import type { MeetingView } from './meeting.js'
import type { TempReviewerGroupView } from './types.js'

/**
 * What the meeting strip above the terminal shows of finished meetings and reviewer runs.
 *
 * This is a display filter only: the meeting hub and the reviewer registries keep their records, so a late
 * `pr_reviewers_wait`, a repeat finish or `meeting_status` read the final result exactly as before. Records still
 * leave the registries the way they always did; this only decides what the person sees.
 */

/** How long a finished PR run stays in the strip's history; closed meetings linger the same time in the hub. */
export const STRIP_LINGER_MS = 30 * 60_000

/** Ids per kind one request may hide: one history entry, or a Clear all, is far below this. */
const MAX_HIDE_IDS = 200

export interface StripHideRequest {
  meetings: string[]
  groups: string[]
}

export interface StripTimers {
  now(): number
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const realTimers: StripTimers = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms)
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/** A hide request as the renderer sends it: every member of a history entry (or of all entries), all at once. */
export function parseStripHideRequest(value: unknown): StripHideRequest {
  if (!value || typeof value !== 'object') throw new Error('Nothing to remove from the strip.')
  const { meetings, groups } = value as { meetings?: unknown; groups?: unknown }
  const ids = (list: unknown): string[] => {
    if (list === undefined) return []
    if (!Array.isArray(list) || list.length > MAX_HIDE_IDS || !list.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 200)) {
      throw new Error('Invalid strip items.')
    }
    return [...new Set(list as string[])]
  }
  const request = { meetings: ids(meetings), groups: ids(groups) }
  if (request.meetings.length === 0 && request.groups.length === 0) throw new Error('Nothing to remove from the strip.')
  return request
}

export class StripRetention {
  private readonly hidden = new Set<string>()
  private timer: unknown = null
  private armedAt: number | null = null

  constructor(private readonly timers: StripTimers = realTimers) {}

  /** The person removed these from the strip. The caller has checked that every one of them is finished. */
  hide(request: StripHideRequest): void {
    for (const id of request.meetings) this.hidden.add(`meeting:${id}`)
    for (const id of request.groups) this.hidden.add(`group:${id}`)
  }

  meetingHidden(id: string): boolean {
    return this.hidden.has(`meeting:${id}`)
  }

  /** Drop entries whose record is gone, so the set stays bounded and an id used again later is not hidden. */
  prune(live: { meeting(id: string): boolean; group(id: string): boolean }): void {
    for (const key of this.hidden) {
      const separator = key.indexOf(':')
      const kind = key.slice(0, separator)
      const id = key.slice(separator + 1)
      if (kind === 'meeting' ? !live.meeting(id) : !live.group(id)) this.hidden.delete(key)
    }
  }

  /** The meetings the strip may show: a closed meeting the person removed is left out. Open meetings never are. */
  meetings(meetings: readonly MeetingView[]): MeetingView[] {
    return meetings.filter((meeting) => meeting.stage !== 'closed' || !this.meetingHidden(meeting.id))
  }

  /**
   * The runs the strip may show. A run tied to a meeting or chat the hub still holds follows that meeting: it stays
   * while the meeting does (an open meeting keeps its ended run in its details) and goes when the person removes the
   * meeting. A PR run leaves the strip `STRIP_LINGER_MS` after it ended.
   */
  groups(groups: readonly TempReviewerGroupView[], meetingKnown: (meetingId: string) => boolean): TempReviewerGroupView[] {
    const now = this.timers.now()
    return groups.filter((group) => !this.groupHidden(group, meetingKnown, now))
  }

  private groupHidden(group: TempReviewerGroupView, meetingKnown: (meetingId: string) => boolean, now: number): boolean {
    if (this.hidden.has(`group:${group.id}`)) return true
    if (group.meetingId !== undefined) {
      if (this.meetingHidden(group.meetingId)) return true
      if (meetingKnown(group.meetingId)) return false
    }
    return group.stage === 'ended' && typeof group.endedAt === 'number' && now - group.endedAt >= STRIP_LINGER_MS
  }

  /** When the next shown PR run is due to leave the strip; null when none is. */
  nextGroupDeadline(groups: readonly TempReviewerGroupView[], meetingKnown: (meetingId: string) => boolean): number | null {
    const now = this.timers.now()
    let next: number | null = null
    for (const group of groups) {
      if (group.stage !== 'ended' || typeof group.endedAt !== 'number') continue
      if (group.meetingId !== undefined && meetingKnown(group.meetingId)) continue
      if (this.groupHidden(group, meetingKnown, now)) continue
      const at = group.endedAt + STRIP_LINGER_MS
      if (next === null || at < next) next = at
    }
    return next
  }

  /**
   * Refresh the open windows when the next item is due to leave, even if nothing else happens meanwhile. One timer;
   * arming it again for the same moment keeps it.
   */
  arm(deadline: number | null, onDue: () => void): void {
    if (deadline === this.armedAt && (deadline === null || this.timer !== null)) return
    this.disarm()
    if (deadline === null) return
    this.armedAt = deadline
    this.timer = this.timers.setTimeout(() => {
      this.timer = null
      this.armedAt = null
      onDue()
    }, Math.max(0, deadline - this.timers.now()) + 50)
  }

  disarm(): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer)
    this.timer = null
    this.armedAt = null
  }
}

/**
 * A window's reviewer runs. Other owners' chat runs are found in the full list first, because their hidden tabs are
 * left out of this window by that set, and a run the strip no longer shows must still keep its tabs out. Only then are
 * finished runs the strip no longer shows left out.
 */
export function windowReviewerGroups(
  groups: readonly TempReviewerGroupView[],
  ownerTabId: string | undefined,
  retention: StripRetention,
  meetingKnown: (meetingId: string) => boolean,
): { otherChatGroups: ReadonlySet<string>; shown: TempReviewerGroupView[] } {
  const otherChatGroups = new Set(groups.filter((group) => group.sessionChat && group.hostTabId !== ownerTabId).map((group) => group.id))
  return { otherChatGroups, shown: retention.groups(groups.filter((group) => !otherChatGroups.has(group.id)), meetingKnown) }
}
