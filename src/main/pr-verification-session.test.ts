import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { createGitFixture } from './fixtures/git-fixture.js'
import { createReviewerArea, removeReviewerArea, reviewCheckoutState, cloneForReview } from './pr-review-launch.js'
import { cleanupReviewerSeatCredentials } from './pr-temp-reviewers.js'
import { clearVerificationCopies, readVerificationReport, startVerificationAttempt } from './pr-verification-session.js'

const verify = resolve('resources/pr-workflows/pr-verify.mjs')

test('the bundled helper runs an identical temporary regression check against exact independent copies', async t => {
  const f = await createGitFixture()
  if (!f) return t.skip('Git unavailable')
  t.after(() => f.cleanup())
  const repo = f.repo('repo with spaces')
  const area = await createReviewerArea(join(f.root, 'review areas'))
  // Fits in the review checkout, but the attempt and copy directories push it past MAX_PATH on Windows.
  const nested = join('packages', 'x'.repeat(Math.max(1, 231 - join(area.checkout, 'packages').length)))
  const longFile = join(nested, 'fixture.txt')
  mkdirSync(join(repo, nested), { recursive: true })
  writeFileSync(join(repo, longFile), 'deep file')
  f.plain(repo, 'add', 'packages')
  f.plain(repo, 'commit', '-qm', 'add a deeply nested fixture')
  const base = f.plain(repo, 'rev-parse', 'HEAD').trim()
  writeFileSync(join(repo, 'a.txt'), 'two\n')
  f.plain(repo, 'commit', '-qam', 'change')
  const head = f.plain(repo, 'rev-parse', 'HEAD').trim()
  f.plain(repo, 'update-ref', 'refs/pull/7/head', head)
  await cloneForReview(f.runner, repo, repo, area, { head, base }, 7)
  assert.equal(readFileSync(join(area.checkout, longFile), 'utf8'), 'deep file')
  const trees = f.plain(repo, 'worktree', 'list', '--porcelain')
  const file = join(area.helper, 'seat-receipt.json')
  const attempt = await startVerificationAttempt(area.root, 'verified')
  assert.equal(attempt.warning, undefined)
  const config = { attempt: attempt.id, head, base, verificationMode: 'verified' }
  writeFileSync(file, JSON.stringify(config))
  const env = { ...f.env, COPILOT_DESKTOP_SEAT_RECEIPT: file, GIT_DIR: join(f.root, 'bogus'), GIT_WORK_TREE: repo }
  const prepare = (target: string, id = attempt.id) => JSON.parse(execFileSync(
    process.execPath, [verify, id, 'prepare', target], { env, encoding: 'utf8', stdio: 'pipe' },
  )) as { target: string; sha: string; directory: string }
  const check = "import { readFileSync } from 'node:fs'\nimport assert from 'node:assert/strict'\nassert.equal(readFileSync('a.txt', 'utf8').trim(), 'one')\n"
  const copies: string[] = []
  for (const target of ['base', 'head'] as const) {
    const copy = prepare(target)
    assert.equal(copy.sha, config[target])
    assert.ok(join(copy.directory, longFile).length > 260)
    assert.equal(readFileSync(join(copy.directory, longFile), 'utf8'), 'deep file')
    assert.equal(f.plain(copy.directory, 'rev-parse', 'HEAD').trim(), config[target])
    assert.equal(f.plain(copy.directory, 'remote'), '')
    assert.equal(f.plain(copy.directory, 'branch', '--show-current'), '')
    assert.equal(existsSync(join(copy.directory, '.git', 'objects', 'info', 'alternates')), false)
    assert.equal(existsSync(join(copy.directory, 'seat-receipt.json')), false)
    writeFileSync(join(copy.directory, 'repro.mjs'), check)
    const result = spawnSync(process.execPath, ['repro.mjs'], { cwd: copy.directory, encoding: 'utf8' })
    assert.equal(result.status, target === 'base' ? 0 : 1, result.stderr)
    if (target === 'head') assert.match(result.stderr, /AssertionError/)
    writeFileSync(join(copy.directory, 'default_app.asar'), 'temporary build artifact')
    copies.push(copy.directory)
  }
  assert.equal(f.plain(repo, 'worktree', 'list', '--porcelain'), trees)
  assert.equal(f.plain(repo, 'status', '--porcelain'), '')
  assert.deepEqual(await reviewCheckoutState(f.runner, area), { head, clean: true })
  const next = await startVerificationAttempt(area.root, 'deep')
  assert.notEqual(next.id, attempt.id)
  assert.ok(copies.every(path => !existsSync(path)))
  assert.throws(() => prepare('head'), /Verification area is unavailable|ENOENT/)
  writeFileSync(file, JSON.stringify({ ...config, attempt: next.id, verificationMode: 'deep' }))
  assert.throws(() => prepare('base'), /Stale verification attempt/)
  const fresh = prepare('head', next.id)
  assert.equal(existsSync(join(fresh.directory, 'repro.mjs')), false)
  writeFileSync(join(area.checkout, 'keep.txt'), 'someone else’s work')
  await cleanupReviewerSeatCredentials(area)
  assert.equal(existsSync(fresh.directory), false)
  assert.equal(await removeReviewerArea(area, f.runner), 'kept')
  assert.equal(readFileSync(join(area.checkout, 'keep.txt'), 'utf8'), 'someone else’s work')
})

