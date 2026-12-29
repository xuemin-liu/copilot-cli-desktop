import type { ProcessIdentity } from '../windows-process-watchdog.js'

type Inventory = () => Map<number, ProcessIdentity[]>
type Process = ProcessIdentity & { parent: number }
type Role = 'shell' | 'console' | 'other'

export class ConsoleCheckError extends Error {}

function snapshot(read: Inventory, stage: string): Map<number, Process> {
  const result = new Map<number, Process>()
  try {
    for (const [parent, children] of read()) {
      for (const { pid, created } of children) {
        if (!Number.isInteger(pid) || pid < 0 || typeof created !== 'bigint' || created < 0n) {
          throw new ConsoleCheckError(stage + ': invalid process identity')
        }
        if (result.has(pid)) throw new ConsoleCheckError(stage + ': duplicate process')
        result.set(pid, { parent, pid, created })
      }
    }
  } catch (error) {
    if (error instanceof ConsoleCheckError) throw error
    throw new ConsoleCheckError(stage + ': process inventory unavailable')
  }
  return result
}

/** Track the original children of this helper, even if a PID is reused after exit. */
export function observeConsole(browserPid: number, shellPid: number, read: Inventory,
  hasClient: (members: readonly number[], host: number) => boolean) {
  const initial = snapshot(read, 'console capture')
  const browser = initial.get(browserPid)
  if (!browser || browser.created <= 0n) throw new ConsoleCheckError('console capture: missing browser')
  const shell = initial.get(shellPid)
  if (!shell || shell === browser) throw new ConsoleCheckError('console capture: missing shell')
  const helper = initial.get(shell.parent)
  if (!helper || helper === browser || helper.parent !== browserPid || helper.created < browser.created) {
    throw new ConsoleCheckError('console capture: invalid helper')
  }
  if (shell.created < helper.created) throw new ConsoleCheckError('console capture: shell predates helper')

  const tracked: (ProcessIdentity & { role: Role })[] = []
  let stale = 0
  let hosts = 0
  for (const child of initial.values()) {
    if (child.parent !== helper.pid) continue
    // A previous holder of the helper PID may have left children of its own.
    if (child.created < helper.created) { stale++; continue }
    if (child === browser) throw new ConsoleCheckError('console capture: invalid ancestry')
    let role: Role = 'shell'
    if (child !== shell) {
      try { role = hasClient([child.pid, shellPid], child.pid) ? 'console' : 'other' }
      catch { throw new ConsoleCheckError('console capture: console query failed') }
      if (role === 'console') hosts++
    }
    tracked.push({ pid: child.pid, created: child.created, role })
  }
  if (hosts !== 1) throw new ConsoleCheckError('console capture: expected one host, found ' + hosts)

  let remaining = { shell: 0, console: 0, other: 0 }
  return {
    gone(): boolean {
      const current = snapshot(read, 'console cleanup')
      // A missing helper group alone cannot establish cleanup. Check the live
      // browser as a positive control, then look up each child across all parents.
      if (current.get(browserPid)?.created !== browser.created) {
        throw new ConsoleCheckError('console cleanup: browser identity missing or changed')
      }
      remaining = { shell: 0, console: 0, other: 0 }
      for (const { pid, created, role } of tracked) {
        if (current.get(pid)?.created === created) remaining[role]++
      }
      return remaining.shell + remaining.console + remaining.other === 0
    },
    failure: () => 'console host left behind ' + JSON.stringify({ ...remaining, stale }),
  }
}
