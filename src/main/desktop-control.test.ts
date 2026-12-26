import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DesktopControl, DesktopControlError, desktopControlStatePath, type DesktopApproval, type DesktopControlHost } from './desktop-control.js'
import type { DesktopInputMonitor, DesktopNativeLayer } from './desktop-native.js'
import type { DesktopNativeFocus, DesktopNativeWindow } from './desktop-native-types.js'
import type { DesktopRect } from './desktop-control-rules.js'

const OWN = 'C:\\Program Files\\Copilot CLI Desktop\\Copilot CLI Desktop.exe'
const NOTEPAD = 'C:\\Windows\\notepad.exe'

function window(id: string, programPath: string, bounds: DesktopRect, extra: Partial<DesktopNativeWindow> = {}): DesktopNativeWindow {
  return { id, pid: Number(id), processCreated: '133700000000000001', title: `${id} title`, className: 'Window', bounds, minimized: false, clickThrough: false, toolWindow: false, owner: null, programPath, aumid: null, elevated: false, ...extra }
}

class FakeNative implements DesktopNativeLayer {
  list: DesktopNativeWindow[] = []
  front: string | null = null
  focus_: Pick<DesktopNativeFocus, 'pid' | 'password'> & Partial<DesktopNativeFocus> = { pid: null, password: false }
  actions: string[] = []
  onType: (() => void) | null = null
  async windows(): Promise<DesktopNativeWindow[]> { return this.list.map(entry => ({ ...entry })) }
  async foreground(): Promise<string | null> { return this.front }
  async focus(id: string): Promise<boolean> { this.actions.push(`focus ${id}`); this.front = id; return true }
  async cursor(): Promise<{ x: number; y: number }> { return { x: 0, y: 0 } }
  async move(x: number, y: number): Promise<void> { this.actions.push(`move ${x},${y}`) }
  async click(x: number, y: number, button: string, count: number): Promise<void> { this.actions.push(`click ${x},${y} ${button} ${count}`) }
  async drag(from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> { this.actions.push(`drag ${from.x},${from.y} ${to.x},${to.y}`) }
  async scroll(x: number, y: number, dx: number, dy: number): Promise<void> { this.actions.push(`scroll ${x},${y} ${dx},${dy}`) }
  async key(vks: number[]): Promise<void> { this.actions.push(`key ${vks.join(',')}`) }
  async type(text: string): Promise<void> { this.actions.push(`type ${text}`); this.onType?.() }
  async focused(): Promise<DesktopNativeFocus> { return { id: null, ...this.focus_ } }
  async desktopAvailable(): Promise<boolean> { return true }
  async dispose(): Promise<void> {}
}

class FakeMonitor implements DesktopInputMonitor {
  count = 0
  lastAt = 0
  running = false
  stopped: (() => void) | null = null
  async start(stopped: () => void): Promise<void> { this.running = true; this.stopped = stopped }
  async stop(): Promise<void> { this.running = false; this.stopped = null }
  /** The hook worker died by itself. */
  crash(): void { const stopped = this.stopped; this.running = false; this.stopped = null; stopped?.() }
  read(): { count: number; lastAt: number } { return { count: this.count, lastAt: this.lastAt } }
  userInput(at = Date.now()): void { this.count++; this.lastAt = at }
}

interface Harness {
  control: DesktopControl
  host: DesktopControlHost
  native: FakeNative
  monitor: FakeMonitor
  folder: string
  answers: DesktopApproval[]
  asked: string[]
  /** Change what the next capture shows. */
  paint: (fill: number) => void
  overlay: Array<{ active: boolean; paused: boolean }>
  refusal: { value: string | null }
}

async function harness(t: test.TestContext, nativeTab = true): Promise<Harness> {
  const folder = await mkdtemp(join(tmpdir(), 'desktop-control-'))
  const native = new FakeNative()
  const monitor = new FakeMonitor()
  const answers: DesktopApproval[] = []
  const asked: string[] = []
  const overlay: Array<{ active: boolean; paused: boolean }> = []
  let fill = 200
  const refusal = { value: null as string | null }
  const host: DesktopControlHost = {
    ownProgramPath: OWN,
    reservedAccelerators: () => ['CommandOrControl+Alt+H', 'Control+Alt+Shift+X'],
    stopKeyLabel: 'Ctrl+Alt+Shift+X',
    sessionFolder: id => id === 'tab' ? folder : join(folder, id),
    sessionRefusal: () => refusal.value,
    sessionTitle: () => 'Session',
    approve: async request => { asked.push(request.app); return answers.shift() ?? 'deny' },
    displays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1000, height: 800 }, scaleFactor: 1, primary: true }],
    capture: async (_bounds, size) => Buffer.alloc(size.width * size.height * 4, fill),
    encodePng: () => Buffer.from('png'),
    overlay: state => overlay.push(state),
    stopKey: () => true,
    changed: () => {},
    locked: () => false,
    log: () => {},
  }
  const tickets = new Set<symbol>()
  const control = new DesktopControl(host, native, monitor, () => {
    const ticket = Symbol()
    tickets.add(ticket)
    return { position: () => [...tickets].indexOf(ticket) + 1, close: () => tickets.delete(ticket) }
  })
  t.after(async () => {
    // The stop key can reject a waiter while still writing state files. Drain those writes and close
    // the endpoint first, since a failed folder removal would skip a later disposal hook.
    try {
      await control.dispose()
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })
  if (nativeTab) await control.register('tab')
  return { control, host, native, monitor, folder, answers, asked, paint: value => { fill = value }, overlay, refusal }
}

/** Notepad at (100,100) 400×300, in front of everything, focused, with a session-approved grant. */
async function notepadReady(h: Harness): Promise<string> {
  h.native.list = [window('11', NOTEPAD, { x: 100, y: 100, width: 400, height: 300 }, { className: 'Notepad' })]
  h.native.front = '11'
  h.native.focus_ = { pid: 11, password: false }
  await h.control.enable('tab')
  h.answers.push('session')
  const shot = await h.control.handle('tab', 'screenshot', { target: '11' })
  // The approval prompt raised this app's window; the window that was in front is put back.
  assert.deepEqual(h.native.actions, ['focus 11'])
  h.native.actions.length = 0
  return shot.frameId as string
}

async function refused(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof DesktopControlError && pattern.test(error.message))
}

async function wsl(h: Harness, id = 'ubuntu') {
  const state = { live: true, proof: 'current' as import('./wsl-protocol.js').WslDesktopProof }
  const endpoint = h.control.openWsl(id, () => state.live)
  await endpoint.connect(async () => state.proof)
  const send = (command: string, body = {}, signal = new AbortController().signal) => endpoint.handle(command, body, signal)
  return { state, send, close: endpoint.close }
}

test('WSL starts off, honors denial and stop, and never creates native helper credentials or Windows files', async t => {
  const h = await harness(t, false)
  const { send } = await wsl(h)
  h.host.sessionFolder = () => assert.fail('No state or screenshots on Windows')
  assert.equal((await send('status')).enabled, false)
  assert.equal(h.control.tokenTab('Bearer null'), null)
  await refused(h.control.handle('ubuntu', 'status', {}), /unavailable/)
  for (const body of [{ target: 'screen' }, { target: 'screen:0' }, { outputPath: 'C:\\file.png' }]) {
    await refused(send('screenshot', body), /application windows only/)
  }
  assert.throws(() => h.control.setFullScreen('ubuntu', true), /application windows only/)
  assert.deepEqual(h.asked, [])
  await refused(send('windows'), /did not allow/)
  assert.equal((await send('status')).canRequest, false)
  await refused(send('windows'), /stopped/)
  let stop!: () => void
  h.host.stopKey = (active, callback) => { if (active) stop = callback; return true }
  await h.control.enable('ubuntu')
  assert.equal(h.monitor.running, true)
  stop()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.monitor.running, false)
  assert.equal((await send('status')).canRequest, false)
  assert.equal(h.control.view('ubuntu').queue, undefined)
  await h.control.enable('ubuntu')
  await h.control.disableAll('Screen locked.')
  assert.deepEqual(await readdir(h.folder), [])
})

