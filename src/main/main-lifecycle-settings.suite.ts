import assert from 'node:assert/strict'
import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
  readDesktopConfig,
} from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import { fixture } from './main-lifecycle.harness.suite.js'
import { configure } from './main-lifecycle.helpers.suite.js'

test('reviewer capacity settings validate queued changes, preserve inactive rows and apply to new meetings', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  const rows = Array.from({ length: 9 }, (_, i) => ({ id: String(i), cli: 'claude' as const }))
  profile.reviewerOverride = false
  profile.inactiveReviewerEntries = rows
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  const update = (values: object) => h.requestSettings('desktop-settings:update-preferences', values)
  const workspace = (override: boolean, entries?: typeof rows) => h.requestSettings('desktop-settings:update-workspace-profile',
    profile.id, 'Test workspace', profile.permissionPreset, profile.defaultResumeMode, profile.launch, undefined, entries, override)
  for (const [key, max] of [['hiddenReviewerSlots', 50], ['reviewerListLimit', 16], ['meetingParticipantLimit', 16]] as const) {
    for (const value of [0, -1, 1.5, '12', null, max + 1]) await assert.rejects(update({ [key]: value }), /whole number/)
  }
  await assert.rejects(update({ hiddenReviewerSlotsInUse: 0 }), /Invalid desktop preferences/)
  await workspace(false, rows)
  await assert.rejects(workspace(true), /Test workspace.*9 reviewers/)
  await update({ reviewerListLimit: 9, reviewerEntries: rows, meetingParticipantLimit: 1 })
  await workspace(true)
  await assert.rejects(update({ reviewerListLimit: 8, reviewerEntries: rows.slice(0, 1) }), /Test workspace.*9 reviewers/)
  await assert.rejects(update({ hiddenReviewerSlots: 8 }), /Desktop list needs 9/)
  await workspace(false, rows)
  const [lower, incompatible] = await Promise.allSettled([
    update({ reviewerListLimit: 2, reviewerEntries: rows.slice(0, 2), hiddenReviewerSlots: 2 }),
    workspace(true, rows),
  ])
  assert.equal(lower.status, 'fulfilled')
  assert.equal(incompatible.status, 'rejected')
  await h.flushConfig()
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.equal(saved.hiddenReviewerSlots, 2)
  assert.equal(saved.reviewerListLimit, 2)
  assert.equal(saved.meetingParticipantLimit, 1)
  assert.deepEqual(saved.profiles[0]?.inactiveReviewerEntries, rows)
  assert.deepEqual(saved.reviewerEntries, rows.slice(0, 2))
  const tab = (await h.createMain()).activeTabId!
  const id = h.startInvitationHost(tab, 0)
  const helpers = h.concurrentReviewerHelpersForTest()
  assert.match(await helpers.startMeeting(id, tab), /0\/1 meeting places.*2 more requested/)
  assert.equal(helpers.slotsInUse(), 0)
  await h.request('desktop:meeting-action', id, 'stop')
}))

test('meeting seat timeouts validate partial updates and persist only the saved limits', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  const update = (values: object) => h.requestSettings('desktop-settings:update-preferences', values)
  for (const value of [0, 61, 1.5, '5', null]) {
    await assert.rejects(update({ meetingSeatJoinMinutes: value }), /Invalid desktop preferences/)
    await assert.rejects(update({ meetingSeatJoinMinutes: 8, meetingSeatDeliveryMinutes: value }), /Invalid desktop preferences/)
  }
  await assert.rejects(update({ meetingSeatJoinOverrideMs: 1000 }), /Invalid desktop preferences/)
  await assert.rejects(update({ meetingSeatDeliveryOverrideMs: 1000 }), /Invalid desktop preferences/)
  const first = await update({ meetingSeatDeliveryMinutes: 60 }) as typeof DEFAULT_DESKTOP_CONFIG
  assert.equal(first.meetingSeatJoinMinutes, 4)
  await update({ meetingSeatJoinMinutes: 1 })
  await h.flushConfig()
  const config = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8'))
  assert.equal(config.meetingSeatJoinMinutes, 1)
  assert.equal(config.meetingSeatDeliveryMinutes, 60)
  assert.equal(config.meetingRoundTimeoutMinutes, 10)
  assert.equal(config.prReviewerTimeoutMinutes, 45)
  assert.equal('meetingSeatJoinOverrideMs' in config, false)
  assert.equal('meetingSeatDeliveryOverrideMs' in config, false)
}))

test('PR reviewer timeout validates and persists while the override is read-only', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  const update = (values: object) => h.requestSettings('desktop-settings:update-preferences', values)
  for (const value of [0, 121, 1.5, '25', null]) {
    await assert.rejects(update({ prReviewerTimeoutMinutes: value }), /Invalid desktop preferences/)
  }
  await assert.rejects(update({ prReviewerTimeoutOverrideMs: 500 }), /Invalid desktop preferences/)
  const saved = await update({ prReviewerTimeoutMinutes: 25 }) as { prReviewerTimeoutMinutes: number }
  assert.equal(saved.prReviewerTimeoutMinutes, 25)
  await h.flushConfig()
  const config = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8'))
  assert.equal(config.prReviewerTimeoutMinutes, 25)
  assert.equal('prReviewerTimeoutOverrideMs' in config, false)
}))

test('the re-review setting validates, persists and is restored when saving fails', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  const update = (values: object) => h.requestSettings('desktop-settings:update-preferences', values) as Promise<{ rereviewOnTargetAdvance: boolean }>
  const saved = async () => JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')).rereviewOnTargetAdvance
  for (const value of ['true', 1, null]) await assert.rejects(update({ rereviewOnTargetAdvance: value }), /Invalid desktop preferences/)
  assert.equal((await update({ notifications: false })).rereviewOnTargetAdvance, false)
  assert.equal((await update({ rereviewOnTargetAdvance: true })).rereviewOnTargetAdvance, true)
  await h.flushConfig()
  assert.equal(await saved(), true)
  const failed = Promise.reject(new Error('disk full'))
  failed.catch(() => {})
  h.holdConfigWrite(failed)
  await assert.rejects(update({ rereviewOnTargetAdvance: false }), /disk full/)
  assert.equal((await update({ notifications: true })).rereviewOnTargetAdvance, true, 'a failed save restores the setting')
  await update({ rereviewOnTargetAdvance: false })
  await h.flushConfig()
  assert.equal(await saved(), false)
}))

test('automation schedule preferences reject malformed patches and save and reset independently', async () => fixture(async (h, directory) => {
  configure(h, directory)
  await h.createMain()
  const save = (patch: Record<string, unknown>) =>
    h.requestSettings('desktop-settings:update-preferences', { trayEnabled: false, ...patch }) as Promise<typeof DEFAULT_DESKTOP_CONFIG>
  const schedule = { automationRuleLimit: 25, automationDiscoverySeconds: 65, automationRetrySeconds: 30 }
  for (const [field, value] of Object.entries({ automationRuleLimit: 101, automationDiscoverySeconds: 59, automationRetrySeconds: 29 })) {
    for (const invalid of [value, null, '65', 80.5, 3601]) {
      await assert.rejects(save({ ...schedule, [field]: invalid }), /Invalid desktop preferences/)
    }
  }
  const initial = await save({ gitReadTimeoutSeconds: 57 })
  assert.deepEqual([initial.automationRuleLimit, initial.automationDiscoverySeconds, initial.automationRetrySeconds], [20, 120, 120])
  await save(schedule)
  await save({ automationDiscoverySeconds: 300 })
  await h.flushConfig()
  const settings = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8'))
  assert.deepEqual([settings.automationRuleLimit, settings.automationDiscoverySeconds, settings.automationRetrySeconds], [25, 300, 30])
  const reset = await save({ automationRuleLimit: 20, automationDiscoverySeconds: 120, automationRetrySeconds: 120 })
  assert.equal(reset.gitReadTimeoutSeconds, 57)
  assert.deepEqual([reset.automationRuleLimit, reset.automationDiscoverySeconds, reset.automationRetrySeconds], [20, 120, 120])
}))

