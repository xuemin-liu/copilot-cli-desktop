import { createHash } from 'node:crypto'
import type { FolderChangesDeps } from './meeting-folder-changes.js'
import { githubCliApi, validGithubRepository } from './workflow-github.js'
import { nativeProgram } from './wsl-linux-session.js'
import { repositoryIdentity } from './wsl-linux-review.js'
import type { WslRequest } from './wsl-protocol.js'
import { readReviewRepo } from './wsl-review-repo.js'

type Read = Extract<WslRequest, { op: 'workflow-read' }>
export type WorkflowRead = { owner: string; data: unknown } | { problem: 'repository' | 'account' | 'auth' | 'source' }

/** Only the fixed reads used by the automation and follow-up engines, on this origin. */
export function workflowRoute({ path, repository, paged }: Read): boolean {
  if (!validGithubRepository(repository) || path.length > 1024 || /[\s\\#]/.test(path)) return false
  if (!paged && /^(?:user|(?:users|apps)\/[\w-]+(?:%5Bbot%5D)?)$/i.test(path)) return true
  const root = 'repos/' + repository
  if (path.slice(0,root.length).toLowerCase() !== root.toLowerCase()) return false
  const tail = path.slice(root.length)
  if (paged) return /^\/(?:pulls\?state=open&|issues\?assignee=[\w-]+&state=open&|(?:issues\/\d+\/(?:events|comments)|pulls\/\d+\/(?:reviews|comments)|commits\/[a-f0-9]{40,64}\/(?:check-runs|statuses))\?)per_page=100$/.test(tail)
  return tail === '' || /^\/(?:issues|pulls)\/[1-9]\d*$/.test(tail)
    || (/^\/commits\/[\w.!~*'()%-]+$/.test(tail) && !/^(?:\.|\.\.)$/.test(tail.slice(9)) && !/%(?![A-Fa-f0-9]{2})/.test(tail))
}

export async function linuxWorkflowRead(root: string, deps: FolderChangesDeps, request: Read): Promise<WorkflowRead> {
  if (!workflowRoute(request)) return { problem: 'source' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  let problem: 'repository' | 'auth' | 'source' = 'repository'
  try {
    const identity = await repositoryIdentity(root)
    const { revision } = await readReviewRepo(root, deps.runner, deps.trust)
    if (revision.repository !== 'https://github.com/' + request.repository.toLowerCase()) return { problem }
    problem = 'auth'
    const executable = await nativeProgram('gh', process.env)
    if (!executable) return { problem }
    const api = await githubCliApi('/', controller.signal, executable)
    const account = await api('user') as { id: number; login: string }
    if (!Number.isSafeInteger(account?.id) || account.id <= 0) return { problem }
    const owner = createHash('sha256').update(JSON.stringify([identity, revision.repository, account.id])).digest('hex')
    if (request.owner !== undefined && request.owner !== owner) return { problem: 'account' }
    problem = 'source'
    const data = request.path === 'user' ? { id: account.id, login: account.login } : await api(request.path, request.paged)
    if (identity !== await repositoryIdentity(root) || (await api('user') as { id: number }).id !== account.id) return { problem: 'account' }
    return { owner, data }
  } catch { return { problem } }
  finally { clearTimeout(timer) }
}
