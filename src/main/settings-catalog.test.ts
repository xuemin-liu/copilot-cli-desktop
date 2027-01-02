import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
  type DesktopPreferences,
} from './desktop-config.js'
import {
  ALL_CATALOG_ENTRIES,
  applyPreferenceCascades,
  checkDefaultsAccessExclusion,
  checkPreferenceCliWritable,
  checkWorkspaceAccessExclusion,
  PREFERENCE_ALLOWED_KEYS,
  PREFERENCE_CATALOG,
  projectSettingsForCli,
  searchSettingsCatalog,
  simulatePreferencePatch,
  validatePreferenceValues,
  WORKSPACE_FIELD_CATALOG,
} from './settings-catalog.js'
import {
  ACCESS_FIELDS,
  LEGACY_WORKSPACE_DEFAULTS,
  WORKSPACE_FIELDS,
} from './workspace-defaults.js'

function defaultPreferences(): DesktopPreferences {
  const {
    closeBehavior, trayEnabled, notifications, automaticUpdateChecks,
    allowClaudeAutoUpdate, allowAntigravityAutoUpdate, autoUpdateCodex,
    globalShortcutEnabled, reopenShortcut, browserProfile, browserOverrides,
    scheduleLimits, gitReadTimeoutSeconds, gitFetchTimeoutSeconds,
    automationRuleLimit, automationDiscoverySeconds, automationRetrySeconds,
    worktreeTimeoutMinutes, worktreeCleanup, meetingMaxRounds,
    meetingRoundTimeoutMinutes, meetingSeatJoinMinutes, meetingSeatDeliveryMinutes,
    meetingDiscussion, multipleDocuments, maxSessionTabs, conversationOnly,
    hiddenReviewerSlots, reviewerListLimit, meetingParticipantLimit,
    desktopControl, openFilesOutsideWorkspace, turnCheckpoints,
    reviewerEntries, reviewerAllowAll, prReviewRoundLimit, prVerificationMode,
    prReviewMaxRounds, prReviewerTimeoutMinutes, rereviewOnTargetAdvance,
    minorFindingDeferral, minorFindingDeferralRounds, disabledClis, showCliUsage,
  } = DEFAULT_DESKTOP_CONFIG
  return {
    closeBehavior, trayEnabled, notifications, automaticUpdateChecks,
    allowClaudeAutoUpdate, allowAntigravityAutoUpdate, autoUpdateCodex,
    globalShortcutEnabled, reopenShortcut, browserProfile, browserOverrides,
    scheduleLimits: { ...scheduleLimits }, gitReadTimeoutSeconds, gitFetchTimeoutSeconds,
    automationRuleLimit, automationDiscoverySeconds, automationRetrySeconds,
    worktreeTimeoutMinutes, worktreeCleanup, meetingMaxRounds,
    meetingRoundTimeoutMinutes, meetingSeatJoinMinutes, meetingSeatDeliveryMinutes,
    meetingDiscussion, multipleDocuments, maxSessionTabs, conversationOnly,
    hiddenReviewerSlots, reviewerListLimit, meetingParticipantLimit,
    desktopControl, openFilesOutsideWorkspace, turnCheckpoints,
    reviewerEntries: reviewerEntries.map((entry) => ({ ...entry })),
    reviewerAllowAll, prReviewRoundLimit, prVerificationMode,
    prReviewMaxRounds, prReviewerTimeoutMinutes, rereviewOnTargetAdvance,
    minorFindingDeferral, minorFindingDeferralRounds, disabledClis: [...disabledClis], showCliUsage,
  }
}

