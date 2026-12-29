import assert from 'node:assert/strict'
import test from 'node:test'
import { FOLLOW_UP_WINDOW_MS, FollowUpMeetingConfirmations, type FollowUpMatchContext } from './meeting-follow-up.js'

function agreedContext(overrides: Partial<FollowUpMatchContext> = {}): FollowUpMatchContext {
  return {
    now: 1_000,
    native: true,
    boundSessionId: 'session-1',
    bindingReady: true,
    profileId: 'profile-1',
    journal: { sameSession: true, sessionId: 'session-1', meetingId: 'M1', stopping: false, promptsBefore: 3, deliveryId: 'delivery-1' },
    desktopPromptCount: 4,
    confirmedDeliveryId: 'delivery-1',
    personPromptActive: false,
    wake: { meetingId: 'M1', kind: 'agreed', id: 'delivery-1' },
    ...overrides,
  }
}

function agreedConfirmations(): FollowUpMeetingConfirmations {
  const confirmations = new FollowUpMeetingConfirmations()
  confirmations.record('tab-1', { meetingId: 'M1', sessionId: 'session-1', profileId: 'profile-1', now: 0 })
  confirmations.meetingChanged(500, () => false, () => 'agreed plan')
  return confirmations
}

test('an agreed close can ask for confirmation only once', () => {
  const confirmations = agreedConfirmations()
  const attempt = confirmations.begin('tab-1', agreedContext())
  assert.ok(attempt)
  assert.equal(confirmations.isConfirming('tab-1'), true)
  assert.equal(confirmations.begin('tab-1', agreedContext()), null, 'another request cannot obtain a confirmation')
  assert.equal(confirmations.isCurrent('tab-1', attempt, agreedContext()), true)
  assert.equal(confirmations.isCurrent('tab-1', attempt, agreedContext({ personPromptActive: true })), false)
  confirmations.finish('tab-1', attempt)
  assert.equal(confirmations.isConfirming('tab-1'), false)
  assert.equal(confirmations.begin('tab-1', agreedContext()), null, 'a finished attempt cannot be retried')
})

test('an agreed delivery needs a record from the original user-started meeting', () => {
  assert.equal(new FollowUpMeetingConfirmations().begin('tab-1', agreedContext()), null)
})

test('a confirmation is available only during the exact agreed wake, session and journal run it was recorded for', () => {
  const confirmations = agreedConfirmations()
  const journal = agreedContext().journal!
  for (const [label, context] of [
    ['another CLI', agreedContext({ native: false })],
    ['unbound', agreedContext({ boundSessionId: null })],
    ['binding not ready', agreedContext({ bindingReady: false })],
    ['another session', agreedContext({ boundSessionId: 'session-2' })],
    ['another workspace', agreedContext({ profileId: 'profile-2' })],
    ['no journal run', agreedContext({ journal: null })],
    ['replaced process', agreedContext({ journal: { ...journal, sameSession: false } })],
    ['journal of another session', agreedContext({ journal: { ...journal, sessionId: 'session-2' } })],
    ['journal of another meeting', agreedContext({ journal: { ...journal, meetingId: 'M2' } })],
    ['stopping', agreedContext({ journal: { ...journal, stopping: true } })],
    ['prompt never primed', agreedContext({ journal: { ...journal, promptsBefore: undefined } })],
    ['prompt not confirmed', agreedContext({ desktopPromptCount: 3 })],
    ['marker fallback without delivery confirmation', agreedContext({ confirmedDeliveryId: null })],
    ['confirmed for another delivery', agreedContext({ confirmedDeliveryId: 'delivery-2' })],
    ['answering the person', agreedContext({ personPromptActive: true })],
    ['no wake', agreedContext({ wake: null })],
    ['a round post', agreedContext({ wake: { meetingId: 'M1', kind: 'post', id: 'delivery-1' } })],
    ['a vote', agreedContext({ wake: { meetingId: 'M1', kind: 'vote', id: 'delivery-1' } })],
    ['a digest', agreedContext({ wake: { meetingId: 'M1', kind: 'digest', id: 'delivery-1' } })],
    ['another meeting\'s close', agreedContext({ wake: { meetingId: 'M2', kind: 'agreed', id: 'delivery-1' } })],
    ['another delivery', agreedContext({ wake: { meetingId: 'M1', kind: 'agreed', id: 'delivery-2' } })],
    ['undefined ids', agreedContext({ wake: { meetingId: 'M1', kind: 'agreed' }, journal: { ...journal, deliveryId: undefined } })],
    ['empty ids', agreedContext({ wake: { meetingId: 'M1', kind: 'agreed', id: '' }, journal: { ...journal, deliveryId: '' }, confirmedDeliveryId: '' })],
    ['expired', agreedContext({ now: FOLLOW_UP_WINDOW_MS })],
  ] as const) assert.equal(confirmations.begin('tab-1', context), null, label)
  assert.equal(confirmations.begin('tab-2', agreedContext()), null, 'another tab cannot request confirmation')
  assert.ok(confirmations.begin('tab-1', agreedContext()))
})