test('worktree timeout settings validate and persist, and new sessions and restarts use the latest value', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id },
    { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true })
  const first = await harness.createMain()
  assert.equal(harness.spawns[0]!.worktreeTimeoutMinutes, 10)
  const save = (values: Record<string, unknown>) =>
    harness.requestSettings('desktop-settings:update-preferences', values) as Promise<typeof DEFAULT_DESKTOP_CONFIG>
  for (const value of [0, -1, 1.5, '30', null, 1801]) {
    await assert.rejects(save({ gitFetchTimeoutSeconds: value }), /Invalid desktop preferences/)
    await assert.rejects(save({ gitReadTimeoutSeconds: value }), /Invalid desktop preferences/)
  }
  await assert.rejects(save({ gitReadTimeoutSeconds: 301, gitFetchTimeoutSeconds: 800 }), /Invalid desktop preferences/)
  const changed = await save({ gitReadTimeoutSeconds: 55 })
  assert.deepEqual([changed.gitReadTimeoutSeconds, changed.gitFetchTimeoutSeconds], [55, 180])
  await save({ gitFetchTimeoutSeconds: 360 })
  await harness.flushConfig()
  const settings = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8'))
  assert.deepEqual([settings.gitReadTimeoutSeconds, settings.gitFetchTimeoutSeconds], [55, 360])
  const reset = await save({ gitReadTimeoutSeconds: 30, gitFetchTimeoutSeconds: 180 })
  assert.deepEqual([reset.gitReadTimeoutSeconds, reset.gitFetchTimeoutSeconds, reset.worktreeTimeoutMinutes], [30, 180, 10])
  for (const value of [0, -1, 1.5, 1441, '25', null]) {
    await assert.rejects(async () => harness.requestSettings('desktop-settings:update-preferences', { worktreeTimeoutMinutes: value }), /Invalid desktop preferences/)
  }
  const saved = await harness.requestSettings('desktop-settings:update-preferences', { worktreeTimeoutMinutes: 25 }) as { worktreeTimeoutMinutes: number }
  assert.equal(saved.worktreeTimeoutMinutes, 25)
  await harness.flushConfig()
  assert.equal(JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')).worktreeTimeoutMinutes, 25)
  await harness.request('desktop:create-tab', 'new', profile.id)
  assert.equal(harness.spawns.at(-1)!.worktreeTimeoutMinutes, 25)
  assert.equal(harness.spawns[0]!.worktreeTimeoutMinutes, 10, 'an in-flight launch keeps its captured timeout')
  await harness.request('desktop:restart-tab', first.activeTabId)
  assert.equal(harness.spawns.at(-1)!.worktreeTimeoutMinutes, 25)
}))

