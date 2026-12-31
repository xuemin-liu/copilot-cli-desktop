// Offline only. The manifest assigns a predeclared study window and cohorts.
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validTiming } from '../resources/pr-workflows/delivery-timing.mjs'

function distribution(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  const n = sorted.length
  return { n, median: n ? (sorted[(n - 1) >> 1] + sorted[n >> 1]) / 2 : null,
    p95: n ? sorted[Math.ceil(n * 0.95) - 1] : null }
}

function union(intervals) {
  let end = 0
  let total = 0
  for (const [start, stop] of intervals.slice().sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, stop - Math.max(start, end))
    end = Math.max(end, stop)
  }
  return total
}

// Count only intervals with both endpoints. A missing merge gives no evidence
// that a worker stayed active until the end of the observation window.
function workerOverlap(samples, planned, windowMs) {
  const points = []
  let first = Infinity, last = -Infinity, workerMs = 0, completed = 0
  for (const { start, elapsed } of samples) {
    if (elapsed === undefined) continue
    completed++
    first = Math.min(first, start)
    last = Math.max(last, start + elapsed)
    workerMs += elapsed
    if (elapsed > 0) points.push([start, 1], [start + elapsed, -1])
  }
  // Half-open intervals: a merge at the next start frees its worker first.
  points.sort(([a, x], [b, y]) => a - b || x - y)
  let peak = 0, active = 0
  for (const [, delta] of points) {
    active += delta
    peak = Math.max(peak, active)
  }
  const spanMs = last - first
  return {
    concurrency: { completed, excluded: planned - completed, peak: completed ? peak : null,
      windowMean: completed ? workerMs / windowMs : null },
    batch: completed === planned && spanMs > 0
      ? { spanMs, meanWorkers: workerMs / spanMs, mergesPerHour: completed * 3600000 / spanMs }
      : null,
  }
}

// Only one round of a given PR is current at a time. A new run can reuse
// round numbers. A retry reopens the current round without changing its cause.
function mergedRounds(events, pr) {
  const rounds = []
  let current
  for (const row of events) {
    if (row.pr !== pr) continue
    if (row.event === 'pr-start') {
      current = { round: row.round, reason: row.reason, since: row.at, activeMs: 0 }
      rounds.push(current)
    } else if (current && row.round && row.round === current.round) {
      if (row.event === 'pr-retry') current.since ??= row.at
      if (row.event === 'pr-settled' && current.since !== null) {
        current.activeMs += row.at - current.since
        current.since = null
      }
      if (row.event === 'pr-release') current = undefined
    }
  }
  return rounds
}

function reviewCosts(rounds) {
  const known = ['initial', 'blocker', 'head', 'base', 'both', 'repeat']
  const baseOnly = rounds.filter(round => round.reason === 'base')
  const settled = baseOnly.filter(round => round.since === null)
  return {
    starts: rounds.length, unknownReason: rounds.filter(round => !known.includes(round.reason)).length,
    baseOnly: baseOnly.length, incompleteBaseOnly: baseOnly.length - settled.length,
    baseOnlyActiveMs: distribution(settled.map(round => round.activeMs)),
  }
}

// Pair by invocation, never by command text, check number or reviewer round. The pilot
// log can be truncated independently of the older delivery and review logs.
function localChecks(rows) {
  const operations = new Map()
  for (const row of rows) {
    const id = row.run + row.operation
    if (!operations.has(id)) operations.set(id, [])
    operations.get(id).push(row)
  }
  const byKind = {}
  for (const kind of ['build', 'electron', 'wsl']) {
    const waits = [], durations = []
    const modes = { limited: 0, disabled: 0, bypass: 0 }
    const outcomes = { passed: 0, failed: 0, 'launch-error': 0, 'queue-timeout': 0, timeout: 0, cancelled: 0, 'teardown-incomplete': 0 }
    let attempts = 0, retries = 0, incomplete = 0
    for (const events of operations.values()) {
      if (events[0].kind !== kind) continue
      const [queued, second, third] = events
      const start = second?.event === 'local-start' ? second : undefined
      const end = start ? third : second
      if (queued.event !== 'local-queued' || events.some(event => event.kind !== kind)
        || events.length > (start ? 3 : 2) || (end && end.event !== 'local-end')
        || (end && !start && !['queue-timeout', 'cancelled'].includes(end.reason))
        || (start && end?.reason === 'queue-timeout')) {
        incomplete++
        continue
      }
      attempts++
      if (queued.retry) retries++
      if (start) modes[start.mode]++
      if (start || end) waits.push((start ?? end).at - queued.at)
      if (!end) incomplete++
      else {
        outcomes[end.reason]++
        if (start) durations.push(end.at - start.at)
      }
    }
    const timeouts = outcomes.timeout + outcomes['queue-timeout']
    byKind[kind] = {
      attempts, incomplete, modes, outcomes, waitMs: distribution(waits), durationMs: distribution(durations),
      retries, retryRate: attempts ? retries / attempts : null, timeoutRate: attempts ? timeouts / attempts : null,
    }
  }
  return byKind
}

