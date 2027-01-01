import { hiddenSlotError } from './reviewer-capacity.js'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { normalizeDesktopConfig } from './desktop-config.js'
import { resolveGitExecutable, GitRunner, type GitRunOptions } from './git-runner.js'
import { prepareTieredInput, readTieredRevision, reviewDiffLocations, sameTieredRevision } from './tiered-review-input.js'
import { readTieredProviderResult, tieredProvider } from './tiered-review-provider.js'
import { DEFAULT_TIERED_REVIEW, tieredReviewPlan, validateTieredReview } from './tiered-review-settings.js'
import { checkDecisions, groupFindings, parseFindings, ReviewSeatError, TieredReviews, type ReviewFinding, type ReviewInput, type TieredReviewView } from './tiered-review.js'
import { LinuxTieredInput } from './wsl-linux-tiered.js'
import { wslCheckerContext } from './wsl-workflow-source.js'
import type { WslClient } from './wsl-client.js'

const revision = {
  repository: 'owner/project', number: 12, head: 'a'.repeat(40), headRef: 'change', base: 'b'.repeat(40), baseRef: 'main',
}
const diff = [
  'diff --git a/src/main.ts b/src/main.ts', '--- a/src/main.ts', '+++ b/src/main.ts', '@@ -1,2 +1,2 @@',
  ' import { validate } from "./helpers.js"', '-validate(value)', '+send(value)',
].join('\n')
const finding: ReviewFinding = {
  path: 'src/main.ts', side: 'head', line: 2, severity: 'critical', description: 'The request no longer checks the input',
  failure: 'send accepts invalid input', trigger: 'The value was not validated',
  evidence: 'send receives the value before validation', relatedPaths: ['src/helpers.ts'], symbol: 'validate',
}
const reviewResponse = JSON.stringify({ findings: [finding] })
const reviewers = ['one', 'two', 'three'].map(id => ({ id, cli: 'codex' as const, model: 'chosen' }))
const settings = { ...DEFAULT_TIERED_REVIEW, tier: 'lite' as const, reviewers, concurrency: 2, quorum: 3 }
const input = (dispose = async () => {}): ReviewInput => ({
  revision, diff, locate: reviewDiffLocations(diff), dispose,
  checkerContext: async () => ({ 'head:src/helpers.ts': 'export function validate(value: string) { return value.trim() }' }),
})
const url = 'https://github.com/owner/project/pull/12'
const candidate = (views: TieredReviews): TieredReviewView => views.views()[0]!
async function until(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 100 && !predicate(); index++) await delay(5)
  assert.ok(predicate(), 'the review should reach the expected state')
}

test('old desktop settings inherit Existing and tier assignments are independent of existing reviewer rows', () => {
  const old = normalizeDesktopConfig({})
  assert.equal(old.tieredReview.tier, 'existing')
  const saved = normalizeDesktopConfig({ tieredReview: settings })
  assert.deepEqual(saved.tieredReview.reviewers, reviewers)
  assert.deepEqual(saved.reviewerEntries, old.reviewerEntries)
  assert.throws(() => validateTieredReview({ ...settings, concurrency: 17 }), /concurrency/)
  assert.throws(() => tieredReviewPlan({ ...settings, tier: 'max' }), /Assign a checker/)
})

test('locations must be in a hunk on the correct side and empty results are valid', () => {
  assert.deepEqual(parseFindings(reviewResponse, input()), { findings: [finding], discarded: 0 })
  assert.deepEqual(parseFindings('{"findings":[]}', input()), { findings: [], discarded: 0 })
  assert.equal(parseFindings(JSON.stringify({ findings: [{ ...finding, line: 1 }] }), input()).findings[0]?.line, 1)
  for (const bad of [{ ...finding, line: 3 }, { ...finding, path: '../other' }, { ...finding, severity: 'unknown' }]) {
    assert.throws(() => parseFindings(JSON.stringify({ findings: [bad] }), input()), /location|severity/)
  }
  assert.throws(() => parseFindings('{}', input()))
})

