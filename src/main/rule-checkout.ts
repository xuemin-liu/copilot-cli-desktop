// Shared by Desktop and the Linux workspace worker. Nothing here may import Electron.
import { configGetArgs } from './git-commands.js'
import { enclosingRepository, projectRepository } from './git-discovery.js'
import type { GitRunner } from './git-runner.js'
import { ALLOWED_PROTOCOLS, checkRemoteUrl } from './git-sync.js'
import { scanRepoConfig, type GitTrustStore } from './git-trust.js'
import { githubRemoteRepository } from './workflow-github.js'
import { fullCommit } from './wsl-review-repo.js'

/** Why a rule cannot start a review in a project. Fixed codes, so no output, path or token travels with them. */
export const RULE_PROBLEMS = {
  root: 'Open the repository root as this project',
  layout: 'Desktop cannot make worktrees for this repository: it is a submodule, or keeps its Git data outside its own .git folder. Choose a project with a normal clone',
  git: 'Install or update Git where this project runs',
  trust: 'Review this repository’s settings in the Git panel first',
  shared: 'Shared Git settings need separate approval in each new worktree, so a rule cannot start here. Use a project without those settings',
  origin: 'Give origin one fetch URL and one push URL, both for this rule’s repository',
  base: 'This project does not have the default branch yet. Run git fetch origin in it',
  fetch: 'Could not fetch the default branch from origin. Check the network and this project’s Git sign-in',
  alias: 'This project’s origin copy of the default branch is an alias for another branch, so fetching could change that branch. Delete the alias with git symbolic-ref --delete, then run git fetch origin',
  partial: 'This project is a partial clone that lacks files of the default branch. Use a full clone',
  cli: 'Install the selected CLI where this project runs',
  'tool-path': 'Check the Linux tool directories in Add workspace → WSL → Linux tools and search path',
  prompt: 'Update the selected CLI to a version that accepts a starting prompt',
  settings: 'The selected CLI does not accept the model, reasoning effort or options chosen in this rule or project',
  'claude-trust': 'Open Claude Code in this project and accept its folder trust first',
  gh: 'Install GitHub CLI (gh) in this WSL distribution',
  'gh-auth': 'Sign in to GitHub CLI in this WSL distribution with gh auth login, or check its network access',
  skill: 'Desktop needs its own review-pr skill in this CLI. Check for a changed or linked copy, and remove it',
  'delivery-skill': 'Desktop needs its own deliver-pr skill in this CLI. Check for a changed or linked copy, and remove it',
  timeout: 'A check in this WSL distribution did not finish in time',
} as const
export type RuleProblem = keyof typeof RULE_PROBLEMS

export class RuleRefusal extends Error {
  constructor(readonly problem: RuleProblem, message: string = RULE_PROBLEMS[problem]) { super(message) }
}

/** After changing the rule or its project settings, the waiting preview belongs to an older revision and cannot start. */
export const ruleProblemNeeds = (problem: RuleProblem): 'start' | 'rule' => problem === 'settings' || problem === 'layout' ? 'rule' : 'start'

export const isRuleProblem = (value: unknown): value is RuleProblem => typeof value === 'string' && Object.hasOwn(RULE_PROBLEMS, value)

export interface RuleCheckout {
  /** What origin names, as `owner/repo` in lower case. */
  repository: string
  /** The commit the new worktree starts from. Never the project's own HEAD, which can be a pull request's code. */
  start: string
}

type Trust = Pick<GitTrustStore, 'isTrusted' | 'areIncludesApproved'>
type Runner = Pick<GitRunner, 'run'>

function reader(runner: Runner, cwd: string, signal?: AbortSignal) {
  return async (args: string[]): Promise<string | null> => {
    const result = await runner.run({ cwd, args, kind: 'read', disableHooks: true, timeoutMs: 10_000, maxStdoutBytes: 16_384, signal })
    if (result.cancelled || result.timedOut) throw new Error('Could not read the repository.')
    return result.exitCode === 0 && !result.stdoutTruncated ? result.stdout.toString('utf8').trim() : null
  }
}

