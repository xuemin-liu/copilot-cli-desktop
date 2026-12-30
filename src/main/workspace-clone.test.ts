import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createGitFixture, findGitForTests, folderLink, shellPath } from './fixtures/git-fixture.js'
import { localClone } from './fixtures/workspace-clone.js'
import { emptyResult } from './git-process.js'
import type { GitRunOptions, GitRunResult } from './git-runner.js'
import { cloneWorkspace, type CloneHost, type CloneResult } from './workspace-clone.js'
import { CloneProblem, type ClonePhase } from './workspace-clone-source.js'

const address = 'https://github.com/owner/repo.git'
const skip = await findGitForTests() ? false : 'Git is not installed'

function setup(t: TestContext) {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'workspace-clone-')))
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 10 }))
  const target = join(parent, 'repo')
  const registered: string[] = []
  const phases: ClonePhase[] = []
  const prompts: string[][] = []
  const controller = new AbortController()
  const host: CloneHost = {
    pickParent: async () => parent,
    confirm: async (source, folder) => { prompts.push([source, folder]); return true },
    check() {}, projectPaths: () => registered,
    progress: (phase, percent) => { if (percent === undefined) phases.push(phase) },
    git: async () => null,
    register: async path => { registered.push(path) },
  }
  const run = (source = address, folder = '') => cloneWorkspace(source, folder, host, controller.signal)
  return { parent, target, registered, phases, prompts, controller, host, run }
}

function failed(result: CloneResult, pattern: RegExp): string {
  assert.equal(result.status, 'failed')
  assert.match(result.message, pattern)
  assert.doesNotMatch(result.message, /private-token/)
  return result.message
}

test('a confirmed bare fixture clones once for each equivalent address, ignoring parent settings, hooks and checkout filters', { skip }, async t => {
  const f = (await createGitFixture())!
  t.after(() => f.cleanup())
  const repo = f.repo('source')
  const pointer = 'version https://git-lfs.github.com/spec/v1\noid sha256:' + '1'.repeat(64) + '\nsize 123\n'
  writeFileSync(join(repo, 'data.bin'), pointer)
  writeFileSync(join(repo, '.gitattributes'), '*.bin filter=lfs\n*.txt filter=custom\n')
  f.plain(repo, 'add', '.')
  f.plain(repo, 'commit', '-qm', 'attributes')
  const bare = join(f.root, 'bare.git')
  f.plain(f.root, 'clone', '--bare', repo, bare)
  const marker = join(f.root, 'ran')
  const hooks = join(f.root, 'hooks')
  mkdirSync(hooks)
  writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\necho hook > "' + shellPath(marker) + '"\n', { mode: 0o755 })
  f.plain(f.root, 'config', '--global', 'core.hooksPath', hooks)
  f.plain(f.root, 'config', '--global', 'clone.defaultRemoteName', 'different')
  for (const name of ['lfs', 'custom']) {
    f.plain(f.root, 'config', '--global', 'filter.' + name + '.smudge', 'echo ran > "' + shellPath(marker) + '"; cat')
    f.plain(f.root, 'config', '--global', 'filter.' + name + '.required', 'true')
  }
  for (const source of [address, 'git clone ' + address, 'gh repo clone owner/repo']) {
    const { host, run, registered, parent, prompts, phases } = setup(t)
    f.plain(parent, 'init', '-q')
    f.plain(parent, 'config', 'url.file:///elsewhere.insteadOf', address)
    const target = join(parent, 'my project')
    const calls: GitRunOptions[] = []
    host.git = async () => ({ run: options => {
      calls.push(options)
      return f.runner.run(localClone(options, address, bare))
    } })
    const result = await run(source, 'my project')
    assert.equal(result.status, 'added', JSON.stringify(result))
    assert.match(result.notice!, /Git LFS/)
    assert.deepEqual(registered, [target])
    assert.deepEqual(prompts, [[address, target]])
    assert.deepEqual(phases, ['checking', 'cloning', 'verifying', 'checkout', 'verifying', 'adding'])
    assert.equal(readFileSync(join(target, 'a.txt'), 'utf8').trim(), 'one')
    assert.equal(readFileSync(join(target, 'data.bin'), 'utf8').replaceAll('\r', ''), pointer)
    assert.equal(existsSync(marker), false)
    assert.equal(f.plain(target, 'config', '--local', '--get', 'remote.origin.url').trim(), address)
    assert.equal(f.plain(target, 'symbolic-ref', 'HEAD').trim(), 'refs/heads/main')
    assert.equal(f.plain(target, 'rev-parse', 'HEAD'), f.plain(repo, 'rev-parse', 'HEAD'))
    const network = calls.filter(call => call.kind === 'network')
    assert.equal(network.length, 1)
    assert.equal(network[0]!.environment?.extra?.GIT_ALLOW_PROTOCOL, 'https')
    assert.deepEqual(network[0]!.args.slice(-3), ['--', address, '.'])
    assert.equal(network[0]!.args.includes('http.followRedirects=false'), true)
    assert.ok(calls.filter(call => call.kind).every(call => call.disableHooks))
    assert.doesNotMatch(readFileSync(join(target, '.git', 'config'), 'utf8'), /followredirects|hookspath|submodule|filter/i)
    failed(await run(source, 'my project'), /already a workspace/)
    assert.deepEqual(registered, [target])
  }
})

