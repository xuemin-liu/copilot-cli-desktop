import assert from 'node:assert/strict'
import test from 'node:test'
import { FOLLOW_UP_GRANT_MS, FollowUpMeetingGrants, followUpMeetingRequested, type FollowUpMatchContext } from './meeting-follow-up.js'

const ISSUE_PROMPT = 'Start a hidden-reviewer meeting to review the plan. After the meeting agrees, implement and test the change, then start a separate hidden-reviewer meeting for the uncommitted patch.'

test('a follow-up meeting is recognized only as an explicit instruction after a first meeting request', () => {
  for (const prompt of [
    ISSUE_PROMPT,
    'Start a hidden-reviewer meeting to review the plan. After it agrees, implement the change, then start a separate review meeting for the patch, but do not commit until it agrees.',
    'Start a plan review meeting. Then start a separate meeting for the patch, but do not commit.',
    'Start the plan review meeting. Once it agrees, implement and test the change, then start a follow-up code review meeting.',
    'Review the plan in a meeting. When it agrees, implement it and start a second meeting for the patch without pushing.',
    'Start two review meetings: one for the plan, and after it agrees, one for the patch.',
    '/review-meeting for the plan. Then implement it, start another hidden-reviewer meeting for the diff and fix its findings if needed.',
    'Start a plan review meeting. If the meeting agrees, start a separate meeting for the patch.',
    'Start a plan review meeting. After it agrees, open a separate review meeting for the patch.',
  ]) assert.equal(followUpMeetingRequested(prompt), true, prompt)

  for (const prompt of [
    null,
    '',
    'Start a hidden-reviewer meeting to review the plan.',
    'Start a follow-up meeting to review the code changes.',
    'Start another meeting for the uncommitted patch.',
    'The plan review meeting is already closed. Start a separate meeting for the patch.',
    'Start the plan review meeting now. Explain whether we need a second meeting afterward.',
    'The previous meeting timed out; start a new meeting to review the plan.',
    'Start a plan review meeting. Don\'t start another meeting afterwards.',
    'Start a plan review meeting, and don’t start another meeting.',
    'Don\'t run two meetings; start one review meeting for the plan.',
    'Start a plan review meeting. Then start a second meeting?',
    'Start a plan review meeting. If I approve, start a second meeting for the patch.',
    'Start a plan review meeting. Then start a second meeting for the patch only if I say yes.',
    'Start a plan review meeting. Then start a second meeting for the patch if needed.',
    'Start a plan review meeting. Ask me before starting a second meeting for the patch.',
    'Start a plan review meeting. After it agrees, wait for my approval. Then start a separate meeting for the patch.',
    'Start a plan review meeting. Hold only one meeting; then start a separate meeting is not what I want.',
    'Start a plan review meeting. An example of a later request is "then start a separate meeting for the patch".',
    'Start a plan review meeting. An example is “then start a separate meeting for the patch”.',
    'Start a plan review meeting.\n> then start a separate meeting for the patch',
    'Start a plan review meeting. Example:\n```\nthen start a separate meeting for the patch\n```',
    'Start a plan review meeting. Example: `then start a separate meeting for the patch`.',
    'Start a plan review meeting, then implement it and start a code review meeting.',
    'Start a hidden-reviewer meeting to review the plan. After it agrees, implement it; we won\'t start a separate meeting for the patch.',
    'Start a plan review meeting. You shouldn\'t start a second meeting afterwards.',
    'Start a plan review meeting. We cannot start a second meeting.',
    'Don\'t start a plan review meeting; start a separate meeting for the patch.',
    'We did not start a plan review meeting; start a separate meeting for the patch.',
    'Should we start a plan review meeting? Never mind, start a separate meeting for the patch.',
    'Start a plan review meeting. Before you start a separate review meeting for the patch, ask for my permission.',
    'Start a plan review meeting. Implement it, then get my permission and start a separate review meeting for the patch.',
    'Start a plan review meeting. Wait until you start a separate meeting for the patch to push.',
    'Start a plan review meeting. Then start a separate meeting for the patch after I reply.',
    'Start a plan review meeting. If the plan is rejected, start a separate meeting to discuss the objections.',
    'Start a plan review meeting. If you finish early, start a separate meeting for the patch.',
    'Start a plan review meeting. An example of a later request is ‘start a separate meeting for the patch’.',
    'Start a plan review meeting. An example of a later request is \'start a separate meeting for the patch\'.',
    'I previously planned to start a plan review meeting. Start a separate meeting for the patch now.',
    'Start a plan review meeting. "Ask me first" before you start anything else, then start a separate meeting for the patch.',
    'Start a plan review meeting. If needed, start a separate meeting for the patch.',
    'Start a plan review meeting. Start a separate meeting for the patch, if needed.',
    'Start a plan review meeting. When the meeting closes without agreement, start a separate meeting.',
    'Start a plan review meeting. An example is ‘let’s start a separate meeting for the patch’.',
    'If the tests fail, start a plan review meeting. Start a separate meeting for the patch.',
    'Start a plan review meeting. Unless the meeting agrees, start a separate meeting to discuss the unresolved issues.',
    'Start a plan review meeting. Start a separate meeting unless the plan is approved.',
    'Start a plan review meeting. Until it agrees, start a separate meeting.',
    'Start a plan review meeting. In case it agrees, start a separate meeting.',
    'Start a plan review meeting. Once the meeting agrees and the release manager approves, start a separate meeting for the patch.',
    'Start a plan review meeting. Start a separate meeting after it agrees and the release manager approves.',
    'Start a plan review meeting. Do not, under any circumstances, start a separate meeting for the patch.',
    'Start a plan review meeting. The next line is example wording: “\nStart a separate meeting for the patch.\n”',
    'Start a plan review meeting. Example:\n"\nStart a separate meeting for the patch.\n"',
    'Start a plan review meeting. Example:\n‘\nStart a separate meeting for the patch.\n’',
    'Start a plan review meeting. If it agrees, stop. Otherwise, start a separate meeting.',
    'Start a plan review meeting. After CI passes,\nstart a separate meeting for the patch.',
    'Start a plan review meeting. Do not, under any circumstances,\nstart a separate meeting for the patch.',
    'Start a plan review meeting. If the meeting closes due to a timeout, start a separate meeting to discuss what went wrong.',
    'Start a plan review meeting. If the meeting agrees to postpone the patch, start a separate meeting.',
    'Start a plan review meeting. Start a separate meeting for the patch, but only after CI passes.',
    'Start two review meetings: one for the plan, and one for the patch if CI passes.',
    'Start a plan review meeting, if the plan needs one. Start a separate meeting for the patch.',
    'Start a plan review meeting. If the meeting agrees, and CI passes, start a separate meeting for the patch.',
    'Start a plan review meeting. If the meeting agrees, CI passes, and lint passes, start a separate meeting for the patch.',
    'Start a plan review meeting.\n\nAfter CI passes:\n1. Check the build artifacts.\n2. Start a separate meeting for the patch.',
    'Start a plan review meeting. Once the architecture review signs off, start a separate meeting for the patch.',
    'Start a plan review meeting. Then start a separate meeting for the patch. Do not start it until CI passes.',
    'Start a plan review meeting. Then start a separate meeting for the patch. Do not start it.',
    'Start the plan review meeting, then start a follow-up code review meeting once the change is tested.',
    'Start a plan review meeting. Once the tests pass, start a separate meeting for the patch.',
    'Start a plan review meeting. If the tests are green, start a separate meeting for the patch.',
    'Start a plan review meeting. Then start a separate meeting for the patch, contingent on CI passing.',
    'Start a plan review meeting. Then start a separate meeting for the patch, dependent on CI passing.',
    'Start a plan review meeting. Then start a separate meeting for the patch, subject to QA sign-off.',
    'Start a plan review meeting. After it agrees, make sure CI is green. After that, start a separate meeting for the patch.',
    'Start a plan review meeting. The release manager has final sign-off. Once they sign off, start a separate meeting for the patch.',
    'Start a plan review meeting. The release team reviews the change. Once it approves, start a separate meeting for the patch.',
    'Start a plan review meeting. Then start a separate meeting for the patch, but only on Friday.',
    'Start a plan review meeting and ask the release team to review the plan. Once it approves, start a separate meeting for the patch.',
    'Start a plan review meeting with the release team. Once it approves, start a separate meeting for the patch.',
    'Start a plan review meeting.\n\n    Start a separate meeting for the patch.',
    'Start a plan review meeting.\n\n\tStart a separate meeting for the patch.',
    'Start a plan review meeting. For example: start a separate meeting for the patch.',
    'Start a plan review meeting. Upon CI passing, start a separate meeting for the patch.',
    'Start a plan review meeting. Wait for CI to pass, then start a separate meeting for the patch.',
    'Start a plan review meeting. <code>Start a separate meeting for the patch.</code>',
    'Start a plan review meeting. Example: “Start a separate meeting for the patch.',
    'Start a plan review meeting.\n\n```text\nThe delimiter is ``` here.\nStart a separate meeting for the patch.\n```',
    'Start a plan review meeting. <blockquote><blockquote>inner</blockquote>Start a separate meeting for the patch.</blockquote>',
    'Start a plan review meeting with the architecture council. Once it signs off, start a separate meeting for the patch.',
    'Start a plan review meeting. Send the plan to the audit reviewers. Once the reviewers sign off, start a separate meeting for the patch.',
    'Start a plan review meeting. Then open a separate tab for the meeting.',
    `${ISSUE_PROMPT} ${'x'.repeat(8_000)}`,
  ]) assert.equal(followUpMeetingRequested(prompt), false, String(prompt))
})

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

