import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const helper = resolve('resources/pr-workflows/local-check.mjs')
const run = 'a'.repeat(32)
const node = (...args: string[]) => ['--', 'node', ...args]
const hold = node('-e', [
  "console.log('ready', process.env.COPILOT_DESKTOP_LOCAL_PARENT || 'none')",
  "process.stdin.on('data', () => process.exit(0))",
  'setTimeout(() => process.exit(93), 120000)',
].join(';'))
const defaults = { enabled: true, build: 1, electron: 2, wsl: 1, waitMs: 90_000 }

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'local-check-'))
  const store = join(home, '.copilot-desktop-local-checks')
  const logs = join(home, 'author')
  const a = join(home, 'worktree A'), b = join(home, 'worktree B')
  for (const dir of [store, a, b]) await mkdir(dir, { mode: 0o700 })
  const cleanups: Array<() => Promise<void>> = []
  t.after(async () => {
    await Promise.all(cleanups.map(stop => stop()))
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })
  async function configure(value: unknown = defaults) {
    const file = join(store, 'config.json')
    await writeFile(file + '.next', typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 })
    await rename(file + '.next', file)
  }
  function launch(args: string[], cwd = a, extra: NodeJS.ProcessEnv = {}, direct = false) {
    const child = spawn(process.execPath, direct ? args : [helper, ...args], {
      cwd, windowsHide: true, env: {
        ...process.env, HOME: home, USERPROFILE: home, COPILOT_HOME: join(cwd, '.copilot'), CODEX_HOME: join(cwd, '.codex'),
        COPILOT_DESKTOP_PR_STATE: cwd === a ? logs : join(b, 'pr-state'),
        COPILOT_DESKTOP_DELIVERY_TIMING: '1', COPILOT_DESKTOP_LOCAL_PARENT: '', ...extra,
      },
    })
    let stdout = '', stderr = '', closed = false
    child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
    child.stdin.on('error', () => {}) // A killed launcher may already have closed its input.
    const done = new Promise<{ code: number | null, stdout: string, stderr: string }>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', code => { closed = true; resolve({ code, stdout, stderr }) })
    })
    cleanups.push(async () => {
      if (!closed && child.exitCode === null && child.signalCode === null) child.kill()
      await done
    })
    return {
      child, done,
      get stdout() { return stdout },
      async until(pattern: RegExp) {
        const deadline = Date.now() + 60_000
        while (!pattern.test(stdout + stderr)) {
          if (closed || Date.now() > deadline) assert.fail('Waiting for ' + pattern + '\n' + stdout + stderr)
          await delay(25)
        }
      },
      async release() {
        child.stdin.end('finish\n')
        const result = await done
        assert.equal(result.code, 0, result.stderr)
        return result
      },
    }
  }
  return { home, store, logs, a, b, configure, launch }
}

test('local limits default off, preserve argv, streams and failures and keep observations separate', async t => {
  const f = await fixture(t)
  const status = await f.launch(['status']).done
  assert.equal(JSON.parse(status.stdout).root, f.store)
  assert.equal(JSON.parse(status.stdout).config, 'disabled')
  const args = ['one two', '"quoted"', 'A&B', '%PATH%', '']
  const command = ['build', '--run', run, ...node('-e',
    "console.log(JSON.stringify(process.argv.slice(1))); console.error('diagnostic'); process.exitCode = 19", ...args)]
  const result = await f.launch(command).done
  assert.equal(result.code, 19)
  assert.deepEqual(JSON.parse(result.stdout), args)
  assert.match(result.stderr, /diagnostic/)
  assert.deepEqual(await readdir(f.store), [])
  await f.configure()
  const retry = await f.launch(['build', '--run', run, '--retry', '--timeout-exit', '19', ...command.slice(3)]).done
  assert.equal(retry.code, 19)
  const bad = await f.launch(['electron', '--run', run, '--', join(f.a, 'missing-command')]).done
  assert.equal(bad.code, 1)
  assert.match(bad.stderr, /could not start/)
  const log = await readFile(join(f.logs, 'delivery-local.jsonl'), 'utf8')
  assert.doesNotMatch(log, /diagnostic|PATH|missing-command|worktree/)
  const rows = log.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(rows.map(row => row.mode ?? row.reason ?? row.retry),
    [false, 'disabled', 'failed', true, 'limited', 'timeout', false, 'limited', 'launch-error'])
  assert.equal((await f.launch(['unknown', ...hold]).done).code, 1)
  if (process.platform === 'win32') assert.match((await f.launch(['build', '--', 'pnpm.cmd', 'build']).done).stderr, /JS entry/)
})

