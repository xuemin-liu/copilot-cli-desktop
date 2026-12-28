// Real Electron verification for all-workspaces (global) Browser tabs:
// 1. Service lifecycle, persistence (v2/v3/v4), empty-workspace Show tabs, removeProject isolation, profileIds
// 2. Promotion (live query/hash URLs, beforeunload Stay/Leave, 32/32 cap with lazy neighbor, below-cap no source recreation,
//    rejected closePage, rejected async browser.ready retaining URL, releaseSession overlap)
// 3. Multi-group CLI HTTP & WSL routing (tabs, select, status authorized + background unauthorized 409,
//    explicit global read with private cursor across A->B->A, test-targets with numeric frameId, showSessionWindow,
//    multipleDocuments launcher-only policy, own shared recordings readable from the background)
// 4. Global recordings (sweep on workspace/session switch including no-session->no-session, pop-out review,
//    releaseSession, removeProject, only originating session can review/share)
// 5. Real app UI (--app): hoisted global BrowserPanel below tab bar, single mount across workspace switches,
//    tabMenuOpen obscuring + reset, address-bar Ctrl+W/T, global->Chat->global draft/hiding,
//    inactive terminal width preservation, promote confirmation dialog.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const out = resolve('test-results/global-browser-tabs')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

if (!process.versions.electron) {
  await mkdir(out, { recursive: true })
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const runMode = async (args) => {
    const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url), ...args], { env, windowsHide: true, stdio: 'inherit' })
    const timer = setTimeout(() => child.kill(), 180_000)
    try { assert.equal(await new Promise((res, rej) => { child.once('error', rej); child.once('exit', res) }), 0) }
    finally { clearTimeout(timer) }
  }
  const forwarded = process.argv.slice(2)
  if (forwarded.length) await runMode(forwarded)
  else {
    await runMode(['--service'])
    await runMode(['--app'])
  }
} else if (process.argv.includes('--app')) {
  const { app, BrowserWindow, webContents } = await import('electron')
  const directory = join(out, `app-${Date.now()}`)
  app.setPath('userData', join(directory, 'userdata'))
  void runApp().catch(error => { console.error(error); app.exit(1) })

  async function runApp() {
    await mkdir(join(directory, 'userdata'), { recursive: true })
    await mkdir(join(directory, 'copilot-home'), { recursive: true })
    process.env.COPILOT_HOME = join(directory, 'copilot-home')
    process.env.COPILOT_DISABLE_KEYTAR = '1'
    const ws1 = join(directory, 'ws1'), ws2 = join(directory, 'ws2')
    await mkdir(ws1); await mkdir(ws2)
    execFileSync('git', ['init', '-q'], { cwd: ws1, stdio: 'pipe' })
    const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
    const p1 = createWorkspaceProfile(ws1), p2 = createWorkspaceProfile(ws2)
    p1.tabs = [{ title: p1.name, lastSessionId: null }]
    await writeDesktopConfig(join(directory, 'userdata', 'desktop.json'), {
      ...DEFAULT_DESKTOP_CONFIG, profiles: [p1, p2], activeProfileId: p1.id,
      closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false,
    })
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'text/html')
      res.end(`<title>${req.url}</title><body><h1>${req.url}</h1><input id="box"></body>`)
    })
    await new Promise(res => server.listen(0, '127.0.0.1', res))
    const baseUrl = `http://127.0.0.1:${server.address().port}`
    await import('../dist/src/main/main.js')
    await app.whenReady()
    let win
    const deadline = Date.now() + 45_000
    while (!win && Date.now() < deadline) {
      win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('index.html'))
      if (!win) await delay(100)
    }
    assert.ok(win)
    win.setContentSize(1500, 900)
    const ui = code => win.webContents.executeJavaScript(code).catch(err => { throw new Error(`${err}\n${code}`) })
    const until = async (code, label) => {
      const end = Date.now() + 25_000
      while (Date.now() < end) { if (await ui(`Boolean(${code})`)) return; await delay(40) }
      throw new Error(`Timed out: ${label}\n${await ui('document.body.innerText')}`)
    }
    const click = sel => ui(`document.querySelector(${JSON.stringify(sel)}).click()`)
    const type = (sel, val) => ui(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); Object.getOwnPropertyDescriptor(el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(val)}); el.dispatchEvent(new Event('input',{bubbles:true})); })()`)
    const toolsState = () => ui('window.copilotDesktop.toolsState()')
    const untilMain = async (fn, label) => {
      const end = Date.now() + 20_000
      while (Date.now() < end) { if (await fn()) return; await delay(40) }
      throw new Error(`Timed out: ${label}`)
    }

    const childViewVisible = () => win.contentView.children.some(v => v.getVisible && v.getVisible())
    await until('document.querySelector(".session-pane")', 'initial session pane')

    // 1. Open a Local terminal first, then a global browser tab via launcher checkbox.
    await click('.session-tools-toggle')
    await until('document.querySelector(".tool-launcher")', 'launcher shown')
    await ui('[...document.querySelectorAll(".tool-launcher-types button")].find(b => b.innerText.startsWith("Local terminal")).click()')
    await until('document.querySelector(".tool-terminal-host:not([hidden])")', 'terminal tab shown')
    // Add launcher -> check "Available in all workspaces" -> open global browser tab.
    await click('.workspace-tabbar-host button[aria-label="New tab"]')
    await until('document.querySelector(".tool-launcher-global input")', 'global checkbox')
    await click('.tool-launcher-global input')
    await type('.tool-launcher input[aria-label="New browser URL"]', `${baseUrl}/global-one?a=1#h`)
    await click('.tool-launcher form button[type="submit"]')
    await until('document.querySelector(".tool-browser-host:not([hidden])")', 'global browser host visible')

    const s1 = await toolsState()
    assert.equal(s1.global.tabs.length, 1)
    const globalTabId = s1.global.tabs[0].id
    await until(`(() => {
      const bar = document.querySelector('.workspace-tabbar-host')?.getBoundingClientRect()
      const host = document.querySelector('#tool-content-${globalTabId}')?.getBoundingClientRect()
      return Boolean(bar && host && host.top >= bar.bottom - 1 && host.width > 200 && host.height > 200)
    })()`, 'global BrowserPanel positioned directly below tab bar')

    // Inactive terminal host must retain measurable non-zero width while global browser is active.
    const termWidthOnGlobal = await ui(`document.querySelector('.tool-terminal-host[hidden]')?.getBoundingClientRect().width ?? 0`)
    assert.ok(termWidthOnGlobal > 200, `expected hidden terminal width > 200, got ${termWidthOnGlobal}`)

    // Mark the global BrowserPanel DOM node and type an uncommitted URL draft to verify zero remount on workspace switch.
    await ui(`window.__globalPanelEl = document.querySelector('#tool-content-${globalTabId} .browser-panel'); void 0`)
    await type(`#tool-content-${globalTabId}     input[aria-label="Web app URL"]`, 'draft-stays-across-workspaces')

    // Open tab context menu -> native WebContentsView must be obscured (hidden).
    await ui(`(() => {
      const tab = document.querySelector('[data-tab-id="${globalTabId}"]')
      tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 900, clientY: 50 }))
    })()`)
    await until('document.querySelector(".tab-ctx-menu")', 'tab context menu open')
    await delay(100)
    assert.equal(childViewVisible(), false, 'native WebContentsView hidden while tab context menu is open')

    // Switch to Workspace 2 while menu was open -> tabMenuOpen must reset and global BrowserPanel must stay mounted!
    await ui(`window.copilotDesktop.activateProfile(${JSON.stringify(p2.id)})`)
    await until(`!document.querySelector(".tab-ctx-menu")`, 'tab menu closed on workspace switch')
    // Workspace 2 starts with panel hidden -> click Show tabs -> auto-selects global tab!
    await until('document.querySelector(".session-tools-toggle")?.textContent.includes("Show tabs")', 'Show tabs offered in ws2')
    await click('.session-tools-toggle')
    await until(`document.querySelector('#tool-content-${globalTabId}:not([hidden])')`, 'global tab active in ws2')
    assert.equal(await ui(`document.querySelector('#tool-content-${globalTabId} .browser-panel') === window.__globalPanelEl`), true, 'same BrowserPanel mounted without remount')
    assert.equal(await ui(`document.querySelector('#tool-content-${globalTabId} input[aria-label="Web app URL"]').value`), 'draft-stays-across-workspaces', 'draft preserved across workspace switch')
    await untilMain(() => childViewVisible(), 'native view visible again after tabMenuOpen reset')

    // Now BOTH Workspace 1 and Workspace 2 have visible: true panels.
    // Open tab context menu in Workspace 2, then switch to Workspace 1 -> menu MUST close and Workspace 1's view stay visible!
    await ui(`(() => {
      const tab = document.querySelector('[data-tab-id="${globalTabId}"]')
      tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 900, clientY: 50 }))
    })()`)
    await until('document.querySelector(".tab-ctx-menu")', 'tab context menu open in ws2')
    await delay(100)
    assert.equal(childViewVisible(), false, 'native view hidden while ws2 tab menu is open')
    await ui(`window.copilotDesktop.activateProfile(${JSON.stringify(p1.id)})`)
    await until(`document.querySelector('#tool-content-${globalTabId}:not([hidden])')`, 'global tab active in ws1')
    assert.equal(await ui('Boolean(document.querySelector(".tab-ctx-menu"))'), false, 'tab context menu closes when switching between two open panels')
    await untilMain(() => childViewVisible(), 'native view visible in ws1 after keyed WorkspaceTabBar reset')
    await until('document.querySelector(".session-chat-toggle")', 'Chat button available')
    await click('.session-chat-toggle')
    await until('document.querySelector(".session-chat-panel:not([hidden])")', 'Chat panel visible')
    await delay(100)
    assert.equal(childViewVisible(), false, 'native global browser view hidden while Chat is active')
    const termWidthOnChat = await ui(`document.querySelector('.tool-terminal-host[hidden]')?.getBoundingClientRect().width ?? 0`)
    assert.ok(termWidthOnChat > 200, `expected hidden terminal width > 200 while Chat active, got ${termWidthOnChat}`)
    await type('.session-chat-panel textarea', 'chat draft kept')
    await ui(`document.querySelector('[data-tab-id="${globalTabId}"]').click()`)
    await until(`document.querySelector('#tool-content-${globalTabId}:not([hidden])')`, 'returned to global browser')
    await ui(`document.querySelector('[data-tab-id="session-chat"]').click()`)
    await until('document.querySelector(".session-chat-panel:not([hidden])")', 'returned to Chat')
    assert.equal(await ui('document.querySelector(".session-chat-panel textarea").value'), 'chat draft kept')
    await ui(`document.querySelector('[data-tab-id="${globalTabId}"]').click()`)
    await until(`document.querySelector('#tool-content-${globalTabId}:not([hidden])')`, 'back on global browser')

    // Ctrl+T from inside the global browser's address bar opens a New tab launcher; Ctrl+W closes it.
    await ui(`document.querySelector('#tool-content-${globalTabId}     input[aria-label="Web app URL"]').focus()`)
    const mod = process.platform === 'darwin' ? 'meta' : 'control'
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'T', modifiers: [mod] })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'T', modifiers: [mod] })
    await until('document.querySelector(".tool-launcher")', 'Ctrl+T from global address bar opened launcher')
    // Open a workspace/session browser tab, then click Move to all workspaces -> verify confirm dialog & reload promotion.
    await type('.tool-launcher input[aria-label="New browser URL"]', `${baseUrl}/promote-ui?k=2#sec`)
    await click('.tool-launcher form button[type="submit"]')
    await until('document.querySelector("button[title=\\"Make this browser tab available in all workspaces\\"]")', 'Move to all workspaces button shown')
    await untilMain(async () => (await toolsState()).projects.find(p => p.profileId === p1.id)?.tabs.some(t => t.kind === 'browser' && t.url?.includes('/promote-ui')), 'source page loaded')
    await click('button[title="Make this browser tab available in all workspaces"]')
    await until('document.querySelector("[aria-label=\\"Move browser tab to all workspaces\\"]")', 'promote confirm dialog shown')
    await delay(80)
    assert.equal(childViewVisible(), false, 'native browser view obscured while promote confirm dialog is open')
    await ui(`[...document.querySelectorAll('[aria-label="Move browser tab to all workspaces"] button')].find(b => b.textContent === 'Cancel').click()`)
    await until('!document.querySelector("[aria-label=\\"Move browser tab to all workspaces\\"]")', 'confirm dismissed on Cancel')
    assert.equal((await toolsState()).global.tabs.length, 1)
    await click('button[title="Make this browser tab available in all workspaces"]')
    await until('document.querySelector("[aria-label=\\"Move browser tab to all workspaces\\"]")', 'confirm reopened')
    await ui(`[...document.querySelectorAll('[aria-label="Move browser tab to all workspaces"] button')].find(b => b.textContent === 'Move and reload').click()`)
    await untilMain(async () => (await toolsState()).global.tabs.length === 2, 'promoted to global tab')
    const promotedId = (await toolsState()).global.tabs[1].id
    await until(`document.querySelector('#tool-content-${promotedId}:not([hidden])')`, 'promoted global tab selected')
    // Close promoted tab with Ctrl+W from its address bar.
    await ui(`document.querySelector('#tool-content-${promotedId} input[aria-label="Web app URL"]').focus()`)
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'W', modifiers: [mod] })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'W', modifiers: [mod] })
    await untilMain(async () => (await toolsState()).global.tabs.length === 1, 'Ctrl+W from global address bar closed promoted tab')

    // Moving a shared browser tab to all workspaces must NOT override Chat in another session OR in the same session during slow close!
    const { webContents: appWebContents } = await import('electron')
    // (a) Same-session slow beforeunload: select Chat while promote-global is pending -> Chat stays visible after completion!
    await ui(`window.copilotDesktop.toolsAction(${JSON.stringify(p1.id)}, { type: 'add', kind: 'browser', url: ${JSON.stringify(`${baseUrl}/chat-slow-promo`)} })`)
    let slowChatTab
    await untilMain(async () => {
      slowChatTab = (await toolsState()).projects.find(p => p.profileId === p1.id)?.tabs.find(t => t.url?.includes('/chat-slow-promo'))
      return Boolean(slowChatTab?.pageId && !appWebContents.fromId(slowChatTab.pageId)?.isLoading())
    }, 'chat-slow-promo loaded')
    await appWebContents.fromId(slowChatTab.pageId).executeJavaScript(`window.onbeforeunload=()=>{const end=Date.now()+600;while(Date.now()<end){}};void 0`)
    const slowChatPromo = ui(`window.copilotDesktop.toolsAction(${JSON.stringify(p1.id)}, { type: 'promote-global', id: ${JSON.stringify(slowChatTab.id)} })`)
    await delay(150)
    await ui(`document.querySelector('[data-tab-id="session-chat"]').click()`)
    await until('document.querySelector(".session-chat-panel:not([hidden])")', 'Chat active during slow promote-global')
    await slowChatPromo
    await delay(120)
    assert.equal(await ui('Boolean(document.querySelector(".session-chat-panel:not([hidden])"))'), true, 'Chat stays visible after same-session slow promote-global completes')
    const slowChatPromoted = (await toolsState()).global.tabs.find(t => t.url?.includes('/chat-slow-promo'))
    assert.ok(slowChatPromoted)
    await ui(`window.copilotDesktop.toolsAction(${JSON.stringify(p1.id)}, { type: 'close', id: ${JSON.stringify(slowChatPromoted.id)} })`)

    // (b) Cross-session shared browser promotion: session A selects shared browser then opens Chat; session B promotes it to all workspaces -> returning to A keeps Chat visible!
    const firstTabId = (await ui('window.copilotDesktop.getState()')).activeTabId
    await ui(`window.copilotDesktop.toolsAction(${JSON.stringify(p1.id)}, { type: 'add', kind: 'browser', url: ${JSON.stringify(`${baseUrl}/shared-chat-keep`)} })`)
    let sharedChatTab
    await untilMain(async () => {
      sharedChatTab = (await toolsState()).projects.find(p => p.profileId === p1.id)?.tabs.find(t => t.url?.includes('/shared-chat-keep'))
      return Boolean(sharedChatTab?.pageId && !appWebContents.fromId(sharedChatTab.pageId)?.isLoading())
    }, 'shared-chat-keep loaded')
    await ui(`window.copilotDesktop.toolsAction(${JSON.stringify(p1.id)}, { type: 'promote', id: ${JSON.stringify(sharedChatTab.id)} })`)
    await ui(`document.querySelector('[data-tab-id="session-chat"]').click()`)
    await until('document.querySelector(".session-chat-panel:not([hidden])")', 'Chat active in session A over shared browser')
    await ui(`window.copilotDesktop.createTab(null, ${JSON.stringify(p1.id)}, 'Session B')`)
    await untilMain(async () => (await ui('window.copilotDesktop.getState()')).activeTabId !== firstTabId, 'switched to session B')
    await ui(`window.copilotDesktop.toolsAction(${JSON.stringify(p1.id)}, { type: 'select', id: ${JSON.stringify(sharedChatTab.id)} })`)
    await ui(`window.copilotDesktop.toolsAction(${JSON.stringify(p1.id)}, { type: 'promote-global', id: ${JSON.stringify(sharedChatTab.id)} })`)
    await ui(`window.copilotDesktop.activateTab(${JSON.stringify(firstTabId)})`)
    await untilMain(async () => (await ui('window.copilotDesktop.getState()')).activeTabId === firstTabId, 'returned to session A')
    await delay(120)
    assert.equal(await ui('Boolean(document.querySelector(".session-chat-panel:not([hidden])"))'), true, 'Chat stays visible in session A after session B promotes shared browser to all workspaces')

    console.log('[global-browser-tabs-check --app] OK')
    server.close()
    app.quit()
  }
} else {
  void (async () => {
  const { app, BrowserWindow, webContents } = await import('electron')
  const userData = join(out, `service-${Date.now()}`)
  app.setPath('userData', userData)
  await app.whenReady()
  const { ProjectToolService } = await import('../dist/src/main/project-tools.js')
  const { BrowserDebug } = await import('../dist/src/main/browser-debug.js')
  const { GLOBAL_TOOLS_KEY } = await import('../dist/src/main/tool-tabs.js')
  let tools, server, win
  try {
    server = createServer((req, res) => {
      res.setHeader('content-type', 'text/html')
      if (req.url?.startsWith('/frame-parent')) {
        res.end(`<title>frame-parent</title><button id="btn">Go</button><iframe name="12345" src="/frame-child"></iframe><script>console.error('global-err')</script>`)
        return
      }
      res.end(`<title>${req.url}</title><button id="ok">ok</button><input id="inp"><p>${req.url}</p><script>console.log('loaded ${req.url}')</script>`)
    })
    await new Promise(res => server.listen(0, '127.0.0.1', res))
    const baseUrl = `http://127.0.0.1:${server.address().port}`
    win = new BrowserWindow({ show: false, width: 1200, height: 800 })
    await win.loadURL('about:blank')

    const s1Owner = '11111111-1111-4111-8111-111111111111'
    const s2Owner = '22222222-2222-4222-8222-222222222222'
    const sWslOwner = '33333333-3333-4333-8333-333333333333'
    const sessions = new Map([
      ['s1', { browserProfileId: s1Owner, workspaceProfileId: 'p1', status: 'running' }],
      ['s2', { browserProfileId: s2Owner, workspaceProfileId: 'p2', status: 'running' }],
      ['swsl', { browserProfileId: sWslOwner, workspaceProfileId: 'pwsl', status: 'running', wslDistro: 'Ubuntu', sessionPermissionPreset: 'default' }],
    ])
    let currentSession = null, currentProject = null, multipleDocuments = false
    let confirmLeaveResult = false, confirmLeaveGate = null
    const errors = []
    const makeOptions = (dir) => ({
      userData: dir,
      owner: () => win,
      multipleDocuments: () => multipleDocuments,
      project: id => {
        if (id === 'p1' || id === 'p2') return { name: id, path: dir }
        if (id === 'pwsl') return { name: 'pwsl', path: null, wsl: { name: 'Ubuntu', root: '/home/dev/app' } }
        return undefined
      },
      session: id => sessions.get(id),
      currentSession: () => currentSession,
      currentProject: () => currentProject,
      defaults: () => ({ shared: false, overrides: 'private' }),
      browserOptions: () => ({
        confirmLeave: async () => {
          if (confirmLeaveGate) return await confirmLeaveGate()
          return confirmLeaveResult
        },
      }),
      changed: () => {},
      error: e => errors.push(String(e)),
    })

    const httpReq = async (endpointPath, route, method = 'GET', body = undefined) => {
      const { port, token } = JSON.parse(await readFile(endpointPath, 'utf8'))
      const res = await fetch(`http://127.0.0.1:${port}${route}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      const text = await res.text()
      let json = null
      try { json = JSON.parse(text) } catch {}
      return { status: res.status, json, text }
    }
    const until = async (fn, name) => {
      const end = Date.now() + 15_000
      while (Date.now() < end) { if (await fn()) return; await delay(30) }
      throw new Error(`Timed out: ${name}`)
    }
    const wc = id => webContents.fromId(id)

    tools = new ProjectToolService(makeOptions(userData))
    currentProject = 'p1'; currentSession = 's1'
    tools.showProject('p1')

    // 1. Direct global browser creation, profileIds, global-only workspace Show tabs, removeProject isolation.
    await tools.action('p1', { type: 'add', kind: 'browser', scope: 'global', url: `${baseUrl}/frame-parent` })
    const g1 = tools.state().global.tabs[0]
    assert.ok(g1 && g1.global && g1.pageId)
    assert.ok(tools.profileIds().includes(tools.state().global.browserProfileId), 'global browserProfileId kept by profileIds()')
    await until(() => wc(g1.pageId)?.getURL().includes('/frame-parent') && !wc(g1.pageId).isLoading(), 'g1 loaded')

    // Workspace p2 has zero local tabs -> visible: true auto-selects global tab!
    currentProject = 'p2'; currentSession = 's2'
    tools.showProject('p2')
    await tools.action('p2', { type: 'visible', visible: true })
    assert.equal(tools.state().projects.find(p => p.profileId === 'p2').activeId, g1.id, 'Show tabs in empty workspace auto-selects global tab')

    // 2. HTTP + WSL multi-group CLI routing!
    const ep1 = join(userData, 'ep-s1.json'), ep2 = join(userData, 'ep-s2.json')
    await tools.startBridge('s1', 'p1', ep1)
    await tools.startBridge('s2', 'p2', ep2)
    const wslRelay = tools.openWslBridge('swsl', 'pwsl', 'Ubuntu', () => true)
    assert.ok(wslRelay)

    // Currently p2 / s2 is in front (with ZERO project browser tabs in p2!):
    // s2 gets full HTTP access to global tab g1!
    const s2Tabs = await httpReq(ep2, '/read/tabs')
    assert.equal(s2Tabs.status, 200)
    assert.deepEqual(s2Tabs.json.tabs.map(t => t.id), [g1.pageId])
    assert.equal(s2Tabs.json.tabs[0].active, true)
    const s2Status = await httpReq(ep2, '/status')
    assert.equal(s2Status.status, 200)
    assert.equal(s2Status.json.activePageId, g1.pageId)
    assert.equal(s2Status.json.pages.length, 1)
    const s2Snap = await httpReq(ep2, '/read/snapshot')
    assert.equal(s2Snap.status, 200)
    assert.equal(s2Snap.json.pageId, g1.pageId)
    const marked = () => {
      const { global, projects } = tools.state()
      return [...global.tabs, ...projects.flatMap(project => project.tabs)]
        .filter(tab => tab.browserTest).map(tab => [tab.pageId, tab.browserTest.sessionId])
    }
    assert.deepEqual(marked(), [], 'a read-only snapshot leaves all tabs idle')
    const globalWait = { description: 'Global page', expected: 'Waiting for the viewer',
      steps: [{ action: 'waitFor', selector: '#pending', condition: 'visible' }, { action: 'assert', selector: '#btn', condition: 'visible' }] }
    tools.bounds(g1.resource, { x: 0, y: 0, width: 800, height: 600 })
    const manifestWrite = tools.writing
    const pendingGlobal = httpReq(ep2, '/test', 'POST', globalWait)
    await until(() => tools.resource(g1.resource).browser.snapshot.testing.currentAction?.action === 'waitFor', 'global test waiting')
    assert.deepEqual(marked(), [[g1.pageId, 's2']])
    assert.equal(tools.writing, manifestWrite, 'test activity does not schedule a manifest write')
    currentProject = 'p1'; currentSession = 's1'; tools.showProject('p1')
    assert.deepEqual(marked(), [], 'global access was revoked')
    currentProject = 'p2'; currentSession = 's2'; tools.showProject('p2')
    assert.deepEqual(marked(), [], 'returning cannot restore the revoked global run')
    assert.equal((await pendingGlobal).json.status, 'cancelled')
    // test-targets with a numeric frameId (must NOT be treated as a pageId!).
    const s2Frames = await httpReq(ep2, '/read/frames')
    assert.equal(s2Frames.status, 200)
    const s2TargetsBadNumeric = await httpReq(ep2, '/read/test-targets?arg=999999')
    assert.equal(s2TargetsBadNumeric.status, 400)
    assert.match(s2TargetsBadNumeric.json.message, /Test frame is unavailable/)
    // /test/baselines works with only global group open.
    const baselineRes = await (async () => {
      const { port, token } = JSON.parse(await readFile(ep2, 'utf8'))
      const form = new FormData()
      form.append('plan', JSON.stringify({ description: 'd', expected: 'e', steps: [{ action: 'assert', condition: 'visible', selector: '#btn' }] }))
      return fetch(`http://127.0.0.1:${port}/test/baselines`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form })
    })()
    assert.equal(baselineRes.status, 200)

    // Meanwhile s1 (background workspace p1, zero private pages, only global group open) MUST get 409 on /status!
    const s1BgStatus = await httpReq(ep1, '/status')
    assert.equal(s1BgStatus.status, 409, 'background session with pageId=null must not leak global /status')
    const s1BgTabs = await httpReq(ep1, '/read/tabs')
    assert.equal(s1BgTabs.status, 200)
    assert.deepEqual(s1BgTabs.json.tabs, [], 'background session sees no global tabs')

    // WSL relay in background (pwsl not active) MUST reject status (no global leak). Its own shared recordings stay readable.
    const wslBgStatus = await wslRelay.request({ tool: { kind: 'browser', command: 'status', args: [] } }, new AbortController().signal)
    assert.equal(wslBgStatus.ok, false)
    const wslRecordings = await wslRelay.request({ tool: { kind: 'browser', command: 'recordings', args: [] } }, new AbortController().signal)
    assert.equal(wslRecordings.ok, true)
    assert.deepEqual(JSON.parse(wslRecordings.message).recordings, [], 'only recordings added to its own prompt, whichever pages are open')

    // Switch to WSL workspace pwsl -> swsl gains full global access!
    currentProject = 'pwsl'; currentSession = 'swsl'
    tools.showProject('pwsl')
    const wslTabs = await wslRelay.request({ tool: { kind: 'browser', command: 'tabs', args: [] } }, new AbortController().signal)
    assert.equal(wslTabs.ok, true)
    assert.deepEqual(JSON.parse(wslTabs.message).tabs.map(t => t.id), [g1.pageId])
    const wslStatus = await wslRelay.request({ tool: { kind: 'browser', command: 'status', args: [] } }, new AbortController().signal)
    assert.equal(wslStatus.ok, true)
    assert.equal(JSON.parse(wslStatus.message).activePageId, g1.pageId)
    const transport = new AbortController()
    const wslRun = wslRelay.request({ tool: { kind: 'browser', command: 'test', args: [], plan: globalWait } }, transport.signal)
    await until(() => marked().length, 'WSL test activity')
    assert.deepEqual(marked(), [[g1.pageId, 'swsl']])
    transport.abort()
    assert.deepEqual(marked(), [], 'transport loss clears the badge before WSL cleanup')
    await wslRun
    const wslNumericFrame = await wslRelay.request({ tool: { kind: 'browser', command: 'test-targets', args: ['999999'] } }, new AbortController().signal)
    assert.equal(wslNumericFrame.ok, false)
    assert.match(wslNumericFrame.message, /Test frame is unavailable/)

    // Mixed project + global tabs in p1, plus private-cursor explicit global read invalidated across p1->p2->p1!
    currentProject = 'p1'; currentSession = 's1'
    tools.showProject('p1')
    await tools.action('p1', { type: 'add', kind: 'browser', url: `${baseUrl}/p1-private` })
    const p1Tab = tools.state().projects.find(p => p.profileId === 'p1').tabs.find(t => t.kind === 'browser')
    await until(() => wc(p1Tab.pageId)?.getURL().includes('/p1-private') && !wc(p1Tab.pageId).isLoading(), 'p1Tab loaded')
    const s1MixedTabs = await httpReq(ep1, '/read/tabs')
    assert.deepEqual(new Set(s1MixedTabs.json.tabs.map(t => t.id)), new Set([p1Tab.pageId, g1.pageId]))
    const s1MixedStatus = await httpReq(ep1, '/status')
    assert.deepEqual(new Set(s1MixedStatus.json.pages.map(p => p.id)), new Set([p1Tab.pageId, g1.pageId]))
    // Select global tab explicitly, then switch back to private tab.
    assert.equal((await httpReq(ep1, `/read/select?arg=${g1.pageId}`, 'POST')).status, 200)
    assert.equal((await httpReq(ep1, '/status')).json.activePageId, g1.pageId)
    assert.equal((await httpReq(ep1, `/read/select?arg=${p1Tab.pageId}`, 'POST')).status, 200)
    // Verify bridge.revision increments when switching p1 -> p2 -> p1 even though bridge.pageId stays on p1Tab.pageId!
    const s1Bridge = tools.bridges.get('s1')
    const revBeforeSwitch = s1Bridge.revision
    const globalRevBeforeSwitch = s1Bridge.globalRevision
    assert.equal(s1Bridge.pageId, p1Tab.pageId)
    // Start a real background-ready /test on s1's private page, switch workspaces p1 -> p2 while waitFor is in flight,
    // then satisfy the condition: the private test MUST finish instead of cancelling with client-disconnected!
    tools.bounds(p1Tab.resource, { x: 0, y: 0, width: 800, height: 600 })
    const testPlan = { description: 'private survives switch', expected: 'ready appears', steps: [{ action: 'waitFor', selector: '#ready', condition: 'visible', timeoutMs: 8000 }, { action: 'assert', selector: '#ready', condition: 'visible' }] }
    const privateTestPromise = httpReq(ep1, '/test', 'POST', testPlan)
    await until(() => marked().length, 'private activity')
    currentProject = 'p2'; currentSession = 's2'
    tools.showProject('p2')
    assert.deepEqual(marked(), [[p1Tab.pageId, 's1']], 'only the private background page keeps its owner')
    assert.equal(s1Bridge.revision, revBeforeSwitch, 'leaving active workspace does NOT bump private revision')
    assert.ok(s1Bridge.globalRevision > globalRevBeforeSwitch, 'leaving active workspace bumps globalRevision')
    assert.equal(s1Bridge.pageId, p1Tab.pageId, 'private cursor preserved')
    // Attempting explicit global snapshot from s1 while in p2 still fails!
    assert.equal((await httpReq(ep1, `/read/snapshot?arg=${g1.pageId}`)).status, 400)
    // Now make #ready visible in s1's private page while p2 is still in front: private test must pass!
    await wc(p1Tab.pageId).executeJavaScript(`(() => { const d = document.createElement('div'); d.id = 'ready'; d.textContent = 'ok'; document.body.appendChild(d) })()`)
    const privateTestRes = await privateTestPromise
    assert.deepEqual(marked(), [], 'a completed report is not live activity')
    assert.equal(privateTestRes.status, 200, `private test should survive workspace switch: ${privateTestRes.text}`)
    assert.equal(privateTestRes.json.status, 'passed', `private test expected passed, got: ${privateTestRes.text}`)
    currentProject = 'p1'; currentSession = 's1'
    tools.showProject('p1')
    assert.ok(s1Bridge.globalRevision > globalRevBeforeSwitch + 1, 'regaining global access bumps globalRevision')
    // Verify a global cursor captured in p1 is invalidated across p1 -> p2 -> p1 even with a private bridge.pageId!
    const globalGroup = tools.groups.get(GLOBAL_TOOLS_KEY)
    const capturedGlobalCursor = tools.browserCursor('s1', s1Bridge, GLOBAL_TOOLS_KEY, globalGroup)
    capturedGlobalCursor.validate()
    currentProject = 'p2'; currentSession = 's2'; tools.showProject('p2')
    currentProject = 'p1'; currentSession = 's1'; tools.showProject('p1')
    assert.throws(() => capturedGlobalCursor.validate(), /Current session or browser page changed/, 'global cursor invalidated across A->B->A')

    // showSessionWindow raises a popped-out global browser page!
    assert.equal((await httpReq(ep1, `/read/select?arg=${g1.pageId}`, 'POST')).status, 200)
    await tools.action('p1', { type: 'pop-out', id: g1.id })
    assert.equal(tools.showSessionWindow('s1'), true, 'showSessionWindow raises popped-out global window')
    await tools.action('p1', { type: 'return', id: g1.id })

    // multipleDocuments mode: document panel gets empty global.tabs and no CLI access to global tabs!
    multipleDocuments = true
    const docState = tools.panelState({ profileId: 'p1', ownerId: s1Owner, sessionId: 's1' })
    assert.deepEqual(docState.global.tabs, [], 'document panelState omits global tabs')
    assert.equal((await httpReq(ep1, `/read/snapshot?arg=${g1.pageId}`)).status, 400, 'document session cannot access global tab')
    multipleDocuments = false
    tools.refreshConnections()

    // 3. Global recordings: start in p1/s1 -> a rejected startRecording from another session must NOT corrupt activeGlobalRecording!
    await tools.startRecording(g1.resource, { includeText: false, labels: true })
    assert.ok(tools.recordingState(g1.resource).active)
    // Simulate a second owner attempting startRecording while s1's recording is still running (before sweep runs):
    currentProject = 'p2'; currentSession = 's2'
    await assert.rejects(tools.startRecording(g1.resource, { includeText: false, labels: true }), /Another session is recording/)
    currentProject = 'p1'; currentSession = 's1'
    assert.ok(tools.recordingState(g1.resource).active, 's1 recording stays active after rejected start from s2')
    assert.equal(tools.recordingState(g1.resource).busy, false)
    // Switch to p2/s2 sweeps & files under (p1, s1Owner); s2 cannot see it; s1 reviews & shares!
    currentProject = 'p2'; currentSession = 's2'
    tools.showProject('p2')
    await until(() => !tools.groups.get(GLOBAL_TOOLS_KEY)?.browser.activeRecording, 's1 global recording swept on workspace switch')
    assert.equal(tools.recordingState(g1.resource).review, null, 's2 cannot see s1 global recording review')
    currentProject = 'p1'; currentSession = 's1'
    tools.showProject('p1')
    await until(() => Boolean(tools.recordingState(g1.resource).review), 's1 sees its swept global recording for review')
    const s1Review = tools.recordingState(g1.resource).review
    assert.ok(s1Review, 's1 sees its swept global recording for review')
    const promptText = tools.recordingPromptFor(g1.resource, s1Review.id, 's1', true)
    assert.ok(promptText.includes(s1Review.id))
    tools.shareRecording(g1.resource, s1Review.id, 's1', true)
    const s1Recs = await httpReq(ep1, '/read/recordings')
    assert.equal(s1Recs.status, 200)
    assert.ok(s1Recs.json.recordings.some(r => r.id === s1Review.id), 's1 CLI reads shared global recording')

    // No-session -> no-session workspace switch sweeps WORKSPACE_RECORDING_OWNER global recording!
    currentSession = null; currentProject = 'p1'
    tools.refreshConnections()
    await tools.startRecording(g1.resource, { includeText: false, labels: true })
    assert.ok(tools.recordingState(g1.resource).active)
    currentProject = 'p2'
    tools.showProject('p2')
    await until(() => !tools.recordingState(g1.resource).active, 'no-session global recording swept across workspace switch')

    // Leaving a workspace preserves an unset (closed-page 409) cursor on access-only globalAccess change,
    // while still revoking an inaccessible global target!
    currentProject = 'p1'; currentSession = 's1'
    tools.showProject('p1')
    await tools.action('p1', { type: 'add', kind: 'browser', url: `${baseUrl}/close-cursor-target` })
    const closedCursorTab = tools.state().projects.find(p => p.profileId === 'p1').tabs.find(t => t.url?.includes('/close-cursor-target'))
    await tools.action('p1', { type: 'add', kind: 'browser', url: `${baseUrl}/kept-ui-page` })
    const keptUiTab = tools.state().projects.find(p => p.profileId === 'p1').tabs.find(t => t.url?.includes('/kept-ui-page'))
    await until(() => wc(closedCursorTab.pageId)?.getURL().includes('/close-cursor-target') && !wc(closedCursorTab.pageId).isLoading()
      && wc(keptUiTab.pageId)?.getURL().includes('/kept-ui-page') && !wc(keptUiTab.pageId).isLoading(), 'cursor-preservation tabs loaded')
    assert.equal((await httpReq(ep1, `/read/select?arg=${closedCursorTab.pageId}`, 'POST')).status, 200)
    await tools.action('p1', { type: 'close', id: closedCursorTab.id })
    assert.equal((await httpReq(ep1, '/status')).status, 409, 'closed selected page returns 409 before switch')
    currentProject = 'p2'; currentSession = 's2'
    tools.showProject('p2')
    assert.equal((await httpReq(ep1, '/status')).status, 409, 'leaving workspace must not silently retarget closed cursor')
    // Also confirm an active global target IS still revoked when leaving workspace p1.
    currentProject = 'p1'; currentSession = 's1'
    tools.showProject('p1')
    assert.equal((await httpReq(ep1, `/read/select?arg=${g1.pageId}`, 'POST')).status, 200)
    assert.equal((await httpReq(ep1, '/status')).json.activePageId, g1.pageId)
    currentProject = 'p2'; currentSession = 's2'
    tools.showProject('p2')
    assert.notEqual(s1Bridge.pageId, g1.pageId, 'leaving workspace still revokes global cursor target')
    assert.equal((await httpReq(ep1, `/read/snapshot?arg=${g1.pageId}`)).status, 400)
    currentProject = 'p1'; currentSession = 's1'
    tools.showProject('p1')
    await tools.action('p1', { type: 'close', id: keptUiTab.id })

    // Resizing another workspace's panel must NOT cancel a visibility-dependent /test in workspace A's popped-out window!
    await tools.action('p1', { type: 'add', kind: 'browser', url: `${baseUrl}/win-resize-test` })
    const winTestTab = tools.state().projects.find(p => p.profileId === 'p1').tabs.find(t => t.url?.includes('/win-resize-test'))
    await until(() => wc(winTestTab.pageId)?.getURL().includes('/win-resize-test') && !wc(winTestTab.pageId).isLoading(), 'winTestTab loaded')
    await tools.action('p1', { type: 'pop-out', id: winTestTab.id })
    assert.equal((await httpReq(ep1, `/read/select?arg=${winTestTab.pageId}`, 'POST')).status, 200)
    currentProject = 'p2'; currentSession = 's2'
    tools.showProject('p2')
    await tools.action('p2', { type: 'add', kind: 'git' })
    const p2GitTabId = tools.state().projects.find(p => p.profileId === 'p2').activeId
    const winPlan = {
      description: 'window survives other workspace panel resize',
      expected: 'ready visible and screenshot succeeds',
      steps: [
        { action: 'waitFor', selector: '#win-ready', condition: 'visible', timeoutMs: 8000 },
        { action: 'screenshot' },
        { action: 'assert', selector: '#win-ready', condition: 'visible' },
      ],
    }
    const winTestPromise = httpReq(ep1, '/test', 'POST', winPlan)
    await delay(150)
    await tools.action('p2', { type: 'width', width: 550 })
    await wc(winTestTab.pageId).executeJavaScript(`(() => { const d = document.createElement('div'); d.id = 'win-ready'; d.textContent = 'ok'; document.body.appendChild(d) })()`)
    const winTestRes = await winTestPromise
    assert.equal(winTestRes.status, 200, `window test should survive panel resize in other workspace: ${winTestRes.text}`)
    assert.equal(winTestRes.json.status, 'passed', `window test expected passed, got: ${winTestRes.text}`)
    await tools.action('p2', { type: 'close', id: p2GitTabId })
    currentProject = 'p1'; currentSession = 's1'
    tools.showProject('p1')
    await tools.action('p1', { type: 'close', id: winTestTab.id })

    // Concurrent CLI /read/select (same group or cross-group to global) must be rejected while /test is running
    // and must NOT cancel the running test!
    await tools.action('p1', { type: 'add', kind: 'browser', url: `${baseUrl}/concurrent-sel-other` })
    const concOtherTab = tools.state().projects.find(p => p.profileId === 'p1').tabs.find(t => t.url?.includes('/concurrent-sel-other'))
    await until(() => wc(concOtherTab.pageId)?.getURL().includes('/concurrent-sel-other') && !wc(concOtherTab.pageId).isLoading(), 'concOtherTab loaded')
    assert.equal((await httpReq(ep1, `/read/select?arg=${p1Tab.pageId}`, 'POST')).status, 200)
    const busySelPlan = {
      description: 'concurrent select rejected during test',
      expected: 'busy-sel-ready appears',
      steps: [
        { action: 'waitFor', selector: '#busy-sel-ready', condition: 'visible', timeoutMs: 8000 },
        { action: 'assert', selector: '#busy-sel-ready', condition: 'visible' },
      ],
    }
    const busySelPromise = httpReq(ep1, '/test', 'POST', busySelPlan)
    await until(() => marked().length, 'activity on the page selected by the helper')
    assert.deepEqual(marked(), [[p1Tab.pageId, 's1']], 'the other visible Browser tab stays idle')
    const sameGroupSel = await httpReq(ep1, `/read/select?arg=${concOtherTab.pageId}`, 'POST')
    assert.equal(sameGroupSel.status, 400, `same-group select during /test should fail 400: ${sameGroupSel.text}`)
    assert.match(sameGroupSel.json.message, /Another browser inspection/)
    const crossGroupSel = await httpReq(ep1, `/read/select?arg=${g1.pageId}`, 'POST')
    assert.equal(crossGroupSel.status, 400, `cross-group select during /test should fail 400: ${crossGroupSel.text}`)
    assert.match(crossGroupSel.json.message, /Another browser inspection/)
    await wc(p1Tab.pageId).executeJavaScript(`(() => { const d = document.createElement('div'); d.id = 'busy-sel-ready'; d.textContent = 'ok'; document.body.appendChild(d) })()`)
    const busySelRes = await busySelPromise
    assert.equal(busySelRes.status, 200, `test should pass after rejected concurrent selects: ${busySelRes.text}`)
    assert.equal(busySelRes.json.status, 'passed', `test expected passed, got: ${busySelRes.text}`)
    await tools.action('p1', { type: 'close', id: concOtherTab.id })

    // 4. Promotion tests!
    currentProject = 'p1'; currentSession = 's1'
    tools.showProject('p1')
    // (a) Live query + hash URL preserved, beforeunload Stay cancels, Leave completes, no source recreation below cap!
    await tools.action('p1', { type: 'add', kind: 'browser', url: `${baseUrl}/search?q=hello#part-2` })
    const promoTab = tools.state().projects.find(p => p.profileId === 'p1').tabs.find(t => t.url?.includes('/search'))
    await until(() => wc(promoTab.pageId)?.getURL().includes('/search?q=hello#part-2') && !wc(promoTab.pageId).isLoading(), 'promoTab loaded with query+hash')
    await tools.action('p1', { type: 'metadata', id: promoTab.id, label: 'Search Docs', color: '#336699' })
    await wc(promoTab.pageId).executeJavaScript(`document.querySelector("#ok").click();window.onbeforeunload=()=>"unsaved";void 0`, true)
    confirmLeaveResult = false // Stay
    await tools.action('p1', { type: 'promote-global', id: promoTab.id })
    assert.ok(tools.state().projects.find(p => p.profileId === 'p1').tabs.some(t => t.id === promoTab.id), 'Stay aborts promotion')
    assert.equal(tools.state().global.tabs.length, 1)

    confirmLeaveResult = true // Leave
    const sourceCountBefore = tools.state().projects.find(p => p.profileId === 'p1').tabs.filter(t => t.kind === 'browser').length
    await tools.action('p1', { type: 'promote-global', id: promoTab.id })
    const afterPromo = tools.state()
    assert.equal(afterPromo.projects.find(p => p.profileId === 'p1').tabs.filter(t => t.kind === 'browser').length, sourceCountBefore - 1, 'source tab removed and never recreated')
    const promoted = afterPromo.global.tabs.find(t => t.label === 'Search Docs')
    assert.ok(promoted && promoted.color === '#336699')
    await until(() => wc(promoted.pageId)?.getURL().endsWith('/search?q=hello#part-2') && !wc(promoted.pageId).isLoading(), 'promoted global tab kept query + hash')

    // (b) Rejected closePage releases promotingTabs in finally!
    const p1Browser = tools.groups.get('p1').browser
    const origClose = p1Browser.closePage.bind(p1Browser)
    p1Browser.closePage = async () => { throw new Error('close exploded') }
    await assert.rejects(tools.action('p1', { type: 'promote-global', id: p1Tab.id }), /close exploded/)
    p1Browser.closePage = origClose
    // Subsequent action on p1Tab works (not stranded in promotingTabs).
    await tools.action('p1', { type: 'metadata', id: p1Tab.id, label: 'Still Editable' })

    // (c) Promotion at 32/32 page cap with a lazy unloaded neighbor!
    // Inject a lazy unloaded browser tab next to p1Tab in p1, then fill up to 32 live pages total.
    const lazyId = randomUUID()
    tools.projects.get('p1').tabs.push({ id: lazyId, kind: 'browser', title: 'Lazy', url: `${baseUrl}/lazy-neighbor`, ownerId: s1Owner })
    const fillers = []
    while ([...tools.groups.values()].reduce((s, g) => s + g.browser.pageCount, 0) < 32) {
      await tools.action('p1', { type: 'add', kind: 'browser', scope: 'global' })
      fillers.push(tools.state().global.tabs.at(-1).id)
    }
    assert.equal([...tools.groups.values()].reduce((s, g) => s + g.browser.pageCount, 0), 32)
    await tools.action('p1', { type: 'select', id: p1Tab.id })
    await tools.action('p1', { type: 'promote-global', id: p1Tab.id })
    assert.equal(tools.projects.get('p1').tabs.find(t => t.id === lazyId)?.pageId, undefined, 'lazy neighbor did NOT steal the freed 32nd slot')
    assert.ok(tools.state().global.tabs.some(t => t.label === 'Still Editable' && t.pageId !== undefined), 'promotion succeeded at 32/32 capacity')

    // Close all global tabs so we can test rejected async globalGroup.browser.ready!
    for (const tab of [...tools.state().global.tabs]) await tools.action('p1', { type: 'close', id: tab.id })
    assert.equal(tools.groups.has(GLOBAL_TOOLS_KEY), false)
    // Open a source tab and fail globalGroup.browser.ready asynchronously during promotion.
    await tools.action('p1', { type: 'add', kind: 'browser', url: `${baseUrl}/keep-on-ready-fail?x=9#hash` })
    const readyFailSrc = tools.state().projects.find(p => p.profileId === 'p1').tabs.find(t => t.url?.includes('/keep-on-ready-fail'))
    await until(() => wc(readyFailSrc.pageId)?.getURL().includes('/keep-on-ready-fail?x=9#hash'), 'readyFailSrc loaded')
    await tools.action('p1', { type: 'global-overrides', mode: 'shared' })
    // Prime private settings on global profile first so prepareProjectDevtoolsSettings triggers initializePreferences, OR patch BrowserDebug.prototype.ready directly.
    const readyDesc = Object.getOwnPropertyDescriptor(BrowserDebug.prototype, 'ready')
    const rejectedReady = Promise.reject(new Error('simulated global ready failure'))
    void rejectedReady.catch(() => {})
    Object.defineProperty(BrowserDebug.prototype, 'ready', {
      configurable: true,
      get() {
        if (this.tabId === `project:${GLOBAL_TOOLS_KEY}`) return rejectedReady
        return readyDesc.get.call(this)
      },
    })
    try {
      await assert.rejects(tools.action('p1', { type: 'promote-global', id: readyFailSrc.id }), /simulated global ready failure/)
    } finally {
      Object.defineProperty(BrowserDebug.prototype, 'ready', readyDesc)
    }
    const retained = tools.state().global.tabs.find(t => t.url?.includes('/keep-on-ready-fail?x=9#hash'))
    assert.ok(retained, 'failed async ready retains retryable global tab with captured live URL')
    assert.equal(retained.pageId, undefined, 'failed global page was cleaned up and cannot be re-adopted')
    assert.equal(tools.groups.get(GLOBAL_TOOLS_KEY)?.browser.pageCount ?? 0, 0, 'zero live global pages remain after failed ready')
    // Retrying selection opens exactly 1 global tab and 1 live global page (no duplicate orphan tab)!
    await tools.action('p1', { type: 'select', id: retained.id })
    const retried = tools.state().global.tabs.find(t => t.id === retained.id)
    assert.equal(tools.state().global.tabs.length, 1, 'retrying failed promotion does not duplicate global tab')
    assert.equal(tools.groups.get(GLOBAL_TOOLS_KEY)?.browser.pageCount, 1, 'retrying failed promotion opens exactly one live page')
    await until(() => wc(retried.pageId)?.getURL().includes('/keep-on-ready-fail?x=9#hash') && !wc(retried.pageId).isLoading(), 'retried global tab loaded')

    // A pending promote-global (while globalGroup.browser.ready is resolving) must NOT redirect another workspace's CLI
    // after switching to workspace p2 and selecting p2's private page!
    await tools.action('p1', { type: 'close', id: retained.id })
    assert.equal(tools.groups.has(GLOBAL_TOOLS_KEY), false)
    currentProject = 'p2'; currentSession = 's2'
    tools.showProject('p2')
    await tools.action('p2', { type: 'add', kind: 'browser', url: `${baseUrl}/p2-keep-focus` })
    const p2FocusTab = tools.state().projects.find(p => p.profileId === 'p2').tabs.find(t => t.url?.includes('/p2-keep-focus'))
    await until(() => wc(p2FocusTab.pageId)?.getURL().includes('/p2-keep-focus') && !wc(p2FocusTab.pageId).isLoading(), 'p2FocusTab loaded')
    currentProject = 'p1'; currentSession = 's1'
    tools.showProject('p1')
    await tools.action('p1', { type: 'add', kind: 'browser', url: `${baseUrl}/delayed-global-promo?z=1#hash` })
    const delayedPromoSrc = tools.state().projects.find(p => p.profileId === 'p1').tabs.find(t => t.url?.includes('/delayed-global-promo'))
    await until(() => wc(delayedPromoSrc.pageId)?.getURL().includes('/delayed-global-promo?z=1#hash') && !wc(delayedPromoSrc.pageId).isLoading(), 'delayedPromoSrc loaded')
    let releaseReady
    const deferredReady = new Promise(resolve => { releaseReady = resolve })
    Object.defineProperty(BrowserDebug.prototype, 'ready', {
      configurable: true,
      get() {
        if (this.tabId === `project:${GLOBAL_TOOLS_KEY}`) return deferredReady
        return readyDesc.get.call(this)
      },
    })
    let pendingPromo
    try {
      pendingPromo = tools.action('p1', { type: 'promote-global', id: delayedPromoSrc.id })
      await until(() => tools.groups.has(GLOBAL_TOOLS_KEY), 'pending promotion created global group')
      currentProject = 'p2'; currentSession = 's2'
      tools.showProject('p2')
      await tools.action('p2', { type: 'select', id: p2FocusTab.id })
      assert.equal((await httpReq(ep2, '/status')).json.activePageId, p2FocusTab.pageId, 'p2 targets its private page before promotion completes')
      releaseReady()
      await pendingPromo
    } finally {
      Object.defineProperty(BrowserDebug.prototype, 'ready', readyDesc)
    }
    assert.equal((await httpReq(ep2, '/status')).json.activePageId, p2FocusTab.pageId, 'completing pending promotion in p1 must not redirect p2 CLI')
    const retainedAfterDelayed = tools.state().global.tabs[0]
    assert.ok(retainedAfterDelayed?.pageId !== undefined)

    // Slow-close promote-global must preserve a later tab selection made while closePage is still in flight!
    currentProject = 'p1'; currentSession = 's1'
    tools.showProject('p1')
    await tools.action('p1', { type: 'add', kind: 'browser', url: `${baseUrl}/slow-close-keep` })
    const slowKeepTab = tools.state().projects.find(p => p.profileId === 'p1').tabs.find(t => t.url?.includes('/slow-close-keep'))
    await tools.action('p1', { type: 'add', kind: 'browser', url: `${baseUrl}/slow-close-src` })
    const slowPromoTab = tools.state().projects.find(p => p.profileId === 'p1').tabs.find(t => t.url?.includes('/slow-close-src'))
    await until(() => wc(slowKeepTab.pageId)?.getURL().includes('/slow-close-keep') && !wc(slowKeepTab.pageId).isLoading()
      && wc(slowPromoTab.pageId)?.getURL().includes('/slow-close-src') && !wc(slowPromoTab.pageId).isLoading(), 'slow-close tabs loaded')
    await wc(slowPromoTab.pageId).executeJavaScript(`window.onbeforeunload=()=>{const end=Date.now()+600;while(Date.now()<end){}};void 0`)
    const slowPromoPromise = tools.action('p1', { type: 'promote-global', id: slowPromoTab.id })
    await delay(150)
    assert.equal(tools.promotingTabs.has(slowPromoTab.id), true, 'slow-close promotion is still pending')
    await tools.action('p1', { type: 'select', id: slowKeepTab.id })
    assert.equal((await httpReq(ep1, '/status')).json.activePageId, slowKeepTab.pageId, 'CLI targets slowKeepTab while slow close is pending')
    await slowPromoPromise
    assert.equal(tools.state().projects.find(p => p.profileId === 'p1').activeId, slowKeepTab.id, 'panel keeps newer tab selection after slow-close promotion')
    assert.equal((await httpReq(ep1, '/status')).json.activePageId, slowKeepTab.pageId, 'CLI keeps newer tab selection after slow-close promotion')
    const slowPromoted = tools.state().global.tabs.find(t => t.url?.includes('/slow-close-src'))
    assert.ok(slowPromoted?.pageId !== undefined, 'slow-close promotion still created global tab')
    await until(() => wc(slowPromoted.pageId)?.getURL().includes('/slow-close-src') && !wc(slowPromoted.pageId).isLoading(), 'slowPromoted loaded')
    await tools.action('p1', { type: 'close', id: slowPromoted.id })
    await tools.action('p1', { type: 'close', id: slowKeepTab.id })

    // Verify replacing an active shared browser tab ID during promote-global preserves selectionRevision in both active and saved layouts!
    const revBeforeSlow = tools.state().projects.find(p => p.profileId === 'p1').selectionRevision
    await tools.action('p1', { type: 'add', kind: 'browser', url: `${baseUrl}/preserve-rev-promo` })
    const preserveRevTab = tools.state().projects.find(p => p.profileId === 'p1').tabs.find(t => t.url?.includes('/preserve-rev-promo'))
    await until(() => wc(preserveRevTab.pageId)?.getURL().includes('/preserve-rev-promo') && !wc(preserveRevTab.pageId).isLoading(), 'preserve-rev-promo loaded')
    const revAfterAdd = tools.state().projects.find(p => p.profileId === 'p1').selectionRevision
    assert.ok(revAfterAdd > revBeforeSlow)
    await tools.action('p1', { type: 'promote-global', id: preserveRevTab.id })
    assert.equal(tools.state().projects.find(p => p.profileId === 'p1').selectionRevision, revAfterAdd, 'promote-global preserves selectionRevision when replacing activeId')
    const revPromoted = tools.state().global.tabs.find(t => t.url?.includes('/preserve-rev-promo'))
    await until(() => wc(revPromoted.pageId)?.getURL().includes('/preserve-rev-promo') && !wc(revPromoted.pageId).isLoading(), 'revPromoted loaded')
    await tools.action('p1', { type: 'close', id: revPromoted.id })

    // removeProject('p2') leaves global tabs and global group intact!
    await tools.removeProject('p2')
    assert.equal(tools.state().global.tabs.length, 1)
    assert.ok(tools.groups.has(GLOBAL_TOOLS_KEY))
    currentProject = 'p1'; currentSession = 's1'
    tools.showProject('p1')

    // (c1) Popping out Git while a global browser tab is the sole remaining docked tab selects the global browser tab (not null),
    // and promoting a popped-out session browser tab while a global tab is selected calls syncWindows on p1's group!
    await tools.action('p1', { type: 'close', id: lazyId })
    const stubWindows = { opened: [], open(p, t) { this.opened.push(t.id) }, close() {}, focus() { return true }, window() { return null } }
    tools.options.windows = stubWindows
    await tools.action('p1', { type: 'add', kind: 'git' })
    const gitTabId = tools.state().projects.find(p => p.profileId === 'p1').activeId
    await tools.action('p1', { type: 'pop-out', id: gitTabId })
    assert.equal(tools.state().projects.find(p => p.profileId === 'p1').activeId, retainedAfterDelayed.id, 'popping out Git selects docked global browser tab')
    await tools.action('p1', { type: 'close', id: gitTabId })
    await tools.action('p1', { type: 'add', kind: 'browser', url: `${baseUrl}/sync-win-promote` })
    const syncPromoTab = tools.state().projects.find(p => p.profileId === 'p1').tabs.find(t => t.url?.includes('/sync-win-promote'))
    await tools.action('p1', { type: 'pop-out', id: syncPromoTab.id })
    await tools.action('p1', { type: 'select', id: retainedAfterDelayed.id })
    let p1SyncCalls = 0
    const p1Grp = tools.groups.get('p1').browser
    const origSync = p1Grp.syncWindows.bind(p1Grp)
    p1Grp.syncWindows = () => { p1SyncCalls++; return origSync() }
    await tools.action('p1', { type: 'promote', id: syncPromoTab.id })
    p1Grp.syncWindows = origSync
    assert.equal(p1SyncCalls, 1, 'promote calls syncWindows on project group even when a global tab is selected')
    await tools.action('p1', { type: 'close', id: syncPromoTab.id })

    // (d) Persistence round-trip (v4) + legacy v3 loading!
    // (c2) releaseSession overlap while beforeunload is open: releaseSession owns cleanup, no promotion or recreation!
    await tools.action('p1', { type: 'add', kind: 'browser', url: `${baseUrl}/release-race` })
    const raceTab = tools.state().projects.find(p => p.profileId === 'p1').tabs.find(t => t.url?.includes('/release-race'))
    await until(() => wc(raceTab.pageId)?.getURL().includes('/release-race') && !wc(raceTab.pageId).isLoading(), 'raceTab loaded')
    await wc(raceTab.pageId).executeJavaScript(`document.querySelector("#ok").click();window.onbeforeunload=()=>"unsaved";void 0`, true)
    let resolveLeave
    confirmLeaveGate = () => new Promise(res => { resolveLeave = res })
    const promoPromise = tools.action('p1', { type: 'promote-global', id: raceTab.id })
    await until(() => Boolean(resolveLeave), 'beforeunload gate entered')
    const releasePromise = tools.releaseSession('s1', true)
    resolveLeave(true)
    confirmLeaveGate = null
    await promoPromise
    const finishRelease = await releasePromise
    finishRelease?.()
    assert.equal(tools.state().global.tabs.some(t => t.url?.includes('/release-race')), false, 'releaseSession overlap aborted promotion cleanly')

    await tools.writing
    const savedV4 = JSON.parse(await readFile(join(userData, 'workspace-tool-tabs-v2.json'), 'utf8'))
    assert.equal(savedV4.version, 4)
    assert.ok(savedV4.global.tabs.length >= 1)
    assert.equal(savedV4.global.tabs[0].url, undefined, 'restorableUrl sanitized hash URL on disk while live reload kept it')
    // Write a clean restorable URL global tab and verify v4 reload preserves global activeId lazily!
    await tools.action('p1', { type: 'add', kind: 'browser', scope: 'global', url: `${baseUrl}/persisted-global` })
    const persistedGlobalId = tools.state().global.tabs.at(-1).id
    await until(() => wc(tools.state().global.tabs.at(-1).pageId)?.getURL().includes('/persisted-global'), 'persisted-global loaded')
    await tools.writing
    await tools.dispose()

    tools = new ProjectToolService(makeOptions(userData))
    const reloaded = tools.state()
    assert.ok(reloaded.global.tabs.some(t => t.id === persistedGlobalId && t.url?.endsWith('/persisted-global') && t.pageId === undefined), 'v4 restored global tab lazily')
    tools.showProject('p1')
    assert.equal(tools.state().projects.find(p => p.profileId === 'p1').activeId, persistedGlobalId, 'v4 preserved global activeId across restart')

    // Legacy v3 manifest loads cleanly with empty global tabs!
    const v3Dir = join(out, `v3-${Date.now()}`)
    await mkdir(v3Dir, { recursive: true })
    await writeFile(join(v3Dir, 'workspace-tool-tabs-v2.json'), JSON.stringify({
      version: 3, projects: [{ profileId: 'p1', browserProfileId: randomUUID(), overrides: 'shared', width: 420, activeId: null, visible: false, layouts: {}, tabs: [] }],
    }))
    const legacyTools = new ProjectToolService(makeOptions(v3Dir))
    assert.deepEqual(legacyTools.state().global.tabs, [])
    await legacyTools.dispose()

    console.log('[global-browser-tabs-check --service] OK')
    await tools?.dispose()
    server?.close()
    if (win && !win.isDestroyed()) win.destroy()
    app.exit(0)
  } catch (error) {
    console.error('[global-browser-tabs-check --service] FAILED:', error)
    await tools?.dispose().catch(() => {})
    server?.close()
    if (win && !win.isDestroyed()) win.destroy()
    app.exit(1)
  }
  })()
}
