import assert from 'node:assert/strict'
import test from 'node:test'
import { RuntimeHolds } from './browser-recorder.js'

test('Runtime stays enabled while any recorder holds it on a session', async () => {
  const sent: string[] = []
  const holds = new RuntimeHolds(async (method, sessionId) => { sent.push(`${method} ${sessionId ?? 'page'}`) })
  await holds.take(undefined)
  await holds.take(undefined)
  await holds.take('frame')
  assert.deepEqual(sent, ['Runtime.enable page', 'Runtime.enable frame'])
  // An old recorder's late teardown releases only its own hold.
  await holds.release(undefined)
  assert.equal(holds.count(undefined), 1)
  assert.deepEqual(sent, ['Runtime.enable page', 'Runtime.enable frame'])
  await holds.release(undefined)
  await holds.release(undefined)
  assert.deepEqual(sent, ['Runtime.enable page', 'Runtime.enable frame', 'Runtime.disable page'])
  holds.forget('frame')
  await holds.release('frame')
  assert.equal(sent.length, 3, 'a detached session sends nothing')
  await holds.take('frame')
  assert.equal(sent.at(-1), 'Runtime.enable frame')
  holds.clear()
  assert.equal(holds.count('frame'), 0)
})

test('a failed Runtime.enable takes no hold', async () => {
  let fail = true
  const sent: string[] = []
  const holds = new RuntimeHolds(async method => { sent.push(method); if (fail) throw new Error('closed') })
  await assert.rejects(holds.take(undefined), /closed/)
  assert.equal(holds.count(undefined), 0)
  fail = false
  await holds.take(undefined)
  assert.deepEqual(sent, ['Runtime.enable', 'Runtime.enable'])
})
