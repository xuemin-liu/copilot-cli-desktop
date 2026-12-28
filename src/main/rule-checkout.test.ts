import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createGitFixture, type GitFixture } from './fixtures/git-fixture.js'
import { CheckoutFailure } from './checkout-failure.js'
import { scanRepoConfig } from './git-trust.js'
import { prepareRuleBase, readRuleCheckout, readRuleWorktree, ruleProblemNeeds, RULE_PROBLEMS, RuleRefusal, type RuleProblem } from './rule-checkout.js'
import { addSessionWorktree } from './session-worktree-launch.js'
import { rulePreflight, type RulePreflightSteps } from './wsl-rule-preflight.js'
import type { WslRequest } from './wsl-protocol.js'

const refused = (problem: RuleProblem) => (error: unknown) => error instanceof RuleRefusal && error.problem === problem
const untrusted = { isTrusted: async () => false, areIncludesApproved: async () => false }

test('with real Git: the start commit is GitHub\'s when it is here, else the fetched one, never the project\'s HEAD', async t => {
  const git = await createGitFixture()
  if (!git) return t.skip('Git unavailable')
  try {
    const root = realpathSync.native(git.repo('project'))
    const run = (...args: string[]) => git.plain(root, ...args).trim()
    const first = run('rev-parse', 'HEAD')
    run('update-ref', 'refs/remotes/origin/main', first)
    writeFileSync(join(root, 'a.txt'), 'two\n')
    run('commit', '-q', '-am', 'a pull request\'s code')
    const second = run('rev-parse', 'HEAD')
    const runner = git.runner
    const scan = await scanRepoConfig(runner, root)
    const trust = { isTrusted: async (_root: string, hash: string) => hash === scan.hash, areIncludesApproved: async () => true }
    const read = (head: string, branch = 'main') => readRuleCheckout(root, runner, trust, { head, branch })
    await assert.rejects(read(first), refused('origin'))
    run('remote', 'add', 'origin', 'https://github.com/Owner/Repo.git')
    assert.deepEqual(await read(first), { repository: 'owner/repo', start: first })
    assert.deepEqual(await read('f'.repeat(40)), { repository: 'owner/repo', start: first }, 'a tip that was not fetched falls back')
    await assert.rejects(read('f'.repeat(40), 'other'), refused('base'))
    for (const branch of ['../x', 'a b', '--all', 'x@{1}', 'x^{tree}', '']) await assert.rejects(read(first, branch), refused('base'))
    await assert.rejects(read('HEAD'), refused('base'))

    // The worktree is made at that commit even while the project is on other code, and is checked again as it is.
    const target = join(root + '.worktrees', 'desktop-review-pr-1-abcdef')
    await addSessionWorktree(options => runner.run(options), root, 'desktop-review-pr-1-abcdef', target, 5, first)
    assert.deepEqual(await readRuleWorktree(target, runner, trust), { repository: 'owner/repo', head: first, branch: 'desktop-review-pr-1-abcdef' })
    assert.equal(run('rev-parse', 'HEAD'), second)
    git.plain(target, 'checkout', '--detach', '-q')
    await assert.rejects(readRuleWorktree(target, runner, trust, false, { gitReadTimeoutSeconds: 81, gitFetchTimeoutSeconds: 180 }),
      /Git symbolic-ref found an invalid checkout after \d+ ms \(limit 81 s\)/)
    await assert.rejects(addSessionWorktree(options => runner.run(options), root, 'x', target + '2', 5, 'main'), /Invalid session worktree commit/)

    run('remote', 'set-url', '--push', 'origin', 'https://github.com/other/repo.git')
    await assert.rejects(read(first), refused('origin'))
    run('config', '--unset-all', 'remote.origin.pushurl')
    assert.deepEqual(await read(first), { repository: 'owner/repo', start: first })
    run('remote', 'set-url', '--add', 'origin', 'https://github.com/owner/repo.git')
    await assert.rejects(read(first), refused('origin'), 'two URLs are not one')
  } finally { git.cleanup() }
})

