import assert from 'node:assert/strict'
import { ChildProcess, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { checkFallbackTarget, FallbackCheckError, spawnFallbackTarget } from './fixtures/windows-pty-fallback.js'
import { PtySession } from './pty-session.js'
import { observeReviewerPty } from './reviewer-slots.js'
import { spawnWindowsPty, type PtyEvent, type PtyRequest } from './windows-pty.js'

class Host extends EventEmitter {
  pid = 42
  requests: PtyRequest[] = []
  kills = 0
  postMessage(message: PtyRequest): void { this.requests.push(structuredClone(message)) }
  kill(): boolean { this.kills++; return true }
  say(message: PtyEvent): void { this.emit('message', message) }
}

function launch(options: { noJob?: boolean; guard?: () => string[] } = {}) {
  const host = new Host(), controller = new AbortController(), events: string[] = []
  const started = spawnWindowsPty('shell', ['a'], { cwd: '.', env: { ONLY: 'yes' }, cols: 90, rows: 34, signal: controller.signal },
    options.guard, () => host, () => {
      events.push('armed')
      const release = () => { events.push('released') }
      return options.noJob ? { release } : { release, members: () => [], terminate() { events.push('terminated'); return true } }
    })
  return { host, controller, started, events }
}

test('a failed watchdog or withdrawn guard reaps the idle helper without dispatch', async () => {
  for (const noJob of [false, true]) {
    const { host, started, events } = launch({ noJob, guard: () => { throw new Error('withdrawn') } })
    host.say({ ready: true })
    assert.equal(host.requests.length, 0)
    assert.equal(host.kills, noJob ? 1 : 0)
    host.emit('exit', 1)
    await assert.rejects(started, noJob ? /protect/ : /withdrawn/)
    assert.equal(events.at(-1), 'released')
  }
})

test('abort and lost helper during launch wait for teardown and never retry', async () => {
  for (const abort of [true, false]) {
    const { host, started, events, controller } = launch()
    let done = false
    const failed = assert.rejects(started, abort ? /cancelled/ : /unexpectedly/).then(() => { done = true })
    host.say({ ready: true })
    if (abort) controller.abort(new Error('cancelled'))
    await turn()
    assert.equal(done, false)
    if (abort) host.say({ pid: 100 })
    host.emit('exit', 1)
    await failed
    assert.equal(host.requests.length, 1)
    assert.ok(events.includes('terminated'))
    assert.equal(events.at(-1), 'released')
  }
})

test('guard runs once at dispatch, startup abort detaches and console close preserves final data and exit', async () => {
  const { host, started, events, controller } = launch({ guard: () => { events.push('guard'); return ['b'] } })
  assert.deepEqual(events, [])
  host.say({ ready: true })
  host.say({ ready: true })
  assert.deepEqual(events, ['armed', 'guard'])
  assert.deepEqual(host.requests, [{ start: { file: 'shell', args: ['a', 'b'], cwd: '.', env: { ONLY: 'yes' }, cols: 90, rows: 34 } }])
  host.say({ pid: 100 })
  const pty = await started
  controller.abort()
  assert.equal(pty.pid, 100)
  pty.resize(110, 30)
  pty.write('input')
  host.say({ output: 'last' })
  const received: string[] = []
  pty.onExit(() => received.push('first'))
  pty.onData(text => received.push(text))
  pty.kill()
  pty.dispose!()
  assert.deepEqual(host.requests.slice(1), [{ cols: 110, rows: 30 }, { input: 'input' }, { read: 4 }, { stop: 'console' }])
  assert.equal(host.kills, 0)
  host.say({ exit: { exitCode: 37 } })
  assert.deepEqual(events.slice(2), ['released'])
  host.emit('exit', 0)
  await pty.closed
  pty.onExit(event => received.push(String(event.exitCode)))
  assert.deepEqual(received, ['last', 'first', '37'])
})

test('cancelled reviewer startup releases on confirmed Windows close even when early output delays onExit', async () => {
  const { host, started } = launch()
  let released = 0
  const session = new PtySession({
    file: 'test', args: [], cwd: process.cwd(), env: {},
    spawnPty: observeReviewerPty(() => started, () => () => { released++ }),
  })
  const cancelled = assert.rejects(session.start(), /cancelled/)
  host.say({ ready: true })
  host.say({ pid: 100 })
  host.say({ output: 'early' })
  host.say({ exit: { exitCode: 1 } })
  const stop = session.stop()
  await turn()
  assert.equal(released, 0, 'the helper has not confirmed cleanup')
  host.emit('exit', 0)
  await Promise.all([cancelled, stop])
  assert.equal(released, 1)
  const output: string[] = []
  const pty = await started
  pty.onData(text => output.push(text))
  assert.deepEqual(output, ['early'])
  assert.equal(released, 1, 'the delayed exit event cannot release the slot twice')
})

test('a late consumer receives early output before the exit even when a relay subscribed first', async () => {
  const { host, started } = launch()
  host.say({ ready: true })
  host.say({ pid: 100 })
  host.say({ output: 'last' })
  host.say({ exit: { exitCode: 37 } })
  host.emit('exit', 0)
  const pty = await started
  const received: string[] = []
  pty.onExit(() => received.push('relay'))
  pty.onData(text => received.push(text))
  pty.onExit(event => received.push(String(event.exitCode)))
  assert.deepEqual(received, ['last', 'relay', '37'])
})

test('a tree stop waits for helper exit, including after loss, and credits follow consumption', async () => {
  const { host, started, events } = launch()
  host.say({ ready: true })
  host.say({ pid: 99 })
  const pty = await started
  host.say({ output: 'abc' })
  const received: string[] = []
  pty.onData(chunk => received.push(chunk))
  pty.onExit(({ exitCode }) => received.push(String(exitCode)))
  const closed = pty.stopTree!().then(() => received.push('closed'))
  host.emit('error', new Error('lost'))
  await turn()
  assert.deepEqual(received, ['abc'])
  assert.deepEqual(host.requests.slice(1), [{ read: 3 }, { stop: 'tree' }])
  host.emit('exit', 1)
  await closed
  assert.deepEqual(received, ['abc', '1', 'closed'])
  assert.ok(events.includes('terminated'))
})

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }

