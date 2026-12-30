import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import {
  mkdir,
  readFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { createGitFixture } from './fixtures/git-fixture.js'
import { shardedTest as test } from './fixtures/sharded-test.js'
import { localClone } from './fixtures/workspace-clone.js'
import { emptyResult } from './git-process.js'
import type { CloneResult } from './workspace-clone.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
  readDesktopConfig,
} from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import type {
  DesktopState,
  WorkspaceProfile,
} from './types.js'
import {
  fixture,
  FORK,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  SOURCE,
  waitFor,
} from './main-lifecycle.helpers.suite.js'

test('Clone repository confirms the resolved URL and folder, then lists a verified project once with no session', async t => fixture(async (h, directory) => {
  configure(h, directory)
  h.createTestWindow()
  const target = join(directory, 'my project')
  const address = 'https://github.com/owner/repo.git'
  h.chooseFolder(directory)
  const request = () => h.request<CloneResult>('desktop:clone-workspace', 'my-clone', 'gh repo clone owner/repo', 'my project')
  await assert.rejects(async () => h.requestWithFrame('desktop:clone-workspace', 'https://example.org'), /untrusted/)
  const cancelled = h.answerMessageBoxes(0)
  const reserved = await h.request<CloneResult>('desktop:clone-workspace', 'reserved', address, 'git-no-hooks')
  assert.equal(reserved.status, 'failed')
  assert.match(reserved.message, /reserves/)
  assert.deepEqual(await request(), { status: 'cancelled' })
  assert.equal(cancelled.length, 1)
  assert.deepEqual(cancelled[0]!.buttons, ['Cancel', 'Clone'])
  assert.equal(cancelled[0]!.defaultId, 0)
  assert.equal(cancelled[0]!.cancelId, 0)
  assert.ok(cancelled[0]!.detail.includes(address) && cancelled[0]!.detail.includes(target))
  assert.equal(existsSync(target), false)

  const git = await createGitFixture()
  if (!git) return t.skip('Git is not installed')
  t.after(() => git.cleanup())
  const bare = join(git.root, 'repo.git')
  git.plain(git.root, 'clone', '--bare', git.repo('source'), bare)
  const runner = await h.meetingGitRunner()
  assert.ok(runner)
  runner.run = options => git.runner.run(localClone(options, address, bare))
  const prompts = h.answerMessageBoxes(1, () => { assert.equal(existsSync(target), false) })
  assert.deepEqual(await request(), { status: 'added', notice: null })
  assert.equal((await request()).status, 'failed')
  assert.equal(prompts.length, 1)
  assert.equal((await readFile(join(target, 'a.txt'), 'utf8')).trim(), 'one')
  const state = await h.request('desktop:get-state')
  const matches = state.profiles.filter(profile => profile.path === target)
  assert.equal(matches.length, 1)
  assert.equal(state.activeProfileId, matches[0]!.id)
  assert.equal(state.activeTabId, null)
  assert.deepEqual(state.tabs, [])
  assert.equal(h.spawns.length, 0)
  await h.flushConfig()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.equal(saved.profiles.find(profile => profile.path === target)?.manualSessionStart, true)
  assert.ok(h.windowFor().messages.some(message => message.channel === 'desktop:workspace-clone-progress' && message.payload.phase === 'cloning'))
}))

const windowsOnly = process.platform === 'win32' ? false : 'Cloning into WSL is offered on Windows only'