/** A project behind its GitHub repository, which is a local folder here: only the fetch is sent there. */
function behindProject(git: GitFixture) {
  const origin = realpathSync.native(git.repo('origin'))
  const root = join(realpathSync.native(git.root), 'project')
  git.plain(git.root, 'clone', '-q', origin, root)
  const run = (...args: string[]) => git.plain(root, ...args).trim()
  run('remote', 'set-url', 'origin', 'https://github.com/Owner/Repo.git')
  const old = run('rev-parse', 'HEAD')
  writeFileSync(join(origin, 'a.txt'), 'merged by someone else\n')
  git.plain(origin, 'commit', '-q', '-am', 'merged')
  const head = git.plain(origin, 'rev-parse', 'HEAD').trim()
  const calls: Parameters<typeof git.runner.run>[0][] = []
  const runner = { source: origin, run: (options: Parameters<typeof git.runner.run>[0]) => {
    if (options.kind !== 'network') return git.runner.run(options)
    calls.push(options)
    return git.runner.run({ ...options, args: ['-c', `url.${runner.source.replace(/\\/g, '/')}.insteadOf=https://github.com/Owner/Repo.git`, ...options.args] })
  } }
  const trust = { isTrusted: async () => true, areIncludesApproved: async () => true }
  return { origin, root, run, old, head, calls, runner,
    prepare: (over: Partial<{ repository: string; head: string; branch: string }> = {}) =>
      prepareRuleBase(root, runner, trust, { repository: 'owner/repo', head, branch: 'main', ...over }) }
}

test('with real Git: a commit the project lacks is fetched, and nothing of the person\'s own checkout changes', async t => {
  const git = await createGitFixture()
  if (!git) return t.skip('Git unavailable')
  try {
    const p = behindProject(git)
    // Behind, on another branch, with staged, unstaged and untracked work.
    p.run('switch', '-q', '-c', 'my-work')
    writeFileSync(join(p.root, 'staged.txt'), 'staged\n')
    p.run('add', 'staged.txt')
    writeFileSync(join(p.root, 'a.txt'), 'unsaved work\n')
    writeFileSync(join(p.root, 'new.txt'), 'untracked\n')
    // A configured refspec may name any place to write. Only the rule's own one counts.
    p.run('config', '--add', 'remote.origin.fetch', '+refs/heads/main:refs/heads/backup')
    git.plain(p.origin, 'branch', 'unrelated')
    git.plain(p.origin, 'tag', 'v1')
    const state = () => [p.run('status', '--porcelain=v1'), p.run('symbolic-ref', 'HEAD'), p.run('for-each-ref', 'refs/heads', 'refs/tags'),
      p.run('diff', '--cached'), readFileSync(join(p.root, 'a.txt'), 'utf8')]
    const before = state()
    assert.throws(() => p.run('cat-file', '-e', p.head), 'the project is behind')

    assert.deepEqual(await p.prepare(), { repository: 'owner/repo', start: p.head })
    assert.equal(p.calls.length, 1)
    assert.equal(p.calls[0]!.disableHooks, true)
    assert.equal(p.calls[0]!.timeoutMs, 180_000)
    assert.deepEqual(state(), before)
    assert.equal(p.run('for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes').split('\n').filter(line => !line.includes('/HEAD ')).join(),
      `refs/remotes/origin/main ${p.head}`)
    assert.equal(existsSync(join(p.root, '.git', 'FETCH_HEAD')), false)

    const target = join(p.root + '.worktrees', 'desktop-fix-issue-1-abcdef')
    await addSessionWorktree(options => git.runner.run(options), p.root, 'desktop-fix-issue-1-abcdef', target, 5, p.head)
    assert.equal(readFileSync(join(target, 'a.txt'), 'utf8').trim(), 'merged by someone else')

    // Now that it is here, nothing is fetched, also after the default branch moved on.
    git.plain(p.origin, 'commit', '-q', '--allow-empty', '-m', 'later')
    assert.equal((await p.prepare()).start, p.head)
    assert.equal(p.calls.length, 1)
    // The commit GitHub named still arrives when the branch moved past it before the fetch.
    const later = git.plain(p.origin, 'rev-parse', 'HEAD').trim()
    git.plain(p.origin, 'commit', '-q', '--allow-empty', '-m', 'even later')
    assert.equal((await p.prepare({ head: later })).start, later)
  } finally { git.cleanup() }
})

