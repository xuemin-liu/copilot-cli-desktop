import { defaultBranchRefArgs, isAncestorArgs, remoteUrlArgs, verifyRefArgs } from './git-commands.js'
import { gitSucceeded, type GitRunner } from './git-runner.js'
import type { GitWorktreePull } from './git-types.js'
import { GithubReadFailed, githubRemoteRepository, type GithubApi } from './workflow-github.js'

export const UNVERIFIED_WORKTREE_MERGE = 'Could not verify a merged GitHub PR for this exact checkout.'
const STALE_BASE = 'Could not verify the current default branch. Fetch origin, then check again.'
const OID = /^[0-9a-f]{40}$/

export interface WorktreeMergeCandidate { branch: string; head: string }
export interface WorktreeMergeOrigin {
  repository: string
  symbolicBase: string | null
  tracking: ReadonlyMap<string, string>
}
export interface WorktreeMergeProof {
  pull: GitWorktreePull
  repository: string
  trackingRef: string
  baseOid: string
}
export type WorktreeMergeResult = { proof: WorktreeMergeProof } | { reason: string }

const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid GitHub response')
  return value as Record<string, unknown>
}
const sameRepo = (repo: unknown, identity: { name: string; id: number }): boolean => {
  if (!repo) return false
  const value = record(repo)
  return value.id === identity.id && typeof value.full_name === 'string' && value.full_name.toLowerCase() === identity.name
}

export async function worktreeMergeOrigin(runner: GitRunner, cwd: string, signal: AbortSignal): Promise<WorktreeMergeOrigin | 'unverified' | null> {
  const remote = await runner.run({ cwd, args: remoteUrlArgs('origin', false), signal })
  if (!gitSucceeded(remote)) return remote.exitCode === 2 ? null : 'unverified'
  const urls = remote.stdout.toString('utf8').trim().split(/\r?\n/)
  const repositories = urls.map(githubRemoteRepository)
  const repository = repositories.find(name => name !== null)
  if (!repository) return null
  if (repositories.some(other => other !== repository)) return 'unverified'
  const [symbolic, refs] = await Promise.all([
    runner.run({ cwd, args: defaultBranchRefArgs(), signal }),
    runner.run({ cwd, args: ['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/remotes/origin'], signal }),
  ])
  if (!gitSucceeded(refs) || (!gitSucceeded(symbolic) && symbolic.exitCode !== 1)) return 'unverified'
  const tracking = new Map<string, string>()
  for (const line of refs.stdout.toString('utf8').trim().split(/\r?\n/)) {
    const [ref, oid] = line.split('\0')
    if (ref?.startsWith('refs/remotes/origin/') && oid && OID.test(oid)) tracking.set(ref, oid)
  }
  return { repository, symbolicBase: gitSucceeded(symbolic) ? symbolic.stdout.toString('utf8').trim() : null, tracking }
}

export function worktreeMergeKey(candidate: WorktreeMergeCandidate): string {
  return JSON.stringify([candidate.branch, candidate.head])
}

