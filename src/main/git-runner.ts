import { execFile, spawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'
import { posix, win32 } from 'node:path'
import { hostPath } from './host-path.js'
import { runProbe } from './background-exec.js'
import { POSIX_PROBE_DIRECTORY, findPosixExecutable } from './posix-executables.js'
import { assertGitArgument, buildGitEnvironment, DISABLE_HOOK_EVENTS, gitArgsPrefix, gitCommandIndex } from './git-env.js'
import type { GitCommandKind, GitEnvironmentOptions } from './git-env.js'
import { isSupportedGitVersion, parseGitVersion } from './git-parse.js'
import type { GitVersion } from './git-parse.js'
import { isLocalFilesystemPath } from './external-targets.js'
import { findWindowsExecutable, windowsSystemDirectory, windowsSystemExecutable } from './resolve-copilot.js'
import { detachedGroup, killProcessTree, startProcessWatchdog } from './process-tree.js'
import type { ProcessWatchdogLease } from './windows-process-watchdog.js'

export class GitUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GitUnavailableError'
  }
}

export interface GitExecutable {
  /** Absolute path to `git.exe`. The bare name `git` is never spawned. */
  path: string
  version: GitVersion
  supported: boolean
}

const VERSION_PROBE_TIMEOUT_MS = 8_000

async function probeGitVersion(path: string, env: NodeJS.ProcessEnv): Promise<GitVersion | null> {
  // The working directory is System32 (or the root folder), never a workspace, so a planted `git.exe` cannot win a lookup.
  const cwd = process.platform === 'win32' ? windowsSystemDirectory(env) : POSIX_PROBE_DIRECTORY
  const result = await runProbe(path, ['--version'], {
    cwd, env: buildGitEnvironment(env), timeout: VERSION_PROBE_TIMEOUT_MS, windowsHide: true,
  }).catch(() => null)
  return result ? parseGitVersion(result.stdout) : null
}

export interface ResolveGitOptions {
  env?: NodeJS.ProcessEnv
  findExecutable?: (command: string, env: NodeJS.ProcessEnv) => Promise<string | null>
  probeVersion?: (path: string, env: NodeJS.ProcessEnv) => Promise<GitVersion | null>
  platform?: NodeJS.Platform
  /** macOS: whether the Command Line Tools (or Xcode) are installed. */
  hasDeveloperTools?: () => Promise<boolean>
}

/** On macOS, /usr/bin/git is a stub that opens an installer dialog when the Command Line Tools are missing. */
export const MACOS_GIT_STUB = '/usr/bin/git'

function macDeveloperToolsInstalled(): Promise<boolean> {
  return new Promise(resolve => {
    execFile('/usr/bin/xcode-select', ['-p'], { cwd: POSIX_PROBE_DIRECTORY, timeout: VERSION_PROBE_TIMEOUT_MS }, (error, stdout) => resolve(!error && String(stdout).trim().length > 0))
  })
}

