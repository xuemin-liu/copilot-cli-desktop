import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { PassThrough, type Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { windowsDesktop } from './background-exec.js'
import { detachedGroup, killProcessTree, startProcessWatchdog } from './process-tree.js'
import { reportWindowsProcessWatchdogFailure } from './windows-process-watchdog.js'

/**
 * A CLI that Desktop talks to over its input and output, such as `codex app-server`.
 *
 * Starting a process blocks its caller until Windows has created it, which can take seconds, and all of Desktop's windows are
 * drawn by the thread that would wait. So the Windows Desktop starts each of these in a helper process of its own. One helper
 * serves one conversation: no other launch can then hold up its input, output or end, and no other child inherits its pipes.
 */
export interface PipedCommand {
  file: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  /** Read and discard what it writes to stderr, instead of giving it none. */
  drainStderr?: boolean
  /** For a program that only prints: its input is closed at once, and `stdout` also carries what it writes to stderr. */
  printsOnly?: boolean
  /** Close its input at once, and keep what it writes to stderr out of `stdout`. */
  noInput?: boolean
}

export interface PipedProcess {
  /** Ends when nothing more can come: the program closed it, could not start, stopped taking input, or is being ended. */
  readonly stdout: Readable
  /** Rejects when the program could not be started. A caller's time limits count from here. */
  readonly started: Promise<void>
  /** Also resolves when the program never started. */
  readonly exited: Promise<void>
  write(text: string): void
  /** Close its input, give it time to exit by itself, and only then end it with everything it started. `stop` cuts the wait short. */
  finish(graceMs: number): Promise<void>
  /** End it and everything it started. */
  stop(): Promise<void>
}

/** Run it as a child of the calling process. */
export function startPipedProcessHere({ file, args, cwd, env, drainStderr, printsOnly, noInput }: PipedCommand): PipedProcess {
  const child = spawn(file, args, {
    cwd, env, windowsHide: true, detached: detachedGroup(), stdio: ['pipe', 'pipe', drainStderr || printsOnly ? 'pipe' : 'ignore'],
  })
  const watchdog = child.pid ? startProcessWatchdog(child.pid) : null
  const stdin = child.stdin!, outputs = printsOnly ? [child.stdout!, child.stderr!] : [child.stdout!]
  const stdout = new PassThrough()
  const close = (): void => { if (stdout.writable) stdout.end() }
  // Keep reading after nobody listens any more, or a program that still writes could never finish.
  const open = new Set(outputs)
  for (const output of outputs) {
    output.on('data', (chunk: Buffer) => { if (stdout.writable) stdout.write(chunk) })
    for (const event of ['end', 'close', 'error']) output.on(event, () => { open.delete(output); if (!open.size) close() })
  }
  // A program that only prints may exit without having read its input.
  stdin.on('error', () => { if (!printsOnly && !noInput) close() })
  if (printsOnly || noInput) stdin.end()
  if (!printsOnly) child.stderr?.resume()

  const started = new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve)
    child.on('error', error => {
      // Also emitted when a kill fails while the program runs.
      if (child.pid !== undefined) return
      reject(error)
      close()
    })
  })
  started.catch(() => {})
  const exited = new Promise<void>(resolve => {
    child.once('exit', () => { if (!printsOnly) watchdog?.release(); resolve() })
    started.catch(() => resolve())
  })
  // Something that a print-only program started can go on printing after it.
  if (printsOnly) child.once('close', () => watchdog?.release())
  const alive = (): boolean => child.pid !== undefined && child.exitCode === null && child.signalCode === null

  let cutShort = (): void => {}
  let stopping: Promise<void> | undefined
  const stop = (): Promise<void> => {
    cutShort()
    return stopping ??= (async () => {
      // Outside Windows its group can outlive it, and does while a print-only program's output is open. On Windows the ID of
      // an exited program says nothing about what it started.
      const left = alive() || (printsOnly && process.platform !== 'win32' && child.pid !== undefined && open.size > 0)
      close()
      stdin.destroy()
      for (const output of outputs) output.destroy()
      try {
        if (left) await killProcessTree(child.pid!)
      } finally { watchdog?.release() }
    })()
  }
  return {
    stdout, started, exited, stop,
    write: text => { if (stdin.writable) stdin.write(text) },
    async finish(graceMs) {
      close()
      if (alive() && !stopping) {
        if (stdin.writable) stdin.end()
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, graceMs)
          cutShort = () => { clearTimeout(timer); resolve() }
          void exited.then(cutShort)
        })
      }
      await stop()
    },
  }
}

/** What Desktop asks of a helper. */
export type PipedRequest = { start: PipedCommand } | { input: string } | { finish: number } | { stop: true }
/** What a helper says. After `failed`, `stopped`, or an exit nobody asked for with all output sent, it has nothing more to do. */
export type PipedEvent =
  | { event: 'started' | 'closed' | 'exited' | 'stopped' }
  | { event: 'output'; chunk: Uint8Array }
  | { event: 'failed'; error: { message: string; code?: string | undefined } }
  | { event: 'watchdog'; message: string }