test('the Settings page turns opening files outside the workspace on and off, saved, and accepts only true or false', async () => fixture(async (harness, directory) => {
  const profile = createWorkspaceProfile(directory, 'default')
  // The tray off, as the other preference tests: the harness has no tray to create when a save refreshes it.
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  const get = async (): Promise<boolean> => (await harness.requestSettings('desktop-settings:get') as { openFilesOutsideWorkspace: boolean }).openFilesOutsideWorkspace
  assert.equal(await get(), false, 'off by default')
  for (const value of ['true', 1, null]) {
    await assert.rejects(async () => harness.requestSettings('desktop-settings:update-preferences', { openFilesOutsideWorkspace: value }), /Invalid desktop preferences/)
  }
  assert.equal(await get(), false)
  await harness.requestSettings('desktop-settings:update-preferences', { openFilesOutsideWorkspace: true })
  assert.equal(await get(), true)
  await harness.flushConfig()
  assert.equal(JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')).openFilesOutsideWorkspace, true)
  await harness.requestSettings('desktop-settings:update-preferences', { openFilesOutsideWorkspace: false })
  await harness.flushConfig()
  assert.equal(JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')).openFilesOutsideWorkspace, false)
}))

test('workspace IPC checks changed efforts during catalog refresh even without reviewers', async () => fixture(async (harness, directory) => {
  const profile = createWorkspaceProfile(directory, 'default')
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, reviewerEntries: [], profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  harness.createTestWindow()
  const refresh = harness.refreshCodexCatalog()
  const save = (reasoningEffort: string) => harness.requestSettings('desktop-settings:update-workspace-profile',
    profile.id, profile.name, profile.permissionPreset, profile.defaultResumeMode, profile.launch,
    { codex: { model: 'small', reasoningEffort } })
  await assert.rejects(save('high'), /small does not support high reasoning effort/)
  await refresh
  assert.equal(profile.otherCli?.codex?.reasoningEffort, undefined)
  await save('low')
  assert.equal(profile.otherCli?.codex?.reasoningEffort, 'low')
}))

test('a provider or workspace save that cannot be written is undone, and the next save does not write it', async () => fixture(async (harness, directory) => {
  const profile = createWorkspaceProfile(directory, 'default')
  // No reviewers, so a workspace save needs no CLI's model list.
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, reviewerEntries: [], profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  harness.createTestWindow()
  type Snapshot = { provider: { type: string; baseUrl: string; model: string; offline: boolean }; profiles: { id: string; name: string; otherCli?: unknown }[] }
  const get = async (): Promise<Snapshot> => await harness.requestSettings('desktop-settings:get') as Snapshot
  const original = await get()
  const originalName = original.profiles.find(p => p.id === profile.id)!.name
  const unsavedProvider = { type: 'openai', baseUrl: 'https://unsaved.example.test/v1', model: 'unsaved-model', offline: false }
  const saveWorkspace = (name: string) => harness.requestSettings('desktop-settings:update-workspace-profile',
    profile.id, name, profile.permissionPreset, profile.defaultResumeMode, profile.launch, undefined)

  // A save that works first, so desktop.json exists.
  await harness.requestSettings('desktop-settings:update-preferences', { openFilesOutsideWorkspace: false })
  await harness.flushConfig()
  const config = join(directory, 'desktop.json')
  const saved = await readFile(config, 'utf8')
  await rm(config); await mkdir(config)
  await assert.rejects(async () => harness.requestSettings('desktop-settings:update-provider', unsavedProvider))
  const beforeWorkspaceFailure = harness.windowFor().messages.length
  await assert.rejects(async () => saveWorkspace('Unsaved name'))
  // An open window is told the restored profile, so one shown the unsaved name while the write was pending does not keep it.
  const restoredStates = harness.windowFor().messages.slice(beforeWorkspaceFailure).filter(message => message.channel === 'desktop:state-changed')
  assert.ok(restoredStates.length > 0, 'a failed workspace save broadcasts the restored state')
  assert.equal((restoredStates.at(-1)!.payload as Snapshot).profiles.find(p => p.id === profile.id)!.name, originalName)
  const afterFailure = await get()
  assert.deepEqual(afterFailure.provider, original.provider, 'the provider that was not saved is not in effect')
  const failedProfile = afterFailure.profiles.find(p => p.id === profile.id)!
  assert.equal(failedProfile.name, originalName, 'the workspace name that was not saved is not in effect')
  assert.equal('otherCli' in failedProfile, 'otherCli' in original.profiles.find(p => p.id === profile.id)!, 'an absent field stays absent')

  // Another save once the file can be written again carries neither failed change.
  await rm(config, { recursive: true }); await writeFile(config, saved)
  await harness.requestSettings('desktop-settings:update-preferences', { openFilesOutsideWorkspace: true })
  await harness.flushConfig()
  const written = JSON.parse(await readFile(config, 'utf8')) as Snapshot
  assert.notEqual(written.provider.baseUrl, unsavedProvider.baseUrl)
  assert.equal(written.profiles.find(p => p.id === profile.id)!.name, originalName)

  // And a save that is written takes effect as before.
  await harness.requestSettings('desktop-settings:update-provider', unsavedProvider)
  await saveWorkspace('Saved name')
  await harness.flushConfig()
  const later = JSON.parse(await readFile(config, 'utf8')) as Snapshot
  assert.equal(later.provider.baseUrl, unsavedProvider.baseUrl)
  assert.equal(later.profiles.find(p => p.id === profile.id)!.name, 'Saved name')
}))

test('the Settings page turns turn checkpoints off and on, saved, and turning them off deletes the snapshots', async () => fixture(async (harness, directory) => {
  const profile = createWorkspaceProfile(directory, 'default')
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  const get = async (): Promise<boolean> => (await harness.requestSettings('desktop-settings:get') as { turnCheckpoints: boolean }).turnCheckpoints
  assert.equal(await get(), true, 'on by default')
  for (const value of ['false', 0, null]) {
    await assert.rejects(async () => harness.requestSettings('desktop-settings:update-preferences', { turnCheckpoints: value }), /Invalid desktop preferences/)
  }
  // A store as the app names one, and a neighbour that is not a store.
  const store = join(directory, 'checkpoints', 'a'.repeat(24))
  const other = join(directory, 'checkpoints', 'not-a-store')
  await mkdir(store, { recursive: true })
  await mkdir(other, { recursive: true })
  await writeFile(join(store, 'meta.json'), '{}')
  await harness.requestSettings('desktop-settings:update-preferences', { turnCheckpoints: true })
  assert.equal((await stat(store)).isDirectory(), true, 'saving the same value deletes nothing')
  await harness.requestSettings('desktop-settings:update-preferences', { turnCheckpoints: false })
  assert.equal(await get(), false)
  await harness.flushConfig()
  assert.equal(JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')).turnCheckpoints, false)
  for (let attempt = 0; attempt < 200 && await stat(store).then(() => true, () => false); attempt++) await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(await stat(store).then(() => true, () => false), false, 'the snapshots are deleted')
  assert.equal((await stat(other)).isDirectory(), true, 'and nothing else')
  await harness.requestSettings('desktop-settings:update-preferences', { turnCheckpoints: true })
  await harness.flushConfig()
  assert.equal(JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')).turnCheckpoints, true)
}))

test('outside files: a link back into the workspace uses its tab, turning the setting off stops watching outside folders, and a link to a share is refused', async () => fixture(async (harness, directory) => {
  const workspace = join(directory, 'workspace'), outside = join(directory, 'outside')
  await mkdir(join(workspace, 'src'), { recursive: true }); await mkdir(outside)
  await writeFile(join(workspace, 'src', 'inside.txt'), 'inside\n'); await writeFile(join(outside, 'secret.txt'), 'outside\n')
  // From outside, a link back into the workspace's src folder.
  await symlink(join(workspace, 'src'), join(outside, 'back'), process.platform === 'win32' ? 'junction' : 'dir')
  // The workspace is known by a path that is not its real one, as a temp folder is on macOS (/var is /private/var) and
  // on Windows runners (a short 8.3 name): resolving the link above gives the real path, which must still match it.
  const alias = join(directory, 'workspace-alias')
  await symlink(workspace, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const profile = createWorkspaceProfile(alias, 'default')
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  harness.createTestWindow()
  const open = (path: string) => harness.request('desktop:open-file', { profileId: profile.id, folder: alias }, path, null) as Promise<{ ok: boolean; reason?: string; revealed?: boolean }>
  const fileTabs = async () => (await harness.request('desktop:tools-state', 800) as { projects: { profileId: string; tabs: { id: string; kind: string; file?: { root: string; path: string } }[] }[] }).projects.find(p => p.profileId === profile.id)!.tabs.filter(tab => tab.kind === 'file')
  await harness.requestSettings('desktop-settings:update-preferences', { openFilesOutsideWorkspace: true })

  // A link from outside that leads back into the workspace opens the workspace file in the tab it already has.
  assert.deepEqual(await open('src/inside.txt'), { ok: true })
  assert.deepEqual(await open(join(outside, 'back', 'inside.txt')), { ok: true })
  const inside = await fileTabs()
  assert.equal(inside.length, 1, 'one tab for the workspace file, however it was reached')
  assert.equal(inside[0]!.file!.path, 'src/inside.txt')

  // An outside file, watched while it is shown; turning the setting off stops that watch, the workspace one stays.
  assert.deepEqual(await open(join(outside, 'secret.txt')), { ok: true })
  const outsideTab = (await fileTabs()).find(tab => tab.file!.path === 'secret.txt')!
  const viewed = await harness.request<{ revision: string; copyable: boolean }>('desktop:file-read', profile.id, outsideTab.id, null)
  assert.equal(viewed.copyable, false)
  await assert.rejects(harness.request('desktop:file-command', profile.id, outsideTab.id, 'copy-file', viewed.revision), /local workspace/)
  await harness.request('desktop:file-watch', profile.id, outsideTab.id, true)
  await harness.request('desktop:file-watch', profile.id, inside[0]!.id, true)
  assert.ok(harness.watchedFile(outsideTab.id)?.endsWith('secret.txt'))
  assert.ok(harness.watchedFile(inside[0]!.id)?.endsWith('inside.txt'))
  const fileChanges = (from: number) => harness.windowFor().messages.slice(from).filter(message => message.channel === 'desktop:file-changed').map(message => message.payload)
  // A save that fails is rolled back: the setting stays on, the outside tab stays watched and is not told to clear.
  await harness.flushConfig()
  const config = join(directory, 'desktop.json')
  const saved = await readFile(config, 'utf8')
  await rm(config); await mkdir(config)
  const beforeFailure = harness.windowFor().messages.length
  await assert.rejects(async () => harness.requestSettings('desktop-settings:update-preferences', { openFilesOutsideWorkspace: false }))
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal((await harness.requestSettings('desktop-settings:get') as { openFilesOutsideWorkspace: boolean }).openFilesOutsideWorkspace, true, 'rolled back')
  assert.ok(harness.watchedFile(outsideTab.id)?.endsWith('secret.txt'), 'a failed save leaves the watch alone')
  assert.deepEqual(fileChanges(beforeFailure), [], 'a failed save tells no tab to read again')
  await rm(config, { recursive: true }); await writeFile(config, saved)
  const changed = harness.windowFor().messages.length
  await harness.requestSettings('desktop-settings:update-preferences', { openFilesOutsideWorkspace: false })
  // Rechecked once the save is done, before the request answers.
  assert.equal(harness.watchedFile(outsideTab.id), null, 'no folder outside the workspace stays watched')
  assert.ok(harness.watchedFile(inside[0]!.id)?.endsWith('inside.txt'), 'the workspace file is still watched')
  const told = harness.windowFor().messages.slice(changed).filter(message => message.channel === 'desktop:file-changed').map(message => message.payload)
  assert.ok(told.includes(outsideTab.id), 'the outside tab is told to read again, so it clears')
  // The workspace tab, reached through the outside link, still reads with the setting off.
  const read = await harness.request('desktop:file-read', profile.id, inside[0]!.id, null) as { status: string }
  assert.equal(read.status, 'ok')

  // A link that resolves to a network path is refused, even with the setting on, and nothing is shown in the file
  // manager. This computer's own admin share stands in for a network share; the case runs only where it resolves.
  if (process.platform === 'win32') {
    await harness.requestSettings('desktop-settings:update-preferences', { openFilesOutsideWorkspace: true })
    const share = '\\\\localhost\\c$\\Windows'
    const { realpath, readlink } = await import('node:fs/promises')
    const reachable = await realpath(share).then(real => real.startsWith('\\\\'), () => false)
    await symlink(share, join(outside, 'share'), 'dir').catch(() => undefined)
    const linked = await readlink(join(outside, 'share')).catch(() => null)
    if (reachable && linked) {
      const reveals = harness.shellCalls.length
      assert.deepEqual(await open(join(outside, 'share')), { ok: false, reason: 'outside-workspace' }, 'a folder behind a link to a network path')
      assert.equal(harness.shellCalls.length, reveals, 'nothing was shown in the file manager')
    } else console.log(`# network-path link case not run: share reachable ${reachable}, link made ${Boolean(linked)}`)
  }
}))

test('project Local Overrides are separate from legacy CLI tab preferences', async()=>fixture(async(harness,directory)=>{
  const {profile}=configure(harness,directory);harness.createTestWindow();
  await harness.request('desktop:tools-action',profile.id,{type:'overrides',mode:'private'});
  const tools=await harness.request<any>('desktop:tools-action',profile.id,{type:'add',kind:'browser'});
  assert.equal(harness.browserConfigs[0]!.options.devtoolsPartition,`persist:browser-devtools:${tools.projects[0].browserProfileId}`);
  await harness.createMain();await harness.createMain();
  assert.equal(harness.browserConfigs.length,1,'CLI launches do not create browser groups');
}))

test('PR verification IPC validates, preserves legacy workspace saves, resets and rolls back independently', async () => fixture(async (h, directory) => {
  const profile = createWorkspaceProfile(directory, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  const get = async () => h.requestSettings('desktop-settings:get') as Promise<import('../renderer/global.js').DesktopSettingsSnapshot>
  const global = (mode: unknown) => h.requestSettings('desktop-settings:update-preferences', { prVerificationMode: mode })
  const save = (mode?: unknown) => h.requestSettings('desktop-settings:update-workspace-profile', profile.id,
    profile.name, profile.permissionPreset, profile.defaultResumeMode, profile.launch, undefined, undefined, undefined, {}, undefined, mode)
  assert.equal((await get()).prVerificationMode, 'verified')
  await assert.rejects(global('invalid'), /Invalid desktop preferences/)
  await assert.rejects(save(false), /Invalid PR verification mode/)
  await global('deep')
  await save('quick')
  await save()
  assert.equal((await get()).profiles[0]!.prVerificationMode, 'quick')
  h.holdDesktopConfigWrite(() => true, async () => { throw new Error('disk full') })
  await assert.rejects(save(null), /disk full/)
  assert.equal(profile.prVerificationMode, 'quick')
  await save(null)
  assert.equal(profile.prVerificationMode, undefined)
  assert.equal((await get()).prVerificationMode, 'deep')
}))

test('Desktop defaults IPC updates only inherited launches, rejects stale edits, and rolls back on failure', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const get = async () => h.requestSettings('desktop-settings:get') as Promise<import('../renderer/global.js').DesktopSettingsSnapshot>
  const initial = await get()
  const edit = { revision: initial.workspaceRevision, changes: { 'launch.agent': { value: 'shared' }, permissionPreset: { value: 'read-only' } } }
  h.holdDesktopConfigWrite(() => true, async () => { throw new Error('disk full') })
  await assert.rejects(h.requestSettings('desktop-settings:update-workspace-defaults', edit), /disk full/)
  assert.equal((await get()).workspaceRevision, initial.workspaceRevision)
  assert.equal(profile.launch.agent, '')
  await h.requestSettings('desktop-settings:update-workspace-defaults', edit)
  assert.equal(profile.launch.agent, 'shared')
  await assert.rejects(h.requestSettings('desktop-settings:update-workspace-defaults', edit), /changed/)
  const save = (changes: object) => h.requestSettings('desktop-settings:update-workspace-profile', profile.id,
    'Name', 'default', 'auto-resume', initial.workspaceDefaults.launch, undefined, undefined, undefined, changes)
  await save({})
  assert.deepEqual(profile.overriddenFields, [])
  assert.equal(profile.permissionPreset, 'read-only')
  await save({ 'launch.agent': { value: '' } })
  const changed = await get()
  await h.requestSettings('desktop-settings:update-workspace-defaults', {
    revision: changed.workspaceRevision, changes: { 'launch.agent': { value: 'new' } },
  })
  assert.equal(profile.launch.agent, '')
  await save({ 'launch.agent': 'reset' })
  assert.equal(profile.launch.agent, 'new')
  assert.deepEqual(profile.overriddenFields, [])
  await h.createMain()
  assert.ok(h.spawns[0]!.args.includes('--available-tools=view,glob,grep,ask_user'))
  assert.ok(h.spawns[0]!.args.includes('--agent=new') || h.spawns[0]!.args.includes('new'))
  await h.flushConfig()
  assert.equal((await readDesktopConfig(join(directory, 'desktop.json'))).profiles[0]!.launch.agent, 'new')
}))

test('installed upgrade respects late restores, retries failed publication and protects a newer file from all later saves', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const file = join(directory, 'desktop.json')
  const legacy = (name: string) => JSON.stringify({ trayEnabled: false, profiles: [{ path: directory, name, launch: { agent: 'local' } }] })
  await writeFile(file, legacy('first'))
  await h.runStartupConfigAndSweepForTest({ betweenLoadAndStartupSave: () => writeFile(file, legacy('restored')) })
  const restored = await readDesktopConfig(file)
  assert.equal(restored.profiles[0]?.name, 'restored')
  assert.deepEqual(restored.profiles[0]?.overriddenFields, ['launch.agent'])
  assert.equal(JSON.parse(await readFile(file, 'utf8')).workspaceDefaultsVersion, 1)
  const backups = () => readdir(directory).then(files => files.filter(name => name.startsWith('desktop.json.pre-defaults-')))
  const count = (await backups()).length
  await h.runStartupConfigAndSweepForTest()
  assert.equal((await backups()).length, count)
  await writeFile(file, legacy('retry'))
  h.holdDesktopConfigWrite(() => true, async () => { throw new Error('ENOSPC') })
  await h.runStartupConfigAndSweepForTest()
  assert.equal(await readFile(file, 'utf8'), legacy('retry'))
  const save = () => h.requestSettings('desktop-settings:update-preferences', { notifications: false })
  await save()
  assert.equal(JSON.parse(await readFile(file, 'utf8')).workspaceDefaultsVersion, 1)
  assert.equal((await backups()).length, count + 1)
  const newer = JSON.stringify({ ...restored, workspaceDefaultsVersion: 42 })
  await writeFile(file, newer)
  assert.equal((await h.runStartupConfigAndSweepForTest()).writesBlocked, true)
  const blocked = await h.requestSettings('desktop-settings:get') as import('../renderer/global.js').DesktopSettingsSnapshot
  assert.equal(blocked.settingsReadOnly, true)
  assert.equal(blocked.profiles[0]?.launch.agent, 'local')
  await assert.rejects(save(), /newer version/)
  await assert.rejects(h.requestSettings('desktop-settings:update-workspace-defaults', {
    revision: blocked.workspaceRevision, changes: { permissionPreset: { value: 'full-access' } },
  }), /newer version/)
  await h.flushConfig()
  assert.equal(await readFile(file, 'utf8'), newer)
}))

test('workspace launch switch rolls back both directions and retains future selectors across a legacy rename', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.otherCli = { claude: { approval: 'future-level' } }
  profile.launch.agent = 'mine'
  profile.overriddenFields = ['launch.agent', 'otherCli.claude.approval']
  const own = structuredClone(profile)
  const save = (follow: boolean, changes = {}, shown = follow ? DEFAULT_DESKTOP_CONFIG.workspaceDefaults : own) =>
    h.requestSettings('desktop-settings:update-workspace-profile',
      profile.id, 'Project', shown.permissionPreset, shown.defaultResumeMode, shown.launch, shown.otherCli,
      undefined, undefined, changes, follow)
  await assert.rejects(save(true, {}, own), /Launch settings changed/)
  const fail = () => h.holdDesktopConfigWrite(() => true, async () => { throw new Error('disk full') })
  fail()
  await assert.rejects(save(true), /disk full/)
  assert.equal(profile.launch.agent, 'mine')
  assert.equal(profile.useDesktopDefaults, undefined)
  assert.equal(profile.inactiveLaunchPins, undefined)
  await save(true)
  assert.equal(profile.launch.agent, '')
  assert.equal(profile.otherCli, undefined)
  const hidden = structuredClone(profile)
  await h.requestSettings('desktop-settings:update-workspace-profile', profile.id, 'Renamed',
    profile.permissionPreset, profile.defaultResumeMode, profile.launch, profile.otherCli)
  assert.deepEqual(profile.inactiveLaunchPins, hidden.inactiveLaunchPins)
  fail()
  await assert.rejects(save(false), /disk full/)
  assert.deepEqual(profile, { ...hidden, name: 'Renamed' })
  await assert.rejects(save(false, { 'otherCli.claude.approval': { value: 'unknown' } }), /does not support/)
  await save(false)
  const restored = (await readDesktopConfig(join(directory, 'desktop.json'))).profiles[0]!
  assert.equal(restored.otherCli?.claude?.approval, 'future-level')
  assert.equal(restored.launch.agent, 'mine')
  assert.equal(restored.inactiveLaunchPins, undefined)
}))