test('Clone repository into WSL confirms the Linux folder, clones through its own connection and lists the workspace once with no session', { skip: windowsOnly }, async () => fixture(async (h, directory) => {
  configure(h, directory)
  h.createTestWindow()
  const distro = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555' }
  const address = 'https://github.com/owner/repo.git'
  const root = '/data/src/my project'
  h.stubWsl(() => { throw new Error('No Linux here') }, path => path === '/home/u/src' ? '/data/src' : path)
  const clones: unknown[] = []
  h.stubWslClone(async (parent, request, _signal, progress) => {
    clones.push([parent, request])
    progress('cloning', 40)
    return { status: 'answered', result: { status: 'added', notice: null } }
  })
  const request = (destination: unknown = { distro, parent: '/home/u/src' }) =>
    h.request<CloneResult>('desktop:clone-workspace', 'my-clone', 'gh repo clone owner/repo', 'my project', destination)
  // Anything that is not a distribution and a parent is refused. It never becomes a clone on this computer.
  for (const bad of [null, 'wsl', { distro }, { distro: { name: 'Ubuntu' }, parent: '/home/u/src' }]) {
    const refused = await request(bad)
    assert.equal(refused.status, 'failed')
    assert.match(refused.message, /Choose a WSL distribution/)
  }
  const cancelled = h.answerMessageBoxes(0)
  assert.deepEqual(await request(), { status: 'cancelled' })
  assert.equal(cancelled.length, 1)
  assert.deepEqual(cancelled[0]!.buttons, ['Cancel', 'Clone'])
  assert.equal(cancelled[0]!.defaultId, 0)
  assert.equal(cancelled[0]!.cancelId, 0)
  assert.ok(cancelled[0]!.message.includes('Ubuntu'))
  assert.ok(cancelled[0]!.detail.includes(address) && cancelled[0]!.detail.includes('WSL · Ubuntu · ' + root))
  assert.match(cancelled[0]!.detail, /its own sign-in/)
  assert.deepEqual(clones, [])

  const prompts = h.answerMessageBoxes(1)
  assert.deepEqual(await request(), { status: 'added', notice: null })
  assert.deepEqual(clones, [['/data/src', { input: address, folder: 'my project', address, target: root }]])
  const again = await request()
  assert.equal(again.status, 'failed')
  assert.match(again.message, /already a workspace/)
  assert.equal(prompts.length, 1)
  assert.equal(clones.length, 1)
  const state = await h.request('desktop:get-state')
  const matches = state.profiles.filter(profile => profile.wsl?.root === root && profile.wsl.guid === distro.guid)
  assert.equal(matches.length, 1)
  assert.equal(state.activeProfileId, matches[0]!.id)
  assert.equal(state.activeTabId, null)
  assert.deepEqual(state.tabs, [])
  assert.equal(h.spawns.length, 0)
  await h.flushConfig()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.equal(saved.profiles.find(profile => profile.wsl?.root === root)?.manualSessionStart, true)
  const phases = h.windowFor().messages.filter(message => message.channel === 'desktop:workspace-clone-progress').map(message => message.payload.phase)
  assert.deepEqual(phases, ['checking', 'cloning', 'adding'])
  h.checkMigrationIdle()
}))

test('a clone into WSL holds the one clone slot, and Cancel or quit settles it through what Linux last said', { skip: windowsOnly }, async () => fixture(async (h, directory) => {
  configure(h, directory)
  h.createTestWindow()
  const distro = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555' }
  h.stubWsl(() => { throw new Error('No Linux here') }, path => path)
  h.answerMessageBoxes(1)
  let running: AbortSignal | undefined
  // The connection closes at once on quit, so nothing more is heard from Linux.
  h.stubWslClone((_parent, _request, signal) => new Promise(resolve => {
    running = signal
    signal.addEventListener('abort', () => resolve({ status: 'unknown' }), { once: true })
  }))
  const request = (id: string, destination?: unknown) => destination
    ? h.request<CloneResult>('desktop:clone-workspace', id, 'https://example.org/owner/repo', '', destination)
    : h.request<CloneResult>('desktop:clone-workspace', id, 'https://example.org/owner/repo', '')
  const first = request('first', { distro, parent: '/home/u' })
  await waitFor(() => running, Boolean, 'clone running')
  assert.throws(() => h.checkMigrationIdle(), /workspace clone/)
  assert.match(((await request('here')) as { message: string }).message, /Wait for the current clone/)
  assert.match(((await request('there', { distro, parent: '/home/u' })) as { message: string }).message, /Wait for the current clone/)
  await h.request('desktop:cancel-workspace-clone', 'other')
  assert.equal(running!.aborted, false)
  await h.request('desktop:cancel-workspace-clone', 'first')
  assert.deepEqual(await first, { status: 'failed', message: 'Clone cancelled. Check for partial files at /home/u/repo. No workspace was added.' })

  running = undefined
  const second = request('second', { distro, parent: '/home/u' })
  await waitFor(() => running, Boolean, 'second clone running')
  assert.equal(h.beginQuit(), true)
  assert.equal(running!.aborted, true)
  assert.equal((await second).status, 'failed')
  await h.waitForQuit()
  assert.equal((await h.request('desktop:get-state')).profiles.some(profile => profile.wsl), false)
  assert.equal(h.spawns.length, 0)
}))

