// Runs only under Linux Node inside the chosen distribution.
import { lstat, realpath, stat } from 'node:fs/promises'
import { posix } from 'node:path'
import { invalidCheckout } from './checkout-git.js'
import { enclosingRepository, listLinkedWorktrees, projectRepository, resolveProjectWorktree, type SessionWorktree } from './git-discovery.js'
import type { GitRunner } from './git-runner.js'
import { scanRepoConfig, type GitTrustStore } from './git-trust.js'
import { addSessionWorktree, sessionWorktreeGit } from './session-worktree-launch.js'
import { DESKTOP_WORKTREE_NAME } from './session-worktree-cleanup.js'
import { validLinuxRoot } from './wsl-location.js'
import { fullCommit } from './wsl-review-repo.js'
import { WSL_WORKTREE_PARTIAL } from './wsl-protocol.js'

export const WSL_WORKTREE_ROOT_REQUIRED = 'Open the repository root as the WSL workspace to start a worktree session.'
export const WSL_WORKTREE_TRUST_REQUIRED = "Review this repository's Git settings in the Git panel first."
export const WSL_WORKTREE_LAYOUT_UNSUPPORTED = 'Worktree sessions need a repository that keeps its Git data in its own .git folder. '
  + 'For a separate Git directory or a bare repository, create the worktree with Git and open it with Add workspace → WSL.'

export interface LinuxWorktreeGit {
  /** Whether this Git is new enough for the Git panel, and so for this. */
  supported: boolean
  runner: Pick<GitRunner, 'run'>
}

/** Replaced in tests, which have no Linux repository to read. */
export interface LinuxWorktreeChecks {
  repository?: typeof enclosingRepository
  scan?: (root: string) => Promise<{ items: readonly unknown[]; hash: string; includes?: 'none' | 'held' | 'followed' }>
  resolve?: (path: string) => Promise<string>
  /** Whether a worktree made for this workspace can afterwards be confirmed as one of its repository. */
  confirmable?: (root: string) => Promise<boolean>
}

type WorktreeTrust = Pick<GitTrustStore, 'isTrusted' | 'areIncludesApproved'>

async function worktreeProject(root: string, git: LinuxWorktreeGit | null, trust: WorktreeTrust, checks: LinuxWorktreeChecks) {
  if (!git) throw new Error('Install Git in this WSL distribution to start a worktree session.')
  if (!git.supported) throw new Error('Update Git in this WSL distribution to start a worktree session.')
  // The workspace has to be the repository itself. Approvals and the Git panel only reach inside the workspace folder, so a
  // parent repository could neither be reviewed nor shown.
  const repository = await (checks.repository ?? enclosingRepository)(root)
  if (repository.kind !== 'found' || repository.issue || repository.root !== repository.folder || repository.root !== root) {
    throw new Error(WSL_WORKTREE_ROOT_REQUIRED)
  }
  // A checkout runs the repository's filters. Settings a person has not reviewed must not run through this either.
  const scan = await (checks.scan ?? (folder => scanRepoConfig(git.runner as GitRunner, folder, undefined, trust)))(root)
  if (scan.includes === 'held' || (scan.items.length && !await trust.isTrusted(root, scan.hash))) throw new Error(WSL_WORKTREE_TRUST_REQUIRED)
  return { main: await linuxMainCheckout(root, git, checks.confirmable), runner: git.runner }
}

/** Pin the workspace's own HEAD, even when the workspace is a linked checkout with no remote. */
export async function linuxFanOutBase(root: string, git: LinuxWorktreeGit | null, trust: WorktreeTrust) {
  const { main, runner } = await worktreeProject(root, git, trust, {})
  const run = sessionWorktreeGit(options => runner.run(options))
  const head = (await run({ cwd: root, kind: 'read', args: ['rev-parse', '--verify', 'HEAD^{commit}'] })
    .catch(() => { throw new Error('Cannot read HEAD. Fan out needs a repository with at least one commit.') })).stdout.toString().trim()
  if (!fullCommit(head)) throw new Error('Cannot read the starting commit for fan out.')
  return { main, head }
}

