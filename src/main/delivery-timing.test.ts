import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { appendTiming, deliveryKey, mergeTime, validTiming, type DesktopEvent } from '../../resources/pr-workflows/delivery-timing.mjs'
import { DeliveryTiming } from './delivery-timing.js'
import { TempReviewerRegistry } from './pr-temp-reviewers.js'

const helper = resolve('resources/pr-workflows/delivery-timing.mjs')
const name = 'desktop-fix-issue-1-abcdef'
const run = deliveryKey(name)
const head = 'a'.repeat(40)
const base = 'b'.repeat(40)
const moved = 'c'.repeat(40)
const row: DesktopEvent = { source: 'desktop', run, at: 100, event: 'worker' }

test('timing stays off by default, bounds local storage and drops extra fields', async t => {
  const root = await mkdtemp(join(tmpdir(), 'timing-'))
  const flag = process.env.COPILOT_DESKTOP_DELIVERY_TIMING
  t.after(async () => {
    if (flag === undefined) delete process.env.COPILOT_DESKTOP_DELIVERY_TIMING
    else process.env.COPILOT_DESKTOP_DELIVERY_TIMING = flag
    await rm(root, { recursive: true, force: true })
  })
  delete process.env.COPILOT_DESKTOP_DELIVERY_TIMING
  assert.equal(await appendTiming(root, row), false)
  assert.deepEqual(await readdir(root), [])
  process.env.COPILOT_DESKTOP_DELIVERY_TIMING = '1'
  assert.equal(validTiming({ ...row, prompt: 'private' }), false)
  assert.equal(validTiming({ ...row, reason: '/private/path' }), false)
  assert.equal(validTiming({ ...row, source: 'author' }), false)
  assert.equal(await appendTiming(root, row), true)
  const path = join(root, 'delivery-desktop.jsonl')
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), row)
  await writeFile(path, Buffer.alloc(2 * 1024 * 1024))
  assert.equal(await appendTiming(root, row), false)

  const repository = 'owner/repo'
  const repo = { full_name: repository }
  const pull = { number: 9, head: { sha: head, repo }, base: { ref: 'main', repo }, merged: true,
    merged_at: '2026-01-01T00:01:00Z', title: 'excluded' }
  const expected = Date.parse(pull.merged_at)
  assert.equal(mergeTime({ ...pull, merged: false }, repository, 9, head, 'main'), undefined)
  assert.equal(mergeTime({ ...pull, closed_at: pull.merged_at, merged_at: null }, repository, 9, head, 'main'), undefined)
  assert.equal(mergeTime(pull, repository, 9, moved, 'main'), undefined)
  assert.equal(mergeTime(pull, repository, 9, head, 'release'), undefined)
  execFileSync(process.execPath, [helper, run, 'merged', repository, '9', head, 'main'], {
    env: { ...process.env, COPILOT_DESKTOP_PR_STATE: root }, input: JSON.stringify(pull),
  })
  const author = JSON.parse(await readFile(join(root, 'delivery-author.jsonl'), 'utf8'))
  assert.deepEqual(author, { run, source: 'author', event: 'merged', at: expected, pr: 9, head })
})

test('the observer projects only known fields, survives a write error and drops later conversations', async () => {
  const rows: DesktopEvent[] = []
  let active = true
  const timing = new DeliveryTiming(() => '.', id => {
    if (id === 'removed') throw new Error('lookup unavailable')
    return active && id === 'host' ? name : undefined
  }, async (_, event) => {
    if (event.event === 'queued') throw new Error('no disk')
    rows.push(event)
    return true
  })
  timing.start(name, 90, 100)
  timing.mark('other', 'plan-start')
  timing.mark('removed', 'plan-start')
  const snapshot = { head, base, reportedBase: moved, body: 'excluded' }
  timing.revision('host', 9, { head, base: moved }, snapshot)
  timing.begin({ hostTabId: 'host', prNumber: 9, round: 2, head, base }, { head, base: moved })
  active = false
  timing.mark('host', 'plan-start')
  await timing.flush()
  assert.deepEqual(rows.map(r => r.event), ['worker', 'revision', 'pr-start'])
  assert.ok(rows.every(r => validTiming(r) && r.run === run))
  assert.equal(rows[1]!.requestedBase, moved)
  assert.equal(rows[1]!.reportedBase, moved)
  assert.equal(rows[1]!.base, base)
  assert.equal(rows[2]!.reason, 'base')
})

