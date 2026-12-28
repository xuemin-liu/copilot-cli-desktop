import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_SCHEDULE_LIMITS } from './schedule-limits.js'
import {
  SCHEDULE_LATE_MS, ScheduleRejected, WorkflowSchedules, nextSlot, parseScheduleScope, recoverOccurrence, scheduleScope, scheduleTick, scheduleViews, scheduledText,
  type Schedule,
} from './workflow-schedules.js'
import { WorkflowDeliveries } from './workflow-deliveries.js'

const MIN = 60_000
function fixture(run: (store: WorkflowSchedules, clock: { now: number }, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'schedules-'))
  const clock = { now: 1_700_000_000_000 }
  const store = new WorkflowSchedules(join(dir, 'workflow-schedules.sqlite'), () => clock.now)
  try { run(store, clock, dir) } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
}
const session = randomUUID()
const base = (clock: { now: number }, over: Partial<Parameters<WorkflowSchedules['create']>[0]> = {}) => ({
  sessionId: session, projectId: 'p', title: 'Build', text: 'Check the build and fix what fails.', kind: 'once' as const, at: clock.now + 10 * MIN, snapshot: 'snap', ...over,
})
/** One tick for every schedule, as main runs it. */
const tick = (store: WorkflowSchedules, now: number): void => {
  for (const schedule of store.list()) store.apply(schedule.id, scheduleTick(schedule, store.pending(schedule.id) !== null, now))
}

test('creation validates and stores the redacted, bounded text', () => fixture((store, clock) => {
  assert.throws(() => store.create(base(clock, { text: ' \u0007 ' })), ScheduleRejected)
  assert.throws(() => store.create(base(clock, { kind: 'every', everyMinutes: 4 })), /from 5 to 10080 minutes/)
  assert.throws(() => store.create(base(clock, { at: clock.now - 10 * MIN })), /from now to 30 days/)
  assert.throws(() => store.create(base(clock, { at: clock.now + 31 * 24 * 60 * MIN })), /from now to 30 days/)
  assert.throws(() => store.create(base(clock, { kind: 'every', everyMinutes: 10, end: { kind: 'count', count: 0 } })), /valid end/)
  const created = store.create(base(clock, { text: 'Use token=ghp_abcdefghijklmnopqrstuvwxyz0123456789 then go.\u0007' }))
  assert.doesNotMatch(created.text, /ghp_abcdefghijklmnopqrstuvwxyz0123456789/, 'credentials are masked before they reach disk')
  assert.doesNotMatch(created.text, /\u0007/)
  assert.deepEqual(store.get(created.id), created)
  assert.equal(store.create(base(clock, { kind: 'every', everyMinutes: 10, end: { kind: 'marker' } })).end.kind, 'marker')
  for (let n = 0; n < 8; n++) store.create(base(clock))
  assert.throws(() => store.create(base(clock)), /per session/)
}))

test('a one-shot mints once at its time; one more than two minutes late waits for the person', () => fixture((store, clock) => {
  const once = store.create(base(clock))
  tick(store, clock.now + 9 * MIN)
  assert.equal(store.pending(once.id), null)
  tick(store, clock.now + 10 * MIN + 30_000)
  const occurrence = store.pending(once.id)!
  assert.deepEqual([occurrence.state, occurrence.hold, occurrence.dueAt], ['minted', null, clock.now + 10 * MIN])
  assert.equal(store.get(once.id)!.nextAt, null)
  tick(store, clock.now + 60 * MIN)
  assert.equal(store.occurrences().length, 1, 'never minted twice')

  const late = store.create(base(clock, { at: clock.now + MIN }))
  tick(store, clock.now + MIN + SCHEDULE_LATE_MS + 1)
  assert.equal(store.pending(late.id)!.hold, 'missed')
  assert.equal(store.begun(store.pending(late.id)!.id), false, 'a held occurrence cannot begin')
  clock.now += 5 * MIN
  assert.equal(store.release(store.pending(late.id)!.id), true)
  assert.deepEqual([store.pending(late.id)!.hold, store.pending(late.id)!.dueAt], [null, clock.now])
}))