test('catalog covers every DesktopPreferences key and WorkspaceField without leaking settingsRevision', () => {
  const prefs = defaultPreferences()
  for (const key of Object.keys(prefs) as Array<keyof DesktopPreferences>) {
    assert.ok(Object.hasOwn(PREFERENCE_CATALOG, key), `missing preference catalog entry: ${key}`)
    assert.ok(PREFERENCE_ALLOWED_KEYS.has(key), `missing allowed key: ${key}`)
  }
  assert.equal(PREFERENCE_ALLOWED_KEYS.has('settingsRevision' as keyof DesktopPreferences), false)
  for (const field of WORKSPACE_FIELDS) {
    assert.ok(Object.hasOwn(WORKSPACE_FIELD_CATALOG, field), `missing workspace field entry: ${field}`)
    const entry = WORKSPACE_FIELD_CATALOG[field]
    if (ACCESS_FIELDS.includes(field)) {
      assert.equal(entry.risk, 'access', field)
      assert.equal(entry.cliWrite, 'ui-only', field)
    } else {
      assert.equal(entry.risk, 'low', field)
      assert.equal(entry.cliWrite, 'confirmed', field)
    }
  }
  for (const key of ['browserProfile', 'browserOverrides', 'desktopControl', 'openFilesOutsideWorkspace', 'reviewerAllowAll', 'disabledClis'] as const) {
    assert.equal(PREFERENCE_CATALOG[key].cliWrite, 'ui-only', key)
  }
  assert.equal(PREFERENCE_CATALOG.turnCheckpoints.cliWrite, 'enable-only')
  const providerBaseUrl = ALL_CATALOG_ENTRIES.find((entry) => entry.canonicalKey === 'provider.baseUrl')
  assert.equal(providerBaseUrl?.cliRead, 'excluded')
  assert.equal(providerBaseUrl?.cliWrite, 'ui-only')
})

test('validatePreferenceValues preserves exact legacy error messages and ordering', () => {
  assert.throws(() => validatePreferenceValues({}), /Invalid desktop preferences/)
  assert.throws(() => validatePreferenceValues({ settingsRevision: 1 }), /Invalid desktop preferences/)
  assert.throws(() => validatePreferenceValues({ unknownKey: true }), /Invalid desktop preferences/)
  assert.throws(() => validatePreferenceValues({ disabledClis: ['invalid-cli'] }), /Invalid disabled CLI list/)
  assert.throws(() => validatePreferenceValues({ disabledClis: ['invalid-cli'], notifications: 'bad' }), /Invalid disabled CLI list/)
  assert.throws(() => validatePreferenceValues({ reviewerEntries: 'not-an-array' }), /reviewer/i)
  assert.throws(() => validatePreferenceValues({ notifications: 'yes' }), /Invalid desktop preferences/)
  assert.throws(() => validatePreferenceValues({ closeBehavior: 'invalid' }), /Invalid desktop preferences/)
  assert.throws(() => validatePreferenceValues({ meetingSeatJoinMinutes: 0 }), /Invalid desktop preferences/)
  // Queue-validated keys pass upfront validation when paired with valid keys.
  assert.doesNotThrow(() => validatePreferenceValues({ scheduleLimits: 'checked-in-queue', hiddenReviewerSlots: 'checked-in-queue' }))
})

test('applyPreferenceCascades and simulatePreferencePatch handle tray cascade and queue validators', () => {
  const current = { ...defaultPreferences(), trayEnabled: true, closeBehavior: 'tray' as const }
  const cascaded = applyPreferenceCascades({ trayEnabled: false, closeBehavior: 'tray' as const })
  assert.equal(cascaded.closeBehavior, 'ask')

  const simulated = simulatePreferencePatch(current, { trayEnabled: false })
  assert.equal(simulated.next.trayEnabled, false)
  assert.equal(simulated.next.closeBehavior, 'ask')
  assert.deepEqual(simulated.cascadedKeys, ['closeBehavior'])
  assert.deepEqual(simulated.changedKeys.sort(), ['closeBehavior', 'trayEnabled'])

  assert.throws(() => simulatePreferencePatch(current, { scheduleLimits: { maxActive: 1 } }), /Provide all six schedule limits/)
  assert.throws(() => simulatePreferencePatch(current, { hiddenReviewerSlots: 0 }), /whole number/)
})