test('record settlement once per attempt, including timeout before a retry and a late obsolete round', async () => {
  const events: DesktopEvent[] = []
  const timing = new DeliveryTiming(() => '.', () => name, async (_, item) => { events.push(item); return true })
  const registry = new TempReviewerRegistry(Date.now, timing.observe.bind(timing))
  const { group } = registry.createGroup({
    hostTabId: 'host', hostSessionId: 'session', profileId: 'profile', projectPath: '.',
    repository: 'owner/repo', origin: 'https://github.com/owner/repo', prLabel: 'PR #9', prNumber: 9, prUrl: null,
    head, base, allowAll: false,
    reviewers: [
      { cli: 'codex', id: 'first', name: 'First', label: 'First', config: {} },
      { cli: 'claude', id: 'last', name: 'Last', label: 'Last', config: {} },
    ],
  })
  timing.begin(group)
  group.stage = 'active'
  const first = group.requiredSeats.get('first')!
  registry.recordSeatOutcome(first, 'timed-out')
  registry.resetSeatGeneration(group.id, first.id)
  registry.recordSeatOutcome(first, 'approved')
  registry.recordSeatOutcome(group.requiredSeats.get('last')!, 'approved')
  registry.wakeAll()
  group.obsolete = 'old tip'
  registry.wakeAll()
  registry.wakeAll()
  await timing.flush()
  assert.deepEqual(events.map(row => row.event), ['pr-start', 'review-timeout', 'pr-settled', 'pr-obsolete'])
  assert.equal(registry.allApprovedCurrentHead(group), false)
})

test('synthetic cohorts separate queue, cleanup and abandoned waits, union overlap and reject ambiguous starts', async () => {
  const { report } = await import(pathToFileURL(resolve('scripts/report-delivery-timing.mjs')).href)
  const key = (n: number) => deliveryKey('fixture-' + n)
  const group = { size: 'small', workers: 1, variant: 'baseline', from: 1, until: 3600001, keys: [key(1), key(2)] }
  const study = { kind: 'synthetic', groups: [group, { ...group, variant: 'candidate', workers: 2, keys: [key(3), key(4), key(5)] }] }
  const data = (n: number, finish: number) => {
    const mark = (at: number, event: string, fields = {}) => ({ run: key(n), at, event, ...fields,
      source: /^(ci-|cleanup|merged|implement-)/.test(event) ? 'author' : 'desktop' })
    const pr = { pr: 9, round: 1 }
    return [
      mark(50, 'queued'), mark(100, 'worker'), mark(110, 'plan-wait'), mark(120, 'plan-wait'),
      mark(130, 'plan-start'), mark(160, 'plan-settled'), mark(170, 'plan-release'),
      mark(160, 'implement-start'), mark(180, 'implement-end'), mark(180, 'pr-wait', { pr: 8 }),
      mark(190, 'pr-wait', pr), mark(200, 'pr-start', { ...pr, head, base }),
      mark(210, 'ci-start', { attempt: 1 }), mark(225, 'ci-end', { attempt: 1, reason: 'timeout' }),
      mark(230, 'ci-start', { attempt: 2 }), mark(265, 'ci-end', { attempt: 2, reason: 'passed' }),
      mark(240, 'pr-settled', pr), mark(250, 'pr-release', pr),
      ...(finish ? [mark(finish, 'merged', { pr: 9, head }), mark(finish + 10, 'cleanup'), mark(finish + 20, 'review-timeout')]
        : [mark(260, 'pr-obsolete', pr)]),
    ]
  }
  const rows = [data(1, 400), data(2, 600), data(3, 300), data(4, 0), data(5, 310), data(5, 320)].flat()
  const result = report(study, rows)
  assert.equal(result.kind, 'synthetic')
  const [before, after] = result.groups
  assert.deepEqual(before.elapsedMs, { n: 2, median: 400, p95: 500 })
  assert.equal(before.queueMs.median, 50)
  assert.equal(before.mergesPerHour, 2)
  assert.equal(before.mergedPrReviews.unknownReason, 2, 'older logs omit the reason')
  assert.equal(before.mergedPrReviews.baseOnlyActiveMs.n, 0)
  assert.equal(before.settlementToReleaseMs.n, 4)
  assert.equal(before.cleanupMs.median, 10)
  assert.equal(before.phasesMs.wait.median, 30)
  assert.equal(before.measuredUnionMs.median, 145)
  assert.equal(before.ciReruns.median, 1)
  assert.equal(before.observedTimeoutRate, 1)
  assert.equal(before.localChecks.build.timeoutRate, null)
  assert.equal(after.elapsedMs.n, 1)
  assert.equal(after.withoutMerge, 1)
  assert.equal(after.missingOrInvalid, 1)
  assert.equal(after.concurrency.excluded, 2, 'exclude the duplicate start and the unfinished worker')
  assert.equal(after.concurrency.peak, 1, 'other groups in the same window do not count')
  assert.equal(after.batch, null)
  assert.equal(after.mergedPrReviews.starts, 1)
  assert.equal(after.incompleteWaits, 2)
  assert.equal(after.obsolete, 1)

  // A dropped settlement in one round cannot be completed by the next round.
  const gap = data(1, 400).filter(evt => !['pr-settled', 'pr-release'].includes(evt.event))
  const second = { ...row, run: key(1), pr: 9, round: 2, head, base: moved }
  gap.push({ ...second, at: 300, event: 'pr-start' }, { ...second, at: 330, event: 'pr-settled' })
  assert.deepEqual(report(study, gap).groups[0].phasesMs.pr, { n: 1, median: 30, p95: 30 })
  assert.throws(() => report(study, [...rows, { ...row, token: 'excluded' }]), /Invalid timing data/)
})

