import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
const out = resolve('test-results/browser-popout-panel')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
if (!process.versions.electron) {
  await mkdir(out, { recursive: true })
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { env, stdio: 'inherit', windowsHide: true })
  const timer = setTimeout(() => child.kill(), 180_000)
  try { assert.equal(await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) }), 0) }
  finally { clearTimeout(timer) }
} else {
  const { app, BaseWindow, BrowserWindow, webContents } = await import('electron')
  const directory = join(out, `run-${Date.now()}`)
  app.setPath('userData', join(directory, 'userdata'))
  void run().catch(error => { console.error(error); app.exit(1) })
  async function run() {
    await mkdir(join(directory, 'userdata'), { recursive: true })
    await mkdir(join(directory, 'copilot-home'), { recursive: true })
    process.env.COPILOT_HOME = join(directory, 'copilot-home')
    process.env.COPILOT_DISABLE_KEYTAR = '1'
    const workspace = join(directory, 'workspace'); await mkdir(workspace)
    execFileSync('git', ['init', '-q'], { cwd: workspace, stdio: 'pipe' })
    await writeFile(join(workspace, 'a.txt'), 'tab lifecycle fixture\n')
    execFileSync('git', ['add', 'a.txt'], { cwd: workspace, stdio: 'pipe' })
    const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
    const p1 = createWorkspaceProfile(workspace), p2 = createWorkspaceProfile(directory)
    p1.tabs = [{ title: p1.name, lastSessionId: null }]
    await writeDesktopConfig(join(directory, 'userdata', 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG, profiles: [p1, p2], activeProfileId: p1.id,
      closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false })
    const pageRequests = []
    let finishPendingAddress
    const server = createServer((request, response) => {
      if (request.url === '/broken') { request.socket.destroy(); return }
      if (request.url === '/address-redirect') { response.writeHead(302, { location: '/address-landed' }).end(); return }
      if (request.url === '/address-pending') {
        finishPendingAddress = () => response.writeHead(302, { location: '/address-after-pending' }).end()
        return
      }
      if (request.url === '/popout') pageRequests.push(request.headers['cache-control'] ?? '')
      response.setHeader('content-type', 'text/html')
      response.end(`<title>${request.url}</title><body style="background:#eef2f6;padding:20px;font-family:sans-serif"><h1>${request.url}</h1><input id="note" placeholder="Your page state stays here">
        ${request.url === '/address-after-pending' ? '<a id="address-link" href="/address-by-link">Follow link</a>' : ''}</body>`)
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = `http://127.0.0.1:${server.address().port}`
    const { projectTools } = await import('../dist/src/main/main.js')
    await app.whenReady()
    let win
    for (let index = 0; index < 150 && !win; index++) { win = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('index.html')); if (!win) await delay(100) }
    assert.ok(win)
    win.setContentSize(1500, 900)
    const ui = code => win.webContents.executeJavaScript(code).catch(error => { throw new Error(`${error}\n${code}`) })
    const until = async (code, label) => {
      const end = Date.now() + 20_000
      while (Date.now() < end) { if (await ui(`Boolean(${code})`)) return; await delay(30) }
      await writeFile(join(out, 'failure.png'), (await win.webContents.capturePage()).toPNG())
      throw new Error(`Timed out: ${label}\n${await ui('document.body.innerText')}`)
    }
    const click = selector => ui(`document.querySelector(${JSON.stringify(selector)}).click()`)
    const dockedPanel = '.tool-browser-host:not([hidden]) .browser-panel'
    const openInWindow = `${dockedPanel} [aria-label="Open in window"]`
    const more = `${dockedPanel} [aria-label="More browser controls"]`
    const press = keyCode => {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode })
      if (keyCode === 'Return') win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' })
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode })
    }
    const pointerClick = async selector => {
      const point = await ui(`(() => {
        const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return {x:Math.round(box.x + box.width / 2), y:Math.round(box.y + box.height / 2)};
      })()`)
      win.focus()
      win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
      win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
    }
    const state = () => ui('window.copilotDesktop.toolsState()')
    const toolbarAppearance = (selector = '.browser-toolbar') => {
      const row = document.querySelector(selector)
      return [...row.querySelectorAll('input, button')].map(control => {
        const label = control.getAttribute('aria-label')
        const style = getComputedStyle(control)
        return { label: ['Open in window', 'Return to panel'].includes(label) ? 'Move page' : label,
          height: control.getBoundingClientRect().height, color: style.color, border: style.borderRadius }
      })
    }
    const appearance = (evaluate, selector) => evaluate(`(${toolbarAppearance.toString()})(${JSON.stringify(selector)})`)
    const clickToolbar = async (host, toolbar, selector) => {
      host.focus(); toolbar.focus()
      const focusDeadline = Date.now() + 5000
      while (!host.isFocused() || !toolbar.isFocused()) {
        assert.ok(Date.now() < focusDeadline, `window toolbar receives focus before clicking ${selector}`)
        await delay(30)
      }
      const point = await toolbar.executeJavaScript(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`)
      toolbar.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
      toolbar.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
    }
    const toolbarKey = (toolbar, keyCode) => {
      toolbar.sendInputEvent({ type: 'keyDown', keyCode })
      if (keyCode === 'Return') toolbar.sendInputEvent({ type: 'char', keyCode: '\r' })
      toolbar.sendInputEvent({ type: 'keyUp', keyCode })
    }
    await until('document.querySelector(".session-pane")', 'initial CLI tab')
    await ui('(async()=>{for(const tab of (await window.copilotDesktop.getState()).tabs) await window.copilotDesktop.unloadTab(tab.id)})()')
    const current = async () => (await state()).projects.find(project => project.profileId === p1.id)
    try {
      const addressField = `${dockedPanel} [aria-label="Web app URL"]`
      const addressIs = value => `document.querySelector(${JSON.stringify(addressField)})?.value === ${JSON.stringify(value)}`
      const editAddress = async value => {
        win.focus(); win.webContents.focus()
        await ui(`(() => { const field = document.querySelector(${JSON.stringify(addressField)}); field.focus(); field.select() })()`)
        await win.webContents.insertText(value)
        await until(addressIs(value), 'the docked address receives text')
      }
      await ui(`window.copilotDesktop.toolsAction(${JSON.stringify(p1.id)}, {type:'add',kind:'browser',url:${JSON.stringify(address+'/address-start')}})`)
      await until(addressIs(address + '/address-start'), 'the address test page is open')
      const addressTab = (await current()).tabs.find(tab => tab.kind === 'browser')
      await editAddress(address + '/address-redirect')
      await pointerClick(`${dockedPanel} [aria-label="Go"]`)
      await until(addressIs(address + '/address-landed'), 'Go shows the final URL after a redirect')
      await editAddress(address + '/address-pending')
      press('Return')
      const pendingDeadline = Date.now() + 15_000
      while (!finishPendingAddress) { assert.ok(Date.now() < pendingDeadline, 'address submission is in flight'); await delay(30) }
      const newerDraft = address + '/next-draft'
      await editAddress(newerDraft)
      finishPendingAddress()
      const settledDeadline = Date.now() + 15_000
      const addressPage = webContents.fromId(addressTab.pageId)
      while (addressPage.isLoading() || addressPage.getURL() !== address + '/address-after-pending') {
        assert.ok(Date.now() < settledDeadline, 'the earlier submission finishes'); await delay(30)
      }
      await until(`document.querySelector(${JSON.stringify(`${dockedPanel} .browser-toolbar`)})?.dataset.loading !== 'true'`, 'the docked toolbar observes completion')
      assert.equal(await ui(addressIs(newerDraft)), true, 'an earlier navigation cannot overwrite a newer draft')
      addressPage.focus()
      await addressPage.executeJavaScript('document.getElementById("address-link").click()')
      await until(addressIs(address + '/address-by-link'), 'following a link replaces the abandoned draft with the current URL')
      await editAddress('file:///refused')
      press('Return')
      await until(`document.querySelector(${JSON.stringify(`${dockedPanel} .browser-error`)})?.textContent.includes('HTTP')`, 'the docked panel reports a refused address')
      assert.equal(await ui(addressIs('file:///refused')), true, 'a refused address stays available for correction')
      await pointerClick(`${dockedPanel} [aria-label="Reload browser"]`)
      await until(addressIs(address + '/address-by-link'), 'reload restores the current address after a refusal')
      await ui(`window.copilotDesktop.toolsAction(${JSON.stringify(p1.id)}, {type:'close',id:${JSON.stringify(addressTab.id)}})`)
      await ui(`window.copilotDesktop.toolsAction(${JSON.stringify(p1.id)}, {type:'add',kind:'browser',url:${JSON.stringify(address+'/popout')}})`)
      await until(`document.querySelector(${JSON.stringify(openInWindow)}) !== null`, 'initial open button')
      const tab=(await current()).tabs.find(t=>t.kind==='browser')
      const page=webContents.fromId(tab.pageId)
      const loaded = Date.now() + 20_000
      while(page.isLoading() || !page.getURL().endsWith('/popout')) { assert.ok(Date.now() < loaded); await delay(30) }
      const dockedPage = win.contentView.children.find(view => view.webContents?.id === page.id)
      assert.ok(dockedPage)
      const toolbarLayout = () => ui(`(() => {
        const bar = document.querySelector(${JSON.stringify(`${dockedPanel} .browser-toolbar`)});
        return { width: bar.clientWidth, scrollWidth: bar.scrollWidth, height: bar.getBoundingClientRect().height,
          address: bar.querySelector('input').getBoundingClientRect().width,
          rows: new Set(Array.from(bar.querySelectorAll('button'), button => button.offsetTop)).size };
      })()`)
      const checkRow = async width => {
        const layout = await toolbarLayout()
        assert.equal(layout.width, width, 'docked width')
        assert.equal(layout.rows, 1, 'toolbar buttons share one row')
        assert.ok(layout.height <= 40, 'toolbar fits within the detached row height')
        assert.ok(layout.address >= 64, 'address is usable')
        assert.ok(layout.scrollWidth <= layout.width, 'toolbar fits without horizontal overflow')
      }
      await checkRow(420)
      // A long name must leave the activity visible and the actual tab button clickable.
      const tools = projectTools()
      const longName = 'Browser with a long label '.repeat(4).trim()
      const button = `[role="tab"][data-tab-id="${tab.id}"]`
      await until(`document.querySelector('${button}').title.endsWith('/popout')`, 'page title reaches the strip')
      const originalTitle = await ui(`document.querySelector('${button}').title`)
      const tabWidth = () => ui(`document.querySelector('${button}').getBoundingClientRect().width`)
      const idleWidth = await tabWidth()
      await tools.action(p1.id, { type: 'metadata', id: tab.id, label: longName })
      await until(`document.querySelector('${button}').title.endsWith(${JSON.stringify(longName)})`, 'tab renamed')
      await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
      const idleTitle = await ui(`document.querySelector('${button}').title`)
      const beforeTestBounds = dockedPage.getBounds()
      const browser = tools.resource(tab.resource).browser
      const running = browser.reader.test({ description: 'Wait for a manual stop', expected: 'Stopped',
        steps: [{ action: 'waitFor', selector: '#never', condition: 'visible' }, { action: 'assert', selector: '#note', condition: 'visible' }],
      }, new AbortController().signal)
      await until(`document.querySelector('${button} .browser-test-badge')`, 'docked test badge appears')
      const badge = await ui(`(() => {
        const tab = document.querySelector('${button}'), icon = tab.querySelector('.browser-test-badge')
        const rect = icon.getBoundingClientRect()
        return { name: tab.getAttribute('aria-label'), title: tab.title, visible: icon.checkVisibility() && rect.width > 0,
          target: document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === tab,
          label: tab.querySelector('.tab-label').textContent }
      })()`)
      assert.deepEqual(badge, { name: idleTitle + ' — Agent test running', title: idleTitle + ' — Agent test running',
        visible: true, target: true, label: idleTitle })
      await until(`document.querySelector('.browser-footer-status button')?.textContent === 'Stop test'`, 'Stop stays available')
      assert.deepEqual(dockedPage.getBounds(), beforeTestBounds, 'the badge leaves the native viewport alone')
      await writeFile(join(directory, 'running-test.png'), (await win.webContents.capturePage()).toPNG())
      await tools.action(p1.id, { type: 'metadata', id: tab.id, label: '' })
      await until(`document.querySelector('${button}').title === ${JSON.stringify(originalTitle + ' — Agent test running')}`, 'renaming preserves activity')
      assert.equal(await tabWidth(), idleWidth, 'a short tab keeps its width when the badge appears')
      await click('.browser-footer-status button')
      assert.equal((await running).stop.reason, 'user-stopped')
      await until(`document.querySelector('${button}').title === ${JSON.stringify(originalTitle)} && !document.querySelector('${button} .browser-test-badge')`, 'idle name restored')
      await until('document.querySelector(".browser-test-report")', 'Stop preserves the last report')
      const panelAppearance = await appearance(ui, `${dockedPanel} .browser-toolbar`)
      await writeFile(join(directory, 'docked-toolbar.png'), (await win.webContents.capturePage()).toPNG())
      await ui('document.querySelector(\'[aria-label="Resize tools panel"]\').focus()')
      press('Home')
      await until('document.querySelector(\'[aria-label="Resize tools panel"]\')?.getAttribute("aria-valuenow") === "320"', 'minimum width')
      await checkRow(320)
      win.setContentSize(1500, 480)
      await writeFile(join(directory, 'docked-toolbar-narrow.png'), (await win.webContents.capturePage()).toPNG())

      const controlsOpen = `document.querySelector(${JSON.stringify(more)})?.getAttribute('aria-expanded') === 'true'`
      await pointerClick(more)
      await until(controlsOpen, 'More opens via pointer')
      const openControls = `${dockedPanel} .browser-controls:not([hidden])`
      // More controls scroll when the window is short: bring Browser settings into view as a user would.
      await ui(`document.querySelector(${JSON.stringify(`${openControls} .browser-settings summary`)}).scrollIntoView({ block: 'nearest' })`)
      await pointerClick(`${openControls} .browser-settings summary`)
      await until(`Boolean(document.querySelector(${JSON.stringify(`${openControls} .browser-settings[open] select`)}))`, 'Browser settings stays accessible')
      const resized = Date.now() + 5000
      const zoom = win.webContents.getZoomFactor()
      while (true) {
        const layout = await ui(`(() => {
          const menu = document.querySelector(${JSON.stringify(openControls)}).getBoundingClientRect();
          const viewport = document.querySelector('.browser-viewport').getBoundingClientRect();
          return {menuBottom: menu.bottom, viewportTop: viewport.top, viewportHeight: viewport.height};
        })()`)
        const bounds = dockedPage.getBounds()
        if (dockedPage.getVisible() && bounds.height > 0 && bounds.y === Math.round(layout.viewportTop * zoom)
          && bounds.y >= Math.round(layout.menuBottom * zoom)) break
        assert.ok(Date.now() < resized, `native page stays visible below the controls: ${JSON.stringify({layout, bounds, zoom})}`)
        await delay(30)
      }
      await pointerClick(`${openControls} [aria-label="Select element to add to the prompt"]`)
      await until('document.body.innerText.includes("Click an element in the page")', 'picker started from More')
      await pointerClick(more)
      await until(controlsOpen, 'More opens during a pick')
      await pointerClick(more)
      await until(`!(${controlsOpen}) && document.body.innerText.includes("Click an element in the page")`, 'disclosure does not cancel picking')
      await pointerClick(more)
      await until(controlsOpen, 'More reopens during a pick')
      await until('document.activeElement.getAttribute("aria-label") === "More browser controls"', 'More has focus during picking')
      press('Escape')
      await until(`!(${controlsOpen}) && !document.body.innerText.includes("Click an element in the page")`, 'Escape dismisses More and cancels the active pick')

      win.webContents.focus()
      await ui(`document.querySelector(${JSON.stringify(more)}).focus()`)
      assert.equal(await ui('document.activeElement.getAttribute("aria-label")'), 'More browser controls')
      press('Return')
      await until(controlsOpen, 'keyboard opens More')
      press('Tab')
      await until('document.activeElement.textContent === "Page"', 'keyboard reaches Page choice')
      press('Tab')
      await until('document.activeElement.textContent === "Console"', 'keyboard reaches Console choice')
      press('Return')
      const returnToPage = `${dockedPanel} [aria-label="Return to Page"]`
      await until(`!(${controlsOpen}) && document.querySelector(${JSON.stringify(returnToPage)})`, 'keyboard switches views and closes More')
      assert.equal(await ui('document.activeElement.getAttribute("aria-label")'), 'More browser controls', 'focus returns to More')
      await pointerClick(returnToPage)
      await until(`document.querySelector(${JSON.stringify(`${dockedPanel} [aria-label="DevTools / Overrides"]`)}) !== null`, 'one click returns from Console to the page')
      win.setContentSize(1500, 900)
      await page.executeJavaScript(`document.querySelector('#note').value='Preserve my page'`)
      for(let cycle=0;cycle<4;cycle++) {
        await pointerClick(openInWindow)
        // Chrome model: the page leaves the strip and the panel moves to a docked tab, or stays open and blank.
        await until('!document.querySelector(".workspace-tabbar-host").innerText.includes("/popout")', 'popped-out page leaves the strip')
        await delay(150)
        assert.notEqual((await current()).activeId, tab.id, 'the panel never selects a windowed page')
        assert.equal((await current()).tabs.find(t=>t.id===tab.id).detached, true)
        if (cycle === 3) await until('document.querySelector(".tool-git-host:not([hidden])")', 'panel moves to the Git tab')
        else await until('document.querySelector(".workspace-tools:not([hidden]) .tool-empty-panel")?.innerText.includes("No tabs")', 'nothing docked leaves a blank panel')
        assert.equal(await ui(`Boolean(document.querySelector(${JSON.stringify(dockedPanel)}))`), false, 'no dead browser placeholder')
        assert.equal(await page.executeJavaScript(`document.querySelector('#note').value`),'Preserve my page')
        const popup = BaseWindow.getAllWindows().find(window => window.id !== win.id && window.contentView.children.some(view => view.webContents?.id === page.id))
        assert.ok(popup, 'page is in its own window')
        const toolbar = popup.contentView.children.find(view => view.webContents && view.webContents.id !== page.id)?.webContents
        assert.ok(toolbar, 'popup has its own app-owned return toolbar')
        if (cycle === 0) {
          // Choosing a windowed page raises its window, restoring it when minimized, and leaves the panel alone.
          popup.minimize()
          const down = Date.now() + 5000
          while (!popup.isMinimized()) { assert.ok(Date.now() < down); await delay(30) }
          await ui(`window.copilotDesktop.toolsAction(${JSON.stringify(p1.id)},{type:'select',id:${JSON.stringify(tab.id)}})`)
          const up = Date.now() + 5000
          while (popup.isMinimized()) { assert.ok(Date.now() < up, 'minimized window restored'); await delay(30) }
          assert.equal((await current()).activeId, null)
        }
        const ready = Date.now() + 20_000
        while (toolbar.isLoading()) { assert.ok(Date.now() < ready); await delay(30) }
        assert.equal(await toolbar.executeJavaScript('document.querySelector("#return").getAttribute("aria-label")'), 'Return to panel')
        assert.deepEqual(await appearance(code => toolbar.executeJavaScript(code)), panelAppearance, 'the detached page has the panel toolbar')
        assert.equal(await toolbar.executeJavaScript('typeof window.copilotDesktop'), 'undefined', 'remote browser controls receive no desktop bridge')
        let stoppedReview = null
        if (cycle === 0) {
          // Record and Stop from the page's own window, with no Browser tab docked: the review shows in that window, and
          // also waits in the panel after Return to panel.
          const resource = `tool:${tab.id}`
          const shown = id => toolbar.executeJavaScript(`!document.getElementById(${JSON.stringify(id)}).hidden`)
          const press = id => clickToolbar(popup, toolbar, `#${id}`)
          const waitFor = async (test, label) => { const end = Date.now() + 15_000; while (!await test()) { assert.ok(Date.now() < end, label); await delay(30) } }
          const recordingOf = async () => (await ui(`window.copilotDesktop.browserState(${JSON.stringify(resource)})`)).recording
          await waitFor(() => shown('record-form'), 'the page window offers Record')
          assert.equal(await shown('stop-form'), false)
          await press('more')
          await waitFor(() => toolbar.executeJavaScript('document.getElementById("record").checkVisibility()'), 'More reveals Record')
          await press('record')
          await waitFor(() => shown('stop-form'), 'Record in the page window starts recording')
          assert.equal(await shown('record-form'), false)
          assert.equal(await toolbar.executeJavaScript('document.getElementById("rec").textContent'), 'REC')
          assert.equal((await recordingOf())?.active?.status, 'recording', "the page window's recording is its tab's")
          // At the smallest page window, Return to panel stays in view while recording.
          const size = popup.getContentSize()
          popup.setContentSize(200, size[1])
          await delay(150)
          const edge = await toolbar.executeJavaScript(`(() => {
            const right = id => document.getElementById(id).getBoundingClientRect().right
            return { return: right('return'), stop: right('stop'), more: right('more'), width: innerWidth,
              address: document.getElementById('address').getBoundingClientRect().width }
          })()`)
          assert.ok(edge.return <= edge.width && edge.stop <= edge.width && edge.more <= edge.width && edge.address >= 32,
            `Return, Stop, More and the address fit a 200px window: ${JSON.stringify(edge)}`)
          popup.setContentSize(size[0], size[1])
          await delay(100)
          await page.executeJavaScript(`document.querySelector('#note').focus()`)
          await press('stop')
          await waitFor(() => shown('record-form'), 'Stop in the page window ends the recording')
          await waitFor(() => shown('review'), 'the page window shows the review of its Stop')
          stoppedReview = (await recordingOf())?.review
          assert.ok(stoppedReview && !(await recordingOf()).active, 'the stopped recording waits for review')
          assert.equal(await toolbar.executeJavaScript('document.getElementById("review-name").value'), stoppedReview.name)
          assert.equal(await shown('notice'), false, 'no notice points elsewhere')
          const reviewBox = await toolbar.executeJavaScript(`(() => {
            const box = id => { const r = document.getElementById(id).getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height } }
            return { review: box('review'), actions: box('review-discard'), timeline: box('review-timeline'), height: innerHeight }
          })()`)
          assert.ok(reviewBox.actions.bottom <= reviewBox.height && reviewBox.timeline.height > 0, `the review fits its region: ${JSON.stringify(reviewBox)}`)
        }
        popup.setContentSize(760, 530)
        await delay(100)
        const bounds = popup.contentView.children.find(view => view.webContents?.id === page.id).getBounds()
        const [popupWidth, popupHeight] = popup.getContentSize()
        // The window's review takes a fixed region below the toolbar while it waits.
        const top = stoppedReview ? 40 + 240 : 40
        assert.deepEqual(bounds, { x: 0, y: top, width: popupWidth, height: popupHeight - top }, 'toolbar reserves space without covering the page')
        if (cycle === 0) {
          await writeFile(join(directory, 'detached-panel.png'), (await win.webContents.capturePage()).toPNG())
          await writeFile(join(directory, 'popup-toolbar.png'), (await toolbar.capturePage()).toPNG())
        }
        if (cycle === 1) await click('.session-tools-toggle')
        if (cycle === 2) {
          await ui(`window.copilotDesktop.toolsAction(${JSON.stringify(p1.id)}, {type:'add',kind:'git'})`)
          await ui(`window.copilotDesktop.activateProfile(${JSON.stringify(p2.id)})`)
        }
        const maximized = cycle === 1 || cycle === 3
        if (win.isMaximized() !== maximized) {
          const previousBounds = win.getBounds()
          if (maximized) win.maximize()
          else win.unmaximize()
          const deadline = Date.now() + 5000
          // The window manager can report the maximize state before it updates the frame geometry.
          while (win.isMaximized() !== maximized || isDeepStrictEqual(win.getBounds(), previousBounds)) {
            assert.ok(Date.now() < deadline, 'the main window reaches its new frame geometry')
            await delay(30)
          }
        }
        await delay(100)
        const mainBounds = win.getBounds()
        if (cycle === 2 || cycle === 3) {
          win.minimize()
          const minimized = Date.now() + 5000
          while (!win.isMinimized()) { assert.ok(Date.now() < minimized); await delay(30) }
        }
        await clickToolbar(popup, toolbar, '#return')
        await until(`document.querySelector(${JSON.stringify(openInWindow)}) && document.querySelector(".workspace-tabbar-host").innerText.includes("/popout")`, 'popup return button restores the tab and panel')
        assert.equal((await ui('window.copilotDesktop.getState()')).activeProfileId, p1.id)
        assert.equal((await current()).activeId, tab.id)
        assert.equal((await current()).visible, true)
        assert.equal(win.isMinimized(), false, 'return reveals a minimized main window')
        assert.equal(win.isMaximized(), maximized, 'return preserves maximized main window state')
        assert.deepEqual(win.getBounds(), mainBounds, 'return preserves main window size and position')
        assert.ok(popup.isDestroyed()); assert.ok(toolbar.isDestroyed(), 'toolbar renderer is disposed on return')
        await until('document.querySelector(".browser-viewport") && !document.querySelector(".workspace-tools:not([hidden]) .tool-empty-panel")', 'returned page fills the panel again')
        if (stoppedReview) {
          await until('document.querySelector(".browser-recording-review")', 'Return to panel shows the recording stopped in the page window')
          await ui(`window.copilotDesktop.browserRecordClose(${JSON.stringify(`tool:${tab.id}`)}, ${JSON.stringify(stoppedReview.id)}, true)`)
          await until('!document.querySelector(".browser-recording-review")', 'the review closes')
        }

        assert.equal((await current()).tabs.find(t=>t.id===tab.id).detached,false)
        assert.equal(webContents.fromId(tab.pageId),page)
        assert.equal(await page.executeJavaScript(`document.querySelector('#note').value`),'Preserve my page')
        assert.ok(win.contentView.children.some(view=>view.webContents?.id===tab.pageId),'page reattached to the main window')
      }
      // IPC replies must agree with state notifications, even before React applies either.
      for(const type of ['pop-out','return']) {
        const reply=await ui(`window.copilotDesktop.toolsAction(${JSON.stringify(p1.id)},{type:${JSON.stringify(type)},id:${JSON.stringify(tab.id)}})`)
        assert.equal(reply.projects.find(p=>p.profileId===p1.id).tabs.find(t=>t.id===tab.id).detached,type==='pop-out')
      }
      await ui(`window.copilotDesktop.toolsAction(${JSON.stringify(p1.id)},{type:'pop-out',id:${JSON.stringify(tab.id)}})`)
      const closing = BaseWindow.getAllWindows().find(window => window.id !== win.id && window.contentView.children.some(view => view.webContents?.id === page.id))
      const closingToolbar = closing.contentView.children.find(view => view.webContents && view.webContents.id !== page.id).webContents
      // The window's reload button reloads its page; Shift+click bypasses the cache, as in the panel.
      const toolbarReady = Date.now() + 20_000
      while (closingToolbar.isLoading()) { assert.ok(Date.now() < toolbarReady); await delay(30) }
      assert.equal(await closingToolbar.executeJavaScript('document.querySelector("#reload").getAttribute("aria-label")'), 'Reload browser')
      const reloadButton = await closingToolbar.executeJavaScript('(()=>{const r=document.querySelector("#reload").getBoundingClientRect(),b=document.querySelector("#return").getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2),width:r.width,sameRow:Math.abs(r.top-b.top)<8}})()')
      assert.ok(reloadButton.width <= 32 && reloadButton.sameRow, 'reload is a small button on the existing toolbar row')
      for (const hard of [false, true]) {
        await page.executeJavaScript(`document.querySelector('#note').value='Reload clears me'`)
        const before = pageRequests.length
        closing.focus(); closingToolbar.focus()
        const modifiers = hard ? ['shift'] : []
        closingToolbar.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, x: reloadButton.x, y: reloadButton.y, modifiers })
        closingToolbar.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: reloadButton.x, y: reloadButton.y, modifiers })
        const reloaded = Date.now() + 20_000
        while (pageRequests.length === before || page.isLoading()) { assert.ok(Date.now() < reloaded, `${hard ? 'hard ' : ''}reload from the window toolbar`); await delay(30) }
        assert.equal(/no-cache/.test(pageRequests.at(-1)), hard, `${hard ? 'Shift+click bypasses' : 'a click keeps'} the cache: ${pageRequests.at(-1)}`)
        assert.equal(await page.executeJavaScript(`document.querySelector('#note').value`), '', 'the page was reloaded')
        assert.equal(closing.isDestroyed(), false, 'reload keeps the page in its window')
      }
      // Back, forward and the address field act on the windowed page; the toolbar follows it.
      const bar = code => closingToolbar.executeJavaScript(code)
      const submit = id => bar(`document.querySelector(${JSON.stringify(id)}).form.requestSubmit()`)
      const settled = async (test, label) => {
        const end = Date.now() + 20_000
        while (!(await test())) { assert.ok(Date.now() < end, label); await delay(30) }
      }
      const pageAt = path => settled(async () => !page.isLoading() && page.getURL() === address + path && await bar('document.querySelector("#address").value') === address + path, `page and address at ${path}`)
      await pageAt('/popout')
      assert.equal(await bar('document.querySelector("#back").disabled'), true, 'a page loaded once has nothing to go back to')
      await bar(`document.querySelector('#address').focus(); document.querySelector('#address').value=${JSON.stringify(`127.0.0.1:${new URL(address).port}/second`)}`)
      await clickToolbar(closing, closingToolbar, '#go')
      await pageAt('/second')
      assert.equal(await bar('document.activeElement === document.querySelector("#address")'), false, 'an accepted address ends editing')
      await settled(() => bar('!document.querySelector("#back").disabled && document.querySelector("#forward").disabled'), 'back enabled after a navigation')
      await submit('#back')
      await pageAt('/popout')
      await settled(() => bar('!document.querySelector("#forward").disabled'), 'forward enabled after going back')
      await submit('#forward')
      await pageAt('/second')
      for (const path of ['/keyboard-go', '/keyboard-address']) {
        await bar(`document.getElementById('address').focus(); document.getElementById('address').value=${JSON.stringify(address + path)}`)
        if (path === '/keyboard-go') {
          toolbarKey(closingToolbar, 'Tab')
          await settled(() => bar('document.activeElement?.id === "go"'), 'Tab reaches Go without clearing the address')
        }
        toolbarKey(closingToolbar, 'Return')
        await pageAt(path)
      }
      await submit('#back')
      await pageAt('/keyboard-go')
      await submit('#back')
      await pageAt('/second')
      // A refused address keeps the typed text and says why, in the window.
      await bar(`document.querySelector('#address').focus(); document.querySelector('#address').value='file:///C:/secret'`)
      await submit('#address')
      await settled(() => bar('!document.querySelector("#error").hidden && document.querySelector("#error").textContent.includes("HTTP")'), 'refused address error shows')
      assert.equal(await bar('document.querySelector("#address").value'), 'file:///C:/secret')
      assert.equal(page.getURL(), `${address}/second`)
      // Escape reaches the main process (its input event) and the field (its key handler).
      closingToolbar.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'Escape' })
      await bar(`document.querySelector('#address').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
      assert.equal(await bar('document.querySelector("#address").value'), `${address}/second`, 'Escape shows the page address again')
      await settled(() => bar('document.querySelector("#error").hidden'), 'Escape clears the refused address error')
      // Leaving the toolbar (the field shows the page address again) also drops the reason.
      await bar(`document.querySelector('#address').value='file:///C:/again'; document.querySelector('#address').form.requestSubmit()`)
      await settled(() => bar('!document.querySelector("#error").hidden && document.querySelector("#address").title.includes("HTTP")'), 'second refusal shows, also as the field tooltip')
      closingToolbar.emit('blur')
      await settled(() => bar('document.querySelector("#error").hidden && document.querySelector("#address").getAttribute("aria-invalid")==="false"'), 'leaving the toolbar clears the refused address error')
      await bar(`document.querySelector('#address').blur()`)
      // Focus moving to another toolbar control (the toolbar keeps focus) also gives up the refusal.
      await bar(`document.querySelector('#address').value='file:///C:/third'; document.querySelector('#address').form.requestSubmit()`)
      await settled(() => bar('!document.querySelector("#error").hidden && document.querySelector("#address").getAttribute("aria-invalid")==="true"'), 'third refusal shows')
      await bar(`document.querySelector('#address').dispatchEvent(new FocusEvent('blur'))`)
      assert.equal(await bar('document.querySelector("#error").hidden && document.querySelector("#address").getAttribute("aria-invalid")==="false"'), true, 'leaving the field within the toolbar clears the refusal')
      // A failed load shows in the window, and going Back to a working page clears it.
      await bar(`document.querySelector('#address').value=${JSON.stringify(`${address}/broken`)}; document.querySelector('#address').form.requestSubmit()`)
      await settled(() => bar('!document.querySelector("#error").hidden && document.querySelector("#address").getAttribute("aria-invalid")==="false"'), 'the failed load shows its error')
      await settled(() => bar('!document.querySelector("#back").disabled'), 'back after the failed load')
      await submit('#back')
      await pageAt('/second')
      await settled(() => bar('document.querySelector("#error").hidden'), 'going back to a working page clears the old load error')
      // DevTools docks in the window and the toolbar button toggles it; it stays the same running DevTools.
      const docked = () => closing.contentView.children.some(view => view.webContents?.id === page.devToolsWebContents?.id)
      await submit('#devtools')
      await settled(() => docked() && bar('document.querySelector("#devtools").getAttribute("aria-pressed")==="true"'), 'DevTools docks in the window')
      const frontend = page.devToolsWebContents
      const pageBounds = closing.contentView.children.find(view => view.webContents?.id === page.id).getBounds()
      const [, closingHeight] = closing.getContentSize()
      assert.ok(pageBounds.y === 40 && pageBounds.height < closingHeight - 40, 'the page shares the window with DevTools')
      await submit('#devtools')
      await settled(async () => !docked() && await bar('document.querySelector("#devtools").getAttribute("aria-pressed")==="false"'), 'DevTools hides')
      assert.equal(frontend.isDestroyed(), false, 'hiding keeps DevTools running')
      closingToolbar.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'F12' })
      assert.ok(docked(), 'F12 in the toolbar opens DevTools')
      assert.equal(page.devToolsWebContents, frontend)
      frontend.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'F12' })
      assert.ok(!docked() && !frontend.isDestroyed(), 'F12 in DevTools hides it without closing it')
      closingToolbar.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'F12' })
      assert.ok(docked())
      // Ctrl+L goes to the address field from the page, but stays with docked DevTools (its Clear console), as in Chrome.
      const taken = target => { let prevented = false; target.emit('before-input-event', { preventDefault() { prevented = true } }, { type: 'keyDown', key: 'l', control: true }); return prevented }
      assert.equal(taken(page), true, 'Ctrl+L in the page focuses the address field')
      assert.equal(taken(frontend), false, 'Ctrl+L in docked DevTools is left to DevTools')
      await settled(() => bar('document.querySelector("#devtools").getAttribute("aria-pressed")==="true"'), 'toolbar shows DevTools open')
      const viewBounds = id => closing.contentView.children.find(view => view.webContents?.id === id).getBounds()
      const baseline = [viewBounds(page.id), viewBounds(frontend.id)]
      const isExpanded = async open => await bar(`document.getElementById('more').getAttribute('aria-expanded') === '${open}'`)
        && viewBounds(page.id).y === (open ? 76 : 40)
      for (const dismiss of [() => clickToolbar(closing, closingToolbar, '#more'), () => toolbarKey(closingToolbar, 'Escape'),
        () => page.focus(), () => frontend.focus()]) {
        await clickToolbar(closing, closingToolbar, '#more')
        await settled(() => isExpanded(true), 'More expands above the page and DevTools')
        const [pageBox, toolsBox] = [viewBounds(page.id), viewBounds(frontend.id)]
        assert.ok(pageBox.height < baseline[0].height && toolsBox.height < baseline[1].height)
        assert.equal(pageBox.y + pageBox.height, toolsBox.y, 'More leaves the page and DevTools adjacent')
        await dismiss()
        await settled(() => isExpanded(false), 'More collapses and restores the viewport')
        assert.deepEqual([viewBounds(page.id), viewBounds(frontend.id)], baseline)
      }
      closingToolbar.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: '=', control: true })
      await clickToolbar(closing, closingToolbar, '#more')
      await settled(async () => await isExpanded(true) && await bar('document.getElementById("zoom").textContent === "Zoom 110%"'),
        'More shows the page zoom')
      assert.ok(Math.abs(page.getZoomFactor() - 1.1) < 1e-6)
      await clickToolbar(closing, closingToolbar, '#zoom')
      await settled(async () => await isExpanded(false) && page.getZoomFactor() === 1, 'resetting zoom collapses More and restores 100%')
      await writeFile(join(directory, 'popup-toolbar-devtools.png'), (await closingToolbar.capturePage()).toPNG())
      // A window the detached page opens gets the same controls, and the size it asked for below them.
      const before = new Set(BaseWindow.getAllWindows().map(window => window.id))
      page.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, x: 300, y: 300 })
      page.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: 300, y: 300 })
      await delay(100)
      await page.executeJavaScript(`window.open('/child', 'child', 'width=420,height=360'); void 0`)
      let child
      await settled(() => (child = BaseWindow.getAllWindows().find(window => !before.has(window.id) && !window.isDestroyed())), 'the detached page opens a window')
      const childPage = child.contentView.children[0].webContents
      const childBar = child.contentView.children[1].webContents
      await settled(async () => !childPage.isLoading() && childPage.getURL() === `${address}/child` && !childBar.isLoading()
        && await childBar.executeJavaScript('document.querySelector("#address").value') === `${address}/child`, 'child window loads with its toolbar')
      const viewport = await childPage.executeJavaScript('[innerWidth, innerHeight]')
      assert.ok(Math.abs(viewport[0] - 420) <= 2 && Math.abs(viewport[1] - 360) <= 2, `child viewport sized as asked below the toolbar: ${viewport}`)
      assert.deepEqual(await appearance(code => childBar.executeJavaScript(code)), panelAppearance, 'the child popup has the panel toolbar')
      assert.equal(await childBar.executeJavaScript('typeof window.copilotDesktop'), 'undefined')
      const [, childHeight] = child.getContentSize()
      for (const width of [400, 320, 300, 280, 250, 200]) {
        child.setContentSize(width, childHeight)
        await settled(() => childBar.executeJavaScript(`Math.abs(innerWidth - ${width}) <= 2`), 'child toolbar width')
        // Exercise the worst case in the app-owned toolbar without changing certificate permissions.
        const fits = await childBar.executeJavaScript(`(() => {
          const test = document.querySelector('#test-activity'), warning = document.querySelector('.browser-not-secure')
          const error = document.querySelector('#error'), bar = document.querySelector('#toolbar')
          test.hidden = warning.hidden = error.hidden = false
          error.textContent = 'Page error'
          const rect = id => document.getElementById(id).getBoundingClientRect()
          const ok = bar.scrollWidth <= innerWidth && bar.scrollHeight <= 40 && rect('test-activity').width >= 14
            && rect('address').width >= 32 && rect('more').right <= innerWidth && rect('return').right <= innerWidth
          test.hidden = warning.hidden = error.hidden = true
          error.textContent = ''
          return ok
        })()`)
        assert.ok(fits, `badge, warning, error and controls fit a ${width}px toolbar`)
      }
      // In the narrow layout a refused address still says why, and a blank one says what is missing.
      for (const [typed, reason] of [['file:///C:/secret', 'HTTP'], ['   ', 'Enter a web address']]) {
        child.focus(); childBar.focus()
        await childBar.executeJavaScript(`(()=>{const field=document.getElementById('address'); field.focus(); field.value=${JSON.stringify(typed)}})()`)
        toolbarKey(childBar, 'Return')
        await settled(() => childBar.executeJavaScript(`(() => {
          const error = document.getElementById('error')
          return error.checkVisibility() && error.textContent.includes(${JSON.stringify(reason)}) && error.scrollWidth <= error.clientWidth
        })()`), `narrow window shows the full reason ${JSON.stringify(typed)} was refused`)
        childBar.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'Escape' })
        await childBar.executeJavaScript(`document.querySelector('#address').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
      }
      assert.equal(childPage.getURL(), `${address}/child`)
      childBar.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'F12' })
      await settled(() => childPage.devToolsWebContents && child.contentView.children.some(view => view.webContents?.id === childPage.devToolsWebContents.id), 'child DevTools docks in the child window')
      await writeFile(join(directory, 'child-toolbar.png'), (await childBar.capturePage()).toPNG())
      await childBar.executeJavaScript('document.querySelector("#return").form.requestSubmit()')
      await settled(() => child.isDestroyed() && !childPage.isDestroyed(), 'child window returns to the panel')
      await until(`document.querySelector(".workspace-tabbar-host").innerText.includes("/child")`, 'returned child is a panel tab')
      const childTab = (await current()).tabs.find(t => t.pageId === childPage.id)
      await ui(`window.copilotDesktop.toolsAction(${JSON.stringify(p1.id)},{type:'close',id:${JSON.stringify(childTab.id)}})`)
      // Closed with DevTools open: page, toolbar and DevTools all go.
      closing.close()
      const closed = Date.now() + 20_000
      while (!page.isDestroyed() || !closingToolbar.isDestroyed() || !frontend.isDestroyed()) { assert.ok(Date.now() < closed, 'closing popup disposes page and toolbar'); await delay(30) }
      await writeFile(join(directory,'result.json'),JSON.stringify({passed:true,cycles:4,pageStatePreserved:true,actionRepliesCurrent:true,popupReturnButton:true,leavesStrip:true,blankPanel:true,neighbourSelected:true,minimizedPopupRestored:true,hiddenPanelReturn:true,otherWorkspaceReturn:true,toolbarDisposed:true,popupCloseDisposed:true,toolbarReload:true,toolbarHardReload:true,toolbarHistory:true,toolbarAddress:true,toolbarDevtools:true,childWindowControls:true,maximizedStatePreserved:true,minimizedWindowRestored:true},null,2))
      console.log('Browser pop-out button actual-app check passed:',directory)
    } finally {
      for(const tab of (await current()).tabs) await ui(`window.copilotDesktop.toolsAction(${JSON.stringify(p1.id)},{type:'close',id:${JSON.stringify(tab.id)}})`)
      await new Promise(resolve=>server.close(resolve))
      app.quit()
    }
  }
}