test('an invalid anchor does not discard valid findings from the same reviewer', () => {
  const response = JSON.stringify({ findings: [{ ...finding, line: 800 }, finding] })
  assert.deepEqual(parseFindings(response, input()), { findings: [finding], discarded: 1 })
})

test('nearby findings agreeing on the trigger and failure are consolidated despite differently phrased evidence', () => {
  const common = { ...finding, failure: 'Saved reviewer model fails validation', trigger: 'User restores a custom reviewer model' }
  const groups = groupFindings([
    { seat: 'one', findings: [{ ...common, description: 'Restoring a custom reviewer fails', evidence: 'The value of `--custom-model` is compared with `workspace-own-model`.' }] },
    { seat: 'two', findings: [{ ...common, line: 3, symbol: '', description: 'The restart check compares the wrong select value', evidence: "The expected 'workspace-own-model' comes from a textbox. The dropdown returns '--custom-model'." }] },
  ], 2)
  assert.equal(groups.length, 1)
  assert.equal(groups[0]?.quorum, true)
})

test('matching grounded defect roles consolidate paraphrases while swapped roles stay distinct', () => {
  const match = {
    defect: 'missing-validation' as const, condition: 'invalid-input' as const, operation: 'send',
    invariant: 'value', source: 'value', destination: 'send', triggerValue: 'invalid',
  }
  const first = { ...finding, failure: 'send forwards unvalidated value', trigger: 'Caller passes invalid value', match }
  const second = { ...finding, failure: 'Unvalidated value reaches send', trigger: 'An invalid value is passed',
    description: 'The request is sent without checking the input', symbol: 'send', match }
  const third = { ...second, match: { ...match, source: 'send', destination: 'value' } }
  const groups = groupFindings([
    { seat: 'first', findings: [first] }, { seat: 'second', findings: [second] }, { seat: 'third', findings: [third] },
  ], 2)
  assert.deepEqual(groups.map(group => [group.sources.length, group.quorum]), [[2, true], [1, false]])
  assert.deepEqual(parseFindings(JSON.stringify({ findings: [first] }), input()).findings[0]?.match, match)
})

test('two different invalid fields cannot share votes even with the same operation and trigger literal', () => {
  const match = {
    defect: 'missing-validation' as const, condition: 'invalid-input' as const, operation: 'send',
    invariant: 'options.timeoutMs', source: 'options', destination: 'send', triggerValue: '0',
  }
  const first = { ...finding, failure: 'Requests expire immediately', trigger: 'options.timeoutMs is 0', match }
  const second = { ...first, failure: 'Batching stalls', trigger: 'options.batchSize is 0', match: { ...match, invariant: 'options.batchSize' } }
  const groups = groupFindings([{ seat: 'one', findings: [first] }, { seat: 'two', findings: [second] }], 2)
  assert.deepEqual(groups.map(group => [group.sources.length, group.quorum]), [[1, false], [1, false]])
})

test('equivalent findings get one vote per reviewer and conflicting or minority critical findings are kept', () => {
  const contrast: ReviewFinding = { ...finding, description: 'The request now checks the input', failure: 'send rejects invalid input', severity: 'medium' }
  const groups = groupFindings([
    { seat: 'one', findings: [finding, finding, contrast] },
    { seat: 'two', findings: [{ ...finding, description: 'The request no longer checks the input.' }] },
  ], 3)
  assert.deepEqual(groups.map(group => [group.finding.severity, group.sources.length, group.quorum]), [
    ['critical', 2, false], ['medium', 1, false],
  ])
})

test('findings at one location that cite the same calls stay distinct when the defects differ', () => {
  const evidence = 'The `saveUser` function calls `writeUser`.'
  const first = { ...finding, symbol: 'saveUser', evidence, failure: 'Invalid users are stored', trigger: 'Validation returns false' }
  const second = { ...first, failure: 'Storage exceptions escape the caller', trigger: 'writeUser throws an error' }
  const groups = groupFindings([{ seat: 'first', findings: [first] }, { seat: 'second', findings: [second] }], 2)
  assert.deepEqual(groups.map(group => [group.sources.length, group.quorum]), [[1, false], [1, false]])
})