test('observed delivery overlap and batch rate use completed intervals, not the configured worker count', async () => {
  const { report } = await import(pathToFileURL(resolve('scripts/report-delivery-timing.mjs')).href)
  const keys = [1, 2, 3, 4].map(n => deliveryKey('worker-' + n))
  const group = { size: 'small', workers: 4, variant: 'baseline', from: 1, until: 3_600_001, keys }
  const measure = (...times: [number, number?][]) => {
    const rows = times.flatMap(([at, stop], index) => {
      const worker = { ...row, run: keys[index], at }
      return [worker, { ...worker, event: 'pr-start', pr: index + 1, round: 1, head, base },
        ...(stop === undefined ? [] : [{ ...worker, at: stop, source: 'author', event: 'merged', pr: index + 1, head }])]
    })
    return report({ kind: 'synthetic', groups: [group] }, rows.reverse()).groups[0]
  }

  const serial = measure([1, 600001], [600001, 1200001], [1200001, 1800001], [1800001, 2400001])
  const parallel = measure([1, 600001], [1, 600001], [1, 600001], [1, 600001])
  assert.equal(serial.mergesPerHour, 4)
  assert.equal(parallel.mergesPerHour, 4)
  assert.deepEqual(serial.concurrency, { completed: 4, excluded: 0, peak: 1, windowMean: 2 / 3 })
  assert.deepEqual(parallel.concurrency, { completed: 4, excluded: 0, peak: 4, windowMean: 2 / 3 })
  assert.deepEqual(serial.batch, { spanMs: 2400000, meanWorkers: 1, mergesPerHour: 6 })
  assert.deepEqual(parallel.batch, { spanMs: 600000, meanWorkers: 4, mergesPerHour: 24 })

  const gaps = measure([1, 600001], [300001, 900001], [1200001, 1500001], [1500001, 1800001])
  assert.equal(gaps.concurrency.peak, 2)
  assert.deepEqual(gaps.batch, { spanMs: 1800000, meanWorkers: 1, mergesPerHour: 8 })
  const partial = measure([1, 900001], [1, 3600001], [1])
  assert.deepEqual(partial.concurrency, { completed: 1, excluded: 3, peak: 1, windowMean: 0.25 })
  assert.equal(partial.withoutMerge, 2, 'a merge at the exclusive end is outside the window')
  assert.equal(partial.missingOrInvalid, 1)
  assert.equal(partial.batch, null)
  assert.equal(measure([1, 1], [1, 1], [1, 1], [1, 1]).batch, null)
  assert.deepEqual(measure([1]).concurrency, { completed: 0, excluded: 4, peak: null, windowMean: null })
})