test('WSL shares the native FIFO, releases interrupted activation and rejects stale tickets', async t => {
  const h = await harness(t)
  const ubuntu = await wsl(h), rocky = await wsl(h, 'rocky')
  await h.control.handle('tab', 'acquire', {})
  await refused(ubuntu.send('windows'), /acquire/)
  const first = await ubuntu.send('acquire')
  assert.equal(first.position, 2)
  const other = await rocky.send('acquire')
  assert.equal(other.position, 3)
  await ubuntu.send('cancel')
  await refused(ubuntu.send('acquire', { ticket: first.ticket }), /ended/)
  assert.equal((await rocky.send('acquire', { ticket: other.ticket })).position, 2)
  await h.control.handle('tab', 'release', {})
  const lost = new AbortController()
  const provisional = await rocky.send('acquire', { ticket: other.ticket }, lost.signal)
  assert.equal(provisional.confirm, true)
  await refused(h.control.enable('rocky'), /already pending/)
  assert.equal(h.control.isEnabled('rocky'), false)
  lost.abort()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.control.view('rocky').queue, undefined)
  const activation = new AbortController()
  const { ticket } = await ubuntu.send('acquire', {}, activation.signal)
  assert.deepEqual(await ubuntu.send('acquire', { ticket }), { state: 'active', position: 1, ticket })
  activation.abort()
  const renewal = new AbortController()
  await ubuntu.send('acquire', { ticket }, renewal.signal)
  renewal.abort()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.control.view('ubuntu').queue?.state, 'active')
  assert.equal((await rocky.send('acquire')).state, 'waiting')
  assert.equal((await ubuntu.send('release', { ticket: first.ticket })).released, false)
  await ubuntu.send('release', { ticket })
  const next = await rocky.send('acquire')
  assert.equal(next.state, 'active')
  const confirmed = await rocky.send('acquire', { ticket: next.ticket })
  assert.equal(confirmed.confirm, undefined)
  await h.control.enable('rocky')
  assert.deepEqual(await rocky.send('windows'), { windows: [] })
  assert.deepEqual(h.asked, [])
})

test('WSL monitors queued sessions and dismisses pending approval without a new command', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const h = await harness(t, false)
  const ubuntu = await wsl(h), rocky = await wsl(h, 'rocky')
  let opened!: (signal: AbortSignal) => void
  const dialogOpened = new Promise<AbortSignal>(resolve => { opened = resolve })
  h.host.approve = (_, signal) => new Promise(resolve => {
    opened(signal)
    signal.addEventListener('abort', () => resolve('session'), { once: true })
  })
  const pending = refused(ubuntu.send('windows'), /turned off/)
  const dialog = await dialogOpened
  assert.equal((await rocky.send('acquire')).state, 'waiting')
  rocky.state.proof = 'changed'
  ubuntu.state.proof = 'unavailable'
  t.mock.timers.tick(1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(dialog.aborted, true)
  await pending
  assert.equal(h.control.view('ubuntu').queue, undefined)
  assert.equal(h.control.isRegistered('rocky'), false)
  assert.equal(h.monitor.running, false)
  await refused(h.control.enable('ubuntu'), /Cannot verify/)
  ubuntu.state.proof = 'current'
  assert.equal((await ubuntu.send('status')).enabled, false)
  await h.control.enable('ubuntu')
  ubuntu.state.live = false
  t.mock.timers.tick(1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.control.isRegistered('ubuntu'), false)
  assert.equal(h.monitor.running, false)
})

test('WSL never returns native failure details to the Linux helper', async t => {
  const h = await harness(t, false)
  const { send } = await wsl(h)
  h.answers.push('once')
  h.native.windows = async () => { throw new Error('private Windows path') }
  await refused(send('windows'), /^Windows desktop request failed\. Check the result before repeating any input\.$/)
  assert.equal(h.control.isEnabled('ubuntu'), false)
})

test('WSL receives only the masked window PNG and uses the same app and frame checks for input', async t => {
  const h = await harness(t, false)
  const { send } = await wsl(h)
  const mask = { x: 0, y: 0, width: 40, height: 30 }
  const bounds = { ...mask, width: 300, height: 200 }
  h.native.list = [
    window('1', 'C:\\Windows\\cmd.exe', mask),
    window('2', NOTEPAD, bounds),
    window('3', 'C:\\Program Files\\WSL\\msrdc.exe', bounds, { aumid: 'example' }),
    window('4', 'C:\\Windows\\System32\\MSTSC.EXE', bounds),
  ]
  for (const target of ['1', '3', '4']) await refused(send('screenshot', { target }), /blocked/)
  assert.deepEqual(h.asked, [])
  h.answers.push('once', 'session')
  const list = (await send('windows')).windows as Array<{ title: string }>
  assert.deepEqual(list.map(w => w.title), ['', '2 title', '', ''])
  assert.equal(h.control.isEnabled('ubuntu'), false)
  h.host.capture = async (_, size, blank) => {
    assert.deepEqual(blank, [mask])
    return Buffer.alloc(size.width * size.height * 4, 42)
  }
  h.host.encodePng = bitmap => bitmap.subarray(0, 4)
  const shot = await send('screenshot', { target: '2' })
  assert.equal(shot.path, undefined)
  assert.equal(shot.imageBase64, Buffer.alloc(4, 42).toString('base64'))
  assert.equal(shot.coverage, 'partial')
  assert.equal(shot.maskedPixels, 1200)
  const click = { frameId: shot.frameId, x: 120, y: 100 }
  await refused(send('click', { ...click, x: 2, y: 2 }), /blocked/)
  await send('click', click)
  assert.deepEqual(h.native.actions, ['click 120,100 left 1'])
  assert.deepEqual(h.asked, ['open windows', 'notepad'])
  h.control.revoke('ubuntu', h.control.view('ubuntu').approvedApps[0]!.key)
  await refused(send('click', click), /no longer kept/)
  h.answers.push('deny')
  await refused(send('focus', { windowId: '2' }), /did not allow/)
  assert.deepEqual(await readdir(h.folder), [])
})

test('WSL does not reuse a grant, frame or old endpoint across process and conversation changes', async t => {
  const h = await harness(t, false)
  h.native.list = [window('2', NOTEPAD, { x: 0, y: 0, width: 100, height: 100 })]
  const original = await wsl(h)
  h.answers.push('session')
  const shot = await original.send('screenshot', { target: '2' })
  assert.equal(h.control.isEnabled('ubuntu'), true)
  original.state.proof = 'changed'
  await refused(original.send('click', { frameId: shot.frameId, x: 30, y: 30 }), /changed/)
  original.state.proof = 'current'
  await refused(original.send('status'), /reconnect/)
  assert.deepEqual(h.native.actions, [])
  const replacement = await wsl(h)
  await original.close()
  assert.equal((await replacement.send('status')).enabled, false)
  assert.deepEqual(h.control.view('ubuntu').approvedApps, [])
  await refused(replacement.send('click', { frameId: shot.frameId, x: 30, y: 30 }), /no longer kept/)
  await h.control.enable('ubuntu')
  await replacement.close()
  assert.equal(h.control.isRegistered('ubuntu'), false)
  assert.equal(h.monitor.running, false)
})

test('WSL switch during approval, capture or typing prevents delivery and further input', async t => {
  const h = await harness(t, false)
  h.native.list = [window('2', NOTEPAD, { x: 0, y: 0, width: 100, height: 100 })]
  const first = await wsl(h)
  const approve = h.host.approve
  h.host.approve = async request => {
    assert.deepEqual(request.window, { id: '2', title: '2 title' })
    first.state.proof = 'changed'
    return 'session'
  }
  const capture = h.host.capture
  h.host.capture = () => assert.fail('No capture after switch')
  await refused(first.send('screenshot', { target: '2' }), /changed/)
  h.host.approve = approve
  const second = await wsl(h)
  h.answers.push('once', 'session')
  h.host.capture = (...args) => { second.state.proof = 'changed'; return capture(...args) }
  await refused(second.send('screenshot', { target: '2' }), /changed/)
  const third = await wsl(h)
  h.host.capture = capture
  const shot = await third.send('screenshot', { target: '2' })
  h.native.front = '2'
  h.native.focus_ = { pid: 2, password: false }
  h.native.onType = () => { third.state.proof = 'changed' }
  await refused(third.send('type', { frameId: shot.frameId, text: 'x'.repeat(50) }), /changed/)
  assert.deepEqual(h.native.actions, ['type ' + 'x'.repeat(32)])
})

test('revoking an app during WSL input cancels the remaining chunks and invalidates its frame', async t => {
  const h = await harness(t, false)
  const { send } = await wsl(h)
  h.native.list = [window('2', NOTEPAD, { x: 0, y: 0, width: 100, height: 100 })]
  h.answers.push('session')
  const { frameId } = await send('screenshot', { target: '2' })
  h.native.front = '2'
  h.native.focus_ = { pid: 2, password: false }
  h.native.onType = () => h.control.revoke('ubuntu', h.control.view('ubuntu').approvedApps[0]!.key)
  await refused(send('type', { frameId, text: 'x'.repeat(50) }), /canceled/)
  await refused(send('key', { frameId, chord: 'enter' }), /no longer kept/)
  assert.deepEqual(h.native.actions, ['type ' + 'x'.repeat(32)])
})

