import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  mkdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
  type DesktopConfig,
  readDesktopConfig,
} from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import type {
  DesktopState,
  SessionHistoryEntry,
} from './types.js'
import { findGitForTests } from './fixtures/git-fixture.js'
import type {
  ClosedDesktopSession,
  DesktopSessionsPage,
} from './desktop-session-catalog.js'
import {
  fixture,
  FORK,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  linkedWorktree,
  randomSessionId,
  sameFolderText,
  SOURCE,
  waitFor,
} from './main-lifecycle.helpers.suite.js'

test('a stored session is listed in History by its prompts and reopens in its project, once', async (t) => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  // Outside the project folder: a folder inside it would belong to the project.
  const elsewhere = `${directory}-elsewhere`; await mkdir(elsewhere)
  t.after(() => rm(elsewhere, { recursive: true, force: true }))
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, capabilities)
  const store = async (id: string, cwd: string, prompt: string): Promise<void> => {
    await mkdir(join(directory, 'session-state', id), { recursive: true })
    await writeFile(join(directory, 'session-state', id, 'workspace.yaml'), `cwd: ${cwd}\nname: ${profile.name}\nuser_named: true\nbranch: main\n`)
    await writeFile(join(directory, 'session-state', id, 'events.jsonl'), [
      { type: 'session.start', data: { startTime: new Date().toISOString(), context: { cwd } } },
      { type: 'user.message', data: { content: prompt } },
    ].map((event) => JSON.stringify(event)).join('\n') + '\n')
  }
  await store(SOURCE, directory, 'fix the login bug')
  await store(FORK, elsewhere, 'explain the parser')
  const listed = await harness.request('desktop:list-session-history') as SessionHistoryEntry[]
  const login = listed.find((entry) => entry.sessionId === SOURCE)!
  assert.deepEqual([login.firstPrompt, login.projectName, login.openTabId], ['fix the login bug', profile.name, null])
  assert.equal(listed.find((entry) => entry.sessionId === FORK)!.projectName, null, 'its folder is not an open project')

  const opened = await harness.request('desktop:open-session-history', SOURCE)
  const tab = opened.tabs.find((candidate) => candidate.lastSessionId === SOURCE)!
  assert.equal(opened.activeTabId, tab.id)
  assert.equal(tab.status, 'running')
  assert.equal(tab.workspaceProfileId, profile.id)
  assert.ok(harness.spawns.at(-1)!.args.includes(`--resume=${SOURCE}`), harness.spawns.at(-1)!.args.join(' '))
  const spawned = harness.spawns.length
  // Already open: shown, not opened twice.
  const again = await harness.request('desktop:open-session-history', SOURCE)
  assert.equal(again.tabs.filter((candidate) => candidate.lastSessionId === SOURCE).length, 1)
  assert.equal(harness.spawns.length, spawned)
  assert.equal((await harness.request('desktop:list-session-history') as SessionHistoryEntry[]).find((entry) => entry.sessionId === SOURCE)!.openTabId, tab.id)

  // A session from a folder that is not open adds that folder as a project.
  const added = await harness.request('desktop:open-session-history', FORK)
  const other = added.tabs.find((candidate) => candidate.lastSessionId === FORK)!
  const otherProfile = added.profiles.find((candidate) => candidate.id === other.workspaceProfileId)!
  assert.ok(sameFolderText(otherProfile.path, elsewhere), otherProfile.path ?? 'missing folder')
  assert.ok(sameFolderText(harness.spawns.at(-1)!.cwd, elsewhere), harness.spawns.at(-1)!.cwd)
  await assert.rejects(async () => harness.request('desktop:open-session-history', 'not-a-session'), /Invalid session id/)
}))

