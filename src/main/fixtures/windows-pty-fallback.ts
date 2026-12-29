import { spawn, type ChildProcess } from 'node:child_process'

export class FallbackCheckError extends Error {}

export function spawnFallbackTarget(node: string, script = "process.once('disconnect', () => process.exit(1)); process.send('ready')"): ChildProcess {
  return spawn(node, ['-e', script], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
}

interface FallbackCheck {
  start(): ChildProcess
  koffi: Pick<typeof import('koffi').default, 'load'>
  killTree(pid: number): Promise<boolean>
  alive(pid: number): boolean
  created(pid: number): bigint | undefined
  confirmGone(pid: number): Promise<void>
  readinessMs?: number
  cleanupMs?: number
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code && /^[A-Z][A-Z0-9_]{0,31}$/.test(code) ? code : 'UNKNOWN'
}

async function within(event: Promise<void>, ms: number, message: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([event, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new FallbackCheckError(message)), ms)
    })])
  } finally { clearTimeout(timer) }
}

/** Only the Electron browser process exercises the PowerShell path. Keep its target lifecycle testable in Node. */
export async function checkFallbackTarget(check: FallbackCheck): Promise<void> {
  const { koffi, readinessMs = 20_000, cleanupMs = 20_000 } = check
  let child: ChildProcess
  try { child = check.start() }
  catch (error) { throw new FallbackCheckError('fallback spawn failed ' + errorCode(error)) }

  let exited = false
  const exit = new Promise<void>(resolve => child.once('exit', () => { exited = true; resolve() }))
  const ready = new Promise<void>((resolve, reject) => {
    child.on('error', error => reject(new FallbackCheckError('fallback spawn failed ' + errorCode(error))))
    child.once('exit', () => reject(new FallbackCheckError('fallback child exited before readiness')))
    child.on('message', message => { if (message === 'ready') resolve() })
  })

  const failures: string[] = []
  try {
    await within(ready, readinessMs, 'fallback readiness timeout')
    const pid = child.pid
    if (!pid || exited || child.exitCode !== null || child.signalCode !== null || !check.alive(pid)) {
      throw new FallbackCheckError('fallback child unavailable at readiness')
    }
    const load = koffi.load
    let calls = 0
    let stopped: boolean | undefined
    const requested = Date.now()
    try {
      koffi.load = () => { calls++; throw new Error('Native library unavailable') }
      stopped = await check.killTree(pid)
    } catch { /* Report only the stage and safe observations below. */ }
    finally { koffi.load = load }

    if (!stopped || !calls) {
      const elapsed = Date.now() - requested
      const alive = check.alive(pid)
      let createdOffsetMs: number | undefined
      if (alive && !exited) try {
        // Windows FILETIME is in 100 ns ticks since 1601. Our request slightly precedes the internal one.
        const created = check.created(pid)
        if (created !== undefined) createdOffsetMs = Number(created / 10_000n - 11_644_473_600_000n) - requested
      } catch { /* Diagnostics must not replace the failure. */ }
      const reason = !calls ? 'native lookup not exercised' : stopped === false ? 'returned false' : 'threw'
      throw new FallbackCheckError('fallback ' + reason + ' ' + JSON.stringify({
        elapsed, alive, exitCode: child.exitCode, signal: child.signalCode, calls, createdOffsetMs,
      }))
    }
    await within(exit, cleanupMs, 'fallback child did not exit')
    try { await check.confirmGone(pid) }
    catch { throw new FallbackCheckError('fallback child still running') }
  } catch (error) {
    failures.push(error instanceof FallbackCheckError ? error.message : 'unexpected fallback check failure')
  } finally {
    if (child.pid && !exited) {
      // The OS can report the process gone before Node delivers exit. Only the event confirms cleanup.
      try { child.kill() } catch { /* Still wait for exit. */ }
      try { await within(exit, cleanupMs, 'fallback cleanup unconfirmed') }
      catch { failures.push('fallback cleanup unconfirmed') }
    }
  }
  if (failures.length) throw new FallbackCheckError(failures.join(', '))
}
