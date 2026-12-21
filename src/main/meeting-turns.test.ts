import assert from 'node:assert/strict'
import test from 'node:test'
import { MeetingTurnReader, confirmedMeetingReply, verifiedMeetingReply } from './meeting-turns.js'

const record = (type: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}): string => JSON.stringify({ type, data, ...extra })
const user = (content: string, interactionId = 'i1'): string => record('user.message', { content, interactionId })
const assistant = (data: Record<string, unknown>): string => record('assistant.message', { interactionId: 'i1', ...data })

test('the final answer is the reply; commentary and tool-call messages before it are not', () => {
  const reader = new MeetingTurnReader()
  assert.deepEqual(reader.consume(user('Review this')), { content: 'Review this', desktop: false })
  reader.consume(assistant({ content: 'I will look at the files.', phase: 'commentary', toolRequests: [{ id: 't' }] }))
  reader.consume(record('assistant.turn_end', { turnId: '1' }))
  reader.consume(assistant({ content: 'Step 2 is racy.', phase: 'final_answer', toolRequests: [] }))
  reader.consume(assistant({ content: '', toolRequests: [] }))
  assert.deepEqual(reader.finish(), { content: 'Review this', desktop: false, confirmedDeliveryId: null, reply: 'Step 2 is racy.', failure: null, end: 'final', nonce: null, interactionId: 'i1', rootTool: false, finalMessage: 'Step 2 is racy.' })
  assert.equal(reader.finish(), null, 'reported once')
})

test('a reply counts for a delivery receipt only when the recorded prompt and the final answer are provably that round\'s', () => {
  const round1 = { id: 'd1', meetingId: 'K7QF', round: 1 }
  const round2 = { id: 'd2', meetingId: 'K7QF', round: 2 }
  const header = (round: number): string => `[meeting K7QF · round ${round} · from the desktop]\nYou are a reviewer in meeting K7QF.`
  const answered = (prompt: string, expected: { id: string } & { round: number }, answer: Array<Record<string, unknown>> = [{ content: 'No findings.', phase: 'final_answer', toolRequests: [] }]) => {
    const reader = new MeetingTurnReader()
    reader.expectDesktopPrompt(header(expected.round), expected.id)
    reader.consume(user(prompt))
    for (const message of answer) reader.consume(assistant(message))
    return reader
  }
  const exact = answered(header(1), round1).finish()
  assert.equal(exact?.confirmedDeliveryId, 'd1')
  assert.equal(verifiedMeetingReply(exact, round1), true)
  assert.equal(verifiedMeetingReply(exact, round2), false, 'another delivery')
  assert.equal(verifiedMeetingReply(exact, { meetingId: 'K7QF', round: 1 }), false, 'a delivery without an id proves nothing')
  assert.equal(verifiedMeetingReply(null, round1), false)

  // Round 1's prompt is recorded late, while round 2 is the one expected: an ordinary meeting still takes the reply,
  // and the receipt does not, because nothing ties it to round 2.
  const late = answered(header(1), round2).finish()
  assert.equal(late?.confirmedDeliveryId, null)
  assert.equal(confirmedMeetingReply(late), 'No findings.')
  assert.equal(verifiedMeetingReply(late, round2), false)
  assert.equal(verifiedMeetingReply(late, round1), false)

  // An older CLI records a paste as a placeholder. It matches the expectation and shows neither meeting nor round.
  const placeholder = answered('[Pasted text: 12 lines]', round2).finish()
  assert.equal(placeholder?.confirmedDeliveryId, 'd2')
  assert.equal(confirmedMeetingReply(placeholder), 'No findings.')
  assert.equal(verifiedMeetingReply(placeholder, round2), false)

  // A remark before a tool call is not an answer, though an ordinary meeting falls back to it.
  const moved = answered(header(1), round1, [{ content: 'Reading the patch.', toolRequests: [] }, { content: '', toolRequests: [{ id: 't' }] }]).finish()
  assert.equal(moved?.end, 'final')
  assert.equal(moved?.finalMessage, null)
  assert.equal(confirmedMeetingReply(moved), 'Reading the patch.')
  assert.equal(verifiedMeetingReply(moved, round1), false)

  assert.equal(verifiedMeetingReply(answered(header(1), round1, []).finish(), round1), false, 'an empty turn')
  assert.equal(verifiedMeetingReply(answered(header(1), round1, [{ content: '   ', phase: 'final_answer', toolRequests: [] }]).finish(), round1), false, 'a blank answer')

  const aborted = answered(header(1), round1)
  aborted.consume(record('abort', {}))
  const stopped = aborted.finish()
  assert.equal(stopped?.end, 'abort')
  assert.equal(confirmedMeetingReply(stopped), 'No findings.')
  assert.equal(verifiedMeetingReply(stopped, round1), false)

  const failing = answered(header(1), round1, [])
  failedStep(failing, '1')
  failing.consume(record('session.error', { message: 'The model failed.' }))
  const failed = failing.finish()
  assert.equal(failed?.end, 'error')
  assert.equal(verifiedMeetingReply(failed, round1), false)
})

