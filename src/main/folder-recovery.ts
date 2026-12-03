import { profilePathKey } from './desktop-config.js'
import { hostPath, samePath } from './host-path.js'
import type { SessionFolderMissing } from './types.js'

/**
 * Finding and repairing the folder a saved session would start in when it no longer exists, so the session is never
 * started in some other folder instead. Pure, over injected filesystem checks, so the rules are tested without a disk.
 */

export interface FolderChecks {
  /** Whether the path is an existing folder. */
  isDirectory(path: string): Promise<boolean>
  /** The folder as a usable linked worktree of the project's repository, else null. */
  linkedWorktree(projectPath: string, path: string): Promise<{ root: string } | null>
  /** Why an existing folder is refused as a worktree (a pointer outside local storage, say), when that is known. */
  worktreeIssue(path: string): Promise<string | null>
}

export interface FolderCheckInput {
  profilePath: string
  launchWorktreePath?: string | undefined
  sideChat?: boolean | undefined
  /** For a Copilot session that started in a worktree the desktop made: the folder Copilot resumes it in. */
  recordedCwd?: string | null | undefined
  /** How many saved sessions the workspace holds; a workspace repair applies to all of them. */
  sessions: number
}

/** The folder a session cannot start in, or null when it can start: the workspace folder first, then its worktree. */
export async function sessionFolderProblem(input: FolderCheckInput, checks: FolderChecks): Promise<SessionFolderMissing | null> {
  if (!await checks.isDirectory(input.profilePath)) return { kind: 'workspace', path: input.profilePath, reason: 'missing', sessions: input.sessions }
  // A side chat has its own check and message for its worktree.
  if (input.sideChat) return null
  if (input.launchWorktreePath) {
    const path = input.launchWorktreePath
    if (await checks.linkedWorktree(input.profilePath, path)) return null
    if (!await checks.isDirectory(path)) return { kind: 'worktree', path, reason: 'missing', sessions: 1 }
    return { kind: 'worktree', path, reason: 'unusable', issue: await checks.worktreeIssue(path), sessions: 1 }
  }
  // Copilot resumes in the folder it recorded while that folder exists, and otherwise in the folder it is started in:
  // a gone worktree would quietly become the project folder.
  const recorded = input.recordedCwd
  if (recorded && !samePath(recorded, input.profilePath) && !await checks.isDirectory(recorded)) {
    return { kind: 'folder', path: recorded, reason: 'missing', sessions: 1 }
  }
  return null
}

export interface ReplacementChecks extends FolderChecks {
  /** Whether two existing folders are the same folder on disk, however their names are spelled. */
  sameFolder(left: string, right: string): Promise<boolean>
}

export type ReplacementChoice =
  | { ok: true; kind: 'workspace'; path: string }
  /** `worktree: null` runs the session in the project folder itself. */
  | { ok: true; kind: 'worktree'; worktree: string | null }
  | { ok: false; error: string }

/**
 * Whether `chosen` can replace the missing folder. A workspace folder may be any existing folder that is not another
 * workspace's; a worktree may be the project folder or one of its linked worktrees, and is never created or changed.
 */
export async function validateReplacement(
  problem: Pick<SessionFolderMissing, 'kind'>,
  chosen: string,
  context: { profilePath: string; otherWorkspacePaths: readonly string[] },
  checks: ReplacementChecks,
): Promise<ReplacementChoice> {
  if (!await checks.isDirectory(chosen)) return { ok: false, error: `${chosen} is not a folder that exists.` }
  if (problem.kind === 'workspace') {
    for (const other of context.otherWorkspacePaths) {
      // Workspaces are told apart the way saved settings tell them apart (ignoring case everywhere), else a folder that
      // differs only in case on a case-sensitive disk would replace another workspace when the settings are read again.
      if (profilePathKey(other) === profilePathKey(chosen) || await checks.sameFolder(other, chosen)) {
        return { ok: false, error: `${chosen} is already the folder of another workspace.` }
      }
    }
    return { ok: true, kind: 'workspace', path: chosen }
  }
  if (samePath(chosen, context.profilePath) || await checks.sameFolder(chosen, context.profilePath)) {
    return { ok: true, kind: 'worktree', worktree: null }
  }
  const linked = await checks.linkedWorktree(context.profilePath, chosen)
  if (linked) return { ok: true, kind: 'worktree', worktree: linked.root }
  return { ok: false, error: `${chosen} cannot be used as a worktree of this project. If the worktree moved, run "git worktree repair ${chosen}" in ${context.profilePath} first.` }
}

/** The name a repaired workspace shows: a name that was only the old folder's name follows the folder. */
export function repairedWorkspaceName(name: string, oldPath: string, newPath: string): string {
  return name === (hostPath.basename(oldPath) || oldPath) ? hostPath.basename(newPath) || newPath : name
}

/** Where the folder picker opens: the nearest folder above the missing one that still exists. */
export async function nearestExistingParent(path: string, isDirectory: (path: string) => Promise<boolean>): Promise<string | undefined> {
  let current = hostPath.dirname(path)
  for (let depth = 0; depth < 32; depth += 1) {
    if (await isDirectory(current)) return current
    const parent = hostPath.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
  return undefined
}
