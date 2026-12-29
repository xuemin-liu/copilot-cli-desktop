import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  appendFile,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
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
import type { RestoredTab } from './types.js'
import { MigrationService } from './migration-service.js'
import { findGitForTests } from './fixtures/git-fixture.js'
import { MAX_MAX_SESSION_TABS } from './session-tab-limit.js'
import {
  fixture,
  type Harness,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  migrationOnly,
  pause,
  randomSessionId,
  sameFolderText,
  SOURCE,
  waitFor,
} from './main-lifecycle.helpers.suite.js'

test('WSL repair IPC replaces dormant tabs without launching, duplicating or resurrecting old sessions on save', migrationOnly, async () => fixture(async (h, directory) => {
  const source = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }
  const moved = { ...source, root: '/home/u/moved' }
  const replacement = { ...moved, guid: '66666666-2222-3333-4444-555555555555' }
  const profile = createWorkspaceProfile(source)
  profile.tabs = [{ title: 'Saved', lastSessionId: SOURCE }, { title: 'Other CLI', cli: 'codex', lastSessionId: randomUUID() }]
  const unrelated = createWorkspaceProfile({ ...source, root: '/home/u/other' })
  unrelated.tabs = [{ title: 'Other', lastSessionId: null }]
  const config = { ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, unrelated], activeProfileId: profile.id }
  const file = join(directory, 'desktop.json')
  await writeFile(file, JSON.stringify(config))
  h.configure(config, EMPTY_COPILOT_CAPABILITIES)
  const requests: { op: string; session?: { requireStored?: boolean } }[] = []
  h.stubWsl((_profileId, request) => { requests.push(request); throw new Error('Conversation unavailable') }, path => path)
  await h.restoreSaved()
  await h.flushConfig()
  const service = new MigrationService({
    roots: { copilot: directory, desktop: directory, agentSkills: join(directory, 'skills') },
    appVersion: 'test', cliVersion: () => null, assertIdle: async () => h.checkMigrationIdle(), checkIdle: () => h.checkMigrationIdle(),
    verifyWsl: async () => ({ identity: '1:2:3', git: 'none', configHash: null, linked: [] }),
    assertRepairIdle: id => h.assertWslRepairIdle(id),
    reloaded: async () => h.reloadMigration(await readDesktopConfig(file)), progress: () => {},
    plugins: async () => [], exportUsage: async () => {}, restoreUsage: async () => {},
  })
  h.configureMigrationExport(service, join(directory, 'unused.zip'))
  const tabs = async () => (await h.request('desktop:get-state')).tabs
  const before = await tabs()
  const otherId = before.find(t => t.workspaceProfileId === unrelated.id)!.id
  const repair = async (from: typeof source, target: typeof source) => {
    const preview = await h.requestSettings('desktop-settings:migration-repair-preview', { id: profile.id, source: from, target }) as { id: string }
    await h.requestSettings('desktop-settings:migration-repair-apply', preview.id)
  }
  await repair(source, moved)
  const rebuilt = (await tabs()).filter(t => t.workspaceProfileId === profile.id)
  assert.equal(rebuilt.length, 2)
  assert.ok(rebuilt.every(t => t.status === 'dormant' && !before.some(old => old.id === t.id)))
  assert.equal(requests.length, 0)
  h.registerAndSaveTab(profile.id)
  await h.flushConfig()
  const saved = (await readDesktopConfig(file)).profiles[0]!
  assert.deepEqual(saved.wsl, moved)
  assert.deepEqual(saved.tabs.map(t => t.requireStoredWslSession), [true, true])
  for (const tab of rebuilt) await assert.rejects(h.request('desktop:restart-tab', tab.id), /Conversation unavailable/)
  assert.deepEqual(requests.map(r => [r.op, r.session?.requireStored]), [['launch', true], ['launch', true]])
  requests.length = 0
  await repair(moved, replacement)
  assert.deepEqual((await tabs()).map(t => t.id), [otherId])
  h.registerAndSaveTab(unrelated.id)
  await h.flushConfig()
  const after = await readDesktopConfig(file)
  assert.deepEqual(after.profiles[0]?.wsl, replacement)
  assert.deepEqual(after.profiles[0]?.tabs, [])
  assert.equal(after.profiles[1]?.tabs.length, 1)
  assert.equal(h.spawns.length, 0)
  assert.deepEqual(requests, [])
}))

