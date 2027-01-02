// Uses the isolated workspaces, loopback model, and production Electron process in tool-window-check.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BaseWindow, BrowserWindow, webContents } from 'electron'
import { ProjectToolService } from '../dist/src/main/project-tools.js'

export async function checkDocuments({ win, ui, run, until, waitFor, toolWindows, p1, p2, workspace, directory }) {
  const state = () => ui('window.copilotDesktop.getState()')
  const invoke = (window, method, ...args) => run(window.webContents,
    'window.copilotDesktop.' + method + '(...' + JSON.stringify(args) + ')')
  const project = async window => (await invoke(window, 'toolsState')).projects.find(item => item.profileId === p1.id)
  const action = (window, request) => invoke(window, 'toolsAction', p1.id, request)
  const clickIn = async (window, selector, modifiers = []) => {
    const spot = await run(window.webContents, `(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el) return null
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      const r = el.getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })()`)
    assert.ok(spot, `element found for click: ${selector}`)
    for (const type of ['mouseDown', 'mouseUp']) {
      window.webContents.sendInputEvent({ type, ...spot, button: 'left', clickCount: 1, modifiers })
    }
  }
  const shortcut = async (window, keyCode, shift = false) => {
    window.focus()
    await waitFor(() => window.isFocused(), 'focus for ' + keyCode)
    await run(window.webContents, 'document.querySelector(".session-window .xterm-helper-textarea").focus()')
    const modifiers = [process.platform === 'darwin' ? 'meta' : 'control', ...(shift ? ['shift'] : [])]
    for (const type of ['keyDown', 'keyUp']) window.webContents.sendInputEvent({ type, keyCode, modifiers })
  }
  const documentFor = async id => {
    let found
    await waitFor(async () => {
      for (const window of toolWindows()) {
        if (!window.webContents.isLoading() && (await invoke(window, 'getState')).windowSessionId === id) {
          found = window
          return true
        }
      }
    }, 'find document ' + id)
    await until('document.querySelector(".session-window .xterm-screen")', 'live document terminal', found.webContents)
    return found
  }
  await waitFor(async () => (await state()).tabs.some(t => t.status === 'running' && t.processId), 'first live session')
  assert.equal((await state()).multipleDocuments, false)
  const first = (await state()).tabs[0]
  const pid = first.processId
  assert.ok(pid)
  await ui('window.copilotDesktop.openSettings()')
  let settings
  await waitFor(() => (settings = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('settings.html'))), 'settings')
  const select = "document.querySelector('option[value=multiple]')?.parentElement"
  await until(select, 'document mode selector', settings.webContents)
  const mode = async enabled => {
    console.log('[documents] setting mode', enabled)
    await run(settings.webContents, `(() => { const select = ${select}; select.value = "${enabled ? 'multiple' : 'single'}"; select.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await waitFor(async () => (await state()).multipleDocuments === enabled, 'change mode')
  }
  await mode(true)
  let a = await documentFor(first.id)
  for (const label of ['Show Git panel', 'Show browser', 'Open session chat']) {
    const button = await run(a.webContents, `(() => {
      const button = document.querySelector('.session-window button[aria-label="${label}"]')
      return button && { text: button.textContent, title: button.title, icon: !!button.querySelector('svg[aria-hidden="true"]') }
    })()`)
    assert.ok(button?.icon && button.title && !button.text, label)
  }
  await until('!document.querySelector(".session-pane .xterm-screen")', 'launcher relinquishes the CLI')
  const secondId = (await invoke(win, 'createTab', null, p1.id, 'Review changes')).activeTabId
  let b = await documentFor(secondId)
  assert.notEqual(a, b)
  await invoke(win, 'activateTab', first.id)
  assert.equal(toolWindows().length, 2)
  await waitFor(() => a.isFocused(), 'selection focuses existing session')
  await shortcut(a, 'T')
  await until('document.querySelector("#input-dialog-title")?.textContent === "New session"', 'new session shortcut opens launcher dialog')
  await ui('document.querySelector(".input-dialog-actions button").click()')
  await until('!document.querySelector(".input-dialog")', 'cancel new session')
  await invoke(win, 'activateTab', first.id)
  console.log('[documents] separate windows and refocus')
  await action(a, { type: 'add', kind: 'local' })
  const terminal = (await project(a)).tabs.find(t => t.kind === 'local')
  const read = w => invoke(w, 'toolTerminal', p1.id, { action: 'read', id: terminal.id })
  await waitFor(async () => (await read(a).catch(() => null))?.status === 'running', 'tool terminal', a.webContents)
  const generation = (await read(a)).generation
  await action(b, { type: 'add', kind: 'folder' })
  assert.deepEqual((await project(b)).tabs.map(t => t.kind), ['folder'])
  b.focus()
  await waitFor(() => b.isFocused(), 'focus the second document')
  const hideTabs = 'document.querySelector(\'.workspace-tools button[aria-label="Hide tabs"]\')'
  await until(hideTabs, 'show the second document panel', b.webContents)
  await run(b.webContents, `{ const button = ${hideTabs}; button.focus(); button.click() }`)
  await until('document.activeElement.matches(".session-window .xterm-helper-textarea")', 'hiding tools returns focus to the document CLI', b.webContents)
  await action(b, { type: 'visible', visible: true })
  assert.equal((await project(a)).activeId, terminal.id)
  assert.equal((await project(win)).tabs.length, 0)
  await assert.rejects(read(b), /does not belong/)
  await assert.rejects(action(b, { type: 'close', id: terminal.id }), /unavailable/)
  await assert.rejects(invoke(b, 'toolsAction', p2.id, { type: 'add', kind: 'git' }), /another window/)
  const thirdId = (await invoke(win, 'createTab', null, p2.id, 'Review changes')).activeTabId
  const c = await documentFor(thirdId)
  assert.equal(b.getTitle(), `${p1.name} - Review changes — Copilot CLI Desktop`)
  assert.equal(c.getTitle(), `${p2.name} - Review changes — Copilot CLI Desktop`)
  await invoke(c, 'toolsAction', p2.id, { type: 'add', kind: 'folder' })
  assert.equal((await state()).activeProfileId, p2.id)
  assert.equal((await read(a)).generation, generation, 'other workspace keeps its live terminal')
  const folder = (await project(b)).activeId
  assert.equal((await invoke(b, 'openWorkspaceFolderFile', p1.id, folder, 'note.md')).ok, true)
  assert.equal((await state()).activeProfileId, p2.id, 'opening a file stays local to its document')
  await invoke(win, 'unloadTab', thirdId)
  await waitFor(() => c.isDestroyed(), 'unload closes the document')
  await invoke(win, 'activateTab', first.id)
  await waitFor(() => a.isFocused(), 'return to first workspace')
  let releaseSlowNav = null
  let slowNavArrived = false
  const browserServer = createServer((req, res) => {
    const finish = () => {
      res.setHeader('content-type', 'text/html')
      res.end(`<title>${req.url}</title><body><h1>${req.url}</h1><input id="note"></body>`)
    }
    if (req.url === '/slow') {
      slowNavArrived = true
      const done = () => finish()
      releaseSlowNav = done
      return
    }
    finish()
  })
  await new Promise(resolve => browserServer.listen(0, '127.0.0.1', resolve))
  const browserOrigin = `http://127.0.0.1:${browserServer.address().port}`
  const pages = []
  try {
    for (const [index, w] of [a, b].entries()) {
      await action(w, { type: 'add', kind: 'browser' })
      const tab = (await project(w)).tabs.find(t => t.kind === 'browser')
      assert.ok(!tab.detached && tab.resource, 'document browser docks in its session side panel')
      await until('document.querySelector(".tool-browser-host:not([hidden]) .browser-panel .browser-toolbar")', 'docked BrowserPanel GUI mounts in document window', w.webContents)
      const targetUrl = `${browserOrigin}/doc-${index === 0 ? 'a' : 'b'}`
      const navState = await invoke(w, 'browserNavigate', tab.resource, targetUrl)
      assert.equal(navState.url, targetUrl, 'navigate returns this document page state')
      const wc = webContents.fromId(tab.pageId)
      await waitFor(() => !wc.isLoading() && wc.getURL() === targetUrl, 'document browser loaded ' + targetUrl)
      await waitFor(() => {
        const view = w.contentView.children.find(child => child.webContents?.id === tab.pageId)
        const bounds = view?.getBounds()
        return Boolean(view && view.getVisible() && bounds && bounds.width > 0 && bounds.height > 0)
      }, 'native WebContentsView docked and visible in document window ' + index)
      pages.push(tab)
    }
    assert.notEqual(pages[0].pageId, pages[1].pageId)
    await assert.rejects(action(b, { type: 'select', id: pages[0].id }), /unavailable/)
    await assert.rejects(invoke(b, 'browserState', pages[0].resource), /another window/)
    // Starting Find and element picking in A must survive adding/selecting the launcher's first browser.
    const findBeforeLauncher = await invoke(a, 'browserFind', pages[0].resource, 'doc-a', true, false)
    assert.equal(findBeforeLauncher.find?.query, 'doc-a', 'Find started in A before launcher browser opens')
    const pickBeforeLauncher = invoke(a, 'browserPick', pages[0].resource)
    let pickBeforeLauncherSettled = false
    void pickBeforeLauncher.finally(() => { pickBeforeLauncherSettled = true })
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(pickBeforeLauncherSettled, false, 'pick active in A before launcher browser opens')
    // Open a launcher workspace browser too and verify owner-scoped payload, dialog, action, Find, and pick isolation.
    await action(win, { type: 'add', kind: 'browser' })
    const launcherTab = (await project(win)).tabs.find(t => t.kind === 'browser')
    assert.ok(launcherTab && !launcherTab.detached && launcherTab.resource, 'launcher workspace browser docks in main window')
    await invoke(win, 'browserNavigate', launcherTab.resource, `${browserOrigin}/launcher?marker=workspace`)
    const launcherWc = webContents.fromId(launcherTab.pageId)
    await waitFor(() => !launcherWc.isLoading() && launcherWc.getURL() === `${browserOrigin}/launcher?marker=workspace`, 'launcher browser loaded')
    assert.equal((await invoke(a, 'browserState', pages[0].resource)).find?.query, 'doc-a', 'adding launcher browser does not clear Find in A')
    assert.equal(pickBeforeLauncherSettled, false, 'adding launcher browser does not cancel pick in A')
    await invoke(a, 'browserPickCancel', pages[0].resource)
    assert.equal(await pickBeforeLauncher, null, 'A cancels its pre-launcher pick')
    await invoke(a, 'browserFindStop', pages[0].resource)
    const stateA = await invoke(a, 'browserState', pages[0].resource)
    const stateB = await invoke(b, 'browserState', pages[1].resource)
    const stateL = await invoke(win, 'browserState', launcherTab.resource)
    assert.deepEqual(stateA.pages.map(p => p.id), [pages[0].pageId], 'A state exposes only A pages')
    assert.deepEqual(stateB.pages.map(p => p.id), [pages[1].pageId], 'B state exposes only B pages')
    assert.deepEqual(stateL.pages.map(p => p.id), [launcherTab.pageId], 'launcher state exposes only workspace pages')
    await assert.rejects(invoke(b, 'browserAction', pages[1].resource, `select-page:${pages[0].pageId}`), /Unknown browser page/)
    await assert.rejects(invoke(b, 'browserAction', pages[1].resource, `close-page:${pages[0].pageId}`), /Unknown browser page/)
    // Closing a document page via browserAction must never return another window's state (e.g. launcher's URL/activePageId).
    await action(b, { type: 'add', kind: 'browser' })
    const extraB = (await project(b)).tabs.find(t => t.kind === 'browser' && t.id !== pages[1].id)
    assert.ok(extraB && extraB.resource, 'second browser tab added in B')
    const closeSelfState = await invoke(b, 'browserAction', extraB.resource, `close-page:${extraB.pageId}`)
    assert.notEqual(closeSelfState.activePageId, launcherTab.pageId, 'close-page must not leak launcher activePageId')
    assert.ok(!closeSelfState.url.includes('marker=workspace'), 'close-page must not leak launcher URL')
    assert.ok(!closeSelfState.pages.some(p => p.id === launcherTab.pageId), 'close-page must not leak launcher pages')
    await waitFor(async () => !(await project(b)).tabs.some(t => t.id === extraB.id), 'extra B tab closed')
    await action(b, { type: 'select', id: pages[1].id })
    // Launcher browserAction('new-page') creates a workspace tab and returns its state without throwing.
    const newLauncherPage = await invoke(win, 'browserAction', launcherTab.resource, 'new-page')
    assert.notEqual(newLauncherPage.activePageId, launcherTab.pageId, 'launcher new-page activates the newly created page')
    assert.ok(newLauncherPage.pages.some(p => p.id === newLauncherPage.activePageId), 'launcher new-page includes the new page in pages')
    await waitFor(async () => (await project(win)).tabs.some(t => t.pageId === newLauncherPage.activePageId), 'new launcher tab reconciled')
    const createdLauncherTab = (await project(win)).tabs.find(t => t.pageId === newLauncherPage.activePageId)
    await action(win, { type: 'close', id: createdLauncherTab.id })
    await action(win, { type: 'select', id: launcherTab.id })
    // With two docked browser tabs in A and the second selected, showBrowserInMain preserves that tab and connection,
    // workflow recording captures tab switches, and a pending navigation after promoting a sibling does not leak the promoted URL.
    await action(a, { type: 'add', kind: 'browser' })
    const extraA = (await project(a)).tabs.find(t => t.kind === 'browser' && t.id !== pages[0].id)
    assert.ok(extraA && extraA.pageId, 'second browser tab added in A')
    await invoke(a, 'browserNavigate', extraA.resource, `${browserOrigin}/doc-a-2`)
    await waitFor(() => !webContents.fromId(extraA.pageId).isLoading() && webContents.fromId(extraA.pageId).getURL() === `${browserOrigin}/doc-a-2`, 'extraA loaded')
    assert.equal((await project(a)).activeId, extraA.id)
    await invoke(a, 'showBrowserInMain', first.id)
    assert.equal((await project(a)).activeId, extraA.id, 'showBrowserInMain preserves the active second browser tab in A')
    const connAfterShow = (await invoke(win, 'toolsState')).connections.find(c => c.sessionId === first.id)
    if (connAfterShow?.connected) assert.equal(connAfterShow.pageId, extraA.pageId, 'showBrowserInMain preserves agent target page')
    // Document tab switches are captured in workflow recordings without clicking inside either page.
    await action(a, { type: 'select', id: pages[0].id })
    await waitFor(() => Boolean(a.contentView.children.find(child => child.webContents?.id === pages[0].pageId)?.getVisible()), 'pages[0] visible before recording')
    await invoke(a, 'browserRecordStart', pages[0].resource, { includeText: false, labels: false })
    await action(a, { type: 'select', id: extraA.id })
    await waitFor(() => Boolean(a.contentView.children.find(child => child.webContents?.id === extraA.pageId)?.getVisible()), 'extraA visible during recording')
    await action(a, { type: 'select', id: pages[0].id })
    await waitFor(() => Boolean(a.contentView.children.find(child => child.webContents?.id === pages[0].pageId)?.getVisible()), 'pages[0] visible again during recording')
    const stoppedRec = await invoke(a, 'browserRecordStop', pages[0].resource)
    const reviewedRec = await invoke(a, 'browserRecordReview', pages[0].resource, stoppedRec.id, false)
    const pageSelects = reviewedRec.recording.actions.filter(entry => entry.type === 'page-select').map(entry => entry.pageId)
    assert.deepEqual(pageSelects, [extraA.pageId, pages[0].pageId], `document recording must capture both tab switches: ${JSON.stringify(reviewedRec.recording.actions)}`)
    await invoke(a, 'browserRecordClose', pages[0].resource, stoppedRec.id, true)
    // A pending navigation in document A must not leak a sibling tab's URL after that sibling is promoted and navigated in the launcher.
    slowNavArrived = false
    releaseSlowNav = null
    const pendingNav = invoke(a, 'browserNavigate', pages[0].resource, `${browserOrigin}/slow`)
    await waitFor(() => slowNavArrived && typeof releaseSlowNav === 'function', 'slow navigation reached server')
    await action(a, { type: 'promote', id: extraA.id })
    await waitFor(async () => (await project(win)).tabs.some(t => t.id === extraA.id), 'extraA promoted to launcher')
    await action(win, { type: 'select', id: extraA.id })
    await invoke(win, 'browserNavigate', extraA.resource, `${browserOrigin}/private?marker=promoted-launcher`)
    releaseSlowNav()
    const slowNavState = await pendingNav
    assert.ok(!slowNavState.pages.some(p => p.id === extraA.pageId), 'pending navigation reply must omit promoted tab')
    assert.ok(!JSON.stringify(slowNavState).includes('marker=promoted-launcher'), 'pending navigation reply must not leak promoted tab URL')
    await action(win, { type: 'close', id: extraA.id })
    await action(win, { type: 'select', id: launcherTab.id })
    await invoke(a, 'browserNavigate', pages[0].resource, `${browserOrigin}/doc-a`)
    await waitFor(() => !webContents.fromId(pages[0].pageId).isLoading() && webContents.fromId(pages[0].pageId).getURL() === `${browserOrigin}/doc-a`, 'pages[0] restored to /doc-a')
    // JS dialog in A appears only in A's state, never in B or the launcher.
    const page = webContents.fromId(pages[0].pageId)
    const dialogTrigger = page.executeJavaScript('setTimeout(() => alert("from-doc-a"), 0); void 0')
    await dialogTrigger
    await waitFor(async () => (await invoke(a, 'browserState', pages[0].resource)).dialog?.message === 'from-doc-a', 'dialog visible in A')
    assert.equal((await invoke(b, 'browserState', pages[1].resource)).dialog, undefined, 'A dialog does not leak to B')
    assert.equal((await invoke(win, 'browserState', launcherTab.resource)).dialog, undefined, 'A dialog does not leak to launcher')
    await assert.rejects(invoke(b, 'browserDialog', pages[1].resource, true, pages[0].pageId), /No page dialog/)
    await invoke(a, 'browserDialog', pages[0].resource, true, pages[0].pageId)
    await waitFor(async () => !(await invoke(a, 'browserState', pages[0].resource)).dialog, 'A dialog dismissed')
    // Active element pick in A is not cancelled by hiding B or hiding the launcher panel.
    const pickA = invoke(a, 'browserPick', pages[0].resource)
    let pickSettled = false
    void pickA.finally(() => { pickSettled = true })
    await waitFor(() => !pickSettled, 'pick started in A')
    await action(b, { type: 'visible', visible: false })
    await action(win, { type: 'visible', visible: false })
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(pickSettled, false, 'hiding B and launcher must not cancel pick in A')
    await invoke(a, 'browserPickCancel', pages[0].resource)
    assert.equal(await pickA, null, 'A cancels its own pick')
    await action(b, { type: 'visible', visible: true })
    await action(win, { type: 'close', id: launcherTab.id })

    // Opening Console in document A must not hide document B's docked page.
    await invoke(a, 'browserAction', pages[0].resource, 'view:console')
    await waitFor(() => {
      const viewA = a.contentView.children.find(child => child.webContents?.id === pages[0].pageId)
      const viewB = b.contentView.children.find(child => child.webContents?.id === pages[1].pageId)
      return Boolean(viewA && !viewA.getVisible() && viewB && viewB.getVisible())
    }, 'Console view in A hides A page while leaving B page visible')
    await invoke(a, 'browserAction', pages[0].resource, 'view:page')
    await waitFor(() => Boolean(a.contentView.children.find(child => child.webContents?.id === pages[0].pageId)?.getVisible()), 'A returns to Page view')

    await page.executeJavaScript('document.getElementById("note").value = "docked-a"')
    // Pop out from document A, then click Return to panel in the popup toolbar -> restores full BrowserPanel GUI + live view.
    await clickIn(a, '.tool-browser-host:not([hidden]) [aria-label="Open in window"]')
    await waitFor(async () => (await project(a)).tabs.find(t => t.id === pages[0].id)?.detached === true, 'document browser popped out')
    let popup
    await waitFor(() => (popup = BaseWindow.getAllWindows().find(w => w !== win && w !== a && w !== b && w.contentView.children.some(v => v.webContents?.id === page.id))), 'popup window created')
    const popupToolbar = popup.contentView.children.find(v => v.webContents && v.webContents.id !== page.id).webContents
    await waitFor(() => !popupToolbar.isLoading(), 'popup toolbar ready')
    await popupToolbar.executeJavaScript('document.getElementById("return").form.requestSubmit()')
    await waitFor(() => popup.isDestroyed(), 'Return to panel closes popup window')
    await waitFor(async () => (await project(a)).tabs.find(t => t.id === pages[0].id)?.detached === false, 'tab returned to document panel')
    await until('document.querySelector(".tool-browser-host:not([hidden]) .browser-panel .browser-toolbar") && !document.querySelector(".project-tools-content > button")', 'returned browser renders full BrowserPanel GUI in document window', a.webContents)
    await waitFor(() => {
      const view = a.contentView.children.find(child => child.webContents?.id === page.id)
      const bounds = view?.getBounds()
      return Boolean(view && view.getVisible() && bounds && bounds.width > 0 && bounds.height > 0)
    }, 'returned native WebContentsView reattached and visible in document A')
    assert.equal(await page.executeJavaScript('document.getElementById("note").value'), 'docked-a', 'page DOM state survives pop-out and return')

    // Hiding the document panel hides the view while keeping it attached at a non-zero size for background CLI tests.
    await action(a, { type: 'visible', visible: false })
    await waitFor(() => {
      const view = a.contentView.children.find(child => child.webContents?.id === page.id)
      const bounds = view?.getBounds()
      return Boolean(view && !view.getVisible() && bounds && bounds.width > 0 && bounds.height > 0)
    }, 'hidden document panel keeps view attached at non-zero size for background readiness')
    await action(a, { type: 'visible', visible: true })
    await waitFor(() => Boolean(a.contentView.children.find(child => child.webContents?.id === page.id)?.getVisible()), 'showing panel makes view visible again')

    // Browser shortcut from docked document page targets owning session Git panel.
    await waitFor(() => { page.focus(); return page.isFocused() }, 'focus docked document browser page')
    for (const type of ['keyDown', 'keyUp']) page.sendInputEvent({ type, keyCode: 'G', modifiers: ['control', 'shift'] })
    await until('document.querySelector(".tool-git-host:not([hidden])")', 'browser shortcut targets owning session', a.webContents)
    assert.ok(!(await project(win)).tabs.some(t => t.kind === 'git'))
    assert.ok(!(await project(b)).tabs.some(t => t.kind === 'git'))
    await action(a, { type: 'close', id: (await project(a)).activeId })
    await action(a, { type: 'select', id: pages[0].id })
    await waitFor(() => Boolean(a.contentView.children.find(child => child.webContents?.id === page.id)?.getVisible()), 're-selected docked browser in A')

    // Closing and reopening document A preserves the live browser page (same webContents ID and DOM state).
    await invoke(a, 'browserAction', pages[0].resource, 'view:devtools')
    a.close()
    await waitFor(() => a.isDestroyed(), 'close document A with live docked browser')
    assert.equal(page.isDestroyed(), false, 'closing document window preserves live browser webContents')
    await invoke(win, 'activateTab', first.id)
    a = await documentFor(first.id)
    await until('document.querySelector(".tool-browser-host:not([hidden]) .browser-panel .browser-toolbar")', 'reopened document A mounts BrowserPanel', a.webContents)
    await invoke(a, 'browserAction', pages[0].resource, 'view:page')
    await waitFor(() => Boolean(a.contentView.children.find(child => child.webContents?.id === page.id)?.getVisible()), 'reopened document A reattaches live browser view')
    assert.equal(await page.executeJavaScript('document.getElementById("note").value'), 'docked-a', 'live page state survives document close and reopen')

    // Mode switch Multiple -> Single -> Multiple with DevTools open preserves the same webContents ID and page state.
    await invoke(a, 'browserAction', pages[0].resource, 'view:devtools')
    await mode(false)
    await waitFor(() => a.isDestroyed() && b.isDestroyed(), 'Single document closes document windows')
    assert.equal(page.isDestroyed(), false, 'mode switch to Single preserves browser webContents')
    await until('document.querySelector(".tool-browser-host:not([hidden]) .browser-panel .browser-toolbar")', 'Single document mounts BrowserPanel in main window')
    await mode(true)
    a = await documentFor(first.id)
    b = await documentFor(secondId)
    await invoke(a, 'browserAction', pages[0].resource, 'view:page')
    await waitFor(() => Boolean(a.contentView.children.find(child => child.webContents?.id === page.id)?.getVisible()), 'returning to Multiple documents reattaches browser view')
    assert.equal(await page.executeJavaScript('document.getElementById("note").value'), 'docked-a', 'page state survives round-trip mode switch with DevTools open')

    // Promoting an enrolled document browser tab into an empty launcher sweeps the recording and docks the live page in the launcher.
    await invoke(a, 'browserRecordStart', pages[0].resource, { includeText: false, labels: false })
    assert.equal((await invoke(a, 'browserState', pages[0].resource)).recording?.active?.status, 'recording')
    await action(a, { type: 'promote', id: pages[0].id })
    await until('document.querySelector(".tool-browser-host:not([hidden]) .browser-panel .browser-toolbar")', 'promoted browser docks into empty launcher')
    await waitFor(() => {
      const view = win.contentView.children.find(child => child.webContents?.id === page.id)
      const bounds = view?.getBounds()
      return Boolean(view && view.getVisible() && bounds && bounds.width > 0 && bounds.height > 0)
    }, 'promoted live WebContentsView attaches and displays in launcher')
    const promotedState = await invoke(win, 'browserState', pages[0].resource)
    assert.equal(promotedState.url, `${browserOrigin}/doc-a`)
    assert.equal(promotedState.recording?.active, null, 'promote sweeps the enrolled page out of the session recording')
    assert.equal(await page.executeJavaScript('document.getElementById("note").value'), 'docked-a', 'live page state survives promote into launcher')
    // Switching Single -> Multiple while a workspace browser tab stays selected in the launcher must keep its native view visible without a resize.
    await mode(false)
    await waitFor(() => a.isDestroyed() && b.isDestroyed(), 'Single document closes document windows for workspace-browser check')
    await action(win, { type: 'select', id: pages[0].id })
    await waitFor(() => Boolean(win.contentView.children.find(child => child.webContents?.id === page.id)?.getVisible()), 'workspace browser visible in Single document mode')
    await mode(true)
    a = await documentFor(first.id)
    b = await documentFor(secondId)
    assert.equal((await project(win)).activeId, pages[0].id, 'workspace browser stays selected in launcher after enabling Multiple documents')
    await new Promise(resolve => setTimeout(resolve, 150))
    const workspaceViewAfterMode = win.contentView.children.find(child => child.webContents?.id === page.id)
    assert.ok(workspaceViewAfterMode && workspaceViewAfterMode.getVisible(), 'workspace browser native view stays visible after Single -> Multiple switch without resize')
    const workspaceBoundsAfterMode = workspaceViewAfterMode.getBounds()
    assert.ok(workspaceBoundsAfterMode.width > 0 && workspaceBoundsAfterMode.height > 0, 'workspace browser keeps non-zero bounds after Single -> Multiple switch')
    await action(win, { type: 'close', id: pages[0].id })
    assert.ok((await project(b)).tabs.some(t => t.id === pages[1].id && !t.detached))
    await action(b, { type: 'close', id: pages[1].id })
    console.log('[documents] docked document browsers, isolation, pop-out/return, close/reopen, mode switches and promote verified')
  } finally {
    await new Promise(resolve => browserServer.close(resolve))
  }
  for (const w of [a, b]) {
    await invoke(w, 'openFile', { profileId: p1.id, folder: workspace }, 'note.md')
    await until('document.querySelector(".tool-file-host:not([hidden])")', 'document file', w.webContents)
  }
  const file = (await project(a)).activeId
  assert.notEqual(file, (await project(b)).activeId)
  await action(a, { type: 'pop-out', id: file })
  await waitFor(() => toolWindows().length === 3, 'detached file')
  const detached = toolWindows().find(w => w !== a && w !== b)
  await until('document.querySelector(".tool-window")', 'file window', detached.webContents)
  await run(detached.webContents, `[...document.querySelectorAll('.tool-window-header button')].find(b => b.textContent === 'Return to panel').click()`)
  await waitFor(() => detached.isDestroyed(), 'file returns')
  assert.equal((await project(a)).activeId, file)
  console.log('[documents] private tools, rejected cross-window requests, file return')
  a.close()
  await waitFor(() => a.isDestroyed(), 'close document')
  assert.equal((await state()).tabs.find(t => t.id === first.id).processId, pid)
  assert.equal(toolWindows().length, 1)
  await invoke(win, 'activateTab', first.id)
  let reopened = await documentFor(first.id)
  console.log('[documents] reopened')
  assert.equal((await read(reopened)).generation, generation)
  await action(reopened, { type: 'pop-out', id: terminal.id })
  await waitFor(() => toolWindows().length === 3, 'detached terminal')
  const shell = toolWindows().find(w => w !== reopened && w !== b)
  await until('document.querySelector(".tool-window .xterm-screen")', 'terminal window', shell.webContents)
  assert.equal((await invoke(shell, 'toolWindowState')).promptTarget.id, first.id)
  reopened.close()
  await waitFor(() => reopened.isDestroyed(), 'owner closes with terminal still detached')
  assert.equal((await invoke(shell, 'insertToolPrompt', { tabId: secondId, text: 'WRONG_SESSION' })).result, 'refused')
  assert.equal((await invoke(shell, 'insertToolPrompt', { tabId: first.id, text: 'DOCUMENT_TOOL_CONTEXT' })).result, 'pasted')
  reopened = await documentFor(first.id)
  await until('document.body.innerText.includes("DOCUMENT_TOOL_CONTEXT")', 'pasted into reopened document', reopened.webContents)
  await run(shell.webContents, `[...document.querySelectorAll('.tool-window-header button')].find(b => b.textContent === 'Return to panel').click()`)
  await waitFor(() => shell.isDestroyed(), 'terminal returns')
  assert.equal((await read(reopened)).generation, generation)
  console.log('[documents] tool prompt routed to reopened session')
  execFileSync('git', ['add', 'note.md'], { cwd: workspace })
  await shortcut(reopened, 'G', true)
  const box = 'document.querySelector(\'.tool-git-host:not([hidden]) [aria-label="Commit message"]\')'
  await until(box, 'Git commit message', reopened.webContents)
  const gitToggle = 'document.querySelector(".session-window .session-git-toggle")'
  await until(`${gitToggle}?.getAttribute('aria-label') === 'Hide Git panel'`, 'Git button reflects shortcut', reopened.webContents)
  await run(reopened.webContents, `${gitToggle}.click()`)
  await until(`${gitToggle}.getAttribute('aria-pressed') === 'false'`, 'hide Git from toolbar', reopened.webContents)
  await run(reopened.webContents, `${gitToggle}.click()`)
  await until(`${gitToggle}.getAttribute('aria-pressed') === 'true' && ${box}`, 'reopen Git from toolbar', reopened.webContents)
  console.log('[documents] Git ready')
  const typeDraft = text => `const input=${box};Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,${JSON.stringify(text)});input.dispatchEvent(new Event('input',{bubbles:true}))`
  // A workspace terminal stays mounted in the launcher through both switches.
  await action(win, { type: 'add', kind: 'local' })
  const shared = (await project(win)).activeId
  const sharedScreen = `document.querySelector('#tool-content-${shared} .xterm-screen')`
  await until(sharedScreen, 'shared terminal mounted')
  await ui(`window.sharedScreen = ${sharedScreen}; true`)
  await run(reopened.webContents, `(() => {${typeDraft('my unsaved draft')}})()`)
  await writeFile(join(directory, 'document.png'), (await reopened.webContents.capturePage()).toPNG())
  await mode(false)
  await waitFor(() => toolWindows().length === 0, 'all docked')
  await invoke(win, 'activateTab', first.id)
  await until(`${box}?.value === 'my unsaved draft'`, 'draft returned to launcher')
  assert.equal(await ui(`window.sharedScreen === ${sharedScreen}`), true)
  assert.equal((await read(win)).generation, generation)
  assert.equal((await state()).tabs.find(t => t.id === first.id).processId, pid)
  await mode(true)
  const again = await documentFor(first.id)
  await until(`${box}?.value === 'my unsaved draft'`, 'draft transferred to session', again.webContents)
  assert.equal(await ui(`window.sharedScreen === ${sharedScreen}`), true)
  await action(win, { type: 'close', id: shared })
  const unloading = await documentFor(secondId)
  await action(unloading, { type: 'add', kind: 'git' })
  await until(box, 'second Git tab', unloading.webContents)
  await run(unloading.webContents, `(() => {${typeDraft('saved by unload')}})()`)
  // Sleep, right after Restart in the toolbar, unloads the session from its own window.
  const sleepSel = '.session-window .session-restart + button.session-sleep'
  await until(`document.querySelector(${JSON.stringify(sleepSel)})?.disabled === false`, 'Sleep button beside Restart', unloading.webContents)
  await writeFile(join(directory, 'sleep-button.png'), (await unloading.webContents.capturePage()).toPNG())
  await clickIn(unloading, sleepSel)
  await waitFor(() => unloading.isDestroyed(), 'Sleep closes document with Git')
  const asleep = (await state()).tabs.find(t => t.id === secondId)
  assert.equal(asleep.status, 'dormant')
  assert.equal(asleep.processId, null)
  await invoke(win, 'activateTab', secondId)
  let sleeping
  await waitFor(async () => {
    for (const window of toolWindows()) {
      if (!window.webContents.isLoading() && (await invoke(window, 'getState')).windowSessionId === secondId) { sleeping = window; return true }
    }
  }, 'selecting the sleeping session opens its window')
  const resumeLabel = asleep.lastSessionId === null ? 'Start session' : 'Resume session'
  await until(`[...document.querySelectorAll('.session-window .primary-button')].some(b => b.textContent === '${resumeLabel}')`, 'sleeping session offers ' + resumeLabel, sleeping.webContents)
  assert.equal(await run(sleeping.webContents, 'document.querySelector(".session-sleep")'), null, 'a sleeping session has no Sleep button')
  assert.equal((await state()).tabs.find(t => t.id === secondId).status, 'dormant', 'selecting it does not start it')
  await invoke(win, 'restartTab', secondId)
  const other = await documentFor(secondId)
  await until(`${box}?.value === 'saved by unload'`, 'unload preserves Git draft', other.webContents)
  console.log('[documents] shared terminal stays mounted and Git survives unload')
  other.webContents.forcefullyCrashRenderer()
  await waitFor(() => other.isDestroyed(), 'crash closes the window')
  await invoke(win, 'unloadTab', secondId)
  assert.equal(toolWindows().length, 1)
  await action(again, { type: 'close', id: terminal.id })
  // A closed workspace Git tab retains its own draft. It must not overwrite an incoming session tab,
  // including when tools-changed renders before the promote IPC reply resolves.
  for (const [index, message] of ['first moved draft', 'second moved draft'].entries()) {
    const id = (await project(again)).activeId
    const holdReply = index === 1
    const originalAction = ProjectToolService.prototype.action
    let releasePromote
    let promoteReplyHeld = false
    if (holdReply) {
      const holdPromise = new Promise(resolve => { releasePromote = resolve })
      ProjectToolService.prototype.action = async function (profileId, request, actor) {
        const result = await originalAction.call(this, profileId, request, actor)
        if (request?.type === 'promote' && request.id === id) {
          promoteReplyHeld = true
          await holdPromise
        }
        return result
      }
    }
    try {
      await run(again.webContents, `(() => {
        ${typeDraft(message)}
        document.querySelector('[title="Move this tab to the shared workspace"]').click()
      })()`)
      await until(`${box}?.value === ${JSON.stringify(message)}`, 'latest edit transfers to workspace')
      assert.equal((await project(win)).activeId, id)
      assert.ok(Object.values((await invoke(win, 'gitDraftsRead', p1.id, id)).messages).includes(message))
      assert.ok(!(await project(again)).tabs.some(tab => tab.kind === 'git'))
      if (holdReply) {
        await waitFor(() => promoteReplyHeld, 'promote IPC reply held after tools-changed')
        await waitFor(async () => await run(again.webContents, `(() => {
          const hosts = [...document.querySelectorAll('.tool-git-host')]
          return hosts.length === 1 && hosts[0].hidden === true
        })()`), 'departing Git host hidden while promote reply is still pending', again.webContents)
        releasePromote()
        await waitFor(async () => (await run(again.webContents, 'document.querySelectorAll(".tool-git-host").length')) === 0, 'moved Git view removed after held reply resolves', again.webContents)
      }
      await action(again, { type: 'add', kind: 'git' })
      await until(box, 'new session Git tab', again.webContents)
      assert.equal(await run(again.webContents, box + '.value'), '', 'a moved draft belongs only to the workspace')
      await action(win, { type: 'close', id })
      await until(`!${box}`, 'workspace Git tab closed')
    } finally {
      ProjectToolService.prototype.action = originalAction
      releasePromote?.()
    }
  }
  await shortcut(again, 'W')
  await waitFor(() => again.isDestroyed(), 'close shortcut closes the window')
  assert.equal((await state()).tabs.find(t => t.id === first.id).processId, pid)

  // ---- Close session button in multiple-document session windows ----------------------------------------
  const pressIn = (window, keyCode) => {
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode })
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode })
  }

  const closeConfirmId = (await invoke(win, 'createTab', null, p1.id, 'Close confirm doc')).activeTabId
  const closeConfirmWin = await documentFor(closeConfirmId)
  const closeBtnSel = `.session-window button.session-close[data-close-session-id="${closeConfirmId}"]`
  await until(`document.querySelector(${JSON.stringify(closeBtnSel)})`, 'Close session button shown in document window', closeConfirmWin.webContents)
  assert.equal(await run(closeConfirmWin.webContents, `document.querySelector(${JSON.stringify(closeBtnSel)}).textContent`), '×')
  closeConfirmWin.focus()
  await waitFor(() => closeConfirmWin.isFocused(), 'focus close-confirm document')

  // Normal click opens confirmation dialog with the Shift+click hint; Escape and Cancel restore focus.
  await clickIn(closeConfirmWin, closeBtnSel)
  await until('document.querySelector(".close-session-dialog")', 'Close session opens confirmation dialog', closeConfirmWin.webContents)
  assert.match(
    await run(closeConfirmWin.webContents, 'document.querySelector(".close-session-dialog .fork-hint").textContent'),
    /Hold Shift while clicking × to skip this confirmation\./,
  )
  assert.equal(await run(closeConfirmWin.webContents, 'document.activeElement?.textContent'), 'Cancel')
  pressIn(closeConfirmWin, 'Escape')
  await until('!document.querySelector(".close-session-dialog")', 'Escape dismisses confirmation', closeConfirmWin.webContents)
  await until(`document.activeElement?.getAttribute("data-close-session-id") === ${JSON.stringify(closeConfirmId)}`, 'Escape restores focus to Close session button', closeConfirmWin.webContents)

  await clickIn(closeConfirmWin, closeBtnSel)
  await until('document.querySelector(".close-session-dialog")', 'reopen confirmation for Cancel', closeConfirmWin.webContents)
  await clickIn(closeConfirmWin, '.close-session-dialog .input-dialog-actions button:first-child')
  await until('!document.querySelector(".close-session-dialog")', 'Cancel dismisses confirmation', closeConfirmWin.webContents)
  await until(`document.activeElement?.getAttribute("data-close-session-id") === ${JSON.stringify(closeConfirmId)}`, 'Cancel restores focus to Close session button', closeConfirmWin.webContents)

  // beforeunload Stay keeps the session open, dismisses the dialog, and restores focus to Close session.
  const origReleaseSession = ProjectToolService.prototype.releaseSession
  let vetoOnce = true
  ProjectToolService.prototype.releaseSession = async function (sessionId, unload) {
    if (vetoOnce && sessionId === closeConfirmId && !unload) {
      vetoOnce = false
      return null
    }
    return origReleaseSession.call(this, sessionId, unload)
  }
  try {
    await clickIn(closeConfirmWin, closeBtnSel)
    await until('document.querySelector(".close-session-dialog")', 'reopen confirmation for Stay check', closeConfirmWin.webContents)
    await clickIn(closeConfirmWin, '.close-session-dialog button.danger-button')
    await until('!document.querySelector(".close-session-dialog")', 'Stay clears confirmation dialog', closeConfirmWin.webContents)
    assert.equal(closeConfirmWin.isDestroyed(), false, 'Stay keeps document window open')
    assert.ok((await state()).tabs.some(t => t.id === closeConfirmId), 'Stay keeps session open')
    await until(`document.activeElement?.getAttribute("data-close-session-id") === ${JSON.stringify(closeConfirmId)}`, 'Stay restores focus to Close session button', closeConfirmWin.webContents)
  } finally {
    ProjectToolService.prototype.releaseSession = origReleaseSession
  }

  // Confirming Close session stops the session and destroys the window.
  await clickIn(closeConfirmWin, closeBtnSel)
  await until('document.querySelector(".close-session-dialog")', 'reopen confirmation to close session', closeConfirmWin.webContents)
  await clickIn(closeConfirmWin, '.close-session-dialog button.danger-button')
  await waitFor(() => closeConfirmWin.isDestroyed(), 'confirmed close destroys document window')
  await waitFor(async () => !(await state()).tabs.some(t => t.id === closeConfirmId), 'confirmed close removes session tab')

  // Shift+pointer click closes directly without opening confirmation.
  const closeShiftId = (await invoke(win, 'createTab', null, p1.id, 'Close shift doc')).activeTabId
  const closeShiftWin = await documentFor(closeShiftId)
  const shiftBtnSel = `.session-window button.session-close[data-close-session-id="${closeShiftId}"]`
  await until(`document.querySelector(${JSON.stringify(shiftBtnSel)})`, 'Close session button shown for Shift+click tab', closeShiftWin.webContents)
  closeShiftWin.focus()
  await waitFor(() => closeShiftWin.isFocused(), 'focus shift-close document')
  await clickIn(closeShiftWin, shiftBtnSel, ['shift'])
  await waitFor(() => closeShiftWin.isDestroyed(), 'Shift+click closes document window directly')
  await waitFor(async () => !(await state()).tabs.some(t => t.id === closeShiftId), 'Shift+click removes session tab')

  // Destroyed-sender summary-save notice is visible in the launcher OperationError banner even when Tasks is closed.
  assert.equal(await ui('Boolean(document.querySelector(".workflow-tasks[open]"))'), false, 'Tasks details starts closed')
  win.webContents.send('desktop:tool-window-notice', 'The session closed, but its summary could not be saved.')
  await until('document.querySelector(".session-operation-error")?.textContent.includes("summary could not be saved")', 'launcher displays visible alert for destroyed-window summary save failure')
  await ui('document.querySelector(".session-operation-error button")?.click()')
  await until('!document.querySelector(".session-operation-error")', 'launcher alert can be dismissed')
  console.log('[documents] Close session button (confirm, Stay focus, Shift+click, launcher alert) verified')

  await mode(false)
  console.log('[documents] PASS: same CLI, tool PTY and Git draft, crash, unload and mode switches', directory)
}