export interface PipedHelper {
  events: NodeJS.EventEmitter
  send(request: PipedRequest): void
  terminate(): void
}

function forkHelper(): PipedHelper {
  const { utilityProcess } = createRequire(import.meta.url)('electron') as typeof import('electron')
  const entry = fileURLToPath(new URL('./piped-process-host.js', import.meta.url))
  const child = utilityProcess.fork(entry, [], { serviceName: 'CLI conversation', stdio: 'ignore', execArgv: [] })
  return {
    events: child,
    send: request => child.postMessage(request),
    terminate() { if (!child.kill()) child.once('spawn', () => { child.kill() }) },
  }
}

/** How long a helper may take to start its program. Windows alone can take many seconds. */
const START_LIMIT_MS = 300_000
/** How long it may take to end it, on top of the time the caller gives the program. */
const STOP_LIMIT_MS = 60_000

/** Helpers that have not exited yet, for Desktop's own end. */
const running = new Map<PipedHelper, Promise<void>>()
let shuttingDown = false

/** Run it in a helper process of its own. Nothing is ever started twice, so what a lost helper was doing is lost. */
export function startPipedProcessInHelper(command: PipedCommand, createHelper: () => PipedHelper = forkHelper): PipedProcess {
  if (shuttingDown) throw new Error('Desktop is shutting down')
  const helper = createHelper()
  const stdout = new PassThrough()
  const close = (): void => { if (stdout.writable) stdout.end() }
  let begun = false, ended = false, closed = false
  let over = false
  let stopLimit: number | undefined
  let guard: NodeJS.Timeout | undefined
  const limit = (ms: number): void => {
    clearTimeout(guard)
    guard = setTimeout(() => helper.terminate(), ms).unref()
  }
  let onStarted!: () => void, onFailed!: (error: Error) => void, onExited!: () => void, onOver!: () => void
  const started = new Promise<void>((resolve, reject) => { onStarted = resolve; onFailed = reject })
  started.catch(() => {})
  const exited = new Promise<void>(resolve => { onExited = resolve })
  const done = new Promise<void>(resolve => { onOver = resolve })
  /** Its program is gone, or the helper itself is, and Windows has then ended the program. */
  const settle = (error: Error): void => {
    if (over) return
    over = true
    clearTimeout(guard)
    close()
    // Without effect when it did start.
    onFailed(error)
    onExited()
    onOver()
  }

  const gone = new Promise<void>(resolve => helper.events.once('exit', () => {
    running.delete(helper)
    settle(new Error('The CLI helper stopped'))
    resolve()
  }))
  running.set(helper, gone)
  // A helper that reports an error may still be running its program: its exit settles everything.
  helper.events.on('error', () => helper.terminate())
  helper.events.on('message', (message: PipedEvent) => {
    if (message.event === 'watchdog') return reportWindowsProcessWatchdogFailure(message.message)
    if (over) return
    switch (message.event) {
      case 'started':
        begun = true
        if (stopLimit === undefined) clearTimeout(guard)
        else limit(stopLimit)
        return onStarted()
      case 'output':
        if (stdout.writable) stdout.write(Buffer.from(message.chunk.buffer, message.chunk.byteOffset, message.chunk.byteLength))
        return
      case 'closed': closed = true; close(); break
      case 'exited': ended = true; onExited(); break
      case 'failed': settle(Object.assign(new Error(message.error.message), message.error)); break
      case 'stopped': settle(new Error('The program was stopped')); break
    }
    // While it is being stopped, its exit does not mean that everything it started is gone. `stopped` does.
    if (closed && ended && stopLimit === undefined) settle(new Error('The program exited'))
    // Not before its last message is here. It has no reason to exit by itself.
    if (over) helper.terminate()
  })
  helper.send({ start: { ...command, args: [...command.args], env: { ...command.env } } })
  limit(START_LIMIT_MS)

  const end = (request: PipedRequest, ms: number): Promise<void> => {
    close()
    if (!over) {
      helper.send(request)
      stopLimit = ms
      // Until the launch is over the helper cannot answer, so the time it may take for that still counts.
      if (begun) limit(ms)
    }
    return done
  }
  return {
    stdout, started, exited,
    write: text => { if (!over) helper.send({ input: text }) },
    finish: graceMs => end({ finish: graceMs }, graceMs + STOP_LIMIT_MS),
    stop: () => end({ stop: true }, STOP_LIMIT_MS),
  }
}

/** Only the Windows Desktop's UI thread needs the helper. */
export const startPipedProcess: (command: PipedCommand) => PipedProcess = windowsDesktop ? command => startPipedProcessInHelper(command) : startPipedProcessHere

/** End every helper and what it runs, and start no more. Call it last, when nothing needs a CLI's answer any more. */
export function stopPipedProcesses(): Promise<unknown> | undefined {
  shuttingDown = true
  if (!running.size) return
  const exits = [...running.values()]
  for (const helper of running.keys()) helper.terminate()
  return Promise.all(exits)
}