test('WSL repair waits for workspace tools, including saved tabs filtered under the old location, and active writes', async () => fixture(async (h, directory) => {
  const profile = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/project' })
  const other = createWorkspaceProfile(directory)
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, other], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  await writeFile(join(directory, 'workspace-tool-tabs-v2.json'), JSON.stringify({ version: 4, projects: [{
    profileId: profile.id, browserProfileId: randomUUID(),
    tabs: [{ id: randomUUID(), kind: 'wsl', terminal: { distro: 'Another' } }],
  }] }))
  h.createTestWindow()
  await assert.rejects(h.assertWslRepairIdle(profile.id), /saved terminals/)
  const state = await h.request<any>('desktop:tools-action', profile.id, { type: 'add', kind: 'git' })
  await assert.rejects(h.assertWslRepairIdle(profile.id), /Close the workspace/)
  await h.assertWslRepairIdle(other.id)
  await h.request('desktop:tools-action', profile.id, { type: 'close', id: state.projects[0].tabs[0].id })
  await h.assertWslRepairIdle(profile.id)
  h.setWslBusy([profile.id])
  assert.throws(() => h.checkMigrationIdle(), /Git/)
  h.setWslBusy([])
  h.checkMigrationIdle()
  h.configureMigration(true, true)
  await h.request('desktop:sidebar-view-changed', { group: 'workspace', order: 'manual' })
  await assert.rejects(async () => h.request('desktop:tools-action', profile.id, { type: 'add', kind: 'git' }), /Wait for migration/)
  assert.equal(h.spawns.length, 0)
}))

/** A workspace whose folder is `project` inside the fixture, which the test removes and restores. */
function configureMovable(harness: Harness, directory: string, tabs: RestoredTab[], extra: Partial<typeof EMPTY_COPILOT_CAPABILITIES> = {}) {
  const project = join(directory, 'project')
  const profile = createWorkspaceProfile(project, 'default')
  profile.defaultResumeMode = 'new'
  profile.tabs = tabs
  const capabilities = { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true,
    supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export'], ...extra }
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, capabilities)
  return { project, profile }
}

test('a workspace whose folder is missing starts nothing, and Check again starts it once the folder is back without changing settings', async () => fixture(async (harness, directory) => {
  const { project, profile } = configureMovable(harness, directory, [
    { title: 'One', lastSessionId: null, launchWorktree: false },
    { title: 'Two', lastSessionId: null, launchWorktree: false },
  ])
  harness.createTestWindow()
  await harness.restoreSaved()
  assert.equal(harness.spawns.length, 0, 'nothing starts in another folder')
  const state = await harness.request('desktop:get-state')
  const shown = state.tabs.find((tab) => tab.title === 'Two')!
  assert.equal(shown.status, 'dormant')
  assert.deepEqual(shown.folderMissing, { kind: 'workspace', path: project, reason: 'missing', sessions: 2 })
  // A new session in that workspace is refused too.
  await assert.rejects(async () => harness.request('desktop:create-tab', null, profile.id, 'New', {}), /no longer exists/)
  assert.equal(harness.spawns.length, 0)

  await harness.flushConfig()
  const before = await readFile(join(directory, 'desktop.json'), 'utf8').catch(() => null)
  await mkdir(project)
  await harness.request('desktop:restart-tab', shown.id)
  assert.equal(harness.spawns.length, 1)
  assert.ok(sameFolderText(harness.spawns[0]!.cwd, project))
  assert.equal((await harness.request('desktop:get-state')).tabs.find((tab) => tab.id === shown.id)?.folderMissing, undefined)
  await harness.flushConfig()
  const after = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.ok(sameFolderText(after.profiles[0]!.path, project))
  assert.equal(after.profiles[0]!.id, profile.id)
  if (before) assert.equal((JSON.parse(before) as DesktopConfig).profiles[0]!.path, after.profiles[0]!.path)
}))

