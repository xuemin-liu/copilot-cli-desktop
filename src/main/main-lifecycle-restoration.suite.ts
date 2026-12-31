import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  mkdir,
  readFile,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
  type DesktopConfig,
  readDesktopConfig,
  writeDesktopConfig,
} from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import type { WorkspaceProfile } from './types.js'
import type { CliQuotasState } from './cli-quota-types.js'
import { MAX_MAX_SESSION_TABS } from './session-tab-limit.js'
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
  SOURCE,
} from './main-lifecycle.helpers.suite.js'

test('a scheduled tab preserves saved tabs before workspace restoration, including when Copilot is unavailable', async () => {
  for (const cli of ['codex', 'copilot'] as const) await fixture(async (h, directory) => {
    const { profile, capabilities } = configure(h, directory)
    capabilities.supportedOptions.push('--interactive')
    profile.tabs = [{ title: 'Saved session', lastSessionId: SOURCE }]
    h.mockOtherCliSideChat()
    await h.scheduleBeforeRestore(profile.id, cli)
    assert.equal(h.spawns.length, 1)
    assert.match(h.spawns[0]!.args.at(-1)!, /scheduled · run/)
    assert.deepEqual(profile.tabs.map(tab => tab.title), [cli === 'codex' ? 'Scheduled · Codex CLI · timer' : 'Scheduled · Copilot CLI · timer', 'Saved session'])
    assert.equal(profile.tabs[1]?.lastSessionId, SOURCE)
  })
})

test('manual launches before restoration preserve pending tabs on disk and across background listing', async () => {
  for (const cli of ['copilot', 'codex'] as const) await fixture(async (h, directory) => {
    const { profile, capabilities } = configure(h, directory)
    const path = join(directory, 'second')
    await mkdir(path)
    const second = createWorkspaceProfile(path)
    second.tabs = [
      { title: 'Older', cli: 'claude', lastSessionId: SOURCE, active: true },
      { title: 'Another', cli: 'claude', lastSessionId: SOURCE },
    ]
    h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, second], activeProfileId: profile.id }, capabilities)
    h.mockOtherCliSideChat()
    const first = await h.createMain()
    const opened = await h.request('desktop:create-tab', 'new', second.id, 'Manual', cli === 'codex' ? { cli } : undefined)
    assert.equal(opened.tabs.length, 2, 'the launch does not restore pending tabs')
    await h.flushConfig()
    const saved = await readDesktopConfig(join(directory, 'desktop.json'))
    const tabs = saved.profiles.find(p => p.id === second.id)!.tabs
    assert.deepEqual(tabs.map(tab => tab.title), ['Manual', 'Older', 'Another'])
    assert.deepEqual(tabs.filter(tab => tab.active).map(tab => tab.title), ['Manual'])
    assert.deepEqual(tabs.slice(1).map(tab => [tab.cli, tab.lastSessionId]), [['claude', SOURCE], ['claude', SOURCE]])

    if (cli === 'copilot') {
      await h.resetRuntimeForColdStartForTest()
      h.configure(saved, capabilities)
      await h.restoreSaved()
      const restored = await h.request('desktop:get-state')
      assert.equal(restored.tabs.find(tab => tab.id === restored.activeTabId)?.title, 'Manual')
      return
    }
    await h.request('desktop:activate-profile', first.activeProfileId)
    await h.restoreSaved()
    await h.restoreSaved()
    const switched = await h.request('desktop:activate-profile', second.id)
    assert.equal(switched.activeTabId, opened.activeTabId)
    assert.deepEqual(switched.tabs.filter(tab => tab.workspaceProfileId === second.id).map(tab => [tab.title, tab.status]),
      [['Manual', 'running'], ['Older', 'dormant'], ['Another', 'dormant']])
    assert.equal(h.spawns.length, 2)
  })
})

test('saving a summary before restoration keeps a previously active legacy tab identifiable on restart', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  profile.tabs = [{ title: 'Legacy', lastSessionId: SOURCE, active: true }]
  h.createTestWindow()
  const state = await h.request('desktop:create-tab', 'new', profile.id, 'Manual')
  await h.request('desktop:unload-tab', state.activeTabId)
  const query = { text: 'Legacy', workspaceId: profile.id, cli: null, status: null, offset: 0 }
  const legacy = async () => (await h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', query)).rows[0]!
  const id = (await legacy()).id
  await h.request('desktop:save-session-summary', id, 'Keep my note')
  await h.flushConfig()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.equal(saved.profiles[0]!.tabs.find(tab => tab.title === 'Legacy')?.catalogId, id)
  await h.resetRuntimeForColdStartForTest()
  h.configure(saved, capabilities)
  assert.equal((await legacy()).summary, 'Keep my note')
}))

