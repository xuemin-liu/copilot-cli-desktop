import assert from 'node:assert/strict'
import { execFile, type ExecException } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Worker } from 'node:worker_threads'
import { agentCliHelp } from './agent-cli.js'
import { BackgroundExec, launchThread } from './background-exec.js'
import { resolveWindowsCommand, tryVersion } from './resolve-copilot.js'
import { readFailure } from './workflow-github.js'

const entry = new URL('./background-exec-worker.js', import.meta.url)
const options = { env: process.env, timeout: 30_000, windowsHide: true }
const node = process.execPath

async function until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 30_000
  while (!ready()) {
    assert.ok(Date.now() < deadline, 'timed out waiting for worker')
    await delay(10)
  }
}

test('a synchronous launch stall leaves main timers running, limits the burst and permits cancellation', async t => {
  // Stall the real execFile launch in the worker before it can return a ChildProcess.
  // Only a main-thread timer can release it. A slow child alone would not test this.
  const state = new Int32Array(new SharedArrayBuffer(12))
  const pool = new BackgroundExec(2, () => launchThread(new Worker(`
    const { workerData: { entry, state }, threadId } = require('node:worker_threads')
    const { ChildProcess } = require('node:child_process')
    const spawn = ChildProcess.prototype.spawn
    ChildProcess.prototype.spawn = function (...args) {
      Atomics.add(state, 0, 1)
      Atomics.store(state, 1, threadId)
      if (Atomics.wait(state, 2, 0, 30000) === 'timed-out') throw Error('Main timer stalled')
      return spawn.apply(this, args)
    }
    import(entry)
  `, { eval: true, workerData: { entry: entry.href, state } })))
  const release = () => { Atomics.store(state, 2, 1); Atomics.notify(state, 2) }
  t.after(async () => { release(); await pool.stop() })
  const controllers = Array.from({ length: 5 }, () => new AbortController())
  const requests = controllers.map((controller, i) =>
    pool.run(node, ['-e', `console.log(${i})`], { ...options, signal: controller.signal }))
  await until(() => Atomics.load(state, 1) > 0)
  // First is blocked in spawn, second already posted, third still queued on main.
  for (const controller of controllers.slice(0, 3)) controller.abort()
  await Promise.all(requests.slice(0, 3).map(p => assert.rejects(p, { name: 'AbortError' })))
  await delay(10)
  assert.equal(Atomics.load(state, 0), 1)
  release()
  assert.deepEqual((await Promise.all(requests.slice(3))).map(r => r.stdout.trim()), ['3', '4'])
  assert.equal(Atomics.load(state, 0), 3)
})

test('worker preserves argv, environment, cwd, closed stdin, output limits and failures', async t => {
  const pool = new BackgroundExec(3)
  t.after(() => pool.stop())
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'cli probe ')))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const arg = 'spaces & $HOME | "quotes"'
  const { stdout } = await pool.run(node, ['-e', `
    process.stdin.resume().on('end', () => console.log(JSON.stringify([process.argv[1], process.env.TEST_VALUE, process.cwd()])))
  `, arg], { ...options, cwd, env: { ...process.env, TEST_VALUE: 'sent' }, closeStdin: true })
  assert.deepEqual(JSON.parse(stdout), [arg, 'sent', cwd])
  const large = ['-e', "process.stdout.write('x'.repeat(2 * 1024 * 1024))"]
  await assert.rejects(pool.run(node, large, options), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })
  assert.equal((await pool.run(node, large, { ...options, maxBuffer: 16 * 1024 * 1024 })).stdout.length, 2 * 1024 * 1024)
  await assert.rejects(pool.run(join(cwd, 'missing.exe'), [], options), { code: 'ENOENT' })
})

test('shutdown settles a full queue before a blocked worker can reply', async t => {
  const state = new Int32Array(new SharedArrayBuffer(8))
  const worker = new Worker(`
    const { parentPort, workerData: state } = require('node:worker_threads')
    parentPort.on('message', ({ id }) => {
      if (!id) return
      Atomics.add(state, 0, 1)
      Atomics.wait(state, 1, 0, 30000)
      parentPort.postMessage({ id, output: { stdout: 'late', stderr: '' } })
    })
  `, { eval: true, workerData: state })
  const sent = t.mock.method(worker, 'postMessage')
  const pool = new BackgroundExec(2, () => launchThread(worker))
  t.after(async () => { await worker.terminate() })
  const calls = Array.from({ length: 5 }, () => pool.run(node, [], options))
  await until(() => Atomics.load(state, 0) === 1)
  assert.equal(sent.mock.callCount(), 2)
  const stopped = pool.stop()
  await Promise.all(calls.map(call => assert.rejects(call, /shutting down/)))
  assert.equal(Atomics.load(state, 0), 1)
  Atomics.store(state, 1, 1)
  Atomics.notify(state, 1)
  await stopped
  assert.equal(Atomics.load(state, 0), 2)
})

