import assert from 'node:assert/strict'
import test from 'node:test'
import { readLiveRevision } from '../../resources/pr-workflows/pr-revision.mjs'
import { hasReviewExplanation, verifySeatOutcomeFromSnapshot, type ForgeEvidenceItem } from './pr-forge-evidence.js'
import type { GitRunner } from './git-runner.js'
import { confirmReviewRevision, originReviewTips, ReviewMoved, reviewRefs, type ReviewEvidence } from './pr-review-revision.js'

const head = 'a'.repeat(40)
const base = 'b'.repeat(40)
const old = 'c'.repeat(40)
const refs = { headRef: 'fix/one', baseRef: 'main' }
const endpoint = { forge: 'github', repoPath: 'owner/repo', prNumber: 12 }
const repo = { id: 9, full_name: endpoint.repoPath }
const pr = {
  state: 'open', number: 12, user: { id: 8 },
  head: { repo, ref: refs.headRef, sha: head },
  base: { repo, ref: refs.baseRef, sha: old },
}
const target = { prNumber: 12, deliveryTarget: { repository: endpoint.repoPath, head: refs.headRef, base: refs.baseRef } }
const remote = async () => ({ head, base })

async function read(pull = pr, source = head, destination = base): Promise<ReviewEvidence & { supported: true }> {
  const revision = await readLiveRevision(endpoint, pr, async url => {
    switch (url) {
      case 'repos/owner/repo/branches/fix%2Fone': return { name: refs.headRef, commit: { sha: source } }
      case 'repos/owner/repo/branches/main': return { name: refs.baseRef, commit: { sha: destination } }
      case 'repos/owner/repo/pulls/12': return pull
      default: throw new Error(url)
    }
  })
  return { supported: true, snapshot: {
    ...revision, forge: 'github', open: true, merged: false, sameRepo: true, items: [], actorId: 8, actorLogin: 'owner',
    pull: { number: 12, authorId: 8, ...refs, headRepo: endpoint.repoPath, baseRepo: endpoint.repoPath },
  } }
}

test('permanently lagging PR metadata permits the live base but never substitutes it for a requested SHA', async () => {
  assert.equal((await read()).snapshot.reportedBase, old)
  assert.deepEqual(await confirmReviewRevision(target, { head, base }, read, remote), refs)
  let attempts = 0
  const request = { head, base: old }
  await assert.rejects(confirmReviewRevision(target, request, () => { attempts++; return read() }, remote),
    error => error instanceof ReviewMoved && error.message.includes(base) && error.message.includes(old))
  assert.equal(attempts, 2)
  assert.equal(request.base, old)
  await assert.rejects(confirmReviewRevision(target, { head: old, base }, read, remote), ReviewMoved)
})

test('the diagnostic base comes from the same PR response as mergeability', async () => {
  const current = { ...pr, base: { ...pr.base, sha: base }, mergeable: false }
  const { snapshot } = await read(current)
  assert.equal(snapshot.reportedBase, base)
  assert.equal(snapshot.mergeable, false)
})

test('an attributable explanation about the assigned pair supplies neither findings nor approval', async () => {
  const { snapshot } = await read()
  const seat = { tag: '[Claude Code]', roundStartedAt: 20_000 }
  const round = { head, base: old, marker: '🤖 ' }
  const body = `Review stopped. This is not a verdict.\n\n${seat.tag}\n\nThe assigned base was ${old}. The PR head is still ${head}.`
  const comment: ForgeEvidenceItem = { kind: 'issue', id: 9, userId: 8, user: 'owner', createdAtMs: 21_000, body, commitId: null }
  snapshot.items = [comment]
  assert.ok(hasReviewExplanation(snapshot, round, seat))
  const keys = new Set<string>()
  assert.equal(verifySeatOutcomeFromSnapshot({ snapshot, tag: seat.tag, roundStartedAtMs: seat.roundStartedAt, ...round, requireExactReviewerTags: true,
    baseMovedInGroup: false, claimedEvidenceKeys: keys }), null)
  assert.equal(keys.size, 0)
  for (const invalid of [
    { userId: 2 }, { createdAtMs: 10_000 }, { createdAtMs: null }, { commitId: base },
    { body: '🤖 ' + body }, { body: body.replace(seat.tag, '> ' + seat.tag) }, { body: body.replace(old, base) },
    { body: body.replace(head, head.slice(0, 8)) }, { body: body + '\nBlocking: broken' },
    { body: 'Approved at ' + head + '\n' + body }, { kind: 'review', state: 'CHANGES_REQUESTED' },
  ] satisfies Partial<ForgeEvidenceItem>[]) {
    snapshot.items = [{ ...comment, ...invalid }]
    assert.equal(hasReviewExplanation(snapshot, round, seat), false, JSON.stringify(invalid))
  }
})