test('reversing the source and destination cannot satisfy the vote threshold', () => {
  const first = { ...finding, failure: 'Restore overwrites the primary file with the backup', trigger: 'A recovery starts' }
  const second = { ...first, failure: 'Restore overwrites the backup file with the primary' }
  const groups = groupFindings([{ seat: 'first', findings: [first] }, { seat: 'second', findings: [second] }], 2)
  assert.deepEqual(groups.map(group => group.quorum), [false, false])
})

test('the prose fallback preserves string literals and case-sensitive fields', () => {
  const report = (trigger: string) => parseFindings(JSON.stringify({ findings: [{ ...finding, trigger }] }), input()).findings
  for (const [left, right] of [["delay === '0'", 'delay === 0'], ['options.timeoutMs is 0', 'options.timeoutMS is 0']]) {
    const groups = groupFindings([{ seat: 'first', findings: report(left!) }, { seat: 'second', findings: report(right!) }], 2)
    assert.deepEqual(groups.map(group => group.quorum), [false, false])
  }
})

test('structured matching preserves the concrete literal type of a trigger', () => {
  const match = {
    defect: 'missing-validation' as const, condition: 'invalid-input' as const, operation: 'send',
    invariant: 'delay', source: 'delay', destination: 'send', triggerValue: '0',
  }
  const retained = (triggerValue: string) => parseFindings(JSON.stringify({
    findings: [{ ...finding, match: { ...match, triggerValue } }],
  }), input()).findings
  const numeric = retained('0'), string = retained("'0'")
  assert.equal(string[0]?.match?.triggerValue, "'0'")
  const groups = groupFindings([{ seat: 'first', findings: numeric }, { seat: 'second', findings: string }], 2)
  assert.deepEqual(groups.map(group => group.quorum), [false, false])
})

test('checker confirmation and rejection require a quote in pinned cross-file context', () => {
  const groups = groupFindings([{ seat: 'one', findings: [finding] }], 1)
  const context = { 'head:src/helpers.ts': 'return value.trim()' }
  const answer = { id: 1, verdict: 'rejected', path: 'head:src/helpers.ts', quote: 'value.trim()', reason: 'The helper trims the validated value' }
  assert.equal(checkDecisions(JSON.stringify({ decisions: [answer] }), groups, context).decisions.get(1)?.verdict, 'rejected')
  assert.throws(() => checkDecisions(JSON.stringify({ decisions: [{ ...answer, quote: 'unknown()' }] }), groups, context), /pinned source/)
  assert.throws(() => checkDecisions(JSON.stringify({ decisions: [{ ...answer, path: 'toString' }] }), groups, context), /pinned source/)
})

test('Linux checker keeps grounded decisions and reports incomplete symbol coverage', async () => {
  const source = input()
  const worker = new LinuxTieredInput()
  const prepared: ReviewInput = { ...source, async checkerContext(findings, signal, warn) {
    warn?.('Related symbol lookup did not complete')
    return source.checkerContext(findings, signal)
  } }
  // Stand in for a prepared Linux repository without running Git or a provider.
  Object.assign(worker, { input: Promise.resolve(prepared) })
  const client = { call: (request: Extract<import('./wsl-protocol.js').WslRequest,{op:'tier-context'}>) =>
    worker.request('/tmp', null!, request) } as unknown as WslClient
  const runs = new TieredReviews(plan => hiddenSlotError(0, 2, plan.concurrency), () => {})
  const plan = tieredReviewPlan({ ...settings, tier: 'balanced', checker: { ...reviewers[0]!, id: 'verify' } })
  runs.start('project', url, plan, {
    prepare: async () => ({ ...source, checkerContext: wslCheckerContext(client, () => {}), dispose: () => worker.close() }),
    verify: async () => true,
    async run(entry) {
      if (entry.id !== 'verify') return { message: reviewResponse }
      return { message: JSON.stringify({ decisions: [
        { id: 1, verdict: 'confirmed', path: 'head:src/helpers.ts', quote: 'return value.trim()', reason: 'Source checks the value' },
      ] }) }
    },
  })
  await until(() => !runs.hasActive())
  const result = candidate(runs)
  assert.equal(result.findings[0]?.decision?.verdict, 'confirmed')
  assert.equal(result.checker?.detail, 'Related symbol lookup did not complete')
  assert.equal(result.degraded, true)
})

