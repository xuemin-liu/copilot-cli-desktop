import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import {
  inspectDesktopWorktree,
  isDesktopWorktreeFolder,
  isWorktreeCleanupMode,
  removalDeletesBranch,
  removalIsSafe,
  removeDesktopWorktree,
  sameCleanupPreview,
  worktreeCleanupDecision,
  worktreeCleanupPrompt,
  WorktreeKeptError,
  type DesktopWorktreeState,
} from './session-worktree-cleanup.js'
import type { RunGit } from './session-worktree-operation.js'
import { createGitFixture, supportsNulWorktreeList, type GitFixture } from './fixtures/git-fixture.js'
import { TRASH_NAME } from './host-path.js'

const name = 'desktop-fix-the-bug-abc123'
/** A main checkout and the folder beside it where the desktop makes worktrees, in this platform's spelling. */
const PROJECT = resolve('/project')
const WORKTREES = `${PROJECT}.worktrees`

const state = (patch: Partial<DesktopWorktreeState> = {}): DesktopWorktreeState => ({
  path: join(WORKTREES, name), name, mainPath: PROJECT, branch: name, head: 'a'.repeat(40),
  registration: { gitDir: join(PROJECT, '.git', 'worktrees', name), commonDir: join(PROJECT, '.git'),
    checkoutId: '1', adminId: '2', commonId: '3' },
  operation: 'idle', locked: false, changes: 0, uniqueCommits: 0, ...patch,
})

const result = (stdout = '') => ({ stdout: Buffer.from(stdout), stderr: '', exitCode: 0, timedOut: false,
  cancelled: false, stdoutTruncated: false, durationMs: 0 })

/** Only the pointer files and directories are real. No command can mutate these fixtures. */
async function syntheticCheckout(t: test.TestContext, dirty = false) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'session-cleanup-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const repo = join(root, 'project with spaces')
  const path = join(repo + '.worktrees', name)
  const common = join(repo, '.git')
  const admin = join(common, 'worktrees', name + '1')
  mkdirSync(path, { recursive: true })
  mkdirSync(admin, { recursive: true })
  writeFileSync(join(path, '.git'), 'gitdir: ' + relative(path, admin) + '\n')
  writeFileSync(join(admin, 'gitdir'), relative(admin, join(path, '.git')) + '\n')
  writeFileSync(join(admin, 'commondir'), '../..\n')
  writeFileSync(join(admin, 'HEAD'), 'ref: refs/heads/' + name + '\n')
  const record = (folder: string, branch: string) => `worktree ${folder}\0HEAD ${state().head}\0branch refs/heads/${branch}\0\0`
  const listing = record(repo, 'main') + record(path, name)
  const mutations: string[] = []
  const run: RunGit = async request => {
    if (request.kind === 'read') {
      if (request.args[1] === 'list') return result(listing)
      if (request.args[0] === 'status') return result(dirty ? '?? notes.txt\0' : '')
      if (request.args[0] === 'rev-list') return result('0\n')
    }
    mutations.push(request.args.join(' '))
    throw new Error('Unexpected Git command')
  }
  const trash = async () => { mutations.push('trash') }
  const current = await inspectDesktopWorktree(path, run)
  assert.ok(current)
  assert.equal(current.operation, 'idle')
  assert.equal(current.changes, dirty ? 1 : 0)
  return { path, admin, common, current, mutations, run, trash, listing, record }
}

