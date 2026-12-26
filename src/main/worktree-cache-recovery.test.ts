import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, watch, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createGitFixture, folderLink, ownCacheFixture, supportsNulWorktreeList } from './fixtures/git-fixture.js'
import { CACHE_RECOVERY_NAME } from './git-discovery.js'
import { emptyResult } from './git-process.js'
import { GitService } from './git-service.js'
import { GitTrustStore } from './git-trust.js'
import type { GitConfirmRequest } from './git-types.js'

const windows = { skip: process.platform !== 'win32' || process.arch !== 'x64' }
const tag = 'Signature: 8a477f597d28d172789f06886806bc55\n'
const profile = 'test-workspace'

async function fixture(t: test.TestContext, requireNul = true) {
  const f = await createGitFixture()
  if (!f) { t.skip('Git unavailable'); return }
  let dispose: (() => Promise<void>) | undefined
  t.after(async () => { try { await dispose?.() } finally { f.cleanup() } })
  const main = f.repo('repo')
  if (requireNul && !supportsNulWorktreeList(f.plain, main)) { t.skip('Git does not support worktree list -z'); return }
  const root = join(realpathSync.native(f.root), 'work')
  const put = (name: string, text: string) => writeFileSync(join(root, name), text)
  const dir = (name: string) => mkdirSync(join(root, name), { recursive: true })
  const git = (...args: string[]) => f.plain(root, ...args).trim()
  f.plain(main, 'worktree', 'add', '-qb', 'wip', root)
  put('.gitignore', 'node_modules/\ncache/\nother/\n.env\nlocal/\nbuild/\nnested/\n')
  put('package.json', '{}')
  git('add', '.gitignore', 'package.json')
  git('commit', '-qm', 'unmerged')
  put('a.txt', 'dirty tracked data')
  put('notes', 'untracked notes')
  put('.env', 'secret')
  dir('src')
  dir('local')
  put('local/data', 'private')
  dir('build')
  put('build/output', 'keep')
  dir('nested')
  f.plain(join(root, 'nested'), 'init', '-q')
  dir('node_modules')
  put('node_modules/.package-lock.json', '{}')
  dir('cache/deep')
  put('cache/CACHEDIR.TAG', tag)
  put('cache/deep/data', 'abc')
  linkSync(join(root, 'cache/deep/data'), join(root, 'cache/duplicate'))
  dir('other')
  put('other/CACHEDIR.TAG', tag)
  ownCacheFixture(root)
  const expected = { branch: 'wip', headOid: git('rev-parse', 'HEAD') }
  const snapshot = () => [
    git('rev-parse', 'HEAD'), git('symbolic-ref', 'HEAD'), readFileSync(git('rev-parse', '--git-path', 'index')),
    ...['.git', '.gitignore', 'package.json', 'a.txt', 'notes', '.env', 'local/data', 'build/output', 'nested/.git/HEAD',
      'nested/.git/config', 'other/CACHEDIR.TAG'].map(name => readFileSync(join(root, name))),
  ]
  const prompts: GitConfirmRequest[] = []
  const state = {
    now: Date.now(), sessions: [] as Array<string | null>, confirm: async () => true,
    onLock: async (): Promise<void> => {}, locked: false,
  }
  const service = new GitService({
    getRuntime: async () => ({ runner: f.runner, executable: f.git }),
    trustStore: new GitTrustStore(join(f.root, 'trust.json')),
    resolveProject: () => main, onChanged() {}, fallbackMs: 120_000,
    liveSessionFolders: () => state.sessions, storageTerminalFolders: () => [],
    now: () => new Date(state.now),
    confirm: async (_, request) => { assert.equal(state.locked, false); prompts.push(request); return state.confirm() },
    withStorageWorktree: async (path, run) => {
      assert.equal(path, root)
      state.locked = true
      try { await state.onLock(); return await run() } finally { state.locked = false }
    },
  })
  dispose = () => service.dispose()
  const repo = (await service.subscribe(1, profile)).repos[0]!
  const inspect = () => service.inspectWorktreeStorage(1, profile, repo.id, 'request', root, expected)
  const select = async (...names: string[]) => {
    const report = await inspect()
    return names.map(name => {
      const id = report.candidates.find(item => item.path === name)?.selectionId
      assert.ok(id, JSON.stringify(report))
      return id
    })
  }
  const move = (ids: string[], sender = 1) => service.recoverWorktreeCaches(sender, profile, repo.id, 'request', ids)
  const recovered = () => readdirSync(f.root).filter(name => CACHE_RECOVERY_NAME.test(name))
  return { f, main, root, put, dir, git, snapshot, state, prompts, service, inspect, select, move, recovered }
}