test('a recurring schedule skips missed slots and coalesces while one is pending', () => fixture((store, clock) => {
  const every = store.create(base(clock, { kind: 'every', everyMinutes: 10, at: clock.now }))
  tick(store, clock.now)
  const first = store.pending(every.id)!
  assert.equal(store.get(every.id)!.nextAt, clock.now + 10 * MIN)
  tick(store, clock.now + 10 * MIN)
  assert.equal(store.pending(every.id)!.id, first.id, 'busy: the next slot coalesces into the pending one')
  assert.equal(store.get(every.id)!.nextAt, clock.now + 20 * MIN)
  store.settle(first.id, 'answered')
  tick(store, clock.now + 75 * MIN)
  assert.equal(store.pending(every.id), null, 'a slot missed by the sleeping computer is skipped, not sent late')
  assert.equal(store.get(every.id)!.nextAt, clock.now + 80 * MIN)
  assert.equal(store.get(every.id)!.sent, 1)
}))

test('ends: count, until, marker, a one-shot settled, and delete', () => fixture((store, clock) => {
  const counted = store.create(base(clock, { kind: 'every', everyMinutes: 5, at: clock.now, end: { kind: 'count', count: 2 } }))
  for (let n = 0; n < 2; n++) { tick(store, clock.now + n * 5 * MIN); store.settle(store.pending(counted.id)!.id, 'answered') }
  assert.deepEqual([store.get(counted.id)!.state, store.get(counted.id)!.endReason], ['ended', 'count'])

  const skipped = store.create(base(clock, { kind: 'every', everyMinutes: 5, at: clock.now, end: { kind: 'count', count: 1 } }))
  tick(store, clock.now); store.settle(store.pending(skipped.id)!.id, 'skipped')
  assert.equal(store.get(skipped.id)!.state, 'active', 'a skipped occurrence (model error, takeover) does not end it or count')

  const until = store.create(base(clock, { kind: 'every', everyMinutes: 30, at: clock.now, end: { kind: 'until', at: clock.now + 45 * MIN } }))
  tick(store, clock.now)
  assert.equal(store.get(until.id)!.nextAt, clock.now + 30 * MIN)
  store.settle(store.pending(until.id)!.id, 'answered')
  tick(store, clock.now + 30 * MIN)
  assert.equal(store.get(until.id)!.nextAt, null, 'no slot after the end time')
  store.settle(store.pending(until.id)!.id, 'answered')
  assert.equal(store.get(until.id)!.endReason, 'until')

  const marker = store.create(base(clock, { kind: 'every', everyMinutes: 5, at: clock.now, end: { kind: 'marker' } }))
  tick(store, clock.now); store.settle(store.pending(marker.id)!.id, 'answered', false)
  assert.equal(store.get(marker.id)!.state, 'active')
  tick(store, clock.now + 5 * MIN); store.settle(store.pending(marker.id)!.id, 'answered', true)
  assert.equal(store.get(marker.id)!.endReason, 'done')

  const once = store.create(base(clock))
  tick(store, clock.now + 10 * MIN); store.settle(store.pending(once.id)!.id, 'discarded')
  assert.equal(store.get(once.id)!.endReason, 'discarded')

  const deleted = store.create(base(clock, { kind: 'every', everyMinutes: 5, at: clock.now }))
  tick(store, clock.now)
  const begun = store.pending(deleted.id)!
  store.begun(begun.id)
  store.end(deleted.id, 'deleted')
  assert.equal(store.pending(deleted.id)?.id, begun.id, 'an occurrence that began waits for its journal')
  assert.equal(store.remove(deleted.id), false)
  store.settle(begun.id, 'answered')
  assert.equal(store.get(deleted.id)!.endReason, 'deleted', 'the first end reason stays')
  assert.equal(store.remove(deleted.id), true)
}))

