import assert from 'node:assert/strict'
import test from 'node:test'
import { WslInvitation } from './wsl-meeting-invitation.js'
import type { WslPromptStatus } from './wsl-protocol.js'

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