test('workspace clone cancellation belongs to the current request and releases on renderer loss', async () => fixture(async (h, directory) => {
  configure(h, directory)
  h.createTestWindow()
  h.chooseFolder(directory)
  const boxes = h.holdMessageBoxes()
  const request = (id: string) => h.request<CloneResult>('desktop:clone-workspace', id, 'git@host:org/repo.git', '')
  const first = request('first')
  await waitFor(() => boxes.length, n => n === 1, 'confirm clone')
  assert.throws(() => h.checkMigrationIdle(), /workspace clone/)
  assert.equal((await request('concurrent')).status, 'failed')
  await h.request('desktop:cancel-workspace-clone', 'other')
  assert.equal(boxes[0]!.closed, false)
  await h.request('desktop:cancel-workspace-clone', 'first')
  assert.deepEqual(await first, { status: 'cancelled' })
  assert.equal(boxes[0]!.closed, true)
  const next = request('next')
  await waitFor(() => boxes.length, n => n === 2, 'next confirmation')
  h.windowFor().webContents.emit('render-process-gone')
  assert.deepEqual(await next, { status: 'cancelled' })
  assert.equal(boxes[1]!.closed, true)
  assert.equal(existsSync(join(directory, 'repo')), false)
  assert.equal(h.spawns.length, 0)
  h.checkMigrationIdle()
}))

test('quit cancels a running workspace clone and waits before stopping the Git helper', async t => fixture(async (h, directory) => {
  configure(h, directory)
  h.createTestWindow()
  const runner = await h.meetingGitRunner()
  if (!runner) return t.skip('Git is not installed')
  h.chooseFolder(directory)
  h.answerMessageBoxes(1)
  let running: AbortSignal | undefined
  let release!: () => void
  const stopped = new Promise<void>(resolve => { release = resolve })
  runner.run = async options => {
    if (options.args[0] === 'config') return emptyResult({ exitCode: 1 })
    if (options.args.includes('--get-url')) return emptyResult({ exitCode: 0, stdout: Buffer.from(options.args.at(-1)!) })
    running = options.signal
    await stopped
    return emptyResult({ cancelled: true })
  }
  let gitStopped = false
  h.configureGitHelperStop(async () => { gitStopped = true })
  const result = h.request<CloneResult>('desktop:clone-workspace', 'quit', 'https://example.org/owner/repo', '')
  try {
    await waitFor(() => running, Boolean, 'clone running')
    assert.equal(h.beginQuit(), true)
    assert.equal(running?.aborted, true)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(gitStopped, false)
  } finally { release() }
  assert.deepEqual(await result, { status: 'cancelled' })
  await h.waitForQuit()
  assert.equal(gitStopped, true)
  assert.equal(existsSync(join(directory, 'repo')), false)
  assert.equal(h.spawns.length, 0)
}))

