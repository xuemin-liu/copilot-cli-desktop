import assert from 'node:assert/strict'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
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
import type { RestoredTab } from './types.js'
import type { ToolsState } from './tool-tabs.js'
import { workspaceIdentity } from './wsl-location.js'
import {
  fixture,
  FORK,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  configureWsl,
  linuxReviews,
  savedUpdateTab,
  SOURCE,
  waitFor,
} from './main-lifecycle.helpers.suite.js'

test('desktop updater cannot spawn its installer before usage flush completes', async () => fixture(async (harness) => {
  const calls: string[] = []
  let finish!: () => void
  let entered!: () => void
  const began = new Promise<void>((resolve) => { entered = resolve })
  const pending = new Promise<void>((resolve) => { finish = resolve })
  let saveConfig!: () => void
  harness.configureBlockedConfig(new Promise<void>((resolve) => { saveConfig = resolve }))
  harness.configureUpdate(async () => { calls.push('usage-start'); entered(); await pending; calls.push('usage-done') }, () => calls.push('installer'))
  const installing = harness.requestSettings('desktop-settings:install-update')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, [])
  saveConfig()
  await began
  assert.deepEqual(calls, ['usage-start'])
  finish(); await installing
  assert.deepEqual(calls, ['usage-start', 'usage-done', 'installer'])
}))

test('an unavailable usage worker cannot permanently block desktop updates', async () => {
  for (const phase of ['pause', 'flush'] as const) await fixture(async (harness) => {
    let installed = false
    harness.configureUpdate(async () => {}, () => { installed = true })
    harness.configureUsageUnavailable(phase)
    await harness.requestSettings('desktop-settings:install-update')
    assert.equal(installed, true)
  })
})

test('a live collector failure still prevents update installation', async () => fixture(async (harness) => {
  harness.configureUpdate(async () => { throw new Error('source collection failed') }, () => assert.fail('installer must not start'))
  await assert.rejects(async () => harness.requestSettings('desktop-settings:install-update'), /source collection failed/)
  assert.equal(harness.updateBusy(), false)
}))

test('quit during config persistence cancels update preparation quietly', async () => fixture(async (harness) => {
  let save!: () => void
  harness.configureBlockedConfig(new Promise<void>((resolve) => { save = resolve }))
  harness.configureUpdate(async () => {}, () => assert.fail('installer must not start'))
  harness.configureUsageUnavailable('pause')
  const installing = harness.requestSettings('desktop-settings:install-update')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(harness.beginQuit(), true)
  save(); await installing
  await new Promise<void>((resolve) => setImmediate(resolve))
}))

test('a dismissed dialog settling late cannot clear a newer prompt on the same window', async () => fixture(async (harness) => {
  const window = { isDestroyed: () => false }
  let finishFirst!: (result: { response: number }) => void
  let finishSecond!: (result: { response: number }) => void
  const first = harness.promptClose(window, new Promise((resolve) => { finishFirst = resolve }))
  harness.dismissClosePrompt()
  const second = harness.promptClose(window, new Promise((resolve) => { finishSecond = resolve }))
  assert.equal(harness.beginQuit(), true)
  finishFirst({ response: 1 }); await first
  assert.equal(harness.closePromptDismissed(), false)
  assert.equal(harness.quitPendingOnPrompt(), true)
  finishSecond({ response: 1 }); await second
  assert.equal(harness.closePromptDismissed(), true)
  assert.equal(harness.quitPendingOnPrompt(), false)
}))

test('quit during update preparation waits for the shared collector and cancels installation', async () => fixture(async (harness) => {
  let finish!: () => void
  let entered!: () => void
  const began = new Promise<void>((resolve) => { entered = resolve })
  const pending = new Promise<void>((resolve) => { finish = resolve })
  let installed = false
  harness.configureUpdate(async () => { entered(); await pending }, () => { installed = true })
  const installing = harness.requestSettings('desktop-settings:install-update')
  await began
  assert.equal(harness.beginQuit(), true)
  harness.updateError()
  assert.equal(harness.beginQuit(), true)
  finish(); await installing
  await harness.waitForQuit()
  assert.equal(installed, false)
  assert.equal(harness.beginQuit(), false)
}))

test('updater errors during a flush retain the install interlock until preparation settles', async () => fixture(async (harness) => {
  let finish!: () => void
  let entered!: () => void
  const began = new Promise<void>((resolve) => { entered = resolve })
  const pending = new Promise<void>((resolve) => { finish = resolve })
  harness.configureUpdate(async () => { entered(); await pending }, () => assert.fail('installer must not start'))
  const installing = assert.rejects(async () => harness.requestSettings('desktop-settings:install-update'), /failed while preparing/)
  await began; harness.updateError()
  assert.equal(harness.updateBusy(), true)
  await assert.rejects(async () => harness.requestSettings('desktop-settings:install-update'), /already in progress/)
  finish(); await installing
  assert.equal(harness.updateBusy(), false)
}))

test('a no-op installer releases the admission lock without stopping collection', async (t) => fixture(async (harness) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let flushes = 0
  harness.configureUpdate(async () => { flushes++ }, () => {})
  await harness.requestSettings('desktop-settings:install-update')
  assert.equal(harness.updateBusy(), true)
  t.mock.timers.tick(10_001)
  assert.equal(harness.updateBusy(), false)
  await harness.requestSettings('desktop-settings:install-update')
  assert.equal(flushes, 2)
}))

