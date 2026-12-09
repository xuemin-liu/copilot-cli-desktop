import assert from 'node:assert/strict'
import test from 'node:test'
import { BrowserRecorder, RuntimeHolds, type RecorderTransport } from './browser-recorder.js'

const recorded = (): { sent: string[]; holds: RuntimeHolds } => {
  const sent: string[] = []
  return { sent, holds: new RuntimeHolds(async (method, sessionId) => { sent.push(`${method} ${sessionId ?? 'page'}`) }) }
}

test('Runtime stays enabled while any recorder holds it on a session', async () => {
  const { sent, holds } = recorded()
  const first = await holds.take(undefined)
  const second = await holds.take(undefined)
  const frame = await holds.take('frame')
  assert.deepEqual(sent, ['Runtime.enable page', 'Runtime.enable frame'])
  // An old recorder's late teardown releases only its own hold, and only once.
  await first()
  await first()
  assert.equal(holds.count(undefined), 1)
  assert.deepEqual(sent, ['Runtime.enable page', 'Runtime.enable frame'])
  await second()
  assert.deepEqual(sent, ['Runtime.enable page', 'Runtime.enable frame', 'Runtime.disable page'])
  holds.forget('frame')
  await frame()
  assert.equal(sent.length, 3, 'a detached session sends nothing')
})

test('a release from before the debugger reconnected leaves the new connection\'s holds alone', async () => {
  const { sent, holds } = recorded()
  const old = await holds.take(undefined)
  holds.clear()
  const replacement = await holds.take(undefined)
  assert.deepEqual(sent, ['Runtime.enable page', 'Runtime.enable page'])
  await old()
  assert.equal(holds.count(undefined), 1)
  assert.equal(sent.length, 2, 'the stale release sends nothing')
  await replacement()
  assert.equal(sent.at(-1), 'Runtime.disable page')
})

test('a failed Runtime.enable fails every holder waiting on it and takes no hold', async () => {
  let fail = true
  const sent: string[] = []
  let reject: (error: Error) => void = () => {}
  const holds = new RuntimeHolds(method => {
    sent.push(method)
    if (!fail) return Promise.resolve()
    return new Promise((_resolve, rejectEnable) => { reject = rejectEnable })
  })
  const first = holds.take(undefined)
  const joined = holds.take(undefined)
  reject(new Error('closed'))
  await assert.rejects(first, /closed/)
  await assert.rejects(joined, /closed/)
  assert.equal(holds.count(undefined), 0)
  fail = false
  const release = await holds.take(undefined)
  assert.deepEqual(sent, ['Runtime.enable', 'Runtime.enable'])
  await release()
  assert.deepEqual(sent, ['Runtime.enable', 'Runtime.enable', 'Runtime.disable'])
})

test('a failed enable from before a reconnect does not end the new connection\'s holds', async () => {
  let reject: (error: Error) => void = () => {}
  let pending = true
  const sent: string[] = []
  const holds = new RuntimeHolds(method => {
    sent.push(method)
    if (!pending) return Promise.resolve()
    pending = false
    return new Promise((_resolve, rejectEnable) => { reject = rejectEnable })
  })
  const stale = holds.take(undefined)
  holds.clear()
  const replacement = await holds.take(undefined)
  reject(new Error('detached'))
  await assert.rejects(stale, /detached/)
  assert.equal(holds.count(undefined), 1)
  await replacement()
  assert.deepEqual(sent, ['Runtime.enable', 'Runtime.enable', 'Runtime.disable'])
})

