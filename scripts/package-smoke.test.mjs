import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { checkProcess, SmokeOutput } from '../dist/scripts/package-process.js'
import { checkPackagedTty } from '../dist/src/main/package-smoke-probe.js'
import { launchPackages, packageResult, verifyMacArchive } from './package-pilot.mjs'

const ready = '[package-smoke] renderer-ready'
const terminal = '[package-smoke] pty-ready'
const rejection = 'Unhandled promise rejection: '
const fork = 'child_process.fork'
const noise = 'x'.repeat(12_000)
const write = text => `process.stderr.write(${JSON.stringify(text)});`
const markers = write(terminal + '\n' + ready + '\n')
const run = (script, requirePty = true, timeout) =>
  checkProcess(process.execPath, ['-e', script], process.env, requirePty, timeout)

test('tracks split markers, a long line and an earlier teardown error through later noise', () => {
  const log = new SmokeOutput()
  for (const char of terminal + '\n' + ready + rejection + noise + fork + '\n' + noise) log.read(char)
  assert.ok(log.terminal && log.ready && log.teardown)
  for (const separator of ['\n', '\r', '\u2028', '\u2029']) {
    const unrelated = new SmokeOutput()
    unrelated.read(fork + rejection)
    unrelated.read(separator + fork)
    assert.equal(unrelated.teardown, false)
  }
  const reversed = new SmokeOutput()
  reversed.read(fork + rejection)
  reversed.read('ok')
  assert.equal(reversed.teardown, false)
})

test('requires both markers, exit zero and no late error, including in legacy mode', async () => {
  await run(markers)
  await assert.rejects(run(''), /Missing renderer-ready/)
  await assert.rejects(run(write(terminal)), /Missing renderer-ready/)
  await assert.rejects(run(write(ready)), /Missing PTY/)
  await run(write(ready), false)
  await assert.rejects(run(markers + 'process.exitCode = 9'), /code 9/)
  await assert.rejects(run(write(ready) + write(rejection + noise + fork + '\n' + noise), false), /prohibited fork/)
  await assert.rejects(run(markers + 'setImmediate(() => ' + write(rejection + fork).slice(0, -1) + ')'), /prohibited fork/)
  await assert.rejects(run(write('[package-smoke] failed pty-spawn PRIVATE') + 'process.exitCode = 1'),
    err => err.message.includes('pty-spawn') && !err.message.includes('PRIVATE'))
  await assert.rejects(checkProcess(join(process.cwd(), 'missing-package-executable'), [], process.env), /Unable to launch/)
})

test('a signal, a hung process or inherited stderr cannot pass or hang the checker',
  { skip: process.platform === 'win32', timeout: 20_000 }, async () => {
    const limits = { startup: 5_000, shutdown: 200, cleanup: 500 }
    await assert.rejects(run(markers + 'process.kill(process.pid, "SIGTERM")'), /signal SIGTERM/)
    await assert.rejects(run('setInterval(() => {}, 1000)', true, { ...limits, startup: 200 }), /Startup timeout/)
    await assert.rejects(run(markers + 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)', true, limits),
      /Smoke exit timeout/)
    await assert.rejects(run(markers + `require('node:child_process').spawn(process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'ignore', 'inherit'] }).unref()`, true, limits),
    /Stderr drain timeout/)
  })

test('the packaged tty needs a device and clean exit in either order, and always releases the handle', async () => {
  async function probe(events, failure, kills = 0) {
    const calls = []
    const tty = {
      onData(callback) { this.data = callback },
      onExit(callback) {
        for (const item of events) typeof item === 'string' ? this.data(item) : callback(item)
      },
      kill() { calls.push('kill') },
      dispose() { calls.push('dispose') },
    }
    const checked = checkPackagedTty(tty, () => {}, 40)
    if (failure) await assert.rejects(checked, failure)
    else await checked
    assert.deepEqual(calls, kills ? ['kill', 'dispose'] : ['dispose'])
  }
  const ok = { exitCode: 0 }
  await probe(['/de', 'v/pts/1', ok])
  await probe([ok, '/dev/ttys01'])
  await probe(['/dev/pts/2', { exitCode: 1 }], /unsuccessfully/)
  await probe(['/dev/pts/2', { exitCode: 0, signal: 9 }], /unsuccessfully/)
  await probe(['not a tty', ok], /Timed out/)
  await probe(['/dev/pts/1'], /Timed out/, 1)
})