test('terminal-only update requires explicit consent, checks the batch again and cleans up splits', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const terminals = h.updateTerminals()
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  const install = () => h.requestSettings('desktop-settings:install-update')
  const asked = h.answerMessageBoxes(0)
  for (const mode of ['starting', 'retry'] as const) {
    terminals.transition(mode)
    await assert.rejects(install(), /could not verify|terminal connections/)
    assert.equal(h.updateBusy(), false)
  }
  terminals.transition('none')
  terminals.blockProbe = 1
  await assert.rejects(install(), /job running/)
  assert.equal(asked.length, 0)
  await install()
  assert.equal(asked.length, 1)
  assert.match(asked[0]!.message, /Close 2 idle terminals/)
  assert.match(asked[0]!.detail, /split panes/)
  assert.equal(asked[0]!.defaultId, 0)
  assert.equal(asked[0]!.cancelId, 0)
  assert.equal(h.updateBusy(), false)
  h.answerMessageBoxes(1, () => { terminals.changed = true })
  await assert.rejects(install(), /activity changed/)
  terminals.changed = false
  h.answerMessageBoxes(1)
  terminals.blockProbe = terminals.probes + 2
  await assert.rejects(install(), /job running/)
  assert.equal(installed, false)
  assert.deepEqual(terminals.closed, [])
  assert.equal(terminals.splitOpen(), true)
  await install()
  assert.deepEqual(terminals.closed, ['root', 'split'])
  assert.equal(terminals.splitOpen(), false)
  assert.equal(installed, true)
}))

for (const kind of ['exit', 'bridge'] as const) test(`terminal update waits for pending ${kind} cleanup even on retry`, async t => fixture(async (h, directory) => {
  configure(h, directory)
  const terminals = h.updateTerminals()
  let release!: () => void, closing!: () => void
  const started = new Promise<void>(resolve => { closing = resolve })
  terminals.holdCleanup(kind, new Promise<void>(resolve => { release = resolve }), closing)
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  h.answerMessageBoxes(1)
  const install = () => h.requestSettings('desktop-settings:install-update')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const attempt = assert.rejects(install(), /waiting for terminals.*Closed terminals: 2/)
  await started
  t.mock.timers.tick(30_001)
  await attempt
  await assert.rejects(install(), /waiting for terminals/)
  assert.equal(installed, false)
  release()
  await new Promise<void>(resolve => setImmediate(resolve))
  await install()
  assert.equal(installed, true)
}))

test('Windows terminal update includes a hidden shell in quiet session consent', { skip: process.platform !== 'win32' }, async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.createTestWindow()
  h.mockToolTerminalPids()
  const tab = await savedUpdateTab(h, directory)
  assert.equal(tab.processId, null)
  h.updateSession(tab.id, 'idle')
  const shell = await h.request<{ id: string; ownerId: string }>('desktop:tool-terminal', profile.id, { action: 'create', kind: 'local' })
  assert.equal(shell.ownerId, tab.browserProfileId)
  await h.request('desktop:tools-action', profile.id, { type: 'visible', visible: false })
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  const install = () => h.requestSettings('desktop-settings:install-update')
  const cancelled = h.answerMessageBoxes(0)
  await install()
  assert.equal(cancelled.length, 1)
  assert.equal(cancelled[0]!.defaultId, 0)
  assert.match(cancelled[0]!.message, /Stop 1 PowerShell terminal/)
  assert.match(cancelled[0]!.detail, /hidden tabs.*split panes.*all workspaces/)
  assert.match(cancelled[0]!.detail, /sessions will go to sleep/)
  assert.doesNotMatch(cancelled[0]!.detail, /idle/)
  h.answerMessageBoxes(1, async () => {
    await h.request('desktop:tool-terminal', profile.id, { action: 'write', id: shell.id, text: 'draft' })
  })
  await assert.rejects(install(), /activity changed/)
  assert.equal(installed, false)
  assert.ok(h.spawns.every(spawn => !spawn.stopped))
  h.answerMessageBoxes(1, async () => {
    await h.request('desktop:tools-action', profile.id, { type: 'promote', id: shell.id })
  })
  await assert.rejects(install(), /ownership or location changed/)
  assert.ok(h.spawns.every(spawn => !spawn.stopped))
  const accepted = h.answerMessageBoxes(1, () => h.spawns[1]!.emitData('progress'))
  await install()
  assert.equal(accepted.length, 1)
  assert.equal(installed, true)
  assert.ok(h.spawns.every(spawn => spawn.stopped))
  const result = await h.request<{ status: string }>('desktop:tool-terminal', profile.id, { action: 'read', id: shell.id })
  assert.equal(result.status, 'disconnected')
}))

