import { isUtf8 } from 'node:buffer'
import { lstat } from 'node:fs/promises'
import { hostPath, TRASH_NAME } from './host-path.js'
import { realPathNative } from './real-path.js'
import { gitSucceeded, type GitRunResult } from './git-runner.js'
import { parseWorktrees, type GitWorktreeEntry } from './git-parse.js'
import { sameFolder } from './git-discovery.js'
import { isLocalFilesystemPath } from './external-targets.js'
import {
  branchCleanupAllowed, keepReason, sameRegistration, worktreeOperation, worktreeRegistration,
  type RunGit, type WorktreeOperation, type WorktreeRegistration,
} from './session-worktree-operation.js'

/** What happens to the worktree the desktop made for a session when that session's tab is closed. */
export const WORKTREE_CLEANUP_MODES = ['safe', 'ask', 'keep'] as const
export type WorktreeCleanupMode = (typeof WORKTREE_CLEANUP_MODES)[number]
export const DEFAULT_WORKTREE_CLEANUP: WorktreeCleanupMode = 'safe'

export function isWorktreeCleanupMode(value: unknown): value is WorktreeCleanupMode {
  return WORKTREE_CLEANUP_MODES.includes(value as WorktreeCleanupMode)
}

/** The worktree and branch name the desktop gives a new session's worktree (`worktreeNameFor`). */
export const DESKTOP_WORKTREE_NAME = /^desktop-[a-z0-9-]+-[0-9a-f]{6}$/

/** Whether a folder is where the desktop creates a session worktree: `<main checkout>.worktrees\desktop-<title>-<6 hex>`. */
export function isDesktopWorktreeFolder(path: string): boolean {
  if (!hostPath.isAbsolute(path) || !isLocalFilesystemPath(path)) return false
  const trimmed = hostPath.resolve(path)
  return DESKTOP_WORKTREE_NAME.test(hostPath.basename(trimmed)) && hostPath.basename(hostPath.dirname(trimmed)).toLowerCase().endsWith('.worktrees')
}

export interface DesktopWorktreeState {
  /** The worktree folder, as git lists it. */
  path: string
  /** Its folder name, which is also the name of the branch the desktop created with it. */
  name: string
  /** The main checkout; git runs there, never inside the folder being removed. */
  mainPath: string
  /** The checked-out branch, or null when HEAD is detached. */
  branch: string | null
  head: string
  locked: boolean
  operation: WorktreeOperation
  registration: WorktreeRegistration
  /** Changed, staged and untracked files. Files Git ignores do not count. */
  changes: number
  /** Commits on HEAD that no other local or remote-tracking branch has. */
  uniqueCommits: number
}

function complete(result: GitRunResult): boolean {
  return gitSucceeded(result) && !result.stderr.trim()
}

/** Read all registrations, including prunable entries and those beyond the Git panel's display limit. */
async function worktrees(cwd: string, runGit: RunGit, signal?: AbortSignal): Promise<GitWorktreeEntry[]> {
  const args = ['worktree', 'list', '--porcelain']
  let result = await runGit({ cwd, args: [...args, '-z'], kind: 'read', signal })
  const legacy = result.exitCode === 129 && !result.cancelled && !result.timedOut && !result.stdoutTruncated
  if (legacy) result = await runGit({ cwd, args, kind: 'read', signal })
  const output = result.stdout.toString('utf8')
  if (!complete(result) || !isUtf8(result.stdout) || (legacy ? !output.endsWith('\n\n') : !output.endsWith('\0\0') || /[\r\n]/.test(output))) {
    throw new Error('Incomplete worktree list')
  }
  const text = output.replaceAll('\0', '\n')
  const records = text.slice(0, -2).split('\n\n')
  const entries = parseWorktrees(text, Infinity)
  if (records.length !== entries.length || entries.some((entry, i) => !records[i]?.startsWith('worktree ')
    || !hostPath.isAbsolute(entry.path) || (!entry.bare && (!entry.head || !!entry.branch === entry.detached)))) {
    throw new Error('Invalid worktree list')
  }
  return entries
}