test('agreement survives the hub forgetting the meeting, while expiry cancels an open question', () => {
  const confirmations = new FollowUpMeetingConfirmations()
  confirmations.record('tab-1', { meetingId: 'M1', sessionId: 'session-1', profileId: 'profile-1', now: 0 })
  confirmations.meetingChanged(100, () => true, () => null)
  assert.equal(confirmations.begin('tab-1', agreedContext()), null, 'an open meeting has not agreed')
  confirmations.meetingChanged(200, () => false, () => 'agreed plan')
  const now = 40 * 60_000
  confirmations.meetingChanged(now, () => false, () => null)
  const attempt = confirmations.begin('tab-1', agreedContext({ now }))
  assert.ok(attempt)
  confirmations.meetingChanged(FOLLOW_UP_WINDOW_MS, () => false, () => null)
  assert.equal(attempt.signal.aborted, true)
  assert.equal(confirmations.isCurrent('tab-1', attempt, agreedContext()), false)
})

test('a meeting that closes without agreement cannot ask for confirmation', () => {
  const confirmations = new FollowUpMeetingConfirmations()
  confirmations.record('tab-1', { meetingId: 'M1', sessionId: 'session-1', profileId: 'profile-1', now: 0 })
  confirmations.meetingChanged(100, () => false, () => null)
  assert.equal(confirmations.begin('tab-1', agreedContext()), null)
})

test('turn end, tab reset and shutdown cancel pending confirmation', () => {
  for (const cancel of [
    (confirmations: FollowUpMeetingConfirmations) => confirmations.wakeEnded('tab-1', { meetingId: 'M1', kind: 'agreed' }),
    (confirmations: FollowUpMeetingConfirmations) => confirmations.clear('tab-1'),
    (confirmations: FollowUpMeetingConfirmations) => confirmations.clearAll(),
  ]) {
    const confirmations = agreedConfirmations()
    const attempt = confirmations.begin('tab-1', agreedContext())
    assert.ok(attempt)
    cancel(confirmations)
    assert.equal(attempt.signal.aborted, true)
    assert.equal(confirmations.isCurrent('tab-1', attempt, agreedContext()), false)
    assert.equal(confirmations.begin('tab-1', agreedContext()), null)
  }
})

test('an unrelated turn end and the completion of a replaced confirmation preserve newer state', () => {
  const confirmations = agreedConfirmations()
  const attempt = confirmations.begin('tab-1', agreedContext())
  assert.ok(attempt)
  confirmations.wakeEnded('tab-1', { meetingId: 'M2', kind: 'agreed' })
  confirmations.wakeEnded('tab-1', { meetingId: 'M1', kind: 'post' })
  confirmations.wakeEnded('tab-1', null)
  assert.equal(confirmations.isCurrent('tab-1', attempt, agreedContext()), true)

  confirmations.record('tab-1', { meetingId: 'M1', sessionId: 'session-1', profileId: 'profile-1', now: 100 })
  assert.equal(attempt.signal.aborted, true)
  confirmations.meetingChanged(500, () => false, () => 'agreed plan')
  const replacement = confirmations.begin('tab-1', agreedContext())
  assert.ok(replacement)
  confirmations.finish('tab-1', attempt)
  assert.equal(confirmations.isCurrent('tab-1', replacement, agreedContext()), true)
})