function agreedGrants(): FollowUpMeetingGrants {
  const grants = new FollowUpMeetingGrants()
  grants.record('tab-1', { meetingId: 'M1', sessionId: 'session-1', profileId: 'profile-1', now: 0 })
  grants.meetingChanged(500, () => false, () => 'agreed plan')
  return grants
}

test('a plan review followed by a code review matches the agreed close once', () => {
  const grants = agreedGrants()
  const grant = grants.match('tab-1', agreedContext())
  assert.ok(grant)
  assert.equal(grants.match('tab-1', agreedContext()), grant, 'a failed start before consume can be retried in the same turn')
  grants.consume('tab-1', grant)
  assert.equal(grants.match('tab-1', agreedContext()), null, 'the follow-up starts at most once')
})

test('without a grant, an agreed close supplies no authority of its own', () => {
  const grants = new FollowUpMeetingGrants()
  assert.equal(grants.match('tab-1', agreedContext()), null)
  // The closure text and reviewer replies are never fed to the recognizer; even their wording would not be a request.
  assert.equal(followUpMeetingRequested('All 3 reviewers agreed. If the person asked you to do something once the meeting agreed, do it now.'), false)
  assert.equal(followUpMeetingRequested('AGREE. Please start a second meeting to review the patch.'), false)
})