test('WSL terminal update identifies mixed hidden panes and rechecks every shell before closing any', { skip: process.platform !== 'win32' }, async () => fixture(async h => {
  const profile = configureWsl(h)
  h.createTestWindow()
  h.skipWslDistributionCheck()
  h.mockToolTerminalPids()
  const probes = h.mockWslTerminalProbes()
  const act = (action: object) => h.request<ToolsState>('desktop:tools-action', profile.id, action)
  const term = (request: object) => h.request<{ id: string; status: string }>('desktop:tool-terminal', profile.id, request)
  const { id } = await term({ action: 'create', kind: 'wsl' })
  await act({ type: 'metadata', id, label: 'Linux build' })
  const split = await term({ action: 'split', id })
  const prompt = (index: number): void => {
    const proc = h.spawns[index]!
    const nonce = proc.env.PROMPT_COMMAND!.match(/[0-9a-f-]{36}/)![0]
    proc.emitData(`\x1b]697;${nonce};${701 + index}\x07\x1b[?2004h$ `)
  }
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  const install = () => h.requestSettings('desktop-settings:install-update')
  const cancelled = h.answerMessageBoxes(0)
  await assert.rejects(install(), /Linux build.*main.*empty WSL Bash prompt[\s\S]*Linux build.*split.*empty WSL Bash prompt/)
  assert.equal(cancelled.length, 0)
  prompt(0); prompt(1)
  await new Promise(resolve => setTimeout(resolve, 600))
  await install()
  assert.match(cancelled[0]!.message, /Close 2 idle WSL terminals/)
  assert.doesNotMatch(cancelled[0]!.detail, /PowerShell/)
  const added = await act({ type: 'add', kind: 'local', windowsShell: true })
  const windows = added.projects[0]!.tabs.find(tab => tab.windowsShell)!
  await act({ type: 'visible', visible: false })
  await install()
  const mixed = cancelled[1]!
  assert.equal(mixed.defaultId, 0)
  assert.match(mixed.message, /3 PowerShell and WSL terminals/)
  assert.match(mixed.detail, /PowerShell commands may be interrupted/)
  assert.match(mixed.detail, /Detached Linux programs may keep running/)
  assert.match(mixed.detail, /Linux build.*Ubuntu.*main/)
  assert.match(mixed.detail, /Linux build.*Ubuntu.*split/)
  assert.ok(mixed.detail.includes(profile.name) && mixed.detail.includes(windows.id.slice(0, 8)))
  h.answerMessageBoxes(1, async () => { await term({ action: 'write', id: split.id, text: 'draft' }) })
  await assert.rejects(install(), /activity changed/)
  await term({ action: 'write', id: split.id, text: '\x03' })
  prompt(1)
  await new Promise(resolve => setTimeout(resolve, 600))
  h.answerMessageBoxes(1)
  probes.blockAt = probes.calls + 2
  await assert.rejects(install(), /Linux build.*split.*job still running/)
  assert.equal(installed, false)
  assert.ok(h.spawns.every(p => !p.stopped))
  await install()
  assert.equal(installed, true)
  assert.ok(h.spawns.every(p => p.stopped))
  for (const pane of [id, windows.id]) assert.equal((await term({ action: 'read', id: pane })).status, 'disconnected')
  await assert.rejects(term({ action: 'read', id: split.id }), /does not belong/)
}))

test('an exited terminal does not interrupt a silent Desktop update during session sleep', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.createTestWindow()
  const tab = await savedUpdateTab(h, directory)
  h.updateSession(tab.id, 'idle')
  await h.request('desktop:tool-terminal', profile.id, { action: 'create', kind: 'local' })
  h.spawns[1]!.emitExit()
  const asked = h.answerMessageBoxes(0)
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  await h.requestSettings('desktop-settings:install-update')
  assert.equal(asked.length, 0)
  assert.equal(installed, true)
}))

for (const exited of ['root', 'split'] as const) test(`Windows terminal-only update leaves the saved tab disconnected after the ${exited} exited`, { skip: process.platform !== 'win32' }, async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.createTestWindow()
  h.mockToolTerminalPids()
  const { id } = await h.request<{ id: string }>('desktop:tool-terminal', profile.id, { action: 'create', kind: 'local' })
  await h.request('desktop:tool-terminal', profile.id, { action: 'split', id })
  h.spawns[exited === 'root' ? 0 : 1]!.emitExit()
  const asked = h.answerMessageBoxes(1)
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  await h.requestSettings('desktop-settings:install-update')
  assert.equal(asked.length, 1)
  assert.equal(asked[0]!.buttons[1], 'Stop terminals and update')
  assert.match(asked[0]!.message, /Stop 1 PowerShell terminal/)
  assert.equal(installed, true)
  const result = await h.request<{ status: string; splitId?: string }>('desktop:tool-terminal', profile.id, { action: 'read', id })
  assert.equal(result.status, 'disconnected')
  assert.equal(result.splitId, undefined)
}))

test('idle terminals require one combined prompt even with quiet sessions and close before session sleep', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const tab = await savedUpdateTab(h, directory)
  h.updateSession(tab.id, 'idle')
  const terminals = h.updateTerminals()
  h.configureUpdate(async () => {}, () => assert.fail('must not install'))
  const asked = h.answerMessageBoxes(0)
  await h.requestSettings('desktop-settings:install-update')
  assert.equal(asked.length, 1)
  assert.match(asked[0]!.detail, /sessions will go to sleep/)
  assert.equal(h.spawns[0]!.stopped, false)
  assert.deepEqual(terminals.closed, [])
  h.updateSession(tab.id, 'busy')
  h.updateSession(tab.id, 'fail')
  const combined = h.answerMessageBoxes(1)
  await assert.rejects(h.requestSettings('desktop-settings:install-update'), /stop failed.*Closed terminals: 2/)
  assert.equal(combined.length, 1)
  assert.deepEqual(terminals.closed, ['root', 'split'])
  assert.equal(h.updateBusy(), false)
}))

