import assert from 'node:assert/strict'
import test from 'node:test'
import type { ItemMenuEntry } from './native-item-menu.js'
import type { DesktopSessionTab } from './types.js'
import { matchesSessionId, sessionActions, sessionMenu, workspaceActions, workspaceMenu } from '../renderer/sidebar-menus.js'

type Row = Parameters<typeof sessionActions>[0]
const ID = '11111111-2222-4333-8444-555555555555'
const tab: Row = { status: 'running', remote: false, lastSessionId: ID }
const ALL = { popOut: true, switchAgent: true, showLog: true }
const labels = (entries: ItemMenuEntry[]): string[] => entries.map(entry => 'separator' in entry ? '-' : entry.enabled ? entry.label : `(${entry.label})`)
const session = (changes: Partial<Row> = {}, can = ALL): string[] => {
  const row = { ...tab, ...changes }
  return labels(sessionMenu(row, sessionActions(row, can)))
}
const reviewer = { groupId: 'g', hostTabId: null } as unknown as NonNullable<DesktopSessionTab['tempReviewer']>

test('a session menu offers what the session can do', () => {
  assert.deepEqual(session(), ['Rename…', 'Copy session ID', 'Show session log', '-',
    'Open in new window', 'Switch AI agent…', 'Restart session', 'Unload session', '-', 'Close session…'])
  assert.deepEqual(session({ status: 'dormant' }), ['Rename…', 'Copy session ID', 'Show session log', '-',
    'Open in new window', 'Switch AI agent…', 'Restart session', '-', 'Close session…'])
  for (const status of ['starting', 'stopping'] as const) {
    assert.deepEqual(session({ status }).slice(4, 8), ['Open in new window', '(Switch AI agent…)', '(Restart session)', '(Unload session)'])
  }
  for (const changes of [{ moveOnResume: true }, { otherCliBlocked: [] }, { folderMissing: {} }] as unknown as Partial<Row>[]) {
    assert.ok(session(changes).includes('(Switch AI agent…)'), JSON.stringify(changes))
  }
  assert.ok(!session({ sideChat: true }).includes('Switch AI agent…'))
  assert.equal(session({ sideChat: true }).at(-1), 'Close side chat…')
  assert.ok(!session({}, { ...ALL, popOut: false }).includes('Open in new window'), 'Multiple documents has no pop-out')
})

test('the session ID is copied only when Desktop knows it', () => {
  assert.equal(session({ lastSessionId: null })[1], '(Copy session ID (not known yet))')
  assert.ok(!session({ lastSessionId: null, remote: true }).some(label => label.includes('session ID')), 'a remote session never gets one')
  assert.ok(session({ remote: true }).includes('Copy session ID'))
})

test('separators stand only between groups that show something', () => {
  assert.deepEqual(session({ tempReviewer: reviewer }), ['Copy session ID', 'Show session log', '-', 'Close reviewer…'])
  assert.deepEqual(session({ remote: true, lastSessionId: null }, { ...ALL, popOut: false }), ['Rename…', 'Show session log', '-', 'Close session…'])
  assert.deepEqual(session({ remote: true, lastSessionId: null, tempReviewer: reviewer }, { ...ALL, showLog: false }), ['Close reviewer…'])
})

test('a workspace menu reveals only a folder the file manager can show', () => {
  const can = { newSession: true, remove: true, platform: 'windows' } as const
  const local = { path: 'D:\\one' }
  const linux = (root: string) => ({ path: null, wsl: { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root } })
  assert.deepEqual(labels(workspaceMenu(workspaceActions(local, can), 'windows')),
    ['New session…', '-', 'Copy path', 'Reveal in File Explorer', '-', 'Remove from list…'])
  assert.deepEqual(labels(workspaceMenu(workspaceActions(local, { ...can, newSession: false, remove: false }), 'mac')),
    ['(New session…)', '-', 'Copy path', 'Reveal in Finder', '-', '(Remove from list…)'])
  assert.equal(workspaceActions(local, { ...can, platform: 'other' }).reveal, true)
  assert.equal(workspaceActions(linux('/home/sam/project'), can).reveal, true)
  assert.equal(workspaceActions(linux('/home/sam/project'), { ...can, platform: 'other' }).reveal, false)
  for (const root of ['/', '/home/sam/a:b', '/home/sam/aux', '/home/sam/dot.', '/' + 'x'.repeat(260)]) assert.equal(workspaceActions(linux(root), can).reveal, false, root)
})

test('a pasted session ID finds its session, and a short search never matches an ID by chance', () => {
  for (const query of [ID, ID.slice(0, 8), ID.slice(0, 20)]) assert.equal(matchesSessionId({ lastSessionId: ID.toUpperCase() }, query), true, query)
  for (const query of ['', '1', '4', '1111111', '-2222-4333', 'fix login']) assert.equal(matchesSessionId({ lastSessionId: ID }, query), false, query)
  assert.equal(matchesSessionId({ lastSessionId: null }, ID), false)
})