test('the isolated checkout keeps line endings, long paths and protected directory settings', { skip }, async t => {
  const f = (await createGitFixture())!
  t.after(() => f.cleanup())
  const repo = f.repo('source')
  const long = 'directory/'.repeat(29) + 'long.txt'
  const blob = f.plain(repo, 'rev-parse', 'HEAD:a.txt').trim()
  // Build the long path in the index, even on Windows systems with a short path limit.
  f.plain(repo, 'update-index', '--add', '--cacheinfo', '100644,' + blob + ',' + long)
  f.plain(repo, 'commit', '-qm', 'long path')
  f.plain(f.root, 'config', '--global', 'core.longpaths', 'true')
  for (const auto of [true, false]) {
    const { host, run, target } = setup(t)
    const bare = join(f.root, 'bare-' + auto + '.git')
    const eol = process.platform === 'win32' ? 'lf' : 'crlf'
    if (!auto) {
      f.plain(f.root, 'config', '--global', 'core.autocrlf', 'false')
      writeFileSync(join(repo, '.gitattributes'), '*.txt text\n')
      f.plain(repo, 'add', '.gitattributes')
      f.plain(repo, 'commit', '-qm', 'use core.eol')
      f.plain(f.root, 'config', '--global', 'core.eol', eol)
    }
    f.plain(f.root, 'clone', '--bare', repo, bare)
    f.plain(f.root, 'config', '--global', 'core.autocrlf', String(auto))
    f.plain(f.root, 'config', '--global', 'safe.directory', shellPath(target))
    const writes: (readonly string[])[] = []
    host.git = async () => ({ run: async options => {
      if (options.kind === 'write') writes.push(options.args)
      const result = await f.runner.run(localClone(options, address, bare))
      // Never promote a repository-local setting to command-line trust.
      if (options.kind === 'network') f.plain(target, 'config', '--local', 'safe.directory', '*')
      return result
    } })
    const result = await run()
    assert.equal(result.status, 'added', JSON.stringify(result))
    const expected = auto || eol === 'crlf' ? 'one\r\n' : 'one\n'
    assert.equal(readFileSync(join(target, 'a.txt'), 'utf8'), expected)
    assert.equal(readFileSync(join(target, long), 'utf8'), expected)
    assert.equal(writes.length, 2)
    for (const args of writes) {
      assert.ok(args.includes('core.longpaths=true'))
      assert.ok(args.includes('safe.directory=' + shellPath(target)))
      assert.ok(!args.includes('safe.directory=*'))
    }
  }
})

