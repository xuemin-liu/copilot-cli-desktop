// Shared by the Linux workspace worker and Desktop. The wire format contains only a credential-free
// repository identity and a revision. No filesystem path, executable or remote to run comes from WSL.
import { enclosingRepository } from './git-discovery.js'
import type { GitRunner } from './git-runner.js'
import { scanRepoConfig, type GitTrustStore } from './git-trust.js'

export interface WslRevision {
  repository: string
  head: string
}

export const fullCommit = (value: unknown): value is string => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)

/** Compare the actual origin on each machine. Allow Git's common SSH and HTTPS spellings of
 * the same endpoint. Explicit nonstandard SSH ports stay distinct. Never use this as a fetch URL. */
export function reviewRepository(input: string): string | null {
  if (!input || input.length > 2048 || /[\s\\?#%]/.test(input) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(input)) return null
  const scp = /^git@([a-z0-9.-]+):([^:].*)$/i.exec(input)
  const raw = scp ? 'ssh://git@' + scp[1] + '/' + scp[2] : input
  if (!/^(?:https?|ssh):\/\/(?:git@)?[a-z0-9.-]+(?::\d+)?\/[\w.-]+(?:\/[\w.-]+)+\/?$/i.test(raw)) return null
  try {
    const url = new URL(raw)
    const ssh = url.protocol === 'ssh:'
    if (!url.hostname || url.password || (url.username && !(ssh && url.username === 'git'))) return null
    const path = url.pathname.replace(/\/$/, '').replace(/\.git$/i, '')
    if (!path || path.endsWith('/') || path.split('/').some(item => item === '.' || item === '..')) return null
    const origin = ssh && (!url.port || url.port === '22') ? 'https://' + url.hostname : url.protocol + '//' + url.host
    return origin + (url.hostname === 'github.com' ? path.toLowerCase() : path)
  } catch { return null }
}

export function validRevision(value: unknown): value is WslRevision {
  const rev = value as WslRevision | null
  return !!rev && typeof rev.repository === 'string' && reviewRepository(rev.repository) === rev.repository && fullCommit(rev.head)
}

export async function readReviewRepo(folder: string, runner: GitRunner, trust: Pick<GitTrustStore, 'isTrusted' | 'areIncludesApproved'>,
  deliveryBranch?: string): Promise<{ revision: WslRevision; origin: string; root: string }> {
  const repository = await enclosingRepository(folder)
  if (repository.kind !== 'found' || repository.issue || repository.root !== repository.folder) {
    throw new Error('Open the exact Git repository root as a workspace.')
  }
  const root = repository.root
  const scan = await scanRepoConfig(runner, root, undefined, trust)
  if (scan.items.length && !await trust.isTrusted(root, scan.hash)) throw new Error('Review Git settings in the Git panel first.')
  const git = async (args: string[]) => {
    const result = await runner.run({ cwd: root, args, kind: 'read', disableHooks: true, timeoutMs: 15_000, maxStdoutBytes: 16_384 })
    if (result.exitCode !== 0 || result.stdoutTruncated) throw new Error('Could not read the project revision and origin.')
    return result.stdout.toString('utf8').replace(/\r?\n$/, '')
  }
  const origin = await git(['remote', 'get-url', '--all', 'origin'])
  const name = reviewRepository(origin)
  const head = await git(['rev-parse', '--verify', 'HEAD^{commit}'])
  if (!name || !fullCommit(head)) throw new Error('Use one credential-free HTTPS or SSH origin and a committed revision.')
  if (deliveryBranch !== undefined) {
    if (!/^[\w][\w./-]{0,127}$/.test(deliveryBranch)
      || reviewRepository(await git(['remote', 'get-url', '--push', '--all', 'origin'])) !== name
      || await git(['for-each-ref', '--format=%(refname)', 'refs/heads/' + deliveryBranch])) {
      throw new Error('Delivery requires a matching push origin and a new local task branch.')
    }
  }
  return { revision: { repository: name, head }, origin, root }
}
