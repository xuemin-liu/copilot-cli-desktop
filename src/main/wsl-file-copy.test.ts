import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readFileView } from './file-view.js'
import { proveWslFile, validCopySize, verifyWslShare, WSL_COPY_LIMIT, wslCopyPath } from './wsl-file-copy.js'

const target = { name: 'Test-24.04', guid: '11111111-2222-3333-4444-555555555555', root: '/home/project files' }
const prefix = '\\\\wsl.localhost\\Test-24.04\\home\\project files\\'
const proof = { size: 3, sha256: createHash('sha256').update('abc').digest('hex') }

test('WSL references have one fixed authority and must survive a Windows file URL round trip', () => {
  assert.equal(wslCopyPath(target, 'folder/Read #100% 🐧.txt'), prefix + 'folder\\Read #100% 🐧.txt')
  assert.equal(wslCopyPath({ ...target, root: '/' }, 'file'), '\\\\wsl.localhost\\Test-24.04\\file')
  for (const path of ['', '/absolute', 'x//a', 'x/../a', './a', 'x\\a', '//server/a', 'file:x', 'a:b', 'a\nb',
    'a\0b', 'x/aux.txt', 'NUL', 'con .txt', 'COM¹', 'Lpt2.txt', 'CONOUT$', 'a?', 'a*', 'a.', 'a ', 'a|', '"',
    '<a>', '\ud800', '\uf03a']) {
    assert.equal(wslCopyPath(target, path), null, JSON.stringify(path))
    if (path) assert.equal(wslCopyPath({ ...target, root: '/' + path }, 'file'), null, JSON.stringify(path))
  }
  for (const name of ['NUL', 'Test.', 'a\\b', '//host']) assert.equal(wslCopyPath({ ...target, name }, 'file'), null)
  assert.equal(wslCopyPath({ ...target, guid: 'invalid' }, 'file'), null)
  const longest = 'a'.repeat(259 - prefix.length)
  assert.equal(wslCopyPath(target, longest), prefix + longest)
  assert.equal(wslCopyPath(target, longest + 'b'), null)
})

test('the Windows read verifies size, digest and share independently of worker-supplied data', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'copy-share-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const file = join(root, 'file')
  await fs.writeFile(file, 'abc')
  const { lstat, open } = fs
  const paths: string[] = []
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  t.mock.method(fs, 'lstat', async (path: string) => { paths.push(path); return lstat(file) })
  t.mock.method(fs, 'open', async (path: string) => { paths.push(path); return open(file, 'r') })
  syncBuiltinESMExports()
  assert.ok(validCopySize(0) && validCopySize(WSL_COPY_LIMIT))
  for (const size of [-1, 1.2, NaN, Infinity, WSL_COPY_LIMIT + 1]) {
    await assert.rejects(verifyWslShare(target, 'file', { ...proof, size }), /Windows/)
  }
  await assert.rejects(verifyWslShare(target, 'file', { ...proof, sha256: 'x'.repeat(64) }), /Windows/)
  await assert.rejects(verifyWslShare(target, '../file', proof), /Windows/)
  assert.deepEqual(paths, [])
  const extra = { ...proof, path: '\\\\other\\share\\file' }
  assert.equal(await verifyWslShare(target, 'file', extra), prefix + 'file')
  assert.deepEqual(paths, [prefix + 'file', prefix + 'file'])
  await fs.writeFile(file, 'xyz')
  await assert.rejects(verifyWslShare(target, 'file', proof), /Windows/)
  await fs.writeFile(file, 'abcd')
  await assert.rejects(verifyWslShare(target, 'file', proof), /Windows/)
})

test('a share timeout cannot return a file reference and a late open closes its handle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  let closed = false
  const info = { isFile: () => true, size: 3 }
  t.mock.method(fs, 'lstat', async () => info)
  t.mock.method(fs, 'open', async () => {
    await pending
    return { stat: async () => info, close: async () => { closed = true } }
  })
  syncBuiltinESMExports()
  const result = verifyWslShare(target, 'file', proof)
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(30_000)
  await assert.rejects(result, /Windows/)
  finish()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(closed, true)
})

test('Linux proves only a held non-link file matching the displayed revision', { skip: process.platform !== 'linux' }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'copy-guest-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const file = join(root, 'report')
  await fs.writeFile(file, 'abc')
  const read = await readFileView(root, 'report', null)
  assert.ok(read.status === 'ok')
  const check = (name = 'report') => proveWslFile(root, name, read.revision)
  assert.deepEqual(await check(), proof)
  await fs.symlink(file, file + '.link')
  await assert.rejects(check('report.link'), /changed/)
  await fs.rename(file, file + '.old')
  await assert.rejects(check(), /changed/)
  await fs.writeFile(file, 'abc')
  await assert.rejects(check(), /changed/)
  await fs.truncate(file, WSL_COPY_LIMIT + 1)
  await assert.rejects(check(), /50 MiB/)
})