test('reopening a closed session before restoration respects the saved workspace tab limit', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  profile.tabs = Array.from({ length: MAX_MAX_SESSION_TABS - 1 }, (_, i) => ({ title: 'Saved ' + i, lastSessionId: null }))
  const row: ClosedDesktopSession = {
    id: randomUUID(), workspaceId: profile.id, workspaceName: profile.name, workspacePath: directory,
    cwd: directory, tab: { title: 'Closed', lastSessionId: SOURCE }, closedAt: Date.now(),
  }
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id,
    sessionArchive: { version: 1, closed: [row], summaries: {} } }, capabilities)
  h.createTestWindow()
  const store = join(directory, 'session-state', SOURCE)
  await mkdir(store, { recursive: true })
  await writeFile(join(store, 'events.jsonl'), JSON.stringify({
    type: 'session.start', data: { startTime: new Date().toISOString(), context: { cwd: directory } },
  }) + '\n')
  await h.request('desktop:create-tab', 'new', profile.id, 'Manual')
  await assert.rejects(h.request('desktop:open-desktop-session', row.id), /saved tabs/)
  assert.equal(h.spawns.length, 1)
  await h.flushConfig()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.equal(saved.profiles[0]!.tabs.at(-1)?.title, 'Saved ' + (MAX_MAX_SESSION_TABS - 2))
}))

test('launches before restoration cannot exceed the saved workspace tab limit', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.tabs = Array.from({ length: MAX_MAX_SESSION_TABS - 1 }, (_, i) => ({ title: 'Saved ' + i, lastSessionId: null }))
  const expected = profile.tabs.map(tab => tab.title)
  h.mockOtherCliSideChat()
  await h.request('desktop:create-tab', 'new', profile.id, 'Manual')
  await assert.rejects(h.request('desktop:create-tab', 'new', profile.id, 'One too many', { cli: 'codex' }), /saved tabs/)
  assert.equal(h.spawns.length, 1)
  await h.flushConfig()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.deepEqual(saved.profiles[0]!.tabs.map(tab => tab.title), ['Manual', ...expected])
  await h.resetRuntimeForColdStartForTest()
  h.configure(saved, EMPTY_COPILOT_CAPABILITIES)
  await assert.rejects(h.createMain(), /saved tabs/)
  assert.equal(h.spawns.length, 1)
}))

test('failed launch before restoration returns to the previous project after background listing', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  profile.tabs = [{ title: 'Original', lastSessionId: SOURCE }]
  const path = join(directory, 'second')
  await mkdir(path)
  const second = createWorkspaceProfile(path)
  second.tabs = [{ title: 'First', lastSessionId: null }, { title: 'Selected', lastSessionId: FORK, active: true }]
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, second], activeProfileId: profile.id }, capabilities)
  let release!: () => void, started!: () => void
  const starting = new Promise<void>(resolve => { started = resolve })
  h.setNextSpawn(() => { started(); return new Promise<void>(resolve => { release = resolve }) })
  const restore = h.restoreSaved()
  await starting
  let fail!: (error: Error) => void, entered!: () => void
  const pending = new Promise<void>(resolve => { entered = resolve })
  h.setNextSpawn(() => { entered(); return new Promise<void>((_, reject) => { fail = reject }) })
  const launch = assert.rejects(h.request('desktop:create-tab', 'new', second.id), /failed launch/)
  await pending
  release()
  await restore
  fail(new Error('failed launch'))
  await launch
  const state = await h.request('desktop:get-state')
  assert.equal(state.activeProfileId, profile.id)
  assert.equal(state.tabs.find(tab => tab.id === state.activeTabId)?.title, 'Original')
  await h.flushConfig()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  const tabs = saved.profiles.find(p => p.id === second.id)!.tabs
  assert.deepEqual(tabs.map(tab => [tab.title, !!tab.active]), [['First', false], ['Selected', true]])
  const switched = await h.request('desktop:activate-profile', second.id)
  assert.equal(switched.tabs.find(tab => tab.id === switched.activeTabId)?.title, 'Selected')
}))

