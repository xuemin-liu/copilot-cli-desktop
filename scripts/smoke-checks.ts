import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { findPosixExecutable } from '../src/main/posix-executables.js'
import { ownedProcessIds } from '../src/main/process-tree.js'
import { enrollDescendants, windowsProcessInventory } from '../src/main/windows-process-watchdog.js'
import type { PtySession, PtySessionExit } from '../src/main/pty-session.js'
import { defaultExecFile, type ExecFileFn, resolveCopilotBinary } from '../src/main/resolve-copilot.js'
import { checkEnvironment } from './check-conversation.js'

// Only these messages are safe to print. The resolver, PTY and filesystem can all include private paths or output.
export class SmokeFailure extends Error {}
export const describeFailure = (error: unknown) => error instanceof SmokeFailure ? error.message : 'Check failed.'

export function requireCli(args: string[]): boolean {
  if (args[0] === '--') args = args.slice(1)
  if (!args.length) return false
  if (args.length === 1 && args[0] === '--require-cli') return true
  throw new SmokeFailure('Usage: pnpm smoke [--require-cli]')
}

export async function inSmokeWorkspace<T>(check: (env: NodeJS.ProcessEnv, cwd: string) => Promise<T>,
  cleanup = (root: string) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })): Promise<T> {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'desktop-smoke-'))
  let passed = false
  try {
    const env = await checkEnvironment(root, 'http://127.0.0.1:1/v1', 'smoke-model')
    const cwd = join(root, 'project')
    const temp = join(root, 'tmp')
    await mkdir(temp)
    await mkdir(cwd)
    for (const key of Object.keys(env)) if (/^(temp|tmp|tmpdir)$/i.test(key)) delete env[key]
    Object.assign(env, { TEMP: temp, TMP: temp, TMPDIR: temp })
    await writeFile(join(env.COPILOT_HOME!, 'config.json'), JSON.stringify({ trustedFolders: [cwd] }))
    const result = await check(env, cwd)
    passed = true
    return result
  } finally {
    try { await cleanup(root) }
    catch { if (passed) throw new SmokeFailure('Temporary profile cleanup failed.') }
  }
}

// gh copilot can install a CLI even for --version. Only the best-effort PTY check permits that fallback.
export async function resolveSmokeCli(env: NodeJS.ProcessEnv, cwd: string, allowWrapper: boolean,
  exec: ExecFileFn = defaultExecFile, find = findPosixExecutable, platform = process.platform) {
  const probe: ExecFileFn = async (file, args, options) => {
    if (!allowWrapper && (args[0] === 'gh' || args[0] === 'copilot' && args[1] === '--' || /(^|[\\/])gh(?:\.exe)?$/i.test(file))) {
      throw Object.assign(new Error('Wrapper disabled'), { code: 1 })
    }
    return exec(file, args, { ...options, cwd: options.cwd ?? cwd })
  }
  try {
    const resolved = await resolveCopilotBinary(env, probe, platform, undefined, undefined,
      (name, paths) => !allowWrapper && name === 'gh' ? Promise.resolve(null) : find(name, paths))
    return resolved.version && (allowWrapper || resolved.kind === 'direct') ? resolved : null
  } catch { throw new SmokeFailure('CLI discovery failed.') }
}

export async function controllerPreflight(statePath: string, discover: () => Promise<boolean>): Promise<string> {
  try {
    await lstat(statePath)
    return 'Controller state entry exists. Skipping CLI discovery.'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new SmokeFailure('Cannot check the controller state entry.')
  }
  const cli = await discover() ? 'available' : 'not found or unusable'
  return 'No controller state entry. Direct CLI ' + cli + '. Controller lifecycle was not tested.'
}

type Terminal = Pick<PtySession, 'start' | 'cancelStart' | 'stop' | 'processId' | 'idleCopilotPrompt'> & {
  once(name: 'exit', listener: (event: PtySessionExit) => void): void
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw new SmokeFailure('Cannot check the CLI process.')
  }
}