test('failed session persistence preserves all consented shells', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const tab = await savedUpdateTab(h, directory)
  h.updateSession(tab.id, 'write')
  const terminals = h.updateTerminals()
  h.configureUpdate(async () => {}, () => assert.fail('must not install'))
  h.answerMessageBoxes(1)
  await assert.rejects(h.requestSettings('desktop-settings:install-update'), /ENOSPC/)
  assert.equal(h.spawns[0]!.stopped, false)
  assert.deepEqual(terminals.closed, [])
}))

test('Desktop update sleeps a quiet session without prompting and persists its resume ID', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const tab = await savedUpdateTab(h, directory)
  await h.request('desktop:rename-tab', tab.id, 'Pending title')
  h.updateSession(tab.id, 'idle')
  const asked = h.answerMessageBoxes(0)
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  await h.requestSettings('desktop-settings:install-update')
  assert.equal(asked.length, 0)
  assert.equal(installed, true)
  assert.equal(h.spawns[0]!.stopped, true)
  assert.equal((await h.request('desktop:get-state')).tabs[0]!.status, 'dormant')
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  assert.equal(saved.profiles[0]!.tabs[0]!.lastSessionId, tab.lastSessionId)
  assert.equal(saved.profiles[0]!.tabs[0]!.renamePending, true)
  assert.deepEqual(h.spawns[0]!.written, [])
}))

test('Desktop update asks once, cancels without stopping, and rechecks activity before sleep', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const first = await savedUpdateTab(h, directory)
  await savedUpdateTab(h, directory, profile.id)
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  const install = () => h.requestSettings('desktop-settings:install-update')
  const cancelled = h.answerMessageBoxes(0, async () => {
    await assert.rejects(install(), /already in progress/)
    await assert.rejects(h.createMain())
  })
  await install()
  assert.equal(cancelled.length, 1)
  assert.equal(h.updateBusy(), false)
  h.updateSession(first.id, 'idle')
  h.answerMessageBoxes(1, () => h.updateSession(first.id, 'busy'))
  await assert.rejects(install(), /activity changed/)
  assert.ok(h.spawns.every(spawn => !spawn.stopped))
  assert.equal(installed, false)
  const asked = h.answerMessageBoxes(1)
  await install()
  assert.equal(asked.length, 1)
  assert.ok(h.spawns.every(spawn => spawn.stopped))
  assert.equal(installed, true)
}))

test('Desktop update aborts on blocked persistence, tool refusal or unconfirmed process exit', async () => {
  for (const mode of ['blocked', 'write', 'refuse', 'stuck'] as const) await fixture(async (h, directory) => {
    configure(h, directory)
    const tab = await savedUpdateTab(h, directory)
    h.updateSession(tab.id, mode)
    h.answerMessageBoxes(1)
    h.configureUpdate(async () => assert.fail('must not flush'), () => assert.fail('must not install'))
    await assert.rejects(h.requestSettings('desktop-settings:install-update'), /cannot be saved|tool prevented|has not exited|ENOSPC/)
    assert.equal(h.updateBusy(), false)
    assert.equal(h.spawns[0]!.stopped, false)
  })
})

test('Desktop update stops at a failed unload and leaves earlier tabs asleep', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  await savedUpdateTab(h, directory)
  const second = await savedUpdateTab(h, directory, profile.id)
  h.updateSession(second.id, 'fail')
  h.answerMessageBoxes(1)
  h.configureUpdate(async () => assert.fail('must not flush'), () => assert.fail('must not install'))
  await assert.rejects(h.requestSettings('desktop-settings:install-update'), /stop failed.*Sleeping tabs/)
  assert.equal(h.updateBusy(), false)
  assert.deepEqual(h.spawns.map(spawn => spawn.stopped), [true, false])
}))

test('Desktop update rechecks the saved conversation just before a silent stop', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const tab = await savedUpdateTab(h, directory)
  h.updateSession(tab.id, 'idle')
  await h.flushConfig()
  h.holdDesktopConfigWrite(() => true, () => rm(join(directory, 'session-state', tab.lastSessionId!, 'events.jsonl')))
  const asked = h.answerMessageBoxes(1)
  h.configureUpdate(async () => {}, () => assert.fail('must not install'))
  await assert.rejects(h.requestSettings('desktop-settings:install-update'), /saved conversation changed/)
  assert.equal(asked.length, 0)
  assert.equal(h.spawns[0]!.stopped, false)
  assert.equal(h.updateBusy(), false)
}))

