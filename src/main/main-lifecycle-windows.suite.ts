import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import { DEFAULT_DESKTOP_CONFIG } from './desktop-config.js'
import type { DesktopState } from './types.js'
import { fixture } from './main-lifecycle.harness.suite.js'
import {
  configure,
  trackStartup,
} from './main-lifecycle.helpers.suite.js'

test('Linux startup reveals once on first paint or load and respects an earlier show or close', async () => fixture(async harness => {
  for (const mode of ['paint', 'load', 'explicit', 'close']) {
    harness.startupWindow(false, 'linux')
    const window = harness.windowFor()
    const calls = trackStartup(window)
    if (mode === 'explicit') harness.secondInstance([])
    if (mode === 'close') window.close()
    if (mode === 'paint') window.emit('ready-to-show')
    else window.webContents.emit('did-finish-load')
    const expected = mode === 'close' ? [] : ['restore', 'show', 'focus']
    assert.deepEqual(calls, expected)
    window.webContents.emit('did-finish-load')
    window.emit('ready-to-show')
    assert.deepEqual(calls, expected)
  }
}))

test('Linux login stays hidden unless a manual launch arrives before or after creation', async () => fixture(async harness => {
  harness.secondInstance(['--background'])
  harness.startupWindow(true, 'linux')
  const window = harness.windowFor()
  const calls = trackStartup(window)
  harness.secondInstance(['--background'])
  window.webContents.emit('did-finish-load')
  window.emit('ready-to-show')
  assert.deepEqual(calls, [])
  harness.secondInstance([])
  assert.deepEqual(calls, ['restore', 'show', 'focus'])
}))

test('Linux consumes an early manual launch once', async () => fixture(async harness => {
  harness.secondInstance([])
  for (const expected of [['restore', 'show', 'focus'], []]) {
    harness.startupWindow(true, 'linux')
    const window = harness.windowFor()
    const calls = trackStartup(window)
    window.webContents.emit('did-finish-load')
    assert.deepEqual(calls, expected)
  }
}))

test('other platforms still wait for first paint without forcing focus', async () => fixture(async harness => {
  harness.startupWindow(false, 'win32')
  const window = harness.windowFor()
  const calls = trackStartup(window)
  window.webContents.emit('did-finish-load')
  assert.deepEqual(calls, [])
  window.emit('ready-to-show')
  assert.deepEqual(calls, ['show'])
}))

test('a newly launched CLI can request desktop approval before manual activation', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, desktopControl: true, profiles: [profile], activeProfileId: profile.id }, capabilities)
  harness.createTestWindow()
  await harness.startTestDesktopControl()
  const state = await harness.createMain()
  const tabId = state.activeTabId!
  assert.ok(state.desktopControlReadyTabIds?.includes(tabId))
  assert.equal(state.desktopControl?.[tabId]?.enabled, false)
  const endpoint = JSON.parse(await readFile(harness.spawns[0]!.env.COPILOT_DESKTOP_CONTROL_STATE!, 'utf8'))
  const asked = harness.answerMessageBoxes(0)
  const response = await fetch(`http://127.0.0.1:${endpoint.port}/desktop/windows`, {
    method: 'POST', headers: { authorization: `Bearer ${endpoint.token}`, 'content-type': 'application/json' }, body: '{}',
  })
  assert.equal(response.status, 403)
  assert.equal(asked.length, 1)
  assert.ok(asked[0]!.message.includes(state.tabs.find(tab => tab.id === tabId)!.title))
  assert.match(asked[0]!.message, /list open windows/)
  assert.deepEqual(asked[0]!.buttons, ['Deny', 'Allow once', 'Allow for this session'])
}))

test('a settings save that fails at startup is logged and does not stop the app from starting', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  const logged = await harness.startupSaveWithFailingDisk()
  assert.equal(logged.length, 1)
  assert.match(logged[0]!, /Could not save the settings at startup.*ENOSPC/)
}))

test('Linux Settings reveals once on load or paint and restores on reuse', async () => fixture(async harness => {
  for (const mode of ['load', 'paint', 'reopen', 'close']) {
    await harness.openSettings('linux')
    const window = harness.settingsWindow()!
    const calls = trackStartup(window)
    if (mode === 'reopen') await harness.openSettings('linux')
    if (mode === 'close') window.close()
    if (mode === 'paint') window.emit('ready-to-show')
    else window.webContents.emit('did-finish-load')
    const expected = mode === 'close' ? [] : ['restore', 'show', 'focus']
    assert.deepEqual(calls, expected)
    window.emit('ready-to-show')
    window.webContents.emit('did-finish-load')
    assert.deepEqual(calls, expected)
    if (mode !== 'close') {
      await harness.openSettings('linux')
      assert.equal(harness.settingsWindow(), window)
      assert.deepEqual(calls, [...expected, ...expected])
      window.close()
    }
  }
}))

test('Settings on Windows and macOS still waits for paint without forcing focus', async () => fixture(async harness => {
  for (const platform of ['win32', 'darwin'] as const) {
    await harness.openSettings(platform)
    const window = harness.settingsWindow()!
    const calls = trackStartup(window)
    window.webContents.emit('did-finish-load')
    assert.deepEqual(calls, [])
    window.emit('ready-to-show')
    assert.deepEqual(calls, ['show'])
    window.close()
  }
}))