test('nextSlot and the tick are pure', () => {
  const every: Pick<Schedule, 'kind' | 'everyMs' | 'end'> = { kind: 'every', everyMs: 10 * MIN, end: { kind: 'none' } }
  assert.equal(nextSlot(every, 0, 0), 0)
  assert.equal(nextSlot(every, 0, 1), 10 * MIN)
  assert.equal(nextSlot(every, 0, 25 * MIN), 30 * MIN)
  assert.equal(nextSlot({ ...every, end: { kind: 'until', at: 29 * MIN } }, 0, 25 * MIN), null)
  assert.equal(nextSlot({ kind: 'once', everyMs: null, end: { kind: 'none' } }, 0, 1), null)
  const schedule = { state: 'active', kind: 'every', everyMs: 10 * MIN, end: { kind: 'until', at: 100 }, nextAt: 50 } as Schedule
  assert.deepEqual(scheduleTick(schedule, false, 101), { kind: 'end', reason: 'until' })
  assert.deepEqual(scheduleTick(schedule, true, 101), { kind: 'skip', nextAt: null })
  assert.deepEqual(scheduleTick({ ...schedule, state: 'ended' }, false, 101), { kind: 'none' })
})

test('every persisted pair recovers as agreed: nothing that may have been typed is sent again', () => {
  const pairs: [Parameters<typeof recoverOccurrence>[0], Schedule['kind'], Parameters<typeof recoverOccurrence>[2], boolean, string][] = [
    [{ state: 'minted', hold: null }, 'once', null, false, 'send'],
    [{ state: 'minted', hold: null }, 'once', 'queued', false, 'send'],
    [{ state: 'minted', hold: null }, 'every', 'cancelled', false, 'send'],
    [{ state: 'minted', hold: null }, 'once', null, true, 'hold'],
    [{ state: 'minted', hold: null }, 'once', 'queued', true, 'hold'],
    [{ state: 'minted', hold: null }, 'every', 'queued', true, 'cancel-and-settle'],
    [{ state: 'minted', hold: null }, 'every', null, true, 'settle'],
    [{ state: 'minted', hold: 'target' }, 'every', 'queued', false, 'hold'],
    [{ state: 'minted', hold: null }, 'once', 'uncertain', false, 'await-person'],
    [{ state: 'begun', hold: null }, 'once', 'queued', false, 'cancel-and-settle'],
    [{ state: 'begun', hold: null }, 'once', 'uncertain', false, 'await-person'],
    [{ state: 'begun', hold: null }, 'once', 'answered', true, 'settle'],
    [{ state: 'begun', hold: null }, 'once', 'cancelled', false, 'settle'],
    [{ state: 'begun', hold: null }, 'once', null, false, 'settle'],
    [{ state: 'settled', hold: null }, 'once', 'answered', false, 'retire'],
    [{ state: 'settled', hold: null }, 'once', 'cancelled', false, 'retire'],
    [{ state: 'settled', hold: null }, 'once', null, false, 'keep'],
  ]
  for (const [occurrence, kind, row, late, expected] of pairs) assert.equal(recoverOccurrence(occurrence, kind, row, late).kind, expected, JSON.stringify([occurrence, kind, row, late]))
  assert.deepEqual(recoverOccurrence({ state: 'begun', hold: null }, 'once', 'cancelled', false), { kind: 'settle', outcome: 'discarded' })
  assert.deepEqual(recoverOccurrence({ state: 'begun', hold: null }, 'once', 'answered', false), { kind: 'settle', outcome: 'answered' })
})

