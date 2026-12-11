import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const scale = process.argv.find(arg => arg.startsWith('--force-device-scale-factor=')) ?? '--force-device-scale-factor=1.25'
assert.match(scale, /^--force-device-scale-factor=(1|1.25|2)$/)
const artifacts = resolve('test-results/browser-viewer', scale.split('=')[1])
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
    const { app, BrowserWindow, nativeImage } = await import('electron')
    app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
    app.setPath('userData', join(artifacts, `profile-${Date.now()}`))
    const html = `<!doctype html><style>body{margin:0;font:12px sans-serif}button{font-size:12px}#canvas{position:absolute;left:20px;top:100px;width:300px;height:150px}#drop{position:absolute;left:380px;top:120px;width:70px;height:70px;background:#777}#privateInput{position:absolute;left:500px;top:150px;width:80px}#source{display:inline-block;background:#ccc}</style>
      <button id="good">Good</button><button id="bad">Transient stale</button><button id="late">Late commit</button><button id="linked">Linked</button><button id="embed">Embed</button><button id="leave">Leave</button><button id="fetch">Fetch</button><button id="load">Load cache</button><button id="close">Close cache</button>
      <button id="line">Line</button><button id="probe">Probe</button><button id="zoom">Zoom 2x</button><button id="reset">Reset</button>
      <div id="source" draggable="true">Series</div><div id="drop" data-dropped="no"></div>
      <canvas id="canvas" width="300" height="150"></canvas><input id="privateInput" value="SECRET_FIXTURE">
      <div id="measurement" data-measurement-value="0" data-measurement-unit="mm">Measurement</div>
      <div id="cache" data-cache-bytes="0" data-workers="0" data-gpu-estimate="0">Cache statistics</div><div id="state" data-ready="no" data-render="0">State</div>
      <script>
        const state=document.getElementById('state'), cache=document.getElementById('cache'), canvas=document.getElementById('canvas'), measurement=document.getElementById('measurement');
        const paint=()=>{const c=canvas.getContext('2d');for(let i=0;i<3;i++){c.fillStyle=['#111','#777','#eee'][i];c.fillRect(i*100,0,100,150)}};paint();
        let tool='line',start;
        const point=e=>{const r=canvas.getBoundingClientRect();return {x:(e.clientX-r.left)*300/r.width,y:(e.clientY-r.top)*150/r.height}};
        line.onclick=()=>tool='line';probe.onclick=()=>tool='probe';zoom.onclick=()=>{canvas.style.width='600px';canvas.style.height='300px'};
        reset.onclick=()=>{canvas.style.width='300px';canvas.style.height='150px'};
        canvas.onpointerdown=e=>{if(tool==='line')start=point(e)};
        canvas.onpointerup=e=>{if(tool==='line'&&start){const end=point(e);measurement.dataset.measurementValue=String(Math.hypot((end.x-start.x)*0.5,(end.y-start.y)*2));measurement.dataset.measurementUnit='mm';start=null}};
        canvas.onpointermove=e=>{if(tool==='probe'){measurement.dataset.measurementValue=String([-1000,0,1000][Math.max(0,Math.min(2,Math.floor(point(e).x/100)))]);measurement.dataset.measurementUnit='HU'}};
        document.getElementById('load').onclick=()=>{cache.dataset.cacheBytes='4096';cache.dataset.workers='2';cache.dataset.gpuEstimate='8192'};
        document.getElementById('close').onclick=()=>{cache.dataset.cacheBytes='0';cache.dataset.workers='0';cache.dataset.gpuEstimate='0'};
        const emit=(type,revision,frame,viewport='v1')=>console.debug('desktop-test-frame '+JSON.stringify({version:1,type,viewport,epoch:'fixture1',revision,frame,timeMs:performance.now()}));
        late.onclick=()=>{emit('request',10,7);setTimeout(()=>{state.dataset.render='7';emit('commit',10,7)},300)};
        embed.onclick=()=>{const frame=document.createElement('iframe');frame.style.cssText='position:absolute;left:600px;top:30px;width:30px;height:30px';frame.onload=()=>{state.dataset.embedded='yes'};frame.src='/blank';document.body.append(frame)};
        leave.onclick=()=>{emit('request',30,9);location.href='/slow';setTimeout(()=>emit('commit',30,9),150)};
        linked.onclick=()=>{emit('request',20,5);emit('request',20,5,'v2');setTimeout(()=>emit('commit',20,5),100);setTimeout(()=>emit('commit',20,5,'v2'),300)};
        good.onclick=()=>{for(let i=0;i<4;i++){emit('request',i,i);state.dataset.render=String(i);emit('commit',i,i)}console.debug('frames complete')};
        bad.onclick=()=>{emit('request',1,1);emit('request',2,2);state.dataset.render='2';emit('commit',2,2);state.dataset.render='1';emit('commit',1,1);emit('request',3,2);state.dataset.render='2';emit('commit',3,2);console.debug('frames complete')};
        document.getElementById('fetch').onclick=async()=>{state.dataset.ready='no';await fetch('/image').then(r=>r.text());await fetch('/image').then(r=>r.text());state.dataset.ready='yes'};
        source.ondragstart=e=>e.dataTransfer.setData('text/plain','fixture');drop.ondragover=e=>e.preventDefault();drop.ondrop=e=>{e.preventDefault();drop.dataset.dropped='yes'};
      </script>`
    const server = createServer((req, res) => {
      if (req.url === '/image') { res.setHeader('Cache-Control', 'public, max-age=3600'); res.end('fixture image payload'); return }
      res.setHeader('Cache-Control', 'no-store')
      if (req.url === '/blank') { res.end('embedded'); return }
      if (req.url === '/slow') { setTimeout(() => res.end(html), 800); return }
      res.end(html)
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
      const { sanitizedText } = await import('../dist/src/main/browser-privacy.js')
      const buffer = new ConsoleBuffer(), listeners = new Set()
      wc.on('console-message', details => {
        const entry = { level: details.level, message: sanitizedText(details.message), source: details.sourceId, line: details.lineNumber }
        for (const listener of listeners) listener(entry)
        // Deliberately do not retain console text: frame evidence must be independent of recording.
        buffer.drop(wc.id)
      })
      reader = new BrowserReader({ pages: () => [wc], active: () => wc.id, select: () => {}, owner: () => window, recording: () => false, visible: () => true,
        console: { mark: () => buffer.mark(), slice: (id, after, through, max) => buffer.slice(id, after, through, max), watch: (_id, listener) => { listeners.add(listener); return () => listeners.delete(listener) } } })
      reader.add(wc)
      const load = async () => { await wc.loadURL(origin); window.restore(); window.show(); window.focus(); await new Promise(resolve => setTimeout(resolve, 150)) }
      await load(); await reader.capturing(wc)
      const geometry = () => wc.executeJavaScript('({width:innerWidth,height:innerHeight,dpr:devicePixelRatio})')
      const original = await geometry()
      const execute = async (steps, extra = {}, signal = new AbortController().signal) => {
        const report = await reader.test({ description: 'PACS helper acceptance', expected: 'Instrumented fixture truth and capture geometry agree', steps, ...extra }, signal)
        reports.push(report); await writeFile(join(artifacts, `report-${reports.length}.json`), JSON.stringify(report, null, 2)); return report
      }
      const pass = report => assert.equal(report.status, 'passed', JSON.stringify(report.steps))
      const fail = (report, reason) => { assert.equal(report.status, 'failed'); assert.match(report.steps.find(step => step.status === 'failed').reason, reason) }
      const visible = { action: 'assert', selector: '#canvas', condition: 'visible' }
      const checkRelativeReplay = async () => {
        await wc.executeJavaScript(`(${function () {
          const source = document.querySelector('#source')
          const drop = document.querySelector('#drop')
          const pane = document.querySelector('#canvas')
          drop.style.left = '600px'
          const frame = document.createElement('div')
          frame.id = 'relative-pane'
          frame.style.cssText = 'position:absolute;left:20px;top:100px;width:300px;height:150px;pointer-events:none'
          pane.after(frame)
          const overlay = document.createElement('div')
          overlay.id = 'relative-overlay'
          overlay.style.cssText = 'position:absolute;left:30px;top:20px;width:230px;height:135px;pointer-events:auto'
          frame.append(overlay)
          const cover = document.createElement('div')
          cover.id = 'relative-cover'
          cover.style.cssText = overlay.style.cssText
          cover.hidden = true
          frame.append(cover)
          window.relativeEvidence = {}
          const record = (key, event, target) => {
            const box = target.getBoundingClientRect()
            window.relativeEvidence[key] = { trusted: event.isTrusted,
              x: (event.clientX - box.left) / box.width, y: (event.clientY - box.top) / box.height }
          }
          source.addEventListener('pointerdown', event => record('source', event, source))
          drop.addEventListener('drop', event => record('drop', event, drop))
          overlay.addEventListener('click', event => record('click', event, pane))
          overlay.addEventListener('dblclick', event => record('double', event, pane))
        }.toString()})()`)
        const sourceFraction = { x: 0.75, y: 0.25 }, dropFraction = { x: 0.2, y: 0.65 }, clickFraction = { x: 0.4, y: 0.4 }
        const center = { x: 0.5, y: 0.5 }
        const drag = { action: 'dragTo', selector: '#source', dropSelector: '#drop' }
        const dropped = { action: 'assert', selector: '#drop', condition: 'attribute', attribute: 'data-dropped', expected: 'yes' }
        const click = { action: 'click', selector: '#canvas', inputSelector: '#relative-overlay', relativePoint: clickFraction }
        const evidence = () => wc.executeJavaScript('window.relativeEvidence')
        const expectPoint = (actual, expected) => {
          assert.ok(actual?.trusted, JSON.stringify(actual))
          for (const axis of ['x', 'y']) assert.ok(Math.abs(actual[axis] - expected[axis]) < 0.04, JSON.stringify({ actual, expected, axis }))
        }
        for (const size of [1, 1.5]) {
          await wc.executeJavaScript(`window.relativeEvidence = {}; drop.dataset.dropped='no';
            source.style.width='${96 * size}px';source.style.height='${40 * size}px';
            drop.style.width='${100 * size}px';drop.style.height='${80 * size}px';
            canvas.style.width='${300 * size}px';canvas.style.height='${150 * size}px'`)
          const report = await execute([{ ...drag, relativePoint: sourceFraction, dropRelativePoint: dropFraction }, dropped, click, visible])
          pass(report)
          assert.match(report.steps[0].data.pointer.coordinateSystem, /Element box fractions/)
          assert.equal(report.steps[2].data.pointer.hit.id, 'relative-overlay')
          const observed = await evidence()
          expectPoint(observed.source, sourceFraction); expectPoint(observed.drop, dropFraction); expectPoint(observed.click, clickFraction)
        }
        for (const [sourcePoint, dropPoint] of [[sourceFraction, undefined], [undefined, dropFraction]]) {
          await wc.executeJavaScript('window.relativeEvidence = {}; drop.dataset.dropped="no"')
          pass(await execute([{ ...drag, relativePoint: sourcePoint, dropRelativePoint: dropPoint }, dropped]))
          const observed = await evidence()
          expectPoint(observed.source, sourcePoint ?? center); expectPoint(observed.drop, dropPoint ?? center)
        }
        pass(await execute([{ ...click, action: 'doubleClick' }, visible]))
        expectPoint((await evidence()).double, clickFraction)
        await wc.executeJavaScript('window.relativeEvidence = {}; document.querySelector("#relative-cover").hidden=false')
        const covered = await execute([{ ...click, selector: '#relative-pane' }, visible])
        fail(covered, /covered.*relative-cover/)
        assert.deepEqual(await evidence(), {}, 'the sibling covering the input surface receives no click')
        await wc.executeJavaScript(`document.querySelector('#relative-cover').hidden=true;
          document.querySelector('#relative-overlay').addEventListener('pointerdown', () => { canvas.style.width='480px' }, {once:true})`)
        const resizedDuringPress = await execute([click, visible])
        fail(resizedDuringPress, /geometry changed/)
        assert.equal(resizedDuringPress.steps[0].data.geometry.phase, 'after press')
        assert.deepEqual(await evidence(), {}, 'a resize during press does not complete the click')
        await wc.executeJavaScript(`(${function () {
          const pane = document.querySelector('#canvas')
          const overlay = document.querySelector('#relative-overlay')
          let moves = 0
          const resizeAroundCenter = () => {
            if (++moves !== 1) return
            pane.style.width = '500px'
            pane.style.left = '10px'
          }
          overlay.addEventListener('mousemove', resizeAroundCenter)
          overlay.addEventListener('pointerdown', () => {
            window.relativeEvidence.movesBeforePress = moves
            overlay.removeEventListener('mousemove', resizeAroundCenter)
          }, { once: true })
        }.toString()})()`)
        pass(await execute([{ ...click, relativePoint: { x: 0.5, y: 0.4 } }, visible]))
        assert.ok((await evidence()).movesBeforePress >= 2, 'the runner rechecks geometry even when resizing leaves the fractional point fixed')
        await wc.executeJavaScript('canvas.style.left="20px"')
        await wc.executeJavaScript('canvas.style.width="1300px";canvas.style.height="1200px"')
        pass(await execute([{ action: 'click', selector: '#canvas', inputSelector: '#relative-overlay', relativePoint: { x: 0.1, y: 0.1 } }, visible]))
        assert.deepEqual(await wc.executeJavaScript('({x:scrollX,y:scrollY})'), { x: 0, y: 0 }, 'an already reachable point does not scroll the oversized pane')
        await wc.executeJavaScript('canvas.style.top="900px";canvas.style.width="300px";canvas.style.height="150px"')
        pass(await execute([{ action: 'click', selector: '#canvas', relativePoint: center }, visible]))
        assert.ok(await wc.executeJavaScript('scrollY > 0'), 'nearest scrolling exposes an offscreen fractional point')
        await wc.executeJavaScript('canvas.style.top="100px";window.scrollTo(0,0)')
        await wc.executeJavaScript('canvas.style.left="800px";canvas.style.width="400px";canvas.style.height="150px"')
        fail(await execute([{ action: 'click', selector: '#canvas', relativePoint: { x: 1 - Number.EPSILON / 2, y: 0.5 } }, visible]), /Relative point is outside the target bounds/)
        await wc.executeJavaScript('canvas.style.width="0"')
        fail(await execute([{ action: 'click', selector: '#canvas', relativePoint: center }, visible]), /Relative point is outside the target bounds/)
        await load()
      }
      await checkRelativeReplay()
      const checkCompositedCanvas = async () => {
        await wc.executeJavaScript(`(${function () {
          const fixture = document.createElement('section')
          fixture.style.cssText = 'position:absolute;top:240px;left:180px;width:380px;height:220px'
          fixture.innerHTML = '<div id="presentation" data-ready="no" style="position:relative;width:300px;height:160px"></div>'
            + '<div id="canvas-overlay" style="position:absolute;inset:0 80px 60px 0;pointer-events:none"></div>'
            + '<button id="layout-mpr">MPR</button><button id="layout-restore">Restore</button>'
            + '<button id="restore-blank">Blank</button><button id="restore-wrong">Other series</button><button id="restore-small">Resize</button>'
          document.body.append(fixture)
          const presentation = fixture.querySelector('#presentation')
          const render = mode => {
            presentation.dataset.ready = 'no'
            presentation.dataset.layout = mode === 'mpr' ? 'mpr' : 'viewer'
            presentation.style.width = mode === 'resize' ? '306px' : '300px'
            presentation.style.height = mode === 'resize' ? '163px' : '160px'
            const canvas = document.createElement('canvas')
            canvas.id = 'presented-image'
            canvas.width = 300
            canvas.height = 160
            canvas.style.cssText = 'display:block;width:100%;height:100%'
            presentation.replaceChildren(canvas)
            const gl = canvas.getContext('webgl', { antialias: false, preserveDrawingBuffer: false })
            requestAnimationFrame(() => {
              gl.clearColor(0, 0, 0, 1)
              gl.clear(gl.COLOR_BUFFER_BIT)
              if (mode !== 'blank') {
                gl.enable(gl.SCISSOR_TEST)
                gl.scissor(mode === 'wrong' || mode === 'mpr' ? 150 : 0, 0, 150, 160)
                gl.clearColor(1, 0.4, 0.2, 1)
                gl.clear(gl.COLOR_BUFFER_BIT)
              }
              presentation.dataset.ready = 'yes'
            })
          }
          for (const [id, mode] of [['layout-mpr', 'mpr'], ['layout-restore', 'same'], ['restore-blank', 'blank'], ['restore-wrong', 'wrong'], ['restore-small', 'resize']]) {
            fixture.querySelector('#' + id).onclick = () => render(mode)
          }
          render('same')
        }.toString()})()`)
        const ready = { action: 'waitFor', condition: 'attribute', selector: '#presentation', attribute: 'data-ready', expected: 'yes' }
        const layout = expected => ({ action: 'assert', condition: 'attribute', selector: '#presentation', attribute: 'data-layout', expected })
        const click = selector => ({ action: 'click', selector })
        const capture = { action: 'captureCanvas', selector: '#presented-image' }
        const compare = { action: 'compareCanvas', selector: '#presented-image', baselineStep: 2 }
        const replay = await execute([ready, capture, click('#layout-mpr'), ready, layout('mpr'), click('#layout-restore'), ready, layout('viewer'), compare])
        pass(replay)
        assert.equal(replay.steps.at(-1).data.canvas.state, 'match')
        assert.deepEqual(replay.screenshots, [])
        assert.doesNotMatch(JSON.stringify(reader.testState.journal), /imageBase64|bitmap/)
        for (const [selector, uniform] of [['#restore-blank', true], ['#restore-wrong', false]]) {
          pass(await execute([click('#layout-restore'), ready, layout('viewer')]))
          const report = await execute([ready, capture, click(selector), ready, compare])
          fail(report, /differs from the captured reference/)
          assert.equal(report.steps.at(-1).data.canvas.state, 'mismatch')
          assert.equal(report.steps.at(-1).data.canvas.uniform, uniform, JSON.stringify(report.steps.at(-1)))
          assert.deepEqual(report.screenshots, [])
        }
        pass(await execute([click('#restore-blank'), ready, layout('viewer')]))
        await wc.executeJavaScript(`(() => {
          const canvas = document.querySelector('#presented-image')
          canvas.style.border = '4px solid red'; canvas.style.padding = '5px'; canvas.style.boxSizing = 'border-box'
        })()`)
        const blankWithBorder = await execute([capture, layout('viewer')])
        assert.deepEqual(blankWithBorder.steps[0].data.canvas, { state: 'unavailable', code: 'uniform-baseline' })
        await wc.executeJavaScript(`void Object.assign(document.querySelector('#presented-image').style, {
          width: '240px', objectFit: 'contain', backgroundImage: 'linear-gradient(red, blue)'
        })`)
        const letterboxed = await execute([capture, layout('viewer')])
        assert.deepEqual(letterboxed.steps[0].data.canvas, { state: 'unavailable', code: 'unsupported-canvas-fit' })
        pass(await execute([click('#layout-restore'), ready, layout('viewer')]))
        await wc.executeJavaScript(`void Object.assign(document.querySelector('#presentation').style, { width: '300.4px', height: '160.4px', overflow: 'hidden' })`)
        pass(await execute([capture, layout('viewer')]))
        await wc.executeJavaScript(`void Object.assign(document.querySelector('#presentation').style, { width: '300px', height: '160px', overflow: '' })`)
        const resized = [ready, capture, click('#restore-small'), ready]
        fail(await execute([...resized, compare]), /size-changed/)
        pass(await execute([click('#layout-restore'), ready, layout('viewer')]))
        pass(await execute([...resized, { ...compare, normalizeSize: true, imageTolerance: { channel: 40, maxDiffRatio: 0.02 } }]))
        await wc.executeJavaScript('document.querySelector("#canvas-overlay").setAttribute("data-private", "")')
        const masked = await execute([capture, layout('viewer')])
        assert.deepEqual(masked.steps[0].data.canvas, { state: 'unavailable', code: 'privacy-mask' })
        assert.deepEqual(masked.screenshots, [])
        await wc.executeJavaScript('document.querySelector("#canvas-overlay").removeAttribute("data-private")')
        await wc.executeJavaScript(`(() => {
          const presentation = document.querySelector('#presentation')
          const overlay = document.querySelector('#canvas-overlay')
          presentation.style.zIndex = '1'; overlay.style.zIndex = '0'; overlay.style.background = 'black'
        })()`)
        pass(await execute([capture, layout('viewer')]))
        await wc.executeJavaScript(`(() => {
          const pane = document.querySelector('#presentation')
          const wrapper = document.createElement('div')
          wrapper.style.position = 'relative'
          pane.before(wrapper); wrapper.append(pane)
        })()`)
        pass(await execute([capture, layout('viewer')]))
        await wc.executeJavaScript('document.querySelector("#canvas-overlay").style.zIndex="2"')
        const covered = await execute([capture, layout('viewer')])
        assert.deepEqual(covered.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript('document.querySelector("#canvas-overlay").setAttribute("aria-hidden", "true")')
        const accessibilityHiddenCover = await execute([capture, layout('viewer')])
        assert.deepEqual(accessibilityHiddenCover.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript('document.querySelector("#canvas-overlay").removeAttribute("aria-hidden")')
        await wc.executeJavaScript(`(() => {
          const overlay = document.querySelector('#canvas-overlay')
          const wrapper = document.createElement('div')
          wrapper.id = 'overlay-size-query'; wrapper.style.cssText = 'position:absolute;inset:0;container-type:inline-size'
          overlay.before(wrapper); wrapper.append(overlay)
        })()`)
        const sizeQueryCover = await execute([capture, layout('viewer')])
        assert.deepEqual(sizeQueryCover.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript(`(() => {
          const wrapper = document.querySelector('#overlay-size-query')
          const overlay = document.querySelector('#canvas-overlay')
          wrapper.replaceWith(overlay)
          overlay.style.background = 'transparent'
          const sheet = document.createElement('style')
          sheet.id = 'pseudo-cover-style'
          sheet.textContent = '#canvas-overlay::before { content:""; position:absolute; inset:0; background:linear-gradient(red, blue) }'
          document.head.append(sheet)
        })()`)
        const pseudoCover = await execute([capture, layout('viewer')])
        assert.deepEqual(pseudoCover.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        assert.equal(pseudoCover.steps[0].data.canvasCover.source, 'generated-box')
        assert.equal(pseudoCover.steps[0].data.canvasCover.pseudo, 'before')
        assert.ok(pseudoCover.steps[0].data.canvasCover.boxOverlapRatio > 0.9)
        await wc.executeJavaScript('document.querySelector("#canvas-overlay").setAttribute("data-private", "")')
        const privateGenerated = await execute([capture, layout('viewer')])
        assert.deepEqual(privateGenerated.steps[0].data.canvasCover, { source: 'generated-box', phase: 'before', protected: true })
        await wc.executeJavaScript('document.querySelector("#canvas-overlay").removeAttribute("data-private")')
        const sendCommand = wc.debugger.sendCommand
        wc.debugger.sendCommand = async function (method, ...args) {
          const result = await sendCommand.call(this, method, ...args)
          if (method === 'DOM.getBoxModel') {
            await wc.executeJavaScript('document.querySelector("#canvas-overlay").setAttribute("name", "credential-panel")')
          }
          return result
        }
        try {
          const protectedAfterBox = await execute([capture, layout('viewer')])
          assert.deepEqual(protectedAfterBox.steps[0].data.canvasCover, { source: 'generated-box', phase: 'before', protected: true })
        } finally { wc.debugger.sendCommand = sendCommand }
        await wc.executeJavaScript('document.querySelector("#canvas-overlay").removeAttribute("name")')
        wc.debugger.sendCommand = function (method, ...args) {
          return method === 'DOM.getBoxModel' ? Promise.resolve({}) : sendCommand.call(this, method, ...args)
        }
        try {
          const unresolved = await execute([{ ...capture, onUnavailable: 'continue' }, layout('viewer')])
          assert.equal(unresolved.steps[0].data.canvas.code, 'generated-bounds-unavailable')
          assert.deepEqual(unresolved.steps[0].data.canvasCover, { source: 'generated-box', phase: 'before' })
          assert.equal(unresolved.steps[1].status, 'skipped')
        } finally { wc.debugger.sendCommand = sendCommand }
        await wc.executeJavaScript(`(() => {
          const original = document.querySelector('#canvas-overlay')
          const second = original.cloneNode()
          second.id = 'second-generated-cover'
          original.after(second)
          document.querySelector('#pseudo-cover-style').textContent += '#second-generated-cover::before { content:""; position:absolute; inset:0; background:blue }'
        })()`)
        for (const rejected of [false, true]) {
          wc.debugger.sendCommand = async function (method, ...args) {
            const result = await sendCommand.call(this, method, ...args)
            if (method === 'DOM.describeNode' && result.node?.attributes?.includes('second-generated-cover')) {
              if (rejected) throw new Error('Synthetic generated box inspection failure')
              return { node: { ...result.node, pseudoElements: [] } }
            }
            return result
          }
          try {
            const mixed = await execute([{ ...capture, onUnavailable: 'continue' }, layout('viewer')])
            assert.equal(mixed.steps[0].data.canvas.code, 'generated-bounds-unavailable')
            assert.equal(mixed.steps[0].continued, undefined)
            assert.equal(mixed.steps[1].status, 'skipped')
          } finally { wc.debugger.sendCommand = sendCommand }
        }
        await wc.executeJavaScript('document.querySelector("#second-generated-cover").remove()')
        await wc.executeJavaScript(`document.querySelector('#pseudo-cover-style').textContent += '#canvas-overlay::before{background:transparent;'
          + 'box-shadow:inset 180px 0 red,inset -180px 0 blue}'`)
        const insetShadowCover = await execute([capture, layout('viewer')])
        assert.deepEqual(insetShadowCover.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript(`(() => {
          const overlay = document.querySelector('#canvas-overlay')
          overlay.style.width = '0'; overlay.style.height = '0'
          document.querySelector('#pseudo-cover-style').textContent = '#canvas-overlay::before{content:"";position:absolute;left:0;top:0;'
            + 'width:380px;height:220px;background:linear-gradient(red,blue)}'
        })()`)
        const emptyHostCover = await execute([capture, layout('viewer')])
        assert.deepEqual(emptyHostCover.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript(`document.querySelector('#pseudo-cover-style').textContent += '#canvas-overlay::before{position:relative;display:block}'`)
        const relativeGeneratedCover = await execute([capture, layout('viewer')])
        assert.deepEqual(relativeGeneratedCover.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript('document.querySelector("#canvas-overlay").style.contentVisibility="hidden"')
        pass(await execute([capture, layout('viewer')]))
        await wc.executeJavaScript('document.querySelector("#canvas-overlay").style.contentVisibility="visible"')
        await wc.executeJavaScript('document.querySelector("#pseudo-cover-style").textContent += "#canvas-overlay::before{left:600px}"')
        pass(await execute([capture, layout('viewer')]))
        await wc.executeJavaScript(`(() => {
          const overlay = document.querySelector('#canvas-overlay')
          overlay.style.cssText = 'position:absolute;left:0;top:-60px;width:30px;height:30px;z-index:2;pointer-events:none;overflow:hidden'
          document.querySelector('#pseudo-cover-style').textContent = '#canvas-overlay::before{content:"";position:absolute;left:0;top:60px;'
            + 'width:380px;height:220px;background:linear-gradient(red,blue)}'
        })()`)
        pass(await execute([capture, layout('viewer')]))
        await wc.executeJavaScript('document.querySelector("#canvas-overlay").style.overflow="visible"')
        const unclippedCover = await execute([capture, layout('viewer')])
        assert.deepEqual(unclippedCover.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript(`(() => {
          const overlay = document.querySelector('#canvas-overlay')
          const clip = document.createElement('aside')
          clip.id = 'static-clip'; clip.style.cssText = 'overflow:hidden;width:28px;height:28px;margin-left:-100px'
          overlay.before(clip); clip.append(overlay)
          overlay.style.cssText = 'position:absolute;inset:0;z-index:2;pointer-events:none'
          document.querySelector('#pseudo-cover-style').textContent = '#canvas-overlay::before{content:"";display:block;height:100%;background:blue}'
        })()`)
        const escapingCover = await execute([capture, layout('viewer')])
        assert.deepEqual(escapingCover.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript(`(() => {
          const box = document.querySelector('#presented-image').getBoundingClientRect()
          const overlay = document.querySelector('#canvas-overlay')
          overlay.style.cssText = 'position:fixed;z-index:2;pointer-events:none;'
            + 'left:' + box.left + 'px;top:' + box.top + 'px;width:' + box.width + 'px;height:' + box.height + 'px'
        })()`)
        const fixedEscapingCover = await execute([capture, layout('viewer')])
        assert.deepEqual(fixedEscapingCover.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript('document.querySelector("#static-clip").replaceWith(document.querySelector("#canvas-overlay"))')
        await wc.executeJavaScript(`(() => {
          const table = document.createElement('table')
          table.id = 'overlay-table'; table.style.cssText = 'position:absolute;top:0;left:0;width:30px;height:30px;z-index:4'
          table.innerHTML = '<tbody><tr id="overlay-row" style="position:relative;overflow:hidden;pointer-events:none"><td></td></tr></tbody>'
          document.body.append(table)
          const box = document.querySelector('#presented-image').getBoundingClientRect(), row = table.querySelector('tr').getBoundingClientRect()
          document.querySelector('#pseudo-cover-style').textContent = '#overlay-row::before{content:"";position:absolute;background:blue;'
            + 'left:' + (box.x - row.x) + 'px;top:' + (box.y - row.y) + 'px;width:' + box.width + 'px;height:' + box.height + 'px}'
        })()`)
        const tableRowCover = await execute([capture, layout('viewer')])
        assert.deepEqual(tableRowCover.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript(`(() => {
          document.querySelector('#overlay-table').remove()
          const clip = document.createElement('div'), popover = document.createElement('div')
          clip.id = 'popover-clip'; clip.style.cssText = 'position:absolute;top:0;left:0;width:30px;height:30px;overflow:hidden'
          popover.id = 'viewer-test-popover'; popover.popover = 'manual'
          const box = document.querySelector('#presented-image').getBoundingClientRect()
          popover.style.cssText = 'position:relative;inset:0;margin:0;padding:0;border:0;background:transparent;pointer-events:none;'
            + 'width:' + box.width + 'px;height:' + box.height + 'px'
          document.body.append(clip); clip.append(popover); popover.showPopover()
          const placed = popover.getBoundingClientRect()
          popover.style.left = (box.left - placed.left) + 'px'; popover.style.top = (box.top - placed.top) + 'px'
          document.querySelector('#pseudo-cover-style').textContent = '#viewer-test-popover::before{content:"";position:absolute;inset:0;background:blue}'
        })()`)
        const topLayerCover = await execute([capture, layout('viewer')])
        assert.deepEqual(topLayerCover.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript(`document.querySelector('#pseudo-cover-style').textContent = '#viewer-test-popover::backdrop{background:blue;pointer-events:none}'`)
        const backdropCover = await execute([capture, layout('viewer')])
        assert.deepEqual(backdropCover.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript('document.querySelector("#viewer-test-popover").style.opacity="0"')
        const transparentHost = await execute([capture, layout('viewer')])
        assert.deepEqual(transparentHost.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript(`(() => {
          const popover = document.querySelector('#viewer-test-popover')
          popover.style.opacity = '1'; popover.style.overflow = 'hidden'
          const target = document.createElement('canvas')
          target.id = 'top-layer-image'; target.width = 300; target.height = 160
          target.style.cssText = 'display:block;width:100%;height:100%;pointer-events:auto'
          popover.append(target)
          const context = target.getContext('2d')
          context.fillRect(0, 0, 150, 160); context.fillStyle = 'red'; context.fillRect(150, 0, 150, 160)
        })()`)
        const topLayerCapture = { ...capture, selector: '#top-layer-image' }
        pass(await execute([topLayerCapture, layout('viewer')]))
        await wc.executeJavaScript('document.querySelector("#top-layer-image").style.width="calc(100% + 20px)"')
        const clippedInTopLayer = await execute([topLayerCapture, layout('viewer')])
        assert.deepEqual(clippedInTopLayer.steps[0].data.canvas, { state: 'unavailable', code: 'clipped-canvas' })
        // geometryOnly recheck (triggered by a higher-rank non-overlapping popover pseudo-element) must keep top-layer membership.
        await wc.executeJavaScript(`(() => {
          document.querySelector('#top-layer-image').style.width = '100%'
          const badge = document.createElement('div')
          badge.id = 'top-layer-nonoverlap-badge'
          badge.popover = 'manual'
          badge.style.cssText = 'position:fixed;inset:auto;top:4px;left:4px;width:12px;height:12px;margin:0;padding:0;border:0;background:transparent;overflow:visible;pointer-events:none'
          document.body.append(badge)
          document.querySelector('#pseudo-cover-style').textContent +=
            '#top-layer-nonoverlap-badge::backdrop{background:transparent}'
            + '#top-layer-nonoverlap-badge::before{content:"";position:absolute;inset:0;background:green}'
          badge.showPopover()
        })()`)
        {
          let boxModelCalls = 0, topLayerCalls = 0
          wc.debugger.sendCommand = function (method, ...args) {
            if (method === 'DOM.getBoxModel') boxModelCalls++
            if (method === 'DOM.getTopLayerElements') topLayerCalls++
            return sendCommand.call(this, method, ...args)
          }
          try {
            pass(await execute([topLayerCapture, layout('viewer')]))
          } finally { wc.debugger.sendCommand = sendCommand }
          assert.ok(boxModelCalls >= 2, `generated-box measurement ran on both before and after phases (got ${boxModelCalls})`)
          assert.ok(topLayerCalls >= 8, `geometryOnly rechecks also ran with top-layer lookup (got ${topLayerCalls})`)
        }
        await wc.executeJavaScript('document.querySelector("#top-layer-nonoverlap-badge").remove()')
        // Two open popovers in both opening orders + pointer-transparent viewer above pointer-active lower popover.
        await wc.executeJavaScript(`(() => {
          const viewer = document.querySelector('#viewer-test-popover')
          const box = viewer.getBoundingClientRect()
          const backdropPopover = document.createElement('div')
          backdropPopover.id = 'lower-backdrop-popover'
          backdropPopover.popover = 'manual'
          backdropPopover.style.cssText = 'position:fixed;margin:0;padding:0;border:0;background:transparent;pointer-events:none;'
            + 'left:' + box.left + 'px;top:' + box.top + 'px;width:' + box.width + 'px;height:' + box.height + 'px'
          document.body.append(backdropPopover)
          document.querySelector('#pseudo-cover-style').textContent =
            '#lower-backdrop-popover::backdrop{background:rgba(0,0,255,0.9);pointer-events:none}'
          viewer.hidePopover()
          backdropPopover.showPopover()
          viewer.showPopover()
        })()`)
        await wc.executeJavaScript(`(() => {
          const btn = document.createElement('button')
          btn.id = 'repaint-top-layer'; btn.textContent = 'Repaint top-layer'
          btn.style.cssText = 'position:fixed;left:4px;top:30px;z-index:2'
          let toggle = 0
          btn.onclick = () => {
            const c = document.querySelector('#top-layer-image'), ctx = c.getContext('2d')
            ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 150, 160)
            ctx.fillStyle = ++toggle % 2 ? '#00ff88' : '#3399ff'; ctx.fillRect(150, 0, 150, 160)
          }
          document.body.append(btn)
        })()`)
        const compareTopLayer = { action: 'compareCanvas', selector: '#top-layer-image', baselineStep: 1 }
        pass(await execute([topLayerCapture, compareTopLayer]))
        const orderOneMismatch = await execute([topLayerCapture, click('#repaint-top-layer'), compareTopLayer])
        fail(orderOneMismatch, /differs from the captured reference/)
        assert.equal(orderOneMismatch.steps.at(-1).data.canvas.state, 'mismatch', 'lower backdrop does not obscure real canvas pixels')
        // Pointer-transparent viewer above a painted pointer-active lower popover must still capture cleanly.
        await wc.executeJavaScript(`(() => {
          const lower = document.querySelector('#lower-backdrop-popover')
          const viewer = document.querySelector('#viewer-test-popover')
          const canvas = document.querySelector('#top-layer-image')
          lower.style.background = '#0088cc'
          lower.style.pointerEvents = 'auto'
          viewer.style.pointerEvents = 'none'
          canvas.style.pointerEvents = 'none'
        })()`)
        pass(await execute([topLayerCapture, layout('viewer')]))
        // Reopening the backdrop popover above the viewer must reject capture.
        await wc.executeJavaScript(`(() => {
          const lower = document.querySelector('#lower-backdrop-popover')
          const viewer = document.querySelector('#viewer-test-popover')
          const canvas = document.querySelector('#top-layer-image')
          lower.style.background = 'transparent'
          lower.style.pointerEvents = 'none'
          viewer.style.pointerEvents = 'none'
          canvas.style.pointerEvents = 'auto'
          lower.hidePopover()
          lower.showPopover()
        })()`)
        const backdropAboveViewer = await execute([topLayerCapture, layout('viewer')])
        assert.deepEqual(backdropAboveViewer.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript('document.querySelector("#lower-backdrop-popover").remove()')
        // Exiting popover with discrete display/overlay transition: still in top layer after :popover-open becomes false.
        await wc.executeJavaScript(`(() => {
          const viewer = document.querySelector('#viewer-test-popover')
          const box = viewer.getBoundingClientRect()
          const exiting = document.createElement('div')
          exiting.id = 'exiting-cover-popover'
          exiting.popover = 'manual'
          exiting.style.cssText = 'position:fixed;margin:0;padding:0;border:0;background:transparent;pointer-events:none;'
            + 'left:' + box.left + 'px;top:' + box.top + 'px;width:' + box.width + 'px;height:' + box.height + 'px'
          document.body.append(exiting)
          document.querySelector('#pseudo-cover-style').textContent =
            '#exiting-cover-popover{transition:display 10s allow-discrete,overlay 10s allow-discrete}'
            + '#exiting-cover-popover::before{content:"";position:absolute;inset:0;pointer-events:none;background:linear-gradient(90deg,#119911 50%,#1133cc 50%)}'
          exiting.showPopover()
          exiting.getBoundingClientRect()
          exiting.hidePopover()
        })()`)
        const exitingState = await wc.executeJavaScript(`(() => {
          const el = document.querySelector('#exiting-cover-popover')
          const style = getComputedStyle(el)
          return { popoverOpen: el.matches(':popover-open'), display: style.display, overlay: style.overlay }
        })()`)
        assert.equal(exitingState.popoverOpen, false, 'exiting popover no longer matches :popover-open')
        assert.notEqual(exitingState.display, 'none', 'exiting popover is still painting during discrete transition')
        assert.equal(exitingState.overlay, 'auto', 'exiting popover remains in the top layer during transition')
        const coveredWhileExiting = await execute([topLayerCapture, layout('viewer')])
        assert.deepEqual(coveredWhileExiting.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript(`(() => {
          const el = document.querySelector('#exiting-cover-popover')
          for (const anim of el.getAnimations()) anim.finish()
          el.style.transition = 'none'
          el.getBoundingClientRect()
        })()`)
        assert.equal(await wc.executeJavaScript('getComputedStyle(document.querySelector("#exiting-cover-popover")).display'), 'none')
        pass(await execute([topLayerCapture, compareTopLayer]))
        const afterExitMismatch = await execute([topLayerCapture, click('#repaint-top-layer'), compareTopLayer])
        fail(afterExitMismatch, /differs from the captured reference/)
        assert.equal(afterExitMismatch.steps.at(-1).data.canvas.state, 'mismatch', 'repaint after exit transition is detected')
        await wc.executeJavaScript('document.querySelector("#exiting-cover-popover").remove()')
        // Reverse-nested higher top-layer DOM ancestor (both pointer-events:auto and pointer-events:none).
        await wc.executeJavaScript(`(() => {
          const box = document.querySelector('#viewer-test-popover').getBoundingClientRect()
          const outer = document.createElement('div')
          outer.id = 'outer-ancestor-popover'; outer.popover = 'manual'
          outer.style.cssText = 'position:fixed;margin:0;padding:0;border:0;background:#224466;pointer-events:auto;'
            + 'left:' + box.left + 'px;top:' + box.top + 'px;width:' + box.width + 'px;height:' + box.height + 'px'
          const inner = document.createElement('div')
          inner.id = 'inner-canvas-popover'; inner.popover = 'manual'
          inner.style.cssText = 'position:fixed;margin:0;padding:0;border:0;background:transparent;pointer-events:auto;'
            + 'left:' + box.left + 'px;top:' + box.top + 'px;width:' + box.width + 'px;height:' + box.height + 'px'
          const canvas = document.createElement('canvas')
          canvas.id = 'nested-top-canvas'; canvas.width = 300; canvas.height = 160
          canvas.style.cssText = 'display:block;width:100%;height:100%'
          const ctx = canvas.getContext('2d')
          ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 150, 160); ctx.fillStyle = '#f80'; ctx.fillRect(150, 0, 150, 160)
          inner.append(canvas); outer.append(inner); document.body.append(outer)
          document.querySelector('#pseudo-cover-style').textContent = '#outer-ancestor-popover::backdrop{background:transparent}'
          inner.showPopover()
          outer.showPopover()
        })()`)
        const nestedCapture = { ...capture, selector: '#nested-top-canvas' }
        const reverseAuto = await execute([nestedCapture, layout('viewer')])
        assert.deepEqual(reverseAuto.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript('document.querySelector("#outer-ancestor-popover").style.pointerEvents = "none"')
        const reverseNone = await execute([nestedCapture, layout('viewer')])
        assert.deepEqual(reverseNone.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript('document.querySelector("#outer-ancestor-popover").remove()')
        // Closed shadow root containing an opaque pointer-events:auto top-layer popover cover (transparent backdrop).
        await wc.executeJavaScript(`(() => {
          const box = document.querySelector('#viewer-test-popover').getBoundingClientRect()
          const host = document.createElement('div')
          host.id = 'closed-shadow-cover-host'
          host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;background:transparent'
          const shadow = host.attachShadow({ mode: 'closed' })
          shadow.innerHTML = '<style>div::backdrop{background:transparent}</style>'
            + '<div popover="manual" style="position:fixed;margin:0;padding:0;border:0;background:#442266;pointer-events:auto;'
            + 'left:' + box.left + 'px;top:' + box.top + 'px;width:' + box.width + 'px;height:' + box.height + 'px"></div>'
          document.body.append(host)
          shadow.querySelector('div').showPopover()
        })()`)
        const closedShadowCover = await execute([topLayerCapture, layout('viewer')])
        assert.deepEqual(closedShadowCover.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript('document.querySelector("#closed-shadow-cover-host").remove()')
        // Light-DOM canvas slotted through an open or closed shadow root with an opaque pointer-active top-layer popover in that root.
        await wc.executeJavaScript('document.querySelector("#viewer-test-popover").hidePopover()')
        for (const mode of ['open', 'closed']) {
          await wc.executeJavaScript(`(() => {
            const host = document.createElement('div')
            host.id = 'slotted-shadow-host'
            host.style.cssText = 'position:fixed;left:180px;top:240px;width:300px;height:160px;z-index:10;background:transparent'
            const slotted = document.createElement('canvas')
            slotted.id = 'slotted-top-canvas'; slotted.width = 300; slotted.height = 160
            slotted.style.cssText = 'display:block;width:100%;height:100%'
            const ctx = slotted.getContext('2d')
            ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 150, 160); ctx.fillStyle = '#e44'; ctx.fillRect(150, 0, 150, 160)
            host.append(slotted)
            const shadow = host.attachShadow({ mode: ${JSON.stringify(mode)} })
            shadow.innerHTML = '<style>'
              + '.slot-wrap{position:relative;width:300px;height:160px}'
              + '.behind-slot{position:absolute;inset:0;background:#113355;z-index:0}'
              + '.slot-front{position:relative;z-index:1;width:300px;height:160px}'
              + '.shadow-cover::backdrop{background:transparent}'
              + '</style>'
              + '<div class="slot-wrap"><div class="behind-slot"></div><div class="slot-front"><slot></slot></div>'
              + '<div class="shadow-cover" popover="manual" style="position:fixed;margin:0;padding:0;border:0;left:180px;top:240px;width:300px;height:160px;pointer-events:auto;background:linear-gradient(90deg,#090 50%,#009 50%)"></div></div>'
            document.body.append(host)
            const cover = shadow.querySelector('.shadow-cover')
            cover.showPopover()
            window.__hideSlottedCover = () => { cover.hidePopover(); cover.getBoundingClientRect() }
          })()`)
          const slottedCapture = { ...capture, selector: '#slotted-top-canvas' }
          const slottedCovered = await execute([slottedCapture, layout('viewer')])
          assert.deepEqual(slottedCovered.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' }, `${mode} shadow root cover blocks capture`)
          // Once the cover popover hides, the opaque shadow sibling painted behind <slot> must not falsely block capture.
          await wc.executeJavaScript('window.__hideSlottedCover()')
          pass(await execute([slottedCapture, layout('viewer')]))
          await wc.executeJavaScript('delete window.__hideSlottedCover; document.querySelector("#slotted-shadow-host").remove()')
        }
        // Light-DOM canvas slotted into a lower popover beneath a higher pointer-active popover in the same closed shadow root.
        await wc.executeJavaScript(`(() => {
          const host = document.createElement('div')
          host.id = 'slotted-popovers-host'
          host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;background:transparent'
          const slotted = document.createElement('canvas')
          slotted.id = 'slotted-popovers-canvas'; slotted.width = 300; slotted.height = 160
          slotted.style.cssText = 'display:block;width:100%;height:100%'
          const ctx = slotted.getContext('2d')
          ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 150, 160); ctx.fillStyle = '#2a8'; ctx.fillRect(150, 0, 150, 160)
          host.append(slotted)
          const shadow = host.attachShadow({ mode: 'closed' })
          shadow.innerHTML = '<style>div::backdrop{background:transparent}</style>'
            + '<div class="lower" popover="manual" style="position:fixed;margin:0;padding:0;border:0;left:180px;top:240px;width:300px;height:160px;background:transparent"><slot></slot></div>'
            + '<div class="upper" popover="manual" style="position:fixed;margin:0;padding:0;border:0;left:180px;top:240px;width:300px;height:160px;pointer-events:auto;background:linear-gradient(90deg,#808 50%,#880 50%)"></div>'
          document.body.append(host)
          shadow.querySelector('.lower').showPopover()
          shadow.querySelector('.upper').showPopover()
        })()`)
        const slottedPopoversCovered = await execute([{ ...capture, selector: '#slotted-popovers-canvas' }, layout('viewer')])
        assert.deepEqual(slottedPopoversCovered.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript('document.querySelector("#slotted-popovers-host").remove()')
        // Unpainted open-shadow overlay component overlapping a separate canvas must not recurse or block capture.
        await wc.executeJavaScript(`(() => {
          const box = document.querySelector('#presented-image').getBoundingClientRect()
          const overlay = document.createElement('div')
          overlay.id = 'transparent-open-shadow-overlay'
          overlay.style.cssText = 'position:fixed;z-index:10;background:transparent;'
            + 'left:' + box.left + 'px;top:' + box.top + 'px;width:' + box.width + 'px;height:' + box.height + 'px'
          overlay.attachShadow({ mode: 'open' }).innerHTML = '<div style="width:100%;height:100%;background:transparent"></div>'
          document.body.append(overlay)
        })()`)
        pass(await execute([capture, layout('viewer')]))
        await wc.executeJavaScript('document.querySelector("#transparent-open-shadow-overlay").remove(); document.querySelector("#viewer-test-popover").showPopover()')
        // Unrelated same-origin iframe top-layer activity must not spuriously trigger canvas-moved.
        await wc.executeJavaScript(`(() => {
          const iframe = document.createElement('iframe')
          iframe.id = 'unrelated-top-layer-frame'
          iframe.style.cssText = 'position:fixed;right:4px;bottom:4px;width:40px;height:40px;border:0'
          iframe.srcdoc = '<!doctype html><div id="frame-pop" popover="manual">frame</div>'
          document.body.append(iframe)
          return new Promise(resolve => iframe.addEventListener('load', resolve, { once: true }))
        })()`)
        {
          let topLayerCalls = 0
          wc.debugger.sendCommand = async function (method, ...args) {
            if (method === 'DOM.getTopLayerElements' && ++topLayerCalls === 2) {
              await wc.executeJavaScript('document.querySelector("#unrelated-top-layer-frame").contentDocument.querySelector("#frame-pop").showPopover()')
            }
            return sendCommand.call(this, method, ...args)
          }
          try {
            pass(await execute([topLayerCapture, layout('viewer')]))
          } finally { wc.debugger.sendCommand = sendCommand }
        }
        await wc.executeJavaScript('document.querySelector("#unrelated-top-layer-frame").remove()')
        // Same-document top-layer change mid-probe fails closed with canvas-moved (non-continuable).
        await wc.executeJavaScript(`(() => {
          const extra = document.createElement('div')
          extra.id = 'mid-probe-popover'; extra.popover = 'manual'
          extra.style.cssText = 'position:fixed;right:2px;bottom:2px;width:10px;height:10px'
          document.body.append(extra)
        })()`)
        {
          let topLayerCalls = 0
          wc.debugger.sendCommand = async function (method, ...args) {
            if (method === 'DOM.getTopLayerElements' && ++topLayerCalls === 2) {
              await wc.executeJavaScript('document.querySelector("#mid-probe-popover").showPopover()')
            }
            return sendCommand.call(this, method, ...args)
          }
          try {
            const movedTopLayer = await execute([{ ...topLayerCapture, onUnavailable: 'continue' }, layout('viewer')])
            assert.equal(movedTopLayer.steps[0].data.canvas.code, 'canvas-moved')
            assert.equal(movedTopLayer.steps[0].continued, undefined)
            assert.equal(movedTopLayer.steps[1].status, 'skipped')
          } finally { wc.debugger.sendCommand = sendCommand }
        }
        await wc.executeJavaScript('document.querySelector("#mid-probe-popover").remove()')
        // CDP DOM.getTopLayerElements failure fails closed with top-layer-unavailable (non-continuable).
        {
          wc.debugger.sendCommand = function (method, ...args) {
            return method === 'DOM.getTopLayerElements' ? Promise.reject(new Error('Synthetic top-layer failure')) : sendCommand.call(this, method, ...args)
          }
          try {
            const failedTopLayer = await execute([{ ...topLayerCapture, onUnavailable: 'continue' }, layout('viewer')])
            assert.equal(failedTopLayer.steps[0].data.canvas.code, 'top-layer-unavailable')
            assert.equal(failedTopLayer.steps[0].continued, undefined)
            assert.equal(failedTopLayer.steps[1].status, 'skipped')
          } finally { wc.debugger.sendCommand = sendCommand }
        }
        await wc.executeJavaScript('document.querySelector("#repaint-top-layer").remove()')
        await wc.executeJavaScript('document.querySelector("#popover-clip").remove()')
        await wc.executeJavaScript('document.querySelector("#pseudo-cover-style").remove()')
        await wc.executeJavaScript('document.querySelector("#canvas-overlay").removeAttribute("style")')
        await wc.executeJavaScript(`(() => {
          const badges = document.createElement('section')
          badges.id = 'canvas-test-badges'; badges.style.cssText = 'position:absolute;top:70px;left:8px;z-index:2;width:110px'
          badges.innerHTML = '<style>#canvas-test-badges i{position:relative;display:inline-block;width:10px;height:10px}'
            + '#canvas-test-badges i::before{content:"";position:absolute;inset:0;background:blue}</style>' + '<i></i>'.repeat(65)
          document.body.append(badges)
        })()`)
        pass(await execute([capture, layout('viewer')]))
        await wc.executeJavaScript('document.querySelector("#canvas-test-badges").remove()')
        await wc.executeJavaScript(`(() => {
          const sheet = document.createElement('style')
          sheet.id = 'ancestor-pseudo-style'
          sheet.textContent = 'body::before{content:"";position:fixed;inset:0;z-index:-1;background:linear-gradient(red,blue)}'
            + '#presentation::before{content:"";display:block;height:8px;background:red}'
          document.head.append(sheet)
        })()`)
        pass(await execute([capture, layout('viewer')]))
        await wc.executeJavaScript(`document.querySelector('#ancestor-pseudo-style').textContent = '#presented-image{position:absolute;inset:0}'
          + '#presentation::after{content:"";display:block;width:100%;height:100%;isolation:isolate;background:linear-gradient(red,blue)}'`)
        const isolatedGeneratedCover = await execute([capture, layout('viewer')])
        assert.deepEqual(isolatedGeneratedCover.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript('document.querySelector("#ancestor-pseudo-style").remove()')
        const capturePage = wc.capturePage
        wc.capturePage = async (...args) => {
          const image = await capturePage.apply(wc, args)
          await wc.executeJavaScript('(() => { const target = document.querySelector("#presented-image"); target.replaceWith(target.cloneNode()) })()')
          return image
        }
        try {
          const replaced = await execute([capture, layout('viewer')])
          assert.deepEqual(replaced.steps[0].data.canvas, { state: 'unavailable', code: 'canvas-replaced' })
        } finally { wc.capturePage = capturePage }
        await wc.executeJavaScript(`(() => {
          const host = document.querySelector('#presentation')
          host.replaceChildren()
          host.attachShadow({ mode: 'open' }).innerHTML = '<canvas id="shadow-canvas" width="300" height="160"></canvas><div id="shadow-cover" hidden></div>'
          const context = host.shadowRoot.querySelector('canvas').getContext('2d')
          context.fillRect(0, 0, 150, 160); context.fillStyle = 'red'; context.fillRect(150, 0, 150, 160)
        })()`)
        const shadowCapture = { ...capture, selector: '#shadow-canvas' }
        pass(await execute([shadowCapture, layout('viewer')]))
        await wc.executeJavaScript(`(() => {
          const cover = document.querySelector('#presentation').shadowRoot.querySelector('#shadow-cover')
          cover.hidden = false; cover.style.cssText = 'position:absolute;inset:0;background:#000'
        })()`)
        const insideShadow = await execute([shadowCapture, layout('viewer')])
        assert.deepEqual(insideShadow.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        assert.equal(insideShadow.steps[0].data.canvasCover.source, 'hit-stack')
        assert.equal(insideShadow.steps[0].data.canvasCover.tag, 'div')
        await wc.executeJavaScript(`(() => {
          document.querySelector('#presentation').shadowRoot.querySelector('#shadow-cover').hidden = true
          const overlay = document.querySelector('#canvas-overlay')
          overlay.style.cssText = 'position:absolute;inset:0;z-index:3;pointer-events:none'
          overlay.innerHTML = '<div style="height:100%;background:#000"></div>'
        })()`)
        const outsideShadow = await execute([shadowCapture, layout('viewer')])
        assert.deepEqual(outsideShadow.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript(`(() => {
          const overlay = document.querySelector('#canvas-overlay')
          overlay.replaceChildren()
          overlay.style.pointerEvents = 'auto'
          overlay.attachShadow({ mode: 'open' }).innerHTML = '<div style="height:100%;background:linear-gradient(red, blue)"></div>'
        })()`)
        const siblingShadow = await execute([shadowCapture, layout('viewer')])
        assert.deepEqual(siblingShadow.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await wc.executeJavaScript('document.querySelector("#canvas-overlay").style.pointerEvents="none"')
        const passiveSiblingShadow = await execute([shadowCapture, layout('viewer')])
        assert.deepEqual(passiveSiblingShadow.steps[0].data.canvas, { state: 'unavailable', code: 'covered-canvas' })
        await load()
      }
      await checkCompositedCanvas()
      const checkAssertImage = async () => {
        await wc.executeJavaScript(`(${function () {
          const dpr = window.devicePixelRatio || 1
          const section = document.createElement('section')
          section.id = 'image-measure-fixture'
          section.style.cssText = 'position:absolute;left:40px;top:300px;width:240px;height:160px'
          section.innerHTML = '<canvas id="crosshair-canvas" style="display:block;width:240px;height:160px"></canvas>'
            + '<div id="private-strip" data-private style="position:absolute;left:150px;top:68px;width:80px;height:24px;background:#00e000">Secret</div>'
          document.body.append(section)
          const canvas = section.querySelector('#crosshair-canvas')
          canvas.width = Math.round(240 * dpr); canvas.height = Math.round(160 * dpr)
          const c = canvas.getContext('2d')
          c.fillStyle = '#141414'; c.fillRect(0, 0, canvas.width, canvas.height)
          // 2-CSS-px horizontal cyan/green lines and 1-CSS-px vertical red line for host-scale checks
          // (host windows can have half-pixel vertical dimensions at 1.25x, which resamples 1-device-px rows).
          c.fillStyle = '#00d0d0'; c.fillRect(0, Math.round(40 * dpr), canvas.width, Math.max(2, Math.round(2 * dpr)))
          c.fillStyle = '#00e000'; c.fillRect(0, Math.round(79 * dpr), canvas.width, Math.max(2, Math.round(2 * dpr)))
          c.fillStyle = '#e00000'; c.fillRect(Math.round(120 * dpr), 0, Math.max(1, Math.round(1 * dpr)), canvas.height)
          c.fillStyle = '#0050f0'; c.fillRect(Math.round(50 * dpr), Math.round(110 * dpr), Math.round(20 * dpr), Math.round(20 * dpr))
          c.save()
          c.scale(dpr, dpr)
          c.strokeStyle = '#f4c038'
          c.lineWidth = 2.5
          for (const y of [13, 105]) {
            c.beginPath(); c.moveTo(10, y); c.lineTo(112, y + 51); c.stroke()
          }
          c.restore()
          const off = document.createElement('div')
          off.id = 'partial-offscreen'
          off.style.cssText = 'position:absolute;left:950px;top:10px;width:100px;height:80px;background:#20c020'
          document.body.append(off)
          const rep = document.createElement('canvas')
          rep.id = 'replaceable-box'; rep.width = 80; rep.height = 60
          rep.style.cssText = 'position:absolute;left:320px;top:300px;width:80px;height:60px'
          const rc = rep.getContext('2d'); rc.fillStyle = '#f08000'; rc.fillRect(0, 0, 80, 60)
          document.body.append(rep)
        }.toString()})()`)
        const targetReport = await execute([{
          action: 'assertImage', selector: '#crosshair-canvas',
          checks: [
            { kind: 'line', label: 'cyan-h', orientation: 'horizontal', color: [0, 208, 208], colorTolerance: 24, position: 40.5, positionTolerance: 1.5, minCoverage: 0.85, minThickness: 0.5, maxThickness: 2.5 },
            { kind: 'line', label: 'red-v', orientation: 'vertical', color: [224, 0, 0], colorTolerance: 24, position: 120.5, positionTolerance: 1.5, span: [0.05, 0.45], minCoverage: 0.85, minThickness: 0.5, maxThickness: 2.5 },
            { kind: 'color', label: 'blue-dot', x: 60, y: 120, radius: 1, color: [0, 80, 240], tolerance: 12 },
          ],
        }])
        pass(targetReport)
        assert.deepEqual(targetReport.screenshots, [])
        assert.equal(targetReport.steps[0].outcome, 'assertion-passed')
        assert.equal(targetReport.steps[0].delivery, 'not-attempted')
        assert.ok(targetReport.steps[0].data.image.scale.x > 0)
        assert.equal(targetReport.steps[0].data.image.units.position, 'css-px')
        assert.doesNotMatch(JSON.stringify(reader.testState.journal), /imageBase64|bitmap/)

        const firstGuide = { x: 14, y: 11, width: 84, height: 52 }
        const guide = { color: [244, 192, 56], colorTolerance: 55 }
        const lineAngle = { ...guide, kind: 'lineAngle', region: firstGuide, angle: 26.565, angleTolerance: 0.8 }
        const lineSpacing = { ...guide, kind: 'lineSpacing', regions: [firstGuide, { ...firstGuide, y: 103 }],
          spacing: 92 / Math.hypot(1, 0.5), spacingTolerance: 0.8, parallelTolerance: 0.8 }
        const angledGuides = await execute([{ action: 'assertImage', selector: '#crosshair-canvas', checks: [lineAngle, lineSpacing] }])
        pass(angledGuides)
        const measuredGuides = angledGuides.steps[0].data.image.checks
        assert.ok(Math.abs(measuredGuides[0].measuredAngle - 26.565) <= 0.8)
        assert.ok(Math.abs(measuredGuides[1].measuredSpacing - lineSpacing.spacing) <= 0.8)
        assert.deepEqual(angledGuides.screenshots, [])
        await wc.executeJavaScript(`(() => {
          const mask = document.createElement('div')
          mask.id = 'private-guide'
          mask.setAttribute('data-private', '')
          mask.style.cssText = 'position:absolute;left:10px;top:8px;width:53px;height:60px;pointer-events:none'
          document.querySelector('#image-measure-fixture').append(mask)
        })()`)
        try {
          fail(await execute([{ action: 'assertImage', selector: '#crosshair-canvas', checks: [lineAngle] }]), /insufficient line coverage/)
        } finally { await wc.executeJavaScript("document.querySelector('#private-guide').remove()") }

        // targetRef, fractional-origin CSS region, and full-viewport assertions all work and leave report.screenshots empty.
        const disc = await execute([{ action: 'discover' }, visible])
        const canvasRef = disc.steps[0].data.discovery.targets.find(t => t.selector === '#crosshair-canvas').ref
        const refReport = await execute([{ action: 'assertImage', targetRef: canvasRef, checks: [{ kind: 'color', x: 60, y: 120, color: [0, 80, 240], tolerance: 12 }] }])
        pass(refReport)
        assert.deepEqual(refReport.screenshots, [])

        const regionReport = await execute([{
          action: 'assertImage', region: { x: 40.4, y: 300.4, width: 239, height: 159 },
          checks: [
            { kind: 'line', label: 'cyan-h-frac', orientation: 'horizontal', color: [0, 208, 208], colorTolerance: 24, position: 40.1, positionTolerance: 1.5, minCoverage: 0.85 },
            { kind: 'color', label: 'blue-dot-frac', x: 59.6, y: 119.6, color: [0, 80, 240], tolerance: 12 },
          ],
        }])
        pass(regionReport)
        assert.deepEqual(regionReport.screenshots, [])

        const fullReport = await execute([{ action: 'assertImage', checks: [{ kind: 'color', x: 100, y: 420, color: [0, 80, 240], tolerance: 12 }] }])
        pass(fullReport)
        assert.deepEqual(fullReport.screenshots, [])

        // Wide [data-private] mask boundary: masked centre fails without measured RGB; line crossing mask counts masked pixels in denominator.
        const maskedColor = await execute([{ action: 'assertImage', selector: '#crosshair-canvas', checks: [{ kind: 'color', x: 190, y: 80, color: [0, 224, 0], tolerance: 255 }] }])
        fail(maskedColor, /point is masked/)
        assert.equal(maskedColor.steps[0].data.image.checks[0].measured, undefined)
        assert.equal(maskedColor.steps[0].data.image.checks[0].maxDelta, undefined)

        const maskedLine = await execute([{ action: 'assertImage', selector: '#crosshair-canvas', checks: [
          { kind: 'line', orientation: 'horizontal', color: [0, 224, 0], colorTolerance: 24, position: 80, positionTolerance: 1.5, minCoverage: 0.85 },
        ] }])
        fail(maskedLine, /no matching horizontal line/)

        const clearHalfLine = await execute([{ action: 'assertImage', selector: '#crosshair-canvas', checks: [
          { kind: 'line', orientation: 'horizontal', color: [0, 224, 0], colorTolerance: 24, position: 80, positionTolerance: 1.5, span: [0.05, 0.55], minCoverage: 0.85 },
        ] }])
        pass(clearHalfLine)

        // Partially off-screen target and region are rejected up front.
        fail(await execute([{ action: 'assertImage', selector: '#partial-offscreen', checks: [{ kind: 'color', x: 10, y: 10, color: [32, 192, 32], tolerance: 10 }] }]), /extends outside the visible viewport/)
        fail(await execute([{ action: 'assertImage', region: { x: 960, y: 10, width: 100, height: 80 }, checks: [{ kind: 'color', x: 10, y: 10, color: [32, 192, 32], tolerance: 10 }] }]), /extends outside the visible viewport/)

        // Same-size target replacement during capture is detected and fails.
        const origSend = wc.debugger.sendCommand
        let replaced = false
        wc.debugger.sendCommand = async function (method, params, ...rest) {
          const result = await origSend.call(this, method, params, ...rest)
          if (!replaced && method === 'Runtime.evaluate' && typeof params?.expression === 'string' && params.expression.includes('("mask-state",')) {
            replaced = true
            await wc.executeJavaScript(`(() => {
              const old = document.querySelector('#replaceable-box')
              const fresh = document.createElement('canvas')
              fresh.id = 'replaceable-box'; fresh.width = 80; fresh.height = 60
              fresh.style.cssText = old.style.cssText
              const c = fresh.getContext('2d'); c.fillStyle = '#f08000'; c.fillRect(0, 0, 80, 60)
              old.replaceWith(fresh)
            })()`)
          }
          return result
        }
        try {
          const replacedReport = await execute([{ action: 'assertImage', selector: '#replaceable-box', checks: [{ kind: 'color', x: 20, y: 20, color: [240, 128, 0], tolerance: 10 }] }])
          assert.equal(replaced, true)
          fail(replacedReport, /Target was replaced/)
        } finally { wc.debugger.sendCommand = origSend }
        // True 1-device-pixel horizontal and vertical lines under exact integral-pixel DPR emulation (1.25x).
        await wc.executeJavaScript(`(() => {
          const canvas = document.querySelector('#crosshair-canvas')
          canvas.width = 300; canvas.height = 200
          const c = canvas.getContext('2d')
          c.fillStyle = '#141414'; c.fillRect(0, 0, 300, 200)
          c.fillStyle = '#00d0d0'; c.fillRect(0, 50, 300, 1)
          c.fillStyle = '#e00000'; c.fillRect(150, 0, 1, 200)
        })()`)
        const hairlineReport = await execute([{
          action: 'assertImage', selector: '#crosshair-canvas',
          checks: [
            { kind: 'line', label: '1px-h', orientation: 'horizontal', color: [0, 208, 208], colorTolerance: 8, position: 40.4, positionTolerance: 0.5, minCoverage: 0.95, minThickness: 0.7, maxThickness: 0.9 },
            { kind: 'line', label: '1px-v', orientation: 'vertical', color: [224, 0, 0], colorTolerance: 8, position: 120.4, positionTolerance: 0.5, minCoverage: 0.95, minThickness: 0.7, maxThickness: 0.9 },
          ],
        }], { viewport: { width: 640, height: 480, dpr: 1.25 } })
        pass(hairlineReport)
        assert.deepEqual(hairlineReport.screenshots, [])
        assert.equal(hairlineReport.steps[0].data.image.checks[0].thickness, 0.8)
        assert.equal(hairlineReport.steps[0].data.image.checks[1].thickness, 0.8)
        // At DPR 1.1 the region's far edges are 55.00000000000001 and 110.00000000000001 physical pixels:
        // the measured crop must snap them (55×11), not gain a column and a row outside the region (56×12).
        const snappedReport = await execute([{ action: 'assertImage', region: { x: 0, y: 90, width: 50, height: 10 },
          checks: [{ kind: 'color', x: 1, y: 1, color: [0, 0, 0], tolerance: 255 }] }], { viewport: { width: 640, height: 480, dpr: 1.1 } })
        pass(snappedReport)
        assert.equal(snappedReport.steps[0].data.image.width, 55)
        assert.equal(snappedReport.steps[0].data.image.height, 11)
        // A same-origin navigation that starts while the final target bounds read is in flight leaves the
        // outgoing document live (the /slow response takes 800 ms): its pixels must not decide the step.
        let navigationTriggered = false
        let navigationStarted
        const started = new Promise(resolve => { navigationStarted = resolve })
        const onNavigation = details => { if (details.isMainFrame && !details.isSameDocument) navigationStarted() }
        wc.on('did-start-navigation', onNavigation)
        wc.debugger.sendCommand = async function (method, params, ...rest) {
          const result = await origSend.call(this, method, params, ...rest)
          if (!navigationTriggered && method === 'Runtime.evaluate' && typeof params?.expression === 'string'
            && params.expression.includes('("bounds",') && params.expression.includes('"requireReference":true')) {
            const bounds = result?.result?.value
            assert.ok(bounds && !bounds.error && [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite), JSON.stringify(result))
            navigationTriggered = true
            wc.executeJavaScript("location.href = '/slow'").catch(() => {})
            let timer
            await Promise.race([started, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('navigation did not start')), 5000) })])
              .finally(() => clearTimeout(timer))
          }
          return result
        }
        try {
          const navigatedReport = await execute([{ action: 'assertImage', selector: '#crosshair-canvas', checks: [{ kind: 'color', x: 5, y: 5, color: [20, 20, 20], tolerance: 10 }] }])
          assert.equal(navigationTriggered, true)
          fail(navigatedReport, /navigated or reloaded during image capture/)
        } finally {
          wc.debugger.sendCommand = origSend
          wc.off('did-start-navigation', onNavigation)
        }

        await load()
      }
      await checkAssertImage()
      const checkRegionalCanvas = async () => {
        await wc.executeJavaScript(`(${function () {
          const fixture = document.createElement('section')
          fixture.style.cssText = 'position:absolute;top:320px;left:410px;width:330px;height:200px'
          fixture.innerHTML = '<div id="region-viewer" data-layout="viewer"></div><div id="region-overlay"></div>'
            + '<button id="region-enter">Enter</button><button id="region-leave">Leave</button>'
            + '<button id="region-shift">Shift</button><button id="region-grow">Grow</button>'
          document.body.append(fixture)
          const holder = fixture.querySelector('#region-viewer')
          const render = (layout, shift = 0, width = 300) => {
            const canvas = document.createElement('canvas')
            canvas.id = 'region-canvas'; canvas.width = 300; canvas.height = 140
            canvas.style.cssText = `display:block;position:relative;left:${shift}px;top:${shift}px;width:${width}px;height:140px;padding:5px;border:3px solid blue`
            const context = canvas.getContext('2d')
            context.fillRect(0, 0, 300, 140)
            context.fillStyle = 'red'; context.fillRect(layout === 'mpr' ? 150 : 0, 0, 150, 140)
            holder.replaceChildren(canvas)
            holder.dataset.layout = layout
          }
          fixture.querySelector('#region-enter').onclick = () => render('mpr')
          fixture.querySelector('#region-leave').onclick = () => render('viewer')
          fixture.querySelector('#region-shift').onclick = () => render('viewer', 0.4)
          fixture.querySelector('#region-grow').onclick = () => render('viewer', 0, 303)
          render('viewer')
        }.toString()})()`)
        const click = selector => ({ action: 'click', selector })
        const layout = expected => ({ action: 'assert', condition: 'attribute', selector: '#region-viewer', attribute: 'data-layout', expected })
        const capture = { action: 'captureCanvas', selector: '#region-canvas' }
        const relativeRegion = { x: 0.2, y: 0.1, width: 0.56, height: 0.8 }
        const crop = { ...capture, relativeRegion }
        const compare = { action: 'compareCanvas', selector: '#region-canvas', baselineStep: 1 }
        const optional = { onUnavailable: 'continue' }
        const changeOverlay = async style => wc.executeJavaScript(`document.querySelector('#region-overlay').style.cssText = ${JSON.stringify(style)}`)
        const contentOrigin = await wc.executeJavaScript(`(() => {
          const canvas = document.querySelector('#region-canvas'), style = getComputedStyle(canvas)
          return { x: parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft), y: parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop) }
        })()`)
        const curtain = `position:absolute;z-index:2;pointer-events:none;background:blue;top:${contentOrigin.y}px;height:140px;`
        await changeOverlay(curtain + `left:${contentOrigin.x}px;width:30px`)
        const continued = await execute([{ ...capture, ...optional }, click('#region-enter'), layout('mpr'), click('#region-leave'), layout('viewer'), { ...compare, ...optional }])
        assert.equal(continued.status, 'failed')
        assert.equal(continued.completed, true)
        assert.equal(continued.steps[0].continued, true)
        assert.equal(continued.steps[0].data.canvasCover.source, 'pointer-transparent')
        assert.equal(continued.steps[0].data.canvasCover.tag, 'div')
        assert.ok(Math.abs(continued.steps[0].data.canvasCover.boxOverlapRatio - 0.1) < 0.001)
        assert.equal(continued.steps[4].status, 'passed')
        assert.equal(continued.steps[5].data.canvas.code, 'missing-baseline')
        assert.equal(continued.steps[5].continued, true)
        assert.deepEqual(continued.screenshots, [])
        const regional = await execute([crop, click('#region-enter'), layout('mpr'), click('#region-leave'), layout('viewer'), compare])
        pass(regional)
        assert.deepEqual(regional.steps.at(-1).data.canvas.relativeRegion, relativeRegion)
        assert.deepEqual(regional.screenshots, [])
        const shifted = await execute([crop, click('#region-shift'), { ...compare, imageTolerance: { maxDiffRatio: 0.02 } }])
        pass(shifted)
        assert.deepEqual(shifted.steps[0].data.canvas.size, shifted.steps[2].data.canvas.actualSize)
        pass(await execute([click('#region-leave'), layout('viewer')]))
        const narrow = await execute([{ ...capture, relativeRegion: { x: 0.48, y: 0.1, width: 0.04, height: 0.8 } }, click('#region-grow'), compare])
        fail(narrow, /size-changed/)
        pass(await execute([click('#region-leave'), layout('viewer')]))
        const uniform = await execute([{ ...capture, relativeRegion: { x: 0.65, y: 0.1, width: 0.2, height: 0.8 } }, layout('viewer')])
        assert.equal(uniform.steps[0].data.canvas.code, 'uniform-baseline')
        const mismatch = await execute([crop, click('#region-enter'), { ...compare, ...optional }, click('#region-leave'), layout('viewer')])
        fail(mismatch, /differs from the captured reference/)
        assert.equal(mismatch.steps[3].status, 'skipped')
        pass(await execute([click('#region-leave'), layout('viewer')]))

        await changeOverlay(curtain + `left:${contentOrigin.x}px;width:61px`)
        const edge = await execute([crop, layout('viewer')])
        assert.equal(edge.steps[0].data.canvas.code, 'covered-canvas')
        assert.ok(Math.abs(edge.steps[0].data.canvasCover.overlap.width - 1) < 0.05)
        await wc.executeJavaScript(`(() => {
          const overlay = document.querySelector('#region-overlay')
          overlay.id = 'identifying-fixture-id'; overlay.className = 'identifying-fixture-class'; overlay.dataset.private = ''
          overlay.textContent = 'identifying-fixture-text'
        })()`)
        const privateCover = await execute([crop, layout('viewer')])
        assert.deepEqual(privateCover.steps[0].data.canvasCover, { source: 'pointer-transparent', phase: 'before', protected: true })
        assert.doesNotMatch(JSON.stringify(privateCover.steps), /identifying-fixture/)
        await wc.executeJavaScript(`(() => {
          const overlay = document.querySelector('#identifying-fixture-id')
          overlay.id = 'region-overlay'; overlay.replaceChildren(); overlay.style.background = 'transparent'; overlay.style.width = '30px'
        })()`)
        pass(await execute([crop, layout('viewer')]))
        await changeOverlay('position:absolute;left:68px;top:30px;width:20px;height:30px;pointer-events:none')
        const masked = await execute([crop, layout('viewer')])
        assert.equal(masked.steps[0].data.canvas.code, 'privacy-mask')
        await wc.executeJavaScript(`(() => {
          const custom = document.createElement('patient-fixture-identity')
          custom.id = 'region-overlay'
          document.querySelector('#region-overlay').replaceWith(custom)
        })()`)
        await changeOverlay(`position:absolute;left:${contentOrigin.x + 89}px;top:${contentOrigin.y + 69}px;width:2px;height:2px;z-index:2;background:blue`)
        const preservedProbe = await execute([crop, layout('viewer')])
        assert.equal(preservedProbe.steps[0].data.canvasCover.source, 'hit-stack')
        assert.equal(preservedProbe.steps[0].data.canvasCover.tag, 'other')
        assert.ok(Math.abs(preservedProbe.steps[0].data.canvasCover.samplePoint.x - (500 + contentOrigin.x)) < 0.05)
        assert.doesNotMatch(JSON.stringify(preservedProbe.steps), /patient-fixture-identity/)
        await wc.executeJavaScript('document.querySelector("#region-overlay").id = "credential-panel"')
        const credentialCover = await execute([crop, layout('viewer')])
        assert.deepEqual(credentialCover.steps[0].data.canvasCover, { source: 'hit-stack', phase: 'before', protected: true })
        await wc.executeJavaScript('document.querySelector("#credential-panel").id = "region-overlay"')

        await changeOverlay('')
        const capturePage = wc.capturePage
        wc.capturePage = async (...args) => {
          const image = await capturePage.apply(wc, args)
          await changeOverlay(curtain + 'left:80px;width:50px')
          return image
        }
        try {
          const appeared = await execute([crop, layout('viewer')])
          assert.equal(appeared.steps[0].data.canvasCover.phase, 'after')
        } finally { wc.capturePage = capturePage }
        await changeOverlay('')
        wc.capturePage = async (...args) => {
          const image = await capturePage.apply(wc, args)
          await changeOverlay(curtain + 'left:80px;width:50px')
          await wc.executeJavaScript("document.querySelector('#region-canvas').style.left = '2px'")
          return image
        }
        try {
          const moved = await execute([{ ...crop, ...optional }, click('#region-enter'), layout('mpr')])
          assert.equal(moved.steps[0].data.canvas.code, 'canvas-moved')
          assert.equal(moved.steps[0].data.canvasCover.phase, 'after')
          assert.equal(moved.steps[0].continued, undefined)
          assert.equal(moved.steps[1].status, 'skipped')
        } finally { wc.capturePage = capturePage }
        await wc.executeJavaScript("document.querySelector('#region-canvas').style.left = '0px'")
        await changeOverlay('')
        wc.capturePage = async () => {
          await changeOverlay(curtain + 'left:80px;width:50px')
          throw new Error('Synthetic compositor capture failure')
        }
        try {
          const failedCapture = await execute([{ ...crop, ...optional }, click('#region-enter'), layout('mpr')])
          assert.equal(failedCapture.steps[0].data.canvas.code, 'capture-unavailable')
          assert.equal(failedCapture.steps[0].data.canvasCover.phase, 'after')
          assert.equal(failedCapture.steps[0].continued, undefined)
          assert.equal(failedCapture.steps[1].status, 'skipped')
        } finally { wc.capturePage = capturePage }
        const sendCommand = wc.debugger.sendCommand
        for (const change of ['stable', 'move', 'replace']) {
          await changeOverlay('')
          wc.capturePage = async (...args) => {
            const image = await capturePage.apply(wc, args)
            await changeOverlay('position:absolute;z-index:2;pointer-events:none;left:80px;top:20px;width:50px;height:100px')
            await wc.executeJavaScript(`(() => {
              const sheet = document.createElement('style')
              sheet.id = 'regional-generated-cover'
              sheet.textContent = '#region-overlay::before { content:""; position:absolute; inset:0; background:blue }'
              document.head.append(sheet)
            })()`)
            return image
          }
          wc.debugger.sendCommand = async function (method, ...args) {
            const result = await sendCommand.call(this, method, ...args)
            if (method === 'DOM.getBoxModel' && change !== 'stable') {
              await wc.executeJavaScript(change === 'move' ? "document.querySelector('#region-canvas').style.left = '2px'"
                : "document.querySelector('#region-leave').click()")
            }
            return result
          }
          try {
            const generated = await execute([{ ...crop, ...optional }, layout('viewer')])
            const code = { stable: 'covered-canvas', move: 'canvas-moved', replace: 'canvas-replaced' }[change]
            assert.equal(generated.steps[0].data.canvas.code, code)
            assert.equal(generated.steps[0].data.canvasCover.source, 'generated-box')
            assert.equal(generated.steps[0].data.canvasCover.phase, 'after')
            assert.equal(generated.steps[0].continued, change === 'stable' ? true : undefined)
            assert.equal(generated.steps[1].status, change === 'stable' ? 'passed' : 'skipped')
          } finally {
            wc.capturePage = capturePage
            wc.debugger.sendCommand = sendCommand
            await wc.executeJavaScript(`document.querySelector('#regional-generated-cover')?.remove(); document.querySelector('#region-canvas').style.left = '0px'`)
          }
        }
        await changeOverlay('')
        wc.capturePage = async (...args) => {
          const image = await capturePage.apply(wc, args)
          await wc.loadURL(origin + '/?replacement')
          return image
        }
        try {
          const replaced = await execute([{ ...crop, ...optional }, click('#region-enter'), layout('mpr')])
          assert.equal(replaced.steps[0].data.canvas.code, 'canvas-replaced')
          assert.equal(replaced.steps[0].continued, undefined)
          assert.equal(replaced.steps[1].status, 'skipped')
        } finally { wc.capturePage = capturePage }
        await load()
        await wc.executeJavaScript(`(${function () {
          const canvas = document.createElement('canvas')
          canvas.id = 'viewport-edge-canvas'; canvas.width = 448; canvas.height = 120
          canvas.style.cssText = 'position:fixed;right:0;top:260px;z-index:500;width:448px;height:120px'
          const context = canvas.getContext('2d')
          context.fillRect(0, 0, 448, 120)
          context.fillStyle = 'red'; context.fillRect(330, 0, 118, 120)
          document.body.append(canvas)
        }.toString()})()`)
        const atViewportEdge = await execute([
          { ...capture, selector: '#viewport-edge-canvas', relativeRegion: { x: 0.55, y: 0.1, width: 0.45, height: 0.8 } },
          { ...compare, selector: '#viewport-edge-canvas' },
        ], { viewport: { width: 1000, height: 620, dpr: 1 } })
        pass(atViewportEdge)
        await load()
      }
      await checkRegionalCanvas()
      const frameSteps = id => [{ action: 'click', selector: id }, { action: 'waitFor', condition: 'consoleMessage', expected: 'frames complete' },
        { action: 'frameSequence', sequence: { viewport: 'v1', epoch: 'fixture1', since: 1, minFrames: 3 } }]
      pass(await execute(frameSteps('#good')))
      const stale = await execute(frameSteps('#bad')); fail(stale, /stale/)
      assert.equal(await wc.executeJavaScript('state.dataset.render'), '2', 'final state is correct, but the transient stale commit was caught')
      // frameCommitted: the wait ends when the viewport's latest request has committed the expected frame.
      const committed = (frame, extra = {}, viewport = 'v1') => ({ condition: 'frameCommitted', commit: { viewport, epoch: 'fixture1', frame, ...extra } })
      const late = await execute([{ action: 'click', selector: '#late' }, { action: 'waitFor', ...committed(7, { since: 1 }), timeoutMs: 5000 },
        { action: 'assert', selector: '#state', condition: 'attribute', attribute: 'data-render', expected: '7' }, { action: 'assert', ...committed(7) }]); pass(late)
      assert.equal(late.steps[1].data.frameCommitted.revision, 10)
      assert.ok(late.steps[1].data.frameCommitted.requestToCommitMs >= 250, 'the wait saw the delayed commit, not the request')
      fail(await execute([{ action: 'click', selector: '#good' }, { action: 'assert', ...committed(2, { since: 1 }), timeoutMs: 400 }]), /latest request of the viewport is for frame 3/)
      // Evidence from before the since step does not count, even though the viewport still shows that frame.
      fail(await execute([{ action: 'click', selector: '#good' }, { action: 'waitFor', ...committed(3, { since: 1 }) }, visible, { action: 'assert', ...committed(3, { since: 3 }), timeoutMs: 400 }]), /no frame request/)
      // The stale fixture ends settled on revision 3: readiness now is true, the transient stale commit is frameSequence's to catch.
      pass(await execute([{ action: 'click', selector: '#bad' }, { action: 'assert', ...committed(2, { since: 1 }) }]))
      const both = await execute([{ action: 'click', selector: '#linked' }, { action: 'waitFor', all: [committed(5, { since: 1 }), committed(5, { since: 1 }, 'v2')], timeoutMs: 5000 }, visible]); pass(both)
      assert.deepEqual(both.steps[1].data.conditions.map(condition => condition.frameCommitted.revision), [20, 20])
      // A reload starts a new document: the old document's commit is no longer evidence.
      fail(await execute([{ action: 'click', selector: '#good' }, { action: 'waitFor', ...committed(3) }, { action: 'reload' }, { action: 'assert', ...committed(3), timeoutMs: 400 }]), /no frame request/)
      // A frame navigating inside the page leaves the top document's evidence alone.
      pass(await execute([{ action: 'click', selector: '#good' }, { action: 'waitFor', ...committed(3) }, { action: 'click', selector: '#embed' },
        { action: 'waitFor', selector: '#state', condition: 'attribute', attribute: 'data-embedded', expected: 'yes' }, { action: 'assert', ...committed(3) }]))
      // What the outgoing document logs while a slow navigation is pending is not evidence for the new document.
      const left = await execute([{ action: 'click', selector: '#leave' }, { action: 'waitFor', ...committed(9, { since: 1 }) }, { action: 'waitFor', condition: 'url', expected: '/slow' },
        { action: 'waitFor', selector: '#good', condition: 'visible' }, { action: 'assert', ...committed(9), timeoutMs: 400 }])
      assert.deepEqual(left.steps.map(step => step.status), ['passed', 'passed', 'passed', 'passed', 'failed'], JSON.stringify(left.steps))
      fail(left, /no frame request/)
      await load()
      const m = (unit, expected) => ({ action: 'assertMeasurement', selector: '#measurement', unit, expected, tolerance: 0.05 })
      pass(await execute([{ action: 'click', selector: '#line' }, { action: 'drag', selector: '#canvas', path: [{ x: 20, y: 70 }, { x: 120, y: 70 }] }, m('mm', 50),
        { action: 'click', selector: '#zoom' }, { action: 'drag', selector: '#canvas', path: [{ x: 40, y: 140 }, { x: 240, y: 140 }] }, m('mm', 50)]))
      await load()
      pass(await execute([{ action: 'click', selector: '#probe' }, { action: 'hover', selector: '#canvas', point: { x: 150, y: 60 } }, m('HU', 0),
        { action: 'hover', selector: '#canvas', point: { x: 250, y: 60 } }, m('HU', 1000)]))
      fail(await execute([m('mm', 1000)]), /unit/)
      const samples = [{ name: 'decoded', attribute: 'data-cache-bytes', unit: 'bytes' }, { name: 'workers', attribute: 'data-workers', unit: 'count' }, { name: 'gpuEstimate', attribute: 'data-gpu-estimate', unit: 'bytes' }]
      const sampled = await execute([{ action: 'sampleMetrics', selector: '#cache', samples }, { action: 'click', selector: '#load' },
        { action: 'sampleMetrics', selector: '#cache', samples }, { action: 'click', selector: '#close' },
        { action: 'sampleMetrics', selector: '#cache', since: 1, samples: samples.map(sample => ({ ...sample, maxGrowth: 0 })) }]); pass(sampled)
      assert.equal(sampled.steps[2].data.sampleMetrics.samples[0].value, 4096)
      const alias = await execute([{ action: 'sampleMetrics', selector: '#cache', samples: [{ name: '__proto__', attribute: 'data-cache-bytes', unit: 'bytes', max: 0 }] }]); pass(alias)
      assert.equal(alias.steps[0].data.sampleMetrics.samples[0].value, 0)
      fail(await execute([{ action: 'click', selector: '#load' }, { action: 'sampleMetrics', selector: '#cache', samples: [{ ...samples[0], max: 1 }] }]), /limit/)
      const network = await execute([{ action: 'click', selector: '#fetch' }, { action: 'waitFor', selector: '#state', condition: 'attribute', attribute: 'data-ready', expected: 'yes' },
        { action: 'networkSummary', networkMatch: { urlPattern: origin + '/image', method: 'GET' }, minRequests: 2, maxRequests: 2, maxFailures: 0, maxBytes: 4096, minCacheHits: 1 }]); pass(network)
      assert.ok(network.steps[2].data.networkSummary.encodedBytes > 0)
      const fractional = await execute([visible, { action: 'screenshot' }], { viewport: { width: 400, height: 400, dpr: 1.1 } })
      pass(fractional)
      assert.deepEqual(nativeImage.createFromBuffer(Buffer.from(fractional.screenshots[0].imageBase64, 'base64')).getSize(), { width: 440, height: 440 })
      assert.deepEqual(await geometry(), original)
      for (const dpr of [1, 2]) {
        await load()
        const viewport = { width: 640, height: 480, dpr }
        const report = await execute([{ action: 'click', selector: '#probe' }, { action: 'hover', selector: '#canvas', point: { x: 150, y: 60 } }, m('HU', 0),
          { action: 'wheel', selector: '#canvas', deltaY: 20 }, { action: 'dragTo', selector: '#source', dropSelector: '#drop' },
          { action: 'assert', selector: '#drop', condition: 'attribute', attribute: 'data-dropped', expected: 'yes' },
          { action: 'screenshot' }, { action: 'compareScreenshot', baselineStep: 7 }], { viewport }); pass(report)
        const bytes = Buffer.from(report.screenshots[0].imageBase64, 'base64'), image = nativeImage.createFromBuffer(bytes)
        assert.deepEqual(image.getSize(), { width: 640 * dpr, height: 480 * dpr })
        const bitmap = image.toBitmap(), index = (160 * dpr * 640 * dpr + 520 * dpr) * 4
        assert.deepEqual([...bitmap.subarray(index, index + 3)], [17, 17, 17], 'input pixels are masked at the configured DPR')
        await writeFile(join(artifacts, `viewport-dpr-${dpr}.png`), bytes)
        // Image pixels are deterministic; native form-control rasterization can still depend on host scaling.
        if (scale.endsWith('=1.25')) {
          const path = resolve('test-results/browser-viewer/1', `viewport-dpr-${dpr}.png`)
          try {
            const reference = nativeImage.createFromBuffer(await readFile(path)), crop = { x: 20 * dpr, y: 100 * dpr, width: 300 * dpr, height: 150 * dpr }
            assert.ok(image.crop(crop).toBitmap().equals(reference.crop(crop).toBitmap()), 'canvas pixels match across host scales at the same configured DPR')
            await writeFile(join(artifacts, `cross-host-dpr-${dpr}.json`), JSON.stringify({ sameDimensions: JSON.stringify(image.getSize()) === JSON.stringify(reference.getSize()), canvasPixelsEqual: true,
              wholePagePixelsEqual: image.toBitmap().equals(reference.toBitmap()), limitation: 'Native controls and font rasterization may differ across host scaling.' }))
          } catch (error) { if (error.code !== 'ENOENT') throw error }
        }
        assert.deepEqual(await geometry(), original); assert.equal(report.evidence.viewport.restored, true)
        fail(await execute([{ action: 'assert', selector: '#missing', condition: 'visible', timeoutMs: 100 }], { viewport }), /visible/)
        assert.deepEqual(await geometry(), original)
        const stop = new AbortController(); const timer = setTimeout(() => stop.abort(), 250)
        const cancelled = await execute([{ action: 'waitFor', selector: '#missing', condition: 'visible' }, visible], { viewport }, stop.signal); clearTimeout(timer)
        assert.equal(cancelled.status, 'cancelled'); assert.deepEqual(await geometry(), original)
        const resized = await execute([{ action: 'resizeViewport', viewport: { width: 600, height: 400, dpr } }, visible,
          { action: 'reload' }, { action: 'screenshot' }], { viewport }); pass(resized)
        assert.deepEqual(nativeImage.createFromBuffer(Buffer.from(resized.screenshots[0].imageBase64, 'base64')).getSize(), { width: 600 * dpr, height: 400 * dpr })
        assert.deepEqual(await geometry(), original)
      }
      await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: true, runs: reports.length, scale }))
      console.log(`Viewer acceptance passed (${reports.length} runs, ${scale}).`)
      reader.dispose(); window.destroy(); server.close(); app.exit(0)
    } catch (error) { console.error(error); reader?.dispose(); window?.destroy(); server.close(); app.exit(1) }
  }
}