test('a replacement workspace folder repairs every session of the workspace, keeps its id, and moves a Copilot session there with -C', async () => fixture(async (harness, directory) => {
  const sessionId = '0f0f0f0f-1111-4222-8333-444444444444'
  const { project, profile } = configureMovable(harness, directory, [
    { title: 'Other', lastSessionId: null, launchWorktree: false },
    { title: 'Stored', lastSessionId: sessionId, launchWorktree: false },
  ], { changeDirectory: true, supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export', '--resume'] })
  // Copilot keeps the folder it last ran the session in.
  await mkdir(join(directory, 'session-state', sessionId), { recursive: true })
  await writeFile(join(directory, 'session-state', sessionId, 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { startTime: new Date().toISOString(), context: { cwd: project } } })}\n`)
  harness.createTestWindow()
  await harness.restoreSaved()
  assert.equal(harness.spawns.length, 0)
  const stored = (await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === 'Stored')!
  assert.equal(stored.folderMissing?.kind, 'workspace')

  // A folder that does not exist is refused and changes nothing.
  harness.chooseFolder(join(directory, 'nowhere'))
  await assert.rejects(async () => harness.request('desktop:choose-tab-folder', stored.id), /not a folder that exists/)
  const renamed = join(directory, 'renamed')
  await mkdir(renamed)
  harness.chooseFolder(renamed)
  const asked = harness.answerMessageBoxes(0)
  await harness.request('desktop:choose-tab-folder', stored.id)
  assert.match(asked[0]!.detail, /all 2 saved sessions of this workspace/)
  assert.match(asked[0]!.detail, /git worktree repair/)
  const started = harness.spawns.at(-1)!
  assert.ok(sameFolderText(started.cwd, renamed), started.cwd)
  assert.ok(started.args.includes(`--resume=${sessionId}`), started.args.join(' '))
  const moved = started.args.indexOf('-C')
  assert.ok(moved >= 0 && sameFolderText(started.args[moved + 1]!, renamed), `the session is moved to the new folder: ${started.args.join(' ')}`)
  // Copilot reports the resume in the new folder: the tab follows it, not the folder the session started in.
  await appendFile(join(directory, 'session-state', sessionId, 'events.jsonl'), `${JSON.stringify({ type: 'session.resume', data: { resumeTime: new Date().toISOString(), context: { cwd: renamed } } })}\n`)
  started.emitData('ready\r\n')
  await waitFor(async () => (await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === 'Stored')?.sessionCwd ?? null,
    (cwd) => cwd !== null && sameFolderText(cwd, renamed), 'the tab shows the folder the session runs in')

  const state = await harness.request('desktop:get-state')
  assert.equal(state.profiles[0]!.id, profile.id, 'the workspace keeps its id')
  assert.ok(sameFolderText(state.profiles[0]!.path, renamed))
  assert.equal(state.profiles[0]!.name, 'renamed')
  assert.equal(state.tabs.find((tab) => tab.title === 'Other')?.folderMissing, undefined, 'its other session is repaired too')
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.equal(saved.profiles[0]!.id, profile.id)
  assert.ok(sameFolderText(saved.profiles[0]!.path, renamed))
  assert.deepEqual(saved.profiles[0]!.tabs.map((tab) => tab.lastSessionId), [null, sessionId], 'the sessions keep their identity')

  // Until Copilot records the new folder (it may exit first), the move stays pending and the next resume moves it again.
  await harness.request('desktop:restart-tab', stored.id)
  assert.ok(harness.spawns.at(-1)!.args.includes('-C'), `still moved: ${harness.spawns.at(-1)!.args.join(' ')}`)
  await harness.flushConfig()
  const pending = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.equal(pending.profiles[0]!.tabs.find((tab) => tab.title === 'Stored')?.moveOnResume, true)
  // Once Copilot records the new folder, the move is done: the next restart resumes without -C.
  await writeFile(join(directory, 'session-state', sessionId, 'workspace.yaml'), `cwd: ${renamed}\n`)
  await harness.request('desktop:restart-tab', stored.id)
  assert.ok(!harness.spawns.at(-1)!.args.includes('-C'), harness.spawns.at(-1)!.args.join(' '))
  assert.equal((await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === 'Stored')?.moveOnResume, undefined)
  await harness.flushConfig()
  const done = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.equal(done.profiles[0]!.tabs.find((tab) => tab.title === 'Stored')?.moveOnResume, undefined)
}))

test('a session in a worktree the desktop made is not resumed in the project folder once that worktree is gone', async () => fixture(async (harness, directory) => {
  const sessionId = '1a1a1a1a-2222-4333-8444-555555555555'
  const { profile, capabilities } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  profile.tabs = [{ title: 'Made', lastSessionId: sessionId, launchWorktree: true }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id },
    { ...capabilities, changeDirectory: true, supportedOptions: [...capabilities.supportedOptions, '--resume'] })
  // Copilot last ran it in a worktree that has since been removed.
  const removed = join(directory, '..', `${profile.name}.worktrees`, 'made')
  await mkdir(join(directory, 'session-state', sessionId), { recursive: true })
  await writeFile(join(directory, 'session-state', sessionId, 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { startTime: new Date().toISOString(), context: { cwd: removed } } })}\n`)
  await writeFile(join(directory, 'session-state', sessionId, 'workspace.yaml'), `cwd: ${removed}\n`)
  harness.createTestWindow()
  await harness.restoreSaved()
  assert.equal(harness.spawns.length, 0)
  const tab = (await harness.request('desktop:get-state')).tabs[0]!
  assert.deepEqual(tab.folderMissing, { kind: 'folder', path: removed, reason: 'missing', sessions: 1 })
  // Choosing the project folder runs it there on purpose, moved with -C, and it is no longer a desktop-made worktree session.
  harness.chooseFolder(directory)
  harness.answerMessageBoxes(0)
  await harness.request('desktop:choose-tab-folder', tab.id)
  const started = harness.spawns.at(-1)!
  assert.ok(sameFolderText(started.cwd, directory), started.cwd)
  assert.ok(started.args.includes(`--resume=${sessionId}`) && started.args.includes('-C'), started.args.join(' '))
  const after = (await harness.request('desktop:get-state')).tabs[0]!
  assert.equal(after.launchWorktree, false, "it runs in the folder chosen, never in a new worktree")
  assert.equal(after.lastSessionId, sessionId)
}))

