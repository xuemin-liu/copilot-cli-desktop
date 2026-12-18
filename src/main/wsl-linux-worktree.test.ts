import assert from 'node:assert/strict'
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createGitFixture } from './fixtures/git-fixture.js'
import type { GitRunOptions, GitRunResult } from './git-runner.js'
import { createLinuxWorktree, WSL_WORKTREE_ROOT_REQUIRED, WSL_WORKTREE_TRUST_REQUIRED, type LinuxWorktreeChecks } from './wsl-linux-worktree.js'
import { WSL_WORKTREE_PARTIAL } from './wsl-protocol.js'

const name = 'desktop-fix-login-abcdef'
const root = '/home/u/repo'
const success = (stdout = ''): GitRunResult => ({ exitCode: 0, stdout: Buffer.from(stdout), stderr: '',
  stdoutTruncated: false, timedOut: false, cancelled: false, durationMs: 0 })
const trusted = { isTrusted: async () => true, areIncludesApproved: async () => true }
const untrusted = { isTrusted: async () => false, areIncludesApproved: async () => false }

/** A Linux repository that exists only in these answers, so the checks run the same on every platform. */
function fake(listing = `worktree ${root}\nHEAD abc\nbranch refs/heads/main\n\n`, overrides: LinuxWorktreeChecks = {}, superproject = '') {
  const calls: GitRunOptions[] = []
  const git = { supported: true, runner: { run: async (request: GitRunOptions): Promise<GitRunResult> => {
    calls.push(request)
    return success(request.args[0] === 'rev-parse' ? superproject : request.args.includes('list') ? listing : '')
  } } }
  const checks: LinuxWorktreeChecks = {
    repository: async folder => ({ kind: 'found', root: folder, folder, issue: null }),
    scan: async () => ({ items: [], hash: 'clean' }),
    resolve: async path => path,
    ...overrides,
  }
  return { calls, git, checks }
}

test('a WSL worktree is made next to the main checkout, on a branch of its name, without hooks or submodule recursion', async () => {
  const { calls, git, checks } = fake()
  assert.deepEqual(await createLinuxWorktree(root, { name, timeoutMinutes: 25 }, git, trusted, checks), { path: `${root}.worktrees/${name}` })
  assert.deepEqual(calls[0]!.args, ['rev-parse', '--show-superproject-working-tree'])
  // Git before 2.36 has no -z for this listing, and the Git panel supports older ones.
  assert.deepEqual(calls[1]!.args, ['worktree', 'list', '--porcelain'])
  assert.equal(calls[1]!.cwd, root)
  assert.deepEqual(calls[2]!.args, ['-c', 'submodule.recurse=false', 'worktree', 'add', '-b', name, `${root}.worktrees/${name}`, 'HEAD'])
  assert.equal(calls[2]!.kind, 'write')
  assert.equal(calls[2]!.disableHooks, true)
  assert.equal(calls[2]!.timeoutMs, 25 * 60_000)
  assert.equal(calls.length, 3)
})

test('a workspace that is itself a linked worktree gets its new worktree beside the main checkout', async () => {
  const linked = '/home/u/repo.worktrees/desktop-earlier-123456'
  const { calls, git, checks } = fake(`worktree ${root}\nHEAD abc\nbranch refs/heads/main\n\nworktree ${linked}\nHEAD def\nbranch refs/heads/x\n\n`)
  assert.deepEqual(await createLinuxWorktree(linked, { name, timeoutMinutes: 10 }, git, trusted, checks), { path: `${root}.worktrees/${name}` })
  assert.equal(calls[2]!.cwd, linked, 'HEAD is the linked worktree\'s')
  // A bare repository with linked worktrees keeps them beside it too.
  const bare = fake(`worktree /srv/repo.git\nbare\n\nworktree ${linked}\nHEAD def\nbranch refs/heads/x\n\n`)
  assert.deepEqual(await createLinuxWorktree(linked, { name, timeoutMinutes: 10 }, bare.git, trusted, bare.checks), { path: `/srv/repo.git.worktrees/${name}` })
})