test('disabled CLIs persist, reject launches and reviewer changes, and roll back failed saves', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  const rows = [{ id: 'one', cli: 'claude' as const }, { id: 'two', cli: 'copilot' as const }]
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [profile], activeProfileId: profile.id, reviewerEntries: rows }, capabilities)
  h.createTestWindow()
  const update = (patch: object) => h.requestSettings('desktop-settings:update-preferences', patch) as Promise<typeof DEFAULT_DESKTOP_CONFIG>
  const tab = (await h.createMain()).activeTabId!
  const all = ['copilot', 'claude', 'codex', 'antigravity']
  await assert.rejects(update({ disabledClis: ['bad'] }), /Invalid disabled CLI/)
  assert.deepEqual((await update({ disabledClis: all })).disabledClis, all)
  assert.deepEqual((await h.request('desktop:get-state')).disabledClis, all)
  await h.flushConfig()
  assert.deepEqual((await readDesktopConfig(join(directory, 'desktop.json'))).disabledClis, all)
  for (const cli of all) {
    await assert.rejects(async () => h.request('desktop:create-tab', 'new', profile.id, undefined, cli === 'copilot' ? {} : { cli }), /is disabled/)
  }
  await assert.rejects(async () => h.request('desktop:restart-tab', tab), /Copilot CLI is disabled/)
  await assert.rejects(async () => h.request('desktop:fork-side-chat', tab, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'side'), /Copilot CLI is disabled/)
  assert.equal(h.spawns.length, 1)
  assert.equal((await h.request('desktop:get-state')).tabs[0]?.status, 'running')
  await assert.rejects(update({ reviewerEntries: [{ id: 'new', cli: 'codex' }] }), /Codex CLI is disabled/)
  assert.deepEqual((await update({ reviewerEntries: rows })).reviewerEntries, rows)
  const failed = Promise.reject(new Error('disk full'))
  failed.catch(() => {})
  h.holdConfigWrite(failed)
  await assert.rejects(update({ disabledClis: [] }), /disk full/)
  assert.deepEqual((await h.request('desktop:get-state')).disabledClis, all)
  await update({ disabledClis: ['claude'] })
  const id = h.startInvitationHost(tab, 0)
  const helpers = h.concurrentReviewerHelpersForTest()
  assert.match(await helpers.startMeeting(id, tab), /Claude Code is disabled/)
  assert.equal(helpers.slotsInUse(), 0)
  await h.request('desktop:meeting-action', id, 'stop')
  await update({ disabledClis: [] })
  await h.request('desktop:create-tab', 'new', profile.id)
  assert.equal(h.spawns.length, 2)
}))

