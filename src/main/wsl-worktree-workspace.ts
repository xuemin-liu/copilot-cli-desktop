import { posix } from 'node:path'
import type { WorkspaceProfile } from './types.js'
import { replaceLaunchSettings } from './workspace-defaults.js'
import { validLinuxRoot } from './wsl-location.js'

/**
 * The folder the Linux worker reports for a new session worktree, or null when Desktop must not open it. The worker made
 * `<main checkout>.worktrees/<name>` and answers with its physical path, so only the last part is known here: a
 * `.worktrees` folder may itself be a link to somewhere else.
 */
export function wslWorktreeFolder(answer: unknown, name: string, workspaceRoot: string): string | null {
  const path = answer && typeof answer === 'object' ? (answer as { path?: unknown }).path : undefined
  return validLinuxRoot(path) && posix.basename(path) === name && path !== workspaceRoot ? path : null
}

/** `<project> · <worktree>`, within the length a workspace name may have. A long project name gives way: the worktree's tells them apart. */
export function worktreeWorkspaceName(projectName: string, worktreeName: string): string {
  const room = 100 - worktreeName.length - ' · '.length
  const project = room > 0 ? projectName.slice(0, room).trim() : ''
  return (project ? `${project} · ${worktreeName}` : worktreeName).slice(0, 100)
}

/**
 * Makes the workspace of a new worktree continue its project: the same launch settings, with what the project pins and
 * what it takes from the Desktop defaults, and the same reviewers. A read-only project must not become a default one
 * by moving to a worktree. Git trust is not carried over: it belongs to a folder, and this is a new one.
 */
export function continueProjectSettings(profile: WorkspaceProfile, source: WorkspaceProfile, worktreeName: string): void {
  const from = structuredClone(source)
  replaceLaunchSettings(profile, from)
  for (const field of ['reviewerOverride', 'reviewerEntries', 'inactiveReviewerEntries', 'prVerificationMode'] as const) {
    if (from[field] === undefined) delete profile[field]
    else Object.assign(profile, { [field]: from[field] })
  }
  profile.name = worktreeWorkspaceName(source.name, worktreeName)
}
