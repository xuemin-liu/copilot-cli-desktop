import { randomBytes } from 'node:crypto'
import { wslInvitationPrompt, type WslPromptStatus } from './wsl-protocol.js'

export interface WslInvitationView {
  tabId: string
  target: string
  label: string
  role: string | null
  /**
   * `pasted`: the prompt is in the session's box and the person presses Enter. `refused`: nothing was typed, as the session
   * was busy or its prompt was not empty. Both exist only for Claude Code, Codex and Antigravity.
   */
  state: 'confirming' | 'sending' | 'waiting' | 'pasted' | 'joined' | 'declined' | 'disconnected' | 'failed' | 'refused'
    | 'cancelled' | 'expired' | 'unanswered'
}

type Failure = Exclude<WslInvitationView['state'], 'confirming' | 'sending' | 'waiting' | 'pasted' | 'joined'>
/** What the terminal screen of a session shows. `null` is a frame that could not be read. */
type ScreenActivity = 'idle' | 'working' | 'approval-needed' | null

/** After Enter, how long a session without a Linux log may take to show a turn. */
const TURN_DUE_MS = 30_000
/** A repaint between two tool calls can show an idle prompt for a moment. Only a prompt that stays idle ended the turn. */
const TURN_ENDED_MS = 3_000

/** An invitation reserves a place, never a vote. Only the launch holding this object can accept it. */
export class WslInvitation {
  private readonly id = randomBytes(16).toString('hex')
  readonly prompt: string
  private readonly expires = Date.now() + 5 * 60_000
  private after = 0
  private receiptDue = Infinity
  /** Set once the prompt went to a session that is followed on its screen. */
  private onScreen = false
  private turnDue = Infinity
  private turnSeen = false
  private idleSince: number | null = null

  constructor(readonly meetingId: string, readonly view: WslInvitationView,
    private live: (() => boolean) | undefined, private readonly changed: () => void,
    prompt: (id: string) => string = wslInvitationPrompt) {
    this.prompt = prompt(this.id)
  }

  get pending(): boolean { return this.live !== undefined }

  current(): boolean {
    if (!this.live) return false
    if (Date.now() >= this.expires) this.fail('expired')
    else if (Date.now() >= this.receiptDue || Date.now() >= this.turnDue) this.fail('failed')
    else if (this.idleSince !== null && Date.now() - this.idleSince >= TURN_ENDED_MS) this.fail('unanswered')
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

  /**
   * The prompt reached a session that keeps no Linux log for Desktop: its screen says whether a turn ran. `sent` is false
   * when Enter was withheld, so the person has to press it. `activity` is the screen at this very moment: its event can
   * have come before this call.
   */
  submittedExternal(sent: boolean, activity: ScreenActivity): void {
    if (!this.pending || this.view.state !== 'sending') return
    this.onScreen = true
    if (sent) this.turnDue = Date.now() + TURN_DUE_MS
    this.view.state = sent ? 'waiting' : 'pasted'
    this.changed()
    this.screen(activity)
  }

  /** Each change of the invited session's screen. A turn that ended without a join leaves the invitation unanswered. */
  screen(activity: ScreenActivity): void {
    if (!this.onScreen || !this.pending) return
    if (activity === 'working' || activity === 'approval-needed') {
      this.turnSeen = true
      this.turnDue = Infinity
      // The person pressed Enter. The strip no longer has to ask for it.
      if (this.view.state === 'pasted') {
        this.view.state = 'waiting'
        this.changed()
      }
    }
    // An unread frame is no idle prompt either. Before a turn was seen, an idle prompt is the one the paste went into.
    if (activity !== 'idle' || !this.turnSeen) this.idleSince = null
    else this.idleSince ??= Date.now()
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
    if (!this.current() || (this.view.state !== 'waiting' && this.view.state !== 'pasted') || id !== this.id || offset < this.after) {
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
