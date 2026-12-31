/** One per fresh interactive launch. A tab ID alone can outlive both the process and the conversation. */
export class AutomaticSessionTitle {
  private working = false
  private waitingForId = false
  private stopped = false
  private timer: NodeJS.Timeout | undefined
  private request: AbortController | undefined

  constructor(
    private readonly generate: (request: AbortController) => Promise<'done' | 'retry' | 'later'>,
    private readonly commandDelayMs = () => 0,
  ) {}

  /** Only a sampled working frame establishes a turn on screen-tracked CLIs. */
  screen(activity: 'working' | 'idle' | 'approval-needed' | null, identified: boolean): void {
    if (this.stopped) return
    if (activity !== 'idle') {
      this.interrupt()
      if (activity === 'working') this.working = true
    } else if (this.working) {
      this.working = false
      this.completed(identified)
    }
  }

  /** The host Copilot log can prove a final response directly, distinguishing aborts and errors. */
  completed(identified: boolean): void {
    if (this.stopped || this.timer || this.request) return
    this.waitingForId = !identified
    if (identified) this.schedule(false)
  }

  identified(): void {
    if (this.waitingForId) this.completed(true)
  }

  interrupt(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.waitingForId = false
    this.request?.abort()
    this.request = undefined
  }

  stop(): void {
    this.stopped = true
    this.interrupt()
  }

  private schedule(retry: boolean): void {
    // Give the transcript and Copilot's own name a chance to land. Never poll a quiet session.
    this.timer = setTimeout(async () => {
      this.timer = undefined
      const request = this.request = new AbortController()
      const result = await this.generate(request).catch(() => 'later')
      if (this.request !== request) return
      this.request = undefined
      if (result === 'done') this.stop()
      else if (result === 'retry' && !retry && !request.signal.aborted) this.schedule(true)
    }, (retry ? 1_000 : 250) + this.commandDelayMs()).unref()
  }
}
