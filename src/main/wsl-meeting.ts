import { MEETING_ID_PATTERN } from './meeting.js'
import { GUEST_MATERIAL, handleGuestRequest, type GuestDeps, type GuestMailbox, type GuestSeat } from './meeting-guests.js'
import { MAX_MEETING_REPLY_CHARS, MAX_MEETING_ROLE_CHARS } from './meeting-messages.js'
import type { WslMeetingEndpoint } from './wsl-client.js'
import type { WslMeetingRequest, WslMeetingResponse } from './wsl-protocol.js'

function validRequest(value: unknown): value is WslMeetingRequest {
  if (!value || typeof value !== 'object') return false
  const request = value as WslMeetingRequest
  switch (request.command) {
    case 'join':
      return typeof request.id === 'string' && MEETING_ID_PATTERN.test(request.id)
        && (request.role === null || (typeof request.role === 'string' && request.role.length <= MAX_MEETING_ROLE_CHARS))
        && Number.isSafeInteger(request.offset) && request.offset >= 0
    case 'show':
      return GUEST_MATERIAL.some(name => name === request.name) && Number.isSafeInteger(request.round)
        && request.round > 0 && Number.isSafeInteger(request.offset) && request.offset >= 0
    case 'reply': return typeof request.text === 'string' && !!request.text.trim() && request.text.length <= MAX_MEETING_REPLY_CHARS
    case 'status': case 'leave': case 'next': return true
    default: return false
  }
}

const refuse = (message: string): WslMeetingResponse => ({ ok: false, message })

/** A launch owns at most one guest. Only the host knows the seat and the tab behind it. */
export class WslMeeting implements WslMeetingEndpoint {
  private seat: GuestSeat | undefined
  private consumed = -1
  private disposed = false

  constructor(private readonly mailbox: GuestMailbox, private readonly deps: GuestDeps,
    private readonly current: () => { title: string; tag: string } | null) {}

  async request(value: unknown, signal: AbortSignal): Promise<WslMeetingResponse> {
    if (!validRequest(value)) return refuse('Invalid WSL meeting command.')
    const tab = this.current()
    if (!tab || this.disposed || signal.aborted) return refuse('This WSL session is no longer available. Restart the tab.')
    if (value.command === 'join') {
      if (!this.deps.ready()) return refuse('Desktop is still starting. Try again shortly.')
      const { id, role, offset } = value
      if (this.seat?.closed === null) {
        if (this.seat.meetingId !== id) return refuse(`Leave meeting ${this.seat.meetingId} before joining another.`)
        this.consumed = Math.max(offset, this.consumed)
      } else {
        if (offset <= this.consumed) return refuse('That seat is closed. Ask to join in a new message.')
        if (!this.deps.isOpen(id)) return refuse(`There is no open meeting ${id}.`)
        // A join by ID does not grant access to uncommitted changes.
        const { seat } = this.mailbox.invite(id, tab.title, role, { wsl: true, granted: false })
        this.mailbox.setDesktopTag(seat, tab.tag)
        const failure = this.deps.join(seat)
        if (failure) {
          this.mailbox.close(seat.id, failure)
          return refuse(failure)
        }
        this.mailbox.joined(seat)
        this.seat = seat
        this.consumed = offset
      }
      this.mailbox.seen(this.seat)
      const joined = this.deps.isCoWork?.(id) ? `Joined co-work meeting ${id} as an attendee.` : `Joined meeting ${id} as a reviewer.`
      return { ok: true, message: joined + ' Stay in this turn. Run sh "$COPILOT_DESKTOP_MEETING_HELPER" next now and after each reply until the meeting closes.' }
    }
    if (!this.seat) return refuse('You are not in a meeting. Ask to join by meeting ID in a new message.')
    if (this.seat.closed !== null) return { ok: true, message: this.seat.closed }
    // Never forward arbitrary fields or a guest-selected wait time into Desktop's general guest command handler.
    const fields = value.command === 'show' ? { name: value.name, round: value.round, offset: value.offset }
      : value.command === 'reply' ? { text: value.text } : value.command === 'next' ? { wait: 30 } : {}
    return handleGuestRequest(this.mailbox, this.deps, this.seat, value.command, fields, signal)
  }

  close(): void {
    this.disposed = true
    if (this.seat?.closed === null) {
      this.deps.leave(this.seat)
      this.mailbox.close(this.seat.id, 'The WSL session disconnected. Restart the tab and ask to join again.')
    }
  }
}
