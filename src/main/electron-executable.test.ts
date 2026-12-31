import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

// Exercise the real require and lock across processes without using the checkout's Electron.
async function fixture(t: TestContext, installer: string) {
  const cwd = await mkdtemp(join(tmpdir(), 'electron-install-'))
  const launch = (code: string) => promisify(execFile)(process.execPath, [
    '--input-type=module', '-e',
    "import assert from 'node:assert/strict'; import { electronExecutable } from './helper.mjs'; " + code,
  ], { cwd, windowsHide: true, timeout: 20_000, killSignal: 'SIGKILL' })
  const children: Array<ReturnType<typeof launch>> = []
  t.after(async () => {
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    await Promise.allSettled(children)
    await rm(cwd, { recursive: true, force: true })
  })
  await copyFile(new URL('./fixtures/electron-executable.js', import.meta.url), join(cwd, 'helper.mjs'))
  await mkdir(join(cwd, 'node_modules'))
  await writeFile(join(cwd, 'node_modules', 'electron.js'), installer)
  const run = (code: string) => {
    const result = launch(code)
    children.push(result)
    return result
  }
  return { cwd, run }
}

test('parallel test processes install Electron once and time out clearly while the installer is busy', async t => {
  const { cwd, run } = await fixture(t, `
    const { existsSync, writeFileSync } = require('node:fs')
    if (!existsSync('ready')) {
      writeFileSync('started', '', { flag: 'wx' })
      console.log('installing')
      const wait = new Int32Array(new SharedArrayBuffer(4))
      while (!existsSync('release')) Atomics.wait(wait, 0, 0, 10)
      writeFileSync('ready', '')
    }
    module.exports = 'test executable'
  `)
  const resolve = "assert.equal(electronExecutable(), 'test executable')"
  await run('') // An unselected test imports the helper but never needs Electron.
  assert.ok(!existsSync(join(cwd, 'started')))
  assert.ok(!existsSync(join(cwd, 'electron-install.sqlite')))

  const owner = run(resolve)
  await Promise.race([once(owner.child.stdout!, 'data'), owner.then(() => assert.fail('installer exited early'))])
  await run(`assert.throws(() => electronExecutable(50), error =>
    /50 ms.*install Electron/.test(error.message) && error.cause?.errcode === 5)`)
  // Hold the install through the waiter's startup. With no busy timeout it would exit here.
  const waiter = run("console.log('waiting'); " + resolve)
  const pending = await Promise.race([
    once(waiter.child.stdout!, 'data').then(() => delay(500, true)),
    waiter.then(() => false),
  ])
  assert.ok(pending, 'the second test waits for the installer')
  const [first, second] = await Promise.all([owner, waiter, writeFile(join(cwd, 'release'), '')])
  assert.equal(first.stdout.trim(), 'installing')
  assert.equal(second.stdout.trim(), 'waiting', 'the second test used the installed binary')
})

test('Electron loader failures propagate and a crashed holder leaves no stale lock', async t => {
  const { cwd, run } = await fixture(t, `
    const { existsSync, writeFileSync } = require('node:fs')
    if (!existsSync('failed')) {
      writeFileSync('failed', '')
      throw Object.assign(new Error('installer failed'), { errcode: 5 })
    }
    if (existsSync('crash') && !existsSync('killed')) {
      writeFileSync('killed', '')
      process.kill(process.pid, 'SIGKILL')
    }
    module.exports = 'recovered'
  `)
  await run(`assert.throws(() => electronExecutable(), { message: 'installer failed', errcode: 5 })
    assert.equal(electronExecutable(2000), 'recovered')`)
  await writeFile(join(cwd, 'crash'), '')
  await assert.rejects(run('electronExecutable(2000)'))
  assert.ok(existsSync(join(cwd, 'killed')), 'the second process reached the loader')
  await run("assert.equal(electronExecutable(2000), 'recovered')")
})