test('a checker quote mismatch keeps independently grounded decisions and marks the run degraded', async () => {
  const plan = tieredReviewPlan({ ...settings, tier: 'balanced', checker: { ...reviewers[0]!, id: 'verify' } })
  const twoFindings = JSON.stringify({ findings: [finding, { ...finding, failure: 'An independent operation fails' }] })
  const runs = new TieredReviews(plan => hiddenSlotError(0, 2, plan.concurrency), () => {})
  runs.start('project', url, plan, {
    prepare: async () => input(),
    verify: async () => true,
    async run(entry) {
      if (entry.id !== 'verify') return { message: twoFindings }
      const grounded = { id: 1, verdict: 'confirmed', path: 'head:src/helpers.ts', quote: 'return value.trim()', reason: 'Source checks the value' }
      return { message: JSON.stringify({ decisions: [grounded, { ...grounded, id: 2, quote: 'not in the pinned code' }] }) }
    },
  })
  await until(() => !runs.hasActive())
  const result = candidate(runs)
  assert.equal(result.degraded, true)
  assert.deepEqual(result.findings.map(group => group.decision?.verdict), ['confirmed', undefined])
  assert.match(result.checker?.detail ?? '', /did not receive a valid/)
})

test('partial failures and a moved base leave observed findings visible', async () => {
  let high = 0, active = 0, holdsFirstWave = false
  const runs = new TieredReviews(plan => hiddenSlotError(0, 2, plan.concurrency), () => {})
  runs.start('project', url, tieredReviewPlan(settings), {
    prepare: async () => input(),
    verify: async exact => sameTieredRevision(exact, { ...revision, base: 'c'.repeat(40) }),
    async run(entry, _prompt, packet) {
      assert.deepEqual(packet, { revision, diff })
      high = Math.max(high, ++active)
      await delay(11)
      active--
      if (entry.id === 'three') holdsFirstWave = high === 2 && runs.slots() === 2
      if (entry.id === 'one') throw new ReviewSeatError('unavailable', 'Model unavailable')
      return { message: entry.id === 'two' ? reviewResponse : '{missed' }
    },
  })
  assert.throws(() => runs.start('project', url, tieredReviewPlan(settings), null!), /already running/)
  for (const equivalent of [url + '/', url.replace('owner', 'Owner') + '#discussion']) {
    assert.throws(() => runs.start('project', equivalent, tieredReviewPlan(settings), null!), /already running/)
  }
  assert.equal(runs.views().length, 1)
  await until(() => !runs.hasActive())
  const result = candidate(runs)
  assert.equal(high, 2)
  assert.ok(holdsFirstWave)
  assert.equal(result.freshness, 'stale')
  assert.equal(result.degraded, true)
  assert.match(result.detail!, /Quorum requires 3/)
  assert.deepEqual(result.reviewers.map(seat => seat.state), ['unavailable', 'succeeded', 'invalid'])
  assert.equal(result.findings[0]?.sources.length, 1)
})

