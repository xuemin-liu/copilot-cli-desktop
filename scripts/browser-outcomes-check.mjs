// Popup-or-dialog waits, stop reasons, delivery versus inspection, and read-only inspection, in a real browser.
// Isolated Electron profile and local fixture servers; no model calls and no PowerShell.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const artifacts = resolve('test-results/browser-outcomes')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (read, name) => {
  const end = Date.now() + 15000
  while (Date.now() < end) { const value = await read(); if (value) return value; await delay(50) }
  throw new Error(`Timed out: ${name}`)
}
if (!process.versions.electron) {
  await mkdir(artifacts, { recursive: true })
  await writeFile(join(artifacts, 'result.json'), '{"passed":false}')
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url)], { env, stdio: 'inherit', windowsHide: true })
  const timer = setTimeout(() => child.kill(), 150000)
  try {
    const code = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', accept) })
    assert.equal(code, 0)
    assert.equal(JSON.parse(await readFile(join(artifacts, 'result.json'), 'utf8')).passed, true)
  } finally { clearTimeout(timer) }
} else {
  const { app, BrowserWindow, webContents } = await import('electron')
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.setPath('userData', join(artifacts, `profile-${Date.now()}`))
  void run().catch(error => { console.error(error); app.exit(1) })
  async function run() {
    await app.whenReady()
    const { BrowserDebug } = await import('../dist/src/main/browser-debug.js')
    const { browserCommand } = await import('../dist/src/cli/browser-control.js')
    const site = createServer((request, response) => {
      response.setHeader('content-type', 'text/html')
      if (request.url === '/elsewhere') { response.end('<p id="other">Login</p>'); return }
      if (request.url === '/redirect') { response.writeHead(302, { location: '/elsewhere' }); response.end(); return }
      if (request.url?.startsWith('/viewer')) { response.end('<p id="viewer-ready">Viewer</p>'); return }
      if (request.url === '/next') { response.end('<p id="next">Next document</p>'); return }
      if (request.url === '/discover-child') {
        response.end('<!doctype html><button id="child-go" onclick="location.href=\'/discover-child-next\'">Child Go</button><button id="child-go-slow" onclick="location.href=\'/discover-child-slow\'">Child Go Slow</button><button id="child-stay">Child Stay</button>')
        return
      }
      if (request.url === '/discover-child-slow') {
        setTimeout(() => response.end('<!doctype html><button id="child-slow-arrived">Child Slow Arrived</button>'), 250)
        return
      }
      if (request.url === '/discover-child-next') {
        response.end('<!doctype html><button id="child-arrived">Child Arrived</button>')
        return
      }
      if (request.url === '/discover-after') {
        response.end(`<!doctype html>
          <button id="reveal-raf">Reveal rAF</button>
          <button id="confirm-and-reveal">Confirm and reveal</button>
          <button id="confirm-then-late-alert">Confirm then late alert</button>
          <button id="optional-hidden" hidden>Optional hidden</button>
          <button id="noop-btn">No-op</button>
          <iframe id="child-nav-frame" src="/discover-child" style="display:block;width:260px;height:100px;border:1px solid #888"></iframe>
          <script>
            document.querySelector('#reveal-raf').onclick = () => {
              requestAnimationFrame(() => {
                if (document.querySelector('#raf-created')) return
                const btn = document.createElement('button')
                btn.id = 'raf-created'
                btn.textContent = 'Created on rAF'
                document.body.append(btn)
              })
            }
            document.querySelector('#confirm-and-reveal').onclick = () => {
              if (confirm('Proceed?')) {
                const btn = document.createElement('button')
                btn.id = 'after-confirm'
                btn.textContent = 'After confirm'
                document.body.append(btn)
              }
            }
            document.querySelector('#confirm-then-late-alert').onclick = () => {
              confirm('First?')
              requestAnimationFrame(() => alert('Second unexpected'))
            }
          </script>`)
        return
      }
      if (request.url === '/modal-frame') {
        response.end('<!doctype html><button id="outside">Frame outside</button><dialog><button id="inside">Frame inside</button></dialog>')
        return
      }
      if (request.url === '/modal-inspect') {
        response.end(`<!doctype html>
          <button id="outside">Page outside</button>
          <dialog id="first"><button id="in-first">First</button></dialog>
          <dialog id="second"><button id="in-second">Second</button></dialog>
          <div popover="manual">Popover</div>
          <iframe src="/modal-frame"></iframe>
          <section>
            <div id="shadow-host">
              <div><button id="slotted">Slotted</button></div>
              <button id="inert-slotted" slot="inert">Inert slotted</button>
              <button id="outside-slotted" slot="outside">Outside slotted</button>
            </div>
            <div id="forwarding-host"><button id="forwarded">Forwarded</button></div>
          </section>
          <script>
            const makeShadowModal = mode => {
              const root = document.querySelector('#shadow-host').attachShadow({ mode });
              root.innerHTML = '<dialog><slot></slot><section inert><slot name="inert"></slot></section></dialog><slot name="outside"></slot>';
              root.querySelector('dialog').showModal();
              return document.querySelector('#slotted').parentElement.assignedSlot === null;
            };
            const showForwardedModal = () => {
              const outer = document.querySelector('#forwarding-host').attachShadow({ mode: 'closed' });
              outer.innerHTML = '<div><slot></slot></div>';
              const inner = outer.firstElementChild.attachShadow({ mode: 'closed' });
              inner.innerHTML = '<dialog><slot></slot></dialog>';
              inner.querySelector('dialog').showModal();
            };
          </script>`)
        return
      }
      response.end(`<!doctype html><style>#cover{position:fixed;left:0;top:200px;width:300px;height:60px;background:#fff}</style>
        <button id="open">Open viewer</button><button id="open-later">Open viewer later</button><button id="open-redirect">Open redirect</button><button id="alert-open">Alert then open</button><button id="late-alert-open">Late alert then open</button>
        <button id="warn">Show warning</button><section id="warning" hidden><p>Study warning</p></section>
        <a id="same-origin" href="/next">Next</a>
        <div id="hidden-parent" style="display:none"><button id="hidden-button">Hidden</button></div>
        <button id="aria-hidden" aria-hidden="true">Aria hidden</button><button id="disabled" disabled>Disabled</button>
        <button id="covered" style="position:fixed;left:10px;top:210px">Covered</button><div id="cover"></div>
        <div data-private><button id="private-button" title="Secret">Secret name</button></div>
        <details><summary id="summary"><span id="summary-span">More</span><span id="summary-host"></span></summary><summary id="second-summary">Second</summary><button id="in-details">Inside details</button><details open><summary id="inner-summary">Inner</summary></details></details>
        <fieldset disabled><legend><button id="legend-button">Active</button></legend><button id="body-button">Inactive</button></fieldset>
        <div id="inspect-fixtures" style="position:absolute;top:320px;left:0"><input id="vanish" value="draft"><slotted-details id="slotted"><span slot="label" id="slotted-label">Label</span><button id="slotted-body">Body</button></slotted-details><closed-details id="closed-root"><button id="closed-root-body">Closed root body</button></closed-details><open-body id="open-body"><button id="open-body-button">Opened by CSS</button></open-body><inert-slot id="inert-slot"><button id="inert-slotted">Inert</button></inert-slot><clear-slot id="clear-slot"><button id="clear-slotted">Clear</button></clear-slot><div id="contents" style="display:contents"><span>Contents</span></div><inert-closed id="inert-closed"><button id="inert-closed-button">Inert closed</button></inert-closed><clear-closed id="clear-closed"><button id="clear-closed-button">Clear closed</button></clear-closed></div>
        <div id="modal-fixtures" style="position:absolute;top:420px;left:0"><button id="open-modal" onclick="document.querySelector('#modal').showModal()">Open modal</button><button id="outside-modal">Outside</button><section inert><dialog id="modal"><button id="in-modal">Inside</button><div inert><button id="inert-in-modal">Inert inside</button></div></dialog></section></div>
        <div style="content-visibility:hidden"><button id="in-skipped">Skipped</button></div>
        <script>
          document.querySelector('#open').onclick = () => window.open('/viewer/1?study=secret')
          document.querySelector('#open-later').onclick = () => setTimeout(() => window.open('/viewer/2'), 300)
          document.querySelector('#open-redirect').onclick = () => window.open('/redirect')
          document.querySelector('#alert-open').onclick = () => { alert('Unexpected'); window.open('/viewer/1') }
          document.querySelector('#closed-root').attachShadow({ mode: 'closed' }).innerHTML = '<details><summary>Closed</summary><slot></slot></details>'
          document.querySelector('#open-body').attachShadow({ mode: 'open' }).innerHTML = '<style>details::details-content { content-visibility: visible; display: block }</style><details><summary>Open</summary><slot></slot></details>'
          document.querySelector('#inert-slot').attachShadow({ mode: 'open' }).innerHTML = '<section inert><slot></slot></section>'
          document.querySelector('#clear-slot').attachShadow({ mode: 'open' }).innerHTML = '<section style="opacity:0"><slot></slot></section>'
          document.querySelector('#inert-closed').attachShadow({ mode: 'closed' }).innerHTML = '<section inert><slot></slot></section>'
          document.querySelector('#clear-closed').attachShadow({ mode: 'closed' }).innerHTML = '<section style="opacity:0"><slot></slot></section>'
          document.querySelector('#slotted').attachShadow({ mode: 'open' }).innerHTML = '<details><summary><slot name="label"></slot></summary><slot></slot></details>'
          document.querySelector('#vanish').oninput = event => { if (!event.target.value) event.target.remove() }
          document.querySelector('#summary-host').attachShadow({ mode: 'open' }).innerHTML = '<b id="summary-shadow">Shadow</b>'
          document.querySelector('#late-alert-open').onclick = () => setTimeout(() => { alert('Late'); window.open('/viewer/1') }, 400)
          document.querySelector('#warn').onclick = () => setTimeout(() => { document.querySelector('#warning').hidden = false }, 300)
        </script>`)
    })
    const foreignModalSite = createServer((_request, response) => {
      response.setHeader('content-type', 'text/html')
      response.end('<!doctype html><button id="outside">Foreign outside</button><dialog><button id="inside">Foreign inside</button></dialog><script>document.querySelector("dialog").showModal()</script>')
    })
    await Promise.all([new Promise(accept => site.listen(0, '127.0.0.1', accept)), new Promise(accept => foreignModalSite.listen(0, '127.0.0.1', accept))])
    const url = `http://127.0.0.1:${site.address().port}/`
    const window = new BrowserWindow({ show: false, width: 1000, height: 800 })
    await window.loadURL('data:text/html,<title>Browser outcomes fixture</title>')
    const endpoint = join(artifacts, 'control.json')
    process.env.COPILOT_DESKTOP_BROWSER_STATE = endpoint
    const browser = new BrowserDebug(window, join(artifacts, `settings-${Date.now()}.json`), { endpointPath: endpoint })
    let sequence = 0
    const plan = steps => ({ description: 'Outcome check', expected: 'Outcomes are reported', steps })
    const execute = async steps => {
      const input = join(artifacts, `plan-${++sequence}.json`)
      await writeFile(input, JSON.stringify(plan(steps)))
      return browserCommand(['test', input])
    }
    const request = async (value, signal) => {
      const controller = JSON.parse(await readFile(endpoint, 'utf8'))
      return fetch(`http://127.0.0.1:${controller.port}/test`, { method: 'POST', headers: { authorization: `Bearer ${controller.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(value), ...(signal ? { signal } : {}) })
    }
    const fresh = async () => {
      // One test page, selected, and nothing else open.
      // A popup a run left behind may still be loading its own address: let it finish, so it cannot replace the next one.
      await until(() => browser.snapshot.pages.every(page => !page.loading), 'pages loaded')
      for (const page of browser.snapshot.pages) if (page.id !== browser.snapshot.activePageId) await browser.closePage(page.id)
      await browser.navigate(url)
      await until(() => !browser.snapshot.loading && browser.snapshot.url === url, 'test page loaded')
      return browser.snapshot.activePageId
    }
    const popupOrWarning = (expected = `${url}viewer*`) => ({ action: 'assert', label: 'Popup or warning', timeoutMs: 5000,
      any: [{ condition: 'popupOpened', expected }, { selector: '#warning', condition: 'visible' }] })
    const results = {}
    try {
      browser.setBounds({ x: 0, y: 0, width: 1000, height: 700 }); window.showInactive()
      await browser.open()

      // Start on a fresh debugger session with two modals already open, the earlier DOM sibling on top.
      const modalUrl = `${url}modal-inspect`
      const loadModals = async () => {
        await browser.navigate(modalUrl)
        await until(() => !browser.snapshot.loading && browser.snapshot.url === modalUrl, 'modal page loaded')
        return webContents.fromId(browser.snapshot.activePageId)
      }
      const modalPageReady = { action: 'assert', selector: 'body', condition: 'visible' }
      const inspectInertness = async (...targets) => {
        const report = await execute([...targets.map(([selector, , frame]) => ({ action: 'inspect', selector, frame })), modalPageReady])
        assert.equal(report.status, 'passed', JSON.stringify(report))
        assert.deepEqual(report.steps.slice(0, targets.length).map(step => {
          const element = step.data.element.matches[0]
          return [element.enabled, element.disabledReason, step.outcome, step.delivery]
        }), targets.map(([, enabled]) => [enabled, enabled ? undefined : 'inert', 'observed', 'not-attempted']))
      }
      let modalPage = await loadModals()
      await modalPage.executeJavaScript(`
        document.querySelector('#second').showModal();
        document.querySelector('#first').showModal();
        document.querySelector('[popover]').showPopover();
      `)
      await inspectInertness(['#in-first', true], ['#in-second', false], ['#outside', false])
      await modalPage.executeJavaScript("document.querySelector('#first').close()")
      await inspectInertness(['#in-second', true], ['#outside', false])
      await modalPage.executeJavaScript("document.querySelector('#second').close(); document.querySelector('[popover]').showPopover()")
      await inspectInertness(['#outside', true])

      const frame = (await browserCommand(['frames'])).frames.find(frame => frame.url === `${url}modal-frame`).id
      await modalPage.executeJavaScript("document.querySelector('iframe').contentDocument.querySelector('dialog').showModal()")
      await inspectInertness(['#outside', true], ['#outside', false, frame], ['#inside', true, frame])
      await modalPage.executeJavaScript("document.querySelector('iframe').contentDocument.querySelector('dialog').close(); document.querySelector('#first').showModal()")
      await inspectInertness(['#outside', false], ['#outside', true, frame])

      const foreignModalUrl = `http://127.0.0.1:${foreignModalSite.address().port}/modal-frame`
      await modalPage.executeJavaScript(`new Promise(resolve => {
        document.querySelector('#first').close();
        const foreign = document.createElement('iframe');
        foreign.id = 'foreign-modal-frame';
        foreign.src = ${JSON.stringify(foreignModalUrl)};
        foreign.addEventListener('load', resolve, { once: true });
        document.body.append(foreign);
      })`)
      const foreignFrame = await until(async () => (await browserCommand(['frames'])).frames.find(frame => frame.url === foreignModalUrl), 'foreign modal frame')
      await inspectInertness(['#outside', true], ['#outside', false, foreignFrame.id], ['#inside', true, foreignFrame.id])
      await modalPage.executeJavaScript("document.querySelector('#foreign-modal-frame').remove(); document.querySelector('#first').showModal()")

      const sendCommand = modalPage.debugger.sendCommand
      const changeDuringInspect = async (script, inspect) => {
        let changed = false
        modalPage.debugger.sendCommand = async function (method, ...args) {
          const result = await sendCommand.call(this, method, ...args)
          if (method === 'DOM.getTopLayerElements' && !changed) {
            changed = true
            await modalPage.executeJavaScript(script)
          }
          return result
        }
        try {
          await inspect()
          assert.equal(changed, true)
        } finally { modalPage.debugger.sendCommand = sendCommand }
      }
      await changeDuringInspect("document.querySelector('iframe').contentDocument.querySelector('dialog').showModal()", async () => {
        await inspectInertness(['#in-first', true])
      })
      await changeDuringInspect("document.querySelector('iframe').remove()", async () => {
        await inspectInertness(['#in-first', true])
      })

      await changeDuringInspect("document.querySelector('#second').showModal()", async () => {
        const staleInspect = await execute([{ action: 'inspect', selector: '#in-first' }, modalPageReady])
        assert.equal(staleInspect.status, 'failed', JSON.stringify(staleInspect))
        assert.match(staleInspect.steps[0].reason, /top layer changed/i)
        assert.equal(staleInspect.steps[0].data?.element, undefined)
      })
      await inspectInertness(['#in-first', false], ['#in-second', true])
      await modalPage.executeJavaScript("document.querySelector('#second').close()")

      modalPage.debugger.sendCommand = function (method, ...args) {
        return method === 'DOM.getTopLayerElements' ? Promise.reject(new Error('Fixture top layer unavailable')) : sendCommand.call(this, method, ...args)
      }
      try {
        const failedInspect = await execute([{ action: 'inspect', selector: '#outside' }, modalPageReady])
        assert.equal(failedInspect.status, 'failed', JSON.stringify(failedInspect))
        assert.match(failedInspect.steps[0].reason, /modal|top layer/i)
        assert.equal(failedInspect.steps[0].data?.element, undefined)
      } finally { modalPage.debugger.sendCommand = sendCommand }
      await inspectInertness(['#in-first', true])

      for (const mode of ['open', 'closed']) {
        modalPage = await loadModals()
        assert.equal(await modalPage.executeJavaScript(`makeShadowModal(${JSON.stringify(mode)})`), mode === 'closed')
        await inspectInertness(['#slotted', true], ['#inert-slotted', false], ['#outside-slotted', false], ['#outside', false])
        await modalPage.executeJavaScript("document.querySelector('#shadow-host').parentElement.inert = true")
        await inspectInertness(['#slotted', true], ['#inert-slotted', false])
      }
      modalPage = await loadModals()
      await modalPage.executeJavaScript('showForwardedModal()')
      await inspectInertness(['#forwarded', true], ['#outside', false])
      results.modalInertness = true

      // A click that opens a popup: the click stays delivered, and the popup branch of the final assertion passes.
      let opener = await fresh()
      const popup = await execute([{ action: 'click', selector: '#open' }, popupOrWarning()])
      assert.equal(popup.status, 'passed', JSON.stringify(popup))
      assert.deepEqual(popup.steps.map(step => [step.status, step.outcome, step.delivery]), [['passed', 'delivered', 'delivered'], ['passed', 'assertion-passed', 'not-attempted']])
      assert.equal(popup.stop.reason, 'popup-selected')
      assert.equal(popup.stop.openerId, opener)
      assert.equal(popup.continuation.pageId, browser.snapshot.activePageId)
      assert.deepEqual(popup.steps[1].data.matched, { index: 0, condition: 'popupOpened' })
      assert.deepEqual(popup.steps[1].data.conditions.map(condition => [condition.condition, condition.passed]), [['popupOpened', true], ['visible', false]])
      assert.equal(new URL(popup.steps[1].data.popup.origin).origin, new URL(url).origin)
      assert.ok(!JSON.stringify(popup).includes('study=secret'), 'the popup query is never reported')
      // The stopped run stays readable from the session's status and on the popup's panel, labelled with its page.
      const status = await browserCommand(['status'])
      assert.equal(status.testing.report?.continuation?.pageId, browser.snapshot.activePageId, JSON.stringify(status.testing))
      assert.equal(browser.snapshot.testing.report?.pageId, opener)
      assert.equal(browser.testActivity, null, 'a handoff report alone marks neither page')
      await until(() => !browser.snapshot.loading, 'popup loaded')
      const continuation = request(plan([{ action: 'waitFor', selector: '#pending', condition: 'visible' },
        { action: 'assert', selector: 'body', condition: 'visible' }]))
      await until(() => browser.snapshot.testing.currentAction?.action === 'waitFor', 'test now on the popup')
      assert.equal(browser.testActivity.pageId, popup.continuation.pageId)
      assert.notEqual(browser.testActivity.pageId, opener)
      browser.action('testing:off')
      assert.equal(browser.testActivity, null)
      assert.equal((await (await continuation).json()).stop.reason, 'user-stopped')
      results.popupBranch = true

      // Enter on the button opens the popup on keyDown: the key stays delivered and hands off like a click.
      await fresh()
      const keyed = await execute([{ action: 'press', selector: '#open', key: 'Enter' }, popupOrWarning()])
      assert.equal(keyed.status, 'passed', JSON.stringify(keyed))
      assert.deepEqual(keyed.steps.map(step => [step.status, step.delivery]), [['passed', 'delivered'], ['passed', 'not-attempted']])
      results.keyboardPopup = true

      // A click that expects a dialog but only opens a popup is delivered, not verified: the plan cannot pass.
      await fresh()
      const unverified = await execute([{ action: 'click', selector: '#open', dialog: { accept: true } }, popupOrWarning()])
      assert.notEqual(unverified.status, 'passed', JSON.stringify(unverified))
      assert.deepEqual([unverified.steps[0].status, unverified.steps[0].delivery], ['failed', 'delivered'])
      results.unverifiedDialogBlocksHandoff = true

      // An unexpected dialog before the popup opened is a failed check: the click stays delivered and the plan cannot pass.
      await fresh()
      const alerted = await execute([{ action: 'click', selector: '#alert-open' }, popupOrWarning()])
      assert.notEqual(alerted.status, 'passed', JSON.stringify(alerted))
      assert.deepEqual([alerted.steps[0].status, alerted.steps[0].delivery], ['failed', 'delivered'], JSON.stringify(alerted.steps[0]))
      // The same when the alert comes while the popup wait is already running.
      await fresh()
      const late = await execute([{ action: 'click', selector: '#late-alert-open' }, { ...popupOrWarning(), action: 'waitFor' }, { action: 'assert', selector: 'body', condition: 'visible' }])
      assert.equal(late.status, 'failed', JSON.stringify(late))
      assert.equal(late.continuation, undefined)
      assert.equal(late.steps[1].status, 'failed')
      results.unexpectedDialogBlocksHandoff = true

      // An empty fill is delivered once its Backspace is acknowledged, even when the input handler removes the field.
      await fresh()
      const cleared = await execute([{ action: 'fill', selector: '#vanish', value: '' }, { action: 'assert', selector: '#vanish', condition: 'hidden' }])
      assert.equal(cleared.status, 'passed', JSON.stringify(cleared))
      assert.deepEqual([cleared.steps[0].status, cleared.steps[0].delivery], ['passed', 'delivered'])
      results.emptyFillRemovesField = true

      const fillPage = webContents.fromId(await fresh())
      const vanish = (await browserCommand(['test-targets'])).targets.find(target => target.selector === '#vanish')
      assert.ok(vanish?.ref)
      const byRef = await execute([{ action: 'fill', targetRef: vanish.ref, value: '' }, { action: 'assert', selector: '#vanish', condition: 'hidden' }])
      assert.equal(byRef.status, 'passed', JSON.stringify(byRef))
      await fillPage.executeJavaScript(`(() => {
        document.body.innerHTML = '<input id="replace" value="old text"><input id="short" maxlength="3"><input id="blocked" value="original-private"><input id="email" type="email" value="old@example.test"><textarea id="multi">draft</textarea><div id="host"></div>'
        const field = document.querySelector('#replace')
        field.onfocus = () => field.setSelectionRange(3, 3)
        field.onkeydown = event => { if (event.key.toLowerCase() === 'a') event.preventDefault() }
        field.oninput = () => { if (field.value === 'new') alert('Updated') }
        const blocked = document.querySelector('#blocked')
        blocked.onbeforeinput = event => {
          if (event.inputType.startsWith('delete')) event.preventDefault()
          else blocked.dataset.inserted = 'yes'
        }
        document.querySelector('#host').attachShadow({mode:'open'}).innerHTML = '<div id="rich" contenteditable>old <b>text</b></div>'
        document.body.insertAdjacentHTML('beforeend', '<div id="paragraph" contenteditable><p>old</p></div><div id="list" contenteditable><ul><li>old</li></ul></div><div id="styled" style="text-transform:uppercase" contenteditable>old</div>')
      })()`)
      const fill = (selector, value, extra) => ({ action: 'fill', selector, value, ...extra })
      const visibleField = { action: 'assert', selector: '#replace', condition: 'visible' }
      const replaced = await execute([fill('#replace', 'new', { dialog: { accept: true, message: 'Updated' } }),
        fill('#email', 'new@example.test'), fill('#multi', 'two\nlines'), fill('#rich', 'rich text'), fill('#rich', ''), visibleField])
      assert.equal(replaced.status, 'passed', JSON.stringify(replaced))
      assert.equal(await fillPage.executeJavaScript("document.querySelector('#replace').value"), 'new')
      const multiline = await execute([fill('#multi', 'two\r\nlines'), fill('#paragraph', 'new'), fill('#paragraph', ''),
        fill('#list', 'new'), fill('#list', ''), fill('#styled', 'mixed Case'), fill('#rich', 'new\n'),
        fill('#rich', 'a  b'), fill('#rich', 'a\n\nb'), fill('#rich', 'two\r\nlines'), visibleField])
      assert.equal(multiline.status, 'passed', JSON.stringify(multiline))
      assert.equal(await fillPage.executeJavaScript("document.querySelector('#styled').textContent"), 'mixed Case')
      await fillPage.executeJavaScript(`(() => {
        document.body.insertAdjacentHTML('beforeend', '<div id="lines" contenteditable>old<!--anchor--></div><div id="semantic" contenteditable><header>old</header></div><div id="indent" contenteditable>\\n  <p>old</p>\\n</div><div id="pre" contenteditable style="white-space:pre">old</div>')
      })()`)
      const visibleEditor = { action: 'assert', selector: '#semantic', condition: 'visible' }
      const lines = await execute([fill('#indent', 'new'), fill('#indent', ''), fill('#lines', 'new'), fill('#lines', ''),
        fill('#lines', '\nb'), fill('#lines', '\n\nb'), fill('#lines', '\n'), fill('#semantic', 'a\nb'), fill('#pre', '  pre  '), visibleEditor])
      assert.equal(lines.status, 'passed', JSON.stringify(lines))
      // Turn two leading newlines into one, and split a single line in two. Neither should verify.
      await fillPage.executeJavaScript(`(() => {
        const change = (id, html) => {
          document.querySelector(id).oninput = event => { if (event.target.textContent) event.target.innerHTML = html }
        }
        change('#lines', '<br><div>b</div>')
        change('#semantic', '<header>a</header><header>b</header>')
      })()`)
      for (const edit of [fill('#lines', '\n\nb'), fill('#semantic', 'ab')]) {
        const changed = await execute([edit, visibleEditor])
        assert.deepEqual([changed.steps[0].status, changed.steps[0].delivery], ['failed', 'delivered'], JSON.stringify(changed))
      }
      for (const value of ['', 'new']) {
        const stopped = await execute([fill('#blocked', value), visibleField])
        assert.equal(stopped.status, 'failed', JSON.stringify(stopped))
        assert.doesNotMatch(JSON.stringify(stopped), /original-private/)
        assert.equal(await fillPage.executeJavaScript("document.querySelector('#blocked').hasAttribute('data-inserted')"), false)
      }
      const truncated = await execute([fill('#short', 'longer'), visibleField])
      assert.deepEqual([truncated.steps[0].status, truncated.steps[0].delivery], ['failed', 'delivered'], JSON.stringify(truncated))
      await fillPage.executeJavaScript(`(() => {
        document.body.insertAdjacentHTML('beforeend', '<input id="box" value="old"><input id="other" value="other"><div id="formatted" contenteditable>old</div>')
        const other = document.querySelector('#other')
        other.oninput = () => { other.dataset.edited = 'yes' }
        document.querySelector('#box').onselect = () => { other.focus(); other.select() }
        document.querySelector('#formatted').oninput = event => {
          if (event.inputType === 'insertText') event.target.innerHTML = '<strong>a<br></strong>b'
        }
      })()`)
      for (const value of ['new', '']) {
        // Recreate the input so both attempts start without a selection retained from the earlier focus change.
        await fillPage.executeJavaScript(`(() => {
          const box = document.querySelector('#box')
          const fresh = box.cloneNode()
          fresh.onselect = box.onselect
          box.replaceWith(fresh)
        })()`)
        const redirected = await execute([fill('#box', value), visibleField])
        assert.equal(redirected.status, 'failed', JSON.stringify(redirected))
        assert.match(JSON.stringify(redirected), /Input focus changed/)
        assert.deepEqual(await fillPage.executeJavaScript("['#box', '#other'].map(id => document.querySelector(id).value).concat(document.querySelector('#other').hasAttribute('data-edited'))"), ['old', 'other', false])
      }
      for (const [value, expected] of [['a\nb', 'passed'], ['ab', 'failed']]) {
        const formatted = await execute([fill('#formatted', value), visibleField])
        assert.equal(formatted.status, expected, JSON.stringify(formatted))
      }
      results.verifiedFill = true

      // A popup opened a moment after the click, while the wait runs.
      opener = await fresh()
      const later = await execute([{ action: 'click', selector: '#open-later' }, { ...popupOrWarning(), action: 'waitFor' }, { action: 'assert', selector: '#viewer-ready', condition: 'visible' }])
      assert.equal(later.status, 'cancelled', JSON.stringify(later))
      assert.equal(later.continuation?.matchedStep, 2)
      assert.equal(later.steps[2].status, 'skipped')
      assert.match(later.steps[2].reason, /continue the test in page \d+/)
      results.popupDuringWait = true
      // An unrelated page does not show the handed-over report in the panel.
      browser.action('new-page')
      assert.equal(browser.snapshot.testing.report, null)
      results.unrelatedPageHidesReport = true

      // The in-page branch: no popup, the warning appears.
      await fresh()
      const warning = await execute([{ action: 'click', selector: '#warn' }, popupOrWarning()])
      assert.equal(warning.status, 'passed', JSON.stringify(warning))
      assert.deepEqual(warning.steps[1].data.matched, { index: 1, condition: 'visible' })
      assert.equal(warning.stop, undefined)
      assert.equal(warning.continuation, undefined)
      results.dialogBranch = true

      // A popup that commits somewhere else does not match an expected address.
      await fresh()
      const redirected = await execute([{ action: 'click', selector: '#open-redirect' }, popupOrWarning()])
      assert.equal(redirected.status, 'failed', JSON.stringify(redirected))
      assert.equal(redirected.steps[1].outcome, 'assertion-failed')
      assert.match(redirected.steps[1].reason, /committed addresses/)
      assert.deepEqual(redirected.steps[1].data.conditions.map(condition => [condition.condition, condition.passed]), [['popupOpened', false], ['visible', false]])
      assert.match(redirected.steps[1].data.conditions[0].reason, /committed addresses/)
      results.redirectNotMatched = true

      // A page a person opens during a run is not a popup: the run stops as page-selected.
      await fresh()
      let pending = request(plan([{ action: 'waitFor', selector: '#never', condition: 'visible', timeoutMs: 10000 }, popupOrWarning()]))
      await until(() => browser.snapshot.testing.currentAction?.action === 'waitFor', 'test started')
      browser.action('new-page')
      const personal = await (await pending).json()
      assert.equal(personal.status, 'cancelled')
      assert.equal(personal.stop.reason, 'page-selected')
      assert.match(personal.steps[0].reason, /page \d+ was selected/)
      results.userPageIsNotPopup = true

      // The Stop button and closing the test page each give their own reason.
      await fresh()
      pending = request(plan([{ action: 'waitFor', selector: '#never', condition: 'visible', timeoutMs: 10000 }, { action: 'assert', selector: 'body', condition: 'visible' }]))
      await until(() => browser.snapshot.testing.currentAction?.action === 'waitFor', 'test started for stop')
      browser.action('testing:off')
      assert.equal((await (await pending).json()).stop.reason, 'user-stopped')
      browser.action('new-page'); const closing = await fresh()
      pending = request(plan([{ action: 'waitFor', selector: '#never', condition: 'visible', timeoutMs: 10000 }, { action: 'assert', selector: 'body', condition: 'visible' }]))
      await until(() => browser.snapshot.testing.currentAction?.action === 'waitFor', 'test started for close')
      assert.equal(browser.testActivity.pageId, closing)
      await browser.closePage(closing)
      assert.equal(browser.testActivity, null, 'closing the page removes its activity')
      assert.equal((await (await pending).json()).stop.reason, 'page-closed')
      results.stopReasons = true

      // A click that navigates within the origin is delivered, and says the page navigated.
      await fresh()
      const navigated = await execute([{ action: 'click', selector: '#same-origin' }, { action: 'waitFor', selector: '#next', condition: 'visible' }, { action: 'assert', selector: '#next', condition: 'visible' }])
      assert.equal(navigated.status, 'passed', JSON.stringify(navigated))
      assert.equal(navigated.steps[0].delivery, 'delivered')
      results.sameOriginNavigationDelivered = true

      // inspect reads without input and explains hidden, disabled and covered targets.
      await fresh()
      const inspected = await execute([
        { action: 'inspect', selector: '#hidden-button' }, { action: 'inspect', selector: '#aria-hidden' }, { action: 'inspect', selector: '#disabled' },
        { action: 'inspect', selector: '#covered' }, { action: 'inspect', selector: '#private-button' }, { action: 'inspect', selector: '#missing' },
        { action: 'inspect', selector: '#in-details' }, { action: 'inspect', selector: '#summary' }, { action: 'inspect', selector: '#in-skipped' },
        { action: 'inspect', selector: '#summary-span' }, { action: 'inspect', selector: '#second-summary' }, { action: 'inspect', selector: '#inner-summary' },
        { action: 'inspect', selector: '#legend-button' }, { action: 'inspect', selector: '#body-button' },
        { action: 'inspect', selector: '#summary-shadow' }, { action: 'inspect', selector: '#slotted-label' }, { action: 'inspect', selector: '#slotted-body' },
        { action: 'inspect', selector: '#closed-root-body' }, { action: 'inspect', selector: '#open-body-button' }, { action: 'inspect', selector: '#inert-slotted' }, { action: 'inspect', selector: '#clear-slotted' }, { action: 'inspect', selector: '#contents' }, { action: 'inspect', selector: '#inert-closed-button' }, { action: 'inspect', selector: '#clear-closed-button' },
        { action: 'assert', selector: 'body', condition: 'visible' }])
      assert.equal(inspected.status, 'passed', JSON.stringify(inspected))
      const element = index => inspected.steps[index].data.element
      assert.deepEqual([element(0).count, element(0).matches[0].visible, element(0).matches[0].hiddenReason], [1, false, 'display-none'])
      assert.equal(element(1).matches[0].hiddenReason, 'aria-hidden')
      assert.deepEqual([element(2).matches[0].enabled, element(2).matches[0].disabledReason], [false, 'disabled'])
      assert.deepEqual([element(3).matches[0].visible, element(3).matches[0].hit, element(3).matches[0].coveredBy.id], [true, 'covered', 'cover'])
      assert.equal(element(4).matches[0].name, '[private]')
      assert.ok(!JSON.stringify(inspected).includes('Secret'), 'private names stay masked')
      assert.deepEqual([element(5).count, element(5).matches.length], [0, 0])
      assert.equal(element(0).scope, 'page')
      assert.deepEqual([element(6).matches[0].visible, element(6).matches[0].hiddenReason, element(6).visibleCount], [false, 'closed-details', 0])
      assert.equal(element(7).matches[0].visible, true, 'a closed details keeps its summary shown')
      assert.deepEqual([element(8).matches[0].visible, element(8).matches[0].hiddenReason], [false, 'content-visibility'])
      assert.equal(element(9).matches[0].visible, true, 'what the first summary contains stays shown')
      assert.deepEqual([element(10).matches[0].visible, element(11).matches[0].visible], [false, false], 'a second summary and a nested summary in the closed body are hidden')
      assert.deepEqual([element(12).matches[0].enabled, element(13).matches[0].enabled, element(13).matches[0].disabledReason], [true, false, 'disabled'])
      assert.deepEqual([element(14).count, element(14).matches[0]?.visible], [1, true], 'shadow content in the first summary stays shown')
      assert.equal(element(15).matches[0].visible, true, 'content slotted into the summary stays shown')
      assert.deepEqual([element(16).matches[0].visible, element(16).matches[0].hiddenReason, element(16).visibleCount], [false, 'closed-details', 0], 'content slotted into the closed body is hidden')
      assert.equal(element(17).matches[0].visible, false, 'content slotted into a closed details in a closed shadow root is hidden')
      assert.equal(element(18).matches[0].visible, true, 'a closed details body that CSS renders stays shown')
      assert.deepEqual([element(19).matches[0].enabled, element(19).matches[0].disabledReason], [false, 'inert'], 'inertness follows the slot')
      assert.equal(element(20).matches[0].transparent, true, 'opacity follows the slot')
      assert.deepEqual([element(21).matches[0].visible, element(21).matches[0].hiddenReason], [false, 'no-box'], 'an element with no box is no-box')
      assert.deepEqual([element(22).matches[0].enabled, element(22).matches[0].disabledReason], [false, 'inert'], 'inertness through a closed shadow root')
      assert.equal(element(23).matches[0].transparent, true, 'opacity through a closed shadow root')
      assert.ok(inspected.steps.slice(0, 24).every(step => step.outcome === 'observed' && step.delivery === 'not-attempted'))

      // An open modal dialog makes the rest of the page inert, and inertness from outside stops at the modal.
      await fresh()
      const modal = await execute([{ action: 'click', selector: '#open-modal' }, { action: 'inspect', selector: '#outside-modal' }, { action: 'inspect', selector: '#in-modal' },
        { action: 'inspect', selector: '#inert-in-modal' }, { action: 'assert', selector: '#in-modal', condition: 'visible' }])
      assert.equal(modal.status, 'passed', JSON.stringify(modal))
      const modalElement = index => modal.steps[index].data.element.matches[0]
      assert.deepEqual([modalElement(1).enabled, modalElement(1).disabledReason], [false, 'inert'], 'outside the modal is inert')
      assert.equal(modalElement(2).enabled, true, 'inside the modal is not inert, even under an inert section')
      assert.deepEqual([modalElement(3).enabled, modalElement(3).disabledReason], [false, 'inert'], 'explicit inertness inside the modal holds')
      results.inspect = true

      // discoverAfter: next-rAF mutation, expected dialog, unexpected dialog during follow-up, guarded skip,
      // unpainted settle, forced failure, and same-frame child navigation.
      const loadDiscoverAfter = async () => {
        const discoverUrl = `${url}discover-after`
        await browser.navigate(discoverUrl)
        await until(() => !browser.snapshot.loading && browser.snapshot.url === discoverUrl, 'discover-after page loaded')
        return webContents.fromId(browser.snapshot.activePageId)
      }
      let discoverPage = await loadDiscoverAfter()
      const rafClick = await execute([
        { action: 'click', selector: '#reveal-raf', discoverAfter: true },
        { action: 'assert', selector: '#raf-created', condition: 'visible' },
      ])
      assert.equal(rafClick.status, 'passed', JSON.stringify(rafClick))
      const rafTarget = rafClick.steps[0].data?.discovery?.targets?.find(t => t.selector === '#raf-created')
      assert.ok(rafTarget?.ref, 'next-rAF created button appears in data.discovery')
      const useRef = await execute([{ action: 'inspect', targetRef: rafTarget.ref }, { action: 'assert', selector: '#raf-created', condition: 'visible' }])
      assert.equal(useRef.status, 'passed', JSON.stringify(useRef))

      const dialogDiscover = await execute([
        { action: 'click', selector: '#confirm-and-reveal', dialog: { accept: true, message: 'Proceed?' }, discoverAfter: true },
        { action: 'assert', selector: '#after-confirm', condition: 'visible' },
      ])
      assert.equal(dialogDiscover.status, 'passed', JSON.stringify(dialogDiscover))
      assert.match(dialogDiscover.steps[0].detail ?? '', /confirm dialog.*accepted/)
      assert.ok(dialogDiscover.steps[0].data?.discovery?.targets?.some(t => t.selector === '#after-confirm'))

      const secondDialog = await execute([
        { action: 'click', selector: '#confirm-then-late-alert', dialog: { accept: true, message: 'First?' }, discoverAfter: true },
        { action: 'assert', selector: 'body', condition: 'visible' },
      ])
      assert.equal(secondDialog.status, 'failed', JSON.stringify(secondDialog))
      assert.match(secondDialog.steps[0].reason ?? '', /no step expected|Second unexpected/)

      const guardedSkip = await execute([
        { action: 'click', selector: '#optional-hidden', onlyIf: 'visible', discoverAfter: true },
        { action: 'assert', selector: 'body', condition: 'visible' },
      ])
      assert.equal(guardedSkip.status, 'passed', JSON.stringify(guardedSkip))
      assert.deepEqual([guardedSkip.steps[0].status, guardedSkip.steps[0].outcome, guardedSkip.steps[0].data?.discovery], ['skipped', 'skipped', undefined])

      // Native event delivery and post-input reads can fail independently.
      await discoverPage.executeJavaScript(`(() => {
        const button = document.querySelector('#noop-btn')
        window.clickTrace = []
        for (const name of ['pointerdown', 'pointerup', 'click']) button.addEventListener(name, () => window.clickTrace.push(name))
        button.addEventListener('click', () => {
          if (button.dataset.layout !== 'pending') return
          const until = performance.now() + 1350
          while (performance.now() < until) {}
          button.style.width = '120px'
          button.dataset.layout = 'expanded'
        })
        button.dataset.layout = 'pending'
      })()`)
      const buttonClick = { action: 'click', selector: '#noop-btn' }
      const visibleButton = { action: 'assert', selector: '#noop-btn', condition: 'visible' }
      const trace = () => discoverPage.executeJavaScript('window.clickTrace.splice(0)')
      const slow = await execute([buttonClick, { ...visibleButton, condition: 'attribute', attribute: 'data-layout', expected: 'expanded' }])
      assert.equal(slow.status, 'passed', JSON.stringify(slow))
      assert.equal(slow.steps[0].delivery, 'delivered')
      assert.deepEqual(slow.steps[0].data.clickInput, { phase: 'release-acknowledged', press: 1 })
      assert.deepEqual(await trace(), ['pointerdown', 'pointerup', 'click'])

      const native = discoverPage.debugger.sendCommand
      const withFault = async (fault, steps) => {
        discoverPage.debugger.sendCommand = function (method, params, ...rest) {
          return fault(method, params, () => native.call(this, method, params, ...rest))
        }
        try { return await execute(steps) }
        finally { discoverPage.debugger.sendCommand = native }
      }
      const readTimeout = () => new Error('Browser inspection timed out. Content may not be loaded.')
      const isOperation = (method, params, operation) => method === 'Runtime.evaluate'
        && params.expression?.includes(`)(${JSON.stringify(operation)},`)
      const beforePress = await withFault((method, params, send) => {
        if (isOperation(method, params, 'settle')) throw readTimeout()
        return send()
      }, [buttonClick, visibleButton])
      assert.equal(beforePress.status, 'failed')
      assert.equal(beforePress.steps[0].delivery, 'partial', 'pointer move was acknowledged')
      assert.deepEqual(beforePress.steps[0].data.clickInput, { phase: 'before-press' })
      assert.deepEqual(await trace(), [])

      const doubleClick = { ...buttonClick, action: 'doubleClick' }
      let firstRelease = false
      const between = await withFault(async (method, params, send) => {
        if (firstRelease && isOperation(method, params, 'target')) throw readTimeout()
        const result = await send()
        if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') firstRelease = true
        return result
      }, [doubleClick, visibleButton])
      assert.equal(between.status, 'failed')
      assert.equal(between.steps[0].delivery, 'partial')
      assert.deepEqual(between.steps[0].data.clickInput, { phase: 'release-acknowledged', press: 1 })
      assert.deepEqual(await trace(), ['pointerdown', 'pointerup', 'click'])

      const presses = []
      const lostPress = await withFault(async (method, params, send) => {
        const result = await send()
        if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
          presses.push(params.clickCount)
          if (params.clickCount === 2) throw new Error('Browser input acknowledgement timed out.')
        }
        return result
      }, [doubleClick, visibleButton])
      assert.equal(lostPress.status, 'failed')
      assert.equal(lostPress.steps[0].delivery, 'uncertain')
      assert.deepEqual(lostPress.steps[0].data.clickInput, { phase: 'press-pending', press: 2, safetyRelease: 'acknowledged' })
      assert.equal(lostPress.steps[0].data.inspection, undefined)
      assert.deepEqual(presses, [1, 2])
      assert.equal((await trace()).filter(name => name === 'click').length, 1)

      const modifier = await withFault(async (method, params, send) => {
        const result = await send()
        if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp') throw new Error('Fixture: modifier acknowledgement lost.')
        return result
      }, [{ ...buttonClick, modifiers: ['Shift'] }, visibleButton])
      assert.equal(modifier.status, 'failed')
      assert.equal(modifier.steps[0].delivery, 'delivered')
      assert.equal(modifier.steps[0].data.modifierCleanup.status, 'uncertain')
      assert.equal(modifier.steps[1].status, 'skipped')
      assert.deepEqual(await trace(), ['pointerdown', 'pointerup', 'click'])
      results.clickAcknowledgement = true

      discoverPage = await loadDiscoverAfter()
      const initialDisc = await execute([{ action: 'discover' }, { action: 'assert', selector: '#noop-btn', condition: 'visible' }])
      const noopRef = initialDisc.steps[0].data.discovery.targets.find(t => t.selector === '#noop-btn').ref
      const origSend = discoverPage.debugger.sendCommand
      discoverPage.debugger.sendCommand = async function (method, params, ...rest) {
        if (method === 'Runtime.evaluate' && typeof params?.expression === 'string' && params.expression.includes('"settleToken":')) {
          return { result: { value: { painted: false } } }
        }
        return origSend.call(this, method, params, ...rest)
      }
      try {
        const unpainted = await execute([
          { action: 'click', selector: '#noop-btn', discoverAfter: true },
          { action: 'inspect', targetRef: noopRef },
          { action: 'assert', selector: '#noop-btn', condition: 'visible' },
        ])
        assert.equal(unpainted.status, 'passed', JSON.stringify(unpainted))
        assert.equal(unpainted.steps[0].delivery, 'delivered')
        assert.equal(unpainted.steps[0].data?.discovery, undefined)
        assert.equal(unpainted.steps[0].data?.inspection?.status, 'timed-out')
        assert.equal(unpainted.steps[0].data?.inspection?.refsInvalidated, false)
        assert.equal(unpainted.steps[1].data?.element?.visibleCount, 1, 'earlier ref remains usable when settle timed out before discovery')
      } finally { discoverPage.debugger.sendCommand = origSend }

      discoverPage.debugger.sendCommand = async function (method, params, ...rest) {
        if (method === 'Runtime.evaluate' && typeof params?.expression === 'string' && params.expression.includes('"requireSettleToken":')) {
          throw new Error('Synthetic follow-up discovery error')
        }
        return origSend.call(this, method, params, ...rest)
      }
      try {
        const forcedFail = await execute([
          { action: 'click', selector: '#noop-btn', discoverAfter: true },
          { action: 'assert', selector: '#noop-btn', condition: 'visible' },
        ])
        assert.equal(forcedFail.status, 'passed', JSON.stringify(forcedFail))
        assert.equal(forcedFail.steps[0].delivery, 'delivered')
        assert.equal(forcedFail.steps[0].data?.discovery, undefined)
        assert.equal(forcedFail.steps[0].data?.inspection?.status, 'unavailable')
        assert.equal(forcedFail.steps[0].data?.inspection?.refsInvalidated, true)
      } finally { discoverPage.debugger.sendCommand = origSend }
      const staleCheck = await execute([{ action: 'inspect', targetRef: noopRef }, { action: 'assert', selector: '#noop-btn', condition: 'visible' }])
      assert.equal(staleCheck.status, 'failed', 'earlier ref was invalidated after failed follow-up discovery')
      assert.match(staleCheck.steps[0].reason ?? '', /stale/i)

      // Same-frame child navigation during discoverAfter (Case A: child navigates before unpainted settle -> refsInvalidated: true).
      discoverPage = await loadDiscoverAfter()
      const childFrame = await until(async () => (await browserCommand(['frames'])).frames.find(f => f.url === `${url}discover-child`), 'discover child frame')
      const origSendChildA = discoverPage.debugger.sendCommand
      discoverPage.debugger.sendCommand = async function (method, params, ...rest) {
        if (method === 'Runtime.evaluate' && typeof params?.expression === 'string' && params.expression.includes('"settleToken":')) {
          return { result: { value: { painted: false } } }
        }
        return origSendChildA.call(this, method, params, ...rest)
      }
      try {
        const childNavUnpainted = await execute([
          { action: 'click', frame: childFrame.id, selector: '#child-go', discoverAfter: true },
          { action: 'waitFor', frame: childFrame.id, selector: '#child-arrived', condition: 'visible' },
          { action: 'assert', frame: childFrame.id, selector: '#child-arrived', condition: 'visible' },
        ])
        assert.equal(childNavUnpainted.status, 'passed', JSON.stringify(childNavUnpainted))
        assert.equal(childNavUnpainted.steps[0].data?.inspection?.status, 'timed-out')
        assert.equal(childNavUnpainted.steps[0].data?.inspection?.refsInvalidated, true)
      } finally { discoverPage.debugger.sendCommand = origSendChildA }

      // Same-frame child navigation between settle and discoverTargets -> stale inspection, no unsettled discovery.
      discoverPage = await loadDiscoverAfter()
      const childFrameB = await until(async () => (await browserCommand(['frames'])).frames.find(f => f.url === `${url}discover-child`), 'discover child frame B')
      const origSendChildB = discoverPage.debugger.sendCommand
      let triggeredBetween = false
      discoverPage.debugger.sendCommand = async function (method, params, ...rest) {
        const res = await origSendChildB.call(this, method, params, ...rest)
        if (!triggeredBetween && method === 'Runtime.evaluate' && typeof params?.expression === 'string' && params.expression.includes('"settleToken":')) {
          triggeredBetween = true
          await discoverPage.executeJavaScript("new Promise(r => { const f = document.querySelector('#child-nav-frame'); f.addEventListener('load', r, { once: true }); f.contentWindow.location.href = '/discover-child-next'; })")
        }
        return res
      }
      try {
        const childNavMid = await execute([
          { action: 'click', frame: childFrameB.id, selector: '#child-stay', discoverAfter: true },
          { action: 'assert', frame: childFrameB.id, selector: '#child-arrived', condition: 'visible' },
        ])
        assert.equal(triggeredBetween, true)
        assert.equal(childNavMid.status, 'passed', JSON.stringify(childNavMid))
        assert.equal(childNavMid.steps[0].delivery, 'delivered')
        assert.equal(childNavMid.steps[0].data?.discovery, undefined)
        assert.equal(childNavMid.steps[0].data?.inspection?.status, 'stale')
        assert.equal(childNavMid.steps[0].data?.inspection?.refsInvalidated, true)
      } finally { discoverPage.debugger.sendCommand = origSendChildB }

      // Slow same-origin child navigation already pending when settle runs, committing before discovery returns ->
      // must NOT return the outgoing document's targets as fresh.
      discoverPage = await loadDiscoverAfter()
      const childFrameC = await until(async () => (await browserCommand(['frames'])).frames.find(f => f.url === `${url}discover-child`), 'discover child frame C')
      const origSendChildC = discoverPage.debugger.sendCommand
      let heldDiscovery = false
      discoverPage.debugger.sendCommand = async function (method, params, ...rest) {
        const res = await origSendChildC.call(this, method, params, ...rest)
        if (!heldDiscovery && method === 'Runtime.evaluate' && typeof params?.expression === 'string' && params.expression.includes('"requireSettleToken":')) {
          heldDiscovery = true
          // Hold the old document's inspect response until the pending slow child navigation commits.
          await delay(350)
        }
        return res
      }
      try {
        const slowChildCommit = await execute([
          { action: 'click', frame: childFrameC.id, selector: '#child-go-slow', discoverAfter: true },
          { action: 'waitFor', frame: childFrameC.id, selector: '#child-slow-arrived', condition: 'visible' },
          { action: 'assert', frame: childFrameC.id, selector: '#child-slow-arrived', condition: 'visible' },
        ])
        assert.equal(heldDiscovery, true)
        assert.equal(slowChildCommit.status, 'passed', JSON.stringify(slowChildCommit))
        assert.equal(slowChildCommit.steps[0].delivery, 'delivered')
        assert.equal(slowChildCommit.steps[0].data?.discovery, undefined, 'outgoing document refs must not be returned after commit')
        assert.equal(slowChildCommit.steps[0].data?.inspection?.status, 'stale')
        assert.equal(slowChildCommit.steps[0].data?.inspection?.refsInvalidated, true)
      } finally { discoverPage.debugger.sendCommand = origSendChildC }

      // Unrelated child iframe commit after top-frame settle must NOT discard the top frame's discovery.
      discoverPage = await loadDiscoverAfter()
      const origSendUnrelated = discoverPage.debugger.sendCommand
      let triggeredUnrelated = false
      discoverPage.debugger.sendCommand = async function (method, params, ...rest) {
        const res = await origSendUnrelated.call(this, method, params, ...rest)
        if (!triggeredUnrelated && method === 'Runtime.evaluate' && typeof params?.expression === 'string' && params.expression.includes('"settleToken":')) {
          triggeredUnrelated = true
          await discoverPage.executeJavaScript("new Promise(r => { const f = document.querySelector('#child-nav-frame'); f.addEventListener('load', r, { once: true }); f.contentWindow.location.href = '/discover-child-next'; })")
        }
        return res
      }
      try {
        const unrelatedChildCommit = await execute([
          { action: 'click', selector: '#reveal-raf', discoverAfter: true },
          { action: 'assert', selector: '#raf-created', condition: 'visible' },
        ])
        assert.equal(triggeredUnrelated, true)
        assert.equal(unrelatedChildCommit.status, 'passed', JSON.stringify(unrelatedChildCommit))
        assert.equal(unrelatedChildCommit.steps[0].data?.inspection, undefined)
        assert.ok(unrelatedChildCommit.steps[0].data?.discovery?.targets?.some(t => t.selector === '#raf-created'), 'top-frame discovery survives unrelated child commit')
      } finally { discoverPage.debugger.sendCommand = origSendUnrelated }

      // Same-process iframe removed while verifyDiscovery is in flight -> Page.frameDetached evicts context
      // and discards discovery as stale while keeping the click delivered.
      discoverPage = await loadDiscoverAfter()
      const childFrameD = await until(async () => (await browserCommand(['frames'])).frames.find(f => f.url === `${url}discover-child`), 'discover child frame D')
      const origSendDetach = discoverPage.debugger.sendCommand
      let detachedDuringVerify = false
      discoverPage.debugger.sendCommand = async function (method, params, ...rest) {
        const res = await origSendDetach.call(this, method, params, ...rest)
        if (!detachedDuringVerify && method === 'Runtime.evaluate' && typeof params?.expression === 'string' && params.expression.includes('("verifyDiscovery",')) {
          detachedDuringVerify = true
          await discoverPage.executeJavaScript("document.querySelector('#child-nav-frame').remove()")
          await delay(100)
        }
        return res
      }
      try {
        const detachedChild = await execute([
          { action: 'click', frame: childFrameD.id, selector: '#child-stay', discoverAfter: true },
          { action: 'assert', selector: 'body', condition: 'visible' },
        ])
        assert.equal(detachedDuringVerify, true)
        assert.equal(detachedChild.status, 'passed', JSON.stringify(detachedChild))
        assert.equal(detachedChild.steps[0].delivery, 'delivered')
        assert.equal(detachedChild.steps[0].data?.discovery, undefined, 'detached child frame targets must not be returned')
        assert.equal(detachedChild.steps[0].data?.inspection?.status, 'stale')
        assert.equal(detachedChild.steps[0].data?.inspection?.refsInvalidated, true)
      } finally { discoverPage.debugger.sendCommand = origSendDetach }

      // Repeated same-process iframe creation and removal retires detached frames cleanly without disrupting follow-up discovery.
      discoverPage = await loadDiscoverAfter()
      await discoverPage.executeJavaScript(`(async () => {
        for (let i = 0; i < 10; i++) {
          const f = document.createElement('iframe')
          f.src = '/discover-child'
          await new Promise(resolve => { f.addEventListener('load', resolve, { once: true }); document.body.append(f) })
          f.remove()
        }
      })()`)
      await delay(100)
      const afterChurn = await execute([
        { action: 'click', selector: '#reveal-raf', discoverAfter: true },
        { action: 'assert', selector: '#raf-created', condition: 'visible' },
      ])
      assert.equal(afterChurn.status, 'passed', JSON.stringify(afterChurn))
      assert.ok(afterChurn.steps[0].data?.discovery?.targets?.some(t => t.selector === '#raf-created'))
      results.discoverAfter = true

      await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: true, ...results }, null, 2))
      console.log('Browser outcomes check passed:', Object.keys(results).join(', '))
    } finally {
      await browser.dispose()
      window.destroy(); site.closeAllConnections(); site.close()
      foreignModalSite.closeAllConnections(); foreignModalSite.close()
      app.quit()
    }
  }
}
