import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import { BackgroundGit } from './background-exec-git.js'
import { launchThread, type Executor } from './background-exec.js'
import { ELECTRON_INSTALL_WAIT_MS, electronExecutable } from './fixtures/electron-executable.js'
import { createGitFixture, findGitForTests, shellPath } from './fixtures/git-fixture.js'
import { emptyResult, type GitProcessSpec, type GitRunResult } from './git-process.js'

// The helper runs whatever program a spec names, so Node stands in for git except where git itself matters.
const node = process.execPath
const spec = (code: string, more: Partial<GitProcessSpec> = {}): GitProcessSpec =>
  ({ gitPath: node, args: ['-e', code], cwd: tmpdir(), env: process.env, timeoutMs: 60_000, maxStdoutBytes: 4 * 1024 * 1024, hookCommit: false, ...more })
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }

async function until(ready: () => boolean, what: string, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!ready()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`)
    await delay(20)
  }
}

/** A real launch thread whose every process launch first runs `before`, inside the call that would block in Windows. */
function slowThread(before: string, state?: Int32Array): Executor {
  return launchThread(new Worker(`
    const { workerData: { entry, state } } = require('node:worker_threads')
    const { ChildProcess } = require('node:child_process')
    const spawn = ChildProcess.prototype.spawn
    ChildProcess.prototype.spawn = function (...args) { ${before}; return spawn.apply(this, args) }
    import(entry)
  `, { eval: true, workerData: { entry: new URL('./background-exec-worker.js', import.meta.url).href, state } }))
}

function pool(t: TestContext, create: () => Executor = () => launchThread()): BackgroundGit {
  const git = new BackgroundGit(create)
  t.after(() => git.stop())
  return git
}

test('a blocked launch leaves this thread running, and a command withdrawn behind it never starts', async t => {
  const state = new Int32Array(new SharedArrayBuffer(8))
  const release = (): void => { Atomics.store(state, 1, 1); Atomics.notify(state, 1) }
  // Only a timer on this thread releases the launch. If the launch blocked this thread, the wait would run out.
  const git = pool(t, () => slowThread("Atomics.add(state, 0, 1); if (Atomics.wait(state, 1, 0, 30000) === 'timed-out') throw Error('This thread stalled')", state))
  t.after(release)
  const folder = await mkdtemp(join(tmpdir(), 'git-withdrawn-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const first = git.run(spec('console.log(1)'))
  await until(() => Atomics.load(state, 0) === 1, 'the first launch')
  const controller = new AbortController()
  let settled = false
  const withdrawn = git.run(spec("fs.writeFileSync('started', '')", { cwd: folder }), { signal: controller.signal }).finally(() => { settled = true })
  controller.abort()
  await delay(50)
  assert.equal(settled, false, 'a cancelled command waits for the helper')
  release()
  assert.equal((await first).stdout.toString().trim(), '1')
  const result = await withdrawn
  assert.deepEqual([result.cancelled, result.exitCode, result.stdout.length], [true, null, 0])
  assert.equal(existsSync(join(folder, 'started')), false)
})

test('a backlog of launches neither hides a finished command nor holds back a cancel', async t => {
  // No real processes, so the result does not depend on how fast this computer starts them.
  const [LAUNCHED, RELEASE, AT_EXIT, AT_CANCEL] = [0, 1, 2, 3]
  const state = new Int32Array(new SharedArrayBuffer(16))
  const release = (): void => { Atomics.store(state, RELEASE, 1); Atomics.notify(state, RELEASE) }
  const git = pool(t, () => launchThread(new Worker(`
    const { workerData: { entry, state } } = require('node:worker_threads')
    const { ChildProcess } = require('node:child_process')
    const end = child => { child.emit('exit', 0); child.emit('close', 0) }
    let first
    ChildProcess.prototype.spawn = function () {
      const launch = Atomics.add(state, ${LAUNCHED}, 1)
      if (launch === 0) { first = this; return 0 }
      if (launch === 1) Atomics.wait(state, ${RELEASE}, 0, 30000)
      setImmediate(() => { if (launch === 1) Atomics.store(state, ${AT_EXIT}, Atomics.load(state, ${LAUNCHED})); end(this) })
      return 0
    }
    const abort = AbortController.prototype.abort
    AbortController.prototype.abort = function () {
      Atomics.store(state, ${AT_CANCEL}, Atomics.load(state, ${LAUNCHED}))
      abort.call(this)
      end(first)
    }
    import(entry)
  `, { eval: true, workerData: { entry: new URL('./background-exec-worker.js', import.meta.url).href, state } })))
  t.after(release)
  const controller = new AbortController()
  const long = git.run(spec(''), { signal: controller.signal })
  await until(() => Atomics.load(state, LAUNCHED) === 1, 'the running command')
  const backlog = Array.from({ length: 8 }, () => git.run(spec('')))
  await until(() => Atomics.load(state, LAUNCHED) === 2, 'the first launch of the backlog')
  controller.abort()
  release()
  assert.equal((await long).cancelled, true)
  assert.deepEqual((await Promise.all(backlog)).map(result => result.exitCode), backlog.map(() => 0))
  const seen = { launched: state[LAUNCHED]!, atExit: state[AT_EXIT]!, atCancel: state[AT_CANCEL]! }
  assert.equal(seen.launched, 9)
  assert.ok(seen.atExit >= 2 && seen.atExit < 9, `the first exit waited for the whole backlog: ${JSON.stringify(seen)}`)
  assert.ok(seen.atCancel >= 2 && seen.atCancel < 9, `the cancel waited for the whole backlog: ${JSON.stringify(seen)}`)
})

test('input, output, environment, folder and limits are the same as without the helper', async t => {
  const helper = launchThread()
  let progress = 0
  helper.events.on('message', message => { if (message.event === 'output') progress++ })
  const git = pool(t, () => helper)
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'git helper ')))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const bytes = Buffer.alloc(1024 * 1024, Buffer.from(Array.from({ length: 256 }, (_, i) => i)))
  const echoed = await git.run(spec('process.stdin.pipe(process.stdout)', { stdin: bytes }))
  assert.ok(Buffer.isBuffer(echoed.stdout))
  assert.ok(echoed.stdout.equals(bytes), 'binary data changed on the way')
  assert.equal(progress, 0, 'output nobody listens to is sent only once, in the result')

  const seen = { stdout: '', stderr: '' }
  const text = '名前 — café\n'.repeat(20_000)
  const streamed = await git.run(spec('process.stdin.pipe(process.stdout); process.stdin.on("end", () => { console.error(process.env.HELPER_TEST, process.cwd()); process.exitCode = 3 })',
    { stdin: text, cwd: folder, env: { ...process.env, HELPER_TEST: 'sent' }, captureStdout: false }), { onOutput: (stream, chunk) => { seen[stream] += chunk } })
  assert.equal(seen.stdout, text)
  assert.equal(streamed.stdout.length, 0)
  assert.equal(streamed.exitCode, 3)
  assert.equal(streamed.stderr.trim(), `sent ${folder}`)
  assert.equal(seen.stderr, streamed.stderr, 'all output is delivered before the result')

  let forwarded = 0
  const limited = await git.run(spec("process.stdout.write('x'.repeat(50000)); setInterval(() => {}, 1000)",
    { maxStdoutBytes: 1000, captureStdout: false, limitStream: true }), {
    onOutput: (stream, chunk) => { if (stream === 'stdout') forwarded += Buffer.byteLength(chunk) },
  })
  assert.equal(limited.stdoutTruncated, true)
  assert.equal(limited.stdout.length, 0)
  assert.ok(forwarded <= 1000)

  const capped = await git.run(spec("process.stdout.write('x'.repeat(5000)); setInterval(() => {}, 1000)", { maxStdoutBytes: 1000 }))
  assert.deepEqual([capped.stdoutTruncated, capped.stdout.length], [true, 1000])
  const late = await git.run(spec('setInterval(() => {}, 1000)', { timeoutMs: 300 }))
  assert.deepEqual([late.timedOut, late.cancelled], [true, false])
  await assert.rejects(git.run(spec('', { gitPath: join(folder, 'missing.exe') })), { code: 'ENOENT' })
  assert.equal((await git.run(spec('console.log(1)'), { onOutput: () => { throw new Error('listener') } })).stdout.toString().trim(), '1')
  assert.equal((await git.run(spec(''), { signal: AbortSignal.abort() })).cancelled, true)
})

test('a cancel after output has arrived still ends everything the command started', async t => {
  const git = pool(t)
  const controller = new AbortController()
  let child = 0
  const result = await git.run(spec(`
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
    console.log(child.pid)
    setInterval(() => {}, 1000)
  `), { signal: controller.signal, onOutput: (_stream, text) => { child = Number(text); controller.abort() } })
  assert.equal(result.cancelled, true)
  assert.ok(child > 1)
  await until(() => !alive(child), 'the command\'s own child to end', 5_000)
})

/** A helper that says only what a test makes it say. */
class Scripted {
  readonly events = new EventEmitter()
  readonly sent: { id?: number; cancel?: number }[] = []
  terminated = 0
  send = (request: object): void => { this.sent.push(request) }
  terminate = (): void => { this.terminated++ }
  say(message: object): void { this.events.emit('message', message) }
  reply(id: number, result: Partial<GitRunResult> = { exitCode: 0 }): void { this.say({ id, git: emptyResult(result) }) }
}
function scripted(t: TestContext): { git: BackgroundGit; helpers: Scripted[]; settled: string[]; run: (name: string, signal?: AbortSignal) => void } {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const helpers: Scripted[] = []
  const git = new BackgroundGit(() => { const helper = new Scripted(); helpers.push(helper); return helper as unknown as Executor })
  const settled: string[] = []
  const run = (name: string, signal?: AbortSignal): void => {
    void git.run(spec(name, { timeoutMs: 1_000 }), { signal }).then(
      result => settled.push(`${name}: ${result.cancelled ? 'cancelled' : result.exitCode}`), (error: Error) => settled.push(`${name}: ${error.message}`))
  }
  return { git, helpers, settled, run }
}

test('a crashed helper fails its commands once, replays none, and the next command gets a new helper', async t => {
  const { helpers, settled, run } = scripted(t)
  run('one'); run('two')
  helpers[0]!.say({ event: 'launching', id: 1 })
  helpers[0]!.events.emit('exit', 7)
  await turn()
  assert.deepEqual(settled.splice(0), ['one: The Git helper stopped before git finished (7)', 'two: The Git helper stopped before git finished (7)'])
  assert.equal(helpers.length, 1)
  run('three')
  assert.deepEqual(helpers[1]!.sent.map(request => request.id), [3])
  helpers[1]!.reply(3)
  await turn()
  assert.deepEqual(settled, ['three: 0'])
})

test('a silent helper is ended, and nothing settles or moves on until it has exited', async t => {
  const { helpers, settled, run } = scripted(t)
  const controller = new AbortController()
  run('first write', controller.signal)
  controller.abort()
  const [helper] = helpers
  assert.deepEqual(helper!.sent.slice(1), [{ cancel: 1 }])
  t.mock.timers.tick(299_999)
  assert.equal(helper!.terminated, 0)
  t.mock.timers.tick(1)
  assert.equal(helper!.terminated, 1)
  const withdrawn = new AbortController()
  run('second write'); run('withdrawn', withdrawn.signal)
  withdrawn.abort()
  // The old helper may still be writing. None of this shows that it has stopped.
  helper!.say({ event: 'launching', id: 1 })
  helper!.reply(1)
  helper!.events.emit('error', new Error('late'))
  t.mock.timers.tick(1_000_000)
  await turn()
  assert.deepEqual(settled.splice(0), ['withdrawn: cancelled'])
  assert.deepEqual([helpers.length, helper!.sent.length, helper!.terminated], [1, 2, 1])
  helper!.events.emit('exit', 1)
  await turn()
  assert.deepEqual(settled.splice(0), ['first write: The Git helper did not respond'])
  assert.deepEqual(helpers[1]!.sent.map(request => request.id), [2])
  helpers[1]!.reply(2)
  await turn()
  assert.deepEqual(settled, ['second write: 0'])
})

test('more requests do not keep a silent helper alive, and its replacement is watched too', async t => {
  const { helpers, settled, run } = scripted(t)
  for (const round of [0, 1]) {
    for (let minute = 0; minute < 5; minute++) {
      assert.equal(helpers[round]?.terminated ?? 0, 0)
      run(`${round}-${minute}`)
      t.mock.timers.tick(60_000)
    }
    assert.equal(helpers[round]!.terminated, 1)
    helpers[round]!.events.emit('exit', 1)
    await turn()
    assert.deepEqual(settled.splice(0), [0, 1, 2, 3, 4].map(minute => `${round}-${minute}: The Git helper did not respond`))
  }
})

test('the replacement of a helper that crashed before its first launch gets a deadline of its own', async t => {
  const { helpers, settled, run } = scripted(t)
  // Asked again just before, and long after, the crashed helper's deadline.
  for (const [round, wait] of [299_999, 1_000_000].entries()) {
    const crashed = round * 2
    run('crashed')
    helpers[crashed]!.events.emit('exit', 1)
    t.mock.timers.tick(wait)
    run('retried')
    t.mock.timers.tick(299_999)
    assert.equal(helpers[crashed + 1]!.terminated, 0)
    t.mock.timers.tick(1)
    assert.equal(helpers[crashed + 1]!.terminated, 1)
    helpers[crashed + 1]!.events.emit('exit', 1)
    await turn()
    assert.deepEqual(settled.splice(0), ['crashed: The Git helper stopped before git finished (1)', 'retried: The Git helper did not respond'])
  }
})

test('time spent queued behind other launches does not count, and a launch that never returns does', async t => {
  const { helpers, settled, run } = scripted(t)
  run('slow'); run('stuck')
  const [helper] = helpers
  t.mock.timers.tick(200_000)
  helper!.say({ event: 'launching', id: 1 })
  t.mock.timers.tick(300_999)
  helper!.reply(1)
  // Any word from the helper restarts the wait for the next launch.
  t.mock.timers.tick(299_999)
  assert.equal(helper!.terminated, 0)
  helper!.say({ event: 'launching', id: 2 })
  t.mock.timers.tick(300_999)
  assert.equal(helper!.terminated, 0)
  t.mock.timers.tick(1)
  assert.equal(helper!.terminated, 1)
  helper!.events.emit('exit', 1)
  await turn()
  assert.deepEqual(settled, ['slow: 0', 'stuck: The Git helper did not respond'])
})

test('a helper error waits for its exit, and a helper that cannot start fails only that command', async t => {
  const { helpers, settled, run } = scripted(t)
  run('one')
  helpers[0]!.events.emit('error', new Error('broken'))
  await turn()
  assert.deepEqual([settled.length, helpers[0]!.terminated], [0, 1])
  helpers[0]!.events.emit('exit', 1)
  await turn()
  assert.deepEqual(settled, ['one: broken'])
  let starts = 0
  const flaky = pool(t, () => { if (++starts === 1) throw new Error('no helper'); return launchThread() })
  await assert.rejects(flaky.run(spec('')), /no helper/)
  assert.equal((await flaky.run(spec('console.log(1)'))).stdout.toString().trim(), '1')
})

test('stopping ends a helper that is stuck in a launch, answers everything and takes no more work', async t => {
  const { git, helpers, settled, run } = scripted(t)
  run('stuck')
  helpers[0]!.say({ event: 'launching', id: 1 })
  let stopped = false
  void git.stop()!.then(() => { stopped = true })
  assert.equal(helpers[0]!.terminated, 1)
  run('after')
  await turn()
  assert.deepEqual([stopped, settled.splice(0)], [false, ['after: Desktop is shutting down']])
  helpers[0]!.events.emit('exit', 0)
  await turn()
  assert.deepEqual([stopped, settled, helpers.length], [true, ['stuck: Desktop is shutting down'], 1])
  await new BackgroundGit(() => { throw new Error('not needed') }).stop()
})

const installed = await findGitForTests()
test('on the Windows Desktop git starts in the helper, and killing only the browser process ends it all',
  { skip: process.platform !== 'win32' || !installed, timeout: 180_000 + ELECTRON_INSTALL_WAIT_MS }, async t => {
    const fixture = (await createGitFixture())!
    t.after(() => fixture.cleanup())
    const repo = fixture.repo('desktop')
    const report = join(fixture.root, 'report.json'), hookPid = join(fixture.root, 'hook.pid')
    const hook = join(fixture.root, 'hook.cjs')
    writeFileSync(hook, `
      const fs = require('node:fs')
      fs.writeFileSync(${JSON.stringify(hookPid + '.tmp')}, String(process.pid))
      fs.renameSync(${JSON.stringify(hookPid + '.tmp')}, ${JSON.stringify(hookPid)})
      setInterval(() => {}, 1000)
    `)
    const main = join(fixture.root, 'main.mjs')
    const url = (name: string): string => JSON.stringify(new URL(name, import.meta.url).href)
    writeFileSync(main, `
      import { app } from 'electron'
      import { ChildProcess } from 'node:child_process'
      import { existsSync, writeFileSync } from 'node:fs'
      import { GitRunner } from ${url('./git-runner.js')}
      import { runGitInHelper } from ${url('./background-exec-git.js')}
      import { configureWindowsProcessWatchdogReporter } from ${url('./windows-process-watchdog.js')}
      app.setPath('userData', ${JSON.stringify(join(fixture.root, 'data'))})
      app.disableHardwareAcceleration()
      const failures = []
      configureWindowsProcessWatchdogReporter(message => failures.push(message))
      let launches = 0
      const spawn = ChildProcess.prototype.spawn
      ChildProcess.prototype.spawn = function (...args) { launches++; return spawn.apply(this, args) }
      app.whenReady().then(async () => {
        const make = gitPath => new GitRunner({ gitPath, gitVersion: { major: 2, minor: 55 }, hooksDirectory: ${JSON.stringify(join(fixture.root, 'none'))} })
        const runner = make(${JSON.stringify(installed!.path)})
        const cwd = ${JSON.stringify(repo)}
        const text = error => error.name + ': ' + error.message
        const version = await runner.run({ cwd, args: ['--version'] })
        const parent = await runGitInHelper({ gitPath: ${JSON.stringify(node)}, args: ['-p', 'process.ppid'], cwd, env: process.env, timeoutMs: 60000, maxStdoutBytes: 1000, hookCommit: false })
        const bytes = Buffer.from(Array.from({ length: 70000 }, (_, i) => i % 256))
        const echo = await runGitInHelper({ gitPath: ${JSON.stringify(node)}, args: ['-e', 'process.stdin.pipe(process.stdout)'], cwd, env: process.env, timeoutMs: 60000, maxStdoutBytes: 100000, hookCommit: false, stdin: bytes })
        const missingGit = await make(${JSON.stringify(join(fixture.root, 'missing.exe'))}).run({ cwd, args: ['--version'] }).catch(text)
        const missingFolder = await runner.run({ cwd: cwd + '-gone', args: ['status'] }).catch(text)
        void runner.run({ cwd, kind: 'write', args: ['commit', '--allow-empty', '-m', 'held'] }).catch(() => {})
        while (!existsSync(${JSON.stringify(hookPid)})) await new Promise(resolve => setTimeout(resolve, 50))
        writeFileSync(${JSON.stringify(report)}, JSON.stringify({ browser: process.pid, helper: Number(parent.stdout), launches, failures,
          binary: Buffer.isBuffer(echo.stdout) && echo.stdout.equals(bytes), version: version.stdout.toString(), missingGit, missingFolder }))
      }).catch(error => { writeFileSync(${JSON.stringify(report)}, JSON.stringify({ error: String(error.stack) })); app.exit(1) })
    `)
    writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\nexec "${shellPath(node)}" "${shellPath(hook)}"\n`, { mode: 0o755 })
    const electron = spawn(electronExecutable(), [main], { env: fixture.env, windowsHide: true, stdio: 'ignore' })
    t.after(() => { electron.kill() })
    await until(() => existsSync(report), 'the Desktop report', 120_000)
    const seen = JSON.parse(readFileSync(report, 'utf8'))
    assert.equal(seen.error, undefined)
    assert.match(seen.version, /^git version /)
    assert.equal(seen.binary, true, 'binary input and output survive Electron’s own IPC')
    assert.equal(seen.browser, electron.pid)
    assert.notEqual(seen.helper, seen.browser)
    assert.equal(seen.launches, 0, 'nothing was started on the UI thread')
    assert.deepEqual(seen.failures, [], 'the watchdog works inside the helper')
    assert.equal(seen.missingGit, 'GitUnavailableError: git was not found')
    assert.match(seen.missingFolder, /^Error: The folder .*-gone no longer exists$/)
    const held = Number(readFileSync(hookPid, 'utf8'))
    assert.ok(alive(held) && alive(seen.helper))
    // One process, not its tree: only Windows can end the rest.
    process.kill(seen.browser)
    await until(() => !alive(held) && !alive(seen.helper), 'the helper, git and its hook to end', 20_000)
  })
