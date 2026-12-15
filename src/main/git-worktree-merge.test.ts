import assert from 'node:assert/strict'
import test from 'node:test'
import type { GitRunner, GitRunResult } from './git-runner.js'
import { verifyWorktreeMerges, worktreeMergeKey } from './git-worktree-merge.js'

test('an interrupted later ref read preserves completed proof but an observed stale ref invalidates it', async () => {
  const repository = { id: 27, full_name: 'fixture/worktrees', default_branch: 'main' }
  const trackingRef = 'refs/remotes/origin/main'
  const baseOid = 'a'.repeat(40)
  const mergeOid = 'b'.repeat(40)
  const candidates = [{ branch: 'first', head: 'c'.repeat(40) }, { branch: 'second', head: 'd'.repeat(40) }]
  const pulls = candidates.map((candidate, index) => ({
    number: index + 1, state: 'closed', merged: true, merged_at: '2025-01-01T00:00:00Z', merge_commit_sha: mergeOid,
    head: { ref: candidate.branch, sha: candidate.head, repo: repository }, base: { ref: 'main', repo: repository },
  }))
  const success = (stdout = ''): GitRunResult => ({
    exitCode: 0, stdout: Buffer.from(stdout), stderr: '', stdoutTruncated: false, timedOut: false, cancelled: false, durationMs: 0,
  })
  for (const lateRead of ['cancelled', 'changed'] as const) {
    let reads = 0
    const runner = { async run({ args }: { args: readonly string[] }) {
      if (args.includes('--is-shallow-repository')) return success('false\n')
      if (args[1] !== 'rev-parse') return success()
      if (++reads === 1) return success(baseOid + '\n')
      return lateRead === 'cancelled' ? { ...success(), cancelled: true, exitCode: null } : success(mergeOid + '\n')
    } } as unknown as GitRunner
    const origin = { repository: repository.full_name, symbolicBase: trackingRef, tracking: new Map([[trackingRef, baseOid]]) }
    const results = await verifyWorktreeMerges(runner, '.', origin, candidates, async () => async route => {
      if (route === 'repos/fixture/worktrees') return repository
      if (route.endsWith('/branches/main')) return { name: 'main', commit: { sha: baseOid } }
      if (route.endsWith('pulls?per_page=100')) return pulls
      if (route.endsWith('/pulls/1')) return pulls[0]
      if (route.endsWith('/pulls/2')) return pulls[1]
      throw new Error(`Unexpected route: ${route}`)
    }, new AbortController().signal)
    const first = results.get(worktreeMergeKey(candidates[0]!))!
    const second = results.get(worktreeMergeKey(candidates[1]!))!
    if (lateRead === 'cancelled') {
      assert.ok('proof' in first)
      assert.ok('reason' in second && !/Fetch origin/.test(second.reason))
    } else {
      assert.ok('reason' in first && /Fetch origin/.test(first.reason))
      assert.ok('reason' in second && /Fetch origin/.test(second.reason))
    }
  }
})
