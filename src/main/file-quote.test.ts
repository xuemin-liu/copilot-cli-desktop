import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { composeFileQuote, readFileQuote } from './file-quote.js'
import { decodeText, readFileView } from './file-view.js'
import { PromptDraft } from './session-name-sync.js'
import type { FileQuote } from './source-selection.js'

function request(excerpt: string, line = 1, column = 0): FileQuote {
  const lines = excerpt.split('\n')
  return {
    root: '', path: 'app.ts', revision: '', excerpt, target: { id: 't', processId: 1, lastSessionId: null },
    selection: { start: { line, column }, end: { line: line + lines.length - 1, column: lines.at(-1)!.length + (lines.length === 1 ? column : 0) } },
  }
}

test('partial logical source lines, blank rows, UTF-16 offsets, BOM, CR and end-of-file', () => {
  const text = decodeText(Buffer.from('\ufeff' + '\r\n'.repeat(41) + '😀start\r\n\t  middle\r\rend!'))
  const excerpt = 'start\n\t  middle\n\nend'
  assert.equal(composeFileQuote('src/a.ts', text, request(excerpt, 42, 2)),
    ['From src/a.ts:42–45', '```', excerpt, '```'].join('\n'))
  assert.match(composeFileQuote('a.ts', text, request('end!', 45)), /a\.ts:45\n/)
  assert.match(composeFileQuote('a.ts', text, request('start\n', 42, 2)), /a\.ts:42\n/)
  assert.throws(() => composeFileQuote('a.ts', text, request('other', 42, 2)), /changed/)
  assert.throws(() => composeFileQuote('a.ts', text, request('x', 0)), /changed/)
})

test('reject secret slices, unsafe controls and over-budget quotes without truncation', () => {
  assert.throws(() => composeFileQuote('src/.env.test', 'x', request('x')), /secret/)
  assert.throws(() => composeFileQuote('a', 'TOKEN=value', request('value', 1, 6)), /secret/)
  assert.throws(() => composeFileQuote('a', '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----', request('abc', 2)), /secret/)
  for (const text of ['\x1b[201~', '\x9b201~', '\x00']) assert.throws(() => composeFileQuote('a', text, request(text)), /control/)
  const long = 'a'.repeat(11_000)
  assert.throws(() => composeFileQuote('a', long, request(long)), /too long/)
})

test('append only to known ordinary drafts, including after another bracketed quote', () => {
  const draft = new PromptDraft()
  assert.ok(draft.canQuote)
  draft.note('Explain')
  draft.note('\x1b[200~\n\nFrom file\n\x1b[201~')
  assert.ok(draft.canQuote)
  draft.suppressContext()
  assert.equal(draft.canQuote, false)
  for (const keys of ['/help', ' !ls', 'ordinary\x1b[D', '\x1b[A', 'send\r', '\x1b[200~/run\x1b[201~']) {
    const other = new PromptDraft()
    other.note(keys)
    assert.equal(other.canQuote, false, keys)
  }
})

test('verify the current content against selected text even at matching revision, and restrict the real root', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'quote-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const root = join(base, 'project')
  await mkdir(root)
  await writeFile(join(root, 'app.ts'), 'hello')
  const file = await readFileView(root, 'app.ts')
  assert.ok(file.status === 'ok')
  const quote = { ...request('hello'), root, revision: file.revision }
  assert.match(await readFileQuote(root, root, quote), /From app.ts:1/)
  await assert.rejects(readFileQuote(root, root, { ...quote, excerpt: 'world' }), /changed/)
  await assert.rejects(readFileQuote(root, root, { ...quote, revision: 'old' }), /changed/)
  await assert.rejects(readFileQuote(base, base, quote), /workspace/)
  await assert.rejects(readFileQuote(root, base, quote), /workspace/)
  await mkdir(join(root, '.git'))
  await assert.rejects(readFileQuote(base, base, { ...quote, root: base, path: 'project/app.ts' }), /nested/)
  await symlink(root, join(base, 'linked'), 'junction')
  const alias = join(base, 'linked')
  const linked = await readFileView(alias, 'app.ts')
  assert.ok(linked.status === 'ok')
  assert.match(await readFileQuote(alias, alias, { ...quote, root: alias, revision: linked.revision }), /From app.ts:1/)
  await assert.rejects(readFileQuote(base, base, { ...quote, root: base, path: 'linked/app.ts' }), /Links/)
})
