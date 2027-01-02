import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

if (!process.versions.electron) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawnSync((await import('electron')).default, [fileURLToPath(import.meta.url)],
    { env, windowsHide: true, stdio: 'inherit', timeout: 90000 })
  assert.equal(child.status, 0)
} else {
  const { app, BrowserWindow } = await import('electron')
  const root = resolve('test-results/browser-background', String(Date.now()))
  app.setPath('userData', root)
  // Use default Chromium occlusion and timer behavior.
  void app.whenReady().then(async () => {
    const { BrowserDebug } = await import('../dist/src/main/browser-debug.js')
    const site = createServer((_, response) => {
      response.setHeader('content-type', 'text/html')
      response.end(`<!doctype html><button id="single" onclick="this.textContent=event.isTrusted">single</button>
        <button id="twice" ondblclick="this.textContent=event.isTrusted">double</button>
        <input id="field" value="old" oninput="this.dataset.changed='yes'" onkeydown="this.dataset.key=event.key">
        <select id="choice" onchange="this.dataset.changed=this.value"><option>a</option><option>b</option></select>
        <div id="box" style="height:50px;overflow:auto"><div style="height:300px">scroll</div></div>
        <button id="over" onmouseover="this.textContent='entered'">hover</button>`)
    })
    await new Promise(done => site.listen(0, '127.0.0.1', done))
    const window = new BrowserWindow({ show: false })
    await window.loadURL('data:text/html,host')
    const browser = new BrowserDebug(window, resolve(root, 'settings.json'), {})
    const bounds = { x: 0, y: 0, width: 640, height: 400 }
    const run = steps => browser.reader.test({ description: 'Background input', expected: 'DOM events delivered', steps }, new AbortController().signal)
    const visible = { action: 'assert', selector: '#single', condition: 'visible' }
    const click = { action: 'click', selector: '#single' }
    const wait = { action: 'waitFor', selector: '#ready', condition: 'visible' }
    try {
      browser.setBounds(bounds)
      window.showInactive()
      await browser.open()
      await browser.navigate('http://127.0.0.1:' + site.address().port)
      const contents = browser.view.webContents
      const js = expression => contents.executeJavaScript(expression)
      for (const mode of ['pane', 'console', 'hide', 'minimize']) {
        if (mode === 'pane') browser.setBounds(null)
        else if (mode === 'console') browser.action('view:console')
        else window[mode]()
        await delay(400)
        assert.equal(browser.snapshot.testing.enabled, false, mode)
        assert.equal(browser.snapshot.testing.backgroundReady, true)
        await assert.rejects(run([click, visible, { action: 'screenshot' }]), /Show browser page/)
        assert.equal(await js('single.textContent'), 'single')
        if (mode === 'pane') {
          await js(`(() => {
            const box = document.createElement('input'), other = document.createElement('input')
            box.id = 'redirect'; box.value = 'old text'
            other.id = 'other'; other.value = 'other'
            other.oninput = () => { other.dataset.edited = 'yes' }
            box.onselect = () => { other.focus(); other.select() }
            document.body.append(box, other)
          })()`)
          const redirected = await run([{ action: 'fill', selector: '#redirect', value: 'new' }, visible])
          assert.equal(redirected.status, 'failed', JSON.stringify(redirected.steps))
          assert.match(JSON.stringify(redirected.steps), /Input focus changed/)
          assert.deepEqual(await js('[redirect.value,other.value,other.hasAttribute("data-edited")]'), ['old text', 'other', false])
        }
        const report = await run([
          { action: 'discover' }, click, { action: 'doubleClick', selector: '#twice' },
          { action: 'fill', selector: '#field', value: 'new' },
          { action: 'press', selector: '#field', key: 'Enter' },
          { action: 'select', selector: '#choice', value: 'b' },
          { action: 'scroll', selector: '#box', pixels: 40 },
          { action: 'hover', selector: '#over' }, visible,
        ])
        assert.equal(report.status, 'passed', JSON.stringify(report.steps.filter(step => step.status !== 'passed')))
        assert.equal(report.evidence.visibilityRequired, false)
        assert.deepEqual(await js('[single.textContent,twice.textContent,field.value,field.dataset.changed,field.dataset.key,choice.dataset.changed,box.scrollTop,over.textContent]'),
          ['true', 'true', 'new', 'yes', 'Enter', 'b', 40, 'entered'], mode)
        assert.equal(contents.getBackgroundThrottling(), true)
        assert.equal(window.isFocused(), false)
        assert.equal(browser.snapshot.testing.enabled, false)
        if (window.isMinimized()) window.restore()
        window.showInactive()
        browser.setBounds(bounds)
        browser.action('view:page')
        await delay(300)
        await browser.navigate('http://127.0.0.1:' + site.address().port)
        console.log(mode, 'passed')
      }
      const pending = run([wait, click, visible])
      await delay(150)
      browser.setBounds(null)
      assert.equal(browser.testActivity?.pageId, contents.id, 'a background-capable test stays indicated')
      await js('document.body.id="ready"')
      assert.equal((await pending).status, 'passed')
      assert.equal(browser.testActivity, null)
      const stopped = run([{ ...wait, selector: '#never' }, visible])
      await delay(150)
      await assert.rejects(run([visible]), /Another browser inspection/)
      assert.equal(browser.testActivity?.pageId, contents.id, 'a refused test cannot clear a live one')
      browser.action('testing:off')
      assert.equal(browser.testActivity, null, 'Stop clears activity before report cleanup')
      assert.equal((await stopped).stop.reason, 'user-stopped')
      assert.equal(contents.getBackgroundThrottling(), true)
      const frames = browser.reader.frames
      browser.reader.frames = async () => { throw new Error('fixture setup failure') }
      try { await assert.rejects(run([visible]), /fixture setup failure/) }
      finally { browser.reader.frames = frames }
      assert.equal(browser.testActivity, null, 'setup failure clears the admitted run')
      let revoked = false
      const cursor = {
        active: () => contents.id,
        validate: () => { if (revoked) throw new Error('Session switched') },
      }
      const interrupted = browser.reader.withCursor(cursor, () => run([{ ...wait, selector: '#never' }, click, visible]))
      await delay(300)
      revoked = true
      assert.equal(browser.testActivity, null, 'an invalid session stops being indicated immediately')
      assert.equal((await interrupted).stop.reason, 'client-disconnected')
      assert.equal(contents.getBackgroundThrottling(), true)
      assert.equal((await run([{ action: 'reload' }, visible])).status, 'passed')
      browser.setBounds(bounds)
      // Reproduce a hide between the pointer move and the frame timeout deterministically.
      const evaluate = browser.reader.evaluate
      browser.reader.evaluate = async function (page, frame, operation, ...args) {
        if (operation !== 'settle') return evaluate.call(this, page, frame, operation, ...args)
        browser.setBounds(null)
        return { painted: false }
      }
      try {
        assert.equal((await run([click, visible])).status, 'passed')
        assert.equal(browser.view.getVisible(), false)
        assert.equal(await js('single.textContent'), 'true')
        // A hidden fill must not proceed when the queued selection events have not been confirmed.
        const unpainted = await run([{ action: 'fill', selector: '#field', value: 'new' }, visible])
        assert.equal(unpainted.status, 'failed', JSON.stringify(unpainted.steps))
        assert.equal(browser.testActivity, null)
        assert.match(JSON.stringify(unpainted.steps), /page-not-painting/)
        assert.deepEqual(await js('[field.value,field.hasAttribute("data-changed"),field.hasAttribute("data-key")]'), ['old', false, false])
      } finally {
        browser.reader.evaluate = evaluate
        browser.setBounds(bounds)
      }
      for (const view of ['console', 'network', 'devtools', 'activity']) {
        browser.setBounds(bounds)
        browser.action('view:page')
        await delay(150)
        const visibleOnly = run([{ ...wait, selector: '#never' }, visible, { action: 'screenshot' }])
        const waitDeadline = Date.now() + 10000
        while (browser.snapshot.testing.currentAction?.action !== 'waitFor') {
          if (Date.now() > waitDeadline) throw new Error(`Timed out waiting for visible-only test setup (${view})`)
          await delay(25)
        }
        assert.equal(browser.snapshot.testing.running, true, view)
        browser.action(`view:${view}`)
        assert.equal(browser.testActivity, null, `switching to ${view} clears activity badge immediately`)
        const cancelled = await visibleOnly
        assert.equal(cancelled.status, 'cancelled', `${view}: ${JSON.stringify(cancelled)}`)
        assert.equal(cancelled.stop?.reason, 'page-hidden', `${view}: ${JSON.stringify(cancelled.stop)}`)
        browser.action('view:page')
      }
      for (const move of ['popOutPage', 'returnPage']) {
        const moving = run([{ ...wait, selector: '#never' }, visible])
        await delay(200)
        assert.equal(browser.snapshot.testing.running, true)
        browser[move](contents.id)
        assert.equal(browser.testActivity, null, 'a move that cancels the test clears its badge')
        const report = await moving
        assert.equal(report.status, 'cancelled')
        assert.equal(report.stop.reason, 'page-hidden')
        browser.setBounds(null)
      }
    } finally {
      await browser.dispose()
      window.destroy()
      site.closeAllConnections()
      site.close()
    }
    app.quit()
  }).catch(error => { console.error(error); app.exit(1) })
}
