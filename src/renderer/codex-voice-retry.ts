import type { Terminal } from '@xterm/xterm'
import { voiceFrame, VOICE_RETRY_DELAYS, VOICE_START_TIMEOUT } from '../main/codex-voice.js'
import { isPassiveTerminalInput } from '../main/session-task.js'

/** /voice toggles the call. Only a fresh diagnostic can schedule another try. */
export class CodexVoiceRetry {
  private timer?: ReturnType<typeof setTimeout>
  private attempt: { pid: number; failures: number; stops: number; retries: number; pending: boolean; sequence: number } | null = null

  constructor(
    private readonly terminal: Pick<Terminal, 'buffer' | 'cols' | 'rows' | 'modes'>,
    private readonly focusedProcess: () => number | null,
    private readonly send: (pid: number, sequence: number) => Promise<boolean>,
    private readonly showRetry: (number: number | null) => void,
  ) {}

  cancel = (): void => {
    if (!this.attempt) return
    clearTimeout(this.timer)
    this.attempt = null
    this.showRetry(null)
  }

  input(data: string): void {
    if (isPassiveTerminalInput(data)) return
    this.cancel()
    if (data !== '\r') return
    const pid = this.focusedProcess()
    if (pid === null) return
    const frame = voiceFrame(this.terminal)
    if (!frame?.command) return
    this.attempt = { pid, failures: frame.failures, stops: frame.stops, retries: 0, pending: false, sequence: 0 }
    this.timer = setTimeout(this.cancel, VOICE_START_TIMEOUT)
  }

  output(sequence: number): void {
    const attempt = this.attempt
    if (!attempt) return
    if (attempt.pid !== this.focusedProcess() || this.terminal.buffer.active.type !== 'normal') return this.cancel()
    if (this.terminal.modes.synchronizedOutputMode) return
    const frame = voiceFrame(this.terminal)
    if (!frame || frame.live || frame.stops !== attempt.stops) return this.cancel()
    attempt.sequence = sequence
    if (attempt.pending || !frame.failed || frame.failures <= attempt.failures) return
    const delay = VOICE_RETRY_DELAYS[attempt.retries]
    if (delay === undefined) return this.cancel()
    clearTimeout(this.timer)
    attempt.pending = true
    this.showRetry(attempt.retries + 1)
    this.timer = setTimeout(() => {
      const latest = voiceFrame(this.terminal)
      if (attempt.pid !== this.focusedProcess() || !latest?.failed || latest.stops !== attempt.stops
        || latest.failures !== frame.failures) return this.cancel()
      attempt.failures = latest.failures
      attempt.pending = false
      if (++attempt.retries === VOICE_RETRY_DELAYS.length) this.cancel()
      else {
        this.showRetry(null)
        this.timer = setTimeout(this.cancel, VOICE_START_TIMEOUT)
      }
      void this.send(attempt.pid, attempt.sequence).catch(() => false).then(sent => {
        if (!sent && this.attempt === attempt) this.cancel()
      })
    }, delay)
  }
}