test('checkPreferenceCliWritable enforces UI-only and enable-only turnCheckpoints rules', () => {
  assert.equal(checkPreferenceCliWritable({ notifications: false }).allowed, true)
  assert.equal(checkPreferenceCliWritable({ turnCheckpoints: true }).allowed, true)
  assert.equal(checkPreferenceCliWritable({ turnCheckpoints: false }).allowed, false)
  assert.equal(checkPreferenceCliWritable({ browserProfile: 'shared' }).allowed, false)
  assert.equal(checkPreferenceCliWritable({ browserOverrides: 'shared' }).allowed, false)
  assert.equal(checkPreferenceCliWritable({ desktopControl: true }).allowed, false)
  assert.equal(checkPreferenceCliWritable({ openFilesOutsideWorkspace: true }).allowed, false)
  assert.equal(checkPreferenceCliWritable({ reviewerAllowAll: false }).allowed, false)
  assert.equal(checkPreferenceCliWritable({ disabledClis: ['codex'] }).allowed, false)
  assert.equal(checkPreferenceCliWritable({ toString: true }).allowed, false)
  assert.equal(checkPreferenceCliWritable({ constructor: true }).allowed, false)
  assert.equal(checkPreferenceCliWritable({ hasOwnProperty: true }).allowed, false)
})

test('checkWorkspaceAccessExclusion enforces individual-field path, inactiveLaunchPins, and access pins', () => {
  const defaults = structuredClone(LEGACY_WORKSPACE_DEFAULTS)
  const following = { ...structuredClone(defaults), useDesktopDefaults: true, overriddenFields: [] }

  // Rejects explicit mode switches.
  assert.equal(checkWorkspaceAccessExclusion(defaults, following, { 'launch.model': { value: 'gpt-5' } }, false).allowed, false)
  assert.equal(checkWorkspaceAccessExclusion(defaults, following, {}, true).allowed, false)

  // Allows non-access individual field edit and flags loss of useDesktopDefaults.
  const modelEdit = checkWorkspaceAccessExclusion(defaults, following, { 'launch.model': { value: 'gpt-5' } })
  assert.equal(modelEdit.allowed, true)
  assert.equal(modelEdit.losesDesktopDefaultsFlag, true)
  assert.deepEqual(modelEdit.resolved?.overriddenFields, ['launch.model'])

  // Allows empty changes even when inactiveLaunchPins exists (e.g. non-launch edits).
  const withEmptyInactive = { ...following, inactiveLaunchPins: {} }
  assert.equal(checkWorkspaceAccessExclusion(defaults, withEmptyInactive, {}).allowed, true)
  // Rejects non-empty changes when inactiveLaunchPins exists, including {}.
  assert.equal(checkWorkspaceAccessExclusion(defaults, withEmptyInactive, { 'launch.model': { value: 'gpt-5' } }).allowed, false)

  // Rejects direct access fields and access-pin resets.
  assert.equal(checkWorkspaceAccessExclusion(defaults, following, { permissionPreset: { value: 'full-access' } }).allowed, false)
  const pinnedAccess = { ...structuredClone(defaults), permissionPreset: 'read-only' as const, useDesktopDefaults: false, overriddenFields: ['permissionPreset' as const] }
  assert.equal(checkWorkspaceAccessExclusion(defaults, pinnedAccess, { permissionPreset: 'reset' }).allowed, false)

  // Defaults access exclusion blocks ACCESS_FIELDS and reset.
  assert.equal(checkDefaultsAccessExclusion(defaults, { 'launch.model': { value: 'gpt-5' } }).allowed, true)
  assert.equal(checkDefaultsAccessExclusion(defaults, { 'launch.model': 'reset' }).allowed, false)
  assert.equal(checkDefaultsAccessExclusion(defaults, { 'otherCli.claude.approval': { value: 'allow-all' } }).allowed, false)
  assert.equal(checkDefaultsAccessExclusion(defaults, { toString: { value: true } } as never).allowed, false)
  assert.equal(checkWorkspaceAccessExclusion(defaults, following, { constructor: { value: true } } as never).allowed, false)
})

