import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { runInNewContext } from 'node:vm'
import { desktopPosixPath } from '../dist/src/main/posix-executables.js'
import { resolveCopilotBinary } from '../dist/src/main/resolve-copilot.js'
import { fileViewerEnvironment, startFileViewer } from './file-viewer-startup.mjs'

test('only the clipboard pass resolves Copilot to the private Node fixture', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'viewer fixture-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const parent = { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--invalid', SHELL: '/unused' }
  const env = await fileViewerEnvironment(directory, 'clipboard', parent)
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(env.NODE_OPTIONS, undefined)
  assert.equal(env.SHELL, undefined)
  if (process.platform !== 'win32') env.PATH = await desktopPosixPath(env)
  const resolution = await resolveCopilotBinary(env, promisify(execFile))
  // where.exe expands short names and corrects directory casing. Compare only
  // the real directories so the POSIX check still identifies the copilot symlink.
  assert.ok(resolution.resolvedPath)
  assert.equal(basename(resolution.resolvedPath), process.platform === 'win32' ? 'copilot.exe' : 'copilot')
  assert.equal(await realpath(dirname(resolution.resolvedPath)), await realpath(join(directory, 'clipboard-bin')))
  assert.equal(resolution.version, process.version)
  const normal = await fileViewerEnvironment(directory, '1', parent)
  const pathKey = Object.keys(parent).find(key => key.toUpperCase() === 'PATH')
  assert.equal(normal[pathKey], parent[pathKey])
  assert.equal(normal.SHELL, '/unused')
  assert.equal(normal.NODE_OPTIONS, '--invalid')
  assert.equal(normal.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(parent.ELECTRON_RUN_AS_NODE, '1')
})

const panel = '.app-shell .tool-panel-workspace'
const hung = () => new Promise(() => {})

// Run the real renderer probes against a minimal document and Desktop bridge.
function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const app = Object.assign(new EventEmitter(), { whenReady: async () => {} })
  const selectors = new Set([panel])
  const state = { activeProfileId: 'fixture', tabs: [], activeTabId: null, resolution: { version: 'v24' } }
  const window = { copilotDesktop: { getState: async () => state } }
  const document = { readyState: 'complete', querySelector: selector => selectors.has(selector) }
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, getURL: () => 'file:///private/index.html',
    executeJavaScript: code => runInNewContext(code, { window, document }),
  })
  const win = { webContents: contents, isDestroyed: () => false }
  const launch = () => { app.emit('browser-window-created', {}, win) }
  const start = options => startFileViewer({
    app, launch, profileId: 'fixture', pass: 'clipboard', prepare() {}, screenshot() {}, ...options,
  })
  const advance = async ms => {
    await new Promise(setImmediate)
    t.mock.timers.tick(ms)
    await new Promise(setImmediate)
  }
  return { app, contents, win, selectors, state, window, launch, start, advance }
}

test('clipboard waits for the workspace and matching profile without a session', async t => {
  const { app, contents, win, selectors, state, window, start, advance } = fixture(t)
  const getState = t.mock.method(window.copilotDesktop, 'getState')
  selectors.delete(panel)
  selectors.add('.app-shell')
  selectors.add('.welcome-state')
  const ready = start().then(result => ({ ...result, time: Date.now() }))
  await advance(900)
  assert.equal(getState.mock.callCount(), 0)
  await advance(100)
  assert.equal(getState.mock.callCount(), 1)
  selectors.delete('.welcome-state')
  selectors.add(panel)
  state.activeProfileId = null
  await advance(30)
  state.activeProfileId = 'other'
  await advance(30)
  state.activeProfileId = 'fixture'
  await advance(30)
  assert.deepEqual(await ready, { win, activeTabId: null, time: 1090 })
  assert.deepEqual(contents.eventNames(), [])
  assert.deepEqual(app.eventNames(), [])
})

for (const pass of ['1', '2', 'quote']) {
  test(`pass ${pass} still requires a session pane in the right workspace`, async t => {
    const { selectors, state, start, advance } = fixture(t)
    const ready = start({ pass }).then(({ activeTabId }) => ({ activeTabId, time: Date.now() }))
    await advance(0)
    selectors.add('.session-pane')
    state.activeProfileId = 'other'
    state.activeTabId = 'tab'
    await advance(30)
    state.activeProfileId = 'fixture'
    await advance(30)
    assert.deepEqual(await ready, { activeTabId: 'tab', time: 60 })
  })
}

