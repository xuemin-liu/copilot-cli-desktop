import type { MeetingDelivery } from './meeting.js'

export const FOLLOW_UP_WINDOW_MS = 2 * 60 * 60_000

interface FollowUpMeeting {
  /** The meeting whose agreed close may request confirmation. */
  meetingId: string
  sessionId: string
  profileId: string
  expiresAt: number
  /** Latched at close because the hub forgets closed meetings before this record expires. */
  agreed?: true
  confirmation?: AbortController
}

export interface FollowUpMeetingConfirmation {
  meetingId: string
  expiresAt: number
  signal: AbortSignal
}

/** What `start` sees when it runs from a Desktop-generated turn; main gathers it, so every condition is tested here. */
export interface FollowUpMatchContext {
  now: number
  /** A Copilot tab of the desktop's own (not another CLI's). */
  native: boolean
  /** The bound CLI session id, or null when the tab's binding is not `bound`. */
  boundSessionId: string | null
  bindingReady: boolean
  profileId: string
  /** The journal run of the meeting turn being answered. */
  journal: {
    /** The run's session is the tab's current session process. */
    sameSession: boolean
    sessionId: string
    meetingId: string
    stopping: boolean
    promptsBefore?: number | undefined
    deliveryId?: string | undefined
  } | null
  desktopPromptCount: number
  /** The delivery id positively confirmed by the live turn's prompt (not the generic meeting-marker fallback). */
  confirmedDeliveryId: string | null
  /** The session is answering the person, not the desktop. */
  personPromptActive: boolean
  /** The meeting delivery whose turn is running. */
  wake: Pick<MeetingDelivery, 'meetingId' | 'kind' | 'id'> | null
}

/** One opportunity to ask the person per tab, available only from the original meeting's agreed close. */
export class FollowUpMeetingConfirmations {
  private readonly meetings = new Map<string, FollowUpMeeting>()

  record(tabId: string, input: { meetingId: string; sessionId: string; profileId: string; now: number }): void {
    this.clear(tabId)
    this.meetings.set(tabId, { meetingId: input.meetingId, sessionId: input.sessionId, profileId: input.profileId, expiresAt: input.now + FOLLOW_UP_WINDOW_MS })
  }

  isConfirming(tabId: string): boolean { return this.meetings.get(tabId)?.confirmation !== undefined }

  begin(tabId: string, context: FollowUpMatchContext): FollowUpMeetingConfirmation | null {
    const meeting = this.match(tabId, context)
    if (!meeting || meeting.confirmation) return null
    meeting.confirmation = new AbortController()
    return { meetingId: meeting.meetingId, expiresAt: meeting.expiresAt, signal: meeting.confirmation.signal }
  }

  isCurrent(tabId: string, attempt: FollowUpMeetingConfirmation, context: FollowUpMatchContext): boolean {
    return this.match(tabId, context)?.confirmation?.signal === attempt.signal
  }

  finish(tabId: string, attempt: FollowUpMeetingConfirmation): void {
    if (this.meetings.get(tabId)?.confirmation?.signal === attempt.signal) this.clear(tabId)
  }

  private match(tabId: string, context: FollowUpMatchContext): FollowUpMeeting | null {
    const meeting = this.meetings.get(tabId)
    const { journal, wake } = context
    if (!meeting || meeting.agreed !== true || meeting.expiresAt <= context.now) return null
    if (!context.native || !context.bindingReady || context.boundSessionId !== meeting.sessionId || context.profileId !== meeting.profileId) return null
    if (!journal || !journal.sameSession || journal.sessionId !== meeting.sessionId || journal.meetingId !== meeting.meetingId || journal.stopping) return null
    if (journal.promptsBefore === undefined || !(context.desktopPromptCount > journal.promptsBefore)) return null
    if (context.personPromptActive) return null
    if (!wake || wake.kind !== 'agreed' || wake.meetingId !== meeting.meetingId) return null
    if (typeof wake.id !== 'string' || wake.id.length === 0 || journal.deliveryId !== wake.id || context.confirmedDeliveryId !== wake.id) return null
    return meeting
  }

  clear(tabId: string): void {
    const meeting = this.meetings.get(tabId)
    this.meetings.delete(tabId)
    meeting?.confirmation?.abort()
  }

  clearAll(): void { for (const tabId of this.meetings.keys()) this.clear(tabId) }

  /** Latch agreement when the meeting closes. Any other close, or expiry, ends eligibility. */
  meetingChanged(now: number, isOpen: (meetingId: string) => boolean, agreedPost: (meetingId: string, tabId: string) => string | null): void {
    for (const [tabId, meeting] of this.meetings) {
      if (now >= meeting.expiresAt) this.clear(tabId)
      else if (meeting.agreed !== true && !isOpen(meeting.meetingId)) {
        if (agreedPost(meeting.meetingId, tabId) === null) this.clear(tabId)
        else meeting.agreed = true
      }
    }
  }

  /** The agreed close's turn ended (answered, failed or unconfirmed): a closed meeting is never asked again. */
  wakeEnded(tabId: string, delivery: Pick<MeetingDelivery, 'meetingId' | 'kind'> | null): void {
    const meeting = this.meetings.get(tabId)
    if (meeting && delivery?.kind === 'agreed' && delivery.meetingId === meeting.meetingId) this.clear(tabId)
  }
}
