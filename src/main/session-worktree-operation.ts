import { lstat, readdir } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { isLocalFilesystemPath } from './external-targets.js'
import { inspectGitEntry, readWorktreeAdminLine, sameFolder } from './git-discovery.js'
import { gitSucceeded, type GitRunOptions, type GitRunResult } from './git-runner.js'
import { caseInsensitivePaths } from './host-path.js'
import { realPathNative } from './real-path.js'

export type RunGit = (options: GitRunOptions) => Promise<GitRunResult>

export interface WorktreeRegistration {
  gitDir: string
  commonDir: string
  checkoutId: string
  adminId: string
  commonId: string
}

interface Target {
  path: string
  mainPath: string
  branch: string | null
  head: string
  registration: WorktreeRegistration
}

// These belong to the linked checkout. REBASE_HEAD and AUTO_MERGE can outlive a completed operation.
const operations = {
  'rebase-merge': 'rebase',
  'rebase-apply': 'rebase or patch application',
  MERGE_HEAD: 'merge',
  MERGE_AUTOSTASH: 'merge',
  CHERRY_PICK_HEAD: 'cherry-pick',
  REVERT_HEAD: 'revert',
  sequencer: 'cherry-pick or revert sequence',
  BISECT_LOG: 'bisect',
  BISECT_START: 'bisect',
  BISECT_HEAD: 'bisect',
} as const

export type WorktreeOperation = 'idle' | 'unknown' | 'busy' | 'locked' | typeof operations[keyof typeof operations]

export function keepReason(operation: Exclude<WorktreeOperation, 'idle'>): string {
  switch (operation) {
    case 'unknown': return 'Desktop could not verify the Git operation state. Check the checkout and run git status before removing it.'
    case 'busy': return 'Git files are locked. Wait for Git to finish and check git status before removing this worktree.'
    case 'locked': return 'The worktree is locked. Check the lock in Git → Branches before removing it.'
    default: return `Git may have an unfinished ${operation}. Run git status here and finish or abort the operation before removing this worktree.`
  }
}