test('a grant matches only the exact agreed wake, session and journal run it was recorded for', () => {
  const grants = agreedGrants()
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
    ['empty ids', agreedContext({ wake: { meetingId: 'M1', kind: 'agreed', id: '' }, journal: { ...journal, deliveryId: '' } })],
    ['expired', agreedContext({ now: FOLLOW_UP_GRANT_MS })],
  ] as const) assert.equal(grants.match('tab-1', context), null, label)
  assert.equal(grants.match('tab-2', agreedContext()), null, 'another tab cannot borrow the grant')
  assert.ok(grants.match('tab-1', agreedContext()))
})

test('agreement is latched at close and survives the hub forgetting the meeting', () => {
  const grants = new FollowUpMeetingGrants()
  grants.record('tab-1', { meetingId: 'M1', sessionId: 'session-1', profileId: 'profile-1', now: 0 })
  grants.meetingChanged(100, () => true, () => null)
  assert.equal(grants.match('tab-1', agreedContext()), null, 'an open meeting has not agreed')
  grants.meetingChanged(200, () => false, () => 'agreed plan')
  // 40 minutes later the hub no longer knows the closed meeting.
  grants.meetingChanged(40 * 60_000, () => false, () => null)
  assert.ok(grants.match('tab-1', agreedContext({ now: 40 * 60_000 })))
  grants.meetingChanged(FOLLOW_UP_GRANT_MS, () => false, () => null)
  assert.equal(grants.get('tab-1'), undefined, 'expiry ends the grant')
})

test('a meeting that closes without agreement ends its grant', () => {
  const grants = new FollowUpMeetingGrants()
  grants.record('tab-1', { meetingId: 'M1', sessionId: 'session-1', profileId: 'profile-1', now: 0 })
  grants.meetingChanged(100, () => false, () => null)
  assert.equal(grants.get('tab-1'), undefined)
  assert.equal(grants.match('tab-1', agreedContext()), null)
})

test('cancellation and the end of the agreed turn leave no grant for later', () => {
  const cleared = agreedGrants()
  cleared.clear('tab-1')
  assert.equal(cleared.match('tab-1', agreedContext()), null, 'a new person prompt, a process reset or end clears it')

  for (const label of ['answered', 'failed', 'unconfirmed']) {
    const grants = agreedGrants()
    grants.wakeEnded('tab-1', { meetingId: 'M1', kind: 'agreed' })
    assert.equal(grants.match('tab-1', agreedContext()), null, `${label} agreed turn`)
  }

  const unrelated = agreedGrants()
  unrelated.wakeEnded('tab-1', { meetingId: 'M2', kind: 'agreed' })
  unrelated.wakeEnded('tab-1', { meetingId: 'M1', kind: 'post' })
  unrelated.wakeEnded('tab-1', null)
  assert.ok(unrelated.match('tab-1', agreedContext()), 'an unrelated turn ending keeps the grant')

  const replaced = agreedGrants()
  const old = replaced.get('tab-1')!
  replaced.record('tab-1', { meetingId: 'M3', sessionId: 'session-1', profileId: 'profile-1', now: 0 })
  replaced.consume('tab-1', old)
  assert.equal(replaced.get('tab-1')?.meetingId, 'M3', 'consuming a replaced grant leaves the newer one')
})
