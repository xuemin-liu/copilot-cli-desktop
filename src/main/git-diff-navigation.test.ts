import assert from 'node:assert/strict'
import test from 'node:test'
import { MAX_RENDERED_LINES, numberDiffLines } from './git-diff-lines.js'
import { changeAtScroll, changeMarkers, diffChanges, markerTarget, selectedChange } from '../renderer/diff-navigation.js'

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
  const initial = changeAtScroll(bounds, view, null, true)
  assert.deepEqual(initial, { index: -1, scrollTop: 0, previous: 4, next: 0 })
  assert.deepEqual(changeAtScroll(bounds, view, initial, true), initial)
  const firstPair = selectedChange(bounds.length, 1, 0)
  const lastPair = selectedChange(bounds.length, 3, 800)
  assert.deepEqual(changeAtScroll(bounds, view, firstPair, false), { index: 1, scrollTop: 0, previous: 0, next: 2 })
  assert.deepEqual(changeAtScroll(bounds, { ...view, scrollTop: 800 }, lastPair, false), { index: 3, scrollTop: 800, previous: 2, next: 4 })
  assert.equal(changeAtScroll(bounds, { ...view, scrollTop: 800 }, firstPair, false).index, 4)
  assert.equal(changeAtScroll(bounds, view, lastPair, false).index, 0)
  assert.equal(changeAtScroll(bounds, { ...view, scrollTop: 235 }, firstPair, false).index, 2)
  assert.equal(changeAtScroll(bounds, { ...view, scrollTop: 570 }, lastPair, false).index, 2)
})

test('scrolling into unchanged lines preserves the adjacent destination in both directions', () => {
  assert.deepEqual(changeAtScroll([], view, null, true), { index: -1, scrollTop: 0, previous: -1, next: -1 })
  const edits = [500, 1500, 2500].map(top => ({ top, bottom: top + 20 }))
  const viewport = { ...view, scrollHeight: 3000 }
  let position = selectedChange(edits.length, 1, 1450)
  for (const [scrollTop, previous, next] of [
    [100, 2, 0], [300, 2, 0], [520, 0, 1], [600, 0, 1], [1300, 0, 1], [1600, 1, 2], [2800, 2, 0], [0, 2, 0],
  ] as const) {
    const scrolled = { ...viewport, scrollTop }
    position = changeAtScroll(edits, scrolled, position, false)
    assert.deepEqual(position, { index: -1, scrollTop, previous, next })
    assert.deepEqual(changeAtScroll(edits, scrolled, position, true), position)
  }
  // A change with even one pixel in view is visible. The nearer, off-screen change must not take its place.
  const partial = [{ top: 80, bottom: 99 }, { top: 299, bottom: 320 }]
  assert.equal(changeAtScroll(partial, { ...view, scrollTop: 100 }, position, false).index, 1)
  assert.equal(changeAtScroll(edits, { ...viewport, scrollTop: 519 }, position, false).index, 0)
})

test('an anchored resize keeps the requested visible change, but recalculates when it leaves the viewport', () => {
  const anchored = { ...view, scrollTop: 100, scrollHeight: 1100 }
  const shifted = bounds.map(({ top, bottom }) => ({ top: top + 100, bottom: bottom + 100 }))
  const first = selectedChange(bounds.length, 0, 0)
  assert.equal(changeAtScroll(shifted, anchored, first, true).index, 0)
  assert.equal(changeAtScroll(shifted, anchored, first, false).index, 1)
  assert.equal(changeAtScroll(shifted, anchored, selectedChange(bounds.length, 4, 800), true).index, 1)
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