test('a workspace repair moves the sessions that run in the workspace folder, and never one in its own worktree', async () => fixture(async (harness, directory) => {
  const root = '2b2b2b2b-1111-4222-8333-444444444444'
  const sibling = '3c3c3c3c-1111-4222-8333-444444444444'
  const made = '4d4d4d4d-1111-4222-8333-444444444444'
  const { project, profile } = configureMovable(harness, directory, [
    { title: 'Sibling', lastSessionId: sibling, launchWorktree: false },
    { title: 'Made', lastSessionId: made, launchWorktree: true },
    { title: 'Root', lastSessionId: root, launchWorktree: false, active: true },
  ], { changeDirectory: true, supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export', '--resume'] })
  // The worktree the desktop made sits next to the project, so it survives the project's rename.
  const worktree = join(directory, 'project.worktrees', 'desktop-made')
  await mkdir(worktree, { recursive: true })
  for (const [id, cwd] of [[root, project], [sibling, project], [made, worktree]] as const) {
    await mkdir(join(directory, 'session-state', id), { recursive: true })
    await writeFile(join(directory, 'session-state', id, 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { startTime: new Date().toISOString(), context: { cwd } } })}\n`)
    await writeFile(join(directory, 'session-state', id, 'workspace.yaml'), `cwd: ${cwd}\n`)
  }
  harness.createTestWindow()
  await harness.restoreSaved()
  const tabs = (await harness.request('desktop:get-state')).tabs
  const renamed = join(directory, 'renamed')
  await mkdir(renamed)
  harness.chooseFolder(renamed)
  harness.answerMessageBoxes(0)
  // Repaired from the tab whose session runs in its own worktree: it stays there, without -C.
  await harness.request('desktop:choose-tab-folder', tabs.find((tab) => tab.title === 'Made')!.id)
  const started = harness.spawns.at(-1)!
  assert.ok(started.args.includes(`--resume=${made}`), started.args.join(' '))
  assert.ok(!started.args.includes('-C'), `a session in its own worktree is not moved: ${started.args.join(' ')}`)
  // The sessions in the workspace folder are moved on their next resume, even after a restart of the app.
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[0]!.tabs.map((tab) => [tab.title, tab.moveOnResume ?? false]), [['Sibling', true], ['Made', false], ['Root', true]])
  await harness.request('desktop:restart-tab', tabs.find((tab) => tab.title === 'Sibling')!.id)
  const sib = harness.spawns.at(-1)!
  const moved = sib.args.indexOf('-C')
  assert.ok(moved >= 0 && sameFolderText(sib.args[moved + 1]!, renamed), sib.args.join(' '))
  assert.equal((await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === 'Sibling')?.moveOnResume, true, 'pending until Copilot records the folder')
  await writeFile(join(directory, 'session-state', sibling, 'workspace.yaml'), `cwd: ${renamed}\n`)
  await harness.request('desktop:restart-tab', tabs.find((tab) => tab.title === 'Sibling')!.id)
  assert.ok(!harness.spawns.at(-1)!.args.includes('-C'), harness.spawns.at(-1)!.args.join(' '))
  assert.equal((await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === 'Sibling')?.moveOnResume, undefined, 'moved')
  assert.equal(profile.id, (await harness.request('desktop:get-state')).profiles[0]!.id)
}))

test('without -C, a moved session is not resumed while the folder Copilot recorded for it exists again', async () => fixture(async (harness, directory) => {
  const sibling = '5e5e5e5e-1111-4222-8333-444444444444'
  const { project } = configureMovable(harness, directory, [
    { title: 'Sibling', lastSessionId: sibling, launchWorktree: false },
    { title: 'Fresh', lastSessionId: null, launchWorktree: false, active: true },
  ], { supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export', '--resume'] })
  await mkdir(join(directory, 'session-state', sibling), { recursive: true })
  await writeFile(join(directory, 'session-state', sibling, 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { startTime: new Date().toISOString(), context: { cwd: project } } })}\n`)
  await writeFile(join(directory, 'session-state', sibling, 'workspace.yaml'), `cwd: ${project}\n`)
  harness.createTestWindow()
  await harness.restoreSaved()
  const tabs = (await harness.request('desktop:get-state')).tabs
  const renamed = join(directory, 'renamed')
  await mkdir(renamed)
  harness.chooseFolder(renamed)
  harness.answerMessageBoxes(0)
  // Repaired from a session with nothing stored, so the picker had no recorded folder to refuse.
  await harness.request('desktop:choose-tab-folder', tabs.find((tab) => tab.title === 'Fresh')!.id)
  const spawned = harness.spawns.length
  // The old folder is back: Copilot would resume the sibling there, so the restart is refused before anything starts.
  await mkdir(project)
  await assert.rejects(async () => harness.request('desktop:restart-tab', tabs.find((tab) => tab.title === 'Sibling')!.id), /resumes the conversation in its recorded folder/)
  assert.equal(harness.spawns.length, spawned)
  // With the old folder gone again, Copilot falls back to the folder it is started in.
  await rm(project, { recursive: true })
  await harness.request('desktop:restart-tab', tabs.find((tab) => tab.title === 'Sibling')!.id)
  const started = harness.spawns.at(-1)!
  assert.ok(sameFolderText(started.cwd, renamed) && started.args.includes(`--resume=${sibling}`) && !started.args.includes('-C'), started.args.join(' '))
}))

test('a pending move is decided for the session that resumes, even when the running CLI switches sessions during the restart', async () => fixture(async (harness, directory) => {
  const first = '6f6f6f6f-1111-4222-8333-444444444444'
  const second = '7a7a7a7a-1111-4222-8333-444444444444'
  const { project } = configureMovable(harness, directory, [
    { title: 'Moved', lastSessionId: first, launchWorktree: false, moveOnResume: true, active: true },
  ], { supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export', '--resume'] })
  await mkdir(project)
  const old = join(directory, 'old-project')
  const store = (id: string) => join(directory, 'session-state', id)
  for (const id of [first, second]) {
    await mkdir(store(id), { recursive: true })
    await writeFile(join(store(id), 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString(), context: { cwd: old } } })}\n`)
    await writeFile(join(store(id), 'workspace.yaml'), `cwd: ${old}\n`)
  }
  harness.createTestWindow()
  // The old folder is gone, so Copilot falls back to the folder it is started in, and the move stays pending.
  await harness.restoreSaved()
  const id = (await harness.request('desktop:get-state')).activeTabId!
  assert.equal(harness.spawns.length, 1)
  assert.ok(harness.spawns[0]!.args.includes(`--resume=${first}`), harness.spawns[0]!.args.join(' '))
  assert.equal((await harness.request('desktop:get-state')).tabs[0]!.moveOnResume, true)
  harness.configureBinding(id, 7700, [7700])
  await writeFile(join(store(first), 'inuse.7700.lock'), '')
  await harness.refreshRecords(id)
  // Copilot has recorded the new folder for the first session; the second one still points at the old folder, which is back.
  await writeFile(join(store(first), 'workspace.yaml'), `cwd: ${project}\n`)
  await mkdir(old)
  let release!: () => void
  harness.blockSpawnPlan(new Promise<void>((done) => { release = done }))
  const restarted = harness.request('desktop:restart-tab', id)
  const refused = assert.rejects(async () => restarted, /resumes the conversation in its recorded folder/)
  try {
    // While the restart is planned, the running CLI switches to the second session (as a native /resume reports it).
    await writeFile(join(store(second), 'inuse.7700.lock'), '')
    await appendFile(join(store(second), 'events.jsonl'), `${JSON.stringify({ type: 'session.resume', data: { resumeTime: new Date().toISOString() } })}\n${JSON.stringify({ type: 'user.message', data: { content: 'next', interactionId: 'in-second' } })}\n`)
    const switched = await harness.meetingCommand(id, 'start', second)
    assert.equal(switched.ok, true, switched.message)
    assert.equal((await harness.request('desktop:get-state')).tabs[0]!.lastSessionId, second)
  } finally {
    release()
  }
  await refused
  assert.equal(harness.spawns.length, 1, 'the second session is not resumed in its old folder')
  const after = (await harness.request('desktop:get-state')).tabs[0]!
  assert.equal(after.moveOnResume, true, 'the move stays pending')
  assert.notEqual(after.status, 'running')
}))

test('a pending move is decided again when the same session first gets a stored record during the restart', async () => fixture(async (harness, directory) => {
  const id = '8b8b8b8b-1111-4222-8333-444444444444'
  const { project } = configureMovable(harness, directory, [
    { title: 'Moved', lastSessionId: id, launchWorktree: false, moveOnResume: true, withholdAutoStart: true, active: true },
  ], { supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export', '--resume'] })
  await mkdir(project)
  harness.createTestWindow()
  await harness.restoreSaved()
  const tab = (await harness.request('desktop:get-state')).tabs[0]!
  assert.equal(tab.status, 'dormant')
  assert.equal(tab.moveOnResume, true)
  let release!: () => void
  harness.blockSpawnPlan(new Promise<void>((done) => { release = done }))
  const restarted = harness.request('desktop:restart-tab', tab.id)
  const refused = assert.rejects(async () => restarted, /resumes the conversation in its recorded folder/)
  try {
    // Copilot's first record of the session appears only now, in the old folder, which exists again.
    const old = join(directory, 'old-project')
    await mkdir(old)
    await mkdir(join(directory, 'session-state', id), { recursive: true })
    await writeFile(join(directory, 'session-state', id, 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString(), context: { cwd: old } } })}\n`)
    await writeFile(join(directory, 'session-state', id, 'workspace.yaml'), `cwd: ${old}\n`)
  } finally {
    release()
  }
  await refused
  assert.equal(harness.spawns.length, 0, 'the session is not resumed in its old folder')
}))