test('a rule never starts from an older commit when its own one cannot be fetched', async t => {
  const git = await createGitFixture()
  if (!git) return t.skip('Git unavailable')
  try {
    const p = behindProject(git)
    p.runner.source = join(p.origin, 'gone')
    const fetchExit = (error: unknown) => error instanceof CheckoutFailure
      && error.diagnostic.operation === 'fetch' && error.diagnostic.reason === 'exit'
    await assert.rejects(p.prepare(), fetchExit)
    p.runner.source = p.origin
    await assert.rejects(p.prepare({ branch: 'missing' }), fetchExit)
    await assert.rejects(p.prepare({ head: 'f'.repeat(40) }), refused('fetch'), 'fetched, but without that commit')
    assert.equal(p.calls.length, 3, 'one attempt each')
    assert.equal(p.run('rev-parse', 'HEAD'), p.old)
  } finally { git.cleanup() }
})

test('a timed-out fetch is reported only when the exact commit is still missing', async t => {
  const git = await createGitFixture()
  if (!git) return t.skip('Git unavailable')
  try {
    const p = behindProject(git)
    const calls: number[] = []
    const normal = p.runner.run
    let concurrent = false
    p.runner.run = async request => {
      calls.push(request.timeoutMs!)
      if (request.kind !== 'network') return normal(request)
      if (concurrent) await normal(request)
      return { exitCode: null, stderr: 'private', stdout: Buffer.alloc(0), stdoutTruncated: false,
        cancelled: false, timedOut: true, durationMs: 249_001 }
    }
    const prepare = () => prepareRuleBase(p.root, p.runner, untrusted,
      { repository: 'owner/repo', head: p.head, branch: 'main' },
      { context: { gitReadTimeoutSeconds: 41, gitFetchTimeoutSeconds: 249 } })
    await assert.rejects(prepare(), /Git fetch timed out after 249001 ms .*249 s/)
    assert.equal(calls.at(-1), 41_000, 'recheck the commit')
    assert.equal(calls.at(-2), 249_000)
    concurrent = true
    assert.equal((await prepare()).start, p.head)
    assert.equal(calls.at(-1), 60_000, 'object verification remains independent')
    assert.ok(calls.slice(0, -1).every(ms => ms === 41_000 || ms === 249_000))
  } finally { git.cleanup() }
})

test('a tracking branch that is an alias is never fetched into, so the person\'s branch and files stay', async t => {
  const git = await createGitFixture()
  if (!git) return t.skip('Git unavailable')
  try {
    const p = behindProject(git)
    p.run('switch', '-q', '-c', 'backup')
    writeFileSync(join(p.root, 'a.txt'), 'my own commit\n')
    p.run('commit', '-q', '-am', 'mine')
    const mine = p.run('rev-parse', 'HEAD')
    for (const target of ['refs/heads/backup', 'refs/heads/not-made-yet']) {
      p.run('symbolic-ref', 'refs/remotes/origin/main', target)
      await assert.rejects(p.prepare(), refused('alias'))
      assert.equal(p.run('rev-parse', 'HEAD'), mine)
      assert.equal(p.run('status', '--porcelain=v1'), '')
      assert.equal(p.run('for-each-ref', '--format=%(refname)', 'refs/heads'), 'refs/heads/backup\nrefs/heads/main')
    }
    assert.equal(p.calls.length, 0)
    // The advice in the message works, and a missing tracking branch is no alias.
    p.run('symbolic-ref', '--delete', 'refs/remotes/origin/main')
    assert.equal((await p.prepare()).start, p.head)
  } finally { git.cleanup() }
})