test('fallback requires a live child signal and restores the native loader before inspecting or reaping', async t => {
  for (const mode of ['missing', 'exited', 'silent', 'refused', 'cached', 'threw', 'success']) {
    await t.test(mode, async t => {
      const load = () => { throw new Error('unexpected real lookup') }
      const koffi = { load }
      let child: ChildProcess | undefined
      let attempts = 0, inspections = 0, confirmations = 0
      t.after(() => { if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill() })
      const result = checkFallbackTarget({
        start() {
          const script = mode === 'exited' ? 'process.exit(3)' : mode === 'silent'
            ? "process.send('wrong'); setTimeout(() => {}, 60000)" : undefined
          const file = mode === 'missing' ? join(tmpdir(), 'missing-private-command-' + process.pid, 'node') : process.execPath
          return child = spawnFallbackTarget(file, script)
        },
        koffi, alive, readinessMs: mode === 'silent' ? 500 : 20_000,
        async killTree(pid) {
          attempts++
          assert.equal(pid, child!.pid)
          assert.notEqual(koffi.load, load)
          if (mode !== 'cached') assert.throws(koffi.load, /unavailable/)
          if (mode === 'threw') throw new Error('private-command')
          if (mode === 'refused') return false
          if (mode === 'success') child!.kill()
          return true
        },
        created() {
          if (koffi.load === load) inspections++
          return 116444736000000000n
        },
        async confirmGone(pid) {
          assert.equal(koffi.load, load)
          assert.equal(alive(pid), false)
          confirmations++
        },
      })
      const reason = new Map([
        ['missing', /spawn failed ENOENT/], ['exited', /exited before readiness/], ['silent', /readiness timeout/],
        ['refused', /returned false .*"alive":true.*"calls":1,"createdOffsetMs":-/],
        ['cached', /native lookup not exercised/], ['threw', /fallback threw/],
      ]).get(mode)
      if (reason) await assert.rejects(result, error => {
        assert.ok(error instanceof FallbackCheckError)
        assert.match(error.message, reason)
        assert.doesNotMatch(error.message, /private-command|cleanup unconfirmed/)
        return true
      })
      else await result
      assert.equal(attempts, ['missing', 'exited', 'silent'].includes(mode) ? 0 : 1)
      assert.equal(inspections, ['refused', 'cached', 'threw'].includes(mode) ? 1 : 0)
      assert.equal(confirmations, mode === 'success' ? 1 : 0)
      assert.equal(koffi.load, load)
      if (child?.pid) assert.ok(child.exitCode !== null || child.signalCode !== null)
    })
  }
})

test('fallback preserves both the original failure and an unconfirmed cleanup', async () => {
  const load = () => { throw new Error('unexpected real lookup') }
  const koffi = { load }
  let restored = false
  const child = Object.assign(new ChildProcess(), {
    pid: 42, kill: () => { restored = koffi.load === load; return false },
  })
  await assert.rejects(checkFallbackTarget({
    start() { queueMicrotask(() => child.emit('message', 'ready')); return child },
    koffi, cleanupMs: 10, alive: () => true, created: () => { throw new Error('private-command') },
    async killTree() { assert.throws(koffi.load, /unavailable/); return false },
    async confirmGone() { assert.fail('unexpected exit') },
  }), /fallback returned false .*cleanup unconfirmed/)
  assert.ok(restored)
})

for (const mode of ['normal', 'crash'] as const) test('real Windows Electron PTY ownership: ' + mode,
  { skip: process.platform !== 'win32', timeout: 180_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'desktop-pty-'))
    const report = join(root, 'report')
    const electron = spawn(createRequire(import.meta.url)('electron') as string,
      [fileURLToPath(new URL('./fixtures/windows-pty-electron.js', import.meta.url)), root, mode, process.execPath], { windowsHide: true, stdio: 'ignore' })
    const gone = new Promise(resolve => electron.once('exit', resolve))
    t.after(async () => {
      electron.kill()
      await gone
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
    })
    const deadline = Date.now() + 135_000
    while (!existsSync(report) && electron.exitCode === null && Date.now() < deadline) await delay(50)
    assert.ok(existsSync(report), 'Electron did not finish, code ' + electron.exitCode)
    const result = JSON.parse(await readFile(report, 'utf8'))
    assert.equal(result.error, undefined, result.error)
    if (mode === 'crash') {
      const { helper, pid } = result
      assert.ok(alive(helper) && alive(pid))
      electron.kill() // Only the browser, never its descendants.
      const until = Date.now() + 20_000
      while ((alive(helper) || alive(pid)) && Date.now() < until) await delay(20)
      assert.ok(!alive(helper) && !alive(pid))
    } else {
      assert.equal(await gone, 0)
      const { writeFile } = await import('node:fs/promises')
      await writeFile(join(root, 'check'), '')
      for (const name of ['tree', 'console']) {
        const until = Date.now() + 10_000
        while (!existsSync(join(root, name + '-alive')) && Date.now() < until) await delay(50)
        assert.ok(existsSync(join(root, name + '-alive')), name + ' killed an independent GUI application')
      }
    }
  })
