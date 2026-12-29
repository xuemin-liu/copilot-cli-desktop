// One local validation command. The supervisor owns capacity, even when the invoking
// terminal kills the launcher without delivering a catchable signal (notably Windows).
import { fork, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { constants } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isatty } from 'node:tty'
import { fileURLToPath } from 'node:url'
import { appendTiming } from './delivery-timing.mjs'
import { acquire, kinds, limits, root } from './local-check-queue.mjs'

const windows = process.platform === 'win32'
const script = fileURLToPath(import.meta.url)
const id = () => randomUUID().replaceAll('-', '')
const signalCode = signal => 128 + (constants.signals[signal] ?? 1)
const usage = 'Use local-check.mjs status or build|electron|wsl [--run KEY] [--retry] [--timeout-exit CODE] -- executable [args...]'

function parse(args) {
  const kind = args.shift()
  if (!kinds.includes(kind)) throw new Error(usage)
  let run, timeout, retry = false
  while (args.length && args[0] !== '--') {
    const flag = args.shift()
    if (flag === '--run' && !run && /^[a-f0-9]{32}$/.test(args[0])) run = args.shift()
    else if (flag === '--retry' && !retry) retry = true
    else if (flag === '--timeout-exit' && !timeout && /^[1-9]\d{0,2}$/.test(args[0]) && Number(args[0]) <= 255) {
      timeout = Number(args.shift())
    } else throw new Error(usage)
  }
  if (args.shift() !== '--' || !args[0] || (retry && !run)) throw new Error(usage)
  let file = args.shift()
  if (file === 'node') file = process.execPath
  if (windows && file === 'npm') {
    const cli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    if (!existsSync(cli)) throw new Error('Cannot find npm beside Node. Pass node and the absolute path to npm-cli.js.')
    file = process.execPath
    args.unshift(cli)
  }
  if (windows && (/\.(cmd|bat|ps1)$/i.test(file) || /^(pnpm|corepack|npx)$/i.test(file))) {
    throw new Error('Windows shims are unsupported. Pass node and the tool’s JS entry point, npm, or a real .exe.')
  }
  return { kind, run, retry, timeout, file, args }
}

function measurement({ kind, run, retry }) {
  const operation = id()
  const entered = Date.now()
  let queued = false
  let writes = Promise.resolve()
  function record(event, fields, at = Date.now()) {
    if (!run || process.env.COPILOT_DESKTOP_DELIVERY_TIMING !== '1') return
    const row = { source: 'local', run, operation, kind, at, event, ...fields }
    writes = writes.then(() => appendTiming(process.env.COPILOT_DESKTOP_PR_STATE, row)).catch(() => false)
  }
  return {
    queued() {
      if (!queued) record('local-queued', { retry }, entered)
      queued = true
    },
    start: mode => record('local-start', { mode }),
    end(reason) {
      record('local-end', { reason })
      return writes
    },
  }
}

function cancellation() {
  const controller = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', ...(windows ? ['SIGBREAK'] : [])]) {
    process.on(signal, () => controller.abort(signal))
  }
  if (process.channel) process.once('disconnect', () => controller.abort('SIGTERM'))
  return controller.signal
}

// An inherited IPC pipe can look connected until the first I/O poll, even after
// the launcher has died. Require a live reply before touching the queue or child.
function confirmLauncher(signal) {
  if (!process.connected || signal.aborted) return false
  return new Promise(resolve => {
    const cancel = () => resolve(false)
    signal.addEventListener('abort', cancel, { once: true })
    process.once('message', message => {
      signal.removeEventListener('abort', cancel)
      resolve(message === 'start' && process.connected && !signal.aborted)
    })
    process.send('ready', error => { if (error) cancel() })
  })
}

async function stopTree(child, exit) {
  const pid = child.pid
  if (!pid || child.exitCode !== null || child.signalCode !== null) return false
  try {
    if (windows) {
      // Only this supervisor's live ChildProcess. libuv handles exit on the loop thread.
      // Stay synchronous here so the process handle pins the PID throughout taskkill.
      const result = spawnSync(join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
        ['/PID', String(pid), '/T', '/F'], { timeout: 15_000, windowsHide: true, stdio: 'ignore' })
      if (result.status !== 0) throw new Error('Windows tree termination failed')
    } else {
      const send = signal => {
        try { process.kill(-pid, signal); return true } catch (error) {
          if (error.code === 'ESRCH') return false
          // macOS can report EPERM while only zombies remain. An inconclusive
          // probe is neither permission to signal nor confirmation of exit.
          if (signal === 0 && error.code === 'EPERM') return null
          throw error
        }
      }
      let present = send('SIGTERM'), escalated = false
      for (let i = 1; i <= 30 && present !== false; i++) {
        await delay(100)
        present = send(0)
        if (present && !escalated && i >= 10) {
          present = send('SIGKILL')
          escalated = true
        }
      }
      if (present !== false) return false
    }
    return await Promise.race([exit.then(() => true), delay(2000, false, { ref: false })])
  } catch (error) {
    if (error.code) console.error('[local-check] Tree termination error: ' + error.code)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    return false
  }
}