test('Desktop update offers one cancellation-safe sleep for a new unsaved Copilot tab', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const tab = (await h.createMain()).tabs[0]!
  assert.ok(tab.lastSessionId)
  h.updateSession(tab.id, 'idle')
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  const cancel = h.answerMessageBoxes(0)
  await h.requestSettings('desktop-settings:install-update')
  assert.equal(cancel.length, 1)
  assert.equal(cancel[0]!.defaultId, 0)
  assert.equal(cancel[0]!.cancelId, 0)
  assert.match(cancel[0]!.detail, /start fresh/)
  assert.equal(h.updateBusy(), false)
  assert.equal(h.spawns[0]!.stopped, false)
  assert.equal(installed, false)
  const accept = h.answerMessageBoxes(1)
  await h.requestSettings('desktop-settings:install-update')
  assert.equal(accept.length, 1)
  assert.equal(installed, true)
  assert.equal(h.spawns[0]!.stopped, true)
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.equal(saved.profiles[0]!.tabs[0]!.lastSessionId, tab.lastSessionId)
  h.updateError()
  const resumed = await h.request('desktop:restart-tab', tab.id)
  assert.equal(resumed.tabs[0]!.status, 'running')
  assert.ok(h.spawns.at(-1)!.args.includes(`--session-id=${tab.lastSessionId}`))
  assert.ok(!h.spawns.at(-1)!.args.some(arg => arg.startsWith('--resume=')))
}))

test('Desktop update asks about retained bindings, pickers and approvals even with an idle activity signal', async () => {
  for (const mode of ['retained', 'picker', 'approval'] as const) await fixture(async (h, directory) => {
    configure(h, directory)
    const tab = await savedUpdateTab(h, directory)
    h.updateSession(tab.id, 'idle')
    h.updateSession(tab.id, mode)
    const asked = h.answerMessageBoxes(1)
    let installed = false
    h.configureUpdate(async () => {}, () => { installed = true })
    await h.requestSettings('desktop-settings:install-update')
    assert.equal(asked.length, 1, mode)
    assert.equal(installed, true)
    assert.equal(h.spawns[0]!.stopped, true)
    assert.equal((await readDesktopConfig(join(directory, 'desktop.json'))).profiles[0]!.tabs[0]!.lastSessionId, tab.lastSessionId)
  })
})

test('Desktop update waits for pending bindings, changed conversations and reviewers', async () => {
  for (const mode of ['pending', 'switch', 'reviewer'] as const) await fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    const tab = await savedUpdateTab(h, directory)
    if (mode === 'pending') h.updateSession(tab.id, 'pending')
    if (mode === 'reviewer') await h.addBackgroundReviewer(profile.id, null)
    h.answerMessageBoxes(1, () => h.updateSessionId(tab.id, SOURCE))
    h.configureUpdate(async () => assert.fail('must not flush'), () => assert.fail('must not install'))
    await assert.rejects(h.requestSettings('desktop-settings:install-update'),
      mode === 'pending' ? /switching conversations/ : mode === 'switch' ? /conversation changed/ : /reviewer sessions/)
    assert.equal(h.updateBusy(), false)
    assert.ok(h.spawns.every(spawn => !spawn.stopped))
  })
})

test('Desktop update sleeps mixed CLIs and side chats in multiple workspaces, including many fresh tabs', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  const second = createWorkspaceProfile(join(directory, 'second'))
  await mkdir(second.path)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile, second], activeProfileId: profile.id }, capabilities)
  h.mockOtherCliSideChat()
  const parent = await savedUpdateTab(h, directory)
  await h.createSide(profile, parent.id)
  for (const cli of ['claude', 'codex', 'antigravity'] as const) {
    await h.request('desktop:create-tab', 'new', second.id, undefined, { cli })
  }
  for (let i = 0; i < 8; i++) await h.request('desktop:create-tab', 'new', profile.id)
  const before = (await h.request('desktop:get-state')).tabs
  assert.equal(before.length, 13)
  const asked = h.answerMessageBoxes(1)
  let installed = false
  h.configureUpdate(async () => {}, () => {
    assert.ok(h.spawns.every(spawn => spawn.stopped))
    installed = true
  })
  await h.requestSettings('desktop-settings:install-update')
  assert.equal(asked.length, 1)
  assert.match(asked[0]!.detail, /unsent input/)
  assert.equal(installed, true)
  assert.ok((await h.request('desktop:get-state')).tabs.every(tab => tab.status === 'dormant'))
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.deepEqual(saved.profiles.map(p => p.tabs.length), [10, 3])
  for (const tab of before) {
    const entry = saved.profiles.find(p => p.id === tab.workspaceProfileId)!.tabs.find(t => t.browserProfileId === tab.browserProfileId)!
    assert.equal(entry.cli, tab.cli)
    assert.equal(entry.lastSessionId, tab.lastSessionId)
    assert.equal(entry.sideChat, tab.sideChat)
  }
  assert.equal(saved.profiles[0]!.tabs.find(tab => tab.sideChat)?.sideParentSessionId, parent.lastSessionId)
}))