/** One model step that ends with no final answer, as a failed model call does. */
const failedStep = (reader: MeetingTurnReader, turnId: string): void => {
  reader.consume(record('assistant.turn_start', { turnId }))
  reader.consume(record('assistant.turn_end', { turnId }))
}

test('a model error after a turn with no final answer marks it failed, whatever text came before; a turn that starts after it clears the mark', () => {
  const reader = new MeetingTurnReader()
  reader.expectDesktopPrompt()
  reader.consume(user('[meeting K7QF · round 1 · from the desktop]'))
  reader.consume(record('assistant.turn_start', { turnId: '1' }))
  reader.consume(assistant({ content: 'Looking at the files.', toolRequests: [{ id: 't' }] }))
  reader.consume(record('assistant.turn_end', { turnId: '1' }))
  reader.consume(record('session.error', { errorType: 'query', message: '400 The `reasoning_content` must be passed back.' }))
  const failed = reader.finish()
  assert.equal(failed?.failure, '400 The `reasoning_content` must be passed back.')
  assert.equal(failed?.desktop, true)

  reader.consume(user('Next', 'i2'))
  failedStep(reader, '2')
  reader.consume(record('session.error', { message: 'x' }))
  reader.consume(record('assistant.turn_start', { turnId: '3' }))
  assert.equal(reader.finish()?.failure, null)

  reader.consume(user('No message', 'i3'))
  failedStep(reader, '4')
  reader.consume(record('session.error', {}))
  assert.equal(reader.finish()?.failure, 'The model failed.')
  reader.consume(user('Long', 'i4'))
  failedStep(reader, '5')
  reader.consume(record('session.error', { message: 'x'.repeat(1_000) }))
  assert.equal(reader.finish()?.failure?.length, 300)

  reader.consume(user('A subagent failed', 'i5'))
  failedStep(reader, '6')
  reader.consume(record('session.error', { message: 'child' }, { agentId: 'child' }))
  assert.equal(reader.finish()?.failure, null)
})

test('a model error the activity tracker ignores does not fail the turn, so its answer still counts', () => {
  const reader = new MeetingTurnReader()
  const answered = (data: Record<string, unknown>): string => record('assistant.message', { interactionId: 'i1', ...data })
  reader.expectDesktopPrompt()
  reader.consume(user('[meeting K7QF · round 1 · from the desktop]'))
  reader.consume(record('assistant.turn_start', { turnId: '1' }))
  reader.consume(record('session.error', { message: 'a transient error during the turn' }))
  reader.consume(answered({ content: 'My full review: step 2 races.', phase: 'final_answer', toolRequests: [] }))
  reader.consume(record('assistant.turn_end', { turnId: '1' }))
  assert.deepEqual(reader.finish(), { content: '[meeting K7QF · round 1 · from the desktop]', desktop: true, confirmedDeliveryId: null, reply: 'My full review: step 2 races.', failure: null, end: 'final', nonce: null, interactionId: 'i1', rootTool: false, finalMessage: 'My full review: step 2 races.' })

  reader.consume(user('After an answer', 'i2'))
  reader.consume(record('assistant.turn_start', { turnId: '2' }))
  reader.consume(record('assistant.message', { interactionId: 'i2', content: 'Done.', toolRequests: [] }))
  reader.consume(record('assistant.turn_end', { turnId: '2' }))
  reader.consume(record('session.error', { message: 'after the turn was answered' }))
  assert.equal(reader.finish()?.failure, null)

  reader.reset('monitor-attached')
  reader.consume(user('After a gap in the log', 'i3'))
  reader.consume(record('session.error', { message: 'no turn seen since the gap' }))
  assert.equal(reader.finish()?.failure, null)
})

test('without a phase (older CLIs) the reply is the last message with text and no tool requests', () => {
  const reader = new MeetingTurnReader()
  reader.consume(user('Review this'))
  reader.consume(assistant({ content: 'Looking.', toolRequests: [{ id: 't' }] }))
  reader.consume(assistant({ content: 'First thought.', toolRequests: [] }))
  reader.consume(assistant({ content: 'Final answer.' }))
  assert.equal(reader.finish()?.reply, 'Final answer.')
})

