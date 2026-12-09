import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { normalizeDesktopConfig, readRestoredTabs } from './desktop-config.js'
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