test('an install interrupted by a reconnect leaves the reinstall on the new connection alone', async () => {
  const events: string[] = []
  let holds = 0
  let failFirstBinding: (error: Error) => void = () => {}
  let bindings = 0
  const transport: RecorderTransport = {
    attach: async () => {},
    sessions: () => [],
    runtime: async () => { const hold = ++holds; return async () => { events.push(`release ${hold}`) } },
    send: async (_pageId, method) => {
      if (method === 'Runtime.addBinding' && ++bindings === 1) return new Promise((_resolve, reject) => { failFirstBinding = reject })
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: `script ${bindings}` }
      return {}
    },
  }
  const recorder = new BrowserRecorder(transport, { includeText: false, labels: true })
  const starting = recorder.start([{ id: 1, opener: null, kind: 'tab' }])
  await new Promise(resolve => setImmediate(resolve))
  // The debugger disconnects mid-install and comes back: the recorder installs again on the new connection.
  recorder.detached(1)
  recorder.attached(1)
  await new Promise(resolve => setImmediate(resolve))
  // The first attempt then fails: it releases its own hold only, and is not reported.
  failFirstBinding(new Error('Session closed'))
  await starting
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, ['release 1'])
  const notes = recorder.log.export(Date.now()).actions.map(action => `${action.type} ${action.reason ?? ''}`)
  assert.ok(notes.some(note => /resumed/.test(note)), notes.join('; '))
  assert.ok(!notes.some(note => /could not be recorded/.test(note)), notes.join('; '))
  // Stopping releases the reinstall's hold.
  await recorder.stop()
  assert.deepEqual(events, ['release 1', 'release 2'])
})

test('Record fails when the only page debugger disconnects mid-install and has not come back', async () => {
  let failBinding: (error: Error) => void = () => {}
  const released: number[] = []
  let holds = 0
  const transport: RecorderTransport = {
    attach: async () => {},
    sessions: () => [],
    runtime: async () => { const hold = ++holds; return async () => { released.push(hold) } },
    send: async (_pageId, method) => {
      if (method === 'Runtime.addBinding') return new Promise((_resolve, reject) => { failBinding = reject })
      return {}
    },
  }
  const recorder = new BrowserRecorder(transport, { includeText: false, labels: true })
  const starting = recorder.start([{ id: 1, opener: null, kind: 'tab' }])
  await new Promise(resolve => setImmediate(resolve))
  recorder.detached(1)
  failBinding(new Error('Session closed'))
  await assert.rejects(starting, /cannot be recorded: the browser's debugger disconnected before capture started/)
  assert.equal(recorder.active, false)
  assert.deepEqual(released, [1])
})

function blockedInstall() {
  let enter!: () => void
  let complete!: (reply: { identifier: string }) => void
  let fail!: (error: Error) => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const reply = new Promise<{ identifier: string }>((resolve, reject) => { complete = resolve; fail = reject })
  return {
    entered,
    send: () => { enter(); return reply },
    complete: (identifier: string) => complete({ identifier }),
    disconnect: () => fail(new Error('Session closed')),
  }
}

function recorderSetup(reconnects: ReturnType<typeof blockedInstall>[] = [], initialRoot?: ReturnType<typeof blockedInstall>) {
  const frame = blockedInstall()
  const installs = [initialRoot, ...reconnects]
  const released: number[] = []
  let holds = 0
  let rootInstalls = 0
  const transport: RecorderTransport = {
    attach: async () => {},
    sessions: pageId => pageId === 1 && !initialRoot ? ['frame'] : [],
    runtime: async () => { const hold = ++holds; return async () => { released.push(hold) } },
    send: async (pageId, method, _params, sessionId) => {
      if (sessionId === 'frame' && method === 'Runtime.addBinding') return frame.send()
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        const blocked = pageId === 1 && !sessionId ? installs[rootInstalls++] : undefined
        return blocked ? blocked.send() : { identifier: 'script' }
      }
      return {}
    },
  }
  const recorder = new BrowserRecorder(transport, { includeText: false, labels: true })
  return { frame, recorder, released }
}

async function assertStartupPending(starting: Promise<void>): Promise<void> {
  const settled = starting.then(() => 'started', () => 'failed')
  const tick = new Promise(resolve => setImmediate(resolve, 'pending'))
  assert.equal(await Promise.race([settled, tick]), 'pending')
}

