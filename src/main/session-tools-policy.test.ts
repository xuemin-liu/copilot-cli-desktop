import assert from 'node:assert/strict'
import test from 'node:test'
import { canCopyWslSkills, sessionBrowserAllowed, sessionDesktopAllowed, sessionTerminalAllowed, sessionToolsSpawnEnvironment, wslGitNotesAllowed, wslSessionToolsAllowed, type SessionToolsPolicy } from './session-tools-policy.js'

test('desktop control requires a native local Copilot session with known shell permissions', () => {
  for (const sessionPermissionPreset of ['default', 'trusted-directory', 'full-auto', 'full-access'] as const) {
    assert.equal(sessionDesktopAllowed({ sessionPermissionPreset }), true)
  }
  const denied: SessionToolsPolicy[] = [{ cli: 'claude' }, { cli: 'codex' }, { cli: 'antigravity' },
    { otherCliConfig: { approval: 'allow-all' } }, { wslDistro: 'Ubuntu' }, { remote: true }, { sideChat: true },
    { reviewer: true }, { tempReviewer: { seatId: 'a' } as NonNullable<SessionToolsPolicy['tempReviewer']> }, { sessionPermissionPreset: 'read-only' }]
  for (const extra of denied) assert.equal(sessionDesktopAllowed({ sessionPermissionPreset: 'default', ...extra }), false)
  assert.equal(sessionDesktopAllowed({}), false)
  assert.equal(sessionDesktopAllowed(undefined), false)
})

test('copying Windows skills requires a live, unrestricted Copilot session in WSL', () => {
  const tab = { status: 'running', wslDistro: 'Rocky10', sessionPermissionPreset: 'default' } as const
  assert.ok(canCopyWslSkills(tab))
  assert.ok(canCopyWslSkills({ ...tab, status: 'approval-needed' }))
  assert.ok(!canCopyWslSkills({ status: 'running', sessionPermissionPreset: 'default' }))
  for (const status of ['starting', 'dormant', 'completed', 'crashed', 'stopping'] as const) {
    assert.ok(!canCopyWslSkills({ ...tab, status }))
  }
  for (const cli of ['claude', 'codex', 'antigravity'] as const) assert.ok(!canCopyWslSkills({ ...tab, cli }))
  assert.ok(!canCopyWslSkills({ ...tab, sessionPermissionPreset: 'read-only' }))
  assert.ok(!canCopyWslSkills({ ...tab, remote: true }))
  assert.ok(!canCopyWslSkills({ ...tab, sideChat: true }))
})

test('browser and terminal eligibility respect the saved harness settings independently', () => {
  for (const cli of ['codex', 'claude', 'antigravity'] as const) {
    assert.equal(sessionBrowserAllowed({ cli }), true)
    assert.equal(sessionTerminalAllowed({ cli }), false)
    assert.equal(sessionTerminalAllowed({ cli, otherCliConfig: { approval: 'allow-all' } }), true)
  }
  for (const approval of ['on-request', undefined]) {
    const settings = { cli: 'codex' as const, otherCliConfig: { sandbox: 'danger-full-access', ...(approval ? { approval } : {}) } }
    assert.equal(sessionBrowserAllowed(settings), true)
    assert.equal(sessionTerminalAllowed(settings), false)
  }
  assert.equal(sessionTerminalAllowed({ cli: 'codex', otherCliConfig: { sandbox: 'read-only', approval: 'allow-all' } }), false)
  const excluded: SessionToolsPolicy[] = [{ remote: true }, { sideChat: true }, { reviewer: true }, { sessionPermissionPreset: 'read-only' },
    { cli: 'claude', otherCliConfig: { approval: 'plan' } }, { cli: 'antigravity', otherCliConfig: { approval: 'plan' } }]
  for (const session of excluded) {
    assert.equal(sessionBrowserAllowed(session), false)
    assert.equal(sessionTerminalAllowed(session), false)
  }
  assert.equal(sessionTerminalAllowed({}), true)
})

test('every CLI in WSL can write Git notes, without the rights that stay with Copilot', () => {
  for (const cli of ['claude', 'codex', 'antigravity'] as const) {
    const tab = { cli, wslDistro: 'Ubuntu' }
    assert.equal(wslGitNotesAllowed(tab, true), true)
    assert.equal(wslGitNotesAllowed(tab, false), cli !== 'codex', 'Codex needs its session tools')
    assert.equal(wslSessionToolsAllowed(tab), false, 'no desktop control or skill copying')
    for (const no of [{ sideChat: true }, { remote: true }, { reviewer: true }, { tempReviewer: true }, { wslDistro: undefined },
      { otherCliConfig: cli === 'codex' ? { sandbox: 'read-only' } : { approval: 'plan' } }]) {
      assert.equal(wslGitNotesAllowed({ ...tab, ...no } as never, true), false, cli + JSON.stringify(no))
    }
  }
  const copilot = { wslDistro: 'Ubuntu', sessionPermissionPreset: 'default' as const }
  assert.equal(wslGitNotesAllowed(copilot, false), true)
  assert.equal(wslGitNotesAllowed({ ...copilot, sessionPermissionPreset: 'read-only' }, false), false)
})

test('only explicit tool capabilities survive a process environment merge', () => {
  const inherited = 'COPILOT_CUSTOM_INSTRUCTIONS_DIRS'
  const previous = process.env[inherited]
  const oldDirectory = '/app/browser-sessions/aaaabbbb-cccc-dddd-eeee-123456789abc/tab-9/process-Old123'
  process.env[inherited] = `user-guide,${oldDirectory}`
  try {
    const env = {
      ...process.env,
      COPILOT_DESKTOP_BROWSER_STATE: 'unrelated',
      COPILOT_DESKTOP_TERMINAL_STATE: 'unrelated',
      COPILOT_DESKTOP_CONTROL_HELPER: 'unrelated',
      COPILOT_DESKTOP_GIT_NOTES_HELPER: 'unrelated',
      ...(process.platform === 'win32' ? { Copilot_Desktop_Browser_Helper: 'mixed-case-unrelated' } : {}),
    }
    const restricted = sessionToolsSpawnEnvironment(env)
    assert.equal(restricted[inherited], 'user-guide')
    assert.deepEqual(Object.keys(restricted).filter(key => /^COPILOT_DESKTOP_(?:BROWSER|TERMINAL|CONTROL|GIT_NOTES)_/i.test(key)), [])
    const allowed = sessionToolsSpawnEnvironment(env, { COPILOT_DESKTOP_BROWSER_STATE: 'own-endpoint' })
    assert.equal(allowed.COPILOT_DESKTOP_BROWSER_STATE, 'own-endpoint')
    assert.equal(allowed.COPILOT_DESKTOP_TERMINAL_STATE, undefined)
    assert.equal(allowed.COPILOT_DESKTOP_CONTROL_HELPER, undefined)
    assert.equal(allowed.COPILOT_DESKTOP_GIT_NOTES_HELPER, undefined)
  } finally {
    if (previous === undefined) delete process.env[inherited]
    else process.env[inherited] = previous
  }
})