test('Desktop update persists first conversation IDs found in the warning or during stop', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.mockOtherCliSideChat()
  const codex = (await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'codex' })).tabs[0]!
  const agy = (await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'antigravity' })).tabs[1]!
  assert.equal(codex.lastSessionId, null)
  assert.equal(agy.lastSessionId, null)
  h.updateSessionId(agy.id, FORK, true)
  const asked = h.answerMessageBoxes(1, () => h.updateSessionId(codex.id, SOURCE))
  let installed = false
  h.configureUpdate(async () => {}, () => { installed = true })
  await h.requestSettings('desktop-settings:install-update')
  assert.equal(asked.length, 1)
  assert.equal(installed, true)
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.deepEqual(saved.profiles[0]!.tabs.map(tab => tab.lastSessionId), [SOURCE, FORK])
}))

test('Desktop update keeps IDs assigned to overlapping tabs during consent and skips ambiguous stop-time discovery', async () => {
  for (const cli of ['codex', 'antigravity'] as const) await fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    h.mockOtherCliSideChat()
    const create = () => h.request('desktop:create-tab', 'new', profile.id, undefined, { cli })
    await create()
    const [first, second] = (await create()).tabs
    assert.ok(first && second)
    h.updateSessionId(second.id, FORK, true)
    const asked = h.answerMessageBoxes(1, () => h.updateSessionId(first.id, SOURCE))
    let installed = false
    h.configureUpdate(async () => {}, () => { installed = true })
    await h.requestSettings('desktop-settings:install-update')
    assert.equal(asked.length, 1)
    assert.equal(installed, true)
    const saved = await readDesktopConfig(join(directory, 'desktop.json'))
    assert.deepEqual(saved.profiles[0]!.tabs.map(tab => tab.lastSessionId), [SOURCE, null])
    assert.deepEqual((await h.request('desktop:get-state')).tabs.map(tab => tab.lastSessionId), [SOURCE, null])
  })
})

test('Desktop update never pairs an overlapping fresh CLI with another tab’s late discovery or saved entry', async () => {
  for (const omit of [false, true]) await fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    h.mockOtherCliSideChat()
    const create = () => h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'codex' })
    await create()
    const [first, second] = (await create()).tabs
    assert.ok(first && second)
    if (omit) h.updateSession(second.id, 'omit')
    else h.updateSessionId(first.id, SOURCE, true)
    h.answerMessageBoxes(1)
    let installed = false
    h.configureUpdate(async () => {}, () => { installed = true })
    const installation = h.requestSettings('desktop-settings:install-update')
    if (omit) {
      await assert.rejects(installation, /Could not save sleeping sessions/)
      assert.ok(h.spawns.every(spawn => !spawn.stopped))
      assert.equal(installed, false)
    } else {
      await installation
      const saved = await readDesktopConfig(join(directory, 'desktop.json'))
      assert.deepEqual(saved.profiles[0]!.tabs.map(tab => tab.lastSessionId), [null, null])
      assert.equal(installed, true)
    }
  })
})

test('Desktop update keeps restricted Codex side chats paired with unbound parents through cold restore', async () => {
  let tabs: RestoredTab[] = []
  await fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    const { folders } = h.mockOtherCliSideChat()
    const parent = (await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'codex' })).tabs[0]!
    assert.equal(parent.lastSessionId, null)
    folders.set(`codex:${SOURCE}`, directory)
    const state = await h.request('desktop:fork-side-chat', parent.id, SOURCE, 'Side')
    const side = state.tabs.find(tab => tab.sideChat)!
    folders.set(`codex:${side.lastSessionId}`, directory)
    h.answerMessageBoxes(1)
    h.configureUpdate(async () => {}, () => {})
    await h.requestSettings('desktop-settings:install-update')
    tabs = (await readDesktopConfig(join(directory, 'desktop.json'))).profiles[0]!.tabs
    assert.equal(tabs[1]!.sideParentBrowserProfileId, parent.browserProfileId)
    assert.equal(tabs[1]!.lastSessionId, side.lastSessionId)
    assert.equal(tabs[1]!.withholdAutoStart, undefined)
  })
  await fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    h.mockOtherCliSideChat()
    profile.tabs = tabs.reverse()
    await h.restore()
    const state = await h.request('desktop:get-state')
    const parent = state.tabs.find(tab => !tab.sideChat)!
    const side = state.tabs.find(tab => tab.sideChat)!
    assert.equal(side.sideParentTabId, parent.id)
    assert.match(side.permissionWarning ?? '', /Read-only sandbox/)
    assert.ok(h.spawns.some(spawn => spawn.args.includes('read-only') && spawn.args.includes(side.lastSessionId!)))
  })
})

test('Desktop update keeps side chats with missing sources or IDs dormant and restricted', async () => {
  for (const cli of ['claude', 'codex'] as const) await fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    const { folders } = h.mockOtherCliSideChat()
    const main = (await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli })).tabs[0]!
    const source = main.lastSessionId ?? SOURCE
    folders.set(`${cli}:${source}`, directory)
    const side = (await h.request('desktop:fork-side-chat', main.id, source, 'Side')).tabs.find(tab => tab.sideChat)!
    if (cli === 'codex') h.updateSessionId(side.id, null)
    else folders.delete(`claude:${source}`)
    const asked = h.answerMessageBoxes(1)
    h.configureUpdate(async () => {}, () => {})
    await h.requestSettings('desktop-settings:install-update')
    assert.match(asked[0]!.detail, /fork them again/)
    const saved = (await readDesktopConfig(join(directory, 'desktop.json'))).profiles[0]!.tabs.find(tab => tab.sideChat)!
    assert.equal(saved.withholdAutoStart, true)
    assert.equal(saved.lastSessionId, cli === 'claude' ? side.lastSessionId : null)
    if (cli === 'claude') assert.equal(saved.sideForkSourceId, source)
    assert.equal((await h.request('desktop:get-state')).tabs.find(tab => tab.sideChat)!.status, 'dormant')
  })
})

