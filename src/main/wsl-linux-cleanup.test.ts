import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, type PathLike, type StatOptions,
} from 'node:fs'
import promises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createGitFixture, type GitFixture } from './fixtures/git-fixture.js'
import {
  createPreparedWorktree, inspectAttempt, prepareLinuxWorktree, previewLinuxCleanup, removeLinuxWorktree,
} from './wsl-linux-cleanup.js'
import type { WorktreePreview } from './wsl-worktree-record.js'

const trust = { isTrusted: async () => true, areIncludesApproved: async () => true }
const name = 'desktop-test-abcdef'
const noSignal = new AbortController().signal

function linuxTest(title: string, run: (fixture: GitFixture, root: string, t: TestContext) => Promise<void>) {
  test('WSL cleanup with real Git: ' + title, { skip: process.platform !== 'linux', timeout: 90_000 }, async t => {
    const fixture = await createGitFixture()
    if (!fixture) return t.skip('Git unavailable')
    try { await run(fixture, realpathSync.native(fixture.repo('Project with spaces')), t) }
    finally { fixture.cleanup() }
  })
}

async function create({ runner }: GitFixture, root: string, branch = name) {
  const git = { runner, supported: true }
  const plan = await prepareLinuxWorktree(root, { name: branch }, git, trust)
  const made = await createPreparedWorktree(root, { plan, name: branch, timeoutMinutes: 1 }, git, trust)
  assert.ok(made.proof)
  assert.equal(made.path, plan.path)
  const attempt = { plan, proof: made.proof }
  return {
    attempt, path: made.path,
    preview: () => previewLinuxCleanup(root, attempt, runner, trust),
    remove: (expected: WorktreePreview, drop = true, reserved = async () => true, signal = noSignal) =>
      removeLinuxWorktree(root, attempt, expected, drop, runner, trust, signal, reserved),
  }
}

linuxTest('manual removal preserves branches, close removes only the original unchanged branch', async (fixture, root) => {
  const { plain, runner } = fixture
  const manual = await create(fixture, root)
  const auto = await create(fixture, root, 'desktop-auto-012345')
  plain(root, 'branch', 'other')
  assert.deepEqual(await inspectAttempt(root, manual.attempt, runner, trust), {
    directory: true, registration: true, linked: true, branch: true, owned: true, locked: false,
  })
  assert.deepEqual(await manual.remove(await manual.preview(), false), { branchDeleted: false })
  assert.equal(existsSync(manual.path), false)
  assert.deepEqual(await auto.remove(await auto.preview()), { branchDeleted: true })
  assert.equal(existsSync(auto.path), false)
  assert.deepEqual(plain(root, 'branch', '--format=%(refname:short)').trim().split('\n').sort(), [name, 'main', 'other'])
})

linuxTest('checks tracked, staged, untracked and ignored files and unreliable index flags even after approval', async (fixture, root) => {
  const { plain } = fixture
  const { path, preview, remove } = await create(fixture, root)
  const original = await preview()
  writeFileSync(join(path, 'a.txt'), 'edited')
  await assert.rejects(remove(original), /changes/)
  plain(path, 'add', 'a.txt')
  await assert.rejects(preview(), /changes/)
  plain(path, 'restore', '--source=HEAD', '--staged', '--worktree', 'a.txt')
  plain(path, 'update-index', '--assume-unchanged', 'a.txt')
  await assert.rejects(preview(), /index flags/)
  plain(path, 'update-index', '--no-assume-unchanged', 'a.txt')
  plain(path, 'update-index', '--skip-worktree', 'a.txt')
  await assert.rejects(preview(), /index flags/)
  plain(path, 'update-index', '--no-skip-worktree', 'a.txt')
  const secret = join(path, '.env')
  writeFileSync(secret, 'private')
  await assert.rejects(preview(), /untracked/)
  writeFileSync(join(root, '.git/info/exclude'), '.env\n')
  await assert.rejects(remove(original, false), /ignored/)
  rmSync(secret)
  await assert.rejects(remove(original, true, async () => { writeFileSync(secret, 'late'); return true }), /ignored/)
  assert.equal(readFileSync(secret, 'utf8'), 'late')
})