test('clean porcelain cannot override a paused operation, even after confirmation', async t => {
  const { path, admin, common, current, run, trash, mutations } = await syntheticCheckout(t)
  // Idle target, unrelated operation and index lock in the main checkout.
  for (const file of ['MERGE_HEAD', 'index.lock']) writeFileSync(join(common, file), '')
  for (const file of ['REBASE_HEAD', 'AUTO_MERGE', 'ORIG_HEAD', 'FETCH_HEAD', 'COMMIT_EDITMSG']) writeFileSync(join(admin, file), '')
  const idle = await inspectDesktopWorktree(path, run)
  assert.ok(idle)
  assert.equal(worktreeCleanupDecision('safe', idle), 'remove')
  assert.equal(worktreeCleanupDecision('ask', idle), 'ask')
  for (const marker of ['rebase-merge', 'rebase-apply', 'sequencer', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
    'BISECT_START', 'BISECT_LOG', 'index.lock', 'HEAD.lock', 'locked']) {
    const file = join(admin, marker)
    if (['rebase-merge', 'rebase-apply', 'sequencer'].includes(marker)) mkdirSync(file)
    else writeFileSync(file, '')
    const paused = await inspectDesktopWorktree(path, run)
    assert.ok(paused)
    assert.equal(paused.changes, 0)
    assert.notEqual(paused.operation, 'idle', marker)
    assert.equal(worktreeCleanupDecision('safe', paused), 'keep', marker)
    assert.equal(worktreeCleanupDecision('ask', paused), 'keep', marker)
    assert.equal(removalIsSafe(paused), false)
    assert.equal(removalDeletesBranch(paused), false)
    assert.equal(sameCleanupPreview(current, paused), false)
    // A stale idle preview and a caller passing the paused state itself must both be refused.
    for (const snapshot of [current, paused]) await assert.rejects(removeDesktopWorktree(snapshot, run, { trash }), WorktreeKeptError)
    rmSync(file, { recursive: true })
  }
  assert.deepEqual(mutations, [])
})

test('dirty confirmation cannot authorize trash after a late lock, operation or unreadable registration', async t => {
  const { path, admin, common, current, run, trash, mutations } = await syntheticCheckout(t, true)
  assert.equal(worktreeCleanupDecision('safe', current), 'ask')
  mkdirSync(join(common, 'refs', 'heads'), { recursive: true })
  for (const lock of [join(admin, 'MERGE_HEAD'), admin + '.lock', join(common, 'packed-refs.lock'), join(common, 'config.lock'),
    join(common, 'refs', 'heads', name + '.lock')]) {
    writeFileSync(lock, '')
    await assert.rejects(removeDesktopWorktree(current, run, { trash }), WorktreeKeptError)
    rmSync(lock)
  }
  // A malformed backpointer leaves the checkout on disk but breaks the link Git must use.
  writeFileSync(join(admin, 'gitdir'), path + '\n')
  await assert.rejects(removeDesktopWorktree(current, run, { trash }), /could not verify.*git status/)
  assert.equal(await inspectDesktopWorktree(path, run), null)
  assert.deepEqual(mutations, [])
})

test('unknown state and failed or incomplete operation probes fail closed at preview and removal', async t => {
  const { path, admin, current, run, trash, mutations } = await syntheticCheckout(t)
  mkdirSync(join(admin, 'reftable'))
  for (const probe of [async () => { throw new Error('probe failed') }, async () => ({ ...result(), exitCode: 1 }),
    async () => ({ ...result(), stdoutTruncated: true }), async () => ({ ...result(), timedOut: true }),
    async () => ({ ...result(), cancelled: true }), async () => result('invalid output\n')]) {
    const broken: RunGit = request => request.args.includes('--include-root-refs') ? probe() : run(request)
    const unknown = await inspectDesktopWorktree(path, broken)
    assert.ok(unknown)
    assert.equal(unknown.operation, 'unknown')
    assert.equal(worktreeCleanupDecision('safe', unknown), 'keep')
    assert.equal(worktreeCleanupDecision('ask', unknown), 'keep')
    await assert.rejects(removeDesktopWorktree(current, broken, { trash }), WorktreeKeptError)
    await assert.rejects(removeDesktopWorktree(unknown, broken, { trash }), WorktreeKeptError)
  }
  assert.deepEqual(mutations, [])
})

