import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { GitTrustStore, scanRepoConfig } from './git-trust.js'
import { createOtherCliWorktree, prepareSessionWorktree } from './session-worktree-launch.js'
import { createGitFixture } from './fixtures/git-fixture.js'
import type { GitRunOptions, GitRunResult } from './git-runner.js'

const name = 'desktop-large-checkout-abcdef'
/** A main checkout in this platform's spelling, as Git prints it (forward slashes), and where its worktrees go. */
const project = resolve('/project')
const printed = project.replace(/\\/g, '/')
const worktree = join(`${project}.worktrees`, name)
const success = (stdout = ''): GitRunResult => ({ exitCode: 0, stdout: Buffer.from(stdout), stderr: '',
  stdoutTruncated: false, timedOut: false, cancelled: false, durationMs: 0 })

test('worktree checkout gets ten minutes and preserves private browser environment and other launch flags', async () => {
  const calls: GitRunOptions[] = []
  const controller = new AbortController()
  const options = { cwd: join(project, 'subfolder'), env: { PRIVATE_BROWSER_ENDPOINT: 'private' }, cols: 100, rows: 30, signal: controller.signal }
  const args = ['--mouse=on', `--worktree=${name}`, '--name=Large checkout']
  const prepared = await prepareSessionWorktree(args, options, async request => {
    calls.push(request)
    return success(`worktree ${printed}\0HEAD abc\0\0`)
  })
  assert.equal(calls[1]!.timeoutMs, 600_000)
  assert.equal(calls[1]!.disableHooks, true)
  assert.equal(calls[1]!.signal, controller.signal)
  assert.deepEqual(calls[0]!.args, ['worktree', 'list', '--porcelain', '-z'], 'the host listing is unchanged')
  assert.deepEqual(calls[1]!.args, ['-c', 'submodule.recurse=false', 'worktree', 'add', '-b', name, worktree, 'HEAD'])
  assert.deepEqual(prepared.args, ['--mouse=on', '--name=Large checkout'])
  assert.equal(prepared.options.cwd, worktree)
  assert.equal(prepared.options.env, options.env)
  assert.equal(args[1], `--worktree=${name}`, 'the saved launch arguments are unchanged')
})

test('ordinary and resumed sessions do not create worktrees', async () => {
  const args = ['--resume=session']
  const options = { cwd: project, env: {}, cols: 80, rows: 24 }
  const prepared = await prepareSessionWorktree(args, options, async () => { throw new Error('Unexpected Git command') })
  assert.equal(prepared.args, args)
  assert.equal(prepared.options, options)
})

test('worktree checkout uses the configured timeout in minutes', async () => {
  const calls: GitRunOptions[] = []
  await prepareSessionWorktree([`--worktree=${name}`],
    { cwd: project, env: {}, cols: 80, rows: 24, worktreeTimeoutMinutes: 25 }, async request => {
      calls.push(request)
      return success(`worktree ${printed}\0\0`)
    })
  assert.equal(calls[1]!.timeoutMs, 25 * 60_000)
  assert.equal(calls[0]!.timeoutMs, undefined, 'repository discovery keeps its own timeout')
})

test('an investigation uses the read deadline on both sides of worktree creation, keeping the add limit separate', async () => {
  const calls: GitRunOptions[] = []
  const start = 'a'.repeat(40)
  const ruleCheckout = { gitReadTimeoutSeconds: 57, gitFetchTimeoutSeconds: 400 }
  const options = { cwd: project, env: {}, cols: 80, rows: 24, worktreeStart: start, worktreeTimeoutMinutes: 12, ruleCheckout }
  await prepareSessionWorktree(['--worktree=' + name], options, async request => {
    calls.push(request)
    return success(request.args[0] === 'worktree' ? 'worktree ' + printed + '\0\0' : start)
  })
  assert.deepEqual(calls.map(c => c.timeoutMs), [57_000, 720_000, 57_000])
  await assert.rejects(prepareSessionWorktree(['--worktree=' + name], options, async request =>
    request.args[0] === 'worktree' ? success('worktree ' + printed + '\0\0') :
      { ...success('b'.repeat(40)), durationMs: 789 }), /Git rev-parse found an invalid checkout after 789 ms \(limit 57 s\)/)
  await assert.rejects(prepareSessionWorktree(['--worktree=' + name], options, async request =>
    request.args[0] === 'worktree' ? success('worktree ' + printed + '\0\0') :
      { ...success(), exitCode: 128, stderr: '/private/folder SECRET' }), error =>
    error instanceof Error && /Git worktree add.*128.*720 s/.test(error.message) && !/private|SECRET/.test(error.message))
})

test('checkout failures and cancellation prevent a CLI launch', async () => {
  for (const cancelled of [false, true]) {
    let calls = 0
    await assert.rejects(prepareSessionWorktree([`--worktree=${name}`], { cwd: project, env: {}, cols: 80, rows: 24 },
      async () => ++calls === 1 ? success(`worktree ${printed}\0\0`) : { ...success(), exitCode: null, timedOut: !cancelled, cancelled }),
    cancelled ? /cancelled/ : /timed out/)
  }
})

