import { fork } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import {
  sanitizeWindowsOwnershipDiagnosticReason,
  type WindowsOwnershipDiagnosticReason,
  type WindowsStoreProbeOutcome,
} from './session-close-summary-windows-retry.js'

export interface WindowsStoreProbe {
  cli: 'codex' | 'antigravity'
  root: string
  /** Antigravity only: the folder of its per-session presence locks. */
  presenceRoot?: string
  pid: number
}

interface ProbeHelper {
  events: EventEmitter
  send(request: WindowsStoreProbe): void
  kill(): void
}

const PROBE_TIMEOUT_MS = 10_000
const MAX_QUEUED_PROBES = 32
const shutdown = new AbortController()
let helper: ProbeHelper | undefined
let queue = Promise.resolve()
let queued = 0

/** Kill even an idle utility process when the app quits. */
export function stopWindowsCloseSummaryProbes(): void {
  shutdown.abort()
  helper?.kill()
}

/** Serialize native probes. A canceled helper is reaped before its replacement starts. */
export function windowsOwnedStoreIds(
  cli: WindowsStoreProbe['cli'],
  root: string,
  pid: number,
  signal?: AbortSignal,
  onDiagnostic?: (reason: WindowsOwnershipDiagnosticReason) => void,
  presenceRoot?: string,
): Promise<string[] | null> {
  if (shutdown.signal.aborted || signal?.aborted) return Promise.resolve(null)
  if (queued >= MAX_QUEUED_PROBES) {
    onDiagnostic?.('probe-queue-full')
    return Promise.resolve(null)
  }
  const deadline = new AbortController()
  const stop = AbortSignal.any([shutdown.signal, deadline.signal, ...(signal ? [signal] : [])])
  queued++
  return new Promise(resolve => {
    let settled = false
    // A waiting caller needs its own live deadline, including while a canceled
    // utility process is exiting.
    const timer = setTimeout(() => deadline.abort(), PROBE_TIMEOUT_MS)
    const settle = (value: string[] | null, reason?: WindowsOwnershipDiagnosticReason) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      stop.removeEventListener('abort', cancel)
      if (reason && !shutdown.signal.aborted && !signal?.aborted) onDiagnostic?.(reason)
      resolve(value)
    }
    const cancel = () => settle(null, deadline.signal.aborted && !shutdown.signal.aborted && !signal?.aborted ? 'probe-timeout' : undefined)
    stop.addEventListener('abort', cancel, { once: true })
    queue = queue.then(async () => {
      try {
        if (stop.aborted) return cancel()
        const outcome = await probe({ cli, root, pid, ...(presenceRoot ? { presenceRoot } : {}) }, stop)
        settle(outcome.ids, outcome.reason)
      } finally {
        queued--
      }
    }).catch(() => settle(null, 'probe-error'))
  })
}

function spawnHelper(): ProbeHelper {
  const modulePath = fileURLToPath(new URL('./session-close-summary-windows-probe.js', import.meta.url))
  const events = new EventEmitter()
  // Electron disables RunAsNode in the packaged app. Utility processes run
  // the native calls outside its Node environment and can be killed even
  // when a file query is stuck, including during application shutdown.
  if (process.versions.electron) {
    const { utilityProcess } = createRequire(import.meta.url)('electron') as typeof import('electron')
    const child = utilityProcess.fork(modulePath, [], { serviceName: 'Session summary ownership', stdio: 'ignore', execArgv: [] })
    child.on('message', result => events.emit('message', result))
    child.once('exit', () => events.emit('exit'))
    child.on('error', () => { /* The utility process emits exit after a fatal error. */ })
    let stopping = false
    return { events, send: request => child.postMessage(request), kill() {
      if (stopping) return
      stopping = true
      // A cancel can arrive before the process has emitted spawn.
      if (!child.kill()) child.once('spawn', () => { child.kill() })
    } }
  }
  // Plain Node runs the same helper for integration tests and diagnostics.
  const child = fork(modulePath, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, execArgv: [] })
  child.on('message', result => events.emit('message', result))
  child.once('close', () => events.emit('exit'))
  child.on('error', () => { /* close also reports a failed spawn */ })
  child.unref()
  child.channel?.unref()
  return { events, send: request => { child.send(request, error => { if (error) child.kill() }) }, kill() { child.kill() } }
}

function probe(request: WindowsStoreProbe, signal: AbortSignal): Promise<WindowsStoreProbeOutcome> {
  return new Promise(resolve => {
    if (!helper) {
      const created = spawnHelper()
      created.events.once('exit', () => { if (helper === created) helper = undefined })
      helper = created
    }
    const active = helper
    const finish = (result: WindowsStoreProbeOutcome) => {
      signal.removeEventListener('abort', cancel)
      active.events.removeListener('message', received)
      active.events.removeListener('exit', exited)
      resolve(signal.aborted ? { ids: null } : result)
    }
    const received = (message: unknown) => {
      // Ignore a late reply from a helper we are killing. The next probe must
      // wait for its actual exit, never accept evidence from a canceled probe.
      if (signal.aborted) return
      const payload = message && typeof message === 'object' ? message as { ids?: unknown; reason?: unknown } : {}
      const ids = Array.isArray(payload.ids) && payload.ids.every(entry => typeof entry === 'string') ? payload.ids : null
      const reason = sanitizeWindowsOwnershipDiagnosticReason(payload.reason)
      finish(ids === null ? { ids: null, reason: reason ?? 'probe-error' } : { ids, ...(reason ? { reason } : {}) })
    }
    const exited = () => finish({ ids: null, reason: 'helper-exited' })
    const cancel = () => active.kill()
    signal.addEventListener('abort', cancel, { once: true })
    active.events.on('message', received)
    active.events.once('exit', exited)
    if (signal.aborted) return cancel()
    try { active.send(request) } catch { cancel() }
  })
}
