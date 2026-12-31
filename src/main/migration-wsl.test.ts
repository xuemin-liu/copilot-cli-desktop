import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, MAX_PROFILES, normalizeDesktopConfig, readDesktopConfigSnapshot, workspaceProfileId, writeDesktopConfig } from './desktop-config.js'
import { gitDiffNotesStorePath } from './git-diff-notes.js'
import { readMigrationArchive, writeMigrationArchive } from './migration-archive.js'
import { applyMigrationImport, planMigrationImport } from './migration-import.js'
import { fileEntry, jsonBytes, portableDesktop } from './migration-inventory.js'
import { MigrationService } from './migration-service.js'
import type { MigrationChoices, MigrationManifest, MigrationRoots } from './migration-types.js'
import { planWslRepair, wslSources } from './migration-wsl.js'
import { wslKey } from './wsl-location.js'
import type { WslProfileCheck } from './wsl-protocol.js'

const source = { name: 'Ubuntu', guid: '11111111-1111-1111-1111-111111111111', root: '/home/user/Project one' }
const moved = { ...source, root: '/home/user/project one' }
const replacement = { ...source, guid: '22222222-2222-2222-2222-222222222222' }
const other = { ...replacement, name: 'Debian', root: '/opt/team/repo' }
const feature = { name: 'feature', path: '/home/user/trees/feature', branch: 'feature' }
const sourceId = workspaceProfileId(source)
const repair = { id: sourceId, source, target: moved }
const checked: WslProfileCheck = { identity: '1:2:3', git: 'clean', configHash: 'a'.repeat(64), linked: [] }
const choices: MigrationChoices = { categories: ['desktop'], replace: [], allowPermissions: false, wslMappings: [{ id: sourceId, target: source }] }
const manifest = (): MigrationManifest => ({ version: 1, platform: 'win32', appVersion: 'test', createdAt: new Date().toISOString(),
  cliVersion: null, warnings: [], entries: [], projects: [] })
const entry = (data: Buffer) => fileEntry('desktop/preferences.json', 'desktop', data)
const saved = () => normalizeDesktopConfig({ profiles: [
  { path: null, wsl: source, name: 'Team project', permissionPreset: 'full-access', launch: { mode: 'autopilot', worktree: true,
    remoteControl: 'enable', model: 'chosen-model', reasoningEffort: 'high' }, otherCli: { codex: { model: 'chosen-codex', approval: 'never', sandbox: 'workspace-write' } },
    tabs: [{ title: 'Private session', lastSessionId: '01234567-1234-1234-1234-0123456789ab' }, { title: 'Linked session', lastSessionId: null, wslWorktree: feature }],
    wslHistoryModel: { location: wslKey(source), title: true, summary: true, model: 'auto', auth: 'gh-cli', host: 'github.com', login: 'example' },
    reviewerOverride: true, reviewerEntries: [], prVerificationMode: 'deep' },
] })
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'wsl-migration-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const roots: MigrationRoots = { desktop: join(root, 'data'), copilot: join(root, 'cli'), agentSkills: join(root, 'skills') }
  for (const path of Object.values(roots)) await mkdir(path)
  const file = join(roots.desktop, 'desktop.json'), zip = join(root, 'profiles.zip')
  const service = (overrides: Partial<ConstructorParameters<typeof MigrationService>[0]> = {}) => new MigrationService({
    roots, appVersion: 'test', cliVersion: () => null, assertIdle: async () => {}, verifyWsl: async () => structuredClone(checked),
    progress: () => {}, reloaded: async () => {}, plugins: async () => assert.fail(), exportUsage: async () => assert.fail(), restoreUsage: async () => assert.fail(),
    ...overrides,
  })
  const read = async () => {
    const snapshot = await readDesktopConfigSnapshot(file)
    assert.equal(snapshot.readOnlyReason, undefined)
    return snapshot.config
  }
  return { root, roots, file, zip, read, service }
}

