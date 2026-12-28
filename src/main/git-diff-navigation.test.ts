import assert from 'node:assert/strict'
import test from 'node:test'
import { MAX_RENDERED_LINES, numberDiffLines } from './git-diff-lines.js'
import { changeAtScroll, changeMarkers, diffChanges, markerTarget } from '../renderer/diff-navigation.js'

const changes = (lines: string[]) => diffChanges(numberDiffLines(lines.slice(0, MAX_RENDERED_LINES)))

test('one whole-file hunk has independent changes with old and new line ranges', () => {
  assert.deepEqual(changes([
    '--- a/x', '+++ b/x', '@@ -10,7 +20,6 @@', '+first', '+second', ' context',
    '---i', '-gone', '+++i', ' context', '-one', '-two', ' tail',
  ]), [
    { start: 3, end: 4, kind: 'addition', label: 'addition, new lines 20–21' },
    { start: 6, end: 8, kind: 'replacement', label: 'replacement, old lines 11–12, new line 23' },
    { start: 10, end: 11, kind: 'deletion', label: 'deletion, old lines 14–15' },
  ])
})

test('a no-newline annotation inside a replacement neither splits nor extends its range', () => {
  const marker = '\\ No newline at end of file'
  assert.deepEqual(changes(['@@ -5 +8 @@', '-before', marker, '+after', marker]), [
    { start: 1, end: 3, kind: 'replacement', label: 'replacement, old line 5, new line 8' },
  ])
  assert.deepEqual(changes(['@@ -1 +0,0 @@', '-removed', marker]), [
    { start: 1, end: 1, kind: 'deletion', label: 'deletion, old line 1' },
  ])
})

test('staged rename sections and separate hunks never join despite restarting or consecutive line numbers', () => {
  assert.deepEqual(changes([
    'diff --git a/new b/new', '+++ b/new', '@@ -0,0 +1,2 @@', '+a', '+b',
    'diff --git a/old b/old', '--- a/old', '@@ -1,2 +0,0 @@', '-a', '-b',
  ]).map(({ start, end, label }) => [start, end, label]), [
    [3, 4, 'addition, new lines 1–2'], [8, 9, 'deletion, old lines 1–2'],
  ])
  assert.equal(changes(['@@ -1 +0,0 @@', '-a', '@@ -2,0 +1 @@', '+b']).length, 2)
  assert.deepEqual(changes(['+unnumbered', '-outside', '@@@ -1 -1 +1 @@@', '++conflict', '--removed']), [])
  assert.deepEqual(changes(['old mode 100644', 'new mode 100755']), [])
  assert.deepEqual(changes(['@@ -1 +1 @@', ' same']), [])
})

test('only the displayed part of a capped or byte-truncated diff contributes destinations and ranges', () => {
  const context = Array<string>(MAX_RENDERED_LINES - 1).fill(' same')
  const hunk = '@@ -1,3999 +1,4001 @@'
  assert.deepEqual(changes([hunk, ...context, '+hidden', '+also hidden']), [])
  const partial = changes([hunk, ...context.slice(1), '+shown', '+hidden', ' same'])
  assert.deepEqual(partial, [{ start: 3999, end: 3999, kind: 'addition', label: 'addition, new line 3999' }])
  assert.equal(changes(['@@ -1,3 +1,3 @@', '-a', '-b'])[0]?.label, 'deletion, old lines 1–2')
})

const bounds = [
  { top: 10, bottom: 24 }, { top: 44, bottom: 60 }, { top: 350, bottom: 650 },
  { top: 930, bottom: 960 }, { top: 982, bottom: 996 },
]
const view = { clientHeight: 200, scrollHeight: 1000, scrollTop: 0 }

test('the first jump is explicit, and clamped or repeated jumps do not swallow the next real scroll', () => {
  assert.equal(changeAtScroll(bounds, view, null, true), -1)
  assert.equal(changeAtScroll(bounds, view, { index: -1, scrollTop: 0 }, true), -1)
  const firstPair = { index: 1, scrollTop: 0 }
  const lastPair = { index: 3, scrollTop: 800 }
  assert.equal(changeAtScroll(bounds, view, firstPair, false), 1)
  assert.equal(changeAtScroll(bounds, { ...view, scrollTop: 800 }, lastPair, false), 3)
  assert.equal(changeAtScroll(bounds, { ...view, scrollTop: 800 }, firstPair, false), 4)
  assert.equal(changeAtScroll(bounds, view, lastPair, false), 0)
  assert.equal(changeAtScroll(bounds, { ...view, scrollTop: 122 }, firstPair, false), 1)
  assert.equal(changeAtScroll(bounds, { ...view, scrollTop: 235 }, firstPair, false), 2)
  assert.equal(changeAtScroll(bounds, { ...view, scrollTop: 570 }, lastPair, false), 2)
})

test('an anchored resize keeps the requested visible change, but recalculates when it leaves the viewport', () => {
  const anchored = { ...view, scrollTop: 100, scrollHeight: 1100 }
  const shifted = bounds.map(({ top, bottom }) => ({ top: top + 100, bottom: bottom + 100 }))
  assert.equal(changeAtScroll(shifted, anchored, { index: 0, scrollTop: 0 }, true), 0)
  assert.equal(changeAtScroll(shifted, anchored, { index: 0, scrollTop: 0 }, false), 1)
  assert.equal(changeAtScroll(shifted, anchored, { index: 4, scrollTop: 800 }, true), 1)
})

test('proportional markers stay inside the track and every dense change is reachable by pointer', () => {
  const markers = changeMarkers(bounds, view)
  assert.equal(markers.length, 5)
  assert.ok(markers[2]!.top >= 62 && markers[2]!.top <= 70 && markers[2]!.bottom >= 122)
  const dense = Array.from({ length: 1999 }, (_, index) => ({ top: index * 34, bottom: index * 34 + 17 }))
  const track = { ...view, scrollHeight: 68000, clientHeight: 137 }
  const groups = changeMarkers(dense, track)
  assert.ok(groups.length <= 17)
  const reached: number[] = []
  let bottom = 0
  for (const group of groups) {
    assert.ok(group.top >= bottom && group.bottom > group.top && group.bottom <= track.clientHeight)
    bottom = group.bottom
    let current = -1
    for (let i = group.first; i <= group.last; i++) {
      current = markerTarget(group, current)
      reached.push(current)
    }
    assert.equal(markerTarget(group, current), group.first)
  }
  assert.deepEqual(reached, dense.map((_, index) => index))
  assert.deepEqual(changeMarkers(bounds, { ...view, clientHeight: 0 }), [])
})