/** Probe both before add and after a failed write. A failed add can leave just a branch. */
export async function inspectLinuxAttempt(root: string, name: string, git: LinuxWorktreeGit | null, trust: WorktreeTrust) {
  if (typeof name !== 'string' || !DESKTOP_WORKTREE_NAME.test(name)) throw new Error('Invalid session worktree name.')
  const { main, runner } = await worktreeProject(root, git, trust, {})
  const path = posix.join(main + '.worktrees', name)
  const read = async (...args: string[]) => {
    const result = await sessionWorktreeGit(options => runner.run(options))({ cwd: root, kind: 'read', args })
    return result.stdout.toString().split('\n')
  }
  const ref = 'refs/heads/' + name
  const branch = (await read('for-each-ref', '--format=%(refname)', ref)).includes(ref)
  const folder = await lstat(path).then(() => true, error => {
    if (error.code === 'ENOENT') return false
    throw error
  })
  const entries = await read('worktree', 'list', '--porcelain')
  const registered = entries.includes('worktree ' + path) || entries.includes('branch ' + ref)
  return { path, branch, folder, registered }
}

/**
 * Makes the worktree for a session in a WSL workspace: `<main checkout>.worktrees/<name>` on a new branch `<name>` from
 * `HEAD` or the commit `start`, as the host does for a local project. A session of the workspace then runs in that folder, so every WSL
 * tool keeps working on one fixed root.
 */
export async function createLinuxWorktree(root: string, request: { name: unknown; timeoutMinutes: unknown; start?: unknown }, git: LinuxWorktreeGit | null,
  trust: WorktreeTrust, checks: LinuxWorktreeChecks = {}): Promise<{ path: string }> {
  const { name, target, start, runner } = await linuxWorktreeTarget(root, request, git, trust, checks)
  const { timeoutMinutes } = request
  return addLinuxWorktree(root, { name, target, timeoutMinutes, start }, runner, checks)
}

export async function linuxWorktreeTarget(root: string, request: { name: unknown; start?: unknown }, git: LinuxWorktreeGit | null,
  trust: WorktreeTrust, checks: LinuxWorktreeChecks = {}) {
  const { name, start } = request
  if (typeof name !== 'string' || !DESKTOP_WORKTREE_NAME.test(name)) throw new Error('Invalid session worktree name.')
  if (start !== undefined && !fullCommit(start)) throw new Error('Invalid session worktree commit.')
  const { main, runner } = await worktreeProject(root, git, trust, checks)
  const target = posix.join(main + '.worktrees', name)
  if (!validLinuxRoot(target)) throw new Error('Could not name the session worktree folder.')
  return { name, target, start, runner }
}

/** The caller may pin a preflighted physical folder and commit for a journaled creation. */
export async function addLinuxWorktree(root: string, options: { name: string; target: string; timeoutMinutes: unknown; start: string | undefined },
  runner: LinuxWorktreeGit['runner'], checks: LinuxWorktreeChecks = {}, signal?: AbortSignal): Promise<{ path: string }> {
  const { name, target, start, timeoutMinutes } = options
  await addSessionWorktree(async options => {
    const result = await runner.run(signal ? { ...options, signal } : options)
    // Git is stopped by a kill when its time is up, so it cannot undo what it made. A bare "timed out" would send the
    // person to try again, and each try would leave another half checkout and branch.
    if (result.timedOut || result.cancelled) {
      throw new Error(`Git ${result.timedOut ? 'timed out' : 'was stopped'} while creating the worktree ${name}. ${WSL_WORKTREE_PARTIAL}`
        + (result.timedOut ? ' A large repository may need a longer worktree timeout in Settings.' : ''))
    }
    return sessionWorktreeGit(async () => result)(options)
  }, root, name, target, typeof timeoutMinutes === 'number' ? timeoutMinutes : undefined, start)
  // From here the worktree exists, so a failure says where it is.
  const made = `The worktree ${name} was created at ${target}`
  // Desktop opens exactly this folder, and a workspace root is always a physical path.
  const path = await (checks.resolve ?? (async folder => {
    const real = await realpath(folder)
    if (!(await stat(real)).isDirectory()) throw new Error('it is not a folder')
    return real
  }))(target).catch((error: unknown) => {
    throw new Error(`${made}, but its folder could not be read: ${error instanceof Error ? error.message : String(error)}`)
  })
  if (!validLinuxRoot(path)) throw new Error(`${made}, but that folder cannot be a WSL workspace.`)
  return { path }
}

/**
 * The main checkout that worktrees of the workspace `root` are made next to. Refuses every layout Desktop makes none for.
 * A rule asks this before its start is recorded, so what refuses here must stay the same for both.
 */