test('a partial clone starts with all files of the commit, or is refused before anything is made', async t => {
  const git = await createGitFixture()
  if (!git) return t.skip('Git unavailable')
  try {
    const p = behindProject(git)
    git.plain(p.origin, 'config', 'uploadpack.allowFilter', 'true')
    p.run('config', 'remote.origin.promisor', 'true')
    p.run('config', 'remote.origin.partialclonefilter', 'blob:none')
    assert.equal((await p.prepare()).start, p.head)
    const target = join(p.root + '.worktrees', 'desktop-fix-issue-1-abcdef')
    await addSessionWorktree(options => git.runner.run(options), p.root, 'desktop-fix-issue-1-abcdef', target, 5, p.head)
    assert.equal(readFileSync(join(target, 'a.txt'), 'utf8').trim(), 'merged by someone else')

    // The person's own fetch keeps the filter, so the next commit is here without its file.
    writeFileSync(join(p.origin, 'a.txt'), 'merged later\n')
    git.plain(p.origin, 'commit', '-q', '-am', 'later')
    const later = git.plain(p.origin, 'rev-parse', 'HEAD').trim()
    p.run('-c', 'protocol.file.allow=always', '-c', `url.${p.origin.replace(/\\/g, '/')}.insteadOf=https://github.com/Owner/Repo.git`, 'fetch', '-q', 'origin')
    assert.equal(p.run('rev-parse', 'refs/remotes/origin/main'), later)
    await assert.rejects(p.prepare({ head: later }), refused('partial'))
    assert.equal(p.calls.length, 1)
  } finally { git.cleanup() }
})

test('the network is used only for the rule\'s own repository, after everything a person may have to fix', async t => {
  const git = await createGitFixture()
  if (!git) return t.skip('Git unavailable')
  try {
    const p = behindProject(git)
    for (const head of [p.head, p.old]) await assert.rejects(p.prepare({ head, repository: 'owner/other' }), refused('origin'))
    for (const branch of ['../x', '--all', 'a b', 'x:refs/heads/main', '']) await assert.rejects(p.prepare({ branch }), refused('base'))
    await assert.rejects(p.prepare({ head: 'main' }), refused('base'))
    p.run('config', 'core.hooksPath', '.husky')
    await assert.rejects(p.prepare(), refused('shared'))
    p.run('config', '--unset', 'core.hooksPath')
    p.run('config', 'remote.origin.pushurl', 'https://github.com/other/repo.git')
    await assert.rejects(p.prepare(), refused('origin'))
    assert.equal(p.calls.length, 0)
  } finally { git.cleanup() }
})

