import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { createGitFixture, folderLink } from './fixtures/git-fixture.js'
import { emptyResult } from './git-process.js'
import type { GitRunner } from './git-runner.js'
import { inspectWindowsPath } from './windows-reparse.js'
import { inspectStorage, safeStorageName, storageCheckout, storageRoot } from './worktree-storage.js'

const tag = 'Signature: 8a477f597d28d172789f06886806bc55\n# tool\n'

test('cache names must be unambiguous single Windows components', () => {
  assert.ok(safeStorageName('缓存 node 📦'))
  for (const name of ['aux.txt', 'lpt¹', 'COM0', 'conin$', '..', 'a/b', 'x\\y', 'x:y', 'foo.', 'foo ', '?', 'a*', 'a\u202eb', 'a\nb']) {
    assert.equal(safeStorageName(name), false, name)
  }
})

test('a failed storage query waits for the other Git reads before releasing the worktree', async t => {
  const root = mkdtempSync(join(tmpdir(), 'storage-drain-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'cache'))
  let release!: () => void, started!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const checking = new Promise<void>(resolve => { started = resolve })
  const runner = { run: async options => {
    if (options.args.includes('ls-tree')) return emptyResult({ exitCode: 1 })
    if (options.args.includes('ls-files')) await pending
    if (options.args.includes('check-ignore')) started()
    return emptyResult({ exitCode: 0 })
  } } as GitRunner
  let finished = false
  const scan = inspectStorage(runner, root, new AbortController().signal).finally(() => { finished = true })
  const refused = assert.rejects(scan, /incomplete/)
  try {
    await Promise.race([checking, refused])
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(finished, false)
  } finally { release() }
  await refused
})

test('storage registration includes missing worktrees beyond the display limit and rejects duplicate or truncated results', async () => {
  const main = resolve('main')
  const root = resolve('work')
  const record = (path: string) => 'worktree ' + path + '\0HEAD ' + 'a'.repeat(40) + '\0detached\0\0'
  const records = [main, root, ...Array.from({ length: 200 }, (_, index) => resolve(String(index)))].map(record)
  let output = records.join('')
  const runner = { run: async () => emptyResult({ exitCode: 0, stdout: Buffer.from(output) }) }
  const check = () => storageCheckout(runner, main, root, new AbortController().signal)
  assert.equal((await check()).overlap, false)
  output += record(join(root, 'cache', 'missing')).replace('detached', 'prunable gitdir file points to non-existent location')
  assert.equal((await check()).overlap, true)
  output += record(root)
  await assert.rejects(check(), /incomplete/)
  output = records.join('').slice(0, -1)
  await assert.rejects(check(), /incomplete/)
})

test('an unrelated, interrupted or truncated registration failure never retries with the legacy listing', async () => {
  for (const result of [{ exitCode: 1 }, { exitCode: 129, cancelled: true }, { exitCode: 129, timedOut: true },
    { exitCode: 129, stdoutTruncated: true }]) {
    let calls = 0
    const runner = { run: async () => { calls++; return emptyResult(result) } }
    await assert.rejects(storageCheckout(runner, resolve('main'), resolve('work'), new AbortController().signal), /incomplete/)
    assert.equal(calls, 1)
  }
})

test('a tracked NTFS short name excludes the corresponding long name', { skip: process.platform !== 'win32' }, async t => {
  const f = await createGitFixture()
  if (!f) return t.skip('git unavailable')
  t.after(() => f.cleanup())
  const root = f.repo('main')
  const name = 'very long cache directory'
  const cache = join(root, name)
  mkdirSync(cache)
  const alias = inspectWindowsPath(cache)?.shortName
  if (!alias) return t.skip('8.3 aliases disabled on this volume')
  writeFileSync(join(root, '.gitignore'), name + '/\n')
  writeFileSync(join(cache, 'CACHEDIR.TAG'), tag)
  const oid = f.plain(root, 'rev-parse', 'HEAD:a.txt').trim()
  f.plain(root, 'update-index', '--add', '--cacheinfo', '100644,' + oid + ',' + alias + '/tracked')
  const report = await inspectStorage(f.runner, root, new AbortController().signal)
  assert.deepEqual(report.candidates, [])
  assert.match(report.excluded[0]!.reason, /Short name tracked/)
})

test('storage inspection measures only ignored, untracked installations and tagged folders without changing the checkout', async t => {
  const f = await createGitFixture()
  if (!f) return t.skip('git unavailable')
  t.after(() => f.cleanup())
  const main = f.repo('main')
  const root = join(realpathSync.native(f.root), 'linked')
  f.plain(main, 'worktree', 'add', '-q', '-b', 'work', root)
  const dir = (name: string) => { mkdirSync(join(root, name)); return join(root, name) }
  const contents = new Map<string, string>()
  const put = (path: string, text: string) => { writeFileSync(join(root, path), text); contents.set(path, text) }
  put('.gitignore', 'node_modules/\n.env\nlocal/\nbuild/\ncache space/\nbad/\nnested/\nbare/\nold/\nstaged/\nlinked/\n')
  put('package.json', '{}')
  dir('old')
  put('old/keep', 'HEAD only')
  f.plain(root, 'add', '-f', 'old/keep', '.gitignore', 'package.json')
  f.plain(root, 'commit', '-qm', 'unmerged')
  f.plain(root, 'rm', '--cached', 'old/keep')
  dir('staged')
  put('staged/keep', 'index only')
  f.plain(root, 'add', '-f', 'staged/keep')
  put('a.txt', 'modified tracked source')
  put('notes.txt', 'untracked')
  put('.env', 'private')
  dir('local')
  put('local/data', 'private data')
  dir('build')
  put('build/output', 'untagged')
  dir('bad')
  put('bad/CACHEDIR.TAG', ' ' + tag)
  dir('node_modules')
  put('node_modules/.modules.yaml', 'layoutVersion: 5\n')
  put('node_modules/shared', 'shared')
  linkSync(join(root, 'node_modules/shared'), join(root, 'node_modules/alias'))
  const outside = join(f.root, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'sentinel'), 'must never count')
  folderLink(join(root, 'node_modules/pkg'), outside)
  folderLink(join(root, 'linked'), outside)
  await assert.rejects(storageRoot(join(root, 'linked')))
  for (const name of ['nested', 'bare', 'cache space', 'unignored', 'self']) dir(name)
  f.plain(join(root, 'nested'), 'init', '-q')
  f.plain(join(root, 'bare'), 'init', '-q', '--bare')
  put('self/.gitignore', '*\n')
  for (const name of ['nested', 'bare', 'cache space', 'unignored', 'self', 'old', 'staged']) put(name + '/CACHEDIR.TAG', tag)
  put('cache space/file', 'abc')
  const index = f.plain(root, 'rev-parse', '--git-path', 'index').trim()
  const snapshot = () => [
    f.plain(root, 'rev-parse', 'HEAD'), f.plain(root, 'symbolic-ref', 'HEAD'), readFileSync(index),
    readFileSync(join(root, '.git')), readFileSync(join(root, 'nested/.git/HEAD')), readFileSync(join(outside, 'sentinel')),
    ...Array.from(contents.keys(), name => readFileSync(join(root, name))),
  ]
  const before = snapshot()
  const report = await inspectStorage(f.runner, root, new AbortController().signal)
  assert.equal(report.incomplete, false, JSON.stringify(report))
  assert.deepEqual(report.candidates.sort((a, b) => a.path.localeCompare(b.path)), [
    { path: 'cache space', kind: 'tagged', bytes: tag.length + 3, hardLinkedBytes: 0, skippedLinks: 0 },
    { path: 'node_modules', kind: 'dependencies', bytes: 'layoutVersion: 5\n'.length + 6, hardLinkedBytes: 6, skippedLinks: 1 },
  ])
  const excluded = new Map(report.excluded.map(item => [item.path, item.reason]))
  for (const name of ['nested', 'bare']) assert.match(excluded.get(name)!, /nested repository/)
  for (const name of ['old', 'staged']) assert.match(excluded.get(name)!, /Tracked/)
  for (const name of ['build', 'bad', 'local']) assert.match(excluded.get(name)!, /No valid/)
  for (const name of ['unignored', 'self']) assert.match(excluded.get(name)!, /not Git-ignored/)
  assert.match(excluded.get('linked')!, /Link/)
  assert.deepEqual(snapshot(), before)
})

test('storage inspection excludes missing evidence, case aliases, changed folders and partial measurements', async t => {
  const f = await createGitFixture()
  if (!f) return t.skip('git unavailable')
  t.after(() => f.cleanup())
  const root = f.repo('root')
  writeFileSync(join(root, '.gitignore'), 'node_modules/\ncache/\n')
  const modules = join(root, 'node_modules')
  mkdirSync(modules)
  writeFileSync(join(root, 'package.json'), '{}')
  const scan = (runner: GitRunner = f.runner, limit?: number) => inspectStorage(runner, root, new AbortController().signal, limit)
  assert.match((await scan()).excluded[0]!.reason, /install marker/)
  writeFileSync(join(modules, '.package-lock.json'), '{}')
  for (let i = 0; i < 20; ++i) writeFileSync(join(modules, String(i)), 'data')
  const partial = await scan(f.runner, 10)
  assert.equal(partial.incomplete, true)
  assert.deepEqual(partial.candidates, [])
  const oid = f.plain(root, 'rev-parse', 'HEAD:a.txt').trim()
  f.plain(root, 'update-index', '--add', '--cacheinfo', '100644,' + oid + ',Node_Modules/tracked')
  assert.match((await scan()).excluded[0]!.reason, /Tracked/)
  const cache = join(root, 'cache')
  mkdirSync(cache)
  writeFileSync(join(cache, 'CACHEDIR.TAG'), tag)
  const truncated = { run: async options => {
    const result = await f.runner.run(options)
    if (options.args.includes('ls-files')) result.stdoutTruncated = true
    return result
  } } as GitRunner
  await assert.rejects(scan(truncated), /incomplete/)
  const swap = { run: async options => {
    const result = await f.runner.run(options)
    if (options.args.includes('check-ignore')) {
      renameSync(cache, cache + '-saved')
      folderLink(cache, cache + '-saved')
    }
    return result
  } } as GitRunner
  await assert.rejects(scan(swap), /incomplete/)
  await assert.rejects(inspectStorage(f.runner, root, AbortSignal.abort()), /abort/i)
})

test('linked evidence is never used to qualify an ignored directory', async t => {
  const f = await createGitFixture()
  if (!f) return t.skip('git unavailable')
  t.after(() => f.cleanup())
  const root = f.repo('root')
  writeFileSync(join(root, '.gitignore'), 'cache/\nnode_modules/\n')
  writeFileSync(join(root, 'package.json'), '{}')
  for (const [folder, marker] of [['cache', 'CACHEDIR.TAG'], ['node_modules', '.modules.yaml']] as const) {
    mkdirSync(join(root, folder))
    folderLink(join(root, folder, marker), f.root)
  }
  const report = await inspectStorage(f.runner, root, new AbortController().signal)
  assert.equal(report.incomplete, true)
  assert.deepEqual(report.candidates, [])
  assert.equal(report.excluded.length, 2)
})

test('a cache tag cannot authorize a private environment file or the recovery journal name', async t => {
  const f = await createGitFixture()
  if (!f) return t.skip('git unavailable')
  t.after(() => f.cleanup())
  const root = f.repo('main')
  writeFileSync(join(root, '.gitignore'), 'cache/\nrestore.jsonl/\n')
  for (const name of ['cache', 'restore.jsonl']) {
    mkdirSync(join(root, name))
    writeFileSync(join(root, name, 'CACHEDIR.TAG'), tag)
  }
  writeFileSync(join(root, 'cache/.env.production'), 'local')
  const proofs = new Map()
  const report = await inspectStorage(f.runner, root, new AbortController().signal, undefined, proofs)
  assert.equal(report.candidates.length, 2)
  for (const candidate of report.candidates) assert.match(candidate.readOnlyReason!, /private environment file or an ambiguous name/)
  assert.equal(proofs.size, 0)
})
