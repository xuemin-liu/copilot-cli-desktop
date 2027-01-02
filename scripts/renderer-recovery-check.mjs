// After building, run node scripts/renderer-recovery-check.mjs
// Use the compiled pages with a local bridge. No user sessions or installed CLIs are required.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DEFAULT_DESKTOP_CONFIG } from '../dist/src/main/desktop-config.js'

if (!process.versions.electron) {
  // Chromium flushes the profile while exiting. Clean up after the process is gone.
  const directory = await mkdtemp(join(tmpdir(), 'renderer-recovery-'))
  const env = {
    ...process.env, DESKTOP_RENDERER_CHECK_DIRECTORY: directory,
    COPILOT_HOME: join(directory, 'copilot'), COPILOT_DISABLE_KEYTAR: '1',
  }
  delete env.ELECTRON_RUN_AS_NODE
  try {
    const electron = (await import('electron')).default
    const child = spawn(electron, [fileURLToPath(import.meta.url), ...process.argv.slice(2)],
      { env, stdio: 'inherit', windowsHide: true, timeout: 45_000 })
    const code = await new Promise((resolveExit, reject) => {
      child.once('error', reject)
      child.once('close', resolveExit)
    })
    assert.equal(code, 0, 'Electron renderer recovery check failed')
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
  }
} else {
  const { app, BrowserWindow } = await import('electron')
  const directory = process.env.DESKTOP_RENDERER_CHECK_DIRECTORY
  assert.ok(directory, 'Start this check with node scripts/renderer-recovery-check.mjs')
  app.setPath('userData', directory)
  app.whenReady().then(() => check(BrowserWindow, directory)).then(() => app.quit(), error => {
    console.error(error)
    app.exit(1)
  })
}