test('an older Git without worktree list -z keeps inspection available but cannot authorize moves', async t => {
  const h = await fixture(t, false)
  if (!h) return
  const run = h.f.runner.run.bind(h.f.runner)
  h.f.runner.run = async options => options.args.join(' ') === 'worktree list --porcelain -z'
    ? emptyResult({ exitCode: 129, stderr: 'unknown switch z' }) : run(options)
  const report = await h.inspect()
  assert.match(report.readOnlyReason!, /Git 2\.36/)
  assert.equal(report.candidates.find(item => item.path === 'cache')?.bytes, tag.length + 3)
  assert.ok(report.candidates.every(item => !item.selectionId))
  await assert.rejects(h.move(['forged']), /Inspect storage again/)
  assert.equal(h.prompts.length, 0)
})

test('a cache move preserves an unmerged checkout, edits, secrets, Git metadata and unselected folders', async t => {
  const h = await fixture(t)
  if (!h) return
  const before = h.snapshot()
  const report = await h.inspect()
  assert.deepEqual(h.snapshot(), before)
  assert.deepEqual(h.recovered(), [])
  if (windows.skip) {
    assert.match(report.readOnlyReason!, /read-only/)
    assert.ok(report.candidates.every(item => !item.selectionId))
    await assert.rejects(h.move(['forged']), /Inspect storage again/)
    return
  }
  const watcher = watch(h.root, { recursive: true }, () => {})
  const result = await h.select('cache', 'node_modules').then(ids => h.move(ids)).finally(() => watcher.close())
  assert.equal(result.ok, true, result.message)
  assert.equal(h.prompts.length, 1)
  assert.equal(h.prompts[0]!.danger, true)
  assert.match(h.prompts[0]!.detail, /cache\/.*\s+node_modules\//)
  assert.doesNotMatch(h.prompts[0]!.detail, /other\//)
  const recovery = result.cacheRecovery!
  assert.deepEqual(recovery.moved, ['cache', 'node_modules'])
  assert.deepEqual(recovery.remaining, [])
  assert.equal(recovery.bytes, tag.length + 3 + 2)
  assert.equal(readFileSync(join(recovery.folder, 'cache/duplicate'), 'utf8'), 'abc')
  assert.equal(readFileSync(join(recovery.folder, 'node_modules/.package-lock.json'), 'utf8'), '{}')
  assert.equal(existsSync(join(h.root, 'cache')), false)
  assert.equal(existsSync(join(h.root, 'node_modules')), false)
  assert.deepEqual(h.snapshot(), before)
  assert.deepEqual((await h.inspect()).recoveryFolders, [recovery.folder])
  const records = readFileSync(join(recovery.folder, 'restore.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(records[0].root, h.root)
  assert.deepEqual(records.slice(1), [{ moved: 'cache' }, { moved: 'node_modules' }])
})

test('cache selection is bound to the sender, expiring and consumed even on refusal or cancellation', windows, async t => {
  const h = await fixture(t)
  if (!h) return
  const ids = await h.select('cache')
  await assert.rejects(h.move(ids, 2), /Inspect storage again/)
  await assert.rejects(h.move([...ids, 'forged']), /Inspect storage again/)
  await assert.rejects(h.move(ids), /Inspect storage again/)
  const stale = await h.select('cache')
  h.state.now += 301_000
  await assert.rejects(h.move(stale), /Inspect storage again/)
  const previous = await h.select('cache')
  await h.inspect()
  await assert.rejects(h.move(previous), /Inspect storage again/)
  assert.equal(h.prompts.length, 0)
  h.state.confirm = async () => false
  assert.equal((await h.move(await h.select('cache'))).reason, 'cancelled')
  assert.equal(h.prompts.length, 1)
  assert.ok(existsSync(join(h.root, 'cache/deep/data')))
  assert.deepEqual(h.recovered(), [])
})

test('a changed descendant of the second selection, Git changes and a new session prevent both moves', windows, async t => {
  const h = await fixture(t)
  if (!h) return
  const noMove = async (during: () => void) => {
    const ids = await h.select('node_modules', 'cache')
    h.state.confirm = async () => { during(); return true }
    const error = await h.move(ids).then(result => result.ok ? '' : result.message, (e: Error) => e.message)
    assert.match(error, /changed|Inspect storage|session|linked worktree/i)
    assert.ok(existsSync(join(h.root, 'node_modules')))
    assert.deepEqual(h.recovered(), [])
  }
  await noMove(() => h.put('cache/deep/data', 'xyz'))
  h.put('cache/deep/unique', 'same')
  await noMove(() => {
    renameSync(join(h.root, 'cache/deep/unique'), join(h.root, 'saved'))
    h.put('cache/deep/unique', 'same')
  })
  await noMove(() => { h.state.sessions = [join(h.root, 'src')] })
  h.state.sessions = []
  await noMove(() => h.put('cache/CACHEDIR.TAG', 'invalid'))
  h.put('cache/CACHEDIR.TAG', tag)
  await noMove(() => { h.git('worktree', 'lock', h.root) })
  h.git('worktree', 'unlock', h.root)
  await noMove(() => { h.git('add', '-f', 'cache/deep/data') })
})

test('links, even zero-byte outside hard links, and process cwd outside the cache prevent unsafe moves', windows, async t => {
  const h = await fixture(t)
  if (!h) return
  h.put('empty', '')
  linkSync(join(h.root, 'empty'), join(h.root, 'node_modules/shared'))
  folderLink(join(h.root, 'other/link'), h.main)
  const report = await h.inspect()
  for (const name of ['node_modules', 'other']) {
    const item = report.candidates.find(item => item.path === name)!
    assert.ok(item.readOnlyReason)
    assert.equal(item.selectionId, undefined)
  }
  for (const cwd of [h.root, join(h.root, 'src')]) {
    const ids = await h.select('cache')
    const shell = spawn(process.execPath, ['-e', 'console.log("ready");setInterval(()=>{},1000)'], { cwd, windowsHide: true })
    try {
      await once(shell.stdout, 'data')
      const message = await h.move(ids).then(result => result.ok ? '' : result.message, (error: Error) => error.message)
      assert.match(message, /busy/)
      assert.deepEqual(h.recovered(), [])
    } finally { shell.kill(); await once(shell, 'exit') }
  }
})

test('worktree removal invalidates an unanswered prompt without waiting on the session guard', windows, async t => {
  const h = await fixture(t)
  if (!h) return
  h.state.confirm = () => h.service.withWorktreeRemoval(h.root, async () => {
    assert.equal(h.state.locked, false)
    await assert.rejects(h.inspect(), /unavailable/)
    return true
  })
  assert.equal((await h.move(await h.select('cache'))).reason, 'cancelled')
  h.state.confirm = async () => { h.service.unsubscribeAll(1); return true }
  assert.equal((await h.move(await h.select('cache'))).reason, 'cancelled')
  assert.ok(existsSync(join(h.root, 'cache/deep/data')))
  assert.deepEqual(h.recovered(), [])
})

test('after confirmation, inspection is excluded and removal and shutdown drain the session guard', windows, async t => {
  const h = await fixture(t)
  if (!h) return
  let entered!: () => void, release!: () => void
  const locked = new Promise<void>(resolve => { entered = resolve })
  const resume = new Promise<void>(resolve => { release = resolve })
  h.state.onLock = () => { entered(); return resume }
  const move = h.move(await h.select('cache'))
  await Promise.race([locked, move.then(result => assert.fail(result.message))])
  const order: string[] = []
  try {
    assert.equal(h.service.hasPendingWrites(profile), true)
    await assert.rejects(h.inspect(), /unavailable/)
    const remove = h.service.withWorktreeRemoval(h.root, async () => { order.push('remove'); assert.equal(h.state.locked, false) })
    const stop = h.service.dispose().then(() => { order.push('stop'); assert.equal(h.state.locked, false) })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(order, [])
    release()
    await Promise.all([remove, stop])
    assert.equal((await move).reason, 'cancelled')
    assert.deepEqual(h.recovered(), [])
    assert.ok(existsSync(join(h.root, 'cache/deep/data')))
  } finally { release() }
})
