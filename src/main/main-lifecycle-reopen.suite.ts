import assert from 'node:assert/strict'
import {
  mkdir,
  rm,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
  type DesktopConfig,
  readDesktopConfig,
} from './desktop-config.js'
import type { WorkspaceProfile } from './types.js'
import type {
  ClosedDesktopSession,
  DesktopSessionsPage,
} from './desktop-session-catalog.js'
import { workspaceIdentity } from './wsl-location.js'
import {
  fixture,
  type Harness,
} from './main-lifecycle.harness.suite.js'
import {
  checkoutGate,
  configure,
  waitFor,
} from './main-lifecycle.helpers.suite.js'

async function reopenFixture(h: Harness, directory: string) {
  const { profile, capabilities } = configure(h, directory)
  const folder = join(directory, 'second')
  await mkdir(folder)
  const other = createWorkspaceProfile(folder, 'default')
  const config = { ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, other], activeProfileId: profile.id }
  h.configure(config, capabilities)
  h.createTestWindow()
  const create = async (project: WorkspaceProfile) => {
    const state = await h.request('desktop:create-tab', 'new', project.id, 'Same name')
    const tab = state.tabs.find(item => item.id === state.activeTabId)!
    const store = join(directory, 'session-state', tab.lastSessionId!)
    await mkdir(store, { recursive: true })
    await writeFile(join(store, 'events.jsonl'), JSON.stringify({
      type: 'session.start', data: { sessionId: tab.lastSessionId, startTime: new Date().toISOString(), context: { cwd: project.path } },
    }) + '\n')
    return tab
  }
  const first = await create(profile)
  const last = await create(other)
  const reopen = () => h.request<void>('desktop:reopen-session')
  return { first, last, reopen, config, profile, other, create, capabilities }
}

for (const interleave of [true, false]) test('Reopen last closed session orders slow closes and rapid requests, interleaved=' + interleave, async () => fixture(async (h, directory) => {
  const { first, last, reopen, profile, other } = await reopenFixture(h, directory)
  const hold = checkoutGate(), entered = checkoutGate()
  h.blockSessionStop(first.id, hold.wait, entered.release)
  const closing = h.request('desktop:close-tab', first.id)
  await entered.wait
  const early = interleave ? reopen() : undefined
  try { await h.request('desktop:close-tab', last.id) }
  finally { hold.release() }
  await closing
  await Promise.all([early ?? reopen(), reopen()])
  const state = await h.request('desktop:get-state')
  const launchOrder = interleave ? [first, last] : [last, first]
  assert.deepEqual(state.tabs.map(tab => tab.lastSessionId), [first.lastSessionId, last.lastSessionId])
  assert.deepEqual(state.tabs.map(tab => tab.workspaceProfileId), [profile.id, other.id])
  assert.deepEqual(state.tabs.map(tab => tab.title), ['Same name', 'Same name'])
  assert.equal(state.activeProfileId, interleave ? other.id : profile.id)
  for (const [index, tab] of launchOrder.entries()) {
    assert.ok(h.spawns[index + 2]!.args.includes('--resume=' + tab.lastSessionId))
  }
  await assert.rejects(reopen(), /No recently closed/)
  assert.equal(h.spawns.length, 4)
}))

for (const group of ['list', 'workspace']) test('Reopen last closed session preserves manual sidebar order in ' + group, async () => fixture(async (h, directory) => {
  const { first, last, profile, create, reopen } = await reopenFixture(h, directory)
  const third = await create(profile)
  await h.request('desktop:sidebar-view-changed', { group, order: 'manual' })
  await h.request('desktop:close-tab', first.id)
  await reopen()
  const { tabs } = await h.request('desktop:get-state')
  assert.deepEqual(tabs.map(tab => tab.lastSessionId), [first.lastSessionId, last.lastSessionId, third.lastSessionId])
  assert.deepEqual(tabs.filter(tab => tab.workspaceProfileId === profile.id).map(tab => tab.lastSessionId),
    [first.lastSessionId, third.lastSessionId])
}))