test('disabled CLIs keep saved local and WSL tabs dormant and prevent fresh WSL launches', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  const linux = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  for (const project of [profile, linux]) project.tabs = [{ title: 'Saved', lastSessionId: null, cli: 'codex' }]
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), disabledClis: ['codex'], trayEnabled: false, profiles: [profile, linux], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  await h.restore()
  const saved = (await h.request('desktop:get-state')).tabs
  assert.ok(saved.length)
  for (const tab of saved) assert.equal(tab.status, 'dormant')
  await assert.rejects(async () => h.request('desktop:create-tab', 'new', linux.id, undefined, { cli: 'codex', worktree: true }), /Codex CLI is disabled/)
  assert.equal(h.spawns.length, 0)
}))

test('disabled CLI blocks the whole tier for a reviewer or active checker, before any PR lookup', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  const tieredReview = { ...DEFAULT_DESKTOP_CONFIG.tieredReview, tier: 'balanced' as const,
    reviewers: [{ id: 'one', cli: 'claude' as const }], checker: { id: 'verify', cli: 'codex' as const } }
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), tieredReview, disabledClis: ['codex'], trayEnabled: false,
    profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  const start = () => h.request('desktop:pr-review-start', 'https://github.com/owner/project/pull/12', true, profile.id, 'balanced')
  await assert.rejects(start(), /Codex CLI is disabled/)
  await h.requestSettings('desktop-settings:update-preferences', { disabledClis: ['claude'] })
  await assert.rejects(start(), /Claude Code is disabled/)
}))