test('a lagging PR base cannot admit an unbound approval on the first round', async () => {
  const { snapshot } = await read()
  const tag = '[Review A]'
  const approve = (body: string) => {
    snapshot.items = [{ kind: 'review', state: 'APPROVED', id: 9, body, userId: 8, user: 'owner', commitId: head, createdAtMs: 100 }]
    return verifySeatOutcomeFromSnapshot({ snapshot, tag, requireExactReviewerTags: true, head, base,
      baseMovedInGroup: false, roundStartedAtMs: 50, marker: '🤖 ', claimedEvidenceKeys: new Set() })
  }
  assert.equal(approve(tag), null)
  assert.equal(approve(tag + '\nReviewed base: ' + old), null)
  assert.equal(approve(tag + '\nReviewed base: ' + base)?.verdict, 'approved')
})

test('a single refresh can resolve disagreement, persistent origin drift fails closed', async () => {
  let calls = 0
  assert.deepEqual(await confirmReviewRevision(target, { head, base }, read,
    async () => ({ head, base: ++calls === 1 ? old : base })), refs)
  assert.equal(calls, 2)
  await assert.rejects(confirmReviewRevision(target, { head, base }, read, async () => ({ head: old, base })), /origin disagree/)
  await assert.rejects(read(pr, old), /source branch disagree/)
  await assert.rejects(read(pr, head, ''), /both live branch tips/)
  await assert.rejects(read({ ...pr, state: 'closed' }), /changed/)
  await assert.rejects(read({ ...pr, base: { ...pr.base, ref: 'release' } }), /changed/)
})

test('an open PR with a missing or renamed repository explains the failed identity check before reading branches', async () => {
  const reads: string[] = []
  const check = (pull: Record<string, unknown>) => readLiveRevision(endpoint, pull, async path => { reads.push(path) })
  await assert.rejects(check({ ...pr, head: { ...pr.head, repo: null } }), /source repository.*access/)
  await assert.rejects(check({ ...pr, base: { ...pr.base, repo: null } }), /target repository.*access/)
  const renamed = { ...repo, full_name: 'owner/renamed' }
  await assert.rejects(check({ ...pr, head: { ...pr.head, repo: renamed }, base: { ...pr.base, repo: renamed } }),
    /target repository.*origin/)
  assert.deepEqual(reads, [])
})

test('a closed or merged PR directs the author to stop even at the round limit', async () => {
  for (const merged of [false, true]) {
    const evidence = await read()
    evidence.snapshot.open = false
    evidence.snapshot.merged = merged
    assert.throws(() => reviewRefs(target, evidence), error => {
      assert.ok(error instanceof ReviewMoved)
      for (const atLimit of [false, true]) {
        assert.match(error.notice(atLimit), /pr_reviewers_finish.*stopped/)
        assert.doesNotMatch(error.notice(atLimit), /advance|handoff/)
      }
      return true
    })
  }
})

test('retargeting even to the same commit invalidates the pin, including during a refresh', async () => {
  const changed = await read()
  changed.snapshot.pull!.baseRef = 'different'
  assert.throws(() => reviewRefs({ prNumber: 12, refs }, changed), ReviewMoved)
  let calls = 0
  await assert.rejects(confirmReviewRevision({ prNumber: 12 }, { head, base },
    async () => ++calls === 1 ? read(pr, head, old) : changed, remote), ReviewMoved)
  const evidence = await read()
  evidence.snapshot.actorId = 9
  assert.throws(() => reviewRefs(target, evidence), /author/)
  evidence.snapshot.sameRepo = false
  assert.throws(() => reviewRefs(target, evidence), /forks/)
  assert.throws(() => reviewRefs(target, { supported: false }), /verify/)
  assert.throws(() => reviewRefs({ prNumber: 12, refs }, { supported: false }), /verify/)
  assert.equal(reviewRefs({ prNumber: 12 }, { supported: false }), undefined)
})

test('only exact named origin refs count, even if the commit is reachable from another branch', async () => {
  const origin = 'https://github.com/owner/repo.git'
  const list = (lines: string) => originReviewTips({ run: async ({ args }: { args: string[] }) => {
    assert.deepEqual(args, ['ls-remote', '--heads', '--', origin, 'refs/heads/fix/one', 'refs/heads/main'])
    return { stdout: Buffer.from(lines), exitCode: 0 }
  } } as unknown as GitRunner, '.', origin, refs)
  const lines = head + '\trefs/heads/fix/one\n' + base + '\trefs/heads/main\n'
  assert.deepEqual(await list(lines), { head, base })
  await assert.rejects(list(lines.replace('heads/main', 'heads/old-main')), /must exist/)
  await assert.rejects(list(lines + lines), /Invalid branch listing/)
})
