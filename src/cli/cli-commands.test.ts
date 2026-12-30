import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { access, chmod, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { checkTerminal, controllerPreflight, describeFailure, inSmokeWorkspace, resolveSmokeCli, windowsTerminalTree } from '../../scripts/smoke-checks.js'
import type { ExecFileFn } from '../main/resolve-copilot.js'
import { sendControl } from './control-client.js'
import { acquireControllerLock, getCliPaths, readDaemonState } from './runtime-state.js'

// The real command, as a person runs it, with its state in a folder of its own. Nothing here starts copilot.
const CLI = fileURLToPath(new URL('./cli.js', import.meta.url))
const DAEMON = fileURLToPath(new URL('./daemon.js', import.meta.url))

function run(home: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    execFile(process.execPath, [CLI, ...args], { env: { ...process.env, COPILOT_DESKTOP_CLI_HOME: home }, windowsHide: true, timeout: 60_000 },
      (error, stdout, stderr) => resolveRun({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr }))
  })
}

async function withHome(body: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'copilot-desktop-cli-commands-'))
  try { await body(home) } finally { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
}

test('start refuses a workspace folder that does not exist, before anything is started or locked', async () => {
  await withHome(async (home) => {
    const missing = join(home, 'no-such-workspace')
    const result = await run(home, 'start', missing)
    assert.notEqual(result.code, 0)
    assert.match(result.stderr + result.stdout, /The workspace folder does not exist/)
    assert.doesNotMatch(result.stdout, /started in the background/)
    assert.deepEqual(await readdir(home), [], 'no state, lock or log was left behind')
  })
})

test('start validates flags strictly before acquiring locks, creating directories, or spawning the daemon', async () => {
  await withHome(async (home) => {
    const workspace = await mkdtemp(join(tmpdir(), 'copilot-desktop-cli-ws-'))
    try {
      // One case: what counts as a bad argument is tested in start-arguments.test.ts, without starting the CLI.
      const result = await run(home, 'start', workspace, '--unknown-flag')
      assert.notEqual(result.code, 0)
      assert.match(result.stderr, /Unknown start option: --unknown-flag/)
      assert.deepEqual(await readdir(home), [], 'no state, lock, or log was created')
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })
})

test('daemon rejects invalid start flags directly and handles POST /stop cleanly while still starting', async () => {
  await withHome(async (home) => {
    const workspace = await mkdtemp(join(tmpdir(), 'copilot-desktop-daemon-ws-'))
    const fakeBin = await mkdtemp(join(tmpdir(), 'copilot-desktop-fake-bin-'))
    try {
      // 1. Direct daemon invocation with invalid --preset fails immediately without writing state.json.
      const invalidDaemon = await new Promise<{ code: number; stderr: string }>((resolveRun) => {
        execFile(
          process.execPath,
          [DAEMON, workspace, '--preset', 'not-a-preset'],
          { env: { ...process.env, COPILOT_DESKTOP_CLI_HOME: home, COPILOT_DESKTOP_LOCK_TOKEN: 'unused-token' }, windowsHide: true, timeout: 15_000 },
          (error, _stdout, stderr) => resolveRun({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stderr }),
        )
      })
      assert.notEqual(invalidDaemon.code, 0)
      assert.match(invalidDaemon.stderr, /Invalid --preset value/)
      await assert.rejects(access(join(home, 'state.json')))

      // 2. Slow copilot binary resolution keeps daemon in status === 'starting' (session === null) while POST /stop arrives.
      const markerPath = join(fakeBin, 'session-spawned.txt')
      const scriptPath = join(fakeBin, 'slow-copilot.mjs')
      await writeFile(scriptPath, `
        import { writeFileSync } from 'node:fs';
        if (process.argv.includes('--version')) {
          setTimeout(() => { console.log('1.0.105'); process.exit(0); }, 2500);
        } else {
          writeFileSync(${JSON.stringify(markerPath)}, 'spawned');
          setTimeout(() => process.exit(0), 10000);
        }
      `)
      if (process.platform === 'win32') {
        await writeFile(join(fakeBin, 'copilot.cmd'), `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`)
      } else {
        const shPath = join(fakeBin, 'copilot')
        await writeFile(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`)
        await chmod(shPath, 0o755)
      }

      const cliPaths = {
        root: home,
        statePath: join(home, 'state.json'),
        lockPath: join(home, 'controller.lock'),
        logPath: join(home, 'controller.log'),
      }
      const lockToken = await acquireControllerLock(cliPaths)

      const daemonEnv: NodeJS.ProcessEnv = {
        ...process.env,
        COPILOT_DESKTOP_CLI_HOME: home,
        COPILOT_DESKTOP_LOCK_TOKEN: lockToken,
        PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ''}`,
      }
      // Ensure resolveCopilotBinary prefers PATH over any default user location by pointing HOME/USERPROFILE/LOCALAPPDATA to fakeBin.
      daemonEnv.HOME = fakeBin
      daemonEnv.USERPROFILE = fakeBin
      daemonEnv.LOCALAPPDATA = fakeBin
      daemonEnv.APPDATA = fakeBin

      const child = spawn(process.execPath, [DAEMON, workspace, '--preset=default', '--resume-mode=new'], {
        env: daemonEnv,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
        child.once('exit', (code, signal) => resolveExit({ code, signal }))
      })

      const statePath = join(home, 'state.json')
      let startingState: { pid: number; controlPort: number; token: string; status: string } | null = null
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        try {
          const parsed = JSON.parse(await readFile(statePath, 'utf8')) as { pid: number; controlPort: number; token: string; status: string }
          if (parsed.status === 'starting') {
            startingState = parsed
            break
          }
        } catch { /* Wait for initial starting state write. */ }
        await new Promise((r) => setTimeout(r, 40))
      }
      assert.ok(startingState, 'daemon wrote starting state while copilot --version was still in flight')

      const stopResponse = await new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
        const req = request({
          host: '127.0.0.1',
          port: startingState!.controlPort,
          path: '/stop',
          method: 'POST',
          headers: { authorization: `Bearer ${startingState!.token}` },
        }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c) => chunks.push(c as Buffer))
          res.on('end', () => resolveReq({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
        })
        req.on('error', rejectReq)
        req.end()
      })
      assert.equal(stopResponse.status, 202, `POST /stop during starting returned ${stopResponse.status}: ${stopResponse.body}`)
      assert.equal(JSON.parse(stopResponse.body).status, 'stopping')

      const exited = await exitPromise
      assert.equal(exited.code, 0, 'daemon shut down cleanly with exit code 0')
      await assert.rejects(access(statePath), 'clean stop during starting removes state.json rather than leaving crashed state')
      await assert.rejects(access(join(home, 'controller.lock')), 'clean stop during starting releases controller.lock')
      await assert.rejects(access(markerPath), 'session was fenced off and never spawned after /stop')
    } finally {
      await rm(workspace, { recursive: true, force: true })
      await rm(fakeBin, { recursive: true, force: true })
    }
  })
})