test('eligible sessions start off, support manual activation and revoke their credential on close', async t => {
  const h = await harness(t)
  assert.equal((await h.control.handle('tab', 'status', {})).enabled, false)
  assert.deepEqual(h.asked, [])
  h.refusal.value = 'Allow desktop control in Settings first.'
  await refused(h.control.handle('tab', 'windows', {}), /Settings/)
  await refused(h.control.enable('tab'), /Settings/)
  h.refusal.value = null
  await h.control.enable('tab')
  assert.equal(h.monitor.running, true)
  assert.deepEqual(h.overlay.at(-1), { active: true, paused: false })
  const state = JSON.parse(await readFile(desktopControlStatePath(h.folder), 'utf8')) as { token: string; port: number }
  assert.match(state.token, /^[a-f0-9]{64}$/)
  assert.equal((await h.control.handle('tab', 'status', {})).enabled, true)
  await h.control.disable('tab')
  assert.equal(h.monitor.running, false)
  assert.deepEqual(h.overlay.at(-1), { active: false, paused: false })
  assert.equal((await h.control.handle('tab', 'status', {})).enabled, false)
  await h.control.forget('tab')
  assert.equal(existsSync(desktopControlStatePath(h.folder)), false)
  await refused(h.control.handle('tab', 'windows', {}), /unavailable for this session/)
})

test('the helper’s first request asks for the named action and resumes only after approval', async t => {
  const h = await harness(t)
  h.native.list = [window('11', NOTEPAD, { x: 100, y: 100, width: 400, height: 300 })]
  const prompts: Parameters<DesktopControlHost['approve']>[0][] = []
  let captureCount = 0
  const capture = h.host.capture
  h.host.capture = (...args) => { captureCount++; return capture(...args) }
  h.host.approve = async request => {
    prompts.push(request)
    assert.equal(h.control.isEnabled('tab'), request.scope !== 'off')
    return h.answers.shift() ?? 'deny'
  }
  const helper = async (command: string, body: Record<string, unknown>) => {
    const { port, token } = JSON.parse(await readFile(desktopControlStatePath(h.folder), 'utf8'))
    return post(port, '/desktop/' + command, { authorization: 'Bearer ' + token }, JSON.stringify(body))
  }
  assert.equal((await helper('screenshot', { target: '11' })).status, 403)
  assert.equal(captureCount, 0)
  assert.equal(h.monitor.running, false)
  // Restart the denied session to allow it to ask again.
  await h.control.unregister('tab', 'Restarted.')
  await h.control.register('tab')
  h.answers.push('once')
  const shot = await helper('screenshot', { target: '11' })
  assert.equal(shot.status, 200)
  const click = { frameId: JSON.parse(shot.body).frameId, x: 10, y: 20 }
  assert.equal(h.control.isEnabled('tab'), false)
  assert.equal(captureCount, 1)
  h.answers.push('session')
  assert.equal((await helper('click', click)).status, 200)
  assert.deepEqual(h.native.actions, ['click 110,120 left 1'])
  assert.equal(h.control.isEnabled('tab'), true)
  assert.equal((await helper('click', click)).status, 200)
  assert.deepEqual(prompts.map(p => [p.tabId, p.command, p.app, p.scope]), [
    ['tab', 'screenshot', 'notepad', 'off'], ['tab', 'screenshot', 'notepad', 'off'], ['tab', 'click', 'notepad', 'off'],
  ])
  assert.equal((await helper('screenshot', { target: 'screen' })).status, 403)
  assert.equal(prompts.at(-1)?.screen, true)
})

test('turning off pending first-use approval cancels the dialog and ignores a late Allow', async t => {
  const h = await harness(t)
  let show!: (signal: AbortSignal) => void
  let allow!: (answer: DesktopApproval) => void
  const opened = new Promise<AbortSignal>(resolve => { show = resolve })
  h.host.approve = (_request, signal) => { show(signal); return new Promise(resolve => { allow = resolve }) }
  const pending = h.control.handle('tab', 'windows', {})
  const signal = await opened
  await refused(h.control.handle('tab', 'windows', {}), /still running/)
  assert.equal(h.monitor.running, false)
  await h.control.disableAll('Turned off in Settings.')
  assert.equal(signal.aborted, true)
  allow('session')
  await refused(pending, /turned off/)
  assert.deepEqual(h.control.enabledTabs(), [])
  assert.deepEqual(h.native.actions, [])
})

test('a one-time click rechecks its frame after approval and expires when the target changes', async t => {
  const h = await harness(t)
  h.native.list = [window('11', NOTEPAD, { x: 100, y: 100, width: 400, height: 300 })]
  h.answers.push('once')
  const shot = await h.control.handle('tab', 'screenshot', { target: '11' })
  h.host.approve = async () => { h.paint(0); return 'once' }
  await refused(h.control.handle('tab', 'click', { frameId: shot.frameId, x: 10, y: 20 }), /screen changed/)
  assert.deepEqual(h.native.actions, [])
  assert.equal(h.control.isEnabled('tab'), false)
})

test('a fresh one-time click can finish after the approval dialog has been open for 31 seconds', async t => {
  const h = await harness(t)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  h.native.list = [window('11', NOTEPAD, { x: 100, y: 100, width: 400, height: 300 })]
  h.answers.push('once')
  const shot = await h.control.handle('tab', 'screenshot', { target: '11' })
  h.host.approve = async () => { t.mock.timers.tick(31_000); return 'once' }
  await h.control.handle('tab', 'click', { frameId: shot.frameId, x: 10, y: 20 })
  assert.deepEqual(h.native.actions, ['click 110,120 left 1'])
})

test('denying first use prevents repeated prompts until manual activation', async t => {
  const h = await harness(t)
  await refused(h.control.handle('tab', 'windows', {}), /did not allow/)
  await refused(h.control.handle('tab', 'windows', {}), /turn on desktop control/i)
  assert.deepEqual(h.asked, ['open windows'])
  await h.control.enable('tab')
  assert.deepEqual((await h.control.handle('tab', 'windows', {})).windows, [])
})

test('the stop key silences further prompts for the stopped session until restart', async t => {
  const h = await harness(t)
  let stop!: () => void
  h.host.stopKey = (active, callback) => { if (active) stop = callback; return true }
  await h.control.enable('tab')
  stop()
  await h.control.register('tab') // Wait for the queued stop to finish.
  await refused(h.control.handle('tab', 'windows', {}), /turn on desktop control/i)
  assert.deepEqual(h.asked, [])
  await h.control.unregister('tab', 'Restarted.')
  await h.control.register('tab')
  h.answers.push('once')
  await h.control.handle('tab', 'windows', {})
  assert.deepEqual(h.asked, ['open windows'])
})

test('closing the helper request dismisses first-use approval without granting session access', async t => {
  const h = await harness(t)
  let show!: (signal: AbortSignal) => void
  const opened = new Promise<AbortSignal>(resolve => { show = resolve })
  h.host.approve = (_request, signal) => new Promise(resolve => {
    show(signal)
    signal.addEventListener('abort', () => resolve('session'), { once: true })
  })
  const client = new AbortController()
  const pending = h.control.handle('tab', 'windows', {}, client.signal)
  const dialog = await opened
  client.abort()
  assert.equal(dialog.aborted, true)
  await refused(pending, /request was canceled/)
  assert.equal(h.monitor.running, false)
  assert.equal(h.control.isEnabled('tab'), false)
})

test('manual activation waits until the previous owner releases the monitor and stop key', async t => {
  const h = await harness(t)
  await Promise.all([h.control.register('a'), h.control.register('b')])
  await h.control.enable('a')
  const waiting = h.control.enable('b')
  assert.deepEqual(h.control.view('b').queue, { state: 'waiting', position: 2 })
  assert.deepEqual(h.control.enabledTabs(), ['a'])
  await h.control.disable('a')
  await waiting
  assert.deepEqual(h.control.enabledTabs(), ['b'])
  assert.deepEqual(h.control.view('b').queue, { state: 'active', position: 1 })
})

test('a GUI reservation survives one-time access without granting or retaining desktop permissions', async t => {
  const h = await harness(t)
  const { control } = h
  await control.register('b')
  const first = await control.handle('tab', 'acquire', {})
  assert.equal(first.state, 'active')
  assert.deepEqual(await control.handle('tab', 'acquire', {}), first)
  assert.equal(control.isEnabled('tab'), false)
  assert.deepEqual(h.asked, [])
  const second = await control.handle('b', 'acquire', {})
  assert.equal(second.position, 2)
  h.answers.push('once')
  await control.handle('tab', 'windows', {})
  assert.equal(control.isEnabled('tab'), false)
  assert.deepEqual(await control.handle('b', 'acquire', { ticket: second.ticket }), second)
  await control.handle('tab', 'release', { ticket: first.ticket })
  assert.equal((await control.handle('b', 'acquire', { ticket: second.ticket })).state, 'active')
  assert.equal((await control.handle('b', 'release', { ticket: first.ticket })).released, false)
  assert.equal(control.view('b').queue?.state, 'active')
})