test('case collisions are explained without forcing checkout over existing files', { skip }, async t => {
  const f = (await createGitFixture())!
  t.after(() => f.cleanup())
  const repo = f.repo('source')
  const blob = f.plain(repo, 'rev-parse', 'HEAD:a.txt').trim()
  f.plain(repo, '-c', 'core.ignorecase=false', 'update-index', '--add', '--cacheinfo', '100644,' + blob + ',A.txt')
  f.plain(repo, 'commit', '-qm', 'two casings')
  const bare = join(f.root, 'bare.git')
  f.plain(f.root, 'clone', '--bare', repo, bare)
  const { host, run, target, registered } = setup(t)
  host.git = async () => ({ run: options => f.runner.run(localClone(options, address, bare)) })
  const result = await run()
  if (existsSync(join(repo, 'A.txt'))) {
    failed(result, /differ only by case/)
    assert.deepEqual(registered, [])
  } else {
    assert.equal(result.status, 'added')
    assert.deepEqual(readdirSync(target).sort(), ['.git', 'A.txt', 'a.txt'])
  }
})

test('an empty bare repository is valid, but a missing default branch with other refs is not', { skip }, async t => {
  const f = (await createGitFixture())!
  t.after(() => f.cleanup())
  const bare = join(f.root, 'empty.git')
  f.plain(f.root, 'init', '--bare', bare)
  f.plain(f.root, 'config', '--global', 'url.git@elsewhere.example:.pushInsteadOf', 'https://elsewhere.example/')
  const { host, run, registered, target, phases } = setup(t)
  host.git = async () => ({ run: options => f.runner.run(localClone(options, address, bare)) })
  assert.deepEqual(await run(), { status: 'added', notice: null })
  assert.deepEqual(registered, [target])
  assert.equal(phases.includes('checkout'), false)
  f.plain(f.repo('source'), 'push', bare, 'HEAD:refs/heads/another')
  failed(await run(address, 'broken'), /verify/)
  assert.deepEqual(registered, [target])
})

test('an unconditional or destination-specific URL rewrite is refused before contacting a host', { skip }, async t => {
  const f = (await createGitFixture())!
  t.after(() => f.cleanup())
  const { host, run, parent, target } = setup(t)
  const extra = join(f.root, 'extra')
  f.plain(f.root, 'config', '--file', extra, 'url.https://private-token@other.example/.insteadOf', 'https://github.com/')
  let contacts = 0
  host.git = async () => ({ run: options => {
    if (options.kind === 'network') { contacts++; throw new Error('unexpected network') }
    return f.runner.run(options)
  } })
  f.plain(f.root, 'config', '--global', 'includeIf.gitdir/i:' + shellPath(parent) + '/.path', extra)
  failed(await run(), /settings change|conditional includes/)
  assert.equal(existsSync(target), false, 'release the empty folder for a retry')
  f.plain(f.root, 'config', '--global', 'include.path', extra)
  failed(await run(), /settings change/)
  assert.equal(contacts, 0)
})

test('destination includes and push-only rewrites are checked before any network call', { skip }, async t => {
  const f = (await createGitFixture())!
  t.after(() => f.cleanup())
  const { host, run, parent, target } = setup(t)
  let contacts = 0
  host.git = async () => ({ run: options => {
    if (options.kind === 'network') { contacts++; throw new Error('unexpected network') }
    return f.runner.run(options)
  } })
  const push = 'url.git@github.com:.pushInsteadOf'
  f.plain(f.root, 'config', '--global', push, 'https://github.com/')
  failed(await run(), /settings change/)
  f.plain(f.root, 'config', '--global', '--unset', push)
  const extra = join(f.root, 'extra')
  f.plain(f.root, 'config', '--global', 'includeIf.gitdir/i:' + shellPath(parent) + '/.path', 'extra')
  for (const [key, value, reason] of [
    ['remote.origin.url', 'https://other.example/owner/repo', /settings change/],
    ['remote.origin.proxy', 'https://other.example/', /settings change/],
    [push, 'https://github.com/', /settings change/],
    ['includeIf.hasconfig:remote.*.url:https://github.com/**.path', 'nested', /conditional/],
    ['includeIf.onbranch:main.path', 'nested', /conditional/],
  ] as const) {
    f.plain(f.root, 'config', '--file', extra, key, value)
    failed(await run(), reason)
    assert.equal(existsSync(target), false)
    f.plain(f.root, 'config', '--file', extra, '--unset', key)
  }
  assert.equal(contacts, 0)
})

