import assert from 'node:assert/strict'
import { copyFileSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ownCacheFixture } from './fixtures/git-fixture.js'
import { checkRecoverySite, describeRecovery, recoverCaches, recoveryFolder, type CacheBatch } from './worktree-cache-recovery.js'
import type { WorktreeStorageReport } from './git-types.js'

const windows = { skip: process.platform !== 'win32' || process.arch !== 'x64' }

function fixture(t: test.TestContext): CacheBatch {
  const parent = mkdtempSync(join(realpathSync.native(tmpdir()), 'ntfs-recovery-'))
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const root = join(parent, 'work')
  const gitDir = join(parent, 'repo', '.git', 'worktrees', 'work')
  mkdirSync(gitDir, { recursive: true })
  const items = ['one', 'two', 'three'].map(path => {
    mkdirSync(join(root, path), { recursive: true })
    writeFileSync(join(root, path, 'data'), path)
    return { path, bytes: path.length, root: '', evidence: '', tree: '' }
  })
  ownCacheFixture(root)
  return { items, site: { root, gitDir, checkout: 'work', branch: 'wip' }, folder: recoveryFolder(root) }
}

test('Windows cache recovery requires a protected destination, same fixed volume and a fresh leaf', windows, async t => {
  const { site, folder } = fixture(t)
  const win = await import('./windows-cache-recovery.js')
  assert.throws(() => win.pinFolder(site.root, 'destination'), /owner/)
  win.createPrivateFolder(folder)
  const target = win.pinFolder(folder, 'destination')
  const cache = win.pinFolder(join(site.root, 'one'), 'source')
  try {
    win.verifyVolume(folder, target)
    assert.throws(() => win.verifyVolume('\\\\server\\share', target), /local fixed NTFS/)
    assert.throws(() => win.moveFolder(cache, { ...target, device: target.device + 1n }, 'one'))
    const journal = join(folder, 'restore.jsonl')
    win.createPrivateJournal(journal).close()
    writeFileSync(journal, 'existing record')
    win.checkCacheFile(journal, lstatSync(journal, { bigint: true }).ino)
    assert.throws(() => win.createPrivateJournal(journal), /private recovery journal/)
    assert.equal(readFileSync(journal, 'utf8'), 'existing record')
    assert.throws(() => win.moveFolder(cache, target, '..\\other'))
    mkdirSync(join(folder, 'one'))
    writeFileSync(join(folder, 'one/keep'), 'keep')
    assert.throws(() => win.moveFolder(cache, target, 'one'), /could not move/)
    assert.equal(readFileSync(join(folder, 'one/keep'), 'utf8'), 'keep')
    assert.equal(readFileSync(join(site.root, 'one/data'), 'utf8'), 'one')
  } finally { target.close(); cache.close() }
})

test('cache recovery refuses placement inside another checkout and ignores misleading recovery siblings', windows, async t => {
  const batch = fixture(t)
  const { folder, site } = batch
  const win = await import('./windows-cache-recovery.js')
  win.createPrivateFolder(folder)
  const journal = join(folder, 'restore.jsonl')
  win.createPrivateJournal(journal).close()
  const header = { version: 1, root: site.root, checkout: site.checkout }
  writeFileSync(journal, JSON.stringify(header))
  const report: WorktreeStorageReport = { candidates: [], excluded: [], incomplete: false }
  await describeRecovery(site, report, new AbortController().signal)
  assert.deepEqual(report.recoveryFolders, [folder])
  writeFileSync(journal, JSON.stringify({ ...header, checkout: 'unrelated' }))
  await describeRecovery(site, report, new AbortController().signal)
  assert.deepEqual(report.recoveryFolders, [])
  mkdirSync(join(site.root, '..', '.git'))
  await assert.rejects(checkRecoverySite(batch), /outside any enclosing repository/)
  await describeRecovery(site, report, new AbortController().signal)
  assert.match(report.readOnlyReason!, /outside any enclosing repository/)
})

