import { createHash } from 'node:crypto'
import { isSessionPermissionMode } from './permission-modes.js'
import type { WslClient, WslRelayEndpoint } from './wsl-client.js'
import type { WslProbe, WslPromptStatus } from './wsl-protocol.js'
import type { PtySession } from './pty-session.js'

export const wslPromptRelays = new WeakMap<PtySession, WslPromptRelay>()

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
    return this.connected && age >= 0 && age < 6000 ? this.last : null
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

  async probe(options: Omit<WslProbe, 'op'>): Promise<WslPromptStatus | null> {
    if (this.busy || !this.connected) return null
    this.busy = true
    try {
      const start = Date.now()
      const result = await this.client.call({ op: 'prompt-status', ...options }).catch(() => 'unanswered' as const)
      const missing = result === 'partial' || result === 'unanswered'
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