test('Desktop ZIPs and inventory include only portable WSL definitions, never project files or sessions', { skip: process.platform !== 'win32' }, async t => {
  const { file, zip, service } = await fixture(t)
  const config = saved()
  await writeDesktopConfig(file, config)
  const migration = service({ verifyWsl: async () => assert.fail('opening, inventory and export never boot Linux') })
  const selection = { categories: choices.categories, projectIds: [sourceId] }
  const inventory = await migration.inventory({ ...selection, categories: ['desktop', 'projects'] })
  assert.deepEqual(inventory.projects, [])
  assert.deepEqual(inventory.wslProfiles.map(p => p.wsl), [source])
  assert.deepEqual(inventory.entries.map(e => e.path), ['desktop/preferences.json'])
  await migration.export(zip, selection)
  const opened = await migration.open(zip)
  assert.deepEqual(opened.wslProfiles, inventory.wslProfiles)
  assert.match(opened.warnings.join(), /Older Desktop versions skip/)
  const archive = await readMigrationArchive(zip)
  assert.deepEqual(archive.manifest.projects, [])
  assert.doesNotMatch(archive.files[0]!.data.toString(), /Private session|01234567-1234|feature|reviewer|approvalStore|token|wslWorktree|sessionArchive/)
  const unmapped = await migration.preview({ ...choices, wslMappings: [] })
  assert.equal(unmapped.changes.find(c => c.id.includes('#wsl:'))?.status, 'Skipped')
  const deselected = await migration.preview({ ...choices, categories: [] })
  assert.deepEqual(deselected.changes, [])
  await migration.export(zip, { categories: ['projects'], projectIds: [sourceId] })
  assert.deepEqual((await migration.open(zip)).wslProfiles, [])
})

test('same-machine restore and another distribution verify twice, keep host journals local, and respect permission opt-in', async t => {
  // The destination and the permission choice do not affect each other.
  for (const [destination, allowPermissions] of [[source, false], [other, false], [replacement, false], [source, true]] as const) {
    const { root, file, zip, service, read } = await fixture(t)
    const src = join(root, 'src.json')
    await writeDesktopConfig(src, saved())
    await writeMigrationArchive(zip, manifest(), [entry(await portableDesktop(src))])
    const existing = createWorkspaceProfile(root)
    existing.id = workspaceProfileId(destination) // A profile repaired away from that ID.
    await writeDesktopConfig(file, { ...DEFAULT_DESKTOP_CONFIG, profiles: [existing], activeProfileId: existing.id })
    const original = await readFile(file)
    const calls: boolean[] = []
    const migration: MigrationService = service({ verifyWsl: async (target, paths) => {
      assert.deepEqual(target, destination)
      assert.deepEqual(paths, [])
      calls.push(migration.exclusive)
      return checked
    } })
    await migration.open(zip)
    const options = { ...choices, allowPermissions, wslMappings: [{ id: sourceId, target: destination }] }
    const preview = await migration.preview(options)
    const add = preview.changes.find(c => c.id.includes('#wsl:'))!
    assert.equal(add.status, 'Add')
    assert.equal(add.wsl?.preferences?.permissionPreset, allowPermissions ? 'full-access' : 'default')
    assert.equal(add.wsl?.preferences?.launch.worktree, false)
    if (destination === replacement) assert.match(add.detail, /Same name, different registration/)
    assert.deepEqual(await readFile(file), original)
    const result = await migration.apply(preview.id)
    assert.deepEqual(calls, [false, true])
    const journal = JSON.parse(await readFile(join(result.backup!, 'journal.json'), 'utf8'))
    assert.ok(!journal.roots.includes(destination.root))
    assert.deepEqual(journal.writes.map((item: { target: string }) => item.target), [file])
    assert.deepEqual(await readFile(join(result.backup!, '0.bak')), original)
    const written = await read()
    assert.equal(written.activeProfileId, existing.id)
    assert.equal(written.profiles[0]?.path, root)
    const added = written.profiles[1]!
    assert.notEqual(added.id, existing.id)
    assert.equal(added.name, 'Team project')
    assert.deepEqual(added.wsl, destination)
    assert.equal(added.wslHistoryModel, undefined, 'portable workspace settings never grant history permission')
    assert.equal(added.path, null)
    assert.deepEqual(added.tabs, [])
    assert.equal(added.manualSessionStart, true)
    assert.equal(added.defaultResumeMode, 'new')
    assert.equal(added.launch.worktree, false)
    assert.ok(added.overriddenFields?.includes('launch.worktree'))
    assert.equal(added.launch.model, 'chosen-model')
    assert.equal(added.launch.mode, allowPermissions ? 'autopilot' : 'interactive')
    assert.equal(added.permissionPreset, allowPermissions ? 'full-access' : 'default')
    assert.equal(added.otherCli?.codex?.model, 'chosen-codex')
    assert.equal(added.otherCli?.codex?.approval, allowPermissions ? 'never' : undefined)
    const repeat = await migration.preview({ ...options, replace: [add.id] })
    assert.equal(repeat.changes.find(c => c.id === add.id)?.status, 'Skipped')
    assert.equal((await migration.apply(repeat.id)).imported, 0)
  }
})