test('real exit and timeout fields survive the worker boundary for lookup, version, help and GitHub', async t => {
  const pool = new BackgroundExec(3)
  t.after(() => pool.stop())
  const lookup = await resolveWindowsCommand('missing', process.env, () => pool.run(node, ['-e', 'process.exit(1)'], options))
  assert.equal(lookup.lookupFailed, false)
  assert.ok(lookup.error instanceof Error)
  assert.equal((lookup.error as ExecException).code, 1)
  const timed = await tryVersion(node, ['-e', 'setTimeout(() => {}, 30000)'], process.env,
    (file, args, opts) => pool.run(file, args, { ...opts, timeout: 100 }))
  assert.ok(!timed.ok && timed.error instanceof Error)
  assert.match(timed.error.message, /Version check timed out/)
  const help = await agentCliHelp({ command: node, prefixArgs: [] }, {
    execFile: () => pool.run(node, ['-e', "console.error('--resume'); process.exitCode = 2"], options),
  })
  assert.equal(help, '--resume')
  for (const status of [404, 429]) {
    await assert.rejects(pool.run(node, ['-e', `console.error('private HTTP ${status}'); process.exitCode = 1`], options), error => {
      const failure = readFailure(String((error as ExecException).stderr))
      assert.equal(failure.status, status)
      assert.equal(failure.rateLimited, status === 429)
      assert.doesNotMatch(failure.message, /private/)
      return true
    })
  }
})

test('pre-abort starts no worker, abort and shutdown reap running children and reject queued work', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'cli-cancel-'))
  const pidFile = join(cwd, 'pid')
  let starts = 0
  const pool = new BackgroundExec(1, () => { starts++; return launchThread() })
  t.after(async () => { await pool.stop(); await rm(cwd, { recursive: true, force: true }) })
  await assert.rejects(pool.run(node, [], { ...options, signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal(starts, 0)
  for (const shutdown of [false, true]) {
    const controller = new AbortController()
    const running = pool.run(node, ['-e', `
      const fs = require('fs')
      fs.writeFileSync('pid.tmp', String(process.pid))
      fs.renameSync('pid.tmp', 'pid')
      setTimeout(() => {}, 30000)
    `], { ...options, cwd, signal: controller.signal })
    await until(() => existsSync(pidFile))
    const pid = Number(await readFile(pidFile, 'utf8'))
    assert.ok(pid > 1)
    const next = pool.run(node, ['-e', 'console.log(42)'], options)
    if (shutdown) {
      const stopped = pool.stop()
      await Promise.all([assert.rejects(running, /shutting down/), assert.rejects(next, /shutting down/), stopped])
      await assert.rejects(pool.run(node, [], options), /shutting down/)
    } else {
      controller.abort()
      await assert.rejects(running, { name: 'AbortError' })
      assert.equal((await next).stdout.trim(), '42')
    }
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    await rm(pidFile)
  }
})

test('startup error and exit without reply reject outstanding calls without inline replay, then recover', async t => {
  let starts = 0
  const pool = new BackgroundExec(2, () => {
    if (++starts === 1) throw new Error('startup failed')
    if (starts === 2) return launchThread(new Worker("throw Error('broken')", { eval: true }))
    if (starts === 3) return launchThread(new Worker('process.exit(0)', { eval: true }))
    return launchThread()
  })
  t.after(() => pool.stop())
  const request = () => pool.run(node, ['-e', 'console.log(1)'], options)
  await assert.rejects(request(), /startup failed/)
  for (const message of [/broken/, /worker exited/]) {
    await Promise.all(Array.from({ length: 3 }, () => assert.rejects(request(), message)))
  }
  assert.equal((await request()).stdout.trim(), '1')
  assert.equal(starts, 4)
})

test('an unresponsive worker cannot keep slots after cancellation or interfere with its replacement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const silent = new Worker("require('node:worker_threads').parentPort.on('message', () => {})", { eval: true })
  const exited = new Promise<void>(resolve => silent.once('exit', () => resolve()))
  let starts = 0
  const pool = new BackgroundExec(2, () => ++starts === 1 ? launchThread(silent) : launchThread())
  t.after(async () => { await silent.terminate(); await pool.stop() })
  const controller = new AbortController()
  const first = pool.run(node, [], { ...options, timeout: 100, signal: controller.signal })
  const second = pool.run(node, [], options)
  const queued = pool.run(node, [], { ...options, timeout: 1 })
  controller.abort()
  await assert.rejects(first, { name: 'AbortError' })
  // Only the first dispatched job's guard expires. Its caller already aborted.
  t.mock.timers.tick(300_100)
  await Promise.all([second, queued].map(p => assert.rejects(p, /worker did not respond/)))
  const next = pool.run(node, ['-e', 'console.log(42)'], options)
  assert.equal(starts, 2)
  silent.emit('message', { id: 4, output: { stdout: 'stale', stderr: '' } })
  t.mock.timers.tick(5_000)
  await exited
  assert.equal((await next).stdout.trim(), '42')
  await pool.stop()
})

