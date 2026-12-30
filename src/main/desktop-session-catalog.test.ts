import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { normalizeDesktopConfig, readRestoredTabs } from './desktop-config.js'
import { collectionAliases, editCollections, resolveMembers } from './session-collections.js'
import { catalogNativeKey, normalizeSessionSummary, pageDesktopSessions, readDesktopSessionArchive, readDesktopSessionQuery,
  recordDesktopSessionClose, sessionTriageForAction, type ClosedDesktopSession, type DesktopSessionRow } from './desktop-session-catalog.js'

function entry(title: string): ClosedDesktopSession {
  return {
    id: randomUUID(), workspaceId: 'project', workspaceName: 'Project', workspacePath: tmpdir(), cwd: tmpdir(),
    tab: { title, lastSessionId: null }, closedAt: Date.now(),
  }
}

test('triage uses elapsed minutes and a local morning across DST, and rejects invalid presets and archive entries', t => {
  const original = process.env.TZ
  t.after(() => {
    if (original === undefined) delete process.env.TZ
    else process.env.TZ = original
  })
  process.env.TZ = 'America/Chicago'
  const now = new Date(2026, 2, 7, 9).getTime()
  assert.deepEqual(sessionTriageForAction('15m', now), { state: 'snoozed', wakeAt: now + 900_000 })
  assert.deepEqual(sessionTriageForAction('1h', now), { state: 'snoozed', wakeAt: now + 3_600_000 })
  assert.deepEqual(sessionTriageForAction('tomorrow', now), { state: 'snoozed', wakeAt: now + 23 * 3_600_000 })
  const fall = new Date(2026, 9, 31, 9).getTime()
  assert.deepEqual(sessionTriageForAction('tomorrow', fall), { state: 'snoozed', wakeAt: fall + 25 * 3_600_000 })
  assert.throws(() => sessionTriageForAction({ wakeAt: 1 }, now), /Invalid/)
  const id = randomUUID()
  const read = (triage: unknown) => readDesktopSessionArchive({ version: 1, summaries: {}, closed: [], triage }, readRestoredTabs)
  const done = { state: 'done' }
  const snoozed = { state: 'snoozed', wakeAt: now }
  const valid = { [id]: done, [randomUUID()]: snoozed }
  assert.deepEqual(read(valid).triage, valid)
  for (const bad of [null, [], { wrong: done }, { [id]: null }, { [id]: { state: 'active' } }, { [id]: { ...done, wakeAt: 1 } },
    ...[0, -1, '123', null, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER].map(wakeAt => ({ [id]: { ...snoozed, wakeAt } }))]) {
    assert.throws(() => read(bad), /kept/)
  }
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  assert.equal(readDesktopSessionQuery(query).triage, null)
  assert.throws(() => readDesktopSessionQuery({ ...query, triage: 'closed' }), /triage filter/)
})

test('triage filters before paging and WSL Continue, and the next deadline includes hidden rows', () => {
  const rows: DesktopSessionRow[] = Array.from({ length: 83 }, (_, i) => ({
    id: randomUUID(), title: 'Plan', workspaceId: 'p1', workspaceName: 'Project', cli: 'copilot',
    wsl: { distro: 'Ubuntu', cwd: '/project' }, status: 'closed', lastActivityAt: i, closedAt: 100 - i, summary: '', openBlocked: null,
  }))
  const earliest = rows[81]!, latest = rows[82]!
  const archive = { collections: [], triage: {
    [earliest.id]: { state: 'snoozed' as const, wakeAt: 2000 }, [latest.id]: { state: 'done' as const },
  } }
  const query = readDesktopSessionQuery({ text: 'plan', workspaceId: 'p1', cli: null, status: 'closed', offset: 0 })
  const page = (triage: 'done' | 'snoozed' | 'active' | null, now: number) =>
    pageDesktopSessions(rows, { ...query, triage }, null, archive, new Map(), now)
  assert.equal(page(null, 1999).rows.length, 80)
  assert.equal(page('done', 1999).nextWakeAt, 2000)
  assert.equal(page('active', 1999).latestWslId, rows[80]!.id)
  assert.deepEqual(page('snoozed', 1999).rows.map(row => row.id), [earliest.id])
  assert.equal(page('snoozed', 2000).rows.length, 0)
  assert.equal(page('active', 2000).latestWslId, earliest.id)
  assert.equal(page('done', 2001).latestWslId, latest.id)
  assert.equal(page('active', 2001).nextWakeAt, null)
  assert.equal(earliest.triage, undefined)
})

