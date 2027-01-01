import assert from 'node:assert/strict'
import { ChildProcess, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { ELECTRON_INSTALL_WAIT_MS, electronExecutable } from './fixtures/electron-executable.js'
import { confirmShell, StartupCheckError } from './fixtures/windows-pty-startup.js'
import { ConsoleCheckError, observeConsole } from './fixtures/windows-pty-console.js'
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

test('the request for a console that passes queries reaches the helper, and its answer reaches the session', async () => {
  for (const passesQueries of [true, undefined]) {
    const host = new Host()
    const started = spawnWindowsPty('shell', [], { cwd: '.', env: {}, cols: 90, rows: 34, passQueries: true }, undefined, () => host,
      () => ({ release() {}, members: () => [], terminate: () => true }))
    host.say({ ready: true })
    assert.deepEqual(host.requests, [{ start: { file: 'shell', args: [], cwd: '.', env: {}, cols: 90, rows: 34, passQueries: true } }])
    host.say({ pid: 100, ...(passesQueries ? { passesQueries } : {}) })
    assert.equal((await started).passesQueries, passesQueries)
    host.emit('exit', 0)
  }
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

function consoleInventory() {
  return new Map([
    [0, [{ pid: 100, created: 10n }]], // browser
    [100, [{ pid: 200, created: 20n }]], // helper
    [200, [{ pid: 300, created: 20n }, { pid: 400, created: 22n }]], // shell and console
  ])
}

test('console cleanup tracks original children across parents and ignores stale and reused PIDs', () => {
  const processes = consoleInventory()
  const browser = processes.get(0)!
  const children = processes.get(200)!
  const [shell, host] = children
  const other = { pid: 500, created: 23n }
  const stale = { pid: 600, created: 19n }
  children.push(other, stale)
  const checked: number[] = []
  const observation = observeConsole(100, 300, () => processes, (members, candidate) => {
    assert.deepEqual(members, [candidate, 300])
    checked.push(candidate)
    return candidate === 400
  })
  assert.deepEqual(checked, [400, 500])
  assert.equal(observation.gone(), false)
  assert.equal(observation.failure(), 'console host left behind {"shell":1,"console":1,"other":1,"stale":1}')

  // The old helper group has disappeared. Every original identity still matters.
  processes.delete(200)
  processes.delete(100)
  for (const [index, child] of [shell!, host!, other].entries()) {
    processes.set(700, [child, stale])
    assert.equal(observation.gone(), false)
    assert.equal(observation.failure(), 'console host left behind ' + JSON.stringify({
      shell: Number(index === 0), console: Number(index === 1), other: Number(index === 2), stale: 1,
    }))
  }
  processes.set(700, [stale, { ...shell!, created: 50n }, { ...host!, created: 51n }, { ...other, created: 52n }])
  assert.equal(observation.gone(), true)
  processes.clear()
  processes.set(0, browser)
  assert.equal(observation.gone(), true)
})

test('console capture requires a valid browser, helper, shell and one confirmed host', () => {
  const capture = (change: (p: ReturnType<typeof consoleInventory>) => void,
    client = (_members: readonly number[], pid: number): boolean => pid === 400) => {
    const processes = consoleInventory()
    change(processes)
    return observeConsole(100, 300, () => processes, client)
  }
  assert.throws(() => capture(p => p.delete(0)), /missing browser/)
  assert.throws(() => capture(p => p.delete(100)), /invalid helper/)
  assert.throws(() => capture(p => { p.set(700, p.get(100)!); p.delete(100) }), /invalid helper/)
  assert.throws(() => capture(p => { p.get(100)![0]!.created = 9n }), /invalid helper/)
  assert.throws(() => capture(p => p.get(200)!.shift()), /missing shell/)
  assert.throws(() => capture(p => { p.get(200)![0]!.created = 19n }), /shell predates helper/)
  assert.throws(() => capture(p => p.get(200)!.pop()), /expected one host, found 0/)
  assert.throws(() => capture(() => {}, () => false), /expected one host, found 0/)
  assert.throws(() => capture(p => p.get(200)!.push({ pid: 500, created: 23n }), () => true), /expected one host, found 2/)
  assert.throws(() => capture(() => {}, () => { throw new Error('private') }),
    new ConsoleCheckError('console capture: console query failed'))
  assert.throws(() => capture(p => p.set(700, [{ pid: 400, created: 30n }])), /duplicate process/)
})

test('console cleanup fails closed on a missing or inconsistent inventory', () => {
  let processes = consoleInventory()
  let unavailable = false
  const read = () => {
    if (unavailable) throw new Error('private')
    return processes
  }
  const observation = observeConsole(100, 300, read, () => true)
  processes = new Map()
  assert.throws(observation.gone, /browser identity missing or changed/)
  processes.set(0, [{ pid: 100, created: 10n }, { pid: 300, created: -1n }])
  assert.throws(observation.gone, /invalid process identity/)
  processes.set(0, [{ pid: 100, created: 11n }])
  assert.throws(observation.gone, /browser identity missing or changed/)
  processes.set(1, [{ pid: 100, created: 10n }])
  assert.throws(observation.gone, /duplicate process/)
  unavailable = true
  assert.throws(observation.gone, new ConsoleCheckError('console cleanup: process inventory unavailable'))
  assert.throws(() => observeConsole(100, 300, read, () => true),
    new ConsoleCheckError('console capture: process inventory unavailable'))
})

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

function startupFixture() {
  const state = { time: 0, output: '', alive: true, exited: false, echoOnly: false, refuse: false }
  const shell = {
    alive: () => state.alive, exited: () => state.exited, output: () => state.output,
    write(command: string) {
      state.output += command
      if (state.echoOnly) return
      // Simulate the reply from just the branch that cmd executed.
      const response = command.startsWith('echo ') ? 'ready' : state.refuse ? 'refused' : 'sent'
      const marker = command.split(' ').find(word => word.startsWith(`pty-^${response}-`))
      assert.ok(marker)
      state.output += marker.replace('^', '')
    },
  }
  const clock = { now: () => state.time, poll: async () => { state.time += 1_000 } }
  return { state, shell, clock }
}

test('an echoed command is not a shell reply and exit wins over a reply', async () => {
  const { state, shell, clock } = startupFixture()
  state.echoOnly = true
  await assert.rejects(confirmShell('plain', shell, clock), /Shell did not respond .*phase=shell, elapsedMs=20000/)
  state.echoOnly = false
  state.exited = true
  await assert.rejects(confirmShell('lost', shell, clock), /Shell exited during startup .*exited=true/)
})

test('the GUI can spend unused shell time but a launch reply never substitutes for its ready file', async () => {
  const { state, shell, clock } = startupFixture()
  const launch = await confirmShell('tree', shell, clock)
  await launch('start test', () => state.time === 21_000)
  assert.equal(state.time, 21_000)

  // A slower shell leaves less time for the child, even if its launch succeeds.
  const late = { ...shell, output: () => state.time < 26_000 ? '' : shell.output() }
  const missing = await confirmShell('console', late, clock)
  await assert.rejects(missing('start private-command', () => false), error => {
    assert.ok(error instanceof StartupCheckError)
    assert.equal(error.message, 'GUI did not start (mode=console, phase=gui, elapsedMs=40000, shellMs=5000, ' +
      'guiWaitMs=35000, hasOutput=true, reply=sent, alive=true, exited=false)')
    return true
  })
})

test('refused GUI launches and shell loss fail immediately, even alongside a ready file', async () => {
  const { state, shell, clock } = startupFixture()
  const declined = await confirmShell('tree', shell, clock)
  state.refuse = true
  await assert.rejects(declined('start test', () => true), /Shell refused GUI launch .*mode=tree, phase=gui/)
  state.refuse = false
  const lost = await confirmShell('console', shell, clock)
  state.alive = false
  await assert.rejects(lost('start test', () => true), /Shell exited during startup .*mode=console, phase=gui/)
  assert.equal(state.time, 0)
})

for (const mode of ['normal', 'crash', 'reports'] as const) test('real Windows Electron PTY ownership: ' + mode,
  { skip: process.platform !== 'win32', timeout: 180_000 + ELECTRON_INSTALL_WAIT_MS }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'desktop-pty-'))
    const report = join(root, 'report')
    const electron = spawn(electronExecutable(),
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
      if (mode === 'reports') return
      const { writeFile } = await import('node:fs/promises')
      await writeFile(join(root, 'check'), '')
      for (const name of ['tree', 'console']) {
        const until = Date.now() + 10_000
        while (!existsSync(join(root, name + '-alive')) && Date.now() < until) await delay(50)
        assert.ok(existsSync(join(root, name + '-alive')), name + ' killed an independent GUI application')
      }
    }
  })