test('a changed checkout identity or newly unique commits invalidate an approved preview', () => {
  const preview = state()
  assert.equal(sameCleanupPreview(preview, state()), true)
  for (const changed of [state({ uniqueCommits: 1 }), state({ registration: { ...preview.registration, adminId: 'changed' } }),
    state({ mainPath: PROJECT + '-other' }), state({ branch: 'other' }), state({ head: '0'.repeat(40) }), state({ changes: 1 })]) {
    assert.equal(sameCleanupPreview(preview, changed), false)
  }
})

test('an incomplete listing, status warning or replaced HEAD cannot authorize cleanup', async t => {
  const { path, admin, current, listing, run, trash, mutations } = await syntheticCheckout(t)
  for (const output of [listing.slice(0, -1), listing + 'malformed\0\0']) {
    assert.equal(await inspectDesktopWorktree(path, async () => result(output)), null)
  }
  const uncertain = await inspectDesktopWorktree(path, async request => request.args[0] === 'status'
    ? { ...result(), stderr: 'unable to read a directory' } : run(request))
  assert.ok(uncertain)
  assert.equal(uncertain.operation, 'unknown')
  await assert.rejects(removeDesktopWorktree(uncertain, run, { trash }), WorktreeKeptError)
  writeFileSync(join(admin, 'HEAD'), 'ref: refs/heads/other\n')
  await assert.rejects(removeDesktopWorktree(current, run, { trash }), WorktreeKeptError)
  assert.deepEqual(mutations, [])
})

test('only the desktop\'s own worktree folders qualify', () => {
  assert.equal(isDesktopWorktreeFolder(join(WORKTREES, name)), true)
  assert.equal(isDesktopWorktreeFolder(join(WORKTREES, name) + sep), true)
  assert.equal(isDesktopWorktreeFolder(join(PROJECT, name)), false, 'not beside the main checkout')
  assert.equal(isDesktopWorktreeFolder(join(WORKTREES, 'feature')), false)
  assert.equal(isDesktopWorktreeFolder(join(WORKTREES, 'desktop-fix-zzzzzz')), false)
  assert.equal(isWorktreeCleanupMode('safe'), true)
  assert.equal(isWorktreeCleanupMode('always'), false)
})

test('safe mode removes only what loses nothing, asks otherwise; keep and locked never remove', () => {
  assert.equal(worktreeCleanupDecision('safe', state()), 'remove')
  assert.equal(worktreeCleanupDecision('safe', state({ uniqueCommits: 3 })), 'remove', 'the branch keeps the commits')
  assert.equal(worktreeCleanupDecision('safe', state({ changes: 1 })), 'ask')
  assert.equal(worktreeCleanupDecision('safe', state({ branch: null, uniqueCommits: 1 })), 'ask')
  assert.equal(worktreeCleanupDecision('safe', state({ branch: null })), 'remove')
  assert.equal(worktreeCleanupDecision('ask', state()), 'ask')
  assert.equal(worktreeCleanupDecision('keep', state()), 'keep')
  assert.equal(worktreeCleanupDecision('safe', state({ locked: true })), 'keep')
  assert.equal(worktreeCleanupDecision('ask', state({ locked: true })), 'keep')
})

test('only the desktop branch without commits of its own is deleted', () => {
  assert.equal(removalDeletesBranch(state()), true)
  assert.equal(removalDeletesBranch(state({ uniqueCommits: 1 })), false)
  assert.equal(removalDeletesBranch(state({ branch: 'feature' })), false)
  assert.equal(removalDeletesBranch(state({ branch: null })), false)
  assert.equal(removalIsSafe(state({ branch: 'feature', uniqueCommits: 2 })), true)
})