for (const group of ['list', 'workspace']) test('Reopen last closed session keeps remote neighbors in ' + group, async () => fixture(async (h, directory) => {
  const { last, reopen, capabilities, other } = await reopenFixture(h, directory)
  capabilities.remoteSessions = true
  await h.request('desktop:sidebar-view-changed', { group, order: 'manual' })
  const before = await h.request('desktop:connect-remote-session', 'remote-session-1', workspaceIdentity(other))
  const remote = before.tabs.at(-1)!
  assert.ok(remote.remote)
  assert.equal(remote.workspaceProfileId, last.workspaceProfileId)
  await h.request('desktop:close-tab', last.id)
  await reopen()
  const after = await h.request('desktop:get-state')
  assert.deepEqual(after.tabs.map(tab => tab.lastSessionId), before.tabs.map(tab => tab.lastSessionId))
  assert.equal(after.tabs.at(-1)?.id, remote.id)
  await h.request('desktop:close-tab', remote.id)
  await assert.rejects(reopen(), /No recently closed/)
}))

test('Reopen last closed session keeps a conversation that ran before a nonzero exit', async () => fixture(async (h, directory) => {
  const { first, last, reopen } = await reopenFixture(h, directory)
  await h.request('desktop:close-tab', first.id)
  h.spawns[1]!.emitExit(1)
  await waitFor(async () => (await h.request('desktop:get-state')).tabs[0]?.status, status => status === 'crashed', 'nonzero exit')
  await h.request('desktop:close-tab', last.id)
  await reopen()
  assert.ok(h.spawns.at(-1)!.args.includes('--resume=' + last.lastSessionId))
}))

test('Reopen last closed session waits for a visible provisional Sessions tab to finish starting', async () => fixture(async (h, directory) => {
  const { last, reopen } = await reopenFixture(h, directory)
  await h.request('desktop:close-tab', last.id)
  const page = await h.request<DesktopSessionsPage>('desktop:list-desktop-sessions',
    { text: '', workspaceId: last.workspaceProfileId, cli: null, status: 'closed', offset: 0 })
  const hold = checkoutGate(), entered = checkoutGate()
  h.setNextSpawn(async () => { entered.release(); await hold.wait; throw new Error('temporary PTY failure') })
  const launch = assert.rejects(h.request('desktop:open-desktop-session', page.rows[0]!.id), /temporary PTY failure/)
  await entered.wait
  assert.ok((await h.request('desktop:get-state')).tabs.some(tab => tab.lastSessionId === last.lastSessionId))
  const undo = assert.rejects(reopen(), /temporary PTY failure.*Sessions/)
  hold.release()
  await Promise.all([launch, undo])
  assert.equal(h.spawns.length, 2)
}))

test('Reopen last closed session restores siblings in order after overlapping closes', async () => fixture(async (h, directory) => {
  const { first, profile, create, reopen } = await reopenFixture(h, directory)
  const second = await create(profile)
  const third = await create(profile)
  const entered = checkoutGate(), hold = checkoutGate()
  h.blockSessionStop(first.id, hold.wait, entered.release)
  const closing = h.request('desktop:close-tab', first.id)
  await entered.wait
  try { await h.request('desktop:close-tab', second.id) }
  finally { hold.release() }
  await closing
  await Promise.all([reopen(), reopen()])
  const state = await h.request('desktop:get-state')
  assert.deepEqual(state.tabs.filter(tab => tab.workspaceProfileId === profile.id).map(tab => tab.lastSessionId),
    [first.lastSessionId, second.lastSessionId, third.lastSessionId])
}))

test('Reopen last closed session keeps a capacity-blocked entry and restores manual order', async () => fixture(async (h, directory) => {
  const { first, profile, config, reopen } = await reopenFixture(h, directory)
  const sibling = (await h.request('desktop:create-tab', 'new', profile.id, 'Sibling')).activeTabId!
  await h.request('desktop:close-tab', first.id)
  const limit = config.maxSessionTabs
  config.maxSessionTabs = 2
  await assert.rejects(reopen(), /Close a session tab/)
  config.maxSessionTabs = limit
  await reopen()
  const state = await h.request('desktop:get-state')
  assert.deepEqual(state.tabs.filter(tab => tab.workspaceProfileId === profile.id).map(tab => tab.id), [state.activeTabId, sibling])
}))