test('legacy archives need no WSL metadata and duplicate or malformed WSL data cannot be routed as local projects', async t => {
  const { file, zip, roots, service } = await fixture(t)
  await writeDesktopConfig(file, saved())
  const archive = { manifest: manifest(), files: [entry(jsonBytes({ profiles: [] }))] }
  assert.deepEqual(wslSources([], []), [])
  assert.deepEqual(wslSources(archive.files, []), [])
  assert.equal((await planMigrationImport(archive, roots, {}, { ...choices, wslMappings: [] })).writes.length, 0)
  const [profile] = wslSources([entry(await portableDesktop(file))], [])
  for (const invalid of [{}, [null], [{ ...profile, id: '__proto__' }], [{ ...profile, general: true }], [{ ...profile, path: source.root }],
    [{ ...profile, wsl: { ...source, root: '/a/../b' } }], [profile, { ...profile, wsl: moved }],
    [profile, { ...profile, id: 'a'.repeat(16) }], Array(MAX_PROFILES + 1).fill(profile)]) {
    const files = [entry(jsonBytes({ wslProfiles: invalid }))]
    await writeMigrationArchive(zip, manifest(), files)
    await assert.rejects(service().open(zip), /Invalid.*WSL/)
    await assert.rejects(planMigrationImport({ ...archive, files }, roots, {}, choices), /Invalid.*WSL/)
  }
  const pair = [profile, { ...profile, wsl: moved, id: 'a'.repeat(16) }]
  const files = [entry(jsonBytes({ wslProfiles: pair }))]
  for (const mappings of [[{ id: sourceId, target: { ...source, root: 'relative' } }], [{ id: 'b'.repeat(16), target: source }],
    [{ id: sourceId, target: source }, { id: 'a'.repeat(16), target: source }]]) {
    await assert.rejects(planMigrationImport({ ...archive, files }, roots, {}, { ...choices, wslMappings: mappings }), /WSL|registered/)
  }
})

test('existing WSL profiles cannot be replaced and a full destination is never evicted', async t => {
  const { file, roots, read } = await fixture(t)
  const config = saved()
  await writeDesktopConfig(file, config)
  const archive = { manifest: manifest(), files: [entry(await portableDesktop(file))] }
  const plan = await planMigrationImport(archive, roots, {}, { ...choices, replace: ['desktop/preferences.json#wsl:' + sourceId] })
  assert.match(plan.preview.changes.find(c => c.id.includes('#wsl:'))!.detail, /Kept existing/)
  assert.deepEqual(plan.writes, [])
  assert.deepEqual((await read()).profiles, config.profiles)
  const full = Array.from({ length: MAX_PROFILES }, (_, index) => createWorkspaceProfile({ ...moved, root: '/repo' + index }))
  await writeDesktopConfig(file, { ...DEFAULT_DESKTOP_CONFIG, profiles: full })
  await assert.rejects(planMigrationImport(archive, roots, {}, choices), /20 workspace profiles/)
  assert.deepEqual((await read()).profiles, full)
})

