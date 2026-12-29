import { copyFile, mkdir, symlink } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'

export async function fileViewerEnvironment(directory, pass, parent = process.env) {
  const env = { ...parent }
  delete env.ELECTRON_RUN_AS_NODE
  if (pass !== 'clipboard' && pass !== 'quote') return env

  // A sessionless workspace on macOS/Linux still needs a successful CLI probe
  // to leave the diagnostics screen. Node answers --version and --help locally.
  const bin = join(directory, pass === 'clipboard' ? 'clipboard-bin' : 'bin')
  const command = pass === 'clipboard' ? 'copilot' : 'agy'
  await mkdir(bin, { recursive: true })
  if (process.platform === 'win32') await copyFile(process.execPath, join(bin, command + '.exe'))
  else await symlink(process.execPath, join(bin, command))
  if (process.platform === 'win32' && pass === 'clipboard') {
    // A failed private probe must not fall through to an installed Copilot or gh.
    // The plain object is case sensitive, but a spawned Windows process is not.
    const absolute = name => Object.entries(env).find(([key, value]) =>
      key.toUpperCase() === name && value && isAbsolute(value))?.[1]
    const root = absolute('SYSTEMROOT') ?? absolute('WINDIR') ?? 'C:\\Windows'
    for (const key of Object.keys(env)) {
      if (/^(PATH|PATHEXT|SYSTEMROOT|ProgramFiles|ProgramW6432|APPDATA|LOCALAPPDATA|SHELL|NODE_OPTIONS|ELECTRON_RUN_AS_NODE)$/i.test(key)) {
        delete env[key]
      }
    }
    env.SystemRoot = root
    env.PATH = [bin, join(root, 'System32')].join(delimiter)
    env.PATHEXT = '.EXE;.COM;.BAT;.CMD'
    return env
  }
  const key = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
  env[key] = [bin, env[key]].filter(Boolean).join(delimiter)
  delete env.SHELL // Otherwise the login shell's PATH takes precedence.
  if (pass === 'clipboard') delete env.NODE_OPTIONS
  return env
}

const timeout = new Error('Startup deadline reached')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

// Only our launch and setup callbacks supply diagnostic text. Keep the first
// line and a few source locations without printing absolute paths or URLs.
function setupFailure(error) {
  if (!(error instanceof Error) || error === timeout) return
  const message = error.message.split(/[\r\n]/, 1)[0]
    .replace(/(?:\b[\w+.-]+:[/\\]|(?<!\.)[/\\])[^'"]*/g, '[path]').slice(0, 240)
  const frames = error.stack?.match(/[\w.-]+\.[cm]?js:\d+:\d+/g)?.slice(0, 4)
  return { name: error.name, code: error.code, message, frames }
}

async function before(deadline, operation) {
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw timeout
  let timer
  try {
    return await Promise.race([
      operation(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(timeout), remaining) }),
    ])
  } finally { clearTimeout(timer) }
}

// Start listening before main.js creates and immediately navigates the window.
// A failed load may never put index.html in getURL(). Keep only safe summaries.
function observeWindows(app) {
  const windows = new Map()
  const remove = []
  const listen = (target, event, handler) => {
    target.on(event, handler)
    remove.push(() => target.off(event, handler))
  }
  listen(app, 'browser-window-created', (_event, win) => {
    const contents = win.webContents
    const info = { load: 'created', consoleErrors: 0 }
    windows.set(win, info)
    listen(contents, 'dom-ready', () => { info.load = 'dom-ready' })
    listen(contents, 'did-finish-load', () => { info.load = 'finished' })
    listen(contents, 'did-fail-load', (_event, code, _description, url, mainFrame) => {
      if (!mainFrame) return
      info.failedIndex = url.endsWith('/index.html')
      info.failure ??= `did-fail-load (${code})`
    })
    listen(contents, 'preload-error', () => { info.failure ??= 'preload-error' })
    listen(contents, 'render-process-gone', (_event, details) => { info.failure ??= `render-process-gone (${details.reason})` })
    listen(contents, 'console-message', details => { if (details.level === 'error') info.consoleErrors++ })
    listen(contents, 'unresponsive', () => { info.unresponsive = true })
    listen(contents, 'destroyed', () => { info.failure ??= 'destroyed' })
  })
  return { windows, stop: () => remove.forEach(unsubscribe => unsubscribe()) }
}