test('logs rejects missing, duplicate and malformed tail counts before reading controller state', async () => {
  await withHome(async home => {
    for (const values of [[], ['0'], ['5', '--tail', '6']]) {
      const result = await run(home, 'logs', '--tail', ...values)
      assert.notEqual(result.code, 0)
      assert.match(result.stderr, /--tail must be an integer between 1 and 10000/)
    }
    assert.deepEqual(await readdir(home), [])
  })
})

// Run the real controller and CLI against a local output fixture, including
// the manifest and shim that the Windows resolver needs to launch with Node.
async function logFixture(home: string): Promise<NodeJS.ProcessEnv> {
  const bin = join(home, 'bin')
  const pkg = join(bin, 'node_modules', '@github', 'copilot')
  const script = join(pkg, 'index.mjs')
  await mkdir(pkg, { recursive: true })
  await writeFile(script, `
    if (process.argv.includes('--version')) console.log('1.0.105')
    else if (process.argv.includes('--help')) console.log('Usage: copilot')
    else {
      process.stdout.write(Array.from({ length: 550 }, (_, i) => 'line ' + (i + 1) + '\\n').join('') + 'waiting for input')
      process.stdin.resume()
      setTimeout(() => process.exit(0), 120000).unref()
    }
  `)
  const env: NodeJS.ProcessEnv = {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
    COPILOT_DESKTOP_CLI_HOME: join(home, 'controller'), COPILOT_HOME: join(home, 'copilot'), COPILOT_DISABLE_KEYTAR: '1',
  }
  if (process.platform === 'win32') {
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@github/copilot', bin: { copilot: 'index.mjs' } }))
    await writeFile(join(bin, 'copilot.cmd'), '@echo off\r\nnode "%~dp0\\node_modules\\@github\\copilot\\index.mjs" %*\r\n')
    for (const key of ['SystemRoot', 'windir', 'PATHEXT', 'ComSpec', 'TEMP', 'TMP']) env[key] = process.env[key]
    env.PATH = [bin, dirname(process.execPath), join(env.SystemRoot!, 'System32')].join(delimiter)
  } else {
    await writeFile(join(bin, 'copilot'), '#!/bin/sh\nexec "$TEST_NODE" "$TEST_SCRIPT" "$@"\n', { mode: 0o755 })
    env.PATH = [bin, '/usr/bin', '/bin'].join(delimiter)
    env.TEST_NODE = process.execPath
    env.TEST_SCRIPT = script
  }
  return env
}

