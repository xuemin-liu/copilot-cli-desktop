import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { createGitFixture, findGitForTests, shellPath } from './fixtures/git-fixture.js'
import { GitRunner, GitUnavailableError, gitSucceeded, resolveGitExecutable } from './git-runner.js'
import { statusArgs } from './git-commands.js'
import { parseStatusV2 } from './git-parse.js'
import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

const git = await findGitForTests()
const skip = git ? false : 'git is not installed'

test('resolveGitExecutable returns an absolute .exe and never searches the working folder', async () => {
  const probed: string[] = []
  const found = await resolveGitExecutable({
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' },
    findExecutable: async () => 'C:\\tools\\git\\git.exe',
    probeVersion: async (path) => { probed.push(path); return { major: 2, minor: 40, patch: 1, text: 'git version 2.40.1' } },
  })
  assert.equal(found?.path, 'C:\\tools\\git\\git.exe')
  assert.equal(found?.supported, true)
  assert.deepEqual(probed, ['C:\\tools\\git\\git.exe'])
})

test('resolveGitExecutable falls back to Program Files, skips relative and non-exe results, and reports old versions', async () => {
  const probed: string[] = []
  const found = await resolveGitExecutable({
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' },
    findExecutable: async () => 'git.exe',
    probeVersion: async (path) => { probed.push(path); return { major: 2, minor: 10, patch: 0, text: 'git version 2.10.0' } },
  })
  assert.deepEqual(probed, ['C:\\Program Files\\Git\\cmd\\git.exe'])
  assert.equal(found?.supported, false)
  const none = await resolveGitExecutable({ platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, findExecutable: async () => null, probeVersion: async () => null })
  assert.equal(none, null)
})

test('on macOS and Linux Git is found on PATH or in the usual folders, and the macOS stub only with the developer tools', async () => {
  const version = { major: 2, minor: 45, patch: 0, text: 'git version 2.45.0' }
  const probed: string[] = []
  const probe = async (path: string) => { probed.push(path); return path === '/usr/bin/git' || path === '/opt/homebrew/bin/git' ? version : null }
  assert.equal((await resolveGitExecutable({ platform: 'linux', env: {}, findExecutable: async () => '/home/me/bin/git', probeVersion: async () => version }))?.path, '/home/me/bin/git')
  assert.equal((await resolveGitExecutable({ platform: 'linux', env: {}, findExecutable: async () => 'git', probeVersion: probe }))?.path, '/usr/bin/git', 'a relative PATH result is skipped')
  assert.deepEqual(probed, ['/usr/local/bin/git', '/usr/bin/git'])
  probed.length = 0
  assert.equal((await resolveGitExecutable({ platform: 'darwin', env: {}, findExecutable: async () => null, probeVersion: probe }))?.path, '/opt/homebrew/bin/git')
  const stub = async (hasTools: boolean) => resolveGitExecutable({ platform: 'darwin', env: {}, findExecutable: async () => '/usr/bin/git',
    probeVersion: async (path) => path === '/usr/bin/git' ? version : null, hasDeveloperTools: async () => hasTools })
  assert.equal(await stub(false), null, 'the stub that opens an installer is never run')
  assert.equal((await stub(true))?.path, '/usr/bin/git')
})

test('the runner refuses a relative git path and a non-local working folder', async () => {
  const absolute = (...parts: string[]): string => resolve('/', ...parts)
  assert.throws(() => new GitRunner({ gitPath: 'git', gitVersion: { major: 2, minor: 55 }, hooksDirectory: absolute('h') }), /absolute/)
  const runner = new GitRunner({ gitPath: absolute('git.exe'), gitVersion: { major: 2, minor: 55 }, hooksDirectory: absolute('h'), trackProcess: null })
  if (process.platform === 'win32') await assert.rejects(runner.run({ cwd: '\\\\server\\share', args: ['status'] }), /local, absolute/)
  await assert.rejects(runner.run({ cwd: 'relative', args: ['status'] }), /local, absolute/)
  await assert.rejects(runner.run({ cwd: absolute('work'), args: ['status\0'] }), /NUL/)
})

