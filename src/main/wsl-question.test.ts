import assert from 'node:assert/strict'
import test from 'node:test'
import { watchQuestion } from './wsl-question.js'

test('a question closes only once its request has stayed gone, and never after it was answered', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let alive = true
  const watch = watchQuestion(() => alive, 500)
  t.mock.timers.tick(5_000)
  for (let i = 0; i < 5; i++) {
    alive = false
    t.mock.timers.tick(500)
    alive = true
    t.mock.timers.tick(500)
  }
  assert.equal(watch.signal.aborted, false, 'one stale sample at a time closes nothing')
  alive = false
  t.mock.timers.tick(500)
  assert.equal(watch.signal.aborted, false)
  t.mock.timers.tick(500)
  assert.equal(watch.signal.aborted, true)

  const answered = watchQuestion(() => false, 500)
  answered.stop()
  t.mock.timers.tick(5_000)
  assert.equal(answered.signal.aborted, false)

  const broken = watchQuestion(() => { throw new Error('gone') }, 500)
  t.mock.timers.tick(1_000)
  assert.equal(broken.signal.aborted, true, 'a check that fails does not escape the timer')
})
