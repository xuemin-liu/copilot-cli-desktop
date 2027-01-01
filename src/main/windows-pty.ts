import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import type { PtyLike, SpawnOptions } from './pty-backend.js'
import { hasConsoleClient, startWindowsProcessWatchdog, type ProcessWatchdogLease } from './windows-process-watchdog.js'

type Exit = { exitCode: number; signal?: number | undefined }
export type PtyRequest =
  | { start: { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number; passQueries?: true } }
  | { input: string } | { cols: number; rows: number } | { read: number } | { stop: 'console' | 'tree' }
export type PtyEvent = { ready: true } | { pid: number; consoleHost?: number | undefined; passesQueries?: boolean } | { output: string } | { exit: Exit } | { failed: string }

export interface PtyHost extends NodeJS.EventEmitter {
  readonly pid: number | undefined
  postMessage(message: PtyRequest): void
  kill(): boolean
}

function fork(): PtyHost {
  const { utilityProcess } = createRequire(import.meta.url)('electron') as typeof import('electron')
  return utilityProcess.fork(fileURLToPath(new URL('./windows-pty-host.js', import.meta.url)), [],
    { serviceName: 'Session terminal', stdio: 'ignore', execArgv: [] })
}

const active = new Map<PtyHost, () => Promise<void>>()
let quitting = false
export const hasWindowsPtys = (): boolean => active.size > 0

/** Only on final quit. An update that failed to install can still open new sessions. */
export async function stopWindowsPtys(): Promise<void> {
  quitting = true
  await Promise.all([...active.values()].map(stop => stop()))
}

/** The browser can end the job even while the helper is blocked in CreateProcess. */
export function spawnWindowsPty(file: string, args: string[], { cwd, env, cols, rows, signal, passQueries }: SpawnOptions,
  initialArgs?: () => string[], create = fork, arm = startWindowsProcessWatchdog): Promise<PtyLike> {
  signal?.throwIfAborted()
  if (quitting) throw new Error('Desktop is shutting down')
  const host = create()
  let job: ProcessWatchdogLease | undefined
  let consoleHost: number | undefined
  let terminal: PtyLike | undefined
  let failure: Error | undefined
  let ending = false
  let exited: Exit | undefined
  let complete = false
  let reaping = false
  let poll: NodeJS.Timeout | undefined
  const output = new Set<(chunk: string) => void>()
  const exits = new Set<(event: Exit) => void>()
  const early: string[] = []
  let resolve!: (pty: PtyLike) => void, reject!: (error: Error) => void
  const launched = new Promise<PtyLike>((ok, fail) => { resolve = ok; reject = fail })
  let finish!: () => void, reaped!: () => void
  const closed = new Promise<void>(done => { finish = done })
  const gone = new Promise<void>(done => { reaped = done })

  function fail(error: Error): void {
    if (failure || reaping) return
    failure = error
    clearTimeout(timer)
    clearTimeout(poll)
    if (!job?.terminate?.() && !host.kill()) host.once('spawn', () => host.kill())
  }
  const abort = (): void => fail(signal!.reason ?? new Error('Terminal startup cancelled'))
  let timer = setTimeout(() => fail(new Error('Terminal startup timed out')), 300_000).unref()
  function send(request: PtyRequest): void {
    if (failure || reaping || exited) return
    try { host.postMessage(request) } catch (error) { fail(error as Error) }
  }

  function stop(mode: 'tree' | 'console'): Promise<void> {
    if (!ending && !exited && !failure) {
      ending = true
      // There may be no reader when a launch is cancelled at handoff.
      if (!output.size) {
        send({ read: early.reduce((size, text) => size + text.length, 0) })
        early.length = 0
      }
      timer = setTimeout(() => fail(new Error('Terminal did not stop')), 10_000).unref()
      send({ stop: mode })
    }
    return closed
  }

  // A program started with start /b can still be using the console after the
  // shell's exit. Closing the owner now would also close that program's input.
  function reap(): void {
    if (reaping || failure) return
    clearTimeout(poll)
    if (!ending && !quitting && consoleHost) {
      try {
        if (hasConsoleClient(job!.members!(), consoleHost)) {
          poll = setTimeout(reap, 1_000).unref()
          return
        }
      } catch { /* The console can no longer be inspected. */ }
    }
    reaping = true
    job?.release()
    host.kill()
  }
  function deliver(chunk: string): void {
    for (const listener of output) listener(chunk)
    send({ read: chunk.length })
  }
  function notify(): void {
    if (!complete || !exited || early.length) return
    for (const listener of exits) listener(exited)
    exits.clear()
  }
  function handoff(pid: number, passesQueries: boolean | undefined): void {
    signal?.removeEventListener('abort', abort)
    clearTimeout(timer)
    terminal = {
      pid, closed, passesQueries,
      onData(listener) {
        output.add(listener)
        for (const chunk of early.splice(0)) deliver(chunk)
        notify()
      },
      onExit(listener) { exits.add(listener); notify() },
      write(input) { if (!ending) send({ input }) },
      resize(cols, rows) { if (!ending) send({ cols, rows }) },
      kill() { void stop('console') },
      dispose() { void stop('console') },
      stopTree: () => stop('tree'),
    }
    resolve(terminal)
  }

  host.on('message', (message: PtyEvent) => {
    if (failure || exited) return
    if ('ready' in message) {
      if (job) return
      try {
        if (!host.pid) throw new Error('Terminal helper exited during startup')
        job = arm(host.pid)
        if (!job.terminate || !job.members) throw new Error('Cannot protect the terminal with a Windows process job')
        signal?.throwIfAborted()
        const argv = initialArgs ? [...args, ...initialArgs()] : args
        send({ start: { file, args: argv, cwd, env: { ...env }, cols, rows, ...(passQueries ? { passQueries } : {}) } })
      } catch (error) { fail(error as Error) }
    } else if ('failed' in message) fail(new Error(message.failed))
    else if ('pid' in message) {
      consoleHost = message.consoleHost
      handoff(message.pid, message.passesQueries)
    }
    else if ('output' in message) {
      // Withhold credit until a listener consumes it. This also bounds early output.
      if (output.size || ending) deliver(message.output)
      else early.push(message.output)
    } else {
      clearTimeout(timer)
      exited = message.exit
      reap()
      if (!reaping) { complete = true; finish(); notify() }
    }
  })
  host.on('error', () => fail(new Error('Terminal helper failed')))
  host.once('exit', async () => {
    clearTimeout(timer)
    clearTimeout(poll)
    signal?.removeEventListener('abort', abort)
    if (!reaping) {
      failure ??= new Error('Terminal helper exited unexpectedly')
      job?.terminate?.()
      const deadline = performance.now() + 5_000
      try {
        while (job?.members?.().length && performance.now() < deadline) await delay(10)
      } catch { /* The job has already been terminated. */ } finally { job?.release() }
    }
    active.delete(host)
    reaped()
    if (!terminal) reject(failure ?? new Error('Terminal did not start'))
    else {
      exited ??= { exitCode: 1 }
      complete = true
      finish()
      notify()
    }
  })
  active.set(host, () => {
    if (exited) reap()
    else if (terminal) void stop('console')
    else fail(new Error('Desktop is shutting down'))
    return gone
  })
  signal?.addEventListener('abort', abort, { once: true })
  return launched
}