test('adding and reselecting workspaces does not create sessions', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  harness.createTestWindow()
  harness.chooseFolder(profile.path)
  const legacy = await harness.request('desktop:select-workspace')
  assert.equal(legacy.activeProfileId, profile.id)
  assert.equal(legacy.activeTabId, null)
  assert.equal(harness.spawns.length, 0, 'reselecting an empty legacy profile does not create a tab')

  const first = (await harness.createMain()).activeTabId!
  const second = (await harness.createMain()).activeTabId!
  const folder = join(directory, 'project'); await mkdir(folder)
  harness.chooseFolder(folder)
  const project = await harness.request('desktop:select-workspace')
  const projectId = project.activeProfileId!
  assert.notEqual(projectId, profile.id)
  assert.equal(project.profiles.find((candidate) => candidate.id === projectId)?.path, folder)
  assert.equal(project.activeTabId, null)
  assert.deepEqual(project.tabs.map((tab) => tab.id), [first, second])
  assert.equal(harness.spawns.length, 2)

  const afterBackgroundClose = await harness.request('desktop:close-tab', first)
  assert.equal(afterBackgroundClose.activeProfileId, projectId)
  assert.equal(afterBackgroundClose.activeTabId, null)
  assert.equal(afterBackgroundClose.tabs[0]?.status, 'running')

  const general = await harness.request('desktop:create-general-workspace', 'Notes')
  const generalId = general.activeProfileId!
  assert.ok(general.profiles.find((candidate) => candidate.id === generalId)?.general)
  assert.equal(general.activeTabId, null)
  assert.deepEqual(general.tabs.map((tab) => tab.id), [second])
  assert.equal(harness.spawns.length, 2)

  harness.chooseFolder(profile.path)
  const reselected = await harness.request('desktop:select-workspace')
  assert.equal(reselected.activeTabId, second)
  assert.equal(reselected.activeProfileId, profile.id)
  const switched = await harness.request('desktop:activate-profile', projectId)
  assert.equal(switched.activeTabId, null)
  assert.equal(harness.spawns.length, 2)

  const opened = await harness.request('desktop:create-tab', 'new', projectId)
  assert.equal(opened.tabs.find((tab) => tab.id === opened.activeTabId)?.workspaceProfileId, projectId)
  assert.equal(harness.spawns.length, 3)
  await harness.request('desktop:close-tab', opened.activeTabId)
  for (const id of [projectId, generalId]) {
    const state = await harness.request('desktop:activate-profile', id)
    assert.equal(state.activeProfileId, id)
    assert.equal(state.activeTabId, null)
    assert.equal(harness.spawns.length, 3)
  }

  harness.chooseFolder(profile.path)
  await harness.request('desktop:select-workspace')
  const scratch = await harness.request('desktop:create-general-workspace', 'Scratch')
  const removed = await harness.request('desktop:remove-profile', scratch.activeProfileId)
  assert.equal(removed.activeProfileId, profile.id)
  assert.equal(removed.activeTabId, second, 'removing the empty workspace reveals the existing session')
  assert.equal(harness.spawns.length, 3)
}))

test('startup and CLI resolution recovery keep a newly added empty workspace selected', async () => {
  for (const unresolved of [false, true]) await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    harness.createTestWindow()
    profile.tabs = [{ title: 'Saved elsewhere', lastSessionId: SOURCE }]
    const folder = join(directory, 'project'); await mkdir(folder)
    harness.chooseFolder(folder)
    const added = await harness.request('desktop:select-workspace')
    const projectId = added.activeProfileId!
    await harness.flushConfig()

    const reloadedConfig = await readDesktopConfig(join(directory, 'desktop.json'))
    assert.equal(reloadedConfig.activeProfileId, projectId)
    harness.configure(reloadedConfig, capabilities)
    if (unresolved) {
      harness.setUnresolvedCopilot()
      await harness.restoreSaved()
      assert.deepEqual((await harness.request('desktop:get-state')).tabs, [])
      await harness.request('desktop:retry-resolution')
    } else {
      await harness.restoreSaved()
    }
    const restored = await harness.request('desktop:get-state')
    assert.equal(restored.activeProfileId, projectId)
    assert.equal(restored.activeTabId, null)
    assert.deepEqual(restored.tabs.map((tab) => [tab.workspaceProfileId, tab.lastSessionId, tab.status]), [
      [profile.id, SOURCE, 'dormant'],
    ])
    assert.equal(harness.spawns.length, 0)

    const selected = await harness.request('desktop:activate-profile', profile.id)
    assert.equal(selected.activeTabId, restored.tabs[0]!.id)
    assert.equal(harness.spawns.length, 0, 'the saved session still waits for Resume')
  })
})

