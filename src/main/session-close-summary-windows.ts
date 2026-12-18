import { Worker } from 'node:worker_threads'

const PROBE_TIMEOUT_MS = 5_000
const MAX_QUEUED_PROBES = 32
let worker: Worker | undefined
let queue = Promise.resolve()
let queued = 0

/** Serialize native probes. A thread stuck in a Windows file query must exit before another is started. */
export function windowsOwnedStoreIds(cli: 'codex' | 'antigravity', root: string, pid: number, signal?: AbortSignal): Promise<string[] | null> {
  if (signal?.aborted || queued >= MAX_QUEUED_PROBES) return Promise.resolve(null)
  const deadline = AbortSignal.timeout(PROBE_TIMEOUT_MS)
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline
  queued++
  return new Promise(resolve => {
    const cancel = () => resolve(null)
    stop.addEventListener('abort', cancel, { once: true })
    queue = queue.then(async () => {
      try {
        if (stop.aborted || worker) return resolve(null)
        resolve(await probe(cli, root, pid, stop))
      } finally {
        queued--
        stop.removeEventListener('abort', cancel)
      }
    }).catch(() => resolve(null))
  })
}

function probe(cli: 'codex' | 'antigravity', root: string, pid: number, signal: AbortSignal): Promise<string[] | null> {
  return new Promise(resolve => {
    const active = new Worker(new URL('./session-close-summary-windows-worker.js', import.meta.url), {
      workerData: { cli, root, pid }, execArgv: [],
    })
    worker = active
    let result: string[] | null = null
    const cancel = () => {
      // Terminating a thread in native I/O can skip its handle cleanup.
      // Abandon the result and let the worker finish naturally, keeping the
      // slot occupied until it has actually exited.
      active.unref()
      resolve(null)
    }
    signal.addEventListener('abort', cancel, { once: true })
    active.once('message', value => { result = value })
    active.once('error', () => { result = null })
    active.once('exit', code => {
      worker = undefined
      signal.removeEventListener('abort', cancel)
      resolve(code === 0 && !signal.aborted ? result : null)
    })
    if (signal.aborted) cancel()
  })
}
