import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { detachedGroup } from '../src/main/process-tree.js'
import { windowsSystemExecutable } from '../src/main/resolve-copilot.js'
import { PTY_READY, smokeStages } from '../src/main/package-smoke-probe.js'

const READY = '[package-smoke] renderer-ready'
const REJECTION = 'Unhandled promise rejection:'
const FORK = 'child_process.fork'
const sandboxErrors = ['No usable sandbox!', 'The SUID sandbox helper binary was found, but is not configured correctly']
const failures = smokeStages.map(stage => ({ stage, message: '[package-smoke] failed ' + stage }))
const overlap = Math.max(READY.length, PTY_READY.length, REJECTION.length, FORK.length,
  ...sandboxErrors.map(s => s.length), ...failures.map(f => f.message.length)) - 1

/** Retain only partial markers and whether this line started a prohibited teardown message. */
export class SmokeOutput {
  private tail = ''
  private rejection = false
  ready = false
  terminal = false
  teardown = false
  private sandboxError = false
  failed: string | undefined

  sandboxAbort(signal: NodeJS.Signals | null): boolean {
    return this.sandboxError && !this.ready && !this.terminal && !this.failed && !this.teardown &&
      (signal === 'SIGTRAP' || signal === 'SIGABRT')
  }

  read(chunk: string): void {
    const parts = chunk.split(/[\r\n\u2028\u2029]/u)
    for (const [index, part] of parts.entries()) {
      if (index) {
        this.rejection = false
        this.tail = ''
      }
      const line = this.tail + part
      this.ready ||= line.includes(READY)
      this.terminal ||= line.includes(PTY_READY)
      this.sandboxError ||= sandboxErrors.some(s => line.includes(s))
      this.failed ??= failures.find(f => line.includes(f.message))?.stage
      const position = this.rejection ? 0 : line.indexOf(REJECTION)
      if (position >= 0) {
        this.rejection = true
        // Ignore a complete fork marker retained from before the rejection.
        this.teardown ||= line.includes(FORK, Math.max(position, this.tail.length - FORK.length + 1))
      }
      this.tail = line.slice(-overlap)
    }
  }
}

export class SmokeFailure extends Error {}
export class SandboxUnavailable extends SmokeFailure {}

const limits = { startup: process.platform === 'win32' ? 25_000 : 15_000, shutdown: 5_000, cleanup: 5_000 }

export async function checkProcess(executable: string, args: string[], env: NodeJS.ProcessEnv,
  requirePty = true, timeout = limits): Promise<void> {
  const start = Date.now()
  const output = new SmokeOutput()
  const child = spawn(executable, args, {
    env, stdio: ['ignore', 'ignore', 'pipe'], detached: detachedGroup(), windowsHide: true,
  })
  let exited = false
  let closed = false
  const complete = new Promise<void>(resolve => child.once('close', () => { closed = true; resolve() }))
  let timer: NodeJS.Timeout | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = (reason: string, Failure = SmokeFailure) => reject(new Failure(
        `${reason} (${output.failed ?? 'launch'}, code ${child.exitCode}, signal ${child.signalCode ?? 'none'}, ${Date.now() - start} ms)`))
      child.on('error', () => fail('Unable to launch or control packaged application'))
      child.stderr.on('error', () => fail('Failed to read stderr'))
      timer = setTimeout(() => fail('Startup timeout'), timeout.startup)
      function waitForClose(): void {
        clearTimeout(timer)
        timer = setTimeout(() => fail(exited ? 'Stderr drain timeout' : 'Smoke exit timeout'), timeout.shutdown)
      }
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        const wasReady = output.ready
        output.read(chunk)
        if (!wasReady && output.ready && !exited) waitForClose()
      })
      child.once('exit', () => {
        exited = true
        if (!output.ready) waitForClose()
      })
      // exit can precede the last stderr bytes, including either marker or a teardown error.
      child.once('close', (code, signal) => {
        if (output.teardown) fail('PTY teardown attempted a prohibited fork')
        else if (process.platform === 'linux' && output.sandboxAbort(signal)) fail('Chromium sandbox unavailable', SandboxUnavailable)
        else if (!exited || code !== 0 || signal || output.failed) fail('Packaged application exited unsuccessfully')
        else if (!output.ready) fail('Missing renderer-ready marker')
        else if (requirePty && !output.terminal) fail('Missing PTY marker')
        else resolve()
      })
    })
  } finally {
    clearTimeout(timer)
    const wait = async () => {
      let limit: NodeJS.Timeout | undefined
      try {
        await Promise.race([complete, new Promise(resolve => { limit = setTimeout(resolve, timeout.cleanup) })])
      } finally { clearTimeout(limit) }
    }
    const pid = child.pid
    if (pid && pid > 1 && !closed) {
      for (const force of [false, true]) {
        if (closed) break
        if (process.platform === 'win32') {
          // taskkill cannot reliably identify descendants after their parent has exited.
          if (exited) break
          await promisify(execFile)(windowsSystemExecutable('taskkill.exe'), ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])],
            { windowsHide: true, timeout: 10_000 }).catch(() => undefined)
        } else {
          const signal = force ? 'SIGKILL' : 'SIGTERM'
          try { process.kill(-pid, signal) } catch {
            if (!exited) child.kill(signal)
          }
        }
        await wait()
      }
    }
    child.stderr.destroy()
    if (!closed) child.unref()
  }
}