test('a planted git.exe in the working folder never runs', { skip }, async (t) => {
  const fixture = (await createGitFixture())!
  t.after(() => fixture.cleanup())
  const planted = join(fixture.root, 'planted')
  mkdirSync(planted)
  // node.exe answers --version with "v24..." while git answers "git version ...", so the output says who ran.
  copyFileSync(process.execPath, join(planted, 'git.exe'))
  const bare = await new Promise<string>(resolve => {
    const child = spawn('git', ['--version'], { cwd: planted, env: fixture.env, windowsHide: true })
    let out = ''
    child.stdout.on('data', chunk => { out += String(chunk) })
    child.on('close', () => resolve(out))
    child.on('error', () => resolve('error'))
  })
  if (!/^v\d+\./.test(bare.trim())) t.diagnostic(`control did not reproduce on this platform (got ${JSON.stringify(bare.trim())}); the runner assertion below still applies`)
  const result = await fixture.runner.run({ cwd: planted, args: ['--version'] })
  assert.match(result.stdout.toString(), /^git version \d/)
})

test('reads return exit codes, stdout and stderr without throwing on failure', { skip }, async (t) => {
  const fixture = (await createGitFixture())!
  t.after(() => fixture.cleanup())
  const repo = fixture.repo('plain')
  const ok = await fixture.runner.run({ cwd: repo, args: statusArgs() })
  assert.equal(gitSucceeded(ok), true)
  assert.equal(parseStatusV2(ok.stdout.toString()).branch.head, 'main')
  const failed = await fixture.runner.run({ cwd: repo, args: ['rev-parse', '--verify', 'no-such-ref'] })
  assert.notEqual(failed.exitCode, 0)
  assert.equal(gitSucceeded(failed), false)
  assert.ok(failed.stderr.length > 0)
})

test('arguments are literal: pathspec magic and shell metacharacters do not expand', { skip }, async (t) => {
  const fixture = (await createGitFixture())!
  t.after(() => fixture.cleanup())
  const repo = fixture.repo('literal')
  // Names that git would treat as globs. `*`, `?` and `:` cannot be file names on Windows, so brackets stand in.
  for (const name of ['a.ts', 'b.ts', '[a].ts']) writeFileSync(join(repo, name), 'x\n')
  const added = await fixture.runner.run({ cwd: repo, kind: 'write', args: ['add', '--', '[a].ts'] })
  assert.equal(added.exitCode, 0, added.stderr)
  assert.deepEqual(fixture.plain(repo, 'diff', '--cached', '--name-only').trim().split(/\r?\n/), ['[a].ts'], 'only the file literally named [a].ts was staged, not a.ts')
  const glob = await fixture.runner.run({ cwd: repo, kind: 'write', args: ['add', '--', '*.ts'] })
  assert.notEqual(glob.exitCode, 0, 'a glob matches nothing in literal mode')
  assert.equal(fixture.plain(repo, 'diff', '--cached', '--name-only').trim().split(/\r?\n/).length, 1)
  const marker = join(repo, 'pwned.txt')
  const odd = await fixture.runner.run({ cwd: repo, args: ['rev-parse', '--verify', `& echo x > ${shellPath(marker)} &`] })
  assert.notEqual(odd.exitCode, 0)
  assert.equal(existsSync(marker), false)
})