test('failed manual launches before restoration keep the saved selection', async () => {
  for (const cli of ['copilot', 'codex'] as const) await fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    profile.tabs = [{ title: 'Saved', lastSessionId: SOURCE, active: true }]
    h.mockOtherCliSideChat()
    h.setNextSpawn(async () => { throw new Error('failed launch') })
    await assert.rejects(h.request('desktop:create-tab', 'new', profile.id, 'Manual', cli === 'codex' ? { cli } : undefined), /failed launch/)
    await h.flushConfig()
    const saved = await readDesktopConfig(join(directory, 'desktop.json'))
    assert.deepEqual(saved.profiles[0]!.tabs.map(tab => [tab.lastSessionId, tab.active]), [[SOURCE, true]])
  })
})

test('registering WSL and temporary reviewer tabs before restoration retains saved tabs only once', async () => {
  for (const wsl of [true, false]) await fixture(async (h, directory) => {
    const profile = createWorkspaceProfile(wsl ? { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' } : directory)
    profile.tabs = [{ title: 'Saved', lastSessionId: SOURCE, active: true }]
    h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
    if (wsl) await h.createWslCopilot(profile.id)
    else await h.addBackgroundReviewer(profile.id, null)
    h.registerAndSaveTab(profile.id)
    h.registerAndSaveTab(profile.id)
    assert.deepEqual(profile.tabs.map(tab => tab.title), wsl ? ['WSL Copilot', 'Saved'] : ['Saved'])
    assert.equal(profile.tabs.at(-1)?.active, wsl ? undefined : true)
  })
})

test('cancelling a scheduled launch during preparation reports the interruption without spawning', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.mockOtherCliSideChat()
  await assert.rejects(h.scheduleBeforeRestore(profile.id, 'codex', true), /Automatic work stopped/)
  assert.equal(h.spawns.length, 0)
}))

test('workspace session creation targets an inactive profile without restoring its saved tabs', async () => fixture(async (harness, directory) => {
  const first = createWorkspaceProfile(directory)
  const targetPath = join(directory, 'second'); await mkdir(targetPath)
  const second = createWorkspaceProfile(targetPath, 'read-only')
  second.defaultResumeMode = 'continue'
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [first, second], activeProfileId: first.id }, { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true })
  const original = await harness.createMain()
  second.tabs = [{ title: 'Saved session', lastSessionId: SOURCE }]
  // Continue resumes only when Copilot has a session stored.
  await mkdir(join(directory, 'session-state', SOURCE), { recursive: true })
  await writeFile(join(directory, 'session-state', SOURCE, 'events.jsonl'), '{"type":"session.start","data":{}}\n')
  const state = await harness.request('desktop:create-tab', null, second.id)
  assert.equal(harness.spawns.length, 2)
  assert.equal(harness.spawns[1]!.cwd, targetPath)
  assert.ok(harness.spawns[1]!.args.includes('--continue'))
  assert.equal(harness.spawns[0]!.stopped, false)
  assert.equal(state.activeProfileId, second.id)
  const created = state.tabs.find((tab) => tab.id === state.activeTabId)!
  assert.equal(created.workspaceProfileId, second.id)
  assert.equal(created.sessionPermissionPreset, 'read-only')
  assert.notEqual(created.lastSessionId, SOURCE)
  assert.ok(state.tabs.some((tab) => tab.id === original.activeTabId))
  for (const invalid of ['missing-profile', null, 42]) {
    await assert.rejects(async () => harness.request('desktop:create-tab', 'new', invalid), /workspace profile/)
  }
  assert.equal(harness.spawns.length, 2)
}))

