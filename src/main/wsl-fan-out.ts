import { posix } from 'node:path'
import { worktreeNameFor } from './session-store-discovery.js'
import type { FanOutResult, WslFanOutAttempt } from './types.js'
import { validLinuxRoot } from './wsl-location.js'
import type { WslResponse } from './wsl-protocol.js'
import { fullCommit } from './wsl-review-repo.js'

type Inspection = WslResponse<{ op: 'fan-out-inspect'; name: string }>

interface FanOutSteps {
  check(): void
  inspect(name: string): Promise<Inspection>
  launch(index: number, name: string, start: string, made: (path: string) => void): Promise<string>
}

function findings(found: Inspection, path: string): string[] {
  if (!found || found.path !== path || [found.branch, found.folder, found.registered].some(flag => typeof flag !== 'boolean')) {
    throw new Error('Linux could not confirm the worktree location.')
  }
  return [found.branch && 'branch', found.folder && 'folder', found.registered && 'Git registration'].filter((item): item is string => !!item)
}

/** A lost reply is not proof that Git made nothing. Never adopt or remove anything found by this probe. */
async function reconcile(attempt: WslFanOutAttempt, steps: FanOutSteps): Promise<void> {
  try {
    const seen = findings(await steps.inspect(attempt.branch), attempt.path)
    attempt.detail = seen.length ? 'Found ' + seen.join(', ') + '. Check ownership before cleanup.'
      : 'No branch, folder or Git registration found at last check.'
  } catch {
    attempt.detail = 'Could not check Linux. Inspect the branch and folder before retrying.'
  }
}

/** One write at a time. Only a successful checkout reply establishes creation, and only a settled launch counts as a tab. */
export async function runWslFanOut(base: { main: string; head: string }, label: string, count: number, steps: FanOutSteps): Promise<FanOutResult> {
  if (!base || !fullCommit(base.head) || !validLinuxRoot(base.main) || base.main === '/') throw new Error('Invalid WSL starting checkout.')
  const attempts: WslFanOutAttempt[] = []
  const tabIds: string[] = []
  let stopped: string | null = null
  for (let index = 1; index <= count; index++) {
    const branch = worktreeNameFor('attempt-' + index)
    const path = posix.join(base.main + '.worktrees', branch)
    const attempt: WslFanOutAttempt = { branch, path, status: 'not-created' }
    try {
      steps.check()
      if (!validLinuxRoot(path)) throw new Error('The worktree path is too long.')
      attempts.push(attempt)
      const existing = findings(await steps.inspect(branch), path)
      if (existing.length) throw new Error('Already exists: ' + existing.join(', ') + '. Left untouched.')
      steps.check()
      attempt.status = 'uncertain'
      const id = await steps.launch(index, branch, base.head, created => {
        attempt.path = created
        attempt.status = 'created'
      })
      attempt.status = 'started'
      attempt.tabId = id
      tabIds.push(id)
    } catch (error) {
      stopped = error instanceof Error ? error.message : String(error)
      if (attempt.status === 'uncertain') await reconcile(attempt, steps)
      break
    }
  }
  return { tabIds, requested: count, stopped, label, wsl: { head: base.head, attempts } }
}
