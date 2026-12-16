// Desktop-side only. A guest supplies a repository identity, never a Windows checkout or fetch argument.
import type { GitRunner } from './git-runner.js'
import type { GitTrustStore } from './git-trust.js'
import { isLocalFilesystemPath } from './external-targets.js'
import { ensureOriginBranchCommit, projectCredentialSettings } from './pr-review-launch.js'
import { readReviewRepo, fullCommit, validRevision, type WslRevision } from './wsl-review-repo.js'

export interface WslCheckout {
  id: string
  project: string
  repository: string
  origin: string
}

interface CheckoutOptions {
  runner: GitRunner
  trust: Pick<GitTrustStore, 'isTrusted' | 'areIncludesApproved'>
  projects: () => readonly { id: string; path: string }[]
  current: () => boolean
}

async function local(options: CheckoutOptions, id: string, repository: string): Promise<WslCheckout | null> {
  const path = options.projects().find(entry => entry.id === id)?.path
  if (!path || !isLocalFilesystemPath(path) || !options.current()) return null
  const repo = await readReviewRepo(path, options.runner, options.trust).catch(() => null)
  if (!repo || repo.revision.repository !== repository || !options.current()) return null
  const credentials = await projectCredentialSettings(options.runner, repo.root).catch(() => null)
  if (!credentials || credentials.length || !options.current()) return null
  return { id, project: repo.root, origin: repo.origin, repository }
}

export async function chooseWslCheckout(options: CheckoutOptions, revision: WslRevision,
  approve: (candidate: WslCheckout) => Promise<boolean>): Promise<WslCheckout | null> {
  if (!validRevision(revision)) return null
  for (const entry of options.projects()) {
    const candidate = await local(options, entry.id, revision.repository)
    if (candidate && options.current() && await approve(candidate) && options.current()) return candidate
  }
  return null
}

/** Only fetch branch refs from the independently resolved and approved local origin. Check before
 * and after the asynchronous fetch so a removed workspace or changed remote invalidates the choice. */
export async function pinWslReview(options: CheckoutOptions, approved: WslCheckout, commits: readonly string[]): Promise<boolean> {
  if (!commits.length || !commits.every(fullCommit)) return false
  const matches = async () => {
    if (!options.current()) return false
    const repo = await local(options, approved.id, approved.repository)
    return options.current() && !!repo && repo.project === approved.project && repo.origin === approved.origin
  }
  try {
    for (const sha of new Set(commits)) {
      if (!await matches()) return false
      await ensureOriginBranchCommit(options.runner, approved.project, [], approved.origin, sha, { isCancelled: () => !options.current() })
    }
    return await matches()
  } catch { return false }
}