test('stdin round-trips text that starts with a dash and contains non-ASCII characters', { skip }, async (t) => {
  const fixture = (await createGitFixture())!
  t.after(() => fixture.cleanup())
  const repo = fixture.repo('stdin')
  const body = '-leading dash\n名前 — café\n'
  const result = await fixture.runner.run({ cwd: repo, args: ['hash-object', '--stdin'], stdin: body })
  const data = Buffer.from(body, 'utf8')
  const expected = createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${data.length}\0`), data])).digest('hex')
  assert.equal(result.stdout.toString().trim(), expected)
})

test('a commit message goes through stdin and keeps its text', { skip }, async (t) => {
  const fixture = (await createGitFixture())!
  t.after(() => fixture.cleanup())
  const repo = fixture.repo('commit')
  writeFileSync(join(repo, 'b.txt'), 'b\n')
  await fixture.runner.run({ cwd: repo, kind: 'write', args: ['add', '--', 'b.txt'] })
  const message = '-feat: dash first\n\nBody with 名前 and "quotes" & $(echo no)\n'
  const result = await fixture.runner.run({ cwd: repo, kind: 'write', args: ['commit', '-F', '-'], stdin: message })
  assert.equal(result.exitCode, 0, result.stderr)
  assert.equal(fixture.plain(repo, 'log', '-1', '--format=%B').trim(), message.trim())
})

test('a post-commit background job can write to inherited pipes after the commit returns', { skip }, async t => {
  const fixture = (await createGitFixture())!
  t.after(() => fixture.cleanup())
  const repo = fixture.repo('background')
  const job = join(fixture.root, 'job.cjs')
  // Wait for the caller before writing. A runner waiting for EOF cannot complete this handshake.
  writeFileSync(job, `
    const fs = require('node:fs')
    const deadline = Date.now() + 10000
    const poll = setInterval(() => {
      if (Date.now() > deadline) process.exit(1)
      if (!fs.existsSync(__filename + '.returned')) return
      clearInterval(poll)
      process.stdout.write('late stdout')
      process.stderr.write('late stderr')
      setTimeout(() => fs.writeFileSync(__filename + '.done', ''), 150)
    }, 50)
  `)
  // Run outside the fixture so the job cannot keep it locked on Windows.
  writeFileSync(join(repo, '.git', 'hooks', 'post-commit'),
    `#!/bin/sh\ncd ../.. || exit 1\necho started >&2\n"${shellPath(process.execPath)}" "${shellPath(job)}" &\n`, { mode: 0o755 })
  const output: string[] = []
  const result = await fixture.runner.run({ cwd: repo, kind: 'write', args: ['commit', '--allow-empty', '-m', 'background'],
    onOutput: (_stream, text) => output.push(text) })
  writeFileSync(job + '.returned', '')
  assert.ok(gitSucceeded(result), result.stderr)
  assert.match(result.stderr, /started/)
  for (let i = 0; i < 100 && !existsSync(job + '.done'); i++) await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok(existsSync(job + '.done'), 'the background job finished after writing progress')
  assert.doesNotMatch(output.join(''), /late std/)
  assert.equal(fixture.plain(repo, 'log', '-1', '--format=%s').trim(), 'background')
})

function controlledGit(args: string[], kill = async (): Promise<void> => {}, stream = false) {
  const child = Object.assign(new EventEmitter(), { pid: 123, stdout: new PassThrough(), stderr: new PassThrough() })
  const signal = new AbortController()
  const events: string[] = []
  const runner = new GitRunner({
    gitPath: resolve('git'), gitVersion: { major: 2, minor: 55 }, hooksDirectory: resolve('hooks'),
    spawn: () => child as unknown as ChildProcess,
    killProcessTree: async () => { events.push('kill'); await kill() },
    trackProcess: () => ({ release: () => events.push('release') }),
  })
  const result = runner.run({ cwd: resolve('.'), kind: 'write', args, timeoutMs: 1000, signal: signal.signal,
    maxStdoutBytes: 16, captureStdout: !stream, onOutput: (_stream, text) => events.push(text) })
  return { child, signal, events, result }
}

test('a limited Git stream stops before sending overflow, late chunks or a partial UTF-8 tail', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const reason of ['overflow', 'cancel', 'timeout']) {
    const { child, signal, events, result } = controlledGit(['diff'], undefined, true)
    child.stdout.write('a'.repeat(15))
    child.stdout.write(Buffer.from([0xc3]))
    if (reason === 'cancel') signal.abort()
    if (reason === 'timeout') t.mock.timers.tick(1001)
    child.stdout.write(Buffer.from([0xa9]))
    child.stdout.write('late')
    child.emit('close', 0)
    const done = await result
    assert.equal(done.stdoutTruncated, reason === 'overflow')
    assert.equal(done.stdout.length, 0)
    assert.equal(gitSucceeded(done), false)
    assert.deepEqual(events, ['a'.repeat(15), 'kill', 'release'])
  }
})

