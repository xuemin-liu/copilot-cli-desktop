import { randomBytes } from 'node:crypto'
import { wslInvitationPrompt, type WslPromptStatus } from './wsl-protocol.js'

export interface WslInvitationView {
  tabId: string
  target: string
  label: string
  role: string | null
  state: 'confirming' | 'sending' | 'waiting' | 'joined' | 'declined' | 'disconnected' | 'failed' | 'cancelled' | 'expired' | 'unanswered'
}

type Failure = Exclude<WslInvitationView['state'], 'confirming' | 'sending' | 'waiting' | 'joined'>

/** An invitation reserves a place, never a vote. Only the launch holding this object can accept it. */
export class WslInvitation {
  private readonly id = randomBytes(16).toString('hex')
  readonly prompt = wslInvitationPrompt(this.id)
  private readonly expires = Date.now() + 5 * 60_000
  private after = 0
  private receiptDue = Infinity

  constructor(readonly meetingId: string, readonly view: WslInvitationView,
    private live: (() => boolean) | undefined, private readonly changed: () => void) {}

  get pending(): boolean { return this.live !== undefined }

  current(): boolean {
    if (!this.live) return false
    if (Date.now() >= this.expires) this.fail('expired')
    else if (Date.now() >= this.receiptDue) this.fail('failed')
    else if (!this.live()) this.fail('disconnected')
    return this.pending
  }

  sending(): void {
    if (!this.current()) return
    this.view.state = 'sending'
    this.changed()
  }

  submitted(offset: number): void {
    if (!this.pending || this.view.state !== 'sending') return
    this.after = offset
    this.receiptDue = Date.now() + 30_000
    this.view.state = 'waiting'
    this.changed()
  }

  observe(status: WslPromptStatus | null): void {
    if (!this.current() || this.view.state !== 'waiting') return
    if (!status) return this.fail('disconnected')
    if (status.takeover) return this.fail('cancelled')
    if (status.recorded) this.receiptDue = Infinity
    if (status.end || status.interrupted) this.fail('unanswered')
  }

  /** Transfer the reserved place to the mailbox synchronously, before its capacity check. */
  accept(id: string, offset: number, join: (meetingId: string, role: string | null) => string | null): string | null {
    if (!this.current() || this.view.state !== 'waiting' || id !== this.id || offset < this.after) {
      return 'No matching live invitation. Stop here. The host can retry in Desktop.'
    }
    this.live = undefined
    try {
      const error = join(this.meetingId, this.view.role)
      this.view.state = error ? 'failed' : 'joined'
      return error
    } catch (error) {
      this.view.state = 'failed'
      throw error
    } finally { this.changed() }
  }

  fail(state: Failure): void {
    if (!this.pending && !(this.view.state === 'joined' && state === 'disconnected')) return
    this.live = undefined
    this.view.state = state
    this.changed()
  }
}
