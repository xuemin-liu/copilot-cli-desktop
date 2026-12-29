import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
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
  const run = promisify(execFile)
  const probes = []
  const bin = await realpath(join(directory, 'clipboard-bin'))
  const resolution = await resolveCopilotBinary(env, async (file, args, options) => {
    const probe = { command: basename(file), args }
    probes.push(probe)
    const started = performance.now()
    try {
      if (process.platform === 'win32' && file !== join(env.SystemRoot, 'System32', 'where.exe')) {
        // where.exe expands short names and corrects directory casing.
        assert.equal(basename(file), 'copilot.exe')
        assert.equal(await realpath(dirname(file)), bin)
      }
      return await run(file, args, options)
    } catch (error) {
      probe.code = error.code
      probe.killed = error.killed
      throw error
    } finally { probe.ms = Math.round(performance.now() - started) }
  })
  const detail = [resolution.error, JSON.stringify(probes)].filter(Boolean).join('\n')
  assert.ok(resolution.resolvedPath, detail)
  assert.equal(basename(resolution.resolvedPath), process.platform === 'win32' ? 'copilot.exe' : 'copilot', detail)
  // Compare directories so the POSIX check still identifies the copilot symlink.
  assert.equal(await realpath(dirname(resolution.resolvedPath)), bin, detail)
  assert.equal(resolution.version, process.version, detail)
  const normal = await fileViewerEnvironment(directory, '1', parent)
  const pathKey = Object.keys(parent).find(key => key.toUpperCase() === 'PATH')
  assert.equal(normal[pathKey], parent[pathKey])
  assert.equal(normal.SHELL, '/unused')
  assert.equal(normal.NODE_OPTIONS, '--invalid')
  assert.equal(normal.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(parent.ELECTRON_RUN_AS_NODE, '1')
})

test('quote keeps the inherited CLI search path behind its private agy', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'viewer quote-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const parent = { PATH: 'original', ELECTRON_RUN_AS_NODE: '1', SHELL: '/unused', NODE_OPTIONS: '--keep', APPDATA: 'roaming' }
  const env = await fileViewerEnvironment(directory, 'quote', parent)
  const bin = join(directory, 'bin')
  assert.deepEqual(env, { PATH: [bin, 'original'].join(delimiter), NODE_OPTIONS: '--keep', APPDATA: 'roaming' })
  await realpath(join(bin, process.platform === 'win32' ? 'agy.exe' : 'agy'))
})

test('Windows clipboard cannot fall back to an installed CLI after a private probe failure', { skip: process.platform !== 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'viewer isolated-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const bin = join(directory, 'clipboard-bin')
  const privateCli = join(bin, 'copilot.exe')
  const root = join(directory, 'Windows')
  const system = join(root, 'System32')
  const where = join(system, 'where.exe')
  const fallback = await fileViewerEnvironment(directory, 'clipboard', { SystemRoot: 'relative', WINDIR: root })
  assert.equal(fallback.SystemRoot, root)
  assert.equal(fallback.PATH, [bin, system].join(delimiter))
  const host = join(directory, 'host')
  for (const paths of [{ Path: host, PATH: host }, { PATH: host, Path: host }]) {
    const parent = Object.freeze({
      ...paths, SYSTEMROOT: root, PathExt: '.CMD', ProgramFiles: host, PROGRAMFILES: host,
      ProgramW6432: host, AppData: host, LOCALAPPDATA: host, LOCALappdata: host,
      node_options: '--invalid', Electron_Run_As_Node: '1', Shell: 'unused',
    })
    const env = await fileViewerEnvironment(directory, 'clipboard', parent)
    // Spawning a Windows process collapses case variants back into the same key.
    assert.deepEqual(env, { SystemRoot: root, PATH: [bin, system].join(delimiter), PATHEXT: '.EXE;.COM;.BAT;.CMD' })
    for (const mode of ['version', 'missing', 'lookup']) {
      const calls = []
      const exec = async (file, args, options) => {
        calls.push([file, ...args])
        if (file === where) {
          assert.equal(options.cwd, system)
          const [command] = args
          if (command === 'copilot' && mode === 'lookup') throw Object.assign(new Error('lookup timeout'), { killed: true })
          const hits = []
          if (command === 'copilot' && mode !== 'missing') hits.push(privateCli)
          if (options.env.PATH.split(delimiter).includes(host)) hits.push(join(host, command + '.exe'))
          if (hits.length) return { stdout: hits.join('\r\n'), stderr: '' }
          throw Object.assign(new Error('no match'), { code: 1 })
        }
        if (file === privateCli) throw Object.assign(new Error('private version timeout'), { killed: true })
        throw new Error('unexpected executable')
      }
      // Pretend every attempted install path (including npm shims) exists.
      const resolution = await resolveCopilotBinary(env, exec, 'win32', file => { calls.push([file]); return true })
      const expected = [[where, 'copilot']]
      if (mode === 'version') expected.push([privateCli, '--version'])
      expected.push([where, 'gh'])
      assert.deepEqual(calls, expected)
      assert.equal(resolution.resolvedPath, null)
      if (mode === 'version') {
        assert.ok(resolution.error.includes(privateCli))
        assert.match(resolution.error, /Version check timed out.*private version timeout/)
      } else assert.ok(resolution.error.includes(mode === 'lookup' ? 'lookup timeout' : 'no match'))
    }
  }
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

test('a pass other than clipboard requires a session pane in the right workspace', async t => {
  const { selectors, state, start, advance } = fixture(t)
  const ready = start({ pass: '1' }).then(({ activeTabId }) => ({ activeTabId, time: Date.now() }))
  await advance(0)
  selectors.add('.session-pane')
  state.activeProfileId = 'other'
  state.activeTabId = 'tab'
  await advance(30)
  state.activeProfileId = 'fixture'
  await advance(30)
  assert.deepEqual(await ready, { activeTabId: 'tab', time: 60 })
})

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
