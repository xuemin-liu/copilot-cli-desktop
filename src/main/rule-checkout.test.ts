import assert from 'node:assert/strict'
import { realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createGitFixture } from './fixtures/git-fixture.js'
import { scanRepoConfig } from './git-trust.js'
import { readRuleCheckout, readRuleWorktree, ruleProblemNeeds, RULE_PROBLEMS, RuleRefusal, type RuleProblem } from './rule-checkout.js'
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
    await assert.rejects(addSessionWorktree(options => runner.run(options), root, 'x', target + '2', 5, 'main'), /Invalid session worktree commit/)

    run('remote', 'set-url', '--push', 'origin', 'https://github.com/other/repo.git')
    await assert.rejects(read(first), refused('origin'))
    run('config', '--unset-all', 'remote.origin.pushurl')
    assert.deepEqual(await read(first), { repository: 'owner/repo', start: first })
    run('remote', 'set-url', '--add', 'origin', 'https://github.com/owner/repo.git')
    await assert.rejects(read(first), refused('origin'), 'two URLs are not one')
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
      return options.args[0] === 'worktree' && options.args.includes('-z') ? { ...result, exitCode: 129, stdout: Buffer.alloc(0) } : result
    } }
    await assert.rejects(readRuleCheckout(root, older, trusted, base), refused('git'))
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

test('a step that hangs ends within the time allowed for all of them', async () => {
  const hung = steps({ github: signal => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))) })
  const started = Date.now()
  assert.deepEqual(await rulePreflight('/r', request, hung.steps, 150), { problem: 'timeout' })
  assert.ok(Date.now() - started < 5_000)
  assert.equal(hung.order.includes('skill'), false)
})