test('nothing is created for a bad name, a missing or old Git, or a workspace that is not the repository root', async () => {
  for (const bad of ['', 'main', 'desktop-x', '../desktop-a-abcdef', 'desktop-a-abcdef/..', 'desktop-A-abcdef', 42, null]) {
    const { calls, git, checks } = fake()
    await assert.rejects(createLinuxWorktree(root, { name: bad, timeoutMinutes: 10 }, git, trusted, checks), /Invalid session worktree name/)
    assert.equal(calls.length, 0)
  }
  const { calls, git, checks } = fake()
  await assert.rejects(createLinuxWorktree(root, { name, timeoutMinutes: 10 }, null, trusted, checks), /Install Git in this WSL distribution/)
  await assert.rejects(createLinuxWorktree(root, { name, timeoutMinutes: 10 }, { ...git, supported: false }, trusted, checks), /Update Git in this WSL distribution/)
  const elsewhere: LinuxWorktreeChecks['repository'][] = [
    async () => ({ kind: 'none' }),
    async () => ({ kind: 'too-broad', root: '/home/u' }),
    // The workspace is a folder inside the repository: its approvals and Git panel do not reach the repository.
    async folder => ({ kind: 'found', root: '/home/u', folder, issue: null }),
    async folder => ({ kind: 'found', root: folder, folder, issue: 'The repository is damaged' }),
    // The workspace folder is reached through a link.
    async () => ({ kind: 'found', root: '/data/repo', folder: '/data/repo', issue: null }),
  ]
  for (const repository of elsewhere) {
    await assert.rejects(createLinuxWorktree(root, { name, timeoutMinutes: 10 }, git, trusted, { ...checks, repository: repository! }),
      new RegExp(WSL_WORKTREE_ROOT_REQUIRED.replace(/[.]/g, '\\.')))
  }
  assert.equal(calls.length, 0)
})

test('repository settings that need review block the worktree until they are trusted', async () => {
  const review = { scan: async () => ({ items: [{ key: 'filter.x.smudge' }], hash: 'needs-review' }) }
  const blocked = fake(undefined, review)
  await assert.rejects(createLinuxWorktree(root, { name, timeoutMinutes: 10 }, blocked.git, untrusted, blocked.checks),
    new RegExp(WSL_WORKTREE_TRUST_REQUIRED.replace(/[.]/g, '\\.')))
  assert.equal(blocked.calls.length, 0, 'Git does not run in a repository whose settings were not reviewed')
  const asked: string[] = []
  const reviewed = fake(undefined, review)
  await createLinuxWorktree(root, { name, timeoutMinutes: 10 }, reviewed.git,
    { ...trusted, isTrusted: async (folder, hash) => { asked.push(`${folder} ${hash}`); return true } }, reviewed.checks)
  assert.deepEqual(asked, [`${root} needs-review`], 'the approval is asked for the workspace root, which the host allows')
  assert.equal(reviewed.calls.length, 3)
})

test('a submodule, an unreadable listing and a failed checkout stop with a reason', async () => {
  // Git names the superproject, whatever it reports as the submodule's main checkout.
  const submodule = fake(undefined, {}, '/home/u/super\n')
  await assert.rejects(createLinuxWorktree(root, { name, timeoutMinutes: 10 }, submodule.git, trusted, submodule.checks), /unavailable for submodules/)
  assert.equal(submodule.calls.length, 1)
  const inside = fake('worktree /home/u/super/.git/modules/lib\nHEAD abc\nbranch refs/heads/main\n\n')
  await assert.rejects(createLinuxWorktree(root, { name, timeoutMinutes: 10 }, inside.git, trusted, inside.checks), /unavailable for submodules/)
  assert.equal(inside.calls.length, 2)
  // Nothing to build on: no listing, a path Git cut at a line break, or one that is not a Linux folder.
  for (const listing of ['', 'worktree /home/u/re\npo\nHEAD abc\n\n', 'worktree repo\nHEAD abc\n\n', 'worktree C:/repo\nHEAD abc\n\n', `HEAD abc\nworktree ${root}\n\n`]) {
    const unreadable = fake(listing)
    await assert.rejects(createLinuxWorktree(root, { name, timeoutMinutes: 10 }, unreadable.git, trusted, unreadable.checks), /Could not locate the main Git checkout/)
    assert.equal(unreadable.calls.length, 2, 'nothing is created')
  }
  // Git stopped by a kill leaves a folder, a branch and a locked entry behind. The message says so, and what to look at,
  // like the one for a lost answer: a bare "timed out" would only invite another try and another half checkout.
  assert.match(WSL_WORKTREE_PARTIAL, /^It may be partly created\. In a WSL terminal, check "git worktree list" and .*remove what remains before trying again\.$/)
  const failures = [
    [{ ...success(), exitCode: null, timedOut: true },
      `Git timed out while creating the worktree ${name}. ${WSL_WORKTREE_PARTIAL} A large repository may need a longer worktree timeout in Settings.`],
    [{ ...success(), exitCode: null, cancelled: true }, `Git was stopped while creating the worktree ${name}. ${WSL_WORKTREE_PARTIAL}`],
    // Git that fails by itself cleans up after itself, and its own words say why.
    [{ ...success(), exitCode: 128, stderr: 'fatal: a branch named x already exists' }, 'Could not create session worktree: fatal: a branch named x already exists'],
  ] as const
  for (const [result, message] of failures) {
    const failing = fake()
    const answer = failing.git.runner.run
    failing.git.runner.run = async request => request.args.includes('add') ? result : answer(request)
    await assert.rejects(createLinuxWorktree(root, { name, timeoutMinutes: 10 }, failing.git, trusted, failing.checks), { message })
  }
  // After Git succeeds the worktree exists, so a failure says where: the folder cannot be read, or cannot be a workspace.
  const unread = fake(undefined, { resolve: async () => { throw new Error('EACCES: permission denied') } })
  await assert.rejects(createLinuxWorktree(root, { name, timeoutMinutes: 10 }, unread.git, trusted, unread.checks),
    { message: `The worktree ${name} was created at ${root}.worktrees/${name}, but its folder could not be read: EACCES: permission denied` })
  const odd = fake(undefined, { resolve: async () => 'relative/path' })
  await assert.rejects(createLinuxWorktree(root, { name, timeoutMinutes: 10 }, odd.git, trusted, odd.checks),
    { message: `The worktree ${name} was created at ${root}.worktrees/${name}, but that folder cannot be a WSL workspace.` })
})