test('unreviewed or shared repository settings refuse before anything is made', async t => {
  const git = await createGitFixture()
  if (!git) return t.skip('Git unavailable')
  try {
    const root = realpathSync.native(git.repo('project'))
    const head = git.plain(root, 'rev-parse', 'HEAD').trim()
    git.plain(root, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git')
    git.plain(root, 'config', 'filter.x.smudge', 'sh evil')
    await assert.rejects(readRuleCheckout(root, git.runner, untrusted, { head, branch: 'main' }), refused('trust'))
    const trusted = { isTrusted: async () => true, areIncludesApproved: async () => true }
    await assert.rejects(readRuleCheckout(root, git.runner, trusted, { head, branch: 'main' }), refused('shared'))
    await assert.rejects(readRuleCheckout(join(root, '..'), git.runner, trusted, { head, branch: 'main' }), refused('root'))
  } finally { git.cleanup() }
})

test('a repository Desktop cannot make worktrees for is refused before anything is recorded', async t => {
  const git = await createGitFixture()
  if (!git) return t.skip('Git unavailable')
  try {
    const trusted = { isTrusted: async () => true, areIncludesApproved: async () => true }
    const root = realpathSync.native(git.repo('project'))
    const head = git.plain(root, 'rev-parse', 'HEAD').trim()
    git.plain(root, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git')
    assert.equal((await readRuleCheckout(root, git.runner, trusted, { head, branch: 'main' })).start, head)
    // Moves the Git data out of the project's own .git folder.
    git.plain(root, 'init', '-q', '--separate-git-dir', join(root, '..', 'elsewhere.git'))
    await assert.rejects(readRuleCheckout(root, git.runner, trusted, { head, branch: 'main' }), refused('layout'))
    assert.equal(ruleProblemNeeds('layout'), 'rule')
  } finally { git.cleanup() }
})

test('a Git that cannot list worktrees the way Desktop makes them is refused before anything is recorded', async t => {
  const git = await createGitFixture()
  if (!git) return t.skip('Git unavailable')
  try {
    const trusted = { isTrusted: async () => true, areIncludesApproved: async () => true }
    const root = realpathSync.native(git.repo('project'))
    const head = git.plain(root, 'rev-parse', 'HEAD').trim(), base = { head, branch: 'main' }
    git.plain(root, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git')
    // Git 2.30 to 2.35: an unknown option is a usage error.
    const older = { run: async (options: Parameters<typeof git.runner.run>[0]) => {
      const result = await git.runner.run(options)
      return options.args[0] === 'worktree' && options.args.includes('-z')
        ? { ...result, exitCode: 129, stdout: Buffer.alloc(0), durationMs: 34, stderr: 'private path' } : result
    } }
    for (const check of [readRuleCheckout, prepareRuleBase]) {
      await assert.rejects(check(root, older, trusted, { ...base, repository: 'owner/repo' }), (error: unknown) => {
        assert.ok(error instanceof RuleRefusal && error.problem === 'git')
        assert.equal(error.message, 'Git worktree list failed with a nonzero exit (129) after 34 ms (limit 30 s). For local rules, update Git to 2.36 or later')
        assert.deepEqual(error.checkoutFailure, { operation: 'list', reason: 'exit', exitCode: 129, elapsedMs: 34, timeoutMs: 30_000 })
        return true
      })
    }
    const malformed = { run: async (options: Parameters<typeof git.runner.run>[0]) => {
      const result = await git.runner.run(options)
      return options.args[0] === 'worktree' ? { ...result, stdout: Buffer.from('worktree relative/secret\0'), durationMs: 427 } : result
    } }
    await assert.rejects(readRuleCheckout(root, malformed, trusted, base), /Git worktree list found an invalid checkout after 427 ms \(limit 30 s\)/)
    assert.equal(ruleProblemNeeds('git'), 'start')
    assert.equal((await readRuleCheckout(root, older, trusted, base, { exactRoot: true })).start, head, 'Linux does not need it')
  } finally { git.cleanup() }
})

test('the Linux preflight refuses a submodule that keeps its own .git folder, as making its worktree would', async t => {
  const git = await createGitFixture()
  if (!git) return t.skip('Git unavailable')
  try {
    const parent = realpathSync.native(git.repo('parent'))
    const embedded = realpathSync.native(git.repo('parent/lib'))
    const head = git.plain(embedded, 'rev-parse', 'HEAD').trim()
    git.plain(embedded, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git')
    writeFileSync(join(parent, '.gitmodules'), '[submodule "lib"]\n\tpath = lib\n\turl = https://github.com/owner/repo.git\n')
    git.plain(parent, 'update-index', '--add', '--cacheinfo', '160000,' + head + ',lib')
    assert.notEqual(git.plain(embedded, 'rev-parse', '--show-superproject-working-tree').trim(), '')
    const trust = { isTrusted: async () => true, areIncludesApproved: async () => true }
    const { layout: _usual, checkout: _checkout, ...others } = steps().steps
    const own = { git: async () => ({ supported: true, runner: git.runner }), trust }
    assert.deepEqual(await rulePreflight(embedded, { ...request, head }, { ...others, ...own }), { problem: 'layout' })
  } finally { git.cleanup() }
})

const request: Extract<WslRequest, { op: 'rule-preflight' }> = { op: 'rule-preflight', head: 'a'.repeat(40), branch: 'main', skills: {} as never,
  session: { cli: 'copilot', title: null, preset: 'default', launch: {} as never, resumeMode: 'new', id: null } }
const ready = { repository: 'owner/repo', start: 'a'.repeat(40) }
function steps(over: Partial<RulePreflightSteps> = {}): { order: string[]; steps: RulePreflightSteps } {
  const order: string[] = []
  return { order, steps: {
    git: async () => ({ supported: true, runner: { run: async () => { throw new Error('No Git here') } } }), trust: untrusted,
    checkout: async (_root, _runner, _trust, _base, options) => { assert.equal(options?.exactRoot, true); order.push('checkout'); return ready },
    layout: async () => { order.push('layout') },
    cli: async () => { order.push('cli') }, github: async () => { order.push('github') }, skill: async () => { order.push('skill'); return true },
    ...over,
  } }
}

test('Linux investigations require CLI and sign-in verification without installing delivery skills',async()=>{
  const investigation={...request,session:{...request.session,automatic:'investigation' as const}}
  const check=steps({skill:async()=>{throw new Error('unexpected installation')}})
  assert.deepEqual(await rulePreflight('/r',investigation,check.steps),ready)
  assert.deepEqual(check.order,['checkout','layout','cli','github'])
  const delivery={...request,session:{...request.session,automatic:'delivery' as const}}
  assert.deepEqual(await rulePreflight('/r',delivery,check.steps),{problem:'skill'})
})

test('the Linux preflight checks everything and installs the skill last', async () => {
  const all = steps()
  assert.deepEqual(await rulePreflight('/r', request, all.steps), ready)
  assert.deepEqual(all.order, ['checkout', 'layout', 'cli', 'github', 'skill'])
  const failing: [Partial<RulePreflightSteps>, RuleProblem][] = [
    [{ git: async () => null }, 'git'],
    [{ git: async () => ({ supported: false, runner: { run: async () => { throw new Error('old') } } }) }, 'git'],
    [{ checkout: async () => { throw new RuleRefusal('trust') } }, 'trust'],
    [{ layout: async () => { throw new Error('Worktree sessions are unavailable for submodules.') } }, 'layout'],
    [{ cli: async () => { throw new RuleRefusal('claude-trust') } }, 'claude-trust'],
    [{ cli: async () => { throw new Error('secret /home/u/token') } }, 'cli'],
    [{ github: async () => { throw new RuleRefusal('gh') } }, 'gh'],
    [{ github: async () => { throw new Error('token gho_x') } }, 'gh-auth'],
    [{ skill: async () => false }, 'skill'],
    [{ skill: async () => { throw new Error('disk') } }, 'skill'],
  ]
  for (const [over, problem] of failing) {
    const run = steps(over)
    assert.deepEqual(await rulePreflight('/r', request, run.steps), { problem }, 'only a fixed code is reported')
    if (problem !== 'skill') assert.equal(run.order.includes('skill'), false, 'nothing is installed after a refusal')
  }
  for (const text of Object.values(RULE_PROBLEMS)) assert.doesNotMatch(text, /\.$/)
})

test('WSL preflight reports the cancelled layout command and never continues to skill installation', async () => {
  const controller = new AbortController()
  const check = steps({
    git: async () => ({ supported: true, runner: { run: async options => {
      assert.equal(options.timeoutMs, 210_000)
      controller.abort()
      assert.equal(options.signal?.aborted, true)
      return { stdout: Buffer.alloc(0), stderr: 'private stderr', stdoutTruncated: false, cancelled: true,
        timedOut: false, exitCode: null, durationMs: 425 }
    } } }),
    layout: async (cwd, git) => git.runner.run({ cwd, args: ['worktree', 'list'] }),
  })
  await assert.rejects(rulePreflight('/r', { ...request, gitReadTimeoutSeconds: 210 }, check.steps, undefined, controller.signal),
    /Git worktree list was cancelled after 425 ms .*210 s/)
  assert.deepEqual(check.order, ['checkout'])
})

test('a step that hangs ends within the time allowed for all of them', async () => {
  const hung = steps({ github: signal => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))) })
  const started = Date.now()
  assert.deepEqual(await rulePreflight('/r', request, hung.steps, 150), { problem: 'timeout' })
  assert.ok(Date.now() - started < 5_000)
  assert.equal(hung.order.includes('skill'), false)
})
