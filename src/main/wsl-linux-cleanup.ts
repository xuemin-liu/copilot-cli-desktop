// Runs in the distribution. The host never interprets a Linux path as a Windows filename.
import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readlink, realpath, stat } from 'node:fs/promises'
import { posix } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { projectRepository, resolveProjectWorktree } from './git-discovery.js'
import { parseWorktrees } from './git-parse.js'
import { gitSucceeded, type GitRunner } from './git-runner.js'
import { scanRepoConfig, type GitTrustStore } from './git-trust.js'
import { addLinuxWorktree, linuxWorktreeTarget, WSL_WORKTREE_TRUST_REQUIRED, type LinuxWorktreeGit } from './wsl-linux-worktree.js'
import {
  sameWorktreePlan, validProof, validWorktreePlan, worktreeOid, type WorktreeAttempt, type WorktreeEvidence,
  type WorktreePlan, type WorktreePreview,
} from './wsl-worktree-record.js'

type Trust = Pick<GitTrustStore, 'isTrusted' | 'areIncludesApproved'>
type Run = LinuxWorktreeGit['runner']
const changed = 'The Linux worktree or its repository changed. Refresh the Git panel and check the folder.'
const locked = 'A lock or Git operation is present. Wait for Git to finish and inspect the worktree.'
const collision = 'The worktree folder, registration or branch already exists. Existing work was left alone.'
const digest = (items: unknown) => createHash('sha256').update(JSON.stringify(items)).digest('hex')
const admin = (plan: WorktreePlan) => posix.join(plan.main, '.git/worktrees', plan.name)
const ref = (plan: WorktreePlan) => 'refs/heads/' + plan.name

const packedRefsLock = (plan: WorktreePlan) => plan.main + '/.git/packed-refs.lock'

async function lstatIfPresent(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
}

async function exists(path: string): Promise<boolean> {
  return await lstatIfPresent(path) !== undefined
}

async function identity(path: string, directory = true) {
  const info = await lstat(path, { bigint: true })
  if (!(directory ? info.isDirectory() : info.isFile()) || !info.ino || await realpath(path) !== path) throw new Error(changed)
  // WSL may assign a different device when attaching the disk on the next boot.
  return { stable: [info.ino, info.birthtimeNs].join(':'), device: String(info.dev), born: info.birthtimeNs > 0n }
}

async function repository(root: string, main: string) {
  const found = await projectRepository(root)
  if (found?.root !== root || found.mainRoot !== main) throw new Error(changed)
  const parts = await Promise.all([identity(root), identity(main), identity(main + '/.git'), identity(root + '/.git', main === root)])
  return { proof: digest([root, main, ...parts.map(part => part.stable)]), devices: parts.map(part => part.device) }
}

/** Check Git's forward and back pointers as well as what occupies the folder and registration. */
async function checkout(root: string, plan: WorktreePlan) {
  const linked = await resolveProjectWorktree(root, plan.path)
  if (linked?.root !== plan.path || linked.mainRoot !== plan.main || linked.gitDir !== admin(plan) || linked.issue) throw new Error(changed)
  const parts = await Promise.all([identity(plan.path), identity(plan.path + '/.git', false), identity(linked.gitDir)])
  if (!parts.every(part => part.born)) throw new Error('The Linux filesystem cannot verify this checkout across restarts.')
  return {
    proof: digest([plan.repository, plan.path, linked.gitDir, ...parts.map(part => part.stable)]),
    devices: parts.map(part => part.device), directory: parts[0]!, branch: linked.branch,
  }
}

async function read(runner: Run, cwd: string, args: string[]): Promise<Buffer> {
  const result = await runner.run({ cwd, args, environment: { extra: { GIT_NO_REPLACE_OBJECTS: '1' } } })
  if (!gitSucceeded(result) || result.stderr.trim()) throw new Error('Git could not verify the Linux worktree. Inspect it before trying again.')
  return result.stdout
}

async function hasBranch(root: string, plan: WorktreePlan, runner: Run): Promise<boolean> {
  const result = await runner.run({ cwd: root, args: ['show-ref', '--verify', '--quiet', ref(plan)] })
  if (gitSucceeded(result)) return true
  if (result.exitCode === 1 && !result.cancelled && !result.timedOut && !result.stderr.trim()) return false
  throw new Error('Could not check the Linux branch.')
}

