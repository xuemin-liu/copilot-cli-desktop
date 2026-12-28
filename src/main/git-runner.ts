import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import { hostPath } from './host-path.js'
import { runProbe } from './background-exec.js'
import { runGitInHelper } from './background-exec-git.js'
import { emptyResult, runGitProcess } from './git-process.js'
import type { GitProcessHooks, GitProcessSpec, GitRunResult, KillProcessTree, SpawnFn, TrackProcess } from './git-process.js'
import { POSIX_PROBE_DIRECTORY, findPosixExecutable } from './posix-executables.js'
import { assertGitArgument, buildGitEnvironment, DISABLE_HOOK_EVENTS, gitArgsPrefix, gitCommandIndex } from './git-env.js'
import type { GitCommandKind, GitEnvironmentOptions } from './git-env.js'
import { isSupportedGitVersion, parseGitVersion } from './git-parse.js'
import type { GitVersion } from './git-parse.js'
import { isLocalFilesystemPath } from './external-targets.js'
import { findWindowsExecutable, windowsSystemDirectory, windowsSystemExecutable } from './resolve-copilot.js'

export type { GitRunResult } from './git-process.js'

export class GitCheckoutUnavailableError extends Error {}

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

export const VERSION_PROBE_TIMEOUT_MS = 8_000

export async function probeGitVersion(path: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<GitVersion | null> {
  // The working directory is System32 (or the root folder), never a workspace, so a planted `git.exe` cannot win a lookup.
  const cwd = process.platform === 'win32' ? windowsSystemDirectory(env) : POSIX_PROBE_DIRECTORY
  const result = await runProbe(path, ['--version'], {
    cwd, env: buildGitEnvironment(env), timeout: VERSION_PROBE_TIMEOUT_MS, windowsHide: true, ...(signal ? { signal } : {}),
  })
  return parseGitVersion(result.stdout)
}

export interface ResolveGitOptions {
  env?: NodeJS.ProcessEnv
  /** WSL supplies only native Linux fallbacks, or none when the person chose a search path. */
  posixFallbacks?: readonly string[]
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
  const probe = options.probeVersion ?? ((path, environment) => probeGitVersion(path, environment).catch(() => null))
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
  const candidates = [located, ...(options.posixFallbacks ?? (platform === 'darwin'
    ? ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git'] : ['/usr/local/bin/git', '/usr/bin/git']))]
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

export interface GitRunnerOptions {
  /** Lifetime of the owning service, including its background work. */
  signal?: AbortSignal | undefined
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
  /** Rule checkouts apply their own read deadline and diagnostics to Git 2.54's extra config query. */
  hookConfigRead?: (request: GitRunOptions) => Promise<GitRunResult>
  /** Also limits a stream-only read when specified. The default buffer cap does not apply to streams. */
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

export function gitSucceeded(result: GitRunResult): boolean {
  return result.exitCode === 0 && !result.timedOut && !result.cancelled && !result.stdoutTruncated
}

const DEFAULT_TIMEOUT_MS: Record<GitCommandKind, number> = { read: 15_000, network: 120_000, write: 600_000 }
const DEFAULT_MAX_STDOUT_BYTES = 4 * 1024 * 1024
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
  if ((code === 'ENOENT' || code === 'ENOTDIR') && !isDirectory(cwd)) return new GitCheckoutUnavailableError(`The folder ${cwd} no longer exists`)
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
    const lifetime = this.options.signal
    if (lifetime) options = { ...options, signal: options.signal ? AbortSignal.any([options.signal, lifetime]) : lifetime }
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
    const { spawn, killProcessTree, trackProcess } = this.options
    const spec: GitProcessSpec = {
      gitPath: this.options.gitPath, args, cwd: options.cwd, env, timeoutMs, maxStdoutBytes: maxStdout,
      stdin: options.stdin, captureStdout: options.captureStdout, hookCommit,
      limitStream: options.captureStdout === false && options.maxStdoutBytes !== undefined,
    }
    const hooks: GitProcessHooks = { signal: options.signal, onOutput: options.onOutput, spawn, killProcessTree, trackProcess }
    // Functions cannot be sent to the helper, so a runner with its own process functions runs git here.
    const own = spawn !== undefined || killProcessTree !== undefined || trackProcess !== undefined
    try {
      return await (own || !runGitInHelper ? runGitProcess(spec, hooks) : runGitInHelper(spec, hooks))
    } catch (error) {
      throw spawnFailure(error, options.cwd)
    }
  }

  /** Git 2.54 only has per-name switches. Query keys only, using the same repository and
   * global options. Never forward the caller's stdin, output stream or capture settings. */
  private async hookSwitches254(options: GitRunOptions, index: number): Promise<string[]> {
    const read = options.hookConfigRead ?? this.run.bind(this)
    const result = await read({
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