test('Reopen last closed session respects a veto, consumes deleted history and focuses an exact catalog match once', async () => fixture(async (h, directory) => {
  const { first, last, reopen } = await reopenFixture(h, directory)
  const answer = checkoutGate()
  h.onToolRelease(async () => { await answer.wait; return null })
  const veto = h.request('desktop:close-tab', first.id)
  const undo = reopen()
  answer.release()
  await veto
  await assert.rejects(undo, /No recently closed/)
  h.onToolRelease(async () => () => {})
  await h.request('desktop:close-tab', first.id)
  await h.request('desktop:close-tab', last.id)
  await rm(join(directory, 'session-state', last.lastSessionId!, 'events.jsonl'))
  await assert.rejects(reopen(), /no readable copy.*Sessions/)
  assert.equal(h.spawns.length, 2)
  const page = await h.request<DesktopSessionsPage>('desktop:list-desktop-sessions',
    { text: '', workspaceId: first.workspaceProfileId, cli: null, status: 'closed', offset: 0 })
  const opened = await h.request('desktop:open-desktop-session', page.rows[0]!.id)
  await reopen()
  assert.equal((await h.request('desktop:get-state')).activeTabId, opened.activeTabId)
  assert.equal(h.spawns.length, 3)
  await assert.rejects(reopen(), /No recently closed/)
}))

test('Reopen last closed session drains a failed spawn with a concurrent close', async () => fixture(async (h, directory) => {
  const { first, last, reopen } = await reopenFixture(h, directory)
  await h.request('desktop:close-tab', first.id)
  await h.request('desktop:close-tab', last.id)
  const hold = checkoutGate(), entered = checkoutGate()
  h.setNextSpawn(async () => { entered.release(); await hold.wait; throw new Error('temporary PTY failure') })
  const failed = assert.rejects(reopen(), /temporary PTY failure/)
  await entered.wait
  const pending = (await h.request('desktop:get-state')).tabs[0]!
  const close = h.request('desktop:close-tab', pending.id)
  const next = reopen()
  hold.release()
  await Promise.all([failed, close, next])
  assert.deepEqual((await h.request('desktop:get-state')).tabs.map(tab => tab.lastSessionId), [first.lastSessionId])
  await assert.rejects(reopen(), /No recently closed/)
}))

test('Reopen last closed session rejects a mismatched cold workspace or catalog identity', async () => {
  let saved: DesktopConfig
  await fixture(async (h, directory) => {
    const { first, last, other } = await reopenFixture(h, directory)
    await h.request('desktop:close-tab', first.id)
    await h.request('desktop:close-tab', last.id)
    await h.flushConfig()
    saved = await readDesktopConfig(join(directory, 'desktop.json'))
    const archive = saved.sessionArchive as { closed: ClosedDesktopSession[] }
    saved.profiles.find(profile => profile.id === other.id)!.tabs = [
      { title: first.title, lastSessionId: first.lastSessionId, catalogId: archive.closed.find(row => row.workspaceId === other.id)!.id },
    ]
  })
  await fixture(async (h, directory) => {
    const { capabilities } = configure(h, directory)
    h.configure(saved, capabilities)
    h.createTestWindow()
    await assert.rejects(h.request('desktop:reopen-session'), /ambiguous|another workspace/)
    await assert.rejects(h.request('desktop:reopen-session'), /ambiguous|another workspace/)
    assert.equal(h.spawns.length, 0)
  })
})

test('Reopen last closed session menu works with no tab and the shortcut preference persists', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.refreshAppMenu()
  const menu = h.windowFor().menu as { label: string; submenu: { label: string; enabled: boolean; accelerator?: string; click(): void }[] }[]
  const action = menu.find(item => item.label === 'File')!.submenu.find(item => item.label === 'Reopen Last Closed Session')!
  assert.ok(action.enabled)
  assert.equal(action.accelerator, undefined)
  action.click()
  assert.ok(h.windowFor().messages.some(event => event.channel === 'desktop:reopen-session-request'))
  assert.equal((await h.request('desktop:get-state')).reopenShortcut, 't')
  for (const reopenShortcut of ['off', 'j']) {
    await h.requestSettings('desktop-settings:update-preferences', { reopenShortcut })
    assert.equal((await h.request('desktop:get-state')).reopenShortcut, reopenShortcut)
    assert.equal((await readDesktopConfig(join(directory, 'desktop.json'))).reopenShortcut, reopenShortcut)
  }
  await assert.rejects(async () => h.requestSettings('desktop-settings:update-preferences', { reopenShortcut: 'r' }), /Invalid desktop preferences/)
}))