async function hasLock(plan: WorktreePlan, scope: 'all' | 'checkout' = 'all'): Promise<boolean> {
  const dir = admin(plan)
  const paths = [plan.main + '/.git/' + ref(plan) + '.lock', dir + '.lock']
  if (scope === 'all') paths.push(packedRefsLock(plan))
  if ((await Promise.all(paths.map(exists))).some(Boolean)) return true
  if (!await exists(dir)) return false
  await identity(dir)
  const special = ['locked', 'MERGE_HEAD', 'REBASE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD',
    'REVERT_HEAD', 'BISECT_LOG', 'sequencer', 'AUTO_MERGE']
  return (await readdir(dir)).some(name => name.endsWith('.lock') || special.includes(name))
}

type Preparation = { name: string; start?: string }

/** Independent worktree additions can briefly hold the same packed-refs lock. Only wait while still read-only. */
export async function prepareLinuxWorktree(root: string, request: Preparation, git: LinuxWorktreeGit | null,
  trust: Trust, signal?: AbortSignal): Promise<WorktreePlan> {
  let deadline: number | undefined
  for (;;) {
    signal?.throwIfAborted()
    const plan = await checkPreparation(root, request, git, trust)
    const path = packedRefsLock(plan)
    let lock = await lstatIfPresent(path)
    signal?.throwIfAborted()
    if (!lock) return plan
    // A new lock during revalidation shares the original budget.
    deadline ??= performance.now() + 1_000
    do {
      const remaining = deadline - performance.now()
      if (!lock.isFile() || remaining <= 0) {
        throw new Error('Git packed references are locked. Check the repository before creating a worktree.')
      }
      try { await delay(Math.min(40, remaining), undefined, { signal }) }
      catch (error) { signal?.throwIfAborted(); throw error }
      lock = await lstatIfPresent(path)
      signal?.throwIfAborted()
    } while (lock)
    // Recheck trust, repository identity, HEAD and all collisions after any wait.
  }
}

async function checkPreparation(root: string, request: Preparation, git: LinuxWorktreeGit | null, trust: Trust): Promise<WorktreePlan> {
  const { target, name, runner } = await linuxWorktreeTarget(root, request, git, trust)
  const parent = posix.dirname(target)
  const main = parent.slice(0, -'.worktrees'.length)
  const physical = await exists(parent) ? await realpath(parent) : parent
  const path = posix.join(physical, name)
  const repo = await repository(root, main)
  const start = (await read(runner, root, ['rev-parse', '--verify', (request.start ?? 'HEAD') + '^{commit}'])).toString().trim()
  const plan = { main, path, name, start, repository: repo.proof }
  if (!validWorktreePlan(plan, root) || (request.start !== undefined && start !== request.start)) throw new Error(changed)
  if (await exists(path) || await exists(admin(plan)) || await exists(main + '/.git/' + ref(plan))
    || await hasBranch(root, plan, runner) || await hasLock(plan, 'checkout')) throw new Error(collision)
  const listing = await read(runner, root, ['worktree', 'list', '--porcelain'])
  if (parseWorktrees(listing.toString(), Infinity).some(entry => entry.path === path || entry.branch === name)) throw new Error(collision)
  return plan
}

/** Repeat preflight after the host persisted the plan. Even a pre-existing empty directory is never adopted. */
export async function createPreparedWorktree(root: string, request: { plan: WorktreePlan; name: string; timeoutMinutes: number; start?: string },
  git: LinuxWorktreeGit | null, trust: Trust, signal?: AbortSignal): Promise<{ path: string; proof?: string }> {
  const plan = await prepareLinuxWorktree(root, request, git, trust, signal)
  if (!git || !validWorktreePlan(request.plan, root) || !sameWorktreePlan(request.plan, plan)) throw new Error(changed)
  signal?.throwIfAborted()
  const parent = posix.dirname(plan.path)
  // Two independent first sessions can both need the shared parent. Only their own folders must be new.
  await mkdir(parent).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error
  })
  await identity(parent)
  if (await realpath(plan.main + '.worktrees') !== parent) throw new Error(changed)
  await mkdir(plan.path)
  const before = await identity(plan.path)
  const made = await addLinuxWorktree(root, {
    name: plan.name, target: plan.path, start: plan.start, timeoutMinutes: request.timeoutMinutes,
  }, git.runner, {}, signal)
  if (made.path !== plan.path || (await repository(root, plan.main)).proof !== plan.repository) throw new Error(changed)
  const after = await identity(plan.path)
  if (before.stable !== after.stable || before.device !== after.device) throw new Error(changed)
  // A filesystem without reliable birth times may still host a session. It cannot authorize removal.
  const linked = await checkout(root, plan).catch(() => null)
  return linked?.branch === plan.name ? { ...made, proof: linked.proof } : made
}