test('finishing startup restoration keeps a workspace added during the restore selected', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  harness.createTestWindow()
  profile.tabs = [{ title: 'Saved for startup', lastSessionId: SOURCE }]
  const folder = join(directory, 'project'); await mkdir(folder)
  harness.chooseFolder(folder)
  let signalSpawn!: () => void
  const spawning = new Promise<void>((resolve) => { signalSpawn = resolve })
  let releaseSpawn!: () => void
  const blocked = new Promise<void>((resolve) => { releaseSpawn = resolve })
  harness.setNextSpawn(async () => {
    signalSpawn()
    await blocked
  })
  const restoring = harness.restoreSaved()
  await spawning
  let added: DesktopState
  try {
    added = await harness.request('desktop:select-workspace')
  } finally {
    releaseSpawn()
    await restoring
  }
  const state = await harness.request('desktop:get-state')
  assert.notEqual(added.activeProfileId, profile.id)
  assert.equal(state.activeProfileId, added.activeProfileId)
  assert.equal(state.activeTabId, null)
  assert.deepEqual(state.tabs.map((tab) => [tab.workspaceProfileId, tab.status]), [[profile.id, 'running']])
  await harness.flushConfig()
  assert.equal((await readDesktopConfig(join(directory, 'desktop.json'))).activeProfileId, added.activeProfileId)
}))

test('empty startup and CLI recovery wait for the user to start the first session', async () => {
  for (const unresolved of [false, true]) await fixture(async (harness, directory) => {
    const { profile, capabilities } = configure(harness, directory)
    harness.recheckFinds(capabilities)
    if (unresolved) harness.setUnresolvedCopilot()
    await harness.restoreSaved()
    if (unresolved) await harness.request('desktop:retry-resolution')
    const state = await harness.request('desktop:get-state')
    assert.equal(state.activeProfileId, profile.id)
    assert.equal(state.activeTabId, null)
    assert.deepEqual(state.tabs, [])
    assert.equal(harness.spawns.length, 0)

    const opened = await harness.request('desktop:create-tab', 'new', profile.id)
    assert.equal(opened.tabs.length, 1)
    assert.equal(opened.activeTabId, opened.tabs[0]!.id)
    assert.equal(harness.spawns.length, 1)
    await harness.request('desktop:close-tab', opened.activeTabId)
    await harness.request('desktop:retry-resolution')
    await harness.maintain('update')
    assert.equal(harness.spawns.length, 1, 'a recheck or update must not reopen a closed session')
    assert.deepEqual((await harness.request('desktop:get-state')).tabs, [])
  })
})

test('legacy workspace activation drops a pending fresh session after the user adds another workspace', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  harness.createTestWindow()
  const folder = join(directory, 'project'); await mkdir(folder)
  harness.chooseFolder(folder)
  let releasePlan!: () => void
  let signalPlan!: () => void
  const planning = new Promise<void>((resolve) => { signalPlan = resolve })
  harness.blockSpawnPlanWhen(() => { signalPlan(); return true }, new Promise<void>((resolve) => { releasePlan = resolve }))
  const restoring = harness.request('desktop:activate-profile', profile.id)
  await planning
  let added: DesktopState
  try {
    added = await harness.request('desktop:select-workspace')
  } finally {
    releasePlan()
    await restoring
  }
  const state = await harness.request('desktop:get-state')
  assert.notEqual(added.activeProfileId, profile.id)
  assert.equal(state.activeProfileId, added.activeProfileId)
  assert.equal(state.activeTabId, null)
  assert.deepEqual(state.tabs, [])
  assert.equal(harness.spawns.length, 0)
  await harness.flushConfig()
  assert.equal((await readDesktopConfig(join(directory, 'desktop.json'))).activeProfileId, added.activeProfileId)
}))