function sample(events, from, until) {
  const starts = events.filter(row => row.event === 'worker')
  if (starts.length !== 1 || starts[0].at < from || starts[0].at >= until) return null
  const start = starts[0].at
  const queue = events.find(row => row.event === 'queued' && row.at <= start)
  const window = events.filter(row => row.at >= start && row.at < until)
  const merge = window.find(row => row.event === 'merged')
  const during = window.filter(row => row.at <= (merge?.at ?? until))
  const review = during.filter(row => row.event === 'pr-start').at(-1)
  if (merge && (review?.pr !== merge.pr || review?.head !== merge.head)) return null
  const cleanup = merge && window.find(row => row.event === 'cleanup' && row.at >= merge.at)
  const phases = { plan: [], implement: [], check: [], pr: [], ci: [], wait: [], release: [] }
  const pending = new Map()
  const attempts = new Set()
  const delays = []
  let obsolete = 0, rounds = 0, timedOut = false
  const begin = (key, at) => { if (!pending.has(key)) pending.set(key, at) }
  const close = (key, phase, at) => {
    if (!pending.has(key)) return
    const interval = [pending.get(key), at]
    phases[phase].push(interval)
    if (phase === 'release') delays.push(at - interval[0])
    pending.delete(key)
  }
  for (const { event, pr, round, attempt, at, reason, source } of during) {
    if (source === 'local') {
      if (reason === 'timeout' || reason === 'queue-timeout') timedOut = true
      continue
    }
    const [phase, action] = event.split('-')
    const stage = phase + '/' + (pr ?? attempt ?? '')
    const id = phase === 'pr' ? stage + '/' + round : stage
    if (action === 'wait') begin(stage + '/wait', at)
    if (action === 'start' || action === 'retry') {
      close(stage + '/wait', 'wait', at)
      pending.delete(id + '/settled')
      // A lost settlement must never make the next round include the intervening fix.
      if (event === 'pr-start') pending.delete(id)
      begin(id, at)
      if (event === 'pr-start') rounds++
      if (phase === 'ci') attempts.add(attempt)
    }
    if (action === 'settled') {
      close(id, phase, at)
      begin(id + '/settled', at)
    }
    if (action === 'release') close(id + '/settled', 'release', at)
    if (action === 'end') close(id, phase, at)
    if (event === 'pr-obsolete') obsolete++
    if (event === 'review-timeout' || reason === 'timeout') timedOut = true
  }
  const intervals = Object.values(phases).flat()
  return {
    start, elapsed: merge && merge.at - start, queue: queue && start - queue.at, cleanup: cleanup && cleanup.at - merge.at,
    mergedRounds: merge ? mergedRounds(during, merge.pr) : [],
    phases, measured: intervals.length ? union(intervals) : undefined,
    incompleteWaits: [...pending.keys()].filter(key => key.endsWith('/wait')).length,
    local: during.filter(row => row.source === 'local'),
    delays, timedOut, rounds, obsolete, reruns: attempts.size ? attempts.size - 1 : undefined,
  }
}

export function report(study, rows) {
  if (!['live', 'synthetic'].includes(study.kind)) throw new Error('Label the study live or synthetic.')
  const runs = new Map()
  for (const row of rows) {
    if (!validTiming(row)) throw new Error('Invalid timing data.')
    if (!runs.has(row.run)) runs.set(row.run, [])
    runs.get(row.run).push(row)
  }
  const seen = new Set()
  const groups = study.groups.map(({ variant, size, workers, from, until, keys }) => {
    if (!['baseline', 'candidate'].includes(variant) || !['small', 'medium', 'large'].includes(size)
      || !Number.isSafeInteger(workers) || workers < 1 || !Number.isSafeInteger(from) || !Number.isSafeInteger(until)
      || from >= until || !Array.isArray(keys) || !keys.length) throw new Error('Invalid study group.')
    const complete = keys.map(key => {
      if (seen.has(key) || !/^[a-f0-9]{32}$/.test(key)) throw new Error('Invalid or duplicate run key.')
      seen.add(key)
      return sample((runs.get(key) ?? []).sort((a, b) => a.at - b.at), from, until)
    }).filter(Boolean)
    const stats = field => distribution(complete.map(run => run[field]))
    const sum = field => complete.reduce((n, run) => n + Number(run[field]), 0)
    const elapsed = stats('elapsed')
    const phasesMs = Object.fromEntries(['plan', 'implement', 'check', 'pr', 'ci', 'wait', 'release'].map(phase =>
      [phase, distribution(complete.map(run => run.phases[phase].length ? union(run.phases[phase]) : undefined))]))
    return {
      variant, size, workers, planned: keys.length, workersObserved: complete.length,
      missingOrInvalid: keys.length - complete.length, withoutMerge: complete.length - elapsed.n,
      ...workerOverlap(complete, keys.length, until - from),
      mergedPrReviews: reviewCosts(complete.flatMap(run => run.mergedRounds)),
      elapsedMs: elapsed, queueMs: stats('queue'), cleanupMs: stats('cleanup'), phasesMs,
      measuredUnionMs: stats('measured'), settlementToReleaseMs: distribution(complete.flatMap(run => run.delays)),
      incompleteWaits: sum('incompleteWaits'), rounds: sum('rounds'), obsolete: sum('obsolete'),
      ciReruns: stats('reruns'), observedTimeouts: sum('timedOut'),
      localChecks: localChecks(complete.flatMap(run => run.local)),
      observedTimeoutRate: complete.length ? sum('timedOut') / complete.length : null,
      mergesPerHour: elapsed.n * 3600000 / (until - from),
    }
  })
  return { kind: study.kind, groups }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [manifest, ...logs] = process.argv.slice(2)
  const study = JSON.parse(await readFile(manifest, 'utf8'))
  const rows = []
  if (study.kind !== 'live' || !logs.length) throw new Error('Use a live study manifest and local event files. Synthetic data belongs in the fixture test.')
  for (const path of logs) {
    for (const line of (await readFile(path, 'utf8')).split(/\r?\n/)) if (line) rows.push(JSON.parse(line))
  }
  console.log(JSON.stringify(report(study, rows), null, 2))
}
