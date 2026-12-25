import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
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
  assert.throws(() => store.create(base(clock, { kind: 'every', everyMinutes: 4 })), /every 5 minutes/)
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

test('a version 1 schedule file gains the recorded column', async () => {
  const { DatabaseSync } = await import('node:sqlite')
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
    tick(store, clock.now)
    assert.equal(store.pending(schedule.id)?.recorded, false)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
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