test('a finished commit drains its summary but ignores late cancellation, overflow and output after settlement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { child, signal, events, result } = controlledGit(['-c', 'core.abbrev=40', 'commit', '-F', '-'])
  t.mock.timers.tick(990)
  child.emit('exit', 0)
  signal.abort()
  t.mock.timers.tick(20)
  child.stdout.write('[main abc] title')
  child.stdout.write('overflow')
  child.stderr.write('diagnostic')
  t.mock.timers.tick(500)
  const done = await result
  assert.ok(gitSucceeded(done))
  assert.equal(done.stdout.toString(), '[main abc] title')
  assert.equal(done.stderr, 'diagnostic')
  for (const stream of [child.stdout, child.stderr]) {
    assert.equal(stream.destroyed, false)
    assert.equal(stream.listenerCount('data'), 0)
    assert.equal(stream.readableFlowing, true)
  }
  child.emit('close', 0)
  child.stdout.emit('data', Buffer.from('late'))
  child.stderr.emit('data', Buffer.from('late'))
  assert.deepEqual(events, ['[main abc] title', 'overflow', 'diagnostic', 'release'])
})

test('a commit keeps its exit failure or signal even with inherited pipes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const code of [1, null]) {
    const { child, events, result } = controlledGit(['commit', '--amend'])
    child.emit('exit', code)
    child.stderr.write('hook failed')
    t.mock.timers.tick(2000)
    const done = await result
    assert.equal(done.exitCode, code)
    assert.equal(done.timedOut, false)
    assert.equal(gitSucceeded(done), false)
    assert.deepEqual(events, ['hook failed', 'release'])
  }
})

test('a commit stopped before exit still waits for tree termination', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const reason of ['cancel', 'overflow', 'timeout']) {
    let release!: () => void
    const killed = new Promise<void>(resolve => { release = resolve })
    const { child, signal, events, result } = controlledGit(['commit'], () => killed)
    if (reason === 'cancel') signal.abort()
    else if (reason === 'overflow') child.stdout.write('x'.repeat(17))
    else t.mock.timers.tick(1000)
    child.emit('exit', 0)
    t.mock.timers.tick(500)
    assert.deepEqual(events.slice(-1), ['kill'])
    release()
    const done = await result
    assert.equal(done.cancelled, reason === 'cancel')
    assert.equal(done.stdoutTruncated, reason === 'overflow')
    assert.equal(done.timedOut, reason === 'timeout')
    child.emit('close', 0)
    assert.deepEqual(events.slice(-2), ['kill', 'release'])
  }
})

test('commit as an argument does not shorten the wait for complete output', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { child, events, result } = controlledGit(['cat-file', 'commit', 'HEAD'])
  child.emit('exit', 0)
  t.mock.timers.tick(500)
  assert.deepEqual(events, [])
  child.stdout.write('tail')
  child.emit('close', 0)
  assert.equal((await result).stdout.toString(), 'tail')
})

test('stdout past the cap is truncated, not buffered, and the process is stopped', { skip }, async (t) => {
  const fixture = (await createGitFixture())!
  t.after(() => fixture.cleanup())
  const repo = fixture.repo('cap')
  writeFileSync(join(repo, 'big.txt'), 'line of text\n'.repeat(60_000))
  const result = await fixture.runner.run({ cwd: repo, args: ['diff', '--no-index', '--', 'a.txt', 'big.txt'], maxStdoutBytes: 50_000 })
  assert.equal(result.stdoutTruncated, true)
  assert.equal(result.stdout.length, 50_000)
  assert.equal(gitSucceeded(result), false)
})

