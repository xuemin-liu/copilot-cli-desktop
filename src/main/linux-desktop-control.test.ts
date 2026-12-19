import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { desktopControlStatePath } from './desktop-control.js'
import { DesktopControlError } from './desktop-endpoint.js'
import { LinuxDesktopControl, prepareLinuxDesktopSession } from './linux-desktop-control.js'
import type { VirtualDisplay } from './linux-gui-worker.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function display(): VirtualDisplay & { interrupted: number; stopped: number } {
  return {
    interrupted: 0, stopped: 0,
    interrupt() { this.interrupted++ },
    async stop() { this.stopped++ },
    async request(command) {
      return command === 'screenshot'
        ? { preview: 'AAAA', frameId: 'shot', path: '/ignored' }
        : { done: true }
    },
  }
}

async function setup(t: TestContext, start: (lost: () => void) => Promise<VirtualDisplay> = async () => display()) {
  const root = await mkdtemp(join(tmpdir(), 'virtual-display-'))
  const host = { sessionRefusal: (_id: string): string | null => null, changed() {}, log() {}, locked: () => false }
  const control = new LinuxDesktopControl(host, start)
  const path = (id: string) => desktopControlStatePath(join(root, id))
  const state = async (id: string) => JSON.parse(await readFile(path(id), 'utf8')) as { port: number; token: string }
  const handle = (command: string, body = {}, id = 'a') => control.handle(id, command, body, new AbortController().signal)
  t.after(async () => {
    await control.dispose()
    await rm(root, { recursive: true, force: true })
  })
  for (const id of ['a', 'b']) await control.register(id, join(root, id))
  return { root, host, control, path, state, handle }
}

test('the helper is local to this CLI process and does not replace the session display', async t => {
  const { root, path } = await setup(t)
  const env = await prepareLinuxDesktopSession(join(root, 'a'), { DISPLAY: ':81', WAYLAND_DISPLAY: 'wayland-1' })
  assert.equal(env.DISPLAY, ':81')
  assert.equal(env.WAYLAND_DISPLAY, 'wayland-1')
  assert.equal(env.COPILOT_DESKTOP_CONTROL_STATE, path('a'))
  assert.equal(existsSync(path('a')), false)
  assert.match(await readFile(env.COPILOT_DESKTOP_CONTROL_HELPER!, 'utf8'), /pidfd_open/)
  assert.match(await readFile(join(root, 'a', '.github/instructions/desktop.instructions.md'), 'utf8'), /run --/)
})

test('different tokens on one endpoint select independent tabs and expire at Stop', async t => {
  const { control, state, path } = await setup(t)
  await Promise.all([control.enable('a'), control.enable('b')])
  const a = await state('a'), b = await state('b')
  assert.equal(a.port, b.port)
  assert.notEqual(a.token, b.token)
  const send = (token: string, command: string, extra = {}) => fetch('http://127.0.0.1:' + a.port + '/desktop/' + command, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...extra }, body: '{}',
  })
  assert.equal((await send('wrong', 'windows')).status, 401)
  assert.equal((await send(a.token, 'status', { origin: 'https://example.com' })).status, 403)
  assert.equal((await send(a.token, 'run')).status, 404)
  assert.equal((await send(a.token, 'enable')).status, 404)
  assert.deepEqual(await (await send(a.token, 'screenshot')).json(), { frameId: 'shot', path: '/ignored' })
  assert.equal(control.preview('a', 'shot'), 'data:image/png;base64,AAAA')
  assert.equal(control.preview('b', 'shot'), null)
  assert.equal(control.preview('a', 'stale'), null)
  assert.doesNotMatch(JSON.stringify(control.view('a')), /base64|AAAA/)
  await control.disable('a')
  assert.equal(control.preview('a', 'shot'), null)
  assert.equal(existsSync(path('a')), false)
  assert.equal((await send(a.token, 'status')).status, 401)
  assert.equal((await send(b.token, 'status')).status, 200)
  await control.enable('a')
  assert.notEqual((await state('a')).token, a.token)
  assert.equal((await send(a.token, 'windows')).status, 401)
})

test('inputs require fresh single-use frames scoped to one enabled tab', async t => {
  const { control, handle, host } = await setup(t)
  await assert.rejects(handle('status'), /Start the virtual display/)
  await control.enable('a')
  await control.enable('b')
  const frame = { frameId: 'shot', text: 'private test data' }
  await handle('screenshot')
  await assert.rejects(handle('type', frame, 'b'), /fresh screenshot/)
  await handle('type', frame)
  await assert.rejects(handle('type', frame), /fresh screenshot/)
  assert.doesNotMatch(JSON.stringify(control.view('a').log), /private test data/)
  await handle('screenshot')
  control.pause('a')
  assert.equal((await handle('status')).paused, true)
  await assert.rejects(handle('windows'), /paused/)
  control.resume('a')
  await assert.rejects(handle('click', frame), /fresh screenshot/)
  host.locked = () => true
  assert.equal(control.preview('a', 'shot'), null)
  await assert.rejects(handle('screenshot'), /unavailable/)
  host.locked = () => false
  host.sessionRefusal = () => 'No shell access'
  await assert.rejects(handle('status'), /No shell access/)
  assert.equal(control.preview('a', 'shot'), null)
})

test('Pause then Resume discards a racing frame without blocking another tab', async t => {
  const first = display()
  const frames = deferred<Record<string, unknown>>()
  first.request = async () => frames.promise
  const queue = [first, display()]
  const { control, handle } = await setup(t, async () => queue.shift()!)
  await control.enable('a')
  await control.enable('b')
  const pending = handle('screenshot')
  await assert.rejects(handle('windows'), /Another action/)
  assert.equal((await handle('windows', {}, 'b')).done, true)
  control.pause('a')
  control.resume('a')
  assert.equal(first.interrupted, 1)
  frames.resolve({ frameId: 'late', preview: 'AAAA' })
  await assert.rejects(pending, /interrupted/)
  assert.equal(control.preview('a', 'late'), null)
  await assert.rejects(handle('click', { frameId: 'late' }), /fresh screenshot/)
})

test('closing during startup never publishes a credential and stops the worker once', async t => {
  const startup = deferred<VirtualDisplay>()
  const worker = display()
  const { control, path } = await setup(t, () => startup.promise)
  const pending = control.enable('a')
  const closing = control.forget('a')
  startup.resolve(worker)
  await assert.rejects(pending, /unavailable/)
  await closing
  assert.equal(control.isRegistered('a'), false)
  assert.equal(worker.stopped, 1)
  assert.equal(existsSync(path('a')), false)
})

test('missing dependencies, unexpected exit, revocation and shutdown fail closed', async t => {
  let onExit = () => {}
  let attempts = 0
  const { control, path, state } = await setup(t, async lost => {
    if (++attempts === 1) throw new DesktopControlError('Install Xvfb')
    onExit = lost
    return display()
  })
  await assert.rejects(control.enable('a'), /Install Xvfb/)
  assert.equal(existsSync(path('a')), false)
  await control.enable('a')
  const old = await state('a')
  onExit()
  assert.equal(control.view('a').enabled, false)
  assert.equal(control.tokenTab('Bearer ' + old.token), null)
  await control.disableAll('Off')
  assert.equal(existsSync(path('a')), false)
  await control.enable('a')
  await control.enable('b')
  onExit()
  assert.equal(control.view('a').enabled, true)
  await control.dispose()
  assert.equal(control.isRegistered('a'), false)
  assert.equal(existsSync(path('a')), false)
  assert.equal(existsSync(path('b')), false)
})
