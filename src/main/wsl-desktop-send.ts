import { createHash } from 'node:crypto'
import { isSessionPermissionMode } from './permission-modes.js'
import type { WslClient, WslRelayEndpoint } from './wsl-client.js'
import type { WslProbe, WslPromptStatus } from './wsl-protocol.js'
import type { PtySession } from './pty-session.js'

export const wslPromptRelays = new WeakMap<PtySession, WslPromptRelay>()
// Git questions can run without meetings. Keep their receipt checks separate from scheduled send eligibility.
export const wslGitQuestionRelays = new WeakMap<PtySession, WslPromptRelay>()
export const WSL_PROMPT_FRESH_MS = 6000

function validStatus(s: WslPromptStatus | null): s is WslPromptStatus {
  return !!s && typeof s.identity === 'string' && /^[a-f0-9]{64}$/.test(s.identity)
    && Number.isSafeInteger(s.offset) && s.offset > 0
    && (s.userMessages === undefined || (Number.isSafeInteger(s.userMessages) && s.userMessages >= 0))
    && (s.mode === null || isSessionPermissionMode(s.mode))
    && (s.version === null || typeof s.version === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(s.version))
    && [s.idle, s.recorded, s.takeover, s.tool, s.done].every(v => typeof v === 'boolean')
    && (s.end === null || s.recorded && ['final', 'error', 'abort'].includes(s.end))
    && (s.interrupted === undefined || s.interrupted === true && s.recorded && s.end === null)
    && (!s.done || s.end === 'final')
}

/** One relay per process. A disconnected relay is never replaced or reopened by a timer. */
export class WslPromptRelay {
  private last: WslPromptStatus | null = null
  private identity?: string
  private checked = 0
  private retrySince: number | undefined
  private messages?: number
  /** For reserving the next receipt during a read gap. This never proves readiness. */
  get observedMessages(): number | undefined { return this.messages }
  busy = false

  constructor(private readonly client: Pick<WslClient, 'target' | 'started' | 'call'>,
    private readonly endpoint: WslRelayEndpoint, readonly sessionId: string) {}

  get connected(): boolean { return this.client.started }
  get meeting(): boolean { return !!this.endpoint.meetingActive }
  get status(): WslPromptStatus | null {
    const age = Date.now() - this.checked
    return this.connected && age >= 0 && age < WSL_PROMPT_FRESH_MS ? this.last : null
  }
  /** Wait briefly for a complete, timely answer. No cached evidence authorizes input during a retry. */
  get awaitingRefresh(): boolean {
    return this.connected && (this.retrySince !== undefined
      ? Date.now() - this.retrySince < 5000
      : this.last !== null && !this.status)
  }
  get target() { return this.client.target }

  recipient(profile: string): string | null {
    if (!this.identity) return null
    const scope = [this.target.guid, this.identity, profile, this.target.root, this.sessionId]
    return 'wsl:' + createHash('sha256').update(JSON.stringify(scope)).digest('hex')
  }

  /** A tools-only check for this click. Pin the same history as Git receipts without populating workflow status. */
  async gitQuestionReadiness(): Promise<boolean | null> {
    if (this.busy || !this.connected) return null
    this.busy = true
    try {
      const start = Date.now()
      for (let page = 0; page < 32; page++) {
        const reply = await this.client.call({ op: 'git-question-readiness' }).catch(() => null)
        const elapsed = Date.now() - start
        if (!this.connected || elapsed < 0 || elapsed > 3000) return null
        if (reply === 'more') continue
        if (!reply || reply === 'partial' || typeof reply.idle !== 'boolean' || typeof reply.identity !== 'string'
          || !/^[a-f0-9]{64}$/.test(reply.identity) || (this.identity && reply.identity !== this.identity)) return null
        this.identity = reply.identity
        return reply.idle
      }
      return null
    } finally { this.busy = false }
  }

  probe(options: Omit<WslProbe, 'op'> & { recover?: false }): Promise<WslPromptStatus | null>
  probe(options: Omit<WslProbe, 'op'>): Promise<WslPromptStatus | 'checking-history' | null>
  async probe(options: Omit<WslProbe, 'op'>): Promise<WslPromptStatus | 'checking-history' | null> {
    if (this.busy || !this.connected) return null
    this.busy = true
    try {
      // Only a page with verified forward progress warrants an immediate
      // retry. A torn last line must wait for the writer. Bound the number
      // of reads even if the log keeps growing or the clock changes.
      const deadline = Date.now() + 5000
      let start: number
      let reply: WslPromptStatus | 'partial' | 'more' | 'unanswered' | null
      let pages = 0
      do {
        start = Date.now()
        reply = await this.client.call({ op: 'prompt-status', ...options }).catch(() => 'unanswered' as const)
      } while (reply === 'more' && this.connected && ++pages < 32 && Date.now() < deadline)
      if (reply === 'more' && options.recover && this.connected) return 'checking-history'
      const result = reply
      const missing = result === 'partial' || result === 'more' || result === 'unanswered'
      const verified = !missing && this.connected && validStatus(result) && (!this.identity || result.identity === this.identity)
      const late = Date.now() - start > 3000
      const status = verified && !late ? result : null
      if (status) this.identity = status.identity
      if (!options.recover) {
        if (status?.userMessages !== undefined) this.messages = status.userMessages
        // A negative reply (including a different identity) is definitive, even if late.
        this.retrySince = this.connected && (missing || (verified && late)) ? this.retrySince ?? Date.now() : undefined
        this.last = status
        this.checked = start
      }
      return status
    } finally { this.busy = false }
  }
}
