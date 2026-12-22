// Authenticated ticket-style fixture. Uses isolated Electron profiles, no model calls.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const artifacts = resolve('test-results/browser-reader')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const redPixels = image => {
  const bitmap = image.toBitmap()
  let count = 0
  for (let i = 0; i < bitmap.length; i += 4) if (bitmap[i + 2] >= 235 && bitmap[i + 1] <= 25 && bitmap[i] <= 25) count++
  return count
}
const until = async (read, name) => {
  const end = Date.now() + 20000
  while (Date.now() < end) { const value = await read(); if (value) return value; await delay(100) }
  throw new Error(`Timed out: ${name}`)
}

// Exercise the exported bitmap, including content painted beyond the private wrapper's own box.
async function checkPrivateLayout(contents, screenshot, nativeImage) {
  const capture = contents.capturePage.bind(contents)
  const divCount = () => contents.executeJavaScript('document.querySelectorAll("div").length')
  const before = await divCount()
  const viewport = await contents.executeJavaScript(`(() => {
    const root = document.createElement('article')
    root.id = 'layout'
    root.innerHTML = \`
      <style>
        body > :not(#layout) { display:none }
        #layout { position:fixed; inset:0; background:white; color:red; font:bold 22px/30px monospace }
        #layout aside { height:40px }
        #layout .narrow { width:6px; height:6px; white-space:nowrap }
        #layout .empty::after { content:""; clear:both; display:table }
        #layout .generated::after { position:fixed; left:400px; top:10px; content:attr(data-label) }
      </style>
      <aside><div data-private class="empty"><b style="float:left">FLOAT</b></div></aside>
      <aside><div data-private style="display:contents;content-visibility:hidden">UNBOXED <span>CHILD</span></div></aside>
      <aside><div data-private class="narrow">OVERFLOW</div></aside>
      <aside><div data-private class="narrow" id="sized" data-label="GENERATED">
        <span style="position:absolute;left:80px;top:120px">ABSOLUTE</span>
        <span style="position:fixed;left:250px;top:120px">FIXED</span>
      </div></aside>
      <aside id="projected">SLOTTED <span class="narrow" style="display:inline-block">PROJECTED</span></aside>
      <aside><div data-private style="display:contents"><input style="color:red;font:inherit" value="INPUT"></div></aside>
      <aside data-private style="display:none"><b class="generated" data-label="HIDDEN"></b></aside>
      <aside style="background:lime;width:60px"></aside>
      <canvas width="40" height="20" style="position:fixed;left:20px;top:300px"></canvas>
      <div data-private style="display:contents"><canvas width="40" height="20" style="position:fixed;left:90px;top:300px"></canvas></div>
    \`
    document.body.append(root)
    document.querySelector('#projected').attachShadow({mode:'open'}).innerHTML = '<div data-private style="display:contents"><slot></slot></div>'
    return { width:innerWidth, height:innerHeight }
  })()`)
  try {
    const count = await divCount()
    await until(async () => {
      const control = await capture()
      const scale = control.getSize().height / viewport.height
      return Array.from({ length: 6 }, (_, i) => redPixels(control.crop({
        x: 0, y: Math.round(i * 40 * scale), width: control.getSize().width, height: Math.floor(40 * scale),
      }))).every(n => n > 20)
    }, 'all private layouts visibly painted in unmasked control')
    const masked = await screenshot()
    assert.equal(masked.state, 'available', masked.reason)
    const png = nativeImage.createFromBuffer(Buffer.from(masked.imageBase64, 'base64'))
    assert.equal(redPixels(png), 0, 'private content must be absent from the exported PNG')
    const { width, height } = png.getSize()
    const index = (Math.floor(260 * height / viewport.height) * width + Math.floor(30 * width / viewport.width)) * 4
    assert.deepEqual([...png.toBitmap().subarray(index, index + 3)], [0, 255, 0], 'public pixels survive')
    assert.equal(await divCount(), count)

    const { browserPrivateElements, browserReadScript } = await import('../dist/src/main/browser-read-script.js')
    const layout = await contents.executeJavaScript(`(${browserReadScript})('mask-state',{includeCanvas:true},(${browserPrivateElements})('(?!)'))`)
    const covered = x => layout.rectangles.some(r => x >= r.x && x < r.x + r.width && 310 >= r.y && 310 < r.y + r.height)
    assert.equal(covered(35), false, 'authorized public canvas')
    assert.equal(covered(105), true, 'canvas inside a private wrapper')

    // Unrendered fallback and unslotted children neither paint nor spend the rendered-node budget.
    await contents.executeJavaScript(`(() => {
      const host = document.createElement('aside')
      document.querySelector('#layout').append(host)
      host.attachShadow({mode:'open'}).innerHTML = '<span>Public</span>'
      for (let i = 0; i < 20005; i++) host.append(document.createTextNode('x'))
    })()`)
    assert.equal((await screenshot()).state, 'available', 'unassigned light children')
    await contents.executeJavaScript(`document.querySelector('canvas').innerHTML = '<span class="generated" data-label="FALLBACK"></span>'`)
    assert.equal((await screenshot()).state, 'available', 'unpainted canvas fallback')

    const generate = () => contents.executeJavaScript('document.querySelector("#sized").classList.add("generated")')
    contents.capturePage = async (...args) => { const image = await capture(...args); await generate(); return image }
    const changed = await screenshot()
    assert.equal(changed.state, 'unavailable')
    assert.match(changed.reason, /layout changed/)
    assert.equal(changed.imageBase64, undefined)
    contents.capturePage = capture
    const generated = await screenshot()
    assert.equal(generated.state, 'unavailable')
    assert.match(generated.reason, /generated content/)
    assert.equal(generated.imageBase64, undefined)
    assert.equal(await divCount(), count)

    await contents.executeJavaScript(`document.querySelector('#sized').classList.remove('generated')
      document.querySelector('#sized').style.whiteSpace = 'pre'
      document.querySelector('#sized').textContent = 'X\\n'.repeat(21000); void 0`)
    const large = await screenshot()
    assert.equal(large.state, 'unavailable')
    assert.equal(large.imageBase64, undefined)
    assert.equal(await divCount(), count)

    // A native disclosure triangle carries no private text. Chromium also computes pseudo styles
    // on replaced controls and canvases that never paint those labels.
    await contents.executeJavaScript(`(() => {
      const root = document.querySelector('#layout')
      root.replaceChildren(root.firstElementChild)
      root.insertAdjacentHTML('beforeend', '<style>#layout { color:black } .label::before { content:"LABEL"; position:fixed; top:90px; left:80px; color:red; font:bold 32px monospace }</style>'
        + '<details data-private><summary>Closed</summary>Body</details><details open><summary data-private>Open</summary>Body</details>'
        + '<textarea class="label"></textarea><canvas class="label"></canvas>')
      for (const type of ['text', 'email', 'password', 'search', 'tel', 'url', 'number', 'submit', 'reset', 'button']) {
        for (const appearance of ['auto', 'none']) {
          const input = document.createElement('input')
          input.className = 'label'
          input.type = type
          input.style.appearance = appearance
          root.append(input)
        }
      }
    })()`)
    await until(async () => redPixels(await capture()) === 0, 'unpainted labels on replaced elements')
    const controls = await screenshot()
    assert.equal(controls.state, 'available', controls.reason)
    assert.equal(controls.redacted, true)
    for (const type of ['checkbox', 'radio', 'date']) {
      await contents.executeJavaScript(`document.querySelector("#layout input").type = "${type}"`)
      await until(async () => redPixels(await capture()) > 30, type + ' label is painted')
      const blocked = await screenshot()
      assert.equal(blocked.state, 'unavailable', type)
      assert.equal(blocked.imageBase64, undefined)
    }

    // These labels have no text range, and a boxless pseudo can still paint with computed opacity zero.
    for (const rule of [
      'span { display:contents } span::before { content:attr(data-label); display:contents; opacity:0 }',
      'span { display:list-item } span::marker { content:attr(data-label) }',
      'span { display:list-item; list-style-type:"LABEL" }',
    ]) {
      await contents.executeJavaScript(`(() => {
        const root = document.querySelector('#layout')
        root.replaceChildren(root.firstElementChild)
        root.insertAdjacentHTML('beforeend', '<style>' + ${JSON.stringify(rule)} + '</style><span data-private data-label="LABEL" style="margin-left:240px"><b style="color:black">row</b></span>')
      })()`)
      await until(async () => redPixels(await capture()) > 30, 'visible generated label ' + rule)
      const result = await screenshot()
      assert.equal(result.state, 'unavailable', rule)
      assert.match(result.reason, /generated content/)
      assert.equal(result.imageBase64, undefined)
    }
  } finally {
    contents.capturePage = capture
    await contents.executeJavaScript('document.querySelector("#layout").remove()')
  }
  assert.equal(await divCount(), before)
}