test('canceling a middle ticket preserves FIFO and a stale poll cannot rejoin', async t => {
  const { control } = await harness(t)
  await control.register('b')
  await control.register('c')
  await control.handle('tab', 'acquire', {})
  const b = await control.handle('b', 'acquire', {})
  assert.equal((await control.handle('c', 'acquire', {})).position, 3)
  await control.handle('b', 'cancel', {})
  await refused(control.handle('b', 'acquire', { ticket: b.ticket }), /ended/)
  assert.equal((await control.handle('c', 'acquire', {})).position, 2)
  await control.forget('tab')
  assert.equal((await control.handle('c', 'acquire', {})).state, 'active')
})

test('a failed poll at the front releases the ticket immediately and leaves the next waiter eligible', async t => {
  const { control, native } = await harness(t)
  await control.register('b')
  await control.register('c')
  await control.handle('tab', 'acquire', {})
  const b = await control.handle('b', 'acquire', {})
  const c = await control.handle('c', 'acquire', {})
  await control.handle('tab', 'release', {})
  native.desktopAvailable = async () => false
  await refused(control.handle('b', 'acquire', { ticket: b.ticket }), /unavailable/)
  assert.equal(control.view('b').queue, undefined)
  native.desktopAvailable = async () => true
  assert.equal((await control.handle('c', 'acquire', { ticket: c.ticket })).state, 'active')
})

test('repeated panel release and cancel do not block future requests', async t => {
  const { control } = await harness(t)
  await control.register('b')
  await control.handle('tab', 'acquire', {})
  await control.handle('b', 'acquire', {})
  await control.handle('b', 'cancel', {})
  await control.disable('b')
  assert.equal(control.view('b').promptsBlocked, false)
  await control.handle('tab', 'release', {})
  await control.disable('tab')
  assert.equal((await control.handle('tab', 'acquire', {})).state, 'active')
  await Promise.all([control.disable('tab'), control.disable('tab')])
  assert.equal(control.view('tab').promptsBlocked, false)
})

test('a long test can renew only its own turn and late cleanup is harmless after lock or replacement', async t => {
  const { control } = await harness(t)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const first = await control.handle('tab', 'acquire', {})
  const original = { ticket: first.ticket }
  t.mock.timers.tick(25 * 60_000)
  assert.deepEqual(await control.handle('tab', 'acquire', original), first)
  t.mock.timers.tick(10 * 60_000)
  await control.register('tab')
  assert.equal(control.view('tab').queue?.state, 'active')
  await control.disableAll('Screen locked.')
  assert.equal((await control.handle('tab', 'release', original)).released, false)
  await refused(control.handle('tab', 'acquire', original), /ended/)
  assert.equal(control.view('tab').queue, undefined)
  const next = await control.handle('tab', 'acquire', {})
  assert.equal((await control.handle('tab', 'release', original)).released, false)
  assert.deepEqual(await control.handle('tab', 'acquire', {}), next)
})

test('abandoned helper waits expire separately from idle reservations', async t => {
  const { control } = await harness(t)
  await control.register('b')
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  await control.handle('tab', 'acquire', {})
  await control.handle('b', 'acquire', {})
  t.mock.timers.tick(60_000)
  await control.register('b')
  assert.equal(control.view('b').queue, undefined)
  assert.equal(control.view('tab').queue?.state, 'active')
  t.mock.timers.tick(29 * 60_000)
  await control.register('tab')
  assert.equal(control.view('tab').queue, undefined)
})

test('stop key cancels queued actions before prompts without blocking shutdown', async t => {
  const h = await harness(t)
  let stop!: () => void
  h.host.stopKey = (active, callback) => { if (active) stop = callback; return true }
  await h.control.register('b')
  await h.control.handle('tab', 'acquire', {})
  const ended = refused(h.control.handle('b', 'windows', {}), /turned off/)
  assert.equal(h.control.view('b').queue?.state, 'waiting')
  stop()
  await ended
  assert.deepEqual(h.asked, [])
  assert.equal(h.control.view('b').queue, undefined)
  assert.equal(h.control.view('tab').queue, undefined)
  await refused(h.control.handle('b', 'acquire', {}), /turn on desktop control/i)
})

test('blocked windows are refused without asking; other apps need the person’s approval', async t => {
  const h = await harness(t)
  h.native.list = [
    window('1', OWN, { x: 0, y: 0, width: 300, height: 300 }),
    window('2', 'C:\\Windows\\System32\\cmd.exe', { x: 0, y: 0, width: 300, height: 300 }, { className: 'ConsoleWindowClass' }),
    window('3', 'C:\\Windows\\explorer.exe', { x: 0, y: 0, width: 300, height: 300 }, { className: 'CabinetWClass', title: 'Secret folder' }),
    window('4', NOTEPAD, { x: 0, y: 0, width: 300, height: 300 }),
  ]
  await h.control.enable('tab')
  for (const id of ['1', '2', '3']) await refused(h.control.handle('tab', 'screenshot', { target: id }), /never controlled|Terminals|File Explorer/)
  assert.deepEqual(h.asked, [])
  const listed = (await h.control.handle('tab', 'windows', {})).windows as Array<{ id: string; title: string; status: string }>
  assert.equal(listed.find(entry => entry.id === '3')!.title, '')
  assert.match(listed.find(entry => entry.id === '3')!.status, /^blocked/)
  assert.equal(listed.find(entry => entry.id === '4')!.status, 'needs approval')
  h.answers.push('deny')
  await refused(h.control.handle('tab', 'screenshot', { target: '4' }), /did not allow/)
  h.answers.push('once')
  await h.control.handle('tab', 'screenshot', { target: '4' })
  assert.deepEqual(h.control.view('tab').approvedApps, [])
  h.answers.push('session')
  const shot = await h.control.handle('tab', 'screenshot', { target: '4' })
  assert.deepEqual(h.control.view('tab').approvedApps.map(app => app.name), ['notepad'])
  assert.equal(await readFile(shot.path as string, 'utf8'), 'png')
  assert.deepEqual(h.asked, ['notepad', 'notepad', 'notepad'])
  // Approved for the session: no further prompt.
  await h.control.handle('tab', 'screenshot', { target: '4' })
  assert.equal(h.asked.length, 3)
})

test('a click lands on the mapped physical point of a fresh frame', async t => {
  const h = await harness(t)
  const frameId = await notepadReady(h)
  await h.control.handle('tab', 'click', { frameId, x: 10, y: 20 })
  await h.control.handle('tab', 'click', { frameId, x: 10, y: 20, button: 'right', double: true })
  assert.deepEqual(h.native.actions, ['click 110,120 left 1', 'click 110,120 right 2'])
  assert.equal(h.control.view('tab').log.at(-1)!.result, 'ok')
})

test('stale, unknown and changed frames are refused', async t => {
  const h = await harness(t)
  const frameId = await notepadReady(h)
  await refused(h.control.handle('tab', 'click', { frameId: 'f000000000000', x: 1, y: 1 }), /no longer kept/)
  await refused(h.control.handle('tab', 'click', { frameId: 'nope', x: 1, y: 1 }), /frameId/)
  // The pixels around the point changed (a dialog was drawn inside the window).
  h.paint(30)
  await refused(h.control.handle('tab', 'click', { frameId, x: 10, y: 20 }), /changed around that point/)
  h.paint(200)
  // The window moved.
  h.native.list[0]!.bounds = { x: 120, y: 100, width: 400, height: 300 }
  await refused(h.control.handle('tab', 'click', { frameId, x: 10, y: 20 }), /moved, resized or closed/)
  h.native.list[0]!.bounds = { x: 100, y: 100, width: 400, height: 300 }
  // The screen locked or changed: every frame from before is dropped.
  h.control.invalidateFrames()
  await refused(h.control.handle('tab', 'click', { frameId, x: 10, y: 20 }), /screen changed/)
  assert.deepEqual(h.native.actions, [])
})

test('a point covered by another app or a blocked window is refused', async t => {
  const h = await harness(t)
  const frameId = await notepadReady(h)
  h.native.list.unshift(window('9', 'C:\\Windows\\System32\\cmd.exe', { x: 100, y: 100, width: 50, height: 50 }, { className: 'ConsoleWindowClass' }))
  await refused(h.control.handle('tab', 'click', { frameId, x: 10, y: 10 }), /blocked window/)
  h.native.list[0] = window('8', 'C:\\Program Files\\Paint\\paint.exe', { x: 100, y: 100, width: 50, height: 50 })
  await refused(h.control.handle('tab', 'click', { frameId, x: 10, y: 10 }), /another app’s window/)
  // A click-through window (the on-screen banner) is not in the way.
  h.host.ownPid = 7
  h.native.list[0] = window('7', OWN, { x: 0, y: 0, width: 1000, height: 800 }, { clickThrough: true })
  await h.control.handle('tab', 'click', { frameId, x: 10, y: 10 })
  assert.deepEqual(h.native.actions, ['click 110,110 left 1'])
})

