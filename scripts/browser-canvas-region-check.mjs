import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Acceptance for semantic canvas regions (data-test-regions): real pointer input on named regions, with covers,
// staleness, clipping and replacement failing before or without redirecting input.
const scale = process.argv.find(arg => arg.startsWith('--force-device-scale-factor=')) ?? '--force-device-scale-factor=1'
assert.match(scale, /^--force-device-scale-factor=(1|1.25|2)$/)
const artifacts = resolve('test-results/browser-canvas-region', scale.split('=')[1])
await mkdir(artifacts, { recursive: true })
if (!process.versions.electron) {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const child = spawn((await import('electron')).default, [scale, fileURLToPath(import.meta.url), scale], { env, windowsHide: true, stdio: 'inherit' })
  const timer = setTimeout(() => child.kill(), 120000)
  try { assert.equal(await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) }), 0) }
  finally { clearTimeout(timer) }
} else {
  void run()
  async function run() {
    const { app, BrowserWindow } = await import('electron')
    app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
    app.setPath('userData', join(artifacts, `profile-${Date.now()}`))
    const html = `<!doctype html><style>
      body{margin:0;height:2400px;font:12px sans-serif}
      canvas{position:absolute}
      #editor{left:40px;top:60px;width:400px;height:200px;border:3px solid #333;padding:5px}
      #tall{left:520px;top:60px;width:200px;height:1600px}
      #swap{left:40px;top:320px;width:120px;height:60px}
      #bad{left:200px;top:320px;width:60px;height:60px}
      #rotated{left:300px;top:420px;width:60px;height:60px;transform:rotate(10deg)}
      #rerender{left:500px;top:320px;width:60px;height:60px}
      #shifted{left:400px;top:420px;width:60px;height:60px;object-position:10px 0px}
      #escaped{left:740px;top:420px;width:60px;height:60px}
      #paint-box{position:absolute;left:820px;top:420px;width:40px;height:60px;contain:paint}
      #painted{left:0;top:0;width:80px;height:60px}
      #flipper{left:740px;top:520px;width:80px;height:60px}
      #motion{left:40px;top:600px;width:60px;height:60px;offset-path:path('M 0 0 L 1 0');offset-rotate:180deg}
      #nearfit{left:120px;top:600px;width:200px;height:50px;object-fit:contain}
      #cv-box{position:absolute;left:340px;top:600px;width:80px;height:60px;content-visibility:auto}
      #cv{left:0;top:0;width:120px;height:60px}
      #drift{left:760px;top:600px;width:100px;height:40px}
      #hoveredge,#hoverinset{top:550px;width:80px;height:40px}
      #hoveredge{left:60px}#hoverinset{left:160px}
      #popwrap{position:absolute;left:0;top:0;transform:translateX(0px)}
      #pop{padding:0;border:0}
      #popcanvas{position:static;display:block;width:60px;height:60px}
      #nudge{left:40px;top:700px;width:80px;height:40px}
      #clipwrap{position:absolute;left:140px;top:700px;width:80px;height:40px;overflow:hidden}
      #clipping{left:0;top:0;width:80px;height:40px}
      #slothost{position:absolute;left:240px;top:700px}
      #slotted{position:static;display:block;width:60px;height:40px}
      #objpos{left:320px;top:700px;width:100.04px;height:60px;object-fit:contain;object-position:100000% 50%}
      #legacyclip{left:440px;top:700px;width:60px;height:60px;clip:rect(0px,45px,60px,0px)}
      #selfpopwrap{position:absolute;left:760px;top:700px;width:25px;height:25px;overflow:hidden}
      #selfpop{width:100px;height:60px;border:0;padding:0;border-radius:20px}
      #selfrounded{left:470px;top:490px;width:80px;height:40px;border-radius:20px;overflow:visible}
      #relcanvas{left:880px;top:600px;width:80px;height:40px}
      #reloverlay{position:absolute;left:880px;top:600px;width:40.2px;height:40px;z-index:10;display:none;background:rgba(0,0,255,.3)}
      #closedhost{position:absolute;left:880px;top:660px}
      #privhost{position:absolute;left:880px;top:720px}
      #closedslot,#privslot{position:static;display:block;width:60px;height:40px}
      #roundwrap{position:absolute;left:800px;top:740px;width:60px;height:50px;overflow:hidden;border-radius:20px}
      #rounded{left:0;top:0;width:60px;height:50px}
      #zeroer{left:40px;top:750px;width:80px;height:40px}
      #closedhost2{position:absolute;left:140px;top:750px}
      #closedupright{position:static;display:block;width:60px;height:40px}
      #private-box{position:absolute;left:300px;top:320px}
      #hud{position:absolute;pointer-events:none;background:rgba(255,0,0,.3)}
      #toolbar{position:absolute;display:none;background:#08f}
      iframe{position:absolute;left:40px;top:420px;width:200px;height:120px;border:0}
    </style>
    <canvas id="editor" width="400" height="200" data-angle="-90" data-toggled="0"></canvas>
    <canvas id="tall" width="200" height="1600" data-clicks="0" data-test-regions='[{"name":"top","x":0.1,"y":0.02,"width":0.5,"height":0.03},{"name":"below-fold","x":0.1,"y":0.9,"width":0.5,"height":0.03},{"name":"tiny","x":0.1,"y":0.02,"width":0.001,"height":0.03}]'></canvas>
    <canvas id="swap" width="120" height="60" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas>
    <canvas id="bad" width="60" height="60" data-test-regions='[{"name":"a","x":0,"y":0,"width":2,"height":1}]'></canvas>
    <canvas id="rerender" width="60" height="60" data-presses="0" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas>
    <canvas id="rotated" width="60" height="60" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas>
    <canvas id="shifted" width="60" height="60" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas>
    <div style="overflow:hidden;width:10px;height:10px"><canvas id="escaped" width="60" height="60" data-clicks="0" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas></div>
    <div id="paint-box"><canvas id="painted" width="80" height="60" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas></div>
    <canvas id="flipper" width="80" height="60" data-moves="0" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas>
    <canvas id="motion" width="60" height="60" data-test-regions='[{"name":"left","x":0,"y":0,"width":0.3,"height":1}]'></canvas>
    <canvas id="nearfit" width="197" height="50" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas>
    <div id="cv-box"><canvas id="cv" width="120" height="60" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas></div>
    <canvas id="drift" width="100" height="40" data-presses="0" data-test-regions='[{"name":"button","x":0.2,"y":0,"width":0.4,"height":1}]'></canvas>
    <canvas id="hoveredge" width="80" height="40" data-entered="0" data-test-regions='[{"name":"middle","x":0.25,"y":0,"width":0.5,"height":1}]'></canvas>
    <canvas id="hoverinset" width="80" height="40" data-entered="0" data-test-regions='[{"name":"middle","x":0.25,"y":0,"width":0.5,"height":1}]'></canvas>
    <div id="popwrap"><div id="pop" popover="manual"><canvas id="popcanvas" width="60" height="60" data-clicks="0" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas></div></div>
    <canvas id="nudge" width="80" height="40" data-presses="0" data-test-regions='[{"name":"mid","x":0.25,"y":0,"width":0.5,"height":1}]'></canvas>
    <div id="clipwrap"><canvas id="clipping" width="80" height="40" data-presses="0" data-test-regions='[{"name":"mid","x":0.25,"y":0,"width":0.5,"height":1}]'></canvas></div>
    <div id="slothost"><canvas id="slotted" slot="c" width="60" height="40" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas></div>
    <canvas id="objpos" width="100" height="60" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas>
    <canvas id="legacyclip" width="60" height="60" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas>
    <div id="selfpopwrap"><canvas id="selfpop" popover="manual" width="100" height="60" data-clicks="0" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1},{"name":"middle","x":0.3,"y":0.3,"width":0.4,"height":0.4}]'></canvas></div>
    <canvas id="selfrounded" width="80" height="40" data-presses="0" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1},{"name":"middle","x":0.3,"y":0.3,"width":0.4,"height":0.4},{"name":"percent-corner","x":0.1,"y":0,"width":0.2,"height":0.3},{"name":"percent-band","x":0,"y":0.1,"width":1,"height":0.4},{"name":"zoom-corner","x":0.21,"y":0,"width":0.3,"height":0.25}]'></canvas>
    <canvas id="relcanvas" width="80" height="40" data-downs="0" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas><div id="reloverlay" data-ups="0"></div>
    <div id="closedhost"><canvas id="closedslot" slot="c" width="60" height="40" data-wheels="0" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas></div>
    <div id="privhost"><canvas id="privslot" slot="p" width="60" height="40" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas></div>
    <div id="roundwrap"><canvas id="rounded" width="60" height="50" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas></div>
    <canvas id="zeroer" width="80" height="40" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas>
    <div id="closedhost2"><canvas id="closedupright" slot="d" width="60" height="40" data-clicks="0" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1},{"name":"tiny","x":0,"y":0,"width":0.01,"height":1}]'></canvas></div>
    <div id="private-box" data-private><canvas id="secret" width="60" height="60" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas></div>
    <div id="hud"></div><div id="toolbar"></div>
    <iframe src="/frame"></iframe>
    <script>
      const editor = document.getElementById('editor'), hud = document.getElementById('hud'), toolbar = document.getElementById('toolbar')
      const W = 400, H = 200, C = { x: 200, y: 100 }, R = 80
      const state = window.fixture = { angle: -90, handle: 16, grip: 20, toggle: { x: 20, y: 150 }, dragging: false, wheelGrow: 0, moves: 0 }
      const handleAt = () => ({ x: C.x + R * Math.cos(state.angle * Math.PI / 180), y: C.y + R * Math.sin(state.angle * Math.PI / 180) })
      const publish = () => {
        const h = handleAt(), s = state.handle + state.wheelGrow
        const regions = [
          { name: 'rotate-handle', x: (h.x - s / 2) / W, y: (h.y - s / 2) / H, width: s / W, height: s / H },
          { name: 'grip', x: 340 / W, y: 20 / H, width: state.grip / W, height: state.grip / H },
          { name: 'toggle', x: state.toggle.x / W, y: state.toggle.y / H, width: 30 / W, height: 30 / H },
        ]
        editor.setAttribute('data-test-regions', JSON.stringify(regions))
        editor.dataset.angle = String(Math.round(state.angle))
        const box = editor.getBoundingClientRect(), left = box.left + 3 + 5 + scrollX, top = box.top + 3 + 5 + scrollY
        hud.style.cssText += ';left:' + (left + state.toggle.x) + 'px;top:' + (top + state.toggle.y) + 'px;width:30px;height:30px'
        toolbar.style.left = (left + state.toggle.x - 5) + 'px'; toolbar.style.top = (top + state.toggle.y - 5) + 'px'
        toolbar.style.width = '40px'; toolbar.style.height = '40px'
        const c = editor.getContext('2d'); c.fillStyle = '#eee'; c.fillRect(0, 0, W, H); c.fillStyle = '#c00'; c.fillRect(h.x - s / 2, h.y - s / 2, s, s)
      }
      const local = e => { const r = editor.getBoundingClientRect(); return { x: (e.clientX - r.left - 8) * W / (r.width - 16), y: (e.clientY - r.top - 8) * H / (r.height - 16) } }
      const inside = (p, x, y, w, h) => p.x >= x && p.y >= y && p.x < x + w && p.y < y + h
      editor.addEventListener('pointerdown', e => {
        const p = local(e), h = handleAt(), s = state.handle
        if (inside(p, h.x - s / 2, h.y - s / 2, s, s)) { state.dragging = true; editor.setPointerCapture(e.pointerId) }
        if (inside(p, state.toggle.x, state.toggle.y, 30, 30)) editor.dataset.toggled = String(Number(editor.dataset.toggled) + 1)
      })
      editor.addEventListener('pointermove', e => {
        const p = local(e)
        if (state.dragging) { state.moves++; state.angle = Math.atan2(p.y - C.y, p.x - C.x) * 180 / Math.PI; publish(); return }
        // The grip grows while the pointer hovers it, and republishes its larger rectangle.
        const grow = inside(p, 340, 20, 20, 20) ? 30 : 20
        if (grow !== state.grip) { state.grip = grow; publish() }
      })
      editor.addEventListener('pointerup', () => { state.dragging = false })
      editor.addEventListener('wheel', e => { e.preventDefault(); state.wheelGrow += 6; publish() }, { passive: false })
      const tall = document.getElementById('tall')
      tall.addEventListener('pointerdown', () => { tall.dataset.clicks = String(Number(tall.dataset.clicks) + 1) })
      const swapCanvas = document.getElementById('swap')
      swapCanvas.getContext('2d').fillRect(0, 0, 120, 60)
      addEventListener('keydown', e => {
        if (e.key !== 'Shift' || !window.swapOnShift) return
        const current = document.getElementById('swap'), next = current.cloneNode(true)
        next.getContext('2d').fillRect(0, 0, 120, 60); current.replaceWith(next); window.swapped = true
      })
      // A framework-style re-render: pressing the canvas replaces it with a new one.
      const rerender = () => { const current = document.getElementById('rerender'), next = current.cloneNode(true)
        next.dataset.presses = String(Number(current.dataset.presses) + 1); next.addEventListener('pointerdown', rerender); current.replaceWith(next) }
      document.getElementById('rerender').addEventListener('pointerdown', rerender)
      const escaped = document.getElementById('escaped')
      escaped.addEventListener('click', () => { escaped.dataset.clicks = String(Number(escaped.dataset.clicks) + 1) })
      // Pressing turns the canvas upside down: the region fractions no longer map onto its bitmap.
      const flipper = document.getElementById('flipper')
      flipper.addEventListener('pointerdown', () => { flipper.style.transform = 'rotate(180deg)' })
      flipper.addEventListener('pointermove', () => { flipper.dataset.moves = String(Number(flipper.dataset.moves) + 1) })
      // Entering the canvas nudges the region 0.4 CSS px: within tolerance, but a left-edge point falls outside it.
      const drift = document.getElementById('drift')
      drift.addEventListener('pointerenter', () => { drift.setAttribute('data-test-regions', JSON.stringify([{ name: 'button', x: 0.204, y: 0, width: 0.4, height: 1 }])) })
      drift.addEventListener('pointerdown', () => { drift.dataset.presses = String(Number(drift.dataset.presses) + 1) })
      for (const id of ['hoveredge', 'hoverinset']) {
        const canvas = document.getElementById(id)
        canvas.addEventListener('pointerenter', () => {
          canvas.style.left = (canvas.offsetLeft + 0.390625) + 'px'
          canvas.dataset.entered = '1'
        }, { once: true })
      }
      const popcanvas = document.getElementById('popcanvas')
      popcanvas.addEventListener('click', () => { popcanvas.dataset.clicks = String(Number(popcanvas.dataset.clicks) + 1) })
      // The first wheel event moves the canvas box 0.4 CSS px while its region fractions stay fixed.
      const nudge = document.getElementById('nudge')
      nudge.addEventListener('wheel', event => { event.preventDefault(); nudge.dataset.presses = String(Number(nudge.dataset.presses) + 1); nudge.style.left = '40.4px' }, { passive: false })
      // Entering narrows the clipping wrapper: the point stays visible, but the region's right part is cut off.
      const clipping = document.getElementById('clipping')
      clipping.addEventListener('pointerenter', () => { document.getElementById('clipwrap').style.width = '45px' })
      clipping.addEventListener('pointerdown', () => { clipping.dataset.presses = String(Number(clipping.dataset.presses) + 1) })
      // A slotted canvas rendered under a rotated wrapper inside an open shadow root.
      document.getElementById('slothost').attachShadow({ mode: 'open' }).innerHTML = '<div style="rotate:180deg"><slot name="c"></slot></div>'
      const selfpop = document.getElementById('selfpop')
      selfpop.addEventListener('click', () => { selfpop.dataset.clicks = String(Number(selfpop.dataset.clicks) + 1) })
      const selfrounded = document.getElementById('selfrounded')
      selfrounded.addEventListener('pointerdown', () => { selfrounded.dataset.presses = String(Number(selfrounded.dataset.presses) + 1) })
      // Pressing moves the canvas 0.40625 CSS px (under tolerance) and shows an overlay over the frozen release point only.
      const relcanvas = document.getElementById('relcanvas'), reloverlay = document.getElementById('reloverlay')
      relcanvas.addEventListener('pointerdown', () => { relcanvas.dataset.downs = String(Number(relcanvas.dataset.downs) + 1); relcanvas.style.left = '880.40625px'; reloverlay.style.display = 'block' })
      reloverlay.addEventListener('pointerup', () => { reloverlay.dataset.ups = String(Number(reloverlay.dataset.ups) + 1) })
      // A slot in a closed shadow root under a rotated wrapper: the page cannot see this ancestry.
      document.getElementById('closedhost').attachShadow({ mode: 'closed' }).innerHTML = '<div style="rotate:180deg"><slot name="c"></slot></div>'
      const closedslot = document.getElementById('closedslot')
      closedslot.addEventListener('wheel', event => { event.preventDefault(); closedslot.dataset.wheels = String(Number(closedslot.dataset.wheels) + 1) }, { passive: false })
      // An upright but private wrapper in a closed shadow root: unverifiable ancestry, so refused.
      document.getElementById('closedhost2').attachShadow({ mode: 'closed' }).innerHTML = '<div data-private><slot name="d"></slot></div>'
      const closedupright = document.getElementById('closedupright')
      closedupright.addEventListener('click', () => { closedupright.dataset.clicks = String(Number(closedupright.dataset.clicks) + 1) })
      // A slot inside a private wrapper in an open shadow root.
      document.getElementById('privhost').attachShadow({ mode: 'open' }).innerHTML = '<div data-private><slot name="p"></slot></div>'
      // Pressing clears the bitmap while the CSS box stays.
      const zeroer = document.getElementById('zeroer')
      zeroer.addEventListener('pointerdown', () => { zeroer.width = 0 })
      window.publish = publish; publish()
    </script>`
    const frameHtml = `<!doctype html><canvas id="inner" width="100" height="50" style="width:100px;height:50px" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas>`
    const rootClipHtml = `<!doctype html><style>
      html{height:1600px}body{position:relative;margin:0;height:1600px}
      canvas{position:absolute;left:180px;width:200px;height:40px}
      #rootclip{top:540px}#rootscroll{top:1200px}
      #rootcorner{left:20px;top:5px;width:90px;height:30px}
    </style>
    <canvas id="rootclip" width="200" height="40" data-presses="0" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1},{"name":"inset","x":0.1,"y":0.1,"width":0.4,"height":0.8}]'></canvas>
    <canvas id="rootscroll" width="200" height="40" data-presses="0" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas>
    <canvas id="rootcorner" width="90" height="30" data-presses="0" data-test-regions='[{"name":"all","x":0,"y":0,"width":1,"height":1}]'></canvas>
    <script>
      for (const canvas of document.querySelectorAll('canvas')) {
        canvas.addEventListener('pointerdown', () => { canvas.dataset.presses = String(Number(canvas.dataset.presses) + 1) })
      }
    </script>`
    const server = createServer((req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      if (req.url === '/frame') res.end(frameHtml)
      else if (req.url === '/root-clip') res.end(rootClipHtml)
      else if (req.url === '/quirks-root-clip') res.end(rootClipHtml.replace('<!doctype html>', ''))
      else res.end(html)
    })
    let window, reader
    const reports = []
    try {
      await app.whenReady(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      const origin = `http://127.0.0.1:${server.address().port}`
      window = new BrowserWindow({ width: 1000, height: 800, useContentSize: true, show: true })
      const wc = window.webContents
      const { BrowserReader } = await import('../dist/src/main/browser-reader.js')
      const { ConsoleBuffer } = await import('../dist/src/main/browser-console-buffer.js')
      const buffer = new ConsoleBuffer()
      // While hidden is set, the window is hidden but reported as shown, so the page stops painting during an active run.
      let hidden = false
      const shown = { isDestroyed: () => false, isMinimized: () => false, isVisible: () => true }
      reader = new BrowserReader({ pages: () => [wc], active: () => wc.id, select: () => {}, owner: () => hidden ? shown : window, recording: () => false, visible: () => true,
        console: { mark: () => buffer.mark(), slice: (id, after, through, max) => buffer.slice(id, after, through, max), watch: () => () => {} } })
      reader.add(wc)
      const load = async (path = '') => { await wc.loadURL(origin + path); window.restore(); window.show(); window.focus(); await new Promise(resolve => setTimeout(resolve, 200)) }
      const execute = async (steps, signal = new AbortController().signal) => {
        // Every plan asserts something; a trailing visibility check keeps the step indices below unchanged.
        const report = await reader.test({ description: 'Canvas region acceptance', expected: 'Named canvas regions take safe pointer input',
          steps: [...steps, { action: 'assert', selector: 'body', condition: 'visible' }] }, signal)
        reports.push(report); await writeFile(join(artifacts, `report-${reports.length}.json`), JSON.stringify(report, null, 2)); return report
      }
      const pass = report => assert.equal(report.status, 'passed', JSON.stringify(report.steps, null, 1))
      const failed = report => { assert.equal(report.status, 'failed', JSON.stringify(report.steps, null, 1)); return report.steps.find(step => step.status === 'failed') }
      const code = (report, expected) => { const step = failed(report); assert.equal(step.data?.canvasRegion?.code, expected, JSON.stringify(step)); return step }
      const js = expression => wc.executeJavaScript(expression)

      await load('/root-clip'); await reader.capturing(wc)
      const rootCanvas = { selector: '#rootclip' }
      // Root overflow alone goes to the viewport, so a region may extend outside the root box.
      await js(`document.documentElement.style.cssText = 'width:300px;overflow:hidden'`)
      const viewportOverflow = await execute([{ action: 'inspect', ...rootCanvas, canvasRegion: 'all' }]); pass(viewportOverflow)
      assert.equal(viewportOverflow.steps[0].data.canvasRegion.hit, 'self')

      let rootPresses = 0
      for (const containment of ['contain:paint', 'content-visibility:auto']) {
        await js(`(async () => {
          document.documentElement.style.cssText = 'width:300px;${containment}'
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        })()`)
        assert.equal(await js(`document.elementFromPoint(280, 560)?.id`), 'rootclip')
        const clippedRoot = await execute([{ action: 'inspect', ...rootCanvas, canvasRegion: 'all' },
          { action: 'inspect', ...rootCanvas, canvasRegion: 'inset' }]); pass(clippedRoot)
        assert.equal(clippedRoot.steps[0].data.canvasRegion.code, 'clipped-region')
        assert.equal(clippedRoot.steps[1].data.canvasRegion.hit, 'self')
        code(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all' }]), 'clipped-region')
        assert.equal(await js(`document.getElementById('rootclip').dataset.presses`), String(rootPresses))
        rootPresses += 1
        pass(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'inset' },
          { action: 'assert', ...rootCanvas, condition: 'attribute', attribute: 'data-presses', expected: String(rootPresses) }]))
      }

      // Chromium's root paint clip retains its padding edge even with an explicit overflow clip margin.
      await js(`document.documentElement.style.cssText = 'width:300px;contain:paint;overflow:clip;overflow-clip-margin:100px'`)
      assert.equal(await js(`document.elementFromPoint(280, 560)?.id`), 'rootclip')
      assert.notEqual(await js(`document.elementFromPoint(379, 560)?.id`), 'rootclip')
      code(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all' }]), 'clipped-region')
      assert.equal(await js(`document.getElementById('rootclip').dataset.presses`), String(rootPresses))

      // A canvas promoted to the top layer escapes the root clip.
      await js(`(() => {
        document.documentElement.style.overflowClipMargin = '0px'
        const canvas = document.getElementById('rootclip')
        canvas.popover = 'manual'; canvas.style.cssText = 'position:fixed;inset:auto;left:180px;top:540px;margin:0;padding:0;border:0'
        canvas.showPopover()
      })()`)
      assert.equal(await js(`document.elementFromPoint(379, 560)?.id`), 'rootclip')
      const rootPopover = await execute([{ action: 'inspect', ...rootCanvas, canvasRegion: 'all' }]); pass(rootPopover)
      assert.equal(rootPopover.steps[0].data.canvasRegion.hit, 'self')
      await js(`(() => { const canvas = document.getElementById('rootclip'); canvas.hidePopover(); canvas.removeAttribute('popover'); canvas.style.cssText = '' })()`)

      const rootCorner = { selector: '#rootcorner', canvasRegion: 'all' }
      // A rounded root paint clip cuts the corner region. A square corner shape keeps the same region usable.
      await js(`document.documentElement.style.cssText = 'width:300px;contain:paint;border-radius:100px'`)
      code(await execute([{ action: 'click', ...rootCorner }]), 'clipped-region')
      await js(`document.documentElement.style.setProperty('corner-shape', 'square')`)
      pass(await execute([{ action: 'click', ...rootCorner },
        { action: 'assert', selector: rootCorner.selector, condition: 'attribute', attribute: 'data-presses', expected: '1' }]))

      // The root is wide enough; style containment stops propagation of the narrower body's overflow.
      await js(`document.documentElement.style.cssText = 'width:950px;contain:style'; document.body.style.cssText = 'width:300px;overflow:hidden'`)
      code(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all' }]), 'clipped-region')
      // Size query containers stop propagation even when the computed contain property is none.
      await js(`document.documentElement.style.cssText = 'width:950px;container-type:inline-size'`)
      code(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all' }]), 'clipped-region')
      await js(`document.documentElement.style.containerType = ''; document.body.style.containerType = 'size'`)
      code(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all' }]), 'clipped-region')
      await js(`document.body.style.containerType = ''`)
      rootPresses += 1
      pass(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all' },
        { action: 'assert', ...rootCanvas, condition: 'attribute', attribute: 'data-presses', expected: String(rootPresses) }]))

      // The body's local clip margin can retain the full region or cut it off when the margin shrinks.
      await js(`document.documentElement.style.contain = 'style'; document.body.style.cssText = 'width:300px;overflow:clip;overflow-clip-margin:100px'`)
      rootPresses += 1
      pass(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all' },
        { action: 'assert', ...rootCanvas, condition: 'attribute', attribute: 'data-presses', expected: String(rootPresses) }]))
      await js(`document.body.style.cssText = 'width:300px;padding-right:20px;overflow:clip;overflow-clip-margin:content-box 70px'`)
      code(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all' }]), 'clipped-region')
      assert.equal(await js(`document.getElementById('rootclip').dataset.presses`), String(rootPresses))

      // Body paint containment uses the chosen clip edge even without two-axis overflow clipping.
      for (const containment of ['contain:paint;overflow:visible', 'content-visibility:auto;overflow-x:clip;overflow-y:visible']) {
        await js(`(async () => {
          document.body.style.cssText = 'width:300px;box-sizing:border-box;padding-right:60px;${containment};overflow-clip-margin:content-box'
          document.getElementById('rootclip').style.width = '100px'
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        })()`)
        assert.equal(await js(`document.elementFromPoint(230, 560)?.id`), 'rootclip')
        assert.notEqual(await js(`document.elementFromPoint(279, 560)?.id`), 'rootclip')
        code(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all' }]), 'clipped-region')
        assert.equal(await js(`document.getElementById('rootclip').dataset.presses`), String(rootPresses))

        await js(`document.body.style.overflowClipMargin = '100px'; document.getElementById('rootclip').style.width = ''`)
        assert.equal(await js(`document.elementFromPoint(379, 560)?.id`), 'rootclip')
        rootPresses += 1
        pass(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all' },
          { action: 'assert', ...rootCanvas, condition: 'attribute', attribute: 'data-presses', expected: String(rootPresses) }]))
      }

      // In either direction a one-axis body overflow clip leaves the rounded corner region usable.
      await js(`document.body.style.cssText = 'width:300px;overflow-x:clip;overflow-y:visible;border-radius:100px'`)
      pass(await execute([{ action: 'click', ...rootCorner },
        { action: 'assert', selector: rootCorner.selector, condition: 'attribute', attribute: 'data-presses', expected: '2' }]))
      await js(`document.body.style.cssText = 'width:300px;overflow-x:visible;overflow-y:clip;border-radius:100px'`)
      pass(await execute([{ action: 'click', ...rootCorner },
        { action: 'assert', selector: rootCorner.selector, condition: 'attribute', attribute: 'data-presses', expected: '3' }]))

      // These body boxes can position an absolute canvas without applying local overflow.
      for (const display of ['inline', 'ruby', 'table-row', 'table-row-group']) {
        await js(`document.body.style.cssText = 'display:${display};overflow:hidden'`)
        rootPresses += 1
        pass(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all' },
          { action: 'assert', ...rootCanvas, condition: 'attribute', attribute: 'data-presses', expected: String(rootPresses) }]))
      }
      await js(`document.body.style.cssText = 'display:block ruby;width:300px;overflow:hidden'`)
      code(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all' }]), 'clipped-region')

      // The root's scrolled clip edge comes from its box. Adding the viewport client height to the scrolled origin would reject this canvas.
      await js(`document.body.style.cssText = ''; document.documentElement.style.contain = 'paint'; scrollTo(0, 500)`)
      assert.equal(await js('scrollY'), 500)
      pass(await execute([{ action: 'click', selector: '#rootscroll', canvasRegion: 'all' },
        { action: 'assert', selector: '#rootscroll', condition: 'attribute', attribute: 'data-presses', expected: '1' }]))

      // Narrow the paint clip on pointer entry while keeping the canvas and the center point in place.
      await js(`scrollTo(0, 0); document.getElementById('rootclip').addEventListener('pointerenter', () => {
        document.documentElement.style.width = '300px'
      }, { once: true })`)
      code(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all' }]), 'clipped-region')
      assert.equal(await js(`document.getElementById('rootclip').dataset.presses`), String(rootPresses))

      // A gutter can narrow the standards-mode client's width while the whole region is still hittable.
      await js(`(() => {
        document.documentElement.style.cssText = 'width:950px;contain:style'
        document.body.style.cssText = 'width:300px;height:1500px;overflow:hidden;scrollbar-gutter:stable'
        const style = document.createElement('style')
        style.textContent = 'body::-webkit-scrollbar{width:30px}'
        document.head.append(style)
        Object.assign(document.getElementById('rootclip').style, { left: '230px', width: '65px' })
      })()`)
      for (const overflow of ['hidden', 'auto']) {
        await js(`document.body.style.overflowY = '${overflow}'`)
        assert.equal(await js(`document.body.clientWidth`), 270)
        assert.equal(await js(`document.elementFromPoint(294, 560)?.id`), 'rootclip')
        const gutter = await execute([{ action: 'inspect', ...rootCanvas, canvasRegion: 'all' }]); pass(gutter)
        assert.equal(gutter.steps[0].data.canvasRegion.hit, 'self')
      }
      await js(`(() => {
        const overflow = document.createElement('div')
        overflow.style.cssText = 'position:absolute;top:1550px;left:0;width:1px;height:1px'
        document.body.append(overflow)
      })()`)
      assert.notEqual(await js(`document.elementFromPoint(294, 560)?.id`), 'rootclip')
      code(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all' }]), 'clipped-region')
      assert.equal(await js(`document.getElementById('rootclip').dataset.presses`), String(rootPresses))

      // A quirks-mode body's viewport-based client height must not shorten its scrolled local overflow clip.
      await load('/quirks-root-clip')
      await js(`document.documentElement.style.cssText = 'width:950px;contain:style'
        document.body.style.cssText = 'width:300px;overflow:hidden'
        document.getElementById('rootscroll').style.width = '110px'
        scrollTo(0, 500)`)
      assert.deepEqual(await js('[document.compatMode, scrollY]'), ['BackCompat', 500])
      const quirksCanvas = { selector: '#rootscroll', canvasRegion: 'all' }
      const quirksVisible = await execute([{ action: 'inspect', ...quirksCanvas }]); pass(quirksVisible)
      assert.equal(quirksVisible.steps[0].data.canvasRegion.hit, 'self')
      await js(`document.body.style.height = '1230px'`)
      assert.equal(await js(`document.elementFromPoint(235, 720)?.id`), 'rootscroll')
      code(await execute([{ action: 'click', ...quirksCanvas }]), 'clipped-region')
      assert.equal(await js(`document.getElementById('rootscroll').dataset.presses`), '0')

      // A border-box body in quirks mode can have a local scrollbar inside its fixed width.
      await js(`(async () => {
        scrollTo(0, 0)
        const style = document.createElement('style')
        style.textContent = 'body::-webkit-scrollbar{width:30px}'
        document.head.append(style)
        document.body.style.cssText = 'width:300px;height:700px;box-sizing:border-box;overflow-y:scroll'
        Object.assign(document.getElementById('rootclip').style, { left: '230px', width: '65px' })
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      })()`)
      assert.equal(await js(`document.elementFromPoint(262.5, 560)?.id`), 'rootclip')
      code(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all' }]), 'clipped-region')
      assert.equal(await js(`document.getElementById('rootclip').dataset.presses`), '0')
      pass(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'inset' },
        { action: 'assert', ...rootCanvas, condition: 'attribute', attribute: 'data-presses', expected: '1' }]))

      // A reserved gutter leaves the region hittable until content actually makes the scrollbar appear.
      await js(`document.body.style.cssText = 'width:300px;height:1500px;box-sizing:border-box;overflow-x:hidden;overflow-y:auto;scrollbar-gutter:stable'`)
      assert.equal(await js(`document.elementFromPoint(294, 560)?.id`), 'rootclip')
      pass(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all' },
        { action: 'assert', ...rootCanvas, condition: 'attribute', attribute: 'data-presses', expected: '2' }]))
      await js(`(() => {
        const overflow = document.createElement('div')
        overflow.id = 'gutter-overflow'
        overflow.style.cssText = 'position:absolute;top:1550px;left:0;width:1px;height:1px'
        document.body.append(overflow)
      })()`)
      assert.notEqual(await js(`document.elementFromPoint(294, 560)?.id`), 'rootclip')
      code(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all' }]), 'clipped-region')
      assert.equal(await js(`document.getElementById('rootclip').dataset.presses`), '2')

      const sendCommand = wc.debugger.sendCommand
      const isMeasurement = (method, params) => method === 'Runtime.evaluate' && params.expression.startsWith('(function measureBodyScrollport(')
      const changeWhileMeasuring = async change => {
        let measurements = 0, attemptedPresses = 0
        wc.debugger.sendCommand = function (method, params, ...rest) {
          if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') attemptedPresses += 1
          if (isMeasurement(method, params) && ++measurements === 3) {
            // Register a callback before the final pre-press observer. Chromium samples both entries before it runs either callback.
            return sendCommand.call(this, method, { ...params, expression: `(() => {
              const observer = new IntersectionObserver(() => {
                observer.disconnect();
                ${change};
              }, { root: document.body });
              observer.observe(document.getElementById('rootclip'));
              return ${params.expression};
            })()` }, ...rest)
          }
          return sendCommand.call(this, method, params, ...rest)
        }
        try { code(await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all' }]), 'clipped-region') }
        finally { wc.debugger.sendCommand = sendCommand }
        assert.equal(measurements, 3)
        assert.equal(attemptedPresses, 0)
        assert.equal(await js(`document.getElementById('rootclip').dataset.presses`), '2')
      }
      await js(`document.getElementById('gutter-overflow').hidden = true`)
      await changeWhileMeasuring(`document.getElementById('gutter-overflow').hidden = false`)
      assert.equal(await js(`document.getElementById('gutter-overflow').hidden`), false)

      // A right border changes the scrollport even when the previous bounds and scroll metrics stay fixed.
      await js(`(() => {
        document.body.style.cssText = 'width:300px;height:350px;box-sizing:border-box;overflow-y:scroll'
        document.getElementById('gutter-overflow').style.cssText = 'position:absolute;top:450px;left:450px;width:1px;height:1px'
        Object.assign(document.getElementById('rootclip').style, { left: '212px', top: '200px', width: '55px' })
        scrollTo(0, 0)
      })()`)
      const bodyGeometry = () => js(`(() => {
        const body = document.body, bounds = body.getBoundingClientRect()
        return [bounds.left, bounds.top, bounds.right, bounds.bottom, body.scrollWidth, body.scrollHeight, body.clientLeft, body.clientTop]
      })()`)
      const previousGeometry = await bodyGeometry()
      assert.equal(await js(`document.elementFromPoint(266, 220)?.id`), 'rootclip')
      await changeWhileMeasuring(`document.body.style.borderRight = '20px solid black'`)
      assert.deepEqual(await bodyGeometry(), previousGeometry)
      assert.equal(await js(`document.elementFromPoint(239.5, 220)?.id`), 'rootclip')
      assert.notEqual(await js(`document.elementFromPoint(266, 220)?.id`), 'rootclip')

      // Keep a delivered click and a timeout in its follow-up scrollport read separate.
      await js(`document.body.style.borderRight = ''`)
      let scrollportClickReleased = false, scrollportTimedOut = false
      wc.debugger.sendCommand = async function (method, params, ...rest) {
        if (scrollportClickReleased && isMeasurement(method, params)) {
          scrollportTimedOut = true
          throw new Error('Browser inspection timed out. Content may not be loaded.')
        }
        const result = await sendCommand.call(this, method, params, ...rest)
        if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') scrollportClickReleased = true
        return result
      }
      try {
        const afterTimeout = await execute([{ action: 'click', ...rootCanvas, canvasRegion: 'all', discoverAfter: true },
          { action: 'assert', ...rootCanvas, condition: 'attribute', attribute: 'data-presses', expected: '3' }])
        pass(afterTimeout)
        assert.equal(afterTimeout.steps[0].delivery, 'delivered')
        assert.equal(afterTimeout.steps[0].data.inspection.status, 'timed-out')
        assert.equal(afterTimeout.steps[0].data.inspection.discoverAfter, 'not-run')
        assert.equal(scrollportTimedOut, true)
      } finally { wc.debugger.sendCommand = sendCommand }

      await load()
      const editor = { selector: '#editor' }

      // Inspect: one region's bounds, and the list for the canvas.
      const inspected = await execute([{ action: 'inspect', ...editor, canvasRegion: 'rotate-handle' }, { action: 'inspect', ...editor }])
      pass(inspected)
      const region = inspected.steps[0].data.canvasRegion
      assert.equal(region.hit, 'self'); assert.equal(region.name, 'rotate-handle')
      // Borders snap to device pixels (3px is 2.4 CSS px at 1.25), so the expected inset comes from computed style.
      const box = await js(`(() => { const e = document.getElementById('editor'), r = e.getBoundingClientRect(), s = getComputedStyle(e)
        return { x: r.x + parseFloat(s.borderLeftWidth) + parseFloat(s.paddingLeft), y: r.y + parseFloat(s.borderTopWidth) + parseFloat(s.paddingTop) } })()`)
      assert.ok(Math.abs(region.content.x - box.x) < 0.01 && Math.abs(region.content.y - box.y) < 0.01, 'content box excludes border and padding')
      assert.ok(Math.abs(region.bounds.x - (region.content.x + 192)) < 0.01 && Math.abs(region.bounds.y - (region.content.y + 12)) < 0.01, JSON.stringify(region))
      assert.deepEqual(inspected.steps[1].data.canvasRegions.regions.map(entry => entry.name), ['rotate-handle', 'grip', 'toggle'])

      // Drag right/down, then left/up: the handle republishes its rectangle on every pointermove, and the drag follows the canvas.
      const capture = name => ({ action: 'capture', name, ...editor, attribute: 'data-angle' })
      const angle = (name, op) => ({ action: 'assert', ...editor, condition: 'attribute', attribute: 'data-angle', expected: { captured: name, op } })
      const rotated = await execute([capture('a0'), { action: 'drag', ...editor, canvasRegion: 'rotate-handle', path: [{ x: 8, y: 8 }, { x: 88, y: 88 }] }, angle('a0', 'greater'),
        capture('a1'), { action: 'drag', ...editor, canvasRegion: 'rotate-handle', path: [{ x: 8, y: 8 }, { x: -72, y: -72 }] }, angle('a1', 'less')])
      pass(rotated)
      assert.ok(await js('window.fixture.moves') > 4, 'the handle moved with the gesture')
      assert.notDeepEqual(rotated.steps[1].data.canvasRegion.after, rotated.steps[1].data.canvasRegion.bounds, 'the region after the drag is reported')
      assert.match(rotated.steps[1].data.pointer.coordinateSystem, /Canvas region/)

      // A pointer-events:none overlay is not a cover; an intercepting toolbar is.
      const toggled = await execute([{ action: 'click', ...editor, canvasRegion: 'toggle' },
        { action: 'assert', ...editor, condition: 'attribute', attribute: 'data-toggled', expected: '1' }])
      pass(toggled)
      await js(`document.getElementById('toolbar').style.display = 'block'`)
      code(await execute([{ action: 'click', ...editor, canvasRegion: 'toggle' }]), 'covered-region')
      assert.equal(await js(`document.getElementById('editor').dataset.toggled`), '1', 'no input reached a covered region')
      await js(`document.getElementById('toolbar').style.display = 'none'`)

      // A real click followed by a top-layer probe that never replies. Keep delivery and the timeout separate.
      const transport = wc.debugger
      const send = transport.sendCommand
      let targetReleaseSeen = false, hung = 0
      transport.sendCommand = async function (method, params, ...rest) {
        if (targetReleaseSeen && method === 'DOM.getTopLayerElements' && hung === 0) {
          hung++
          return new Promise(() => {})
        }
        const result = await send.call(this, method, params, ...rest)
        if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased' && params.x >= 0) targetReleaseSeen = true
        return result
      }
      try {
        const afterTimeout = await execute([{ action: 'click', ...editor, canvasRegion: 'toggle', discoverAfter: true },
          { action: 'assert', ...editor, condition: 'attribute', attribute: 'data-toggled', expected: '2' }])
        pass(afterTimeout)
        const click = afterTimeout.steps[0]
        assert.equal(click.delivery, 'delivered')
        assert.deepEqual(click.data.clickInput, { phase: 'release-acknowledged', press: 1 })
        assert.equal(click.data.canvasRegion.after, null)
        assert.equal(click.data.inspection.status, 'timed-out')
        assert.equal(click.data.inspection.discoverAfter, 'not-run')
        assert.equal(hung, 1)
      } finally { transport.sendCommand = send }

      const stopAfterRelease = new AbortController()
      transport.sendCommand = async function (method, params, ...rest) {
        const result = await send.call(this, method, params, ...rest)
        if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased' && params.x >= 0) stopAfterRelease.abort()
        return result
      }
      try {
        const stopped = await execute([{ action: 'click', ...editor, canvasRegion: 'toggle' }], stopAfterRelease.signal)
        assert.equal(stopped.status, 'cancelled')
        assert.equal(stopped.steps[0].delivery, 'delivered')
        assert.deepEqual(stopped.steps[0].data.clickInput, { phase: 'release-acknowledged', press: 1 })
        assert.equal(await js(`document.getElementById('editor').dataset.toggled`), '3')
      } finally { transport.sendCommand = send }
      await js(`document.getElementById('editor').dataset.toggled = '1'`)

      // regionBounds from an earlier inspect: a region that moved since fails before any input.
      const seen = (await execute([{ action: 'inspect', ...editor, canvasRegion: 'toggle' }])).steps[0].data.canvasRegion.bounds
      await js('window.fixture.toggle = { x: 60, y: 150 }; window.publish(); 0')
      const stale = code(await execute([{ action: 'click', ...editor, canvasRegion: 'toggle', modifiers: ['Shift'], regionBounds: seen }]), 'stale-geometry')
      assert.equal(stale.delivery, 'not-attempted')
      assert.equal(await js(`document.getElementById('editor').dataset.toggled`), '1')

      // A region that grows while the pointer hovers it is stale before the press.
      const grown = code(await execute([{ action: 'click', ...editor, canvasRegion: 'grip' }]), 'stale-geometry')
      assert.match(grown.data.canvasRegion.phase, /settling/)

      // Wheel events after the first need the region unchanged: this one grows the handle on every event.
      const wheeled = code(await execute([{ action: 'wheel', ...editor, canvasRegion: 'rotate-handle', deltaY: 60, repeat: 2 }]), 'stale-geometry')
      assert.equal(wheeled.data.canvasRegion.eventsSent, 1)
      assert.equal(wheeled.data.canvasRegion.phase, 'between wheel events')
      // The canvas without canvasRegion keeps wheeling at one fixed point.
      pass(await execute([{ action: 'wheel', ...editor, deltaY: 60, repeat: 2 }]))

      // A canvas taller than the viewport: a visible region works, one below the fold is clipped (never scrolled to).
      pass(await execute([{ action: 'click', selector: '#tall', canvasRegion: 'top' }, { action: 'assert', selector: '#tall', condition: 'attribute', attribute: 'data-clicks', expected: '1' }]))
      const clipped = code(await execute([{ action: 'click', selector: '#tall', canvasRegion: 'below-fold' }]), 'clipped-region')
      assert.ok(clipped.data.canvasRegion.bounds && clipped.data.canvasRegion.content)
      const tiny = code(await execute([{ action: 'click', selector: '#tall', canvasRegion: 'tiny' }]), 'region-too-small')
      assert.ok(tiny.data.canvasRegion.bounds.width < 1 && tiny.data.canvasRegion.content.width > 1)
      assert.equal(await js('scrollY'), 0)

      // Contract and plan errors.
      const bad = await execute([{ action: 'inspect', selector: '#bad', canvasRegion: 'a' }, { action: 'inspect', selector: '#bad' }]); pass(bad)
      assert.equal(bad.steps[0].data.canvasRegion.code, 'invalid-regions'); assert.equal(bad.steps[1].data.canvasRegions.code, 'invalid-regions')
      code(await execute([{ action: 'click', selector: '#bad', canvasRegion: 'a' }]), 'invalid-regions')
      await js(`document.getElementById('bad').removeAttribute('data-test-regions')`)
      const absent = await execute([{ action: 'inspect', selector: '#bad', canvasRegion: 'a' }]); pass(absent)
      assert.equal(absent.steps[0].data.canvasRegion.code, 'no-regions')
      const missing = code(await execute([{ action: 'click', ...editor, canvasRegion: 'nope' }]), 'missing-region')
      assert.deepEqual(missing.data.canvasRegion.names, ['rotate-handle', 'grip', 'toggle'])
      code(await execute([{ action: 'drag', ...editor, canvasRegion: 'rotate-handle', path: [{ x: 40, y: 40 }, { x: 50, y: 50 }] }]), 'region-path-outside')
      code(await execute([{ action: 'drag', ...editor, canvasRegion: 'rotate-handle', path: [{ x: 4, y: 4 }, { x: 4, y: 900 }] }]), 'region-path-outside')
      const secret = await execute([{ action: 'inspect', selector: '#secret', canvasRegion: 'all' }, { action: 'inspect', selector: '#secret' }]); pass(secret)
      assert.equal(secret.steps[0].data.canvasRegion.code, 'unsupported-canvas'); assert.equal(secret.steps[0].data.canvasRegion.protected, true)
      assert.equal(secret.steps[1].data.canvasRegions, undefined)
      code(await execute([{ action: 'click', selector: '#secret', canvasRegion: 'all' }]), 'unsupported-canvas')
      // A transformed canvas is refused before listing or clipping; a length object-position shifts the bitmap.
      const transformed = await execute([{ action: 'inspect', selector: '#rotated', canvasRegion: 'all' }, { action: 'inspect', selector: '#rotated' },
        { action: 'inspect', selector: '#shifted', canvasRegion: 'all' }]); pass(transformed)
      assert.equal(transformed.steps[0].data.canvasRegion.code, 'unsupported-canvas'); assert.equal(transformed.steps[1].data.canvasRegions, undefined)
      assert.equal(transformed.steps[2].data.canvasRegion.code, 'unsupported-canvas-fit')

      // Clipping follows the containing block: an absolute canvas escapes a static overflow wrapper, but paint containment clips it.
      const escapedClick = await execute([{ action: 'click', selector: '#escaped', canvasRegion: 'all' },
        { action: 'assert', selector: '#escaped', condition: 'attribute', attribute: 'data-clicks', expected: '1' }]); pass(escapedClick)
      code(await execute([{ action: 'click', selector: '#painted', canvasRegion: 'all' }]), 'clipped-region')
      // Motion paths rotate without a transform; a near-fit contain leaves a letterbox; content-visibility clips like paint containment.
      const refused = await execute([{ action: 'inspect', selector: '#motion', canvasRegion: 'left' }, { action: 'inspect', selector: '#nearfit', canvasRegion: 'all' }]); pass(refused)
      assert.equal(refused.steps[0].data.canvasRegion.code, 'unsupported-canvas'); assert.equal(refused.steps[1].data.canvasRegion.code, 'unsupported-canvas-fit')
      code(await execute([{ action: 'click', selector: '#cv', canvasRegion: 'all' }]), 'clipped-region')
      // A sub-tolerance nudge on pointerenter: the left-edge point is no longer in the live region, so nothing is pressed.
      const drifted = code(await execute([{ action: 'click', selector: '#drift', canvasRegion: 'button', relativePoint: { x: 0, y: 0.5 } }]), 'stale-geometry')
      assert.equal(await js(`document.getElementById('drift').dataset.presses`), '0', JSON.stringify(drifted))
      // An acknowledged hover point can stay on the moved canvas while falling outside the named region.
      const hoverEdge = await execute([{ action: 'hover', selector: '#hoveredge', canvasRegion: 'middle', relativePoint: { x: 0, y: 0.5 } }])
      assert.equal(await js(`document.getElementById('hoveredge').dataset.entered`), '1')
      const missedRegion = code(hoverEdge, 'stale-geometry')
      assert.equal(missedRegion.delivery, 'partial')
      assert.match(missedRegion.reason, /Dispatched hover point at viewport \(80, 570\): The point is no longer inside the named region/)
      assert.equal(missedRegion.data.pointer.x, 80)
      // The final sample may reach the inclusive region tolerance while the acknowledged inset point stays usable.
      const sendHoverCommand = wc.debugger.sendCommand
      let finalHoverLeft = 160.5, finalHoverChecks = 0
      const insetHover = { action: 'hover', selector: '#hoverinset', canvasRegion: 'middle' }
      wc.debugger.sendCommand = async function (method, params, ...rest) {
        if (method === 'Runtime.callFunctionOn' && params.arguments?.[0]?.value === true
          && params.functionDeclaration.includes('"acknowledgedHover":true')) {
          await js(`document.getElementById('hoverinset').style.left = '${finalHoverLeft}px'`)
          finalHoverChecks += 1
        }
        return sendHoverCommand.call(this, method, params, ...rest)
      }
      try {
        const hoverInset = await execute([insetHover,
          { action: 'assert', selector: '#hoverinset', condition: 'attribute', attribute: 'data-entered', expected: '1' }]); pass(hoverInset)
        assert.equal(hoverInset.steps[0].data.pointer.x, 200)
        finalHoverLeft = 161.25
        const movedRegion = code(await execute([insetHover]), 'stale-geometry')
        assert.equal(movedRegion.delivery, 'partial')
        assert.match(movedRegion.reason, /The live region bounds differ from the resolved bounds/)
      } finally { wc.debugger.sendCommand = sendHoverCommand }
      assert.equal(finalHoverChecks, 2)
      // A settling timeout still reports the last acknowledged pointer, alongside the separate layout samples.
      await js(`(() => {
        const canvas = document.getElementById('hoverinset')
        canvas.style.left = '160px'
        canvas.onpointermove = event => {
          canvas.dataset.lastPointerX = String(event.clientX)
          canvas.style.left = canvas.style.left === '160px' ? '161px' : '160px'
        }
      })()`)
      const unsettledHover = failed(await execute([insetHover]))
      assert.match(unsettledHover.reason, /Target did not stabilize during pointer settling/)
      assert.equal(unsettledHover.delivery, 'partial')
      assert.equal(unsettledHover.data.pointer.x, Number(await js(`document.getElementById('hoverinset').dataset.lastPointerX`)))
      await js(`document.getElementById('hoverinset').onpointermove = null`)
      // A canvas in an open popover escapes its transformed ancestor for both inspection and input.
      await js(`document.getElementById('pop').showPopover()`)
      const popped = await execute([{ action: 'inspect', selector: '#popcanvas', canvasRegion: 'all' }, { action: 'click', selector: '#popcanvas', canvasRegion: 'all' },
        { action: 'assert', selector: '#popcanvas', condition: 'attribute', attribute: 'data-clicks', expected: '1' }]); pass(popped)
      assert.equal(popped.steps[0].data.canvasRegion.hit, 'self')
      await js(`document.getElementById('pop').hidePopover()`)
      // The exact frozen dispatch point must stay in the live region: after a sub-tolerance move of the canvas box, no second wheel.
      const nudged = code(await execute([{ action: 'wheel', selector: '#nudge', canvasRegion: 'mid', relativePoint: { x: 0, y: 0.5 }, deltaY: 10, repeat: 2 }]), 'stale-geometry')
      assert.equal(await js(`document.getElementById('nudge').dataset.presses`), '1', JSON.stringify(nudged))
      // A clip that starts after resolution, leaving the point itself visible, still fails before the press.
      code(await execute([{ action: 'click', selector: '#clipping', canvasRegion: 'mid', relativePoint: { x: 0.1, y: 0.5 } }]), 'clipped-region')
      assert.equal(await js(`document.getElementById('clipping').dataset.presses`), '0')
      // Slotted under a rotated wrapper, a percentage object-position acting on a tiny fit gap, and a legacy clip are refused.
      const unmapped = await execute([{ action: 'inspect', selector: '#slotted', canvasRegion: 'all' }, { action: 'inspect', selector: '#objpos', canvasRegion: 'all' },
        { action: 'inspect', selector: '#legacyclip', canvasRegion: 'all' }]); pass(unmapped)
      assert.deepEqual(unmapped.steps.slice(0, 3).map(step => step.data.canvasRegion.code), ['unsupported-canvas', 'unsupported-canvas-fit', 'unsupported-canvas'])
      // A canvas that is itself an open popover escapes its small overflow-hidden parent and keeps its own rounded clip.
      await js(`document.getElementById('selfpop').showPopover()`)
      const selfPopInspect = await execute([{ action: 'inspect', selector: '#selfpop', canvasRegion: 'all' },
        { action: 'inspect', selector: '#selfpop', canvasRegion: 'middle' }]); pass(selfPopInspect)
      assert.equal(selfPopInspect.steps[0].data.canvasRegion.code, 'clipped-region')
      assert.equal(selfPopInspect.steps[1].data.canvasRegion.hit, 'self')
      code(await execute([{ action: 'click', selector: '#selfpop', canvasRegion: 'all' }]), 'clipped-region')
      const selfPopped = await execute([{ action: 'click', selector: '#selfpop', canvasRegion: 'middle' },
        { action: 'assert', selector: '#selfpop', condition: 'attribute', attribute: 'data-clicks', expected: '1' }]); pass(selfPopped)
      await js(`document.getElementById('selfpop').hidePopover()`)
      // The click's release goes to the frozen point: once an overlay covers it, the release is sent away from the target.
      const released = code(await execute([{ action: 'click', selector: '#relcanvas', canvasRegion: 'all' }]), 'covered-region')
      assert.equal(await js(`document.getElementById('relcanvas').dataset.downs`), '1'); assert.equal(await js(`document.getElementById('reloverlay').dataset.ups`), '0', JSON.stringify(released))
      // Closed-root slot ancestry is verified from the rendered quad; private rendered wrappers protect slotted canvases.
      code(await execute([{ action: 'wheel', selector: '#closedslot', canvasRegion: 'all', deltaY: 10 }]), 'unsupported-canvas')
      assert.equal(await js(`document.getElementById('closedslot').dataset.wheels`), '0')
      const closedCanvas = { selector: '#closedupright' }
      const checkRedactedRegion = (step, name) => {
        const { code: regionCode, name: reportedName, reason, phase, ...details } = step.data.canvasRegion
        assert.equal(regionCode, 'unsupported-canvas')
        assert.equal(reportedName, name)
        assert.equal(phase, step.status === 'failed' ? 'before input' : undefined)
        assert.deepEqual(details, {}, JSON.stringify(step))
      }
      const inspectClosedRegions = async names => {
        const report = await execute([...names.map(canvasRegion => ({ action: 'inspect', ...closedCanvas, canvasRegion })),
          { action: 'inspect', ...closedCanvas }]); pass(report)
        names.forEach((name, index) => checkRedactedRegion(report.steps[index], name))
        const plain = report.steps[names.length]
        assert.equal(plain.action, 'inspect')
        assert.equal(plain.data.element.unique, true)
        assert.equal(plain.data.canvasRegions, undefined)
      }
      await inspectClosedRegions(['all', 'missing', 'tiny'])
      for (const name of ['all', 'missing', 'tiny']) {
        checkRedactedRegion(code(await execute([{ action: 'click', ...closedCanvas, canvasRegion: name }]), 'unsupported-canvas'), name)
      }
      await js(`document.getElementById('closedupright').style.borderRadius = '16px'`)
      await inspectClosedRegions(['all'])
      checkRedactedRegion(code(await execute([{ action: 'click', ...closedCanvas, canvasRegion: 'all' }]), 'unsupported-canvas'), 'all')
      await js(`document.getElementById('closedupright').setAttribute('data-test-regions', 'invalid')`)
      await inspectClosedRegions(['all'])
      await js(`document.getElementById('closedupright').removeAttribute('data-test-regions')`)
      await inspectClosedRegions(['all'])
      assert.equal(await js(`document.getElementById('closedupright').dataset.clicks`), '0')
      const privateSlot = await execute([{ action: 'inspect', selector: '#privslot', canvasRegion: 'all' }]); pass(privateSlot)
      assert.equal(privateSlot.steps[0].data.canvasRegion.code, 'unsupported-canvas'); assert.equal(privateSlot.steps[0].data.canvasRegion.bounds, undefined)
      // Replaced content is clipped by its own rounded corners even with overflow:visible.
      const selfRoundedInspect = await execute([{ action: 'inspect', selector: '#selfrounded', canvasRegion: 'all' },
        { action: 'inspect', selector: '#selfrounded', canvasRegion: 'middle' }]); pass(selfRoundedInspect)
      assert.equal(selfRoundedInspect.steps[0].data.canvasRegion.code, 'clipped-region')
      assert.equal(selfRoundedInspect.steps[1].data.canvasRegion.hit, 'self')
      code(await execute([{ action: 'click', selector: '#selfrounded', canvasRegion: 'all' }]), 'clipped-region')
      assert.equal(await js(`document.getElementById('selfrounded').dataset.presses`), '0')
      // The center remains hittable when pointerenter rounds the canvas, but the full region no longer fits.
      await js(`(() => {
        const canvas = document.getElementById('selfrounded')
        canvas.style.borderRadius = '0px'
        canvas.addEventListener('pointerenter', () => { canvas.style.borderRadius = '20px' }, { once: true })
      })()`)
      code(await execute([{ action: 'click', selector: '#selfrounded', canvasRegion: 'all' }]), 'clipped-region')
      assert.equal(await js(`document.getElementById('selfrounded').dataset.presses`), '0')
      pass(await execute([{ action: 'click', selector: '#selfrounded', canvasRegion: 'middle' },
        { action: 'assert', selector: '#selfrounded', condition: 'attribute', attribute: 'data-presses', expected: '1' }]))
      // A 20% radius on a 100×60 border box has a 20×12 corner box. The band starts 14px down.
      await js(`Object.assign(document.getElementById('selfrounded').style, { border: '10px solid transparent', borderRadius: '20%' }); 0`)
      const percentRounded = await execute([{ action: 'inspect', selector: '#selfrounded', canvasRegion: 'percent-corner' },
        { action: 'inspect', selector: '#selfrounded', canvasRegion: 'percent-band' }]); pass(percentRounded)
      assert.equal(percentRounded.steps[0].data.canvasRegion.code, 'clipped-region')
      assert.equal(percentRounded.steps[1].data.canvasRegion.hit, 'self')
      // CSS zoom makes the 20px radius reach past the region's left edge, 21 viewport pixels into the box.
      await js(`Object.assign(document.getElementById('selfrounded').style, { border: '', borderRadius: '20px', zoom: '1.25' }); 0`)
      code(await execute([{ action: 'click', selector: '#selfrounded', canvasRegion: 'zoom-corner' }]), 'clipped-region')
      // Overlapping corner curves are scaled down, so a large pill radius leaves its center usable.
      await js(`Object.assign(document.getElementById('selfrounded').style, { zoom: '', borderRadius: '9999px' }); 0`)
      pass(await execute([{ action: 'click', selector: '#selfrounded', canvasRegion: 'middle' },
        { action: 'assert', selector: '#selfrounded', condition: 'attribute', attribute: 'data-presses', expected: '2' }]))
      // Resolve both axes of mixed CSS math and keep the middle usable.
      await js(`document.getElementById('selfrounded').style.borderRadius = 'calc(10% + 4px) / round(up, 23%, 4px)'`)
      code(await execute([{ action: 'click', selector: '#selfrounded', canvasRegion: 'percent-corner' }]), 'clipped-region')
      pass(await execute([{ action: 'click', selector: '#selfrounded', canvasRegion: 'middle' },
        { action: 'assert', selector: '#selfrounded', condition: 'attribute', attribute: 'data-presses', expected: '3' }]))
      // Only the top-left corner is square, so this corner region can receive input and the full region is still clipped.
      await js(`(() => {
        const canvas = document.getElementById('selfrounded')
        canvas.style.borderRadius = '20px'
        canvas.style.setProperty('corner-top-left-shape', 'square')
      })()`)
      code(await execute([{ action: 'click', selector: '#selfrounded', canvasRegion: 'all' }]), 'clipped-region')
      pass(await execute([{ action: 'click', selector: '#selfrounded', canvasRegion: 'percent-corner' },
        { action: 'assert', selector: '#selfrounded', condition: 'attribute', attribute: 'data-presses', expected: '4' }]))
      // Rounded clips cut corners; body clips its own box when html's overflow is not visible.
      code(await execute([{ action: 'click', selector: '#rounded', canvasRegion: 'all' }]), 'clipped-region')
      await js(`document.documentElement.style.overflow = 'hidden'; Object.assign(document.body.style, { position: 'relative', width: '70px', overflow: 'hidden' }); 0`)
      const bodyClipped = await execute([{ action: 'inspect', ...editor, canvasRegion: 'rotate-handle' }]); pass(bodyClipped)
      assert.equal(bodyClipped.steps[0].data.canvasRegion.code, 'clipped-region', JSON.stringify(bodyClipped.steps[0].data))
      await js(`document.documentElement.style.overflow = ''; Object.assign(document.body.style, { position: '', width: '', overflow: '' }); 0`)
      // A percentage radius resolves against the wrapper: a region away from the corners is not clipped.
      await js(`Object.assign(document.getElementById('roundwrap').style, { borderRadius: '10%' }); 0`)
      code(await execute([{ action: 'click', selector: '#rounded', canvasRegion: 'all' }]), 'clipped-region')
      await js(`document.getElementById('rounded').setAttribute('data-test-regions', JSON.stringify([{ name: 'middle', x: 0.3, y: 0.3, width: 0.4, height: 0.4 }])); 0`)
      const roundMiddle = await execute([{ action: 'inspect', selector: '#rounded', canvasRegion: 'middle' }]); pass(roundMiddle)
      assert.equal(roundMiddle.steps[0].data.canvasRegion.code, undefined, JSON.stringify(roundMiddle.steps[0].data)); assert.equal(roundMiddle.steps[0].data.canvasRegion.hit, 'self')
      // Paint containment on body clips its box even while html's overflow is visible.
      await js(`Object.assign(document.body.style, { width: '70px', contain: 'paint' }); 0`)
      const bodyPainted = await execute([{ action: 'inspect', ...editor, canvasRegion: 'rotate-handle' }]); pass(bodyPainted)
      assert.equal(bodyPainted.steps[0].data.canvasRegion.code, 'clipped-region', JSON.stringify(bodyPainted.steps[0].data))
      await js(`Object.assign(document.body.style, { width: '', contain: '' }); 0`)
      // A bitmap cleared on press stops the drag.
      const zeroed = code(await execute([{ action: 'drag', selector: '#zeroer', canvasRegion: 'all', path: [{ x: 10, y: 20 }, { x: 40, y: 0 }] }]), 'unsupported-canvas')
      assert.equal(zeroed.delivery, 'partial')
      // A canvas that transforms once pressed: the remaining drag samples stop, and the press is reported as delivered.
      const flipped = code(await execute([{ action: 'drag', selector: '#flipper', canvasRegion: 'all', path: [{ x: 10, y: 30 }, { x: 60, y: 0 }] }]), 'unsupported-canvas')
      assert.equal(flipped.delivery, 'partial')
      assert.ok(Number(await js(`document.getElementById('flipper').dataset.moves`)) <= 2, 'no drag samples after the canvas transformed')
      await js(`document.getElementById('flipper').style.transform = ''`)

      // A Shift handler that swaps in an identical canvas: the pinned canvas is gone, after the modifier was delivered.
      await js('window.swapOnShift = true')
      const swapped = code(await execute([{ action: 'click', selector: '#swap', canvasRegion: 'all', modifiers: ['Shift'] }]), 'canvas-replaced')
      assert.equal(await js('window.swapped'), true)
      assert.equal(swapped.delivery, 'partial')
      // A press that re-renders the canvas: the press was delivered, and the report says so rather than only "inspect again".
      const pressed = code(await execute([{ action: 'click', selector: '#rerender', canvasRegion: 'all' }]), 'canvas-replaced')
      assert.match(pressed.reason, /Press 1 of the click was delivered/); assert.equal(pressed.data.inspection.status, 'stale')
      assert.equal(await js(`document.getElementById('rerender').dataset.presses`), '1')
      // The same through a discovered targetRef: the stale reference reports canvas-replaced, not a generic stale-target error.
      const discovered = await execute([{ action: 'discover' }]); pass(discovered)
      const ref = discovered.steps[0].data.discovery.targets.find(target => target.selector === '#swap')?.ref
      assert.ok(ref, 'discovered the swap canvas')
      await js('window.swapped = false')
      code(await execute([{ action: 'click', targetRef: ref, canvasRegion: 'all', modifiers: ['Shift'] }]), 'canvas-replaced')
      assert.equal(await js('window.swapped'), true)
      await js('window.swapOnShift = false')

      // Child frames: plain inspect is unchanged and lists no regions.
      const frames = await reader.read('frames', [])
      const child = frames.frames.find(frame => frame.parentId)
      assert.ok(child, 'fixture frame')
      const framed = await execute([{ action: 'inspect', selector: '#inner', frame: child.id }]); pass(framed)
      assert.equal(framed.steps[0].data.element.unique, true); assert.equal(framed.steps[0].data.canvasRegions, undefined)

      // A page that stops painting during an active run fails before any input, modifiers included.
      let painting = 'not exercised'
      hidden = true; window.hide(); await new Promise(resolve => setTimeout(resolve, 500))
      if (await js('document.visibilityState') === 'hidden') {
        const notPainting = code(await execute([{ action: 'click', ...editor, canvasRegion: 'toggle', modifiers: ['Shift'] }]), 'page-not-painting')
        assert.equal(notPainting.delivery, 'not-attempted'); painting = 'exercised'
      }
      hidden = false; window.show(); window.focus(); await new Promise(resolve => setTimeout(resolve, 300))

      // Last, since it reloads the fixture: a press that navigates is reported as delivered, never as a top-layer retry.
      await js(`(() => { const c = document.getElementById('drift'); c.dataset.presses = '0'; c.addEventListener('pointerdown', () => { location.href = '/?navigated' }) })()`)
      const navigated = failed(await execute([{ action: 'click', selector: '#drift', canvasRegion: 'button' }]))
      assert.doesNotMatch(navigated.reason, /top layer/); assert.match(navigated.reason, /Press 1 of the click was delivered/)
      assert.equal(navigated.data.inspection.status, 'page-navigated', JSON.stringify(navigated))

      await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: true, runs: reports.length, scale, pageNotPainting: painting }))
      console.log(`Canvas region acceptance passed (${reports.length} runs, ${scale}, page-not-painting ${painting}).`)
      reader.dispose(); window.destroy(); server.close(); app.exit(0)
    } catch (error) { console.error(error); reader?.dispose(); window?.destroy(); server.close(); app.exit(1) }
  }
}