async function check(BrowserWindow, directory) {
  const window = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } })
  const ui = code => window.webContents.executeJavaScript(code)
  const until = async code => {
    for (let attempt = 0; attempt < 150; attempt++) {
      if (await ui(`Boolean(${code})`)) return
      await delay(30)
    }
    throw new Error('Timed out waiting for ' + code + '\n' + await ui('JSON.stringify(errors) + document.body.innerText.slice(0, 500)'))
  }
  const page = async (name, deferInitial = false) => {
    const bundle = pathToFileURL(resolve('dist/src/renderer', name + '.js'))
    const file = join(directory, name + '.html')
    await writeFile(file, `<!doctype html><meta charset="utf-8"><div id="root"></div><script>
      const errors = [], requests = [], openings = []
      window.addEventListener('unhandledrejection', event => errors.push(String(event.reason)))
      window.addEventListener('error', event => errors.push(event.message))
      const state = { profiles: [], activeProfileId: null, tabs: [], activeTabId: null, maxSessionTabs: 10,
        resolution: { command: 'copilot', version: '1.0', error: null }, recentLogs: [], error: null }
      const detached = { ...state, windowSessionId: 'detached',
        tabs: [{ id: 'detached', title: 'Detached', status: 'starting', processId: null }] }
      const settings = { ...${JSON.stringify(DEFAULT_DESKTOP_CONFIG)}, hiddenReviewerSlotsInUse: 0, cliAutoUpdate: { enabled: false, channel: 'stable', error: null },
        access: {}, update: { downloadPercent: null }, nativeCliUpdatesBlocked: [], codexUpdate: {}, resources: {}, cliMaintenance: {} }
      let calls = 0
      const firstFails = async value => {
        if (!calls++) {
          if (${deferInitial}) return new Promise((resolve, reject) => {
            window.deliverInitial = () => resolve(value)
            window.rejectInitial = () => reject(new Error('Late failure'))
          })
          throw new Error('Initial snapshot failed')
        }
        return value
      }
      const listeners = { get(target, key) {
        if (key in target) return target[key]
        if (key.startsWith('on')) return callback => { window[key] = callback; return () => { delete window[key] } }
      } }
      window.copilotDesktop = new Proxy({
        toolWindowState: async () => null, getState: () => firstFails(state),
        getTabSnapshot: async () => ({ data: '', sequence: 0 }), resizeTab: async () => {},
        reportSidebarView: async () => {}, setFocusedPeekTab: async () => {},
        toolsState: async () => ({ sequence: 1, global: { browserProfileId: 'default', overrides: 'shared', tabs: [] }, projects: [], connections: [] }), listSessionClis: async () => [],
        previewAgentSwitch: async () => ({
          token: 'token', title: 'Example', folder: '/project',
          transfer: { cli: 'claude', version: 1, partial: false, text: 'User\\nNotes\\n\\nAssistant\\nDone' },
          turns: [{ role: 'user', text: 'Notes' }, { role: 'assistant', text: 'Done' }],
          choices: [{ cli: 'codex', label: 'Codex', permissions: 'Default', settings: 'Default' }],
        }),
        cancelAgentSwitch: async () => {},
        switchSessionAgent: () => new Promise((_, reject) => { window.rejectSwitch = reject }),
        listSessionHistory: () => new Promise((resolve, reject) => requests.push({ resolve, reject })),
        openSessionHistory: id => new Promise((resolve, reject) => openings.push({ id, resolve, reject })),
      }, listeners)
      window.copilotDesktopSettings = new Proxy({
        get: () => firstFails(settings), getModelCatalog: async () => [], usageReport: async () => { throw Error('Unavailable') },
        updatePreferences: async () => { throw Error('Save failed') },
        migrationStatus: async () => ({ busy: false, recoveryIssues: [], recoveryJournals: [], lastImport: null, progress: null, warnings: [], backups: [] }),
      }, listeners)
    </script><script src="${bundle}"></script>`)
    await window.loadFile(file)
    if (deferInitial) await until('!!window.deliverInitial')
    else await until('document.querySelector(".loading-screen [role=alert]")?.textContent.includes("Initial snapshot failed")')
  }
  for (const name of ['app', 'settings']) {
    await page(name)
    await ui('const retry = document.querySelector(".loading-screen button"); retry.click(); retry.click()')
    await until(name === 'app' ? 'document.querySelector(".app-shell")' : 'document.querySelector(".settings-app")')
    assert.equal(await ui('calls'), 2, 'Retry started more than one request')
    assert.deepEqual(await ui('errors'), [])
  }
  // A preference save can fail and then fail again when re-reading the saved value.
  await ui(`const tray = [...document.querySelectorAll('.settings-row')].find(row => row.innerText.includes('Show a tray icon')).querySelector('input')
    window.copilotDesktopSettings.get = async () => { throw Error('Reload failed') }
    tray.click()`)
  await until('document.querySelector(".settings-toast-error")?.textContent.includes("Reload failed")')
  assert.ok(await ui('tray.checked === settings.trayEnabled'))
  await ui(`const notifications = [...document.querySelectorAll('.settings-row')].find(row => row.innerText.includes('Show native notifications')).querySelector('input')
    const reloads = []
    window.copilotDesktopSettings.get = () => new Promise(resolve => reloads.push(resolve))
    tray.click()`)
  await until('reloads.length === 1')
  await ui('notifications.click()')
  await until('reloads.length === 2')
  await ui('reloads[1](settings); reloads[0](settings)')
  await until('notifications.checked === settings.notifications && tray.checked === settings.trayEnabled')
  await ui('window.copilotDesktopSettings.get = () => new Promise(resolve => { window.reload = resolve }); tray.click()')
  await until('!!window.reload')
  await ui('window.onPreferencesChanged({trayEnabled: !settings.trayEnabled}); window.reload(settings)')
  await until('tray.checked !== settings.trayEnabled')
  assert.deepEqual(await ui('errors'), [])

  await page('app')
  await ui('window.copilotDesktop.getState = async () => detached; document.querySelector(".loading-screen button").click()')
  await until('document.querySelector(".session-window")')
  assert.deepEqual(await ui('errors'), [])
  await page('app', true)
  await ui('window.onStateChanged(detached)')
  await until('document.querySelector(".session-window")')
  await ui("document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Tab', ctrlKey: true, bubbles: true}))")
  assert.equal(await ui("!!document.querySelector('.recent-sessions')"), false)
  await ui('const recovered = document.querySelector(".session-window"); window.rejectInitial()')
  // Hidden windows may never receive animation frames. Observe a later React
  // render and verify the original session stayed mounted through the rejection.
  await ui('window.onStateChanged({ ...detached, tabs: [{ ...detached.tabs[0], title: "Still open" }] })')
  await until('document.querySelector(".session-window .session-pane-title")?.textContent === "Still open"')
  assert.ok(await ui('recovered === document.querySelector(".session-window") && !document.querySelector(".loading-screen")'))
  assert.deepEqual(await ui('errors'), [])

  const updated = `document.querySelector('button[aria-label="Back"]:enabled')`
  await page('app', true)
  await ui('window.onStateChanged({ ...state, sessionNavigation: { back: true } })')
  await until(updated)
  await ui('window.deliverInitial()')
  await ui('window.onSessionHistoryRequest()')
  await until('document.querySelector(".session-history")')
  assert.ok(await ui("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Tab', ctrlKey:true, bubbles:true, cancelable:true}))"), 'History retains its shortcuts')
  assert.ok(await ui(`Boolean(${updated})`), 'The late initial read overwrote the broadcast')
  assert.deepEqual(await ui('errors'), [])

  await page('app')
  await ui('window.onStateChanged(state)')
  await until('document.querySelector(".app-shell")')
  for (let i = 0; i < 2; i++) {
    await ui('window.onSessionHistoryRequest()')
    await until('document.querySelector(".session-history")')
    await ui('document.querySelector(".session-history .input-dialog-actions button").click()')
    await until('!document.querySelector(".session-history")')
  }
  await ui('window.onSessionHistoryRequest()')
  await ui('requests[2].resolve([{ sessionId: "current", firstPrompt: "Latest result", updatedAt: Date.now() }])')
  await until('document.querySelector(".session-history")?.innerText.includes("Latest result")')
  await ui('requests[1].resolve([]); requests[0].reject(new Error("Old request failed"))')
  // Wait for a subsequent render before inspecting the stale responses.
  await ui('window.onStateChanged({ ...state, sessionNavigation: { back: true } })')
  await until(updated)
  assert.match(await ui('document.querySelector(".session-history").innerText'), /Latest result/)
  assert.deepEqual(await ui('errors'), [])
  await ui('const entry = document.querySelector(".session-history-entry"); entry.click(); entry.click()')
  await until('document.querySelector(".session-history-entry:disabled")')
  assert.deepEqual(await ui('openings.map(opening => opening.id)'), ['current'])
  await ui('openings[0].reject(Error("Could not open session"))')
  await until('document.querySelector(".session-history [role=alert]")?.innerText.includes("Could not open session")')
  await ui('entry.click(); openings[1].resolve()')
  await until('!document.querySelector(".session-history")')
  // A popped-out source keeps the test independent of a running terminal.
  await ui(`window.onStateChanged({ ...state, activeProfileId: 'project', activeTabId: 'tab-1',
    profiles: [{ ...settings.workspaceDefaults, id: 'project', path: '/project', name: 'Project', tabs: [] }],
    tabs: [{ id: 'tab-1', title: 'Example', status: 'running', workspaceProfileId: 'project', cli: 'claude' }],
    poppedOutTabIds: ['tab-1'] })`)
  const click = async selector => {
    await until(`document.querySelector('${selector}')`)
    await ui(`document.querySelector('${selector}').click()`)
  }
  await click('[data-session-actions-toggle-id="tab-1"]')
  const switchButton = "document.querySelector('.session-switch-agent')"
  await until(switchButton)
  assert.equal(await ui(`${switchButton}.classList.contains('icon-button')`), true)
  assert.equal(await ui(`${switchButton}.textContent`), '↔')
  assert.equal(await ui(`${switchButton}.getAttribute('aria-label')`), 'Switch AI agent for Example')
  assert.equal(await ui(`${switchButton}.title`), 'Switch AI agent for Example')
  assert.equal(await ui(`${switchButton}.getAttribute('aria-haspopup')`), 'dialog')
  await click('.session-switch-agent')
  await until('document.querySelector(".switch-agent-context li")')
  assert.deepEqual(await ui('Array.from(document.querySelectorAll(".switch-agent-context li div"), el => el.textContent)'), ['Notes', 'Done'])
  assert.match(await ui('document.querySelector(".switch-agent-dialog").innerText'), /No model turn is needed/)
  await click('.switch-agent-dialog .primary-button:enabled')
  await until('!!window.rejectSwitch && document.querySelector(".switch-agent-dialog select:disabled")')
  const escape = () => {
    for (const type of ['keyDown', 'keyUp']) window.webContents.sendInputEvent({ type, keyCode: 'Escape' })
  }
  // Wait for both real Escape presses to reach the pending dialog before settling the request.
  await ui(`window.escapeCount = 0
    window.addEventListener('keyup', e => { if (e.key === 'Escape') window.escapeCount++ }, true)`)
  escape()
  escape()
  await until('window.escapeCount === 2')
  await ui('window.rejectSwitch(new Error("Switch failed"))')
  await until('document.querySelector(".switch-agent-dialog:modal [role=alert]")?.innerText.includes("Switch failed")')
  // A retry uses the same operation token and cannot be dismissed while opening.
  await ui(`window.copilotDesktop.switchSessionAgent = token => {
      if (!window.retryToken) {
        window.retryToken = token
        return Promise.resolve({ tabId: '', retry: true })
      }
      return new Promise((_, reject) => { if (token === window.retryToken) window.rejectRetry = reject })
    }
    undefined`)
  await click('.switch-agent-dialog .input-dialog-actions button:last-child')
  await click('.switch-agent-dialog .primary-button:enabled')
  await until('document.querySelector(".switch-agent-dialog .primary-button")?.innerText === "Retry"')
  await click('.switch-agent-dialog .primary-button:enabled')
  await until('!!window.rejectRetry && document.querySelector(".switch-agent-dialog select:disabled")')
  escape()
  escape()
  await until('window.escapeCount === 4')
  await ui('window.rejectRetry(new Error("Retry failed"))')
  await until('document.querySelector(".switch-agent-dialog:modal .input-dialog-error")?.innerText.includes("Retry failed")')
  escape()
  await until('!document.querySelector(".switch-agent-dialog")')
  // The destination may not draw the imported messages in its terminal.
  await ui(`window.copilotDesktop.switchSessionAgent = async () => {
    window.onStateChanged({ ...state, activeProfileId: 'project', activeTabId: 'tab-2',
      profiles: [{ ...settings.workspaceDefaults, id: 'project', path: '/project', name: 'Project', tabs: [] }],
      tabs: ['claude','codex'].map((cli, i) => ({ id: 'tab-' + (i+1), cli, title: 'Example',
        status: 'running', workspaceProfileId: 'project' })), poppedOutTabIds: ['tab-1', 'tab-2'] })
    return { tabId: 'tab-2' }
  }
  undefined`)
  await click('[data-session-actions-toggle-id="tab-1"]')
  await click('.session-switch-agent')
  await click('.switch-agent-dialog .primary-button:enabled')
  await until('document.querySelector(".agent-switch-notice")?.innerText.includes("Continuing with Codex CLI")')
  await click('.agent-switch-notice [aria-haspopup="dialog"]')
  await until('document.querySelector(".switch-history-dialog:modal .assistant")?.innerText.includes("Done")')
  await click('.switch-history-dialog button')
  await until('!document.querySelector(".switch-history-dialog")')
  await click('.agent-switch-notice .icon-button')
  await until('!document.querySelector(".agent-switch-notice")')
  assert.deepEqual(await ui('errors'), [])
  // Run the real picker and xterm against a bridge that records activation and terminal input.
  await page('app', true)
  await ui(`
    const writes = [], activations = []
    window.copilotDesktop.writeTab = async (...args) => { writes.push(args); return {} }
    window.copilotDesktop.activateTab = async id => { activations.push(id) }
    const profiles = ['one','two'].map(id => ({ ...settings.workspaceDefaults, id, name: id, path: '/' + id, tabs: [] }))
    const tabs = ['A','B','C'].map(id => ({ id, title: 'Task', cli: 'codex', workspaceProfileId: id === 'C' ? 'two' : 'one',
      status: id === 'A' ? 'dormant' : 'running', launchWorktreePath: '/work/' + id }))
    const visit = (id, rows = tabs) => window.onStateChanged({ ...state, profiles, tabs: rows, activeTabId: id,
      activeProfileId: tabs.find(tab => tab.id === id).workspaceProfileId })
    const press = (key, options = {}, type = 'keydown') => document.activeElement.dispatchEvent(
      new KeyboardEvent(type, { key, bubbles: true, cancelable: true, ...options }))
    const chosen = () => document.querySelector('.recent-sessions [aria-selected=true] small')?.textContent
    undefined
  `)
  for (const id of ['A', 'B', 'A', 'C']) {
    await ui(`visit('${id}')`)
    await until(`document.querySelector('.session-pane-focused [data-close-session-id="${id}"]')`)
  }
  await ui(`visit('C', tabs.map(tab => tab.id === 'B' ? { ...tab, lastActivityAt: Date.now() } : tab))
    const terminal = document.querySelector('.session-pane-focused .xterm-helper-textarea')
    terminal.focus()`)
  assert.equal(await ui("press('Tab', {ctrlKey: true})"), false)
  await until("chosen()?.includes('/work/A')")
  assert.deepEqual(await ui(`[...document.querySelectorAll('.recent-sessions small')].map(el => el.textContent)`),
    ['two · /work/C', 'one · /work/A', 'one · /work/B'])
  assert.ok(await ui("document.querySelector('.recent-sessions').innerText.includes('Codex CLI')"))
  await ui("terminal.focus(); press('Tab', {ctrlKey: true})")
  await until("chosen()?.includes('/work/B')")
  await ui("press('Tab', {ctrlKey: true, shiftKey: true})")
  await until("chosen()?.includes('/work/A')")
  await ui("press('Escape')")
  await until('document.activeElement === terminal')
  assert.equal(await ui("press('Escape', {repeat: true})"), false)
  await ui("press('Escape', {}, 'keyup')")
  await click('[aria-label="More workspace actions"]')
  await ui(`[...document.querySelectorAll('.sidebar-more-item')].find(el => el.textContent.includes('Recent open sessions')).click()`)
  await until("chosen()?.includes('/work/A')")
  assert.equal(await ui("press('Enter', {repeat: true})"), false)
  await ui("document.querySelector('.recent-sessions footer button').focus()")
  for (const type of ['keyDown', 'char', 'keyUp']) window.webContents.sendInputEvent({ type, keyCode: 'Enter' })
  await until('document.activeElement.getAttribute("aria-label") === "More workspace actions"')
  await ui("press('Tab', {ctrlKey: true});")
  await until("chosen()?.includes('/work/A')")
  await ui("visit('C', tabs.slice(1))")
  await until("chosen()?.includes('/work/B')")
  assert.deepEqual(await ui('activations'), [])
  // Clicking the heading leaves focus on the dialog itself. Enter still confirms the highlighted row.
  await ui("document.querySelector('.recent-sessions').focus()")
  assert.ok(await ui("document.activeElement.matches('dialog.recent-sessions')"))
  await ui("press('Enter')")
  await until('activations.length === 1')
  assert.equal(await ui("press('Enter', {repeat: true})"), false)
  await ui("press('Enter', {}, 'keyup')")
  assert.deepEqual(await ui('activations'), ['B'])
  assert.deepEqual(await ui('writes'), [])
  assert.deepEqual(await ui('errors'), [])
  console.log('Desktop and Settings retry, state recovery, Session history ordering and pending agent switch and recent session checks passed.')
}
