import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { AutomaticSessionTitle } from './session-auto-title.js'

test('only a completed turn can use a late ID, with one bounded retry and no polling', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const advance = async () => { t.mock.timers.tick(5_000); await setImmediate() }
  let calls = 0
  const naming = new AutomaticSessionTitle(async () => ++calls <= 2 ? 'retry' : 'done')
  naming.screen('idle', true)
  naming.screen(null, true)
  naming.screen('approval-needed', true)
  naming.screen('idle', true)
  naming.identified()
  await advance()
  assert.equal(calls, 0)
  naming.screen('working', false)
  naming.screen('approval-needed', false)
  naming.screen('idle', false)
  await advance()
  assert.equal(calls, 0)
  naming.identified()
  naming.identified()
  await advance()
  assert.equal(calls, 1)
  await advance()
  naming.screen('idle', true)
  await advance()
  assert.equal(calls, 2)
  naming.screen('working', true)
  naming.screen('idle', true)
  await advance()
  naming.completed(true)
  await advance()
  assert.equal(calls, 3)
})

test('a new turn supersedes deferred discovery, pending timers and stale results', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let calls = 0
  let first: AbortSignal | undefined
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const naming = new AutomaticSessionTitle(async request => {
    if (++calls === 1) { first = request.signal; await blocked }
    return 'done'
  })
  naming.completed(false)
  naming.screen('working', false)
  naming.identified()
  t.mock.timers.tick(5_000)
  assert.equal(calls, 0)
  naming.screen('idle', true)
  naming.interrupt()
  t.mock.timers.tick(5_000)
  assert.equal(calls, 0)
  naming.completed(true)
  t.mock.timers.tick(5_000)
  assert.equal(calls, 1)
  naming.interrupt()
  assert.ok(first?.aborted)
  release()
  await setImmediate()
  naming.completed(true)
  t.mock.timers.tick(5_000)
  assert.equal(calls, 2)
})