test('triage follows a unique History alias but cannot leak to a competing open tab on close or fallback', () => {
  const first = entry('Same')
  first.tab.lastSessionId = randomUUID()
  const native = catalogNativeKey(first.tab)!
  const next = { ...first, id: randomUUID() }
  const other = randomUUID()
  const archive = readDesktopSessionArchive(undefined, readRestoredTabs)
  recordDesktopSessionClose(archive, first)
  archive.triage = { [first.id]: { state: 'done' } }
  const query = readDesktopSessionQuery({ text: '', workspaceId: null, cli: null, status: null, offset: 0 })
  const state = (...ids: string[]) => {
    const rows = ids.map(id => ({ id, title: 'Same', workspaceId: 'project', workspaceName: 'Project', cli: 'copilot' as const,
      status: 'running' as const, lastActivityAt: 1, closedAt: null, summary: '', openBlocked: null }))
    const aliases = collectionAliases(new Map(ids.map(id => [id, native])), new Map(archive.closed.map(row => [row.id, native])))
    return pageDesktopSessions(rows, query, null, archive, aliases).rows.map(row => row.triage?.state ?? 'active')
  }
  assert.deepEqual(state(next.id), ['done'])
  assert.deepEqual(state(next.id, other), ['active', 'active'])
  recordDesktopSessionClose(archive, next, undefined, new Set([other]))
  assert.deepEqual(archive.triage, {})
  assert.deepEqual(state(other), ['active'])
  archive.triage[next.id] = { state: 'done' }
  recordDesktopSessionClose(archive, next, undefined, new Set([other]))
  recordDesktopSessionClose(archive, next, undefined, new Set([other]))
  assert.deepEqual(state(other), ['active'], 'same-ID close cannot lend Done to the other tab')
  archive.triage[next.id] = { state: 'done' }
  recordDesktopSessionClose(archive, first)
  recordDesktopSessionClose(archive, first)
  assert.deepEqual(archive.triage, { [first.id]: { state: 'done' } })
  archive.triage[first.id] = { state: 'snoozed', wakeAt: 1 }
  recordDesktopSessionClose(archive, next)
  assert.deepEqual(archive.triage, {})
})

test('a Windows history row with a WSL share stays readable alongside later closes', { skip: process.platform !== 'win32' }, () => {
  const archive = readDesktopSessionArchive(undefined, readRestoredTabs)
  for (const path of [String.raw`\\wsl.localhost\Ubuntu\home\u\repo`, String.raw`\\wsl$\Ubuntu\home\u\repo`]) {
    const host = { ...entry('Windows CLI'), cwd: path }
    recordDesktopSessionClose(archive, host)
    archive.summaries[host.id] = 'Host note'
  }
  const restored = readDesktopSessionArchive(archive, readRestoredTabs)
  recordDesktopSessionClose(restored, entry('Next session'))
  const saved = readDesktopSessionArchive(restored, readRestoredTabs)
  assert.equal(saved.closed.length, 3)
  assert.ok(saved.closed.every(row => !row.wsl))
  assert.deepEqual(saved.summaries, archive.summaries)
})

test('WSL history round trips by registration, CLI and ID, preserving Linux worktrees and separate summaries', () => {
  const native = randomUUID()
  const worktree = { path: '/home/u/Feature', name: 'Feature', branch: 'one' }
  const local = entry('Host')
  local.tab.lastSessionId = native
  const guest = (name: string): ClosedDesktopSession => ({
    ...entry(name), workspacePath: null, wsl: { name, guid: randomUUID(), root: '/home/u/project' },
    cwd: worktree.path, tab: { title: name, lastSessionId: native, wslWorktree: worktree },
  })
  const first = guest('Ubuntu')
  first.tab.wslWorktreeOwner = randomUUID()
  const archive = readDesktopSessionArchive(undefined, readRestoredTabs)
  for (const row of [local, first, guest('Debian')]) {
    recordDesktopSessionClose(archive, row)
    archive.summaries[row.id] = row.tab.title
  }
  const restored = readDesktopSessionArchive(JSON.parse(JSON.stringify(archive)), readRestoredTabs)
  assert.equal(restored.closed.length, 3)
  assert.deepEqual(restored.closed[1]?.tab.wslWorktree, worktree)
  assert.equal(restored.closed[1]?.tab.wslWorktreeOwner, undefined, 'a reopened session cannot automatically remove an existing checkout')
  assert.deepEqual(restored.summaries, archive.summaries)
  for (const bad of [{ ...first, workspacePath: tmpdir() }, { ...first, cwd: worktree.path.toLowerCase() },
    { ...first, tab: { ...first.tab, launchWorktree: true } }, { ...first, wsl: undefined },
    { ...first, tab: { ...first.tab, wslWorktree: {} } }]) {
    assert.throws(() => readDesktopSessionArchive({ ...archive, closed: [bad] }, readRestoredTabs))
  }
  const invalid = readRestoredTabs([{ ...first.tab, wslWorktree: {} }], '/home/u/project')
  assert.equal(readRestoredTabs(invalid, '/home/u/project')[0]?.invalidWslWorktree, true)
})

