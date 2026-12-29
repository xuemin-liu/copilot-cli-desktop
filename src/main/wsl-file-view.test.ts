import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { composeFileQuote, readQuoteSource } from './file-quote.js'
import { checkedWslEmail, emailAttachmentFromBytes, previewWslEmail, readFileView, WSL_PREVIEW_LIMIT } from './file-view.js'
import { readWslAsset } from './wsl-file-view.js'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const read = (root: string, path: string, known: string | null = null) => readFileView(root, path, known, undefined, WSL_PREVIEW_LIMIT)

async function fixture(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'wsl-preview-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const root = join(base, 'main'), other = join(base, 'other')
  await mkdir(join(root, '文档'), { recursive: true })
  await mkdir(join(other, '文档'), { recursive: true })
  return { root, other }
}

test('a preview, quote and refresh stay in their checkout through edits, moves and deletion', async t => {
  const { root, other } = await fixture(t)
  const path = '文档/雪 🐧.md'
  await writeFile(join(root, path), 'one\r\ntwo\r\nthree\r\n')
  await writeFile(join(other, path), 'another checkout')
  const [first, second] = await Promise.all([read(root, path), read(other, path)])
  assert.ok(first.status === 'ok' && first.kind === 'markdown')
  assert.ok(second.status === 'ok' && second.kind === 'markdown')
  assert.equal(second.text, 'another checkout')
  assert.deepEqual(await read(root, path, first.revision), { status: 'unchanged' })
  await assert.rejects(readQuoteSource(other, path, first.revision), /changed/)
  const source = await readQuoteSource(root, path, first.revision)
  const quote = {
    root, path, revision: first.revision, target: { id: 't', processId: 1, lastSessionId: 's' },
    selection: { start: { line: 2, column: 0 }, end: { line: 3, column: 5 } }, excerpt: 'two\nthree',
  }
  assert.ok(composeFileQuote(source.path, source.text, quote).startsWith('From 文档/雪 🐧.md:2–3\n'))
  assert.throws(() => composeFileQuote(source.path, source.text, { ...quote, excerpt: 'two' }), /changed/)
  await writeFile(join(root, path), 'one\nedited\nthree\nmore\n')
  const updated = await read(root, path, first.revision)
  assert.ok(updated.status === 'ok' && updated.kind === 'markdown')
  assert.match(updated.text, /edited/)
  await assert.rejects(readQuoteSource(root, path, first.revision), /changed/)
  await writeFile(join(root, '文档', '.git'), 'gitdir: elsewhere')
  await assert.rejects(readQuoteSource(root, path, updated.revision), /nested/)
  await rename(join(root, path), join(root, 'moved.md'))
  assert.deepEqual(await read(root, path, updated.revision), { status: 'missing' })
  await rm(join(root, 'moved.md'))
  assert.deepEqual(await read(root, 'moved.md'), { status: 'missing' })
  assert.deepEqual(await read(other, path, second.revision), { status: 'unchanged' })
})

test('WSL selects the raster preview by signature and requires a matching extension for embeds and Windows Open', async t => {
  const { root } = await fixture(t)
  // Only the header is needed to check type selection. The app check renders a complete PNG.
  const formats = [
    ['png', 'image/png', png],
    ['jpg', 'image/jpeg', Buffer.from('ffd8ffe000104a46494600', 'hex')],
    ['gif', 'image/gif', Buffer.from('GIF89a')],
    ['webp', 'image/webp', Buffer.from('RIFF\x10\0\0\0WEBP')],
    ['bmp', 'image/bmp', Buffer.from('BM')],
    ['ico', 'image/x-icon', Buffer.from('000001000100', 'hex')],
    ['avif', 'image/avif', Buffer.from('\0\0\0\x20ftypavif')],
  ] as const
  await writeFile(join(root, 'guide.md'), '')
  for (const [index, [format, mime, bytes]] of formats.entries()) {
    const dataUrl = 'data:' + mime + ';base64,' + bytes.toString('base64')
    // Its own extension, and the one of the next format.
    for (const extension of [format, formats[(index + 1) % formats.length]![0]]) {
      const name = format + '.' + extension
      await writeFile(join(root, name), bytes)
      const image = await read(root, name)
      assert.ok(image.status === 'ok' && image.kind === 'image', name)
      assert.equal(image.dataUrl, dataUrl, name)
      assert.equal(image.openable, format === extension, name)
      assert.equal(await readWslAsset(root, 'guide.md', name), format === extension ? dataUrl : null, name)
    }
  }
})