test('the prompt says what is deleted and what is kept', () => {
  assert.match(worktreeCleanupPrompt(state()).detail, /branch "desktop-fix-the-bug-abc123" has no commits .* deleted too/)
  assert.match(worktreeCleanupPrompt(state({ uniqueCommits: 2 })).detail, /is kept, with 2 commits no other branch has/)
  assert.match(worktreeCleanupPrompt(state({ changes: 1 })).detail, new RegExp(`1 uncommitted change\\. .*${TRASH_NAME}`))
  assert.match(worktreeCleanupPrompt(state({ branch: null, uniqueCommits: 1 })).detail, /detached HEAD has 1 commit that no branch has/)
  assert.equal(worktreeCleanupPrompt(state()).title, `Remove worktree "${name}"?`)
})

async function withWorktree(t: test.TestContext, run: (fixture: GitFixture, repo: string, worktree: string) => Promise<void>): Promise<void> {
  const fixture = await createGitFixture()
  if (!fixture) { t.skip('Git unavailable'); return }
  try {
    const repo = fixture.repo('project with spaces', directory => {
      writeFileSync(join(directory, '.gitignore'), 'build/\n')
      fixture.plain(directory, 'add', '.gitignore')
      fixture.plain(directory, 'commit', '-q', '-m', 'ignore build')
    })
    const worktree = join(`${repo}.worktrees`, name)
    fixture.plain(repo, 'worktree', 'add', '-q', '-b', name, worktree, 'HEAD')
    await run(fixture, repo, worktree)
  } finally { fixture.cleanup() }
}

const branches = (fixture: GitFixture, repo: string): string[] =>
  fixture.plain(repo, 'branch', '--format=%(refname:short)').split('\n').filter(Boolean)
const trashByDeleting = async (path: string): Promise<void> => { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) }

for (const layout of ['separate', 'reftable'] as const) {
  test(`a linked checkout with ${layout} Git storage distinguishes operation refs from branch names`, async t => {
    const fixture = await createGitFixture()
    if (!fixture) return t.skip('Git unavailable')
    t.after(() => fixture.cleanup())
    const { major, minor } = fixture.git.version
    if (layout === 'reftable' && major === 2 && minor < 46) return t.skip('This Git lacks reftable or root-ref listing')
    const repo = join(fixture.root, 'repository')
    mkdirSync(repo)
    fixture.plain(repo, 'init', '-q', layout === 'reftable' ? '--ref-format=reftable' : '--separate-git-dir=' + repo + '.admin')
    fixture.plain(repo, 'commit', '-q', '--allow-empty', '-m', 'initial')
    const worktree = join(repo + '.worktrees', name)
    fixture.plain(repo, 'worktree', 'add', '-q', '-b', name, worktree)
    fixture.plain(repo, 'branch', 'CHERRY_PICK_HEAD')
    const run: RunGit = request => fixture.runner.run(request)
    const idle = await inspectDesktopWorktree(worktree, run)
    assert.ok(idle)
    assert.equal(worktreeCleanupDecision('safe', idle), 'remove')
    for (const [ref, operation] of [['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']] as const) {
      fixture.plain(worktree, 'update-ref', ref, 'HEAD')
      const paused = await inspectDesktopWorktree(worktree, run)
      assert.ok(paused)
      assert.equal(paused.changes, 0)
      assert.equal(paused.operation, operation)
      assert.equal(worktreeCleanupDecision('ask', paused), 'keep')
      fixture.plain(worktree, 'update-ref', '-d', ref)
    }
  })
}

test('a paused operation appearing during trash preserves the registration and reports the missing path', async t => {
  const { current, path, admin, run, mutations } = await syntheticCheckout(t, true)
  await assert.rejects(removeDesktopWorktree(current, run, { trash: async () => {
    renameSync(path, path + '-trash')
    mkdirSync(join(admin, 'rebase-apply'))
  } }), /Git still lists the worktree.*path is missing.*Branch cleanup was skipped.*rebase or patch application/)
  assert.deepEqual(mutations, [])
})

