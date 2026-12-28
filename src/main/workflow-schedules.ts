import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { redactDiagnosticText } from './desktop-diagnostics.js'
import { cleanSendText } from './keep-going.js'
import { DEFAULT_SCHEDULE_LIMITS, scheduleQuotaReason, type ScheduleLimits } from './schedule-limits.js'
import type { DeliveryState } from './workflow-deliveries.js'

/**
 * Scheduled prompts (docs/scheduled-prompts.md): a person's message typed into one Copilot session at a time they chose,
 * once or every N minutes. This file owns the schedules and each occurrence's progress; the delivery journal owns what was
 * typed. An occurrence has its own journal scope (`schedule:<schedule>:<occurrence>`), so the two stores are reconciled by it.
 *
 * Write order for one occurrence: minted → journal enqueue → begun → journal begin → submitted → answered / uncertain →
 * settled here → journal scope retired. Settlement is always recorded here before the journal scope is retired, so a
 * settled occurrence id can never be enqueued again.
 */

export const SCHEDULE_TEXT_CHARS = 4_000
// Project schedules launch fresh tabs and retain their own fixed policies.
export const SCHEDULE_MAX_EVERY_MINUTES = 7 * 24 * 60
export const SCHEDULE_LATE_MS = 2 * 60_000
export const SCHEDULE_MAX_ACTIVE = 50
const DAY_MS = 1_440 * 60_000
/** Settled occurrences kept per schedule (the latest). */
export const SCHEDULE_KEPT_OCCURRENCES = 20
const MAX_ROWS = 1_000

export type ScheduleEnd = { kind: 'none' } | { kind: 'count'; count: number } | { kind: 'until'; at: number } | { kind: 'marker' }
export type ScheduleEndReason = 'sent' | 'count' | 'until' | 'done' | 'deleted' | 'discarded' | 'skipped'
export interface Schedule {
  id: string
  sessionId: string
  projectId: string
  title: string
  text: string
  kind: 'once' | 'every'
  everyMs: number | null
  /** Captured with the timing so a later preference change cannot revive missed slots. */
  lateGraceMinutes: number
  end: ScheduleEnd
  createdAt: number
  /** The next slot; null when the schedule has ended or its one shot is minted. */
  nextAt: number | null
  sent: number
  state: 'active' | 'ended'
  endReason: ScheduleEndReason | null
  /** The session's folder, CLI version and permissions when it was set: a change means it is not sent. */
  snapshot: string
}
export type OccurrenceHold = 'missed' | 'target' | 'receipt'
export interface Occurrence {
  id: string
  scheduleId: string
  dueAt: number
  state: 'minted' | 'begun' | 'settled'
  outcome: 'answered' | 'discarded' | 'skipped' | null
  /** Waiting for the person: missed its time, or its session could not take it. Send now or Discard. */
  hold: OccurrenceHold | null
  createdAt: number
  /** The session recorded its prompt (by its nonce line): it counts towards the schedule, whatever happens next. */
  recorded: boolean
}
export interface ScheduleInput {
  sessionId: string
  projectId: string
  title: string
  text: string
  kind: 'once' | 'every'
  /** For once: when. For every: the first slot. */
  at: number
  everyMinutes?: number
  end?: ScheduleEnd
  snapshot: string
}

export class ScheduleRejected extends Error {}

export function scheduleScope(scheduleId: string, occurrenceId: string): string { return `schedule:${scheduleId}:${occurrenceId}` }
export function parseScheduleScope(scope: string): { scheduleId: string; occurrenceId: string } | null {
  const match = /^schedule:([0-9a-f-]{36}):([0-9a-f-]{36})$/.exec(scope)
  return match ? { scheduleId: match[1]!, occurrenceId: match[2]! } : null
}

/** The first slot of `schedule` that is not before `after`, or null when the schedule has no more. */
export function nextSlot(schedule: Pick<Schedule, 'kind' | 'everyMs' | 'end'>, from: number, after: number): number | null {
  if (schedule.kind === 'once' || !schedule.everyMs) return null
  const steps = after <= from ? 0 : Math.ceil((after - from) / schedule.everyMs)
  const slot = from + steps * schedule.everyMs
  if (schedule.end.kind === 'until' && slot > schedule.end.at) return null
  return slot
}