test('Windows console relays command streams and queue timeout diagnostics', { skip: process.platform !== 'win32' }, async t => {
  const pty = await import('node-pty')
  const f = await fixture(t)
  async function consoleCheck(args: string[]) {
    const terminal = pty.spawn(process.execPath, [helper, 'build', ...args], {
      useConpty: true, cols: 160, cwd: f.b,
      env: { ...process.env, HOME: f.home, USERPROFILE: f.home, COPILOT_DESKTOP_LOCAL_PARENT: '' },
    })
    let output = '', sent = false
    return new Promise<{ code: number, output: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        terminal.kill()
        reject(new Error('Console did not finish: ' + output))
      }, 60_000)
      terminal.onData(data => {
        output += data
        if (!sent && output.includes('send input')) {
          sent = true
          terminal.write('probe\r')
        }
      })
      terminal.onExit(({ exitCode }) => {
        clearTimeout(timer)
        resolve({ code: exitCode, output })
      })
    })
  }
  const command = node('-e', "console.log('out stream'); console.error('err stream'); process.exitCode = 7")
  const off = await consoleCheck(command)
  assert.equal(off.code, 7)
  assert.match(off.output, /out stream/)
  assert.match(off.output, /err stream/)
  await f.configure()
  const on = await consoleCheck(node('-e', [
    "console.log('send input')",
    "process.stdin.once('data', data => { process.stdin.destroy(); console.error('received ' + data.toString().trim()) })",
  ].join(';')))
  assert.equal(on.code, 0, on.output)
  assert.match(on.output, /received probe/)
  const first = f.launch(['build', ...hold])
  await first.until(/ready /)
  await f.configure({ ...defaults, waitMs: 2000 })
  const timeout = await consoleCheck(command)
  assert.equal(timeout.code, 75, timeout.output)
  assert.match(timeout.output, /queued, position 1/)
  assert.match(timeout.output, /Command not started/)
  assert.doesNotMatch(timeout.output, /out stream/)
  await first.release()
})

test('worktrees with distinct CLI state share FIFO, drain lower caps, accept increases and stop waiting on disable', async t => {
  const f = await fixture(t)
  await f.configure()
  const first = f.launch(['build', ...hold])
  await first.until(/ready [a-f0-9]{32}/)
  const second = f.launch(['build', ...hold], f.b)
  await second.until(/queued, position 1/)
  const third = f.launch(['build', ...hold])
  await third.until(/queued, position 2/)
  await f.configure({ ...defaults, build: 2 })
  await second.until(/ready /)
  assert.equal(third.stdout, '')
  await f.configure()
  await second.release()
  await delay(550)
  assert.equal(third.stdout, '')
  await first.release()
  await third.until(/ready /)
  const last = f.launch(['build', ...hold], f.b)
  await last.until(/queued, position 1/)
  await f.configure({ enabled: false })
  await last.until(/ready none/)
  await last.release()
  await third.release()
})

test('WSL occupies both resources atomically, shares a fair Electron FIFO and never blocks builds', async t => {
  const f = await fixture(t)
  await f.configure()
  const first = f.launch(['wsl', ...hold], f.b)
  await first.until(/ready /)
  const regular = f.launch(['electron', ...hold])
  await regular.until(/ready /)
  const waiting = f.launch(['wsl', ...hold])
  await waiting.until(/queued, position 1/)
  await regular.release()
  const next = f.launch(['electron', ...hold], f.b)
  await next.until(/queued, position 2/)
  const build = f.launch(['build', ...hold])
  await build.until(/ready /)
  await build.release()
  assert.equal(waiting.stdout + next.stdout, '')
  await first.release()
  await waiting.until(/ready /)
  await next.until(/ready /)
  const full = f.launch(['electron', ...hold])
  await full.until(/queued, position 1/)
  await waiting.release()
  await full.until(/ready /)
  await Promise.all([full.release(), next.release()])
})

