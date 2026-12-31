import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { forgeMergeable } from '../../resources/pr-workflows/pr-revision.mjs'
import { createGitFixture } from './fixtures/git-fixture.js'
import { GitRunner, resolveGitExecutable, type GitRunOptions } from './git-runner.js'
import { confirmLivePair, inspectTargetAdvance, requireCleanAdvance, retentionAdvice, RetentionRefused, type TargetAdvance } from './pr-review-retention.js'
import { ReviewMoved, type ReviewEvidence } from './pr-review-revision.js'
import { canReviewUpdate, checkedPause, pauseAdvice, pauseNextStep } from './pr-review-pause.js'

const head = 'a'.repeat(40)
const base = 'b'.repeat(40)
const other = 'c'.repeat(40)
const refused = (needs: string, message = /./) => (error: unknown) =>
  error instanceof RetentionRefused && error.needs === needs && message.test(error.message)

test('interrupted review requires an exact resolution, with a fresh-review fallback on older Git', () => {
  const pair = { head, base }
  const merge = (merge: TargetAdvance['merge']) => ({ ancestry: 'ancestor' as const, merge })
  const conflict = checkedPause(pair, merge('conflict'))
  assert.equal(canReviewUpdate(conflict), false)
  assert.match(pauseAdvice(conflict), /Waiting for the author to push a resolution/)
  assert.match(pauseNextStep({ ...conflict, atLimit: true, waitingForSeats: false }), /handoff/)
  assert.match(pauseNextStep({ ...conflict, atLimit: false, waitingForSeats: true }), /all reviewers/)
  const missing = checkedPause(pair, { ancestry: 'missing', merge: 'unknown' })
  assert.equal(canReviewUpdate(missing), false)
  assert.match(pauseAdvice(missing), /fetch both PR branches/)
  for (const advance of [undefined, merge('unknown')]) {
    const unverified = checkedPause(pair, advance)
    assert.equal(canReviewUpdate(unverified), false)
    assert.doesNotMatch(pauseAdvice(unverified), /conflict/)
  }
  const oldGit = checkedPause(pair, merge('old-git'))
  assert.ok(canReviewUpdate(oldGit))
  assert.match(pauseAdvice(oldGit), /could not check/)
  assert.ok(!canReviewUpdate(checkedPause(pair, merge('old-git'), conflict)))
  const rewritten = checkedPause(pair, { ancestry: 'rewritten', merge: 'unknown' })
  assert.ok(!canReviewUpdate(rewritten))
  assert.match(pauseAdvice(rewritten), /Stop this run.*ask the person.*new review/)
  assert.ok(canReviewUpdate(checkedPause({ head, base: other }, merge('clean'), conflict)))
})

test('each forge answer is only trusted for what it says', () => {
  const cases: [string, Record<string, unknown>, boolean | null][] = [
    ['github', { mergeable: true }, true], ['github', { mergeable: false }, false],
    ['github', { mergeable: null }, null], ['github', {}, null], ['github', { mergeable: 'true' }, null],
    ['gitea', { mergeable: true }, true], ['gitea', { mergeable: false }, null],
    ['gitee', { mergeable: true }, true], ['gitee', { mergeable: false }, null], ['gitee', {}, null],
    ['gitlab', { merge_status: 'can_be_merged' }, true],
    ['gitlab', { merge_status: 'can_be_merged', detailed_merge_status: 'mergeable', has_conflicts: false }, true],
    // Pending CI is not a conflict. It is checked separately before a merge.
    ['gitlab', { merge_status: 'can_be_merged', detailed_merge_status: 'ci_must_pass' }, true],
    ['gitlab', { merge_status: 'can_be_merged', has_conflicts: true }, false],
    ['gitlab', { merge_status: 'can_be_merged', detailed_merge_status: 'need_rebase' }, null],
    ['gitlab', { merge_status: 'cannot_be_merged' }, false],
    ['gitlab', { merge_status: 'unchecked' }, null], ['gitlab', { merge_status: 'checking' }, null],
    ['gitlab', { merge_status: 'cannot_be_merged_recheck' }, null], ['gitlab', { mergeable: true }, null],
  ]
  for (const [forge, pull, expected] of cases) assert.equal(forgeMergeable(forge, pull), expected, forge + JSON.stringify(pull))
})