test('a pending move is decided again when the old folder comes back while the running session stops', async () => fixture(async (harness, directory) => {
  const id = '1e1e1e1e-1111-4222-8333-444444444444'
  const { project } = configureMovable(harness, directory, [
    { title: 'Moved', lastSessionId: id, launchWorktree: false, moveOnResume: true, active: true },
  ], { supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export', '--resume'] })
  await mkdir(project)
  const old = join(directory, 'old-project')
  await mkdir(join(directory, 'session-state', id), { recursive: true })
  await writeFile(join(directory, 'session-state', id, 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString(), context: { cwd: old } } })}\n`)
  await writeFile(join(directory, 'session-state', id, 'workspace.yaml'), `cwd: ${old}\n`)
  harness.createTestWindow()
  // The old folder is gone: Copilot falls back to the folder it is started in, and the move stays pending.
  await harness.restoreSaved()
  const tab = (await harness.request('desktop:get-state')).tabs[0]!
  assert.equal(harness.spawns.length, 1)
  assert.equal(tab.moveOnResume, true)
  let release!: () => void
  let stopping!: () => void
  const stopStarted = new Promise<void>((done) => { stopping = done })
  harness.blockSessionStop(tab.id, new Promise<void>((done) => { release = done }), () => stopping())
  const restarted = harness.request('desktop:restart-tab', tab.id)
  const refused = assert.rejects(async () => restarted, /resumes the conversation in its recorded folder/)
  try {
    await stopStarted
    await mkdir(old)
  } finally {
    release()
  }
  await refused
  assert.equal(harness.spawns.length, 1, 'the session is not resumed in its old folder')
}))

test('a workspace repair never moves a conversation Copilot runs in a surviving linked worktree of the project', async (t) => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (harness, directory) => {
    const { execFileSync } = await import('node:child_process')
    const globalConfig = join(directory, 'gitconfig')
    writeFileSync(globalConfig, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n')
    const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' }
    const run = (cwd: string, ...args: string[]): void => { execFileSync(git.path, args, { cwd, env, stdio: 'ignore' }) }
    const inWorktree = randomSessionId()
    const below = randomSessionId()
    const throughLink = randomSessionId()
    const { project } = configureMovable(harness, directory, [
      { title: 'Root', lastSessionId: null, launchWorktree: false, active: true },
      // No worktree launch setting: Copilot's own record puts this conversation in a linked worktree.
      { title: 'Feature', lastSessionId: inWorktree, launchWorktree: false },
      // Recorded in a folder below that worktree's root.
      { title: 'Deeper', lastSessionId: below, launchWorktree: false },
      // Recorded through a link to that worktree.
      { title: 'Linked', lastSessionId: throughLink, launchWorktree: false },
    ], { changeDirectory: true, supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export', '--resume'] })
    await mkdir(project)
    run(project, 'init', '-q')
    writeFileSync(join(project, 'a.txt'), 'one\n')
    run(project, 'add', '.')
    run(project, 'commit', '-q', '-m', 'init')
    // More worktrees than the picker lists, all sorted before the one the conversations run in.
    for (let index = 0; index < 50; index++) {
      const name = `a${String(index).padStart(2, '0')}`
      run(project, 'worktree', 'add', '-q', '-b', name, join(directory, 'project.worktrees', name), 'HEAD')
    }
    const worktree = join(directory, 'project.worktrees', 'feature')
    run(project, 'worktree', 'add', '-q', '-b', 'feature', worktree, 'HEAD')
    const subfolder = join(worktree, 'src')
    await mkdir(subfolder)
    const link = join(directory, 'link-to-feature')
    await symlink(worktree, link, process.platform === 'win32' ? 'junction' : 'dir')
    for (const [id, cwd] of [[inWorktree, worktree], [below, subfolder], [throughLink, link]] as const) {
      await mkdir(join(directory, 'session-state', id), { recursive: true })
      await writeFile(join(directory, 'session-state', id, 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString(), context: { cwd } } })}\n`)
      await writeFile(join(directory, 'session-state', id, 'workspace.yaml'), `cwd: ${cwd}\n`)
    }
    // The project is renamed and its worktree links repaired, as the recovery notice suggests.
    const renamed = join(directory, 'renamed')
    await rename(project, renamed)
    run(renamed, 'worktree', 'repair')
    harness.createTestWindow()
    await harness.restoreSaved()
    const tabs = (await harness.request('desktop:get-state')).tabs
    harness.chooseFolder(renamed)
    harness.answerMessageBoxes(0)
    await harness.request('desktop:choose-tab-folder', tabs.find((tab) => tab.title === 'Root')!.id)
    for (const [title, id] of [['Feature', inWorktree], ['Deeper', below], ['Linked', throughLink]] as const) {
      await harness.request('desktop:restart-tab', tabs.find((tab) => tab.title === title)!.id)
      const started = harness.spawns.at(-1)!
      assert.ok(started.args.includes(`--resume=${id}`), started.args.join(' '))
      assert.ok(!started.args.includes('-C'), `${title} stays in its worktree: ${started.args.join(' ')}`)
      assert.equal((await harness.request('desktop:get-state')).tabs.find((tab) => tab.title === title)?.moveOnResume, undefined, 'nothing left to move')
    }
  })
})