test('settings service handles tiered review, launch-at-login, preserveName, preCommitCheck, onCommitted errors, and rollback broadcasts', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  const second = createWorkspaceProfile(join(directory, 'second-project'))
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [profile, second], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  await h.openSettings(process.platform)
  const settingsWin = h.settingsWindow()!
  const service = h.settingsServiceForTest()

  // 1. save-tiered-review succeeds, bumps settingsRevision, broadcasts snapshot-changed, and rolls back on failure.
  await h.refreshCodexCatalog()
  const rev0 = service.currentRevision()
  const tiered = { tier: 'lite' as const, concurrency: 1, quorum: 1, timeoutMinutes: 20, reviewers: [{ id: 'r1', cli: 'codex' as const, model: 'small' }], checker: null }
  const afterTier = await h.requestSettings('desktop-settings:save-tiered-review', null, tiered) as { settingsRevision: number; tieredReview: typeof tiered }
  assert.equal(afterTier.settingsRevision, rev0 + 1)
  assert.equal(afterTier.tieredReview.tier, 'lite')
  assert.ok(settingsWin.messages.some((msg) => msg.channel === 'desktop-settings:snapshot-changed' && (msg.payload as { settingsRevision: number }).settingsRevision === rev0 + 1))

  const failTier = Promise.reject(new Error('disk full'))
  failTier.catch(() => {})
  h.holdConfigWrite(failTier)
  await assert.rejects(h.requestSettings('desktop-settings:save-tiered-review', null, { ...tiered, timeoutMinutes: 25 }), /disk full/)
  assert.equal(service.currentRevision(), rev0 + 1)
  const snapAfterTierFail = await h.requestSettings('desktop-settings:get') as { tieredReview: typeof tiered }
  assert.equal(snapAfterTierFail.tieredReview.timeoutMinutes, 20)

  // 2. set-launch-at-login rejects when unpackaged, succeeds when packaged (serialized), and honors preCommitCheck.
  await assert.rejects(h.requestSettings('desktop-settings:set-launch-at-login', true), /installed builds/)
  if (process.platform !== 'linux') {
    h.setPackagedForTest(true)
    const revBeforeLogin = service.currentRevision()
    await assert.rejects(service.saveLaunchAtLogin(true, { preCommitCheck: () => { throw new Error('stale login check') } }), /stale login check/)
    assert.equal(service.currentRevision(), revBeforeLogin)
    const afterLogin = await h.requestSettings('desktop-settings:set-launch-at-login', true) as { settingsRevision: number; launchAtLogin: boolean }
    assert.equal(afterLogin.launchAtLogin, true)
    assert.equal(afterLogin.settingsRevision, revBeforeLogin + 1)
    h.setPackagedForTest(false)
  }

  // 3. onCommitted throwing never rejects a durable save or triggers rollback.
  const revBeforeHook = service.currentRevision()
  const afterHookThrow = await service.saveDesktopPreferences({ notifications: false }, {
    onCommitted: () => { throw new Error('post-commit listener boom') },
  }) as { settingsRevision: number; notifications: boolean }
  assert.equal(afterHookThrow.notifications, false)
  assert.equal(afterHookThrow.settingsRevision, revBeforeHook + 1)
  await h.flushConfig()
  assert.equal((await readDesktopConfig(join(directory, 'desktop.json'))).notifications, false)

  // 4. preCommitCheck rejection inside the write queue mutates nothing.
  await assert.rejects(service.saveDesktopPreferences({ notifications: true }, {
    preCommitCheck: () => { throw new Error('conflict detected') },
  }), /conflict detected/)
  assert.equal((await h.requestSettings('desktop-settings:get') as { notifications: boolean }).notifications, false)

  // 5. preserveName skips upfront name check and preserves a concurrent live rename.
  await h.requestSettings('desktop-settings:update-workspace-profile',
    profile.id, 'Renamed Live', profile.permissionPreset, profile.defaultResumeMode, profile.launch, undefined)
  const afterPreserve = await service.saveWorkspaceProfile(
    profile.id, '', profile.permissionPreset, profile.defaultResumeMode, profile.launch, undefined,
    undefined, undefined, { 'launch.screenReader': { value: true } }, undefined, undefined, undefined,
    { preserveName: true },
  ) as { profiles: Array<{ id: string; name: string; launch: { screenReader: boolean } }> }
  const updated = afterPreserve.profiles.find((entry) => entry.id === profile.id)!
  assert.equal(updated.name, 'Renamed Live')
  assert.equal(updated.launch.screenReader, true)

  // 6. Single preference write broadcasts once, and failed write B queued behind A never leaks uncommitted B.
  settingsWin.messages.length = 0
  await service.saveDesktopPreferences({ notifications: true })
  const singlePrefMsgs = settingsWin.messages.filter((msg) => msg.channel === 'desktop-settings:preferences-changed')
  assert.equal(singlePrefMsgs.length, 1)

  const revBeforeAB = service.currentRevision()
  settingsWin.messages.length = 0
  let releaseA!: () => void
  const gateA = new Promise<void>((resolve) => { releaseA = resolve })
  let startedA!: () => void
  const aStarted = new Promise<void>((resolve) => { startedA = resolve })
  h.holdDesktopConfigWrite((cfg) => cfg.maxSessionTabs === 25, () => gateA, () => startedA())
  const writeA = service.saveDesktopPreferences({ maxSessionTabs: 25 })
  await aStarted
  const writeB = service.saveDesktopPreferences({ maxSessionTabs: 30 }).then(() => null, (error: unknown) => error)
  h.holdDesktopConfigWrite((cfg) => cfg.maxSessionTabs === 30, () => Promise.reject(new Error('second write failed')))
  releaseA()
  await writeA
  const writeBError = await writeB
  assert.ok(writeBError instanceof Error && /second write failed/.test(writeBError.message))
  assert.equal(service.currentRevision(), revBeforeAB + 1)
  const prefMsgsDuringAB = settingsWin.messages.filter((msg) => msg.channel === 'desktop-settings:preferences-changed')
  assert.equal(prefMsgsDuringAB.some((msg) => (msg.payload as { maxSessionTabs?: number }).maxSessionTabs === 30), false)
  const lastSnapMsg = [...settingsWin.messages].reverse().find((msg) => msg.channel === 'desktop-settings:snapshot-changed')
  assert.equal((lastSnapMsg?.payload as { settingsRevision: number } | undefined)?.settingsRevision, revBeforeAB + 1)
  assert.equal((await h.requestSettings('desktop-settings:get') as { maxSessionTabs: number }).maxSessionTabs, 25)

  // 7. Activating another workspace broadcasts only activeProfileId without bumping settingsRevision or leaking in-flight writes.
  const revBeforeActivate = service.currentRevision()
  let releaseFailingTier!: () => void
  const gateFailingTier = new Promise<void>((resolve) => { releaseFailingTier = resolve })
  let tierWriteStarted!: () => void
  const onTierWriteStarted = new Promise<void>((resolve) => { tierWriteStarted = resolve })
  h.holdDesktopConfigWrite(
    (cfg) => cfg.tieredReview.timeoutMinutes === 33,
    () => gateFailingTier.then(() => { throw new Error('tiered disk full') }),
    () => tierWriteStarted(),
  )
  const failingTier = h.requestSettings('desktop-settings:save-tiered-review', null, { ...tiered, timeoutMinutes: 33 })
    .then(() => null, (error: unknown) => error)
  await onTierWriteStarted
  settingsWin.messages.length = 0
  const activatePromise = h.request('desktop:activate-profile', second.id)
  // activateProfile broadcasts activeProfileId synchronously before awaiting persistConfig.
  assert.equal(service.currentRevision(), revBeforeActivate)
  const activateMsg = settingsWin.messages.find((msg) => msg.channel === 'desktop-settings:snapshot-changed')
  assert.ok(activateMsg)
  assert.deepEqual(activateMsg.payload, { settingsRevision: revBeforeActivate, activeProfileId: second.id })
  releaseFailingTier()
  await activatePromise
  const failingTierErr = await failingTier
  assert.ok(failingTierErr instanceof Error && /tiered disk full/.test(failingTierErr.message))
  assert.equal((await h.requestSettings('desktop-settings:get') as { tieredReview: { timeoutMinutes: number } }).tieredReview.timeoutMinutes, 20)
}))

