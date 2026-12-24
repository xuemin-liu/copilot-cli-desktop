import assert from 'node:assert/strict'
import test from 'node:test'
import { initialSelection, isRecentShortcut, pruneSelection, recentSessionIds, recordFocus } from '../renderer/recent-sessions.js'
import type { DesktopSessionTab } from './types.js'

test('only eligible foreground visits promote a tab, with unvisited tabs last', () => {
  const tabs = [
    { id: 'D', status: 'dormant' }, { id: 'A' }, { id: 'seat', tempReviewer: {
      seatId: 'seat', groupId: 'group', hostTabId: 'A', cli: 'claude', repository: 'repo', prLabel: 'PR', prNumber: 1, prUrl: null,
    } },
    { id: 'B', sideChat: true }, { id: 'C', reviewer: true }, { id: 'detached' },
  ] satisfies Partial<DesktopSessionTab>[]
  const open = recentSessionIds(tabs, ['detached'])
  assert.deepEqual(open, ['D', 'A', 'B', 'C'])
  let visits: string[] = []
  for (const current of ['A', 'B', 'A', 'C', 'C', 'seat', 'detached', null]) visits = recordFocus(visits, open, current)
  assert.deepEqual(visits, ['C', 'A', 'B'])
  const picker = initialSelection(visits, open, 'C', false)
  assert.deepEqual(picker, { ids: ['C', 'A', 'B', 'D'], selected: 'A' })
  assert.equal(initialSelection(visits, open, 'C', true).selected, 'D')
  assert.equal(initialSelection(visits, open, null, false).selected, 'C')
  assert.equal(initialSelection(visits, ['A'], 'A', false).selected, 'A')
  assert.equal(initialSelection(visits, [], null, false).selected, undefined)
})

test('an open picker only loses rows and preserves selection or takes the nearest survivor', () => {
  const start = { ids: ['C', 'A', 'B'], selected: 'A' }
  assert.equal(pruneSelection(start, ['B', 'C', 'A', 'D']), start)
  assert.deepEqual(pruneSelection(start, ['B', 'A']), { ids: ['A', 'B'], selected: 'A' })
  assert.deepEqual(pruneSelection(start, ['B', 'C']), { ids: ['C', 'B'], selected: 'B' })
  assert.deepEqual(pruneSelection(start, ['C']), { ids: ['C'], selected: 'C' })
  assert.deepEqual(pruneSelection(start, []), { ids: [], selected: undefined })
})

test('only Control plus Tab or Shift+Tab is claimed, never plain CLI keys, Cmd+Tab or composition', () => {
  const chord = { key: 'Tab', ctrlKey: true, getModifierState: () => false }
  const matches = (extra: Partial<KeyboardEvent>) => isRecentShortcut({ ...chord, ...extra } as KeyboardEvent)
  assert.ok(matches({}))
  assert.ok(matches({ shiftKey: true }))
  for (const extra of [{ ctrlKey: false }, { ctrlKey: false, shiftKey: true }, { key: 'c' }, { metaKey: true },
    { altKey: true }, { getModifierState: () => true }, { isComposing: true }, { keyCode: 229 }]) assert.ok(!matches(extra))
})
