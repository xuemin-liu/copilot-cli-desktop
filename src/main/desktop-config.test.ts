import assert from 'node:assert/strict'
import fs, { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { DEFAULT_SCHEDULE_LIMITS, SCHEDULE_LIMIT_FIELDS, scheduleLimitsError } from './schedule-limits.js'
import {
  DEFAULT_DESKTOP_CONFIG,
  MAX_PROFILES,
  activateWorkspaceProfile,
  activeWorkspaceProfile,
  normalizeDesktopConfig,
  preferenceRollback,
  queueConfigWrite,
  readDesktopConfig,
  readDesktopConfigSnapshot,
  backupWorkspaceSettings,
  WorkspaceSourceChangedError,
  readRestoredTabs,
  removeWorkspaceProfile,
  restoreWorkspaceProfile,
  recordDesktopVersion,
  workspaceProfileId,
  writeDesktopConfig,
  type DesktopConfig,
} from './desktop-config.js'

async function withTempFile(run: (filename: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'copilot-desktop-config-'))
  try {
    await run(join(dir, 'desktop.json'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('saved browser profiles round-trip with terminal tabs and reject invalid identifiers', async () => {
  await withTempFile(async filename => {
    const config = structuredClone(DEFAULT_DESKTOP_CONFIG)
    const profile = activateWorkspaceProfile(config, 'C:\\work\\browser')
    const id = 'ABCDEFAB-1111-4111-8111-111111111111'
    profile.tabs = [
      { title: 'Remembered', lastSessionId: null, browserProfileId: id },
      { title: 'Legacy', lastSessionId: null },
      { title: 'Invalid', lastSessionId: null, browserProfileId: '../outside' },
    ]
    await writeDesktopConfig(filename, config)
    assert.deepEqual((await readDesktopConfig(filename)).profiles[0]!.tabs, [
      { title: 'Remembered', lastSessionId: null, browserProfileId: id.toLowerCase() },
      { title: 'Legacy', lastSessionId: null },
      { title: 'Invalid', lastSessionId: null },
    ])
  })
})

test('readDesktopConfig returns defaults when the file does not exist', async () => {
  await withTempFile(async (filename) => {
    const config = await readDesktopConfig(filename);
    assert.deepEqual(config, DEFAULT_DESKTOP_CONFIG)
  })
})

test('turn checkpoints are on by default and turn off only for an explicit false', () => {
  assert.equal(DEFAULT_DESKTOP_CONFIG.turnCheckpoints, true)
  assert.equal(normalizeDesktopConfig({}).turnCheckpoints, true)
  for (const value of ['false', 0, 'no', null, {}]) assert.equal(normalizeDesktopConfig({ turnCheckpoints: value }).turnCheckpoints, true, String(value))
  assert.equal(normalizeDesktopConfig({ turnCheckpoints: false }).turnCheckpoints, false)
  assert.equal(normalizeDesktopConfig(JSON.parse(JSON.stringify(normalizeDesktopConfig({ turnCheckpoints: false })))).turnCheckpoints, false, 'kept across a save and reload')
})

test('reviewer limits default independently and larger reviewer lists survive restart and invalid stored limits', async () => {
  const limits = ({ hiddenReviewerSlots, reviewerListLimit, meetingParticipantLimit }: DesktopConfig) =>
    [hiddenReviewerSlots, reviewerListLimit, meetingParticipantLimit]
  for (const config of [DEFAULT_DESKTOP_CONFIG, normalizeDesktopConfig({}), normalizeDesktopConfig({
    hiddenReviewerSlots: 51, reviewerListLimit: 3.5, meetingParticipantLimit: '12',
  })]) assert.deepEqual(limits(config), [12, 8, 8])
  await withTempFile(async filename => {
    const config = structuredClone(DEFAULT_DESKTOP_CONFIG)
    Object.assign(config, { hiddenReviewerSlots: 20, reviewerListLimit: 13, meetingParticipantLimit: 16 })
    const entries = Array.from({ length: 12 }, (_, i) => ({ cli: 'codex' as const, id: String(i) }))
    config.reviewerEntries = entries
    config.tieredReview = { ...config.tieredReview, tier: 'lite', reviewers: entries, concurrency: 10, quorum: 9 }
    const profile = activateWorkspaceProfile(config, dirname(filename))
    profile.reviewerOverride = false
    profile.inactiveReviewerEntries = entries
    profile.tieredReview = config.tieredReview
    await writeDesktopConfig(filename, config)
    const loaded = await readDesktopConfig(filename)
    assert.deepEqual(limits(loaded), [20, 13, 16])
    const recovered = normalizeDesktopConfig({ ...loaded, reviewerListLimit: null })
    assert.deepEqual(limits(recovered), [20, 8, 16])
    assert.deepEqual(recovered.reviewerEntries, entries)
    assert.deepEqual(recovered.profiles[0]?.inactiveReviewerEntries, entries)
    assert.deepEqual(recovered.tieredReview, config.tieredReview)
    assert.deepEqual(recovered.profiles[0]?.tieredReview, config.tieredReview)
  })
})

test('reviewer entries migrate legacy CLIs and round-trip global and workspace overrides', async () => {
  assert.deepEqual(DEFAULT_DESKTOP_CONFIG.reviewerEntries.map((entry) => entry.cli), ['copilot'])
  assert.equal(DEFAULT_DESKTOP_CONFIG.reviewerAllowAll, true)
  assert.equal('reviewerStartPrompt' in normalizeDesktopConfig({ reviewerStartPrompt: true }), false)
  assert.deepEqual(normalizeDesktopConfig({}).reviewerEntries.map((entry) => entry.cli), ['copilot'])
  assert.equal(normalizeDesktopConfig({}).reviewerAllowAll, true)
  for (const value of ['false', 0, null, {}]) assert.equal(normalizeDesktopConfig({ reviewerAllowAll: value }).reviewerAllowAll, true, String(value))
  assert.equal(normalizeDesktopConfig({ reviewerAllowAll: false }).reviewerAllowAll, false)
  assert.deepEqual(normalizeDesktopConfig({ reviewerClis: ['antigravity', 'codex', 'claude'] }).reviewerEntries.map((entry) => entry.cli), ['claude', 'codex', 'antigravity'])
  assert.deepEqual(normalizeDesktopConfig({ reviewerClis: ['unknown-cli'] }).reviewerEntries.map((entry) => entry.cli), ['copilot'])
  await withTempFile(async filename => {
    const config = structuredClone(DEFAULT_DESKTOP_CONFIG)
    config.reviewerEntries = [{ id: 'one', cli: 'codex', model: 'first', reasoningEffort: 'high' }, { id: 'two', cli: 'codex', model: 'second' }]
    config.reviewerAllowAll = false
    const profile = activateWorkspaceProfile(config, 'C:\\work\\reviewers')
    profile.reviewerEntries = [{ id: 'workspace', cli: 'claude' }]
    await writeDesktopConfig(filename, config)
    const loaded = await readDesktopConfig(filename)
    assert.deepEqual(loaded.reviewerEntries, config.reviewerEntries)
    assert.equal(loaded.reviewerAllowAll, false)
    assert.deepEqual(loaded.profiles[0]?.reviewerEntries, profile.reviewerEntries)
    assert.deepEqual(normalizeDesktopConfig({ profiles: [{ ...profile, reviewerEntries: undefined, reviewerClis: ['codex'] }] }).profiles[0]?.reviewerEntries, [{ id: 'legacy-codex', cli: 'codex' }])
  })
})

test('the workspace reviewer override is its own setting: upgraded, kept off with its list, and fail-closed', async () => {
  const own = [{ id: 'own-2', cli: 'codex', model: 'm', reasoningEffort: 'high' }, { id: 'own-1', cli: 'claude' }]
  const fields = (profile: Record<string, unknown>) => {
    const loaded = normalizeDesktopConfig({ profiles: [{ path: 'C:\work\a', ...profile }] }).profiles[0]!
    return { reviewerOverride: loaded.reviewerOverride, reviewerEntries: loaded.reviewerEntries, inactiveReviewerEntries: loaded.inactiveReviewerEntries }
  }
  const none = { reviewerOverride: undefined, reviewerEntries: undefined, inactiveReviewerEntries: undefined }
  // Before the switch existed, a workspace with its own list used it (legacy reviewerClis too), and one without inherited.
  assert.deepEqual(fields({ reviewerEntries: own }), { ...none, reviewerOverride: true, reviewerEntries: own })
  assert.deepEqual(fields({ reviewerClis: ['codex'] }), { ...none, reviewerOverride: true, reviewerEntries: [{ id: 'legacy-codex', cli: 'codex' }] })
  assert.deepEqual(fields({}), none)
  assert.deepEqual(fields({ reviewerEntries: [] }), none)
  assert.deepEqual(fields({ reviewerEntries: [{ id: 'bad', cli: 'unknown' }] }), none)
  // A saved switch is kept: on with nothing valid stays an empty override, never the global list.
  assert.deepEqual(fields({ reviewerOverride: true, reviewerEntries: [{ id: 'bad', cli: 'unknown' }] }), { ...none, reviewerOverride: true, reviewerEntries: [] })
  assert.deepEqual(fields({ reviewerOverride: true }), { ...none, reviewerOverride: true, reviewerEntries: [] })
  assert.deepEqual(fields({ reviewerOverride: true, reviewerEntries: own, inactiveReviewerEntries: [{ id: 'x', cli: 'copilot' }] }), { ...none, reviewerOverride: true, reviewerEntries: own })
  // Off keeps the list under its own key, an emptied list included; never having one stays absent.
  assert.deepEqual(fields({ reviewerOverride: false, inactiveReviewerEntries: own }), { ...none, reviewerOverride: false, inactiveReviewerEntries: own })
  assert.deepEqual(fields({ reviewerOverride: false, inactiveReviewerEntries: [] }), { ...none, reviewerOverride: false, inactiveReviewerEntries: [] })
  assert.deepEqual(fields({ reviewerOverride: false }), { ...none, reviewerOverride: false })
  assert.deepEqual(fields({ reviewerOverride: false, reviewerEntries: own }), { ...none, reviewerOverride: false }, 'an off switch never runs a list')
  await withTempFile(async filename => {
    const config = structuredClone(DEFAULT_DESKTOP_CONFIG)
    const off = activateWorkspaceProfile(config, 'C:\work\off')
    Object.assign(off, { reviewerOverride: false, inactiveReviewerEntries: own })
    const empty = activateWorkspaceProfile(config, 'C:\work\empty')
    Object.assign(empty, { reviewerOverride: true, reviewerEntries: [] })
    await writeDesktopConfig(filename, config)
    const loaded = await readDesktopConfig(filename)
    const byPath = (path: string) => loaded.profiles.find((profile) => profile.path?.endsWith(path))!
    assert.equal(byPath('off').reviewerOverride, false)
    assert.deepEqual(byPath('off').inactiveReviewerEntries, own, 'the same entries, order, models and efforts come back')
    assert.equal(byPath('off').reviewerEntries, undefined, 'an older build sees no list to run')
    assert.equal(byPath('empty').reviewerOverride, true)
    assert.deepEqual(byPath('empty').reviewerEntries, [])
  })
})

test('opening files outside the workspace is off by default and turns on only for an explicit true', () => {
  assert.equal(DEFAULT_DESKTOP_CONFIG.openFilesOutsideWorkspace, false)
  assert.equal(normalizeDesktopConfig({}).openFilesOutsideWorkspace, false)
  for (const value of ['true', 1, 'yes', null, {}]) assert.equal(normalizeDesktopConfig({ openFilesOutsideWorkspace: value }).openFilesOutsideWorkspace, false, String(value))
  assert.equal(normalizeDesktopConfig({ openFilesOutsideWorkspace: true }).openFilesOutsideWorkspace, true)
  assert.equal(normalizeDesktopConfig(JSON.parse(JSON.stringify(normalizeDesktopConfig({ openFilesOutsideWorkspace: true })))).openFilesOutsideWorkspace, true, 'kept across a save and reload')
})

test('the session tab limit defaults to 20 and keeps only a whole number from 1 to 50', () => {
  assert.equal(DEFAULT_DESKTOP_CONFIG.maxSessionTabs, 20)
  assert.equal(normalizeDesktopConfig({}).maxSessionTabs, 20)
  for (const value of [null, '30', 0, -1, 2.5, 51, NaN, Infinity]) {
    assert.equal(normalizeDesktopConfig({ maxSessionTabs: value }).maxSessionTabs, 20, String(value))
  }
  for (const value of [1, 8, 50]) assert.equal(normalizeDesktopConfig({ maxSessionTabs: value }).maxSessionTabs, value)
})

test('automation scheduling upgrades and repairs fields independently and persists both boundaries', async () => {
  const values = (c: DesktopConfig) => [c.automationRuleLimit, c.automationDiscoverySeconds, c.automationRetrySeconds]
  assert.deepEqual(values(normalizeDesktopConfig({})), [20, 120, 120])
  for (const value of [null, '60', -1, 0, 70.5, 3601, NaN, Infinity]) {
    assert.deepEqual(values(normalizeDesktopConfig({ automationRuleLimit: value, automationDiscoverySeconds: value,
      automationRetrySeconds: 45 })), [20, 120, 45])
  }
  assert.deepEqual(values(normalizeDesktopConfig({ automationRuleLimit: 101, automationDiscoverySeconds: 59,
    automationRetrySeconds: 29 })), [20, 120, 120])
  await withTempFile(async filename => {
    for (const [limit, discovery, retry] of [[1, 60, 30], [100, 3600, 3600], [20, 120, 120]] as const) {
      await writeDesktopConfig(filename, { ...DEFAULT_DESKTOP_CONFIG, automationRuleLimit: limit,
        automationDiscoverySeconds: discovery, automationRetrySeconds: retry })
      assert.deepEqual(values(await readDesktopConfig(filename)), [limit, discovery, retry])
    }
  })
})

test('Git rule deadlines default independently on upgrade and survive round-trip and reset', async () => {
  const values = (config: DesktopConfig) => [config.gitReadTimeoutSeconds, config.gitFetchTimeoutSeconds]
  assert.deepEqual(values(normalizeDesktopConfig({})), [30, 180])
  for (const value of [null, '10', 0, -1, 1.5, 1801, NaN, Infinity]) {
    assert.deepEqual(values(normalizeDesktopConfig({ gitReadTimeoutSeconds: value, gitFetchTimeoutSeconds: 120 })), [30, 120])
    assert.deepEqual(values(normalizeDesktopConfig({ gitReadTimeoutSeconds: 10, gitFetchTimeoutSeconds: value })), [10, 180])
  }
  assert.deepEqual(values(normalizeDesktopConfig({ gitReadTimeoutSeconds: 301, gitFetchTimeoutSeconds: 301 })), [30, 301])
  await withTempFile(async filename => {
    for (const [read, fetch] of [[1, 1], [300, 1800], [30, 180]] as const) {
      await writeDesktopConfig(filename, { ...DEFAULT_DESKTOP_CONFIG, gitReadTimeoutSeconds: read, gitFetchTimeoutSeconds: fetch })
      assert.deepEqual(values(await readDesktopConfig(filename)), [read, fetch])
    }
  })
})

test('worktree timeout defaults to ten minutes, validates saved values and persists changes', async () => {
  assert.equal(normalizeDesktopConfig({}).worktreeTimeoutMinutes, 10)
  for (const value of [null, '20', 0, -1, 1.5, 1441, NaN, Infinity]) {
    assert.equal(normalizeDesktopConfig({ worktreeTimeoutMinutes: value }).worktreeTimeoutMinutes, 10)
  }
  for (const value of [1, 25, 1440]) {
    assert.equal(normalizeDesktopConfig({ worktreeTimeoutMinutes: value }).worktreeTimeoutMinutes, value)
  }
  await withTempFile(async filename => {
    await writeDesktopConfig(filename, { ...DEFAULT_DESKTOP_CONFIG, worktreeTimeoutMinutes: 25 })
    assert.equal((await readDesktopConfig(filename)).worktreeTimeoutMinutes, 25)
  })
})

test('activateWorkspaceProfile creates a profile on first use and reuses it afterward', () => {
  const config: DesktopConfig = { ...DEFAULT_DESKTOP_CONFIG, profiles: [] }
  const first = activateWorkspaceProfile(config, 'C:\\work\\project-a')
  assert.equal(first.useDesktopDefaults, true)
  assert.deepEqual(first.overriddenFields, [])
  assert.equal(first.permissionPreset, 'default')
  assert.equal(first.defaultResumeMode, 'auto-resume')
  assert.equal(first.launch.mode, 'interactive')
  assert.equal(config.activeProfileId, first.id)

  const second = activateWorkspaceProfile(config, 'C:\\work\\project-b')
  assert.equal(config.profiles.length, 2)
  assert.equal(config.profiles[0]?.id, second.id, 'most recently activated profile moves to the front')

  const reactivatedFirst = activateWorkspaceProfile(config, 'C:\\work\\project-a')
  assert.equal(reactivatedFirst.id, first.id)
  assert.equal(config.profiles.length, 2, 'reactivating an existing profile does not duplicate it')
})

test('new project, general and WSL workspaces inherit Desktop defaults when saved and reopened', async () => {
  await withTempFile(async filename => {
    const config = structuredClone(DEFAULT_DESKTOP_CONFIG)
    config.workspaceDefaults.permissionPreset = 'read-only'
    config.workspaceDefaults.otherCli = { codex: { model: 'example-model', reasoningEffort: 'high', sandbox: 'read-only' } }
    activateWorkspaceProfile(config, 'project')
    activateWorkspaceProfile(config, 'general', new Set(), { general: true })
    activateWorkspaceProfile(config, { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/project' })
    await writeDesktopConfig(filename, config)
    const reloaded = await readDesktopConfigSnapshot(filename)
    assert.equal(reloaded.readOnlyReason, undefined)
    for (const profile of reloaded.config.profiles) {
      assert.equal(profile.useDesktopDefaults, true)
      assert.deepEqual(profile.overriddenFields, [])
      assert.equal(profile.inactiveLaunchPins, undefined)
      assert.equal(profile.permissionPreset, 'read-only')
      assert.deepEqual(profile.otherCli, config.workspaceDefaults.otherCli)
    }
    assert.equal(reloaded.config.profiles.length, 3)
  })
})

test('activateWorkspaceProfile never evicts a profile with open session tabs', () => {
  const config: DesktopConfig = { ...DEFAULT_DESKTOP_CONFIG, profiles: [] }
  for (let index = 0; index < MAX_PROFILES; index += 1) {
    activateWorkspaceProfile(config, `C:\\work\\project-${index}`)
  }
  const protectedId = config.profiles.at(-1)?.id
  assert.ok(protectedId)
  const evictableId = config.profiles.at(-2)?.id
  activateWorkspaceProfile(config, 'C:\\work\\new-project', new Set([protectedId]))
  assert.equal(config.profiles.length, MAX_PROFILES)
  assert.ok(config.profiles.some((profile) => profile.id === protectedId))
  assert.ok(!config.profiles.some((profile) => profile.id === evictableId))
})

/** A path this platform splits into folders, so a workspace's name comes out the same everywhere. */
const fixturePath = (...parts: string[]): string => resolve('fixture', ...parts)

test('a general workspace keeps its type across a save and reload', () => {
  const config: DesktopConfig = { ...DEFAULT_DESKTOP_CONFIG, profiles: [] }
  activateWorkspaceProfile(config, fixturePath('general', 'PC performance'), new Set(), { general: true })
  activateWorkspaceProfile(config, fixturePath('work', 'project'))
  const reloaded = normalizeDesktopConfig(JSON.parse(JSON.stringify(config)))
  assert.equal(reloaded.profiles.find((profile) => profile.name === 'PC performance')?.general, true)
  assert.equal(reloaded.profiles.find((profile) => profile.name === 'project')?.general, undefined)
})

test('a new general workspace replaces an older general one, never a project', () => {
  const config: DesktopConfig = { ...DEFAULT_DESKTOP_CONFIG, profiles: [] }
  activateWorkspaceProfile(config, fixturePath('general', 'old'), new Set(), { general: true })
  for (let index = 1; index < MAX_PROFILES; index += 1) activateWorkspaceProfile(config, fixturePath('work', `project-${index}`))
  activateWorkspaceProfile(config, fixturePath('general', 'new'), new Set(), { general: true })
  assert.equal(config.profiles.length, MAX_PROFILES)
  assert.equal(config.profiles.filter((profile) => !profile.general).length, MAX_PROFILES - 1, 'every project stayed')
  assert.ok(!config.profiles.some((profile) => profile.name === 'old'))
})

test('a general workspace is refused when only projects could make room', () => {
  const config: DesktopConfig = { ...DEFAULT_DESKTOP_CONFIG, profiles: [] }
  for (let index = 0; index < MAX_PROFILES; index += 1) activateWorkspaceProfile(config, fixturePath('work', `project-${index}`))
  assert.throws(() => activateWorkspaceProfile(config, fixturePath('general', 'new'), new Set(), { general: true }), /Remove one before adding a general workspace/)
  assert.equal(config.profiles.length, MAX_PROFILES)
  assert.ok(config.profiles.every((profile) => !profile.general))
})

test('a new project replaces the oldest general workspace before any project', () => {
  const config: DesktopConfig = { ...DEFAULT_DESKTOP_CONFIG, profiles: [] }
  activateWorkspaceProfile(config, fixturePath('work', 'oldest-project'))
  activateWorkspaceProfile(config, fixturePath('general', 'recent'), new Set(), { general: true })
  for (let index = 2; index < MAX_PROFILES; index += 1) activateWorkspaceProfile(config, fixturePath('work', `project-${index}`))
  activateWorkspaceProfile(config, fixturePath('work', 'new-project'))
  assert.ok(config.profiles.some((profile) => profile.name === 'oldest-project'))
  assert.ok(!config.profiles.some((profile) => profile.general))
})

test('activateWorkspaceProfile refuses a new profile when every retained profile has open tabs', () => {
  const config: DesktopConfig = { ...DEFAULT_DESKTOP_CONFIG, profiles: [] }
  for (let index = 0; index < MAX_PROFILES; index += 1) {
    activateWorkspaceProfile(config, `C:\\work\\project-${index}`)
  }
  const protectedIds = new Set(config.profiles.map((profile) => profile.id))
  assert.throws(
    () => activateWorkspaceProfile(config, 'C:\\work\\overflow', protectedIds),
    /All \d+ workspaces are in use/,
  )
  assert.equal(config.profiles.length, MAX_PROFILES)
})

test('workspaceProfileId is stable across path casing on the same normalized path', () => {
  assert.equal(
    workspaceProfileId('C:\\Work\\Project'),
    workspaceProfileId('c:\\work\\project'),
  )
})

test('activeWorkspaceProfile resolves the active id, or null when unset', () => {
  const config: DesktopConfig = { ...DEFAULT_DESKTOP_CONFIG, profiles: [] }
  assert.equal(activeWorkspaceProfile(config), null)
  const profile = activateWorkspaceProfile(config, 'C:\\work\\project')
  assert.equal(activeWorkspaceProfile(config)?.id, profile.id)
})

test('recordDesktopVersion tracks the previous version as a rollback target', () => {
  const config: DesktopConfig = { ...DEFAULT_DESKTOP_CONFIG }
  assert.equal(recordDesktopVersion(config, '0.1.0'), true)
  assert.equal(config.lastRunVersion, '0.1.0')
  assert.equal(config.rollbackVersion, null)
  assert.equal(recordDesktopVersion(config, '0.1.0'), false, 'no change when the version repeats')
  assert.equal(recordDesktopVersion(config, '0.2.0'), true)
  assert.equal(config.rollbackVersion, '0.1.0')
})

test('writeDesktopConfig then readDesktopConfig round-trips profiles and settings', async () => {
  await withTempFile(async (filename) => {
    const config: DesktopConfig = { ...DEFAULT_DESKTOP_CONFIG, profiles: [], notifications: false }
    activateWorkspaceProfile(config, 'C:\\work\\project')
    await writeDesktopConfig(filename, config)
    const roundTripped = await readDesktopConfig(filename)
    assert.equal(roundTripped.profiles.length, 1)
    assert.equal(roundTripped.profiles[0]?.path, resolve('C:\\work\\project'))
    assert.equal(roundTripped.notifications, false)
    assert.equal(roundTripped.activeProfileId, config.activeProfileId)
  })
})

test('side-chat restrictions and parent session survive config persistence without replaying runtime mode', async () => {
  await withTempFile(async (filename) => {
    const config: DesktopConfig = { ...DEFAULT_DESKTOP_CONFIG, profiles: [] }
    const profile = activateWorkspaceProfile(config, 'C:\\work\\side-chat')
    profile.permissionPreset = 'full-access'
    profile.tabs = [
      { title: 'Main', lastSessionId: 'source', sessionPermissionPreset: 'default', sessionPermissionMode: 'assisted' },
      { title: 'Side', lastSessionId: 'fork', sessionPermissionPreset: 'read-only', sessionPermissionMode: 'manual', sideChat: true, sideParentSessionId: 'source' },
    ]
    await writeDesktopConfig(filename, config)
    assert.deepEqual((await readDesktopConfig(filename)).profiles[0]?.tabs, [
      profile.tabs[0],
      { title: 'Side', lastSessionId: 'fork', sessionPermissionPreset: 'read-only', sideChat: true, sideParentSessionId: 'source' },
    ])
  })
})

test('a WSL side chat keeps its Linux worktree and its restrictions, checked like any other saved worktree', () => {
  const tree = { path: '/home/u/repo.worktrees/feature', name: 'feature', branch: 'feature' }
  const side = { title: 'Side', lastSessionId: 'fork', cli: 'codex', sideChat: true, sideParentSessionId: 'source', otherCliConfig: { model: 'm', approval: 'allow-all' } }
  const [kept, invalid, native] = [
    readRestoredTabs([{ ...side, wslWorktree: tree }], '/home/u/repo')[0]!,
    readRestoredTabs([{ ...side, wslWorktree: { ...tree, path: '/home/u/repo' } }], '/home/u/repo')[0]!,
    readRestoredTabs([{ ...side, wslWorktree: tree }])[0]!,
  ]
  assert.deepEqual([kept.sideChat, kept.wslWorktree, kept.otherCliConfig], [true, tree, { model: 'm' }])
  // A folder that cannot be one is remembered as invalid, so the side chat does not open in the workspace instead.
  assert.deepEqual([invalid.wslWorktree, invalid.invalidWslWorktree], [undefined, true])
  assert.equal(native.wslWorktree, undefined)
})

test('only side chats keep a valid browser profile link to an unbound parent', () => {
  const valid = '11111111-1111-4111-8111-111111111111'
  const side = { title: 'Child', lastSessionId: null, cli: 'codex', sideChat: true, withholdAutoStart: true }
  assert.deepEqual(readRestoredTabs([
    { ...side, sideParentBrowserProfileId: valid },
    { ...side, sideParentBrowserProfileId: 'invalid' },
    { ...side, sideChat: false, sideParentBrowserProfileId: valid },
  ]), [
    { ...side, sideParentBrowserProfileId: valid },
    side,
    { title: 'Child', lastSessionId: null, cli: 'codex' },
  ])
})

test('readDesktopConfig tolerates a corrupt file by falling back to defaults', async () => {
  await withTempFile(async (filename) => {
    await writeDesktopConfig(filename, { ...DEFAULT_DESKTOP_CONFIG })
    const fs = await import('node:fs/promises')
    await fs.writeFile(filename, 'not json', 'utf8')
    const config = await readDesktopConfig(filename)
    assert.deepEqual(config, DEFAULT_DESKTOP_CONFIG)
  })
})

test('readDesktopConfig migrates legacy close-to-tray preferences safely', async () => {
  await withTempFile(async (filename) => {
    await writeFile(filename, JSON.stringify({ closeToTray: true }), 'utf8')
    assert.equal((await readDesktopConfig(filename)).closeBehavior, 'ask')

    await writeFile(filename, JSON.stringify({ closeToTray: false }), 'utf8')
    assert.equal((await readDesktopConfig(filename)).closeBehavior, 'quit')
  })
})

test('the session browser profile defaults to separate and accepts only known modes', async () => {
  await withTempFile(async (filename) => {
    assert.equal((await readDesktopConfig(filename)).browserProfile, 'separate')
    for (const browserProfile of ['separate', 'shared'] as const) {
      await writeFile(filename, JSON.stringify({ browserProfile }), 'utf8')
      assert.equal((await readDesktopConfig(filename)).browserProfile, browserProfile)
    }
    await writeFile(filename, JSON.stringify({ browserProfile: 'chrome' }), 'utf8')
    assert.equal((await readDesktopConfig(filename)).browserProfile, 'separate')
  })
})

test('readDesktopConfig accepts persisted close behavior values', async () => {
  await withTempFile(async (filename) => {
    for (const closeBehavior of ['ask', 'tray', 'quit'] as const) {
      await writeFile(filename, JSON.stringify({ closeBehavior }), 'utf8')
      assert.equal((await readDesktopConfig(filename)).closeBehavior, closeBehavior)
    }
  })
})

test('readDesktopConfig reports and sanitizes legacy provider URL credentials', async () => {
  await withTempFile(async (filename) => {
    await writeFile(filename, JSON.stringify({
      provider: { type: 'openai', baseUrl: 'https://name:secret@example.test/v1', model: 'model' },
    }), 'utf8')
    const migrations: string[] = []
    const config = await readDesktopConfig(filename, (message) => migrations.push(message))
    assert.equal(config.provider.baseUrl, 'https://example.test/v1')
    assert.equal(migrations.length, 2)
    assert.ok(migrations.some(message => message.includes('workspace launch settings')))
  })
})

test('readDesktopConfig tolerates a UTF-8 BOM and reports unparseable files', async () => {
  await withTempFile(async (filename) => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(filename, `﻿${JSON.stringify({ notifications: false })}`)
    let unparseable = false
    assert.equal((await readDesktopConfig(filename, undefined, () => { unparseable = true })).notifications, false)
    assert.equal(unparseable, false)

    await writeFile(filename, '{ "profiles": [')
    const config = await readDesktopConfig(filename, undefined, () => { unparseable = true })
    assert.equal(unparseable, true)
    assert.deepEqual(config, DEFAULT_DESKTOP_CONFIG)

    unparseable = false
    const { rm } = await import('node:fs/promises')
    await rm(filename)
    await readDesktopConfig(filename, undefined, () => { unparseable = true })
    assert.equal(unparseable, false)
  })
})

test('a saved tab keeps whether its title follows Copilot and whether a rename still has to reach Copilot', () => {
  const config = normalizeDesktopConfig({ profiles: [{ id: 'p', name: 'project', path: 'D:\project', tabs: [
    { title: 'Say hello please', lastSessionId: 'a', autoTitle: true },
    { title: 'Fix login', lastSessionId: 'b', autoTitle: false, renamePending: true },
    { title: 'Old tab', lastSessionId: 'c' },
    { title: 'Bad flags', lastSessionId: 'd', autoTitle: 'yes', renamePending: 1 },
  ] }] })
  assert.deepEqual(config.profiles[0]!.tabs, [
    { title: 'Say hello please', lastSessionId: 'a', autoTitle: true },
    { title: 'Fix login', lastSessionId: 'b', autoTitle: false, renamePending: true },
    { title: 'Old tab', lastSessionId: 'c' },
    { title: 'Bad flags', lastSessionId: 'd' },
  ])
})

test('a profile keeps valid per-CLI permission/model settings and drops malformed ones', () => {
  const config = normalizeDesktopConfig({ profiles: [{ id: 'p', name: 'project', path: 'D:\\project',
    otherCli: {
      claude: { approval: 'plan', model: 'claude-sonnet-5' },
      codex: { approval: '--bogus', sandbox: 'read-only' },
      junk: { model: 'x' },
    },
    tabs: [] }] })
  assert.deepEqual(config.profiles[0]!.otherCli, {
    claude: { approval: 'plan', model: 'claude-sonnet-5' },
    codex: { sandbox: 'read-only' },
  })
})

test('a profile with no usable per-CLI settings omits the otherCli field entirely', () => {
  const config = normalizeDesktopConfig({ profiles: [{ id: 'p', name: 'project', path: 'D:\\project',
    otherCli: { codex: { approval: 'not a level', model: '-x' } }, tabs: [] }] })
  assert.equal('otherCli' in config.profiles[0]!, false)
})

test('a non-Copilot tab keeps its snapshotted per-CLI config; an older tab stays CLI-managed', () => {
  const config = normalizeDesktopConfig({ profiles: [{ id: 'p', name: 'project', path: 'D:\\project', tabs: [
    { title: 'Claude', lastSessionId: 'a', cli: 'claude', otherCliConfig: { approval: 'acceptEdits', model: 'm', junk: 'x' } },
    { title: 'Codex (unmanaged)', lastSessionId: 'b', cli: 'codex' },
    { title: 'Codex bad snapshot', lastSessionId: 'c', cli: 'codex', otherCliConfig: { approval: 'bad value' } },
    { title: 'Claude newer level', lastSessionId: 'd', cli: 'claude', otherCliConfig: { approval: 'dontAsk', model: 'm' } },
  ] }] })
  assert.deepEqual(config.profiles[0]!.tabs, [
    { title: 'Claude', lastSessionId: 'a', cli: 'claude', otherCliConfig: { approval: 'acceptEdits', model: 'm' } },
    { title: 'Codex (unmanaged)', lastSessionId: 'b', cli: 'codex' },
    { title: 'Codex bad snapshot', lastSessionId: 'c', cli: 'codex' },
    // Kept so launch validation can name it, rather than restoring as inherit and starting under the CLI's defaults.
    { title: 'Claude newer level', lastSessionId: 'd', cli: 'claude', otherCliConfig: { approval: 'dontAsk', model: 'm' } },
  ])
})

test('a saved Claude Code or Codex side chat keeps only its model and effort; an Antigravity one is dropped', () => {
  const config = normalizeDesktopConfig({ profiles: [{ id: 'p', name: 'project', path: 'D:\\project', tabs: [
    { title: 'Claude', lastSessionId: 'a', cli: 'claude', otherCliConfig: { approval: 'allow-all', model: 'm' } },
    { title: 'Claude side', lastSessionId: 'b', cli: 'claude', otherCliConfig: { approval: 'allow-all', model: 'm', reasoningEffort: 'high' },
      sideChat: true, sideParentSessionId: 'a', sideForkSourceId: 'a' },
    { title: 'Codex side', lastSessionId: 'c', cli: 'codex', otherCliConfig: { approval: 'allow-all', sandbox: 'danger-full-access' },
      sideChat: true, sideParentSessionId: 'x' },
    { title: 'Antigravity side', lastSessionId: 'd', cli: 'antigravity', otherCliConfig: { model: 'g' }, sideChat: true },
    { title: 'Antigravity', lastSessionId: 'e', cli: 'antigravity' },
  ] }] })
  assert.deepEqual(config.profiles[0]!.tabs, [
    { title: 'Claude', lastSessionId: 'a', cli: 'claude', otherCliConfig: { approval: 'allow-all', model: 'm' } },
    { title: 'Claude side', lastSessionId: 'b', cli: 'claude', otherCliConfig: { model: 'm', reasoningEffort: 'high' },
      sideChat: true, sideParentSessionId: 'a', sideForkSourceId: 'a' },
    { title: 'Codex side', lastSessionId: 'c', cli: 'codex', sideChat: true, sideParentSessionId: 'x' },
    { title: 'Antigravity', lastSessionId: 'e', cli: 'antigravity' },
  ])
})

test('a saved tab keeps whether it was on screen, and a config from an older release loses its unloaded flag', () => {
  const config = normalizeDesktopConfig({ profiles: [{ id: 'p', name: 'project', path: 'D:\project', tabs: [
    { title: 'Asleep', lastSessionId: 'a', unloaded: true },
    { title: 'Shown', lastSessionId: 'b', active: true },
    { title: 'Bad flags', lastSessionId: 'c', unloaded: 'yes', active: 1 },
  ] }] })
  assert.deepEqual(config.profiles[0]!.tabs, [
    { title: 'Asleep', lastSessionId: 'a' },
    { title: 'Shown', lastSessionId: 'b', active: true },
    { title: 'Bad flags', lastSessionId: 'c' },
  ])
})

test('a saved tab keeps whether it was started in its own worktree', () => {
  const config = normalizeDesktopConfig({ profiles: [{ id: 'p', name: 'project', path: 'D:\project', tabs: [
    { title: 'In a worktree', lastSessionId: null, launchWorktree: true },
    { title: 'In the folder', lastSessionId: null, launchWorktree: false },
    { title: 'Older', lastSessionId: null },
    { title: 'Bad', lastSessionId: null, launchWorktree: 'yes' },
  ] }] })
  assert.deepEqual(config.profiles[0]!.tabs.map((tab) => tab.launchWorktree), [true, false, undefined, undefined])
})

test('a saved tab keeps the existing worktree it was started in', () => {
  const config = normalizeDesktopConfig({ profiles: [{ id: 'p', name: 'project', path: 'D:\\project', tabs: [
    { title: 'Existing', lastSessionId: null, launchWorktree: false, launchWorktreePath: 'D:\\project.worktrees\\feature' },
    { title: 'Older', lastSessionId: null },
    { title: 'Empty', lastSessionId: null, launchWorktreePath: '' },
    { title: 'Bad', lastSessionId: null, launchWorktreePath: 7 },
  ] }] })
  assert.deepEqual(config.profiles[0]!.tabs.map((tab) => tab.launchWorktreePath), ['D:\\project.worktrees\\feature', undefined, undefined, undefined])
})

test('only explicitly owned other-CLI and pre-created Copilot checkouts keep cleanup ownership', () => {
  const tab = { title: 'Owned', lastSessionId: null, cli: 'claude', launchWorktreePath: 'linked', ownsLaunchWorktree: true, issueDelivery: true }
  const config = normalizeDesktopConfig({ profiles: [{ id: 'p', name: 'project', path: 'D:\\project', tabs: [
    tab, { ...tab, cli: undefined, launchWorktree: true }, { ...tab, sideChat: true },
    { ...tab, ownsLaunchWorktree: 'yes' }, { ...tab, launchWorktreePath: '' },
    { ...tab, cli: undefined, launchWorktree: false }, { ...tab, cli: undefined, launchWorktree: false, sideChat: true },
    { ...tab, issueDelivery: false },
  ] }] })
  assert.deepEqual(config.profiles[0]!.tabs.map(entry => entry.issueDelivery), [true, undefined, undefined, undefined, undefined, true, undefined, false])
  assert.deepEqual(config.profiles[0]!.tabs.map(entry => entry.ownsLaunchWorktree), [true, undefined, undefined, undefined, undefined, true, undefined, true])
})

test('the Local Overrides default for new sessions is shared unless set, and a saved tab keeps its own choice', () => {
  assert.equal(normalizeDesktopConfig({}).browserOverrides, 'shared')
  assert.equal(normalizeDesktopConfig({ browserOverrides: 'private' }).browserOverrides, 'private')
  assert.equal(normalizeDesktopConfig({ browserOverrides: 'yes' }).browserOverrides, 'shared')
  const config = normalizeDesktopConfig({ profiles: [{ id: 'p', name: 'project', path: 'D:\project', tabs: [
    { title: 'Private', lastSessionId: null, privateOverrides: true },
    { title: 'Shared', lastSessionId: null },
    { title: 'Bad', lastSessionId: null, privateOverrides: 'yes' },
  ] }] })
  assert.deepEqual(config.profiles[0]!.tabs.map((tab) => tab.privateOverrides), [true, undefined, undefined])
})

test('worktree cleanup defaults to removing safe worktrees and keeps a valid saved choice', async () => {
  assert.equal(normalizeDesktopConfig({}).worktreeCleanup, 'safe')
  for (const value of [null, 'always', 1, true]) assert.equal(normalizeDesktopConfig({ worktreeCleanup: value }).worktreeCleanup, 'safe')
  for (const value of ['safe', 'ask', 'keep'] as const) assert.equal(normalizeDesktopConfig({ worktreeCleanup: value }).worktreeCleanup, value)
  await withTempFile(async filename => {
    await writeDesktopConfig(filename, { ...DEFAULT_DESKTOP_CONFIG, worktreeCleanup: 'keep' })
    assert.equal((await readDesktopConfig(filename)).worktreeCleanup, 'keep')
  })
})

test('PR verification defaults to Verified and workspace overrides survive independently of reviewer lists', async () => {
  assert.equal(normalizeDesktopConfig({}).prVerificationMode, 'verified')
  for (const invalid of [null, 'Deep', 'constructor', 1, false]) {
    const config = normalizeDesktopConfig({ prVerificationMode: invalid, profiles: [{ path: 'repo', prVerificationMode: invalid }] })
    assert.equal(config.prVerificationMode, 'verified')
    assert.equal(config.profiles[0]!.prVerificationMode, undefined)
  }
  await withTempFile(async filename => {
    const config = normalizeDesktopConfig({ prVerificationMode: 'quick', profiles: [
      { path: 'own', reviewerOverride: false, prVerificationMode: 'deep' },
      { path: 'inherit', reviewerOverride: true, reviewerEntries: [] },
      { path: 'general', general: true, prVerificationMode: 'quick' },
    ] })
    await writeDesktopConfig(filename, config)
    const loaded = await readDesktopConfig(filename)
    assert.equal(loaded.prVerificationMode, 'quick')
    assert.deepEqual(loaded.profiles.map(profile => profile.prVerificationMode), ['deep', undefined, undefined])
  })
})

test('schedule limits migrate and validate as one group', () => {
  const defaults = { maxActive: 50, maxPerSession: 10, minEveryMinutes: 5, maxEveryMinutes: 10_080, horizonDays: 30, lateGraceMinutes: 2 }
  assert.deepEqual(DEFAULT_SCHEDULE_LIMITS, defaults)
  assert.deepEqual(normalizeDesktopConfig({}).scheduleLimits, defaults)
  for (const limits of [
    { maxActive: 1, maxPerSession: 1, minEveryMinutes: 2, maxEveryMinutes: 1_440, horizonDays: 1, lateGraceMinutes: 1 },
    { maxActive: 200, maxPerSession: 50, minEveryMinutes: 43_200, maxEveryMinutes: 43_200, horizonDays: 90, lateGraceMinutes: 60 },
  ]) {
    assert.equal(scheduleLimitsError(limits), null)
    assert.deepEqual(normalizeDesktopConfig({ scheduleLimits: limits }).scheduleLimits, limits)
  }
  const invalid: unknown[] = [null, [], {}, { maxActive: 12 }, { ...defaults, other: 1 },
    { ...defaults, maxActive: 9 }, { ...defaults, minEveryMinutes: 6, maxEveryMinutes: 5 },
    { ...defaults, horizonDays: 6 }, { ...defaults, lateGraceMinutes: 5 }, { ...defaults, lateGraceMinutes: 6 }]
  for (const { key, min, max } of SCHEDULE_LIMIT_FIELDS) {
    for (const value of [min - 1, max + 1, min + 0.5, NaN, Infinity, String(min), null, true]) {
      invalid.push({ ...defaults, maxActive: 40, [key]: value })
    }
  }
  for (const scheduleLimits of invalid) {
    assert.ok(scheduleLimitsError(scheduleLimits))
    assert.deepEqual(normalizeDesktopConfig({ scheduleLimits }).scheduleLimits, defaults)
  }
})

test('a failed preference save restores the values it changed but not a newer change', () => {
  const preferences = (config: DesktopConfig) => ({
    closeBehavior: config.closeBehavior,
    trayEnabled: config.trayEnabled,
    notifications: config.notifications,
    automaticUpdateChecks: config.automaticUpdateChecks,
    allowClaudeAutoUpdate: config.allowClaudeAutoUpdate,
    allowAntigravityAutoUpdate: config.allowAntigravityAutoUpdate,
    autoUpdateCodex: config.autoUpdateCodex,
    globalShortcutEnabled: config.globalShortcutEnabled,
    reopenShortcut: config.reopenShortcut,
    browserProfile: config.browserProfile,
    browserOverrides: config.browserOverrides,
    gitReadTimeoutSeconds: config.gitReadTimeoutSeconds,
    scheduleLimits: { ...config.scheduleLimits },
    gitFetchTimeoutSeconds: config.gitFetchTimeoutSeconds,
    automationRuleLimit: config.automationRuleLimit,
    automationDiscoverySeconds: config.automationDiscoverySeconds,
    automationRetrySeconds: config.automationRetrySeconds,
    worktreeTimeoutMinutes: config.worktreeTimeoutMinutes,
    worktreeCleanup: config.worktreeCleanup,
    meetingMaxRounds: config.meetingMaxRounds,
    meetingRoundTimeoutMinutes: config.meetingRoundTimeoutMinutes,
    meetingSeatJoinMinutes: config.meetingSeatJoinMinutes,
    meetingSeatDeliveryMinutes: config.meetingSeatDeliveryMinutes,
    meetingDiscussion: config.meetingDiscussion,
    multipleDocuments: config.multipleDocuments,
    maxSessionTabs: config.maxSessionTabs,
    conversationOnly: config.conversationOnly,
    hiddenReviewerSlots: config.hiddenReviewerSlots,
    reviewerListLimit: config.reviewerListLimit,
    meetingParticipantLimit: config.meetingParticipantLimit,
    desktopControl: config.desktopControl,
    openFilesOutsideWorkspace: config.openFilesOutsideWorkspace,
    turnCheckpoints: config.turnCheckpoints,
    reviewerEntries: config.reviewerEntries.map((entry) => ({ ...entry })),
    reviewerAllowAll: config.reviewerAllowAll,
    prVerificationMode: config.prVerificationMode,
    prReviewRoundLimit: config.prReviewRoundLimit,
    prReviewMaxRounds: config.prReviewMaxRounds,
    prReviewerTimeoutMinutes: config.prReviewerTimeoutMinutes,
    rereviewOnTargetAdvance: config.rereviewOnTargetAdvance,
    minorFindingDeferral: config.minorFindingDeferral,
    minorFindingDeferralRounds: config.minorFindingDeferralRounds,
    showCliUsage: config.showCliUsage,
  })
  const before = preferences({ ...DEFAULT_DESKTOP_CONFIG, closeBehavior: 'tray', trayEnabled: true, notifications: true, showCliUsage: true })
  const changed = { ...before, scheduleLimits: { ...before.scheduleLimits, maxActive: 4, maxPerSession: 2 } }
  assert.deepEqual(preferenceRollback(before, changed, structuredClone(changed)), { scheduleLimits: DEFAULT_SCHEDULE_LIMITS })
  assert.deepEqual(preferenceRollback(before, changed, { ...changed, scheduleLimits: { ...changed.scheduleLimits, maxActive: 8 } }), {})
  assert.deepEqual(preferenceRollback(before, { ...before, hiddenReviewerSlots: 20 }, { ...before, hiddenReviewerSlots: 20 }), { hiddenReviewerSlots: 12 })
  const waits = { ...before, meetingSeatJoinMinutes: 6, meetingSeatDeliveryMinutes: 2 }
  assert.deepEqual(preferenceRollback(before, waits, { ...waits, meetingSeatJoinMinutes: 9 }), { meetingSeatDeliveryMinutes: 3 })
  // Turning the tray off also moved close behavior back to asking.
  const applied = { ...before, trayEnabled: false, closeBehavior: 'ask' as const }
  assert.deepEqual(preferenceRollback(before, applied, applied), { trayEnabled: true, closeBehavior: 'tray' })
  // A newer save already changed close behavior again: leave that one alone.
  assert.deepEqual(preferenceRollback(before, applied, { ...applied, closeBehavior: 'quit' }), { trayEnabled: true })
  assert.deepEqual(preferenceRollback(before, before, before), {})
  const deep = { ...before, prVerificationMode: 'deep' as const }
  assert.deepEqual(preferenceRollback(before, deep, deep), { prVerificationMode: 'verified' })
  assert.deepEqual(preferenceRollback(before, deep, { ...deep, prVerificationMode: 'quick' }), {})
  const appliedQuota = { ...before, showCliUsage: false }
  const appliedView = { ...before, conversationOnly: true }
  assert.deepEqual(preferenceRollback(before, appliedView, appliedView), { conversationOnly: false })
  for (const value of [undefined, 'true', 1, false]) assert.equal(normalizeDesktopConfig({ conversationOnly: value }).conversationOnly, false)
  assert.equal(normalizeDesktopConfig(JSON.parse(JSON.stringify(appliedView))).conversationOnly, true)
  assert.deepEqual(preferenceRollback(before, appliedQuota, appliedQuota), { showCliUsage: true })
  assert.equal(normalizeDesktopConfig({ showCliUsage: false }).showCliUsage, false)
  assert.equal(normalizeDesktopConfig({}).showCliUsage, true)
  const appliedReviewers = { ...before, reviewerEntries: [{ id: 'new', cli: 'codex' as const }] }
  assert.deepEqual(preferenceRollback(before, appliedReviewers, structuredClone(appliedReviewers)), { reviewerEntries: before.reviewerEntries })
  assert.deepEqual(preferenceRollback(before, appliedReviewers, { ...appliedReviewers, reviewerEntries: [{ id: 'new', cli: 'codex', model: 'edited' }] }), {})
})

test('meeting seat timeouts default independently on old or invalid saved settings', () => {
  for (const invalid of [undefined, null, '5', 0, 1.5, 61, NaN, Infinity]) {
    const join = normalizeDesktopConfig({ meetingSeatJoinMinutes: invalid, meetingSeatDeliveryMinutes: 60 })
    assert.equal(join.meetingSeatJoinMinutes, 4)
    assert.equal(join.meetingSeatDeliveryMinutes, 60)
    const delivery = normalizeDesktopConfig({ meetingSeatJoinMinutes: 1, meetingSeatDeliveryMinutes: invalid })
    assert.equal(delivery.meetingSeatJoinMinutes, 1)
    assert.equal(delivery.meetingSeatDeliveryMinutes, 3)
  }
})

test('PR reviewer timeout defaults to 45 minutes independently of the meeting timeout', () => {
  assert.equal(normalizeDesktopConfig({ meetingRoundTimeoutMinutes: 30 }).prReviewerTimeoutMinutes, 45)
  for (const prReviewerTimeoutMinutes of [0, 121, 1.5, '60', null]) {
    assert.equal(normalizeDesktopConfig({ prReviewerTimeoutMinutes }).prReviewerTimeoutMinutes, 45)
  }
  for (const prReviewerTimeoutMinutes of [1, 60, 120]) {
    assert.equal(normalizeDesktopConfig({ prReviewerTimeoutMinutes }).prReviewerTimeoutMinutes, prReviewerTimeoutMinutes)
  }
})

test('the PR review round limit defaults to nine and persists opt-out and a custom count', async () => {
  await withTempFile(async filename => {
    await writeFile(filename, JSON.stringify({ prReviewMaxRounds: 0 }))
    const config = await readDesktopConfig(filename)
    assert.equal(config.prReviewRoundLimit, true)
    assert.equal(config.prReviewMaxRounds, 9)
    await writeDesktopConfig(filename, { ...config, prReviewRoundLimit: false, prReviewMaxRounds: 3 })
    const saved = await readDesktopConfig(filename)
    assert.equal(saved.prReviewRoundLimit, false)
    assert.equal(saved.prReviewMaxRounds, 3)
  })
})

test('re-review on a target advance is off unless it was explicitly turned on', async () => {
  assert.equal(DEFAULT_DESKTOP_CONFIG.rereviewOnTargetAdvance, false)
  for (const invalid of [undefined, null, 'true', 1, {}]) {
    assert.equal(normalizeDesktopConfig({ rereviewOnTargetAdvance: invalid }).rereviewOnTargetAdvance, false)
  }
  await withTempFile(async filename => {
    await writeFile(filename, JSON.stringify({ prReviewMaxRounds: 5 }))
    const config = await readDesktopConfig(filename)
    assert.equal(config.rereviewOnTargetAdvance, false, 'an existing installation without the setting')
    await writeDesktopConfig(filename, { ...config, rereviewOnTargetAdvance: true })
    assert.equal((await readDesktopConfig(filename)).rereviewOnTargetAdvance, true)
  })
})

test('a save queued behind a failing one does not write the rejected preference', async () => {
  const config = { ...DEFAULT_DESKTOP_CONFIG, notifications: true, meetingDiscussion: false }
  const saved: DesktopConfig[] = []
  let failFirst!: () => void
  const firstBlocked = new Promise<void>((_resolve, reject) => { failFirst = () => reject(new Error('disk full')) })
  let writes = 0
  const write = async (): Promise<void> => {
    const copy = structuredClone(config)
    if (writes++ === 0) await firstBlocked
    saved.push(copy)
  }

  // notifications=false is requested while the disk write is blocked...
  config.notifications = false
  const first = queueConfigWrite(Promise.resolve(), write, () => { config.notifications = true })
  // ...and a separate meeting change is saved behind it before it fails.
  config.meetingDiscussion = true
  const second = queueConfigWrite(first.queue, write)
  failFirst()

  await assert.rejects(first.operation, /disk full/)
  await second.operation
  assert.deepEqual(saved.map(({ notifications, meetingDiscussion }) => ({ notifications, meetingDiscussion })), [
    { notifications: true, meetingDiscussion: true },
  ])
})

test('the config write queue keeps going when undoing a failed change throws', async () => {
  const failed = queueConfigWrite(Promise.resolve(), async () => { throw new Error('disk full') }, () => { throw new Error('undo failed') })
  await assert.rejects(failed.operation, /disk full/)
  let ran = false
  await queueConfigWrite(failed.queue, async () => { ran = true }).operation
  assert.equal(ran, true)
})

test('an earlier successful save does not write a later change whose own save fails', async () => {
  const config = { ...DEFAULT_DESKTOP_CONFIG, notifications: true, meetingDiscussion: false }
  const saved: DesktopConfig[] = []
  let releaseHeld!: () => void
  const held = new Promise<void>((resolve) => { releaseHeld = resolve })
  // Like persistConfig(): apply the change when the write's turn comes, then copy the config.
  const write = (change: () => void, fail = false) => async (): Promise<void> => {
    change()
    const copy = structuredClone(config)
    if (fail) throw new Error('disk full')
    saved.push(copy)
  }

  const c = queueConfigWrite(Promise.resolve(), async () => { await held; saved.push(structuredClone(config)) })
  const a = queueConfigWrite(c.queue, write(() => { config.meetingDiscussion = true }))
  const b = queueConfigWrite(a.queue, write(() => { config.notifications = false }, true), () => { config.notifications = true })
  releaseHeld()

  await a.operation
  await assert.rejects(b.operation, /disk full/)
  await b.queue
  assert.deepEqual(saved.map(({ notifications, meetingDiscussion }) => ({ notifications, meetingDiscussion })), [
    { notifications: true, meetingDiscussion: false },
    { notifications: true, meetingDiscussion: true },
  ])
  assert.equal(config.notifications, true)
})

test('removing a workspace forgets it and picks another active workspace', () => {
  const config: DesktopConfig = { ...DEFAULT_DESKTOP_CONFIG, profiles: [] }
  for (const path of ['/work/c', '/work/b', '/work/a']) activateWorkspaceProfile(config, path)
  const [a, b, c] = config.profiles.map((profile) => profile.id)
  assert.equal(config.activeProfileId, a)

  // The active workspace goes: the requested one takes over when it still exists.
  removeWorkspaceProfile(config, a!, c!)
  assert.deepEqual(config.profiles.map((profile) => profile.id), [b, c])
  assert.equal(config.activeProfileId, c)
  // An inactive one goes: the active workspace stays.
  removeWorkspaceProfile(config, b!, null)
  assert.equal(config.activeProfileId, c)
  // Without a usable choice the first remaining one is active, or none when the list is empty.
  activateWorkspaceProfile(config, '/work/d')
  removeWorkspaceProfile(config, config.activeProfileId!, 'missing')
  assert.equal(config.activeProfileId, c)
  removeWorkspaceProfile(config, c!)
  assert.deepEqual(config.profiles, [])
  assert.equal(config.activeProfileId, null)
  assert.throws(() => removeWorkspaceProfile(config, 'missing'), /no longer exists/)
})

test('a workspace whose removal failed to save comes back in its place', () => {
  const config: DesktopConfig = { ...DEFAULT_DESKTOP_CONFIG, profiles: [] }
  for (const path of ['/work/c', '/work/b', '/work/a']) activateWorkspaceProfile(config, path)
  const ids = config.profiles.map((profile) => profile.id)

  const removed = removeWorkspaceProfile(config, ids[0]!)
  restoreWorkspaceProfile(config, removed)
  assert.deepEqual(config.profiles.map((profile) => profile.id), ids)
  assert.equal(config.activeProfileId, ids[0])

  // Someone switched workspaces after the removal: keep their choice.
  const again = removeWorkspaceProfile(config, ids[0]!)
  config.activeProfileId = ids[2]!
  restoreWorkspaceProfile(config, again)
  assert.deepEqual(config.profiles.map((profile) => profile.id), ids)
  assert.equal(config.activeProfileId, ids[2])

  // Added back since: not duplicated.
  const third = removeWorkspaceProfile(config, ids[1]!)
  activateWorkspaceProfile(config, '/work/b')
  restoreWorkspaceProfile(config, third)
  assert.equal(config.profiles.filter((profile) => profile.id === ids[1]).length, 1)
})

test('a workspace dropped at the limit is reported, and the limit names what keeps the others', () => {
  const config: DesktopConfig = structuredClone(DEFAULT_DESKTOP_CONFIG)
  for (let index = 0; index < MAX_PROFILES; index += 1) activateWorkspaceProfile(config, fixturePath('work', `project-${index}`))
  const oldest = config.profiles.at(-1)!
  const evicted: string[] = []
  activateWorkspaceProfile(config, fixturePath('work', 'one-more'), new Set(), { onEvicted: (profile) => evicted.push(profile.id) })
  assert.deepEqual(evicted, [oldest.id])
  // Re-selecting a workspace that is already listed drops nothing.
  activateWorkspaceProfile(config, fixturePath('work', 'project-5'), new Set(), { onEvicted: (profile) => evicted.push(profile.id) })
  assert.equal(evicted.length, 1)
  const everyone = new Set(config.profiles.map((profile) => profile.id))
  assert.throws(() => activateWorkspaceProfile(config, fixturePath('work', 'another'), everyone, { onEvicted: (profile) => evicted.push(profile.id) }),
    /All \d+ workspaces are in use: each has a session, a saved session or open tools\. Remove one/)
  assert.equal(evicted.length, 1)
  assert.equal(config.profiles.length, MAX_PROFILES)
})

test('a repaired workspace keeps its id, is found by its new folder, and its old folder gets a new profile', () => {
  const config: DesktopConfig = structuredClone(DEFAULT_DESKTOP_CONFIG)
  const oldPath = fixturePath('work', 'old-name')
  const newPath = fixturePath('work', 'new-name')
  const repaired = activateWorkspaceProfile(config, oldPath)
  const id = repaired.id
  assert.equal(id, workspaceProfileId(oldPath))
  repaired.path = newPath

  // Opening the new folder reuses the repaired profile instead of listing it twice.
  assert.equal(activateWorkspaceProfile(config, newPath).id, id)
  assert.equal(config.profiles.length, 1)
  // Opening the old folder again makes a separate profile, with an id of its own.
  const recreated = activateWorkspaceProfile(config, oldPath)
  assert.notEqual(recreated.id, id)
  assert.equal(config.profiles.length, 2)
  assert.equal(new Set(config.profiles.map((profile) => profile.id)).size, 2)
  assert.equal(activateWorkspaceProfile(config, newPath).id, id)
  assert.equal(config.profiles.length, 2)

  // The ids survive a save and a load.
  const loaded = normalizeDesktopConfig(JSON.parse(JSON.stringify(config)))
  assert.deepEqual(loaded.profiles.map((profile) => [profile.id, profile.path]), config.profiles.map((profile) => [profile.id, profile.path]))
})

test('a stored profile id is kept only when valid and unused; a repeated folder is dropped', () => {
  const a = fixturePath('work', 'a')
  const b = fixturePath('work', 'b')
  const c = fixturePath('work', 'c')
  const loaded = normalizeDesktopConfig({ profiles: [
    // b keeps the id a's folder would have, as a profile repaired from a to b does.
    { id: workspaceProfileId(a), path: b },
    // a's own id is taken, so it gets the next one derived from its folder.
    { id: workspaceProfileId(a), path: a },
    { id: 'NOT-AN-ID', path: c },
    // The same folder spelled in another case is the same workspace.
    { id: '0123456789abcdef', path: b.toUpperCase() },
  ] })
  assert.equal(loaded.profiles.length, 3)
  const [first, second, third] = loaded.profiles
  assert.equal(first!.id, workspaceProfileId(a))
  assert.equal(first!.path, b)
  assert.notEqual(second!.id, workspaceProfileId(a))
  assert.match(second!.id, /^[0-9a-f]{16}$/)
  assert.equal(third!.id, workspaceProfileId(c))
  // Loading again gives the same ids: the fallback is deterministic.
  assert.deepEqual(normalizeDesktopConfig(JSON.parse(JSON.stringify(loaded))).profiles.map((profile) => profile.id), loaded.profiles.map((profile) => profile.id))
})

test('automatic Desktop updates default on and preserve an existing opt-out', async () => {
  assert.equal(normalizeDesktopConfig({}).automaticUpdateChecks, true)
  await withTempFile(async filename => {
    await writeDesktopConfig(filename, { ...DEFAULT_DESKTOP_CONFIG, automaticUpdateChecks: false })
    assert.equal((await readDesktopConfig(filename)).automaticUpdateChecks, false)
  })
})

test('upgrade preserves installed settings, verifies a private backup, and is idempotent after interruptions and downgrade', async () => {
  await withTempFile(async file => {
    const tab = {
      title: 'Side', lastSessionId: null, cli: 'claude', sideChat: true, withholdAutoStart: true,
      sideParentBrowserProfileId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', otherCliConfig: { model: 'saved' },
    }
    const original = {
      lastRunVersion: '0.1.204', rollbackVersion: '0.1.203', activeProfileId: 'abcdef1234567890',
      profiles: [
        { id: 'abcdef1234567890', path: 'offline', permissionPreset: 'read-only', launch: { mode: 'plan' }, tabs: [tab], manualSessionStart: true,
          reviewerOverride: false, inactiveReviewerEntries: [{ id: 'local', cli: 'claude' }] },
        { path: 'general', general: true, otherCli: {} },
      ],
      sessionArchive: { future: true },
    }
    const bytes = Buffer.from('\uFEFF' + JSON.stringify(original, null, 4))
    await writeFile(file, bytes)
    const first = await readDesktopConfigSnapshot(file)
    assert.equal(first.upgradeWorkspaceDefaults, true)
    assert.equal(first.readOnlyReason, undefined)
    const [project, general] = first.config.profiles
    assert.deepEqual(project!.overriddenFields, ['permissionPreset', 'launch.mode'])
    assert.deepEqual(general!.overriddenFields, [])
    assert.deepEqual(project!.tabs, [tab])
    assert.equal(project!.manualSessionStart, true)
    assert.equal(project!.id, original.activeProfileId)
    assert.deepEqual(project!.inactiveReviewerEntries, original.profiles[0]!.inactiveReviewerEntries)
    assert.equal(general!.general, true)
    assert.deepEqual(first.config.sessionArchive, original.sessionArchive)
    assert.deepEqual(await readFile(file), bytes)
    assert.deepEqual(await readdir(dirname(file)), ['desktop.json'], 'preview alone never writes')
    const backup = await backupWorkspaceSettings(file, bytes)
    await writeFile(backup, 'partial')
    const recovered = await backupWorkspaceSettings(file, bytes)
    assert.notEqual(recovered, backup)
    await writeDesktopConfig(file, first.config, bytes)
    assert.deepEqual(await readFile(recovered), bytes)
    const next = await readDesktopConfigSnapshot(file)
    assert.equal(next.upgradeWorkspaceDefaults, undefined)
    assert.equal(next.readOnlyReason, undefined)
    assert.deepEqual(next.config, first.config)
    assert.equal((await readdir(dirname(file))).length, 3, 'retry reused exact matching backup')
    const downgraded = Buffer.from(JSON.stringify({ ...original, notifications: false }))
    await writeFile(file, downgraded)
    await assert.rejects(writeDesktopConfig(file, first.config, bytes), WorkspaceSourceChangedError)
    assert.deepEqual(await readFile(file), downgraded)
    const upgradeAgain = await readDesktopConfigSnapshot(file)
    await writeDesktopConfig(file, upgradeAgain.config, downgraded)
    assert.equal((await readDesktopConfig(file)).notifications, false)
    assert.deepEqual(await readFile(recovered), bytes)
    assert.equal((await readdir(dirname(file))).length, 4)
  })
})

test('legacy upgrade keeps the old profile repairs, backs up discarded entries and stays writable', async () => {
  await withTempFile(async file => {
    const profiles = [
      null, { path: '  ' }, { name: 'No path' },
      { path: 'project', permissionPreset: 'read-only' },
      { path: 'project/', permissionPreset: 'full-access' },
      { path: 'second', launch: { worktree: true } },
      ...Array.from({ length: MAX_PROFILES }, (_, i) => ({ path: `extra-${i}` })),
    ]
    const original = Buffer.from(JSON.stringify({ profiles }))
    await writeFile(file, original)
    const first = await readDesktopConfigSnapshot(file)
    assert.equal(first.readOnlyReason, undefined)
    assert.equal(first.upgradeWorkspaceDefaults, true)
    assert.equal(first.config.profiles.length, MAX_PROFILES)
    const [project, second] = first.config.profiles
    assert.equal(project!.permissionPreset, 'read-only')
    assert.deepEqual(project!.overriddenFields, ['permissionPreset'])
    assert.deepEqual(second!.overriddenFields, ['launch.worktree'])
    await writeDesktopConfig(file, first.config, original)
    const backup = (await readdir(dirname(file))).find(name => name.startsWith('desktop.json.pre-defaults-'))
    assert.ok(backup)
    assert.deepEqual(await readFile(join(dirname(file), backup)), original)
    const next = await readDesktopConfigSnapshot(file)
    assert.equal(next.readOnlyReason, undefined)
    assert.equal(next.upgradeWorkspaceDefaults, undefined)
    assert.deepEqual(next.config.profiles, first.config.profiles)
  })
})

test('the original version 1 launch shape stays writable when launch fields evolve', async () => {
  // Keep this fixture independent of the current defaults, types and normalizers.
  const settings = {
    permissionPreset: 'default', defaultResumeMode: 'auto-resume',
    launch: {
      model: '', reasoningEffort: 'default', contextTier: 'default', mode: 'interactive',
      maxAutopilotContinues: null, maxAiCredits: null, agent: '', worktree: false,
      screenReader: false, remoteControl: 'inherit', remoteExport: 'inherit',
    },
  }
  await withTempFile(async file => {
    await writeFile(file, JSON.stringify({
      workspaceDefaultsVersion: 1, workspaceDefaults: settings,
      profiles: [{ path: 'project', ...settings, overriddenFields: [] }],
    }))
    const next = await readDesktopConfigSnapshot(file)
    assert.equal(next.readOnlyReason, undefined, 'migrate earlier settings before enforcing a new schema')
    assert.equal(next.config.profiles.length, 1)
    assert.deepEqual(next.config.profiles[0]!.overriddenFields, [])
    assert.equal(next.config.profiles[0]!.useDesktopDefaults, undefined)
  })
})

test('a restore during a transient rename lock cancels the pending workspace upgrade', async t => {
  await withTempFile(async file => {
    const original = Buffer.from('{"profiles":[]}')
    const restored = Buffer.from('{"profiles":[],"notifications":false}')
    await writeFile(file, original)
    const snapshot = await readDesktopConfigSnapshot(file)
    const rename = fs.rename
    let locked = false
    try {
      t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
        if (args[1] !== file || locked) return rename(...args)
        locked = true
        await writeFile(file, restored)
        throw Object.assign(new Error('file busy'), { code: 'EBUSY' })
      })
      syncBuiltinESMExports()
      await assert.rejects(writeDesktopConfig(file, snapshot.config, original), WorkspaceSourceChangedError)
      assert.ok(locked)
      assert.deepEqual(await readFile(file), restored)
    } finally {
      t.mock.restoreAll()
      syncBuiltinESMExports()
    }
  })
})

test('an unknown or inconsistent schema keeps concrete permissions without recomputing or scheduling an upgrade', async () => {
  await withTempFile(async file => {
    const config = normalizeDesktopConfig({ profiles: [{ path: 'test', permissionPreset: 'read-only' }] })
    config.workspaceDefaults.permissionPreset = 'full-access'
    for (const damaged of [
      { profiles: config.profiles }, { workspaceDefaults: config.workspaceDefaults },
      { ...config, profiles: [...config.profiles, null] },
      { ...config, workspaceDefaultsVersion: 2 }, { ...config, workspaceDefaults: null },
      ...[undefined, false, [], ['unknown'], ['permissionPreset', 'permissionPreset']].map(overriddenFields =>
        ({ ...config, profiles: [{ ...config.profiles[0], overriddenFields }] })),
      null, [],
    ]) {
      await writeFile(file, JSON.stringify(damaged))
      const snapshot = await readDesktopConfigSnapshot(file)
      assert.ok(snapshot.readOnlyReason)
      assert.ok(!snapshot.upgradeWorkspaceDefaults)
      if (snapshot.config.profiles.length) assert.equal(snapshot.config.profiles[0]!.permissionPreset, 'read-only')
    }
  })
})

test('invalid inactive launch settings block writes instead of silently losing permissions', async () => {
  await withTempFile(async file => {
    const config = normalizeDesktopConfig({ profiles: [{ path: 'project' }] })
    const base = { ...config.profiles[0], useDesktopDefaults: true }
    for (const invalid of [
      { useDesktopDefaults: 'yes' }, { useDesktopDefaults: false, inactiveLaunchPins: {} },
      { overriddenFields: ['permissionPreset'] }, { inactiveLaunchPins: null },
      { inactiveLaunchPins: { unknown: { value: 'bad' } } },
      { inactiveLaunchPins: { permissionPreset: 'reset' } },
      { inactiveLaunchPins: { permissionPreset: { value: 'bad' } } },
      { inactiveLaunchPins: { 'launch.worktree': { value: 1 } } },
    ]) {
      await writeFile(file, JSON.stringify({ ...config, profiles: [{ ...base, ...invalid }] }))
      assert.ok((await readDesktopConfigSnapshot(file)).readOnlyReason, JSON.stringify(invalid))
    }
    await writeFile(file, JSON.stringify({ profiles: [{ path: 'legacy', useDesktopDefaults: true }] }))
    assert.ok((await readDesktopConfigSnapshot(file)).readOnlyReason)
  })
})

test('multiple documents is opt-in and survives a settings round trip', () => {
  for (const value of [undefined, null, 'true', 1, false]) {
    assert.equal(normalizeDesktopConfig({ multipleDocuments: value }).multipleDocuments, false)
  }
  const saved = normalizeDesktopConfig({ multipleDocuments: true })
  assert.equal(normalizeDesktopConfig(JSON.parse(JSON.stringify(saved))).multipleDocuments, true)
})