test('failed workspace starts restore consistent selection without overriding a newer session', async () => {
  for (const scenario of ['no-tabs', 'existing-tab', 'newer-session']) await fixture(async (harness, directory) => {
    const first = createWorkspaceProfile(directory)
    const secondPath = join(directory, 'second'); await mkdir(secondPath)
    const thirdPath = join(directory, 'third'); await mkdir(thirdPath)
    const second = createWorkspaceProfile(secondPath), third = createWorkspaceProfile(thirdPath)
    harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [first, second, third], activeProfileId: first.id }, EMPTY_COPILOT_CAPABILITIES)
    const original = scenario === 'no-tabs' ? null : await harness.createMain()
    let rejectSpawn!: (error: Error) => void, entered!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    harness.setNextSpawn(() => { entered(); return new Promise<void>((_resolve, reject) => { rejectSpawn = reject }) })
    const failed = harness.request('desktop:create-tab', null, second.id)
    const rejection = assert.rejects(failed, /workspace unavailable/)
    await started
    const newer = scenario === 'newer-session' ? await harness.request('desktop:create-tab', null, third.id) : null
    rejectSpawn(new Error('workspace unavailable'))
    await rejection
    const state = await harness.request('desktop:get-state')
    assert.equal(state.activeProfileId, newer ? third.id : first.id)
    assert.equal(state.activeTabId, newer?.activeTabId ?? original?.activeTabId ?? null)
    assert.ok(state.tabs.every((tab) => tab.workspaceProfileId !== second.id))
    assert.ok(harness.spawns.every((spawn) => !spawn.stopped))
    await harness.flushConfig()
    const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8'))
    assert.equal(saved.activeProfileId, state.activeProfileId)
    assert.equal(saved.profiles.find((profile: WorkspaceProfile) => profile.id === second.id).tabs.length, 0)
  })
})

test('concurrent profile restoration coalesces to one set of session processes', async () => {
  await fixture(async (harness, directory) => {
    const { profile } = configure(harness, directory)
    profile.tabs = [{ title: 'Main', lastSessionId: SOURCE }, { title: 'Side', lastSessionId: FORK, sideChat: true, sideParentSessionId: SOURCE }]
    await Promise.all([harness.restore(), harness.restore()])
    const state = await harness.request('desktop:get-state')
    assert.equal(state.tabs.length, 2)
    assert.equal(harness.spawns.length, 2)
  })
})

test('restoring one workspace preserves saved sessions in other workspaces on disk', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const secondPath = join(directory, 'second'); await mkdir(secondPath)
  const second = createWorkspaceProfile(secondPath)
  profile.tabs = [{ title: 'First workspace', lastSessionId: SOURCE }]
  second.tabs = [{ title: 'Second workspace', lastSessionId: FORK }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, second], activeProfileId: profile.id }, capabilities)

  await harness.restore()
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[1]!.tabs.map(tab => tab.lastSessionId), [FORK])
  const state = await harness.request('desktop:activate-profile', second.id)
  assert.ok(state.tabs.some(tab => tab.lastSessionId === FORK))
}))

test('startup lists all saved workspaces, starts only the shown tab, and retains the selected workspace', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const secondPath = join(directory, 'second'); await mkdir(secondPath)
  const second = createWorkspaceProfile(secondPath)
  const unused = createWorkspaceProfile(join(directory, 'unused'))
  profile.tabs = [{ title: 'First workspace', lastSessionId: SOURCE }]
  second.tabs = [{ title: 'Second workspace', lastSessionId: FORK }]
  // Both sessions are in Copilot's store, so both resume.
  for (const id of [SOURCE, FORK]) { await mkdir(join(directory, 'session-state', id), { recursive: true }); await writeFile(join(directory, 'session-state', id, 'events.jsonl'), '{"type":"session.start"}\n') }
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, second, unused], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  const state = await harness.request('desktop:get-state')
  assert.deepEqual(state.tabs.map(tab => tab.lastSessionId), [SOURCE, FORK])
  assert.deepEqual(harness.spawns.map(spawn => spawn.cwd), [directory], 'the other workspace tab waits for Resume')
  assert.ok(harness.spawns[0]!.args.includes(`--resume=${SOURCE}`))
  assert.deepEqual(state.tabs.map(tab => tab.status), ['running', 'dormant'])
  assert.equal(state.activeProfileId, profile.id)
  assert.equal(state.tabs.find(tab => tab.id === state.activeTabId)?.workspaceProfileId, profile.id)
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.equal(saved.activeProfileId, profile.id)
  assert.deepEqual(saved.profiles.map(entry => entry.tabs.length), [1, 1, 0])
  // Showing it does not start it; Resume does.
  await harness.request('desktop:activate-tab', state.tabs[1]!.id)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(harness.spawns.length, 1, 'showing a stopped tab does not start it')
  await harness.request('desktop:restart-tab', state.tabs[1]!.id)
  assert.equal(harness.spawns.length, 2)
  assert.equal(harness.spawns[1]!.cwd, secondPath)
  assert.ok(harness.spawns[1]!.args.includes(`--resume=${FORK}`))
  // Explicitly closing a restored tab must still remove it from the next restart.
  await harness.request('desktop:close-tab', state.tabs[1]!.id)
  await harness.flushConfig()
  const closed = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(closed.profiles[1]!.tabs, [])
  await harness.request('desktop:activate-profile', second.id)
  assert.equal(harness.spawns.length, 3, 'an explicitly emptied workspace can start a fresh tab')
}))

