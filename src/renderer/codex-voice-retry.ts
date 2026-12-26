import { voiceFrame, VOICE_RETRY_DELAYS, VOICE_START_TIMEOUT, type VoiceBaseline, type VoiceTerminal } from '../main/codex-voice.js'
import { isPassiveTerminalInput } from '../main/session-task.js'

/** /voice toggles the call. Only a fresh diagnostic can schedule another try. */
export class CodexVoiceRetry {
  private timer?: ReturnType<typeof setTimeout>
  private attempt: { pid: number; baseline: VoiceBaseline; confirmed: boolean; retries: number; pending: boolean; sequence: number } | null = null

  constructor(
    private readonly terminal: VoiceTerminal,
    private readonly focusedProcess: () => number | null,
    private readonly send: (pid: number, sequence: number) => Promise<boolean>,
    private readonly showRetry: (number: number | null) => void,
  ) {}

  cancel = (): void => {
    if (!this.attempt) return
    clearTimeout(this.timer)
    this.attempt.baseline.dispose()
    this.attempt = null
    this.showRetry(null)
  }

  input(data: string): ((armed: boolean) => void) | undefined {
    if (isPassiveTerminalInput(data)) return
    this.cancel()
    if (data !== '\r') return
    const pid = this.focusedProcess()
    if (pid === null) return
    const frame = voiceFrame(this.terminal)
    if (!frame?.command) return
    this.attempt = { pid, baseline: frame.mark(), confirmed: false, retries: 0, pending: false, sequence: 0 }
    const attempt = this.attempt
    this.timer = setTimeout(this.cancel, VOICE_START_TIMEOUT)
    // A recalled or edited command can look identical in xterm. Wait for main's
    // exact draft check before advertising a retry, even if output wins the race.
    return armed => {
      if (this.attempt !== attempt) return
      if (!armed) return this.cancel()
      attempt.confirmed = true
      if (attempt.sequence) this.output(attempt.sequence)
    }
  }

  output(sequence: number): void {
    const attempt = this.attempt
    if (!attempt) return
    if (attempt.pid !== this.focusedProcess() || this.terminal.buffer.active.type !== 'normal') return this.cancel()
    if (this.terminal.modes.synchronizedOutputMode) return
    const frame = voiceFrame(this.terminal)
    if (!frame || frame.live || frame.stops !== attempt.baseline.stops) return this.cancel()
    attempt.sequence = sequence
    if (!attempt.confirmed || attempt.pending || !frame.failed || frame.failures <= attempt.baseline.failures) return
    const delay = VOICE_RETRY_DELAYS[attempt.retries]
    if (delay === undefined) return this.cancel()
    clearTimeout(this.timer)
    attempt.pending = true
    this.showRetry(attempt.retries + 1)
    this.timer = setTimeout(() => {
      const latest = voiceFrame(this.terminal)
      if (attempt.pid !== this.focusedProcess() || !latest?.failed || latest.stops !== attempt.baseline.stops
        || latest.failures <= attempt.baseline.failures || latest.failures !== frame.failures) return this.cancel()
      attempt.baseline.dispose()
      attempt.baseline = latest.mark()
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
