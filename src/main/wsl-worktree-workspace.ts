import { posix } from 'node:path'
import type { SessionWorktreeInfo, WorkspaceProfile } from './types.js'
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

/** As many existing worktrees as the new-session dialog lists, and as an answer from Linux may hold. */
export const MAX_LISTED_WSL_WORKTREES = 50

// A Linux name can hold terminal controls, bidi overrides and line separators, which must not reach a label.
const UNSHOWN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u
const UNSHOWN_ALL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu
const LONE_SURROGATE = /[\uD800-\uDFFF]/u

function shownText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && value.trim().length > 0 && !UNSHOWN.test(value) && !LONE_SURROGATE.test(value)
}

/** Whether a folder may be asked for, or accepted, as an existing worktree to open: never the file system root or the workspace itself. */
export function wslWorktreeChoice(path: unknown, workspaceRoot: string): path is string {
  return validLinuxRoot(path) && path !== '/' && path !== workspaceRoot
}

/**
 * The existing worktrees the Linux worker reports, as far as Desktop may show and open them. The answer comes from the
 * distribution, so each entry is checked here again and one that fails is left out, never repaired.
 */
export function wslWorktreeList(answer: unknown, workspaceRoot: string): SessionWorktreeInfo[] {
  if (!Array.isArray(answer)) return []
  const listed = new Map<string, SessionWorktreeInfo>()
  for (const entry of answer.slice(0, MAX_LISTED_WSL_WORKTREES) as unknown[]) {
    if (!entry || typeof entry !== 'object') continue
    const { path, name, branch } = entry as Record<string, unknown>
    if (!wslWorktreeChoice(path, workspaceRoot) || listed.has(path)) continue
    if (!shownText(name, 255) || (branch !== null && !shownText(branch, 1024))) continue
    listed.set(path, { path, name, branch })
  }
  return [...listed.values()]
}

/**
 * The worktree a session was asked to start in, when Linux still answers for exactly that folder. The worker follows
 * links, so a listed folder that has since become a link to another worktree answers with that other folder: Desktop
 * would open a folder the person did not choose, with whatever its workspace allows.
 */
export function wslChosenWorktree(answer: unknown, chosen: string, workspaceRoot: string): SessionWorktreeInfo | null {
  if (!Array.isArray(answer) || answer.length !== 1) return null
  const [only] = wslWorktreeList(answer, workspaceRoot)
  return only && only.path === chosen ? only : null
}

/** What an existing worktree's workspace is named after: its folder, as the person sees it on disk. */
export function worktreeFolderName(path: string): string {
  return posix.basename(path).replace(UNSHOWN_ALL, '').trim() || 'worktree'
}

/** `<project> · <worktree>`, within the length a workspace name may have. A long project name gives way: the worktree's tells them apart. */
export function worktreeWorkspaceName(projectName: string, worktreeName: string): string {
  const room = 100 - worktreeName.length - ' · '.length
  const project = room > 0 ? projectName.slice(0, room).trim() : ''
  return (project ? `${project} · ${worktreeName}` : worktreeName).slice(0, 100)
}

/**
 * Makes the workspace newly opened for a worktree, a new one or an existing one, continue its project: the same launch
 * settings, with what the project pins and what it takes from the Desktop defaults, and the same reviewers. A read-only
 * project must not become a default one by moving to a worktree. Git trust is not carried over: it belongs to a folder,
 * and this workspace's folder is another one.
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
