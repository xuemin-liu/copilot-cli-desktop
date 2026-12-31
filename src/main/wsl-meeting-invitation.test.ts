import assert from 'node:assert/strict'
import test from 'node:test'
import { WslInvitation } from './wsl-meeting-invitation.js'
import { wslCliInvitationPrompt, type WslPromptStatus } from './wsl-protocol.js'

const status: WslPromptStatus = {
  identity: 'live', version: null, mode: null, offset: 101, idle: false, recorded: true,
  takeover: false, end: null, tool: false, done: false,
}

function invite(live = () => true) {
  const invitation = new WslInvitation('ABCD', {
    tabId: 'tab-1', label: 'WSL', target: 'target', state: 'confirming', role: 'database reviewer',
  }, live, () => {})
  const id = invitation.prompt.match(/[a-f0-9]{32}/)![0]
  return { invitation, id }
}

test('a live invitation transfers one reserved place only after Enter, with the Desktop role', () => {
  const { invitation, id } = invite()
  assert.doesNotMatch(invitation.prompt, /ABCD|database|tab-1|target/)
  const unexpected = () => assert.fail('unexpected seat')
  assert.ok(invitation.accept(id, 100, unexpected))
  invitation.sending()
  assert.ok(invitation.accept(id, 100, unexpected))
  invitation.submitted(100)
  assert.ok(invitation.accept(id, 99, unexpected))
  assert.ok(invitation.accept(invite().id, 100, unexpected))
  assert.equal(invitation.pending, true)
  assert.equal(invitation.accept(id, 104, (meeting, role) => {
    assert.equal(invitation.pending, false)
    assert.equal(meeting, 'ABCD')
    assert.equal(role, 'database reviewer')
    return null
  }), null)
  assert.equal(invitation.view.state, 'joined')
  assert.ok(invitation.accept(id, 104, unexpected))
  invitation.fail('disconnected')
  assert.equal(invitation.view.state, 'disconnected')
})

test('inactivity, a new turn, loss of proof, or a missed receipt releases the reservation and rejects late acceptance', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  for (const [update, expected] of [
    [{ end: 'final' }, 'unanswered'], [{ end: 'abort' }, 'unanswered'], [{ end: 'error' }, 'unanswered'],
    [{ interrupted: true }, 'unanswered'], [{ takeover: true }, 'cancelled'], [null, 'disconnected'],
  ] as const) {
    const { invitation, id } = invite()
    invitation.sending()
    invitation.submitted(100)
    invitation.observe(update && { ...status, ...update })
    assert.equal(invitation.view.state, expected)
    assert.equal(invitation.pending, false)
    assert.ok(invitation.accept(id, 100, () => assert.fail()))
  }
  for (const recorded of [false, true]) {
    const { invitation, id } = invite()
    invitation.sending()
    invitation.submitted(100)
    invitation.observe({ ...status, recorded })
    t.mock.timers.tick(30_000)
    assert.equal(invitation.current(), recorded)
    t.mock.timers.tick(270_000)
    assert.ok(invitation.accept(id, 100, () => assert.fail()))
    assert.equal(invitation.view.state, recorded ? 'expired' : 'failed')
  }
})

test('a switch during confirmation or after submission can never transfer a seat', () => {
  for (const submitted of [false, true]) {
    let live = true
    const { invitation, id } = invite(() => live)
    if (submitted) {
      invitation.sending()
      invitation.submitted(100)
    }
    live = false
    assert.ok(invitation.accept(id, 100, () => assert.fail()))
    live = true
    assert.equal(invitation.current(), false)
    assert.equal(invitation.view.state, 'disconnected')
  }
})

/** An invitation for Claude Code, Codex or Antigravity: the command carries the ID, and the screen is all Desktop sees. */
function inviteCli(cli: 'claude' | 'codex' | 'antigravity' = 'claude', live = () => true) {
  let changes = 0
  const invitation = new WslInvitation('ABCD', {
    tabId: 'tab-1', label: 'WSL', target: 'target', state: 'confirming', role: 'database reviewer',
  }, live, () => { changes++ }, id => wslCliInvitationPrompt(id, cli))
  const id = invitation.prompt.match(/[a-f0-9]{32}/)![0]
  return { invitation, id, changes: () => changes }
}

test('the prompt for the other CLIs carries only the one-time ID, and tells Codex to leave its sandbox', () => {
  for (const cli of ['claude', 'codex', 'antigravity'] as const) {
    const { invitation, id } = inviteCli(cli)
    assert.equal(invitation.prompt, 'Copilot CLI Desktop meeting invitation. Run sh "$COPILOT_DESKTOP_MEETING_HELPER" accept ' + id + ' now.'
      + (cli === 'codex' ? ' It needs to run outside the shell sandbox, like every command of this helper: request approval for that.' : '')
      + ' If the helper refuses, stop. Otherwise stay in this turn and follow the helper until the meeting closes.')
    assert.doesNotMatch(invitation.prompt, /ABCD|database|tab-1|target|[\p{Cc}\p{Cf}]/u)
  }
  assert.notEqual(inviteCli().id, inviteCli().id)
})