test('a click-through sibling can still paint over the target', async t => {
  const h = await harness(t)
  await notepadReady(h)
  h.native.list.unshift(window('12', NOTEPAD, h.native.list[0]!.bounds, { clickThrough: true, pid: 11 }))
  const shot = await h.control.handle('tab', 'screenshot', { target: '11' })
  assert.equal(shot.coverage, 'full')
  await refused(h.control.handle('tab', 'click', { frameId: shot.frameId, x: 20, y: 20 }), /hidden|painted|covered|masked/i)
  assert.deepEqual(h.native.actions, [])
})

test('a same-process focus change during the password check prevents keyboard dispatch', async t => {
  const h = await harness(t)
  const frameId = await notepadReady(h)
  h.native.focused = async () => {
    h.native.front = '12'
    h.native.list.unshift(window('12', NOTEPAD, h.native.list[0]!.bounds, { pid: 11 }))
    return { pid: 11, password: false, id: null }
  }
  await refused(h.control.handle('tab', 'type', { frameId, text: 'wrong document' }), /focused window|focus|screenshot/i)
  assert.deepEqual(h.native.actions, [])
})

test('a click goes only to the window the frame showed at that point, not to another window of the same app', async t => {
  const h = await harness(t)
  const frameId = await notepadReady(h)
  // Another Notepad document at the same bounds, in front, with identical pixels (its title bar and Close button).
  h.native.list.unshift(window('12', NOTEPAD, { x: 100, y: 100, width: 400, height: 300 }, { className: 'Notepad', pid: 11 }))
  await refused(h.control.handle('tab', 'click', { frameId, x: 380, y: 20 }), /different window/)
  await refused(h.control.handle('tab', 'drag', { frameId, x: 380, y: 20, toX: 10, toY: 10 }), /different window/)
  assert.deepEqual(h.native.actions, [])
})

test('a same-app sibling covering a window before capture is masked and cannot receive pointer actions', async t => {
  const h = await harness(t)
  await notepadReady(h)
  const target = h.native.list[0]!
  const overlap = { x: 300, y: 100, width: 300, height: 300 }
  let masks: DesktopRect[] = []
  h.host.capture = async (_, size, blank) => { masks = blank; return Buffer.alloc(size.width * size.height * 4, 200) }
  for (const pid of [11, 12]) {
    h.native.list = [window('12', NOTEPAD, overlap, { pid }), target]
    const shot = await h.control.handle('tab', 'screenshot', { target: target.id })
    assert.deepEqual(masks, [overlap])
    assert.equal(shot.coverage, 'partial')
    assert.equal(shot.maskedPixels, 200 * 300)
    assert.match(String(shot.hint), /focus/i)
    const hidden = { frameId: shot.frameId, x: 300, y: 100 }
    for (const command of ['click', 'move', 'scroll', 'drag']) {
      await refused(h.control.handle('tab', command, { ...hidden, dy: 1, toX: 50, toY: 100 }), /different window/)
    }
    await refused(h.control.handle('tab', 'drag', { ...hidden, x: 50, toX: 300, toY: 100 }), /different window/)
    assert.deepEqual(h.native.actions, [])
    await h.control.handle('tab', 'click', { ...hidden, x: 50 })
    assert.deepEqual(h.native.actions.splice(0), ['click 150,200 left 1'])
    // Reset the action limiter between the two instances.
    await h.control.disable('tab')
    await notepadReady(h)
  }
  h.native.list = [window('12', NOTEPAD, overlap), window('13', NOTEPAD, { ...overlap, x: 50 }), target]
  const shot = await h.control.handle('tab', 'screenshot', { target: target.id })
  assert.equal(shot.coverage, 'full')
  assert.equal(shot.maskedPixels, 400 * 300)
  await refused(h.control.handle('tab', 'click', { frameId: shot.frameId, x: 1, y: 1 }), /different window/)
  h.native.list = [target]
  await refused(h.control.handle('tab', 'key', { frameId: shot.frameId, chord: 'a' }), /completely covered/)
})

test('only a verified owner chain to the target admits a popup, including on final dispatch', async t => {
  const h = await harness(t)
  await notepadReady(h)
  const target = h.native.list[0]!
  const menu = window('20', NOTEPAD, { x: 150, y: 150, width: 80, height: 80 }, { pid: 11, owner: '21' })
  const dialog = window('21', NOTEPAD, { x: 150, y: 250, width: 80, height: 80 }, { pid: 11, owner: '11' })
  h.native.list = [menu, dialog, target]
  const shot = await h.control.handle('tab', 'screenshot', { target: target.id })
  assert.equal(shot.coverage, 'clear')
  const point = { frameId: shot.frameId, x: 80, y: 80 }
  await h.control.handle('tab', 'click', point)
  assert.deepEqual(h.native.actions.splice(0), ['click 180,180 left 1'])
  h.native.list = [menu, { ...dialog, owner: null }, target]
  await refused(h.control.handle('tab', 'click', point), /different window/)
  for (const extra of [{ owner: '20' }, { owner: '99' }, { pid: 22 }, { processCreated: '133700000000000002' },
    { processCreated: null }, { className: 'ConsoleWindowClass' }]) {
    h.native.list = [menu, { ...dialog, ...extra }, target]
    assert.equal((await h.control.handle('tab', 'screenshot', { target: '11' })).coverage, 'partial')
  }
  h.native.list = [{ ...menu, owner: '99' }, { ...target, owner: '99' }]
  assert.equal((await h.control.handle('tab', 'screenshot', { target: '11' })).coverage, 'partial')
  h.native.list = [{ ...menu, owner: '11', aumid: 'Test.App' }, { ...target, aumid: 'Test.App' }]
  h.answers.push('session')
  assert.equal((await h.control.handle('tab', 'screenshot', { target: '11' })).coverage, 'partial')
})

test('a recycled process or a sibling arriving during capture invalidates the window frame', async t => {
  const h = await harness(t)
  const frameId = await notepadReady(h)
  const target = h.native.list[0]!
  h.native.list = [{ ...target, processCreated: '133700000000000002' }]
  await refused(h.control.handle('tab', 'click', { frameId, x: 10, y: 20 }), /different window/)
  await refused(h.control.handle('tab', 'key', { frameId, chord: 'a' }), /keyboard focus moved/)
  assert.deepEqual(h.native.actions, [])
  const capture = h.host.capture
  h.host.capture = async (...args) => {
    h.native.list.unshift(window('12', NOTEPAD, target.bounds))
    return capture(...args)
  }
  await refused(h.control.handle('tab', 'screenshot', { target: '11' }), /changed during capture/)
})

test('window process metadata is withheld for blocked windows and blocked owners', async t => {
  const h = await harness(t)
  await notepadReady(h)
  const target = h.native.list[0]!
  h.native.list = [{ ...target, owner: '12' }, window('12', OWN, target.bounds)]
  const { windows } = await h.control.handle('tab', 'windows', {}) as { windows: Record<string, unknown>[] }
  assert.equal(windows[0]!.pid, 11)
  assert.equal(windows[0]!.owner, null)
  assert.equal(windows[0]!.processCreated, target.processCreated)
  for (const field of ['processCreated', 'pid', 'bounds', 'owner']) assert.equal(field in windows[1]!, false)
  h.native.list = [{ ...target, processCreated: '133700000000000002' }]
  await refused(h.control.handle('tab', 'focus', { windowId: target.id }), /run windows again/)
  await refused(h.control.handle('tab', 'screenshot', { target: target.id }), /run windows again/)
  assert.deepEqual(h.native.actions, [])
})