async function reviewedRoot(folder: string, runner: Runner, trust: Trust, exactRoot: boolean, signal?: AbortSignal): Promise<string> {
  const repository = await enclosingRepository(folder)
  if (repository.kind !== 'found' || repository.issue || (exactRoot && repository.root !== folder)) throw new RuleRefusal('root')
  const scan = await scanRepoConfig(runner as GitRunner, repository.root, signal, trust)
  if (scan.items.length && !await trust.isTrusted(repository.root, scan.hash)) throw new RuleRefusal('trust')
  return repository.root
}

/** One fetch and one push URL, both for the same GitHub repository. */
async function onlyOrigin(read: ReturnType<typeof reader>): Promise<string> {
  const names = new Set<string | null>()
  for (const flags of [[], ['--push']]) {
    const urls = (await read(['remote', 'get-url', ...flags, '--all', 'origin']) ?? '').split(/\r?\n/)
    names.add(urls.length === 1 && checkRemoteUrl(urls[0]!).ok ? githubRemoteRepository(urls[0]!) : null)
  }
  const [name] = names
  if (names.size !== 1 || !name) throw new RuleRefusal('origin')
  return name
}

/** Read-only inspection must bind both origin destinations without fetching or requiring a particular HEAD. */
export async function inspectRuleRoot(folder: string, runner: Runner, trust: Trust, repository: string) {
  const cwd = await reviewedRoot(folder, runner, trust, false)
  if (await onlyOrigin(reader(runner, cwd)) !== repository) throw new RuleRefusal('origin')
  return cwd
}