test('nested work joins only a live permit, stale markers and queue timeouts do not bypass limits', async t => {
  const f = await fixture(t)
  await f.configure()
  const outer = f.launch(['build', ...hold])
  await outer.until(/ready /)
  const parent = outer.stdout.trim().split(' ')[1]!
  const env = { COPILOT_DESKTOP_LOCAL_PARENT: parent }
  // A same-class wrapper invokes a cross-class wrapper. Both inherit the single
  // active operation, without a second measurement or a wait behind their parent.
  const nested = f.launch(['build', '--run', run, ...node(helper, 'wsl', ...hold)], f.b, env)
  await nested.until(new RegExp('ready ' + parent))
  await nested.release()
  await assert.rejects(readFile(join(f.b, 'pr-state', 'delivery-local.jsonl')), { code: 'ENOENT' })
  await outer.release()
  const other = f.launch(['build', ...hold])
  await other.until(/ready /)
  const stale = f.launch(['build', '--run', run, ...hold], f.a, env)
  await stale.until(/queued, position 1/)
  await f.configure({ ...defaults, waitMs: 100 })
  const result = await stale.done
  assert.equal(result.code, 75)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /Command not started/)
  await other.release()
  const direct = await f.launch(['build', ...node('-e', 'process.exit(75)')]).done
  assert.equal(direct.code, 75)
  assert.doesNotMatch(direct.stderr, /Command not started/)
  const log = await readFile(join(f.logs, 'delivery-local.jsonl'), 'utf8')
  assert.match(log, /queue-timeout/)
})

test('malformed config and unknown queue versions warn and run visibly unlimited', async t => {
  const f = await fixture(t)
  for (const config of ['{', { ...defaults, wsl: 0 }, { enabled: true, electron: 2 }, defaults]) {
    await f.configure(config)
    if (config === defaults) {
      const path = join(f.store, 'queue.sqlite')
      await writeFile(path, '', { mode: 0o600 })
      const db = new DatabaseSync(path)
      db.exec('PRAGMA user_version = 99')
      db.close()
    }
    const result = await f.launch(['build', '--run', run, ...node('-e', 'console.log(123)')]).done
    assert.equal(result.code, 0)
    assert.equal(result.stdout.trim(), '123')
    assert.equal(result.stderr.match(/unthrottled/g)?.length, 1)
  }
  const log = await readFile(join(f.logs, 'delivery-local.jsonl'), 'utf8')
  assert.equal(log.match(/"mode":"bypass"/g)?.length, 4)
})

test('kernel locks cover entry publication, queued and active crashes without expiring a live holder', async t => {
  const f = await fixture(t)
  await f.configure()
  const slot = join(f.store, 'slot-1.sqlite')
  await writeFile(slot, '', { mode: 0o600 })
  const raw = (code: string) => f.launch(['--input-type=module', '-e', code], f.a, {}, true)
  const lock = "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(" + JSON.stringify(slot) + "); db.exec('BEGIN EXCLUSIVE');"
  const pause = "setTimeout(() => process.exit(90), 120000)"
  const beforeInsert = raw(lock + "console.log('locked');" + pause)
  await beforeInsert.until(/locked/)
  beforeInsert.child.kill('SIGKILL')
  await beforeInsert.done
  const queue = pathToFileURL(resolve('resources/pr-workflows/local-check-queue.mjs')).href
  const owner = "import { acquire } from '" + queue + "';" +
    "const p = await acquire('build', crypto.randomUUID(), new AbortController().signal, () => {});" +
    "console.log(p.mode);" + pause
  const first = raw(owner)
  await first.until(/limited/)
  // In particular, a post-lock fs open/close in the owner would silently drop a POSIX lock.
  const probe = await raw(lock).done
  assert.notEqual(probe.code, 0)
  assert.match(probe.stderr, /locked/)
  const waiter = raw(owner)
  await waiter.until(/queued, position 1/)
  waiter.child.kill('SIGKILL')
  await waiter.done
  const later = f.launch(['build', ...hold], f.b)
  await later.until(/queued, position 1/)
  first.child.kill('SIGKILL')
  await first.done
  await later.until(/ready /)
  await later.release()
  const db = new DatabaseSync(join(f.store, 'queue.sqlite'), { readOnly: true })
  try { assert.deepEqual(db.prepare('SELECT * FROM checks').all(), []) } finally { db.close() }
})