async function bounded(task: Promise<void>, ms: number, stage: 'startup' | 'shutdown'): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  try {
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new SmokeFailure('CLI ' + stage + ' timed out.')), ms)
    })
    await Promise.race([task, limit])
  } catch (error) {
    if (error instanceof SmokeFailure) throw error
    throw new SmokeFailure('CLI ' + stage + ' failed.')
  } finally { clearTimeout(timer) }
}

// Use the same numerical inventory as the Windows PTY watchdog. This also works in a new
// profile without starting PowerShell or depending on its CIM provider.
export function windowsTerminalTree(pid: number, inventory = windowsProcessInventory()): Set<number> {
  const tree = new Set<number>()
  for (const children of inventory.values()) {
    const root = children.find(entry => entry.pid === pid)
    if (!root) continue
    tree.add(pid)
    enrollDescendants(root, () => true, () => inventory, child => {
      if (tree.has(child.pid)) return false
      tree.add(child.pid)
      return true
    })
    break
  }
  return tree
}

async function terminalTree(pid: number) {
  return process.platform === 'win32' ? windowsTerminalTree(pid) : ownedProcessIds(pid)
}

export async function checkTerminal(session: Terminal, strict: boolean, {
  launchMs = 30_000, promptMs = 60_000, redrawMs = 3_000, sampleMs = 2_000, stopMs = 15_000,
  snapshot = terminalTree, running = alive,
} = {}): Promise<void> {
  let exited = false, expected = false
  session.once('exit', (event: PtySessionExit) => { exited = true; expected = event.expected })
  const tree = new Set<number>()
  let started = false, ready = false
  try {
    await bounded(session.start(), launchMs, 'startup')
    const pid = session.processId
    if (exited || pid === null || pid <= 1) throw new SmokeFailure('CLI exited during startup.')
    started = true
    const checkLive = () => {
      if (exited || session.processId !== pid || !running(pid)) throw new SmokeFailure('CLI exited before shutdown.')
    }
    const waitForPrompt = async (end: number, message: string) => {
      while (session.idleCopilotPrompt !== 'empty') {
        checkLive()
        if (performance.now() >= end) throw new SmokeFailure(message)
        await delay(50)
      }
    }
    const deadline = performance.now() + promptMs
    if (strict) await waitForPrompt(deadline, 'No idle Copilot prompt.')
    else await delay(sampleMs)
    let settleBy: number | undefined
    for (;;) {
      checkLive()
      let current: Set<number>
      try { current = await snapshot(pid) }
      catch { throw new SmokeFailure('Cannot read the CLI process tree.') }
      checkLive()
      if (!current.has(pid)) throw new SmokeFailure('Cannot verify the CLI process tree.')
      for (const child of current) tree.add(child)
      if (!strict || session.idleCopilotPrompt === 'empty') break
      // The idle banner can repaint while taking the snapshot. Give even a cold start
      // one grace period, and include children started during a repaint in the next pass.
      settleBy ??= Math.max(deadline, performance.now() + redrawMs)
      await waitForPrompt(settleBy, 'Lost the idle Copilot prompt.')
    }
    // On Windows node-pty can deliver the exit a second late and then label it expected.
    // Check the OS immediately before stop, with no asynchronous work in between.
    checkLive()
    ready = true
  } finally {
    if (!started) session.cancelStart()
    try {
      await bounded(session.stop(), stopMs, 'shutdown')
    } catch (error) {
      if (ready) throw error
    }
  }
  if (!expected || session.processId !== null) throw new SmokeFailure('CLI shutdown was not confirmed.')
  const end = performance.now() + stopMs
  while ([...tree].some(running)) {
    if (performance.now() >= end) throw new SmokeFailure('CLI processes remained after shutdown.')
    await delay(100)
  }
}
