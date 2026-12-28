import { spawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { detachedGroup, killProcessTree, startProcessWatchdog } from './process-tree.js'
import type { ProcessWatchdogLease } from './windows-process-watchdog.js'

/**
 * One git child from launch to result: its watchdog, time limit, cancellation, output caps and tree kill. It runs in this
 * process, or for the Windows Desktop in the Git helper (background-exec-git.ts), so a spec holds only data that can be sent.
 */

export type KillProcessTree = (pid: number) => Promise<void>
export type TrackProcess = (pid: number) => ProcessWatchdogLease
export type SpawnFn = (file: string, args: string[], options: SpawnOptions) => ChildProcess

/** Kill git and everything it started: ssh, credential helpers and hooks do not die with `git.exe`. */
export const killGitProcessTree: KillProcessTree = (pid) => killProcessTree(pid)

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

export interface GitProcessSpec {
  gitPath: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  maxStdoutBytes: number
  stdin?: string | Uint8Array | undefined
  captureStdout?: boolean | undefined
  /** Apply maxStdoutBytes before sending stream-only output to the host. */
  limitStream?: boolean
  /** A commit that runs hooks: it ends when git exits, even if a hook's background job still holds the output pipes. */
  hookCommit: boolean
}

export interface GitProcessHooks {
  signal?: AbortSignal | undefined
  onOutput?: ((stream: 'stdout' | 'stderr', text: string) => void) | undefined
  spawn?: SpawnFn | undefined
  killProcessTree?: KillProcessTree | undefined
  trackProcess?: TrackProcess | null | undefined
}

const MAX_STDERR_BYTES = 64 * 1024
/** Upper bound on waiting for a killed tree: its own 5 s limit plus a second for the pipes to close. */
const KILL_GRACE_MS = 6_000
/** Drain the commit summary and hook diagnostics without waiting for background jobs to close inherited pipes. */
const COMMIT_DRAIN_MS = 250

function defaultTrack(pid: number): ProcessWatchdogLease {
  return startProcessWatchdog(pid)
}

export function emptyResult(overrides: Partial<GitRunResult>): GitRunResult {
  return { exitCode: null, stdout: Buffer.alloc(0), stderr: '', stdoutTruncated: false, timedOut: false, cancelled: false, durationMs: 0, ...overrides }
}

/** Rejects with the launch's own error when git could not be started. */
export function runGitProcess(spec: GitProcessSpec, hooks: GitProcessHooks = {}): Promise<GitRunResult> {
  const spawnFn = hooks.spawn ?? spawn
  const kill = hooks.killProcessTree ?? killGitProcessTree
  const track = hooks.trackProcess === undefined ? defaultTrack : hooks.trackProcess
  const hasInput = spec.stdin !== undefined
  const started = Date.now()

  return new Promise<GitRunResult>((resolve, reject) => {
    let child: ChildProcess
    try {
      child = spawnFn(spec.gitPath, spec.args, {
        cwd: spec.cwd, env: spec.env, shell: false, windowsHide: true, detached: detachedGroup(), stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      // Thrown before there is a child to listen to (a working path that is a file, outside Windows).
      reject(error)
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
      hooks.signal?.removeEventListener('abort', onAbort)
      lease?.release()
      if (hooks.onOutput) {
        const tailOut = spec.limitStream && (truncated || timedOut || cancelled) ? '' : decoders.stdout.end()
        if (tailOut) try { hooks.onOutput('stdout', tailOut) } catch { /* ignored */ }
        const tailErr = decoders.stderr.end()
        if (tailErr) try { hooks.onOutput('stderr', tailErr) } catch { /* ignored */ }
      }
      child.stdin?.destroy()
      if (!spec.hookCommit || !exited || killing) {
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
    const timer = setTimeout(() => { timedOut = true; stop() }, spec.timeoutMs)
    hooks.signal?.addEventListener('abort', onAbort, { once: true })

    const onError = (error: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(graceTimer)
      hooks.signal?.removeEventListener('abort', onAbort)
      lease?.release()
      reject(error)
    }
    child.once('error', onError)
    const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') }
    const emit = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
      if (!hooks.onOutput) return
      const text = decoders[stream].write(chunk)
      // A listener that throws must never break the command it is watching.
      if (text) try { hooks.onOutput(stream, text) } catch { /* ignored */ }
    }
    const onStdout = (chunk: Buffer): void => {
      if (settled) return
      // Count raw bytes here in the Git child owner. Waiting for a cancellation from the
      // consumer would let an arbitrarily large backlog cross the Windows helper channel.
      if (spec.limitStream) {
        if (truncated || timedOut || cancelled) return
        stdoutBytes += chunk.length
        if (stdoutBytes > spec.maxStdoutBytes) {
          truncated = true
          stop()
          return
        }
      }
      emit('stdout', chunk)
      if (spec.captureStdout === false || truncated) return
      const room = spec.maxStdoutBytes - stdoutBytes
      if (chunk.length > room) {
        if (room > 0) stdout.push(chunk.subarray(0, room))
        stdoutBytes = spec.maxStdoutBytes
        // Late hook output cannot stop a finished commit or change its result.
        if (spec.hookCommit && exited) return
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
      else if (spec.hookCommit) {
        clearTimeout(timer)
        hooks.signal?.removeEventListener('abort', onAbort)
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
      child.stdin.end(spec.stdin)
    }
  })
}
