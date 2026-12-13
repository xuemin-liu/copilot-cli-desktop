import assert from 'node:assert/strict'
import test from 'node:test'
import { resolve } from 'node:path'
import { activateWorkspaceProfile, normalizeDesktopConfig, workspaceConfigProblem } from './desktop-config.js'
import { prepareDefaultsEdit, workspaceRevision } from './workspace-settings-save.js'
import {
  LEGACY_WORKSPACE_DEFAULTS, WORKSPACE_FIELDS, changedWorkspaceFields, editDefaults,
  resolveWorkspace, validateLaunchSettings, workspaceValue, type WorkspaceChanges, type WorkspaceDefaults,
} from './workspace-defaults.js'

const custom: WorkspaceDefaults = {
  permissionPreset: 'read-only', defaultResumeMode: 'picker',
  launch: {
    model: 'example', reasoningEffort: 'high', contextTier: 'long_context', mode: 'plan',
    maxAutopilotContinues: 0, maxAiCredits: 12, agent: 'agent', worktree: true,
    screenReader: true, remoteControl: 'disable', remoteExport: 'disable',
  },
  otherCli: {
    claude: { model: 'claude-test', approval: 'plan', reasoningEffort: 'medium' },
    codex: { model: 'codex-test', approval: 'on-request', sandbox: 'read-only', reasoningEffort: 'high' },
    antigravity: { model: 'agy-test', approval: 'plan' },
  },
}

test('each legacy difference migrates independently, including explicit CLI defaults, equal pins and resets', () => {
  assert.equal(WORKSPACE_FIELDS.length, 22)
  for (const field of WORKSPACE_FIELDS) {
    const patch = { [field]: { value: workspaceValue(custom, field) } }
    const before = editDefaults(LEGACY_WORKSPACE_DEFAULTS, patch)
    const config = normalizeDesktopConfig({ profiles: [{ path: './offline', ...before }] })
    const profile = config.profiles[0]!
    assert.deepEqual(profile.overriddenFields, [field])
    assert.deepEqual(changedWorkspaceFields(profile, before), [])
    assert.deepEqual(normalizeDesktopConfig(config), config)
    const pinned = resolveWorkspace(custom, profile)
    assert.deepEqual(pinned.overriddenFields, [field])
    const cleared = resolveWorkspace(custom, pinned, { [field]: { value: workspaceValue(LEGACY_WORKSPACE_DEFAULTS, field) } })
    assert.deepEqual(changedWorkspaceFields(custom, cleared), [field])
    assert.deepEqual(resolveWorkspace(custom, cleared, { [field]: 'reset' }), { ...custom, overriddenFields: [] })
  }
})

test('fresh, General, repaired and customized projects share only inherited settings', () => {
  const config = normalizeDesktopConfig({ profiles: [{ id: '0123456789abcdef', path: 'repaired', otherCli: { codex: { model: 'local' } } }] })
  const local = config.profiles[0]!
  const original = structuredClone(config)
  const changes: WorkspaceChanges = { 'otherCli.codex.model': { value: 'shared' }, 'launch.worktree': { value: true } }
  const edit = { changes, revision: workspaceRevision(config) }
  const undo = prepareDefaultsEdit(config, edit).apply({})
  assert.equal(local.otherCli?.codex?.model, 'local')
  assert.equal(local.launch.worktree, true)
  assert.equal(local.id, '0123456789abcdef')
  assert.throws(() => prepareDefaultsEdit(config, edit), /changed/)
  assert.equal(workspaceConfigProblem(config, normalizeDesktopConfig(config)), undefined)
  undo()
  assert.deepEqual(config, original)
  prepareDefaultsEdit(config, edit).apply({})
  const general = activateWorkspaceProfile(config, resolve('General'), new Set(), { general: true })
  const fresh = activateWorkspaceProfile(config, resolve('fresh'))
  assert.equal(general.general, true)
  assert.deepEqual(general.overriddenFields, [])
  assert.equal(general.launch.worktree, true)
  assert.equal(fresh.otherCli?.codex?.model, 'shared')
  assert.notEqual(general.launch, fresh.launch)
  assert.notEqual(general.otherCli?.codex, config.workspaceDefaults.otherCli?.codex)
  assert.equal(workspaceConfigProblem(config, normalizeDesktopConfig(config)), undefined)
})