test('branch and config cleanup stop if Git state changes between actions', async t => {
  for (const change of ['lock', 'replacement', 'checked out', 'unshared', 'recreated', 'config lock', 'config failed', 'none']) {
    const { path, admin, common, current, record, trash, mutations } = await syntheticCheckout(t)
    const writes: string[] = []
    const run: RunGit = async ({ args, kind }) => {
      if (kind === 'write') writes.push(args[0]!)
      if (args[1] === 'remove') {
        renameSync(path, path + '-removed')
        renameSync(admin, admin + '-removed')
        if (change === 'lock') writeFileSync(join(common, 'packed-refs.lock'), '')
        if (change === 'replacement') mkdirSync(admin)
        return result()
      }
      if (args[1] === 'list') return result(record(current.mainPath, change === 'checked out' ? name : 'main'))
      if (args[0] === 'for-each-ref') {
        const tip = (branch: string) => `refs/heads/${branch}\0${current.head}\0\n`
        return result(tip(name) + (change === 'unshared' ? '' : tip('main')))
      }
      if (args[0] === 'update-ref') {
        assert.deepEqual(args, ['update-ref', '--no-deref', '-d', 'refs/heads/' + name, current.head])
        if (change === 'config lock') writeFileSync(join(common, 'config.lock'), '')
        return result()
      }
      if (args[0] === 'show-ref') return { ...result(), exitCode: change === 'recreated' ? 0 : 1 }
      if (args.includes('--get-regexp')) return result(`branch.${name}.remote\n`)
      if (args.includes('--remove-section')) return { ...result(), exitCode: change === 'config failed' ? 1 : 0 }
      return assert.fail('Unexpected Git command ' + args.join(' '))
    }
    const removed = await removeDesktopWorktree(current, run, { trash })
    const deleted = ['recreated', 'config lock', 'config failed', 'none'].includes(change)
    assert.equal(removed.branchDeleted, deleted, change)
    assert.equal(!!removed.warning, change !== 'none', change)
    assert.deepEqual(writes, !deleted ? ['worktree'] : ['config failed', 'none'].includes(change)
      ? ['worktree', 'update-ref', 'config'] : ['worktree', 'update-ref'], change)
    assert.deepEqual(mutations, [])
  }
})

test('a fresh worktree is removed with its branch, whatever the main checkout has', async t => {
  await withWorktree(t, async (fixture, repo, worktree) => {
    writeFileSync(join(repo, 'unrelated.txt'), 'main checkout changes do not count\n')
    const run = (request: Parameters<GitFixture['runner']['run']>[0]) => fixture.runner.run(request)
    const inspected = await inspectDesktopWorktree(worktree, run)
    assert.ok(inspected)
    assert.equal(inspected.changes, 0)
    assert.equal(inspected.uniqueCommits, 0)
    assert.equal(inspected.branch, name)
    assert.equal(inspected.name, name)
    assert.equal(worktreeCleanupDecision('safe', inspected), 'remove')
    const removed = await removeDesktopWorktree(inspected, run, { trash: async () => { throw new Error('A clean worktree is not trashed') } })
    assert.equal(removed.branchDeleted, true)
    assert.equal(existsSync(worktree), false)
    assert.deepEqual(branches(fixture, repo), ['main'])
  })
})

test('a sibling worktree with a multiline lock reason does not block idle cleanup', async t => {
  await withWorktree(t, async (fixture, repo, worktree) => {
    if (!supportsNulWorktreeList(fixture.plain, repo)) return t.skip('Git lacks NUL-delimited worktree listings')
    const sibling = join(fixture.root, 'other checkout')
    fixture.plain(repo, 'worktree', 'add', '-q', '--detach', sibling, 'HEAD')
    const reason = 'Maintenance in progress\n\nworktree on removable storage'
    fixture.plain(repo, 'worktree', 'lock', '--reason', reason, sibling)

    const run: RunGit = request => fixture.runner.run(request)
    const inspected = await inspectDesktopWorktree(worktree, run)
    assert.ok(inspected)
    assert.equal(worktreeCleanupDecision('safe', inspected), 'remove')
    const removed = await removeDesktopWorktree(inspected, run, { trash: async () => assert.fail('unexpected trash') })
    assert.equal(removed.branchDeleted, true)
    assert.equal(existsSync(worktree), false)
    assert.ok(fixture.plain(repo, 'worktree', 'list', '--porcelain', '-z').includes('locked ' + reason + '\0'))
  })
})