test('a timeout kills the whole tree, including a hook that is still running', { skip }, async (t) => {
  const fixture = (await createGitFixture())!
  t.after(() => fixture.cleanup())
  const marker = join(fixture.root, 'hook-finished.txt')
  const repo = fixture.repo('timeout', (directory) => {
    writeFileSync(join(directory, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\nsleep 3\necho done > "${shellPath(marker)}"\n`, { mode: 0o755 })
  })
  writeFileSync(join(repo, 'b.txt'), 'b\n')
  await fixture.runner.run({ cwd: repo, kind: 'write', args: ['add', '--', 'b.txt'] })
  const started = Date.now()
  const result = await fixture.runner.run({ cwd: repo, kind: 'write', args: ['commit', '-m', 'slow'], timeoutMs: 600 })
  assert.equal(result.timedOut, true)
  assert.ok(Date.now() - started < 6_000, `returned in ${Date.now() - started} ms`)
  await new Promise(resolve => setTimeout(resolve, 3_500))
  assert.equal(existsSync(marker), false, 'the hook child survived the timeout')
})

test('an AbortSignal cancels a running command', { skip }, async (t) => {
  const fixture = (await createGitFixture())!
  t.after(() => fixture.cleanup())
  const repo = fixture.repo('abort', (directory) => {
    writeFileSync(join(directory, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nsleep 3\n', { mode: 0o755 })
  })
  writeFileSync(join(repo, 'b.txt'), 'b\n')
  await fixture.runner.run({ cwd: repo, kind: 'write', args: ['add', '--', 'b.txt'] })
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 300)
  const result = await fixture.runner.run({ cwd: repo, kind: 'write', args: ['commit', '-m', 'slow'], signal: controller.signal })
  assert.equal(result.cancelled, true)
  assert.equal((await fixture.runner.run({ cwd: repo, args: ['status'], signal: controller.signal })).cancelled, true, 'an already-aborted signal never starts git')
})

test('an abort that arrives while the hooks directory is being prepared never starts git', { skip }, async (t) => {
  const fixture = (await createGitFixture())!
  t.after(() => fixture.cleanup())
  let spawned = 0
  const runner = new GitRunner({
    gitPath: fixture.git.path, gitVersion: fixture.git.version, hooksDirectory: join(fixture.root, 'fresh-hooks'), baseEnvironment: fixture.env, trackProcess: null,
    spawn: (file, args, options) => { spawned++; return spawn(file, args, options) },
  })
  // First call: the hooks directory does not exist yet, so run() awaits mkdir.
  const first = new AbortController()
  const pending = runner.run({ cwd: fixture.root, args: ['--version'], signal: first.signal })
  first.abort()
  assert.equal((await pending).cancelled, true)
  // Second call: the hooks promise is cached, but awaiting it still yields before the spawn.
  const second = new AbortController()
  const cached = runner.run({ cwd: fixture.root, args: ['--version'], signal: second.signal })
  second.abort()
  const result = await cached
  assert.equal(result.cancelled, true)
  assert.equal(result.exitCode, null)
  assert.equal(spawned, 0, 'git was started for a call that was already cancelled')
})

test('a hooks directory that could not be made is tried again by the next command', { skip }, async (t) => {
  const fixture = (await createGitFixture())!
  t.after(() => fixture.cleanup())
  const hooks = join(fixture.root, 'blocked-hooks')
  // A file where the folder should go: mkdir fails until it is moved away.
  writeFileSync(hooks, 'not a folder')
  const runner = new GitRunner({ gitPath: fixture.git.path, gitVersion: fixture.git.version, hooksDirectory: hooks, baseEnvironment: fixture.env, trackProcess: null })
  await assert.rejects(runner.run({ cwd: fixture.root, args: ['--version'] }))
  rmSync(hooks)
  const result = await runner.run({ cwd: fixture.root, args: ['--version'] })
  assert.equal(result.exitCode, 0, 'the earlier failure was not kept')
  assert.ok(existsSync(hooks))
})

test('the process is tracked by the watchdog and released when it ends', { skip }, async (t) => {
  const fixture = (await createGitFixture())!
  t.after(() => fixture.cleanup())
  const events: string[] = []
  const runner = new GitRunner({
    gitPath: fixture.git.path, gitVersion: fixture.git.version, hooksDirectory: join(fixture.root, 'no-hooks'), baseEnvironment: fixture.env,
    trackProcess: (pid) => { events.push(`track:${pid > 0}`); return { release: () => { events.push('release') } } },
  })
  await runner.run({ cwd: fixture.root, args: ['--version'] })
  assert.deepEqual(events, ['track:true', 'release'])
})

test('a missing git executable surfaces as GitUnavailableError', async () => {
  const runner = new GitRunner({ gitPath: resolve('/', 'definitely', 'not', 'here', 'git.exe'), gitVersion: { major: 2, minor: 55 }, hooksDirectory: join(tmpdir(), 'git-runner-no-git'), trackProcess: null })
  await assert.rejects(runner.run({ cwd: tmpdir(), args: ['--version'] }), { name: 'GitUnavailableError' })
})

test('Git 2.54 suppression uses the selected repository and rejects uncertain worktree hooks', { skip }, async t => {
  const f = (await createGitFixture())!
  t.after(() => f.cleanup())
  const repo = f.repo('selected')
  const runner = new GitRunner({
    gitPath: f.git.path, gitVersion: { major: 2, minor: 54 }, baseEnvironment: f.env,
    hooksDirectory: join(f.root, 'quiet'), trackProcess: null,
  })
  f.plain(repo, 'config', 'hook.Mixed.Case.event', 'post-index-change')
  f.plain(repo, 'config', 'hook.Mixed.Case.command', 'echo ran > marker')
  writeFileSync(join(repo, 'a.txt'), 'changed\n')
  const run = (...args: string[]) => runner.run({
    cwd: f.root, args: ['-C', repo, '-c', 'submodule.recurse=false', ...args], kind: 'write', disableHooks: true,
  })
  assert.ok(gitSucceeded(await run('add', 'a.txt')))
  assert.equal(existsSync(join(repo, 'marker')), false)
  f.plain(repo, 'config', 'includeIf.onbranch:next.path', '../other.gitconfig')
  await assert.rejects(run('worktree', 'add', '-b', 'next', join(f.root, 'next')), /conditional includes/)
  f.plain(repo, 'config', 'hook.a=b.event', 'post-checkout')
  await assert.rejects(run('status'), /disable these configured hooks/)
})

test('disableHooks keeps a repository hook from running, and its absence lets it run', { skip }, async (t) => {
  const fixture = (await createGitFixture())!
  t.after(() => fixture.cleanup())
  const marker = join(fixture.root, 'hook.marker')
  const repo = fixture.repo('hooks', (directory) => {
    mkdirSync(join(directory, '.git', 'hooks'), { recursive: true })
    writeFileSync(join(directory, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\necho ran > "${shellPath(marker)}"\n`, { mode: 0o755 })
  })
  writeFileSync(join(repo, 'b.txt'), 'b\n')
  await fixture.runner.run({ cwd: repo, kind: 'write', disableHooks: true, args: ['add', '--', 'b.txt'] })
  const quiet = await fixture.runner.run({ cwd: repo, kind: 'write', disableHooks: true, args: ['commit', '-m', 'no hooks'] })
  assert.equal(quiet.exitCode, 0, quiet.stderr)
  assert.equal(existsSync(marker), false, 'with hooks disabled the pre-commit hook did not run')
  writeFileSync(join(repo, 'c.txt'), 'c\n')
  await fixture.runner.run({ cwd: repo, kind: 'write', disableHooks: true, args: ['add', '--', 'c.txt'] })
  const loud = await fixture.runner.run({ cwd: repo, kind: 'write', args: ['commit', '-m', 'with hooks'] })
  assert.equal(loud.exitCode, 0, loud.stderr)
  assert.equal(existsSync(marker), true, 'a write without the override runs the user\'s hooks')
})

test('onOutput delivers what a hook prints as it arrives, in whole characters', { skip }, async (t) => {
  const fixture = (await createGitFixture())!
  t.after(() => fixture.cleanup())
  const repo = fixture.repo('stream', (directory) => {
    mkdirSync(join(directory, '.git', 'hooks'), { recursive: true })
    writeFileSync(join(directory, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho "hello 名前 from the hook" >&2\nexit 0\n', { mode: 0o755 })
  })
  writeFileSync(join(repo, 'b.txt'), 'b\n')
  await fixture.runner.run({ cwd: repo, kind: 'write', disableHooks: true, args: ['add', '--', 'b.txt'] })
  const seen: string[] = []
  const result = await fixture.runner.run({ cwd: repo, kind: 'write', args: ['commit', '-m', 'streamed'], onOutput: (stream, text) => { seen.push(`${stream}:${text}`) } })
  assert.equal(result.exitCode, 0, result.stderr)
  const text = seen.join('')
  assert.match(text, /stderr:.*hello 名前 from the hook/s)
  assert.doesNotMatch(text, /�/, 'no character was split across chunks')
})

test('a listener that throws never breaks the command it watches', { skip }, async (t) => {
  const fixture = (await createGitFixture())!
  t.after(() => fixture.cleanup())
  const result = await fixture.runner.run({ cwd: fixture.root, args: ['--version'], onOutput: () => { throw new Error('listener bug') } })
  assert.equal(result.exitCode, 0)
  assert.match(result.stdout.toString(), /^git version/)
})

test('a working folder that is gone is named as such, not reported as a missing git', { skip }, async (t) => {
  const fixture = (await createGitFixture())!
  t.after(() => fixture.cleanup())
  const repo = fixture.repo('plain')
  const gone = join(repo, '..', 'removed-worktree')
  await assert.rejects(fixture.runner.run({ cwd: gone, args: statusArgs() }), (error: Error) => {
    assert.match(error.message, /removed-worktree no longer exists/)
    assert.doesNotMatch(error.message, /git was not found/)
    assert.equal(error instanceof GitUnavailableError, false, 'git itself is there')
    return true
  })
  // A path that is a file now (a stale worktree path) fails the spawn the same way.
  const file = join(repo, '..', 'worktree-that-is-a-file')
  writeFileSync(file, 'not a folder')
  await assert.rejects(fixture.runner.run({ cwd: file, args: statusArgs() }), (error: Error) => {
    assert.match(error.message, /worktree-that-is-a-file no longer exists/)
    assert.equal(error instanceof GitUnavailableError, false)
    return true
  })
})

test('a spawn that throws is read like one that reports its failure through the child', async () => {
  // Outside Windows Node throws ENOTDIR from spawn itself for a working path that is a file, before there is a child.
  const directory = join(tmpdir(), `git-runner-spawn-${createHash('sha256').update(String(process.hrtime.bigint())).digest('hex').slice(0, 12)}`)
  mkdirSync(directory, { recursive: true })
  const file = join(directory, 'worktree-that-is-a-file')
  writeFileSync(file, 'not a folder')
  const throwing = (code: string) => new GitRunner({
    gitPath: resolve('/', 'git.exe'), gitVersion: { major: 2, minor: 55 }, hooksDirectory: join(directory, 'hooks'), trackProcess: null,
    spawn: () => { throw Object.assign(new Error(`spawn ${code}`), { code }) },
  })
  await assert.rejects(throwing('ENOTDIR').run({ cwd: file, args: statusArgs() }), /worktree-that-is-a-file no longer exists/)
  await assert.rejects(throwing('ENOENT').run({ cwd: join(directory, 'gone'), args: statusArgs() }), /gone no longer exists/)
  // A folder that is there: a missing executable keeps its own error, and anything else is passed on as it came.
  await assert.rejects(throwing('ENOENT').run({ cwd: directory, args: statusArgs() }), (error: Error) => error instanceof GitUnavailableError && /git was not found/.test(error.message))
  await assert.rejects(throwing('ENOTDIR').run({ cwd: directory, args: statusArgs() }), (error: Error) => !(error instanceof GitUnavailableError) && error.message === 'spawn ENOTDIR')
  await assert.rejects(throwing('EACCES').run({ cwd: file, args: statusArgs() }), (error: Error) => error.message === 'spawn EACCES')
})
