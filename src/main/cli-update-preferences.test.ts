import assert from 'node:assert/strict'
import test from 'node:test'
import { nativeCliUpdatesDisabledByEnvironment, withNativeCliUpdatePreference } from './cli-update-preferences.js'
import { normalizeDesktopConfig } from './desktop-config.js'

test('CLI update preferences preserve vendor defaults for existing and malformed Desktop settings', () => {
  const options = normalizeDesktopConfig({ allowClaudeAutoUpdate: 'false', autoUpdateCodex: 1 })
  assert.equal(options.allowClaudeAutoUpdate, true)
  assert.equal(options.allowAntigravityAutoUpdate, true)
  assert.equal(options.autoUpdateCodex, false)
})

test('native update preferences are independent and only add the selected vendor opt-out', () => {
  const env = { DISABLE_AUTOUPDATER: '0', AGY_CLI_DISABLE_AUTO_UPDATE: 'true', PATH: 'fixture' }
  const config = normalizeDesktopConfig({ allowClaudeAutoUpdate: false, autoUpdateCodex: true })
  assert.equal(config.autoUpdateCodex, true)
  assert.deepEqual(withNativeCliUpdatePreference('claude', config, env), { ...env, DISABLE_AUTOUPDATER: '1' })
  assert.equal(withNativeCliUpdatePreference('antigravity', config, env), env)
  assert.equal(withNativeCliUpdatePreference('codex', config, env), env)
  assert.equal(env.DISABLE_AUTOUPDATER, '0')
  assert.deepEqual(nativeCliUpdatesDisabledByEnvironment(env), ['antigravity'])
  assert.deepEqual(withNativeCliUpdatePreference('antigravity', normalizeDesktopConfig({ allowAntigravityAutoUpdate: false }), {}), {
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  })
})