test('an empty workspace keeps the last focused tab of another workspace across restart', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  harness.createTestWindow()
  await harness.request('desktop:create-tab', 'new', profile.id, 'First session')
  await harness.request('desktop:create-tab', 'new', profile.id, 'Last focused session')
  const folder = join(directory, 'project'); await mkdir(folder)
  harness.chooseFolder(folder)
  const added = await harness.request('desktop:select-workspace')

  await harness.resetRuntimeForColdStartForTest()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.equal(saved.profiles.find((candidate) => candidate.id === profile.id)?.tabs.find(tab => tab.active)?.title, 'Last focused session')
  harness.configure(saved, capabilities)
  await harness.restoreSaved()
  const restored = await harness.request('desktop:get-state')
  assert.equal(restored.activeProfileId, added.activeProfileId)
  assert.equal(restored.activeTabId, null)
  assert.deepEqual(restored.tabs.map(tab => tab.status), ['dormant', 'dormant'])

  const switched = await harness.request('desktop:activate-profile', profile.id)
  assert.equal(switched.tabs.find(tab => tab.id === switched.activeTabId)?.title, 'Last focused session')
  assert.equal(harness.spawns.length, 2)
}))

test('selecting a workspace during startup shows its saved tab when startup lists it first', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  profile.tabs = [{ title: 'Resuming elsewhere', lastSessionId: SOURCE }]
  const folder = join(directory, 'project'); await mkdir(folder)
  const second = createWorkspaceProfile(folder)
  second.manualSessionStart = true
  second.tabs = [
    { title: 'First saved tab', lastSessionId: FORK },
    { title: 'Last focused tab', lastSessionId: null, active: true },
  ]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile, second], activeProfileId: profile.id }, capabilities)
  harness.createTestWindow()

  let signalSpawn!: () => void
  const spawning = new Promise<void>((resolve) => { signalSpawn = resolve })
  let releaseSpawn!: () => void
  const blocked = new Promise<void>((resolve) => { releaseSpawn = resolve })
  harness.setNextSpawn(async () => {
    signalSpawn()
    await blocked
  })
  const restoring = harness.restoreSaved()
  await spawning

  let finishSave!: () => void
  harness.holdConfigWrite(new Promise<void>((resolve) => { finishSave = resolve }))
  const selecting = harness.request('desktop:activate-profile', second.id)
  try {
    releaseSpawn()
    await restoring
  } finally {
    finishSave()
  }
  const state = await selecting
  assert.equal(state.activeProfileId, second.id)
  const selected = state.tabs.find(tab => tab.id === state.activeTabId)
  assert.equal(selected?.title, 'Last focused tab')
  assert.equal(selected?.status, 'dormant')
  assert.equal(harness.spawns.length, 1)
}))

test('at the workspace limit a workspace with saved sessions or open tools is never dropped; an idle one is, with its cleanup', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  harness.createTestWindow()
  const others: WorkspaceProfile[] = []
  for (let index = 1; index < 20; index++) {
    const path = join(directory, `workspace-${index}`); await mkdir(path)
    const other = createWorkspaceProfile(path)
    other.tabs = [{ title: `Saved ${index}`, lastSessionId: SOURCE }]
    others.push(other)
  }
  profile.tabs = [{ title: 'Saved', lastSessionId: FORK }]
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, ...others], activeProfileId: profile.id }, capabilities)
  const removals = harness.watchProjectRemovals()
  const added = join(directory, 'one-more'); await mkdir(added)
  harness.chooseFolder(added)

  // Every workspace has a session saved to open again. Adding one more used to drop the last of them, silently.
  const asked = harness.answerMessageBoxes(0)
  let state = await harness.request('desktop:select-workspace')
  assert.equal(asked.length, 1)
  assert.match(asked[0]!.message, /All 20 workspaces are in use/)
  assert.equal(state.profiles.length, 20)
  assert.ok(state.profiles.every((candidate) => candidate.path !== added))
  assert.deepEqual(removals, [])

  // Tools open in a workspace with no sessions keep it too.
  const last = others.at(-1)!
  last.tabs = []
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, ...others], activeProfileId: profile.id }, capabilities)
  await harness.request<unknown>('desktop:tools-action', last.id, { type: 'add', kind: 'browser' })
  state = await harness.request('desktop:select-workspace')
  assert.equal(asked.length, 2)
  assert.ok(state.profiles.some((candidate) => candidate.id === last.id))

  // With nothing in it, it makes room, and is cleaned up like a workspace removed by hand.
  const tools = await harness.request<any>('desktop:tools-state')
  const open = tools.projects.find((project: any) => project.profileId === last.id)?.tabs ?? []
  assert.ok(open.length > 0)
  for (const tab of open) await harness.request('desktop:tools-action', last.id, { type: 'close', id: tab.id })
  state = await harness.request('desktop:select-workspace')
  assert.equal(asked.length, 2, 'no refusal this time')
  assert.equal(state.profiles.length, 20)
  assert.ok(state.profiles.some((candidate) => candidate.path === added))
  assert.ok(state.profiles.every((candidate) => candidate.id !== last.id))
  assert.deepEqual(removals, [last.id])
}))