export async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function directoryId(path: string): Promise<string> {
  const info = await lstat(path, { bigint: true })
  if (!info.isDirectory() || !info.ino || !sameFolder(path, await realPathNative(path))) throw new Error('Cannot verify the Git directory.')
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`
}

/** Resolve lexically so the same backpointer can be verified after the checkout has moved to trash. */
async function readWorktreePointer(directory: string, file: '.git' | 'commondir' | 'gitdir'): Promise<string | null> {
  const line = await readWorktreeAdminLine(directory, file)
  if (!line) return null
  const value = file === '.git' ? /^gitdir: (.+)$/.exec(line)?.[1] : line
  if (!value || value.trim() !== value) return null
  const path = resolve(directory, value)
  return isLocalFilesystemPath(path) ? path : null
}

/** Resolve the registration itself. Git can suffix the admin name or store the common directory separately. */
export async function worktreeRegistration(path: string): Promise<WorktreeRegistration | null> {
  if (!isLocalFilesystemPath(path)) return null
  const gitDir = await readWorktreePointer(path, '.git')
  if (!gitDir || basename(dirname(gitDir)) !== 'worktrees') return null
  const commonDir = dirname(dirname(gitDir))
  const [checkoutId, adminId, commonId] = await Promise.all([directoryId(path), directoryId(gitDir), directoryId(commonDir)])
  const registration = { gitDir, commonDir, checkoutId, adminId, commonId }
  if (!await pointersMatch(path, registration) || (await inspectGitEntry(path))?.issue !== null) return null
  return registration
}

async function pointersMatch(path: string, { gitDir, commonDir }: WorktreeRegistration): Promise<boolean> {
  const [common, back] = await Promise.all([readWorktreePointer(gitDir, 'commondir'), readWorktreePointer(gitDir, 'gitdir')])
  return !!common && sameFolder(common, commonDir) && !!back && sameFolder(back, join(path, '.git'))
}

export function sameRegistration(a: WorktreeRegistration, b: WorktreeRegistration): boolean {
  return sameFolder(a.gitDir, b.gitDir) && sameFolder(a.commonDir, b.commonDir)
    && a.adminId === b.adminId && a.commonId === b.commonId && a.checkoutId === b.checkoutId
}

/** The main checkout's own index, HEAD and operation markers have no bearing on a different checkout. */
async function sharedLock({ branch, registration: { gitDir, commonDir } }: Target): Promise<boolean> {
  const paths = [gitDir + '.lock', join(commonDir, 'packed-refs.lock'), join(commonDir, 'packed-refs.new'),
    join(commonDir, 'config.lock'), join(commonDir, 'reftable', 'tables.list.lock')]
  // On reftable, refs/heads is a sentinel file. Looking beneath it fails with ENOTDIR on Unix.
  if (branch && !await exists(join(commonDir, 'reftable', 'tables.list'))) {
    const parts = branch.split('/')
    if (parts.some(part => !part || part.startsWith('.') || /[\\:]/.test(part))) throw new Error('Invalid branch name')
    paths.push(join(commonDir, 'refs', 'heads', ...parts) + '.lock')
  }
  return (await Promise.all(paths.map(exists))).some(Boolean)
}

/** Reftable keeps some operation refs out of the filesystem. Match exact root refs, never branches of the same name. */
async function reftableOperation(target: Target, runGit: RunGit, signal?: AbortSignal): Promise<WorktreeOperation> {
  const { gitDir } = target.registration
  if (await exists(join(gitDir, 'reftable', 'tables.list.lock'))) return 'busy'
  const result = await runGit({ cwd: target.mainPath, kind: 'read', disableHooks: true, signal,
    args: ['--git-dir', gitDir, 'for-each-ref', '--include-root-refs', '--format=%(refname)%00%(objectname)%00%(symref)',
      'HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'MERGE_HEAD', 'MERGE_AUTOSTASH', 'BISECT_HEAD', 'refs/bisect'] })
  if (!gitSucceeded(result) || result.stderr.trim()) return 'unknown'
  const expected = `HEAD\0${target.head}\0${target.branch ? 'refs/heads/' + target.branch : ''}`
  const lines = result.stdout.toString().split(/\r?\n/)
  if (lines.pop() !== '' || !lines.includes(expected)) return 'unknown'
  for (const line of lines) {
    if (line === expected) continue
    const name = line.split('\0', 1)[0]!
    if (name.startsWith('refs/bisect/')) return 'bisect'
    return Object.hasOwn(operations, name) ? operations[name as keyof typeof operations] : 'unknown'
  }
  return 'idle'
}

/** Inspect again at each mutation boundary. After trash only the registration and the shared repository remain. */
export async function worktreeOperation(target: Target, runGit: RunGit, signal?: AbortSignal, trashed = false): Promise<WorktreeOperation> {
  const { path, registration } = target
  const { gitDir, commonDir } = registration
  try {
    if (signal?.aborted) return 'unknown'
    if (trashed) {
      if (await exists(path) || await directoryId(gitDir) !== registration.adminId || await directoryId(commonDir) !== registration.commonId
        || !await pointersMatch(path, registration)) return 'unknown'
    } else {
      const current = await worktreeRegistration(path)
      if (!current || !sameRegistration(registration, current)) return 'unknown'
    }
    if (await exists(join(commonDir, 'reftable')) || await exists(join(gitDir, 'reftable'))) {
      const operation = await reftableOperation(target, runGit, signal)
      if (operation !== 'idle') return operation
    } else {
      const expected = target.branch ? 'ref: refs/heads/' + target.branch : target.head
      if (await readWorktreeAdminLine(gitDir, 'HEAD') !== expected) return 'unknown'
    }
    const bisect = join(gitDir, 'refs', 'bisect')
    if (await exists(bisect) && (await readdir(bisect)).length) return 'bisect'
    const busy = await sharedLock(target)
    const names = await readdir(gitDir)
    const has = (name: string) => caseInsensitivePaths ? names.some(n => n.toLowerCase() === name.toLowerCase()) : names.includes(name)
    for (const [marker, operation] of Object.entries(operations)) if (has(marker)) return operation
    if (has('locked')) return 'locked'
    if (busy || names.some(name => name.toLowerCase().endsWith('.lock'))) return 'busy'
    return signal?.aborted || !has('HEAD') || (trashed && await exists(path)) ? 'unknown' : 'idle'
  } catch { return 'unknown' }
}

/** Git has removed the registration. Any replacement, lock or failed check stops further cleanup. */
export async function branchCleanupAllowed(target: Target): Promise<boolean> {
  const { gitDir, commonDir, commonId } = target.registration
  return await directoryId(commonDir) === commonId && !await exists(target.path) && !await exists(gitDir) && !await sharedLock(target)
}