async function trustedRoot(root: string, plan: WorktreePlan, runner: Run, trust: Trust) {
  if (!validWorktreePlan(plan, root) || (await repository(root, plan.main)).proof !== plan.repository) throw new Error(changed)
  const scan = await scanRepoConfig(runner as GitRunner, root, undefined, trust)
  if (scan.includes === 'held' || (scan.items.length && !await trust.isTrusted(root, scan.hash))) throw new Error(WSL_WORKTREE_TRUST_REQUIRED)
  return scan.hash
}

/** A disconnected create can still be running. Inspect its coordinates without adopting or repairing anything. */
export async function inspectAttempt(root: string, attempt: WorktreeAttempt, runner: Run, trust: Trust): Promise<WorktreeEvidence> {
  const { plan } = attempt
  await trustedRoot(root, plan, runner, trust)
  const [directory, registration, branch, locked] = await Promise.all([
    exists(plan.path), exists(admin(plan)), hasBranch(root, plan, runner), hasLock(plan),
  ])
  const found = directory && registration ? await resolveProjectWorktree(root, plan.path) : null
  const linked = !!found && found.root === plan.path && found.gitDir === admin(plan) && found.mainRoot === plan.main
  const owned = linked && validProof(attempt.proof) && (await checkout(root, plan).catch(() => null))?.proof === attempt.proof
  return { directory, registration, branch, locked, linked, owned }
}

/** Never rely on a tag, replace ref or symbolic alias of the generated branch to keep its tip alive. */
async function sharedTip(root: string, plan: WorktreePlan, runner: Run, head: string): Promise<boolean> {
  const refs = await read(runner, root, ['for-each-ref', '--contains=' + head,
    '--format=%(refname)%00%(objectname)%00%(symref)', 'refs/heads', 'refs/remotes'])
  let own = false, other = false
  for (const line of refs.toString().split('\n')) {
    if (!line) continue
    const [name, oid, symbolic] = line.split('\0')
    if (!name || !worktreeOid(oid) || symbolic !== '') continue
    if (name === ref(plan)) own = oid === head
    else other = true
  }
  return own && other
}

/** Other Desktop instances and shells can hold a checkout after its owning PTY exited. */
async function checkProcesses(path: string): Promise<void> {
  if (process.platform !== 'linux') return
  const uid = process.getuid!()
  const entries = await readdir('/proc')
  for (const pid of entries) {
    if (!/^\d+$/.test(pid)) continue
    const dir = '/proc/' + pid
    try {
      if ((await stat(dir)).uid !== uid) continue
      const cwd = await readlink(dir + '/cwd')
      if (cwd === path || cwd.startsWith(path + '/')) throw new Error('A Linux process is using the worktree.')
    } catch (error) {
      // /proc can hide a process's cwd even from the same user. This extra check for external
      // shells only covers visible processes. Desktop's own tabs and terminals are checked by the host.
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') throw error
    }
  }
}

async function checkFiles(path: string, runner: Run): Promise<void> {
  // Git status alone can hide assume-unchanged, skip-worktree and submodule contents.
  const index = await read(runner, path, ['ls-files', '-v', '--stage', '-z'])
  if (index.toString().split('\0').some(entry => entry && !/^H (100644|100755|120000) [a-f0-9]+ 0\t/.test(entry))) {
    throw new Error('Git cannot verify all tracked files. Check submodules, sparse files and index flags.')
  }
  const status = await read(runner, path, ['-c', 'core.untrackedCache=false', '-c', 'core.ignoreCase=false',
    '-c', 'core.filemode=true', '-c', 'core.trustctime=true', 'status',
    '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none'])
  if (status.length) throw new Error('The worktree contains changes, untracked or ignored files. Keep or move them first.')
}

