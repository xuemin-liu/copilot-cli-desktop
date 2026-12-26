import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readFileView } from './file-view.js'
import { proveWslFile, validCopySize, verifiedWslPath, verifyWslShare, WSL_COPY_LIMIT, wslCopyPath, wslOpenable, wslRevealSize } from './wsl-file-copy.js'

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

test('external viewing needs a Windows-compatible name and a matching supported type within 50 MiB', () => {
  assert.ok(wslOpenable(target, '雪/README.md', 1, 'markdown'))
  assert.ok(wslOpenable(target, '雪/message.EML', 12, 'eml'))
  assert.ok(wslOpenable(target, 'report.pdf', WSL_COPY_LIMIT, 'pdf'))
  assert.ok(!wslOpenable(target, 'report.pdf', WSL_COPY_LIMIT, 'text'))
  assert.ok(!wslOpenable(target, 'report.pdf', WSL_COPY_LIMIT + 1, 'pdf'))
  assert.ok(!wslOpenable(target, 'file.png', 3, 'text'))
  assert.ok(!wslOpenable(target, 'file.txt', 3, 'other'))
  for (const name of ['aux.txt', 'a:b.txt', 'note.txt ', 'x.ps1', 'x.js', 'x.cmd', 'x.sh', 'x.lnk', 'x.svg', 'x.xlsm',
    'x.htm', 'x.exe', 'file', 'file.unknown']) {
    assert.equal(wslOpenable(target, name, 3, 'text'), false, name)
    assert.equal(wslOpenable(target, name, WSL_COPY_LIMIT, 'text'), false, name)
  }
})

test('Reveal revalidates the selection, distro and size without opening or hashing a large file', async t => {
  const size = WSL_COPY_LIMIT + 1
  const events: string[] = []
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  let available = true
  t.mock.method(fs, 'lstat', async (path: string) => {
    events.push(path)
    if (!available) throw new Error('Unavailable')
    return { isFile: () => true, size }
  })
  const open = t.mock.method(fs, 'open', async () => { throw new Error('unexpected read') })
  syncBuiltinESMExports()
  const prove = async () => { events.push('linux'); return size }
  const check = async () => { events.push('distro') }
  const path = prefix + '大 file.bin'
  assert.equal(await verifiedWslPath(target, '大 file.bin', 'reveal', prove, check, () => {}), path)
  assert.deepEqual(events, ['linux', 'distro', path, 'distro', 'linux'])
  assert.equal(open.mock.callCount(), 0)
  await assert.rejects(verifiedWslPath(target, 'x.bin', 'reveal', async () => size - 1, check, () => {}), /Windows/)
  let current = true
  await assert.rejects(verifiedWslPath(target, 'x.bin', 'reveal', prove, async () => { current = false },
    () => { if (!current) throw new Error('changed selection') }), /changed selection/)
  available = false
  await assert.rejects(verifiedWslPath(target, 'x.bin', 'reveal', prove, check, () => {}), /WSL share/)
})

test('Open checks both Linux proofs, supported type and Windows bytes before returning the verified path', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'wsl-open-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const file = join(root, 'file')
  await fs.writeFile(file, 'abc')
  const { lstat, open } = fs
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  t.mock.method(fs, 'lstat', async () => lstat(file))
  t.mock.method(fs, 'open', async () => open(file, 'r'))
  syncBuiltinESMExports()
  const document = { ...proof, kind: 'text' as const }
  const verify = (name: string, prove = async () => document) => verifiedWslPath(target, name, 'open', prove, async () => {}, () => {})
  assert.equal(await verify('雪.txt'), prefix + '雪.txt')
  await assert.rejects(verify('script.cmd'), /cannot be opened/)
  await assert.rejects(verifiedWslPath(target, '雪.txt', 'open', async () => proof, async () => {}, () => {}), /cannot be opened/)
  let count = 0
  await assert.rejects(verify('雪.txt', async () => ++count === 1 ? document : { ...document, sha256: 'd'.repeat(64) }), /changed/)
  await fs.writeFile(file, 'xyz')
  await assert.rejects(verify('雪.txt'), /Windows/)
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
  assert.deepEqual(await proveWslFile(root, 'report', read.revision, true), { ...proof, kind: 'text' })
  assert.equal(await wslRevealSize(root, 'report', read.revision), 3)
  await fs.symlink(file, file + '.link')
  await assert.rejects(check('report.link'), /changed/)
  await fs.rename(file, file + '.old')
  await assert.rejects(check(), /changed/)
  await fs.writeFile(file, 'abc')
  await assert.rejects(check(), /changed/)
  await fs.truncate(file, WSL_COPY_LIMIT + 1)
  await assert.rejects(check(), /50 MiB/)
  const large = await readFileView(root, 'report', null)
  assert.ok(large.status === 'ok')
  assert.equal(await wslRevealSize(root, 'report', large.revision), WSL_COPY_LIMIT + 1)
  await fs.writeFile(join(root, 'fake.png'), '<html/>')
  const image = await readFileView(root, 'fake.png', null)
  assert.ok(image.status === 'ok')
  assert.equal((await proveWslFile(root, 'fake.png', image.revision, true)).kind, 'other')
})