test('Record fails when the page debugger disconnects while its frames are set up and has not come back', async () => {
  const { frame, recorder } = recorderSetup()
  const starting = recorder.start([{ id: 1, opener: null, kind: 'tab' }])
  await frame.entered
  recorder.detached(1)
  frame.disconnect()
  await assert.rejects(starting, /debugger disconnected before capture started/)
  assert.equal(recorder.active, false)
})

test('Record waits for the root to be reinstalled after a disconnect during frame setup', async () => {
  const reconnect = blockedInstall()
  const { frame, recorder, released } = recorderSetup([reconnect])
  const starting = recorder.start([{ id: 1, opener: null, kind: 'tab' }])
  await frame.entered
  recorder.detached(1)
  recorder.attached(1)
  await reconnect.entered
  frame.disconnect()
  await assertStartupPending(starting)
  reconnect.complete('reconnected root')
  await starting
  assert.equal(recorder.active, true)
  assert.deepEqual(released, [2], 'only the stale frame hold was released')
  await recorder.stop()
  assert.deepEqual(released, [2, 3], 'stopping also releases the reconnected root hold')
})

for (const setup of ['root', 'frame']) {
  test(`Record waits for a newer reconnect after an interruption during ${setup} setup`, async () => {
    const first = blockedInstall()
    const second = blockedInstall()
    const initialRoot = setup === 'root' ? blockedInstall() : undefined
    const { frame, recorder } = recorderSetup([first, second], initialRoot)
    const interrupted = initialRoot ?? frame
    const starting = recorder.start([{ id: 1, opener: null, kind: 'tab' }])
    await interrupted.entered
    recorder.detached(1)
    recorder.attached(1)
    await first.entered
    interrupted.disconnect()
    await assertStartupPending(starting)
    recorder.detached(1)
    recorder.attached(1)
    await second.entered
    first.disconnect()
    await assertStartupPending(starting)
    second.complete('current root')
    await starting
    assert.equal(recorder.active, true)
    await recorder.discard()
  })
}

test('Record succeeds when another page is still capturing after a disconnect during frame setup', async () => {
  const { frame, recorder } = recorderSetup()
  const starting = recorder.start([{ id: 1, opener: null, kind: 'tab' }, { id: 2, opener: null, kind: 'tab' }])
  await frame.entered
  recorder.detached(1)
  frame.disconnect()
  await starting
  assert.equal(recorder.active, true)
  assert.equal(recorder.enrolled(2), true)
  await recorder.discard()
})

test('Discard during frame setup leaves startup cancellation to the caller', async () => {
  const { frame, recorder } = recorderSetup()
  const starting = recorder.start([{ id: 1, opener: null, kind: 'tab' }])
  await frame.entered
  await recorder.discard()
  frame.disconnect()
  await starting
  assert.equal(recorder.active, false)
})

test('Record reports the page becoming unavailable when it closes during frame setup', async () => {
  const { frame, recorder } = recorderSetup()
  const starting = recorder.start([{ id: 1, opener: null, kind: 'tab' }])
  await frame.entered
  recorder.closed(1)
  frame.disconnect()
  await assert.rejects(starting, /No browser page remained available/)
  assert.equal(recorder.active, false)
})

test('Record reports the page becoming unavailable when it closes during a root reconnect', async () => {
  const initialRoot = blockedInstall()
  const reconnect = blockedInstall()
  const { recorder } = recorderSetup([reconnect], initialRoot)
  const starting = recorder.start([{ id: 1, opener: null, kind: 'tab' }])
  await initialRoot.entered
  recorder.detached(1)
  recorder.attached(1)
  await reconnect.entered
  initialRoot.disconnect()
  await assertStartupPending(starting)
  recorder.closed(1)
  reconnect.disconnect()
  await assert.rejects(starting, /No browser page remained available/)
  assert.equal(recorder.active, false)
})