/** Null for an ineligible or missing folder. A failed inspection of an existing candidate must never authorize removal. */
export async function inspectDesktopWorktree(path: string, runGit: RunGit, signal?: AbortSignal): Promise<DesktopWorktreeState | null> {
  if (!isDesktopWorktreeFolder(path)) return null
  const real = await realPathNative(path).catch(() => null)
  if (!real || !isDesktopWorktreeFolder(real)) return null
  const registration = await worktreeRegistration(real).catch(() => null)
  if (!registration) return null
  const entries = await worktrees(real, runGit, signal).catch(() => null)
  if (!entries) return null
  const main = entries[0]
  const [entry, duplicate] = entries.filter(item => sameFolder(item.path, real))
  if (!main || !entry || entry === main || duplicate || entry.bare || entry.prunable !== null || !entry.head
    || (!entry.branch && !entry.detached) || !isLocalFilesystemPath(main.path)) return null
  // A bare or separate Git directory is itself the first listed path.
  if (!sameFolder(main.path, registration.commonDir) && !sameFolder(hostPath.join(main.path, '.git'), registration.commonDir)) return null
  const status = await runGit({ cwd: entry.path, args: ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], kind: 'read', signal })
  if (!gitSucceeded(status) || (status.stdout.length && status.stdout.at(-1) !== 0)) return null
  const changes = status.stdout.toString('utf8').split('\0').filter(record => record !== '').length
  // Commits only this worktree's branch (or detached HEAD) has. Its own branch is left out of the comparison, and so is
  // every ref that is not a branch: a commit reachable from a tag alone still counts as unique.
  const exclude = entry.branch === null ? [] : [`--exclude=${entry.branch}`]
  const unique = await runGit({ cwd: main.path, args: ['rev-list', '--count', entry.head, '--not', ...exclude, '--branches', '--remotes'], kind: 'read', signal })
  const count = unique.stdout.toString('utf8').trim()
  if (!complete(unique) || !/^\d+$/.test(count) || !Number.isSafeInteger(Number(count))) return null
  const state = {
    path: entry.path, name: hostPath.basename(hostPath.resolve(entry.path)), mainPath: main.path, branch: entry.branch, head: entry.head,
    locked: entry.locked !== null, changes, uniqueCommits: Number(count), registration,
  }
  // A branch sharing an operation ref's name can make status warn. Keep the specific reason when known,
  // but never let status with a warning qualify a checkout for removal.
  const operation = await worktreeOperation(state, runGit, signal)
  return { ...state, operation: operation === 'idle' && status.stderr.trim() ? 'unknown' : operation }
}

/** A prompt describes this specific checkout, including which commits and branch would survive. */
export function sameCleanupPreview(preview: DesktopWorktreeState, current: DesktopWorktreeState): boolean {
  return sameFolder(preview.path, current.path) && sameFolder(preview.mainPath, current.mainPath)
    && sameRegistration(preview.registration, current.registration) && preview.head === current.head && preview.branch === current.branch
    && preview.changes === current.changes && preview.uniqueCommits === current.uniqueCommits
    && !preview.locked && !current.locked && preview.operation === 'idle' && current.operation === 'idle'
}

/** The branch the desktop created with the worktree, while the worktree still has it checked out. Other branches are kept. */
function ownBranch(state: DesktopWorktreeState): string | null {
  return state.branch === state.name && DESKTOP_WORKTREE_NAME.test(state.branch) ? state.branch : null
}

/** Removing the worktree loses nothing: it has no changes, and any commit only it has stays on a branch that is kept. */
export function removalIsSafe(state: DesktopWorktreeState): boolean {
  return !state.locked && state.operation === 'idle' && state.changes === 0 && (state.branch !== null || state.uniqueCommits === 0)
}

/** Whether removal also deletes the worktree's branch: only the desktop's own branch, and only when no commit is only there. */
export function removalDeletesBranch(state: DesktopWorktreeState): boolean {
  return !state.locked && state.operation === 'idle' && ownBranch(state) !== null && state.uniqueCommits === 0
}

export type WorktreeCleanupDecision = 'remove' | 'ask' | 'keep'

