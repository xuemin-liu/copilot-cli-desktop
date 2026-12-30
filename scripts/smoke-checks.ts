import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { findPosixExecutable } from '../src/main/posix-executables.js'
import { ownedProcessIds } from '../src/main/process-tree.js'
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
  const resolved = await resolveCopilotBinary(env, probe, platform, undefined, undefined,
    (name, paths) => !allowWrapper && name === 'gh' ? Promise.resolve(null) : find(name, paths))
  return resolved.version && (allowWrapper || resolved.kind === 'direct') ? resolved : null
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

async function bounded<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new SmokeFailure(label)), ms)
    })
    return await Promise.race([task, limit])
  } finally { clearTimeout(timer) }
}

export async function checkTerminal(session: Terminal, strict: boolean, {
  launchMs = 30_000, promptMs = 60_000, sampleMs = 2_000, stopMs = 15_000,
  snapshot = ownedProcessIds, running = alive,
} = {}): Promise<void> {
  let exited = false, expected = false
  session.once('exit', (event: PtySessionExit) => { exited = true; expected = event.expected })
  let pid: number | null = null
  let tree = new Set<number>()
  let ready = false
  try {
    await bounded(session.start(), launchMs, 'CLI startup timed out.')
    pid = session.processId
    if (exited || pid === null || pid <= 1) throw new SmokeFailure('CLI exited during startup.')
    if (strict) {
      const end = performance.now() + promptMs
      while (!exited && session.idleCopilotPrompt !== 'empty') {
        if (performance.now() >= end) throw new SmokeFailure('No idle Copilot prompt.')
        await delay(100)
      }
    } else await delay(sampleMs)
    if (exited) throw new SmokeFailure('CLI exited before shutdown.')
    tree = await snapshot(pid)
    if (!tree.has(pid)) throw new SmokeFailure('Cannot verify the CLI process tree.')
    // On Windows node-pty can deliver the exit a second late and then label it expected.
    // Check the OS immediately before stop, with no asynchronous work in between.
    if (exited || session.processId !== pid || !running(pid)) throw new SmokeFailure('CLI exited before shutdown.')
    if (strict && session.idleCopilotPrompt !== 'empty') throw new SmokeFailure('Lost the idle Copilot prompt.')
    ready = true
  } finally {
    if (!pid) session.cancelStart()
    try {
      await bounded(session.stop(), stopMs, 'CLI shutdown timed out.')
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