test('CLI smoke leaves every controller entry alone and only discovers on ENOENT', async () => {
  await withHome(async home => {
    const state = join(home, 'state.json')
    let attempts = 0
    const check = (path = state) => controllerPreflight(path, async () => ++attempts === 1)
    assert.match(await check(), /Direct CLI available/)
    assert.match(await check(), /not found or unusable/)
    assert.deepEqual(await readdir(home), [])
    for (const content of ['{bad', JSON.stringify({ version: 1, pid: 1, controlPort: 1000, token: 'x'.repeat(48),
      workspace: home, processId: null, status: 'running', startedAt: new Date().toISOString(), error: null, warning: null })]) {
      await writeFile(state, content)
      assert.match(await check(), /Skipping/)
      assert.deepEqual(await readdir(home), ['state.json'])
      assert.equal(await readFile(state, 'utf8'), content)
    }
    // Windows can report ENOENT for a child of a file. A NUL is invalid on every platform.
    await assert.rejects(check(state + '\0'), /Cannot check the controller state entry/)
    if (process.platform !== 'win32') await assert.rejects(check(join(state, 'child')), /Cannot check the controller state entry/)
    await rm(state)
    await mkdir(state)
    assert.match(await check(), /Skipping/)
    await rm(state, { recursive: true })
    try {
      await symlink(join(home, 'missing'), state)
      assert.match(await check(), /Skipping/)
      assert.equal(await readlink(state), join(home, 'missing'))
    } catch (error) {
      if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    }
    assert.equal(attempts, 2)
  })
})

test('CLI smoke blocks gh before even a version probe unless explicitly allowed', async () => {
  for (const os of ['win32', 'linux'] as const) {
    const calls: string[] = []
    const probe: ExecFileFn = async (file, args) => {
      calls.push(args.join(' '))
      return { stdout: args[0] === 'gh' ? 'C:\\bin\\gh.exe' : args[0] === 'copilot' && args.length > 1 ? '1.0.129' : '', stderr: '' }
    }
    const find = async (name: string) => {
      calls.push(name)
      return name === 'gh' ? '/bin/gh' : null
    }
    assert.equal(await resolveSmokeCli({}, '.', false, probe, find, os), null)
    assert.deepEqual(calls, ['copilot'])
    assert.equal((await resolveSmokeCli({}, '.', true, probe, find, os))?.kind, 'gh-wrapped')
    assert.deepEqual(calls.slice(1), ['copilot', 'gh', 'copilot -- --version'])
  }
  for (const fails of [true, false]) {
    const cli = await resolveSmokeCli({}, '.', false, async () => {
      if (fails) throw new Error('private version error')
      return { stdout: '', stderr: '' }
    }, async () => '/bin/copilot', 'linux')
    assert.equal(cli, null)
  }
})

test('CLI smoke fails on profile cleanup errors and keeps the original failure', async () => {
  const cleanup = async (root: string) => {
    await rm(root, { recursive: true, force: true })
    throw new Error('private cleanup path')
  }
  await assert.rejects(inSmokeWorkspace(async () => true, cleanup), /profile cleanup failed/)
  await assert.rejects(inSmokeWorkspace(async () => { throw new Error('first') }, cleanup), /first/)
  assert.equal(describeFailure(new Error('private path')), 'Check failed.')
})

test('CLI smoke includes live Windows descendants and ignores children older than their parent', () => {
  const rows = new Map([
    [1, [{ pid: 10, created: 5n }]],
    [10, [{ pid: 11, created: 6n }, { pid: 12, created: 1n }]],
    [11, [{ pid: 13, created: 7n }]],
  ])
  assert.deepEqual(windowsTerminalTree(10, rows), new Set([10, 11, 13]))
  assert.deepEqual(windowsTerminalTree(2, rows), new Set())
})

