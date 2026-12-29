import type { MeetingView } from './meeting.js'
import type { MeetingReviewerGroup } from './meeting-reviewers.js'

/**
 * Whether an outside agent still takes part. It gets its messages by asking, so an agent that ended its turn looks like one
 * that is thinking. The desktop can wake some agents (meeting-guest-wake.ts); when it cannot, or a wake-up brings no answer, the
 * person is told. Hidden reviewers get the round to answer a prompt they received. A late answer still counts. No Node
 * imports: the meeting strip reads this too.
 */

/**
 * `lastSeenAt`: its latest request of any kind, not its latest poll. `waiting`: the desktop can reach it now, by a `next` of its
 * that is open or a wake-up it has not used this quiet spell. `holding`: it was handed a message and has not answered, so it may
 * be working on it for a long time. `wokenAt`: when it was last woken, if nothing was heard from it since.
 */
export interface GuestContact {
  lastSeenAt: number | null
  waiting: boolean
  holding: boolean
  wokenAt?: number | null
  /** A hidden reviewer has picked up the prompt whose answer the round still awaits. */
  reviewPending: boolean
}

/** A heuristic, not a measured limit: an agent polling in a loop asks again within seconds of a wait ending. */
export const GUEST_QUIET_MS = 3 * 60_000

/** No request for a while and none open, whatever it may be doing. A wake-up gets the same time to bring an answer. */
export function guestQuiet(contact: GuestContact, now: number, notBefore = 0): boolean {
  return contact.lastSeenAt !== null && !contact.waiting && now - Math.max(contact.lastSeenAt, contact.wokenAt ?? 0, notBefore) > GUEST_QUIET_MS
}

/**
 * A wake-up can sit behind a running turn while a hidden reviewer reads code or runs checks.
 * Give it the round's deadline. Keep checking for missed polls before pickup and after the round moves on.
 */
export function guestStalled(contact: GuestContact, now: number, notBefore = 0): boolean {
  if (contact.holding && (contact.reviewPending || contact.wokenAt == null)) return false
  return guestQuiet(contact, now, notBefore)
}

/** What the bar shows of each seat, to tell when it needs telling: any of it can change with no state update of its own. */
export function guestContactKey(guests: ReadonlyArray<GuestContact & { id: string }>): string {
  return JSON.stringify(guests.map(({ id, lastSeenAt, waiting, holding, wokenAt, reviewPending }) =>
    [id, lastSeenAt, waiting, holding, wokenAt ?? null, reviewPending]))
}

export interface GuestStall { meetingId: string; seatId: string; title: string; host: boolean }

/**
 * Who the person should hear about. `notBefore`: when the desktop started, since every agent looks quiet until it reconnects.
 * Not a paused meeting, which already waits for the person, nor a host alone with nobody to answer yet.
 */
export function meetingStalls(meetings: readonly MeetingView[], now: number, notBefore = 0): GuestStall[] {
  return meetings.flatMap((meeting) => {
    if (meeting.stage === 'closed' || meeting.stage === 'paused') return []
    if (meeting.stage === 'waiting' && meeting.participants.length === 0) return []
    const stalls: GuestStall[] = []
    if (meeting.hostGuest && guestStalled(meeting.hostGuest, now, notBefore)) stalls.push({ meetingId: meeting.id, seatId: meeting.hostTabId, title: meeting.hostTitle, host: true })
    for (const participant of meeting.participants) {
      if (participant.guest && guestStalled(participant.guest, now, notBefore)) stalls.push({ meetingId: meeting.id, seatId: participant.tabId, title: participant.title, host: false })
    }
    return stalls
  })
}

/** One notice per quiet spell: a seat is told about once, and again only after it was heard from in between. */
export class GuestStallNotices {
  private noticed = new Set<string>()

  /** The stalls not told about yet. Call it with all of them: a seat missing from the list is over its spell. */
  take(stalls: readonly GuestStall[]): GuestStall[] {
    const key = (stall: GuestStall): string => `${stall.meetingId}/${stall.seatId}`
    const fresh = stalls.filter((stall) => !this.noticed.has(key(stall)))
    this.noticed = new Set(stalls.map(key))
    return fresh
  }
}

/** The host's instructions should name the same action the person sees in the meeting strip. */
export function meetingResumeLabel(meeting: Pick<MeetingView, 'stage' | 'pauseReason'>): string {
  if (meeting.stage !== 'paused') return 'Remind the host'
  return meeting.pauseReason === 'round-limit' ? 'Allow 3 more rounds' : 'Resume meeting'
}

export function meetingResumeGuidance(meeting: Pick<MeetingView, 'id' | 'stage' | 'pauseReason'> & { coWork?: boolean }): string {
  const chip = `${meeting.coWork ? 'Co-work' : 'Meeting'} ${meeting.id}`
  return `The person can open ${chip} above the session in Desktop and choose "${meetingResumeLabel(meeting)}" to continue.`
}

/** Whom the meeting waits for, in the words of the party asking. From its state only: the desktop cannot know what anyone is doing. */
export function meetingWaitingOn(meeting: MeetingView, partyId: string, reviewers?: Pick<MeetingReviewerGroup, 'stage'> | null): string {
  const host = partyId === meeting.hostTabId ? 'your answer' : `the host, ${meeting.hostTitle}`
  switch (meeting.stage) {
    case 'waiting':
      if (reviewers?.stage === 'starting' || reviewers?.stage === 'preparing') return 'Waiting for hidden reviewers to start.'
      if (reviewers && !meeting.participants.length) return 'No reviewers are currently in the meeting. Check reviewer status before continuing.'
      return meeting.participants.length ? `Waiting for ${host}.` : 'Nobody has joined yet.'
    case 'host': return `Waiting for ${host}.`
    case 'paused': {
      if (partyId !== meeting.hostTabId) return 'The meeting is paused; the person decides whether it goes on.'
      return `The meeting is paused. ${meetingResumeGuidance(meeting)}`
    }
    case 'closed': return 'The meeting is closed.'
    case 'reviewing': {
      const others = meeting.waitingFor.filter((id) => id !== partyId)
        .map((id) => meeting.participants.find((participant) => participant.tabId === id)?.title ?? id)
      const count = reviewers && partyId === meeting.hostTabId
        ? `${meeting.discussing ? 'Discussion replies' : 'Replies'} recorded so far: ${meeting.participants.filter(p => p.replied).length}. ` : ''
      return count + (others.length ? `Waiting for ${others.join(', ')}.` : 'Waiting for the round to finish.')
    }
  }
}