test('shared admission rejects missing capacity and retains the reservation across the checker handoff', async () => {
  const plan = tieredReviewPlan({ ...settings, tier: 'balanced', checker: { ...reviewers[0]!, id: 'verify' } })
  let free = 1
  const runs = new TieredReviews(plan => hiddenSlotError(runs.slots(), free, plan.concurrency), () => {})
  assert.throws(() => runs.start('project', url, plan, null!), /0\/1 hidden reviewer slots.*2 more requested/)
  free = 2
  let started = 0
  runs.start('project', url, plan, {
    prepare: async () => input(),
    verify: async () => true,
    async run(entry, _prompt, packet) {
      if (entry.id !== 'verify') { started++; return { message: reviewResponse } }
      assert.equal(started, reviewers.length)
      assert.equal(runs.slots(), 2)
      assert.deepEqual(runs.reservations(), [{ id: runs.views()[0]!.id, phase: 'checking', slots: 2 }])
      assert.ok('context' in packet)
      return { message: '{"decisions":[{"id":1,"verdict":"confirmed","reason":"The caller must validate first","path":"head:src/helpers.ts","quote":"return value.trim()"}]}' }
    },
  })
  await until(() => !runs.hasActive())
  assert.deepEqual(runs.reservations(), [])
  assert.equal(candidate(runs).findings[0]?.decision?.verdict, 'confirmed')
  assert.equal(candidate(runs).freshness, 'current')
})

test('cancellation during preparation disposes an input that completed after cancellation', async () => {
  let disposed = false
  const runs = new TieredReviews(plan => hiddenSlotError(0, 2, plan.concurrency), () => {})
  const id = runs.start('project', url, tieredReviewPlan(settings), {
    async prepare() { await delay(10); return input(async () => { disposed = true }) },
    verify: async () => { throw new Error('Should not verify') },
    run: async () => { throw new Error('Should not start') },
  })
  runs.cancel(id)
  await until(() => !runs.hasActive())
  assert.equal(candidate(runs).phase, 'cancelled')
  assert.ok(disposed)
})

test('checker cancellation retains findings and timeout stops queued seats', async () => {
  const plan = tieredReviewPlan({ ...settings, tier: 'max', checker: { ...reviewers[0]!, id: 'verify' } })
  const runs = new TieredReviews(plan => hiddenSlotError(0, 2, plan.concurrency), () => {})
  const id = runs.start('project', url, plan, {
    prepare: async () => input(),
    verify: async () => true,
    async run(entry, _prompt, _packet, signal) {
      if (entry.id === 'verify') await delay(200, undefined, { signal })
      return { message: reviewResponse }
    },
  })
  await until(() => candidate(runs).checker?.state === 'running')
  runs.cancel(id)
  await until(() => !runs.hasActive())
  assert.equal(candidate(runs).phase, 'cancelled')
  assert.equal(candidate(runs).checker?.state, 'cancelled')
  assert.equal(candidate(runs).findings[0]?.sources.length, 3)
  const history = new TieredReviews(plan => hiddenSlotError(0, 1, plan.concurrency), () => {})
  history.start('project', url, { ...plan, concurrency: 1, timeoutMs: 20 }, {
    prepare: async () => input(),
    verify: async () => true,
    async run(_entry, _prompt, _packet, signal) {
      await delay(200, undefined, { signal })
      return { message: reviewResponse }
    },
  })
  await until(() => !history.hasActive())
  assert.equal(candidate(history).phase, 'timed-out')
  assert.deepEqual(candidate(history).reviewers.map(seat => seat.state), ['timed-out', 'timed-out', 'timed-out'])
})

test('provider adapters only accept structured messages from completed turns and expose usage', () => {
  const message = '{"findings":[]}'
  assert.deepEqual(readTieredProviderResult('claude', JSON.stringify({
    type: 'result', subtype: 'success', is_error: false, result: message, usage: { output_tokens: 12 }, total_cost_usd: 0.02,
  })), { message, usage: { outputTokens: 12, costUsd: 0.02 } })
  // An answer that the CLI checked against the schema comes beside the text.
  for (const [structured_output, expected] of [[{ findings: [] }, message], [null, 'Here it is'], [undefined, 'Here it is']] as const) {
    assert.equal(readTieredProviderResult('claude', JSON.stringify({
      type: 'result', subtype: 'success', is_error: false, result: 'Here it is', structured_output,
    })).message, expected)
  }
  const codexMessage = { type: 'item.completed', item: { type: 'agent_message', text: message } }
  assert.throws(() => readTieredProviderResult('codex', JSON.stringify(codexMessage)), /did not complete/)
  assert.equal(readTieredProviderResult('codex', [codexMessage, { type: 'turn.completed' }].map(row => JSON.stringify(row)).join('\n')).message, message)
})