test('the exact pair decides: clean, conflicting, rewritten and missing targets', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'retention-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd: folder, encoding: 'utf8' }).trim()
  const commit = async (file: string, text: string) => {
    await writeFile(join(folder, file), text + '\n')
    git('add', file)
    git('commit', '-qm', text)
    return git('rev-parse', 'HEAD')
  }
  git('init', '-qb', 'main')
  const start = await commit('shared.txt', 'start')
  git('checkout', '-qb', 'feature')
  const pr = await commit('shared.txt', 'pull request')
  git('checkout', '-q', 'main')
  const clean = await commit('elsewhere.txt', 'clean')
  const cleaner = await commit('another.txt', 'cleaner')
  const conflict = await commit('shared.txt', 'conflict')
  git('checkout', '-qB', 'rewritten', start)
  const rewritten = await commit('rewritten.txt', 'rewritten')

  const executable = await resolveGitExecutable()
  assert.ok(executable)
  const runner = new GitRunner({ gitPath: executable.path, gitVersion: executable.version, hooksDirectory: join(folder, 'no-hooks') })
  const inspect = (from: string, live: string) => inspectTargetAdvance(runner, folder, from, { head: pr, base: live })
  const before = git('status', '--porcelain') + git('for-each-ref')
  assert.deepEqual(await inspect(start, clean), { ancestry: 'ancestor', merge: 'clean' })
  assert.deepEqual(await inspect(clean, cleaner), { ancestry: 'ancestor', merge: 'clean' })
  assert.deepEqual(await inspect(cleaner, conflict), { ancestry: 'ancestor', merge: 'conflict' })
  assert.deepEqual(await inspect(clean, rewritten), { ancestry: 'rewritten', merge: 'unknown' })
  assert.deepEqual(await inspect(clean, start), { ancestry: 'rewritten', merge: 'unknown' }, 'a target that went back')
  assert.deepEqual(await inspect(start, other), { ancestry: 'missing', merge: 'unknown' })
  assert.equal(git('status', '--porcelain') + git('for-each-ref'), before, 'nothing in the checkout changed')
  // A replace ref must not turn a rewritten or conflicting target into a clean one.
  git('replace', conflict, clean)
  assert.deepEqual(await inspect(clean, conflict), { ancestry: 'ancestor', merge: 'conflict' })
})

test('a clean target advance can still break a caller introduced by the PR', async t => {
  const fixture = await createGitFixture()
  assert.ok(fixture)
  t.after(() => fixture.cleanup())
  const folder = fixture.repo('contract')
  const git = (...args: string[]) => fixture.plain(folder, ...args).trim()
  const commit = async (file: string, contents: string) => {
    await writeFile(join(folder, file), contents + '\n')
    git('add', file)
    git('commit', '-qm', file)
    return git('rev-parse', 'HEAD')
  }
  const reviewedBase = await commit('settings.json', '{"delayMs":1000}')
  git('checkout', '-qb', 'feature')
  const reviewedHead = await commit('caller.cjs', "console.log(require('./settings.json').delayMs)")
  const runCaller = () => execFileSync(process.execPath, ['caller.cjs'], { cwd: folder, encoding: 'utf8' }).trim()
  assert.equal(runCaller(), '1000')
  git('checkout', '-q', 'main')
  const compatible = await commit('settings.json', '{"delayMs":1000,"seconds":1}')
  const breaking = await commit('settings.json', '{"seconds":1}')

  for (const [target, expected] of [[compatible, '1000'], [breaking, 'undefined']] as const) {
    const pair = { head: reviewedHead, base: target }
    const advance = await inspectTargetAdvance(fixture.runner, folder, reviewedBase, pair)
    assert.deepEqual(advance, { ancestry: 'ancestor', merge: 'clean' })
    requireCleanAdvance(advance, reviewedBase, pair)
    // Exercise the actual merge result in the disposable repository, with the same PR head in both cases.
    const tree = git('merge-tree', '--write-tree', target, reviewedHead)
    git('checkout', tree, '--', 'settings.json', 'caller.cjs')
    assert.equal(runCaller(), expected)
  }
})