test('a pending request answers and an idle worker lets a standalone process exit', async () => {
  const module = new URL('./background-exec.js', import.meta.url)
  const { stdout } = await promisify(execFile)(node, ['-e', `
    import(${JSON.stringify(module.href)}).then(({ BackgroundExec }) => {
      new BackgroundExec(1).run(process.execPath, ['-e', 'console.log(42)'],
        { env: process.env, timeout: 15000, windowsHide: true }).then(result => console.log(result.stdout))
    })
  `], { timeout: 30_000, windowsHide: true })
  assert.equal(stdout.trim(), '42')
})

test('Windows Electron isolates concurrent reads from long-lived probe and UI children', { skip: process.platform !== 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cli-overlap-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const emptyPath = await mkdtemp(join(dir, 'empty-'))
  const main = join(dir, 'overlap.mjs')
  await writeFile(main, `
    import { app } from 'electron'
    import assert from 'node:assert/strict'
    import { spawn } from 'node:child_process'
    import { runProbe, runGithubRead, stopBackgroundExec } from ${JSON.stringify(new URL('./background-exec.js', import.meta.url).href)}
    import { resolveWindowsCommand } from ${JSON.stringify(new URL('./resolve-copilot.js', import.meta.url).href)}
    app.setPath('userData', ${JSON.stringify(dir)})
    app.disableHardwareAcceleration()
    app.whenReady().then(async () => {
      const node = ${JSON.stringify(node)}
      const options = { env: process.env, windowsHide: true, timeout: 30000 }
      // Verify handle-table isolation even when the scheduler happens to serialize the launches.
      const parent = async run => Number((await run(node, ['-p', 'process.ppid'], options)).stdout)
      const [github, probe] = await Promise.all([parent(runGithubRead), parent(runProbe)])
      assert.ok(github > 0 && probe > 0)
      assert.equal(new Set([github, probe, process.pid]).size, 3)
      const hold = ['-e', 'setTimeout(() => {}, 60000)']
      const controller = new AbortController()
      // Exercise real where.exe without searching the host PATH. This tests pipe isolation,
      // so allow a slow launch but still time out before the probe can release a leaked writer.
      const env = {
        SystemRoot: process.env.SystemRoot ?? process.env.windir,
        PATH: ${JSON.stringify(emptyPath)},
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
      }
      const timeoutMs = 20_000
      const read = (file, args, opts) => runGithubRead(file, args, { ...opts, timeout: timeoutMs })
      const reads = Promise.all(Array.from({ length: 5 }, async (_, index) => {
        const start = performance.now()
        const { lookupFailed, paths, error } = await resolveWindowsCommand('nonexistent-cli-overlap-fixture', env, read)
        return {
          index, elapsedMs: Math.round(performance.now() - start), timeoutMs, lookupFailed,
          matchedCount: paths.length, code: error?.code ?? null, killed: error?.killed ?? false, signal: error?.signal ?? null,
        }
      }))
      // Observe an early probe exit immediately, without masking a failed read during cleanup.
      let probeFailure
      const cancelled = assert.rejects(runProbe(node, hold, { ...options, signal: controller.signal }), { name: 'AbortError' })
        .catch(error => { probeFailure = error })
      const other = spawn(node, hold, { windowsHide: true, timeout: 60000 })
      try {
        const results = await reads
        const missed = results.every(r =>
          r.lookupFailed === false && r.matchedCount === 0 && r.code === 1 && !r.killed && r.signal === null)
        assert.ok(missed, 'Expected five where.exe misses: ' + JSON.stringify(results))
        assert.ok(other.pid > 0)
        assert.equal(other.exitCode, null)
        assert.equal(other.signalCode, null)
      } finally {
        other.kill()
        controller.abort()
        await cancelled
      }
      if (probeFailure) throw probeFailure
      await stopBackgroundExec()
      app.exit(0)
    }).catch(async error => {
      console.error(error)
      await Promise.race([stopBackgroundExec(), new Promise(done => setTimeout(done, 5000))])
      app.exit(1)
    })
  `)
  const electron = createRequire(import.meta.url)('electron') as string
  await promisify(execFile)(electron, [main], { windowsHide: true, timeout: 90_000 })
})