test('WSL latest requires a workspace and ranks eligible filtered activity across pages before close time', () => {
  const rows: DesktopSessionRow[] = Array.from({ length: 85 }, (_, i) => ({
    id: randomUUID(), title: 'Build', workspaceId: 'p1', workspaceName: 'Project', cli: 'copilot',
    wsl: { distro: 'Ubuntu', cwd: '/project' }, status: 'closed', lastActivityAt: 100 - i,
    closedAt: i + 1000, summary: '', openBlocked: i === 0 ? 'No ID' : null,
  }))
  const query = readDesktopSessionQuery({ text: 'ubuntu', workspaceId: 'p1', cli: null, status: null, offset: 0 })
  const page = pageDesktopSessions(rows, query, null)
  assert.equal(page.latestWslId, rows[1]?.id)
  assert.ok(!page.rows.includes(rows[1]!))
  assert.match(page.workspaces[0]!.name, /Ubuntu/)
  assert.equal(pageDesktopSessions(rows, { ...query, workspaceId: null }, null).latestWslId, null)
  assert.equal(pageDesktopSessions(rows, { ...query, cli: 'codex' }, null).latestWslId, null)
  assert.equal(pageDesktopSessions(rows, { ...query, collectionId: randomUUID() }, null).latestWslId, null)
})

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
  const page = pageDesktopSessions(rows, query, null, { collections: [first, pinned] })
  assert.deepEqual(page.rows, [rows[4]])
  assert.equal(page.offset, 0)
  assert.equal(page.collections[0]?.id, pinned.id)
  assert.deepEqual(page.unavailable, [missing])
  assert.deepEqual(editCollections([first], { type: 'remove', id: first.id, sessionId: missing }, new Set(), new Map())[0]?.sessionIds,
    [rows[0]!.id, rows[4]!.id])
  assert.equal(pageDesktopSessions(rows, query, null).collectionId, null)
  assert.throws(() => readDesktopSessionQuery({ ...query, collectionId: 'missing' }), /filter/)
})

test('recent closes are bounded by request order, immutable, pruned and independent of activity', () => {
  const archive = readDesktopSessionArchive(undefined, readRestoredTabs)
  const rows = Array.from({ length: 24 }, () => entry('Same title'))
  for (const [i, row] of rows.entries()) {
    row.tab.lastSessionId = randomUUID()
    row.tab.lastActivityAt = 1000 - i
  }
  for (const [i, row] of [...rows].reverse().entries()) {
    recordDesktopSessionClose(archive, row, { sequence: rows.length - i, position: i })
  }
  const earlier = archive.recentCloses!
  assert.deepEqual(earlier.map(item => item.id), rows.slice(4).reverse().map(row => row.id))
  const replacement = { ...rows[23]!, id: randomUUID() }
  for (let i = 0; i < 2; i++) recordDesktopSessionClose(archive, replacement, { sequence: 25, position: 1 })
  assert.equal(earlier[0]!.id, rows[23]!.id)
  assert.equal(archive.recentCloses!.length, 20)
  assert.equal(archive.recentCloses![0]!.id, replacement.id)
  assert.deepEqual(readDesktopSessionArchive(archive, readRestoredTabs).recentCloses, archive.recentCloses)
  const damaged = readDesktopSessionArchive({ ...archive, recentCloses: [{}, null, { ...earlier[1], binding: 'wrong' }] }, readRestoredTabs)
  assert.equal(damaged.recentCloses, undefined)
  assert.equal(damaged.closed.length, rows.length)
  recordDesktopSessionClose(archive, replacement)
  assert.ok(!archive.recentCloses!.some(item => item.id === replacement.id))
})