/** Never ask the host to approve an inactive worktree. The effective configuration must match the reviewed root. */
export async function previewLinuxCleanup(root: string, attempt: WorktreeAttempt, runner: Run, trust: Trust): Promise<WorktreePreview> {
  const { plan, proof } = attempt
  if (!validProof(proof)) throw new Error(changed)
  const config = await trustedRoot(root, plan, runner, trust)
  const linked = await checkout(root, plan)
  if (linked.proof !== proof || linked.branch !== plan.name || await realpath(plan.main + '.worktrees') !== posix.dirname(plan.path)) {
    throw new Error(changed)
  }
  if (await hasLock(plan)) throw new Error(locked)
  const scan = await scanRepoConfig(runner as GitRunner, plan.path, undefined, {
    areIncludesApproved: (_path, hash) => trust.areIncludesApproved(root, hash),
  })
  if (scan.includes === 'held' || scan.hash !== config) throw new Error(WSL_WORKTREE_TRUST_REQUIRED)
  const top = await read(runner, plan.path, ['rev-parse', '--show-toplevel', '--absolute-git-dir'])
  if (top.toString() !== plan.path + '\n' + admin(plan) + '\n') throw new Error(changed)
  const head = (await read(runner, plan.path, ['rev-parse', '--verify', 'HEAD^{commit}'])).toString().trim()
  if (!worktreeOid(head) || !await sharedTip(root, plan, runner, head)) {
    throw new Error('This branch has commits that no other local or remote-tracking branch contains.')
  }
  await checkProcesses(plan.path)
  const current = await checkout(root, plan)
  const repo = await repository(root, plan.main)
  if (repo.proof !== plan.repository || current.proof !== proof || current.branch !== plan.name || await hasLock(plan)
    || (await read(runner, root, ['rev-parse', '--verify', ref(plan)])).toString().trim() !== head) throw new Error(changed)
  const stamp = digest([repo.devices, current.devices, proof, head, config])
  if (stamp !== digest([repo.devices, linked.devices, proof, head, config])) throw new Error(changed)
  // Check ignored content last. Git's own non-forced remove can otherwise silently discard it.
  await checkFiles(plan.path, runner)
  return { head, stamp }
}

export async function removeLinuxWorktree(root: string, attempt: WorktreeAttempt, expected: WorktreePreview, deleteBranch: boolean,
  runner: Run, trust: Trust, signal: AbortSignal, reserved: () => Promise<boolean>, starting?: () => void): Promise<{ branchDeleted: boolean }> {
  const { plan } = attempt
  const current = await previewLinuxCleanup(root, attempt, runner, trust)
  if (current.head !== expected.head || current.stamp !== expected.stamp || !await reserved()) throw new Error(changed)
  // A host check can take time, particularly while checking the distribution registration.
  const final = await previewLinuxCleanup(root, attempt, runner, trust)
  if (final.head !== expected.head || final.stamp !== expected.stamp) throw new Error(changed)
  signal.throwIfAborted()
  starting?.()
  // Leave Git's own check for new files, locks and modifications enabled. No prune or recursive filesystem removal.
  const result = await runner.run({ cwd: root, args: ['worktree', 'remove', '--', plan.path],
    kind: 'write', disableHooks: true, signal, timeoutMs: 120_000 })
  if (!gitSucceeded(result) || await exists(plan.path) || await exists(admin(plan))) {
    throw new Error('Git could not confirm removal. Check the folder and registration in Git → Branches. The branch was kept.')
  }
  let branchDeleted = false
  if (deleteBranch === true && current.head === plan.start && !signal.aborted) {
    try {
      await trustedRoot(root, plan, runner, trust)
      const list = await read(runner, root, ['worktree', 'list', '--porcelain'])
      if (!list.toString().split('\n').includes('branch ' + ref(plan)) && !await exists(plan.path) && !await exists(admin(plan))
        && await sharedTip(root, plan, runner, current.head)) {
        const removed = await runner.run({ cwd: root, args: ['update-ref', '--no-deref', '-d', ref(plan), current.head],
          kind: 'write', disableHooks: true, signal })
        branchDeleted = gitSucceeded(removed)
      }
    } catch { /* The folder is gone. An unverified branch is left alone. */ }
  }
  return { branchDeleted }
}
