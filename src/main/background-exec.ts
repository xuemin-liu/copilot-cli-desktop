import { execFile, type ExecException } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { isMainThread, Worker } from 'node:worker_threads'
import type { GitProcessSpec, GitRunResult } from './git-process.js'

interface Options {
  env: NodeJS.ProcessEnv
  cwd?: string | undefined
  windowsHide: boolean
  timeout: number
  maxBuffer?: number
  signal?: AbortSignal
  closeStdin?: boolean
  windowsVerbatimArguments?: boolean
}
type Output = { stdout: string; stderr: string }
type RunFile = (file: string, args: string[], options: Options) => Promise<Output>
interface Command {
  id: number
  file: string
  args: string[]
  options: Omit<Options, 'signal'>
}
/** `output`: the caller listens to output as it arrives. The result holds it either way, so it is not sent twice for nothing. */
interface GitCommand { id: number; git: GitProcessSpec; output: boolean }
type Request = Command | GitCommand | { cancel: number } | { close: true }
/** The flag withdraws a launch that has not begun, even while the launch thread is inside Windows. */
export type Launch = Command & { cancelled: Int32Array }
export type GitLaunch = GitCommand & { cancelled: Int32Array }
/** What a helper says besides its one reply to each command. None of these ends a command. */
export type GitEvent =
  | { event: 'launching'; id: number }
  | { event: 'output'; id: number; stream: 'stdout' | 'stderr'; text: string }
  | { event: 'watchdog'; message: string }
type ErrorField = 'name' | 'message' | 'code' | 'killed' | 'signal' | 'cmd' | 'stdout' | 'stderr'
export type Reply = { id: number } & (
  | { output: Output }
  | { git: GitRunResult }
  | { cancelled: true }
  | { error: { [K in ErrorField]: ExecException[K] } }
)

interface Job {
  launch: Command
  resolve: (result: Output) => void
  reject: (error: Error) => void
  cleanup: () => void
  guard?: NodeJS.Timeout
}

export interface Executor {
  events: NodeJS.EventEmitter
  send: (request: Request) => void
  terminate: () => void
  ref?: () => void
  unref?: () => void
}

// Keep cancellation responsive while the launch thread is inside CreateProcessW.
// The flag can only be shared within the helper, not over Electron's process IPC.
export function launchThread(worker = new Worker(new URL('./background-exec-worker.js', import.meta.url))): Executor {
  const flags = new Map<number, Int32Array>()
  worker.on('message', (message: Reply | GitEvent) => { if (!('event' in message)) flags.delete(message.id) })
  return {
    events: worker,
    send(request) {
      if ('id' in request) {
        const cancelled = new Int32Array(new SharedArrayBuffer(4))
        worker.postMessage({ ...request, cancelled } satisfies Launch | GitLaunch)
        flags.set(request.id, cancelled)
        return
      }
      if ('cancel' in request) {
        const flag = flags.get(request.cancel)
        if (!flag || Atomics.exchange(flag, 0, 1)) return
      }
      worker.postMessage(request)
    },
    terminate: () => { void worker.terminate() },
    ref: () => worker.ref(),
    unref: () => worker.unref(),
  }
}

// Windows libuv launches inherit handles. Two concurrent CreateProcessW calls
// in one process can leak a pipe writer into an unrelated, long-lived child.
// Each queue needs a private handle table, also separate from Desktop's PTYs.
export function isolatedExecutor(serviceName = 'Background CLI'): Executor {
  const { utilityProcess } = createRequire(import.meta.url)('electron') as typeof import('electron')
  const entry = fileURLToPath(new URL('./background-exec-host.js', import.meta.url))
  const child = utilityProcess.fork(entry, [], { serviceName, stdio: 'ignore', execArgv: [] })
  return {
    events: child,
    send: request => child.postMessage(request),
    terminate() {
      if (!child.kill()) child.once('spawn', () => { child.kill() })
    },
  }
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
  private worker: Executor | undefined
  private sequence = 0
  private readonly queued = new Set<Job>()
  private readonly active = new Map<number, Job>()
  private stopped = false

  constructor(
    private readonly limit: number,
    private readonly createWorker: () => Executor = windowsDesktop ? isolatedExecutor : launchThread,
  ) {}

  readonly run: RunFile = (file, args, { signal, ...options }) => new Promise((resolve, reject) => {
    if (this.stopped) return reject(new Error('Desktop is shutting down'))
    signal?.throwIfAborted()
    const id = ++this.sequence
    const launch = { id, file, args: [...args], options: { ...options, env: { ...options.env } } }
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
    this.worker?.send({ cancel: job.launch.id })
  }

  private dispatch(): void {
    for (const job of this.queued) {
      if (this.active.size >= this.limit) break
      this.queued.delete(job)
      try {
        const worker = this.worker ?? this.start()
        worker.ref?.()
        worker.send(job.launch)
        this.active.set(job.launch.id, job)
        // Only dispatched work can indicate a stuck worker. Normal child timeouts run inside execFile.
        job.guard = setTimeout(() => this.unresponsive(worker), job.launch.options.timeout + 300_000).unref()
      } catch (error) {
        job.cleanup()
        job.reject(error as Error)
      }
    }
    if (!this.active.size) {
      if (this.stopped) this.worker?.terminate()
      else this.worker?.unref?.()
    }
  }

  private failed(worker: Executor, error: Error): void {
    if (this.worker !== worker) return
    this.worker = undefined
    for (const job of [...this.active.values(), ...this.queued]) {
      job.cleanup()
      job.reject(error)
    }
    this.active.clear()
    this.queued.clear()
  }

  private unresponsive(worker: Executor): void {
    if (this.worker !== worker) return
    // Cancellation itself needs a working event loop. Release all slots without replaying
    // requests, but give the worker a chance to kill its children before forcing it down.
    const error = new Error('CLI worker did not respond')
    for (const job of this.active.values()) this.cancel(job, error)
    this.failed(worker, error)
    worker.send({ close: true })
    const fallback = setTimeout(() => {
      worker.terminate()
      worker.unref?.()
    }, 5_000).unref()
    worker.events.once('exit', () => clearTimeout(fallback))
    worker.unref?.()
  }

  private start(): Executor {
    const worker = this.createWorker()
    worker.events.once('error', error => this.failed(worker, error instanceof Error ? error : new Error(String(error))))
    worker.events.once('exit', code => this.failed(worker, new Error(`CLI worker exited (${code})`)))
    worker.events.on('message', (reply: Reply) => {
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
    const exited = new Promise<void>(resolve => worker.events.once('exit', () => resolve()))
    const error = new Error('Desktop is shutting down')
    for (const job of [...this.queued, ...this.active.values()]) this.cancel(job, error)
    this.dispatch()
    return exited
  }
}

// The resolver is shared with plain Node, the CLI daemon and WSL. Only Desktop's
// Windows UI thread needs workers. A PR's five reads must not hold up version probes.
export const windowsDesktop = process.platform === 'win32' && process.type === 'browser' && isMainThread
const probes = windowsDesktop ? new BackgroundExec(3, () => isolatedExecutor('CLI discovery')) : undefined
const github = windowsDesktop ? new BackgroundExec(5, () => isolatedExecutor('GitHub reads')) : undefined
export const runProbe = probes?.run ?? direct
export const runGithubRead = github?.run ?? direct

export function stopBackgroundExec(): Promise<unknown> | undefined {
  const work = [probes?.stop(), github?.stop()]
  if (work.some(Boolean)) return Promise.all(work)
}