test('cancelling either native dialog, invalid input and an existing, linked or duplicate target never start Git', async t => {
  const { run, host, registered, parent, target, prompts } = setup(t)
  let starts = 0
  host.git = async () => { starts++; return null }
  const confirm = host.confirm
  host.confirm = async () => false
  assert.deepEqual(await run(), { status: 'cancelled' })
  host.confirm = confirm
  const pick = host.pickParent
  host.pickParent = async () => null
  assert.deepEqual(await run(), { status: 'cancelled' })
  host.pickParent = pick
  failed(await run('https://private-token@host/o/r'), /credentials/)
  failed(await run(address, '../repo'), /folder name/)
  assert.deepEqual(readdirSync(parent), [])
  registered.push(target)
  failed(await run(), /already a workspace/)
  registered.length = 0
  mkdirSync(target)
  failed(await run(), /already exists/)
  writeFileSync(join(target, 'keep'), 'unchanged')
  failed(await run(), /already exists/)
  folderLink(join(parent, 'alias'), target)
  failed(await run(address, 'alias'), /already exists/)
  registered.push(join(parent, 'alias', 'missing'))
  host.pickParent = async () => target
  failed(await run(address, 'missing'), /already a workspace/)
  assert.equal(readFileSync(join(target, 'keep'), 'utf8'), 'unchanged')
  assert.equal(starts, 0)
  assert.deepEqual(prompts, [])
})

test('the confirmed name is reserved exclusively and rechecked when the native dialog returns', async t => {
  const { run, host, target } = setup(t)
  host.confirm = async () => {
    assert.equal(existsSync(target), false)
    mkdirSync(target)
    writeFileSync(join(target, 'keep'), 'untouched')
    return true
  }
  host.git = async () => ({ run: async () => { throw new Error('unexpected Git') } })
  failed(await run(), /already exists/)
  assert.equal(readFileSync(join(target, 'keep'), 'utf8'), 'untouched')
})

test('a file created during the download survives checkout and the project is not activated', { skip }, async t => {
  const f = (await createGitFixture())!
  t.after(() => f.cleanup())
  const { host, run, registered, target } = setup(t)
  const bare = join(f.root, 'bare.git')
  f.plain(f.root, 'clone', '--bare', f.repo('source'), bare)
  host.git = async () => ({ run: async options => {
    const result = await f.runner.run(localClone(options, address, bare))
    if (options.kind === 'network') writeFileSync(join(target, 'a.txt'), 'my own file')
    return result
  } })
  const message = failed(await run(), /check out/)
  assert.ok(message.includes(target))
  assert.equal(readFileSync(join(target, 'a.txt'), 'utf8'), 'my own file')
  assert.deepEqual(registered, [])
})

test('a cancelled picker cannot confirm or register from a late result', async t => {
  const { host, run, controller, prompts, registered } = setup(t)
  let choose!: (parent: string) => void
  host.pickParent = () => new Promise(resolve => { choose = resolve })
  const pending = run()
  controller.abort()
  assert.deepEqual(await pending, { status: 'cancelled' })
  choose(tmpdir())
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(prompts, [])
  assert.deepEqual(registered, [])
})

test('a changed origin or late cancellation during verification cannot register a partial clone', { skip }, async t => {
  const f = (await createGitFixture())!
  t.after(() => f.cleanup())
  const bare = join(f.root, 'bare.git')
  f.plain(f.root, 'clone', '--bare', f.repo('source'), bare)
  for (const cancel of [false, true]) {
    const { run, host, target, registered, controller } = setup(t)
    host.git = async () => ({ run: async options => {
      const result = await f.runner.run(localClone(options, address, bare))
      if (!cancel && options.kind === 'network') f.plain(target, 'config', 'remote.origin.url', 'https://private-token@other.example/owner/repo.git')
      if (cancel && options.args.includes('check-attr')) controller.abort()
      return result
    } })
    const message = failed(await run(), cancel ? /cancelled/ : /verify/)
    assert.ok(message.includes(target))
    assert.deepEqual(registered, [])
    assert.equal(existsSync(join(target, 'a.txt')), cancel)
  }
})