test('an invitation followed on the screen is accepted once, in the turn that Enter started', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const { invitation, id } = inviteCli()
  const unexpected = () => assert.fail('unexpected seat')
  assert.ok(invitation.accept(id, 0, unexpected), 'not before the person confirmed')
  invitation.sending()
  assert.ok(invitation.accept(id, 0, unexpected), 'not before the prompt was typed')
  invitation.submittedExternal(true, null)
  assert.equal(invitation.view.state, 'waiting')
  assert.ok(invitation.accept('0'.repeat(32), 0, unexpected))
  invitation.screen('working')
  invitation.screen('approval-needed')
  t.mock.timers.tick(60_000)
  assert.equal(invitation.current(), true, 'the person may take a while to approve the shell command')
  invitation.screen('working')
  assert.equal(invitation.accept(id, 0, (meeting, role) => {
    assert.equal(meeting, 'ABCD')
    assert.equal(role, 'database reviewer')
    return null
  }), null)
  assert.equal(invitation.view.state, 'joined')
  assert.ok(invitation.accept(id, 0, unexpected), 'a second use is refused')
  invitation.screen('idle')
  t.mock.timers.tick(10_000)
  assert.equal(invitation.view.state, 'joined')
})

test('after Enter a turn must show within 30 seconds, and the event that came before the call counts', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const silent = inviteCli()
  silent.invitation.sending()
  silent.invitation.submittedExternal(true, 'idle')
  silent.invitation.screen('idle')
  silent.invitation.screen(null)
  t.mock.timers.tick(29_999)
  assert.equal(silent.invitation.current(), true)
  t.mock.timers.tick(1)
  assert.equal(silent.invitation.current(), false)
  assert.equal(silent.invitation.view.state, 'failed')
  assert.ok(silent.invitation.accept(silent.id, 0, () => assert.fail()))

  for (const seeded of ['working', 'approval-needed'] as const) {
    const { invitation } = inviteCli()
    invitation.sending()
    invitation.submittedExternal(true, seeded)
    t.mock.timers.tick(120_000)
    assert.equal(invitation.current(), true)
    t.mock.timers.tick(180_000)
    assert.equal(invitation.current(), false)
    assert.equal(invitation.view.state, 'expired')
  }
})

test('a turn that ends without a join leaves the invitation unanswered, but a repaint does not', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const { invitation, id } = inviteCli('codex')
  invitation.sending()
  invitation.submittedExternal(true, null)
  invitation.screen('working')
  // Between two tool calls the prompt can look idle for a moment, and a resize publishes an unread frame.
  invitation.screen('idle')
  t.mock.timers.tick(2_999)
  assert.equal(invitation.current(), true)
  invitation.screen('working')
  t.mock.timers.tick(5_000)
  invitation.screen('idle')
  t.mock.timers.tick(2_000)
  invitation.screen(null)
  t.mock.timers.tick(2_000)
  assert.equal(invitation.current(), true, 'an unread frame is not an idle prompt')
  invitation.screen('idle')
  t.mock.timers.tick(2_000)
  // A second report of the same idle prompt does not start the wait again.
  invitation.screen('idle')
  t.mock.timers.tick(999)
  assert.equal(invitation.current(), true)
  t.mock.timers.tick(1)
  assert.equal(invitation.current(), false)
  assert.equal(invitation.view.state, 'unanswered')
  assert.ok(invitation.accept(id, 0, () => assert.fail()), 'a late helper call cannot take the place')
})

test('a prompt left in the box waits for the person, then follows the turn they start', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const left = inviteCli()
  left.invitation.sending()
  const before = left.changes()
  left.invitation.submittedExternal(false, 'idle')
  assert.equal(left.invitation.view.state, 'pasted')
  assert.equal(left.changes(), before + 1)
  t.mock.timers.tick(120_000)
  assert.equal(left.invitation.current(), true, 'no turn is due while Enter was not pressed')
  left.invitation.screen('idle')
  t.mock.timers.tick(10_000)
  assert.equal(left.invitation.current(), true, 'an idle prompt before any turn is the one that holds the text')
  left.invitation.screen('working')
  assert.equal(left.invitation.view.state, 'waiting')
  assert.equal(left.changes(), before + 2)
  left.invitation.screen('idle')
  t.mock.timers.tick(3_000)
  assert.equal(left.invitation.current(), false)
  assert.equal(left.invitation.view.state, 'unanswered')

  const direct = inviteCli()
  direct.invitation.sending()
  direct.invitation.submittedExternal(false, 'idle')
  assert.equal(direct.invitation.accept(direct.id, 0, () => null), null, 'the helper can run before the screen shows the turn')
  assert.equal(direct.invitation.view.state, 'joined')

  const expired = inviteCli()
  expired.invitation.sending()
  expired.invitation.submittedExternal(false, 'idle')
  t.mock.timers.tick(300_000)
  assert.ok(expired.invitation.accept(expired.id, 0, () => assert.fail()))
  assert.equal(expired.invitation.view.state, 'expired')
})

test('a refused or unconfirmed delivery ends the invitation, and the screen cannot revive or change another kind', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  for (const state of ['refused', 'failed'] as const) {
    const { invitation, id } = inviteCli()
    invitation.sending()
    invitation.fail(state)
    invitation.submittedExternal(true, 'working')
    invitation.screen('working')
    assert.equal(invitation.view.state, state)
    assert.equal(invitation.pending, false)
    assert.ok(invitation.accept(id, 0, () => assert.fail()))
  }
  // A Copilot invitation is followed in its Linux log. Its screen never ends it.
  const { invitation, id } = invite()
  invitation.sending()
  invitation.submitted(100)
  invitation.observe({ ...status, recorded: true })
  invitation.screen('working')
  invitation.screen('idle')
  t.mock.timers.tick(60_000)
  assert.equal(invitation.current(), true)
  assert.equal(invitation.accept(id, 104, () => null), null)
  let live = true
  const lost = inviteCli('antigravity', () => live)
  lost.invitation.sending()
  lost.invitation.submittedExternal(true, 'working')
  live = false
  assert.ok(lost.invitation.accept(lost.id, 0, () => assert.fail()))
  assert.equal(lost.invitation.view.state, 'disconnected')
})