test('Phase 2 CLI settings tools: HTTP MCP/shell semantics, exclusions, null-ID adoption, revocation, reopen provenance, and settings_open', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  const fullCaps = {
    ...capabilities,
    sessionIdentity: true,
    launchProfiles: true,
    additionalMcpConfig: true,
    supportedOptions: [...new Set([...capabilities.supportedOptions, '--plan', '--autopilot', '--mode', '--model', '--effort', '--additional-mcp-config'])],
  }
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, fullCaps)
  h.createTestWindow()

  const readEndpoint = async (spawn: { env: Record<string, string | undefined> }, kind: 'settings' | 'browser' = 'settings') => {
    const browserStatePath = spawn.env.COPILOT_DESKTOP_BROWSER_STATE
    assert.ok(browserStatePath, 'expected COPILOT_DESKTOP_BROWSER_STATE on session spawn')
    if (kind === 'browser') {
      return JSON.parse(await readFile(browserStatePath, 'utf8')) as { port: number; token: string }
    }
    const settingsStatePath = join(browserStatePath, '..', 'settings-control.json')
    try {
      return JSON.parse(await readFile(settingsStatePath, 'utf8')) as { port: number; token: string }
    } catch {
      return JSON.parse(await readFile(browserStatePath, 'utf8')) as { port: number; token: string }
    }
  }
  const postMcp = async (endpoint: { port: number; token: string }, body: unknown, token = endpoint.token) => {
    const res = await fetch(`http://127.0.0.1:${endpoint.port}/settings/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, text: await res.text() }
  }
  const postSettings = async (endpoint: { port: number; token: string }, body: unknown, token = endpoint.token) => {
    const res = await fetch(`http://127.0.0.1:${endpoint.port}/settings`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, text: await res.text() }
  }

  // 1. User-interactive Copilot tab with additionalMcpConfig: true gets --additional-mcp-config and working /settings/mcp + /settings.
  const created = await h.request('desktop:create-tab', 'new', profile.id) as { activeTabId: string; tabs: Array<{ id: string; userInteractive?: true }> }
  const interactiveTabId = created.activeTabId
  assert.equal(created.tabs.find((t) => t.id === interactiveTabId)?.userInteractive, true)
  const copilotSpawn = h.spawns.at(-1)!
  assert.ok(copilotSpawn.args.some((arg) => arg.startsWith('--additional-mcp-config=@')), 'Copilot gets --additional-mcp-config=@<file>')
  const endpoint = await readEndpoint(copilotSpawn, 'settings')
  const browserEndpoint = await readEndpoint(copilotSpawn, 'browser')
  assert.notEqual(endpoint.token, browserEndpoint.token, 'settings uses a dedicated token separate from browser/terminal control.json')

  // Auth & HTTP method semantics: 401 wrong token (or browser token on granted settings route, or settings token on /terminal), 405 GET, 202 notification.
  assert.equal((await postMcp(endpoint, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, '0'.repeat(64))).status, 401)
  assert.equal((await postMcp(endpoint, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, browserEndpoint.token)).status, 401)
  const termWithSettingsToken = await fetch(`http://127.0.0.1:${endpoint.port}/terminal`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${endpoint.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'list' }),
  })
  assert.equal(termWithSettingsToken.status, 401, 'settings token is rejected on non-settings routes')
  const getRes = await fetch(`http://127.0.0.1:${endpoint.port}/settings/mcp`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${endpoint.token}` },
  })
  assert.equal(getRes.status, 405)
  assert.equal(getRes.headers.get('allow'), 'POST')
  assert.equal((await postMcp(endpoint, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202)

  // initialize, tools/list, and tools/call succeed.
  const initRes = await postMcp(endpoint, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  assert.equal(initRes.status, 200)
  const listRes = await postMcp(endpoint, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  assert.equal(listRes.status, 200)
  const listedTools = (JSON.parse(listRes.text).result.tools as Array<{ name: string; annotations?: { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean } }>)
  assert.deepEqual(listedTools.map((t) => t.name), ['settings_get', 'settings_search', 'settings_open'])
  assert.equal(listedTools[0]?.annotations?.readOnlyHint, true)

  const getToolRes = await postMcp(endpoint, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'settings_get', arguments: { scope: 'global' } } })
  assert.equal(getToolRes.status, 200)
  const getParsed = JSON.parse(JSON.parse(getToolRes.text).result.content[0].text) as { preferences: { trayEnabled: boolean } }
  assert.equal(getParsed.preferences.trayEnabled, false)

  // settings_open cold-start (pendingSettingsSearchQuery consumed ONLY in desktop-settings:get) + warm push.
  const openRes = await postMcp(endpoint, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'settings_open', arguments: { key: 'app.trayEnabled' } } })
  assert.equal(openRes.status, 200)
  const firstSettingsGet = await h.requestSettings('desktop-settings:get') as { initialSearchQuery?: string }
  assert.equal(firstSettingsGet.initialSearchQuery, 'Window and startup')
  const secondSettingsGet = await h.requestSettings('desktop-settings:get') as { initialSearchQuery?: string }
  assert.equal(secondSettingsGet.initialSearchQuery, undefined)

  // Warm settings window receives desktop-settings:open-search immediately.
  const settingsWin = h.settingsWindow()!
  settingsWin.messages.length = 0
  const warmOpen = await postSettings(endpoint, { action: 'open', key: 'app.turnCheckpoints' })
  assert.equal(warmOpen.status, 200)
  assert.ok(settingsWin.messages.some((m) => m.channel === 'desktop-settings:open-search' && m.payload === 'Turn checkpoints'))

  // 2. Copilot plan and plan-autopilot modes are denied (403 even on discovery, no settings MCP flag).
  for (const mode of ['plan', 'plan-autopilot'] as const) {
    profile.launch = { ...profile.launch, mode }
    await h.request('desktop:create-tab', 'new', profile.id)
    const planSpawn = h.spawns.at(-1)!
    assert.equal(planSpawn.args.some((arg) => arg.startsWith('--additional-mcp-config=')), false, `no settings MCP flag in ${mode}`)
    assert.equal(planSpawn.env.COPILOT_DESKTOP_SETTINGS_HELPER, undefined)
    const planEndpoint = await readEndpoint(planSpawn)
    assert.equal((await postMcp(planEndpoint, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).status, 403)
    assert.equal((await postSettings(planEndpoint, { action: 'get', scope: 'global' })).status, 403)
  }
  profile.launch = { ...profile.launch, mode: 'interactive' }

  // 3. Null initial conversationId adopts first observed ID and revokes on subsequent ID change.
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [profile], activeProfileId: profile.id },
    { ...fullCaps, sessionIdentity: false })
  const nullIdCreated = await h.request('desktop:create-tab', 'new', profile.id) as { activeTabId: string }
  const nullIdTab = nullIdCreated.activeTabId
  const nullIdEndpoint = await readEndpoint(h.spawns.at(-1)!)
  assert.equal((await postSettings(nullIdEndpoint, { action: 'get', scope: 'global' })).status, 200)
  h.emitSessionIdForTest(nullIdTab, '11111111-1111-4111-8111-111111111111')
  assert.equal((await postSettings(nullIdEndpoint, { action: 'get', scope: 'global' })).status, 200, 'first observed ID adopted cleanly')
  h.emitSessionIdForTest(nullIdTab, '22222222-2222-4222-8222-222222222222')
  const revoked = await postSettings(nullIdEndpoint, { action: 'get', scope: 'global' })
  assert.equal(revoked.status, 403)
  assert.match(revoked.text, /Restart this session/)

  // 4. Copilot with additionalMcpConfig: false uses shell helper fallback; probeFailed: true fails closed (403).
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [profile], activeProfileId: profile.id },
    { ...fullCaps, additionalMcpConfig: false, probeFailed: false })
  await h.request('desktop:create-tab', 'new', profile.id)
  const fallbackSpawn = h.spawns.at(-1)!
  assert.equal(fallbackSpawn.args.some((arg) => arg.startsWith('--additional-mcp-config=')), false)
  assert.ok(fallbackSpawn.env.COPILOT_DESKTOP_SETTINGS_HELPER, 'fallback shell helper env set via toolEnv')
  assert.equal((await postSettings(await readEndpoint(fallbackSpawn), { action: 'get', scope: 'global' })).status, 200)

  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [profile], activeProfileId: profile.id },
    { ...fullCaps, probeFailed: true })
  await h.request('desktop:create-tab', 'new', profile.id)
  const probeFailedSpawn = h.spawns.at(-1)!
  assert.equal(probeFailedSpawn.env.COPILOT_DESKTOP_SETTINGS_HELPER, undefined)
  assert.equal((await postMcp(await readEndpoint(probeFailedSpawn), { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).status, 403)

  // 5. Other CLIs (Claude, Codex, Antigravity) get their agreed Local transports.
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, fullCaps)
  h.mockOtherCliSideChat()
  await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'claude' })
  const claudeSpawn = h.spawns.at(-1)!
  assert.ok(claudeSpawn.args.includes('--mcp-config'), 'Claude gets --mcp-config')
  const claudeConfigPath = claudeSpawn.args[claudeSpawn.args.indexOf('--mcp-config') + 1]!
  const claudeMcp = JSON.parse(await readFile(claudeConfigPath, 'utf8')) as { mcpServers: Record<string, { url: string }> }
  assert.ok(claudeMcp.mcpServers['copilot-desktop-settings']?.url.endsWith('/settings/mcp'))

  await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'codex' })
  const codexSpawn = h.spawns.at(-1)!
  assert.ok(codexSpawn.args.some((arg) => /^mcp_servers\.desktop-settings-[a-f0-9]+\.url=/.test(arg)), 'Codex gets HTTP settings MCP override')
  assert.ok(codexSpawn.env.COPILOT_DESKTOP_SETTINGS_TOKEN, 'Codex gets bearer token via toolEnv')
  const codexBrowserEndpoint = await readEndpoint(codexSpawn, 'browser')
  assert.notEqual(codexSpawn.env.COPILOT_DESKTOP_SETTINGS_TOKEN, codexBrowserEndpoint.token, 'Codex env never receives browser/terminal bridge token')

  await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'antigravity' })
  const agySpawn = h.spawns.at(-1)!
  assert.ok(agySpawn.env.COPILOT_DESKTOP_SETTINGS_HELPER, 'Antigravity gets shell helper via toolEnv')
  assert.ok(agySpawn.env.COPILOT_DESKTOP_SETTINGS_GUIDE, 'Antigravity gets settings guide via toolEnv')
  assert.equal(agySpawn.args.some((arg) => arg.includes('mcpServers')), false, 'Antigravity never passes mcpServers via --settings')
  assert.equal((await postSettings(await readEndpoint(agySpawn), { action: 'get', scope: 'global' })).status, 200)

  // 6. Legacy saved tab without userInteractive: true is default-denied on restore, while interactive tab keeps provenance across close + reopen.
  const legacyProfile = createWorkspaceProfile(join(directory, 'legacy-ws'))
  await mkdir(legacyProfile.path, { recursive: true })
  legacyProfile.tabs = [
    { title: 'Legacy tab', lastSessionId: '33333333-3333-4333-8333-333333333333', autoTitle: false },
    { title: 'Interactive tab', lastSessionId: '44444444-4444-4444-8444-444444444444', autoTitle: false, userInteractive: true },
  ]
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [profile, legacyProfile], activeProfileId: legacyProfile.id }, fullCaps)
  await h.restore()
  const restoredTabs = (await h.request('desktop:get-state') as { tabs: Array<{ id: string; title: string; userInteractive?: true }> }).tabs
  const legacyTab = restoredTabs.find((t) => t.title === 'Legacy tab')!
  const persistedInteractiveTab = restoredTabs.find((t) => t.title === 'Interactive tab')!
  assert.equal(legacyTab.userInteractive, undefined)
  assert.equal(persistedInteractiveTab.userInteractive, true)

  const spawnsBeforeLegacy = h.spawns.length
  await h.request('desktop:restart-tab', legacyTab.id)
  assert.equal(h.spawns.length, spawnsBeforeLegacy + 1, 'legacy tab spawned fresh process')
  const legacyEndpoint = await readEndpoint(h.spawns.at(-1)!)
  assert.equal((await postMcp(legacyEndpoint, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).status, 403, 'legacy tab denied settings access')

  const spawnsBeforePersisted = h.spawns.length
  await h.request('desktop:restart-tab', persistedInteractiveTab.id)
  assert.equal(h.spawns.length, spawnsBeforePersisted + 1, 'persisted interactive tab spawned fresh process')
  const persistedEndpoint = await readEndpoint(h.spawns.at(-1)!)
  assert.equal((await postMcp(persistedEndpoint, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).status, 200, 'persisted interactive tab retains settings access')
}))
