// Workflow recording: real input in the session browser is recorded by element, across pages and frames, without PHI or secrets.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const artifacts = resolve('test-results/browser-recording')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (read, name) => {
  const end = Date.now() + 15000
  while (Date.now() < end) { const value = await read(); if (value) return value; await delay(100) }
  throw new Error(`Timed out: ${name}`)
}
if (!process.versions.electron) {
  await mkdir(artifacts, { recursive: true })
  await writeFile(join(artifacts, 'result.json'), '{"passed":false}')
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url)], { env, stdio: 'inherit', windowsHide: true })
  const timer = setTimeout(() => child.kill(), 120000)
  try {
    const code = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', accept) })
    assert.equal(code, 0)
    assert.equal(JSON.parse(await readFile(join(artifacts, 'result.json'), 'utf8')).passed, true)
  } finally { clearTimeout(timer) }
} else {
  const { app, BrowserWindow, clipboard, webContents } = await import('electron')
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.setPath('userData', join(artifacts, `profile-${Date.now()}`))
  void run().catch(error => { console.error(error); app.exit(1) })
  async function run() {
    await app.whenReady()
    const { BrowserDebug } = await import('../dist/src/main/browser-debug.js')
    const { timelineLines } = await import('../dist/src/main/browser-recording.js')
    let port = 0
    // Synthetic patient data only: "Testpatient" must never reach the recording by default.
    const site = createServer((request, response) => {
      response.setHeader('content-type', 'text/html')
      const path = new URL(request.url, 'http://x').pathname
      if (path === '/frame') {
        response.end(`<!doctype html><style>body{margin:0}button{position:absolute;left:10px;top:10px;width:150px;height:40px}</style>
          <button id="frame-action" data-testid="frame-action">Frame action</button>`)
        return
      }
      if (path === '/shadow-closed') {
        response.end(`<!doctype html><title>Shadow roots</title><style>
          body{margin:0;font:14px sans-serif}
          closed-login,#closed-div,#closed-ce,#open-ce-host,#open-pw-host{position:absolute;left:20px;width:240px;height:30px;display:block}
          closed-login{top:20px}
          #closed-div{top:70px}
          #closed-ce{top:120px}
          #open-ce-host{top:170px;height:90px}
          #open-pw-host{top:280px}
        </style>
        <closed-login id="closed-host"></closed-login>
        <div id="closed-div"></div>
        <div id="closed-ce" contenteditable="true">stale light text</div>
        <div id="open-ce-host"></div>
        <div id="open-pw-host"></div>
        <script>
          const inputs = {}
          const makeClosedPw = (host, key) => {
            const sr = host.attachShadow({ mode: 'closed' })
            const input = document.createElement('input')
            input.type = 'password'
            input.style.cssText = 'width:100%;height:100%;box-sizing:border-box'
            sr.append(input)
            inputs[key] = input
          }
          customElements.define('closed-login', class extends HTMLElement {
            constructor() { super(); makeClosedPw(this, 'closedCustom') }
          })
          makeClosedPw(document.getElementById('closed-div'), 'closedDiv')
          makeClosedPw(document.getElementById('closed-ce'), 'closedCe')

          const openCeRoot = document.getElementById('open-ce-host').attachShadow({ mode: 'open' })
          const openCe = document.createElement('div')
          openCe.id = 'open-ce'
          openCe.setAttribute('contenteditable', 'true')
          openCe.style.cssText = 'width:240px;height:30px;border:1px solid #888;box-sizing:border-box;margin-bottom:10px'
          const nestedClosedCe = document.createElement('div')
          nestedClosedCe.id = 'nested-closed-ce'
          nestedClosedCe.setAttribute('contenteditable', 'true')
          nestedClosedCe.textContent = 'nested stale'
          nestedClosedCe.style.cssText = 'width:240px;height:30px;box-sizing:border-box'
          makeClosedPw(nestedClosedCe, 'nestedClosedCe')
          openCeRoot.append(openCe, nestedClosedCe)

          const openPwRoot = document.getElementById('open-pw-host').attachShadow({ mode: 'open' })
          const openPw = document.createElement('input')
          openPw.id = 'open-pw'
          openPw.type = 'password'
          openPw.style.cssText = 'width:100%;height:100%;box-sizing:border-box'
          openPwRoot.append(openPw)

          window.__shadowValues = () => ({
            closedCustom: inputs.closedCustom.value,
            closedDiv: inputs.closedDiv.value,
            closedCe: inputs.closedCe.value,
            nestedClosedCe: inputs.nestedClosedCe.value,
            openCe: openCe.textContent,
            openPw: openPw.value,
          })
          window.__resetShadow = () => {
            for (const input of Object.values(inputs)) input.value = ''
            openCe.textContent = ''
            openPw.value = ''
          }
          window.__selectClosedCeLight = () => {
            const ce = document.getElementById('closed-ce')
            const range = document.createRange()
            range.selectNodeContents(ce)
            const sel = document.getSelection()
            sel.removeAllRanges()
            sel.addRange(range)
          }
        </script>`)
        return
      }
      if (path.startsWith('/study/')) {
        response.end(`<!doctype html><title>Study viewer</title><style>body{margin:0;font:14px sans-serif}
          #mpr{position:absolute;left:20px;top:20px;width:400px;height:300px;background:#111}
          #pane-wrapper,#shared-replay-surface{position:absolute;top:400px;width:200px;height:50px;background:#ddd;user-select:none}
          #pane-wrapper{left:20px;display:flex} #pane-wrapper>div{width:50%}
          #shared-replay-surface{left:260px}
          #menu{position:absolute;display:none;background:#eee;border:1px solid #999}
          #menu [role=menuitem]{display:block;width:160px;height:30px;line-height:30px;padding:0 8px}</style>
          <div class="viewport"><canvas id="mpr" width="400" height="300"></canvas></div>
          <div id="pane-wrapper"><div></div><div data-testid="replay-pane-input"></div></div>
          <div id="shared-replay-surface"></div>
          <div id="menu" role="menu"><div role="menuitem" data-testid="menu-mpr" tabindex="-1">Open in MPR</div>
            <div role="menuitem" data-testid="menu-3d" tabindex="-1">Open in 3D</div></div>
          <script>
            const menu = document.getElementById('menu')
            document.querySelector('#pane-wrapper').addEventListener('click', event => { window.paneClickTarget = event.target.id })
            document.getElementById('mpr').addEventListener('contextmenu', event => {
              event.preventDefault(); menu.style.left = event.clientX + 'px'; menu.style.top = event.clientY + 'px'; menu.style.display = 'block'
            })
            menu.addEventListener('click', () => { menu.style.display = 'none'; window.opened = true })
          </script>`)
        return
      }
      response.end(`<!doctype html><title>Worklist</title><style>body{margin:0;font:14px sans-serif}
        #refresh{position:absolute;left:20px;top:10px;width:140px;height:30px}
        table{position:absolute;left:20px;top:50px;border-collapse:collapse} td{height:28px;padding:0 8px;border:1px solid #ccc}
        #pw{position:absolute;left:20px;top:200px;width:200px;height:26px}
        #search{position:absolute;left:260px;top:200px;width:200px;height:26px}
        #editor{position:absolute;left:20px;top:240px;width:440px;height:40px;border:1px solid #999}
        iframe{position:absolute;top:300px;width:200px;height:70px;border:0}</style>
        <button id="refresh">Refresh list</button>
        <table id="worklist" aria-label="Worklist"><tbody>
          <tr><td>Jane Testpatient</td><td>MRN 7654321</td><td>CT Head</td></tr>
          <tr><td>John Testpatient</td><td>MRN 7654322</td><td>MR Knee</td></tr>
          <tr ondblclick="window.open('/study/1.2.840.113619.2.55?patient=Ann%20Testpatient', '_blank')"><td>Ann Testpatient</td><td>MRN 7654323</td><td>CT Chest</td></tr>
        </tbody></table>
        <input id="pw" type="password" autocomplete="current-password" aria-label="Password">
        <label>Search <input id="search" type="search"></label>
        <div id="editor" role="textbox" contenteditable="true" aria-label="Report"></div>
        <select id="exp" autocomplete="cc-exp-month" style="position:absolute;left:500px;top:200px"><option>01</option><option>02</option><option>03</option></select>
        <select id="view" aria-label="Layout" style="position:absolute;left:600px;top:200px"><option>1x1</option><option>2x2</option></select>
        <input id="when" type="date" aria-label="Study date" style="position:absolute;left:500px;top:240px">
        <input id="share" type="checkbox" data-private aria-label="Share record" style="position:absolute;left:700px;top:240px">
        <input id="grid" type="checkbox" aria-label="Show grid" style="position:absolute;left:740px;top:240px">
        <div id="scratch-container" style="position:absolute;left:500px;top:290px;width:160px">Shared notes
          <div id="scratch" contenteditable="true" style="height:28px;border:1px solid #888"></div>
        </div>
        <label style="position:absolute;left:500px;top:360px;width:160px">Review notes
          <span id="label-editor" contenteditable="true" style="display:block;height:28px;border:1px solid #888"></span>
          <input id="labelled" style="width:100%">
        </label>
        <button id="direct-reference" aria-labelledby="scratch direct-caption" style="position:absolute;left:690px;top:300px">
          <span id="direct-caption">Open editor</span>
        </button>
        <button id="container-reference" aria-labelledby="scratch-container" style="position:absolute;left:690px;top:340px">Open notes</button>
        <iframe id="same" src="/frame" style="left:20px"></iframe>
        <iframe id="cross" src="http://localhost:${port}/frame" style="left:260px"></iframe>`)
    })
    await new Promise(resolve => site.listen(0, '127.0.0.1', resolve))
    port = site.address().port
    const window = new BrowserWindow({ show: false, width: 1000, height: 800 })
    await window.loadURL('data:text/html,<title>Recording host</title>')
    let nativeMenu = null
    const browser = new BrowserDebug(window, join(artifacts, `settings-${Date.now()}.json`), {
      endpointPath: join(artifacts, 'control.json'), showMenu: menu => { nativeMenu = menu } })
    try {
      browser.setBounds({ x: 0, y: 0, width: 900, height: 700 }); window.showInactive()
      await browser.open(); await browser.navigate(`http://127.0.0.1:${port}/`)
      const contents = browser.view.webContents
      const loaded = async target => until(async () => !target.isLoading() && await target.executeJavaScript('document.readyState') === 'complete', 'page loaded')
      await loaded(contents)
      await until(() => contents.mainFrame.framesInSubtree.length >= 3, 'frames loaded')
      await delay(500)
      const zoom = window.webContents.getZoomFactor()
      const at = (x, y) => ({ x: Math.round(x * zoom), y: Math.round(y * zoom) })
      const center = async (target, selector) => target.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2] })()`)
      const click = async (target, [x, y], { button = 'left', count = 1 } = {}) => {
        for (let detail = 1; detail <= count; detail++) {
          target.sendInputEvent({ type: 'mouseDown', ...at(x, y), button, clickCount: detail }); await delay(30)
          target.sendInputEvent({ type: 'mouseUp', ...at(x, y), button, clickCount: detail }); await delay(60)
        }
        await delay(150)
      }
      const type = async (target, text) => {
        for (const char of text) {
          target.sendInputEvent({ type: 'keyDown', keyCode: char }); target.sendInputEvent({ type: 'char', keyCode: char }); target.sendInputEvent({ type: 'keyUp', keyCode: char })
          await delay(20)
        }
      }
      const key = async (target, keyCode, modifiers = []) => {
        target.sendInputEvent({ type: 'keyDown', keyCode, modifiers }); target.sendInputEvent({ type: 'keyUp', keyCode, modifiers }); await delay(80)
      }

      // The first synthetic input to an inactive window can be spent on activation: warm up before recording.
      await click(contents, [700, 20])
      const recording = await browser.startRecording({ owner: 's1', eligible: () => true, includeText: false, labels: true })
      await assert.rejects(browser.pickElement(), /recording/i, 'the picker is refused while recording')
      await assert.rejects(browser.startRecording({ owner: 's2', eligible: () => true, includeText: false, labels: true }), /Another session/)
      await delay(300)

      // A standalone named button, then rows of the worklist: a single click selects, a double click opens the study.
      await click(contents, await center(contents, '#refresh'))
      await click(contents, await center(contents, '#worklist tr:nth-of-type(2)'))
      await click(contents, await center(contents, '#worklist tr:nth-of-type(3)'), { count: 2 })
      const study = await until(() => browser.snapshot.pages.find(page => page.url.includes('/study/')), 'study page opened')
      const popup = webContents.fromId(study.id)
      await loaded(popup)
      browser.action(`select-page:${study.id}`)
      await until(() => browser.snapshot.activePageId === study.id, 'study page selected')
      await delay(800)

      // Cross the boundary between adjacent children without a drag. Chromium
      // reports the wrapper but the pointer lands on the identifiable input pane.
      popup.sendInputEvent({ type: 'mouseDown', ...at(119, 425), button: 'left', clickCount: 1 })
      await delay(30)
      popup.sendInputEvent({ type: 'mouseUp', ...at(121, 425), button: 'left', clickCount: 1 })
      await until(async () => await popup.executeJavaScript('window.paneClickTarget') === 'pane-wrapper', 'click retargeted to the pane wrapper')
      await click(popup, await center(popup, '#shared-replay-surface'))

      // The app's own canvas menu, an item in it, and a drag on the canvas.
      const canvas = await center(popup, '#mpr')
      await click(popup, [canvas[0] - 100, canvas[1] - 50], { button: 'right' })
      await until(() => popup.executeJavaScript("getComputedStyle(document.getElementById('menu')).display === 'block'"), 'app menu shown')
      await click(popup, await center(popup, '[data-testid="menu-mpr"]'))
      assert.equal(await popup.executeJavaScript('window.opened === true'), true)
      popup.sendInputEvent({ type: 'mouseDown', ...at(canvas[0] - 80, canvas[1]), button: 'left', clickCount: 1 })
      for (let step = 1; step <= 6; step++) { popup.sendInputEvent({ type: 'mouseMove', ...at(canvas[0] - 80 + step * 25, canvas[1] + step * 10), button: 'left', modifiers: ['leftButtonDown'] }); await delay(40) }
      popup.sendInputEvent({ type: 'mouseUp', ...at(canvas[0] + 70, canvas[1] + 60), button: 'left', clickCount: 1 })
      await delay(200)

      // Back to the worklist: a native right-click menu, a password, a search field, an editor, paste and keys.
      browser.action(`select-page:${contents.id}`)
      await until(() => browser.snapshot.activePageId === contents.id, 'worklist selected')
      await delay(300)
      await click(contents, [700, 150], { button: 'right' })
      await until(() => nativeMenu, 'native menu shown')
      nativeMenu.items.find(item => item.label && item.enabled)?.click()
      await delay(200)
      await click(contents, await center(contents, '#pw'))
      await type(contents, 'hunter2secret')
      // Option/AltGr-style characters in a protected field are typing, never keys.
      await key(contents, '2', ['alt'])
      await click(contents, await center(contents, '#search'))
      await type(contents, 'Testpatient')
      await key(contents, 'Enter')
      await click(contents, await center(contents, '#editor'))
      clipboard.writeText('Pasted Testpatient note')
      contents.paste(); await delay(200)
      await click(contents, await center(contents, '#search'))
      await click(contents, await center(contents, '#editor'))
      await type(contents, 'abc')
      await key(contents, 'z', ['control'])

      // A protected select records that it changed, not to what; an ordinary one keeps its choice.
      await contents.executeJavaScript("document.getElementById('exp').focus()", true); await key(contents, 'Down')
      await contents.executeJavaScript("document.getElementById('view').focus()", true); await key(contents, 'Down')
      // A date field is a value change, not typing.
      await contents.executeJavaScript("document.getElementById('when').focus()", true); await type(contents, '01022024'); await delay(300)

      // A protected checkbox records the click, not whether it is now checked; an ordinary one keeps its state.
      await click(contents, await center(contents, '#share'))
      await click(contents, await center(contents, '#grid'))

      // Paused input is not recorded.
      await browser.pauseRecording('s1')
      assert.equal(browser.activeRecording.log.status, 'paused')
      await click(contents, await center(contents, '#refresh'))
      await browser.resumeRecording('s1')

      // A same-process frame and an out-of-process one (localhost is another site than 127.0.0.1).
      await click(contents, [20 + 85, 300 + 35])
      // sendInputEvent goes to the main frame's widget only; CDP input is routed into out-of-process frames like a real click.
      for (const type of ['mousePressed', 'mouseReleased']) {
        await contents.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: 260 + 85, y: 300 + 35, button: 'left', clickCount: 1 })
      }
      await delay(300)
      assert.ok(contents.mainFrame.framesInSubtree.some(frame => frame.url.startsWith('http://localhost:')), 'cross-site frame present')

      // The debugger disconnects: a gap, then capture resumes on the reloaded page.
      contents.debugger.detach()
      await delay(200)
      contents.reload(); await loaded(contents)
      // Input before the recorder is installed again falls inside the gap: wait for capture to resume.
      await until(() => recording.actions().some(action => action.type === 'gap' && /resumed/.test(action.reason ?? '')), 'capture resumed')
      await delay(300)
      await click(contents, await center(contents, '#refresh'))

      const log = await browser.stopRecording('s1')
      assert.equal(log, recording)
      assert.equal(browser.activeRecording, null)
      const exported = log.export(Date.now())
      const json = JSON.stringify(exported)
      const lines = timelineLines(exported)
      await writeFile(join(artifacts, 'recording.json'), JSON.stringify(exported, null, 2))
      await writeFile(join(artifacts, 'timeline.txt'), lines.join('\n'))
      const actions = exported.actions

      // No synthetic PHI, typed text, secrets or record identifiers.
      for (const secret of ['Testpatient', 'hunter2', 'Pasted', '7654321', '113619', 'patient=']) assert.ok(!json.includes(secret), `recording must not contain ${secret}`)

      // Elements, not just coordinates.
      const refresh = actions.filter(action => action.type === 'click' && action.target?.label === 'Refresh list')
      assert.equal(refresh.length, 2, `the paused click is excluded: ${lines.join('\n')}`)
      const rows = actions.filter(action => action.target?.row !== undefined)
      assert.deepEqual(rows.map(action => [action.type, action.target.role, action.target.row, action.target.column]), [['click', 'cell', 2, 2], ['dblclick', 'cell', 3, 2]], 'single then double click on worklist cells')
      assert.equal(rows[1].target.rows, 3)
      assert.ok(rows[1].target.selector.startsWith('#worklist > tbody > tr:nth-of-type(3)'))
      assert.ok(!('label' in rows[1].target), 'a worklist row carries no label')
      const opened = actions.find(action => action.type === 'page-open' && action.pageId === study.id)
      assert.ok(opened && opened.opener === contents.id, 'the study page is recorded as opened by the worklist')
      assert.ok(actions.indexOf(opened) > actions.indexOf(rows[1]), 'the page opens after the double click')
      assert.ok(actions.some(action => action.type === 'navigate' && action.pageId === study.id && /\/study\/\[id\]\?…$/.test(action.url)), 'study address redacted')
      const paneClick = actions.find(action => action.type === 'click' && action.target?.selector === '#pane-wrapper')
      assert.equal(paneClick?.hitSelector, '[data-testid="replay-pane-input"]', 'the recording keeps the dispatched target and identifies the pane input separately')
      const sharedClick = actions.find(action => action.type === 'click' && action.target?.selector === '#shared-replay-surface')
      assert.ok(sharedClick && sharedClick.point.vx > 0 && sharedClick.point.vy > 0, 'a shared surface keeps its frame viewport point')
      assert.ok(lines.some(line => line.includes('#shared-replay-surface') && line.includes('of the view')))
      const appMenu = actions.find(action => action.type === 'contextmenu' && action.pageId === study.id)
      assert.equal(appMenu?.menu, 'app')
      assert.equal(appMenu.target.canvas, true)
      assert.ok(appMenu.point.rx > 0 && appMenu.point.rx < 1, 'canvas point as a fraction of the element')
      const item = actions.find(action => action.type === 'click' && action.target?.label === 'Open in MPR')
      assert.ok(item && item.target.role === 'menuitem' && item.target.selector.includes('menu-mpr'), 'the app menu item is named')
      const drag = actions.find(action => action.type === 'drag' && action.pageId === study.id)
      assert.ok(drag && drag.target.canvas && drag.path.length >= 3, 'the canvas drag keeps its path')
      assert.ok(actions.some(action => action.type === 'page-select' && action.pageId === study.id))
      assert.ok(actions.some(action => action.type === 'contextmenu' && action.pageId === contents.id && action.menu === 'native'), 'native menu classified')
      assert.ok(actions.some(action => action.type === 'native-menu'), 'the native menu choice is recorded')
      const password = actions.filter(action => action.target?.sensitive)
      assert.ok(password.length > 0 && password.every(action => action.chars === undefined && action.target.label === undefined), 'password: no value, length or label')
      assert.ok(!actions.some(action => (action.type === 'key' || action.type === 'keys') && action.target?.sensitive && !['Enter', 'Tab', 'Escape'].includes(action.code)), 'only leaving or submitting is recorded in a protected field')
      const selects = actions.filter(action => action.type === 'change' && action.target?.tag === 'select')
      assert.ok(selects.some(action => action.target.sensitive && !('selectedIndex' in action)), `protected select records no choice: ${lines.join('\n')}`)
      assert.ok(selects.some(action => action.target.label === 'Layout' && action.selectedIndex === 1), 'an ordinary select keeps its choice')
      assert.ok(!actions.some(action => ['type', 'keys'].includes(action.type) && action.target?.label === 'Study date'), 'a date field is not typing')
      const share = actions.find(action => action.type === 'click' && action.target?.tag === 'input' && action.target.sensitive && action.target.role === 'checkbox')
      assert.ok(share && !('checked' in share.target), 'a protected checkbox records no checked state')
      assert.ok(actions.some(action => action.type === 'click' && action.target?.label === 'Show grid' && action.target.checked === true), 'an ordinary checkbox keeps its state')
      const search = actions.find(action => (action.type === 'type' || action.type === 'keys') && action.target?.label === 'Search')
      assert.ok(search && search.chars === 11 && search.text === undefined, 'typing is a character count')
      assert.ok(actions.some(action => action.type === 'key' && action.code === 'Enter'))
      assert.ok(actions.some(action => action.type === 'key' && action.code === 'KeyZ' && action.modifiers?.includes('Control')), 'shortcut recorded')
      assert.ok(actions.some(action => action.type === 'paste' && action.target?.role === 'textbox'), 'paste into the editor')
      const editor = actions.filter(action => action.type === 'type' && action.target?.label === 'Report')
      assert.ok(editor.length >= 1 && editor.at(-1).pasted === true, 'later typing into a pasted field is marked')
      const frames = actions.filter(action => action.type === 'click' && action.target?.selector?.includes('frame-action'))
      assert.equal(frames.length, 2, `both frames recorded: ${lines.join('\n')}`)
      assert.ok(frames.every(action => /^frame \d+$/.test(action.frame) && action.frameUrl?.endsWith('/frame')))
      assert.ok(frames.some(action => action.frameUrl.startsWith('http://localhost:')), 'the out-of-process frame is recorded')
      assert.ok(exported.gaps.some(gap => /interrupted/.test(gap.reason)) && exported.gaps.some(gap => /resumed/.test(gap.reason)), 'detach and re-attach noted')
      assert.ok(actions.indexOf(refresh[1]) > actions.findIndex(action => action.type === 'gap' && /resumed/.test(action.reason)), 'recorded again after re-attach')
      assert.deepEqual(actions.map(action => action.seq), actions.map((_action, index) => index + 1))

      // Labels can be removed from everything at review.
      const stripped = JSON.stringify(log.export(Date.now(), { labels: false }))
      for (const label of ['Refresh list', 'Open in MPR', 'Search', 'Report']) assert.ok(!stripped.includes(label), `stripped of ${label}`)
      assert.ok(!timelineLines(log.export(Date.now(), { labels: false }), false).join('\n').includes('Refresh list'))

      // A discarded recording tears down asynchronously: a replacement started meanwhile, even on a new debugger
      // connection, keeps capturing after the old teardown releases Runtime and the page navigates.
      const reader = browser.reader
      const transport = reader.recorderTransport.bind(reader)
      let release; const held = new Promise(resolve => { release = resolve })
      let slow = true
      reader.recorderTransport = () => {
        const base = transport()
        if (!slow) return base
        slow = false
        return { ...base, runtime: async (id, session) => { const release = await base.runtime(id, session); return async () => { await held; return release() } } }
      }
      const old = await browser.startRecording({ owner: 's1', eligible: () => true, includeText: false, labels: true })
      await delay(300)
      const discarding = browser.discardRecording('s1')
      await until(() => browser.activeRecording === null, 'old recording detached')
      // The debugger also disconnects while the old teardown waits: the replacement attaches a new connection.
      contents.debugger.detach()
      await delay(200)
      const replacement = await browser.startRecording({ owner: 's2', eligible: () => true, includeText: false, labels: true })
      await delay(300)
      release(); await discarding
      assert.equal(old.status, 'stopped')
      reader.recorderTransport = transport
      contents.reload(); await loaded(contents)
      await delay(500)
      await click(contents, await center(contents, '#refresh'))
      await until(() => replacement.actions().some(action => action.type === 'click' && action.target?.label === 'Refresh list'), 'the replacement records after the old teardown and a navigation')
      await browser.stopRecording('s2')

      // With page text and labels on, paused text must stay out of direct, native, and referenced labels.
      const texts = await browser.startRecording({ owner: 's3', eligible: () => true, includeText: true, labels: true })
      await delay(300)
      await browser.pauseRecording('s3')
      await click(contents, await center(contents, '#scratch'))
      await type(contents, 'pausednote')
      // Clicking inside a native label can forward focus to its input, so focus the editor directly.
      await contents.executeJavaScript("document.querySelector('#label-editor').focus()")
      await type(contents, 'pauseddraft')
      assert.equal(await contents.executeJavaScript("document.querySelector('#scratch').textContent"), 'pausednote')
      assert.equal(await contents.executeJavaScript("document.querySelector('#label-editor').textContent"), 'pauseddraft')
      await browser.resumeRecording('s3')
      await delay(200)
      const expectedLabels = [
        ['#scratch', undefined],
        ['#labelled', 'Review notes'],
        ['#direct-reference', 'Open editor'],
        ['#container-reference', 'Shared notes'],
      ]
      for (const [selector] of expectedLabels) await click(contents, await center(contents, selector))
      await browser.stopRecording('s3')
      const exportedTexts = texts.export(Date.now())
      for (const [selector, expectedLabel] of expectedLabels) {
        const action = exportedTexts.actions.find(action => action.type === 'click' && action.target?.selector === selector)
        assert.ok(action, `the click after resume is recorded for ${selector}`)
        assert.equal(action.target.label, expectedLabel, `only static label text is recorded for ${selector}`)
      }
      assert.doesNotMatch(JSON.stringify(exportedTexts), /pausednote|pauseddraft/, 'text typed while paused stays out of the recording')

      // The recorder runs in its own isolated world: the page's scripts never saw its binding.
      assert.equal(await contents.executeJavaScript("Object.keys(globalThis).some(name => name.startsWith('__cdr'))"), false, 'nothing in the page world')
      // Both sides of this boundary share one canvas, so a successful hit test cannot detect a rounded point crossing it.
      await contents.executeJavaScript(`(${function () {
        const canvas = document.createElement('canvas')
        canvas.id = 'wide-pane'
        canvas.style.cssText = 'position:fixed;left:-1000px;top:100px;width:3000px;height:150px;z-index:10000'
        canvas.addEventListener('click', event => {
          const x = event.clientX - canvas.getBoundingClientRect().left
          canvas.dataset.pane = x < 1500 ? 'left' : 'right'
        })
        document.body.append(canvas)
      }.toString()})()`)
      await browser.startRecording({ owner: 's4', eligible: () => true, includeText: false, labels: false })
      await click(contents, [499, 160])
      const widePane = await browser.stopRecording('s4')
      const recordedClick = JSON.parse(JSON.stringify(widePane.export(Date.now()))).actions
        .find(action => action.type === 'click' && action.target?.selector === '#wide-pane')
      assert.equal(recordedClick?.point?.rx, 1499 / 3000)
      assert.equal(await contents.executeJavaScript('document.querySelector("#wide-pane").dataset.pane'), 'left')
      await contents.executeJavaScript('document.querySelector("#wide-pane").dataset.pane = "reset"')
      const replayed = await reader.test({
        description: 'Replay the point just left of an internal canvas boundary',
        expected: 'The left pane receives the click',
        steps: [
          { action: 'click', selector: recordedClick.target.selector, relativePoint: { x: recordedClick.point.rx, y: recordedClick.point.ry } },
          { action: 'assert', selector: '#wide-pane', condition: 'attribute', attribute: 'data-pane', expected: 'left' },
        ],
      }, new AbortController().signal)
      assert.equal(replayed.status, 'passed', JSON.stringify(replayed.steps))

      // Closed shadow roots: neither typed text nor character counts nor non-navigation keys are recorded, even when
      // includeText is enabled or when the closed shadow host is itself contenteditable.
      await browser.navigate(`http://127.0.0.1:${port}/shadow-closed`)
      await loaded(contents)
      await delay(300)
      const shadowCenter = async (hostSelector, innerSelector) => contents.executeJavaScript(`(() => {
        const el = document.querySelector(${JSON.stringify(hostSelector)}).shadowRoot.querySelector(${JSON.stringify(innerSelector)})
        const r = el.getBoundingClientRect()
        return [r.left + r.width / 2, r.top + r.height / 2]
      })()`)
      for (const [owner, includeText] of [['s5', false], ['s6', true]]) {
        await contents.executeJavaScript('window.__resetShadow()')
        await browser.startRecording({ owner, eligible: () => true, includeText, labels: true })
        await delay(300)

        await click(contents, await center(contents, '#closed-host'))
        await type(contents, 'SecretAlphax')
        await key(contents, 'Backspace')
        await key(contents, '2', ['alt'])
        await key(contents, 'Enter')

        await click(contents, await center(contents, '#closed-div'))
        await type(contents, 'SecretBravox')
        await key(contents, 'Backspace')
        await key(contents, '2', ['alt'])
        await key(contents, 'Enter')

        // Stale light-DOM selection on a contenteditable closed shadow host must not fool the selection check.
        await contents.executeJavaScript('window.__selectClosedCeLight()')
        await click(contents, await center(contents, '#closed-ce'))
        await type(contents, 'SecretCharlie')

        await click(contents, await shadowCenter('#open-ce-host', '#open-ce'))
        await type(contents, 'hello open shadow')

        await click(contents, await shadowCenter('#open-ce-host', '#nested-closed-ce'))
        await type(contents, 'SecretDelta')

        await click(contents, await shadowCenter('#open-pw-host', '#open-pw'))
        await type(contents, 'SecretEcho')

        const values = await contents.executeJavaScript('window.__shadowValues()')
        assert.deepEqual(values, {
          closedCustom: 'SecretAlpha',
          closedDiv: 'SecretBravo',
          closedCe: 'SecretCharlie',
          nestedClosedCe: 'SecretDelta',
          openCe: 'hello open shadow',
          openPw: 'SecretEcho',
        }, `includeText=${includeText}: input reached every shadow control`)

        const shadowLog = await browser.stopRecording(owner)
        const shadowExported = shadowLog.export(Date.now())
        const shadowJson = JSON.stringify(shadowExported)
        for (const secret of ['SecretAlpha', 'SecretBravo', 'SecretCharlie', 'SecretDelta', 'SecretEcho']) {
          assert.ok(!shadowJson.includes(secret), `includeText=${includeText}: shadow recording must not contain ${secret}`)
        }
        const shadowActions = shadowExported.actions
        const closedSelectors = new Set(['#closed-host', '#closed-div', '#closed-ce', '#nested-closed-ce'])
        const leakedTyping = shadowActions.filter(a => (a.type === 'keys' || a.type === 'type') && closedSelectors.has(a.target?.selector))
        assert.deepEqual(leakedTyping, [], `includeText=${includeText}: no typing/keys recorded for closed shadow hosts`)
        const leakedKeys = shadowActions.filter(a => a.type === 'key' && closedSelectors.has(a.target?.selector) && a.code !== 'Enter')
        assert.deepEqual(leakedKeys, [], `includeText=${includeText}: no non-navigation keys recorded for closed shadow hosts`)
        const closedEnters = shadowActions.filter(a => a.type === 'key' && (a.target?.selector === '#closed-host' || a.target?.selector === '#closed-div') && a.code === 'Enter')
        assert.equal(closedEnters.length, 2, `includeText=${includeText}: Enter still recorded for closed shadow hosts`)
        assert.ok(closedEnters.every(a => a.key === undefined), `includeText=${includeText}: Enter omits key on closed shadow hosts`)

        const openPwActions = shadowActions.filter(a => a.target?.shadowHost === '#open-pw-host' && a.target?.tag === 'input')
        assert.ok(openPwActions.length > 0 && openPwActions.every(a => a.target.sensitive === true && a.chars === undefined && a.text === undefined), `includeText=${includeText}: open shadow password remains protected`)

        const openCeType = shadowActions.find(a => a.type === 'type' && a.target?.selector === '#open-ce')
        assert.ok(openCeType, `includeText=${includeText}: open shadow contenteditable records typing`)
        assert.equal(openCeType.chars, 'hello open shadow'.length)
        assert.equal(openCeType.text, includeText ? 'hello open shadow' : undefined)
      }

      await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: true, actions: actions.length }))
      console.log(`browser recording check passed: ${actions.length} actions`)
    } finally {
      browser.dispose(); window.destroy(); site.close()
    }
    app.exit(0)
  }
}