test('ignored build output does not count as a change', async t => {
  await withWorktree(t, async (fixture, _repo, worktree) => {
    mkdirSync(join(worktree, 'build'))
    writeFileSync(join(worktree, 'build', 'out.js'), 'built\n')
    const inspected = await inspectDesktopWorktree(worktree, request => fixture.runner.run(request))
    assert.equal(inspected?.changes, 0)
  })
})

test('a branch with commits of its own is kept when its worktree is removed; a merged one is deleted', async t => {
  await withWorktree(t, async (fixture, repo, worktree) => {
    const run = (request: Parameters<GitFixture['runner']['run']>[0]) => fixture.runner.run(request)
    fixture.plain(worktree, 'commit', '--allow-empty', '-q', '-m', 'work')
    const unmerged = await inspectDesktopWorktree(worktree, run)
    assert.equal(unmerged?.uniqueCommits, 1)
    assert.equal(unmerged && removalDeletesBranch(unmerged), false)
    fixture.plain(repo, 'merge', '-q', '--ff-only', name)
    const merged = await inspectDesktopWorktree(worktree, run)
    assert.equal(merged?.uniqueCommits, 0)
    fixture.plain(worktree, 'commit', '--allow-empty', '-q', '-m', 'more work')
    const again = await inspectDesktopWorktree(worktree, run)
    assert.ok(again)
    assert.equal(worktreeCleanupDecision('safe', again), 'remove')
    assert.equal((await removeDesktopWorktree(again, run, { trash: trashByDeleting })).branchDeleted, false)
    assert.equal(existsSync(worktree), false)
    assert.deepEqual(branches(fixture, repo).sort(), [name, 'main'].sort())
  })
})

test('uncommitted changes need a confirmation, and then go to the trash', async t => {
  await withWorktree(t, async (fixture, repo, worktree) => {
    const run = (request: Parameters<GitFixture['runner']['run']>[0]) => fixture.runner.run(request)
    writeFileSync(join(worktree, 'a.txt'), 'changed\n')
    writeFileSync(join(worktree, 'new.txt'), 'new\n')
    const inspected = await inspectDesktopWorktree(worktree, run)
    assert.ok(inspected)
    assert.equal(inspected.changes, 2)
    assert.equal(worktreeCleanupDecision('safe', inspected), 'ask')
    const trashed: string[] = []
    // Git names the folder by its real path (macOS: /private/var for /var).
    const real = realpathSync.native(worktree)
    await removeDesktopWorktree(inspected, run, { trash: async path => { trashed.push(path); await trashByDeleting(path) } })
    assert.deepEqual(trashed.map(path => path.toLowerCase()), [real.toLowerCase()])
    assert.equal(fixture.plain(repo, 'worktree', 'list', '--porcelain').includes(name), false, 'git forgot the worktree')
  })
})