test('adding a workspace at the limit does not push out one with a Git change running in Linux', async () => fixture(async h => {
  const distro = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555' }
  const profiles = Array.from({ length: 20 }, (_, index) => createWorkspaceProfile({ ...distro, root: `/home/u/project-${index}` }, 'default', 'continue'))
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles, activeProfileId: profiles[0]!.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  h.stubWsl(() => { throw new Error('No Linux here') }, path => path)
  const oldest = profiles.at(-1)!, beforeIt = profiles.at(-2)!
  h.setWslBusy([oldest.id])
  await h.request('desktop:wsl-open', distro, '/home/u/one-more')
  const ids = (await h.request('desktop:get-state')).profiles.map(profile => profile.id)
  assert.equal(ids.length, 20)
  assert.ok(ids.includes(oldest.id), 'its Git change goes on')
  assert.ok(!ids.includes(beforeIt.id), 'the next least recently used one made room')
}))

test('a workspace with a session open or still starting cannot be removed, and one without can', async () => fixture(async (harness, directory) => {
  const first = createWorkspaceProfile(directory)
  const secondPath = join(directory, 'second'); await mkdir(secondPath)
  const thirdPath = join(directory, 'third'); await mkdir(thirdPath)
  const second = createWorkspaceProfile(secondPath), third = createWorkspaceProfile(thirdPath)
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [first, second, third], activeProfileId: first.id }, EMPTY_COPILOT_CAPABILITIES)
  await harness.createMain()

  // Its tab is registered only after the launch is planned: removal must not slip in before.
  let release!: () => void
  harness.blockSpawnPlanWhen((candidate) => candidate.id === second.id, new Promise<void>((resolve) => { release = resolve }))
  const starting = harness.request('desktop:create-tab', null, second.id)
  await new Promise((resolve) => setImmediate(resolve))
  await assert.rejects(async () => harness.request('desktop:remove-profile', second.id), /A session is starting in second/)
  release()
  const started = await starting
  const tab = started.tabs.find((candidate) => candidate.workspaceProfileId === second.id)!
  assert.ok(started.profiles.some((profile) => profile.id === second.id))
  await assert.rejects(async () => harness.request('desktop:remove-profile', second.id), /Close the session open in second/)
  await assert.rejects(async () => harness.requestSettings('desktop-settings:remove-workspace-profile', second.id), /Close the session open in second/)

  await harness.request('desktop:close-tab', tab.id)
  const removed = await harness.request('desktop:remove-profile', second.id)
  assert.deepEqual(removed.profiles.map((profile) => profile.id), [first.id, third.id])
  const viaSettings = await harness.requestSettings('desktop-settings:remove-workspace-profile', third.id) as { profiles: WorkspaceProfile[] }
  assert.deepEqual(viaSettings.profiles.map((profile) => profile.id), [first.id])
  await harness.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8'))
  assert.deepEqual(saved.profiles.map((profile: WorkspaceProfile) => profile.id), [first.id])
  assert.equal(harness.spawns.length, 2)
}))
