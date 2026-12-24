import { posix } from 'node:path'
import type { SessionWorktreeInfo } from './types.js'
import { validLinuxRoot } from './wsl-location.js'

/**
 * The folder the Linux worker reports for a new session worktree, or null when Desktop must not start a session in it. The worker made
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

/** Whether a folder may be asked for, or accepted, as a worktree a session runs in: never the file system root or the workspace itself. */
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
 * would run the session, and read files, in a folder the person did not choose.
 */
export function wslChosenWorktree(answer: unknown, chosen: string, workspaceRoot: string): SessionWorktreeInfo | null {
  if (!Array.isArray(answer) || answer.length !== 1) return null
  const [only] = wslWorktreeList(answer, workspaceRoot)
  return only && only.path === chosen ? only : null
}

/**
 * The worktree saved with a WSL tab, as far as it may be shown and asked about again. It is not thereby a worktree: the
 * file can be edited, and the folder can have changed since. Linux confirms it before the tab starts or anything is read.
 */
export function savedWslWorktree(value: unknown, workspaceRoot: string): SessionWorktreeInfo | null {
  return wslWorktreeList([value], workspaceRoot)[0] ?? null
}

/**
 * The session worktree, if any, that holds a Linux folder: the longest one that is the folder or contains it, matched
 * on whole path parts. A worktree may lie inside the workspace folder, so it is asked before the workspace root.
 */
export function wslWorktreeHolding(folder: string, worktrees: readonly string[]): string | null {
  let best: string | null = null
  for (const root of worktrees) {
    if ((folder === root || folder.startsWith(root + '/')) && (best === null || root.length > best.length)) best = root
  }
  return best
}

/** Whether two Linux folders are the same, or one lies inside the other. */
export function linuxFoldersOverlap(one: string, other: string): boolean {
  const inside = (inner: string, outer: string) => inner === outer || outer === '/' || inner.startsWith(outer + '/')
  return inside(one, other) || inside(other, one)
}
