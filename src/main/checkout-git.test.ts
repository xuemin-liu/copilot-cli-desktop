import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { checkoutFailure, checkoutMessage, CheckoutFailure, validCheckoutDiagnostic } from './checkout-failure.js'
import { checkoutRunner, resolveCheckoutGit } from './checkout-git.js'
import { createGitFixture } from './fixtures/git-fixture.js'
import { emptyResult } from './git-process.js'
import { GitCheckoutUnavailableError, GitRunner, GitUnavailableError, type GitRunOptions } from './git-runner.js'

const list = { cwd: '/private', args: ['worktree', 'list', '--porcelain', '-z'] }
const secret = '/private/owner?token=do-not-log'
const failed = (reason: string, operation: string) => (error: unknown) =>
  error instanceof CheckoutFailure && error.diagnostic.reason === reason && error.diagnostic.operation === operation
    && !/private|token|do-not-log/.test(error.message + JSON.stringify(error))

test('checkout settings are captured once and the object and worktree writes keep separate limits', async () => {
  const calls: GitRunOptions[] = []
  const settings = { gitReadTimeoutSeconds: 50, gitFetchTimeoutSeconds: 220 }
  const runner = checkoutRunner({ run: async options => {
    calls.push(options)
    return emptyResult({ exitCode: 0, durationMs: 20_100 })
  } }, settings)
  settings.gitReadTimeoutSeconds = 1
  settings.gitFetchTimeoutSeconds = 1
  for (const args of [['config', '--get', 'x'], list.args, ['remote', 'get-url', 'origin'], ['fetch'], ['rev-list'],
    ['-c', 'submodule.recurse=false', 'worktree', 'add']]) {
    await runner.run({ ...list, args, timeoutMs: 720_000 })
  }
  assert.deepEqual(calls.map(c => c.timeoutMs), [50_000, 50_000, 50_000, 220_000, 60_000, 720_000])
})

test('checkout failures only carry validated operation, reason, timing and numeric exit status', async () => {
  for (const [result, reason] of [
    [{ timedOut: true }, 'timeout'], [{ exitCode: 128 }, 'exit'], [{ stdoutTruncated: true }, 'truncated'],
    [{ timedOut: true, cancelled: true }, 'cancelled'], [{ exitCode: null }, 'failed'],
  ] as const) {
    const runner = checkoutRunner({ run: async () => emptyResult({ ...result, durationMs: 6901,
      stderr: secret, stdout: Buffer.from(secret) }) })
    await assert.rejects(runner.run(list), error => {
      assert.ok(error instanceof CheckoutFailure && failed(reason, 'list')(error))
      assert.match(error.message, /worktree list.*6901 ms.*limit 30 s/)
      assert.ok(validCheckoutDiagnostic(error.diagnostic))
      return true
    })
  }
  for (const error of [new GitUnavailableError(secret), new GitCheckoutUnavailableError(secret), new Error(secret)]) {
    const runner = checkoutRunner({ run: async () => { throw error } })
    await assert.rejects(runner.run(list), failed(error instanceof GitUnavailableError ? 'missing' : error instanceof GitCheckoutUnavailableError ? 'invalid' : 'failed', 'list'))
  }
  const safe = checkoutFailure('list', 'timeout', 30_000, 30_100).diagnostic
  for (const patch of [{ operation: 'constructor' }, { reason: 'toString' }, { reason: secret }, { path: secret },
    { timeoutMs: 0 }, { elapsedMs: -1 }, { elapsedMs: NaN }, { exitCode: 128 }]) {
    const malformed = { ...safe, ...patch }
    assert.equal(validCheckoutDiagnostic(malformed), false)
    assert.equal(checkoutMessage(malformed as typeof safe), 'Git checkout check failed.')
  }
})

test('only explicit missing probes may return absence and a cancelled fetch cannot start another command', async () => {
  const controller = new AbortController()
  let commands = 0
  const runner = checkoutRunner({ run: async request => {
    commands++
    if (request.args[0] === 'fetch') controller.abort()
    return emptyResult({ exitCode: 1 })
  } }, { signal: controller.signal })
  for (const args of [['config', '--get'], ['rev-parse', '--verify', '--quiet'], ['show-ref', '--quiet'], ['symbolic-ref', '--quiet']])
    assert.equal((await runner.run({ ...list, args })).exitCode, 1)
  await assert.rejects(runner.run({ ...list, args: ['rev-parse', 'HEAD'] }), failed('exit', 'revision'))
  await assert.rejects(runner.run({ ...list, args: ['fetch'] }), failed('cancelled', 'fetch'))
  await assert.rejects(runner.run(list), failed('cancelled', 'list'))
  assert.equal(commands, 6)
})

test('Git probe distinguishes a missing program, unsupported version, timeout and failing executable', async () => {
  const linux = { platform: 'linux' as const, posixFallbacks: [], findExecutable: async () => '/bin/git' }
  await assert.rejects(resolveCheckoutGit({ ...linux, findExecutable: async () => null }), failed('missing', 'resolve'))
  await assert.rejects(resolveCheckoutGit({ ...linux, probeVersion: async () => ({ major: 2, minor: 20, patch: 1, text: secret }) }),
    failed('unsupported', 'resolve'))
  for (const [details, reason] of [[{ killed: true }, 'timeout'], [{ code: 128 }, 'exit'], [{ code: 'EACCES' }, 'failed']] as const) {
    await assert.rejects(resolveCheckoutGit({ ...linux, probeVersion: async () => { throw Object.assign(new Error(secret), details) } }),
      failed(reason, 'resolve'))
  }
})

test('Git 2.54 uses the rule read timeout inside a fetch and refuses before sending it on a failed hook check', async t => {
  const f = await createGitFixture()
  if (!f) return t.skip('Git unavailable')
  try {
    const real = new GitRunner({ gitPath: f.git.path, gitVersion: { major: 2, minor: 54 }, hooksDirectory: join(f.root, 'hooks') })
    const seen: number[] = []
    const runner = checkoutRunner({ run: async request => {
      seen.push(request.timeoutMs!)
      if (request.args.includes('config')) return emptyResult({ timedOut: true, durationMs: 50_002, stderr: secret })
      return real.run(request)
    } }, { gitReadTimeoutSeconds: 50 })
    await assert.rejects(runner.run({ cwd: f.root, kind: 'network', disableHooks: true, args: ['fetch'] }), failed('timeout', 'config'))
    assert.deepEqual(seen, [180_000, 50_000])
  } finally { f.cleanup() }
})
