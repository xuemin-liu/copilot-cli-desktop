import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  canOpenWithDefaultApp, classifyFile, decodeText, FILE_ASSET_LIMIT, FILE_IMAGE_LIMIT, FILE_TEXT_LIMIT, fileOpenable, fileTabKey, FileWatchers, isInsideFolder, isSameFolder, locateInRoots,
  normalizeRelativePath, openInRoot, readEmailAttachment, readFileAsset, readFileView, readOpened, readViewerAsset, resolveInRoot,
} from './file-view.js'
import { FILE_EMAIL_LIMIT } from './file-email.js'
import { openStagedEmailAttachment, pruneEmailAttachments } from './email-attachment-staging.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)

async function fixture(): Promise<{ base: string; root: string; outside: string }> {
  // realpath: the temp folder is itself reached through a short name or a link on some machines.
  const base = await realpath(await mkdtemp(join(tmpdir(), 'file-view-')))
  const root = join(base, 'workspace'), outside = join(base, 'outside')
  await mkdir(join(root, 'docs', 'img'), { recursive: true })
  await mkdir(outside)
  await writeFile(join(root, 'docs', 'readme.md'), '# Title\n\n![logo](img/logo.png)\n')
  await writeFile(join(root, 'docs', 'img', 'logo.png'), PNG)
  await writeFile(join(root, 'app.ts'), 'export const answer = 42\n')
  await writeFile(join(outside, 'secret.txt'), 'outside the workspace\n')
  await writeFile(join(outside, 'secret.png'), PNG)
  return { base, root, outside }
}

test('the view is chosen from the name and then from the first bytes', () => {
  assert.deepEqual(classifyFile('notes.md', bytes('# hi')), { kind: 'markdown', language: 'markdown', mime: null })
  assert.deepEqual(classifyFile('app.tsx', bytes('const a = 1')), { kind: 'text', language: 'typescript', mime: null })
  assert.deepEqual(classifyFile('Dockerfile', bytes('FROM node')), { kind: 'text', language: 'dockerfile', mime: null })
  assert.deepEqual(classifyFile('LICENSE', bytes('MIT')), { kind: 'text', language: null, mime: null })
  assert.equal(classifyFile('photo.png', PNG).kind, 'image')
  assert.equal(classifyFile('renamed.txt', PNG).mime, 'image/png', 'a picture is known by its bytes whatever it is called')
  assert.deepEqual(classifyFile('logo.svg', bytes('<svg xmlns="http://www.w3.org/2000/svg"/>')), { kind: 'image', language: 'xml', mime: 'image/svg+xml' })
  assert.equal(classifyFile('notes.md', new Uint8Array([35, 0, 1, 2])).reason, 'binary', 'a .md holding binary data is not shown as text')
  assert.equal(classifyFile('tool.exe', new Uint8Array([0x4d, 0x5a, 0x90, 0])).kind, 'other')
  assert.equal(classifyFile('script.ps1', new Uint8Array([0xff, 0xfe, 0x61, 0x00])).kind, 'text', 'UTF-16 with a byte order mark is text')
})

test('a PDF is known by its header and read whole; viewer data files are served by plain name only', async () => {
  assert.equal(classifyFile('report.pdf', bytes('%PDF-1.7\n')).kind, 'pdf')
  assert.equal(classifyFile('renamed.txt', bytes('%PDF-1.4\n')).kind, 'pdf')
  assert.equal(classifyFile('renamed.png', bytes('%PDF-1.4\n')).kind, 'pdf', 'the header counts for more than the name')
  assert.equal(classifyFile('bom.pdf', new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('  %PDF-2.0\n')])).kind, 'pdf')
  assert.equal(classifyFile('scan.pdf', bytes('junk before\n%PDF-1.4\n')).kind, 'pdf', 'a little leading junk is allowed in a file named .pdf')
  assert.equal(classifyFile('notes.pdf', bytes('just text')).kind, 'text', 'the name alone does not make a PDF')
  // Text that mentions the header is still text.
  assert.equal(classifyFile('about.md', bytes('A PDF starts with %PDF-1.7 and then...')).kind, 'markdown')
  assert.equal(classifyFile('about.md', bytes('Headers:\n%PDF-1.7 is one\n')).kind, 'markdown')
  assert.equal(classifyFile('sniff.ts', bytes("const magic = '%PDF-'\nexport const version = '%PDF-1.7'\n")).kind, 'text')
  assert.equal(classifyFile('notes.pdf', bytes('see %PDF-1.7 here')).kind, 'text')
  assert.equal(classifyFile('odd.txt', bytes('%PDF-x')).kind, 'text', 'no version, no PDF')
  assert.equal(classifyFile('photo.pdf', PNG).kind, 'image', 'a picture named .pdf is a picture')
  const { base, root } = await fixture()
  try {
    const body = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from([0, 1, 2, 255]), Buffer.alloc(20_000, 7)])
    await writeFile(join(root, 'paper.pdf'), body)
    const pdf = await readFileView(root, 'paper.pdf')
    assert.ok(pdf.status === 'ok' && pdf.kind === 'pdf')
    assert.deepEqual(Buffer.from(pdf.bytes), body)
    assert.equal(pdf.openable, true)
    assert.equal(await fileOpenable(root, 'paper.pdf'), join(root, 'paper.pdf'))
  } finally { await rm(base, { recursive: true, force: true }) }
  const shipped = join('node_modules', 'pdfjs-dist')
  assert.ok((await readViewerAsset(shipped, 'cMapUrl', 'UniGB-UCS2-H.bcmap')).length > 100)
  assert.ok((await readViewerAsset(shipped, 'standardFontDataUrl', 'FoxitFixed.pfb')).length > 100)
  for (const [kind, name] of [['cMapUrl', '../package.json'], ['cMapUrl', '..\\package.json'], ['cMapUrl', 'sub/UniGB-UCS2-H.bcmap'], ['cMapUrl', '.hidden'], ['cMapUrl', ''],
    ['build', 'pdf.mjs'], ['__proto__', 'x'], ['toString', 'x'], ['cMapUrl', 'missing.bcmap'], [7, 'x'], ['cMapUrl', 7]] as const) {
    await assert.rejects(readViewerAsset(shipped, kind, name), `${String(kind)} ${String(name)}`)
  }
})