test('an unsupported tiered reviewer fails closed before model resolution', async () => {
  const run = tieredProvider({
    root: 'unused',
    resolve: async () => { throw new Error('Must not probe any CLI') },
    catalog: async () => { throw new Error('Must not substitute a model') },
  })
  await assert.rejects(run({ id: 'no', cli: 'copilot', model: 'chosen' }, '', {}, new AbortController().signal),
    { status: 'unavailable', message: 'This provider has no verified read-only tiered review mode' })
})

test('GitHub revision parsing requires the precise open PR and pins both refs', async () => {
  const pull = { number: 12, state: 'open', user: { id: 8 },
    head: { sha: revision.head, ref: revision.headRef, repo: { full_name: revision.repository } },
    base: { sha: revision.base, ref: revision.baseRef, repo: { full_name: revision.repository } },
  }
  const api = async (path: string) => path === 'user' ? { id: 8 } : pull
  assert.deepEqual(await readTieredRevision(api, url), revision)
  assert.equal(sameTieredRevision(revision, { ...revision, baseRef: 'release' }), false)
  assert.equal(await readTieredRevision(async () => ({ ...pull, state: 'closed' }), url), null)
  assert.equal(await readTieredRevision(async () => ({ ...pull, head: { ...pull.head, repo: { full_name: 'fork/project' } } }), url), null)
  await assert.rejects(readTieredRevision(async path => path === 'user' ? { id: 9 } : pull, url), /your own/)
})

