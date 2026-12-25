import { isolatedExecutor, windowsDesktop, type Executor, type GitEvent, type Reply } from './background-exec.js'
import { emptyResult, type GitProcessHooks, type GitProcessSpec, type GitRunResult } from './git-process.js'
import { reportWindowsProcessWatchdogFailure } from './windows-process-watchdog.js'

type RunGit = (spec: GitProcessSpec, hooks?: Pick<GitProcessHooks, 'signal' | 'onOutput'>) => Promise<GitRunResult>

interface Job {
  id: number
  spec: GitProcessSpec
  onOutput: GitProcessHooks['onOutput']
  resolve: (result: GitRunResult) => void
  reject: (error: Error) => void
  cleanup: () => void
  /** Set once the helper says this launch is beginning. Time spent waiting behind other launches does not count. */
  guard?: NodeJS.Timeout
}

/** On top of a command's own time limit, or while nothing at all is heard about a launch that is due. */
const UNRESPONSIVE_MS = 300_000

/**
 * Runs git commands in a helper process, because starting a process blocks its caller until Windows has created it. That can
 * take seconds, and all of Desktop's windows are drawn by the thread that would wait.
 *
 * Unlike the read-only commands of `BackgroundExec`, git writes. So a cancelled command settles only with the helper's result,
 * after its process tree is gone. When a helper has to be given up, its commands settle only once it has exited: Windows then
 * ends everything it had started, and a repository's next write cannot overlap an old one. No command is ever run twice.
 */
export class BackgroundGit {
  private helper: Executor | undefined
  /** Why the current helper is being ended. While set, nothing it says counts and new commands wait for its exit. */
  private ending: Error | undefined
  private sequence = 0
  private readonly waiting = new Map<number, Job>()
  private readonly active = new Map<number, Job>()
  private silence: NodeJS.Timeout | undefined
  private stopped: Promise<void> | undefined

  constructor(private readonly createHelper: () => Executor) {}

  readonly run: RunGit = (spec, { signal, onOutput } = {}) => new Promise((resolve, reject) => {
    if (this.stopped) return reject(new Error('Desktop is shutting down'))
    if (signal?.aborted) return resolve(emptyResult({ cancelled: true }))
    const id = ++this.sequence
    const abort = (): void => this.cancel(job)
    const job: Job = {
      id, spec, onOutput, resolve, reject,
      cleanup: () => { clearTimeout(job.guard); signal?.removeEventListener('abort', abort) },
    }
    signal?.addEventListener('abort', abort, { once: true })
    this.waiting.set(id, job)
    this.dispatch()
  })

  private cancel(job: Job): void {
    if (this.waiting.delete(job.id)) {
      job.cleanup()
      job.resolve(emptyResult({ cancelled: true }))
    } else if (!this.ending) this.helper?.send({ cancel: job.id })
  }

  private dispatch(): void {
    if (this.ending) return
    for (const job of this.waiting.values()) {
      this.waiting.delete(job.id)
      try {
        const helper = this.helper ?? this.start()
        helper.ref?.()
        // process.env itself cannot be sent.
        helper.send({ id: job.id, git: { ...job.spec, env: { ...job.spec.env } }, output: job.onOutput !== undefined })
        this.active.set(job.id, job)
      } catch (error) {
        job.cleanup()
        job.reject(error as Error)
      }
    }
    // A deadline already running stays: only the helper's own messages show that it is alive, not more requests to it.
    if (!this.silence) this.watchSilence()
  }

  /** A launch that has begun has its own guard. Until one has, only silence shows that the helper is stuck. */
  private watchSilence(): void {
    clearTimeout(this.silence)
    this.silence = undefined
    if (this.ending || !this.active.size || [...this.active.values()].some(job => job.guard)) return
    this.silence = setTimeout(() => this.end(new Error('The Git helper did not respond')), UNRESPONSIVE_MS).unref()
  }

  private start(): Executor {
    const helper = this.createHelper()
    helper.events.once('error', error => {
      if (this.helper === helper) this.end(error instanceof Error ? error : new Error(String(error)))
    })
    helper.events.once('exit', code => this.exited(helper, new Error(`The Git helper stopped before git finished (${code})`)))
    helper.events.on('message', (message: Reply | GitEvent) => {
      if ('event' in message && message.event === 'watchdog') return reportWindowsProcessWatchdogFailure(message.message)
      if (this.helper === helper && !this.ending) this.receive(message)
    })
    this.helper = helper
    return helper
  }

  private receive(message: Reply | GitEvent): void {
    if ('event' in message) {
      if (message.event === 'watchdog') return
      const job = this.active.get(message.id)
      if (job && message.event === 'launching') {
        job.guard = setTimeout(() => this.end(new Error('The Git helper did not respond')), job.spec.timeoutMs + UNRESPONSIVE_MS).unref()
      } else if (job && message.event === 'output') {
        // A listener that throws must never break the command it is watching.
        try { job.onOutput?.(message.stream, message.text) } catch { /* ignored */ }
      }
    } else {
      const job = this.active.get(message.id)
      if (job) {
        this.active.delete(message.id)
        job.cleanup()
        if ('git' in message) {
          // A Buffer arrives as a plain byte array.
          const { buffer, byteOffset, byteLength } = message.git.stdout
          job.resolve({ ...message.git, stdout: Buffer.from(buffer, byteOffset, byteLength) })
        } else job.reject('error' in message ? Object.assign(new Error(message.error.message), message.error) : new Error('Unexpected Git helper reply'))
      }
    }
    if (!this.active.size) this.helper?.unref?.()
    this.watchSilence()
  }

  /** Give up on the helper. Its commands are answered when it has exited, not before. */
  private end(reason: Error): void {
    if (!this.helper || this.ending) return
    this.ending = reason
    for (const job of this.active.values()) clearTimeout(job.guard)
    this.helper.terminate()
  }

  private exited(helper: Executor, reason: Error): void {
    if (this.helper !== helper) return
    const error = this.ending ?? reason
    this.helper = undefined
    this.ending = undefined
    // Every helper ends here, also one that crashed. The next one must not inherit its deadline.
    clearTimeout(this.silence)
    this.silence = undefined
    const lost = [...this.active.values()]
    this.active.clear()
    for (const job of lost) {
      job.cleanup()
      job.reject(error)
    }
    this.dispatch()
  }

  /**
   * End the helper and every git command still running, as Desktop's own exit does. Call it last: session shutdown can use git.
   * Resolves when the helper has exited.
   */
  stop(): Promise<void> | undefined {
    if (this.stopped || !this.helper) {
      this.stopped ??= Promise.resolve()
      return this.stopped
    }
    const helper = this.helper
    this.stopped = new Promise<void>(resolve => helper.events.once('exit', () => resolve()))
    const error = new Error('Desktop is shutting down')
    for (const job of this.waiting.values()) {
      job.cleanup()
      job.reject(error)
    }
    this.waiting.clear()
    this.end(error)
    return this.stopped
  }
}

const desktopGit = windowsDesktop ? new BackgroundGit(() => isolatedExecutor('Git')) : undefined

/** Only on the Windows Desktop's UI thread. Everywhere else git runs in the calling process. */
export const runGitInHelper: RunGit | undefined = desktopGit?.run

export function stopBackgroundGit(): Promise<void> | undefined {
  return desktopGit?.stop()
}
