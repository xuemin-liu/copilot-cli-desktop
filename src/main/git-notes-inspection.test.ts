import assert from 'node:assert/strict'
import test from 'node:test'
import { WHOLE_FILE_CONTEXT } from './git-commands.js'
import { classifyPrivateKeyLines, MAX_RENDERED_LINES } from './git-diff-lines.js'
import { inspectNotesDiff } from './git-notes-inspection.js'
import { emptyResult, type GitRunResult } from './git-process.js'
import type { GitDiffView } from './git-types.js'

const headers = 'diff --git a/file b/file\nindex 1234567..7654321 100644\n--- a/file\n+++ b/file\n'
const changes = headers + '@@ -2,2 +2,2 @@ function name\n same\n-old\n+new\n'
const complete = headers + '@@ -1,4 +1,4 @@\n first\n same\n-old\n+new\n last\n\\ No newline at end of file\n'

function inspect(text: string, chunks: string | string[], options: {
  result?: Partial<GitRunResult>; controller?: AbortController; wholeFile?: boolean; untracked?: boolean
  view?: Partial<GitDiffView>; onRead?: () => void
} = {}) {
  const view: GitDiffView = {
    path: 'file', entryId: 'e1-1', kind: 'text', text, truncated: false, added: 1, deleted: 1, ...options.view,
  }
  return inspectNotesDiff(view, {
    root: '/repo', entry: { kind: options.untracked ? 'untracked' : 'changed', originalPath: null },
    signal: (options.controller ?? new AbortController()).signal,
    runner: { run: async request => {
      options.onRead?.()
      assert.equal(request.captureStdout, false)
      assert.equal(request.maxStdoutBytes, 8 * 1024 * 1024)
      assert.ok(request.args.includes('--cached') && request.args.includes('--unified=' + WHOLE_FILE_CONTEXT))
      request.onOutput?.('stderr', 'not part of the diff')
      for (const chunk of typeof chunks === 'string' ? [chunks] : chunks) request.onOutput?.('stdout', chunk)
      return emptyResult({ exitCode: 0, ...options.result })
    } },
  }, true, !!options.wholeFile)
}

test('streamed inspection matches independent old and new key classification across arbitrary chunk splits', async () => {
  const begin = '-----BEGIN RSA PRIVATE KEY-----'
  const end = '-----END RSA PRIVATE KEY-----'
  const rows = [
    ' safe', ' ' + begin, '-old', '-' + end, '+new', '+' + end + ' then ' + begin,
    ' shared', '+' + end, ' ', '', '-' + begin, ' shared again', '-' + end,
    '+' + begin + end, ' safe again', ' ' + begin, ' unterminated',
  ]
  const oldCount = rows.filter(row => !row.startsWith('+')).length
  const newCount = rows.filter(row => !row.startsWith('-')).length
  const diff = (headers + '@@ -1,' + oldCount + ' +1,' + newCount + ' @@\n' + rows.join('\n') + '\n').replaceAll('\n', '\r\n')
  const expected = classifyPrivateKeyLines(diff)
  assert.ok(expected.has('new:4') && expected.has('old:4'))
  for (const size of [1, 2, 7, 19, 64, diff.length]) {
    const chunks = []
    for (let i = 0; i < diff.length; i += size) chunks.push(diff.slice(i, i + size))
    const verified = await inspect(diff, chunks)
    assert.equal(verified.withheldReason, null)
    assert.deepEqual(new Set(verified.redactedKeys), expected)
  }
})

test('inspection matches suppressed blank context, no-newline markers, metadata and both orders of a rename', async () => {
  assert.equal((await inspect(changes, complete)).withheldReason, null)
  const blank = (text: string) => text.replace(' same\n', '\n')
  assert.equal((await inspect(blank(changes), blank(complete))).withheldReason, null)
  const mode = 'diff --git a/x b/x\nold mode 100644\nnew mode 100755\n'
  const add = 'diff --git a/a b/a\nnew file mode 100644\n--- /dev/null\n+++ b/a\n@@ -0,0 +1 @@\n+++i;\n\\ No newline at end of file\n'
  const del = 'diff --git a/z b/z\ndeleted file mode 100644\n--- a/z\n+++ /dev/null\n@@ -1 +0,0 @@\n---i;\n'
  for (const text of [mode, add + del, del + add]) assert.equal((await inspect(text, text)).withheldReason, null)
  const binary = 'diff --git a/b b/b\nnew file mode 100644\nindex 0000000..1234567\nBinary files /dev/null and b/b differ\n'
  for (const mixed of [binary + del, del + binary]) {
    assert.equal((await inspect(mixed, mixed)).withheldReason, null)
    assert.equal((await inspect(mixed, mixed.replace('b/b differ', 'b/y differ'))).withheldReason, 'snapshot-mismatch')
  }
  // A staged copy plus an edit to its source has two new sides, even when both reads agree.
  assert.equal((await inspect(add + changes, add + complete)).withheldReason, 'ambiguous-lines')
  assert.equal((await inspect(add + add, add + add)).withheldReason, 'ambiguous-lines')
})

