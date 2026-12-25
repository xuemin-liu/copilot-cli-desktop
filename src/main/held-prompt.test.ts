import assert from 'node:assert/strict'
import test from 'node:test'
import { sendHeldPrompt } from '../renderer/held-prompt.js'

test('confirming unverified input discloses later repeats when the recipient has also changed', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original)
    else Reflect.deleteProperty(globalThis, 'window')
  })
  let change = ''
  let message = ''
  let accept = false
  const actions: unknown[][] = []
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    confirm(text: string) { message = text; return accept },
    copilotDesktop: {
      scheduleRecipient: async () => ({ unconfirmed: true, change, token: 'shown' }),
      scheduleOccurrenceAction: async (...args: unknown[]) => actions.push(args),
    },
  } })
  await sendHeldPrompt('due')
  assert.match(message, /Resume automatic sends and send this prompt here/)
  assert.doesNotMatch(message, /later repeats/)
  change = 'Permissions: allow-all'
  await sendHeldPrompt('due')
  assert.match(message, /could not verify.*allow-all.*later repeats/s)
  assert.deepEqual(actions, [])
  accept = true
  await sendHeldPrompt('due')
  assert.deepEqual(actions, [['due', 'send-now-here', 'shown']])
})