test('a window that opens during the last checks is caught right before the click or drag is sent', async t => {
  const h = await harness(t)
  const frameId = await notepadReady(h)
  const host = (h.control as unknown as { host: DesktopControlHost }).host
  const capture = host.capture
  const cover = window('12', NOTEPAD, { x: 100, y: 100, width: 400, height: 300 }, { className: 'Notepad', pid: 11 })
  // It opens while the pixels around the point are being compared, and shows the same pixels.
  host.capture = async (...args) => { h.native.list.unshift(cover); return capture(...args) }
  await refused(h.control.handle('tab', 'click', { frameId, x: 380, y: 20 }), /^The screen changed; take a new screenshot\.$/)
  host.capture = capture
  h.native.list.shift()
  // A window opens over only the drag's end during the capture.
  host.capture = async (...args) => { h.native.list.unshift(window('13', NOTEPAD, { x: 400, y: 300, width: 100, height: 100 }, { className: 'Notepad', pid: 11 })); return capture(...args) }
  await refused(h.control.handle('tab', 'drag', { frameId, x: 50, y: 50, toX: 350, toY: 250 }), /^The screen changed; take a new screenshot\.$/)
  host.capture = capture
  h.native.list.shift()
  // In a full-screen frame the drag ends on Paint; while Paint's approval is asked, a window opens over the drag's end.
  h.native.list.push(window('20', 'C:\\Program Files\\Paint\\paint.exe', { x: 600, y: 100, width: 300, height: 300 }))
  h.control.setFullScreen('tab', true)
  const shot = await h.control.handle('tab', 'screenshot', { target: 'screen' })
  host.approve = async () => {
    h.native.list.unshift(window('14', NOTEPAD, { x: 600, y: 100, width: 300, height: 300 }, { className: 'Notepad', pid: 11 }))
    return 'once'
  }
  await refused(h.control.handle('tab', 'drag', { frameId: shot.frameId, x: 150, y: 150, toX: 650, toY: 150 }), /^The screen changed; take a new screenshot\.$/)
  assert.deepEqual(h.native.actions.filter(action => !action.startsWith('focus')), [])
})

test('typing needs the frame’s app to have the keyboard focus and never goes into a password field', async t => {
  const h = await harness(t)
  const frameId = await notepadReady(h)
  h.native.focus_ = { pid: 11, password: true }
  await refused(h.control.handle('tab', 'type', { frameId, text: 'secret' }), /password field/)
  h.native.focus_ = { pid: 11, password: null }
  await refused(h.control.handle('tab', 'type', { frameId, text: 'secret' }), /password field/)
  h.native.focus_ = { pid: 99, password: false }
  await refused(h.control.handle('tab', 'type', { frameId, text: 'hello' }), /could not tell/)
  h.native.focus_ = { pid: 11, password: false }
  const text = 'x'.repeat(40)
  await h.control.handle('tab', 'type', { frameId, text })
  assert.deepEqual(h.native.actions, [`type ${'x'.repeat(32)}`, `type ${'x'.repeat(8)}`])
  h.native.list.push(window('12', 'C:\\Program Files\\Paint\\paint.exe', { x: 600, y: 100, width: 100, height: 100 }))
  h.native.front = '12'
  await refused(h.control.handle('tab', 'type', { frameId, text: 'hi' }), /another app/)
})

test('key chords that open launchers or press the app’s own shortcuts are refused', async t => {
  const h = await harness(t)
  const frameId = await notepadReady(h)
  for (const chord of ['win+r', 'ctrl+alt+h', 'ctrl+alt+shift+x', 'ctrl+escape']) {
    await assert.rejects(h.control.handle('tab', 'key', { frameId, chord }))
  }
  await h.control.handle('tab', 'key', { frameId, chord: 'ctrl+s' })
  assert.deepEqual(h.native.actions, ['key 17,83'])
})

const USER_FIELD = { pid: 11, password: false, id: '42.1' }
const PASSWORD_FIELD = { pid: 11, password: true, id: '42.2' }

/** After `type <separator>` is sent, the focus moves to `next` once `delay` ms have passed (the app was busy). */
function focusMovesAfter(h: Harness, separator: string, next: typeof USER_FIELD, delay: number): void {
  h.native.onType = () => {
    if (h.native.actions.at(-1) !== `type ${separator}`) return
    if (delay === 0) h.native.focus_ = next
    else setTimeout(() => { h.native.focus_ = next }, delay).unref()
  }
}

test('the focus is checked again after every Tab or Enter, and before every key, so nothing reaches a password field', async t => {
  const h = await harness(t)
  const frameId = await notepadReady(h)
  // Tab moves the focus from the user name to the password field, at once or after the app was busy for a while.
  for (const delay of [0, 150, 600]) {
    h.native.focus_ = USER_FIELD
    focusMovesAfter(h, '\t', PASSWORD_FIELD, delay)
    await refused(h.control.handle('tab', 'type', { frameId, text: 'alice\thunter2' }), /password field/)
    assert.deepEqual(h.native.actions, ['type alice', 'type \t'])
    h.native.actions.length = 0
  }
  h.native.onType = null
  h.native.focus_ = PASSWORD_FIELD
  // Single keys, with or without Shift, and pasting are refused in a password field too.
  for (const chord of ['h', 'shift+u', '2', 'ctrl+v']) await refused(h.control.handle('tab', 'key', { frameId, chord }), /password field/)
  assert.deepEqual(h.native.actions, [])
})

test('typing stops after a Tab or Enter when the app does not show that it moved the focus', async t => {
  const h = await harness(t)
  const frameId = await notepadReady(h)
  // Enter, in any control: a two-step sign-in's next page, or a page's own Enter handler (even on a document body),
  // may focus a password field at any time later.
  h.native.focus_ = USER_FIELD
  focusMovesAfter(h, '\n', PASSWORD_FIELD, 3000)
  const enter = await h.control.handle('tab', 'type', { frameId, text: 'alice@example.com\nhunter2' })
  assert.deepEqual({ done: enter.done, typed: enter.typed, remaining: enter.remaining }, { done: false, typed: 18, remaining: 7 })
  assert.deepEqual(h.native.actions, ['type alice@example.com', 'type \n'])
  assert.match(h.control.view('tab').log.at(-1)!.message, /Typed 18 of 25 characters; stopped after a Tab or Enter/)
  h.native.actions.length = 0
  // A Tab that the app hasn't acted on within a second.
  focusMovesAfter(h, '\t', PASSWORD_FIELD, 3000)
  const tab = await h.control.handle('tab', 'type', { frameId, text: 'alice\thunter2' })
  assert.equal(tab.done, false)
  assert.deepEqual(h.native.actions, ['type alice', 'type \t'])
  h.native.actions.length = 0
  // Typing stops after Enter even when the focus visibly moved to an ordinary field.
  h.native.focus_ = USER_FIELD
  focusMovesAfter(h, '\n', { ...USER_FIELD, id: '42.3' }, 0)
  assert.equal((await h.control.handle('tab', 'type', { frameId, text: 'line one\nline two' })).done, false)
  assert.deepEqual(h.native.actions, ['type line one', 'type \n'])
  h.native.onType = null
})

test('keys go only to the window the frame showed, not to a new dialog of the same app', async t => {
  const h = await harness(t)
  const frameId = await notepadReady(h)
  h.native.list.unshift(window('12', NOTEPAD, { x: 200, y: 200, width: 200, height: 100 }, { className: '#32770', title: 'Save changes?' }))
  h.native.front = '12'
  h.native.focus_ = { pid: 12, password: false }
  await refused(h.control.handle('tab', 'key', { frameId, chord: 'enter' }), /focus moved/)
  await refused(h.control.handle('tab', 'type', { frameId, text: 'x' }), /focus moved/)
  assert.deepEqual(h.native.actions, [])
})

test('turning control off cancels an action that is still being checked', async t => {
  const h = await harness(t)
  const frameId = await notepadReady(h)
  const host = (h.control as unknown as { host: DesktopControlHost }).host
  const capture = host.capture
  let release!: () => void
  let capturing!: () => void
  const started = new Promise<void>(resolve => { capturing = resolve })
  host.capture = (...args) => { capturing(); return new Promise(resolve => { release = () => resolve(capture(...args)) }) }
  const click = h.control.handle('tab', 'click', { frameId, x: 10, y: 20 })
  await started
  await h.control.disableAll('Stopped with the stop key.')
  release()
  await refused(click, /turned off/)
  assert.deepEqual(h.native.actions, [])
})

test('a stop while typing waits for the focus to move after a Tab ends the request at once', async t => {
  const h = await harness(t)
  const frameId = await notepadReady(h)
  // The app never acts on the Tab, so typing would wait up to a second for the focus to move.
  h.native.focus_ = USER_FIELD
  let tabSent!: () => void
  const waiting = new Promise<void>(resolve => { tabSent = resolve })
  h.native.onType = () => { if (h.native.actions.at(-1) === 'type \t') tabSent() }
  let looks = 0
  const focused = h.native.focused.bind(h.native)
  h.native.focused = () => { looks++; return focused() }
  // The request ends by being refused while control is being turned off, which can be before the turn-off below has
  // returned. So the refusal is awaited from the start: a rejection nobody is waiting for yet fails the test by itself.
  const ended = refused(h.control.handle('tab', 'type', { frameId, text: 'alice\thunter2' }), /turned off/)
  await waiting
  await h.control.disableAll('Stopped with the stop key.')
  // Counted, not timed: once control is off, the request must end at its next look at the focus without looking again,
  // however slow the machine is. Left to run, it would look every few milliseconds for the rest of the second.
  const looksWhenOff = looks
  await ended
  assert.equal(looks, looksWhenOff, 'the request did not look at the focus again after control was turned off')
  assert.deepEqual(h.native.actions, ['type alice', 'type \t'])
})