if (!process.versions.electron) {
  await mkdir(artifacts, { recursive: true })
  await writeFile(join(artifacts, 'result.json'), '{"passed":false}')
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url), ...(process.argv.includes('--hidpi') ? ['--hidpi'] : [])], { env, stdio: 'inherit', windowsHide: true })
  const timer = setTimeout(() => child.kill(), 150000)
  try {
    const code = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', accept) })
    assert.equal(code, 0)
    assert.equal(JSON.parse(await readFile(join(artifacts, 'result.json'), 'utf8')).passed, true)
  } finally { clearTimeout(timer) }
} else {
  const { app, BrowserWindow, nativeImage } = await import('electron')
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  if (process.argv.includes('--hidpi')) app.commandLine.appendSwitch('force-device-scale-factor', '1.25')
  app.setPath('userData', join(artifacts, `profile-${Date.now()}`))
  void run().catch(error => { console.error(error); app.exit(1) })
  async function run() {
    await app.whenReady()
    const { BrowserDebug } = await import('../dist/src/main/browser-debug.js')
    const { browserCommand } = await import('../dist/src/cli/browser-control.js')
    const { prepareBrowserSessionEnvironment } = await import('../dist/src/main/browser-session.js')
    let writes = 0; let approval = false; let approvals = 0; let duringApproval = async () => {}; let approvalDescription = ''
    const site = createServer((request, response) => {
      if (request.url === '/write') { writes++; response.end('modified'); return }
      if (request.url === '/ticket.json') {
        response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'jiraSession=private-cookie; HttpOnly' })
        response.end(JSON.stringify({ key: 'APP-123', fields: { description: 'Captured ticket description', token: 'private-response-token', comment: ['Captured comment'] } })); return
      }
      if (request.url === '/frame') { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<h2>Attachment preview</h2><p>Frame attachment content</p><input value="private-frame-form">'); return }
      if (request.url === '/child') { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<h1>Linked issue APP-456</h1>'); return }
      response.writeHead(200, { 'content-type': 'text/html' })
      if (request.url === '/?slow') { setTimeout(() => sendTicket(response), 1500); return }
      sendTicket(response)
    })
    const sendTicket = response => {
      response.end(`<!doctype html><title>APP-123</title><style>body{font:16px sans-serif}section{height:1500px}</style>
        <h1>APP-123: Broken layout</h1><p>Description: verify dynamic ticket reading</p>
        <input type="password" value="private-password"><input type="text" value="private-username">
        <input type="hidden" value="private-hidden"><div hidden>private-hidden-text</div>
        <div data-private>private-marked</div><p>Authorization: Bearer private-inline</p>
        <p id="provider-token">ghp_abcdefghijklmnopqrstuvwxyz0123456789</p>
        <p id="api-token">Use API key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 for access</p>
        <p id="custom-auth">Authorization: Token opaque-private-token</p>
        <button role="tab" id="comments" onclick="document.getElementById('result').textContent='Comment by Alice: reproduced'">Comments</button>
        <a id="approval-link" href="/write?atl_token=private-link-token">Next</a>
        <button id="write" onclick="fetch('/write',{method:'POST'})">Delete issue</button>
        <a href="/child" target="_blank">Linked issue</a>
        <details><summary>Activity</summary><p>Activity: issue opened</p></details>
        <div id="result"></div><div id="dynamic"></div><iframe src="/frame"></iframe>
        <iframe src="http://localhost:${site.address().port}/frame"></iframe>
        <section>Scroll to more fields</section><p>Last field: priority high</p>
        <script>localStorage.setItem('token','private-storage');fetch('/ticket.json');setTimeout(()=>document.getElementById('dynamic').textContent='Dynamic linked issue APP-789',80)</script>`)
    }
    await new Promise(accept => site.listen(0, '127.0.0.1', accept))
    const window = new BrowserWindow({ show: false, width: 1000, height: 900 })
    await window.loadURL('data:text/html,<title>Browser reader fixture</title>')
    const endpoint = join(artifacts, 'control.json')
    const environment = await prepareBrowserSessionEnvironment(join(artifacts, 'helpers'), 'tab-1', process.env)
    Object.assign(process.env, environment, { COPILOT_DESKTOP_BROWSER_STATE: endpoint })
    const browser = new BrowserDebug(window, join(artifacts, `settings-${Date.now()}.json`), { endpointPath: endpoint,
      approveInteraction: async description => {
        approvalDescription = description; approvals++
        assert.equal(window.isVisible(), true, 'hidden owner must be shown before approval')
        assert.equal(window.isMinimized(), false, 'minimized owner must be restored before approval')
        await duringApproval(); return approval
      } })
    const second = new BrowserDebug(window, join(artifacts, `second-settings-${Date.now()}.json`), { endpointPath: join(artifacts, 'second-control.json') })
    try {
      browser.setBounds({ x: 0, y: 0, width: 900, height: 750 })
      window.showInactive()
      await browser.open(); await second.open()
      // The ticket's fetch runs while the never-loaded page's first document loads; Chromium 156 enables capture only after
      // a first commit, so the browser commits about:blank first. That entry must not stay in history, and while the slow
      // address loads the browser keeps showing it rather than the blank page.
      const ticket = `http://127.0.0.1:${site.address().port}/?slow`
      const shown = new Set()
      const watch = setInterval(() => shown.add(browser.snapshot.url), 20)
      try { await browser.navigate(ticket) } finally { clearInterval(watch) }
      shown.add(browser.snapshot.url)
      assert.ok(!shown.has('about:blank'), `the address never reads about:blank during a slow first load: ${[...shown]}`)
      assert.ok(shown.has(ticket))
      assert.deepEqual(browser.view.webContents.navigationHistory.getAllEntries().map(entry => entry.url), [ticket])
      assert.equal(browser.snapshot.canGoBack, false, 'Back does not return to the blank page that enabled capture')
      const page = String(browser.view.webContents.id)
      await until(async () => (await browserCommand(['snapshot', page])).text?.includes('Dynamic linked issue'), 'dynamic page snapshot')
      const snapshot = await browserCommand(['snapshot', page])
      const all = JSON.stringify(snapshot)
      for (const secret of ['private-password', 'private-username', 'private-hidden', 'private-hidden-text', 'private-marked', 'private-inline', 'private-storage',
        'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789', 'opaque-private-token', 'private-link-token']) assert.ok(!all.includes(secret), secret)
      assert.ok(snapshot.text.includes('Description: verify'))
      const shellSnapshot = await promisify(execFile)('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', environment.COPILOT_DESKTOP_BROWSER_HELPER, 'snapshot', page], {
        env: process.env, windowsHide: true, timeout: 60000,
      })
      assert.ok(JSON.parse(shellSnapshot.stdout).text.includes('Description: verify'), 'installed-app helper can read the live authenticated page')
      assert.ok(!snapshot.text.includes('Activity: issue opened'), 'collapsed content is not invented')
      const frames = await browserCommand(['frames', page])
      assert.equal(frames.frames.length, 3, 'main frame and same/cross-origin child frames')
      for (const frame of frames.frames.slice(1)) {
        const child = await browserCommand(['snapshot', page, frame.id])
        assert.ok(child.text.includes('Frame attachment content'), JSON.stringify(child))
        assert.ok(!JSON.stringify(child).includes('private-frame-form'))
      }
      const bodyList = await until(async () => {
        const data = await browserCommand(['responses', page]);
        await writeFile(join(artifacts, 'responses.json'), JSON.stringify(data, null, 2))
        return data.responses.some(record => record.url.endsWith('/ticket.json') && record.state === 'available') && data
      }, 'captured JSON body')
      const record = bodyList.responses.find(record => record.url.endsWith('/ticket.json'))
      const body = await browserCommand(['response', record.id])
      assert.ok(JSON.stringify(body).includes('Captured ticket description'))
      assert.ok(!JSON.stringify(body).includes('private-response-token'))
      const frameId = snapshot.frameId
      await browser.view.webContents.executeJavaScript(`(() => {
        const section = document.createElement('section');
        for (let i = 0; i < 700; i++) { const p = document.createElement('p'); p.textContent = 'Bulk field ' + i; section.append(p); }
        document.body.append(section);
      })()`)
      const seenFields = new Set()
      let offset = 0
      for (let chunk = 0; chunk < 25; chunk++) {
        const part = await browserCommand(['snapshot', page, frameId, String(offset)])
        for (const match of part.text.matchAll(/Bulk field (\d+)/g)) seenFields.add(Number(match[1]))
        if (part.nextOffset === null) break
        assert.ok(part.nextOffset > offset, 'snapshot pagination must make progress')
        offset = part.nextOffset
      }
      assert.equal(seenFields.size, 700, 'all fields on a large ticket are readable across bounded snapshots')
      const find = (snap, label) => snap.dom.find(node => node.tag === '#text' && node.text === label)?.parent
      const comments = find(snapshot, 'Comments')
      assert.ok(comments)
      const beforeApproval = await browserCommand(['snapshot', page])
      const firstChunkControl = find(beforeApproval, 'Comments')
      await browserCommand(['snapshot', page, frameId, String(beforeApproval.nextOffset)])
      await assert.rejects(browserCommand(['activate', page, frameId, beforeApproval.snapshotId, firstChunkControl]), /stale|unavailable/)
      await browser.view.webContents.executeJavaScript(`document.getElementById('approval-link').setAttribute('aria-label', 'Next\\n\\n' + 'misleading '.repeat(100))`)
      let linkSnapshot = await browserCommand(['snapshot', page])
      window.hide()
      const deniedLink = await browserCommand(['activate', page, frameId, linkSnapshot.snapshotId, find(linkSnapshot, 'Next')])
      assert.equal(deniedLink.state, 'denied')
      assert.ok(approvalDescription.includes('Link destination: http://127.0.0.1:'))
      assert.ok(approvalDescription.includes('/write?atl_token=%5Bredacted%5D'))
      assert.ok(!approvalDescription.includes('private-link-token'))
      const dialogLabel = approvalDescription.match(/“([^”]*)”/)?.[1]
      assert.ok(dialogLabel && dialogLabel.length <= 200 && !/[\r\n]/.test(dialogLabel))
      window.minimize()
      await until(() => window.isMinimized(), 'fixture owner minimized')
      linkSnapshot = await browserCommand(['snapshot', page])
      await browserCommand(['activate', page, frameId, linkSnapshot.snapshotId, find(linkSnapshot, 'Next')])
      const restoredSnapshot = await browserCommand(['snapshot', page])
      let activation = await browserCommand(['activate', page, frameId, restoredSnapshot.snapshotId, find(restoredSnapshot, 'Comments')])
      assert.equal(activation.state, 'denied'); assert.equal(writes, 0)
      assert.ok(!(await browserCommand(['snapshot', page])).text.includes('Comment by Alice'))
      approval = true
      let current = await browserCommand(['snapshot', page])
      activation = await browserCommand(['activate', page, frameId, current.snapshotId, find(current, 'Comments')])
      assert.equal(activation.state, 'activated')
      current = await browserCommand(['snapshot', page]); assert.ok(current.text.includes('Comment by Alice'))
      await browserCommand(['activate', page, frameId, current.snapshotId, find(current, 'Activity')])
      current = await browserCommand(['snapshot', page]); assert.ok(current.text.includes('Activity: issue opened'))
      const beforeScroll = current.viewport.scrollY
      await browserCommand(['scroll', page, frameId, '700'])
      current = await browserCommand(['snapshot', page]); assert.ok(current.viewport.scrollY > beforeScroll)
      await browserCommand(['scroll', page, frameId, '-700'])
      window.minimize()
      await until(() => window.isMinimized(), 'minimized screenshot owner')
      const minimizedStart = Date.now()
      const minimizedScreenshot = await browserCommand(['screenshot', page])
      assert.equal(minimizedScreenshot.state, 'unavailable')
      assert.match(minimizedScreenshot.reason, /Restore and show/)
      assert.ok(Date.now() - minimizedStart < 5000, 'minimized screenshots do not wait for the 10 second inspection timeout')
      assert.ok((await browserCommand(['snapshot', page])).text.includes('APP-123'), 'text reads remain available while minimized')
      window.restore()
      await until(() => !window.isMinimized(), 'restored screenshot owner')
      window.hide()
      assert.equal((await browserCommand(['screenshot', page])).state, 'unavailable', 'hidden owners cannot provide fresh screenshots')
      window.show()
      const divCount = await browser.view.webContents.executeJavaScript('document.querySelectorAll("div").length')
      const protectedGeometry = await browser.view.webContents.executeJavaScript(`({ viewport: { width: innerWidth, height: innerHeight }, boxes: ['provider-token','api-token','custom-auth'].map(id => {
        const box = document.getElementById(id).getBoundingClientRect(); return { x: box.x, y: box.y, width: box.width, height: box.height };
      }) })`)
      const screenshotPath = join(artifacts, `ticket-${Date.now()}.png`)
      const screenshot = await browserCommand(['screenshot', page, screenshotPath])
      assert.equal(screenshot.state, 'available', JSON.stringify(screenshot)); assert.equal(screenshot.redacted, true)
      assert.ok((await readFile(screenshotPath)).length > 100)
      const pixels = nativeImage.createFromBuffer(await readFile(screenshotPath))
      const bitmap = pixels.toBitmap(); const pixelSize = pixels.getSize()
      for (const box of protectedGeometry.boxes) {
        const x = Math.floor((box.x + box.width - 3) * pixelSize.width / protectedGeometry.viewport.width)
        const y = Math.floor((box.y + 3) * pixelSize.height / protectedGeometry.viewport.height)
        assert.ok(y >= 0 && y < pixelSize.height && x >= 0 && x < pixelSize.width, 'credential masking is tested inside the viewport')
        const index = (y * pixelSize.width + x) * 4
        assert.deepEqual([...bitmap.subarray(index, index + 3)], [17, 17, 17], 'pasted credentials must be covered in the actual PNG')
      }
      assert.equal(await browser.view.webContents.executeJavaScript('document.querySelectorAll("div").length'), divCount, 'screenshot masks removed')
      // Scan the whole PNG, rather than sampling settled layout coordinates.
      // Scroll + immediate capture can expose an older compositor frame whose
      // credentials no longer align with the DOM's current mask rectangles.
      await browser.view.webContents.executeJavaScript(`['provider-token','api-token','custom-auth'].forEach(id => document.getElementById(id).style.color='#ff0000')`)
      const controlRedPixels = await until(async () => redPixels(await browser.view.webContents.capturePage()), 'unmasked red-credential detector control')
      assert.ok(controlRedPixels > 100, 'unmasked credential text must be detectable')
      const screenshotStress = { attempts: 160, available: 0, controlRedPixels, leaks: 0 }
      for (let i = 0; i < screenshotStress.attempts; i++) {
        await browserCommand(['scroll', page, frameId, String([9, -9, 37, -37, 120, -120, 250, -250][i % 8])])
        const capture = await browserCommand(['screenshot', page])
        if (capture.state === 'unavailable') { assert.equal(capture.imageBase64, undefined); continue }
        assert.equal(capture.state, 'available'); screenshotStress.available++
        const png = Buffer.from(capture.imageBase64, 'base64')
        const exposed = redPixels(nativeImage.createFromBuffer(png))
        if (exposed) {
          screenshotStress.leaks++
          await writeFile(join(artifacts, 'scroll-credential-leak.png'), png)
          await writeFile(join(artifacts, 'scroll-screenshot-stress.json'), JSON.stringify({ ...screenshotStress, failedIteration: i, exposed }, null, 2))
        }
        assert.equal(exposed, 0, `credential pixels exposed after immediate scroll/capture at iteration ${i}`)
      }
      assert.ok(screenshotStress.available >= 120, 'paint-safe captures must remain usable during the stress run')
      await writeFile(join(artifacts, 'scroll-screenshot-stress.json'), JSON.stringify(screenshotStress, null, 2))
      await browser.view.webContents.executeJavaScript(`['provider-token','api-token','custom-auth'].forEach(id => document.getElementById(id).style.color='')`)
      await browserCommand(['scroll', page, frameId, '-2000'])
      // A page that cannot paint must not call capturePage or export an image.
      const contents = browser.view.webContents
      const world = await contents.debugger.sendCommand('Page.createIsolatedWorld', { frameId, worldName: 'desktop-browser-reader', grantUniveralAccess: false })
      const fixtureEvaluate = expression => contents.debugger.sendCommand('Runtime.evaluate', { contextId: world.executionContextId, expression })
      const originalCapture = contents.capturePage.bind(contents)
      let captureCalls = 0
      contents.capturePage = async (...args) => { captureCalls++; return originalCapture(...args) }
      await fixtureEvaluate('globalThis.__fixtureRaf = requestAnimationFrame; requestAnimationFrame = () => 0')
      try {
        const paintStart = Date.now()
        const stalled = await browserCommand(['screenshot', page])
        assert.equal(stalled.state, 'unavailable'); assert.match(stalled.reason, /painting/)
        assert.equal(stalled.imageBase64, undefined); assert.equal(captureCalls, 0)
        assert.ok(Date.now() - paintStart < 2500, 'stopped painting fails closed promptly')
      } finally {
        await fixtureEvaluate('requestAnimationFrame = globalThis.__fixtureRaf; delete globalThis.__fixtureRaf')
        contents.capturePage = originalCapture
      }
      assert.equal(await contents.executeJavaScript('document.querySelectorAll("div").length'), divCount, 'paint-timeout masks removed')
      contents.capturePage = async (...args) => {
        const image = await originalCapture(...args)
        await contents.executeJavaScript('document.body.style.paddingTop="25px"')
        return image
      }
      try {
        const changed = await browserCommand(['screenshot', page])
        assert.equal(changed.state, 'unavailable'); assert.match(changed.reason, /layout changed/)
        assert.equal(changed.imageBase64, undefined, 'layout-changed pixels are discarded')
      } finally { contents.capturePage = originalCapture; await contents.executeJavaScript('document.body.style.paddingTop=""') }
      await checkPrivateLayout(contents, () => browserCommand(['screenshot', page]), nativeImage)
      // Approval cannot be reused for a stale snapshot or a control changed during the dialog.
      current = await browserCommand(['snapshot', page])
      duringApproval = () => browser.view.webContents.executeJavaScript('document.getElementById("comments").textContent="Changed control"')
      await assert.rejects(browserCommand(['activate', page, frameId, current.snapshotId, find(current, 'Comments')]), /stale|unavailable/)
      duringApproval = async () => {}
      approval = false
      current = await browserCommand(['snapshot', page])
      await browserCommand(['activate', page, frameId, current.snapshotId, find(current, 'Delete issue')])
      assert.equal(writes, 0, 'no unapproved ticket write')
      // An approval arriving after the caller disconnects cannot activate a control.
      const cancellationControl = JSON.parse(await readFile(endpoint, 'utf8'))
      let releaseApproval; let approvalEntered = false
      duringApproval = () => { approvalEntered = true; return new Promise(resolve => { releaseApproval = resolve }) }
      approval = true
      current = await browserCommand(['snapshot', page])
      const cancel = new AbortController()
      const cancelArgs = new URLSearchParams()
      for (const arg of [page, frameId, current.snapshotId, find(current, 'Delete issue')]) cancelArgs.append('arg', arg)
      const pendingActivation = fetch(`http://127.0.0.1:${cancellationControl.port}/read/activate?${cancelArgs}`, {
        method: 'POST', headers: { authorization: `Bearer ${cancellationControl.token}` }, signal: cancel.signal,
      }).catch(error => error)
      await until(() => approvalEntered, 'approval entered before disconnect')
      cancel.abort(); await pendingActivation
      await delay(100); releaseApproval()
      duringApproval = async () => {}
      await until(async () => { try { return Boolean(await browserCommand(['tabs'])) } catch { return false } }, 'cancelled activation completes')
      assert.equal(writes, 0, 'disconnected approval cannot write')
      current = await browserCommand(['snapshot', page]); approval = true
      await browserCommand(['activate', page, frameId, current.snapshotId, find(current, 'Linked issue')])
      const tabs = await until(async () => { const list = await browserCommand(['tabs']); return list.tabs.length === 2 && list }, 'linked issue new tab')
      await browserCommand(['select', page]); assert.equal(browser.snapshot.activePageId, Number(page))
      const otherPage = String(tabs.tabs.find(tab => tab.id !== Number(page)).id)
      assert.ok((await browserCommand(['snapshot', otherPage])).text.includes('Linked issue APP-456'))
      await assert.rejects(browserCommand(['snapshot', String(second.view.webContents.id)]), /unavailable in this session/)
      const control = JSON.parse(await readFile(endpoint, 'utf8'))
      const route = `http://127.0.0.1:${control.port}/read/snapshot?arg=${page}`
      assert.equal((await fetch(route)).status, 401)
      assert.equal((await fetch(route, { headers: { authorization: `Bearer ${control.token}`, origin: 'https://jira.test' } })).status, 403)
      assert.equal((await fetch(route, { method: 'POST', headers: { authorization: `Bearer ${control.token}` } })).status, 405)
      // Native tools must remain usable, and diagnostics must not depend on CDP.
      await browserCommand(['select', page]); browser.action('view:network')
      await until(() => browser.view.webContents.devToolsWebContents?.getURL().startsWith('devtools://'), 'native DevTools')
      assert.ok((await browserCommand(['snapshot', page])).text.includes('APP-123'))
      assert.equal((await browserCommand(['screenshot', page])).state, 'unavailable', 'hidden Page surface is not returned as a stale screenshot')
      await browser.view.webContents.executeJavaScript('fetch("/ticket.json?after-tools")')
      await until(async () => (await browserCommand(['responses', page])).responses.some(record => record.url.includes('after-tools')), 'capture with native DevTools')
      browser.action('clear-network')
      assert.equal((await browserCommand(['responses'])).responses.length, 0)
      assert.equal((await browserCommand(['response', record.id])).state, 'unavailable')
      await writeFile(join(artifacts, 'snapshot.json'), JSON.stringify(snapshot, null, 2))
      await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: true, dynamicContent: true, frames: true,
        responses: true, privacy: true, approvalCancellation: true, disconnectedApproval: true, staleApproval: true,
        installedHelper: true, pagination: true, stalePaginatedControl: true, approvalDestination: true, restoredApprovalOwner: true,
        providerTokenMasking: true, minimizedScreenshot: true, hiddenScreenshot: true, screenshotPixelSize: pixelSize,
        screenshotViewport: protectedGeometry.viewport, hidpi: process.argv.includes('--hidpi'),
        screenshotStress, paintTimeout: true, changingScreenshotLayout: true,
        tabs: true, isolation: true, nativeDevTools: true, approvals }, null, 2))
      console.log('Browser reader check passed: dynamic tickets, frames, bodies, masked screenshots, approvals, isolation and native tools.')
    } finally { await browser.dispose(); await second.dispose(); window.destroy(); site.closeAllConnections(); site.close(); app.quit() }
  }
}