/** Verify an exact, same-repository PR head against the current GitHub default branch. */
export async function verifyWorktreeMerges(
  runner: GitRunner, cwd: string, origin: WorktreeMergeOrigin, candidates: readonly WorktreeMergeCandidate[],
  openApi: (signal: AbortSignal) => Promise<GithubApi>, signal: AbortSignal,
): Promise<Map<string, WorktreeMergeResult>> {
  const results = new Map<string, WorktreeMergeResult>()
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  const read = (args: string[]) => runner.run({ cwd, args: ['--no-replace-objects', ...args], signal: deadline })
  let unavailable = UNVERIFIED_WORKTREE_MERGE
  try {
    const shallow = await read(['rev-parse', '--is-shallow-repository'])
    if (!gitSucceeded(shallow) || shallow.stdout.toString('utf8').trim() !== 'false') throw new Error('Incomplete history')
    const api = await openApi(deadline)
    const root = `repos/${origin.repository}`
    const repo = record(await api(root))
    const branch = repo.default_branch
    if (typeof repo.full_name !== 'string' || repo.full_name.toLowerCase() !== origin.repository
      || typeof repo.id !== 'number' || !Number.isSafeInteger(repo.id) || repo.id < 1 || typeof branch !== 'string') {
      throw new Error('GitHub repository changed')
    }
    const identity = { name: origin.repository, id: repo.id }
    const trackingRef = `refs/remotes/origin/${branch}`
    const baseOid = origin.tracking.get(trackingRef)
    const branchPath = `${root}/branches/${encodeURIComponent(branch)}`
    const live = record(await api(branchPath))
    if (!baseOid || (origin.symbolicBase !== null && origin.symbolicBase !== trackingRef)
      || live.name !== branch || record(live.commit).sha !== baseOid) {
      unavailable = STALE_BASE
      throw new Error('GitHub base is stale')
    }
    const baseChanged = (): never => {
      results.clear()
      unavailable = STALE_BASE
      throw new Error('GitHub base changed during verification')
    }
    const checkBase = async (): Promise<void> => {
      const updatedRepo = record(await api(root))
      const updatedBranch = record(await api(branchPath))
      if (!sameRepo(updatedRepo, identity) || updatedRepo.default_branch !== branch
        || updatedBranch.name !== branch || record(updatedBranch.commit).sha !== baseOid) baseChanged()
      const current = await read(verifyRefArgs(trackingRef))
      if (current.cancelled || current.timedOut || current.stdoutTruncated
        || (!gitSucceeded(current) && current.exitCode !== 1)) {
        throw new Error('The local base ref could not be read')
      }
      if (current.exitCode === 1 || current.stdout.toString('utf8').trim() !== baseOid) baseChanged()
    }
    for (const candidate of candidates.slice(0, 12)) {
      if (deadline.aborted) break
      const key = worktreeMergeKey(candidate)
      if (!OID.test(candidate.head)) continue
      let page: unknown
      try { page = await api(`${root}/commits/${candidate.head}/pulls?per_page=100`) }
      catch (error) {
        if (error instanceof GithubReadFailed && !error.rateLimited && (error.status === 404 || error.status === 422)) continue
        throw error
      }
      if (!Array.isArray(page) || page.length >= 100) continue
      const matching = (value: Record<string, unknown>): boolean => {
        if (value.state !== 'closed' || typeof value.merged_at !== 'string' || !Number.isFinite(Date.parse(value.merged_at))) return false
        const head = record(value.head), base = record(value.base)
        return head.sha === candidate.head && head.ref === candidate.branch && sameRepo(head.repo, identity)
          && base.ref === branch && sameRepo(base.repo, identity)
      }
      const matches = page.map(record).filter(matching)
      if (matches.length !== 1) continue
      const number = matches[0]!.number
      if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) continue
      const pr = record(await api(`${root}/pulls/${number}`))
      const mergeOid = pr.merge_commit_sha
      if (pr.number !== number || pr.merged !== true || !matching(pr) || typeof mergeOid !== 'string' || !OID.test(mergeOid)) continue
      if (!gitSucceeded(await read(isAncestorArgs(mergeOid, baseOid)))) continue
      const revert = await read(['log', '--max-count=1', '--format=%H', '--fixed-strings',
        `--grep=This reverts commit ${mergeOid}`, `${mergeOid}..${baseOid}`, '--'])
      if (!gitSucceeded(revert)) continue
      if (revert.stdout.length > 0) {
        results.set(key, { reason: 'Could not verify removal because the PR merge was reverted on the default branch.' })
        continue
      }
      // Complete the proof before starting another candidate. An unrelated timeout
      // must not discard evidence that was already checked against the base.
      await checkBase()
      results.set(key, { proof: { repository: origin.repository, trackingRef, baseOid, pull: {
        number, url: `https://github.com/${origin.repository}/pull/${number}`, baseBranch: branch, mergeOid,
      } } })
    }
  } catch {
    // Stop the batch on a failed read. Unfinished candidates have no evidence.
  }
  for (const candidate of candidates) {
    const key = worktreeMergeKey(candidate)
    if (!results.has(key)) results.set(key, { reason: unavailable })
  }
  return results
}