test('a restored tab that fails to start stays saved, shows as crashed, and starts on restart', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Not shown', lastSessionId: SOURCE }, { title: 'Temporarily unavailable', lastSessionId: FORK }]
  harness.setNextSpawn(async () => { throw new Error('temporary PTY failure') })
  await harness.restore()
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[0]!.tabs.map(tab => tab.lastSessionId), [SOURCE, FORK])
  const failed = await harness.request('desktop:get-state')
  assert.deepEqual(failed.tabs.map(tab => tab.status), ['dormant', 'crashed'], 'a failure is not retried each time the tab is shown')
  assert.equal(harness.spawns.length, 0)
  const restarted = await harness.request('desktop:restart-tab', failed.activeTabId)
  assert.deepEqual(restarted.tabs.map(tab => tab.status), ['dormant', 'running'])
  assert.ok(harness.spawns[0]!.args.some(arg => arg.endsWith(FORK)), harness.spawns[0]!.args.join(' '))
}))

test('a restart starts only the tab that was on screen, and every other tab waits for Resume', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  // Two sessions with one name: the one on screen was not the last one saved.
  profile.tabs = [{ title: 'x', lastSessionId: SOURCE, active: true }, { title: 'x', lastSessionId: FORK }]
  await harness.restore()
  const state = await harness.request('desktop:get-state')
  assert.equal(state.activeTabId, state.tabs[0]!.id)
  assert.deepEqual(state.tabs.map(tab => tab.status), ['running', 'dormant'])
  assert.equal(harness.spawns.length, 1)
  assert.ok(harness.spawns[0]!.args.some(arg => arg.endsWith(SOURCE)), harness.spawns[0]!.args.join(' '))
  await harness.request('desktop:activate-tab', state.tabs[1]!.id)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(harness.spawns.length, 1, 'showing the stopped tab does not start it')
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[0]!.tabs.map(tab => [tab.lastSessionId, tab.active ?? false]), [[SOURCE, false], [FORK, true]])
}))

test('a lowered session tab limit restores every saved tab and refuses only new ones', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  profile.tabs = [{ title: 'First', lastSessionId: SOURCE }, { title: 'Second', lastSessionId: FORK, active: true }]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, maxSessionTabs: 1, profiles: [profile], activeProfileId: profile.id }, capabilities)
  await harness.restore()
  const state = await harness.request('desktop:get-state')
  assert.deepEqual(state.tabs.map(tab => tab.lastSessionId), [SOURCE, FORK], 'tabs open before the limit was lowered stay open')
  assert.equal(state.activeTabId, state.tabs[1]!.id, 'the tab that was on screen is shown again')
  assert.equal(state.maxSessionTabs, 1)
  await assert.rejects(async () => harness.request('desktop:create-tab', 'new', profile.id), /No more than 1 session tabs/)
  const raised = await harness.requestSettings('desktop-settings:update-preferences', { maxSessionTabs: 3 }) as { maxSessionTabs: number }
  assert.equal(raised.maxSessionTabs, 3)
  assert.equal((await harness.request('desktop:get-state')).maxSessionTabs, 3)
  await harness.request('desktop:create-tab', 'new', profile.id)
  assert.equal((await harness.request('desktop:get-state')).tabs.length, 3)
}))

test('dormant CLI tabs never create browsers when polled or resumed', async()=>fixture(async(harness,directory)=>{
  const {profile}=configure(harness,directory);profile.tabs=[{title:'Stopped',lastSessionId:SOURCE},{title:'Shown',lastSessionId:FORK,active:true}];
  await harness.restore();const stopped=(await harness.request('desktop:get-state')).tabs[0]!;harness.createTestWindow();
  await assert.rejects(async () => harness.request('desktop:browser-state',stopped.id),/closed/);
  await harness.request('desktop:restart-tab',stopped.id);
  await assert.rejects(async () => harness.request('desktop:browser-state',stopped.id),/closed/);
  assert.equal(harness.browserConfigs.length,0);
}))

