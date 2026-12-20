import assert from 'node:assert/strict'
import test from 'node:test'
import { activateWorkspaceProfile, MAX_PROFILES, normalizeDesktopConfig, workspaceConfigProblem, workspaceRoomProblem } from './desktop-config.js'
import { prepareDefaultsEdit, workspaceRevision } from './workspace-settings-save.js'
import type { WslLocation } from './wsl-location.js'
import { continueProjectSettings, worktreeWorkspaceName, wslWorktreeFolder } from './wsl-worktree-workspace.js'

const name = 'desktop-fix-login-abcdef'
const guid = '11111111-2222-3333-4444-555555555555'
const linux = (root: string): WslLocation => ({ name: 'Ubuntu', guid, root })

test('only the folder Linux made for this worktree is opened as a workspace', () => {
  const root = '/home/u/repo'
  assert.equal(wslWorktreeFolder({ path: `/home/u/repo.worktrees/${name}` }, name, root), `/home/u/repo.worktrees/${name}`)
  // Where worktrees are kept can be a link to another disk, so the folder above it has no fixed name.
  assert.equal(wslWorktreeFolder({ path: `/data/wt/${name}` }, name, root), `/data/wt/${name}`)
  for (const answer of [null, undefined, 'x', {}, { path: 42 }, { path: `/home/u/repo.worktrees/${name}/` }, { path: `repo.worktrees/${name}` },
    { path: `/home/u/repo.worktrees/../${name}` }, { path: '/home/u/repo.worktrees/desktop-other-abcdef' }, { path: `C:\\wt\\${name}` },
    { path: `/home/u/${name}\n` }, { path: '/' }]) {
    assert.equal(wslWorktreeFolder(answer, name, root), null, JSON.stringify(answer))
  }
  // Never the project it was made from, whatever that project's folder is called.
  assert.equal(wslWorktreeFolder({ path: `/home/u/${name}` }, name, `/home/u/${name}`), null)
})

test('the worktree workspace is named after its project, within the name limit', () => {
  assert.equal(worktreeWorkspaceName('repo', name), `repo · ${name}`)
  // A long project name gives way, so two worktrees of one project never get the same name.
  const long = worktreeWorkspaceName('p'.repeat(200), name)
  assert.equal(long.length, 100)
  assert.equal(long, 'p'.repeat(100 - name.length - 3) + ' · ' + name)
  assert.equal(worktreeWorkspaceName('my project   ' + 'p'.repeat(200), name).length <= 100, true)
  assert.equal(worktreeWorkspaceName('repo', 'w'.repeat(120)), 'w'.repeat(100))
})

test('a full workspace list has room only when something in it is unused, and never drops the project being continued', () => {
  const config = normalizeDesktopConfig(null)
  for (let index = 0; index < MAX_PROFILES; index++) activateWorkspaceProfile(config, linux(`/home/u/p${index}`))
  assert.equal(config.profiles.length, MAX_PROFILES)
  // The project is the oldest and nothing else of it is in use: exactly what would be dropped to make room.
  const source = config.profiles.at(-1)!
  const others = config.profiles.filter(profile => profile !== source).map(profile => profile.id)
  const held = new Set([...others, source.id])
  assert.match(workspaceRoomProblem(config, held) ?? '', /All 20 workspaces are in use/)
  assert.throws(() => activateWorkspaceProfile(config, linux(`/home/u/p0.worktrees/${name}`), held), /All 20 workspaces are in use/)
  assert.equal(config.profiles.length, MAX_PROFILES, 'nothing was added or dropped')

  // One idle workspace elsewhere: there is room, and it is the one that goes.
  const idle = others[3]!
  const protectedIds = new Set([...others.filter(id => id !== idle), source.id])
  assert.equal(workspaceRoomProblem(config, protectedIds), null)
  const evicted: string[] = []
  const added = activateWorkspaceProfile(config, linux(`/home/u/p0.worktrees/${name}`), protectedIds, { onEvicted: profile => evicted.push(profile.id) })
  assert.deepEqual(evicted, [idle])
  assert.ok(config.profiles.includes(source), 'the project is still there')
  assert.equal(config.profiles[0], added)

  // Below the limit there is always room.
  assert.equal(workspaceRoomProblem(normalizeDesktopConfig(null), new Set()), null)
})

test('the worktree workspace continues its project\'s settings and still loads as consistent settings', () => {
  for (const defaultsWorktree of [false, true]) {
    const config = normalizeDesktopConfig(null)
    // The Desktop default a WSL project must not be forced away from on disk.
    if (defaultsWorktree) prepareDefaultsEdit(config, { revision: workspaceRevision(config), changes: { 'launch.worktree': { value: true } } }).apply({})
    const following = activateWorkspaceProfile(config, linux('/home/u/following'), new Set(), { manualSessionStart: true })
    const pinned = activateWorkspaceProfile(config, linux('/home/u/pinned'), new Set(), { manualSessionStart: true })
    Object.assign(pinned, { permissionPreset: 'read-only', overriddenFields: ['permissionPreset'], otherCli: undefined,
      reviewerOverride: true, reviewerEntries: [{ id: 'r1', cli: 'claude' }], prVerificationMode: 'quick' })
    delete pinned.otherCli
    assert.equal(workspaceConfigProblem(JSON.parse(JSON.stringify(config)), normalizeDesktopConfig(JSON.parse(JSON.stringify(config)))), undefined, 'the sources are consistent')

    for (const source of [following, pinned]) {
      const added = activateWorkspaceProfile(config, linux(`${source.wsl!.root}.worktrees/${name}`), new Set(), { manualSessionStart: true })
      continueProjectSettings(added, source, name)
      assert.equal(added.name, `${source.name} · ${name}`)
      assert.equal(added.permissionPreset, source.permissionPreset)
      assert.equal(added.prVerificationMode, source.prVerificationMode)
      assert.deepEqual(added.overriddenFields, source.overriddenFields)
      assert.deepEqual(added.launch, source.launch)
      assert.notEqual(added.launch, source.launch, 'a copy, so a later edit of one does not change the other')
      assert.equal(added.launch.worktree, defaultsWorktree, 'the saved value follows the defaults; a WSL session ignores it')
      assert.equal(added.reviewerOverride, source.reviewerOverride)
      assert.deepEqual(added.reviewerEntries, source.reviewerEntries)
      assert.equal(added.manualSessionStart, true)
      assert.equal(added.wsl!.root, `${source.wsl!.root}.worktrees/${name}`)
    }
    // What is written and read back at the next start: an inconsistent file makes the settings read-only.
    const saved = JSON.parse(JSON.stringify(config))
    const reloaded = normalizeDesktopConfig(saved)
    assert.equal(workspaceConfigProblem(saved, reloaded), undefined)
    const again = reloaded.profiles.find(profile => profile.wsl?.root === `/home/u/pinned.worktrees/${name}`)!
    assert.equal(again.permissionPreset, 'read-only', 'a read-only project stays read-only in its worktree')
    assert.deepEqual(again.overriddenFields, ['permissionPreset'])
    assert.equal(again.reviewerOverride, true)
  }
})