async function execute({ file, args, timeout }, token, signal) {
  const env = { ...process.env }
  // Do not forward Desktop's control channels or forge credentials to project code.
  for (const name of Object.keys(env)) {
    if (/^(COPILOT_DESKTOP_|MCP_|GH_|GITHUB_|GITEA_|FORGEJO_|GITLAB_|GLAB_|GITEE_)/i.test(name)) delete env[name]
  }
  if (token) env.COPILOT_DESKTOP_LOCAL_PARENT = token
  let child
  try {
    child = spawn(file, args, { stdio: 'inherit', env, detached: !windows, windowsHide: true })
    const exit = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code, sig) => resolve({ code: code ?? signalCode(sig),
        reason: sig ? 'cancelled' : code === 0 ? 'passed' : code === timeout ? 'timeout' : 'failed' }))
    })
    const cancelled = new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }))
    const result = await Promise.race([exit, cancelled])
    if (result) return result
    const stopped = await stopTree(child, exit)
    if (!stopped) {
      console.error('[local-check] Teardown incomplete. Check for surviving processes before retrying.')
      child.unref()
    }
    return { code: signalCode(signal.reason), reason: stopped ? 'cancelled' : 'teardown-incomplete' }
  } catch (error) {
    console.error('[local-check] Command could not start (' + (error.code ?? 'invalid arguments') + ').')
    return { code: 1, reason: 'launch-error' }
  }
}

async function supervise(options, signal) {
  const log = measurement(options)
  const permit = await acquire(options.kind, id(), signal, log.queued)
  const nested = permit.mode === 'nested'
  let result
  try {
    if (!nested) log.queued()
    if (signal.aborted) result = { code: signalCode(signal.reason), reason: 'cancelled' }
    else if (permit.mode === 'timeout') {
      console.error('[local-check] Queue timed out. Command not started. Validation is incomplete.')
      result = { code: 75, reason: 'queue-timeout' }
    } else {
      if (!nested) log.start(permit.mode)
      result = await execute(options, permit.token, signal)
    }
  } finally { permit.release?.() }
  if (!nested) await log.end(result.reason)
  return result.code
}

async function main(args) {
  if (args.length === 1 && args[0] === 'status') {
    const environment = process.env.WSL_DISTRO_NAME ?? process.platform
    let config
    try { config = limits() ?? 'disabled' } catch { config = 'invalid or inaccessible (bypass)' }
    console.log(JSON.stringify({ environment, root, config }))
    return 0
  }
  const supervisor = args[0] === '--supervisor' && typeof process.send === 'function'
  if (supervisor) args.shift()
  const options = parse([...args])
  const signal = cancellation()
  if (supervisor) {
    try {
      if (!await confirmLauncher(signal)) return signalCode(signal.reason ?? 'SIGTERM')
      return await supervise(options, signal)
    } finally { if (process.connected) process.disconnect() }
  }
  // A detached Windows supervisor cannot use its launcher's console handles.
  // Relay only those streams. Files, pipes and POSIX descriptors stay inherited.
  const stdio = [0, 1, 2].map(fd => windows && isatty(fd) ? 'pipe' : 'inherit')
  const worker = fork(script, ['--supervisor', ...args], {
    stdio: [...stdio, 'ipc'], detached: windows, windowsHide: true, execArgv: [],
  })
  worker.stdout?.pipe(process.stdout, { end: false })
  worker.stderr?.pipe(process.stderr, { end: false })
  if (worker.stdin) {
    worker.stdin.on('error', () => process.stdin.unpipe(worker.stdin))
    process.stdin.pipe(worker.stdin)
    worker.once('exit', () => {
      process.stdin.unpipe(worker.stdin)
      process.stdin.pause()
    })
  }
  worker.once('message', message => {
    if (message === 'ready' && worker.connected && !signal.aborted) {
      worker.send('start', error => { if (error && worker.connected) worker.disconnect() })
    }
  })
  signal.addEventListener('abort', () => { if (worker.connected) worker.disconnect() }, { once: true })
  return new Promise((resolve, reject) => {
    worker.once('error', reject)
    worker.once('exit', (code, sig) => resolve(signal.aborted ? signalCode(signal.reason) : code ?? signalCode(sig)))
  })
}

try { process.exitCode = await main(process.argv.slice(2)) } catch (error) {
  console.error('[local-check] ' + error.message)
  process.exitCode = 1
}