test('saved tabs that are never shown never start, and closing one starts nothing', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'First', lastSessionId: SOURCE }, { title: 'Second', lastSessionId: FORK }, { title: 'Shown', lastSessionId: null }]
  await harness.restore()
  const state = await harness.request('desktop:get-state')
  assert.deepEqual(state.tabs.map(tab => [tab.title, tab.status]), [['First', 'dormant'], ['Second', 'dormant'], ['Shown', 'running']])
  assert.equal(harness.spawns.length, 1)
  await harness.request('desktop:close-tab', state.tabs[0]!.id)
  assert.equal(harness.spawns.length, 1)
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[0]!.tabs.map(tab => [tab.title, tab.lastSessionId === FORK]), [['Second', true], ['Shown', false]])
}))

test('restoring a background Antigravity tab checks installation while the tab stays dormant', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const backgroundPath = join(directory, 'background')
  await mkdir(backgroundPath)
  const background = createWorkspaceProfile(backgroundPath)
  profile.tabs = [{ title: 'Visible Copilot session', lastSessionId: null }]
  background.tabs = [{ title: 'Saved Antigravity session', cli: 'antigravity', lastSessionId: FORK }]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile, background], activeProfileId: profile.id }, capabilities)
  const lookedUp = harness.mockDormantCliQuotaResolution()

  await harness.restoreSaved()
  const state = await harness.request('desktop:get-state')
  const dormant = state.tabs.find((tab) => tab.cli === 'antigravity')
  assert.equal(dormant?.status, 'dormant')
  assert.notEqual(state.activeTabId, dormant?.id)
  assert.equal(harness.spawns.length, 1)
  assert.deepEqual(lookedUp, ['antigravity'])
  const quota = await harness.request<CliQuotasState>('desktop:cli-quotas')
  assert.equal(quota.snapshots.antigravity.installed, true)
  assert.equal(quota.snapshots.antigravity.staleReason, 'awaiting-session')
}))

test('a restored tab whose pane measured itself before its process existed starts at the pane\'s size, as does a resumed one', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const secondPath = join(directory, 'second'); await mkdir(secondPath)
  const second = createWorkspaceProfile(secondPath)
  profile.tabs = [{ title: 'Shown first', lastSessionId: SOURCE }]
  second.tabs = [{ title: 'Shown later', lastSessionId: FORK }]
  for (const id of [SOURCE, FORK]) { await mkdir(join(directory, 'session-state', id), { recursive: true }); await writeFile(join(directory, 'session-state', id, 'events.jsonl'), '{"type":"session.start"}\n') }
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, second], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  const state = await harness.request('desktop:get-state')
  const dormant = state.tabs.find(tab => tab.lastSessionId === FORK)!
  assert.equal(dormant.status, 'dormant')
  // The pane mounts and measures itself while the tab's process does not exist yet: nothing to resize, but the size counts.
  await harness.request('desktop:resize-tab', dormant.id, 160, 40)
  await harness.request('desktop:restart-tab', dormant.id)
  assert.equal(harness.spawns.length, 2)
  assert.deepEqual([harness.spawns[1]!.cols, harness.spawns[1]!.rows], [160, 40], 'not the 80x24 default')
  // Unloaded and resumed in the same pane, it starts at that size again rather than the default.
  await harness.request('desktop:resize-tab', dormant.id, 150, 42)
  await harness.request('desktop:unload-tab', dormant.id)
  await harness.request('desktop:restart-tab', dormant.id)
  assert.deepEqual([harness.spawns[2]!.cols, harness.spawns[2]!.rows], [150, 42])
  // A size for a tab that does not exist is not kept.
  await harness.request('desktop:resize-tab', 'tab-999', 70, 20)
}))

