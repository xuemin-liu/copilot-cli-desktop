import { posix } from 'node:path'
import { DESKTOP_WORKTREE_NAME } from './session-worktree-cleanup.js'
import { validLinuxRoot } from './wsl-location.js'
import { linuxFoldersOverlap } from './wsl-worktree-workspace.js'

/** Linux resolves these before the host journals the attempt. The branch and registration both use name. */
export interface WorktreePlan {
  main: string
  path: string
  name: string
  start: string
  /** Stable identity of the workspace and common Git directory. */
  repository: string
}

export interface WorktreeAttempt {
  plan: WorktreePlan
  /** Only a completed add can supply this. An attempted add is never a deletion capability. */
  proof?: string
}

export interface WorktreePreview {
  head: string
  /** Includes device numbers and config for comparison during this operation only. */
  stamp: string
}

export interface WorktreeEvidence {
  directory: boolean
  registration: boolean
  branch: boolean
  locked: boolean
  linked: boolean
  owned: boolean
}

export function validProof(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

export function worktreeOid(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value) && !/^0+$/.test(value)
}

/** A path used in a native prompt must be displayable without escaping or rewriting its contents. */
export function displayableLinuxPath(path: unknown): path is string {
  return validLinuxRoot(path) && path !== '/' && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path)
}

export function validWorktreePlan(value: unknown, root: string): value is WorktreePlan {
  if (!value || typeof value !== 'object') return false
  const { main, path, name, start, repository } = value as WorktreePlan
  return displayableLinuxPath(main) && displayableLinuxPath(path) && displayableLinuxPath(root)
    && !linuxFoldersOverlap(path, root) && !linuxFoldersOverlap(path, main) && !path.split('/').includes('.git')
    && typeof name === 'string' && name.length <= 255 && DESKTOP_WORKTREE_NAME.test(name)
    && posix.basename(path) === name && worktreeOid(start) && validProof(repository)
}

export function sameWorktreePlan(a: WorktreePlan, b: WorktreePlan): boolean {
  return a.main === b.main && a.path === b.path && a.name === b.name && a.start === b.start && a.repository === b.repository
}

export function validEvidence(value: unknown): value is WorktreeEvidence {
  if (!value || typeof value !== 'object') return false
  const evidence = value as WorktreeEvidence
  return (['directory', 'registration', 'branch', 'locked', 'linked', 'owned'] as const).every(key => typeof evidence[key] === 'boolean')
    && (!evidence.owned || evidence.linked) && (!evidence.linked || (evidence.directory && evidence.registration))
}