test('startup disconnect never enters the queue or starts a command', async t => {
  const f = await fixture(t)
  for (const enabled of [false, true]) {
    if (enabled) await f.configure()
    const supervisor = spawn(process.execPath, [helper, '--supervisor', 'build',
      ...node('-e', "require('node:fs').writeFileSync('ran', 'yes')")], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'], cwd: f.a, windowsHide: true,
      env: { ...process.env, HOME: f.home, USERPROFILE: f.home },
    })
    let errors = ''
    supervisor.stderr!.on('data', data => { errors += data })
    const exit = once(supervisor, 'exit')
    const drained = once(supervisor.stderr!, 'end')
    supervisor.disconnect()
    assert.equal((await exit)[0], 143, errors)
    await drained
    assert.doesNotMatch(errors, /Teardown incomplete/)
    assert.deepEqual(await readdir(f.store), enabled ? ['config.json'] : [])
    await assert.rejects(readFile(join(f.a, 'ran')), { code: 'ENOENT' })
  }
})

test('POSIX teardown retries an inconclusive group probe and requires proof of exit', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t)
  await f.configure()
  for (const persistent of [false, true]) {
    await writeFile(join(f.a, 'probe.cjs'), [
      'const send = process.kill; let probed = false',
      'process.kill = (pid, signal) => {',
      '  if (pid < 0 && signal === 0 && (!probed || ' + persistent + ')) {',
      "    if (!probed) console.error('simulated EPERM')",
      "    probed = true; throw Object.assign(new Error(), { code: 'EPERM' })",
      '  }',
      '  return send(pid, signal)',
      '}',
    ].join('\n'))
    const active = f.launch(['build', ...hold], f.a, { NODE_OPTIONS: '--require=./probe.cjs' })
    await active.until(/ready /)
    active.child.kill('SIGKILL')
    const result = await active.done
    assert.match(result.stderr, /simulated EPERM/)
    assert.equal(result.stderr.includes('Teardown incomplete'), persistent, result.stderr)
  }
})

test('killing a queued launcher cancels its request without disturbing an independent check', async t => {
  const f = await fixture(t)
  await f.configure()
  const first = f.launch(['electron', ...hold])
  const second = f.launch(['wsl', ...hold])
  await Promise.all([first.until(/ready /), second.until(/ready /)])
  const cancelled = f.launch(['electron', '--run', run, ...hold])
  await cancelled.until(/queued, position 1/)
  cancelled.child.kill('SIGKILL')
  assert.equal((await cancelled.done).stdout, '')
  const next = f.launch(['electron', ...hold], f.b)
  await next.until(/queued, position 1/)
  await second.release()
  await next.until(/ready /)
  await Promise.all([first.release(), next.release()])
  assert.match(await readFile(join(f.logs, 'delivery-local.jsonl'), 'utf8'), /"reason":"cancelled"/)
})

test('forced launcher termination stops a running command tree before the next worktree starts', async t => {
  const f = await fixture(t)
  await f.configure()
  await writeFile(join(f.a, 'package.json'), JSON.stringify({ private: true, scripts: { check: 'node worker.cjs' } }))
  await writeFile(join(f.a, 'worker.cjs'), "console.log('worker pid ' + process.pid); setTimeout(() => process.exit(91), 90000)")
  // The repository's Windows build shape is npm -> cmd -> Node. Unix tests use a shell
  // in the check's own process group, including on runners without npm on PATH.
  const command = process.platform === 'win32' ? ['--', 'npm', 'run', 'check'] : ['--', '/bin/sh', '-c', 'node worker.cjs; exit $?']
  const active = f.launch(['build', '--run', run, ...command])
  await active.until(/worker pid [0-9]+/)
  const pid = Number(/worker pid ([0-9]+)/.exec(active.stdout)![1])
  const next = f.launch(['build', ...node('-e',
    "try { process.kill(" + pid + ", 0); process.exitCode = 8 } catch (err) { if (err.code !== 'ESRCH') throw err }")], f.b)
  await next.until(/queued, position 1/)
  active.child.kill('SIGKILL')
  const result = await next.done
  const previous = await active.done
  assert.equal(result.code, 0, previous.stderr + result.stderr)
  assert.doesNotMatch(previous.stderr, /Teardown incomplete/)
  assert.match(await readFile(join(f.logs, 'delivery-local.jsonl'), 'utf8'), /"reason":"cancelled"/)
})
