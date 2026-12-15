import assert from 'node:assert/strict'
import test from 'node:test'
import { sessionBrowserAllowed, sessionTerminalAllowed, sessionToolsSpawnEnvironment, type SessionToolsPolicy } from './session-tools-policy.js'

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
      ...(process.platform === 'win32' ? { Copilot_Desktop_Browser_Helper: 'mixed-case-unrelated' } : {}),
    }
    const restricted = sessionToolsSpawnEnvironment(env)
    assert.equal(restricted[inherited], 'user-guide')
    assert.deepEqual(Object.keys(restricted).filter(key => /^COPILOT_DESKTOP_(?:BROWSER|TERMINAL|CONTROL)_/i.test(key)), [])
    const allowed = sessionToolsSpawnEnvironment(env, { COPILOT_DESKTOP_BROWSER_STATE: 'own-endpoint' })
    assert.equal(allowed.COPILOT_DESKTOP_BROWSER_STATE, 'own-endpoint')
    assert.equal(allowed.COPILOT_DESKTOP_TERMINAL_STATE, undefined)
    assert.equal(allowed.COPILOT_DESKTOP_CONTROL_HELPER, undefined)
  } finally {
    if (previous === undefined) delete process.env[inherited]
    else process.env[inherited] = previous
  }
})