test('session collections persist across workspaces and CLIs without starting or changing sessions', async () => fixture(async (h, directory) => {
  const primary = createWorkspaceProfile(directory)
  const other = createWorkspaceProfile(join(directory, 'other'))
  primary.tabs = [{ title: 'Plan', lastSessionId: SOURCE }]
  other.tabs = [{ title: 'Review', lastSessionId: SOURCE, cli: 'codex' }]
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [primary, other], activeProfileId: primary.id }, EMPTY_COPILOT_CAPABILITIES)
  h.setUnresolvedCopilot()
  h.createTestWindow()
  const list = (collectionId: string | null = null) => h.request<DesktopSessionsPage>('desktop:list-desktop-sessions',
    { collectionId, offset: 0, text: '', cli: null, workspaceId: null, status: null })
  const edit = (action: unknown) => h.request('desktop:edit-session-collection', action)
  const { rows } = await list()
  assert.equal(rows.length, 2)
  await edit({ type: 'create', name: 'Release' })
  const id = (await list()).collections[0]!.id
  for (const row of rows) await edit({ type: 'add', id, sessionId: row.id })
  await edit({ type: 'rename', id, name: 'Ship' })
  await edit({ type: 'pin', id, pinned: true })
  assert.deepEqual((await list(id)).rows, rows)
  const file = join(directory, 'desktop.json')
  const saved = await readDesktopConfig(file)
  assert.deepEqual(saved.profiles.map(profile => profile.tabs[0]?.catalogId).sort(), rows.map(row => row.id).sort())
  h.holdDesktopConfigWrite(() => true, async () => { throw new Error('disk full') })
  await assert.rejects(edit({ type: 'remove', id, sessionId: rows[0]!.id }), /disk full/)
  assert.deepEqual((await list(id)).rows, rows)
  await edit({ type: 'pin', id, pinned: false })
  assert.deepEqual((await readDesktopConfig(file)).profiles, saved.profiles)
  await edit({ type: 'remove', id, sessionId: rows[0]!.id })
  await assert.rejects(async () => h.request('desktop:open-desktop-session', rows[0]!.id, id), /no longer/)
  await edit({ type: 'delete', id })
  assert.deepEqual((await list()).rows, rows)
  assert.deepEqual((await readDesktopConfig(file)).profiles, saved.profiles)
  assert.equal(h.spawns.length, 0)
  await fixture(async restored => {
    restored.configure(saved, EMPTY_COPILOT_CAPABILITIES)
    restored.createTestWindow()
    const page = await restored.request<DesktopSessionsPage>('desktop:list-desktop-sessions',
      { collectionId: id, offset: 0, text: '', cli: null, workspaceId: null, status: null })
    assert.deepEqual(page.rows, rows)
    assert.deepEqual(page.collections.map(item => [item.name, item.pinned]), [['Ship', true]])
    assert.equal(restored.spawns.length, 0)
  })
}))

test('a collection keeps a renamed and unloaded session, but never launches an unavailable conversation', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.tabs = [{ title: 'Before', lastSessionId: SOURCE }]
  h.createTestWindow()
  await h.restore()
  const list = (collectionId: string | null = null) => h.request<DesktopSessionsPage>('desktop:list-desktop-sessions',
    { collectionId, offset: 0, text: '', cli: null, workspaceId: null, status: null })
  const row = (await list()).rows[0]!
  await h.request('desktop:edit-session-collection', { type: 'create', name: 'Release' })
  const id = (await list()).collections[0]!.id
  await h.request('desktop:edit-session-collection', { type: 'add', id, sessionId: row.id })
  await h.request('desktop:unload-tab', row.tabId!)
  await h.request('desktop:rename-tab', row.tabId!, 'After')
  const before = h.spawns.length
  assert.deepEqual((await list(id)).rows.map(item => [item.title, item.status]), [['After', 'dormant']])
  await h.request('desktop:open-desktop-session', row.id, id)
  await h.request('desktop:close-tab', row.tabId!)
  assert.deepEqual((await list(id)).rows.map(item => [item.id, item.status]), [[row.id, 'closed']])
  await assert.rejects(async () => h.request('desktop:open-desktop-session', row.id, id), /no readable copy/)
  assert.equal(h.spawns.length, before)
}))

test('a collection never follows a tab into a different conversation', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.tabs = [{ title: 'Plan', lastSessionId: SOURCE }]
  h.createTestWindow()
  await h.restore()
  const list = (collectionId: string | null = null) => h.request<DesktopSessionsPage>('desktop:list-desktop-sessions',
    { collectionId, offset: 0, text: '', cli: null, workspaceId: null, status: null })
  const original = (await list()).rows[0]!
  await h.request('desktop:edit-session-collection', { type: 'create', name: 'Release' })
  const id = (await list()).collections[0]!.id
  await h.request('desktop:edit-session-collection', { type: 'add', id, sessionId: original.id })
  h.updateSessionId(original.tabId!, FORK)
  assert.notEqual((await list()).rows[0]!.id, original.id)
  assert.deepEqual((await list(id)).rows, [])
  assert.deepEqual((await list(id)).unavailable, [original.id])
  await assert.rejects(async () => h.request('desktop:open-desktop-session', original.id, id), /no longer/)
}))