test('a Settings window whose page fails to load is destroyed, so the next open starts again', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.createTestWindow()
  harness.failSettingsLoad(true)
  await assert.rejects(async () => harness.request('desktop:open-settings'), /page load failed/)
  assert.equal(harness.settingsWindow(), null, 'no hidden blank window is kept for the next open to show')
  harness.failSettingsLoad(false)
  await harness.request('desktop:open-settings')
  assert.equal(harness.settingsWindow()?.destroyed, false)
}))

test('Ctrl/Cmd+W and +T as menu accelerators in the main window are handed to the page, which knows what has focus', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.createTestWindow()
  const tab = (await harness.createMain()).activeTabId!
  harness.refreshAppMenu()
  const window = harness.windowFor()
  const file = (window.menu as { label?: string; submenu?: { label?: string; click?: (...args: unknown[]) => void }[] }[]).find(item => item.label === 'File')!.submenu!
  const item = (label: string) => file.find(entry => entry.label === label)!
  const requests = () => window.messages.filter(message => message.channel === 'desktop:tab-shortcut-request').map(message => message.payload)
  const newSessions = () => window.messages.filter(message => message.channel === 'desktop:new-session-request').length
  harness.focusMainWindow(true)
  item('Close Session Tab').click!({}, undefined, { triggeredByAccelerator: true })
  item('New Session Tab').click!({}, undefined, { triggeredByAccelerator: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(requests(), ['w', 't'])
  assert.equal(newSessions(), 0)
  assert.ok((await harness.request('desktop:get-state') as DesktopState).tabs.some(entry => entry.id === tab), 'the accelerator did not close the session by itself')
  // Chosen with the mouse, or with another window focused, the items act on the session as they are labelled.
  item('New Session Tab').click!({}, undefined, { triggeredByAccelerator: false })
  assert.equal(newSessions(), 1)
  harness.focusMainWindow(false)
  item('New Session Tab').click!({}, undefined, { triggeredByAccelerator: true })
  assert.equal(newSessions(), 2)
  assert.deepEqual(requests(), ['w', 't'])
}))

test('Ctrl/Cmd+, as a menu accelerator in the main window is handed to the page, which may have a dialog open', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.createTestWindow()
  await harness.createMain()
  harness.refreshAppMenu()
  const window = harness.windowFor()
  type MenuEntry = { label?: string; accelerator?: string; submenu?: MenuEntry[]; click?: (...args: unknown[]) => void }
  const settings = (window.menu as MenuEntry[]).flatMap(menu => menu.submenu ?? []).find(entry => entry.accelerator === 'CmdOrCtrl+,')!
  const requests = () => window.messages.filter(message => message.channel === 'desktop:settings-shortcut-request').length
  const settle = async (): Promise<void> => { for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve)) }
  harness.focusMainWindow(true)
  settings.click!({}, undefined, { triggeredByAccelerator: true })
  await settle()
  assert.equal(requests(), 1)
  assert.equal(harness.settingsWindow(), null, 'the accelerator did not open Settings past the page')
  // Chosen with the mouse, or with another window focused, the item opens Settings itself.
  harness.focusMainWindow(false)
  settings.click!({}, undefined, { triggeredByAccelerator: true })
  await settle()
  assert.equal(requests(), 1)
  assert.equal(harness.settingsWindow()?.destroyed, false)
}))

test('a main window whose page process died loads the page again, a bounded number of times, then asks', async () => fixture(async (harness, directory) => {
  configure(harness, directory)
  harness.createTestWindow()
  const tab = (await harness.createMain()).activeTabId!
  const window = harness.windowFor()
  const settle = async (): Promise<void> => { for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve)) }
  await settle()
  const loaded = window.loads
  const asked = harness.answerMessageBoxes(1)
  for (let death = 1; death <= 3; death++) {
    window.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 })
    await settle()
    assert.equal(window.loads, loaded + death, 'the page is loaded again')
  }
  assert.equal(asked.length, 0)
  // The fourth death within a minute is a page that cannot stay up: no reload until the person asks for one.
  window.webContents.emit('render-process-gone', {}, { reason: 'oom', exitCode: 6 })
  await settle()
  assert.equal(window.loads, loaded + 3)
  assert.equal(asked.length, 1)
  assert.match((asked[0] as { detail: string }).detail, /sessions are still running/)
  harness.answerMessageBoxes(0)
  window.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 })
  await settle()
  assert.equal(window.loads, loaded + 4, 'Reload was chosen')
  // A page that closed normally, and a window that only stopped responding, are logged and left alone.
  window.webContents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 })
  window.emit('unresponsive')
  window.emit('responsive')
  await settle()
  assert.equal(window.loads, loaded + 4)
  assert.equal(window.destroyed, false)
  assert.ok((await harness.request('desktop:get-state') as DesktopState).tabs.some(entry => entry.id === tab), 'the session outlives its page')
  await harness.flushAppLog()
  const log = await readFile(join(directory, 'logs', 'app.log'), 'utf8')
  assert.equal(log.match(/Main window page process ended \(reason=crashed exitCode=5\); loading the page again/g)?.length, 3)
  assert.match(log, /Main window page process ended \(reason=oom exitCode=6\); it keeps ending/)
  assert.match(log, /Main window page process ended: reason=clean-exit exitCode=0/)
  assert.match(log, /Main window stopped responding/)
  assert.match(log, /Main window is responding again/)
}))