test('simultaneous toolbar activations can cancel the waiter without stopping the owner', async t => {
  const h = await harness(t)
  await Promise.all([h.control.register('a'), h.control.register('b')])
  const first = h.control.enable('a')
  const canceled = h.control.enable('b')
  await first
  await h.control.disable('b')
  await canceled
  assert.deepEqual(h.control.enabledTabs(), ['a'])
})

test('control turns off if the input monitor stops by itself', async t => {
  const h = await harness(t)
  await h.control.enable('tab')
  h.monitor.crash()
  // The crash queued the turn-off; on/off changes run in order, so this waits for it to finish (and finds nothing left).
  await h.control.disableAll('Not reached.')
  assert.deepEqual(h.control.enabledTabs(), [])
  assert.match(h.control.view('tab').log.at(-1)!.message, /could not keep watching/)
})

test('the person’s own input pauses control, and recent input defers an action', async t => {
  const h = await harness(t)
  const frameId = await notepadReady(h)
  h.monitor.userInput()
  await refused(h.control.handle('tab', 'click', { frameId, x: 10, y: 10 }), /using the mouse or keyboard/)
  h.monitor.lastAt = 0
  h.native.onType = () => h.monitor.userInput(0)
  await refused(h.control.handle('tab', 'type', { frameId, text: 'y'.repeat(70) }), /during the action/)
  assert.equal(h.control.view('tab').paused, true)
  assert.deepEqual(h.overlay.at(-1), { active: true, paused: true })
  assert.equal(h.native.actions.length, 1)
  await refused(h.control.handle('tab', 'click', { frameId, x: 10, y: 10 }), /paused/)
  h.control.resume('tab')
  h.native.onType = null
  assert.equal(h.control.view('tab').paused, false)
})

test('a full-screen capture needs its own grant and paints over blocked windows', async t => {
  const h = await harness(t)
  let blanked: DesktopRect[] = []
  ;(h.control as unknown as { host: DesktopControlHost }).host.capture = async (_bounds, size, blank) => { blanked = blank; return Buffer.alloc(size.width * size.height * 4) }
  h.native.list = [
    window('2', 'C:\\Windows\\System32\\cmd.exe', { x: 10, y: 10, width: 300, height: 200 }, { className: 'ConsoleWindowClass' }),
    window('4', NOTEPAD, { x: 0, y: 0, width: 500, height: 500 }),
  ]
  await h.control.enable('tab')
  await refused(h.control.handle('tab', 'screenshot', { target: 'screen' }), /full-screen/)
  h.answers.push('session')
  const shot = await h.control.handle('tab', 'screenshot', { target: 'screen' })
  assert.equal(shot.kind, 'screen')
  assert.deepEqual(blanked, [{ x: 10, y: 10, width: 300, height: 200 }])
  assert.equal(h.control.view('tab').fullScreen, true)
  await refused(h.control.handle('tab', 'screenshot', { target: 'screen:4' }), /no display 4/)
})

test('a full-screen capture paints over blocked windows that opened while the person answered', async t => {
  const h = await harness(t)
  let blanked: DesktopRect[] = []
  const host = (h.control as unknown as { host: DesktopControlHost }).host
  host.capture = async (_bounds, size, blank) => { blanked = blank; return Buffer.alloc(size.width * size.height * 4) }
  host.approve = async () => {
    h.native.list.unshift(window('5', 'C:\\Windows\\System32\\CredentialUIBroker.exe', { x: 50, y: 50, width: 200, height: 150 }))
    return 'once'
  }
  h.native.list = [window('4', NOTEPAD, { x: 0, y: 0, width: 500, height: 500 })]
  await h.control.enable('tab')
  await h.control.handle('tab', 'screenshot', { target: 'screen' })
  assert.deepEqual(blanked, [{ x: 50, y: 50, width: 200, height: 150 }])
})

const EXPLORER = 'C:\\Windows\\explorer.exe'
const SCREEN = { x: 0, y: 0, width: 1000, height: 800 }

test('a full-screen capture shows an opaque app in front of the desktop, and keeps the desktop painted', async t => {
  const h = await harness(t)
  let blanked: DesktopRect[] = []
  h.host.capture = async (_bounds, size, blank) => { blanked = blank; return Buffer.alloc(size.width * size.height * 4) }
  const inPaint = (x: number, y: number): boolean => blanked.some(rect => x >= rect.x && y >= rect.y && x < rect.x + rect.width && y < rect.y + rect.height)
  // Explorer owns the desktop window, which is as large as the screen and behind everything.
  h.native.list = [window('4', NOTEPAD, { x: 100, y: 100, width: 400, height: 300 }, { opaque: true }), window('1', EXPLORER, SCREEN, { className: 'Progman', opaque: true })]
  await h.control.enable('tab')
  h.control.setFullScreen('tab', true)
  await h.control.handle('tab', 'screenshot', { target: 'screen' })
  assert.equal(inPaint(300, 250), false, 'Notepad is shown')
  assert.equal(inPaint(50, 50), true, 'the desktop is not')
  assert.equal(inPaint(100, 100), true, 'nor what shows through a rounded corner')

  // The same app, not proven opaque (translucent, shaped, or unknown): the desktop behind it stays painted, over it too.
  for (const extra of [{ opaque: false }, {}]) {
    h.native.list[0] = window('4', NOTEPAD, { x: 100, y: 100, width: 400, height: 300 }, extra)
    await h.control.handle('tab', 'screenshot', { target: 'screen' })
    assert.deepEqual(blanked, [SCREEN])
  }
})

test('a point that the screenshot painted over cannot be clicked, even on an allowed window', async t => {
  const h = await harness(t)
  // A translucent app over the desktop: its window is hit, but the screenshot showed paint there.
  h.native.list = [window('4', NOTEPAD, { x: 100, y: 100, width: 400, height: 300 }, { opaque: false }), window('1', EXPLORER, SCREEN, { className: 'Progman', opaque: true })]
  await h.control.enable('tab')
  h.control.setFullScreen('tab', true)
  const shot = await h.control.handle('tab', 'screenshot', { target: 'screen' })
  h.asked.length = 0
  await refused(h.control.handle('tab', 'click', { frameId: shot.frameId, x: 300, y: 250 }), /painted over in the screenshot/)
  await refused(h.control.handle('tab', 'move', { frameId: shot.frameId, x: 300, y: 250 }), /painted over in the screenshot/)
  assert.deepEqual(h.asked, [], 'the person is not asked about an app for an action that is refused anyway')
  assert.deepEqual(h.control.view('tab').approvedApps, [], 'and no grant is left behind')
  assert.deepEqual(h.native.actions.filter(action => !action.startsWith('focus')), [])
})

test('paint that moved near the point is a changed screen, though painted pixels always look the same', async t => {
  const h = await harness(t)
  const notepad = window('4', NOTEPAD, { x: 100, y: 100, width: 400, height: 300 }, { opaque: true })
  h.native.list = [notepad, window('1', EXPLORER, SCREEN, { className: 'Progman', opaque: true })]
  await h.control.enable('tab')
  h.control.setFullScreen('tab', true)
  h.answers.push('session')
  const shot = await h.control.handle('tab', 'screenshot', { target: 'screen' })
  // Near Notepad's left edge the patch reaches the painted desktop. Clicking there is fine while nothing moved.
  await h.control.handle('tab', 'click', { frameId: shot.frameId, x: 110, y: 250 })
  assert.deepEqual(h.native.actions.filter(action => !action.startsWith('focus')), ['click 110,250 left 1'])
  h.native.actions.length = 0
  // The desktop window goes (Explorer restarts): what was paint beside the point is now live pixels. The capture
  // returns the same bytes either way, so only the paint tells.
  h.native.list = [notepad]
  await refused(h.control.handle('tab', 'click', { frameId: shot.frameId, x: 110, y: 250 }), /screen changed around that point/)
  assert.deepEqual(h.native.actions.filter(action => !action.startsWith('focus')), [])
})

