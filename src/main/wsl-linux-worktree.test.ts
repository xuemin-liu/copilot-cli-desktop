import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createGitFixture } from './fixtures/git-fixture.js'
import type { GitRunOptions, GitRunResult } from './git-runner.js'
import { createLinuxWorktree, linuxWorktrees, WSL_WORKTREE_LAYOUT_UNSUPPORTED, WSL_WORKTREE_ROOT_REQUIRED, WSL_WORKTREE_TRUST_REQUIRED, type LinuxWorktreeChecks } from './wsl-linux-worktree.js'
import { WSL_WORKTREE_PARTIAL } from './wsl-protocol.js'
import { inspectLinuxAttempt, linuxFanOutBase } from './wsl-linux-worktree.js'
import { runWslFanOut } from './wsl-fan-out.js'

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
    confirmable: async () => true,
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

test('nothing is created for a repository layout whose worktrees could not be confirmed afterwards', async () => {
  const { calls, git, checks } = fake(undefined, { confirmable: async () => false })
  await assert.rejects(createLinuxWorktree(root, { name, timeoutMinutes: 10 }, git, trusted, checks), { message: WSL_WORKTREE_LAYOUT_UNSUPPORTED })
  assert.equal(calls.some(call => call.args.includes('add')), false, 'no branch and no checkout were made')
  assert.equal(calls.some(call => call.args.includes('list')), false)
})