test('the prompt the desktop typed is marked as the desktop\'s; the next one the person types is not', () => {
  const reader = new MeetingTurnReader()
  reader.expectDesktopPrompt()
  assert.equal(reader.consume(user('[Pasted text] ...'))?.desktop, true, 'by expectation, whatever the CLI recorded')
  assert.equal(reader.answeringPerson, false)
  reader.finish()
  assert.equal(reader.consume(user('join meeting K7QF', 'i2'))?.desktop, false)
  assert.equal(reader.answeringPerson, true)
  assert.equal(reader.consume(user('[meeting K7QF · round 1 · from the desktop]\n...', 'i3'))?.desktop, true, 'by its marker')
})

test('a typed prompt that never arrived does not claim the person\'s next message (meeting W7A4)', () => {
  const reader = new MeetingTurnReader()
  reader.expectDesktopPrompt('Investigate this source in the dedicated checkout.\nExpected revision: abc')
  assert.equal(reader.desktopPromptCount, 0)
  assert.equal(reader.consume(user('why are you stuck?'))?.desktop, false, 'an unrelated prompt is the person\'s')
  assert.equal(reader.answeringPerson, true)
  assert.equal(reader.diagnostic.expectingDesktop, false, 'the expectation is settled, not carried to a later prompt')
  assert.equal(reader.desktopPromptCount, 0, 'the delivery is not confirmed')
  reader.finish()
  assert.equal(reader.consume(user('Investigate this source in the dedicated checkout.', 'i2'))?.desktop, false, 'nor is a later look-alike')
})

test('only a turn confirmed as the typed prompt yields a meeting reply; the person\'s turn or no turn does not', () => {
  const reader = new MeetingTurnReader()
  reader.expectDesktopPrompt('[meeting W7A4 · round 1 · from the desktop]\nReview this')
  reader.consume(user('why are you stuck?'))
  reader.consume(JSON.stringify({ type: 'assistant.message', data: { content: 'Waiting for the meeting material.', toolRequests: [] } }))
  assert.equal(confirmedMeetingReply(reader.finish()), null, 'the person\'s answer is not recorded as the review')
  assert.equal(confirmedMeetingReply(reader.finish()), null, 'idle with no prompt recorded is not an empty review')
  reader.expectDesktopPrompt('[meeting W7A4 · round 2 · from the desktop]\nReview this')
  reader.consume(user('[meeting W7A4 · round 2 · from the desktop]\nReview this', 'i2'))
  reader.consume(JSON.stringify({ type: 'assistant.message', data: { content: 'Looks good.', toolRequests: [] } }))
  assert.equal(confirmedMeetingReply(reader.finish()), 'Looks good.')
})

test('the expected prompt is confirmed by its text, CRLF and surrounding whitespace aside, or by a paste placeholder', () => {
  const reader = new MeetingTurnReader()
  reader.expectDesktopPrompt('  Investigate this source.\r\nExpected revision: abc')
  assert.equal(reader.consume(user('Investigate this source.\nExpected revision: abc'))?.desktop, true)
  assert.equal(reader.desktopPromptCount, 1)
  reader.finish()
  reader.expectDesktopPrompt('Investigate this source.')
  assert.equal(reader.consume(user('[Paste #1 - 40 lines]', 'i2'))?.desktop, true, 'older CLIs record a placeholder')
  assert.equal(reader.desktopPromptCount, 2)
  reader.finish()
  reader.expectDesktopPrompt('[meeting K7QF · round 2 · from the desktop]\nReview this')
  assert.equal(reader.consume(user('[meeting K7QF · round 2 · from the desktop]\nReview this', 'i3'))?.desktop, true)
  assert.equal(reader.desktopPromptCount, 3)
  reader.expectDesktopPrompt('Investigate this source.')
  reader.reset('monitor-attached')
  assert.equal(reader.consume(user('Investigate this source.', 'i4'))?.desktop, false, 'a new monitor drops the expectation')
})

test('subagent records, other interactions and unreadable lines are ignored; chunked messages are joined', () => {
  const reader = new MeetingTurnReader()
  reader.consume(user('Review this'))
  reader.consume(record('assistant.message', { content: 'subagent', phase: 'final_answer', interactionId: 'i1' }, { agentId: 'a1' }))
  reader.consume(record('assistant.message', { content: 'nested', phase: 'final_answer', interactionId: 'i1', parentToolCallId: 't' }))
  reader.consume(record('assistant.message', { content: 'other', phase: 'final_answer', interactionId: 'i9' }))
  reader.consume('{not json')
  reader.consume(assistant({ content: 'world', phase: 'final_answer', messageId: 'm', chunkIndex: 1, chunkCount: 2 }))
  reader.consume(assistant({ content: 'hello ', phase: 'final_answer', messageId: 'm', chunkIndex: 0, chunkCount: 2 }))
  assert.equal(reader.finish()?.reply, 'hello world')
})