test('a drag from a window screenshot cannot end on another app’s window that the screenshot painted over', async t => {
  const h = await harness(t)
  const paint = window('20', 'C:\\Program Files\\Paint\\paint.exe', { x: 300, y: 200, width: 150, height: 150 }, { opaque: true })
  h.native.list = [paint, window('11', NOTEPAD, { x: 100, y: 100, width: 400, height: 300 }, { className: 'Notepad', opaque: true })]
  h.native.front = '11'
  await h.control.enable('tab')
  h.answers.push('session', 'session')
  const shot = await h.control.handle('tab', 'screenshot', { target: '11' })
  h.native.actions.length = 0
  await refused(h.control.handle('tab', 'drag', { frameId: shot.frameId, x: 50, y: 50, toX: 250, toY: 150 }), /would end on another app’s window \(Paint\)|would end on another app’s window/)
  assert.deepEqual(h.asked.filter(app => /paint/i.test(app)), [], 'Paint is not even asked about')
  assert.deepEqual(h.native.actions.filter(action => !action.startsWith('focus')), [])
  // The same drag ending on Notepad itself goes through.
  await h.control.handle('tab', 'drag', { frameId: shot.frameId, x: 50, y: 50, toX: 100, toY: 250 })
  assert.deepEqual(h.native.actions.filter(action => !action.startsWith('focus')), ['drag 150,150 200,350'])
})

test('a dialog that opens while the person is asked about the app a drag ends on stops the drag', async t => {
  const h = await harness(t)
  const notepad = window('4', NOTEPAD, { x: 100, y: 100, width: 300, height: 300 }, { opaque: true })
  const paint = window('20', 'C:\\Program Files\\Paint\\paint.exe', { x: 500, y: 100, width: 300, height: 300 }, { opaque: true })
  h.native.list = [notepad, paint]
  await h.control.enable('tab')
  h.control.setFullScreen('tab', true)
  const shot = await h.control.handle('tab', 'screenshot', { target: 'screen' })
  // Notepad is approved for the session; Paint is asked about when the drag is sent. While the person answers, the
  // pixels change (a dialog inside a window that did not move).
  h.answers.push('session')
  await h.control.handle('tab', 'move', { frameId: shot.frameId, x: 200, y: 200 })
  h.native.actions.length = 0
  h.host.approve = async () => { h.paint(40); return 'once' }
  await refused(h.control.handle('tab', 'drag', { frameId: shot.frameId, x: 200, y: 200, toX: 600, toY: 200 }), /screen changed/)
  assert.deepEqual(h.native.actions.filter(action => !action.startsWith('focus')), [])
})

test('this app’s own windows are blocked by process, not only by path', async t => {
  const h = await harness(t)
  h.host.ownPid = 77
  h.native.list = [window('30', 'X:\\linked\\Copilot CLI Desktop.exe', { x: 0, y: 0, width: 400, height: 300 }, { pid: 77 })]
  await h.control.enable('tab')
  await refused(h.control.handle('tab', 'screenshot', { target: '30' }), /Copilot CLI Desktop|this app|blocked/i)
  assert.deepEqual(h.asked, [])
})

function post(port: number, path: string, headers: Record<string, string>, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', ...headers } }, response => {
      const chunks: Buffer[] = []
      response.on('data', chunk => chunks.push(chunk as Buffer))
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

test('the loopback endpoint needs the session’s token and refuses browser-originated requests', async t => {
  const h = await harness(t)
  await h.control.enable('tab')
  const { port, token } = JSON.parse(await readFile(desktopControlStatePath(h.folder), 'utf8')) as { port: number; token: string }
  assert.equal((await post(port, '/desktop/status', { authorization: `Bearer ${token}`, origin: 'https://example.com' }, '{}')).status, 403)
  assert.equal((await post(port, '/desktop/status', { authorization: `Bearer ${'0'.repeat(64)}` }, '{}')).status, 401)
  const ok = await post(port, '/desktop/status', { authorization: `Bearer ${token}` }, '{}')
  assert.equal(ok.status, 200)
  assert.equal(JSON.parse(ok.body).enabled, true)
  assert.equal((await post(port, '/desktop/nope', { authorization: `Bearer ${token}` }, '{}')).status, 404)
  await h.control.disable('tab')
  assert.equal((await post(port, '/desktop/status', { authorization: `Bearer ${token}` }, '{}')).status, 401)
})

test('screen-frame keyboardTarget enforces display containment, layout provenance, paint masks, and opaque occlusion while allowing negative coordinates and opaque foreground over blocked desktop', async t => {
  const h = await harness(t)
  await h.control.enable('tab')
  h.control.setFullScreen('tab', true)

  // 1. Negative display coordinates + blocked desktop behind opaque foreground -> PASSES!
  const negScreen = { x: -1920, y: -200, width: 1920, height: 1080 }
  h.host.displays = () => [{ id: 2, bounds: negScreen, scaleFactor: 1, primary: true }]
  h.native.list = [
    window('11', NOTEPAD, { x: -1500, y: 0, width: 400, height: 300 }, { className: 'Notepad', opaque: true }),
    window('1', EXPLORER, negScreen, { className: 'Progman', opaque: true }),
  ]
  h.native.front = '11'
  h.native.focus_ = { pid: 11, password: false }
  h.answers.push('session')
  const negShot = await h.control.handle('tab', 'screenshot', { target: 'screen' })
  await h.control.handle('tab', 'type', { frameId: negShot.frameId, text: 'hello' })
  await h.control.handle('tab', 'key', { frameId: negShot.frameId, chord: 'ctrl+s' })
  assert.deepEqual(h.native.actions.filter(a => !a.startsWith('focus')), ['type hello', 'key 17,83'])
  h.native.actions.length = 0

  // 2. Unseen modal dialog of the same app opened after screen capture -> REFUSED 409!
  h.native.list.unshift(window('12', NOTEPAD, { x: -1400, y: 50, width: 200, height: 120 }, { className: '#32770', opaque: true }))
  h.native.front = '12'
  h.native.focus_ = { pid: 12, password: false }
  await assert.rejects(
    h.control.handle('tab', 'key', { frameId: negShot.frameId, chord: 'enter' }),
    (err: unknown) => err instanceof DesktopControlError && err.status === 409 && /opened, moved or resized/.test(err.message),
  )
  assert.deepEqual(h.native.actions, [])

  // 3. Window straddling display boundary on screen frame -> REFUSED 409 instructing to take a window screenshot!
  h.host.displays = () => [{ id: 1, bounds: SCREEN, scaleFactor: 1, primary: true }]
  h.native.list = [window('11', NOTEPAD, { x: 800, y: 100, width: 400, height: 300 }, { className: 'Notepad', opaque: true })]
  h.native.front = '11'
  h.native.focus_ = { pid: 11, password: false }
  const straddleShot = await h.control.handle('tab', 'screenshot', { target: 'screen' })
  await assert.rejects(
    h.control.handle('tab', 'type', { frameId: straddleShot.frameId, text: 'abc' }),
    (err: unknown) => err instanceof DesktopControlError && err.status === 409 && /not fully inside the captured display.*screenshot of that window/i.test(err.message),
  )
  assert.deepEqual(h.native.actions, [])

  // 4. Non-opaque foreground over blocked desktop (painted over in screen capture) -> REFUSED 403 before app prompt!
  const calc = 'C:\\Windows\\System32\\calc.exe'
  h.native.list = [
    window('21', calc, { x: 100, y: 100, width: 400, height: 300 }, { opaque: false }),
    window('1', EXPLORER, SCREEN, { className: 'Progman', opaque: true }),
  ]
  h.native.front = '21'
  h.native.focus_ = { pid: 21, password: false }
  const paintedShot = await h.control.handle('tab', 'screenshot', { target: 'screen' })
  h.asked.length = 0
  await assert.rejects(
    h.control.handle('tab', 'type', { frameId: paintedShot.frameId, text: '123' }),
    (err: unknown) => err instanceof DesktopControlError && err.status === 403 && /painted over in the screenshot.*screenshot of the window itself/i.test(err.message),
  )
  assert.deepEqual(h.asked, [], 'refused before prompting to approve calc')
  assert.deepEqual(h.native.actions, [])

  // 5. Foreground window completely occluded at capture time by an earlier opaque window -> REFUSED 409!
  h.native.list = [
    window('20', 'C:\\Program Files\\Paint\\paint.exe', { x: 50, y: 50, width: 500, height: 500 }, { opaque: true }),
    window('11', NOTEPAD, { x: 100, y: 100, width: 300, height: 200 }, { className: 'Notepad', opaque: true }),
  ]
  h.native.front = '20'
  const occludedShot = await h.control.handle('tab', 'screenshot', { target: 'screen' })
  // Notepad comes to foreground without moving after the screenshot was taken, but it was 100% hidden behind Paint in the screenshot:
  h.native.front = '11'
  h.native.focus_ = { pid: 11, password: false }
  await assert.rejects(
    h.control.handle('tab', 'key', { frameId: occludedShot.frameId, chord: 'ctrl+a' }),
    (err: unknown) => err instanceof DesktopControlError && err.status === 409 && /completely covered in the screenshot/.test(err.message),
  )
  assert.deepEqual(h.native.actions, [])
})