test('copy and unpin are atomic, including rollback and stale previews', () => {
  const config = normalizeDesktopConfig({ profiles: [{ path: 'a', launch: { agent: 'source' } }, { path: 'b' }] })
  const source = config.profiles[0]!
  const edit = { changes: { 'launch.agent': { value: 'source' } }, revision: workspaceRevision(config) }
  const follow = { id: source.id, fields: ['launch.agent' as const] }
  assert.throws(() => prepareDefaultsEdit(config, { ...edit, changes: {}, follow }), /copy/)
  const before = structuredClone(config)
  const undo = prepareDefaultsEdit(config, { ...edit, follow }).apply({})
  assert.deepEqual(source.overriddenFields, [])
  assert.ok(config.profiles.every(item => item.launch.agent === 'source'))
  undo()
  assert.deepEqual(config, before)
  source.tabs.push({ title: 'new tab', lastSessionId: null })
  assert.throws(() => prepareDefaultsEdit(config, edit), /changed/)
  source.tabs = []
  activateWorkspaceProfile(config, 'third')
  assert.throws(() => prepareDefaultsEdit(config, edit), /changed/)
})

test('neither a global edit nor a workspace reset may bypass a pinned Codex sandbox, including CLI settings', () => {
  const config = normalizeDesktopConfig({ profiles: [{ path: 'project', otherCli: { codex: { sandbox: 'read-only' } } }] })
  const profile = config.profiles[0]!
  const changes = { 'otherCli.codex.approval': { value: 'allow-all' } }
  assert.throws(() => prepareDefaultsEdit(config, { revision: workspaceRevision(config), changes }), /project.*bypass/)
  const wide = editDefaults(config.workspaceDefaults, changes)
  for (const value of ['read-only', null]) {
    const pinned = resolveWorkspace(wide, profile, { 'otherCli.codex.approval': { value: 'on-request' }, 'otherCli.codex.sandbox': { value } })
    validateLaunchSettings(pinned, profile)
    assert.throws(() => validateLaunchSettings(resolveWorkspace(wide, pinned, { 'otherCli.codex.approval': 'reset' }), pinned), /bypass/)
  }
})

test('invalid model changes fail before requesting catalogs, with the setting identified', () => {
  const config = normalizeDesktopConfig(null)
  const prepare = (changes: WorkspaceChanges) => prepareDefaultsEdit(config, { changes, revision: workspaceRevision(config) })
  assert.throws(() => prepare({ 'launch.model': { value: 123 } }), /Invalid setting for Copilot model/)
  assert.throws(() => prepare({ 'otherCli.claude.model': { value: true } }), /Invalid claude model/)
  assert.throws(() => prepare({ 'launch.model': { value: '--flag' } }), /Invalid setting for Copilot model/)
  assert.equal(config.workspaceDefaults.launch.model, '')
})

test('unknown selectors survive migration, cannot be promoted, and can be removed', () => {
  const config = normalizeDesktopConfig({ profiles: [{ path: 'old', otherCli: { claude: { approval: 'future-level' } } }] })
  const profile = config.profiles[0]!
  const changes = { 'otherCli.claude.approval': { value: 'future-level' } }
  assert.deepEqual(profile.overriddenFields, ['otherCli.claude.approval'])
  assert.throws(() => prepareDefaultsEdit(config, { revision: workspaceRevision(config), changes }), /does not support/)
  assert.throws(() => prepareDefaultsEdit(config, { revision: workspaceRevision(config), changes: JSON.parse('{"__proto__":{"value":true}}') }), /Invalid/)
  validateLaunchSettings(resolveWorkspace(config.workspaceDefaults, profile, { 'otherCli.claude.approval': 'reset' }), profile)
})

test('new defaults validate future workspaces and existing local reviewer lists against the effective model', () => {
  const config = normalizeDesktopConfig(null)
  const entries = [{ id: 'entry', cli: 'copilot' as const, reasoningEffort: 'high' }]
  const edit = () => prepareDefaultsEdit(config, { revision: workspaceRevision(config), changes: { 'launch.model': { value: 'small' } } })
  const catalogs = { copilot: [{ id: 'small', label: 'Small', efforts: ['low'] }] }
  config.reviewerEntries = entries
  assert.throws(() => edit().apply(catalogs), /Desktop defaults.*does not support/)
  config.reviewerEntries = [{ id: 'entry', cli: 'copilot' }]
  const local = activateWorkspaceProfile(config, 'project')
  local.reviewerOverride = true
  local.reviewerEntries = entries
  assert.deepEqual(edit().required, ['copilot'])
  assert.throws(() => edit().apply(catalogs), /project.*does not support/)
  assert.equal(local.launch.model, '')
  local.general = true
  edit().apply(catalogs)
  assert.equal(local.launch.model, 'small')
})

test('rollback removes provisional defaults from a workspace created during a pending save', () => {
  const config = normalizeDesktopConfig(null)
  const undo = prepareDefaultsEdit(config, {
    revision: workspaceRevision(config), changes: { permissionPreset: { value: 'full-access' } },
  }).apply({})
  const added = activateWorkspaceProfile(config, 'new')
  assert.equal(added.permissionPreset, 'full-access')
  undo()
  assert.equal(added.permissionPreset, 'default')
  assert.equal(workspaceConfigProblem(config, normalizeDesktopConfig(config)), undefined)
})