test('text is decoded as UTF-8 or as UTF-16 by its byte order mark, without the mark', () => {
  assert.equal(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69])), 'hi')
  assert.equal(decodeText(new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00])), 'hi')
  assert.equal(decodeText(new Uint8Array([0xfe, 0xff, 0x00, 0x68, 0x00, 0x69])), 'hi')
})

test('email view decodes nested MIME, headers, transfer encodings and attachment metadata', async () => {
  const { base, root } = await fixture()
  try {
    const source = [
      'From: =?UTF-8?B?Sm9zw6k=?= <sender@example.invalid>', 'To: Team: a@example.invalid, b@example.invalid;',
      'Cc: copy@example.invalid', 'Date: Sat, 28 Nov 2026 09:00:00 -0600', 'Subject: =?UTF-8?B?Q2Fmw6k=?=',
      'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=mixed', '', '--mixed',
      'Content-Type: multipart/alternative; boundary=alt', '', '--alt',
      'Content-Type: text/plain; charset=windows-1252', 'Content-Transfer-Encoding: quoted-printable', '', 'Caf=E9 =80',
      '--alt', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '',
      Buffer.from('<p>Résumé</p>').toString('base64'), '--alt--', '--mixed', 'Content-Type: text/plain',
      "Content-Disposition: attachment; filename*=UTF-8''caf%C3%A9.txt", 'Content-Transfer-Encoding: base64', '',
      'YWJj', '--mixed', 'Content-Type: message/rfc822', 'Content-Disposition: attachment; filename=forward.eml', '',
      'Subject: Forwarded', '', 'Forwarded text', '--mixed--', '',
    ].join('\r\n')
    const path = join(root, 'message.EML')
    assert.equal(classifyFile('message.EML', bytes(source)).kind, 'eml')
    assert.equal(classifyFile('message.eml', PNG).kind, 'image')
    assert.equal(classifyFile('message.eml', bytes('%PDF-1.7')).kind, 'pdf')
    assert.equal(classifyFile('message.eml', Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0, 0, 0)).kind, 'other')
    await writeFile(path, source)
    const file = await readFileView(root, 'message.EML')
    assert.ok(file.status === 'ok' && file.kind === 'eml' && file.email)
    assert.equal(file.text, source)
    assert.equal(file.email.from, 'José <sender@example.invalid>')
    assert.equal(file.email.to, 'Team: a@example.invalid, b@example.invalid;')
    assert.equal(file.email.cc, 'copy@example.invalid')
    assert.equal(file.email.date, 'Sat, 28 Nov 2026 09:00:00 -0600')
    assert.equal(file.email.subject, 'Café')
    assert.equal(file.email.plain.trim(), 'Café €')
    assert.equal(file.email.html.trim(), '<p>Résumé</p>')
    assert.deepEqual(file.email.attachments[0], { name: 'café.txt', size: 3, openable: true })
    assert.equal(file.email.attachments[1]?.name, 'forward.eml')
    assert.equal(file.email.attachments[1]?.openable, false)
    const attachment = await readEmailAttachment(root, 'message.EML', file.digest, 0)
    assert.equal(attachment?.extension, 'txt')
    assert.equal(Buffer.from(attachment!.bytes).toString(), 'abc')
    for (const index of [-1, 0.5, 1, 2, Number.NaN]) assert.equal(await readEmailAttachment(root, 'message.EML', file.digest, index), null)
    const timestamp = new Date('2026-11-28T15:00:00Z')
    await utimes(path, timestamp, timestamp)
    const before = await readFileView(root, 'message.EML')
    assert.ok(before.status === 'ok' && before.kind === 'eml')
    await writeFile(path, source.replace('YWJj', 'eHl6'))
    await utimes(path, timestamp, timestamp)
    const refreshed = await readFileView(root, 'message.EML', before.revision)
    // On filesystems with coarse change times the old view may still be cached. The digest must protect it either way.
    assert.ok(refreshed.status === 'unchanged' || (refreshed.status === 'ok' && refreshed.kind === 'eml' && refreshed.digest !== before.digest))
    assert.equal(await readEmailAttachment(root, 'message.EML', before.digest, 0), null, 'same size and time cannot open different attachment bytes')
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('email view accepts legacy plain text and binary MIME, and keeps bounded failures readable in Source', async () => {
  const { base, root } = await fixture()
  try {
    const path = join(root, 'plain.eml')
    const source = 'Subject: Legacy\r\nContent-Type: text/plain; charset=shift_jis\r\nContent-Transfer-Encoding: base64\r\n\r\nk/qWew==\r\n'
    await writeFile(path, source)
    const plain = await readFileView(root, 'plain.eml')
    assert.ok(plain.status === 'ok' && plain.kind === 'eml' && plain.email)
    assert.equal(plain.email.plain.trim(), '日本')
    assert.equal(plain.email.html, '')
    assert.equal(plain.email.cc, '')
    await writeFile(path, Buffer.concat([Buffer.from('Subject: Binary\r\nContent-Type: application/octet-stream\r\nContent-Transfer-Encoding: binary\r\n\r\n'), Buffer.from([1, 0, 2])]))
    const binary = await readFileView(root, 'plain.eml')
    assert.ok(binary.status === 'ok' && binary.kind === 'eml' && binary.email)
    const tooManyParts = 'Subject: Too many parts\nContent-Type: multipart/mixed; boundary=b\n\n' + '--b\n\nbody\n'.repeat(260) + '--b--\n'
    for (const bad of ['This has no MIME headers.', 'Subject: ' + 'x'.repeat(129 * 1024), tooManyParts]) {
      await writeFile(path, bad)
      const result = await readFileView(root, 'plain.eml')
      assert.ok(result.status === 'ok' && result.kind === 'eml')
      assert.equal(result.email, null)
      assert.equal(result.text, bad)
    }
    await writeFile(path, source)
    await truncate(path, FILE_EMAIL_LIMIT + 1)
    const large = await readFileView(root, 'plain.eml')
    assert.ok(large.status === 'ok' && large.kind === 'other' && large.reason === 'too-large')
    await writeFile(path, source)
    const repaired = await readFileView(root, 'plain.eml')
    assert.ok(repaired.status === 'ok' && repaired.kind === 'eml' && repaired.email)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('only checked attachment types are openable, and an email outside the root cannot supply bytes', async () => {
  const { base, root, outside } = await fixture()
  try {
    const attachments = [
      ['notes.txt', Buffer.from('notes'), true], ['image.png', PNG, true], ['mismatch.gif', PNG, false],
      ['bad.txt', Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0])]), false],
      ['launch.iqy', Buffer.from('text'), false], ['x.exe.', Buffer.from('text'), false], ['NUL.txt', Buffer.from('text'), false],
      ['../notes.txt', Buffer.from('text'), false], ['file.txt:stream', Buffer.from('text'), false],
      ['file.txt ', Buffer.from('text'), false], ['book.pdf', Buffer.from('%PDF-1.7'), false],
    ] as const
    const message = ['Subject: Attachments', 'Content-Type: multipart/mixed; boundary=b', '',
      ...attachments.flatMap(([name, content]) => ['--b', 'Content-Type: application/octet-stream',
        `Content-Disposition: attachment; filename="${name}"`, 'Content-Transfer-Encoding: base64', '', content.toString('base64')]), '--b--', ''].join('\r\n')
    await writeFile(join(root, 'attachments.eml'), message)
    await writeFile(join(outside, 'attachments.eml'), message)
    await symlink(outside, join(root, 'outside'), 'junction')
    const file = await readFileView(root, 'attachments.eml')
    assert.ok(file.status === 'ok' && file.kind === 'eml' && file.email)
    assert.deepEqual(file.email.attachments.map(item => item.openable), attachments.map(([, , openable]) => openable))
    assert.equal(await readEmailAttachment(root, 'outside/attachments.eml', file.digest, 0), null)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('calendar attachments keep their exact transfer-decoded bytes and sizes', async () => {
  const { base, root } = await fixture()
  try {
    const calendar = Buffer.from('BEGIN:VCALENDAR\r\nSUMMARY:Café\r\nEND:VCALENDAR')
    for (const mime of ['text/calendar', 'application/ics']) {
      const source = ['Subject: Calendar', `Content-Type: ${mime}; charset=utf-8`, 'Content-Disposition: attachment; filename=schedule.txt',
        'Content-Transfer-Encoding: base64', '', calendar.toString('base64'), ''].join('\r\n')
      await writeFile(join(root, 'calendar.eml'), source)
      const file = await readFileView(root, 'calendar.eml')
      assert.ok(file.status === 'ok' && file.kind === 'eml' && file.email)
      assert.deepEqual(file.email.attachments, [{ name: 'schedule.txt', size: calendar.byteLength, openable: true }])
      const attachment = await readEmailAttachment(root, 'calendar.eml', file.digest, 0)
      assert.ok(attachment)
      assert.deepEqual(Buffer.from(attachment.bytes), calendar)
    }
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('attachments preserve real EOF bytes and parse messages with doubled carriage returns', async () => {
  const { base, root } = await fixture()
  try {
    const path = join(root, 'endings.eml')
    const part = (mime: string, encoding: string) =>
      `Content-Type: ${mime}; charset=utf-8\r\nContent-Disposition: attachment; filename=notes.txt\r\nContent-Transfer-Encoding: ${encoding}\r\n\r\n`
    const verify = async (source: string, expected: string, plain?: string): Promise<void> => {
      await writeFile(path, source)
      const file = await readFileView(root, 'endings.eml')
      assert.ok(file.status === 'ok' && file.kind === 'eml' && file.email)
      if (plain !== undefined) assert.equal(file.email.plain.trim(), plain)
      const payload = Buffer.from(expected)
      assert.deepEqual(file.email.attachments, [{ name: 'notes.txt', size: payload.byteLength, openable: true }])
      const attachment = await readEmailAttachment(root, 'endings.eml', file.digest, 0)
      assert.ok(attachment)
      assert.deepEqual(Buffer.from(attachment.bytes), payload)
    }
    for (const [mime, encoding, raw, decoded] of [
      ['text/plain', '7bit', 'notes', 'notes'],
      ['text/calendar', '8bit', 'SUMMARY:Café', 'SUMMARY:Café'],
      ['text/plain', 'quoted-printable', 'notes=21', 'notes!'],
    ] as const) {
      for (const ending of ['', '\r\n']) {
        await verify(`Subject: Attachment\r\n${part(mime, encoding)}${raw}${ending}`, decoded + ending)
      }
    }
    await verify(`Subject: Attachment\r\n${part('text/plain', 'binary')}notes\r`, 'notes\r')
    const multipart = (encoding: string, raw: string) => [
      'Subject: Multipart', 'Content-Type: multipart/mixed; boundary=b', '', '--b', 'Content-Type: text/plain', '',
      'Body text', '--b', `${part('text/plain', encoding)}${raw}`, '--b--', '',
    ].join('\r\n')
    for (const ending of ['', '\r', '\r\n']) {
      await verify(multipart('7bit', 'notes').trimEnd() + ending, 'notes', 'Body text')
    }
    for (const newline of ['\n', '\r\n', '\r\r\n']) {
      await verify(multipart('7bit', 'notes').replaceAll('\r\n', newline), 'notes', 'Body text')
      await verify(multipart('binary', 'notes\r').replaceAll('\r\n', newline), 'notes\r', 'Body text')
      const withPreamble = multipart('binary', 'notes\r').replace('\r\n\r\n--b', '\r\n\r\nPreamble\r\n--b').replaceAll('\r\n', newline)
      for (const suffix of ['\n', '\r\n', '\r\r\n']) {
        await verify(withPreamble.replace(`Preamble${newline}--b${newline}`, `Preamble${newline}--b${suffix}`), 'notes\r', 'Body text')
      }
    }
    const attachmentHeaders = part('text/plain', 'binary')
    const lfHeaders = attachmentHeaders.replaceAll('\r\n', '\n')
    const crlfBoundaries = multipart('binary', 'notes').replace(attachmentHeaders, lfHeaders)
    await verify(crlfBoundaries, 'notes', 'Body text')
    await verify(crlfBoundaries.trimEnd(), 'notes', 'Body text')
    const lfBoundaries = multipart('binary', 'notes\r').replaceAll('\r\n', '\n').replace(lfHeaders, attachmentHeaders)
    await verify(lfBoundaries, 'notes\r', 'Body text')
    const lfSecondOpening = multipart('binary', 'notes').replace(`\r\n--b\r\n${attachmentHeaders}`, `\r\n--b\n${attachmentHeaders}`)
    await verify(lfSecondOpening, 'notes', 'Body text')
    for (const payload of ['notes', 'notes\r']) {
      const throughClosing = multipart('binary', payload).trimEnd()
      await verify(throughClosing, payload, 'Body text')
      for (const suffix of ['\n', '\r\n', '\r\r\n']) {
        await verify(`${throughClosing}${suffix}Ignored epilogue`, payload, 'Body text')
      }
    }
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('an email read refused by the bounded queue can be retried without changing the file', async () => {
  const { base, root } = await fixture()
  try {
    await writeFile(join(root, 'queue.eml'), 'Subject: Queue\r\n\r\nBody\r\n')
    const results = await Promise.all(Array.from({ length: 16 }, () => readFileView(root, 'queue.eml')))
    assert.ok(results.some(result => result.status === 'busy'))
    const retried = await readFileView(root, 'queue.eml')
    assert.ok(retried.status === 'ok' && retried.kind === 'eml' && retried.email)
    assert.equal(retried.email.subject, 'Queue')
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('staged attachments are read-only, marked where supported, and cleaned on launch failure or expiry', async () => {
  const { base } = await fixture()
  try {
    const data = { extension: 'txt', bytes: bytes('notes') } as const
    let launched = ''
    await openStagedEmailAttachment(base, data, async path => {
      launched = path
      assert.equal(await readFile(path, 'utf8'), 'notes')
      assert.equal((await stat(path)).mode & 0o222, 0)
      if (process.platform === 'win32') assert.match(await readFile(`${path}:Zone.Identifier`, 'utf8'), /ZoneId=3/)
      if (process.platform === 'darwin') assert.match(execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', path], { encoding: 'utf8' }), /Copilot CLI Desktop/)
      return ''
    })
    assert.ok(launched.endsWith('attachment.txt'))
    await assert.rejects(openStagedEmailAttachment(base, data, async () => 'Launch failed'), /Launch failed/)
    await assert.rejects(openStagedEmailAttachment(base, data, async () => { throw new Error('Authorization revoked') }), /Authorization revoked/)
    assert.equal(await pruneEmailAttachments(base), 1, 'failed launches leave no staged copy')
    assert.equal(await pruneEmailAttachments(base, Date.now() + 25 * 60 * 60 * 1_000), 0)
    await assert.rejects(readFile(launched), { code: 'ENOENT' })
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('the staging cap can make room after the grace period while keeping recently opened copies', async () => {
  const { base } = await fixture()
  try {
    const root = join(base, 'email-attachments')
    await mkdir(root, { mode: 0o700 })
    const names = Array.from({ length: 24 }, (_, index) => `attachment-${String(index).padStart(6, '0')}`)
    for (const name of names) await mkdir(join(root, name), { mode: 0o700 })
    const data = { extension: 'txt', bytes: bytes('notes') } as const
    await assert.rejects(openStagedEmailAttachment(base, data, async () => ''), /opened recently/)
    const older = new Date(Date.now() - 11 * 60 * 1_000)
    await utimes(join(root, names[0]!), older, older)
    await openStagedEmailAttachment(base, data, async () => '')
    const retained = await readdir(root)
    assert.equal(retained.length, 24)
    assert.ok(!retained.includes(names[0]!))
    assert.ok(names.slice(1).every(name => retained.includes(name)))
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('a saved path is kept only when it stays under its root', () => {
  assert.equal(normalizeRelativePath('src\\app.ts'), 'src/app.ts')
  assert.equal(normalizeRelativePath('./src//app.ts'), 'src/app.ts')
  for (const unsafe of ['../app.ts', 'src/../../app.ts', '/etc/passwd', 'C:\\Windows\\win.ini', 'C:/x', '\\\\server\\share\\x', '', '.', 'a\0b', 7, null]) {
    assert.equal(normalizeRelativePath(unsafe), null, String(unsafe))
  }
})

test('programs and scripts are never offered Open with default app', () => {
  for (const name of ['tool.exe', 'setup.MSI', 'run.bat', 'go.ps1', 'x.lnk', 'page.html', 'logo.svg', 'a.jar', 'build.sh', 'app.py', 'Makefile', 'runme']) assert.equal(canOpenWithDefaultApp(name), false, name)
  for (const name of ['report.pdf', 'notes.docx', 'photo.png', 'data.csv', 'readme.md', 'archive.zip']) assert.equal(canOpenWithDefaultApp(name), true, name)
})

test('launcher formats stay readable but cannot be opened by the default app', async () => {
  const { base, root } = await fixture()
  try {
    for (const ext of ['msc', 'terminal', 'tool', 'fileloc', 'inetloc', 'jnlp', 'iqy', 'library-ms']) {
      const name = 'notes.txt.' + ext.toUpperCase()
      assert.equal(canOpenWithDefaultApp('notes.' + ext), false, ext)
      await writeFile(join(root, name), 'inert text')
      const file = await readFileView(root, name)
      assert.ok(file.status === 'ok' && file.kind === 'text' && file.text === 'inert text', name)
      assert.equal(file.openable, false, name)
      assert.equal(await fileOpenable(root, name), null, name)
    }
    const text = 'notes.msc.txt'
    await writeFile(join(root, text), 'plain text')
    assert.equal(await fileOpenable(root, text), join(root, text))
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('the shell gate rejects ambiguous suffixes', () => {
  for (const name of ['notes.txt.MsC', 'notes.msc.', 'notes.msc ', 'notes.msc\t', 'run.bat.', 'run.bat . ']) {
    assert.equal(canOpenWithDefaultApp(name), false, name)
  }
  if (process.platform === 'win32') assert.equal(canOpenWithDefaultApp('notes.msc::$DATA'), false)
})

test('a replacement with the same size and timestamp invalidates the displayed file revision', async () => {
  const { base, root } = await fixture()
  try {
    const path = join(root, 'report.txt')
    const timestamp = new Date('2026-11-28T15:00:00Z')
    await writeFile(path, 'before')
    await utimes(path, timestamp, timestamp)
    const before = await readFileView(root, 'report.txt')
    assert.ok(before.status === 'ok')
    await rename(path, path + '.old')
    await writeFile(path, 'edited')
    await utimes(path, timestamp, timestamp)
    const after = await readFileView(root, 'report.txt', before.revision)
    assert.ok(after.status === 'ok' && after.kind === 'text')
    assert.equal(after.text, 'edited')
    assert.notEqual(after.revision, before.revision)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('a text link cannot hide a blocked target even when a rename preserves size and mtime', async t => {
  const { base, root } = await fixture()
  try {
    const alias = join(root, 'alias.txt')
    const target = join(root, 'notes.txt')
    const blocked = join(root, 'notes.msc')
    await writeFile(target, 'inert text')
    try { await symlink(target, alias, 'file') } catch (error) {
      if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
      t.skip('Creating file symlinks requires Developer Mode or permission on Windows')
      return
    }
    const before = await readFileView(root, 'alias.txt')
    assert.ok(before.status === 'ok' && before.openable)
    await rm(alias)
    await rename(target, blocked)
    await symlink(blocked, alias, 'file')
    const after = await readFileView(root, 'alias.txt', before.revision)
    assert.ok(after.status === 'ok' && after.kind === 'text' && !after.openable)
    assert.equal(await fileOpenable(root, 'alias.txt'), null)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('one tab key per file: spellings of one file share it, files that differ only by case do not', async () => {
  assert.equal(fileTabKey(join('C:', 'repo'), 'src/app.ts'), fileTabKey(join('C:', 'repo', '.'), 'src/app.ts'))
  assert.notEqual(fileTabKey(join('C:', 'repo'), 'src/app.ts'), fileTabKey(join('C:', 'repo-worktree'), 'src/app.ts'), 'the same path in two worktrees is two files')
  assert.notEqual(fileTabKey(join('C:', 'repo'), 'Example.ts'), fileTabKey(join('C:', 'repo'), 'example.ts'), 'the key itself never folds case')
  const { base, root } = await fixture()
  try {
    const key = async (path: string): Promise<string> => {
      const resolved = await resolveInRoot(root, path)
      assert.ok(resolved.ok, path)
      return fileTabKey(root, resolved.canonical)
    }
    await writeFile(join(root, 'Example.ts'), 'upper\n')
    await writeFile(join(root, 'example.ts'), 'lower\n')
    await mkdir(join(root, 'real'))
    await writeFile(join(root, 'real', 'note.txt'), 'note\n')
    await symlink(join(root, 'real'), join(root, 'alias'), 'junction')
    const names = await readdir(root)
    assert.equal(await key('./docs//readme.md'), await key('docs/readme.md'))
    assert.equal(await key('alias/note.txt'), await key('real/note.txt'), 'a path through a link is the file it leads to')
    if (['Example.ts', 'example.ts'].every(name => names.includes(name))) {
      // The file system tells the two names apart: two files, two tabs.
      assert.notEqual(await key('Example.ts'), await key('example.ts'))
    } else {
      // It does not: any spelling is the one file, under the name the file system gives it.
      assert.equal(await key('EXAMPLE.TS'), await key('example.ts'))
      assert.equal(await key('DOCS/README.MD'), await key('docs/readme.md'))
      assert.equal((await resolveInRoot(root, 'DOCS/README.MD') as { canonical: string }).canonical, 'docs/readme.md')
    }
    assert.equal(await isSameFolder(root, join(root, 'docs', '..')), true)
    assert.equal(await isSameFolder(join(root, 'alias'), join(root, 'real')), true)
    assert.equal(await isSameFolder(root, join(root, 'docs')), false)
    assert.equal(await isSameFolder(root, join(root, 'app.ts')), false, 'a file is not a folder')
    assert.equal(await isSameFolder(root, join(base, 'gone')), false)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('a clicked path belongs to the first root that holds it', async () => {
  const { base, root, outside } = await fixture()
  try {
    assert.deepEqual(locateInRoots([root], join(root, 'docs', 'readme.md')), { root, path: 'docs/readme.md' })
    assert.equal(locateInRoots([root], join(outside, 'secret.txt')), null)
    assert.deepEqual(locateInRoots([root], root), { root, path: '' }, 'the root itself is found, with no path: it can be revealed')
    assert.deepEqual(locateInRoots([root], join(root, 'docs', '..')), { root, path: '' })
    assert.equal(locateInRoots([root], `${root}-other${join('/', 'a.txt')}`), null, 'a folder whose name only starts like the root is outside it')
    const nested = join(root, 'docs')
    assert.deepEqual(locateInRoots([nested, root], join(root, 'docs', 'readme.md')), { root: nested, path: 'readme.md' })
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('a file is read only when it is really inside its root', async () => {
  const { base, root, outside } = await fixture()
  try {
    assert.deepEqual(await resolveInRoot(root, 'app.ts'), { ok: true, absolute: join(root, 'app.ts'), canonical: 'app.ts' })
    assert.deepEqual(await resolveInRoot(root, '../outside/secret.txt'), { ok: false, reason: 'outside' })
    assert.deepEqual(await resolveInRoot(root, 'nope.txt'), { ok: false, reason: 'missing' })
    assert.deepEqual(await resolveInRoot(join(base, 'gone'), 'app.ts'), { ok: false, reason: 'root-missing' })
    // A link inside the root that leads out of it: the path looks inside, the file is not.
    await symlink(outside, join(root, 'escape'), 'junction')
    assert.deepEqual(await resolveInRoot(root, 'escape/secret.txt'), { ok: false, reason: 'outside' })
    assert.deepEqual(await readFileView(root, 'escape/secret.txt'), { status: 'outside' })
    assert.equal(await readFileAsset(root, 'docs/readme.md', '../escape/secret.png'), null)
    // A root that is itself reached through a link still works.
    await symlink(root, join(base, 'linked-root'), 'junction')
    assert.deepEqual(await resolveInRoot(join(base, 'linked-root'), 'app.ts'), { ok: true, absolute: join(base, 'linked-root', 'app.ts'), canonical: 'app.ts' })
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('a link swapped while the file is being opened cannot get a file outside the root read', async () => {
  const { base, root, outside } = await fixture()
  try {
    await mkdir(join(root, 'real'))
    await writeFile(join(root, 'real', 'note.txt'), 'inside the workspace\n')
    await writeFile(join(outside, 'note.txt'), 'outside the workspace\n')
    const link = join(root, 'swap')
    const point = async (target: string): Promise<void> => { await rm(link, { recursive: true, force: true }); await symlink(target, link, 'junction') }
    await point(join(root, 'real'))
    const still = await readFileView(root, 'swap/note.txt')
    assert.ok(still.status === 'ok' && still.kind === 'text' && still.text === 'inside the workspace\n', 'a link that stays inside the root is read')

    // The path is inside the root when it is checked, outside when it is opened, and inside again when it is checked
    // once more. Only the open file can tell: it is not the file the path now names.
    const swapped = await readFileView(root, 'swap/note.txt', null, { beforeOpen: () => point(outside), afterOpen: () => point(join(root, 'real')) })
    assert.deepEqual(swapped, { status: 'outside' })
    // Outside when opened and still outside afterwards.
    await point(join(root, 'real'))
    assert.deepEqual(await readFileView(root, 'swap/note.txt', null, { beforeOpen: () => point(outside) }), { status: 'outside' })
    // Inside when opened, outside afterwards. The open file is still the one inside the root. Linux can see that from
    // the open file itself and reads it; elsewhere the path no longer leads to the open file, so nothing is read.
    // Either way no byte from outside the root is returned.
    await point(join(root, 'real'))
    const late = await readFileView(root, 'swap/note.txt', null, { afterOpen: () => point(outside) })
    if (process.platform === 'linux') assert.ok(late.status === 'ok' && late.kind === 'text' && late.text === 'inside the workspace\n')
    else assert.deepEqual(late, { status: 'outside' })
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('a folder is inside another by what it is, not by how its name is spelled', async () => {
  const { base, root, outside } = await fixture()
  try {
    assert.equal(await isInsideFolder(join(root, 'docs', 'img', 'logo.png'), root), true)
    assert.equal(await isInsideFolder(join(root, 'app.ts'), root), true)
    assert.equal(await isInsideFolder(join(outside, 'secret.txt'), root), false)
    assert.equal(await isInsideFolder(root, root), false, 'a folder is not inside itself')
    assert.equal(await isInsideFolder(join(root, 'app.ts'), join(base, 'gone')), false)
    await mkdir(`${root}-other`)
    await writeFile(join(`${root}-other`, 'a.txt'), 'x')
    assert.equal(await isInsideFolder(join(`${root}-other`, 'a.txt'), root), false)
    // Where the file system tells names apart by case, "Workspace" is another folder than "workspace", even on a
    // platform (macOS) where names are usually compared without case.
    await mkdir(join(base, 'Workspace')).catch(() => undefined)
    if ((await readdir(base)).includes('Workspace')) {
      await writeFile(join(base, 'Workspace', 'app.ts'), 'the other folder\n')
      assert.equal(await isInsideFolder(join(base, 'Workspace', 'app.ts'), root), false)
      assert.deepEqual(await resolveInRoot(root, '../Workspace/app.ts'), { ok: false, reason: 'outside' })
    }
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('a named pipe where the file was does not leave the read waiting', { skip: process.platform === 'win32' }, async () => {
  const { base, root } = await fixture()
  try {
    execFileSync('mkfifo', [join(root, 'pipe.txt')])
    const result = await Promise.race([readFileView(root, 'pipe.txt'), new Promise<'waiting'>(done => setTimeout(() => done('waiting'), 3_000).unref())])
    assert.deepEqual(result, { status: 'missing' })
    assert.equal(await Promise.race([readFileAsset(root, 'docs/readme.md', '../pipe.txt'), new Promise<'waiting'>(done => setTimeout(() => done('waiting'), 3_000).unref())]), null)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('a read takes memory for the file, not for the limit, and still sees a file that grew', async () => {
  const { base, root } = await fixture()
  try {
    await writeFile(join(root, 'icon.png'), Buffer.concat([PNG, Buffer.alloc(200_000)]))
    const opened = await openInRoot(root, 'icon.png')
    assert.ok(opened.ok)
    try {
      const bytes = await readOpened(opened.file, FILE_ASSET_LIMIT)
      assert.equal(bytes.length, PNG.length + 200_000)
      assert.ok(bytes.buffer.byteLength <= bytes.length + 1, `a ${bytes.length}-byte file was read into a ${bytes.buffer.byteLength}-byte buffer`)
    } finally { await opened.file.handle.close() }

    await writeFile(join(root, 'grows.log'), 'a'.repeat(10_000))
    const growing = await openInRoot(root, 'grows.log')
    assert.ok(growing.ok)
    try {
      await appendFile(join(root, 'grows.log'), 'b'.repeat(50_000))
      assert.equal((await readOpened(growing.file, 1_000_000)).length, 60_000, 'bytes written after the size was taken are read too')
      assert.equal((await readOpened(growing.file, 20_000)).length, 20_001, 'and never more than one byte past the limit')
    } finally { await growing.file.handle.close() }
    assert.deepEqual(await openInRoot(root, 'docs'), { ok: false, reason: 'directory' })
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('reading a file gives its view, and nothing when it has not changed', async () => {
  const { base, root } = await fixture()
  try {
    const text = await readFileView(root, 'app.ts')
    assert.ok(text.status === 'ok' && text.kind === 'text')
    assert.equal(text.text, 'export const answer = 42\n')
    assert.equal(text.language, 'typescript')
    assert.equal(text.path, join(root, 'app.ts'))
    assert.equal(text.openable, true)
    assert.deepEqual(await readFileView(root, 'app.ts', text.revision), { status: 'unchanged' })
    assert.equal((await readFileView(root, 'app.ts', 'another revision')).status, 'ok')
    // Two versions of the same size saved inside one millisecond are still two versions.
    await writeFile(join(root, 'quick.txt'), 'one')
    await utimes(join(root, 'quick.txt'), 1_700_000_000.0002, 1_700_000_000.0002)
    const one = await readFileView(root, 'quick.txt')
    assert.ok(one.status === 'ok' && one.kind === 'text')
    await writeFile(join(root, 'quick.txt'), 'two')
    await utimes(join(root, 'quick.txt'), 1_700_000_000.0008, 1_700_000_000.0008)
    const two = await readFileView(root, 'quick.txt', one.revision)
    assert.ok(two.status === 'ok' && two.kind === 'text' && two.text === 'two', 'the second version is read, not taken for the first')
    assert.equal(Math.trunc(one.mtimeMs), Math.trunc(two.mtimeMs), 'the two times differ by less than a millisecond')

    const markdown = await readFileView(root, 'docs/readme.md')
    assert.ok(markdown.status === 'ok' && markdown.kind === 'markdown')
    const image = await readFileView(root, 'docs/img/logo.png')
    assert.ok(image.status === 'ok' && image.kind === 'image')
    assert.equal(image.dataUrl, `data:image/png;base64,${PNG.toString('base64')}`)

    assert.deepEqual(await readFileView(root, 'docs'), { status: 'directory' })
    assert.deepEqual(await readFileView(root, 'missing.txt'), { status: 'missing' })

    await writeFile(join(root, 'data.bin'), Buffer.from([1, 2, 0, 3]))
    const binary = await readFileView(root, 'data.bin')
    assert.ok(binary.status === 'ok' && binary.kind === 'other' && binary.reason === 'binary')
    // A file with no viewer is only ever revealed, whatever its name says, on the card and in the main process alike.
    await writeFile(join(root, 'archive.zip'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]))
    const archive = await readFileView(root, 'archive.zip')
    assert.ok(archive.status === 'ok' && archive.kind === 'other' && archive.openable === false)
    assert.equal(binary.openable, false)
    assert.equal(await fileOpenable(root, 'archive.zip'), null)
    assert.equal(await fileOpenable(root, 'app.ts'), join(root, 'app.ts'))
    assert.equal(await fileOpenable(root, 'docs/img/logo.png'), join(root, 'docs', 'img', 'logo.png'))
    assert.equal(await fileOpenable(root, 'missing.txt'), null)

    await writeFile(join(root, 'big.log'), 'x')
    await truncate(join(root, 'big.log'), FILE_TEXT_LIMIT)
    await writeFile(join(root, 'big.log'), 'y'.repeat(FILE_TEXT_LIMIT))
    assert.equal((await readFileView(root, 'big.log')).status, 'ok')
    await writeFile(join(root, 'big.log'), 'y'.repeat(FILE_TEXT_LIMIT + 1))
    const large = await readFileView(root, 'big.log')
    assert.ok(large.status === 'ok' && large.kind === 'other' && large.reason === 'too-large', 'one byte over the limit is not read')
    await writeFile(join(root, 'huge.png'), PNG)
    await truncate(join(root, 'huge.png'), FILE_IMAGE_LIMIT + 1)
    const huge = await readFileView(root, 'huge.png')
    assert.ok(huge.status === 'ok' && huge.kind === 'other' && huge.reason === 'too-large')

    await writeFile(join(root, 'run.ps1'), 'Write-Host hi\n')
    const script = await readFileView(root, 'run.ps1')
    assert.ok(script.status === 'ok' && script.kind === 'text' && script.openable === false)
    assert.equal(await fileOpenable(root, 'run.ps1'), null, 'a script is shown as text but never started')
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('a Markdown picture is served only when it is a local picture under the same root', async () => {
  const { base, root } = await fixture()
  try {
    const expected = `data:image/png;base64,${PNG.toString('base64')}`
    assert.equal(await readFileAsset(root, 'docs/readme.md', 'img/logo.png'), expected)
    assert.equal(await readFileAsset(root, 'docs/readme.md', './img/logo.png?raw=true#x'), expected)
    assert.equal(await readFileAsset(root, 'docs/readme.md', '/docs/img/logo.png'), expected, 'a leading slash starts at the root')
    assert.equal(await readFileAsset(root, 'docs/readme.md', 'img%2Flogo.png'), expected)
    assert.equal(await readFileAsset(root, 'docs/readme.md', '../app.ts'), null, 'not a picture')
    assert.equal(await readFileAsset(root, 'docs/readme.md', '../../outside/secret.png'), null, 'outside the root')
    for (const href of ['https://example.com/a.png', '//example.com/a.png', 'file:///C:/Windows/x.png', 'data:image/png;base64,AAAA', 'C:\\Windows\\x.png', 'img/missing.png', '%E0%A4%A', '']) {
      assert.equal(await readFileAsset(root, 'docs/readme.md', href), null, href)
    }
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('a watched file reports edits, a save by rename, and coming back after its folder was removed', async () => {
  const { base, root } = await fixture()
  const seen: string[] = []
  const watchers = new FileWatchers(id => seen.push(id), 40, 60)
  const settle = async (count: number, label: string): Promise<void> => {
    for (let waited = 0; waited < 5_000 && seen.length < count; waited += 20) await new Promise(done => setTimeout(done, 20))
    assert.ok(seen.length >= count, label)
    // Let the burst of events one save makes finish, so the next step starts clean.
    await new Promise(done => setTimeout(done, 150))
    seen.length = 0
  }
  try {
    await mkdir(join(root, 'notes'))
    const file = join(root, 'notes', 'plan.md')
    await writeFile(file, 'one\n')
    // Some systems report changes made just before the watch began; let those pass before counting.
    await new Promise(done => setTimeout(done, 1_200))
    watchers.watch('tab', file)
    await new Promise(done => setTimeout(done, 400))
    seen.length = 0

    await writeFile(file, 'two\n')
    await settle(1, 'an edit in place')

    await writeFile(join(root, 'notes', 'other.md'), 'unrelated\n')
    await new Promise(done => setTimeout(done, 200))
    assert.deepEqual(seen, [], 'another file in the folder is not this file')

    await writeFile(`${file}.tmp`, 'three\n')
    await rename(`${file}.tmp`, file)
    await settle(1, 'a save that replaces the file')
    await writeFile(file, 'four\n')
    await settle(1, 'still watched after the file was replaced')

    await rm(join(root, 'notes'), { recursive: true, force: true })
    await settle(1, 'the folder was removed')
    await new Promise(done => setTimeout(done, 300))
    assert.deepEqual(seen, [], 'a missing folder is reported once, not again on every retry')
    await mkdir(join(root, 'notes'))
    await writeFile(file, 'five\n')
    await settle(1, 'the folder came back')

    watchers.unwatch('tab')
    assert.equal(watchers.has('tab'), false)
    await writeFile(file, 'six\n')
    await new Promise(done => setTimeout(done, 200))
    assert.deepEqual(seen, [], 'nothing is reported after the tab stops watching')
  } finally { watchers.stop(); await rm(base, { recursive: true, force: true }) }
})
