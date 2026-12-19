// Desktop-side only. A guest supplies a repository identity, never a Windows checkout or fetch argument.
import type { GitRunner } from './git-runner.js'
import type { GitTrustStore } from './git-trust.js'
import { isLocalFilesystemPath } from './external-targets.js'
import { ensureOriginBranchCommit, isOnOriginBranch, projectCredentialSettings } from './pr-review-launch.js'
import { bitbucketUsernameOrigin, readReviewRepo, fullCommit, reviewProblem, validRevision, type WslRevision } from './wsl-review-repo.js'

export interface WslCheckout {
  id: string
  project: string
  repository: string
  origin: string
  privateHistory: boolean
  /** A quiet meeting may only use a commit already on a local origin tracking branch. */
  localCommit?: string
}

interface CheckoutOptions {
  meeting?: boolean
  runner: GitRunner
  trust: Pick<GitTrustStore, 'isTrusted' | 'areIncludesApproved'>
  projects: () => readonly { id: string; path: string }[]
  current: () => boolean
}

// Report the strongest evidence across workspaces. We cannot tell if an untrusted
// workspace matches without reading its origin, so do not claim that it does.
const problems = ['no-project', 'root', 'git', 'head', 'mismatch', 'origin', 'trust', 'credentials', 'declined'] as const
type CandidateProblem = typeof problems[number]
export type CheckoutProblem = CandidateProblem | 'changed' | 'commit' | 'cancelled' | 'ambiguous'

export function checkoutHelp(problem: CheckoutProblem): string {
  switch (problem) {
    case 'no-project': return 'Open the matching Windows clone as a local project in Desktop.'
    case 'root': return 'Open the root of the Windows Git repository as a local project in Desktop.'
    case 'git': return 'Desktop could not read a Windows project with Git. Check Git for Windows and open the clone in Desktop.'
    case 'head': return 'A Windows project has no readable HEAD. Check out a commit in the matching Windows clone.'
    case 'mismatch': return 'No Windows project matched the WSL origin. Open the same repository and check the host, port and repository path on both sides.'
    case 'origin': return 'No matching clone was found. Check Windows projects for missing, duplicate or unsupported origins. Set one HTTPS or SSH origin without a password.'
    case 'trust': return 'No trusted match was found. Review the Git settings of the matching Windows project in its Git panel.'
    case 'credentials': return 'The matching Windows clone has credential settings Desktop cannot safely use. Check remote URLs, headers and helpers. Store credentials outside the project.'
    case 'declined': return 'You declined the matching Windows checkout. To review code, start again and allow that checkout.'
    case 'changed': return 'The approved Windows project or its Git settings changed. Check the clone and start again.'
    case 'commit': return 'Desktop could not verify the WSL commit on an origin branch. Push it to an origin branch, check Windows Git access and fetch the branch in the matching clone.'
    case 'cancelled': return 'This session ended.'
    case 'ambiguous': return 'Several Windows projects have this origin and commit. Turn on Ask before starting hidden reviewers to choose a project.'
  }
}

/** Worker replies are untrusted. Only known failure codes select Desktop-owned text. */
export function linuxCheckoutHelp(result: unknown): string {
  switch ((result as { problem?: unknown } | null)?.problem) {
    case 'root': return 'Open the root of the Linux Git repository as the WSL workspace.'
    case 'trust': return 'Review the WSL repository settings in the Git panel before including code.'
    case 'origin': return 'The WSL origin is missing, ambiguous or unsupported. Set one HTTPS or SSH origin without a password.'
    case 'head': return 'WSL has no readable HEAD. Check out or create a commit in the Linux repository.'
    default: return 'Desktop could not read the Linux repository. Check Git in this WSL distribution and reopen the workspace.'
  }
}

async function local(options: CheckoutOptions, id: string, repository: string): Promise<WslCheckout | CandidateProblem> {
  const path = options.projects().find(entry => entry.id === id)?.path
  if (!path || !isLocalFilesystemPath(path) || !options.current()) return 'no-project'
  const repo = await readReviewRepo(path, options.runner, options.trust, options.meeting ? { meeting: true } : undefined).catch(reviewProblem)
  if (typeof repo === 'string') return repo
  if (repo.revision.repository !== repository || !options.current()) return 'mismatch'
  const privateHistory = bitbucketUsernameOrigin(repo.origin)
  if (privateHistory && !options.meeting) return 'credentials'
  const credentials = await projectCredentialSettings(options.runner, repo.root, privateHistory ? { origin: repo.origin } : undefined).catch(() => null)
  if (!credentials) return 'git'
  if (credentials.length) return 'credentials'
  return { id, project: repo.root, origin: repo.origin, repository, privateHistory }
}

export async function chooseWslCheckout(options: CheckoutOptions, revision: WslRevision,
  approve: (candidate: WslCheckout) => Promise<boolean>): Promise<WslCheckout | CheckoutProblem> {
  return selectCheckout(options, revision, approve)
}

/** No network fetch or first-match selection. This path is only for a user-submitted review meeting. */
export async function localMeetingCheckout(options: CheckoutOptions, revision: WslRevision): Promise<WslCheckout | CheckoutProblem> {
  return selectCheckout({ ...options, meeting: true }, revision, null)
}

async function selectCheckout(options: CheckoutOptions, revision: WslRevision,
  approve: ((candidate: WslCheckout) => Promise<boolean>) | null): Promise<WslCheckout | CheckoutProblem> {
  if (!validRevision(revision, options.meeting)) return 'mismatch'
  let reason: CandidateProblem = 'no-project'
  let matched = false
  let selected: WslCheckout | undefined
  for (const entry of options.projects()) {
    if (!options.current()) return 'cancelled'
    const candidate = await local(options, entry.id, revision.repository)
    if (!options.current()) return 'cancelled'
    if (typeof candidate === 'string') {
      if (problems.indexOf(candidate) > problems.indexOf(reason)) reason = candidate
    } else if (approve) {
      if (await approve(candidate)) return options.current() ? candidate : 'cancelled'
      reason = 'declined'
    } else {
      matched = true
      if (!await isOnOriginBranch(options.runner, candidate.project, [], revision.head)) continue
      if (selected) return 'ambiguous'
      selected = { ...candidate, localCommit: revision.head }
    }
  }
  if (!options.current()) return 'cancelled'
  if (selected) return await sameWslCheckout(options, selected) ? selected : 'changed'
  return matched ? 'commit' : reason
}

export async function sameWslCheckout(options: CheckoutOptions, approved: WslCheckout): Promise<boolean> {
  if (!options.current()) return false
  const repo = await local(options, approved.id, approved.repository)
  return options.current() && typeof repo !== 'string' && repo.project === approved.project && repo.origin === approved.origin
    && repo.privateHistory === approved.privateHistory
    && (!approved.localCommit || await isOnOriginBranch(options.runner, repo.project, [], approved.localCommit) && options.current())
}

/** Only fetch branch refs from the independently resolved and approved local origin. Check before
 * and after the asynchronous fetch so a removed workspace or changed remote invalidates the choice. */
export async function pinWslReview(options: CheckoutOptions, approved: WslCheckout, commits: readonly string[]): Promise<true | CheckoutProblem> {
  if (!commits.length || !commits.every(fullCommit)) return 'commit'
  for (const sha of new Set(commits)) {
    if (!await sameWslCheckout(options, approved)) return 'changed'
    try {
      await ensureOriginBranchCommit(options.runner, approved.project, [], approved.origin, sha, { isCancelled: () => !options.current() })
    } catch { return options.current() ? 'commit' : 'cancelled' }
  }
  return await sameWslCheckout(options, approved) || 'changed'
}