test('usage totals come from checkpoints, in history too; only history never yields a prompt', () => {
  const reader = new MeetingTurnReader()
  const checkpoint = (nanoAiu: number, premium: number): string => record('session.usage_checkpoint', { totalNanoAiu: nanoAiu, totalPremiumRequests: premium })
  assert.equal(reader.usage, null)
  assert.equal(reader.consume(user('join meeting K7QF'), false), null, 'a prompt in history is not acted on')
  reader.consume(checkpoint(2e9, 1), false)
  assert.deepEqual(reader.usage, { nanoAiu: 2e9, premiumRequests: 1 })
  assert.equal(reader.takeUsageChange(), null, 'history is the baseline, not a change')
  reader.consume(checkpoint(3e9, 1))
  assert.deepEqual(reader.takeUsageChange(), { nanoAiu: 3e9, premiumRequests: 1 })
  assert.equal(reader.takeUsageChange(), null, 'once')
  reader.consume(record('session.usage_checkpoint', { totalNanoAiu: 'lots', totalPremiumRequests: -4 }))
  assert.deepEqual(reader.usage, { nanoAiu: 0, premiumRequests: 0 }, 'unreadable values count as nothing')
})

test('a turn that ends without an answer (aborted) reports an empty reply', () => {
  const reader = new MeetingTurnReader()
  reader.consume(user('Review this'))
  reader.consume(assistant({ content: '', toolRequests: [{ id: 't' }] }))
  assert.equal(reader.finish()?.reply, '')
})

