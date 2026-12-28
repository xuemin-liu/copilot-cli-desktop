import { createHash } from 'node:crypto'
import type { FolderChangesDeps } from './meeting-folder-changes.js'
import { type GithubApi, GithubReadFailed, githubCliApi, validGithubRepository } from './workflow-github.js'
import { nativeProgram } from './wsl-linux-session.js'
import { repositoryIdentity } from './wsl-linux-review.js'
import type { WslRequest } from './wsl-protocol.js'
import { readReviewRepo } from './wsl-review-repo.js'

type Read = Extract<WslRequest, { op: 'workflow-read' }>
export type WorkflowRead = (
  | { owner: string; data: unknown }
  | { owner: string; missing: 404 | 410 }
  | { problem: 'repository' | 'account' | 'auth' | 'source' }
  | { problem: 'rate-limit'; status: number | null }
) & { calls: number }

/** Only the fixed reads used by the automation and follow-up engines, on this origin. */
export function workflowRoute({ path, repository, paged }: Read): boolean {
  if (!validGithubRepository(repository) || path.length > 1024 || /[\s\\#]/.test(path)) return false
  if (!paged && /^(?:user|(?:users|apps)\/[\w-]+(?:%5Bbot%5D)?)$/i.test(path)) return true
  const root = 'repos/' + repository
  if (path.slice(0,root.length).toLowerCase() !== root.toLowerCase()) return false
  const tail = path.slice(root.length)
  if (paged) return /^\/(?:branches\?|pulls\?state=open&|(?:issues\/\d+\/(?:events|comments|timeline)|pulls\/\d+\/(?:reviews|comments)|commits\/[a-f0-9]{40,64}\/(?:check-runs|statuses))\?)per_page=100$/.test(tail)
  // One page at a time, so the length of the list never decides how much is read.
  if (/^\/issues\?assignee=[\w-]+&state=open&sort=updated&direction=desc&per_page=100&page=[1-9]\d{0,3}$/.test(tail)) return true
  return tail === '' || /^\/(?:issues|pulls)\/[1-9]\d*$/.test(tail)
    || (/^\/commits\/[\w.!~*'()%-]+$/.test(tail) && !/^(?:\.|\.\.)$/.test(tail.slice(9)) && !/%(?![A-Fa-f0-9]{2})/.test(tail))
}

export async function linuxWorkflowRead(root: string, deps: FolderChangesDeps, request: Read): Promise<WorkflowRead> {
  if (!workflowRoute(request)) return { problem: 'source', calls: 0 }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  let problem: 'repository' | 'auth' = 'repository'
  try {
    const identity = await repositoryIdentity(root)
    const { revision } = await readReviewRepo(root, deps.runner, deps.trust)
    if (revision.repository !== 'https://github.com/' + request.repository.toLowerCase()) return { problem, calls: 0 }
    problem = 'auth'
    const executable = await nativeProgram('gh', process.env)
    if (!executable) return { problem, calls: 0 }
    const api = await githubCliApi('/', controller.signal, executable)
    return await readWorkflowAccount(request, api, revision.repository, identity, () => repositoryIdentity(root))
  } catch { return { problem, calls: 0 } }
  finally { clearTimeout(timer) }
}

/** Meter at the worker, including both identity checks and any additional pages from gh. */
export async function readWorkflowAccount(request: Read, read: GithubApi, repository: string, identity: string,
  currentIdentity: () => Promise<string>): Promise<WorkflowRead> {
  let calls = 0
  let problem: 'auth' | 'source' = 'auth'
  const api: GithubApi = async (path, paged) => {
    calls++
    const data = await read(path, paged)
    if (paged && Array.isArray(data) && data.length > 1) calls += data.length - 1
    return data
  }
  try {
    const account = await api('user') as { id: number; login: string }
    if (!Number.isSafeInteger(account?.id) || account.id <= 0) return { problem, calls }
    const owner = createHash('sha256').update(JSON.stringify([identity, repository, account.id])).digest('hex')
    if (request.owner !== undefined && request.owner !== owner) return { problem: 'account', calls }
    problem = 'source'
    // A missing resource is actionable only if both identity checks succeed.
    // An account lookup failure must never retire a pending preview.
    let data: unknown, missing: 404 | 410 | undefined
    try {
      data = request.path === 'user' ? { id: account.id, login: account.login } : await api(request.path, request.paged)
    } catch (error) {
      if (!(error instanceof GithubReadFailed) || error.rateLimited || (error.status !== 404 && error.status !== 410)) throw error
      missing = error.status
    }
    if (identity !== await currentIdentity() || (await api('user') as { id: number }).id !== account.id) return { problem: 'account', calls }
    return missing ? { owner, missing, calls } : { owner, data, calls }
  } catch (error) {
    if (error instanceof GithubReadFailed && error.rateLimited) return { problem: 'rate-limit', status: error.status, calls }
    return { problem, calls }
  }
}