test('unloading a session stops its process and keeps its tab until Resume, which resumes the same conversation', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  harness.createTestWindow()
  const opened = await harness.createMain()
  const tabId = opened.activeTabId!
  const sessionId = opened.tabs[0]!.lastSessionId!
  await mkdir(join(directory, 'session-state', sessionId), { recursive: true })
  await writeFile(join(directory, 'session-state', sessionId, 'events.jsonl'), '{"type":"session.start"}\n')
  const messages = harness.windowFor().messages
  const output = () => messages.filter(m => m.channel === 'desktop:tab-output' && m.payload.tabId === tabId).map(m => m.payload)
  const first = harness.spawns[0]!
  first.emitData('last visible prompt')
  const before = output().at(-1)
  assert.equal(before.data, 'last visible prompt')
  harness.blockSessionStop(tabId, Promise.resolve(), () => first.emitData('during stop'))
  first.onKill = () => {
    first.emitData('\x1b[?1049l')
    first.emitData('resume instructions')
  }
  const unloaded = await harness.request('desktop:unload-tab', tabId)
  assert.ok((await harness.readSessionLog(tabId)).includes('during stop\x1b[?1049lresume instructions'))
  const snapshot = await harness.request<{ sequence: number }>('desktop:get-tab-snapshot', tabId)
  assert.equal(snapshot.sequence, before.sequence + 3, 'even hidden chunks advance the sequence')
  assert.equal(output().at(-1), before, 'shutdown must not clear the last visible screen')
  assert.ok(messages.some(m => m.channel === 'desktop:tab-exit' && m.payload.tabId === tabId))
  const tab = unloaded.tabs.find((candidate) => candidate.id === tabId)!
  assert.equal(tab.status, 'dormant')
  assert.equal(tab.processId, null)
  assert.equal(tab.lastSessionId, sessionId)
  assert.equal(harness.spawns[0]!.stopped, true)
  // Still on screen, it does not start again by itself.
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(harness.spawns.length, 1, 'unloading the tab on screen sticks')
  // Shown again, it waits for Resume instead of starting by itself.
  await harness.request('desktop:create-tab', 'new', profile.id)
  await harness.request('desktop:activate-tab', tabId)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(harness.spawns.length, 2, 'only the new tab started')
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.ok(saved.profiles[0]!.tabs.some((entry) => entry.lastSessionId === sessionId), 'an unloaded tab stays saved')
  const resumed = await harness.request('desktop:restart-tab', tabId)
  const after = resumed.tabs.find((candidate) => candidate.id === tabId)!
  assert.equal(after.status, 'running')
  assert.ok(harness.spawns[2]!.args.includes(`--resume=${sessionId}`), harness.spawns[2]!.args.join(' '))
  harness.spawns[2]!.emitData('resumed prompt')
  assert.equal(output().at(-1).data, 'resumed prompt')
  assert.ok(output().at(-1).sequence > snapshot.sequence)
  harness.spawns[2]!.onKill = () => harness.spawns[1]!.emitData('other live session')
  // Unloaded twice in a row: the second one has nothing left to stop.
  await harness.request('desktop:unload-tab', tabId)
  await harness.request('desktop:unload-tab', tabId)
  assert.ok(messages.some(m => m.channel === 'desktop:tab-output' && m.payload.data === 'other live session'))
  assert.equal(harness.spawns[2]!.stopped, true)
  assert.equal(harness.spawns.length, 3)
}))

test('restoration links a saved side chat even when its parent follows it in the saved list', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Side', lastSessionId: FORK, sideChat: true, sideParentSessionId: SOURCE }, { title: 'Parent', lastSessionId: SOURCE }]
  await harness.restore()
  const state = await harness.request('desktop:get-state')
  assert.equal(state.tabs.find(tab => tab.sideChat)?.sideParentTabId, state.tabs.find(tab => tab.lastSessionId === SOURCE)?.id)
  assert.deepEqual(state.tabs.map(tab => tab.status), ['running', 'running'], 'a side chat on screen at launch starts with its parent')
}))

test('a failed fresh workspace launch never persists a phantom restore candidate', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  harness.setNextSpawn(async () => { throw new Error('temporary PTY failure') })
  await harness.restore()
  await harness.flushConfig()
  const failed = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(failed.profiles[0]!.tabs, [])

  const opened = await harness.request('desktop:create-tab', 'new', profile.id)
  await harness.flushConfig()
  const retried = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(retried.profiles[0]!.tabs.map(tab => tab.lastSessionId), [opened.tabs[0]!.lastSessionId])
  await harness.request('desktop:close-tab', opened.activeTabId)
  await harness.flushConfig()
  const closed = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(closed.profiles[0]!.tabs, [])
}))

test('manual CLI recheck and update restore only the selected workspace', async () => {
  for (const operation of ['recheck', 'update']) for (const empty of [false, true]) await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    if (!empty) profile.tabs = [{ title: 'Selected workspace', lastSessionId: FORK }]
    const secondPath = join(directory, 'second'); await mkdir(secondPath)
    const second = createWorkspaceProfile(secondPath)
    second.tabs = [{ title: 'Other workspace', lastSessionId: SOURCE }]
    const config = { ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, second], activeProfileId: profile.id }
    await writeDesktopConfig(join(directory, 'desktop.json'), config)
    harness.configure(config, capabilities)
    harness.recheckFinds(capabilities)
    if (operation === 'recheck') await harness.request('desktop:retry-resolution')
    else await harness.maintain('update')
    const state = await harness.request('desktop:get-state')
    assert.equal(state.activeProfileId, profile.id)
    assert.deepEqual(harness.spawns.map(spawn => spawn.cwd), empty ? [] : [directory])
    assert.equal(state.tabs.length, empty ? 0 : 1)
    await harness.flushConfig()
    const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    assert.deepEqual(saved.profiles[1]!.tabs.map(tab => tab.lastSessionId), [SOURCE])
  })
})