test('WSL keeps Windows Open disabled for oversized mismatches and invalid raster headers', async t => {
  const { root } = await fixture(t)
  await writeFile(join(root, 'photo.jpg'), png)
  await truncate(join(root, 'photo.jpg'), WSL_PREVIEW_LIMIT + 1)
  const large = await read(root, 'photo.jpg')
  assert.ok(large.status === 'ok' && large.kind === 'other' && large.reason === 'too-large')
  assert.equal(large.openable, false)
  await writeFile(join(root, 'fake.png'), '<html/>')
  const invalid = await read(root, 'fake.png')
  assert.ok(invalid.status === 'ok' && invalid.kind === 'other' && !invalid.openable)
})

test('WSL embeds require a real source, an in-root raster and no links on either side', async t => {
  const { root, other } = await fixture(t)
  const source = '文档/readme.md'
  await writeFile(join(root, source), '![雪](../雪%20image.png)')
  await writeFile(join(other, source), 'outside')
  await writeFile(join(root, '雪 image.png'), png)
  await writeFile(join(other, 'outside.png'), png)
  await writeFile(join(root, '文档', 'active.svg'), '<svg/>')
  await writeFile(join(root, '文档', 'fake.png'), '<html/>')
  await writeFile(join(root, '文档', 'renamed.cmd'), png)
  await symlink(other, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  const load = (href: string) => readWslAsset(root, source, href)
  const expected = 'data:image/png;base64,' + png.toString('base64')
  assert.equal(await load('../雪%20image.png?raw=1'), expected)
  assert.equal(await load('/雪 image.png'), expected)
  for (const href of ['active.svg', 'fake.png', 'renamed.cmd', 'https://example.invalid/logo.png', 'file:///雪 image.png',
    'data:image/png;base64,AAAA', '//雪 image.png', '%2F%2F雪 image.png', '..%5C雪 image.png', '../linked/outside.png',
    '../../other/outside.png', '%2e%2e/%2e%2e/other/outside.png']) assert.equal(await load(href), null, href)
  assert.equal(await readWslAsset(root, 'linked/' + source, '/雪 image.png'), null)
  assert.equal(await readWslAsset(root, 'missing.md', '/雪 image.png'), null)
  await assert.rejects(readQuoteSource(root, 'linked/' + source, ''), /Links/)
  await truncate(join(root, '雪 image.png'), WSL_PREVIEW_LIMIT + 1)
  assert.equal(await load('/雪 image.png'), null)
})

test('WSL forwards a bounded email to the native parser and binds safe attachments to the displayed bytes', async t => {
  const { root } = await fixture(t)
  const path = '文档/mail.EML'
  const message = [
    'Subject: Preview', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=x', '', '--x',
    'Content-Type: text/plain', '', 'Hello', '--x', 'Content-Type: text/plain',
    'Content-Disposition: attachment; filename=report.txt', 'Content-Transfer-Encoding: base64', '', 'YWJj',
    '--x', 'Content-Type: application/octet-stream', 'Content-Disposition: attachment; filename=run.cmd',
    '', 'blocked', '--x--', '',
  ].join('\r\n')
  await writeFile(join(root, path), message)
  const raw = await read(root, path)
  assert.ok(raw.status === 'email-bytes')
  await assert.rejects(readQuoteSource(root, path, raw.revision), /changed/)
  assert.equal(Buffer.from(raw.bytes).toString(), message)
  assert.throws(() => checkedWslEmail('notes.md', raw), /Reload/)
  assert.throws(() => checkedWslEmail(path, { ...raw, size: raw.size + 1 }), /Reload/)
  const view = await previewWslEmail(path, raw)
  assert.ok(view.status === 'ok' && view.kind === 'eml' && view.email)
  assert.equal(view.email.subject, 'Preview')
  assert.equal(view.email.attachments[1]?.openable, false)
  const opened = await emailAttachmentFromBytes(path, raw.bytes, view.digest, 0)
  assert.ok(opened && opened.extension === 'txt')
  assert.equal(Buffer.from(opened.bytes).toString(), 'abc')
  assert.equal(await emailAttachmentFromBytes(path, raw.bytes, view.digest, 1), null)
  assert.equal(await emailAttachmentFromBytes(path, Buffer.from(message.replace('YWJj', 'eHl6')), view.digest, 0), null)
  await writeFile(join(root, path), 'Subject: Large\r\n\r\n' + 'x'.repeat(WSL_PREVIEW_LIMIT))
  const large = await read(root, path)
  assert.ok(large.status === 'ok' && large.kind === 'other' && large.reason === 'too-large' && !('bytes' in large))
  assert.equal(large.viewer, 'eml')
})