/** Locate one absolute Git executable without searching any workspace folder. */
export async function resolveGitExecutable(options: ResolveGitOptions = {}): Promise<GitExecutable | null> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const probe = options.probeVersion ?? probeGitVersion
  if (platform !== 'win32') return resolvePosixGit(env, platform, options, probe)
  const find = options.findExecutable ?? ((command, environment) => findWindowsExecutable(command, environment))
  const candidates: string[] = []
  const located = await find('git', env).catch(() => null)
  if (located) candidates.push(located)
  for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432]) {
    if (base) candidates.push(win32.join(base, 'Git', 'cmd', 'git.exe'))
  }
  if (env.LOCALAPPDATA) candidates.push(win32.join(env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe'))
  for (const candidate of new Set(candidates.map(item => win32.normalize(item)))) {
    if (!win32.isAbsolute(candidate) || !isLocalFilesystemPath(candidate) || !candidate.toLowerCase().endsWith('.exe')) continue
    const version = await probe(candidate, env)
    if (version) return { path: candidate, version, supported: isSupportedGitVersion(version) }
  }
  return null
}

async function resolvePosixGit(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, options: ResolveGitOptions,
  probe: (path: string, env: NodeJS.ProcessEnv) => Promise<GitVersion | null>): Promise<GitExecutable | null> {
  const find = options.findExecutable ?? findPosixExecutable
  const located = await find('git', env).catch(() => null)
  const candidates = [located, ...(platform === 'darwin' ? ['/opt/homebrew/bin/git'] : []), '/usr/local/bin/git', '/usr/bin/git']
  let developerTools: boolean | null = null
  for (const candidate of new Set(candidates)) {
    if (!candidate || !posix.isAbsolute(candidate)) continue
    if (platform === 'darwin' && candidate === MACOS_GIT_STUB) {
      developerTools ??= await (options.hasDeveloperTools ?? macDeveloperToolsInstalled)()
      if (!developerTools) continue
    }
    const version = await probe(candidate, env)
    if (version) return { path: candidate, version, supported: isSupportedGitVersion(version) }
  }
  return null
}

export type KillProcessTree = (pid: number) => Promise<void>
export type TrackProcess = (pid: number) => ProcessWatchdogLease
export type SpawnFn = (file: string, args: string[], options: SpawnOptions) => ChildProcess

/** Kill git and everything it started: ssh, credential helpers and hooks do not die with `git.exe`. */
export const killGitProcessTree: KillProcessTree = (pid) => killProcessTree(pid)

export interface GitRunnerOptions {
  gitPath: string
  gitVersion: Pick<GitVersion, 'major' | 'minor'>
  /** An empty directory. Reads point `core.hooksPath` here so no repository hook can run. */
  hooksDirectory: string
  baseEnvironment?: NodeJS.ProcessEnv
  spawn?: SpawnFn
  killProcessTree?: KillProcessTree
  trackProcess?: TrackProcess | null
}

export interface GitRunOptions {
  cwd: string
  args: readonly string[]
  kind?: GitCommandKind
  stdin?: string | Buffer | undefined
  timeoutMs?: number | undefined
  maxStdoutBytes?: number | undefined
  signal?: AbortSignal | undefined
  environment?: GitEnvironmentOptions | undefined
  /** Run with `core.hooksPath` pointed at an empty folder, so no repository hook can run. Always on for reads. */
  disableHooks?: boolean | undefined
  /** When false, stdout is streamed exclusively to `onOutput` instead of buffered into `result.stdout`. */
  captureStdout?: boolean | undefined
  /** Called with output as it arrives (for example a commit hook's messages), decoded and never split mid-character. */
  onOutput?: ((stream: 'stdout' | 'stderr', text: string) => void) | undefined
}

export interface GitRunResult {
  exitCode: number | null
  stdout: Buffer
  stderr: string
  /** Output passed the cap; the process was stopped and `stdout` holds only what arrived before. */
  stdoutTruncated: boolean
  timedOut: boolean
  cancelled: boolean
  durationMs: number
}

export function gitSucceeded(result: GitRunResult): boolean {
  return result.exitCode === 0 && !result.timedOut && !result.cancelled && !result.stdoutTruncated
}

const DEFAULT_TIMEOUT_MS: Record<GitCommandKind, number> = { read: 15_000, network: 120_000, write: 600_000 }
const DEFAULT_MAX_STDOUT_BYTES = 4 * 1024 * 1024
const MAX_STDERR_BYTES = 64 * 1024
/** Upper bound on waiting for a killed tree: taskkill's own 5 s limit plus a second for the pipes to close. */
const KILL_GRACE_MS = 6_000
/** Drain the commit summary and hook diagnostics without waiting for background jobs to close inherited pipes. */
const COMMIT_DRAIN_MS = 250

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory() } catch { return false }
}

/**
 * What a failed spawn means. It fails with ENOENT for a working folder that is gone as well as for a missing executable,
 * and for one that is a file now with ENOENT on Windows and ENOTDIR elsewhere; saying git was not found for those sends
 * the person looking for the wrong thing. Node reports some of these through the child's `error` event and throws others
 * from `spawn` itself, so both go through here.
 */
function spawnFailure(error: unknown, cwd: string): unknown {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if ((code === 'ENOENT' || code === 'ENOTDIR') && !isDirectory(cwd)) return new Error(`The folder ${cwd} no longer exists`)
  return code === 'ENOENT' ? new GitUnavailableError('git was not found') : error
}

export class GitRunner {
  private readonly options: GitRunnerOptions
  private hooksReady: Promise<void> | null = null

  constructor(options: GitRunnerOptions) {
    if (!hostPath.isAbsolute(options.gitPath)) throw new GitUnavailableError('The git executable path must be absolute')
    this.options = options
  }