linuxTest('unique and detached commits, tip changes, locks and uncertain host checks keep the checkout', async (fixture, root) => {
  const { plain } = fixture
  const { path, preview, remove } = await create(fixture, root)
  const original = await preview()
  await assert.rejects(remove(original, true, async () => false), /changed/)
  await assert.rejects(remove(original, true, async () => true, AbortSignal.abort()), /abort/i)
  plain(root, 'worktree', 'lock', path)
  await assert.rejects(preview(), /lock/)
  plain(root, 'worktree', 'unlock', path)
  const lock = join(root, '.git/worktrees', name, 'index.lock')
  writeFileSync(lock, '')
  await assert.rejects(preview(), /lock/)
  rmSync(lock)
  plain(path, 'checkout', '--detach')
  await assert.rejects(preview(), /changed/)
  plain(path, 'checkout', name)
  plain(path, 'commit', '--allow-empty', '-m', 'only here')
  plain(path, 'tag', 'tag-only')
  await assert.rejects(preview(), /no other/)
  plain(root, 'branch', 'backup', name)
  await assert.rejects(remove(original), /changed/)
  assert.deepEqual(await remove(await preview()), { branchDeleted: false })
  assert.equal(plain(root, 'rev-parse', name), plain(root, 'rev-parse', 'backup'))
})

linuxTest('collisions, partial attempts, branch-only remnants and lost replies never grant ownership', async (fixture, root) => {
  const { runner, plain } = fixture
  const git = { runner, supported: true }
  const prepare = () => prepareLinuxWorktree(root, { name }, git, trust)
  const plan = await prepare()
  const inspect = () => inspectAttempt(root, { plan }, runner, trust)
  mkdirSync(plan.path, { recursive: true })
  await assert.rejects(prepare(), /already exists/)
  await assert.rejects(createPreparedWorktree(root, { plan, name, timeoutMinutes: 1 }, git, trust), /already exists/)
  const admin = join(root, '.git/worktrees', name)
  mkdirSync(admin, { recursive: true })
  writeFileSync(join(admin, 'locked'), 'initializing')
  assert.deepEqual(await inspect(), { directory: true, registration: true, linked: false, branch: false, owned: false, locked: true })
  rmSync(admin, { recursive: true })
  rmSync(plan.path, { recursive: true })
  plain(root, 'branch', name)
  assert.deepEqual(await inspect(), { directory: false, registration: false, linked: false, branch: true, owned: false, locked: false })
  await assert.rejects(prepare(), /already exists/)
  plain(root, 'worktree', 'add', plan.path, name)
  assert.deepEqual(await inspect(), { directory: true, registration: true, linked: true, branch: true, owned: false, locked: false })
  await assert.rejects(previewLinuxCleanup(root, { plan }, runner, trust))
  assert.ok(existsSync(plan.path))
})

// Observe the actual file before releasing it. No assumption about how long Git takes to reach the lock.
function packedLock(t: TestContext, root: string, runner: GitFixture['runner']) {
  const path = join(root, '.git', 'packed-refs.lock')
  const state = {
    path, checks: 0, adds: 0, reads: 0, onRead: () => {}, onCheck: () => {},
    hold: () => writeFileSync(path, 'fixture', { flag: 'wx' }),
    release: () => {
      assert.equal(readFileSync(path, 'utf8'), 'fixture')
      rmSync(path)
    },
  }
  const { lstat } = promises
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  t.mock.method(promises, 'lstat', async (file: PathLike, options?: StatOptions) => {
    const info = await lstat(file, options)
    if (file === path) {
      state.reads++
      state.onRead()
    }
    return info
  })
  syncBuiltinESMExports()
  const git = { supported: true, runner: { run: async (options: Parameters<typeof runner.run>[0]) => {
    if (options.args.includes('add')) state.adds++
    const result = await runner.run(options)
    if (options.args.includes('show-ref')) {
      state.checks++
      state.onCheck()
    }
    return result
  } } }
  return { state, git, prepare: (signal?: AbortSignal) => prepareLinuxWorktree(root, { name }, git, trust, signal) }
}