test('Desktop session catalog records close, keeps the note, and resumes only a readable conversation once', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Login recovery', lastSessionId: SOURCE }]
  harness.createTestWindow()
  await harness.restore()
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = async (filter = {}) => await harness.request('desktop:list-desktop-sessions', { ...query, ...filter }) as DesktopSessionsPage
  const [original] = (await list()).rows
  assert.ok(original)
  assert.equal(original.title, 'Login recovery')
  assert.equal(original.status, 'running')
  const tab = (await harness.request('desktop:get-state') as DesktopState).tabs[0]!
  await harness.request('desktop:save-session-summary', original.id, 'Follow up on refresh tokens')
  await harness.request('desktop:tools-action', profile.id, { type: 'add', kind: 'browser' })
  harness.refuseNextBrowserClose()
  await harness.request('desktop:close-tab', tab.id)
  assert.equal((await list()).rows[0]?.status, 'running')
  assert.deepEqual((await list({ status: 'closed' })).rows, [])
  await harness.request('desktop:close-tab', tab.id)
  await harness.flushConfig()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.equal(saved.profiles[0]!.tabs.length, 0)
  const search = { text: 'refresh login', cli: 'copilot', workspaceId: profile.id, status: 'closed' }
  const [closed] = (await list(search)).rows
  assert.equal(closed?.id, original.id)
  assert.equal(closed?.summary, 'Follow up on refresh tokens')
  assert.ok(closed?.closedAt)
  assert.deepEqual((await list({ status: 'open' })).rows, [])

  const before = harness.spawns.length
  await assert.rejects(harness.request('desktop:open-desktop-session', original.id), /no readable copy/)
  assert.equal(harness.spawns.length, before)
  assert.equal((await list()).rows[0]?.status, 'closed')
  const store = join(directory, 'session-state', SOURCE)
  await mkdir(store, { recursive: true })
  await writeFile(join(store, 'events.jsonl'), JSON.stringify({
    type: 'session.start', data: { startTime: new Date().toISOString(), context: { cwd: directory } },
  }) + '\n')
  const reopen = () => harness.request('desktop:open-desktop-session', original.id) as Promise<DesktopState>
  harness.setNextSpawn(async () => { throw new Error('temporary PTY failure') })
  await assert.rejects(reopen(), /temporary PTY failure/)
  assert.equal((await harness.request('desktop:get-state') as DesktopState).tabs.length, 0)
  assert.deepEqual((await list()).rows, [closed])
  const [first, second] = await Promise.all([reopen(), reopen()])
  assert.equal(first.activeTabId, second.activeTabId)
  assert.equal(harness.spawns.length, before + 1)
  assert.ok(harness.spawns.at(-1)!.args.includes(`--resume=${SOURCE}`))
  assert.deepEqual((await list()).rows.map(row => [row.id, row.status, row.summary]), [
    [original.id, 'running', 'Follow up on refresh tokens'],
  ])
  await harness.flushConfig()
  const reopened = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.equal(reopened.profiles[0]!.tabs[0]?.catalogId, original.id)
  const reopenedTab = first.activeTabId!
  await harness.request('desktop:pop-out-tab', reopenedTab)
  const window = harness.windowFor(reopenedTab)
  const beforeFocus = window.focused
  await reopen()
  assert.equal(window.focused, beforeFocus + 1)
  await assert.rejects(async () => harness.requestIn(reopenedTab, 'desktop:list-desktop-sessions', query), /main window/)
  window.close()
  assert.equal((await list()).rows[0]?.status, 'running', 'redocking does not archive the tab')
}))