export function worktreeCleanupDecision(mode: WorktreeCleanupMode, state: DesktopWorktreeState): WorktreeCleanupDecision {
  if (mode === 'keep' || state.locked || state.operation !== 'idle') return 'keep'
  if (mode === 'ask') return 'ask'
  return removalIsSafe(state) ? 'remove' : 'ask'
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`

/** The confirmation shown before a worktree is removed: what goes, and what is kept. */
export function worktreeCleanupPrompt(state: DesktopWorktreeState): { title: string; detail: string } {
  const lines = [`${state.path} will be deleted, including files Git ignores there (build output, node_modules, local .env files).`]
  if (state.changes > 0) lines.push(`It has ${plural(state.changes, 'uncommitted change')}. The folder goes to the ${TRASH_NAME}, so they can be restored from there.`)
  const branch = ownBranch(state)
  if (state.branch === null) {
    if (state.uniqueCommits > 0) lines.push(`Its detached HEAD has ${plural(state.uniqueCommits, 'commit')} that no branch has. They will be hard to find once the worktree is gone.`)
  } else if (branch && state.uniqueCommits === 0) {
    lines.push(`Its branch "${branch}" has no commits that another branch does not have, so it is deleted too.`)
  } else {
    lines.push(`Its branch "${state.branch}" is kept${state.uniqueCommits > 0 ? `, with ${plural(state.uniqueCommits, 'commit')} no other branch has` : ''}.`)
  }
  return { title: `Remove worktree "${state.name}"?`, detail: lines.join('\n\n') }
}

export interface RemoveWorktreeOptions {
  /** Moves a folder to the Recycle Bin. Used when the worktree has changes, so nothing is deleted outright. */
  trash: (path: string) => Promise<void>
  signal?: AbortSignal
}

export interface RemoveWorktreeResult {
  branchDeleted: boolean
  warning?: string
}

/** Only thrown before the first mutation. Later errors must describe what may already have changed. */
export class WorktreeKeptError extends Error {}

/** A failed remove can still unregister the worktree and delete some of its files. Check each independently. */
async function removalFailureSummary(state: DesktopWorktreeState, runGit: RunGit, signal?: AbortSignal): Promise<string> {
  const path = await lstat(state.path).then(
    entry => entry.isDirectory() ? 'The folder remains.' : 'Another entry occupies the path.',
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? 'The path is missing.' : 'The path could not be checked.',
  )
  let registration = 'Git registration is unknown.'
  try {
    const list = await runGit({ cwd: state.mainPath, args: ['worktree', 'list', '--porcelain', '-z'],
      kind: 'read', disableHooks: true, timeoutMs: 5000, signal })
    const output = list.stdout.toString('utf8')
    if (gitSucceeded(list) && output.endsWith('\0\0')) {
      // Include prunable entries and scan beyond the display limit in parseWorktrees.
      const paths = output.slice(0, -2).split('\0\0').map(record =>
        record.startsWith('worktree ') ? record.slice(9).split('\0', 1)[0] : undefined)
      if (paths.every(p => p && hostPath.isAbsolute(p)) && paths[0] && sameFolder(paths[0], state.mainPath)) {
        registration = paths.some(p => p && sameFolder(p, state.path))
          ? 'Git still lists the worktree.' : 'Git no longer lists the worktree.'
      }
    }
  } catch { /* Preserve the removal error even if Git cannot start again. */ }
  const warning = state.changes > 0 ? `Check the ${TRASH_NAME} for the folder and restore it to its original location before resuming work.` : 'Some files may have been deleted.'
  return `${registration} ${path} ${warning} Branch cleanup was skipped.`
}

/**
 * Remove a session worktree that `inspectDesktopWorktree` described. A clean one is removed by git, which refuses if it has
 * changed since; one with changes goes to the Recycle Bin and git forgets it. Its branch is deleted only when
 * `removalDeletesBranch` says so, and only if it still points at the commit that was checked.
 */
export async function removeDesktopWorktree(state: DesktopWorktreeState, runGit: RunGit, options: RemoveWorktreeOptions): Promise<RemoveWorktreeResult> {
  if (state.locked) throw new WorktreeKeptError(`Worktree ${state.name} is locked`)
  if (!hostPath.isAbsolute(state.path) || state.path.endsWith('/') || state.path.endsWith(hostPath.sep) || state.path.includes('\0')) {
    throw new Error(`Invalid worktree path: ${state.path}`)
  }
  // Neither trash nor Git's non-forced remove reliably refuses a clean-looking paused operation.
  const operation = state.operation === 'idle' ? await worktreeOperation(state, runGit, options.signal) : state.operation
  if (operation !== 'idle') throw new WorktreeKeptError(keepReason(operation))
  if (state.changes > 0) {
    await options.trash(state.path)
    // Do not let Git remove a replacement at the same path, even a dangling symlink.
    const replacement = await lstat(state.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (replacement) throw new Error(`Worktree path still exists after moving to the ${TRASH_NAME}: ${state.path}. Branch cleanup was skipped.`)
  }
  // Git can unregister a missing worktree by path. Pruning here would also forget unrelated offline checkouts.
  try {
    if (state.changes > 0) {
      const entries = await worktrees(state.mainPath, runGit, options.signal)
      const [current, duplicate] = entries.filter(entry => sameFolder(entry.path, state.path))
      if (!current || duplicate || current.head !== state.head || current.branch !== state.branch || current.locked !== null
        || !sameFolder(entries[0]!.path, state.mainPath)) throw new Error('The worktree registration changed after trash.')
      const remaining = await worktreeOperation(state, runGit, options.signal, true)
      if (remaining !== 'idle') throw new Error(keepReason(remaining))
    }
    const result = await runGit({ cwd: state.mainPath, args: ['worktree', 'remove', '--', state.path],
      kind: 'write', disableHooks: true, signal: options.signal, timeoutMs: 120_000 })
    if (!gitSucceeded(result)) {
      throw new Error(result.cancelled ? 'cancelled' : result.timedOut ? 'timed out' : result.stderr.trim().slice(-2000) || 'Git failed')
    }
  } catch (error) {
    const summary = await removalFailureSummary(state, runGit, options.signal)
    throw new Error(`${summary} Could not remove worktree ${state.name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  const branch = ownBranch(state)
  if (!branch || !removalDeletesBranch(state)) return { branchDeleted: false }
  return cleanUpBranch(state, branch, runGit, options.signal)
}

function absent(result: GitRunResult): boolean {
  return result.exitCode === 1 && !result.cancelled && !result.timedOut && !result.stdoutTruncated && !result.stdout.length && !result.stderr.trim()
}

/** The checkout is gone. A branch may have moved, lost its last other reference or been checked out elsewhere. */
async function cleanUpBranch(state: DesktopWorktreeState, branch: string, runGit: RunGit, signal?: AbortSignal): Promise<RemoveWorktreeResult> {
  const ref = 'refs/heads/' + branch
  const run = (args: string[], kind: 'read' | 'write' = 'read') => runGit({ cwd: state.mainPath, args, kind, disableHooks: true, signal })
  const skipped = { branchDeleted: false, warning: `Check branch "${branch}". Desktop could not safely complete branch cleanup.` }
  const settings = { branchDeleted: true, warning: `The branch was deleted. Check its remaining Git settings under branch.${branch}.` }
  let branchDeleted = false
  try {
    const refs = await run(['for-each-ref', '--contains=' + state.head, '--format=%(refname)%00%(objectname)%00%(symref)', 'refs/heads', 'refs/remotes'])
    if (!complete(refs)) return skipped
    let own = false, other = false
    for (const line of refs.stdout.toString().split(/\r?\n/)) {
      const [name, oid, symbolic] = line.split('\0')
      if (!name || !oid || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(oid) || symbolic !== '') continue
      if (name === ref) own = oid === state.head
      else if (name.startsWith('refs/heads/') || name.startsWith('refs/remotes/')) other = true
    }
    if (!own || !other) return skipped
    const entries = await worktrees(state.mainPath, runGit, signal)
    if (!sameFolder(entries[0]!.path, state.mainPath) || entries.some(entry => sameFolder(entry.path, state.path) || entry.branch === branch)
      || signal?.aborted || !await branchCleanupAllowed(state)) return skipped
    const deleted = await run(['update-ref', '--no-deref', '-d', ref, state.head], 'write')
    if (!gitSucceeded(deleted)) return skipped
    branchDeleted = true

    // A missing section is normal. Do not strip settings from a branch someone has just recreated.
    const section = await run(['config', '--local', '--name-only', '--get-regexp', `^branch\\.${branch}\\.`])
    if (absent(section)) return { branchDeleted }
    if (!complete(section) || !absent(await run(['show-ref', '--verify', '--quiet', ref]))
      || signal?.aborted || !await branchCleanupAllowed(state)) return settings
    const removed = await run(['config', '--local', '--remove-section', `branch.${branch}`], 'write')
    return gitSucceeded(removed) ? { branchDeleted } : settings
  } catch { return branchDeleted ? settings : skipped }
}