linuxTest('a shared lock restarts both preflights but never delays cleanup checks', async ({ runner }, root, t) => {
  const { state, git, prepare } = packedLock(t, root, runner)
  state.onCheck = () => { if (state.checks % 2) state.hold() }
  state.onRead = state.release
  const plan = await prepare()
  assert.equal(state.checks, 2)
  const made = await createPreparedWorktree(root, { plan, name, timeoutMinutes: 1 }, git, trust)
  assert.equal(state.checks, 4)
  assert.equal(state.adds, 1)
  assert.ok(made.proof)
  const attempt = { plan, proof: made.proof }
  state.onRead = () => {}
  state.hold()
  assert.equal((await inspectAttempt(root, attempt, runner, trust)).locked, true)
  await assert.rejects(previewLinuxCleanup(root, attempt, runner, trust), /lock/)
  assert.equal(state.reads, 4)
})

linuxTest('persistent and recurring shared locks have one bounded wait per preparation', async ({ runner, plain }, root, t) => {
  const { state, prepare } = packedLock(t, root, runner)
  state.hold()
  await assert.rejects(prepare(), /packed references are locked/)
  assert.ok(state.reads > 1)
  state.release()
  state.onCheck = state.hold
  state.onRead = () => {
    assert.ok(state.checks < 80, 'repeated lock renewal must not reset the deadline')
    state.release()
  }
  await assert.rejects(prepare(), /packed references are locked/)
  assert.ok(state.checks > 2)
  assert.equal(state.adds, 0)
  assert.equal(existsSync(root + '.worktrees'), false)
  assert.equal(plain(root, 'branch', '--list', name), '')
})

linuxTest('a changed HEAD or a new branch while waiting blocks creation', async ({ runner, plain }, root, t) => {
  const { state, git, prepare } = packedLock(t, root, runner)
  const plan = await prepare()
  state.hold()
  state.onRead = () => { state.release(); plain(root, 'commit', '--allow-empty', '-m', 'moved') }
  await assert.rejects(createPreparedWorktree(root, { plan, name, timeoutMinutes: 1 }, git, trust), /repository changed/)
  assert.equal(plain(root, 'branch', '--list', name), '')
  state.hold()
  state.onRead = () => { state.release(); plain(root, 'branch', name) }
  await assert.rejects(prepare(), /already exists/)
  assert.equal(state.adds, 0)
  assert.equal(existsSync(plan.path), false)
})

linuxTest('cancelling either shared lock wait keeps the original reason and leaves the lock alone', async ({ runner }, root, t) => {
  const { state, git, prepare } = packedLock(t, root, runner)
  const plan = await prepare()
  state.hold()
  for (const create of [false, true]) {
    const controller = new AbortController()
    const reason = new Error('cancelled checkout')
    state.onRead = () => { setImmediate(() => controller.abort(reason)) }
    await assert.rejects(create
      ? createPreparedWorktree(root, { plan, name, timeoutMinutes: 1 }, git, trust, controller.signal)
      : prepare(controller.signal), error => error === reason)
  }
  state.release()
  assert.equal(state.adds, 0)
  assert.equal(existsSync(plan.path), false)
})