test('Desktop lists and opens an individual cold session from another workspace without Copilot', async () => fixture(async (harness, directory) => {
  const primary = createWorkspaceProfile(directory)
  const folder = join(directory, 'another-workspace')
  await mkdir(folder)
  const secondary = createWorkspaceProfile(folder)
  secondary.tabs = [
    { title: 'Codex design', lastSessionId: SOURCE, cli: 'codex' },
    { title: 'Claude tests', lastSessionId: FORK, cli: 'claude' },
    { title: 'Antigravity docs', lastSessionId: null, cli: 'antigravity' },
    { title: 'Private side chat', lastSessionId: null, cli: 'codex', sideChat: true },
  ]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [primary, secondary], activeProfileId: primary.id }, EMPTY_COPILOT_CAPABILITIES)
  harness.setUnresolvedCopilot()
  harness.createTestWindow()
  const query = { text: '', workspaceId: secondary.id, cli: null, status: 'open', offset: 0 }
  const list = async () => await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage
  const rows = (await list()).rows
  assert.deepEqual(rows.map(row => row.cli).sort(), ['antigravity', 'claude', 'codex'])
  const codex = rows.find(row => row.cli === 'codex')!
  await harness.request('desktop:save-session-summary', codex.id, 'Compare the two APIs')
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.equal(saved.profiles.find(profile => profile.id === secondary.id)?.tabs[0]?.catalogId, codex.id)
  const state = await harness.request('desktop:open-desktop-session', codex.id) as DesktopState
  assert.equal(state.activeProfileId, secondary.id)
  assert.equal(state.tabs.find(tab => tab.id === state.activeTabId)?.lastSessionId, SOURCE)
  assert.equal(state.tabs.length, 1, 'the other cold tabs stay unhydrated')
  assert.deepEqual((await list()).rows.map(row => row.id).sort(), rows.map(row => row.id).sort())
  assert.equal((await list()).rows.find(row => row.id === codex.id)?.summary, 'Compare the two APIs')
}))

test('Desktop keeps closed rows when their provider data or original worktree is unavailable', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const missingWorktree = join(directory, 'removed-worktree')
  const providers = ['claude', 'codex', 'antigravity'] as const
  const closed: ClosedDesktopSession[] = providers.map(cli => ({
    id: randomUUID(), workspaceId: profile.id, workspaceName: profile.name, workspacePath: directory,
    cwd: directory, tab: { title: cli, lastSessionId: randomUUID(), cli }, closedAt: Date.now(),
  }))
  const worktree: ClosedDesktopSession = {
    ...closed[0]!, id: randomUUID(), cwd: missingWorktree,
    tab: { title: 'Removed worktree', lastSessionId: SOURCE, launchWorktreePath: missingWorktree },
  }
  closed.push(worktree)
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id,
    sessionArchive: { version: 1, closed, summaries: {} } }, capabilities)
  harness.mockOtherCliSideChat()
  harness.createTestWindow()
  const open = (id: string) => harness.request('desktop:open-desktop-session', id)
  for (const row of closed) await assert.rejects(open(row.id), row === worktree ? /original Git worktree/ : /no readable copy/)
  assert.equal(harness.spawns.length, 0)
  const query = { text: '', workspaceId: null, cli: null, status: 'closed', offset: 0 }
  const result = await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage
  assert.deepEqual(result.rows.map(row => row.id).sort(), closed.map(row => row.id).sort())
}))

test('Desktop resumes a closed session in its recorded subfolder within a linked worktree', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  const worktree = await linkedWorktree(directory, 'linked', 'feature')
  const cwd = join(worktree, 'package')
  await mkdir(cwd)
  harness.createTestWindow()
  const state = await harness.request('desktop:create-tab', 'new', profile.id, 'Worktree package', { worktreePath: worktree }) as DesktopState
  const active = state.tabs.find(tab => tab.id === state.activeTabId)!
  const id = active.lastSessionId!
  assert.ok(id)
  const store = join(directory, 'session-state', id)
  await mkdir(store, { recursive: true })
  await writeFile(join(store, 'workspace.yaml'), `cwd: ${cwd}\n`)
  await writeFile(join(store, 'events.jsonl'), JSON.stringify({
    type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString(), context: { cwd: worktree } },
  }) + '\n')
  await waitFor(async () => (await harness.request('desktop:get-state') as DesktopState).tabs.find(tab => tab.id === active.id)?.sessionCwd,
    value => value != null && sameFolderText(value, worktree), 'the tab reports the original worktree root')
  await harness.request('desktop:close-tab', active.id)
  const query = { text: '', workspaceId: null, cli: null, status: 'closed', offset: 0 }
  const [row] = (await harness.request('desktop:list-desktop-sessions', query) as DesktopSessionsPage).rows
  assert.ok(row)
  await harness.flushConfig()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  const [archived] = (saved.sessionArchive as { closed: ClosedDesktopSession[] }).closed
  assert.ok(sameFolderText(archived?.cwd ?? '', cwd))
  await harness.request('desktop:open-desktop-session', row.id)
  assert.ok(harness.spawns.at(-1)!.args.includes(`--resume=${id}`))
  assert.ok(sameFolderText(harness.spawns.at(-1)!.cwd, cwd))
}))