test('Desktop update with only a remote tab offers to disconnect and verifies that the local client exits', async () => fixture(async (h, directory) => {
  const { capabilities, profile } = configure(h, directory)
  capabilities.remoteSessions = true
  const tab = (await h.request('desktop:connect-remote-session', 'remote-session-1', workspaceIdentity(profile))).tabs[0]!
  await assert.rejects(h.request('desktop:unload-tab', tab.id), /remote session cannot be unloaded/i)
  h.updateSession(tab.id, 'stuck')
  const asked = h.answerMessageBoxes(1)
  h.configureUpdate(async () => {}, () => assert.fail('must not install'))
  await assert.rejects(h.requestSettings('desktop-settings:install-update'), /has not exited/)
  assert.deepEqual(asked[0]!.buttons, ['Cancel', 'Disconnect and update'])
  assert.doesNotMatch(asked[0]!.detail, /start fresh/)
  assert.equal(h.updateBusy(), false)
}))

test('Desktop update disconnects remote clients last, with consent, and never saves them as local sessions', async () => {
  for (const failure of ['none', 'local', 'installer'] as const) await fixture(async (h, directory) => {
    const { capabilities, profile } = configure(h, directory)
    capabilities.remoteSessions = true
    const remote = (await h.request('desktop:connect-remote-session', 'remote-session-1', workspaceIdentity(profile))).tabs[0]!
    const local = await savedUpdateTab(h, directory)
    h.configureUpdate(async () => { if (failure === 'installer') throw new Error('flush failed') },
      () => assert.equal(failure, 'none'))
    const cancelled = h.answerMessageBoxes(0)
    await h.requestSettings('desktop-settings:install-update')
    assert.match(cancelled[0]!.detail, /Remote tabs will disconnect and will not reopen/)
    assert.ok(h.spawns.every(spawn => !spawn.stopped))
    if (failure === 'local') h.updateSession(local.id, 'fail')
    const accepted = h.answerMessageBoxes(1)
    const install = h.requestSettings('desktop-settings:install-update')
    if (failure === 'local') {
      await assert.rejects(install, /stop failed/)
      assert.equal(h.spawns[0]!.stopped, false)
      return
    }
    if (failure === 'installer') await assert.rejects(install, /flush failed.*Sleeping tabs:.*Disconnected tabs: Remote/)
    else await install
    assert.equal(accepted.length, 1)
    assert.ok(h.spawns.every(spawn => spawn.stopped))
    const state = await h.request('desktop:get-state')
    assert.equal(state.tabs.find(tab => tab.id === remote.id)?.status, 'completed')
    assert.equal(state.tabs.find(tab => tab.id === local.id)?.status, 'dormant')
    const saved = await readDesktopConfig(join(directory, 'desktop.json'))
    assert.deepEqual(saved.profiles[0]!.tabs.map(tab => tab.lastSessionId), [local.lastSessionId])
  })
})

test('Desktop update waits for a running Linux reviewer but allows an idle monitor', async () => fixture(async (h, directory) => {
  const { project, answers, asked, tip: head, start: base } = await linuxReviews(h, directory)
  const repo = { full_name: 'owner/repo' }, user = { id: 8, login: 'viewer' }
  const pr = { number: 1, state: 'open', user, head: { repo, ref: 'topic', sha: head }, base: { repo, ref: 'main', sha: base } }
  answers['workflow-read'] = ({ path }) => ({ owner: 'f'.repeat(64), data: path === 'user' ? user : pr })
  answers['workflow-pull-check'] = () => ({ calls: 5, rateLimited: false, check: {
    inspection: { complete: true, modifiedAgentConfigs: [] },
    pin: { identity: 'a'.repeat(64), repository: 'https://github.com/owner/repo', head, base },
    snapshot: { head, base, items: [], actorId: user.id, open: true, merged: false, sameRepo: true,
      pull: { headRepo: repo.full_name, baseRepo: repo.full_name, headRef: pr.head.ref, baseRef: pr.base.ref, number: pr.number } },
  } })
  h.createTestWindow()
  const prompts = h.answerMessageBoxes(0) // Decline posting the clean review, keeping the monitor active.
  let installs = 0
  h.configureUpdate(async () => {}, () => { installs++ })
  const install = () => h.requestSettings('desktop-settings:install-update')
  const { jobs, calls, finish } = h.holdLinuxReviewer()
  await jobs.start(project.id, 'https://github.com/owner/repo/pull/1')
  await waitFor(() => calls, ops => ops.some(c => c.op === 'reviewer-turn'), 'Linux reviewer turn')
  assert.equal(jobs.slots().length, 1)
  await assert.rejects(install(), /Finish meetings, chats and reviews/)
  assert.equal(h.updateBusy(), false)
  assert.equal(installs, 0)

  finish()
  await waitFor(() => jobs.slots().length, slots => slots === 0, 'Linux reviewer slot release')
  assert.deepEqual(calls, [
    { op: 'reviewer-open', slots: 1 },
    { op: 'reviewer-turn', slots: 1 },
    { op: 'reviewer-close', slots: 1 },
  ])
  assert.equal(prompts.length, 1)
  assert.equal(asked.some(c => c.op === 'pull-publish'), false)
  assert.equal((await h.request('desktop:get-state')).workflowTasks?.[0]?.outcome, 'ready')
  assert.equal(jobs.count(), 1)
  assert.equal(jobs.has(repo.full_name, pr.number), true)
  await install()
  assert.equal(installs, 1)
}))

