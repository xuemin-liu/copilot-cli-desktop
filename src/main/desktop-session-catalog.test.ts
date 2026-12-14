import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { normalizeDesktopConfig, readRestoredTabs } from './desktop-config.js'
import { collectionAliases, editCollections, resolveMembers } from './session-collections.js'
import { normalizeSessionSummary, pageDesktopSessions, readDesktopSessionArchive, readDesktopSessionQuery,
  recordDesktopSessionClose, type ClosedDesktopSession, type DesktopSessionRow } from './desktop-session-catalog.js'

function entry(title: string): ClosedDesktopSession {
  return {
    id: randomUUID(), workspaceId: 'project', workspaceName: 'Project', workspacePath: tmpdir(), cwd: tmpdir(),
    tab: { title, lastSessionId: null }, closedAt: Date.now(),
  }
}

test('the archive deduplicates a native conversation within its CLI and transfers its note', () => {
  const nativeId = randomUUID()
  const first = entry('First Codex tab')
  first.tab = { title: first.tab.title, lastSessionId: nativeId, cli: 'codex' }
  const second = entry('Second Codex tab')
  second.tab = { title: second.tab.title, lastSessionId: nativeId.toUpperCase(), cli: 'codex' }
  const anotherCli = entry('Claude tab')
  anotherCli.tab = { title: anotherCli.tab.title, lastSessionId: nativeId, cli: 'claude' }
  const archive = readDesktopSessionArchive(undefined, readRestoredTabs)
  recordDesktopSessionClose(archive, first)
  archive.summaries[first.id] = 'Inspect the parser'
  recordDesktopSessionClose(archive, anotherCli)
  recordDesktopSessionClose(archive, second)
  recordDesktopSessionClose(archive, entry('Conversation never started'))
  recordDesktopSessionClose(archive, entry('Another tab without a conversation'))
  assert.equal(archive.closed.length, 4)
  assert.deepEqual(archive.summaries, { [second.id]: 'Inspect the parser' })
  assert.deepEqual(readDesktopSessionArchive(archive, readRestoredTabs), archive)
})

test('Desktop retains an unsupported archive while normalizing unrelated settings', () => {
  const sessionArchive = { version: 2, closed: [], summaries: {} }
  const config = normalizeDesktopConfig({ sessionArchive })
  assert.deepEqual(config.sessionArchive, sessionArchive)
  assert.throws(() => readDesktopSessionArchive(config.sessionArchive, readRestoredTabs), /could not be read/)
  assert.equal(normalizeSessionSummary('  Build\n result  '), 'Build  result')
  assert.throws(() => normalizeSessionSummary('x'.repeat(281)), /Invalid session summary/)
})

test('paging keeps open sessions first and filters out-of-page summaries across workspaces', () => {
  const rows: DesktopSessionRow[] = Array.from({ length: 82 }, (_, i) => ({
    id: randomUUID(), title: 'Build ' + i, workspaceId: 'p1', workspaceName: 'Workspace A', cli: 'copilot',
    status: 'closed', lastActivityAt: null, closedAt: i + 1, summary: '', openBlocked: null,
  }))
  const open: DesktopSessionRow = { ...rows[0]!, id: randomUUID(), title: 'Design', status: 'dormant', closedAt: null,
    workspaceId: 'p2', workspaceName: 'Workspace B', cli: 'codex', summary: 'Review the tests' }
  rows.push(open)
  const query = readDesktopSessionQuery({ text: '', workspaceId: null, cli: null, status: null, offset: 0 })
  const first = pageDesktopSessions(rows, query, null)
  assert.equal(first.rows[0], open)
  assert.equal(first.rows.length, 80)
  assert.equal(first.nextOffset, 80)
  assert.equal(pageDesktopSessions(rows, { ...query, offset: 80 }, null).rows.length, 3)
  const filtered = pageDesktopSessions(rows, { ...query, text: 'tests design', cli: 'codex', status: 'open', workspaceId: 'p2' }, null)
  assert.deepEqual(filtered.rows, [open])
  assert.deepEqual(filtered.workspaces.map(workspace => workspace.id), ['p1', 'p2'])
})

