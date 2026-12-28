import assert from 'node:assert/strict'
import test from 'node:test'
import { dockedNeighbor, dockedReorder, latestToolsState, panelButtonLabel, panelTabs, removeToolTab, terminalEnvironmentLabel, toolWindowTabTitle, type ProjectTools, type ToolsState, type ToolTab } from './tool-tabs.js'

const tab = (id: string, detached = false, extra: Partial<ToolTab> = {}): ToolTab => ({ id, kind: 'browser', title: id, ...(detached ? { detached } : {}), ...extra })
const project = (tabs: ToolTab[], activeId: string | null, extra: Partial<ProjectTools> = {}): ProjectTools =>
  ({ profileId: 'p', browserProfileId: 'b', overrides: 'shared', tabs, activeId, visible: true, width: 420, ...extra })

test('a delayed tools action or initial read cannot undo a newer browser test notification', () => {
  const initial: ToolsState = { sequence: 1, global: { browserProfileId: 'g', overrides: 'shared', tabs: [] },
    projects: [project([tab('a'), tab('b')], 'b')], connections: [] }
  const running = { ...initial, sequence: 2, projects: [project([tab('a', false, { browserTest: { sessionId: 's1' } }), tab('b')], 'b')] }
  const stopped = { ...initial, sequence: 3 }
  assert.equal(latestToolsState(initial, running), running)
  assert.equal(latestToolsState(running, initial), running)
  assert.equal(latestToolsState(running, stopped), stopped)
  assert.equal(latestToolsState(stopped, running), stopped)
})

test('renaming a terminal cannot hide its environment or change its runtime distribution', () => {
  const host = tab('host', true, { kind: 'local', windowsShell: true, label: 'Build' })
  const guest = tab('guest', true, { kind: 'wsl', terminal: { distro: 'Ubuntu' }, label: 'Build' })
  assert.equal(toolWindowTabTitle(host, true), 'Build — Windows PowerShell')
  assert.equal(toolWindowTabTitle(guest, true), 'Build — WSL · Ubuntu')
  assert.equal(terminalEnvironmentLabel(guest, true, 'Debian'), 'WSL · Debian')
  assert.equal(terminalEnvironmentLabel(tab('ssh', true, { kind: 'ssh', terminal: { host: 'remote' } }), true), 'SSH · remote')
  assert.equal(guest.label, 'Build')
})

test('a popped-out tab hands the panel to its right neighbour, then its left, skipping windowed tabs', () => {
  const tabs = [tab('a'), tab('b'), tab('c', true), tab('d')]
  assert.equal(dockedNeighbor(tabs, 1, 'b'), 'd')
  assert.equal(dockedNeighbor(tabs, 3, 'd'), 'b')
  assert.equal(dockedNeighbor([tab('a', true), tab('b')], 1, 'b'), null)
  assert.equal(dockedNeighbor([tab('a')], 0, 'a'), null)
})

test('closing the selected tab never selects a tab whose page is in its own window', () => {
  const state = project([tab('a', true), tab('b'), tab('c', true), tab('d')], 'b')
  removeToolTab(state, 'b')
  assert.equal(state.activeId, 'd')
  assert.equal(state.visible, true)
  removeToolTab(state, 'd')
  assert.equal(state.activeId, null)
  assert.equal(state.visible, false, 'closing the last docked tab hides the panel')
})

test('a windowed page closing leaves the panel as it is', () => {
  const blank = project([tab('a', true)], null)
  removeToolTab(blank, 'a')
  assert.equal(blank.visible, true, 'the blank panel stays open')
  assert.equal(panelButtonLabel(blank), 'New tab')
  const docked = project([tab('a', true), tab('b')], 'b')
  removeToolTab(docked, 'a')
  assert.deepEqual([docked.activeId, docked.visible], ['b', true])
})

test('strip reorder indexes count docked tabs only', () => {
  const tabs = [tab('a'), tab('b', true), tab('c'), tab('d')]
  assert.deepEqual(dockedReorder(tabs, 0, 2), { id: 'a', beforeId: 'd' })
  assert.deepEqual(dockedReorder(tabs, 1, 0), { id: 'c', beforeId: 'a' })
  assert.equal(dockedReorder(tabs, 0, 3), null)
})

test('the panel button offers Show tabs while every tab is in its own window', () => {
  assert.equal(panelButtonLabel({ tabs: [tab('a', true)], visible: false }), 'Show tabs')
  assert.equal(panelButtonLabel({ tabs: [], visible: false }), 'New tab')
})

test('panelTabs orders global, workspace, and session tabs and omits global tabs in document panels', () => {
  const globalTabs = [tab('g1', false, { global: true }), tab('g2', false, { global: true })]
  const state = project([
    tab('s1', false, { ownerId: 'owner-1' }),
    tab('w1'),
    tab('s2', false, { ownerId: 'owner-2' }),
  ], 'w1', { ownerId: 'owner-1' })
  assert.deepEqual(panelTabs(state, globalTabs).map(t => t.id), ['g1', 'g2', 'w1', 's1'])
  const doc = project([tab('s1', false, { ownerId: 'owner-1' }), tab('w1')], 's1', { ownerId: 'owner-1', documentPanel: true })
  assert.deepEqual(panelTabs(doc, globalTabs).map(t => t.id), ['s1'])
})

test('closing the last local tab keeps the panel open and selects a remaining docked global tab', () => {
  const globalTabs = [tab('g1', false, { global: true })]
  const state = project([tab('w1')], 'w1')
  removeToolTab(state, 'w1', globalTabs)
  assert.equal(state.activeId, 'g1')
  assert.equal(state.visible, true)
  const detachedGlobal = [tab('g2', true, { global: true })]
  const onlyLocal = project([tab('w2')], 'w2')
  removeToolTab(onlyLocal, 'w2', detachedGlobal)
  assert.equal(onlyLocal.activeId, null)
  assert.equal(onlyLocal.visible, false)
})