test('NTFS change notifications refuse a changed second subtree and leave no recovery artifacts', windows, async t => {
  const batch = fixture(t)
  // Edit an already-owned file. A new file can default to group ownership on elevated
  // runners, which would stop the batch at the owner check before the notification check.
  const file = join(batch.site.root, 'two/data')
  const result = await recoverCaches(batch, new AbortController().signal, async () => {
    writeFileSync(file, 'late')
    return () => {}
  })
  assert.match(result.failure!, /selected cache changed|checkout changed/)
  assert.equal(result.recovery.bytes, 0)
  assert.equal(existsSync(batch.folder), false)
  assert.equal(readFileSync(file, 'utf8'), 'late')
  assert.ok(existsSync(join(batch.site.root, 'one/data')))
})

test('an invalid destination, an ambiguous selection or unmeasured file streams prevent all moves', windows, async t => {
  const batch = fixture(t)
  const attempt = (value: CacheBatch) => recoverCaches(value, new AbortController().signal, async () => () => {})
  await assert.rejects(attempt({ ...batch, folder: join(batch.site.root, 'cache') }), /changed/)
  for (const name of ['..', '.git', 'a\\b', 'TWO', 'restore.jsonl']) {
    const items = [{ ...batch.items[0]!, path: name }, ...batch.items.slice(1)]
    await assert.rejects(attempt({ ...batch, items }), /changed/)
  }
  const alternate = join(batch.site.root, 'two', 'data:private')
  writeFileSync(alternate, 'private')
  const result = await attempt(batch)
  assert.match(result.failure!, /busy|verified/)
  assert.deepEqual(result.recovery.moved, [])
  assert.equal(existsSync(batch.folder), false)
  assert.equal(readFileSync(alternate, 'utf8'), 'private')
})

test('an open file blocks the second rename, flushes a partial journal and stops before the third', windows, async t => {
  const batch = fixture(t)
  const { site, folder } = batch
  let file: number | undefined
  try {
    const result = await recoverCaches(batch, new AbortController().signal, async () => () => {
      // A tool opens this file after the sharing probes. The rename itself must still fail.
      file ??= openSync(join(site.root, 'two/data'), 'r')
    })
    assert.match(result.failure!, /could not move/)
    assert.deepEqual(result.recovery, { folder, bytes: 3, moved: ['one'], failed: 'two', remaining: ['two', 'three'] })
    assert.equal(readFileSync(join(folder, 'one/data'), 'utf8'), 'one')
    for (const name of ['two', 'three']) assert.equal(readFileSync(join(site.root, name, 'data'), 'utf8'), name)
    const lines = readFileSync(join(folder, 'restore.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(lines.slice(1), [{ moved: 'one' }, { failed: 'two', stopped: ['two', 'three'] }])
  } finally { if (file !== undefined) closeSync(file) }
})

test('a pre-move cancellation withdraws only its own empty recovery and a loaded addon blocks a move', windows, async t => {
  const batch = fixture(t)
  const cancelled = await recoverCaches(batch, new AbortController().signal, async () => {
    return () => { if (existsSync(batch.folder)) throw new Error('session started') }
  })
  assert.match(cancelled.failure!, /session started/)
  assert.equal(existsSync(batch.folder), false)
  const require = createRequire(import.meta.url)
  const koffi = require('koffi') as typeof import('koffi').default
  const addon = Object.keys(require.cache).find(path => path.endsWith('koffi.node'))
  assert.ok(addon)
  const copy = join(batch.site.root, 'one', 'addon.node')
  copyFileSync(addon, copy)
  ownCacheFixture(copy)
  const win = await import('./windows-cache-recovery.js')
  win.checkCacheFile(copy, lstatSync(copy, { bigint: true }).ino)
  const lib = koffi.load(copy)
  try {
    const loaded = await recoverCaches(batch, new AbortController().signal, async () => () => {})
    assert.match(loaded.failure!, /busy/)
    assert.equal(existsSync(batch.folder), false)
  } finally { lib.unload() }
})