test('CLI smoke checks the prompt, OS process, exit notification, descendants and bounded shutdown separately', async () => {
  const check = async (mode: string) => {
    let snapshots = 0
    let live = true
    const stuck = new Promise<void>(() => {})
    const session = Object.assign(new EventEmitter(), {
      processId: 123 as number | null,
      idleCopilotPrompt: mode === 'no prompt' ? null : 'empty' as const,
      async start() {
        if (mode === 'start failed') throw new Error('private startup details')
        if (mode === 'pending') return stuck
        if (mode === 'early') session.emit('exit', { expected: false, exitCode: 9 })
      },
      cancelStart() { live = false },
      async stop() {
        if (mode === 'stop failed') throw new Error('private shutdown details')
        if (mode === 'pending' || mode === 'hung') return stuck
        live = false
        this.processId = null
        if (mode !== 'silent') session.emit('exit', { expected: mode !== 'unexpected', exitCode: 1 })
      },
    })
    await checkTerminal(session, true, {
      launchMs: 50, promptMs: 0, redrawMs: mode === 'lost' ? 0 : 500, stopMs: 50,
      snapshot: async pid => {
        snapshots++
        if (mode === 'died after prompt') live = false
        if (snapshots === 1 && ['repaint', 'lost', 'interrupted', 'new child', 'old child'].includes(mode)) {
          session.idleCopilotPrompt = null
          if (mode === 'interrupted') live = false
          else if (mode !== 'lost') setImmediate(() => { session.idleCopilotPrompt = 'empty' })
        }
        if (snapshots === 2) return new Set([pid, 789])
        return mode === 'unknown tree' ? new Set() : new Set([pid, 456])
      },
      running: pid => live || pid === 456 && ['survivor', 'old child'].includes(mode) || pid === 789 && mode === 'new child',
    })
    assert.equal(snapshots, mode === 'repaint' ? 2 : 1)
  }
  await check('normal')
  await check('repaint') // The first prompt met the deadline with no budget left.
  await assert.rejects(check('lost'), /Lost the idle/)
  await assert.rejects(check('interrupted'), /exited before shutdown/)
  await assert.rejects(check('new child'), /remained/)
  await assert.rejects(check('old child'), /remained/)
  await assert.rejects(check('start failed'), { message: 'CLI startup failed.' })
  await assert.rejects(check('stop failed'), { message: 'CLI shutdown failed.' })
  await assert.rejects(check('early'), /exited during startup/)
  await assert.rejects(check('pending'), /startup timed out/)
  await assert.rejects(check('no prompt'), /No idle/)
  await assert.rejects(check('died after prompt'), /exited before shutdown/)
  await assert.rejects(check('unknown tree'), /process tree/)
  await assert.rejects(check('hung'), /shutdown timed out/)
  await assert.rejects(check('silent'), /not confirmed/)
  await assert.rejects(check('unexpected'), /not confirmed/)
  await assert.rejects(check('survivor'), /remained/)
})

test('CLI smoke scripts report missing CLIs, reject unknown options and catch an early exit in a real PTY', async () => {
  await withHome(async home => {
    const env = await logFixture(home)
    const bin = join(home, 'bin')
    const temp = join(home, 'temp')
    await mkdir(temp)
    Object.assign(env, { TEMP: temp, TMP: temp, TMPDIR: temp, PRIVATE_VALUE: 'test-only' })
    const runScript = async (script: string, args: string[], code: number, path: string) => {
      const file = fileURLToPath(new URL('../../scripts/' + script + '.js', import.meta.url))
      const result = await new Promise<string>((resolve, reject) => {
        execFile(process.execPath, [file, ...args], { env: { ...env, PATH: path }, cwd: home, windowsHide: true, timeout: 75_000 },
          (error, stdout, stderr) => {
            if ((error?.code ?? 0) !== code) return reject(new Error('Unexpected smoke exit ' + (error?.code ?? 0)))
            resolve(stdout + stderr)
          })
      })
      assert.ok(!result.includes(home) && !result.includes('private-output'))
      assert.deepEqual((await readdir(temp)).filter(name => name.startsWith('desktop-smoke-')), [])
      return result
    }
    assert.match(await runScript('smoke', [], 0, home), /Skipped/)
    assert.match(await runScript('smoke', ['--', '--require-cli'], 1, home), /directly installed/)
    for (const args of [['--wrong'], ['--require-cli', '--require-cli']]) {
      assert.match(await runScript('smoke', args, 1, home), /Usage/)
    }
    const source = `
      if (process.env.PRIVATE_VALUE || process.env.COPILOT_OFFLINE !== 'true') process.exit(2)
      if (process.argv.includes('--version')) console.log('1.0.129')
      else {
        console.log('private-output')
        process.exit(9)
      }
    `
    if (process.platform === 'win32') await writeFile(join(bin, 'node_modules', '@github', 'copilot', 'index.mjs'), source)
    else await writeFile(join(bin, 'copilot'), '#!/usr/bin/env node\n' + source)
    const path = [bin, dirname(process.execPath)].join(delimiter)
    assert.match(await runScript('cli-smoke', [], 0, path), /Direct CLI available/)
    const early = /CLI exited (?:during startup|before shutdown)/
    assert.match(await runScript('smoke', [], 1, path), early)
    assert.match(await runScript('smoke', ['--require-cli'], 1, path), early)
  })
})