export type TickAction =
  | { kind: 'none' }
  | { kind: 'mint'; dueAt: number; missed: boolean }
  /** A recurring slot that was missed or coalesced into one still pending: move on without sending. */
  | { kind: 'skip'; nextAt: number | null }
  | { kind: 'end'; reason: ScheduleEndReason }

/** Apply the same inclusive window on a timer tick and when recovering an unsent prompt. */
export function scheduleIsLate(schedule: Schedule, dueAt: number, now: number): boolean {
  return now - dueAt > schedule.lateGraceMinutes * 60_000
}

/** What one schedule should do now. `pending`: one of its occurrences is not settled yet. */
export function scheduleTick(schedule: Schedule, pending: boolean, now: number): TickAction {
  if (schedule.state !== 'active') return { kind: 'none' }
  if (schedule.end.kind === 'until' && now > schedule.end.at && !pending) return { kind: 'end', reason: 'until' }
  if (schedule.nextAt === null || schedule.nextAt > now) return { kind: 'none' }
  const late = scheduleIsLate(schedule, schedule.nextAt, now)
  if (schedule.kind === 'once') return pending ? { kind: 'none' } : { kind: 'mint', dueAt: schedule.nextAt, missed: late }
  if (late || pending) return { kind: 'skip', nextAt: nextSlot(schedule, schedule.nextAt, now + 1) }
  return { kind: 'mint', dueAt: schedule.nextAt, missed: false }
}

/**
 * - keep: nothing to do now.
 * - send: the occurrence goes through the normal send path when its session is ready; a queued row is cancelled first, and
 *   the send enqueues a fresh revision under the same scope.
 * - hold: it waits for the person (Send now / Discard); a queued row is cancelled.
 * - cancel-and-settle: cancel the queued row, settle the occurrence as skipped, retire its scope.
 * - settle: record the outcome, then retire its scope.
 * - retire: the occurrence is settled; retire its resolved scope.
 * - await-person: its row may have run; Handoffs decides (Discard), and settlement follows.
 */
export type Recovery =
  | { kind: 'keep' }
  | { kind: 'send' }
  | { kind: 'hold'; hold: OccurrenceHold }
  | { kind: 'cancel-and-settle'; outcome: 'skipped' }
  | { kind: 'settle'; outcome: 'answered' | 'discarded' | 'skipped' }
  | { kind: 'retire' }
  | { kind: 'await-person' }

/**
 * Startup reconciliation of one occurrence with its journal row (by scope; null when there is none). `late`: its due time is
 * past the missed-run window. Nothing that may have been typed is ever sent again by itself.
 */
export function recoverOccurrence(occurrence: Pick<Occurrence, 'state' | 'hold'>, kind: Schedule['kind'], row: DeliveryState | null, late: boolean): Recovery {
  if (occurrence.state === 'settled') return row === null ? { kind: 'keep' } : row === 'answered' || row === 'cancelled' ? { kind: 'retire' } : { kind: 'await-person' }
  if (occurrence.state === 'minted') {
    if (row === 'queued' || row === null || row === 'cancelled') {
      if (occurrence.hold) return { kind: 'hold', hold: occurrence.hold }
      if (late) return kind === 'once' ? { kind: 'hold', hold: 'missed' } : row === 'queued' ? { kind: 'cancel-and-settle', outcome: 'skipped' } : { kind: 'settle', outcome: 'skipped' }
      return { kind: 'send' }
    }
    // A minted occurrence never reaches begin; any other row is corrupt evidence the person must look at.
    return { kind: 'await-person' }
  }
  // begun
  switch (row) {
    case 'queued': return { kind: 'cancel-and-settle', outcome: 'skipped' }
    case 'answered': return { kind: 'settle', outcome: 'answered' }
    case 'cancelled': return { kind: 'settle', outcome: 'discarded' }
    case null: return { kind: 'settle', outcome: 'skipped' }
    default: return { kind: 'await-person' }
  }
}

