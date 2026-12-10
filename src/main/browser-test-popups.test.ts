import assert from 'node:assert/strict'
import test from 'node:test'
import type { BrowserTestCondition, BrowserTestStep, BrowserTestStepResult } from './browser-test-plan.js'
import { defaultPopupSince, popupAddress, TestPopups } from './browser-test-popups.js'

test('popup addresses keep only an HTTP(S) origin and path', () => {
  assert.equal(popupAddress('https://app.example/viewer/1?study=secret#frame'), 'https://app.example/viewer/1')
  assert.equal(popupAddress('about:blank'), null)
  assert.equal(popupAddress('data:text/html,secret'), null)
  assert.equal(popupAddress('not a url'), null)
})

test('the default start is the nearest earlier input step that ran', () => {
  const steps = [{ action: 'click' }, { action: 'click', onlyIf: 'visible' }, { action: 'screenshot' }, { action: 'assert' }] as BrowserTestStep[]
  const results = [{ status: 'passed' }, { status: 'skipped' }, { status: 'passed' }] as BrowserTestStepResult[]
  assert.equal(defaultPopupSince(steps, results, 4), 1)
  assert.equal(defaultPopupSince(steps, [{ status: 'passed' }, { status: 'passed' }] as BrowserTestStepResult[], 3), 2)
  assert.equal(defaultPopupSince([{ action: 'assert' }] as BrowserTestStep[], [], 1), 0)
})

test('popups match by opener, start step and committed address, the same way selected or not', () => {
  const popups = new TestPopups()
  popups.reset()
  popups.markStep(1)
  popups.add(20, 1)                    // opened during step 1, the click
  popups.markStep(2)
  popups.add(21, 2)                    // another page's popup
  const condition = { condition: 'popupOpened' as const, expected: 'https://app.example/viewer*' }
  // Nothing committed yet: an unfiltered wait holds at creation, an expected address waits for a commit.
  assert.deepEqual(popups.match({ condition: 'popupOpened' }, 1, 1), { passed: true, popup: { pageId: 20, openerId: 1, origin: null } })
  assert.match((popups.match(condition, 1, 1) as { reason: string }).reason, /none of its committed addresses/)
  // A step started after the popup opened does not see it; the run's start does.
  assert.match((popups.match({ condition: 'popupOpened' }, 1, 2) as { reason: string }).reason, /No popup opened by the test page since step 2/)
  assert.equal(popups.match({ condition: 'popupOpened' }, 1, 0).passed, true)
  // The requested address is never matched: only commits count, so a redirect elsewhere does not pass.
  popups.committed(20, 'https://sso.example/login?next=viewer')
  assert.equal(popups.match(condition, 1, 1).passed, false)
  popups.committed(20, 'https://app.example/viewer/7?study=1')
  assert.deepEqual(popups.match(condition, 1, 1), { passed: true, popup: { pageId: 20, openerId: 1, origin: 'https://app.example' } })
  assert.equal(popups.match(condition, 1, 1, 21).passed, false)
  assert.equal(popups.match(condition, 3, 0).passed, false)
  popups.committed(99, 'https://app.example/viewer')
  assert.equal(popups.has(99), false)
  popups.reset()
  assert.equal(popups.match({ condition: 'popupOpened' }, 1, 0).passed, false)
})

test('a popup address committed after the deadline does not match', async () => {
  const popups = new TestPopups(); popups.reset(); popups.markStep(1)
  popups.add(5, 1)
  const deadline = Date.now()
  await new Promise(resolve => setTimeout(resolve, 5))
  popups.committed(5, 'https://example.test/viewer/1')
  const condition = { condition: 'popupOpened', expected: 'https://example.test/viewer/*' } as BrowserTestCondition
  assert.equal(popups.match(condition, 1, 1, 5, deadline).passed, false)
  assert.equal(popups.match(condition, 1, 1, 5).passed, true)
})
