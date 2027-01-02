// Real Electron pages and session transports: no renderer mock can prove resources close.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
const out = resolve('test-results/project-tools')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
if (!process.versions.electron) {
  await mkdir(out, { recursive: true })
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url)], { env, windowsHide: true, stdio: 'inherit' })
  const timer = setTimeout(() => child.kill(), 120_000)
  try { assert.equal(await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) }), 0) }
  finally { clearTimeout(timer) }
} else {
  void (async () => {
  const { app, BrowserWindow, webContents } = await import('electron')
  app.setPath('userData', join(out, `userdata-${Date.now()}`))
  await app.whenReady()
  const { ProjectToolService } = await import('../dist/src/main/project-tools.js')
  const { BrowserRecorder } = await import('../dist/src/main/browser-recorder.js')
  let tools, server, win
  try {
    server = createServer((request, response) => { response.setHeader('content-type', 'text/html'); response.end(`<title>${request.url}</title><input id="value"><button id="touch">touch</button><p>${request.url}</p>`) })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${server.address().port}`
    win = new BrowserWindow({ show: false, width: 1200, height: 800 })
    await win.loadURL('about:blank')
    const sessions = new Map([['s1', { browserProfileId: '11111111-1111-4111-8111-111111111111', workspaceProfileId: 'p1', status: 'running' }], ['s2', { browserProfileId: '22222222-2222-4222-8222-222222222222', workspaceProfileId: 'p1', status: 'running' }]])
    let currentSession = null
    let confirm = false, confirmations = 0
    const errors = []
    const options = { userData: app.getPath('userData'), owner: () => win,
      project: id => ['p1', 'p2'].includes(id) ? { name: id, path: out } : undefined,
      session: id => sessions.get(id), currentSession: () => currentSession, defaults: () => ({ shared: false, overrides: 'private' }),
      browserOptions: () => ({ confirmLeave: async () => { confirmations++; return confirm } }), changed: () => {}, error: error => errors.push(String(error)),
      // The main process asks in the page window and pastes into the session; here each request waits for the check to answer.
      deliverPrompt: (window, profileId, sessionId, text, current) => new Promise(resolve => prompts.push({ window, profileId, sessionId, text, current, resolve })),
      saveRecording: (window, name, json) => new Promise(resolve => saves.push({ window, name, json, resolve })) }
    const prompts = [], saves = []
    tools = new ProjectToolService(options)
    const state = () => tools.state().projects.find(project => project.profileId === 'p1')
    const action = value => tools.action('p1', value)
    const until = async (test, name) => { const deadline = Date.now() + 15_000; while (Date.now() < deadline) { if (await test()) return; await delay(30) } throw new Error(`Timed out: ${name}`) }
    const contents = tab => webContents.fromId(tab.pageId)
    currentSession = 's1'
    await action({ type: 'add', kind: 'new' })
    await action({ type: 'add', kind: 'sessions', replaceId: state().activeId })
    const sessionsId = state().activeId
    assert.equal(state().tabs.find(tab => tab.id === sessionsId).ownerId, undefined)
    await action({ type: 'add', kind: 'sessions' })
    assert.equal(state().activeId, sessionsId, 'a workspace has one shared Sessions tab')
    assert.deepEqual(tools.projectsWithTools(), [], 'a Sessions tab alone does not pin its workspace')
    await assert.rejects(action({ type: 'pop-out', id: sessionsId }), /cannot open in its own window/)
    currentSession = 's2'
    assert.equal(state().tabs[0].id, sessionsId)
    await action({ type: 'close', id: sessionsId })
    // Folder tabs belong to the selected dock and cannot be moved into their own windows.
    currentSession = 's1'
    await action({ type: 'add', kind: 'folder' })
    const folderId = state().activeId
    const firstSelection = tools.workspaceFolderSelection('p1', folderId)
    assert.equal(firstSelection.owner, sessions.get('s1').browserProfileId)
    await action({ type: 'add', kind: 'new' })
    await action({ type: 'add', kind: 'folder', replaceId: state().activeId })
    assert.equal(state().activeId, folderId, 'the owner has one Workspace Folder tab')
    assert.notEqual(tools.workspaceFolderSelection('p1', folderId).selectionRevision, firstSelection.selectionRevision)
    await assert.rejects(action({ type: 'pop-out', id: folderId }), /cannot open in its own window/)
    currentSession = 's2'
    assert.throws(() => tools.workspaceFolderSelection('p1', folderId), /no longer selected/)
    currentSession = 's1'
    await action({ type: 'close', id: folderId })
    assert.throws(() => tools.workspaceFolderSelection('p1', folderId), /no longer selected/)
    currentSession = null
    await action({ type: 'add', kind: 'folder' })
    const sharedFolderId = state().activeId
    tools.showProject('p1')
    const workspaceSelection = state().selectionRevision
    currentSession = 's1'
    await action({ type: 'select', id: sharedFolderId })
    const beforeSwitch = tools.workspaceFolderSelection('p1', sharedFolderId)
    currentSession = 's2'
    tools.refreshConnections()
    await action({ type: 'select', id: sharedFolderId })
    const otherSelection = state().selectionRevision
    assert.ok(otherSelection > beforeSwitch.selectionRevision)
    currentSession = 's1'
    const afterSwitch = tools.workspaceFolderSelection('p1', sharedFolderId)
    assert.equal(afterSwitch.owner, sessions.get('s1').browserProfileId, 'a folder request reconciles its selected shared pane before App refreshes tools state')
    assert.equal(afterSwitch.selectionRevision, beforeSwitch.selectionRevision, 'a tool selection in s2 leaves Chat selected in s1')
    assert.notEqual(afterSwitch.openRevision, beforeSwitch.openRevision, 'the round trip still invalidates pending file opens')
    assert.equal(Object.hasOwn(state(), 'revisions'), false, 'other owners’ stamps stay in main')

    await tools.action('p1', { type: 'add', kind: 'folder' }, { sessionId: 's2', ownerId: sessions.get('s2').browserProfileId })
    assert.equal(state().selectionRevision, beforeSwitch.selectionRevision)
    currentSession = 's2'
    tools.refreshConnections()
    const backgroundSelection = state().selectionRevision
    assert.ok(backgroundSelection > otherSelection, 'the background tool takes over from s2’s Chat')
    const finishUnload = await tools.releaseSession('s2', true)
    currentSession = 's1'
    finishUnload()
    assert.equal(state().selectionRevision, beforeSwitch.selectionRevision)
    currentSession = 's2'
    tools.refreshConnections()
    assert.equal(state().selectionRevision, backgroundSelection, 'unloading preserves the selection')
    const finishClose = await tools.releaseSession('s2', false)
    currentSession = null
    finishClose()
    assert.equal(state().selectionRevision, workspaceSelection)
    currentSession = 's2'
    tools.refreshConnections()
    assert.equal(state().selectionRevision, 0, 'closing forgets the old selection')
    currentSession = 's1'
    tools.refreshConnections()
    tools.showProject(null)
    const outerLocation = { root: join(out, 'worktree'), path: 'trees/inner/src/app.ts' }
    tools.openFile('p1', outerLocation, { dock: true, originFolderId: sharedFolderId })
    const savedFileId = state().activeId
    const savedFile = () => state().tabs.find(tab => tab.id === savedFileId)
    assert.equal(savedFile().originFolderId, sharedFolderId)
    await action({ type: 'add', kind: 'folder' })
    const ownedFolderId = state().activeId
    assert.notEqual(ownedFolderId, sharedFolderId)
    tools.openFile('p1', outerLocation, { dock: true, originFolderId: ownedFolderId })
    assert.equal(state().activeId, savedFileId)
    assert.equal(savedFile().originFolderId, ownedFolderId, 'the newest folder opener is the return target on the same File tab')
    await action({ type: 'close', id: ownedFolderId })
    currentSession = null
    await action({ type: 'close', id: sharedFolderId })
    const innerLocation = { root: join(out, 'worktree', 'trees', 'inner'), path: 'src/app.ts' }
    tools.openFile('p1', innerLocation, {
      equivalent: [{ root: out, path: 'worktree/trees/inner/src/app.ts' }, outerLocation],
    })
    assert.equal(state().activeId, savedFileId, 'a nested worktree file reuses a tab keyed under a containing worktree')
    assert.deepEqual(savedFile().file, innerLocation, 'reuse uses the latest opener’s viewer root and relative path')
    assert.equal(savedFile().originFolderId, undefined, 'a non-folder open clears the previous return target')
    assert.equal(state().tabs.filter(tab => tab.kind === 'file').length, 1)
    await action({ type: 'close', id: savedFileId })
    // Change ownership modes in the same Chromium session without importing private settings or losing cookies.
    const p2 = () => tools.state().projects.find(project => project.profileId === 'p2')
    await tools.action('p2', { type: 'overrides', mode: 'shared' })
    await tools.action('p2', { type: 'add', kind: 'browser' })
    await tools.action('p2', { type: 'close', id: p2().tabs[0].id })
    await tools.action('p2', { type: 'overrides', mode: 'private' })
    await tools.action('p2', { type: 'add', kind: 'browser', url: `${url}/private-settings` })
    const privateTab = p2().tabs[0], profileId = p2().browserProfileId
    await until(() => contents(privateTab)?.getURL().endsWith('/private-settings') && !contents(privateTab).isLoading(), 'private page loaded')
    const privateBrowser = tools.resource(privateTab.resource).browser
    privateBrowser.action('view:devtools')
    const privateFrontend = privateBrowser.pages.get(privateTab.pageId).tools.webContents
    await until(async () => !privateFrontend.isLoading() && await privateFrontend.executeJavaScript(`(async()=>{const C=await import('devtools://devtools/bundled/core/common/common.js');return C.Settings.Settings.hasInstance()})()`), 'private frontend ready')
    await privateFrontend.executeJavaScript(`(async()=>{const C=await import('devtools://devtools/bundled/core/common/common.js');const s=C.Settings.Settings.instance();s.createSetting('private-transition-key','default').set('private');s.moduleSetting('persistence-network-overrides-enabled').set(true)})()`)
    await contents(privateTab).session.cookies.set({ url, name: 'mode-switch', value: 'kept' })
    assert.ok(JSON.parse(await readFile(join(options.userData, 'browser-devtools.json'), 'utf8')).private.includes(profileId))
    await tools.action('p2', { type: 'close', id: privateTab.id })
    await tools.action('p2', { type: 'overrides', mode: 'shared' })
    await tools.action('p2', { type: 'add', kind: 'browser', url: `${url}/shared-settings` })
    const sharedTab = p2().tabs[0], sharedBrowser = tools.resource(sharedTab.resource).browser
    const sharedFrontend = sharedBrowser.pages.get(sharedTab.pageId).tools.webContents
    const preferences = await sharedFrontend.executeJavaScript(`(async()=>{const H=await import('devtools://devtools/bundled/core/host/host.js');const C=await import('devtools://devtools/bundled/core/common/common.js');return {raw:await new Promise(r=>H.InspectorFrontendHost.InspectorFrontendHostInstance.getPreferences(r)),enabled:C.Settings.Settings.instance().moduleSetting('persistence-network-overrides-enabled').get()}})()`)
    assert.equal(preferences.raw['private-transition-key'], undefined)
    assert.equal(preferences.enabled, false)
    assert.equal((await contents(sharedTab).session.cookies.get({ url, name: 'mode-switch' }))[0].value, 'kept')
    assert.equal(JSON.parse(await readFile(join(options.userData, 'browser-devtools.json'), 'utf8')).private.includes(profileId), false)
    // A failed settings write keeps private preferences excluded without poisoning unrelated tools.
    await tools.action('p2', { type: 'close', id: sharedTab.id })
    await tools.action('p2', { type: 'overrides', mode: 'private' })
    await tools.action('p2', { type: 'add', kind: 'browser' })
    await tools.action('p2', { type: 'close', id: p2().tabs[0].id })
    await tools.action('p2', { type: 'overrides', mode: 'shared' })
    const { BrowserDebug } = await import('../dist/src/main/browser-debug.js')
    const initializePreferences = BrowserDebug.prototype.initializePreferences
    BrowserDebug.prototype.initializePreferences = function(values, complete) {
      return initializePreferences.call(this, values, () => { throw new Error('fixture settings write failed') })
    }
    try { await assert.rejects(tools.action('p2', { type: 'add', kind: 'browser' }), /fixture settings write failed/) }
    finally { BrowserDebug.prototype.initializePreferences = initializePreferences }
    const failedTab = p2().tabs[0]
    assert.match(failedTab.error, /Close this project's Browser tabs/)
    assert.ok(JSON.parse(await readFile(join(options.userData, 'browser-devtools.json'), 'utf8')).private.includes(profileId))
    await assert.rejects(tools.resource(failedTab.resource).browser.navigate(url), /fixture settings write failed/)
    await tools.action('p2', { type: 'add', kind: 'git' })
    assert.equal(p2().tabs.find(tab => tab.id === p2().activeId).kind, 'git')
    await tools.action('p2', { type: 'visible', visible: false })
    assert.equal(p2().visible, false)
    await tools.action('p2', { type: 'select', id: failedTab.id })
    await tools.action('p2', { type: 'close', id: failedTab.id })
    await tools.action('p2', { type: 'add', kind: 'browser' })
    assert.equal(JSON.parse(await readFile(join(options.userData, 'browser-devtools.json'), 'utf8')).private.includes(profileId), false)
    await tools.removeProject('p2')
    tools.showProject('p1')
    assert.equal(state().tabs.length, 0)
    assert.equal(state().visible, false)
    await action({ type: 'add', kind: 'browser' })
    const blank = state().tabs[0]
    await action({ type: 'close', id: blank.id })
    assert.equal(state().tabs.length, 0, 'a new blank Browser tab closes without starting a document')
    assert.equal(contents(blank), undefined)
    await action({ type: 'add', kind: 'browser', url: `${url}/a?query=kept` })
    const a = { ...state().tabs[0] }
    await until(() => contents(a)?.getURL().includes('/a?query=kept') && !contents(a).isLoading(), 'A loaded')
    await contents(a).executeJavaScript('document.querySelector("#value").value="retained form"')
    await action({ type: 'add', kind: 'browser', url: `${url}/b` })
    const b = { ...state().tabs.find(tab => tab.id !== a.id) }
    await until(() => contents(b)?.getURL().endsWith('/b') && !contents(b).isLoading(), 'B loaded')
    await action({ type: 'add', kind: 'git' }); await action({ type: 'add', kind: 'git' })
    assert.equal(state().tabs.filter(tab => tab.kind === 'git').length, 1)
    await action({ type: 'select', id: a.id })
    await action({ type: 'visible', visible: false }); await action({ type: 'visible', visible: true })
    assert.equal(state().activeId, a.id)
    assert.equal(await contents(a).executeJavaScript('document.querySelector("#value").value'), 'retained form')
    const connect = async path => {
      const endpoint = JSON.parse(await readFile(path, 'utf8'))
      return async (route, method = route.startsWith('/read/select') ? 'POST' : 'GET', payload) => {
        const response = await fetch(`http://127.0.0.1:${endpoint.port}${route}`, {
          headers: { authorization: `Bearer ${endpoint.token}`, ...(payload ? { 'content-type': 'application/json' } : {}) },
          method, ...(payload ? { body: JSON.stringify(payload) } : {}),
        })
        return { status: response.status, body: await response.json() }
      }
    }
    const bridge = async id => {
      const path = join(out, `${id}-control.json`)
      await tools.startBridge(id, 'p1', path)
      return connect(path)
    }
    const s1 = await bridge('s1'); let s2 = await bridge('s2')
    assert.equal((await s1('/status')).status, 409)
    currentSession = 's1'; tools.refreshConnections()
    assert.equal((await s1('/status')).body.activePageId, a.pageId)
    assert.equal((await s1(`/read/window?arg=${a.pageId}&arg=pop-out`, 'POST')).status, 409, 'the shared page cannot be moved')
    assert.equal((await s2('/status')).status, 409)
    const waiting = { description: 'Wait on the selected page', expected: 'An element appears',
      steps: [{ action: 'waitFor', selector: '#pending', condition: 'visible' }, { action: 'assert', selector: '#touch', condition: 'visible' }] }
    const badges = () => state().tabs.filter(tab => tab.browserTest).map(tab => [tab.id, tab.browserTest.sessionId])
    tools.bounds(a.resource, { x: 0, y: 0, width: 800, height: 600 })
    const onA = s1('/test', 'POST', waiting)
    await until(() => tools.resource(a.resource).browser.snapshot.testing.currentAction?.action === 'waitFor', 'test waiting on shared A')
    assert.deepEqual(badges(), [[a.id, 's1']])
    await action({ type: 'select', id: b.id })
    assert.deepEqual(badges(), [], 'selecting B stops A and cannot move the indicator to B')
    const stoppedA = await onA
    assert.equal(stoppedA.body.status, 'cancelled', JSON.stringify(stoppedA.body))
    assert.equal((await s1('/status')).body.activePageId, b.pageId)
    tools.bounds(b.resource, { x: 0, y: 0, width: 800, height: 600 })
    const onB = s1('/test', 'POST', waiting)
    await until(() => tools.resource(b.resource).browser.snapshot.testing.currentAction?.action === 'waitFor', 'test waiting on shared B')
    assert.deepEqual(badges(), [[b.id, 's1']])
    currentSession = 's2'; tools.refreshConnections()
    assert.deepEqual(badges(), [], 'a shared page loses its original caller')
    currentSession = 's1'; tools.refreshConnections()
    assert.deepEqual(badges(), [], 'switching back cannot resurrect that run')
    const stoppedB = await onB
    assert.equal(stoppedB.body.status, 'cancelled', JSON.stringify(stoppedB.body))
    // Non-browser panel selections must not recurse through reader cursor validation.
    for (const kind of ['git', 'new']) {
      await action({ type: 'add', kind })
      const selected = state().activeId
      const status = await s1('/status')
      assert.equal(status.status, 200)
      assert.equal(status.body.activePageId, b.pageId)
      assert.equal((await s1('/read/tabs')).status, 200)
      assert.equal(state().activeId, selected)
      await action({ type: 'close', id: selected })
    }
    await action({ type: 'select', id: b.id })
    await action({ type: 'visible', visible: false })
    assert.equal((await s1('/status')).status, 200)
    assert.equal(state().visible, false)
    await action({ type: 'visible', visible: true })
    currentSession = 's2'; tools.refreshConnections()
    assert.equal((await s1('/status')).status, 409)
    assert.equal((await s2('/status')).body.activePageId, b.pageId)
    assert.equal((await s2(`/read/select?arg=${a.pageId}`)).status, 200)
    assert.equal(state().activeId, a.id, 'B starts with the workspace selection')
    tools.refreshConnections()
    assert.equal((await s2('/status')).body.activePageId, a.pageId)
    // A workspace-tab recording is the session in front's. When another session comes to front the recording has no page
    // left, so it ends and waits for its owner's review instead of holding the project's browser.
    const workspaceBrowser = tools.resource(a.resource).browser
    await tools.startRecording(a.resource, { includeText: false, labels: true })
    currentSession = 's1'; tools.refreshConnections()
    await until(() => !workspaceBrowser.activeRecording, 'a recording with no page left ends')
    assert.equal(tools.recordingState(a.resource).busy, false, 'the session in front can record again')
    currentSession = 's2'; tools.refreshConnections()
    await until(() => tools.recordingState(a.resource).review, 'the ended recording kept for review')
    const ended = tools.recordingState(a.resource).review
    assert.equal(ended?.status, 'stopped', 'the owner gets the ended recording back for review')
    tools.closeRecordingReview(a.resource, ended.id, true)
    // The round trip through s1 restored s2's own selection; go back to A for the checks below.
    await s2(`/read/select?arg=${a.pageId}`)
    assert.equal((await s2('/status')).body.activePageId, a.pageId)
    // Revocation is checked at async command boundaries, even before a renderer/state event arrives.
    const group = tools.resource(b.resource).browser, serve = group.serveControl
    let cursor
    group.serveControl = function(request, response, options) { cursor = options.cursor; return serve.call(this, request, response, options) }
    await s2('/status'); group.serveControl = serve
    currentSession = 's1'
    assert.throws(() => cursor.validate(), /Current session/)
    currentSession = 's2'; tools.refreshConnections()
    // Restart publishes a new endpoint and reconnects the current session automatically.
    await tools.stopBridge('s2')
    const resumed = await bridge('s2')
    assert.equal((await resumed('/status')).body.activePageId, b.pageId)
    sessions.get('s2').status = 'completed'
    assert.equal((await resumed('/status')).status, 409)
    sessions.get('s2').status = 'running'
    assert.equal((await resumed('/status')).body.activePageId, b.pageId)
    sessions.get('s2').workspaceProfileId = 'p2'
    assert.equal((await resumed('/status')).status, 409)
    sessions.get('s2').workspaceProfileId = 'p1'
    assert.equal((await resumed('/status')).body.activePageId, b.pageId)
    s2 = resumed
    await s2(`/read/select?arg=${a.pageId}`)
    await contents(a).session.cookies.set({ url, name: 'project', value: 'survives-session' })
    await tools.stopBridge('s1'); sessions.delete('s1')
    assert.equal((await contents(a).session.cookies.get({ url, name: 'project' }))[0].value, 'survives-session')
    // Script-created pages retain their opener and become first-class panel tabs.
    await contents(a).executeJavaScript(`void window.open(${JSON.stringify(url + '/child')})`, true)
    await until(() => state().tabs.filter(tab => tab.kind === 'browser').length === 3, 'popup appears in panel')
    const child = { ...state().tabs.find(tab => tab.kind === 'browser' && ![a.id, b.id].includes(tab.id)) }
    await until(() => contents(child)?.getURL().endsWith('/child') && !contents(child).isLoading(), 'popup loaded')
    assert.equal(await contents(child).executeJavaScript('Boolean(window.opener)'), true)
    await action({ type: 'close', id: a.id })
    assert.equal(state().activeId, b.id)
    assert.equal(contents(a), undefined)
    assert.ok(contents(child))
    assert.equal((await s2('/status')).status, 409)
    assert.equal((await s2('/read/tabs')).status, 200)
    assert.throws(() => tools.resource(a.resource), /closed/)
    tools.bounds(a.resource, null)
    await action({ type: 'close', id: child.id })
    // A beforeunload cancellation must retain the tab until destruction is acknowledged.
    await contents(b).executeJavaScript('document.querySelector("#touch").click();window.onbeforeunload=()=>"unsaved";void 0', true)
    await action({ type: 'close', id: b.id })
    assert.ok(confirmations > 0, 'beforeunload asked')
    assert.ok(contents(b), 'cancel keeps native page')
    assert.equal(state().activeId, b.id)
    confirm = true
    await action({ type: 'close', id: b.id })
    assert.equal(contents(b), undefined)
    await until(() => (state().tabs.filter(tab => tab.kind === 'browser').length === 0), 'last browser removed')
    assert.equal((await s2('/status')).status, 409)
    await action({ type: 'close', id: state().tabs[0].id })
    assert.equal(state().visible, false)
    await action({ type: 'add', kind: 'browser', url: `${url}/reopened` })
    const reopened = state().tabs[0]
    assert.equal(tools.state().connections.find(entry => entry.sessionId === 's2').pageId, reopened.pageId)
    assert.notEqual(reopened.id, b.id)
    assert.equal((await s2('/status')).body.activePageId, reopened.pageId)
    // Re-add the removed workspace with its original ID.
    // Switching projects hides native pages and keeps cookies isolated in separate-profile mode.
    await tools.action('p2', { type: 'add', kind: 'browser', url: `${url}/other-project` })
    const other = tools.state().projects.find(project => project.profileId === 'p2').tabs[0]
    await until(() => contents(other)?.getURL().endsWith('/other-project') && !contents(other).isLoading(), 'other project loaded')
    assert.equal((await contents(other).session.cookies.get({ url, name: 'project' })).length, 0)
    assert.equal((await contents(reopened).session.cookies.get({ url, name: 'project' }))[0].value, 'survives-session')
    tools.showProject('p2'); tools.showProject('p1')
    // Pop-out/return reuse the same native page and its form state.
    await action({ type: 'select', id: reopened.id })
    await until(() => contents(reopened)?.getURL().endsWith('/reopened') && !contents(reopened).isLoading(), 'reopened loaded')
    const placement = mode => `/read/window?arg=${reopened.pageId}&arg=${mode}`
    assert.equal((await s2(placement('pop-out'))).status, 405, 'GET cannot move the window')
    assert.equal((await s2(placement('close'), 'POST')).status, 400)
    assert.equal((await s2(`/read/window?arg=${other.pageId}&arg=pop-out`, 'POST')).status, 409)
    const browser = tools.resource(reopened.resource).browser
    const sameContents = contents(reopened)
    win.showInactive()
    const outReply = await s2(placement('pop-out'), 'POST')
    assert.deepEqual(outReply.body, { pageId: reopened.pageId, window: true, ready: true, changed: true })
    assert.equal((await s2('/status')).body.activePageId, reopened.pageId)
    assert.deepEqual((await s2(placement('pop-out'), 'POST')).body, { ...outReply.body, changed: false })
    const windowBadge = () => browser.pages.get(reopened.pageId).chrome.toolbar.view.webContents.executeJavaScript(
      `document.querySelector('#test-activity:not([hidden])')?.getAttribute('aria-label') ?? null`)
    const viewport = () => browser.pages.get(reopened.pageId).view.getBounds()
    const beforeTest = viewport()
    const inFlight = s2('/test', 'POST', {
      description: 'Wait in the detached browser', expected: 'The viewer signals readiness',
      steps: [{ action: 'waitFor', condition: 'attribute', selector: '#touch', attribute: 'data-viewer-ready', expected: 'yes', timeoutMs: 15000 },
        { action: 'assert', condition: 'visible', selector: '#touch' }],
    })
    await until(() => browser.snapshot.testing.running, 'test running in the detached browser')
    await until(async () => await windowBadge() === 'Agent test running', 'unnamed session in detached window')
    assert.deepEqual(badges(), [[reopened.id, 's2']])
    sessions.get('s2').title = 'Viewer test'
    tools.refreshConnections()
    await until(async () => await windowBadge() === 'Agent test running · Viewer test', 'verified owner rename')
    assert.deepEqual(viewport(), beforeTest)
    assert.ok(!JSON.stringify((await s2('/status')).body).includes('Viewer test'), 'session title stays out of CLI metadata')
    assert.equal((await s2(placement('return'), 'POST')).status, 409, 'an active test blocks the window move')
    await sameContents.executeJavaScript('document.querySelector("#touch").dataset.viewerReady = "yes"')
    assert.equal((await inFlight).body.status, 'passed')
    await until(async () => await windowBadge() === null, 'completed test clears the detached toolbar')
    assert.deepEqual(badges(), [])
    await tools.startRecording(reopened.resource, { includeText: false, labels: false })
    assert.equal((await s2(placement('return'), 'POST')).status, 409, 'a recording blocks the window move')
    const stopped = await tools.stopRecording(reopened.resource)
    tools.closeRecordingReview(reopened.resource, stopped.id, true)
    const returnReply = await s2(placement('return'), 'POST')
    assert.deepEqual(returnReply.body, { pageId: reopened.pageId, window: false, ready: false, changed: true })
    assert.deepEqual((await s2(placement('return'), 'POST')).body, { ...returnReply.body, changed: false })
    // A document owns its private page while the launcher has no foreground session.
    options.multipleDocuments = () => true
    currentSession = null
    tools.showProject('p1')
    options.documentWindow = () => null
    assert.equal((await s2(placement('pop-out'), 'POST')).status, 409, 'closed document has no panel')
    options.documentWindow = (profileId, owner) => profileId === 'p1' && owner === reopened.ownerId ? win : null
    assert.deepEqual((await s2(placement('pop-out'), 'POST')).body, outReply.body)
    assert.deepEqual((await s2(placement('pop-out'), 'POST')).body, { ...outReply.body, changed: false })
    sessions.set('sibling', { browserProfileId: '33333333-3333-4333-8333-333333333334', workspaceProfileId: 'p1', status: 'running' })
    const sibling = await bridge('sibling')
    assert.equal((await sibling(placement('return'), 'POST')).status, 409, 'another session cannot return the page')
    const documentRun = s2('/test', 'POST', waiting)
    await until(() => browser.snapshot.testing.currentAction?.action === 'waitFor', 'waiting in the detached document')
    await until(async () => await windowBadge() === 'Agent test running · Viewer test', 'test in a detached document')
    const documentState = id => tools.panelState({ profileId: 'p1', ownerId: sessions.get(id).browserProfileId, sessionId: id })
    assert.equal(documentState('s2').projects[0].tabs.find(tab => tab.id === reopened.id).browserTest.sessionId, 's2')
    assert.ok(!documentState('sibling').projects[0].tabs.some(tab => tab.browserTest))
    browser.action('testing:off')
    assert.equal((await documentRun).body.stop.reason, 'user-stopped')
    await until(async () => await windowBadge() === null, 'Stop clears the document toolbar')
    const beforeExit = s2('/test', 'POST', waiting)
    await until(() => browser.snapshot.testing.currentAction?.action === 'waitFor', 'test started before session exit')
    await until(async () => Boolean(await windowBadge()), 'badge before session exit')
    sessions.get('s2').status = 'completed'; tools.refreshConnections()
    assert.deepEqual(badges(), [], 'the session ended while its page stayed open')
    await until(async () => await windowBadge() === null, 'session exit clears the detached toolbar')
    assert.equal((await beforeExit).body.status, 'cancelled')
    sessions.get('s2').status = 'running'; tools.refreshConnections()
    // Two sessions' private pages must each appear in their own /status.pages regardless of which owner is active.
    const siblingActor = { ownerId: sessions.get('sibling').browserProfileId, sessionId: 'sibling', document: true }
    options.documentWindow = (profileId, owner) => profileId === 'p1' && [reopened.ownerId, siblingActor.ownerId].includes(owner) ? win : null
    await tools.action('p1', { type: 'add', kind: 'browser', url: `${url}/sibling-private` }, siblingActor)
    const siblingTab = documentState('sibling').projects[0].tabs.find(tab => tab.kind === 'browser')
    await until(() => contents(siblingTab)?.getURL().endsWith('/sibling-private') && !contents(siblingTab).isLoading(), 'sibling page loaded')
    tools.refreshConnections()
    const s2MultiStatus = await s2('/status')
    const sibMultiStatus = await sibling('/status')
    assert.equal(s2MultiStatus.status, 200)
    assert.equal(sibMultiStatus.status, 200)
    assert.ok(s2MultiStatus.body.pages.some(entry => entry.id === reopened.pageId), `s2 missing own page in multi-doc status: ${JSON.stringify(s2MultiStatus.body.pages)}`)
    assert.ok(sibMultiStatus.body.pages.some(entry => entry.id === siblingTab.pageId), `sibling missing own page in multi-doc status: ${JSON.stringify(sibMultiStatus.body.pages)}`)
    // Adding a workspace browser in the launcher must not clear either session's /status.pages.
    await tools.action('p1', { type: 'add', kind: 'browser', url: `${url}/launcher-shared` })
    const sharedDocTab = state().tabs.find(tab => tab.kind === 'browser' && !tab.ownerId)
    await until(() => contents(sharedDocTab)?.getURL().endsWith('/launcher-shared') && !contents(sharedDocTab).isLoading(), 'launcher shared page loaded')
    tools.refreshConnections()
    assert.ok((await s2('/status')).body.pages.some(entry => entry.id === reopened.pageId), 's2 keeps own page in /status after launcher browser opens')
    assert.ok((await sibling('/status')).body.pages.some(entry => entry.id === siblingTab.pageId), 'sibling keeps own page in /status after launcher browser opens')
    await tools.action('p1', { type: 'close', id: sharedDocTab.id })
    // Single-document mode: background session still sees its own page in /status.pages while s2 is in front,
    // and navigating its popped-out page from the toolbar loads cleanly without a false "Unknown browser page" error.
    delete options.documentWindow
    delete options.multipleDocuments
    currentSession = 's2'; tools.refreshConnections()
    const sibSingleStatus = await sibling('/status')
    assert.equal(sibSingleStatus.status, 200)
    assert.ok(sibSingleStatus.body.pages.some(entry => entry.id === siblingTab.pageId), `background sibling missing own page in single-doc status: ${JSON.stringify(sibSingleStatus.body.pages)}`)
    browser.popOutPage(siblingTab.pageId)
    const sibPage = browser.pages.get(siblingTab.pageId)
    const sibToolbar = sibPage.chrome.toolbar.view.webContents
    await until(() => !sibToolbar.isLoading(), 'sibling popout toolbar ready')
    const bgTarget = `${url}/popout-bg-nav`
    await sibToolbar.executeJavaScript(`document.getElementById("address").value=${JSON.stringify(bgTarget)};document.getElementById("address").form.requestSubmit()`)
    await until(() => contents(siblingTab)?.getURL() === bgTarget && !contents(siblingTab).isLoading(), 'sibling popout loaded while s2 in front')
    await delay(100)
    assert.equal(sibPage.error, null, 'background pop-out navigation must not set false error')
    assert.equal(sibPage.loadFailure, null, 'background pop-out navigation must not set loadFailure')
    assert.equal((await sibling('/status')).body.error, null, 'background pop-out status must report no error')
    options.multipleDocuments = () => true
    options.documentWindow = (profileId, owner) => profileId === 'p1' && [reopened.ownerId, siblingActor.ownerId].includes(owner) ? win : null
    currentSession = null; tools.refreshConnections()
    await tools.action('p1', { type: 'close', id: siblingTab.id }, siblingActor)
    await tools.stopBridge('sibling')
    sessions.delete('sibling')
    assert.deepEqual((await s2(placement('return'), 'POST')).body, returnReply.body)
    delete options.documentWindow
    delete options.multipleDocuments
    currentSession = 's2'
    tools.showProject('p1')
    await action({ type: 'select', id: reopened.id })
    assert.equal(contents(reopened), sameContents)
    tools.bounds(reopened.resource, { x: 0, y: 0, width: 900, height: 650 })
    const afterReturn = await s2('/test', 'POST', {
      description: 'Test the same browser after return', expected: 'The worklist control is visible',
      steps: [{ action: 'assert', condition: 'visible', selector: '#touch' }],
    })
    assert.equal(afterReturn.body.status, 'passed', JSON.stringify(afterReturn.body))
    // A cancelled session close keeps its browser available to its background owner.
    await contents(reopened).executeJavaScript('document.querySelector("#value").value="popout draft"')
    await browser.action('view:console')
    assert.equal(browser.view.getVisible(), false)
    const popped = await action({ type: 'pop-out', id: reopened.id })
    assert.equal(popped.projects.find(project => project.profileId === 'p1').tabs.find(tab => tab.id === reopened.id).detached, true, 'pop-out reply reflects native window ownership')
    await until(() => state().tabs.find(tab => tab.id === reopened.id)?.detached, 'popped out')
    assert.equal(browser.view.getVisible(), true, 'a popped-out page is visible even when Console was selected')
    // Record and Stop in a page's own window act for the page's owner, as its panel does; one stop hands one log to review.
    const control = browser.recordControl
    const toolbarOf = pageId => browser.pages.get(pageId)?.chrome?.toolbar.view.webContents
    const shows = async (pageId, id) => {
      const toolbar = toolbarOf(pageId)
      if (!toolbar || toolbar.isLoading()) return false
      return !await toolbar.executeJavaScript(`document.getElementById(${JSON.stringify(id)}).hidden`)
    }
    assert.equal(control.state(reopened.pageId), 'idle')
    await until(() => shows(reopened.pageId, 'record-form'), 'the page window offers Record')
    await control.start(reopened.pageId)
    assert.equal(control.state(reopened.pageId), 'recording')
    assert.ok(tools.recordingState(reopened.resource).active, "the panel shows the page window's recording")
    await until(() => shows(reopened.pageId, 'stop-form'), 'the page window offers Stop')
    await assert.rejects(browser.stopRecording('another-owner'), /No recording is running/, 'another owner cannot stop the run')
    // A workspace page's window acts for the session in front, and follows it when that changes with no recording change.
    // Once a session-switch sweep removes the shared page from the run, returning to the owner shows it is outside the
    // recording instead of REC while keeping Stop available for the owner's active run.
    await action({ type: 'add', kind: 'browser', url: `${url}/workspace-window` })
    const windowedWorkspace = state().tabs.find(tab => tab.id === state().activeId)
    await until(() => contents(windowedWorkspace)?.getURL().endsWith('/workspace-window') && !contents(windowedWorkspace).isLoading(), 'workspace window loaded')
    await action({ type: 'promote', id: windowedWorkspace.id })
    await action({ type: 'pop-out', id: windowedWorkspace.id })
    assert.equal(control.state(windowedWorkspace.pageId), 'recording', 'a workspace window acts for the session in front')
    await until(() => shows(windowedWorkspace.pageId, 'stop-form'), 'the workspace window offers Stop')
    const toolbarInfo = async pageId => toolbarOf(pageId).executeJavaScript(`(() => {
      const stopForm = document.getElementById('stop-form')
      const rec = document.getElementById('rec')
      const recDot = document.getElementById('rec-dot')
      const stop = document.getElementById('stop')
      return {
        stopFormHidden: stopForm.hidden,
        notHereClass: stopForm.classList.contains('browser-recording-not-here'),
        pausedClass: stopForm.classList.contains('browser-recording-paused'),
        recText: rec.textContent,
        recDotHidden: recDot.hidden,
        stopDisabled: stop.disabled,
      }
    })()`)
    await until(async () => (await toolbarInfo(windowedWorkspace.pageId)).recText === 'REC', 'enrolled workspace window shows REC')
    currentSession = 's1'; tools.refreshConnections()
    assert.equal(control.state(windowedWorkspace.pageId), 'busy', "another session's run makes the window's Record unavailable")
    await until(async () => await shows(windowedWorkspace.pageId, 'record-form') && !await shows(windowedWorkspace.pageId, 'stop-form'), 'the window follows the session in front')
    assert.equal(await toolbarOf(windowedWorkspace.pageId).executeJavaScript('document.getElementById("record").disabled'), true)
    currentSession = 's2'; tools.refreshConnections()
    assert.equal(control.state(reopened.pageId), 'recording', 'the session-owned tab stays in the recording')
    assert.equal(control.state(windowedWorkspace.pageId), 'not-recording-here', 'the swept shared window is outside the recording')
    await until(async () => {
      const info = await toolbarInfo(windowedWorkspace.pageId)
      return !info.stopFormHidden && info.notHereClass && !info.pausedClass && info.recText === 'Not recording here' && info.recDotHidden && !info.stopDisabled
    }, 'the swept shared window shows Not recording here with Stop enabled')
    // While actively recording, trusted clicks on the enrolled tab are captured, while clicks on the swept shared window
    // reach the page DOM without re-enrolling or entering the recording after the leave gap.
    const nativeClick = async (target, selector) => {
      const before = await target.executeJavaScript('window.__sweepClicks ?? 0')
      const [x, y] = await target.executeJavaScript(`(() => {
        if (!window.__sweepClickWired) {
          window.__sweepClickWired = true
          window.__sweepClicks = 0
          document.querySelector(${JSON.stringify(selector)}).addEventListener('click', () => { window.__sweepClicks++ })
        }
        const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect()
        return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)]
      })()`)
      const zoom = target.getZoomFactor()
      const point = { x: Math.round(x * zoom), y: Math.round(y * zoom) }
      target.focus()
      target.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 }); await delay(30)
      target.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 }); await delay(60)
      await until(async () => (await target.executeJavaScript('window.__sweepClicks ?? 0')) > before, `click reached ${selector}`)
    }
    await nativeClick(contents(reopened), '#touch')
    await until(() => browser.activeRecording.log.export(Date.now(), { labels: true }).actions.some(entry => entry.type === 'click' && entry.pageId === reopened.pageId), 'enrolled tab click is recorded')
    await nativeClick(contents(windowedWorkspace), '#touch')
    await delay(200)
    assert.equal(control.state(windowedWorkspace.pageId), 'not-recording-here', 'focusing or clicking the swept window does not re-enroll it')
    const sweptActions = browser.activeRecording.log.export(Date.now(), { labels: true }).actions
    const leaveIndex = sweptActions.findIndex(entry => entry.type === 'gap' && entry.pageId === windowedWorkspace.pageId && /left the recording/.test(entry.reason))
    assert.ok(leaveIndex >= 0, 'the session-switch sweep logged a leave gap for the shared page')
    assert.equal(sweptActions.slice(leaveIndex + 1).some(entry => entry.type === 'click' && entry.pageId === windowedWorkspace.pageId), false, 'clicks on the swept shared window are not recorded')
    // Pausing keeps the swept window in not-recording-here while the enrolled window shows Paused.
    await tools.pauseRecording(reopened.resource, true)
    assert.equal(control.state(reopened.pageId), 'paused')
    assert.equal(control.state(windowedWorkspace.pageId), 'not-recording-here')
    await tools.pauseRecording(reopened.resource, false)
    assert.equal(control.state(reopened.pageId), 'recording')
    assert.equal(control.state(windowedWorkspace.pageId), 'not-recording-here')
    const registryAdd = tools.recordings.add.bind(tools.recordings)
    const added = []
    tools.recordings.add = (...args) => { added.push(args[2].id); return registryAdd(...args) }
    const [concurrentStop] = await Promise.all([tools.stopRecording(reopened.resource), control.stop(reopened.pageId), tools.stopRecording(reopened.resource)])
    tools.recordings.add = registryAdd
    assert.deepEqual(added, [concurrentStop.id], 'concurrent stops hand the log to review once')
    assert.equal(tools.recordingState(reopened.resource).review?.id, concurrentStop.id)
    assert.equal(control.state(reopened.pageId), 'idle')
    await until(() => shows(reopened.pageId, 'record-form'), 'the page window offers Record again')
    tools.closeRecordingReview(reopened.resource, concurrentStop.id, true)
    // Submitting Stop from a swept shared window still stops the owner's active run and hands the log to review.
    await control.start(reopened.pageId)
    currentSession = 's1'; tools.refreshConnections()
    currentSession = 's2'; tools.refreshConnections()
    assert.equal(control.state(windowedWorkspace.pageId), 'not-recording-here')
    await until(async () => (await toolbarInfo(windowedWorkspace.pageId)).recText === 'Not recording here', 'swept shared window shows Not recording here before Stop')
    await toolbarOf(windowedWorkspace.pageId).executeJavaScript('document.getElementById("stop").click()')
    await until(() => browser.activeRecording === null && Boolean(tools.recordingState(reopened.resource).review), 'toolbar Stop from the swept shared window stops the owner run')
    const stoppedFromSwept = tools.recordingState(reopened.resource).review
    assert.equal(control.state(windowedWorkspace.pageId), 'idle')
    await until(() => shows(windowedWorkspace.pageId, 'review'), 'the review shows in the window whose Stop ended the run')
    assert.equal(await shows(reopened.pageId, 'review'), false, 'only the window where Stop was clicked shows it')
    tools.closeRecordingReview(reopened.resource, stoppedFromSwept.id, true)
    await until(async () => !await shows(windowedWorkspace.pageId, 'review'), 'closing the review in the panel closes it in the window')
    // A run started anywhere (here from the panel) clears what an earlier Record or Stop in a page window came to.
    const windowChrome = browser.pages.get(reopened.pageId).chrome
    windowChrome.notice = 'Recording stopped. Review it in a Browser tab of this session (Return to panel).'
    windowChrome.noticeContext = browser.windowNoticeContext(reopened.pageId)
    browser.syncWindows()
    await until(() => shows(reopened.pageId, 'notice'), 'the window shows its notice')
    await tools.startRecording(reopened.resource, { includeText: false, labels: true })
    assert.equal(windowChrome.notice, null, 'no stale notice beside REC')
    await until(async () => !await shows(reopened.pageId, 'notice') && await shows(reopened.pageId, 'stop-form'), 'the notice is hidden while REC shows')
    tools.closeRecordingReview(reopened.resource, (await tools.stopRecording(reopened.resource)).id, true)
    // Stop in a page window shows the review of what it stopped there: the panel's review, with the same actions. It goes for
    // good when the review is closed, shared or discarded anywhere, the window acts for another session, or a new run starts.
    const workspacePage = browser.pages.get(windowedWorkspace.pageId)
    const workspaceToolbar = () => toolbarOf(windowedWorkspace.pageId)
    const reviewInfo = () => workspaceToolbar().executeJavaScript(`(() => {
      const el = id => document.getElementById(id)
      return { shown: !el('review').hidden, name: el('review-name').value, meta: el('review-meta').textContent, labels: el('review-labels').checked,
        lines: [...el('review-timeline').children].map(item => item.textContent), prompt: el('review-prompt').disabled, save: el('review-save').disabled,
        notice: el('notice').hidden ? null : el('notice').textContent }
    })()`)
    const reviewShown = async () => !workspaceToolbar()?.isLoading() && (await reviewInfo()).shown
    const click = id => workspaceToolbar().executeJavaScript(`document.getElementById(${JSON.stringify(id)}).click()`)
    const stopFromWindow = async () => {
      await control.start(windowedWorkspace.pageId)
      browser.windowCommand(workspacePage, { type: 'stop-recording' })
      await until(reviewShown, 'the window shows the review of its Stop')
      return tools.recordingState(windowedWorkspace.resource).review
    }
    // A session switch while Stop is still flushing: the review is the stopping session's, so the window, now acting for
    // the other session, does not point at it.
    await control.start(windowedWorkspace.pageId)
    browser.windowCommand(workspacePage, { type: 'stop-recording' })
    currentSession = 's1'; tools.refreshConnections()
    await until(() => !workspacePage.chrome.pending, 'the stop settles')
    assert.equal(workspacePage.chrome.notice, null, "no notice for another session's review")
    assert.equal(workspacePage.chrome.review, null, "the window acting for another session does not show the stopping session's review")
    assert.equal(await shows(windowedWorkspace.pageId, 'notice'), false)
    currentSession = 's2'; tools.refreshConnections()
    const switchedReview = tools.recordingState(windowedWorkspace.resource).review
    assert.ok(switchedReview, 'the review waits for the session that stopped it')
    tools.closeRecordingReview(windowedWorkspace.resource, switchedReview.id, true)
    // A run a session switch ends (the sweep hands it to review) while an explicit Stop is still flushing goes to review
    // once: a review closed before the Stop settles does not come back.
    await control.start(windowedWorkspace.pageId)
    const sweptOwner = tools.recordingOwner(windowedWorkspace.resource).owner
    const sweptLog = browser.activeRecording.log
    const explicitStop = tools.stopRecording(windowedWorkspace.resource)
    tools.handOffRecording('p1', sweptOwner, sweptLog)
    tools.closeRecordingReview(windowedWorkspace.resource, sweptLog.id, true)
    await explicitStop
    assert.equal(tools.recordingState(windowedWorkspace.resource).review, null, 'the closed review stays closed after the Stop settles')
    // A new run started after a sweep ended the old one, while the old run's Stop is still flushing, is stopped by its own
    // Stop: Stops are shared per run, not per owner.
    await control.start(windowedWorkspace.pageId)
    const oldRun = browser.recording
    const oldStop = oldRun.recorder.stop.bind(oldRun.recorder)
    let releaseOld
    oldRun.recorder.stop = () => new Promise(resolve => { releaseOld = resolve }).then(oldStop)
    const oldStopping = tools.stopRecording(windowedWorkspace.resource)
    await until(() => releaseOld, 'the old Stop is flushing')
    const swept = await browser.discardRecording(sweptOwner)
    tools.handOffRecording('p1', sweptOwner, swept)
    await tools.startRecording(windowedWorkspace.resource, { includeText: false, labels: true })
    const newRun = browser.activeRecording.log
    assert.notEqual(newRun, swept)
    const newStopped = await tools.stopRecording(windowedWorkspace.resource)
    assert.equal(newStopped.id, newRun.id, 'the Stop of the new run returns the new run')
    assert.equal(browser.activeRecording, null, 'the new run stopped')
    releaseOld()
    assert.equal((await oldStopping).id, swept.id)
    tools.closeRecordingReview(windowedWorkspace.resource, swept.id, true)
    tools.closeRecordingReview(windowedWorkspace.resource, newRun.id, true)
    // The review of a Stop from the window: what was recorded, as the panel shows it.
    await control.start(windowedWorkspace.pageId)
    await nativeClick(contents(windowedWorkspace), '#touch')
    browser.windowCommand(workspacePage, { type: 'stop-recording' })
    await until(reviewShown, 'the window shows the review of its Stop')
    const first = tools.recordingState(windowedWorkspace.resource).review
    let info = await reviewInfo()
    assert.equal(info.name, first.name)
    assert.match(info.meta, /action.* · .* · .*page/)
    assert.deepEqual(info.lines, tools.reviewRecording(windowedWorkspace.resource, first.id, true).lines)
    assert.equal(info.notice, null)
    assert.equal(info.labels, true)
    // Unchecking labels in the window shows the timeline without them; the panel's own choice is its own.
    await click('review-labels')
    const unlabeled = tools.reviewRecording(windowedWorkspace.resource, first.id, false).lines
    assert.notDeepEqual(unlabeled, info.lines, 'the recording has element labels to drop')
    await until(async () => JSON.stringify((await reviewInfo()).lines) === JSON.stringify(unlabeled), 'the window timeline drops element labels')
    assert.equal((await reviewInfo()).labels, false)
    // Renaming in the window renames the recording; a rename in the panel shows in the window.
    await workspaceToolbar().executeJavaScript(`(() => { const name = document.getElementById('review-name'); name.value = 'From the window'
      name.dispatchEvent(new Event('input')); name.dispatchEvent(new Event('change')) })()`)
    await until(() => tools.recordingState(windowedWorkspace.resource).review?.name === 'From the window', 'the window renames the recording')
    tools.renameRecording(windowedWorkspace.resource, first.id, 'From the panel')
    await until(async () => (await reviewInfo()).name === 'From the panel', 'the window follows a rename made in the panel')
    // A blank name renames nothing, and an action carries a name typed but not yet renamed to.
    await workspaceToolbar().executeJavaScript(`(() => { const name = document.getElementById('review-name'); name.value = '   '
      name.dispatchEvent(new Event('input')); name.dispatchEvent(new Event('change')) })()`)
    await until(async () => (await reviewInfo()).name === 'From the panel', 'a blank name shows the recording name again')
    assert.equal(tools.recordingState(windowedWorkspace.resource).review.name, 'From the panel')
    // Save JSON asks in this window, with the labels choice of this window; cancelling changes nothing.
    await workspaceToolbar().executeJavaScript(`document.getElementById('review-name').value = 'Saved name'; document.getElementById('review-name').dispatchEvent(new Event('input'))`)
    await click('review-save')
    await until(() => saves.length === 1, 'Save JSON asks where to save')
    assert.equal(saves[0].window, workspacePage.chrome.window, 'the save dialog belongs to the page window')
    assert.equal(saves[0].name, 'Saved name', 'Save uses the name typed in the window')
    assert.equal(JSON.parse(saves[0].json).privacy.labels, false)
    await until(async () => (await reviewInfo()).save, 'review actions wait while Save is open')
    assert.equal(browser.windowMoveBusy, true, 'the window does not move while its Save is open')
    saves.shift().resolve(false)
    await until(async () => !(await reviewInfo()).save, 'a cancelled Save gives the actions back')
    assert.equal((await reviewInfo()).notice, null, 'a cancelled Save says nothing')
    await click('review-save')
    await until(() => saves.length === 1, 'Save JSON asks again')
    saves.shift().resolve(true)
    await until(async () => (await reviewInfo()).notice === 'Recording saved.', 'the window says the recording was saved')
    assert.ok(await reviewShown(), 'the review stays after Save')
    // Close in the window ends the review everywhere; the window's status stays until its next action.
    await click('review-close')
    await until(async () => !await reviewShown(), 'Close ends the window review')
    assert.equal(tools.recordingState(windowedWorkspace.resource).review, null, 'the panel review is closed too')
    assert.throws(() => tools.recordingPromptFor(windowedWorkspace.resource, first.id, 's2', true), /review was closed/,
      'a panel still showing the closed review gets no text to paste')
    // Discard in the window removes the recording.
    const discarded = await stopFromWindow()
    await click('review-discard')
    await until(async () => !await reviewShown(), 'Discard ends the window review')
    assert.throws(() => tools.reviewRecording(windowedWorkspace.resource, discarded.id, true), /no longer available/)
    assert.equal((await reviewInfo()).notice, 'Recording discarded.')
    // A refused Record from the window keeps the review it shows.
    const refusedStart = await stopFromWindow()
    const startRecording = tools.startRecording
    tools.startRecording = async () => { throw new Error('Finish selecting elements before recording.') }
    browser.windowCommand(workspacePage, { type: 'record' })
    await until(async () => (await reviewInfo()).notice === 'Finish selecting elements before recording.', 'the window says why Record was refused')
    tools.startRecording = startRecording
    assert.equal(await reviewShown(), true, 'the review stays after a refused Record')
    // A start that fails after the run was published (debugger setup) keeps it too, though the window refreshed meanwhile.
    const recorderStart = BrowserRecorder.prototype.start
    let failSetup
    BrowserRecorder.prototype.start = function () { return new Promise((_resolve, reject) => { failSetup = reject }) }
    browser.windowCommand(workspacePage, { type: 'record' })
    await until(() => failSetup && browser.activeRecording, 'the run is published while its setup is held')
    browser.syncWindows()
    workspacePage.chrome.controlsOpen = true; browser.syncWindows(); workspacePage.chrome.controlsOpen = false; browser.syncWindows()
    assert.ok(workspacePage.chrome.review, 'a refresh while the run starts keeps the review')
    BrowserRecorder.prototype.start = recorderStart
    failSetup(new Error('Debugger attach failed.'))
    await until(async () => (await reviewInfo()).notice === 'Debugger attach failed.', 'the window says the start failed')
    assert.equal(browser.activeRecording, null)
    assert.equal(await reviewShown(), true, 'the review stays after a failed start')
    tools.closeRecordingReview(windowedWorkspace.resource, refusedStart.id, true)
    await until(async () => !await reviewShown(), 'closing it in the panel ends it')
    // Another session in front: the review goes from the window for good, though it still waits in the panel.
    const switched = await stopFromWindow()
    currentSession = 's1'; tools.refreshConnections()
    await until(async () => !await reviewShown(), 'the review goes when another session comes to the front')
    currentSession = 's2'; tools.refreshConnections()
    await delay(100)
    assert.equal(await reviewShown(), false, 'the review does not come back with its session')
    assert.equal(tools.recordingState(windowedWorkspace.resource).review?.id, switched.id, 'the review still waits in the panel')
    tools.closeRecordingReview(windowedWorkspace.resource, switched.id, true)
    // A new run of the owner, wherever it starts, replaces the window review; two reviews waiting at once stay apart.
    const older = await stopFromWindow()
    await tools.startRecording(windowedWorkspace.resource, { includeText: false, labels: true })
    await until(async () => !await reviewShown(), 'a new run replaces the window review')
    const newer = await tools.stopRecording(windowedWorkspace.resource)
    assert.equal(workspacePage.chrome.review, null, 'a Stop from the panel does not open the review in the window')
    assert.notEqual(newer.id, older.id)
    tools.closeRecordingReview(windowedWorkspace.resource, newer.id, true)
    tools.closeRecordingReview(windowedWorkspace.resource, older.id, true)
    // A Stop that joins one already made elsewhere leaves the review to where it was made.
    await control.start(windowedWorkspace.pageId)
    const heldRun = browser.recording
    const heldStop = heldRun.recorder.stop.bind(heldRun.recorder)
    let releaseHeld
    heldRun.recorder.stop = () => new Promise(resolve => { releaseHeld = resolve }).then(heldStop)
    const panelStop = tools.stopRecording(windowedWorkspace.resource)
    await until(() => releaseHeld, 'the panel Stop is flushing')
    browser.windowCommand(workspacePage, { type: 'stop-recording' })
    releaseHeld()
    const joined = await panelStop
    await until(async () => (await reviewInfo()).notice === 'Recording stopped from another surface; review it in the Browser panel.', 'the window says where the review is')
    assert.equal(await reviewShown(), false)
    tools.closeRecordingReview(windowedWorkspace.resource, joined.id, true)
    await until(async () => (await reviewInfo()).notice === null, 'the notice goes once that review is closed in the panel')
    // Add to prompt from the window: the session in front that owns the recording, after the person confirms there, and
    // only while the same review still waits for it.
    assert.equal(tools.recordingState(windowedWorkspace.resource).canShare, true, 's2 has a connected browser helper')
    const shared = await stopFromWindow()
    assert.equal((await reviewInfo()).prompt, false, 'Add to prompt is offered')
    await click('review-prompt')
    await until(() => prompts.length === 1, 'the window asks to add to the prompt')
    let prompt = prompts.shift()
    assert.equal(prompt.window, workspacePage.chrome.window)
    assert.equal(prompt.sessionId, 's2')
    assert.match(prompt.text, new RegExp(shared.id))
    assert.equal(prompt.current(), true)
    // The page stays in its window until Add to prompt settles: from its toolbar or the panel's tab.
    await until(() => workspaceToolbar().executeJavaScript('document.getElementById("return").disabled'), 'Return to panel waits')
    browser.windowCommand(workspacePage, { type: 'return' })
    await assert.rejects(action({ type: 'return', id: windowedWorkspace.id }), /Finish saving or adding the recording/)
    assert.equal(browser.pages.get(windowedWorkspace.pageId).chrome, workspacePage.chrome, 'the page is still in its window')
    assert.equal(prompt.current(), true, 'the pending paste still holds')
    prompt.resolve({ result: 'pasted' })
    await until(async () => (await reviewInfo()).notice?.startsWith('Recording added to the prompt'), 'the window says the recording was added')
    assert.equal(await reviewShown(), false, 'a shared review closes')
    assert.equal(await workspaceToolbar().executeJavaScript('document.getElementById("return").disabled'), false, 'Return to panel is offered again')
    assert.deepEqual((await s2('/read/recordings')).body.recordings.map(entry => entry.id), [shared.id], 'the session can read the shared recording')
    // A review discarded in the panel while the window asks is not shared.
    const raced = await stopFromWindow()
    await click('review-prompt')
    await until(() => prompts.length === 1, 'the window asks again')
    prompt = prompts.shift()
    tools.closeRecordingReview(windowedWorkspace.resource, raced.id, true)
    assert.equal(prompt.current(), false, 'the discarded review no longer holds')
    prompt.resolve({ result: 'refused', message: 'The tool or its target session changed during confirmation.' })
    await until(async () => (await reviewInfo()).notice === 'The tool or its target session changed during confirmation.', 'the window says why nothing was added')
    assert.equal((await s2('/read/recordings')).body.recordings.some(entry => entry.id === raced.id), false)
    // A command for a review the window no longer shows does nothing.
    browser.windowCommand(workspacePage, { type: 'review-discard', id: shared.id, name: 'x', renamed: false, labels: true })
    assert.equal((await s2(`/read/recording?arg=${shared.id}`)).status, 200, 'a stale Discard does not remove a shared recording')
    tools.recordings.remove('p1', sessions.get('s2').browserProfileId, shared.id)
    // A workspace page whose workspace is not in front would record for no session, and Return to panel would bring one
    // of its sessions to the front without that review: its window does not offer Record then.
    // As in the app, the connections refresh before the panel shows the other workspace: showing it alone resyncs windows.
    const recordDisabled = () => toolbarOf(windowedWorkspace.pageId).executeJavaScript('document.getElementById("record").disabled')
    currentSession = null; tools.refreshConnections(); tools.showProject('p2')
    assert.equal(control.state(windowedWorkspace.pageId), 'elsewhere')
    await assert.rejects(control.start(windowedWorkspace.pageId), /Show this page's workspace/)
    assert.equal(browser.activeRecording, null, 'nothing started')
    await until(async () => await shows(windowedWorkspace.pageId, 'record-form') && await recordDisabled(), 'the window refuses Record')
    tools.refreshConnections(); tools.showProject('p1')
    assert.equal(control.state(windowedWorkspace.pageId), 'idle', 'its workspace in front again, the window records for it')
    await until(async () => !await recordDisabled(), 'the window offers Record again once its workspace is shown')
    currentSession = 's2'; tools.refreshConnections()
    assert.equal(control.state(windowedWorkspace.pageId), 'idle', 'in front again, the window records for the session in front')
    await action({ type: 'close', id: windowedWorkspace.id })
    const returned = await action({ type: 'return', id: reopened.id })
    assert.equal(returned.projects.find(project => project.profileId === 'p1').tabs.find(tab => tab.id === reopened.id).detached, false, 'return reply reflects panel ownership')
    assert.equal(await contents(reopened).executeJavaScript('document.querySelector("#value").value'), 'popout draft')
    // Chrome model: a popped-out page leaves the panel, which moves to a docked neighbour; the agent stays on the moved page.
    const connection = () => tools.state().connections.find(entry => entry.sessionId === 's2').pageId
    await action({ type: 'add', kind: 'browser', url: `${url}/docked-neighbor` })
    const docked = state().tabs.find(tab => tab.id === state().activeId)
    assert.equal(connection(), docked.pageId, 'adding a browser tab points the agent at it')
    await action({ type: 'select', id: reopened.id })
    assert.equal(connection(), reopened.pageId, 'choosing a browser tab points the agent at it')
    await action({ type: 'pop-out', id: reopened.id })
    assert.equal(state().activeId, docked.id, 'pop-out moves the panel to the docked neighbour')
    assert.equal(state().visible, true)
    assert.equal(connection(), reopened.pageId, 'the agent stays on the popped-out page')
    await action({ type: 'metadata', id: docked.id, label: 'Docked' }); await action({ type: 'width', width: 500 })
    tools.refreshConnections()
    assert.equal(connection(), reopened.pageId, 'unrelated changes do not retarget the agent')
    await action({ type: 'select', id: reopened.id })
    assert.equal(state().activeId, docked.id, 'choosing a windowed tab raises its window and leaves the panel alone')
    await assert.rejects(action({ type: 'reorder', id: reopened.id, beforeId: docked.id }), /own window/)
    assert.equal(tools.showSessionWindow('s2'), true, 'the session Browser button raises the agent page window')
    await action({ type: 'select', id: docked.id })
    assert.equal(connection(), docked.pageId, 'choosing a docked tab retargets the agent')
    assert.equal(tools.showSessionWindow('s2'), false, 'a docked agent page has no window to raise')
    await action({ type: 'return', id: reopened.id })
    assert.deepEqual([state().activeId, state().visible, state().tabs.find(tab => tab.id === reopened.id).detached], [reopened.id, true, false], 'return docks, selects and shows')
    await action({ type: 'close', id: docked.id })
    // Popping out the only docked tab leaves the panel open and blank; its window closing leaves the panel as it is.
    await action({ type: 'pop-out', id: reopened.id })
    assert.deepEqual([state().activeId, state().visible], [null, true], 'nothing docked: blank panel')
    await action({ type: 'visible', visible: false }); await action({ type: 'visible', visible: true })
    assert.deepEqual([state().activeId, state().visible, state().tabs.length], [null, true, 1], 'Show with nothing docked creates no tab')
    await action({ type: 'return', id: reopened.id })
    assert.deepEqual([state().activeId, state().visible], [reopened.id, true])
    // The cap is global, including hidden projects; failure must not create an extra tab.
    while (tools.state().projects.flatMap(project => project.tabs).filter(tab => tab.pageId !== undefined).length < 32)
      await tools.action('p2', { type: 'add', kind: 'browser' })
    await assert.rejects(action({ type: 'add', kind: 'browser' }), /32 browser pages.*p1: 1, p2: 31/)
    assert.equal(state().tabs.length, 1)
    await tools.removeProject('p2')
    assert.equal(contents(other), undefined)
    // A private browser stays available to its live owner in the background.
    const guest = await bridge('s1')
    sessions.set('s1', { workspaceProfileId: 'p1', status: 'running', browserProfileId: '11111111-1111-4111-8111-111111111111' })
    currentSession = 's1'; tools.refreshConnections()
    assert.ok(!(await guest('/read/tabs')).body.tabs.some(page => page.id === reopened.pageId))
    assert.equal((await guest(`/read/select?arg=${reopened.pageId}`)).status, 400)
    assert.equal((await guest(`/read/snapshot?arg=${reopened.pageId}`)).status, 400)
    assert.equal((await s2('/status')).body.activePageId, reopened.pageId)
    assert.equal((await s2(placement('pop-out'), 'POST')).status, 409, 'the owning background session cannot move its page')
    assert.equal((await guest(placement('pop-out'), 'POST')).status, 409, 'a foreign foreground session cannot move the page')
    await action({ type: 'add', kind: 'browser', url: `${url}/foreground` })
    const foregroundTab = state().tabs.find(tab => tab.id === state().activeId)
    await until(() => contents(foregroundTab)?.getURL().endsWith('/foreground') && !contents(foregroundTab).isLoading(), 'foreground loaded')
    const scopedBrowser = tools.resource(foregroundTab.resource).browser
    const sourcePage = scopedBrowser.pages.get(reopened.pageId)
    scopedBrowser.runContextAction(sourcePage, 'open-link', { linkURL: `${url}/context-link` })
    await until(() => state().tabs.some(tab => tab.url?.endsWith('/context-link')), 'context menu child')
    const linked = state().tabs.find(tab => tab.url?.endsWith('/context-link'))
    assert.equal(linked.ownerId, reopened.ownerId, 'context menu link inherits the clicked page owner')
    currentSession = 's2'; tools.refreshConnections()
    await action({ type: 'pop-out', id: linked.id })
    await action({ type: 'select', id: reopened.id })
    const popup = scopedBrowser.pages.get(linked.pageId)
    popup.certificateWarning = { id: 91, url: 'https://fixture.invalid', host: 'fixture.invalid', error: 'ERR_CERT_DATE_INVALID' }
    popup.error = 'Detached fixture error'
    assert.equal(scopedBrowser.snapshot.certificateWarning?.pageId, linked.pageId)
    assert.equal(scopedBrowser.snapshot.errorPageId, linked.pageId)
    currentSession = 's1'; tools.refreshConnections()
    assert.equal(scopedBrowser.snapshot.certificateWarning, undefined, 'another owner’s detached warning stays with its session')
    assert.equal(scopedBrowser.snapshot.errorPageId, undefined)
    scopedBrowser.action('certificate-back:91')
    assert.equal(popup.certificateWarning?.id, 91, 'a stale answer cannot change another owner’s warning')
    popup.certificateWarning = null
    popup.error = null
    // A detached page is inspected in its own window, even while another session owns the panel: nothing is activated,
    // the panel keeps its page and view, and the one DevTools view moves between the window and nowhere.
    options.activateProject = async () => { throw new Error('inspecting a detached page must not activate its owner') }
    const panelView = scopedBrowser.snapshot.view
    const f12 = () => popup.contents.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'F12' })
    const inWindow = () => popup.toolsHost === 'window' && popup.window.contentView.children.includes(popup.tools) && !win.contentView.children.includes(popup.tools)
    const unchangedPanel = () => {
      assert.equal(scopedBrowser.uiPageId, foregroundTab.pageId, 'the panel keeps its page')
      assert.equal(scopedBrowser.snapshot.view, panelView, 'the panel keeps its view')
      assert.equal(state().tabs.find(tab => tab.id === linked.id).detached, true, 'the page stays in its window')
    }
    scopedBrowser.runContextAction(popup, 'inspect', { x: 2, y: 2 })
    await until(inWindow, 'Inspect opens DevTools in the page window')
    const frontend = popup.tools.webContents
    unchangedPanel()
    scopedBrowser.runContextAction(popup, 'inspect', { x: 2, y: 2 })
    assert.ok(inWindow(), 'Inspect only opens')
    f12()
    assert.equal(popup.toolsHost === 'window', false, 'F12 hides window DevTools')
    assert.equal(popup.window.contentView.children.includes(popup.tools), false)
    assert.equal(frontend.isDestroyed(), false, 'hiding keeps DevTools running')
    f12()
    assert.ok(inWindow(), 'F12 opens window DevTools again')
    assert.equal(popup.tools.webContents, frontend, 'the same DevTools comes back')
    unchangedPanel()
    // Returning with DevTools open brings the page back to the panel showing the page, its DevTools hidden there.
    currentSession = 's2'; tools.refreshConnections()
    await action({ type: 'return', id: linked.id })
    assert.equal(popup.toolsHost === 'window', false)
    assert.equal(scopedBrowser.snapshot.view, 'page')
    assert.equal(popup.tools.webContents, frontend)
    await action({ type: 'pop-out', id: linked.id })
    currentSession = 's1'; tools.refreshConnections()
    delete options.activateProject
    const confirmation = contents(reopened).executeJavaScript("confirm('owner confirmation')", true)
    await until(async () => (await s2('/status')).body.dialog?.pageId === reopened.pageId, 'owner receives confirmation')
    assert.equal(scopedBrowser.snapshot.dialog, undefined, 'foreground panel excludes another owner’s dialog')
    await assert.rejects(scopedBrowser.answerDialog(false), /No page dialog/)
    await action({ type: 'close', id: foregroundTab.id })
    currentSession = 's2'; tools.refreshConnections()
    await scopedBrowser.answerDialog(true)
    assert.equal(await confirmation, true)
    await action({ type: 'close', id: linked.id })
    currentSession = 's1'; tools.refreshConnections()
    // A Browser tab added from the panel joins a running recording before its first navigation, with no tab switch.
    currentSession = 's2'; tools.refreshConnections()
    await tools.startRecording(reopened.resource, { includeText: false, labels: true })
    const recording = () => scopedBrowser.activeRecording?.log
    await action({ type: 'add', kind: 'browser', url: `${url}/recorded-tab` })
    const recordedTab = state().tabs.find(tab => tab.id === state().activeId)
    await until(() => contents(recordedTab)?.getURL().endsWith('/recorded-tab') && !contents(recordedTab).isLoading(), 'recorded tab loaded')
    await until(() => recording()?.actions().some(entry => entry.type === 'navigate' && entry.pageId === recordedTab.pageId && entry.url.endsWith('/recorded-tab')), 'first navigation of the added tab recorded')
    assert.ok(recording().actions().some(entry => entry.type === 'page-open' && entry.pageId === recordedTab.pageId), 'the added tab is recorded as opened')
    const startPage = recording().export(Date.now()).pages.find(page => page.id === reopened.pageId)
    assert.ok(startPage?.url?.startsWith(url), 'a page the recording started on keeps its address')
    const sharedId = (await tools.stopRecording(reopened.resource)).id
    sessions.get('s2').cli = 'codex'
    assert.equal(tools.recordingState(reopened.resource).canShare, true)
    assert.match(tools.recordingPromptFor(reopened.resource, sharedId, 's2', true), /COPILOT_DESKTOP_BROWSER_GUIDE/)
    tools.shareRecording(reopened.resource, sharedId, 's2', true)
    assert.deepEqual((await s2('/read/recordings')).body.recordings.map(entry => entry.id), [sharedId])
    sessions.set('another-session', { workspaceProfileId: 'p1', status: 'running', cli: 'claude' })
    const anotherSession = await bridge('another-session')
    assert.equal((await anotherSession(`/read/recording?arg=${sharedId}`)).status, 404, 'no other harness owns the recording')
    await tools.stopBridge('another-session')
    sessions.delete('another-session')
    const sessionPath = join(out, 's2-control.json')
    const rotatedPath = join(out, 's2-rotated.json')
    const stagedBridge = await tools.prepareBridge('s2', 'p1', rotatedPath)
    const rotated = await connect(rotatedPath)
    assert.equal((await rotated('/read/recordings')).status, 409, 'preparation does not authorize the replacement')
    assert.equal((await s2(`/read/recording?arg=${sharedId}`)).status, 200, 'preparation leaves the old bridge usable')
    await tools.stopBridge('s2')
    await assert.rejects(readFile(sessionPath))
    assert.equal(tools.recordingState(reopened.resource).canShare, false)
    stagedBridge.activate()
    s2 = rotated
    const { stdout } = await promisify(execFile)(process.execPath, [resolve('dist/src/cli/cli.js'), 'browser', 'recording', sharedId], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', COPILOT_DESKTOP_BROWSER_STATE: rotatedPath }, windowsHide: true,
    })
    assert.match(stdout, new RegExp(sharedId), 'the next Codex process can read the full recording through the browser command')
    await action({ type: 'close', id: recordedTab.id })
    await tools.startRecording(reopened.resource, { includeText: false, labels: true })
    currentSession = 's1'; tools.refreshConnections()
    // A cancelled session close keeps its browser available to its background owner, and its recordings with it.
    await contents(reopened).executeJavaScript('document.querySelector("#touch").click();window.onbeforeunload=()=>"editing";void 0', true)
    confirm = false
    assert.equal(await tools.releaseSession('s2', false), null)
    assert.equal((await s2('/status')).body.activePageId, reopened.pageId)
    assert.equal(scopedBrowser.activeRecording?.owner, reopened.ownerId, 'a cancelled close keeps the running recording')
    assert.equal((await s2(`/read/recording?arg=${sharedId}`)).status, 200, 'a cancelled close keeps shared recordings readable')
    await tools.stopRecording(reopened.resource)
    confirm = true
    currentSession = null; tools.refreshConnections()
    assert.equal((await s2('/status')).body.activePageId, reopened.pageId)
    currentSession = 's2'; tools.refreshConnections()
    // Restart restores descriptors, not resources or launchers.
    await action({ type: 'add', kind: 'browser', url: `${url}/saved-neighbor` })
    // A page in its own window is saved as a docked tab: windows are not restored.
    await action({ type: 'pop-out', id: state().activeId })
    await action({ type: 'select', id: reopened.id })
    await action({ type: 'add', kind: 'new' })
    await tools.dispose()
    // Desktop runtime IDs can change with startup order; the persisted tab UUID identifies its tools.
    sessions.set('restored-s2', sessions.get('s2')); sessions.delete('s2'); currentSession = 'restored-s2'
    tools = new ProjectToolService(options)
    assert.equal(state().tabs.some(tab => tab.kind === 'new'), false)
    assert.equal(state().tabs.some(tab => tab.pageId !== undefined), false)
    tools.showProject('p1')
    assert.equal(state().tabs.length, 2)
    assert.equal(state().tabs.some(tab => tab.detached), false, 'restart restores windowed pages as docked tabs')
    const restored = state().tabs.find(tab => tab.id === state().activeId)
    const neighbor = state().tabs.find(tab => tab.id !== restored.id)
    assert.equal(neighbor.pageId, undefined, 'inactive saved neighbor stays lazy')
    await action({ type: 'close', id: restored.id })
    assert.equal(state().activeId, neighbor.id)
    assert.ok(state().tabs[0].pageId, 'closing active restored page opens its selected saved neighbor')
    // Temporary and sandboxed reviewer sessions must never own the panel or persist a layout; read-only sessions keep human panel ownership & releaseSession while blocking the CLI bridge.
    const revProfileId = '33333333-3333-4333-8333-333333333333'
    const roProfileId = '44444444-4444-4444-8444-444444444444'
    sessions.set('rev-hosted', { browserProfileId: revProfileId, workspaceProfileId: 'p1', status: 'running', tempReviewer: { groupId: 'g1', hostTabId: 'restored-s2' } })
    sessions.set('rev-standalone', { workspaceProfileId: 'p1', status: 'running', tempReviewer: { groupId: 'g2', hostTabId: null } })
    sessions.set('rev-sandboxed', { workspaceProfileId: 'p1', status: 'running', reviewer: true })
    sessions.set('ro-session', { browserProfileId: roProfileId, workspaceProfileId: 'p1', status: 'running', sessionPermissionPreset: 'read-only' })
    currentSession = 'rev-hosted'; tools.refreshConnections()
    assert.equal(state().ownerId, undefined, 'hosted tempReviewer never becomes panel owner')
    currentSession = 'rev-standalone'; tools.refreshConnections()
    assert.equal(state().ownerId, undefined, 'standalone tempReviewer never becomes panel owner')
    currentSession = 'rev-sandboxed'; tools.refreshConnections()
    assert.equal(state().ownerId, undefined, 'sandboxed reviewer never becomes panel owner')
    currentSession = 'ro-session'; tools.refreshConnections()
    assert.equal(state().ownerId, roProfileId, 'read-only session keeps human panel ownership')
    const roBridgePath = join(out, 'ro-control.json')
    await tools.startBridge('ro-session', 'p1', roBridgePath)
    const roEndpoint = JSON.parse(await readFile(roBridgePath, 'utf8'))
    const roCall = async (route, method = 'GET', body = undefined) => {
      const response = await fetch(`http://127.0.0.1:${roEndpoint.port}${route}`, {
        method,
        headers: { authorization: `Bearer ${roEndpoint.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      return { status: response.status, body: await response.json() }
    }
    assert.equal((await roCall('/status')).status, 403, 'read-only session browser control bridge route is blocked with 403')
    assert.equal((await roCall('/terminal', 'POST', { action: 'list' })).status, 409, 'read-only session terminal bridge route is blocked with 409')
    const roRelease = await tools.releaseSession('ro-session', false)
    assert.equal(typeof roRelease, 'function', 'read-only session still participates in releaseSession cleanup')
    roRelease()
    await tools.stopBridge('ro-session')
    currentSession = 'restored-s2'; tools.refreshConnections()
    assert.equal(state().ownerId, '22222222-2222-4222-8222-222222222222')
    const s2RestoredCall = await bridge('restored-s2')
    assert.equal((await s2RestoredCall('/status')).status, 200, 'default-preset session accesses browser bridge')
    sessions.get('restored-s2').sessionPermissionPreset = 'read-only'
    assert.equal((await s2RestoredCall('/status')).status, 403, 'changing preset to read-only immediately revokes browser bridge access')
    delete sessions.get('restored-s2').sessionPermissionPreset
    tools.refreshConnections()
    assert.equal((await s2RestoredCall('/status')).status, 200, 'restoring non-read-only preset reconnects browser bridge')
    // An Unload refused at its last step (a Git write starting while a kept Git window saves) leaves the session's
    // recording running: a workspace page stays open through Unload, so nothing else ends it.
    currentSession = null; tools.refreshConnections()
    await action({ type: 'add', kind: 'browser', url: `${url}/workspace-recording` })
    const workspaceTab = state().tabs.find(tab => tab.id === state().activeId)
    assert.equal(workspaceTab.ownerId, undefined)
    currentSession = 'restored-s2'; tools.refreshConnections()
    await until(() => contents(workspaceTab) && !contents(workspaceTab).isLoading(), 'workspace page loaded')
    await tools.startRecording(workspaceTab.resource, { includeText: false, labels: true })
    const unloadBrowser = tools.resource(workspaceTab.resource).browser
    const keptGitTab = { id: 'kept-git-fixture', kind: 'git', title: 'Git', ownerId: '22222222-2222-4222-8222-222222222222', detached: true }
    tools.projects.get('p1').tabs.push(keptGitTab)
    let writing = false
    options.windows = { flush: async () => { writing = true }, close() {}, focus: () => false, window: () => null }
    options.gitBusy = () => writing
    await assert.rejects(tools.releaseSession('restored-s2', true), /Git operation/)
    assert.equal(unloadBrowser.activeRecording?.owner, '22222222-2222-4222-8222-222222222222', 'a refused Unload keeps the running recording')
    // A committed Unload closes the kept Git window in the same turn as its last Git check; the recording, which awaits
    // the browser, ends after that and is kept for review.
    writing = false
    const order = []
    options.windows = { flush: async () => {}, close: () => { order.push('close window') }, focus: () => false, window: () => null }
    const discard = unloadBrowser.discardRecording.bind(unloadBrowser)
    unloadBrowser.discardRecording = async owner => { order.push('end recording'); return discard(owner) }
    const unloaded = await tools.releaseSession('restored-s2', true)
    assert.equal(typeof unloaded, 'function')
    unloaded()
    assert.deepEqual(order, ['close window', 'end recording'])
    assert.equal(unloadBrowser.activeRecording, null)
    assert.equal(tools.recordingState(workspaceTab.resource).review?.status, 'stopped', 'an unloaded session keeps its recording for review')
    delete unloadBrowser.discardRecording
    delete options.windows; delete options.gitBusy
    await tools.dispose()
    const savedManifest = JSON.parse(await readFile(join(options.userData, 'workspace-tool-tabs-v2.json'), 'utf8'))
    const savedP1 = savedManifest.projects.find(project => project.profileId === 'p1')
    assert.equal(revProfileId in savedP1.layouts, false, 'tempReviewer browserProfileId is never persisted as a layout owner')
    assert.equal('rev-hosted' in savedP1.layouts, false, 'tempReviewer runtime id is never persisted as a layout owner')
    assert.equal('rev-standalone' in savedP1.layouts, false, 'standalone tempReviewer id is never persisted as a layout owner')
    assert.equal('rev-sandboxed' in savedP1.layouts, false, 'sandboxed reviewer id is never persisted as a layout owner')
    assert.equal(roProfileId in savedP1.layouts, true, 'read-only session human panel layout is preserved')
    await writeFile(join(out, 'result.json'), JSON.stringify({ passed: true, checks: ['zero tabs', 'add/focus Git', 'hide retention', 'independent cursors', 'session cookie survival', 'popup opener', 'beforeunload cancellation', 'recording enrolls panel tabs', 'pageless recording ends', 'cancelled close keeps recordings', 'refused Unload keeps recording', 'true last close', 'no resurrection', 'bridge survives group disposal', 'lazy restart', 'separate project cookies', 'pop-out retention', 'pop-out leaves the strip', 'agent stays on popped page', 'blank panel', 'global cap', 'workspace removal', 'explicit disconnect', 'tempReviewer owner exclusion'] }, null, 2))
    console.log('Project tool lifecycle checks passed.')
    win.destroy(); server.close(); app.exit(0)
  } catch (error) {
    console.error(error)
    await tools?.dispose().catch(() => {}); win?.destroy(); server?.close(); app.exit(1)
  }
  })()
}