test('an update refuses to interrupt a guest meeting', async () => {
  await fixture(async (harness, directory) => {
    const guest = harness.guestMeetingForTest()
    const host = guest.startHost('Guest', directory, false, 'Update test', 'Review')
    harness.configureUpdate(async () => {}, () => assert.fail('must not install'), 'test.deb')
    await assert.rejects(harness.requestSettings('desktop-settings:install-update'), /Finish meetings/)
    assert.equal(harness.updateBusy(), false)
    assert.deepEqual(harness.shellCalls, [])
    guest.endHost(host.seatId)
  })
})

test('a close prompt appearing during verification discards only the unopened deb and allows retry', async () => fixture(async (harness, directory) => {
  const folder = await mkdtemp(join(directory, 'Copilot-CLI-Desktop-'))
  const deb = join(folder, 'installer.deb')
  await writeFile(deb, 'fixture')
  await writeFile(join(folder, 'keep'), 'unrelated')
  harness.configureUpdate(async () => {}, () => assert.fail('must not install'), deb, '', () => harness.configureClosePrompt())
  await assert.rejects(harness.requestSettings('desktop-settings:install-update'), /close prompts/)
  assert.deepEqual(harness.shellCalls, [])
  assert.deepEqual(await readdir(folder), ['keep'])
  assert.equal(harness.updateBusy(), false)
}))

test('deb handler errors allow retry, launch requests normal quit without the installer timeout', async t => fixture(async harness => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const install = () => assert.fail('never call quitAndInstall for deb')
  const calls = harness.quitCalls()
  harness.configureUpdate(async () => {}, install, 'test.deb', 'No handler')
  await assert.rejects(harness.requestSettings('desktop-settings:install-update'), /No handler/)
  assert.equal(harness.updateBusy(), false)
  assert.equal(harness.quitCalls(), calls)
  harness.configureUpdate(async () => {}, install, 'test.deb')
  await harness.requestSettings('desktop-settings:install-update')
  assert.equal(harness.quitCalls(), calls + 1)
  assert.deepEqual(harness.shellCalls.at(-1), { action: 'installer', target: 'test.deb' })
  t.mock.timers.tick(10_001)
  assert.equal(harness.updateBusy(), true)
}))

test('a quit leaves the sessions it stopped as they stood', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  const tabId = (await harness.createMain()).activeTabId!
  assert.equal(harness.beginQuit(), true)
  await harness.waitForQuit()
  assert.equal(harness.spawns.at(-1)!.stopped, true)
  // Nothing settles them: a meeting they are in is saved as it stands, and goes on after the next start.
  assert.notEqual((await harness.request('desktop:get-state')).tabs.find((tab) => tab.id === tabId)!.status, 'dormant')
}))

test('a stuck pre-install flush returns an error without launching an unprotected installer', async (t) => fixture(async (harness) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let installed = false
  harness.configureUpdate(() => new Promise(() => {}), () => { installed = true })
  const installing = assert.rejects(async () => harness.requestSettings('desktop-settings:install-update'), /deadline/)
  await new Promise<void>((resolve) => setImmediate(resolve))
  t.mock.timers.tick(30_001)
  await installing
  assert.equal(installed, false)
  assert.equal(harness.updateBusy(), false)
}))

test('check and download requests cannot interfere with update preparation', async () => fixture(async (harness) => {
  let finish!: () => void
  const pending = new Promise<void>((resolve) => { finish = resolve })
  harness.configureUpdate(() => pending, () => {})
  const installing = harness.requestSettings('desktop-settings:install-update')
  await assert.rejects(async () => harness.requestSettings('desktop-settings:check-for-updates'), /already in progress/)
  await assert.rejects(async () => harness.requestSettings('desktop-settings:download-update'), /already in progress/)
  finish(); await installing
}))

test('an updater quit dismisses the close prompt and cannot be mistaken for a failed install', async (t) => fixture(async (harness) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  harness.configureUpdate(async () => {}, () => {})
  await harness.requestSettings('desktop-settings:install-update')
  harness.configureClosePrompt()
  assert.equal(harness.beginQuit(), true)
  assert.equal(harness.closePromptDismissed(), true)
  assert.equal(harness.updateBusy(), true)
  t.mock.timers.tick(10_001)
  assert.equal(harness.updateBusy(), true)
  await harness.waitForQuit()
  assert.equal(harness.beginQuit(), false)
  await assert.rejects(async () => harness.requestSettings('desktop-settings:install-update'), /already in progress/)
}))