// Linux paths and links: the Windows runners check the rules above with the answers of a pretend repository.
test('with real Git: the worktree and branch exist, no hook runs, and review and root rules hold', { skip: process.platform === 'win32' }, async t => {
  const fixture = await createGitFixture()
  if (!fixture) return t.skip('Git unavailable')
  try {
    const git = { supported: true, runner: fixture.runner }
    const repo = realpathSync.native(fixture.repo('project'))
    const marker = join(realpathSync.native(fixture.root), 'hook-ran')
    writeFileSync(join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\necho ran > "${marker}"\n`, { mode: 0o755 })
    const made = await createLinuxWorktree(repo, { name, timeoutMinutes: 10 }, git, trusted)
    assert.equal(made.path, join(`${repo}.worktrees`, name))
    assert.equal(fixture.plain(made.path, 'branch', '--show-current').trim(), name)
    assert.equal(fixture.plain(made.path, 'rev-parse', 'HEAD').trim(), fixture.plain(repo, 'rev-parse', 'HEAD').trim())
    assert.equal(existsSync(marker), false, 'the repository hook ran')
    // The same name again is Git's error, and nothing is overwritten.
    await assert.rejects(createLinuxWorktree(repo, { name, timeoutMinutes: 10 }, git, trusted), /Could not create session worktree/)

    // A folder inside the repository is not a workspace this can start from.
    mkdirSync(join(repo, 'packages', 'app'), { recursive: true })
    await assert.rejects(createLinuxWorktree(join(repo, 'packages', 'app'), { name: 'desktop-sub-abcdef', timeoutMinutes: 10 }, git, trusted),
      /Open the repository root/)

    // A filter runs a program on checkout: it has to be reviewed first.
    fixture.plain(repo, 'config', 'filter.demo.smudge', 'cat')
    await assert.rejects(createLinuxWorktree(repo, { name: 'desktop-filter-abcdef', timeoutMinutes: 10 }, git, untrusted), /Git settings in the Git panel/)
    assert.equal(existsSync(join(`${repo}.worktrees`, 'desktop-filter-abcdef')), false)

    // Where worktrees are kept may be a link to another disk: the answer is the physical folder.
    const second = realpathSync.native(fixture.repo('linked'))
    const store = join(realpathSync.native(fixture.root), 'store')
    mkdirSync(store)
    symlinkSync(store, `${second}.worktrees`, 'dir')
    assert.deepEqual(await createLinuxWorktree(second, { name, timeoutMinutes: 10 }, git, trusted), { path: join(store, name) })
    assert.equal(fixture.plain(join(store, name), 'branch', '--show-current').trim(), name)

    // A submodule's main checkout is inside its superproject's .git folder.
    const library = fixture.repo('library')
    const parent = realpathSync.native(fixture.repo('super'))
    fixture.plain(parent, 'submodule', 'add', '-q', library, 'lib')
    await assert.rejects(createLinuxWorktree(join(parent, 'lib'), { name: 'desktop-lib-abcdef', timeoutMinutes: 10 }, git, trusted), /unavailable for submodules/)
  } finally { fixture.cleanup() }
})