/** What a finished worktree is on, read again just before a session starts in it. */
export async function readRuleWorktree(folder: string, runner: Runner, trust: Trust, exactRoot = false): Promise<{ repository: string; head: string; branch: string }> {
  const read = reader(runner, await reviewedRoot(folder, runner, trust, exactRoot))
  const repository = await onlyOrigin(read)
  const head = await read(['rev-parse', '--verify', 'HEAD^{commit}'])
  const branch = await read(['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (!fullCommit(head) || !branch) throw new RuleRefusal('git')
  return { repository, head, branch }
}

/**
 * The project as a rule needs it, and the default-branch commit to start from: the one GitHub reported when it is here,
 * otherwise the newest one this repository fetched. Nothing is fetched. A somewhat older default branch is fine: the
 * review reads the pull request itself.
 */
export async function readRuleCheckout(folder: string, runner: Runner, trust: Trust,
  base: { head: string; branch: string }, options: CheckoutOptions = {}): Promise<RuleCheckout> {
  const { read, repository } = await ruleProject(folder, runner, trust, options)
  if (!fullCommit(base.head) || !validBranch(base.branch)) throw new RuleRefusal('base')
  for (const revision of [base.head, 'refs/remotes/origin/' + base.branch]) {
    const start = await read(['rev-parse', '--verify', '--quiet', revision + '^{commit}'])
    if (fullCommit(start)) return { repository, start }
  }
  throw new RuleRefusal('base')
}

/**
 * The project as a rule needs it, holding exactly the default-branch commit GitHub reported. A missing commit is fetched
 * once, so nobody has to pull first. An older commit is never used instead: work that ends in a merge should not start behind.
 *
 * Only `refs/remotes/origin/<branch>` can change. The project's own HEAD, index, branches and files are neither required to
 * be in any state nor touched. Everything a person may have to fix is checked before the network is used.
 */
export async function prepareRuleBase(folder: string, runner: Runner, trust: Trust,
  base: { repository: string; head: string; branch: string }, options: CheckoutOptions = {}): Promise<RuleCheckout> {
  const { cwd, read, repository } = await ruleProject(folder, runner, trust, options)
  if (repository !== base.repository.toLowerCase()) throw new RuleRefusal('origin')
  if (!fullCommit(base.head) || !validBranch(base.branch)) throw new RuleRefusal('base')
  const present = async (): Promise<boolean> => await read(['rev-parse', '--verify', '--quiet', base.head + '^{commit}']) === base.head
  if (!await present()) {
    const tracking = 'refs/remotes/origin/' + base.branch
    // Git writes through a symbolic ref, so a fetch into one could move a branch of the person, even the checked-out one.
    if (await read(['symbolic-ref', '--quiet', tracking]) !== null) throw new RuleRefusal('alias')
    // `GIT_SSH_COMMAND` outranks `core.sshCommand`, so batch mode is only for a project without its own command.
    const ownSsh = await read(configGetArgs('core.sshcommand'))
    // An empty refmap keeps the project's configured refspecs from writing anywhere else. A partial clone's own filter
    // would leave out the files that the worktree needs, and Desktop never lets Git fetch those later.
    await runner.run({ cwd, kind: 'network', disableHooks: true, timeoutMs: 120_000, signal: options.signal,
      environment: { sshBatchMode: ownSsh === null, extra: { GIT_ALLOW_PROTOCOL: ALLOWED_PROTOCOLS } },
      args: ['fetch', '--quiet', '--no-recurse-submodules', '--no-prune', '--no-prune-tags', '--no-tags', '--no-write-fetch-head', '--no-filter', '--refmap=',
        '--', 'origin', `+refs/heads/${base.branch}:${tracking}`] })
    // Another fetch at the same time can make this one fail and still bring the commit, so only the commit counts.
    if (!await present()) throw new RuleRefusal('fetch')
  }
  // A partial clone can have the commit without all of its files. Making the worktree would fail only after the start was recorded.
  // This also refuses one with a sparse checkout, where the missing files might not be needed. The docs say so.
  const files = await runner.run({ cwd, args: ['rev-list', '--objects', '--quiet', '--no-walk', base.head], kind: 'read', disableHooks: true, timeoutMs: 60_000, signal: options.signal })
  if (files.cancelled || files.timedOut) throw new Error('Could not read the repository.')
  if (files.exitCode !== 0) throw new RuleRefusal('partial')
  return { repository, start: base.head }
}

interface CheckoutOptions { exactRoot?: boolean; signal?: AbortSignal }

/** Everything about the project itself that a rule needs before it makes a worktree there. Nothing is fetched or written. */
async function ruleProject(folder: string, runner: Runner, trust: Trust, options: CheckoutOptions) {
  const { signal } = options
  const cwd = await reviewedRoot(folder, runner, trust, options.exactRoot === true, signal)
  // Making the worktree asks the same, but only after the start was recorded.
  if (!await projectRepository(folder)) throw new RuleRefusal('layout')
  // Git before 2.36 cannot list worktrees this way, and Desktop needs that to make one here. Linux finds its main checkout without it.
  if (!options.exactRoot) {
    const listed = await runner.run({ cwd, args: ['worktree', 'list', '--porcelain', '-z'], kind: 'read', disableHooks: true, timeoutMs: 10_000, signal })
    if (listed.cancelled || listed.timedOut || listed.exitCode !== 0) throw new RuleRefusal('git')
  }
  // An approval covers one checkout, so in a new worktree these settings would wait for a person.
  if ((await scanRepoConfig(runner as GitRunner, cwd, signal, undefined, 'shared')).items.length) throw new RuleRefusal('shared')
  const read = reader(runner, cwd, signal)
  return { cwd, read, repository: await onlyOrigin(read) }
}

/** GitHub named it, but it still becomes part of a revision expression. */
const validBranch = (branch: unknown): branch is string => typeof branch === 'string' && branch !== '' && branch.length <= 200
  && !/[\p{Cc}\s~^:?*[\\]|\.\.|@\{|^[/.-]|[/.]$|\/\//u.test(branch)
