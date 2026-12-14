import { lstat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { isLocalFilesystemPath } from './external-targets.js'
import { isInsideFolder } from './file-view.js'
import { enclosingRepository, inspectGitEntry, inspectSessionWorktree, resolveProjectWorktree } from './git-discovery.js'
import { isSameOrInside } from './host-path.js'
import { realPathNative } from './real-path.js'

export async function localReviewFolder(path: string): Promise<string | null> {
  if (path.length > 4096 || !isAbsolute(path) || !isLocalFilesystemPath(path)) return null
  const canonical = await realPathNative(path).catch(() => null)
  return canonical && isLocalFilesystemPath(canonical) ? canonical : null
}

export async function nonGitWorkspace(path: string): Promise<boolean> {
  const repo = await enclosingRepository(path).catch(() => null)
  return repo?.kind === 'none' || repo?.kind === 'too-broad'
}

/** Both paths are canonical. Check directory identities too, including on case-sensitive volumes. */
export async function containsCheckout(workspace: string, checkout: string): Promise<boolean> {
  return checkout !== workspace && isSameOrInside(checkout, workspace) && isInsideFolder(checkout, workspace)
}

async function ordinaryRepository(root: string): Promise<boolean> {
  const git = join(root, '.git')
  if (!(await lstat(git).catch(() => null))?.isDirectory()) return false
  // Only a registered linked checkout may redirect to a separate common directory.
  const redirected = await lstat(join(git, 'commondir')).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT')
  return !redirected && (await inspectGitEntry(root))?.issue === null
}

/** Check just the requested root, without discovering siblings or letting Git search up from an arbitrary subfolder. */
export async function nestedPrCheckout(workspace: string, checkout: string): Promise<boolean> {
  if (!await containsCheckout(workspace, checkout)) return false
  if (await ordinaryRepository(checkout)) return true
  const linked = await inspectSessionWorktree(checkout, main => isSameOrInside(main, workspace))
  if (!linked || !await containsCheckout(workspace, linked.mainRoot) || !await ordinaryRepository(linked.mainRoot)) return false
  return await resolveProjectWorktree(linked.mainRoot, checkout) !== null
}