  async run(options: GitRunOptions): Promise<GitRunResult> {
    const kind = options.kind ?? 'read'
    if (!hostPath.isAbsolute(options.cwd) || !isLocalFilesystemPath(options.cwd)) throw new Error('git must run in a local, absolute folder')
    assertGitArgument(options.cwd, 'working folder')
    for (const arg of options.args) assertGitArgument(arg)
    if (options.signal?.aborted) return emptyResult({ cancelled: true })
    if (kind === 'read' || options.disableHooks) await this.ensureHooksDirectory()
    // An abort during the await above fires before any listener exists, so check again before spawning.
    if (options.signal?.aborted) return emptyResult({ cancelled: true })
    const args = gitArgsPrefix(kind, this.options.hooksDirectory, options.disableHooks === true)
    const index = gitCommandIndex(options.args)
    const command = options.args[index]
    const hookCommit = kind === 'write' && command === 'commit' && !options.disableHooks
    args.push(...options.args.slice(0, index))
    // Config itself never invokes hooks. Keep its output free of synthetic hook settings and
    // never query the repository ahead of the trust gate's --file --no-includes scan.
    if ((kind === 'read' || options.disableHooks) && command && command !== 'config' && command !== '--version') {
      const { major, minor } = this.options.gitVersion
      if (major > 2 || (major === 2 && minor >= 55)) args.push(...DISABLE_HOOK_EVENTS)
      else if (major === 2 && minor === 54) {
        const switches = await this.hookSwitches254(options, index)
        if (options.signal?.aborted) return emptyResult({ cancelled: true })
        args.push(...switches)
      }
    }
    args.push(...options.args.slice(index))
    const env = buildGitEnvironment(this.options.baseEnvironment ?? process.env, options.environment)
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS[kind]
    const maxStdout = options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES
    const spawnFn = this.options.spawn ?? spawn
    const kill = this.options.killProcessTree ?? killGitProcessTree
    const track = this.options.trackProcess === undefined ? defaultTrack : this.options.trackProcess
    const hasInput = options.stdin !== undefined
    const started = Date.now()

    return new Promise<GitRunResult>((resolve, reject) => {
      let child: ChildProcess
      try {
        child = spawnFn(this.options.gitPath, args, {
          cwd: options.cwd, env, shell: false, windowsHide: true, detached: detachedGroup(), stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        // Thrown before there is a child to listen to (a working path that is a file, outside Windows).
        reject(spawnFailure(error, options.cwd))
        return
      }
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      let stdoutBytes = 0
      let stderrBytes = 0
      let truncated = false
      let timedOut = false
      let cancelled = false
      let settled = false
      let exitCode: number | null = null
      let exited = false
      let graceTimer: NodeJS.Timeout | undefined
      let killing: Promise<void> | null = null
      const lease = child.pid && track ? track(child.pid) : null

      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearTimeout(graceTimer)
        options.signal?.removeEventListener('abort', onAbort)
        lease?.release()
        if (options.onOutput) {
          const tailOut = decoders.stdout.end()
          if (tailOut) try { options.onOutput('stdout', tailOut) } catch { /* ignored */ }
          const tailErr = decoders.stderr.end()
          if (tailErr) try { options.onOutput('stderr', tailErr) } catch { /* ignored */ }
        }
        child.stdin?.destroy()
        if (!hookCommit || !exited || killing) {
          child.stdout?.destroy()
          child.stderr?.destroy()
        }
        resolve({
          exitCode, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString('utf8'),
          stdoutTruncated: truncated, timedOut, cancelled, durationMs: Date.now() - started,
        })
      }
      // Resolve only after the tree is gone: a hook's child left running would still hold the folder open.
      const finishAfterKill = (): void => { void (killing ?? Promise.resolve()).then(finish, finish) }
      const stop = (): void => {
        if (child.pid) killing ??= kill(child.pid)
        graceTimer ??= setTimeout(finish, KILL_GRACE_MS)
      }
      const onAbort = (): void => { cancelled = true; stop() }
      const timer = setTimeout(() => { timedOut = true; stop() }, timeoutMs)
      options.signal?.addEventListener('abort', onAbort, { once: true })

      const onError = (error: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearTimeout(graceTimer)
        options.signal?.removeEventListener('abort', onAbort)
        lease?.release()
        reject(spawnFailure(error, options.cwd))
      }
      child.once('error', onError)
      const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') }
      const emit = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
        if (!options.onOutput) return
        const text = decoders[stream].write(chunk)
        // A listener that throws must never break the command it is watching.
        if (text) try { options.onOutput(stream, text) } catch { /* ignored */ }
      }
      const onStdout = (chunk: Buffer): void => {
        if (settled) return
        emit('stdout', chunk)
        if (options.captureStdout === false || truncated) return
        const room = maxStdout - stdoutBytes
        if (chunk.length > room) {
          if (room > 0) stdout.push(chunk.subarray(0, room))
          stdoutBytes = maxStdout
          // Late hook output cannot stop a finished commit or change its result.
          if (hookCommit && exited) return
          truncated = true
          stop()
        } else {
          stdout.push(chunk)
          stdoutBytes += chunk.length
        }
      }
      const onStderr = (chunk: Buffer): void => {
        if (settled) return
        emit('stderr', chunk)
        const room = MAX_STDERR_BYTES - stderrBytes
        if (room > 0) { stderr.push(chunk.subarray(0, room)); stderrBytes += Math.min(room, chunk.length) }
      }
      child.stdout?.on('data', onStdout)
      child.stderr?.on('data', onStderr)
      const onClose = (code: number | null): void => {
        if (!exited) exitCode = code
        if (killing) finishAfterKill()
        else finish()
      }
      child.once('close', onClose)
      child.once('exit', code => {
        if (settled) return
        exited = true
        exitCode = code
        if (timedOut || cancelled || truncated) finishAfterKill()
        else if (hookCommit) {
          clearTimeout(timer)
          options.signal?.removeEventListener('abort', onAbort)
          graceTimer = setTimeout(() => {
            // Closing an inherited pipe can break a background job's next write. Discard output
            // until EOF without retaining this run's buffers or keeping Desktop alive.
            child.off('close', onClose)
            child.off('error', onError)
            child.stdout?.off('data', onStdout)
            child.stderr?.off('data', onStderr)
            for (const pipe of [child.stdout, child.stderr]) {
              if (!pipe) continue
              pipe.resume()
              if ('unref' in pipe && typeof pipe.unref === 'function') pipe.unref()
            }
            finish()
          }, COMMIT_DRAIN_MS)
        }
      })
      if (hasInput && child.stdin) {
        child.stdin.on('error', () => undefined)
        child.stdin.end(options.stdin)
      }
    })
  }

