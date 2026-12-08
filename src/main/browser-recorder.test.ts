import assert from 'node:assert/strict'
import test from 'node:test'
import { RuntimeHolds } from './browser-recorder.js'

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