test('a missing window and a missing preload time out at distinct startup stages', async t => {
  const { window, start, advance, app, contents } = fixture(t)
  const noWindow = assert.rejects(start({ launch() {} }), /index.html window, 15000 ms.*\n.*"windows":0/)
  await advance(15_000)
  await noWindow
  delete window.copilotDesktop
  const noBridge = assert.rejects(start({ readyMs: 20 }), /workspace readiness.*\n.*"preload":false/)
  await advance(20)
  await noBridge
  assert.deepEqual(app.eventNames(), [])
  assert.deepEqual(contents.eventNames(), [])
})

test('failures in another window or a subframe do not fail the workspace', async t => {
  const { start, launch, app, contents, win } = fixture(t)
  const other = Object.assign(new EventEmitter(), { getURL: () => 'file:///settings.html' })
  const result = await start({ launch() {
    app.emit('browser-window-created', {}, { webContents: other, isDestroyed: () => false })
    other.emit('preload-error')
    launch()
    contents.emit('did-fail-load', {}, -6, 'subframe', 'file:///index.html', false)
  } })
  assert.equal(result.win, win)
  assert.deepEqual(other.eventNames(), [])
})

test('failed main navigation is recorded before index.html is discoverable', async t => {
  const { launch, contents, start } = fixture(t)
  contents.getURL = () => ''
  await assert.rejects(start({ launch() {
    launch()
    contents.emit('did-fail-load', {}, -6, 'private failure', 'file:///private/index.html', true)
  } }), error => {
    assert.match(error.message, /index.html window.*\n.*did-fail-load \(-6\)/)
    assert.doesNotMatch(error.message, /private/)
    return true
  })
})

test('early preload and renderer failures survive a failed screenshot', async t => {
  const { launch, contents, start } = fixture(t)
  for (const event of ['preload-error', 'render-process-gone']) {
    await assert.rejects(start({
      launch() { launch(); contents.emit(event, {}, { reason: 'crashed' }, new Error('private')) },
      screenshot() { throw new Error('private capture failure') },
    }), new RegExp(event + '.*"capture":"failed"'))
  }
})

test('local launch and setup errors retain their cause and bounded source locations', async t => {
  const { start } = fixture(t)
  for (const stage of ['launch', 'prepare']) {
    const fail = () => {
      const error = new TypeError("Cannot find module ./gone.js imported from 'C:\\private folder\\main.js'\nprivate detail")
      error.code = 'ERR_MODULE_NOT_FOUND'
      error.stack = 'TypeError\n    at start (file:///private/src/main.js:42:5)'
      throw error
    }
    await assert.rejects(start({ [stage]: fail }), error => {
      assert.match(error.message, stage === 'launch' ? /application launch/ : /window setup/)
      assert.match(error.message, /TypeError.*ERR_MODULE_NOT_FOUND.*Cannot find module \.\/gone\.js.*main\.js:42:5/)
      assert.doesNotMatch(error.message, /private|file:|C:\\/)
      return true
    })
  }
})

test('hung getState and capture are bounded and retain the failing startup stage', async t => {
  const { window, start, advance } = fixture(t)
  window.copilotDesktop.getState = hung
  const failure = assert.rejects(start({ screenshot: hung }), /Timed out: workspace window \(pass clipboard, getState, 20000 ms\).*\n.*"capture":"failed"/)
  await advance(20_000)
  await advance(1_000)
  await failure
})

test('a rejected renderer probe fails without disclosing the error or querying a destroyed window', async t => {
  const { win, contents, start } = fixture(t)
  contents.executeJavaScript = async () => { win.isDestroyed = () => true; throw new Error('private') }
  await assert.rejects(start(), error => {
    assert.match(error.message, /Failed: workspace window .*renderer DOM.*\n.*"capture":"unavailable"/)
    assert.doesNotMatch(error.message, /private/)
    return true
  })
})

test('timeout reports only safe observations of the wrong workspace', async t => {
  const { state, contents, start, advance } = fixture(t)
  Object.assign(state, { activeProfileId: 'private id', activeTabId: 'private tab', recentLogs: ['private text'] })
  const failure = assert.rejects(start({ readyMs: 20 }), error => {
    assert.match(error.message, /Timed out: workspace window/)
    assert.match(error.message, /"profile":"other"/)
    assert.match(error.message, /"consoleErrors":1/)
    assert.doesNotMatch(error.message, /private/)
    return true
  })
  contents.emit('console-message', { level: 'error', message: 'private clipboard contents' })
  await advance(20)
  await failure
})