test('rejection diagnostics distinguish history, Desktop turns and idle without including conversation text', () => {
  const reader = new MeetingTurnReader()
  assert.match(reader.startRejection!, /no active user turn observed/)
  reader.consume(user('PRIVATE historical request', 'history'), false)
  assert.equal(reader.answeringPerson, false)
  assert.equal(reader.diagnostic.live, false)
  reader.expectDesktopPrompt()
  reader.consume(user('PRIVATE desktop prompt', 'desktop'))
  assert.match(reader.startRejection!, /Desktop-generated turn/)
  assert.match(reader.startRejection!, /requested follow-up needs Desktop confirmation during the original meeting's agreed close/)
  assert.equal(reader.diagnostic.currentInteractionId, 'desktop')
  assert.equal(reader.diagnostic.currentDesktop, true)
  reader.consume(record('assistant.turn_end', { turnId: 't', interactionId: 'desktop' }))
  reader.finish()
  assert.deepEqual(reader.diagnostic.lastClearedCurrent, {
    reason: 'idle', event: { type: 'assistant.turn_end', live: true, eventId: null, interactionId: 'desktop', turnId: 't' },
  })
  assert.match(reader.startRejection!, /no active user turn observed/)
  reader.consume(user('PRIVATE explicit request', 'person'))
  assert.equal(reader.startRejection, null)
  reader.expectDesktopPrompt()
  reader.reset('monitor-attached')
  assert.equal(reader.diagnostic.expectingDesktop, false)
  assert.equal(reader.diagnostic.live, null, 'a new monitor cannot report the old monitor\'s live/history flag')
  assert.equal(reader.answeringPerson, false, 'a replaced monitor cannot retain authorization')
  reader.consume(user('try to start the meeting again', 'next'))
  assert.equal(reader.startRejection, null)
  assert.doesNotMatch(JSON.stringify(reader.diagnostic), /PRIVATE|try to start/)
})

test('an exact desktop send matches only its whole nonce line: not a placeholder, a prefix, another nonce or the meeting marker', () => {
  const nonce = '[Copilot CLI Desktop · keep going · a1b2c3d4e5f6]'
  const sent = `${nonce}\nContinue with the next unfinished item.`
  const tries: [string, boolean][] = [
    [sent, true],
    [`  ${nonce}  \r\nanything after it`, true],
    ['[Pasted text #1 +12 lines]', false],
    ['[Copilot CLI Desktop · keep going · a1b2c3d4e5f6] and more on the same line', false],
    ['[Copilot CLI Desktop · keep going · ffffffffffff]\nContinue with the next unfinished item.', false],
    ['[meeting K7QF · round 1 · from the desktop]\nanything', true],
    ['Continue with the next unfinished item.', false],
  ]
  for (const [content, desktop] of tries) {
    const reader = new MeetingTurnReader()
    reader.expectExactDesktopPrompt(nonce)
    assert.equal(reader.consume(user(content))?.desktop, desktop, content)
    assert.equal(reader.finish()?.nonce, content === sent || content.startsWith('  [') ? nonce : null, `nonce for ${content}`)
  }
  const reader = new MeetingTurnReader()
  reader.expectExactDesktopPrompt(nonce)
  reader.cancelExpectedDesktopPrompt()
  assert.equal(reader.consume(user(sent))?.desktop, false, 'a cancelled expectation matches nothing')
})

test('an interaction reports how it ended, whether the session ran a tool, and its strict final message', () => {
  const nonce = '[Copilot CLI Desktop · keep going · 000000000001]'
  const reader = new MeetingTurnReader()
  reader.expectExactDesktopPrompt(nonce)
  reader.consume(user(`${nonce}\ncontinue`, 'k1'))
  reader.consume(record('assistant.turn_start', { turnId: '1' }))
  reader.consume(record('assistant.message', { interactionId: 'k1', content: 'KEEP-GOING: DONE', toolRequests: [] }))
  reader.consume(record('tool.execution_start', { toolCallId: 'c', toolName: 'task' }, { agentId: 'child' }))
  reader.consume(record('assistant.message', { interactionId: 'k1', content: 'Running tests.', toolRequests: [{ id: 't' }] }))
  reader.consume(record('assistant.turn_end', { turnId: '1' }))
  let done = reader.finish()!
  assert.equal(done.end, 'final')
  assert.equal(done.rootTool, false, 'a subagent tool is not the session\'s own')
  assert.equal(done.finalMessage, null, 'an earlier tool-free message is not the final one')
  assert.equal(done.reply, 'KEEP-GOING: DONE', 'the meeting reply keeps its fallback')
  assert.equal(done.interactionId, 'k1')
  assert.equal(done.nonce, nonce)

  reader.consume(user('a person prompt', 'p1'))
  reader.consume(record('tool.execution_start', { toolCallId: 'c', toolName: 'bash' }))
  reader.consume(record('assistant.message', { interactionId: 'p1', content: 'All done.\nKEEP-GOING: DONE', toolRequests: [] }))
  done = reader.finish()!
  assert.deepEqual([done.end, done.rootTool, done.finalMessage, done.nonce, done.desktop], ['final', true, 'All done.\nKEEP-GOING: DONE', null, false])

  reader.consume(user('abort me', 'p2'))
  reader.consume(record('assistant.turn_start', { turnId: '2' }))
  reader.consume(record('abort', { reason: 'user' }))
  assert.equal(reader.finish()?.end, 'abort')

  reader.consume(user('fail me', 'p3'))
  failedStep(reader, '3')
  reader.consume(record('session.error', { message: 'rate limited' }))
  assert.equal(reader.finish()?.end, 'error')

  reader.consume(record('user.message', { content: 'no id' }))
  assert.equal(reader.finish()?.interactionId, null)
})

test('confirmedDesktopDeliveryId requires a positive match for the expected delivery, not the generic meeting marker', () => {
  const reader = new MeetingTurnReader()
  const closeText = '[meeting M1 · closed · from the desktop]\nAll 1 reviewers agreed.'

  // A different prompt that merely starts with the meeting marker is still classified as Desktop,
  // but must not confirm the expected delivery id.
  reader.expectDesktopPrompt(closeText, 'delivery-1')
  reader.consume(user('[meeting OTHER · round 1 · from the desktop]\nUnrelated', 'm1'))
  assert.equal(reader.desktopPromptCount, 1)
  assert.equal(reader.confirmedDesktopDeliveryId, null)
  reader.finish()

  // A matching prompt positively confirms the expected delivery id until the turn finishes or resets.
  reader.expectDesktopPrompt(closeText, 'delivery-2')
  reader.consume(user(closeText, 'm2'))
  assert.equal(reader.confirmedDesktopDeliveryId, 'delivery-2')
  reader.finish()
  assert.equal(reader.confirmedDesktopDeliveryId, null)

  // A CLI paste placeholder while expecting that delivery also confirms it, and reset clears it.
  reader.expectDesktopPrompt(closeText, 'delivery-3')
  reader.consume(user('[Pasted text #1]', 'm3'))
  assert.equal(reader.confirmedDesktopDeliveryId, 'delivery-3')
  reader.reset('monitor-attached')
  assert.equal(reader.confirmedDesktopDeliveryId, null)
})