function validEnd(end: ScheduleEnd | undefined, kind: Schedule['kind'], now: number): ScheduleEnd {
  if (kind === 'once' || !end) return { kind: 'none' }
  if (end.kind === 'none' || end.kind === 'marker') return { kind: end.kind }
  if (end.kind === 'count' && Number.isInteger(end.count) && end.count >= 1 && end.count <= 1_000) return { kind: 'count', count: end.count }
  if (end.kind === 'until' && Number.isFinite(end.at) && end.at > now && end.at - now <= 360 * DAY_MS) return { kind: 'until', at: Math.round(end.at) }
  throw new ScheduleRejected('Choose a valid end for the schedule.')
}

export type ScheduleEdit = Pick<Schedule, 'id' | 'kind' | 'text' | 'everyMs' | 'lateGraceMinutes' | 'end' | 'sent'> & { nextAt: number; revision: string }
const revision = (row: Schedule) => createHash('sha256').update(JSON.stringify(row)).digest('hex')
const recipient = (value: unknown): value is string => id(value) || typeof value === 'string' && /^wsl:[0-9a-f]{64}$/.test(value)

const id = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value)

export class WorkflowSchedules {
  private db: DatabaseSync
  constructor(path: string, private readonly clock: () => number = Date.now,
    private readonly limits: () => ScheduleLimits = () => DEFAULT_SCHEDULE_LIMITS) {
    this.db = new DatabaseSync(path)
    try {
      const version = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
      if (![0, 1, 2, 3].includes(version)) throw new Error('Unsupported schedule schema')
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS schedules(id TEXT PRIMARY KEY, session TEXT NOT NULL, project TEXT NOT NULL, title TEXT NOT NULL,
          body TEXT NOT NULL, kind TEXT NOT NULL, every_ms INTEGER, end_json TEXT NOT NULL, created_at INTEGER NOT NULL,
          next_at INTEGER, sent INTEGER NOT NULL, state TEXT NOT NULL, end_reason TEXT, snapshot TEXT NOT NULL,
          late_grace_minutes INTEGER NOT NULL DEFAULT 2);
        CREATE TABLE IF NOT EXISTS occurrences(id TEXT PRIMARY KEY, schedule TEXT NOT NULL, due_at INTEGER NOT NULL,
          state TEXT NOT NULL, outcome TEXT, hold TEXT, created_at INTEGER NOT NULL, recorded INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS occurrences_schedule ON occurrences(schedule, state);
        ${version === 1 ? 'ALTER TABLE occurrences ADD COLUMN recorded INTEGER NOT NULL DEFAULT 0;' : ''}
        ${version === 1 || version === 2 ? 'ALTER TABLE schedules ADD COLUMN late_grace_minutes INTEGER NOT NULL DEFAULT 2;' : ''}
        PRAGMA user_version=3; COMMIT;`)
    } catch (error) { this.db.close(); throw error }
  }
  close(): void { this.db.close() }

  editDetails(scheduleId: string, sessionId: string, snapshot: string): ScheduleEdit {
    const row = this.get(scheduleId)
    if (!row || row.state !== 'active' || row.sessionId !== sessionId || row.snapshot !== snapshot
      || row.nextAt === null || this.pending(scheduleId)) throw new ScheduleRejected('This schedule changed or has a pending prompt.')
    const { id, kind, text, everyMs, lateGraceMinutes, end, sent, nextAt } = row
    return { id, kind, text, everyMs, lateGraceMinutes, end, sent, nextAt, revision: revision(row) }
  }

  edit(scheduleId: string, expected: string, input: ScheduleInput): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.editDetails(scheduleId, input.sessionId, input.snapshot)
      const now = this.clock()
      if (row.revision !== expected || row.nextAt <= now) throw new ScheduleRejected('This schedule changed or is due. Reopen it to edit.')
      const { text, kind, everyMs, lateGraceMinutes, end, nextAt } = this.validate(input, this.limits(), now, row)
      if (end.kind === 'count' && end.count <= row.sent) throw new ScheduleRejected('Choose a total greater than the number already sent.')
      if (end.kind === 'until' && end.at < nextAt) throw new ScheduleRejected('Choose an end time at or after the next prompt.')
      this.db.prepare('UPDATE schedules SET body=?,kind=?,every_ms=?,end_json=?,next_at=?,late_grace_minutes=? WHERE id=?')
        .run(text, kind, everyMs, JSON.stringify(end), nextAt, lateGraceMinutes, scheduleId)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  private validate(input: ScheduleInput, limits: ScheduleLimits, now: number, previous?: ScheduleEdit) {
    const text = redactDiagnosticText(cleanSendText(String(input.text ?? ''), SCHEDULE_TEXT_CHARS))
    if (!text) throw new ScheduleRejected('Write the message to send.')
    if (!recipient(input.sessionId) || typeof input.projectId !== 'string' || !input.projectId || typeof input.snapshot !== 'string') throw new ScheduleRejected('This session cannot take scheduled prompts.')
    if (input.kind !== 'once' && input.kind !== 'every') throw new ScheduleRejected('Choose when to send it.')
    if (!Number.isFinite(input.at)) throw new ScheduleRejected('Choose when to send it.')
    const at = Math.round(input.at)
    const minutes = input.everyMinutes
    const everyMs = input.kind === 'every' && typeof minutes === 'number' ? minutes * 60_000 : null
    const unchanged = previous && previous.kind === input.kind && previous.nextAt === at && previous.everyMs === everyMs
    if (!unchanged) {
      if (input.kind === 'every' && (typeof minutes !== 'number' || !Number.isInteger(minutes)
        || minutes < limits.minEveryMinutes || minutes > limits.maxEveryMinutes))
        throw new ScheduleRejected(`Choose a repeat interval from ${limits.minEveryMinutes} to ${limits.maxEveryMinutes} minutes.`)
      if (at < now - 1_000 || at - now > limits.horizonDays * DAY_MS)
        throw new ScheduleRejected(`Choose a time from now to ${limits.horizonDays} ${limits.horizonDays === 1 ? 'day' : 'days'} ahead.`)
    }
    const lateGraceMinutes = unchanged ? previous.lateGraceMinutes : limits.lateGraceMinutes
    const end = validEnd(input.end, input.kind, now)
    return { text, kind: input.kind, everyMs, lateGraceMinutes, end, nextAt: Math.max(at, now) }
  }

  create(input: ScheduleInput): Schedule {
    const limits = this.limits()
    const now = this.clock()
    const { text, everyMs, lateGraceMinutes, end, nextAt } = this.validate(input, limits, now)
    const reason = scheduleQuotaReason(this.list(), input.sessionId, limits)
    if (reason) throw new ScheduleRejected(reason)
    this.prune()
    if (this.count() >= MAX_ROWS) throw new ScheduleRejected('Schedule history is full; delete ended schedules first.')
    const schedule: Schedule = {
      id: randomUUID(), sessionId: input.sessionId, projectId: input.projectId, title: redactDiagnosticText(cleanSendText(String(input.title ?? ''), 120)) || 'Copilot session',
      text, kind: input.kind, everyMs, lateGraceMinutes, end, createdAt: now, nextAt, sent: 0, state: 'active', endReason: null, snapshot: input.snapshot,
    }
    this.db.prepare('INSERT INTO schedules(id,session,project,title,body,kind,every_ms,end_json,created_at,next_at,sent,state,end_reason,snapshot,late_grace_minutes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(schedule.id, schedule.sessionId, schedule.projectId, schedule.title, schedule.text, schedule.kind, schedule.everyMs, JSON.stringify(schedule.end),
        schedule.createdAt, schedule.nextAt, 0, 'active', null, schedule.snapshot, lateGraceMinutes)
    return schedule
  }

  list(): Schedule[] {
    return (this.db.prepare('SELECT * FROM schedules ORDER BY created_at').all() as Record<string, unknown>[]).map(row => this.decodeSchedule(row))
  }
  get(scheduleId: string): Schedule | null {
    const row = this.db.prepare('SELECT * FROM schedules WHERE id=?').get(scheduleId) as Record<string, unknown> | undefined
    return row ? this.decodeSchedule(row) : null
  }
  occurrences(): Occurrence[] {
    return (this.db.prepare('SELECT * FROM occurrences ORDER BY created_at').all() as Record<string, unknown>[]).map(row => this.decodeOccurrence(row))
  }
  /** Occurrences that are not settled yet: what the timer and the views need. */
  unsettled(): Occurrence[] {
    return (this.db.prepare("SELECT * FROM occurrences WHERE state!='settled' ORDER BY created_at").all() as Record<string, unknown>[]).map(row => this.decodeOccurrence(row))
  }
  occurrence(occurrenceId: string): Occurrence | null {
    const row = this.db.prepare('SELECT * FROM occurrences WHERE id=?').get(occurrenceId) as Record<string, unknown> | undefined
    return row ? this.decodeOccurrence(row) : null
  }
  /** The occurrence of a schedule that is not settled yet, if any: at most one. */
  pending(scheduleId: string): Occurrence | null {
    const row = this.db.prepare("SELECT * FROM occurrences WHERE schedule=? AND state!='settled'").get(scheduleId) as Record<string, unknown> | undefined
    return row ? this.decodeOccurrence(row) : null
  }

  /** Applies a tick's decision. A mint and the move to the next slot commit together. */
  apply(scheduleId: string, action: TickAction): Occurrence | null {
    const schedule = this.get(scheduleId)
    if (!schedule || schedule.state !== 'active') return null
    if (action.kind === 'none') return null
    if (action.kind === 'end') { this.end(scheduleId, action.reason); return null }
    if (action.kind === 'skip') {
      this.db.prepare('UPDATE schedules SET next_at=? WHERE id=?').run(action.nextAt, scheduleId)
      // No slot is left. A pending occurrence (held for the person, say) still decides how the schedule ends when it settles.
      if (action.nextAt === null && !this.pending(scheduleId)) this.end(scheduleId, 'until')
      return null
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (schedule.nextAt !== action.dueAt || this.pending(scheduleId)) { this.db.exec('COMMIT'); return null }
      const occurrence: Occurrence = { id: randomUUID(), scheduleId, dueAt: action.dueAt, state: 'minted', outcome: null, hold: action.missed ? 'missed' : null, createdAt: this.clock(), recorded: false }
      this.db.prepare('INSERT INTO occurrences(id,schedule,due_at,state,outcome,hold,created_at) VALUES(?,?,?,?,?,?,?)')
        .run(occurrence.id, scheduleId, occurrence.dueAt, 'minted', null, occurrence.hold, occurrence.createdAt)
      const next = schedule.kind === 'once' ? null : nextSlot(schedule, action.dueAt, action.dueAt + 1)
      this.db.prepare('UPDATE schedules SET next_at=? WHERE id=?').run(next, scheduleId)
      this.db.exec('COMMIT')
      return occurrence
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  /** Recorded before the journal's begin: from here a crash never sends it again by itself. */
  begun(occurrenceId: string): boolean {
    return this.db.prepare("UPDATE occurrences SET state='begun', hold=NULL WHERE id=? AND state='minted' AND hold IS NULL").run(occurrenceId).changes === 1
  }
  /** At run time only: the journal refused to begin, so nothing was typed and the occurrence may go later. */
  unbegin(occurrenceId: string): void {
    this.db.prepare("UPDATE occurrences SET state='minted' WHERE id=? AND state='begun'").run(occurrenceId)
  }
  hold(occurrenceId: string, hold: OccurrenceHold): void {
    this.db.prepare("UPDATE occurrences SET hold=? WHERE id=? AND state='minted'").run(hold, occurrenceId)
  }
  /** Send now: the person releases a held occurrence; it goes at the next safe moment, as if due now. */
  /** The session recorded this occurrence's prompt: it counts towards its schedule once, before any answer. */
  recorded(occurrenceId: string): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const occurrence = this.occurrence(occurrenceId)
      if (occurrence && occurrence.state === 'begun' && !occurrence.recorded) {
        this.db.prepare('UPDATE occurrences SET recorded=1 WHERE id=?').run(occurrenceId)
        this.db.prepare("UPDATE schedules SET sent=sent+1 WHERE id=? AND state='active'").run(occurrence.scheduleId)
      }
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  /** Send now after the session changed: the person confirms the conversation as it is now as the schedule's recipient. */
  retarget(scheduleId: string, snapshot: string): void {
    this.db.prepare("UPDATE schedules SET snapshot=? WHERE id=? AND state='active'").run(snapshot, scheduleId)
  }
  release(occurrenceId: string): boolean {
    return this.db.prepare("UPDATE occurrences SET hold=NULL, due_at=? WHERE id=? AND state='minted' AND hold IS NOT NULL").run(this.clock(), occurrenceId).changes === 1
  }

  /**
   * Records how an occurrence ended. A prompt the session recorded (`recorded`; by default an answered one) counts towards the
   * schedule, even if its answer failed; a one-shot ends once its occurrence settles; a `done` end (the marker) ends a
   * recurring one.
   */
  settle(occurrenceId: string, outcome: NonNullable<Occurrence['outcome']>, done = false, recorded = outcome === 'answered'): Schedule | null {
    const occurrence = this.occurrence(occurrenceId)
    if (!occurrence || occurrence.state === 'settled') return occurrence ? this.get(occurrence.scheduleId) : null
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare("UPDATE occurrences SET state='settled', outcome=?, hold=NULL, recorded=? WHERE id=?").run(outcome, recorded || occurrence.recorded ? 1 : 0, occurrenceId)
      const schedule = this.get(occurrence.scheduleId)
      if (schedule && schedule.state === 'active') {
        // Counted once: when the session recorded it, or here.
        const sent = schedule.sent + (recorded && !occurrence.recorded ? 1 : 0)
        this.db.prepare('UPDATE schedules SET sent=? WHERE id=?').run(sent, schedule.id)
        let reason: ScheduleEndReason | null = null
        if (schedule.kind === 'once') reason = outcome === 'answered' ? 'sent' : outcome
        else if (done && schedule.end.kind === 'marker') reason = 'done'
        else if (schedule.end.kind === 'count' && sent >= schedule.end.count) reason = 'count'
        else if (schedule.nextAt === null) reason = 'until'
        if (reason) this.markEnded(schedule.id, reason)
      }
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
    this.trimHistory(occurrence.scheduleId)
    return this.get(occurrence.scheduleId)
  }
  /** A schedule keeps its latest settled occurrences only, so a long repeat never fills the history. */
  private trimHistory(scheduleId: string): void {
    this.db.prepare(`DELETE FROM occurrences WHERE schedule=? AND state='settled' AND id NOT IN
      (SELECT id FROM occurrences WHERE schedule=? AND state='settled' ORDER BY created_at DESC LIMIT ${SCHEDULE_KEPT_OCCURRENCES})`).run(scheduleId, scheduleId)
  }

  /** Ends a schedule. Its occurrence that never began is settled as skipped; one that began waits for its journal. */
  end(scheduleId: string, reason: ScheduleEndReason): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare("UPDATE occurrences SET state='settled', outcome='skipped', hold=NULL WHERE schedule=? AND state='minted'").run(scheduleId)
      this.markEnded(scheduleId, reason)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  private markEnded(scheduleId: string, reason: ScheduleEndReason): void {
    this.db.prepare("UPDATE schedules SET state='ended', end_reason=?, next_at=NULL WHERE id=? AND state='active'").run(reason, scheduleId)
  }
  /** Forget an ended schedule and its settled occurrences. */
  remove(scheduleId: string): boolean {
    const schedule = this.get(scheduleId)
    if (!schedule || schedule.state !== 'ended' || this.pending(scheduleId)) return false
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('DELETE FROM occurrences WHERE schedule=?').run(scheduleId)
      this.db.prepare('DELETE FROM schedules WHERE id=?').run(scheduleId)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
    return true
  }

  /** Schedules only: each keeps at most one pending and SCHEDULE_KEPT_OCCURRENCES settled occurrences. */
  private count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM schedules').get() as { n: number }).n
  }
  /** Settled occurrences of ended schedules older than a week, and those schedules, are no longer needed. */
  private prune(): void {
    const before = this.clock() - 7 * 24 * 60 * 60_000
    for (const schedule of this.list()) if (schedule.state === 'ended' && schedule.createdAt < before) this.remove(schedule.id)
    this.db.prepare("DELETE FROM occurrences WHERE state='settled' AND created_at<? AND schedule IN (SELECT id FROM schedules WHERE state='active')").run(before)
  }

  private decodeSchedule(row: Record<string, unknown>): Schedule {
    const end = JSON.parse(String(row.end_json)) as ScheduleEnd
    const everyMs = row.every_ms === null ? null : Number(row.every_ms)
    const grace = Number(row.late_grace_minutes)
    // A damaged window must never span two repeat slots.
    const lateGraceMinutes = Number.isInteger(grace) && grace >= 1 && grace <= 60 && (everyMs === null || grace * 60_000 < everyMs)
      ? grace : everyMs !== null && everyMs <= 120_000 ? 1 : DEFAULT_SCHEDULE_LIMITS.lateGraceMinutes
    if (!id(row.id) || !recipient(row.session) || !['once', 'every'].includes(String(row.kind)) || !['active', 'ended'].includes(String(row.state)) || typeof row.body !== 'string')
      throw new Error('Invalid stored schedule')
    return {
      id: row.id, sessionId: row.session, projectId: String(row.project), title: String(row.title), text: row.body, kind: row.kind as Schedule['kind'],
      everyMs, lateGraceMinutes, end, createdAt: Number(row.created_at), nextAt: row.next_at === null ? null : Number(row.next_at),
      sent: Number(row.sent), state: row.state as Schedule['state'], endReason: (row.end_reason ?? null) as ScheduleEndReason | null, snapshot: String(row.snapshot),
    }
  }
  private decodeOccurrence(row: Record<string, unknown>): Occurrence {
    if (!id(row.id) || !id(row.schedule) || !['minted', 'begun', 'settled'].includes(String(row.state))) throw new Error('Invalid stored occurrence')
    return {
      id: row.id, scheduleId: row.schedule, dueAt: Number(row.due_at), state: row.state as Occurrence['state'],
      outcome: (row.outcome ?? null) as Occurrence['outcome'], hold: (row.hold ?? null) as OccurrenceHold | null, createdAt: Number(row.created_at),
      recorded: Number(row.recorded ?? 0) === 1,
    }
  }
}

/** What the renderer shows. The full text stays in main; a preview is enough to recognise it. */
export interface ScheduleView {
  id: string
  sessionId: string
  title: string
  preview: string
  kind: Schedule['kind']
  everyMinutes: number | null
  end: ScheduleEnd
  nextAt: number | null
  sent: number
  state: Schedule['state']
  endReason: ScheduleEndReason | null
  /** The occurrence in progress or waiting for the person. */
  pending: { id: string; dueAt: number; state: Occurrence['state']; hold: OccurrenceHold | null; sendBlocked?: string } | null
}

export function scheduleViews(schedules: readonly Schedule[], occurrences: readonly Occurrence[]): ScheduleView[] {
  return schedules.map(schedule => {
    const pending = occurrences.find(occurrence => occurrence.scheduleId === schedule.id && occurrence.state !== 'settled') ?? null
    const firstLine = schedule.text.split('\n').find(line => line.trim()) ?? ''
    return {
      id: schedule.id, sessionId: schedule.sessionId, title: schedule.title, preview: firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine,
      kind: schedule.kind, everyMinutes: schedule.everyMs === null ? null : schedule.everyMs / 60_000, end: schedule.end, nextAt: schedule.nextAt,
      sent: schedule.sent, state: schedule.state, endReason: schedule.endReason,
      pending: pending ? { id: pending.id, dueAt: pending.dueAt, state: pending.state, hold: pending.hold } : null,
    }
  })
}

/** The words typed for an occurrence: the nonce line, the person's message, and the marker instruction when it ends on "done". */
export function scheduledText(nonceLine: string, schedule: Pick<Schedule, 'text' | 'end'>, markerLine: string): string {
  return [nonceLine, schedule.text, ...(schedule.end.kind === 'marker' ? [`When all of this work is done, end your final answer with a line that says exactly ${markerLine}.`] : [])].join('\n')
}