test('crash pairs built in both real stores reconcile to the agreed rows, and a settled id never comes back', () => fixture((store, clock, dir) => {
  const journal = new WorkflowDeliveries(join(dir, 'workflow-deliveries.sqlite'))
  try {
    const once = store.create(base(clock, { kind: 'every', everyMinutes: 5, at: clock.now }))
    tick(store, clock.now)
    const occurrence = store.pending(once.id)!
    const scope = scheduleScope(once.id, occurrence.id)
    assert.deepEqual(parseScheduleScope(scope), { scheduleId: once.id, occurrenceId: occurrence.id })
    const row = journal.enqueue({ sessionId: session, source: 'schedule', revision: '1', scope, text: scheduledText('[n]', store.get(once.id)!, 'KEEP-GOING: DONE') })
    assert.equal(store.begun(occurrence.id), true)
    journal.begin(row.id, () => true)
    journal.submitted(row.id)
    // Crash here: the reopened journal makes the row uncertain.
    const reopened = new WorkflowDeliveries(join(dir, 'workflow-deliveries.sqlite'))
    try {
      assert.equal(reopened.get(row.id)!.state, 'uncertain')
      assert.equal(recoverOccurrence(store.occurrence(occurrence.id)!, 'every', 'uncertain', false).kind, 'await-person')
      reopened.discard(row.id)
      // Crash between the Discard and settlement: the pair is begun | cancelled.
      assert.deepEqual(recoverOccurrence(store.occurrence(occurrence.id)!, 'every', reopened.get(row.id)!.state, false), { kind: 'settle', outcome: 'discarded' })
      store.settle(occurrence.id, 'discarded')
      // Crash between settlement and retirement: settled | cancelled retires.
      assert.equal(recoverOccurrence(store.occurrence(occurrence.id)!, 'every', reopened.get(row.id)!.state, false).kind, 'retire')
      assert.equal(reopened.retireScope(scope), true)
      assert.equal(recoverOccurrence(store.occurrence(occurrence.id)!, 'every', null, false).kind, 'keep')
      assert.equal(store.begun(occurrence.id), false, 'a settled occurrence never begins again')
    } finally { reopened.close() }
  } finally { journal.close() }
}))

test('views carry a short preview and the pending occurrence; the typed text has the nonce line and the marker only when asked', () => fixture((store, clock) => {
  const every = store.create(base(clock, { kind: 'every', everyMinutes: 15, at: clock.now, text: `${'x'.repeat(100)}\nsecond line`, end: { kind: 'marker' } }))
  tick(store, clock.now)
  const [view] = scheduleViews(store.list(), store.occurrences())
  assert.equal(view!.preview.length, 80)
  assert.equal(view!.everyMinutes, 15)
  assert.equal(view!.pending!.state, 'minted')
  assert.equal(scheduledText('[nonce]', every, 'KEEP-GOING: DONE').split('\n')[0], '[nonce]')
  assert.match(scheduledText('[nonce]', every, 'KEEP-GOING: DONE'), /exactly KEEP-GOING: DONE\.$/)
  assert.doesNotMatch(scheduledText('[nonce]', { ...every, end: { kind: 'none' } }, 'KEEP-GOING: DONE'), /KEEP-GOING/)
}))

test('a held occurrence keeps its controls when the last repeat slot is skipped, and ends the schedule when it settles', () => fixture((store, clock) => {
  const schedule = store.create(base(clock, { kind: 'every', everyMinutes: 5, at: clock.now, end: { kind: 'until', at: clock.now + 9 * MIN } }))
  tick(store, clock.now)
  const first = store.pending(schedule.id)!
  store.hold(first.id, 'target')
  clock.now += 5 * MIN + 1_000
  tick(store, clock.now)
  assert.equal(store.get(schedule.id)!.state, 'active', 'the schedule waits for its held occurrence')
  assert.equal(store.get(schedule.id)!.nextAt, null, 'no slot is left')
  assert.equal(store.pending(schedule.id)?.hold, 'target', 'the held occurrence is still the person\'s to send or discard')
  store.settle(first.id, 'discarded')
  assert.equal(store.get(schedule.id)!.state, 'ended')
  assert.equal(store.get(schedule.id)!.endReason, 'until')
}))

