import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { text } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises'
import { ELECTRON_INSTALL_WAIT_MS, electronExecutable } from './fixtures/electron-executable.js'
import { startPipedProcessHere, startPipedProcessInHelper, type PipedCommand, type PipedEvent, type PipedHelper, type PipedProcess, type PipedRequest } from './piped-process.js'

const node = process.execPath
const command = (code: string, more: Partial<PipedCommand> = {}): PipedCommand => ({ file: node, args: ['-e', code], cwd: tmpdir(), env: process.env, ...more })
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }

async function until(ready: () => boolean, what: string, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!ready()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`)
    await delay(20)
  }
}

async function folder(t: TestContext): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'piped-process-'))
  t.after(() => rm(path, { recursive: true, force: true, maxRetries: 5 }))
  return path
}

/** The real helper code in a real process. Node's own messages stand in for Electron's. `before` runs inside each launch. */
function realHelper(before = ''): PipedHelper & { exits: number } {
  const child = spawn(node, ['-e', `
    const { ChildProcess } = require('node:child_process')
    const spawn = ChildProcess.prototype.spawn
    ChildProcess.prototype.spawn = function (...args) { ${before}; return spawn.apply(this, args) }
    process.parentPort = { postMessage: message => process.send(message), on: (event, listener) => process.on(event, data => listener({ data })) }
    import(${JSON.stringify(new URL('./piped-process-host.js', import.meta.url).href)})
  `], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced', windowsHide: true })
  const helper = {
    exits: 0, events: child as EventEmitter,
    send: (request: PipedRequest) => { child.send(request, () => {}) },
    terminate: () => { child.kill('SIGKILL') },
  }
  child.once('exit', () => { helper.exits++ })
  return helper
}

const ways: [string, (command: PipedCommand) => PipedProcess][] = [
  ['in this process', startPipedProcessHere],
  ['in a helper', request => startPipedProcessInHelper(request, () => realHelper())],
]
for (const [where, start] of ways) {
  test(`a conversation ${where} keeps its order, text, folder and environment`, async t => {
    const cwd = await folder(t)
    const line = '名前 — café '.repeat(20_000)
    const program = start(command(`
      console.log(process.env.PIPED_TEST, require('node:path').basename(process.cwd()))
      process.stderr.write('x'.repeat(200000))
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => { process.stdout.write(line + '\\n') }).on('close', () => console.log('end'))
    `, { cwd, env: { ...process.env, PIPED_TEST: 'sent' }, drainStderr: true }))
    // Before it runs, so the input has to wait for it.
    program.write(line + '\n')
    program.write('two\n')
    await program.started
    const seen: string[] = []
    for await (const got of createInterface({ input: program.stdout })) {
      seen.push(got)
      if (got === 'two') break
    }
    assert.equal(seen[0], `sent ${cwd.split(/[\\/]/).at(-1)}`)
    assert.ok(seen[1] === line, 'text that was split into chunks changed on the way')
    assert.equal(seen[2], 'two')
    await program.finish(30_000)
    await program.exited
    await program.stop()
  })

  test(`everything a program ${where} wrote before it exits arrives`, async () => {
    const program = start(command("process.stdout.write('x'.repeat(3_000_000) + 'last')"))
    const output = await text(program.stdout)
    assert.deepEqual([output.length, output.slice(-4)], [3_000_004, 'last'])
    await program.exited
    await program.stop()
  })

  test(`a program ${where} that only prints gets no input, and both its outputs arrive to the end`, async () => {
    // Its stdout ends when it exits, with an error. Its stderr ends later, with a child that still writes there.
    const program = start(command(`
      process.stdin.resume().on('end', () => {
        fs.writeSync(1, 'out ')
        const late = "setTimeout(() => fs.writeSync(2, 'x'.repeat(200000) + ' err'), 500)"
        require('node:child_process').spawn(process.execPath, ['-e', late], { stdio: ['ignore', 'ignore', 'inherit'], detached: true, windowsHide: true }).unref()
        process.exitCode = 3
      })
    `, { printsOnly: true }))
    const output = await text(program.stdout)
    assert.deepEqual([output.length, output.slice(0, 5), output.slice(-4)], [200_008, 'out x', ' err'])
    await program.exited
    await program.stop()
  })

  test(`a program that is missing ${where} rejects, and settles everything else`, async t => {
    const program = start(command('', { file: join(await folder(t), 'missing.exe') }))
    await assert.rejects(program.started, { code: 'ENOENT' })
    assert.equal(await text(program.stdout), '')
    await program.exited
    program.write('ignored')
    await Promise.all([program.finish(30_000), program.stop()])
  })

  test(`stopping ${where} ends what the program started too`, async () => {
    const program = start(command(`
      // Detached on Windows, or Node itself would end it together with its parent.
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, detached: process.platform === 'win32' })
      console.log(child.pid)
      setInterval(() => {}, 1000)
    `))
    let child = 0
    for await (const line of createInterface({ input: program.stdout })) { child = Number(line); break }
    assert.ok(child > 1)
    await program.stop()
    await until(() => !alive(child), 'the child of the program to end', 5_000)
    await program.exited
  })

  test(`stopping ${where} ends what still prints after a program that only prints has exited`, { skip: process.platform === 'win32' }, async () => {
    const program = start(command(`
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' })
      child.unref()
      console.log(child.pid)
    `, { printsOnly: true }))
    let child = 0
    // The iterator would end the output with it, and the output has to be open still.
    program.stdout.on('data', (chunk: Buffer) => { child ||= Number(String(chunk)) })
    await program.exited
    await until(() => child > 1, 'the child of the program')
    assert.ok(alive(child))
    await program.stop()
    await until(() => !alive(child), 'the child of the program to end', 5_000)
  })

  test(`finishing ${where} waits for a program that still saves something`, async t => {
    const saved = join(await folder(t), 'saved')
    const program = start(command(`
      process.stdin.resume().on('end', () => setTimeout(() => { fs.writeFileSync(${JSON.stringify(saved)}, ''); console.log('more') }, 400))
      console.log('answer')
    `))
    for await (const _line of createInterface({ input: program.stdout })) break
    await program.finish(30_000)
    assert.ok(existsSync(saved), 'it was ended before it had saved')
  })

  test(`a program ${where} that ignores the end of its input is ended after the grace, or at once by a stop`, async () => {
    const stubborn = command("process.stdin.resume(); setInterval(() => {}, 1000); console.log('answer')")
    for (const [grace, cut] of [[300, false], [60_000, true]] as const) {
      const program = start(stubborn)
      for await (const _line of createInterface({ input: program.stdout })) break
      const begun = performance.now(), finished = program.finish(grace)
      if (cut) await program.stop()
      await finished
      const took = performance.now() - begun
      assert.ok(cut ? took < 30_000 : took >= 250, `${took} ms`)
      await program.exited
    }
  })
}

test('a program held in its launch does not disturb another conversation, and a stop ends it as soon as it exists', async t => {
  const release = join(await folder(t), 'release')
  const sleep = `while (!fs.existsSync(${JSON.stringify(release)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)`
  const held = startPipedProcessInHelper(command("console.log('ran'); setInterval(() => {}, 1000)"), () => realHelper(sleep))
  let started = false, stopped = false
  held.started.then(() => { started = true }, () => {})
  const saved = `${release}.saved`
  const other = startPipedProcessInHelper(command(`
    process.stdin.resume().on('end', () => setTimeout(() => fs.writeFileSync(${JSON.stringify(saved)}, ''), 300))
    console.log('answer')
  `), () => realHelper())
  for await (const _line of createInterface({ input: other.stdout })) break
  await other.finish(20_000)
  assert.ok(existsSync(saved))
  assert.equal(started, false)
  const stop = held.stop().then(() => { stopped = true })
  await delay(100)
  assert.equal(stopped, false, 'a stop is answered only when the program is gone')
  writeFileSync(release, '')
  await stop
  await held.exited
})

test('a helper that dies settles its conversation, and Windows ends the program', { skip: process.platform !== 'win32' }, async () => {
  const helper = realHelper()
  const program = startPipedProcessInHelper(command('console.log(process.pid); setInterval(() => {}, 1000)'), () => helper)
  let pid = 0
  for await (const line of createInterface({ input: program.stdout })) { pid = Number(line); break }
  helper.terminate()
  await program.exited
  await Promise.all([program.stop(), program.finish(60_000)])
  await until(() => !alive(pid), 'the program to end', 10_000)
})

/** A helper that says only what a test makes it say. */
class Scripted implements PipedHelper {
  readonly events = new EventEmitter()
  readonly sent: PipedRequest[] = []
  terminated = 0
  send = (request: PipedRequest): void => { this.sent.push(request) }
  terminate = (): void => { this.terminated++ }
  say(message: PipedEvent): void { this.events.emit('message', message) }
}
function scripted(t: TestContext): { helper: Scripted; program: PipedProcess; settled: string[]; note: (name: string, done: Promise<unknown>) => void } {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const helper = new Scripted(), settled: string[] = []
  const program = startPipedProcessInHelper(command(''), () => helper)
  const note = (name: string, done: Promise<unknown>): void => { void done.then(() => settled.push(name), (error: Error) => settled.push(`${name}: ${error.message}`)) }
  note('started', program.started)
  note('exited', program.exited)
  return { helper, program, settled, note }
}

test('a helper is ended only after its last message, and an exit without all output is not the last', async t => {
  const { helper, program, settled } = scripted(t)
  helper.say({ event: 'started' })
  helper.say({ event: 'exited' })
  helper.say({ event: 'output', chunk: Buffer.from('last') })
  assert.equal(helper.terminated, 0)
  helper.say({ event: 'closed' })
  assert.equal(helper.terminated, 1)
  assert.equal(await text(program.stdout), 'last')
  assert.deepEqual(settled, ['started', 'exited'])
  await program.stop()
  assert.equal(helper.sent.length, 1, 'nothing is asked of a helper that is done')
  helper.events.emit('exit', 0)
})

test('a stop is answered when the whole tree is gone, not when the program has exited', async t => {
  const { helper, program, settled, note } = scripted(t)
  helper.say({ event: 'started' })
  note('stopped', program.stop())
  helper.say({ event: 'closed' })
  helper.say({ event: 'exited' })
  await turn()
  assert.deepEqual([settled.splice(0), helper.terminated], [['started', 'exited'], 0])
  helper.say({ event: 'stopped' })
  await turn()
  assert.deepEqual([settled, helper.terminated], [['stopped'], 1])
  helper.events.emit('exit', 0)
})

test('a helper that never confirms a start is ended, and its exit settles everything', async t => {
  const { helper, program, settled, note } = scripted(t)
  t.mock.timers.tick(200_000)
  // The helper cannot answer this while Windows starts the program, so the start's limit still holds.
  note('stopped', program.stop())
  t.mock.timers.tick(99_999)
  assert.equal(helper.terminated, 0)
  t.mock.timers.tick(1)
  assert.equal(helper.terminated, 1)
  await turn()
  assert.deepEqual(settled, [], 'the helper may still be running the program')
  helper.events.emit('exit', 1)
  await turn()
  assert.deepEqual(settled.sort(), ['exited', 'started: The CLI helper stopped', 'stopped'])
})

test('a helper that never confirms a stop is ended after the program’s own time', async t => {
  for (const [ask, limit] of [
    [(program: PipedProcess) => program.stop(), 60_000],
    [(program: PipedProcess) => program.finish(5_000), 65_000],
  ] as const) {
    for (const early of [false, true]) await t.test(`${limit} ms, asked ${early ? 'during' : 'after'} the launch`, async t => {
      const { helper, program, settled, note } = scripted(t)
      if (early) note('done', ask(program))
      helper.say({ event: 'started' })
      // A conversation itself may last as long as its caller wants.
      if (!early) { t.mock.timers.tick(1_000_000); note('done', ask(program)) }
      t.mock.timers.tick(limit - 1)
      assert.equal(helper.terminated, 0)
      t.mock.timers.tick(1)
      assert.equal(helper.terminated, 1)
      helper.events.emit('exit', 1)
      await turn()
      assert.ok(settled.includes('done'))
    })
  }
})

test('a helper error waits for its exit', async t => {
  const { helper, settled } = scripted(t)
  helper.events.emit('error', new Error('broken'))
  await turn()
  assert.deepEqual([settled.length, helper.terminated], [0, 1])
  helper.events.emit('exit', 1)
  await turn()
  assert.deepEqual(settled.sort(), ['exited', 'started: The CLI helper stopped'])
})

test('at the end of Desktop every helper is ended and waited for, and none is started any more', async () => {
  // A copy of the module, because this ends it for good.
  const copy = await import(`./piped-process.js?${Date.now()}`) as typeof import('./piped-process.js')
  assert.equal(copy.stopPipedProcesses(), undefined, 'nothing to wait for')
  const other = await import(`./piped-process.js?${Date.now()}-2`) as typeof import('./piped-process.js')
  const helper = new Scripted()
  const program = other.startPipedProcessInHelper(command(''), () => helper)
  program.started.catch(() => {})
  let ended = false
  void other.stopPipedProcesses()!.then(() => { ended = true })
  assert.throws(() => other.startPipedProcessInHelper(command(''), () => assert.fail('started')), /shutting down/)
  await turn()
  assert.deepEqual([helper.terminated, ended], [1, false])
  helper.events.emit('exit', 0)
  await turn()
  assert.equal(ended, true)
  await program.exited
})

test('on the Windows Desktop a CLI starts in its helper, and killing only the browser process ends it',
  { skip: process.platform !== 'win32', timeout: 180_000 + ELECTRON_INSTALL_WAIT_MS }, async t => {
    const root = await folder(t)
    const report = join(root, 'report.json'), main = join(root, 'main.mjs')
    const url = (name: string): string => JSON.stringify(new URL(name, import.meta.url).href)
    writeFileSync(main, `
      import { app } from 'electron'
      import { ChildProcess } from 'node:child_process'
      import { renameSync, writeFileSync } from 'node:fs'
      import { createInterface } from 'node:readline'
      import { text } from 'node:stream/consumers'
      import { startPipedProcess } from ${url('./piped-process.js')}
      import { configureWindowsProcessWatchdogReporter } from ${url('./windows-process-watchdog.js')}
      app.setPath('userData', ${JSON.stringify(join(root, 'data'))})
      app.disableHardwareAcceleration()
      const failures = []
      configureWindowsProcessWatchdogReporter(message => failures.push(message))
      let launches = 0
      const spawn = ChildProcess.prototype.spawn
      ChildProcess.prototype.spawn = function (...args) { launches++; return spawn.apply(this, args) }
      const save = value => { writeFileSync(${JSON.stringify(report + '.tmp')}, JSON.stringify(value)); renameSync(${JSON.stringify(report + '.tmp')}, ${JSON.stringify(report)}) }
      const start = (code, file = ${JSON.stringify(node)}) => startPipedProcess({ file, args: ['-e', code], cwd: ${JSON.stringify(root)}, env: process.env })
      app.whenReady().then(async () => {
        const large = await text(start("process.stdout.write('é'.repeat(1000000) + 'last')").stdout)
        const echo = start('process.stdin.pipe(process.stdout)')
        echo.write('one\\n')
        let echoed
        for await (const line of createInterface({ input: echo.stdout })) { echoed = line; break }
        await echo.finish(20000)
        const missing = await start('', ${JSON.stringify(join(root, 'missing.exe'))}).started.catch(error => error.code)
        const held = start('console.log(process.pid, process.ppid); setInterval(() => {}, 1000)')
        for await (const line of createInterface({ input: held.stdout })) {
          const [pid, helper] = line.split(' ').map(Number)
          save({ browser: process.pid, pid, helper, launches, failures, echoed, missing, large: [large.length, large.slice(-4)] })
          break
        }
      }).catch(error => { save({ error: String(error.stack) }); app.exit(1) })
    `)
    const electron = spawn(electronExecutable(), [main], { windowsHide: true, stdio: 'ignore' })
    t.after(() => { electron.kill() })
    await until(() => existsSync(report), 'the Desktop report', 120_000)
    const { browser, pid, helper, ...seen } = JSON.parse(readFileSync(report, 'utf8'))
    assert.deepEqual(seen, { launches: 0, failures: [], echoed: 'one', missing: 'ENOENT', large: [1_000_004, 'last'] })
    assert.equal(browser, electron.pid)
    assert.notEqual(helper, browser)
    assert.ok(alive(pid) && alive(helper))
    // One process, not its tree: only Windows can end the rest.
    process.kill(browser as number)
    await until(() => !alive(pid) && !alive(helper), 'the helper and its program to end', 20_000)
  })

for (const [where, start] of ways) test(`a program without input ${where} sees its end at once, and its errors stay out of the output`, async () => {
  const program = start(command(`
    process.stderr.write('noise'.repeat(50000))
    process.stdin.resume().on('end', () => console.log('answer'))
  `, { noInput: true }))
  await program.started
  assert.equal((await text(program.stdout)).trim(), 'answer')
  await program.finish(5_000)
})