export async function linuxMainCheckout(root: string, git: Pick<LinuxWorktreeGit, 'runner'>, confirmable?: (root: string) => Promise<boolean>): Promise<string> {
  const run = sessionWorktreeGit(options => git.runner.run(options))
  // A submodule's repository lives inside its superproject's .git folder, and so would its worktrees.
  const submodule = 'Worktree sessions are unavailable for submodules.'
  const superproject = await run({ cwd: root, args: ['rev-parse', '--show-superproject-working-tree'] })
  if (superproject.stdout.toString('utf8').trim()) throw new Error(submodule)
  // A session runs in a worktree only while Linux confirms, from Git's files, that the folder belongs to the workspace's
  // repository. That reading knows a repository with its own .git folder and its linked worktrees. Git would make a
  // worktree for other layouts too, which no session could then start in: nothing is made for those.
  if (!await (confirmable ?? (async folder => (await projectRepository(folder))?.root === folder))(root)) throw new Error(WSL_WORKTREE_LAYOUT_UNSUPPORTED)
  // Without -z, which Git added after the oldest version the Git panel supports.
  const listed = await run({ cwd: root, args: ['worktree', 'list', '--porcelain'] })
  // The first entry is the main checkout, also when this workspace is one of its linked worktrees. Read here and not with
  // parseWorktrees, which spells paths for the platform it runs on. Git prints the path as it is, so the line after it
  // tells a whole path from the first line of one that holds a line break.
  const [first = '', second = ''] = listed.stdout.toString('utf8').split('\n')
  const main = first.startsWith('worktree ') && /^(HEAD [0-9a-f]+|bare)$/.test(second) ? first.slice('worktree '.length) : ''
  if (!validLinuxRoot(main)) throw invalidCheckout(listed, new Error('Could not locate the main Git checkout.'))
  if (main.split('/').includes('.git')) throw new Error(submodule)
  return main
}

/** An existing linked worktree a WSL session can start in. `path` is its physical folder. */
export interface LinuxWorktree {
  path: string
  /** Its Git registration, which is the folder's name unless the worktree was moved or two share a name. */
  name: string
  /** The checked-out branch, or null when detached. */
  branch: string | null
}

type FoundWorktree = Pick<SessionWorktree, 'root' | 'name' | 'branch'>

/** Replaced in tests, which have no Linux repository to read. */
export interface LinuxWorktreeLookups {
  list?: (root: string) => Promise<readonly FoundWorktree[]>
  resolve?: (root: string, path: string) => Promise<FoundWorktree | null>
}

/**
 * The existing linked worktrees of the repository a WSL workspace is, or sits in: those the new-session dialog offers, or
 * with `path` only that folder, when it still is one. Read from the files Git keeps, as for a local project. No Git runs,
 * so nothing of a repository whose settings were not reviewed runs either, and the workspace need not be the repository
 * root. A repository with a separate Git directory and a bare repository list nothing, and no worktree is made for
 * them either: their worktrees are opened with Add workspace → WSL. A session started in a chosen folder is a tab of the same workspace, so the workspace's own folder is never listed.
 */
export async function linuxWorktrees(root: string, path: unknown, lookups: LinuxWorktreeLookups = {}): Promise<LinuxWorktree[]> {
  let found: readonly FoundWorktree[]
  if (path === undefined) found = await (lookups.list ?? (folder => listLinkedWorktrees(folder)))(root)
  else {
    if (!validLinuxRoot(path)) return []
    // The list stops at fifty. A choice is checked by itself, so it stays valid however many there are.
    const one = await (lookups.resolve ?? ((folder, candidate) => resolveProjectWorktree(folder, candidate)))(root, path)
    found = one ? [one] : []
  }
  return found.filter(worktree => validLinuxRoot(worktree.root) && worktree.root !== '/' && worktree.root !== root)
    .map(worktree => ({ path: worktree.root, name: worktree.name, branch: worktree.branch }))
}

/**
 * Which folder a WSL workspace's Git panel may treat as a worktree its sessions run in. The folder must be one the host
 * lists now, and Linux must confirm it as a linked worktree of the workspace's repository that is exactly the folder
 * named: Git's files are followed through links, so a folder that has become a link to another worktree answers with
 * that other folder and is refused. The workspace may be a folder inside its repository or itself a linked worktree,
 * so ownership is decided from the workspace's folder, as it is when a session's worktree is chosen. Asked when the
 * panel's list is built and again before every command, so a folder the host has just dropped is refused too.
 */
export function sessionWorktreeCheck(root: string, listed: () => readonly string[],
  resolve: (folder: string, candidate: string) => Promise<SessionWorktree | null> = (folder, candidate) => resolveProjectWorktree(folder, candidate)) {
  return async (folder: string): Promise<SessionWorktree | null> => {
    if (!listed().includes(folder)) return null
    const found = await resolve(root, folder)
    // The host may have dropped it while the files were read.
    return found && found.root === folder && listed().includes(folder) ? found : null
  }
}