test('a long repeat keeps only its latest settled occurrences and never blocks new schedules', () => fixture((store, clock) => {
  const schedule = store.create(base(clock, { kind: 'every', everyMinutes: 5, at: clock.now }))
  for (let n = 0; n < 1_100; n++) {
    tick(store, clock.now)
    const pending = store.pending(schedule.id)!
    store.settle(pending.id, 'answered')
    clock.now += 5 * MIN
  }
  assert.equal(store.occurrences().filter(occurrence => occurrence.scheduleId === schedule.id).length, 20)
  assert.equal(store.get(schedule.id)!.sent, 1_100, 'the count survives the trimming')
  assert.doesNotThrow(() => store.create(base(clock, { at: clock.now + MIN })))
}))

test('Send now can take the session as it is now as the recipient', () => fixture((store, clock) => {
  const schedule = store.create(base(clock, { at: clock.now }))
  store.retarget(schedule.id, 'snap-2')
  assert.equal(store.get(schedule.id)!.snapshot, 'snap-2')
  store.end(schedule.id, 'deleted')
  store.retarget(schedule.id, 'snap-3')
  assert.equal(store.get(schedule.id)!.snapshot, 'snap-2', 'an ended schedule is left as it was')
}))

test('a prompt the session recorded counts towards the limit even when its answer failed', () => fixture((store, clock) => {
  const schedule = store.create(base(clock, { kind: 'every', everyMinutes: 5, at: clock.now, end: { kind: 'count', count: 1 } }))
  tick(store, clock.now)
  store.settle(store.pending(schedule.id)!.id, 'skipped', false, true)
  assert.equal(store.get(schedule.id)!.state, 'ended')
  assert.equal(store.get(schedule.id)!.endReason, 'count')
  clock.now += 5 * MIN
  tick(store, clock.now)
  assert.equal(store.pending(schedule.id), null, 'no further prompt is minted')
}))

test('a prompt counts once, from the moment the session recorded it', () => fixture((store, clock) => {
  const schedule = store.create(base(clock, { kind: 'every', everyMinutes: 5, at: clock.now, end: { kind: 'count', count: 1 } }))
  tick(store, clock.now)
  const occurrence = store.pending(schedule.id)!
  assert.equal(store.begun(occurrence.id), true)
  store.recorded(occurrence.id)
  store.recorded(occurrence.id)
  assert.equal(store.get(schedule.id)!.sent, 1, 'recorded twice, counted once')
  // Its process ended before the answer; the person discards the uncertain handoff.
  store.settle(occurrence.id, 'discarded')
  assert.equal(store.get(schedule.id)!.sent, 1)
  assert.equal(store.get(schedule.id)!.endReason, 'count', 'the recorded prompt used its slot')
}))

