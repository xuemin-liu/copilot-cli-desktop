import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import test from 'node:test'
import { BrowserTestActivity, browserTestLabel } from './browser-test-activity.js'

test('only the live run can clear activity, even when the next test uses the same page', () => {
  let updates = 0
  const activity = new BrowserTestActivity(() => { updates++ })
  const first = new AbortController()
  const finish = activity.start(7, first.signal, () => true)
  assert.equal(activity.current?.pageId, 7)
  finish()
  assert.equal(getEventListeners(first.signal, 'abort').length, 0)
  const second = new AbortController()
  const end = activity.start(7, second.signal, () => true)
  first.abort()
  finish()
  activity.clear(8)
  assert.equal(activity.current?.pageId, 7)
  assert.equal(updates, 3)
  second.abort()
  assert.equal(activity.current, null)
  end()
  activity.clear()
  assert.equal(updates, 4)
})

test('a dead transport cannot publish activity and a revoked run cannot return with focus', () => {
  let updates = 0
  const activity = new BrowserTestActivity(() => { updates++ })
  activity.start(7, AbortSignal.abort(), () => true)()
  assert.equal(updates, 0)
  let page = 7
  const signal = new AbortController().signal
  const session = { id: 's1', title: () => 'Test session' }
  activity.start(7, signal, () => page === 7, session)
  assert.deepEqual(activity.current, { pageId: 7, session })
  page = 9
  assert.equal(activity.current, null)
  page = 7
  assert.equal(activity.current, null)
  assert.equal(getEventListeners(signal, 'abort').length, 0)
  assert.equal(updates, 2)
})

test('activity labels handle missing names and bound a verified session title', () => {
  assert.equal(browserTestLabel(), 'Agent test running')
  assert.equal(browserTestLabel(' \t\n '), 'Agent test running')
  assert.equal(browserTestLabel('  Demo\nrun  '), 'Agent test running · Demo run')
  assert.equal(browserTestLabel('x'.repeat(100)), 'Agent test running · ' + 'x'.repeat(80))
})