test('Quick cannot prepare copies and cleanup never follows a link outside the reviewer area', async t => {
  const f = await createGitFixture()
  if (!f) return t.skip('Git unavailable')
  t.after(() => f.cleanup())
  const area = await createReviewerArea(join(f.root, 'areas'))
  const quick = await startVerificationAttempt(area.root, 'quick')
  const file = join(area.helper, 'seat-receipt.json')
  writeFileSync(file, JSON.stringify({ attempt: quick.id, verificationMode: 'quick' }))
  assert.throws(() => execFileSync(process.execPath, [verify, quick.id, 'prepare', 'head'],
    { env: { ...f.env, COPILOT_DESKTOP_SEAT_RECEIPT: file }, stdio: 'pipe' }), /Verified or Deep/)
  assert.equal(existsSync(join(area.root, 'v-' + quick.id)), false)
  const outside = join(f.root, 'outside')
  mkdirSync(outside)
  const target = join(outside, 'v-0123456789abcdef')
  mkdirSync(target)
  symlinkSync(outside, join(area.root, 'v-1123456789abcdef'), 'junction')
  assert.ok(await clearVerificationCopies(area.root))
  assert.ok(existsSync(target))
  renameSync(area.root, area.root + '-original')
  symlinkSync(outside, area.root, 'junction')
  assert.equal(await clearVerificationCopies(area.root), false)
  assert.ok(existsSync(target))
  rmSync(area.root)
})

test('verification progress is bounded display data with unknown tokens distinct from zero', () => {
  const report = { sequence: 1, identified: 3, verifying: 1, confirmed: 1, disproved: 0, inconclusive: 1,
    tests: [{ name: 'Empty document', revision: 'base', result: 'passed' }] }
  assert.deepEqual(readVerificationReport(report), report)
  assert.equal(readVerificationReport({ ...report, tokens: 0 })?.tokens, 0)
  for (const invalid of [{ verifying: -1 }, { sequence: 0 }, { sequence: 0.5 }, { tokens: Infinity }, { confirmed: 2 },
    { identified: '3' }, { output: 'not permitted' }, { tests: null }, { tests: Array(33).fill(report.tests[0]) }]) {
    assert.equal(readVerificationReport({ ...report, ...invalid }), null)
  }
  for (const invalid of [{ name: 'token=secret' }, { name: '/a/path' }, { name: 'a'.repeat(65) },
    { name: 'abc\n' }, { name: 'abc\u202e' }, { revision: 'checkout' }, { result: 'approved' }, { command: 'raw' }]) {
    assert.equal(readVerificationReport({ ...report, tests: [{ ...report.tests[0], ...invalid }] }), null)
  }
})