test('a worktree the desktop made that is removed while the running session stops is reported, not swapped for the project folder', async () => fixture(async (harness, directory) => {
  const id = '2f2f2f2f-1111-4222-8333-444444444444'
  const { project } = configureMovable(harness, directory, [
    { title: 'Made', lastSessionId: id, launchWorktree: true, active: true },
  ], { supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export', '--resume'] })
  await mkdir(project)
  const worktree = join(directory, 'project.worktrees', 'made')
  await mkdir(worktree, { recursive: true })
  await mkdir(join(directory, 'session-state', id), { recursive: true })
  await writeFile(join(directory, 'session-state', id, 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { sessionId: id, startTime: new Date().toISOString(), context: { cwd: worktree } } })}\n`)
  await writeFile(join(directory, 'session-state', id, 'workspace.yaml'), `cwd: ${worktree}\n`)
  harness.createTestWindow()
  await harness.restoreSaved()
  const tab = (await harness.request('desktop:get-state')).tabs[0]!
  assert.equal(harness.spawns.length, 1)
  let release!: () => void
  let stopping!: () => void
  const stopStarted = new Promise<void>((done) => { stopping = done })
  harness.blockSessionStop(tab.id, new Promise<void>((done) => { release = done }), () => stopping())
  const restarted = harness.request('desktop:restart-tab', tab.id)
  const refused = assert.rejects(async () => restarted)
  try {
    await stopStarted
    await rm(worktree, { recursive: true })
  } finally {
    release()
  }
  await refused
  assert.equal(harness.spawns.length, 1, 'nothing starts in the project folder instead')
  const after = (await harness.request('desktop:get-state')).tabs[0]!
  assert.deepEqual(after.folderMissing, { kind: 'folder', path: worktree, reason: 'missing', sessions: 1 })
  assert.equal(after.lastSessionId, id, 'the session binding is kept')
}))

test('a session repaired to the project folder keeps its worktree binding when the project folder is gone by the write', async () => fixture(async (harness, directory) => {
  const gone = join(directory, 'gone-worktree')
  const { project } = configureMovable(harness, directory, [{ title: 'Gone', lastSessionId: null, launchWorktree: false, launchWorktreePath: gone }])
  await mkdir(project)
  harness.createTestWindow()
  await harness.restoreSaved()
  await harness.flushConfig()
  const tab = (await harness.request('desktop:get-state')).tabs[0]!
  assert.equal(tab.folderMissing?.kind, 'worktree')
  harness.chooseFolder(project)
  const asked = harness.answerMessageBoxes(0)
  let release!: () => void
  harness.holdConfigWrite(new Promise<void>((done) => { release = done }))
  const repaired = harness.request('desktop:choose-tab-folder', tab.id)
  const refused = assert.rejects(async () => repaired, /no longer exists, so the folder was not changed/)
  try {
    await waitFor(async () => asked.length, (count) => count === 1, 'the repair is confirmed')
    await pause(500)
    await rm(project, { recursive: true })
  } finally {
    release()
  }
  await refused
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.ok(sameFolderText(saved.profiles[0]!.tabs[0]!.launchWorktreePath ?? '', gone), JSON.stringify(saved.profiles[0]!.tabs[0]))
}))

test('a failed repair does not undo a workspace name saved while it waited', async () => fixture(async (harness, directory) => {
  const { profile } = configureMovable(harness, directory, [{ title: 'One', lastSessionId: null, launchWorktree: false }])
  harness.createTestWindow()
  await harness.restoreSaved()
  await harness.flushConfig()
  const tab = (await harness.request('desktop:get-state')).tabs[0]!
  const renamed = join(directory, 'renamed')
  await mkdir(renamed)
  harness.chooseFolder(renamed)
  const asked = harness.answerMessageBoxes(0)
  let release!: () => void
  harness.holdConfigWrite(new Promise<void>((done) => { release = done }))
  const repaired = harness.request('desktop:choose-tab-folder', tab.id)
  const refused = assert.rejects(async () => repaired, /no longer exists/)
  let named: Promise<unknown> = Promise.resolve()
  try {
    await waitFor(async () => asked.length, (count) => count === 1, 'the repair is confirmed')
    await pause(500)
    // The person renames the workspace in Settings while the repair waits.
    named = harness.requestSettings('desktop-settings:update-workspace-profile', profile.id, 'Kept name', profile.permissionPreset, profile.defaultResumeMode, profile.launch, undefined)
    await pause(200)
    await rm(renamed, { recursive: true })
  } finally {
    release()
  }
  await refused
  await named
  assert.equal((await harness.request('desktop:get-state')).profiles[0]!.name, 'Kept name')
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.equal(saved.profiles[0]!.name, 'Kept name')
}))

test('a repaired folder that is gone by the time the settings are written leaves the saved folder as it was', async () => fixture(async (harness, directory) => {
  const { project } = configureMovable(harness, directory, [{ title: 'One', lastSessionId: null, launchWorktree: false }])
  harness.createTestWindow()
  await harness.restoreSaved()
  await harness.flushConfig()
  const tab = (await harness.request('desktop:get-state')).tabs[0]!
  const renamed = join(directory, 'renamed')
  await mkdir(renamed)
  harness.chooseFolder(renamed)
  const asked = harness.answerMessageBoxes(0)
  let release!: () => void
  harness.holdConfigWrite(new Promise<void>((done) => { release = done }))
  const repaired = harness.request('desktop:choose-tab-folder', tab.id)
  const refused = assert.rejects(async () => repaired, /no longer exists, so the folder was not changed/)
  try {
    await waitFor(async () => asked.length, (count) => count === 1, 'the repair is confirmed')
    await pause(500)
    await rm(renamed, { recursive: true })
  } finally {
    release()
  }
  await refused
  const state = await harness.request('desktop:get-state')
  assert.ok(sameFolderText(state.profiles[0]!.path, project), state.profiles[0]!.path ?? 'missing folder')
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.ok(sameFolderText(saved.profiles[0]!.path, project), saved.profiles[0]!.path ?? 'missing folder')
  assert.equal(harness.spawns.length, 0)
}))

test('a workspace repair never moves a saved tab from an older release that runs in a worktree by the workspace setting', async () => fixture(async (harness, directory) => {
  const project = join(directory, 'project')
  const profile = createWorkspaceProfile(project, 'default')
  profile.defaultResumeMode = 'new'
  profile.launch = { ...profile.launch, worktree: true }
  profile.tabs = [
    { title: 'Root', lastSessionId: null, launchWorktree: false, active: true },
    ...Array.from({ length: MAX_MAX_SESSION_TABS - 1 }, (_, index) => ({ title: `Filler ${index}`, lastSessionId: null, launchWorktree: false })),
    // Held back by the tab limit; this one was saved before launchWorktree was recorded.
    { title: 'Legacy', lastSessionId: '9c9c9c9c-1111-4222-8333-444444444444' },
    { title: 'Plain', lastSessionId: '0d0d0d0d-1111-4222-8333-444444444444', launchWorktree: false },
  ]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id },
    { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true, changeDirectory: true,
      supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export', '--resume'] })
  harness.createTestWindow()
  await harness.restoreSaved()
  assert.ok(!(await harness.request('desktop:get-state')).tabs.some((tab) => tab.title === 'Legacy' || tab.title === 'Plain'), 'both are held back')
  const renamed = join(directory, 'renamed')
  await mkdir(renamed)
  harness.chooseFolder(renamed)
  harness.answerMessageBoxes(0)
  await harness.request('desktop:choose-tab-folder', (await harness.request('desktop:get-state')).tabs[0]!.id)
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[0]!.tabs.filter((tab) => !tab.title.startsWith('Filler')).map((tab) => [tab.title, tab.moveOnResume ?? false]),
    [['Root', false], ['Legacy', false], ['Plain', true]])
}))

test('a session repaired to the project folder never starts in a new worktree, even where the project makes one for each session', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  profile.launch = { ...profile.launch, worktree: true }
  const gone = join(directory, 'gone-worktree')
  profile.tabs = [{ title: 'Gone', lastSessionId: null, launchWorktree: false, launchWorktreePath: gone }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, capabilities)
  harness.createTestWindow()
  await harness.restoreSaved()
  const tab = (await harness.request('desktop:get-state')).tabs[0]!
  assert.equal(tab.folderMissing?.reason, 'missing')
  harness.chooseFolder(directory)
  harness.answerMessageBoxes(0)
  await harness.request('desktop:choose-tab-folder', tab.id)
  const started = harness.spawns.at(-1)!
  assert.ok(sameFolderText(started.cwd, directory), started.cwd)
  assert.ok(!started.args.some((arg) => arg.startsWith('--worktree')), started.args.join(' '))
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.equal(saved.profiles[0]!.tabs[0]!.launchWorktree, false)
  assert.equal(saved.profiles[0]!.tabs[0]!.launchWorktreePath, undefined)
}))

test('two workspaces repaired at once cannot both take one folder', async () => fixture(async (harness, directory) => {
  const first = createWorkspaceProfile(join(directory, 'first-gone'), 'default')
  const second = createWorkspaceProfile(join(directory, 'second-gone'), 'default')
  first.tabs = [{ title: 'First', lastSessionId: null, launchWorktree: false }]
  second.tabs = [{ title: 'Second', lastSessionId: null, launchWorktree: false }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [first, second], activeProfileId: first.id },
    { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true, supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export'] })
  harness.createTestWindow()
  await harness.restoreSaved()
  const tabs = (await harness.request('desktop:get-state')).tabs
  const shared = join(directory, 'shared')
  await mkdir(shared)
  harness.chooseFolder(shared)
  harness.answerMessageBoxes(0)
  const results = await Promise.allSettled(['First', 'Second'].map((title) => harness.request('desktop:choose-tab-folder', tabs.find((tab) => tab.title === title)!.id)))
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1, JSON.stringify(results.map((result) => result.status === 'rejected' ? String(result.reason) : 'ok')))
  assert.match(String((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason), /already the folder of another workspace/)
  const profiles = (await harness.request('desktop:get-state')).profiles
  assert.equal(profiles.filter((profile) => sameFolderText(profile.path, shared)).length, 1)
}))

test('two replacement dialogs of one workspace cannot both change it', async () => fixture(async (harness, directory) => {
  configureMovable(harness, directory, [
    { title: 'One', lastSessionId: null, launchWorktree: false },
    { title: 'Two', lastSessionId: null, launchWorktree: false },
  ])
  harness.createTestWindow()
  await harness.restoreSaved()
  const [one, two] = (await harness.request('desktop:get-state')).tabs
  const first = join(directory, 'first')
  await mkdir(first)
  harness.chooseFolder(first)
  harness.answerMessageBoxes(0)
  const results = await Promise.allSettled([harness.request('desktop:choose-tab-folder', one!.id), harness.request('desktop:choose-tab-folder', two!.id)])
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1, JSON.stringify(results.map((result) => result.status === 'rejected' ? String(result.reason) : 'ok')))
  assert.match(String((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason), /changed while the dialog was open/)
  assert.ok(sameFolderText((await harness.request('desktop:get-state')).profiles[0]!.path, first))
}))