test('collections round trip and reject malformed archives or duplicate names without changing the snapshot', () => {
  const legacy = { version: 1, closed: [], summaries: {} }
  const { collections } = readDesktopSessionArchive(legacy, readRestoredTabs)
  assert.deepEqual(collections, [])
  const id = randomUUID()
  const initial = editCollections(collections, { type: 'create', name: '  A\nB  ' }, new Set(), new Map())
  const item = initial[0]!
  assert.equal(item.name, 'A B')
  const next = editCollections(initial, { type: 'add', id: item.id, sessionId: id }, new Set([id]), new Map())
  assert.deepEqual(item.sessionIds, [])
  assert.deepEqual(readDesktopSessionArchive({ ...legacy, collections: next }, readRestoredTabs).collections, next)
  assert.throws(() => editCollections(initial, { type: 'create', name: 'a b' }, new Set(), new Map()), /already/)
  assert.throws(() => editCollections(initial, { type: 'add', id: item.id, sessionId: id }, new Set(), new Map()), /available/)
  for (const value of [null, {}, [item, item], [{ ...item, name: ' ' }], [{ ...item, name: 'x'.repeat(81) }],
    [{ ...item, id: 'invalid' }], [{ ...item, pinned: 1 }], [{ ...item, sessionIds: [id, id] }], [{ ...item, sessionIds: ['x'] }]]) {
    assert.throws(() => readDesktopSessionArchive({ ...legacy, collections: value }, readRestoredTabs), /kept/)
  }
})

test('an unambiguous history reopen bridges a membership while open and moves it on close', () => {
  const archive = readDesktopSessionArchive(undefined, readRestoredTabs)
  const previous = entry('Before')
  previous.tab.lastSessionId = randomUUID()
  const current = { ...previous, id: randomUUID() }
  const item = { id: randomUUID(), name: 'Roadmap', pinned: false, sessionIds: [previous.id] }
  archive.collections = [item]
  recordDesktopSessionClose(archive, previous)
  const key = 'copilot:' + previous.tab.lastSessionId
  const open = new Map([[current.id, key]])
  const closed = new Map([[previous.id, key]])
  const aliases = collectionAliases(open, closed)
  assert.deepEqual([...resolveMembers(item, aliases)], [current.id])
  assert.deepEqual(editCollections([item], { type: 'remove', id: item.id, sessionId: current.id }, new Set(), aliases)[0]?.sessionIds, [])
  assert.equal(collectionAliases(new Map([...open, [randomUUID(), key]]), closed).size, 0)
  assert.equal(collectionAliases(open, new Map([...closed, [randomUUID(), key]])).size, 0)
  assert.equal(collectionAliases(new Map([[current.id, 'claude:' + previous.tab.lastSessionId]]), closed).size, 0)
  recordDesktopSessionClose(archive, current)
  assert.deepEqual(archive.collections[0]?.sessionIds, [current.id])
  assert.deepEqual(item.sessionIds, [previous.id], 'rollback copy is intact')
})

test('collection selection precedes paging, composes with filters and keeps unavailable members removable', () => {
  const rows: DesktopSessionRow[] = Array.from({ length: 100 }, (_, i) => ({
    id: randomUUID(), title: 'Plan ' + i, workspaceId: 'project', workspaceName: 'App', cli: 'claude',
    status: 'closed', lastActivityAt: null, closedAt: i + 1, summary: '', openBlocked: null,
  }))
  const missing = randomUUID()
  const first = { id: randomUUID(), name: 'A', pinned: false, sessionIds: [rows[0]!.id, rows[4]!.id, missing] }
  const pinned = { ...first, id: randomUUID(), name: 'Z', pinned: true }
  const query = readDesktopSessionQuery({ collectionId: first.id, offset: 80, text: 'plan 4', status: 'closed', cli: 'claude', workspaceId: 'project' })
  const page = pageDesktopSessions(rows, query, null, [first, pinned])
  assert.deepEqual(page.rows, [rows[4]])
  assert.equal(page.offset, 0)
  assert.equal(page.collections[0]?.id, pinned.id)
  assert.deepEqual(page.unavailable, [missing])
  assert.deepEqual(editCollections([first], { type: 'remove', id: first.id, sessionId: missing }, new Set(), new Map())[0]?.sessionIds,
    [rows[0]!.id, rows[4]!.id])
  assert.equal(pageDesktopSessions(rows, query, null, []).collectionId, null)
  assert.throws(() => readDesktopSessionQuery({ ...query, collectionId: 'missing' }), /filter/)
})