const domProbe = `({
  ready: document.readyState,
  preload: typeof window.copilotDesktop?.getState === 'function',
  loading: !!document.querySelector('.loading-screen'),
  loadError: !!document.querySelector('.loading-screen [role="alert"]'),
  diagnostics: !!document.querySelector('.diagnostics-view'),
  welcome: !!document.querySelector('.welcome-state'),
  workspace: !!document.querySelector('.app-shell .tool-panel-workspace'),
  session: !!document.querySelector('.session-pane')
})`

export async function startFileViewer({ app, launch, pass, profileId, prepare, screenshot,
  windowMs = 15_000, readyMs = 20_000, captureMs = 1_000 }) {
  const { windows, stop } = observeWindows(app)
  const started = Date.now()
  const expected = pass === 'clipboard' ? 'workspace window' : 'initial session tab'
  const stateProbe = `window.copilotDesktop.getState().then(state => ({
    profile: !state.activeProfileId ? 'missing' : state.activeProfileId === ${JSON.stringify(profileId)} ? 'expected' : 'other',
    resolution: !state.resolution ? 'pending' : state.resolution.version === null ? 'unavailable' : 'resolved',
    sessions: state.tabs.length, activeTabId: state.activeTabId
  }))`
  let win, dom, state
  let stage = 'application launch'
  try {
    const discovery = started + windowMs
    await before(discovery, launch)
    await before(discovery, () => app.whenReady())
    stage = 'index.html window'
    while (!win) {
      win = [...windows.keys()].find(candidate => windows.get(candidate).failedIndex ||
        (!candidate.isDestroyed() && candidate.webContents.getURL().endsWith('/index.html')))
      if (!win) await before(discovery, () => delay(100))
    }
    const info = windows.get(win)
    if (info.failure) throw new Error(info.failure)
    stage = 'window setup'
    prepare(win)
    const deadline = Date.now() + readyMs
    const probe = code => before(deadline, () => win.webContents.executeJavaScript(code))
    let nextSample = Date.now() + 1_000
    while (true) {
      stage = 'renderer DOM'
      dom = await probe(domProbe)
      const rendered = pass === 'clipboard' ? dom.workspace : dom.session
      // getState copies the full Desktop snapshot across IPC. Sample it sparingly
      // during loading, then always verify the profile against the rendered UI.
      if (dom.preload && (rendered || Date.now() >= nextSample)) {
        stage = 'getState'
        state = await probe(stateProbe)
        if (info.failure) throw new Error(info.failure)
        if (rendered && state.profile === 'expected') return { win, activeTabId: state.activeTabId }
        nextSample = Date.now() + 1_000
      }
      stage = 'workspace readiness'
      await before(deadline, () => delay(30))
      if (info.failure) throw new Error(info.failure)
    }
  } catch (error) {
    const elapsed = Date.now() - started
    let capture = 'unavailable'
    try {
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        await before(Date.now() + captureMs, () => screenshot(win))
        capture = 'saved'
      }
    } catch { capture = 'failed' }
    const summary = {
      error: stage === 'application launch' || stage === 'window setup' ? setupFailure(error) : undefined,
      windows: windows.size, window: win ? windows.get(win) : [...windows.values()].slice(0, 3),
      dom, state: state && { profile: state.profile, resolution: state.resolution,
        sessions: state.sessions, hasActiveTab: Boolean(state.activeTabId) }, capture,
    }
    const reason = error === timeout ? 'Timed out' : 'Failed'
    throw new Error(`${reason}: ${expected} (pass ${pass}, ${stage}, ${elapsed} ms)\n${JSON.stringify(summary)}`)
  } finally { stop() }
}
