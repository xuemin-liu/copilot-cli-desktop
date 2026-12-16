import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createGitFixture } from './fixtures/git-fixture.js'
import { GitTrustStore } from './git-trust.js'
import { fullCommit, readReviewRepo, reviewRepository, validRevision } from './wsl-review-repo.js'
import { chooseWslCheckout, pinWslReview } from './wsl-review-checkout.js'

test('WSL repository identity keeps scheme, port and path while dropping no embedded secrets', () => {
  const expected = 'https://github.com/org/app'
  for (const remote of ['https://GitHub.com/Org/App.git', 'git@github.com:org/app', 'ssh://git@github.com:22/Org/App.git']) {
    assert.equal(reviewRepository(remote), expected)
  }
  for (const remote of ['https://user@github.com/org/app', 'https://u:pass@host/org/app', 'https://host/repo', 'git@/x:y',
    'https://host/org/../org/app', '//host/x/y', 'file:///repo/app', 'ext::git', '/home/test', 'https://host/a%20b/b',
    'https://host/org/app?token=q', 'https://host/org/app\nhttps://host/org/other']) assert.equal(reviewRepository(remote), null)
  assert.notEqual(reviewRepository('https://host:3001/org/app'), reviewRepository('https://host/org/app'))
  assert.notEqual(reviewRepository('http://host/org/app'), reviewRepository('https://host/org/app'))
  assert.notEqual(reviewRepository('ssh://git@host:2222/org/app'), reviewRepository('git@host:org/app'))
  assert.equal(validRevision({ head: 'f'.repeat(40), repository: expected }), true)
  for (const value of ['a'.repeat(41), 'a'.repeat(39), 'HEAD', 'refs/heads/main', null, 42]) assert.equal(fullCommit(value), false)
})

test('Windows reviewers require an approved matching Desktop project and recheck origin and consent', async t => {
  const f = await createGitFixture()
  if (!f) { t.skip('Git unavailable'); return }
  t.after(() => f.cleanup())
  const path = f.repo('local')
  const trust = new GitTrustStore(join(f.root, 'approvals.json'))
  const git = (...args: string[]) => f.plain(path, ...args)
  git('remote', 'add', 'origin', 'https://example.invalid/owner/project.git')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  const { revision } = await readReviewRepo(path, f.runner, trust, 'feature')
  const entry = { id: 'desktop-only', path }
  let current = true
  const options = { runner: f.runner, trust, projects: () => [entry], current: () => current }
  assert.equal(await chooseWslCheckout(options, { ...revision, repository: 'https://other.invalid/owner/project' }, async () => assert.fail()), null)
  assert.equal(await chooseWslCheckout(options, revision, async () => false), null)
  const approved = await chooseWslCheckout(options, revision, async () => true)
  assert.ok(approved)
  assert.equal(approved.id, entry.id)
  assert.equal(await pinWslReview(options, approved, [revision.head]), true)
  assert.equal(await pinWslReview(options, approved, ['HEAD']), false)
  assert.equal(await pinWslReview({ ...options, projects: () => [] }, approved, [revision.head]), false)
  current = false
  assert.equal(await pinWslReview(options, approved, [revision.head]), false)
  current = true
  git('branch', 'feature')
  await assert.rejects(readReviewRepo(path, f.runner, trust, 'feature'))
  git('remote', 'set-url', '--push', 'origin', 'https://other.invalid/owner/project')
  await assert.rejects(readReviewRepo(path, f.runner, trust, 'next'))
  git('remote', 'set-url', 'origin', 'https://example.invalid/owner/replaced.git')
  assert.equal(await pinWslReview(options, approved, [revision.head]), false)
  git('remote', 'set-url', 'origin', 'https://example.invalid/owner/project.git')
  git('config', 'http.extraHeader', 'test: placeholder')
  assert.equal(await chooseWslCheckout(options, revision, async () => assert.fail()), null)
})
