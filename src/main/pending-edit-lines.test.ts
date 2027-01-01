import assert from 'node:assert/strict'
import test from 'node:test'
import { changedLines } from '../renderer/pending-edit-lines.js'

test('the complete before/after text determines changed line numbers and visible labels', () => {
  assert.deepEqual(changedLines('orange\nlime\napple\n', 'orange\nplum\napple\n'), [
    { kind: 'Removed', number: 2, text: 'lime', ending: 'LF' },
    { kind: 'Added', number: 2, text: 'plum', ending: 'LF' },
  ])
  assert.deepEqual(changedLines('a\nx\na\nz', 'q\na\na\nb\nz').map(row => [row.kind, row.number, row.text]), [
    ['Added', 1, 'q'], ['Removed', 2, 'x'], ['Added', 4, 'b'],
  ])
})

test('line ending changes, empty lines, empty content and plain markup remain visible', () => {
  assert.deepEqual(changedLines('x\r\n', 'x'), [
    { kind: 'Removed', number: 1, text: 'x', ending: 'CRLF' },
    { kind: 'Added', number: 1, text: 'x', ending: 'No newline' },
  ])
  assert.deepEqual(changedLines('', '\n<img src=x>'), [
    { kind: 'Added', number: 1, text: '', ending: 'LF' },
    { kind: 'Added', number: 2, text: '<img src=x>', ending: 'No newline' },
  ])
  assert.deepEqual(changedLines('old', ''), [{ kind: 'Removed', number: 1, text: 'old', ending: 'No newline' }])
  assert.deepEqual(changedLines('same', 'same'), [])
})