test('live logs honor tail counts and pending prompts across restart, then use the stopped log file', async () => {
  await withHome(async home => {
    const env = await logFixture(home)
    const paths = getCliPaths(env)
    const command = async (...args: string[]) => (await promisify(execFile)(process.execPath, [CLI, ...args],
      { env, cwd: home, windowsHide: true, timeout: 75_000 })).stdout
    const logs = async (...args: string[]) => (await command('logs', ...args)).trimEnd().split(/\r?\n/)
    const checkLive = async () => {
      const saved = await readDaemonState(paths)
      assert.ok(saved?.processId)
      const status = JSON.parse(await command('status', '--json'))
      assert.equal(status.status, 'running')
      assert.equal(status.processId, saved.processId)
      assert.equal(status.pid, saved.pid)
      const deadline = Date.now() + 15_000
      // The daemon can report 'running' before the child writes its prompt.
      while ((await sendControl(saved, '/logs?tail=1')).logs?.[0] !== 'waiting for input') {
        if (Date.now() >= deadline) assert.fail('Timed out waiting for the fixture prompt')
        await delay(50)
      }
      assert.equal((await sendControl(saved, '/logs')).logs?.length, 200)
      assert.equal((await logs()).length, 80)
      const lines = await logs('--tail', '350')
      assert.equal(lines.length, 350)
      assert.equal(lines[0], 'line 202')
      assert.deepEqual(lines.slice(-2), ['line 550', 'waiting for input'])
      assert.deepEqual(await logs('--tail', '1'), ['waiting for input'])
      assert.equal((await logs('--tail', '1000')).length, 500)
      return saved
    }
    try {
      await command('start', home, '--resume-mode=new')
      const first = await checkLive()
      for (const value of ['', '0', '-1', '1.0', 'two', '1e2', '%202', '10001', '3&tail=4']) {
        const response = await fetch(`http://127.0.0.1:${first.controlPort}/logs?tail=${value}`, {
          headers: { authorization: `Bearer ${first.token}` }, signal: AbortSignal.timeout(5000),
        })
        assert.equal(response.status, 400, value)
        await response.body?.cancel()
      }
      await command('restart')
      const next = await checkLive()
      assert.equal(next.pid, first.pid)
      assert.notEqual(next.processId, first.processId)
    } finally {
      await command('stop')
    }
    assert.equal(await readDaemonState(paths), null)
    assert.deepEqual(JSON.parse(await command('status', '--json')), { status: 'stopped' })
    await writeFile(paths.logPath, 'old\n' + 'saved\n'.repeat(9999) + 'last\n')
    const stopped = await logs('--tail', '10000')
    assert.equal(stopped.length, 10000)
    assert.equal(stopped[0], 'saved')
    assert.equal(stopped.at(-1), 'last')
  })
})

test('state left by a controller that is gone does not block the commands when another program has its process id', async () => {
  await withHome(async (home) => {
    const state = join(home, 'state.json')
    // This test's process stands in for the unrelated program: alive, with the id the state names, started long after it.
    const stale = { version: 1, pid: process.pid, controlPort: 9, token: 'x'.repeat(48), workspace: home, processId: null, status: 'running', startedAt: '2020-01-01T00:00:00.000Z', error: null, warning: null }
    await writeFile(state, JSON.stringify(stale))
    const result = await run(home, 'status', '--json')
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), { status: 'stopped' })
    await assert.rejects(access(state), 'the stale state is removed')

    // A controller that started before it wrote its state and is only slow to answer is kept, as before.
    await writeFile(state, JSON.stringify({ ...stale, startedAt: new Date().toISOString() }))
    const kept = await run(home, 'status', '--json')
    assert.notEqual(kept.code, 0)
    assert.match(kept.stderr, /is still running but its control API did not respond/)
    await access(state)
  })
})