test('projectSettingsForCli allowlists fields and omits tabs, raw paths, provider.baseUrl, and wslHistoryModel secrets', () => {
  const local = createWorkspaceProfile(resolve('Secret', 'ProjectA'))
  local.tabs = [{ title: 'Private Tab', lastSessionId: '11111111-1111-1111-1111-111111111111' }]
  const wslProfile = createWorkspaceProfile({ guid: '{11111111-1111-1111-1111-111111111111}', name: 'Ubuntu', root: '/home/secret/repo' })
  wslProfile.wslHistoryModel = {
    location: 'wsl:{11111111-1111-1111-1111-111111111111}:/home/secret/repo',
    title: true,
    summary: false,
    auth: 'copilot',
    login: 'private-user',
    host: 'ghe.internal.example',
    model: 'gpt-5-mini',
  }

  const input = {
    settingsRevision: 7,
    settingsReadOnly: false,
    launchAtLogin: false,
    launchAtLoginAvailable: true,
    preferences: defaultPreferences(),
    workspaceDefaults: structuredClone(LEGACY_WORKSPACE_DEFAULTS),
    tieredReview: structuredClone(DEFAULT_DESKTOP_CONFIG.tieredReview),
    provider: { type: 'openai', baseUrl: 'https://secret.example/v1?api_key=leak', model: 'm1', offline: false },
    profiles: [local, wslProfile],
  }

  const single = projectSettingsForCli(input, { callerWorkspaceId: local.id })
  assert.equal(single.workspaces.length, 1)
  assert.equal(single.workspaces[0]?.id, local.id)
  assert.equal(single.workspaces[0]?.isCurrentWorkspace, true)
  assert.equal(single.provider.baseUrlConfigured, true)
  const serializedSingle = JSON.stringify(single)
  assert.equal(serializedSingle.includes('api_key=leak'), false)
  assert.equal(serializedSingle.includes('Secret'), false)
  assert.equal(serializedSingle.includes('Private Tab'), false)

  const all = projectSettingsForCli(input, { callerWorkspaceId: local.id, includeAllWorkspaces: true })
  assert.equal(all.workspaces.length, 2)
  const projectedWsl = all.workspaces.find((item) => item.id === wslProfile.id)!
  assert.equal(projectedWsl.isWsl, true)
  assert.equal(projectedWsl.wslDistroName, 'Ubuntu')
  assert.deepEqual(projectedWsl.wslHistoryModel, {
    title: true,
    summary: false,
    auth: 'copilot',
    model: 'gpt-5-mini',
  })
  const serializedAll = JSON.stringify(all)
  assert.equal(serializedAll.includes('/home/secret/repo'), false)
  assert.equal(serializedAll.includes('private-user'), false)
  assert.equal(serializedAll.includes('ghe.internal.example'), false)
})

test('searchSettingsCatalog ranks partial and synonym matches including "close to tray"', () => {
  const trayMatches = searchSettingsCatalog('close to tray')
  assert.ok(trayMatches.length >= 2)
  const topKeys = trayMatches.slice(0, 2).map((match) => match.entry.canonicalKey)
  assert.ok(topKeys.includes('app.closeBehavior'), `expected app.closeBehavior in ${topKeys.join(', ')}`)
  assert.ok(topKeys.includes('app.trayEnabled'), `expected app.trayEnabled in ${topKeys.join(', ')}`)

  const scoped = searchSettingsCatalog('model', { scope: 'workspaceDefaults' })
  assert.ok(scoped.length > 0)
  assert.ok(scoped.every((match) => match.entry.scope === 'workspaceDefaults'))

  const bySection = searchSettingsCatalog('', { section: 'Turn checkpoints' })
  assert.deepEqual(bySection.map((match) => match.entry.canonicalKey), ['app.turnCheckpoints'])

  const tieredMatches = searchSettingsCatalog('tiered', { scope: 'tieredReview' })
  assert.ok(tieredMatches.length > 0)
  assert.ok(tieredMatches.every((match) => match.entry.canonicalKey === 'app.tieredReview' || match.entry.canonicalKey === 'workspace.tieredReview'))

  const providerMatches = searchSettingsCatalog('offline', { scope: 'provider' })
  assert.ok(providerMatches.some((match) => match.entry.canonicalKey === 'provider.offline'))
  assert.ok(providerMatches.every((match) => match.entry.canonicalKey.startsWith('provider.')))

  for (const entry of ALL_CATALOG_ENTRIES) {
    assert.ok(entry.uiSearchQuery.trim().length > 0, `expected non-empty uiSearchQuery for ${entry.canonicalKey}`)
  }
})
