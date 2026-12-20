import { execFile, type ExecException } from 'node:child_process'
import { promisify } from 'node:util'
import { isMainThread, Worker } from 'node:worker_threads'

interface Options {
  env: NodeJS.ProcessEnv
  cwd?: string | undefined
  windowsHide: boolean
  timeout: number
  maxBuffer?: number
  signal?: AbortSignal
  closeStdin?: boolean
}
type Output = { stdout: string; stderr: string }
type RunFile = (file: string, args: string[], options: Options) => Promise<Output>
export interface Launch {
  id: number
  file: string
  args: string[]
  options: Omit<Options, 'signal'>
  cancelled: Int32Array
}
type ErrorField = 'name' | 'message' | 'code' | 'killed' | 'signal' | 'cmd' | 'stdout' | 'stderr'
export type Reply = { id: number } & (
  | { output: Output }
  | { cancelled: true }
  | { error: { [K in ErrorField]: ExecException[K] } }
)

interface Job {
  launch: Launch
  resolve: (result: Output) => void
  reject: (error: Error) => void
  cleanup: () => void
  guard?: NodeJS.Timeout
}

const execFileAsync = promisify(execFile)
const direct: RunFile = (file, args, { closeStdin, ...options }) => {
  const result = execFileAsync(file, args, options)
  if (closeStdin) result.child.stdin?.end()
  return result
}

/**
 * Even asynchronous execFile blocks its caller inside CreateProcessW until the child starts.
 * Keep the queue here so an aborted request can be withdrawn while the worker is inside Windows.
 */
export class BackgroundExec {
  private worker: Worker | undefined
  private sequence = 0
  private readonly queued = new Set<Job>()
  private readonly active = new Map<number, Job>()
  private stopped = false

  constructor(
    private readonly limit: number,
    private readonly createWorker = () => new Worker(new URL('./background-exec-worker.js', import.meta.url)),
  ) {}

  readonly run: RunFile = (file, args, { signal, ...options }) => new Promise((resolve, reject) => {
    if (this.stopped) return reject(new Error('Desktop is shutting down'))
    signal?.throwIfAborted()
    const id = ++this.sequence
    const cancelled = new Int32Array(new SharedArrayBuffer(4))
    const launch = { id, file, args: [...args], options: { ...options, env: { ...options.env } }, cancelled }
    const abort = () => this.cancel(job, signal!.reason)
    const job: Job = {
      launch, resolve, reject,
      cleanup: () => { clearTimeout(job.guard); signal?.removeEventListener('abort', abort) },
    }
    signal?.addEventListener('abort', abort, { once: true })
    this.queued.add(job)
    this.dispatch()
  })

  private cancel(job: Job, reason: Error): void {
    job.reject(reason)
    if (this.queued.delete(job)) { job.cleanup(); return }
    // Leave the worker guard armed until the child closes, even if the caller has already gone.
    // A cancel message alone can be stuck behind another launch. The flag also covers
    // work already posted but not started, and the instant a blocked spawn returns.
    if (Atomics.exchange(job.launch.cancelled, 0, 1) === 0) {
      this.worker?.postMessage({ cancel: job.launch.id })
    }
  }

  private dispatch(): void {
    for (const job of this.queued) {
      if (this.active.size >= this.limit) break
      this.queued.delete(job)
      try {
        const worker = this.worker ?? this.start()
        worker.ref()
        worker.postMessage(job.launch)
        this.active.set(job.launch.id, job)
        // Only dispatched work can indicate a stuck worker. Normal child timeouts run inside execFile.
        job.guard = setTimeout(() => this.unresponsive(worker), job.launch.options.timeout + 300_000).unref()
      } catch (error) {
        job.cleanup()
        job.reject(error as Error)
      }
    }
    if (!this.active.size) {
      if (this.stopped) void this.worker?.terminate()
      else this.worker?.unref()
    }
  }

  private failed(worker: Worker, error: Error): void {
    if (this.worker !== worker) return
    this.worker = undefined
    for (const job of [...this.active.values(), ...this.queued]) {
      job.cleanup()
      job.reject(error)
    }
    this.active.clear()
    this.queued.clear()
  }

  private unresponsive(worker: Worker): void {
    if (this.worker !== worker) return
    // Cancellation itself needs a working event loop. Release all slots without replaying
    // requests, but give the worker a chance to kill its children before forcing it down.
    const error = new Error('CLI worker did not respond')
    for (const job of this.active.values()) this.cancel(job, error)
    this.failed(worker, error)
    worker.postMessage({ close: true })
    const fallback = setTimeout(() => {
      void worker.terminate()
      worker.unref()
    }, 5_000).unref()
    worker.once('exit', () => clearTimeout(fallback))
    worker.unref()
  }

  private start(): Worker {
    const worker = this.createWorker()
    worker.once('error', error => this.failed(worker, error instanceof Error ? error : new Error(String(error))))
    worker.once('exit', code => this.failed(worker, new Error(`CLI worker exited (${code})`)))
    worker.on('message', (reply: Reply) => {
      if (this.worker !== worker) return
      const job = this.active.get(reply.id)
      if (!job) return
      this.active.delete(reply.id)
      job.cleanup()
      if ('error' in reply) job.reject(Object.assign(new Error(reply.error.message), reply.error))
      else if ('output' in reply) job.resolve(reply.output)
      this.dispatch()
    })
    this.worker = worker
    return worker
  }

  /** Keep the worker alive until cancelled children close. Terminating it sooner can orphan them. */
  stop(): Promise<void> | undefined {
    this.stopped = true
    const worker = this.worker
    if (!worker) return
    const exited = new Promise<void>(resolve => worker.once('exit', () => resolve()))
    const error = new Error('Desktop is shutting down')
    for (const job of [...this.queued, ...this.active.values()]) this.cancel(job, error)
    this.dispatch()
    return exited
  }
}

// The resolver is shared with plain Node, the CLI daemon and WSL. Only Desktop's
// Windows UI thread needs workers. A PR's five reads must not hold up version probes.
const windowsDesktop = process.platform === 'win32' && process.type === 'browser' && isMainThread
const probes = windowsDesktop ? new BackgroundExec(3) : undefined
const github = windowsDesktop ? new BackgroundExec(5) : undefined
export const runProbe = probes?.run ?? direct
export const runGithubRead = github?.run ?? direct

export function stopBackgroundExec(): Promise<unknown> | undefined {
  const work = [probes?.stop(), github?.stop()]
  if (work.some(Boolean)) return Promise.all(work)
}