test('restoration preserves the saved order of adjacent parent and side-chat pairs', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  const secondParent = '33333333-3333-4333-8333-333333333333'
  const secondSide = '44444444-4444-4444-8444-444444444444'
  profile.tabs = [
    { title: 'Parent 1', lastSessionId: SOURCE },
    { title: 'Side 1', lastSessionId: FORK, sideChat: true, sideParentSessionId: SOURCE },
    { title: 'Parent 2', lastSessionId: secondParent },
    { title: 'Side 2', lastSessionId: secondSide, sideChat: true, sideParentSessionId: secondParent },
  ]
  const expected = profile.tabs.map(tab => tab.lastSessionId)
  await harness.restore()
  const state = await harness.request('desktop:get-state')
  assert.deepEqual(state.tabs.map(tab => tab.lastSessionId), expected)
  assert.equal(state.tabs[1]!.sideParentTabId, state.tabs[0]!.id)
  assert.equal(state.tabs[3]!.sideParentTabId, state.tabs[2]!.id)
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.deepEqual(saved.profiles[0]!.tabs.map(tab => tab.lastSessionId), expected)
}))

for (const unresolved of [false, true]) test(`an empty selected workspace shows a saved session elsewhere on ${unresolved ? 'CLI recovery' : 'startup'}`, async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const secondPath = join(directory, 'second'); await mkdir(secondPath)
  const second = createWorkspaceProfile(secondPath)
  second.tabs = [{ title: 'Saved', lastSessionId: SOURCE }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, second], activeProfileId: profile.id }, capabilities)
  harness.recheckFinds(capabilities)
  if (unresolved) harness.setUnresolvedCopilot()
  await harness.restoreSaved()
  if (unresolved) await harness.request('desktop:retry-resolution')
  const state = await harness.request('desktop:get-state')
  assert.deepEqual(state.tabs.map(tab => tab.lastSessionId), [SOURCE])
  assert.equal(state.activeProfileId, second.id)
  assert.equal(harness.spawns.length, 1)
}))

test('saved tabs survive an interruption partway through restoring a workspace', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'First', lastSessionId: SOURCE }, { title: 'Second', lastSessionId: FORK }]
  let release!: () => void, entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  harness.setNextSpawn(() => { entered(); return new Promise<void>(resolve => { release = resolve }) })
  const restoring = harness.restore()
  await started
  try {
    await harness.flushConfig()
    const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
    assert.deepEqual(saved.profiles[0]!.tabs.map(tab => tab.lastSessionId), [SOURCE, FORK])
  } finally { release(); await restoring }
}))

test('saved tool tab metadata skips malformed entries while restoring valid tabs', async()=>fixture(async(harness,directory)=>{
  const {profile}=configure(harness,directory)
  const id='01234567-89ab-cdef-0123-456789abcdef'
  await writeFile(join(directory,'workspace-tool-tabs-v2.json'),JSON.stringify({version:2,projects:[{
    profileId:profile.id,browserProfileId:'01234567-89ab-4def-8123-456789abcdee',
    tabs:[null,{id,kind:'local',label:'Build shell',color:'#58a6ff'}],activeId:id,visible:false,width:420,
  }]}))
  harness.createTestWindow()
  const state=await harness.request<any>('desktop:tools-state')
  assert.equal(state.projects.length,1)
  assert.equal(state.projects[0].tabs.length,1)
  assert.equal(state.projects[0].tabs[0].label,'Build shell')
  assert.equal(state.projects[0].tabs[0].color,'#58a6ff')
  await harness.request('desktop:tools-action',profile.id,{type:'metadata',id,label:'Renamed shell'})
  assert.equal(await harness.flushToolPersistence(),false)
  assert.ok((await readFile(join(directory,'workspace-tool-tabs-v2.json'),'utf8')).includes('Renamed shell'))
}))