test('a complete whole or untracked view is its own input, and the panel display cap still withholds partial views', async () => {
  let reads = 0
  const onRead = () => { reads++ }
  const whole = complete.replace(' first', ' -----BEGIN PRIVATE KEY-----')
  const untracked = '--- /dev/null\n+++ b/file\n@@ -0,0 +1,2 @@\n+-----BEGIN PRIVATE KEY-----\n+payload\n'
  for (const [text, options] of [[whole, { wholeFile: true }], [untracked, { untracked: true }]] as const) {
    const result = await inspect(text, '', { ...options, onRead })
    assert.equal(result.withheldReason, null)
    assert.deepEqual(new Set(result.redactedKeys), classifyPrivateKeyLines(text))
  }
  for (const wholeFile of [true, false]) {
    const result = await inspect(whole, '', { wholeFile, onRead, view: { truncated: true } })
    assert.equal(result.withheldReason, wholeFile ? 'whole-file-truncated' : 'diff-truncated')
    const clipped = await inspect(untracked, '', { untracked: true, wholeFile, onRead, view: { truncated: true } })
    assert.equal(clipped.withheldReason, 'diff-truncated')
    const oversized = await inspect('', '', { untracked: true, wholeFile, onRead, view: { kind: 'too-large', truncated: true } })
    assert.equal(oversized.withheldReason, null)
    assert.equal(oversized.truncated, true)
  }
  assert.equal(reads, 0)
})

test('headers, context, coordinates, hunk counts and all changes must match even after the last rendered row', async () => {
  for (const other of [
    '', headers, complete.replace('1234567', '1234568'), complete.replace(' same', ' different'),
    complete.replace('+new', '+different'), complete.replace('-old', 'malformed'),
    complete.replace('1,4', '1,5'), complete.replace(' first\n', ''),
    complete.replace(' first\n same', ' same\n first'), complete + '+extra\n',
  ]) {
    assert.equal((await inspect(changes, other)).withheldReason, 'snapshot-mismatch', other)
  }
  assert.equal((await inspect(changes.replace('2,2', '2,3'), complete)).withheldReason, 'snapshot-mismatch')
  assert.equal((await inspect(changes, 'diff --cc file\n')).withheldReason, 'combined-diff')
  assert.equal((await inspect(changes, complete.replace('1,4', '5,4'))).withheldReason, 'whole-file-truncated')
  const long = headers + '@@ -0,0 +1,4102 @@\n+-----BEGIN PRIVATE KEY-----\n' + '+payload\n'.repeat(4100) + '+tail\n'
  const verified = await inspect(long, long)
  assert.equal(verified.withheldReason, null)
  assert.equal(verified.redactedKeys.length, MAX_RENDERED_LINES - 5)
  assert.equal((await inspect(long, long.replace('+tail', '+other'))).withheldReason, 'snapshot-mismatch')
})

test('inspection failures are sticky even when Git exits successfully and sends late data', async () => {
  for (const result of [{ exitCode: 1 }, { timedOut: true }, { cancelled: true }]) {
    assert.equal((await inspect(changes, complete, { result })).withheldReason, 'unavailable')
  }
  assert.equal((await inspect(changes, complete, { result: { stdoutTruncated: true } })).withheldReason, 'whole-file-truncated')
  assert.equal((await inspect(changes, complete, { onRead() { throw new Error('read failed') } })).withheldReason, 'unavailable')
  assert.equal((await inspect(changes, ['bad row\n', complete])).withheldReason, 'snapshot-mismatch')
  const controller = new AbortController()
  await assert.rejects(inspect(changes, complete, { controller, onRead: () => controller.abort() }), /Cancelled/)
  const wide = 'x'.repeat(512 * 1024)
  for (const chunks of [[wide, 'xx', complete], [wide + 'x\n'], ['x'.repeat(8 * 1024 * 1024 + 1)]]) {
    assert.equal((await inspect(changes, chunks)).withheldReason, 'whole-file-truncated')
  }
  const tall = headers + '@@ -1,1000000 +1,1000000 @@\n' + ' \n'.repeat(WHOLE_FILE_CONTEXT)
  assert.equal((await inspect(tall, '', { wholeFile: true })).withheldReason, 'whole-file-truncated')
})