test('Desktop archives and resumes a Copilot worktree first discovered during close', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id,
    worktreeCleanup: 'keep' }, capabilities)
  harness.createTestWindow()
  const state = await harness.request('desktop:create-tab', 'new', profile.id, 'Late worktree', { worktree: true }) as DesktopState
  const active = state.tabs.find(tab => tab.id === state.activeTabId)!
  const name = harness.spawns.at(-1)!.args.find(argument => argument.startsWith('--worktree='))!.slice('--worktree='.length)
  const worktree = await linkedWorktree(directory, name, name)
  const cwd = join(worktree, 'package')
  const sessionId = randomUUID()
  const store = join(directory, 'session-state', sessionId)
  await mkdir(cwd)
  await mkdir(store, { recursive: true })
  await writeFile(join(store, 'workspace.yaml'), `cwd: ${cwd}\n`)
  assert.equal(active.lastSessionId, null)
  assert.ok(!active.sessionCwd)
  let stopping!: () => void
  let resume!: () => void
  const stopStarted = new Promise<void>(resolve => { stopping = resolve })
  const wait = new Promise<void>(resolve => { resume = resolve })
  harness.blockSessionStop(active.id, wait, stopping)
  const closed = harness.request('desktop:close-tab', active.id)
  try {
    await stopStarted
    writeFileSync(join(store, 'events.jsonl'), JSON.stringify({
      type: 'session.start', data: { sessionId, startTime: new Date().toISOString(), context: { cwd: worktree } },
    }) + '\n')
  } finally { resume() }
  await closed
  await harness.flushConfig()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  const [row] = (saved.sessionArchive as { closed: ClosedDesktopSession[] }).closed
  assert.ok(row)
  assert.equal(row.tab.lastSessionId, sessionId)
  assert.ok(sameFolderText(row.cwd ?? '', cwd))
  assert.ok(sameFolderText(row.tab.launchWorktreePath ?? '', worktree))
  await harness.request('desktop:open-desktop-session', row.id)
  assert.ok(harness.spawns.at(-1)!.args.includes(`--resume=${sessionId}`))
  assert.ok(sameFolderText(harness.spawns.at(-1)!.cwd, cwd))
}))

test('opening a History session in a project startup has not listed yet keeps that project\'s saved tabs', async (t) => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const secondPath = `${directory}-second`; await mkdir(secondPath)
  t.after(() => rm(secondPath, { recursive: true, force: true }))
  const second = createWorkspaceProfile(secondPath)
  const savedThere = '55555555-5555-4555-8555-555555555555'
  profile.tabs = [{ title: 'Shown', lastSessionId: SOURCE }]
  second.tabs = [{ title: 'Saved there', lastSessionId: savedThere }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, second], activeProfileId: profile.id }, capabilities)
  await mkdir(join(directory, 'session-state', FORK), { recursive: true })
  await writeFile(join(directory, 'session-state', FORK, 'workspace.yaml'), `cwd: ${secondPath}\nname: second\n`)
  await writeFile(join(directory, 'session-state', FORK, 'events.jsonl'), `${JSON.stringify({ type: 'user.message', data: { content: 'from history' } })}\n`)
  // Startup waits on the shown tab's process, so the second project is not listed yet.
  let release!: () => void, entered!: () => void
  const started = new Promise<void>((resolve) => { entered = resolve })
  harness.setNextSpawn(() => { entered(); return new Promise<void>((resolve) => { release = resolve }) })
  const startup = harness.restoreSaved()
  await started
  try {
    const opened = await harness.request('desktop:open-session-history', FORK)
    assert.deepEqual(opened.tabs.filter((tab) => tab.workspaceProfileId === second.id).map((tab) => [tab.lastSessionId, tab.status]),
      [[savedThere, 'dormant'], [FORK, 'running']])
    await harness.flushConfig()
    const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    assert.deepEqual(saved.profiles.find((entry) => entry.id === second.id)!.tabs.map((tab) => tab.lastSessionId), [savedThere, FORK])
  } finally { release(); await startup }
  const after = await harness.request('desktop:get-state')
  assert.equal(after.tabs.filter((tab) => tab.lastSessionId === savedThere).length, 1, 'startup does not list it twice')
}))