test('a failed Mac ZIP extraction or signature check is reported and the temporary directory is released', () => {
  for (const failure of ['ditto', 'codesign', 'none']) {
    const calls = []
    let folder
    const result = verifyMacArchive('test.zip', 'Test.app', (cmd, args) => {
      calls.push(cmd)
      if (cmd === '/usr/bin/ditto') {
        assert.deepEqual(args.slice(0, 3), ['-x', '-k', 'test.zip'])
        folder = args.at(-1)
        assert.ok(existsSync(folder))
      } else {
        assert.deepEqual(args, ['--verify', '--deep', '--strict', join(folder, 'Test.app')])
      }
      return cmd.endsWith(failure) ? 'failed' : 'passed'
    }, () => {})
    assert.equal(result, failure === 'none')
    assert.equal(calls.length, failure === 'ditto' ? 1 : 2)
    assert.equal(existsSync(folder), false)
  }
})

test('the package pilot inventories both Mac apps and launches only the native target', () => {
  const roots = ['mac-arm64', 'mac'].map(name => join('release', name, 'Copilot CLI Desktop.app'))
  const run = (arch, missing, fail) => {
    const calls = [], logs = []
    const result = launchPackages('darwin', arch, roots, (cmd, args, timeout) => {
      calls.push([cmd, ...args])
      assert.ok(timeout > 0)
      return fail?.(cmd, args) ?? 'passed'
    }, path => !missing || !path.startsWith(missing), line => logs.push(line))
    return { result, calls, logs }
  }
  for (const [index, arch] of ['arm64', 'x64'].entries()) {
    const { result, calls, logs } = run(arch)
    assert.ok(result)
    assert.deepEqual(calls.filter(c => c[1].endsWith('audit-package.js')).map(c => c[2]), roots)
    assert.equal(calls.filter(c => c[1] === '--verify').length, 2)
    assert.deepEqual(calls.filter(c => c[1].endsWith('package-smoke.js')).map(c => c[2]),
      [join(roots[index], 'Contents/MacOS/Copilot CLI Desktop')])
    assert.equal(logs.filter(line => line.includes('untested')).length, 1)
  }
  assert.equal(run('arm64', roots[1]).result, false)
  assert.equal(run('arm64', roots[0]).result, false)
  const unsupported = run('other')
  assert.equal(unsupported.result, false)
  assert.match(unsupported.logs.at(-1), /No host-native/)
  const broken = run('arm64', null, cmd => cmd === '/usr/bin/codesign' ? 'failed' : 'passed')
  assert.equal(broken.result, false)
  assert.ok(broken.calls.some(c => c[1].endsWith('package-smoke.js')))
  for (const outcome of ['failed', 'timeout']) {
    const log = []
    assert.equal(launchPackages('linux', 'x64', ['release/linux-unpacked'], () => outcome, () => true, line => log.push(line)), false)
    assert.ok(log[0].includes(outcome))
  }
  assert.match(packageResult('failure', 'skipped'), /Packaging failure, launch skipped/)
  assert.match(packageResult('success', 'failure'), /step failure/)
  assert.match(packageResult('success', 'cancelled'), /step cancelled/)
})

test('only a known Chromium sandbox abort permits the disposable Linux CI retry', async () => {
  const diagnostic = 'The SUID sandbox helper binary was found, but is not configured correctly'
  const output = new SmokeOutput()
  for (const char of diagnostic) output.read(char)
  assert.equal(output.sandboxAbort('SIGTRAP'), true)
  assert.equal(output.sandboxAbort('SIGABRT'), true)
  assert.equal(output.sandboxAbort('SIGTERM'), false)
  assert.equal(new SmokeOutput().sandboxAbort('SIGTRAP'), false)
  output.read(ready)
  assert.equal(output.sandboxAbort('SIGTRAP'), false)
  const probe = (reason, ci) => {
    const calls = []
    const success = launchPackages('linux', 'x64', ['release/linux-unpacked'], (_cmd, _args, _timeout, env) => {
      calls.push(env?.ELECTRON_DISABLE_SANDBOX)
      return calls.length === 1 ? reason : 'passed'
    }, () => true, () => {}, ci)
    return [success, calls]
  }
  assert.deepEqual(probe('failed', true), [false, [undefined]])
  assert.deepEqual(probe('sandbox unavailable', false), [false, [undefined]])
  assert.deepEqual(probe('sandbox unavailable', true), [true, [undefined, '1']])
  if (process.platform === 'linux') {
    // The diagnostic alone cannot turn an unrelated nonzero exit into a retry.
    await assert.rejects(run(write(diagnostic) + 'process.exitCode = 1'), /exited unsuccessfully/)
  }
})