test('trashing a changed session preserves an offline worktree, its detached HEAD and its index', async t => {
  await withWorktree(t, async (fixture, repo, worktree) => {
    const sibling = join(fixture.root, 'other checkout')
    const offline = join(fixture.root, 'offline')
    fixture.plain(repo, 'worktree', 'add', '-q', '--detach', sibling, 'HEAD')
    fixture.plain(sibling, 'commit', '-q', '--allow-empty', '-m', 'detached work')
    const head = fixture.plain(sibling, 'rev-parse', 'HEAD')
    writeFileSync(join(sibling, 'a.txt'), 'staged only\n')
    fixture.plain(sibling, 'add', 'a.txt')
    writeFileSync(join(sibling, 'a.txt'), 'unstaged\n')
    renameSync(sibling, offline)

    writeFileSync(join(worktree, 'a.txt'), 'changed\n')
    const inspected = await inspectDesktopWorktree(worktree, request => fixture.runner.run(request))
    assert.ok(inspected)
    const removed = await removeDesktopWorktree(inspected, request => fixture.runner.run(request), { trash: trashByDeleting })
    assert.equal(removed.branchDeleted, true)
    const list = fixture.plain(repo, 'worktree', 'list', '--porcelain')
    assert.equal(list.includes(name), false)
    assert.ok(list.includes(head.trim()), 'Git still registers the offline worktree')

    renameSync(offline, sibling)
    assert.equal(fixture.plain(sibling, 'rev-parse', 'HEAD'), head)
    assert.equal(fixture.plain(sibling, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'HEAD')
    assert.equal(fixture.plain(sibling, 'show', ':a.txt'), 'staged only\n')
  })
})

test('a replacement directory after trash stops cleanup before Git runs', async t => {
  await withWorktree(t, async (fixture, repo, worktree) => {
    writeFileSync(join(worktree, 'a.txt'), 'changed\n')
    const inspected = await inspectDesktopWorktree(worktree, request => fixture.runner.run(request))
    assert.ok(inspected)
    await assert.rejects(removeDesktopWorktree(inspected, async () => assert.fail('unexpected Git command'), {
      trash: async path => { await trashByDeleting(path); mkdirSync(path) },
    }), /path still exists/)
    assert.ok(existsSync(worktree))
    assert.ok(fixture.plain(repo, 'worktree', 'list', '--porcelain').includes(name))
    assert.ok(branches(fixture, repo).includes(name))
  })
})

test('dirty cleanup refuses ambiguous paths before trash', async () => {
  const noGit = async (): Promise<never> => assert.fail('unexpected Git command')
  for (const path of [name, join(WORKTREES, name) + sep, join(WORKTREES, name + '\0')]) {
    await assert.rejects(removeDesktopWorktree(state({ path, changes: 1 }), noGit, {
      trash: async () => assert.fail('unexpected trash'),
    }), /Invalid worktree path/)
  }
})

test('a failed remove can leave files after Git has unregistered the checkout', async t => {
  await withWorktree(t, async (fixture, repo, worktree) => {
    const inspected = await inspectDesktopWorktree(worktree, request => fixture.runner.run(request))
    assert.ok(inspected)
    const commands: string[][] = []
    const listed = supportsNulWorktreeList(fixture.plain, repo)
    await assert.rejects(removeDesktopWorktree(inspected, async request => {
      commands.push([...request.args])
      const result = await fixture.runner.run(request)
      if (request.args[1] !== 'remove') return result
      // Reproduce the partial failure without relying on OS-specific file locking.
      assert.equal(result.exitCode, 0)
      mkdirSync(worktree)
      writeFileSync(join(worktree, 'leftover'), 'locked')
      return { ...result, exitCode: 1, stderr: 'cannot delete file' }
    }, { trash: trashByDeleting }), (error: Error) => {
      assert.match(error.message, listed ? /^Git no longer lists the worktree\./ : /^Git registration is unknown\./)
      assert.match(error.message, /The folder remains\. Some files may have been deleted\. Branch cleanup was skipped\..*cannot delete file/)
      return true
    })
    assert.deepEqual(commands, [['worktree', 'remove', '--', inspected.path], ['worktree', 'list', '--porcelain', '-z']])
    assert.ok(existsSync(join(worktree, 'leftover')))
    assert.ok(branches(fixture, repo).includes(name))
  })
})

test('registration checks include prunable entries beyond the display limit and tolerate failed probes', async t => {
  const { current } = await syntheticCheckout(t)
  const record = (path: string) => `worktree ${path}\0HEAD ${current.head}\0prunable missing\0\0`
  const output = record(current.mainPath) + Array.from({ length: 201 }, (_, i) => record(join(WORKTREES, String(i)))).join('') + record(current.path)
  for (const mode of ['listed', 'truncated', 'empty', 'malformed', 'rejected']) {
    await assert.rejects(removeDesktopWorktree(current, async request => {
      if (request.args[1] === 'remove') throw new Error('original removal failure')
      if (mode === 'rejected') throw new Error('probe failed')
      return { stdout: Buffer.from(mode === 'empty' ? '' : mode === 'malformed' ? 'bad\0\0' : output),
        stderr: '', exitCode: 0, timedOut: false, cancelled: false, stdoutTruncated: mode === 'truncated', durationMs: 0 }
    }, { trash: trashByDeleting }), mode === 'listed' ? /Git still lists.*original removal failure/ : /registration is unknown.*original removal failure/)
  }
})

test('a lock during trash stops unregister, branch and config cleanup and reports partial removal', async t => {
  await withWorktree(t, async (fixture, repo, worktree) => {
    writeFileSync(join(worktree, 'a.txt'), 'changed\n')
    const inspected = await inspectDesktopWorktree(worktree, request => fixture.runner.run(request))
    assert.ok(inspected)
    const commands: { args: readonly string[]; cwd: string; kind: string | undefined }[] = []
    const listed = supportsNulWorktreeList(fixture.plain, repo)
    await assert.rejects(removeDesktopWorktree(inspected, request => {
      commands.push({ args: request.args, cwd: request.cwd, kind: request.kind })
      return fixture.runner.run(request)
    }, { trash: async path => {
      fixture.plain(repo, 'worktree', 'lock', worktree)
      await trashByDeleting(path)
    } }), (error: Error) => {
      assert.match(error.message, listed ? /^Git still lists the worktree\./ : /^Git registration is unknown\./)
      assert.match(error.message, /The path is missing\. Check the .* Branch cleanup was skipped\..*Could not remove worktree/)
      return true
    })
    assert.ok(commands.length > 0)
    assert.ok(commands.every(command => command.kind === 'read' && command.args[1] === 'list' && command.cwd === inspected.mainPath))
    assert.ok(branches(fixture, repo).includes(name))
  })
})

test('a branch that moved after it was checked is not deleted', async t => {
  await withWorktree(t, async (fixture, repo, worktree) => {
    const run = (request: Parameters<GitFixture['runner']['run']>[0]) => fixture.runner.run(request)
    const inspected = await inspectDesktopWorktree(worktree, run)
    assert.ok(inspected)
    fixture.plain(worktree, 'commit', '--allow-empty', '-q', '-m', 'late work')
    assert.equal((await removeDesktopWorktree(inspected, run, { trash: trashByDeleting })).branchDeleted, false)
    assert.equal(existsSync(worktree), false)
    assert.ok(branches(fixture, repo).includes(name))
  })
})

test('locked worktrees, the main checkout and other folders are not inspected as session worktrees', async t => {
  await withWorktree(t, async (fixture, repo, worktree) => {
    const run = (request: Parameters<GitFixture['runner']['run']>[0]) => fixture.runner.run(request)
    assert.equal(await inspectDesktopWorktree(repo, run), null)
    fixture.plain(repo, 'worktree', 'lock', worktree)
    const locked = await inspectDesktopWorktree(worktree, run)
    assert.equal(locked?.locked, true)
    assert.equal(locked && worktreeCleanupDecision('safe', locked), 'keep')
    const other = join(`${repo}.worktrees`, 'feature')
    fixture.plain(repo, 'worktree', 'add', '-q', '-b', 'feature', other)
    assert.equal(await inspectDesktopWorktree(other, run), null)
  })
})

test('a locked worktree is refused even when removal was confirmed', async () => {
  await assert.rejects(removeDesktopWorktree(state({ locked: true, changes: 1 }), async () => { throw new Error('No git command may run') },
    { trash: async () => { throw new Error('A locked worktree is not trashed') } }), /is locked/)
})