test('a version 1 schedule file gains recording and grace together', () => {
  const dir = mkdtempSync(join(tmpdir(), 'schedules-v1-'))
  const path = join(dir, 'workflow-schedules.sqlite')
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE schedules(id TEXT PRIMARY KEY, session TEXT NOT NULL, project TEXT NOT NULL, title TEXT NOT NULL,
    body TEXT NOT NULL, kind TEXT NOT NULL, every_ms INTEGER, end_json TEXT NOT NULL, created_at INTEGER NOT NULL,
    next_at INTEGER, sent INTEGER NOT NULL, state TEXT NOT NULL, end_reason TEXT, snapshot TEXT NOT NULL);
    CREATE TABLE occurrences(id TEXT PRIMARY KEY, schedule TEXT NOT NULL, due_at INTEGER NOT NULL,
    state TEXT NOT NULL, outcome TEXT, hold TEXT, created_at INTEGER NOT NULL);
    PRAGMA user_version=1;`)
  db.close()
  const clock = { now: 1_700_000_000_000 }
  const store = new WorkflowSchedules(path, () => clock.now)
  try {
    const schedule = store.create(base(clock, { at: clock.now }))
    assert.equal(store.get(schedule.id)?.lateGraceMinutes, 2)
    tick(store, clock.now)
    assert.equal(store.pending(schedule.id)?.recorded, false)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('v2 upgrade preserves pending work and gives old rows the original grace across restarts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'schedules-v2-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'schedules.sqlite')
  const clock = { now: 1_700_000_000_000 }
  const original = new WorkflowSchedules(path, () => clock.now)
  const pending = original.create(base(clock, { at: clock.now }))
  const repeat = original.create(base(clock, { kind: 'every', everyMinutes: 5 }))
  tick(original, clock.now)
  const occurrence = original.pending(pending.id)
  original.close()
  const db = new DatabaseSync(path)
  db.exec('ALTER TABLE schedules DROP COLUMN late_grace_minutes; PRAGMA user_version=2')
  db.close()
  const longer = { ...DEFAULT_SCHEDULE_LIMITS, minEveryMinutes: 20, lateGraceMinutes: 15 }
  const upgraded = new WorkflowSchedules(path, () => clock.now, () => longer)
  assert.deepEqual(upgraded.pending(pending.id), occurrence)
  assert.deepEqual(upgraded.get(repeat.id), repeat)
  const fresh = upgraded.create(base(clock))
  upgraded.close()
  const reopened = new WorkflowSchedules(path, () => clock.now)
  try {
    assert.equal(reopened.get(fresh.id)?.lateGraceMinutes, 15)
    clock.now += 13 * MIN
    tick(reopened, clock.now)
    assert.equal(reopened.pending(repeat.id), null)
    assert.equal(reopened.get(repeat.id)?.nextAt, clock.now + 2 * MIN)
    assert.equal(reopened.pending(fresh.id)?.hold, null)
    assert.deepEqual(reopened.pending(pending.id), occurrence)
  } finally { reopened.close() }
})

test('live quota decreases block only creation and preserve old timing until it changes', t => {
  const clock = { now: 1_700_000_000_000 }
  let limits = { ...DEFAULT_SCHEDULE_LIMITS, minEveryMinutes: 61, lateGraceMinutes: 60 }
  const store = new WorkflowSchedules(':memory:', () => clock.now, () => limits)
  t.after(() => store.close())
  const input = base(clock, { kind: 'every', everyMinutes: 120, at: clock.now + 2 * 1_440 * MIN })
  const { id } = store.create(input)
  const old = store.create(base(clock))
  limits = { ...DEFAULT_SCHEDULE_LIMITS, maxActive: 1, maxPerSession: 1, maxEveryMinutes: 30, horizonDays: 1 }
  assert.throws(() => store.create(base(clock, { sessionId: randomUUID() })), /across Desktop/)
  assert.equal(store.list().length, 2)
  const edit = () => store.editDetails(id, session, 'snap')
  store.edit(id, edit().revision, { ...input, text: 'Updated', end: { kind: 'count', count: 2 } })
  assert.equal(edit().nextAt, input.at)
  assert.equal(edit().lateGraceMinutes, 60)
  assert.throws(() => store.edit(id, edit().revision, { ...input, everyMinutes: 30 }), /1 day ahead/)
  assert.throws(() => store.edit(id, edit().revision, { ...input, at: clock.now + MIN }), /30 minutes/)
  store.edit(id, edit().revision, { ...input, everyMinutes: 30, at: clock.now + 30 * MIN })
  assert.equal(edit().lateGraceMinutes, 2)
  store.edit(old.id, store.editDetails(old.id, session, 'snap').revision, base(clock, { kind: 'every', everyMinutes: 5 }))
  assert.equal(store.get(old.id)?.lateGraceMinutes, 2)
  limits = { ...limits, maxActive: 3 }
  assert.throws(() => store.create(base(clock)), /per session/)
  const other = store.create(base(clock, { sessionId: randomUUID() }))
  store.end(id, 'deleted')
  store.end(old.id, 'deleted')
  assert.equal(store.get(other.id)?.state, 'active')
  assert.ok(store.create(base(clock)))
})

test('custom timing boundaries are inclusive and clock changes never replay a settled slot', t => {
  const clock = { now: 1_700_000_000_000 }
  let limits = { ...DEFAULT_SCHEDULE_LIMITS, minEveryMinutes: 2, maxEveryMinutes: 15, horizonDays: 1, lateGraceMinutes: 1 }
  const store = new WorkflowSchedules(':memory:', () => clock.now, () => limits)
  t.after(() => store.close())
  const last = clock.now + 1_440 * MIN
  assert.equal(store.create(base(clock, { at: last })).nextAt, last)
  assert.throws(() => store.create(base(clock, { at: last + 1 })), ScheduleRejected)
  for (const everyMinutes of [1, 2.1, 16]) assert.throws(() => store.create(base(clock, { kind: 'every', everyMinutes })), ScheduleRejected)
  const repeat = store.create(base(clock, { kind: 'every', everyMinutes: 2, at: clock.now }))
  const missed = store.create(base(clock, { kind: 'every', everyMinutes: 15, at: clock.now - 1_000 }))
  const once = store.create(base(clock, { at: clock.now }))
  limits = { ...DEFAULT_SCHEDULE_LIMITS }
  const action = scheduleTick(repeat, false, clock.now + MIN)
  const first = store.apply(repeat.id, action)!
  assert.equal(first.hold, null)
  store.settle(first.id, 'answered')
  assert.equal(store.apply(repeat.id, action), null)
  tick(store, clock.now + MIN + 1)
  assert.equal(store.pending(once.id)?.hold, 'missed')
  assert.equal(store.pending(missed.id), null)
  assert.equal(store.get(missed.id)?.nextAt, clock.now + 15 * MIN)
  tick(store, clock.now - MIN)
  tick(store, clock.now + 300 * MIN)
  assert.equal(store.get(repeat.id)?.nextAt, clock.now + 302 * MIN)
  assert.equal(store.pending(repeat.id), null)
  assert.equal(store.occurrences().filter(row => row.scheduleId === repeat.id).length, 1)
  assert.equal(store.pending(once.id)?.hold, 'missed')
})

test('Linux schedules retain their target, history and next slot across edits and missed repeats', () => fixture((store, clock) => {
  const key = 'wsl:' + 'a'.repeat(64)
  const input = base(clock, { sessionId: key, kind: 'every', everyMinutes: 10 })
  const { id } = store.create(input)
  const edit = () => store.editDetails(id, key, 'snap')
  const original = edit()
  assert.throws(() => store.editDetails(id, session, 'snap'), ScheduleRejected)
  store.edit(id, original.revision, { ...input, text: 'Recheck CI' })
  assert.equal(edit().nextAt, original.nextAt)
  assert.equal(edit().text, 'Recheck CI')
  assert.throws(() => store.edit(id, original.revision, input), ScheduleRejected)
  const beforeSkip = edit()
  clock.now += 15 * MIN
  tick(store, clock.now)
  assert.equal(store.pending(id), null)
  assert.equal(edit().nextAt, original.nextAt + 10 * MIN)
  assert.throws(() => store.edit(id, beforeSkip.revision, { ...input, at: edit().nextAt }), ScheduleRejected)
  const before = edit()
  clock.now = before.nextAt
  tick(store, clock.now)
  assert.throws(edit, ScheduleRejected)
  const occurrence = store.pending(id)!
  assert.ok(store.begun(occurrence.id))
  store.recorded(occurrence.id)
  store.settle(occurrence.id, 'answered')
  const updated = { ...input, at: edit().nextAt }
  assert.throws(() => store.edit(id, before.revision, updated), ScheduleRejected)
  assert.throws(() => store.edit(id, edit().revision, { ...updated, end: { kind: 'count', count: 1 } }), ScheduleRejected)
  store.edit(id, edit().revision, { ...updated, end: { kind: 'until', at: updated.at } })
  assert.equal(edit().sent, 1)
  assert.equal(store.occurrences().filter(o => o.scheduleId === id && o.outcome === 'answered').length, 1)
  store.edit(id, edit().revision, { ...updated, kind: 'once' })
  assert.equal(edit().kind, 'once')
  store.end(id, 'deleted')
  assert.throws(edit, ScheduleRejected)
}))