test('opening a History session rechecks the session tab limit after its project\'s saved tabs are listed', async (t) => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const secondPath = `${directory}-second`; await mkdir(secondPath)
  t.after(() => rm(secondPath, { recursive: true, force: true }))
  const second = createWorkspaceProfile(secondPath)
  const savedThere = '55555555-5555-4555-8555-555555555555'
  profile.tabs = [{ title: 'Shown', lastSessionId: SOURCE, active: true }]
  second.tabs = [{ title: 'Saved there', lastSessionId: savedThere }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), maxSessionTabs: 2, profiles: [profile, second], activeProfileId: profile.id }, capabilities)
  await mkdir(join(directory, 'session-state', FORK), { recursive: true })
  await writeFile(join(directory, 'session-state', FORK, 'workspace.yaml'), `cwd: ${secondPath}\nname: second\n`)
  await writeFile(join(directory, 'session-state', FORK, 'events.jsonl'), `${JSON.stringify({ type: 'user.message', data: { content: 'from history' } })}\n`)
  await harness.restore()
  assert.equal((await harness.request('desktop:get-state')).tabs.length, 1)
  await assert.rejects(async () => harness.request('desktop:open-session-history', FORK), /no more than 2 can be open/)
  const after = await harness.request('desktop:get-state')
  assert.deepEqual(after.tabs.map((tab) => tab.lastSessionId), [SOURCE, savedThere], 'the saved tab is listed; no third tab is added')
}))

test('a History session whose workspace is removed while its worktree is looked up opens no orphan tab', async (t) => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (harness, directory) => {
    const { execFileSync } = await import('node:child_process')
    // Outside the first project, so History finds this one only through its linked worktree.
    const repo = `${directory}-repo`, worktree = `${directory}-repo.worktrees`
    t.after(() => Promise.all([rm(repo, { recursive: true, force: true }), rm(worktree, { recursive: true, force: true })]))
    const globalConfig = join(directory, 'gitconfig')
    writeFileSync(globalConfig, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n')
    const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' }
    const run = (cwd: string, ...args: string[]): void => { execFileSync(git.path, args, { cwd, env, stdio: 'ignore' }) }
    await mkdir(repo)
    run(repo, 'init', '-q')
    writeFileSync(join(repo, 'a.txt'), 'one\n')
    run(repo, 'add', '.')
    run(repo, 'commit', '-q', '-m', 'init')
    run(repo, 'worktree', 'add', '-q', '-b', 'side', worktree, 'HEAD')
    const first = createWorkspaceProfile(directory), second = createWorkspaceProfile(repo)
    harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [first, second], activeProfileId: first.id }, EMPTY_COPILOT_CAPABILITIES)
    await harness.createMain()
    const sessionId = randomSessionId()
    await mkdir(join(directory, 'session-state', sessionId), { recursive: true })
    await writeFile(join(directory, 'session-state', sessionId, 'workspace.yaml'), `cwd: ${worktree}\nname: Side work\nuser_named: true\nbranch: side\n`)
    await writeFile(join(directory, 'session-state', sessionId, 'events.jsonl'), [
      { type: 'session.start', data: { sessionId, startTime: new Date().toISOString(), context: { cwd: worktree } } },
      { type: 'user.message', data: { content: 'tidy the side branch' } },
    ].map((event) => JSON.stringify(event)).join('\n') + '\n')

    let release!: () => void, looking!: () => void
    const lookedUp = new Promise<void>((resolve) => { looking = resolve })
    harness.blockWorktreeLookups(new Promise<void>((resolve) => { release = resolve }), () => looking())
    const opening = harness.request('desktop:open-session-history', sessionId)
    const refused = assert.rejects(opening, /The workspace .* was removed while the session was opening/)
    // Settles early only if the open never reached the lookup, which the assertion then reports.
    await Promise.race([lookedUp, opening.catch(() => {})])
    // Nothing of the session is registered yet, so the removal itself is allowed.
    await harness.request('desktop:remove-profile', second.id)
    release()
    await refused
    const state = await harness.request('desktop:get-state')
    assert.ok(state.profiles.every((profile) => profile.id !== second.id))
    assert.ok(state.tabs.every((tab) => tab.workspaceProfileId !== second.id && tab.lastSessionId !== sessionId))
  })
})