test('with real Git: a separate Git directory and a checkout of a bare repository get no worktree, and one made by hand is not offered', { skip: process.platform === 'win32' }, async t => {
  const fixture = await createGitFixture()
  if (!fixture) return t.skip('Git unavailable')
  try {
    const git = { supported: true, runner: fixture.runner }
    const base = realpathSync.native(fixture.root)
    const unchanged = (folder: string, listing: string) => {
      assert.equal(existsSync(`${folder}.worktrees`), false, 'no folder was made')
      assert.equal(fixture.plain(folder, 'branch', '--list', name).trim(), '', 'no branch was made')
      assert.equal(fixture.plain(folder, 'worktree', 'list', '--porcelain'), listing, 'no worktree was registered')
    }

    // Git data kept outside the checkout: `.git` is a file that names it.
    const separate = join(base, 'separate')
    mkdirSync(separate)
    fixture.plain(separate, 'init', '-q', '--separate-git-dir', join(base, 'separate-data'))
    writeFileSync(join(separate, 'a.txt'), 'one\n')
    fixture.plain(separate, 'add', '.')
    fixture.plain(separate, 'commit', '-q', '-m', 'init')
    let before = fixture.plain(separate, 'worktree', 'list', '--porcelain')
    await assert.rejects(createLinuxWorktree(separate, { name, timeoutMinutes: 10 }, git, trusted), { message: WSL_WORKTREE_LAYOUT_UNSUPPORTED })
    unchanged(separate, before)

    // A bare repository, and the workspace is one of its checkouts.
    const bare = join(base, 'central.git')
    fixture.plain(base, 'clone', '-q', '--bare', separate, bare)
    const checkout = join(base, 'checkout')
    fixture.plain(bare, 'worktree', 'add', '-q', checkout, '-b', 'work')
    before = fixture.plain(checkout, 'worktree', 'list', '--porcelain')
    await assert.rejects(createLinuxWorktree(checkout, { name, timeoutMinutes: 10 }, git, trusted), { message: WSL_WORKTREE_LAYOUT_UNSUPPORTED })
    assert.equal(existsSync(`${bare}.worktrees`), false)
    unchanged(checkout, before)

    // The same reading decides what a session may start in: a worktree made by hand for either layout is not offered,
    // and not confirmed when named. So nothing is created that could not be used.
    for (const [workspace, from, label] of [[separate, separate, 'a'], [checkout, bare, 'b']] as const) {
      const made = join(base, 'by-hand-' + label)
      fixture.plain(from, 'worktree', 'add', '-q', made, '-b', 'by-hand-' + label)
      assert.deepEqual(await linuxWorktrees(workspace, undefined), [])
      assert.deepEqual(await linuxWorktrees(workspace, made), [])
    }
  } finally { fixture.cleanup() }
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

test('WSL fan-out with Linux Git pins a local-only HEAD, isolates edits and protects both types of collision', { skip: process.platform === 'win32' }, async t => {
  const fixture = await createGitFixture()
  if (!fixture) return t.skip('Git unavailable')
  try {
    const git = { supported: true, runner: fixture.runner }
    const repo = realpathSync.native(fixture.repo('project'))
    const base = await linuxFanOutBase(repo, git, trusted)
    assert.equal(fixture.plain(repo, 'remote').trim(), '')
    const edits: string[] = []
    const result = await runWslFanOut(base, 'Compare', 2, {
      check() {},
      inspect: branch => inspectLinuxAttempt(repo, branch, git, trusted),
      async launch(index, name, start, made) {
        const { path } = await createLinuxWorktree(repo, { name, start, timeoutMinutes: 1 }, git, trusted)
        made(path)
        assert.equal(fixture.plain(path, 'rev-parse', 'HEAD').trim(), base.head)
        assert.equal(fixture.plain(path, 'branch', '--show-current').trim(), name)
        const edit = join(path, 'edit')
        assert.ok(!existsSync(edit))
        writeFileSync(edit, String(index))
        edits.push(edit)
        if (index === 1) fixture.plain(repo, 'commit', '--allow-empty', '-m', 'moved')
        return 'tab-' + index
      },
    })
    assert.equal(result.stopped, null)
    assert.notEqual(fixture.plain(repo, 'rev-parse', 'HEAD').trim(), base.head)
    assert.deepEqual(edits.map(path => readFileSync(path, 'utf8')), ['1', '2'])
    assert.ok(!existsSync(join(repo, 'edit')))
    for (const collision of ['branch', 'folder']) {
      let existing = ''
      let path = ''
      const refused = await runWslFanOut(base, 'Collision', 2, {
        check() {},
        async inspect(branch) {
          existing = branch
          path = join(repo + '.worktrees', branch)
          if (collision === 'branch') fixture.plain(repo, 'branch', branch)
          else { mkdirSync(path); writeFileSync(join(path, 'keep'), 'important') }
          return inspectLinuxAttempt(repo, branch, git, trusted)
        },
        async launch() { throw new Error('unexpected launch') },
      })
      assert.equal(refused.stopped, 'Already exists: ' + collision + '. Left untouched.')
      assert.equal(refused.wsl?.attempts[0]?.status, 'not-created')
      assert.equal(existsSync(path), collision === 'folder')
      assert.equal(fixture.plain(repo, 'branch', '--list', existing).trim(), collision === 'branch' ? existing : '')
      if (collision === 'folder') assert.equal(readFileSync(join(path, 'keep'), 'utf8'), 'important')
    }
    const sub = join(repo, 'sub')
    mkdirSync(sub)
    await assert.rejects(linuxFanOutBase(sub, git, trusted), /repository root/)
    const unborn = join(realpathSync.native(fixture.root), 'unborn')
    mkdirSync(unborn)
    fixture.plain(unborn, 'init')
    await assert.rejects(linuxFanOutBase(unborn, git, trusted), /at least one commit/)
  } finally { fixture.cleanup() }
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

test('existing worktrees are listed as folders Desktop can open, never the workspace itself or the file system root', async () => {
  const found = (path: string, branch: string | null = 'feature') => ({ root: path, name: path.split('/').at(-1)!, branch })
  const asked: string[] = []
  const lookups = {
    list: async (folder: string) => {
      asked.push(folder)
      return [found('/home/u/repo.worktrees/a'), found(root), found('/'), found('relative/b'), found('/home/u/repo.worktrees/c\nd'),
        found('C:\\wt\\e'), found('/home/u/repo.worktrees/detached', null)]
    },
    resolve: async () => { throw new Error('a listing resolves nothing') },
  }
  assert.deepEqual(await linuxWorktrees(root, undefined, lookups), [
    { path: '/home/u/repo.worktrees/a', name: 'a', branch: 'feature' },
    { path: '/home/u/repo.worktrees/detached', name: 'detached', branch: null },
  ])
  assert.deepEqual(asked, [root])
  assert.deepEqual(await linuxWorktrees(root, undefined, { list: async () => [] }), [])
})

test('a chosen worktree is checked by itself, and only a Linux folder is looked at', async () => {
  const asked: [string, string][] = []
  const lookups = {
    list: async () => { throw new Error('a choice lists nothing') },
    resolve: async (folder: string, path: string) => {
      asked.push([folder, path])
      // Links are followed: the answer is where the folder really is.
      return path === '/home/u/link' ? { root: '/home/u/repo.worktrees/real', name: 'real', branch: null }
        : path === '/home/u/gone' ? null : { root: path, name: 'registered', branch: 'topic' }
    },
  }
  assert.deepEqual(await linuxWorktrees(root, '/home/u/repo.worktrees/a', lookups), [{ path: '/home/u/repo.worktrees/a', name: 'registered', branch: 'topic' }])
  assert.deepEqual(await linuxWorktrees(root, '/home/u/link', lookups), [{ path: '/home/u/repo.worktrees/real', name: 'real', branch: null }])
  assert.deepEqual(await linuxWorktrees(root, '/home/u/gone', lookups), [])
  // The workspace itself is never a worktree to open beside it.
  assert.deepEqual(await linuxWorktrees(root, root, lookups), [])
  assert.equal(asked.length, 4)
  for (const bad of ['', 'relative', 'C:\\wt', '/home/u/../x', '/home/u/a\nb', 42, null, {}]) {
    assert.deepEqual(await linuxWorktrees(root, bad, lookups), [], JSON.stringify(bad))
  }
  assert.equal(asked.length, 4, 'nothing but a Linux folder reaches the file system')
})

// Linux paths and links again: the rules above use pretend answers on the Windows runners.
test('with real Git: existing worktrees are found without running Git, from the root, a subfolder or another worktree', { skip: process.platform === 'win32' }, async t => {
  const fixture = await createGitFixture()
  if (!fixture) return t.skip('Git unavailable')
  try {
    const repo = realpathSync.native(fixture.repo('project'))
    const base = realpathSync.native(fixture.root)
    const feature = join(base, 'wt', 'feature')
    const detached = join(base, 'wt', 'detached')
    fixture.plain(repo, 'worktree', 'add', '-q', '-b', 'feature/login', feature)
    fixture.plain(repo, 'worktree', 'add', '-q', '--detach', detached)
    const both = [{ path: detached, name: 'detached', branch: null }, { path: feature, name: 'feature', branch: 'feature/login' }]
    assert.deepEqual(await linuxWorktrees(repo, undefined), both)
    // A folder inside the repository lists them too: nothing is checked out, so it need not be the root.
    mkdirSync(join(repo, 'packages', 'app'), { recursive: true })
    assert.deepEqual(await linuxWorktrees(join(repo, 'packages', 'app'), undefined), both)
    // From a worktree: the others, not itself, and not the main checkout.
    assert.deepEqual(await linuxWorktrees(feature, undefined), [both[0]])

    assert.deepEqual(await linuxWorktrees(repo, feature), [both[1]])
    assert.deepEqual(await linuxWorktrees(repo, repo), [])
    assert.deepEqual(await linuxWorktrees(repo, join(base, 'wt')), [])
    // Another repository's worktree is not this project's.
    const other = realpathSync.native(fixture.repo('other'))
    const foreign = join(base, 'wt', 'foreign')
    fixture.plain(other, 'worktree', 'add', '-q', '-b', 'x', foreign)
    assert.deepEqual(await linuxWorktrees(repo, foreign), [])
    assert.deepEqual((await linuxWorktrees(repo, undefined)).map(worktree => worktree.path), [detached, feature])

    // A listed folder that became a link to another worktree answers with that other folder, which Desktop then refuses.
    const moved = join(base, 'wt', 'feature-moved')
    renameSync(feature, moved)
    symlinkSync(detached, feature, 'dir')
    assert.deepEqual(await linuxWorktrees(repo, feature), [both[0]])
    rmSync(feature)
    // A registration whose folder is gone is neither listed nor accepted.
    assert.deepEqual(await linuxWorktrees(repo, feature), [])
    assert.deepEqual(await linuxWorktrees(repo, undefined), [both[0]])
  } finally { fixture.cleanup() }
})