test('repair preserves a moved repository and rename, but drops saved session identities on a same-name reinstall', async t => {
  for (const target of [moved, replacement, { ...source, name: 'Renamed' }, { ...source, root: feature.path }]) {
    const { file, read, service, roots } = await fixture(t)
    const config = saved()
    await writeDesktopConfig(file, config)
    const original = await readFile(file)
    const notes = gitDiffNotesStorePath(roots.desktop, sourceId)
    await mkdir(dirname(notes))
    await writeFile(notes, 'private notes')
    const calls: boolean[] = []
    const migration: MigrationService = service({ verifyWsl: async (live, paths) => {
      assert.deepEqual(live, target)
      assert.deepEqual(paths, target.guid === source.guid ? [feature.path] : [])
      calls.push(migration.exclusive)
      return { ...checked, git: 'includes' }
    } })
    const preview = await migration.previewRepair({ ...repair, target })
    assert.match(preview.changes[0]!.detail, /Review Git includes/)
    assert.deepEqual(await readFile(file), original)
    await assert.rejects(migration.apply(preview.id), /preview/)
    const result = await migration.apply(preview.id, true)
    assert.deepEqual(calls, [false, true])
    assert.equal(migration.status().lastImport, null)
    const written = (await read()).profiles[0]!
    assert.equal(written.id, sourceId)
    assert.deepEqual(written.wsl, target)
    assert.deepEqual(written.wslHistoryModel, wslKey(source) === wslKey(target) ? config.profiles[0]!.wslHistoryModel : undefined)
    assert.equal(written.name, config.profiles[0]!.name)
    assert.deepEqual(written.launch, config.profiles[0]!.launch)
    assert.equal(written.reviewerOverride, true)
    assert.equal(written.prVerificationMode, 'deep')
    if (target.guid !== source.guid) {
      assert.match(preview.warnings.join(), /Detach all 2 saved tabs/)
      assert.deepEqual(written.tabs, [])
      assert.equal(written.manualSessionStart, true)
    } else if (target.root !== source.root) {
      assert.ok(written.tabs.every(tab => tab.requireStoredWslSession))
      assert.equal(written.tabs.length, 2)
      if (target.root === feature.path) assert.ok(written.tabs[1]?.invalidWslWorktree)
      else {
        assert.deepEqual(written.tabs[1]?.wslWorktree, feature)
        assert.match(preview.warnings.join(), /worktree repair/)
      }
    } else assert.deepEqual(written.tabs, config.profiles[0]!.tabs)
    const renamed = target.name === 'Renamed'
    assert.deepEqual(await readFile(join(result.backup!, renamed ? '0.bak' : '1.bak')), original)
    assert.equal(await readFile(renamed ? notes : join(result.backup!, '0.bak'), 'utf8'), 'private notes')
    if (!renamed) await assert.rejects(readFile(notes), /ENOENT/)
  }
})

test('repair rejects a stale source or destination, handles unavailable distributions and never replaces another workspace', async t => {
  const { file, service } = await fixture(t)
  const config = saved()
  config.profiles.push(createWorkspaceProfile(other))
  await writeDesktopConfig(file, config)
  const original = await readFile(file)
  let available = false
  const migration = service({ verifyWsl: async () => {
    if (!available) throw new Error('distribution unavailable')
    return checked
  } })
  await assert.rejects(migration.previewRepair(repair), /unavailable/)
  await assert.rejects(migration.previewRepair({ ...repair, source: moved }), /changed/)
  await assert.rejects(migration.previewRepair({ ...repair, target: other }), /already belongs/)
  available = true
  const noop = await migration.previewRepair({ ...repair, target: source })
  assert.equal(noop.changes[0]?.status, 'Identical')
  const preview = await migration.previewRepair(repair)
  available = false
  await assert.rejects(migration.apply(preview.id, true), /unavailable/)
  assert.deepEqual(await readFile(file), original)
  available = true
  const changed = await migration.previewRepair(repair)
  await writeFile(file, 'changed')
  await assert.rejects(migration.apply(changed.id, true), /Destination changed/)
  assert.equal(await readFile(file, 'utf8'), 'changed')
})

