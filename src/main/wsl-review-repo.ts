// Shared by the Linux workspace worker and Desktop. The wire format contains only a credential-free
// repository identity and a revision. No filesystem path, executable or remote to run comes from WSL.
import { enclosingRepository } from './git-discovery.js'
import { CheckoutFailure } from './checkout-failure.js'
import type { GitRunner } from './git-runner.js'
import { scanRepoConfig, type GitTrustStore } from './git-trust.js'

export interface WslRevision {
  repository: string
  head: string
}

export const fullCommit = (value: unknown): value is string => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)

// Validate the original authority, including the separator in "user:@", before URL parsing
// can discard an empty password. A username is still potentially sensitive, even on this host.
const bitbucketUser = /^https:\/\/[a-z0-9._-]{1,64}@bitbucket\.org(?::443)?\//i

export function bitbucketUsernameOrigin(input: string): boolean {
  return bitbucketUser.test(input) && reviewRepository(input, true) !== null
}

/** Compare the actual origin on each machine. Allow Git's common SSH and HTTPS spellings of
 * the same endpoint. Never use this as a fetch URL. */
export function reviewRepository(input: string, meeting = false): string | null {
  if (!input || input.length > 2048 || /[\s\\?#%]/.test(input) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(input)) return null
  const scp = /^git@([a-z0-9.-]+):([^:].*)$/i.exec(input)
  const raw = scp ? 'ssh://git@' + scp[1] + '/' + scp[2] : input
  if (!/^(?:https?|ssh):\/\/(?:[\w.-]{1,64}@)?[a-z0-9.-]+(?::\d+)?\/[\w.-]+(?:\/[\w.-]+)+\/?$/i.test(raw)) return null
  try {
    const url = new URL(raw)
    const ssh = url.protocol === 'ssh:'
    if (!url.hostname || url.password || (url.username && !(ssh && url.username === 'git') && !(meeting && bitbucketUser.test(raw)))) return null
    const path = url.pathname.replace(/\/$/, '').replace(/\.git$/i, '')
    if (!path || path.endsWith('/') || path.split('/').some(item => item === '.' || item === '..')) return null
    // Bitbucket Cloud documents ssh.bitbucket.org on 22 and altssh.bitbucket.org on 443.
    // An SSH-only hostname on a different port or transport must not fall through as HTTPS.
    const host = url.hostname.toLowerCase()
    if (meeting && (host === 'bitbucket.org' || host === 'ssh.bitbucket.org' || host === 'altssh.bitbucket.org')) {
      if (scp && !input.startsWith('git@')) return null
      if (!/^\/[\w.-]+\/[\w.-]+$/.test(path) || /\.git$/i.test(path)) return null
      const https = host === 'bitbucket.org' && url.protocol === 'https:' && !url.port
      const git = ssh && url.username === 'git' && (host === 'altssh.bitbucket.org' ? url.port === '443' : !url.port || url.port === '22')
      return https || git ? 'https://bitbucket.org' + path : null
    }
    const origin = ssh && (!url.port || url.port === '22') ? 'https://' + url.hostname : url.protocol + '//' + url.host
    return origin + (url.hostname === 'github.com' ? path.toLowerCase() : path)
  } catch { return null }
}

export type ReviewProblem = 'root' | 'trust' | 'origin' | 'head' | 'git'

export class ReviewRepoError extends Error {
  constructor(readonly problem: ReviewProblem) { super(problem) }
}

export function reviewProblem(error: unknown): ReviewProblem {
  return error instanceof ReviewRepoError ? error.problem : 'git'
}

export function validRevision(value: unknown, meeting = false): value is WslRevision {
  const rev = value as WslRevision | null
  return !!rev && typeof rev.repository === 'string' && reviewRepository(rev.repository, meeting) === rev.repository && fullCommit(rev.head)
}

function unavailable(error: unknown): string {
  if (error instanceof CheckoutFailure) throw error
  return ''
}

export async function readReviewRepo(folder: string, runner: Pick<GitRunner, 'run'>, trust: Pick<GitTrustStore, 'isTrusted' | 'areIncludesApproved'>,
  purpose?: string | { meeting: true } | { code: true }): Promise<{ revision: WslRevision; origin: string; root: string }> {
  const repository = await enclosingRepository(folder)
  if (repository.kind !== 'found' || repository.issue || repository.root !== repository.folder) {
    throw new ReviewRepoError('root')
  }
  const root = repository.root
  const scan = await scanRepoConfig(runner, root, undefined, trust)
  if (scan.items.length && !await trust.isTrusted(root, scan.hash)) throw new ReviewRepoError('trust')
  const git = async (args: string[]) => {
    const result = await runner.run({ cwd: root, args, kind: 'read', disableHooks: true, timeoutMs: 15_000, maxStdoutBytes: 16_384 })
    if (result.exitCode !== 0 || result.stdoutTruncated) throw new Error('Could not read the project revision and origin.')
    return result.stdout.toString('utf8').replace(/\r?\n$/, '')
  }
  const origin = await git(['remote', 'get-url', '--all', 'origin']).catch(unavailable)
  const name = reviewRepository(origin, typeof purpose === 'object' && 'meeting' in purpose)
  if (!name && !(typeof purpose === 'object' && 'code' in purpose)) throw new ReviewRepoError('origin')
  const head = await git(['rev-parse', '--verify', 'HEAD^{commit}']).catch(unavailable)
  if (!fullCommit(head)) throw new ReviewRepoError('head')
  if (typeof purpose === 'string') {
    const deliveryBranch = purpose
    const push = await git(['remote', 'get-url', '--push', '--all', 'origin'])
    if (!/^[\w][\w./-]{0,127}$/.test(deliveryBranch)
      || reviewRepository(push) !== name
      || await git(['for-each-ref', '--format=%(refname)', 'refs/heads/' + deliveryBranch])) {
      throw new Error('Delivery requires a matching push origin and a new local task branch.')
    }
  }
  return { revision: { repository: name ?? '', head }, origin, root }
}