  /** Git 2.54 only has per-name switches. Query keys only, using the same repository and
   * global options. Never forward the caller's stdin, output stream or capture settings. */
  private async hookSwitches254(options: GitRunOptions, index: number): Promise<string[]> {
    const result = await this.run({
      cwd: options.cwd, environment: options.environment, signal: options.signal,
      args: [...options.args.slice(0, index), 'config', '--includes', '-z', '--name-only', '--get-regexp', '^(hook\\..*\\.event|includeif\\..+)$'],
      timeoutMs: Math.min(options.timeoutMs ?? 15_000, 15_000), maxStdoutBytes: 64 * 1024,
    })
    if (result.cancelled && options.signal?.aborted) return []
    if (result.timedOut || result.cancelled || result.stdoutTruncated || (result.exitCode !== 0 && result.exitCode !== 1)) {
      throw new Error('Git could not check configured hooks')
    }
    const command = options.args[index]!
    const changesContext = ['checkout', 'switch', 'init', 'clone'].includes(command)
      || (command === 'worktree' && options.args[index + 1] === 'add')
    const keys = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(result.stdout)
    const switches: string[] = []
    let length = 0
    for (const key of new Set(keys.split('\0'))) {
      if (!key) continue
      if (key.startsWith('includeif.')) {
        if (changesContext) throw new Error('Use Git 2.55 or later for this operation with conditional includes')
        continue
      }
      // -c splits at the first equals sign. Refuse ambiguous keys and oversized command lines.
      if (!/^hook\.[^=\r\n]+\.event$/.test(key) || (length += key.length + 16) > 12_000) {
        throw new Error('Use Git 2.55 or later to disable these configured hooks safely')
      }
      switches.push('-c', key.slice(0, -5) + 'enabled=false')
    }
    return switches
  }

  private ensureHooksDirectory(): Promise<void> {
    if (this.hooksReady) return this.hooksReady
    const ready = mkdir(this.options.hooksDirectory, { recursive: true }).then(() => undefined)
    this.hooksReady = ready
    // A failure is not kept: the next command tries again once whatever was in the way is gone.
    ready.catch(() => { if (this.hooksReady === ready) this.hooksReady = null })
    return ready
  }
}

function defaultTrack(pid: number): ProcessWatchdogLease {
  return startProcessWatchdog(pid)
}

function emptyResult(overrides: Partial<GitRunResult>): GitRunResult {
  return { exitCode: null, stdout: Buffer.alloc(0), stderr: '', stdoutTruncated: false, timedOut: false, cancelled: false, durationMs: 0, ...overrides }
}