test('rechecking detects replacement of the physical directory, trust or linked worktrees and cancellation rolls back a partial repair', async t => {
  const { file, roots } = await fixture(t)
  await writeDesktopConfig(file, saved())
  const original = await readFile(file)
  const notes = gitDiffNotesStorePath(roots.desktop, sourceId)
  await mkdir(dirname(notes))
  await writeFile(notes, 'notes')
  for (const change of [{ identity: '1:2:4' }, { git: 'review' as const }, { linked: [feature.path] }]) {
    let live = checked
    const plan = await planWslRepair(roots.desktop, repair, async () => live, new AbortController().signal)
    live = { ...checked, ...change }
    await assert.rejects(applyMigrationImport(plan, roots), /changed/)
    assert.deepEqual(await readFile(file), original)
  }
  const controller = new AbortController()
  const plan = await planWslRepair(roots.desktop, repair, async () => checked, controller.signal)
  await assert.rejects(applyMigrationImport(plan, roots, controller.signal, () => controller.abort()), /abort/i)
  assert.equal(await readFile(notes, 'utf8'), 'notes')
  assert.deepEqual(await readFile(file), original)
})

test('cancelled repairs and stale import previews cannot be committed, and the previous import outcome survives', async t => {
  const { file, zip, service } = await fixture(t)
  await writeDesktopConfig(file, saved())
  const original = await readFile(file)
  await writeMigrationArchive(zip, manifest(), [entry(jsonBytes({ profiles: [] }))])
  const migration = service()
  await migration.open(zip)
  await migration.apply((await migration.preview({ ...choices, wslMappings: [] })).id)
  const outcome = migration.status().lastImport
  const old = await migration.preview({ ...choices, wslMappings: [] })
  const reviewed = await migration.previewRepair(repair)
  migration.cancel()
  await assert.rejects(migration.apply(reviewed.id, true), /again/)
  await assert.rejects(migration.apply(old.id), /preview/)
  assert.deepEqual(await readFile(file), original)
  await migration.apply((await migration.previewRepair(repair)).id, true)
  assert.deepEqual(migration.status().lastImport, outcome)
})

test('verification cannot undo a concurrent save, inherit new notes or outlive cancellation', async t => {
  const { roots, file, service } = await fixture(t)
  await writeDesktopConfig(file, saved())
  const original = await readFile(file)
  const notes = gitDiffNotesStorePath(roots.desktop, sourceId)
  await mkdir(dirname(notes))
  let publish = 0
  let phase = 'notes'
  const migration: MigrationService = service({
    verifyWsl: async () => {
      if (phase === 'cancel') migration.cancel()
      if (migration.exclusive) {
        if (phase === 'notes') await writeFile(notes, 'new notes')
        else if (phase === 'save') await writeFile(file, 'external edit')
      }
      return checked
    },
    publishSettings: () => { assert.equal(migration.exclusive, false); publish++ },
  })
  await assert.rejects(migration.apply((await migration.previewRepair(repair)).id, true), /changed during verification/)
  assert.deepEqual(await readFile(file), original)
  assert.equal(await readFile(notes, 'utf8'), 'new notes')
  phase = 'cancel'
  await assert.rejects(migration.previewRepair(repair), error => migration.isCancellation(error))
  phase = 'save'
  await assert.rejects(migration.apply((await migration.previewRepair(repair)).id, true), /changed during verification/)
  assert.equal(await readFile(file, 'utf8'), 'external edit')
  assert.deepEqual(migration.status().recoveryIssues, [])
  assert.equal(publish, 2)
})

test('the Windows project picker cannot map a source to a WSL share', async t => {
  const { zip, service } = await fixture(t)
  await writeMigrationArchive(zip, { ...manifest(), projects: [{ name: 'Project', id: sourceId, sourcePath: 'C:\\work' }] }, [])
  const migration = service()
  await migration.open(zip)
  assert.throws(() => migration.mapProject(sourceId, '//wsl.localhost/Ubuntu/home/user/project'), /Windows folder/)
})
