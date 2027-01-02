import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SETTINGS_DENIED_MESSAGE,
  SETTINGS_RESTART_MESSAGE,
  SettingsSessionGrants,
} from './settings-session-grants.js'

test('minted grant verifies for matching launchInstance and revokes on conversation change', () => {
  const grants = new SettingsSessionGrants()
  assert.equal(grants.hasActiveGrant('tab-1'), false)
  assert.equal(grants.verifyForCall('tab-1', 'launch-1', null).ok, false)

  grants.mint({
    tabId: 'tab-1',
    launchInstance: 'launch-1',
    workspaceProfileId: 'p1',
    cli: 'copilot',
    isWsl: false,
    conversationId: 'conv-a',
  })
  assert.equal(grants.hasActiveGrant('tab-1', 'launch-1'), true)
  assert.equal(grants.hasActiveGrant('tab-1', 'launch-other'), false)

  const ok = grants.verifyForCall('tab-1', 'launch-1', 'conv-a')
  assert.equal(ok.ok, true)

  // Stale launch instance is rejected without revoking the active grant.
  const stale = grants.verifyForCall('tab-1', 'launch-0', 'conv-a')
  assert.deepEqual(stale, { ok: false, code: 'stale-launch', message: SETTINGS_RESTART_MESSAGE })
  assert.equal(grants.hasActiveGrant('tab-1', 'launch-1'), true)

  // Switching conversation revokes the grant permanently (even if switched back).
  grants.observeConversationId('tab-1', 'launch-1', 'conv-b')
  assert.equal(grants.hasActiveGrant('tab-1', 'launch-1'), false)
  assert.deepEqual(grants.verifyForCall('tab-1', 'launch-1', 'conv-b'), {
    ok: false,
    code: 'revoked',
    message: SETTINGS_RESTART_MESSAGE,
  })
  assert.deepEqual(grants.verifyForCall('tab-1', 'launch-1', 'conv-a'), {
    ok: false,
    code: 'revoked',
    message: SETTINGS_RESTART_MESSAGE,
  })
})

test('null initial conversationId adopts first observed session-id (worktree, fan-out, picker, continue, other CLIs) and revokes only on subsequent change', () => {
  const grants = new SettingsSessionGrants()
  grants.mint({
    tabId: 'tab-2',
    launchInstance: 'launch-2',
    workspaceProfileId: 'p1',
    cli: 'copilot',
    isWsl: false,
    conversationId: null,
  })
  assert.equal(grants.verifyForCall('tab-2', 'launch-2', null).ok, true)

  // First observed ID is adopted cleanly.
  grants.observeConversationId('tab-2', 'launch-2', 'conv-first')
  assert.equal(grants.get('tab-2')?.conversationId, 'conv-first')
  assert.equal(grants.verifyForCall('tab-2', 'launch-2', 'conv-first').ok, true)

  // Subsequent different ID revokes the grant.
  grants.observeConversationId('tab-2', 'launch-2', 'conv-second')
  assert.equal(grants.hasActiveGrant('tab-2', 'launch-2'), false)
  assert.equal(grants.verifyForCall('tab-2', 'launch-2', 'conv-second').ok, false)
})

test('minting a new launchInstance replaces previous grant and late dispose of old launchInstance does not drop the new grant', () => {
  const grants = new SettingsSessionGrants()
  const first = grants.mint({
    tabId: 'tab-3',
    launchInstance: 'launch-old',
    workspaceProfileId: 'p1',
    cli: 'claude',
    isWsl: true,
    conversationId: 'conv-1',
  })
  grants.mint({
    tabId: 'tab-3',
    launchInstance: 'launch-new',
    workspaceProfileId: 'p1',
    cli: 'claude',
    isWsl: true,
    conversationId: 'conv-2',
  })
  assert.equal(first.revoked, true)
  grants.dispose('tab-3', 'launch-old')
  assert.equal(grants.hasActiveGrant('tab-3', 'launch-new'), true)

  grants.dispose('tab-3', 'launch-new')
  assert.equal(grants.hasActiveGrant('tab-3', 'launch-new'), false)
  assert.deepEqual(grants.verifyForCall('tab-3', 'launch-new', 'conv-2'), {
    ok: false,
    code: 'no-grant',
    message: SETTINGS_DENIED_MESSAGE,
  })
})