linuxTest('directories, symlinks and checkout locks never start a shared wait', async ({ runner }, root, t) => {
  const { state, prepare } = packedLock(t, root, runner)
  mkdirSync(state.path)
  await assert.rejects(prepare(), /packed references are locked/)
  rmSync(state.path, { recursive: true })
  symlinkSync(join(root, '.git/HEAD'), state.path)
  await assert.rejects(prepare(), /packed references are locked/)
  rmSync(state.path)
  state.hold()
  writeFileSync(join(root, '.git/refs/heads', name + '.lock'), '')
  await assert.rejects(prepare(), /already exists/)
  assert.equal(state.reads, 2)
  state.release()
})

linuxTest('a timeout after Git starts leaves identifiable files, lock and branch without granting cleanup', async (fixture, root) => {
  const { runner, plain } = fixture
  const plan = await prepareLinuxWorktree(root, { name }, { runner, supported: true }, trust)
  const interrupted = { supported: true, runner: { run: async (options: Parameters<typeof runner.run>[0]) => {
    if (!options.args.includes('add')) return runner.run(options)
    plain(root, 'branch', name)
    const admin = join(root, '.git/worktrees', name)
    mkdirSync(admin, { recursive: true })
    writeFileSync(join(admin, 'locked'), 'initializing')
    writeFileSync(join(plan.path, 'partial'), 'save me')
    return { exitCode: null, stdout: Buffer.alloc(0), stderr: '', stdoutTruncated: false, timedOut: true, cancelled: false, durationMs: 60_000 }
  } } }
  await assert.rejects(createPreparedWorktree(root, { plan, name, timeoutMinutes: 1 }, interrupted, trust), /timed out.*Branches/)
  assert.deepEqual(await inspectAttempt(root, { plan }, runner, trust), {
    directory: true, registration: true, branch: true, locked: true, linked: false, owned: false,
  })
  await assert.rejects(previewLinuxCleanup(root, { plan }, runner, trust))
  assert.equal(readFileSync(join(plan.path, 'partial'), 'utf8'), 'save me')
})

linuxTest('a replacement with the same path, branch and commit cannot be removed', async (fixture, root) => {
  const { plain, runner } = fixture
  const { attempt, path, preview, remove } = await create(fixture, root)
  const expected = await preview()
  const displaced = path + '-moved'
  renameSync(path, displaced)
  mkdirSync(path)
  writeFileSync(join(path, '.git'), readFileSync(join(displaced, '.git')))
  await assert.rejects(remove(expected), /changed/)
  assert.equal((await inspectAttempt(root, attempt, runner, trust)).owned, false)
  rmSync(path, { recursive: true })
  renameSync(displaced, path)
  plain(root, 'worktree', 'remove', path)
  plain(root, 'worktree', 'add', path, name)
  await assert.rejects(remove(expected), /changed/)
  assert.ok(existsSync(path))
})

linuxTest('a linked workspace and redirected worktree parent are verified physically, including trust and open shells', async (fixture, main) => {
  const { plain, runner } = fixture
  const root = join(fixture.root, 'linked')
  plain(main, 'worktree', 'add', '-b', 'linked', root)
  const parent = join(fixture.root, 'store')
  mkdirSync(parent)
  symlinkSync(parent, main + '.worktrees', 'dir')
  const { attempt, path, preview, remove } = await create(fixture, root)
  assert.equal(path, join(parent, name))
  const child = spawn('/bin/sleep', ['60'], { cwd: path })
  try {
    await once(child, 'spawn')
    await assert.rejects(preview(), /process/)
  } finally {
    const exited = once(child, 'exit')
    child.kill()
    await exited
  }
  plain(main, 'config', 'filter.demo.smudge', 'cat')
  await assert.rejects(previewLinuxCleanup(root, attempt, runner, { ...trust, isTrusted: async () => false }), /Git settings/)
  const approved = await preview()
  plain(main, 'config', 'filter.demo.clean', 'cat')
  await assert.rejects(remove(approved), /changed/)
  rmSync(main + '.worktrees')
  mkdirSync(main + '.worktrees')
  await assert.rejects(preview(), /changed/)
  assert.ok(existsSync(path))
})