/** Supply only the offline preflight responses, then stop at the synthetic transport. */
function mockGit(host: CloneHost, transport: (options: GitRunOptions) => Promise<GitRunResult>, keys = '') {
  host.git = async () => ({ run: async options => {
    if (options.args[0] === 'config') return emptyResult({ exitCode: keys ? 0 : 1, stdout: Buffer.from(keys) })
    if (options.args.includes('var')) return emptyResult({ exitCode: 0, stdout: Buffer.from(keys.replaceAll('\0', '=value\n')) })
    if (options.args.includes('--get-url')) return emptyResult({ exitCode: 0, stdout: Buffer.from(options.args.at(-1)! + '\n') })
    return transport(options)
  } })
}

test('safe errors omit server output, clean only our empty reservation and allow a manual retry', async t => {
  const { run, host, target, registered } = setup(t)
  const cases: [Partial<GitRunResult>, RegExp][] = [
    [{ stderr: 'Authentication failed' }, /sign in/], [{ stderr: 'Could not resolve host' }, /network/],
    [{ stderr: 'returned error: 301' }, /redirects/], [{ stderr: 'Filename too long' }, /shorter/],
    [{ timedOut: true }, /timed out/], [{ stderr: 'unknown' }, /could not clone/],
  ]
  let calls = 0
  for (const [result, message] of cases) {
    mockGit(host, async () => {
      calls++
      return emptyResult({ exitCode: 128, ...result, stderr: result.stderr + ' private-token' })
    })
    failed(await run(), message)
    assert.equal(existsSync(target), false)
  }
  assert.equal(calls, cases.length)
  assert.deepEqual(registered, [])
})

test('progress forwards only bounded monotonic Git percentages and stops when the connection stalls', async t => {
  const { run, host, target } = setup(t)
  const messages: unknown[] = []
  host.progress = (phase, percent) => { if (percent !== undefined) messages.push([phase, percent]) }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let aborted = false
  mockGit(host, async options => {
    options.onOutput?.('stderr', 'remote: private-token\nReceiving objects:  20%\rReceiving objects:  19%\r')
    options.onOutput?.('stderr', 'Resolving deltas:  12%\rResolving deltas: 300%\r')
    t.mock.timers.tick(300_001)
    aborted = !!options.signal?.aborted
    return emptyResult({ cancelled: true })
  })
  try { failed(await run(), /five minutes/) }
  finally { t.mock.timers.reset() }
  assert.equal(aborted, true)
  assert.deepEqual(messages, [['cloning', 20], ['resolving', 12]])
  assert.equal(existsSync(target), false)
})

test('SSH locks transport and preserves configured identity. A partial cancelled clone is never opened or deleted', async t => {
  for (const keys of ['', 'core.sshcommand\0', 'includeif.gitdir:~/work/.path\0']) {
    const { run, host, target, controller, registered } = setup(t)
    const calls: GitRunOptions[] = []
    mockGit(host, async options => {
      calls.push(options)
      writeFileSync(join(target, 'keep'), 'partial')
      controller.abort()
      return emptyResult({ cancelled: true, stderr: 'private-token' })
    }, keys)
    const message = failed(await run('git clone git@host:owner/repo.git'), /cancelled/)
    assert.ok(message.includes(target))
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.signal?.aborted, true)
    assert.equal(calls[0]!.environment?.extra?.GIT_ALLOW_PROTOCOL, 'ssh')
    assert.equal(calls[0]!.environment?.sshBatchMode, !keys)
    assert.equal(readFileSync(join(target, 'keep'), 'utf8'), 'partial')
    assert.deepEqual(registered, [])
  }
})

test('a replaced target, an unverified success and a lost workspace slot cannot become runnable', async t => {
  const { run, host, registered, target } = setup(t)
  mockGit(host, async () => {
    renameSync(target, target + '-old')
    mkdirSync(target)
    return emptyResult({ exitCode: 128 })
  })
  failed(await run(), /partial files/)
  assert.ok(existsSync(target), 'do not rmdir a replacement, even when empty')
  mockGit(host, async () => emptyResult({ exitCode: 0 }))
  failed(await run(address, 'other'), /verify/)
  host.check = () => { throw new CloneProblem('No workspace slots available.') }
  failed(await run(address, 'third'), /slots/)
  assert.deepEqual(registered, [])
})