test('base-only review cost follows the merged PR and original round reason across retries', async () => {
  const { report } = await import(pathToFileURL(resolve('scripts/report-delivery-timing.mjs')).href)
  const group = { size: 'medium', workers: 1, variant: 'candidate', from: 1, until: 1000, keys: [run] }
  const start = (at: number, round: number, reason?: string, pr = 9) =>
    ({ ...row, at, event: 'pr-start', head, base, pr, round, ...(reason && { reason }) })
  const settled = (at: number, round: number, pr = 9) => ({ ...row, at, event: 'pr-settled', pr, round })
  const retry = (at: number, round: number) => ({ ...row, at, event: 'pr-retry', reason: 'retry', pr: 9, round })
  const rows = [
    row, start(105, 1, 'initial'), settled(115, 1),
    start(120, 2, 'base'), start(121, 2, 'base', 8), settled(126, 2, 8), retry(130, 2), settled(140, 2),
    settled(150, 2), retry(200, 2), settled(210, 2), // 20 + 10 active, excluding idle time
    start(230, 3), settled(270, 3), start(280, 4, 'both'), settled(310, 4),
    start(320, 5, 'base'), start(350, 6, 'base'), settled(370, 6), // lost settlement for round 5
    start(380, 1, 'base'), start(400, 1, 'blocker'), settled(450, 1), // reused ID
    start(460, 2, 'base'), settled(470, 2), retry(480, 2), // lost retry settlement
    { source: 'author', run, event: 'merged', at: 500, pr: 9, head }, settled(510, 2), start(550, 3, 'base'),
  ]
  const result = report({ kind: 'synthetic', groups: [group] }, rows).groups[0]
  assert.equal(result.rounds, 10, 'the existing total still includes other PRs')
  assert.deepEqual(result.mergedPrReviews, {
    starts: 9, unknownReason: 1, baseOnly: 5, incompleteBaseOnly: 3,
    baseOnlyActiveMs: { n: 2, median: 25, p95: 30 },
  })
  const unpaired = report({ kind: 'synthetic', groups: [group] }, [
    row, { ...row, at: 120, event: 'pr-start', pr: 9, head, base, reason: 'base' },
    { ...row, at: 130, event: 'pr-settled', pr: 9 },
    { source: 'author', run, event: 'merged', at: 140, pr: 9, head },
  ]).groups[0]
  assert.equal(unpaired.mergedPrReviews.incompleteBaseOnly, 1)
  assert.equal(unpaired.mergedPrReviews.baseOnlyActiveMs.n, 0)
})

test('local observations distinguish attempts, retries, queue timeouts and bypass from reviewer waits', async () => {
  const { report } = await import(pathToFileURL(resolve('scripts/report-delivery-timing.mjs')).href)
  const study = { kind: 'synthetic', groups: [
    { size: 'small', workers: 2, variant: 'candidate', from: 1, until: 3_600_001, keys: [run] },
  ] }
  const mark = (operation: string, at: number, event: string, fields: object) =>
    ({ source: 'local', run, operation: deliveryKey(operation), at, event, kind: 'build', ...fields })
  const queued = (op: string, at: number, retry = false) => mark(op, at, 'local-queued', { retry })
  const start = (op: string, at: number, mode: string) => mark(op, at, 'local-start', { mode })
  const end = (op: string, at: number, reason: string) => mark(op, at, 'local-end', { reason })
  const events = [
    row, { ...row, event: 'plan-wait', at: 101 }, { ...row, event: 'plan-start', at: 111 },
    queued('first', 120), start('first', 130, 'limited'), end('first', 190, 'failed'),
    queued('second', 135), end('second', 175, 'queue-timeout'),
    queued('retry', 200, true), start('retry', 230, 'limited'), end('retry', 270, 'passed'),
    queued('new-round', 300), start('new-round', 300, 'bypass'), end('new-round', 400, 'passed'),
    queued('lost', 410), end('no-start', 450, 'passed'),
    { ...row, event: 'pr-start', at: 500, pr: 1, round: 1, head, base },
    { source: 'author', event: 'merged', run, at: 600, pr: 1, head },
    queued('later', 700),
  ]
  const [group] = report(study, events).groups
  const { build, wsl } = group.localChecks
  assert.equal(group.observedTimeoutRate, 1)
  assert.equal(group.phasesMs.wait.median, 10)
  assert.equal(group.incompleteWaits, 0)
  assert.equal(group.ciReruns.n, 0)
  assert.equal(group.elapsedMs.median, 500)
  assert.equal(build.attempts, 5)
  assert.equal(build.incomplete, 2)
  assert.deepEqual(build.modes, { limited: 2, disabled: 0, bypass: 1 })
  assert.deepEqual(build.waitMs, { n: 4, median: 20, p95: 40 })
  assert.deepEqual(build.durationMs, { n: 3, median: 60, p95: 100 })
  assert.equal(build.retryRate, 1 / 5)
  assert.equal(build.timeoutRate, 1 / 5)
  assert.equal(wsl.retryRate, null)
  assert.equal(validTiming({ ...queued('first', 140), argv: ['secret'] }), false)
  assert.equal(validTiming(start('first', 140, 'arbitrary')), false)
  assert.equal(validTiming(end('first', 140, '/tmp/secret')), false)
})
