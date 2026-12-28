import { createHash } from 'node:crypto'
import { GithubReadFailed, type GithubApi } from './workflow-github.js'
import type { WslClient } from './wsl-client.js'
import type { WslLocation } from './wsl-location.js'
import { wslKey } from './wsl-location.js'
import { distributionRunning } from './wsl-process.js'

export class WorkflowSourceError extends Error {
  /** `single`: only this read failed or took too long. The distribution, sign-in, account and repository may be fine. */
  constructor(message: string, readonly single = false) { super(message) }
}
export type ProjectSource = { api: GithubApi; owner?: string; metered?: boolean }

export function wslCheckerContext(client: Pick<WslClient,'call'>, current: () => void): import('./tiered-review.js').ReviewInput['checkerContext'] {
  return async (findings, signal, warn) => {
    signal.throwIfAborted()
    const result = await client.call({op:'tier-context',findings:[...findings]},current)
    signal.throwIfAborted()
    if (result.warning) warn?.(result.warning)
    return result.context
  }
}
export type OpenSource = (projectId: string, repository: string, owner?: string, explicit?: boolean, recordCalls?: (count: number) => void) => Promise<ProjectSource>

const problems = {
  auth: 'Install gh and run gh auth login in this WSL distribution.',
  repository: 'Check Linux Git, repository trust and the project origin.',
  source: 'Check Linux GitHub access and retry.',
  account: 'Linux account or repository changed. Review settings and enroll again.',
}

export async function wslSource(target: WslLocation, repository: string, client: () => Pick<WslClient,'call'>,
  current: () => WslLocation | undefined, expected?: string, explicit = false, running = distributionRunning,
  recordCalls?: (count: number) => void): Promise<ProjectSource> {
  const check = () => {
    const now = current()
    if (!now || now.name !== target.name || wslKey(now) !== wslKey(target)) throw new WorkflowSourceError(problems.account)
  }
  let owner = expected
  let account: string | undefined
  const api: GithubApi = async (path, paged = false) => {
    let timer: NodeJS.Timeout | undefined
    const read = async () => {
      check()
      if (!explicit && !await running(target)) throw new WorkflowSourceError('Distribution not running. Start it in WSL to resume polling.')
      check()
      const response = await client().call({ op: 'workflow-read', path, repository, paged, ...(account ? { owner:account } : {}) }, check)
      // Older workers omit the count. Reserve the full cost of a successful read in that case.
      const fallback = (path === 'user' ? 2 : 3) + (paged && 'data' in response && Array.isArray(response.data) ? Math.max(0, response.data.length - 1) : 0)
      recordCalls?.(Number.isSafeInteger(response.calls) && response.calls >= 0 ? response.calls : fallback)
      check()
      if ('problem' in response) {
        if (response.problem === 'rate-limit') throw new GithubReadFailed(response.status, true)
        throw new WorkflowSourceError(problems[response.problem] ?? problems.source, response.problem === 'source')
      }
      const key = createHash('sha256').update(JSON.stringify([wslKey(target),response.owner])).digest('hex')
      if (!/^[a-f0-9]{64}$/.test(response.owner) || (owner && key !== owner)) throw new WorkflowSourceError(problems.account)
      owner = key
      account = response.owner
      if ('missing' in response) throw new GithubReadFailed(response.missing, false)
      return response.data
    }
    try {
      return await Promise.race([read(),new Promise<never>((_,reject) => {
        timer = setTimeout(() => reject(new WorkflowSourceError('Linux GitHub read timed out. Check the distribution and sign-in.', true)),explicit ? 30_000 : 12_000)
      })])
    } catch (error) {
      if (error instanceof WorkflowSourceError || error instanceof GithubReadFailed) throw error
      throw new WorkflowSourceError('Open this WSL distribution and check the Linux project.')
    } finally { clearTimeout(timer) }
  }
  if (!owner) await api('user')
  return { api, metered: !!recordCalls, ...(owner ? { owner } : {}) }
}