test('isolated Git preparation uses the merge-base diff and reads pinned surrounding code', async t => {
  const executable = await resolveGitExecutable()
  if (!executable?.supported) return t.skip('Git is unavailable')
  const root = await mkdtemp(join(tmpdir(), 'tiered-review-fixture-'))
  const exec = (args: string[]) => execFileSync(executable.path, args, { cwd: root, encoding: 'utf8' }).trim()
  try {
    exec(['init', '-b', 'main', '--quiet'])
    exec(['config', 'user.email', 'review@example.invalid'])
    exec(['config', 'user.name', 'Test fixture'])
    const tail = Array.from({ length: 500 }, (_, index) => `// fixture line ${index + 2}${index < 38 ? ' '+ 'x'.repeat(550) : ''}\n`).join('')
    await writeFile(join(root, 'send.ts'), 'validate(value)\n' + tail)
    for (let index = 0; index < 3; index++) {
      await writeFile(join(root, `a-bundle-${index}.js`), 'const validateBundle = "' + 'x'.repeat(31_000) + '"\n')
    }
    for (let index = 0; index < 80; index++) {
      await writeFile(join(root, `early-${String(index).padStart(2, '0')}.js`), '// id\n'.repeat(4))
    }
    await writeFile(join(root, 'helper.ts'), '// id\n'.repeat(4) + '// Unchanged helper setup\n'.repeat(396) +
      'export function validate(value: string | null) {\n  if (value === null) return ""\n  return value.trim()\n}\n')
    await writeFile(join(root, 'options.ts'), 'export const allowNull = false\n')
    const huge = Array.from({ length: 3000 }, (_, index) => `// source line ${index + 1} ${'-'.repeat(90)}`)
    huge[2600] = 'const receipt = priorReceipt'
    await writeFile(join(root, 'huge.ts'), huge.join('\n'))
    const wide = Array.from({ length: 1760 }, (_, index) => `// source line ${index + 1} ${'-'.repeat(80)}`)
    const anchors = Array.from({ length: 8 }, (_, index) => 100 + 220 * index)
    await writeFile(join(root, 'wide.ts'), wide.join('\n'))
    const guard = '  if (amount === 0) {'
    const short = ['function receipt(amount: number) {', guard, '    return defaultReceipt()', '  }', '}']
    await writeFile(join(root, 'short.ts'), short.join('\n'))
    exec(['add', '.'])
    exec(['commit', '-qm', 'common parent'])
    exec(['switch', '-qc', 'change'])
    await writeFile(join(root, 'send.ts'), 'send(value)\n' + tail)
    huge[2600] = 'const receipt = await chargeAgain()'
    await writeFile(join(root, 'huge.ts'), huge.join('\n'))
    for (const line of anchors) wide[line - 1] = `const fixture${line} = call(${line})`
    await writeFile(join(root, 'wide.ts'), wide.join('\n'))
    short[2] = '    return'
    await writeFile(join(root, 'short.ts'), short.join('\n'))
    exec(['commit', '-qam', 'change'])
    const head = exec(['rev-parse', 'HEAD'])
    exec(['update-ref', 'refs/pull/12/head', head])
    exec(['switch', '-q', 'main'])
    await writeFile(join(root, 'base-only.txt'), 'base branch advances\n')
    exec(['add', 'base-only.txt'])
    exec(['commit', '-qm', 'base moves independently'])
    const base = exec(['rev-parse', 'HEAD'])
    let simulateGrepFailure = false
    class FixtureRunner extends GitRunner {
      override run(options: GitRunOptions) {
        if (options.args[0] === 'grep') {
          assert.ok(!options.args.some(option => option.startsWith('--max-count')))
          if (simulateGrepFailure) return Promise.resolve({
            exitCode: 129, stdout: Buffer.alloc(0), stderr: 'grep failed', stdoutTruncated: false,
            timedOut: false, cancelled: false, durationMs: 0,
          })
        }
        return super.run(options)
      }
    }
    const runner = new FixtureRunner({ gitPath: executable.path, gitVersion: executable.version, hooksDirectory: join(root, 'no-hooks') })
    const signal = AbortSignal.timeout(60_000)
    const prepared = await prepareTieredInput({ runner, root, origin: root, revision: { ...revision, head, base }, signal })
    try {
      assert.ok(prepared.locate('send.ts', 'head', 1))
      assert.doesNotMatch(prepared.diff, /base-only/)
      const groups = groupFindings([{ seat: 'one', findings: [{ ...finding, path: 'send.ts', line: 1, relatedPaths: ['helper.ts'] }] }], 1)
      const evidence = await prepared.checkerContext(groups, signal)
      assert.match(evidence['head:helper.ts'] ?? '', /value\.trim/)
      assert.match(evidence['head:helper.ts'] ?? '', /if \(value === null\)/)
      assert.match(evidence['head:helper.ts (match line 401)'] ?? '', /function validate/)
      assert.ok(!Object.keys(evidence).some(key => key.startsWith('head:a-bundle-')))
      const unlisted = groupFindings([{ seat: 'one', findings: [{ ...finding, path: 'send.ts', line: 1, symbol: 'id', relatedPaths: [] }] }], 1)
      const discovered = await prepared.checkerContext(unlisted, signal)
      assert.match(discovered['head:helper.ts (match line 401)'] ?? '', /function validate/)
      const helperGuard = 'if (value === null) return ""'
      const hasGuard = (context: Record<string, string>) => Object.entries(context)
        .some(([key, source]) => key.startsWith('head:helper.ts') && source.includes(helperGuard))
      assert.ok(hasGuard(discovered), 'short matches must leave room for the citable declaration and its guard')
      assert.ok(!Object.keys(discovered).some(key => key.startsWith('head:early-') && key.includes('(match line ')))
      const withHints = groupFindings([
        { seat: 'one', findings: [{ ...finding, path: 'send.ts', line: 1, symbol: '', relatedPaths: [] }] },
        { seat: 'two', findings: [{ ...finding, path: 'send.ts', line: 1, symbol: 'id', relatedPaths: ['options.ts'] }] },
      ], 2)
      assert.equal(withHints.length, 1)
      assert.equal(withHints[0]?.finding.symbol, '')
      const combined = await prepared.checkerContext(withHints, signal)
      assert.match(combined['head:helper.ts (match line 401)'] ?? '', /function validate/)
      assert.ok(hasGuard(combined), 'evidence hints from the second reviewer must reach the checker')
      assert.match(combined['head:options.ts'] ?? '', /allowNull = false/)
      const reported: ReviewFinding[] = Array.from({ length: 7 }, (_, index) => ({
        ...finding, path: 'send.ts', line: 1, relatedPaths: [], symbol: index === 6 ? 'validate' : `firstHint${index}`,
        match: { defect: 'missing-validation', condition: 'invalid-input', operation: 'send',
          invariant: `argument${index}`, source: 'value', destination: 'send', triggerValue: 'invalid' },
      }))
      const shared = groupFindings([
        { seat: 'one', findings: reported },
        { seat: 'two', findings: reported.map((entry, index) => index === 6 ? entry : { ...entry, symbol: `otherHint${index}` }) },
      ], 2)
      assert.equal(shared.length, 7)
      assert.ok(shared.every(group => group.quorum))
      const distributed = await prepared.checkerContext(shared, signal)
      assert.ok(hasGuard(distributed), 'earlier extra symbols must leave room for the final finding’s only symbol')
      const distant = groupFindings([{ seat: 'one', findings: [
        { ...finding, path: 'send.ts', line: 40, symbol: '' }, { ...finding, path: 'send.ts', line: 390, symbol: '' },
      ] }], 1)
      const separate = await prepared.checkerContext(distant, signal)
      assert.ok(Object.values(separate).some(text => text.includes('// fixture line 40\n')))
      assert.ok(Object.values(separate).some(text => text.includes('// fixture line 390\n')))
      const largeBlob = groupFindings([{ seat: 'one', findings: [{ ...finding, path: 'huge.ts', line: 2601, relatedPaths: [], symbol: '' }] }], 1)
      const fallback = await prepared.checkerContext(largeBlob, signal)
      const key = Object.keys(fallback).find(key => key.startsWith('head:huge.ts (diff lines '))
      assert.ok(key, 'the large pinned blob should still have citable lines from its hunk')
      assert.match(fallback[key] ?? '', /const receipt = await chargeAgain\(\)/)
      const crowded = groupFindings([{ seat: 'one', findings: [
        ...anchors.map((line, index): ReviewFinding => ({ ...finding, path: 'wide.ts', line, symbol: '', severity: index ? 'low' : 'critical' })),
        { ...finding, path: 'huge.ts', line: 2601, symbol: '' },
        { ...finding, path: 'short.ts', line: 3, symbol: '' },
      ] }], 1)
      const prioritized = await prepared.checkerContext(crowded, signal)
      assert.equal(prioritized['head:huge.ts (line 2601)'], 'const receipt = await chargeAgain()')
      const shortKey = 'head:short.ts (patch lines 2–3)'
      assert.ok(prioritized[shortKey]?.includes(guard.trim()))
      const shortFinding = crowded.find(group => group.finding.path === 'short.ts')!
      const decisions = checkDecisions(JSON.stringify({ decisions: [{
        id: shortFinding.id, verdict: 'confirmed', reason: 'The guard has an early return', path: shortKey, quote: guard.trim(),
      }] }), [shortFinding], prioritized)
      assert.equal(decisions.decisions.get(shortFinding.id)?.verdict, 'confirmed')
      assert.ok(Object.values(prioritized).reduce((size, excerpt) => size + excerpt.length, 0) <= 95_000)
      simulateGrepFailure = true
      const warnings: string[] = []
      const partial = await prepared.checkerContext(groups, signal, warning => warnings.push(warning))
      assert.deepEqual(warnings, ['Related symbol lookup did not complete'])
      assert.equal(partial['head:send.ts (line 1)'], 'send(value)')
    } finally { await prepared.dispose() }
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) }
})