test('other CLI checkouts require a supported repository and approval for the exact Git settings', async t => {
  const fixture = await createGitFixture()
  if (!fixture) return t.skip('Git unavailable')
  try {
    const trust = new GitTrustStore(join(fixture.root, 'trust.json'))
    const create = (cwd: string) => createOtherCliWorktree(name, { cwd, env: fixture.env }, trust)
    const separate = join(fixture.root, 'separate')
    const metadata = join(fixture.root, 'metadata')
    fixture.plain(fixture.root, 'init', '-q', '--separate-git-dir', metadata, separate)
    await assert.rejects(create(separate), /supported local Git repository/)
    assert.equal(existsSync(metadata + '.worktrees'), false)

    const repo = fixture.repo('project')
    const subfolder = join(repo, 'subfolder')
    mkdirSync(subfolder)
    fixture.plain(repo, 'config', 'filter.example.smudge', 'cat')
    await assert.rejects(create(subfolder), /Git panel/)
    const root = realpathSync.native(repo)
    await trust.trust(root, (await scanRepoConfig(fixture.runner, root)).hash)
    fixture.plain(repo, 'config', 'filter.example.clean', 'cat')
    await assert.rejects(create(subfolder), /Git panel/)
    assert.equal(fixture.plain(repo, 'branch', '--list', 'desktop-*'), '')
    await trust.trust(root, (await scanRepoConfig(fixture.runner, root)).hash)
    assert.equal(await create(subfolder), join(root + '.worktrees', name))
  } finally { fixture.cleanup() }
})

test('creates a real linked worktree from the selected HEAD, including when launched in another worktree', async t => {
  const fixture = await createGitFixture()
  if (!fixture) return t.skip('Git unavailable')
  try {
    const repo = fixture.repo('project with spaces')
    const linked = join(fixture.root, 'existing worktree')
    fixture.plain(repo, 'worktree', 'add', '-q', '-b', 'existing', linked)
    fixture.plain(linked, 'commit', '--allow-empty', '-q', '-m', 'linked HEAD')
    const expectedHead = fixture.plain(linked, 'rev-parse', 'HEAD').trim()
    const prepared = await prepareSessionWorktree([`--worktree=${name}`],
      { cwd: linked, env: fixture.env, cols: 80, rows: 24 }, request => fixture.runner.run(request))
    // Git prints the main checkout's real path (a long name on Windows, /private/var on macOS).
    assert.equal(prepared.options.cwd, join(`${realpathSync.native(repo)}.worktrees`, name))
    assert.equal(fixture.plain(prepared.options.cwd, 'rev-parse', 'HEAD').trim(), expectedHead)
    assert.equal(await readFile(join(prepared.options.cwd, 'a.txt'), 'utf8'), 'one\n')
    assert.equal(fixture.plain(prepared.options.cwd, 'branch', '--show-current').trim(), name)
    assert.deepEqual(prepared.args, [])
  } finally { fixture.cleanup() }
})

test('a rule\'s worktree starts from the commit it names, not the project\'s HEAD', async t => {
  const fixture = await createGitFixture()
  if (!fixture) return t.skip('Git unavailable')
  try {
    const repo = fixture.repo('project')
    const start = fixture.plain(repo, 'rev-parse', 'HEAD').trim()
    fixture.plain(repo, 'commit', '--allow-empty', '-q', '-m', 'local work')
    const options = { cwd: repo, env: fixture.env, cols: 80, rows: 24, worktreeStart: start }
    // Through the given Git and through the runner a real launch makes.
    for (const [launch, run] of [[name, (request: GitRunOptions) => fixture.runner.run(request)], ['desktop-second-abcdef', undefined]] as const) {
      const prepared = await prepareSessionWorktree([`--worktree=${launch}`], options, run)
      assert.equal(fixture.plain(prepared.options.cwd, 'rev-parse', 'HEAD').trim(), start)
      assert.equal(fixture.plain(prepared.options.cwd, 'branch', '--show-current').trim(), launch)
    }
    await assert.rejects(prepareSessionWorktree(['--worktree=desktop-third-abcdef'], { ...options, worktreeStart: 'main' }), /Invalid session worktree commit/)
  } finally { fixture.cleanup() }
})

test('the default runner never uses a hooks folder someone else could have made in the temp folder', async t => {
  const fixture = await createGitFixture()
  if (!fixture) return t.skip('Git unavailable')
  // A temp folder this test owns, so nothing it plants reaches another run or a live app.
  const temp = mkdtempSync(join(fixture.root, 'temp-'))
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP }
  process.env.TMPDIR = temp; process.env.TEMP = temp; process.env.TMP = temp
  try {
    assert.equal(realpathSync.native(tmpdir()), realpathSync.native(temp))
    // What another local user could leave behind under the old fixed name.
    const planted = join(temp, 'copilot-desktop-no-hooks')
    mkdirSync(planted)
    const marker = join(fixture.root, 'hook-ran').replace(/\\/g, '/')
    writeFileSync(join(planted, 'post-checkout'), `#!/bin/sh\necho ran > "${marker}"\n`, { mode: 0o755 })
    const repo = fixture.repo('project')
    const prepared = await prepareSessionWorktree([`--worktree=${name}`], { cwd: repo, env: fixture.env, cols: 80, rows: 24 })
    assert.equal(fixture.plain(prepared.options.cwd, 'branch', '--show-current').trim(), name)
    assert.equal(existsSync(marker), false, 'a hook planted under the old fixed name ran')
    assert.deepEqual(readdirSync(temp).filter(entry => entry.startsWith('copilot-desktop-no-hooks-')), [], 'the private hooks folder was removed')
    // A Git failure still removes it, and the Git error is the one reported.
    await assert.rejects(prepareSessionWorktree([`--worktree=${name}`], { cwd: repo, env: fixture.env, cols: 80, rows: 24 }), /Could not create session worktree/)
    assert.deepEqual(readdirSync(temp).filter(entry => entry.startsWith('copilot-desktop-no-hooks-')), [])
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    fixture.cleanup()
  }
})
