import { createHash } from 'node:crypto'
import { isSessionPermissionMode } from './permission-modes.js'
import type { WslClient, WslRelayEndpoint } from './wsl-client.js'
import type { WslProbe, WslPromptStatus } from './wsl-protocol.js'
import type { PtySession } from './pty-session.js'

export const wslPromptRelays = new WeakMap<PtySession, WslPromptRelay>()

function validStatus(s: WslPromptStatus | null): s is WslPromptStatus {
  return !!s && typeof s.identity === 'string' && /^[a-f0-9]{64}$/.test(s.identity)
    && Number.isSafeInteger(s.offset) && s.offset > 0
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
  private partialSince: number | undefined
  /** An incomplete record can delay reconciliation but can never authorize typing. */
  get partial(): boolean {
    return this.connected && this.partialSince !== undefined && Date.now() - this.partialSince < 5000
  }
  busy = false

  constructor(private readonly client: Pick<WslClient, 'target' | 'started' | 'call'>,
    private readonly endpoint: WslRelayEndpoint, readonly sessionId: string) {}

  get connected(): boolean { return this.client.started }
  get meeting(): boolean { return !!this.endpoint.meetingActive }
  get status(): WslPromptStatus | null {
    const age = Date.now() - this.checked
    return this.connected && age >= 0 && age < 6000 ? this.last : null
  }
  /** After sleep, let the next poll distinguish expired evidence from lost ownership. */
  get awaitingRefresh(): boolean {
    return this.partial || (this.connected && this.last !== null && !this.status)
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
      const result = await this.client.call({ op: 'prompt-status', ...options }).catch(() => null)
      if (!options.recover) this.partialSince = result === 'partial' ? this.partialSince ?? start : undefined
      const status = result !== 'partial' && this.connected && Date.now() - start <= 3000 && validStatus(result)
        && (!this.identity || result.identity === this.identity) ? result : null
      if (status) this.identity = status.identity
      if (!options.recover) {
        this.last = status
        this.checked = start
      }
      return status
    } finally { this.busy = false }
  }
}