test('Git without merge-tree --write-tree and a failed Git call prove nothing', async () => {
  const inspect = (answers: (options: GitRunOptions) => object) => inspectTargetAdvance({
    run: async (options: GitRunOptions) => ({ exitCode: 0, timedOut: false, cancelled: false, stdoutTruncated: false, ...answers(options) }),
  } as unknown as GitRunner, 'folder', base, { head, base: other })
  const merge = (answer: object) => inspect(({ args }) => args[0] === 'merge-tree' ? answer : {})
  assert.equal((await merge({ exitCode: 129 })).merge, 'old-git')
  assert.equal((await merge({ exitCode: 128 })).merge, 'unknown')
  assert.equal((await merge({ exitCode: 0, timedOut: true })).merge, 'unknown')
  assert.equal((await inspect(({ args }) => args[0] === 'merge-base' ? { exitCode: 128 } : {})).ancestry, 'unknown')
  assert.equal((await inspect(() => ({ cancelled: true }))).ancestry, 'unknown')
})

test('only a clean normal advance passes, and only a proven change is final', () => {
  const check = (advance?: TargetAdvance) => () => requireCleanAdvance(advance, base, { head, base: other })
  check({ ancestry: 'ancestor', merge: 'clean' })()
  assert.throws(check({ ancestry: 'rewritten', merge: 'unknown' }), refused('review', /rewritten/))
  assert.throws(check({ ancestry: 'ancestor', merge: 'conflict' }), refused('review', /conflicts/))
  assert.throws(check({ ancestry: 'missing', merge: 'unknown' }), refused('retry', /Fetch both/))
  assert.throws(check({ ancestry: 'ancestor', merge: 'old-git' }), refused('retry', /Git 2\.38/))
  assert.throws(check({ ancestry: 'ancestor', merge: 'unknown' }), refused('retry'))
  assert.throws(check({ ancestry: 'unknown', merge: 'unknown' }), refused('retry'))
  assert.throws(check(), refused('retry'), 'a worker that did not answer')
})

test('the last read waits for mergeability and refuses every other change', async () => {
  const live = (change: object = {}, pull: object = {}) => ({ supported: true, snapshot: {
    head, base, mergeable: true, forge: 'github', open: true, merged: false, sameRepo: true, items: [], actorId: 8, actorLogin: 'owner',
    pull: { number: 12, authorId: 8, headRef: 'fix/one', baseRef: 'main', headRepo: 'owner/repo', baseRepo: 'owner/repo', ...pull }, ...change,
  } }) as ReviewEvidence
  let pauses = 0
  const confirm = async (reads: ReviewEvidence[], options: { mergeable?: boolean; origin?: { head: string; base: string } } = {}) => {
    let read = 0
    pauses = 0
    await confirmLivePair({
      target: { prNumber: 12, refs: { headRef: 'fix/one', baseRef: 'main' } } as Parameters<typeof confirmLivePair>[0]['target'],
      pair: { head, base }, mergeable: options.mergeable ?? true,
      read: async () => reads[Math.min(read++, reads.length - 1)]!,
      origin: async () => options.origin ?? { head, base },
      pause: async () => { pauses++ },
    })
  }
  await confirm([live()])
  assert.equal(pauses, 0)
  await confirm([live({ mergeable: null }), live({ mergeable: false }), live()])
  assert.equal(pauses, 2)
  await confirm([live({ mergeable: null })], { mergeable: false })
  await assert.rejects(confirm([live({ mergeable: null })]), refused('retry', /not confirmed yet/))
  await assert.rejects(confirm([live({ mergeable: undefined })]), refused('retry', /not confirmed yet/))
  await assert.rejects(confirm([live({ mergeable: false })]), refused('retry', /cannot be merged/))
  await assert.rejects(confirm([live({ base: other })], { origin: { head, base: other } }), refused('retry', /moved again/))
  await assert.rejects(confirm([live({ head: other })], { origin: { head: other, base } }), refused('review', /head changed/))
  await assert.rejects(confirm([live()], { origin: { head, base: other } }), refused('retry', /origin/))
  await assert.rejects(confirm([live({}, { baseRef: 'release' })]), ReviewMoved)
  await assert.rejects(confirm([live({ open: false })]), error => error instanceof ReviewMoved && error.action === 'stop')
})

test('advice matches what the author can still do', () => {
  assert.match(retentionAdvice(new RetentionRefused('Unknown.', 'retry'), true), /Retry finish/)
  assert.match(retentionAdvice(new RetentionRefused('Conflict.', 'review'), true), /Start a new review/)
  assert.equal(retentionAdvice(new RetentionRefused('Conflict.', 'review'), false), 'Conflict.')
})
