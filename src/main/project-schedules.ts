import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { redactDiagnosticText } from './desktop-diagnostics.js'
import { cleanSendText } from './keep-going.js'
import { CLI_CHOICES, type CliChoice, type SessionCli } from './session-cli.js'
import { SCHEDULE_KEPT_OCCURRENCES, SCHEDULE_LATE_MS, SCHEDULE_MAX_ACTIVE, SCHEDULE_MAX_EVERY_MINUTES, SCHEDULE_TEXT_CHARS } from './workflow-schedules.js'

export interface ProjectScheduleInput {
  projectId: string
  cli: CliChoice
  text: string
  timing: { kind: 'once'; at: number } | { kind: 'every'; minutes: number } | { kind: 'daily'; time: string }
}
export type ScheduleAction = 'pause' | 'resume' | 'delete' | 'run'
/** `choice`: which CLI Auto took for this run, and why. */
interface LaunchRecord { id: string; at: number; result: string; sessionId?: string; choice?: string }
export interface ProjectSchedule extends ProjectScheduleInput {
  id: string
  snapshot: string
  permissions: string
  next: number | null
  // Local calendar date encoded as UTC midnight, paired with the instant it resolved to.
  dailySlot?: { date: number; at: number }
  // Skips displace history entries but should not displace IDs used to recognize restored tabs.
  recentSessionIds?: string[]
  status: 'active' | 'paused' | 'held' | 'finished' | 'launching'
  history: LaunchRecord[]
}

export class LaunchBlocked extends Error {}

export function scheduleSessionIds(row: ProjectSchedule): string[] {
  const ids = new Set<string>()
  // History is newest first and may include launches written by an older version.
  for (const run of row.history) if (run?.sessionId) ids.add(run.sessionId)
  if (Array.isArray(row.recentSessionIds)) {
    for (const id of row.recentSessionIds) if (typeof id === 'string' && id) ids.add(id)
  }
  return [...ids].slice(0, SCHEDULE_KEPT_OCCURRENCES)
}

export function scheduledArgs(cli: SessionCli, occurrence: string, text: string, file: string): string[] {
  return interactivePromptArgs(cli, '[Copilot CLI Desktop · scheduled · ' + occurrence + ']\n' + text, file)
}

export function interactivePromptArgs(cli: SessionCli, prompt: string, file: string): string[] {
  if (/\.(cmd|bat|ps1)$|(?:^|[\\/])(?:cmd|powershell|pwsh)(?:\.exe)?$/i.test(file)) {
    throw new LaunchBlocked('Install the CLI as a direct executable, without a shell shim.')
  }
  if (cli === 'copilot') return ['--interactive=' + prompt]
  if (cli === 'antigravity') return ['--prompt-interactive=' + prompt]
  return ['--', prompt]
}

const hourMs = 3600000
const dayMs = 24 * hourMs
const dailyTime = /^([01]\d|2[0-3]):[0-5]\d$/

function localDay(at: number): number {
  const date = new Date(at)
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
}

// Capture the intended day before Date rolls a nonexistent local time past midnight.
function nextDailyDeadline(time: string, after: number, consumedDate?: number) {
  let dailyDate = localDay(after)
  // An existing schedule may still have yesterday's shifted occurrence ahead of it.
  if (consumedDate !== undefined && consumedDate < dailyDate - dayMs) dailyDate -= dayMs
  let next = localDeadline(dailyDate, time)
  while (next <= after) {
    dailyDate += dayMs
    next = localDeadline(dailyDate, time)
  }
  return { next, dailySlot: { date: dailyDate, at: next } }
}

export function nextDaily(time: string, after: number): number {
  return nextDailyDeadline(time, after).next
}

// Date selects the earlier repeated hour and rolls a nonexistent time through the spring gap.
function localDeadline(day: number, time: string): number {
  const date = new Date(day)
  return new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(),
    Number(time.slice(0, 2)), Number(time.slice(3))).getTime()
}

// Older rows only saved an instant. A move across midnight can change even its local date.
// Find dates compatible with the original clock time and UTC offsets from -12 to +14 hours.
function recoverDailyDate(next: number, time: string): number {
  const midnight = next - Number(time.slice(0, 2)) * hourMs - Number(time.slice(3)) * 60000
  const first = Math.ceil((midnight - 12 * hourMs) / dayMs) * dayMs
  const second = first + dayMs
  if (second <= midnight + 14 * hourMs &&
      Math.abs(localDeadline(second, time) - next) < Math.abs(localDeadline(first, time) - next)) return second
  return first
}

// An unreadable deadline must neither launch nor prevent other schedules from running.
function resolveDaily(row: ProjectSchedule): ProjectSchedule | null {
  if (row.timing.kind !== 'daily') return row
  if (row.next === null || !Number.isSafeInteger(row.next) || !Number.isFinite(new Date(row.next).getTime()) ||
      typeof row.timing.time !== 'string' || !dailyTime.test(row.timing.time)) return null
  // Older versions can advance next while copying unknown fields from the consumed slot.
  const date = row.dailySlot?.at === row.next ? row.dailySlot.date : undefined
  const dailyDate = date !== undefined && Number.isSafeInteger(date) && date % dayMs === 0 && Math.abs(date - row.next) < 2 * dayMs
    ? date : recoverDailyDate(row.next, row.timing.time)
  const next = localDeadline(dailyDate, row.timing.time)
  if (!Number.isFinite(next)) return null
  return next === row.next && dailyDate === date ? row : { ...row, dailySlot: { date: dailyDate, at: next }, next }
}

// Keep the first unexpired occurrence, including the exact two-minute grace boundary.
function skipExpiredDays(row: ProjectSchedule, now: number): ProjectSchedule {
  if (row.timing.kind !== 'daily' || row.next === null || now - row.next <= SCHEDULE_LATE_MS) return row
  const pending = nextDailyDeadline(row.timing.time, now - SCHEDULE_LATE_MS - 1, row.dailySlot?.date)
  const missed = { id: randomUUID(), at: now, result: 'Missed time' }
  return { ...row, ...pending, history: [missed, ...row.history].slice(0, SCHEDULE_KEPT_OCCURRENCES) }
}

function advance(row: ProjectSchedule, now: number) {
  const timing = row.timing
  if (timing.kind === 'once') return { next: null }
  const due = row.next!
  if (timing.kind === 'daily') return nextDailyDeadline(timing.time, Math.max(due, now), row.dailySlot?.date)
  const interval = timing.minutes * 60000
  return { next: due + (1 + Math.max(0, Math.floor((now - due) / interval))) * interval }
}

function first(timing: ProjectScheduleInput['timing'], now: number) {
  if (timing?.kind === 'once' && Number.isSafeInteger(timing.at) && timing.at > now && timing.at <= 8640000000000000) return { next: timing.at }
  if (timing?.kind === 'every' && Number.isInteger(timing.minutes) && timing.minutes >= 15 && timing.minutes <= SCHEDULE_MAX_EVERY_MINUTES) return { next: now + timing.minutes * 60000 }
  if (timing?.kind === 'daily' && typeof timing.time === 'string' && dailyTime.test(timing.time)) return nextDailyDeadline(timing.time, now)
  throw new Error('Choose a future time, a daily time or an interval from 15 to 10,080 minutes.')
}

export interface ScheduleHost {
  paused(projectId: string): boolean
  busy(schedule: ProjectSchedule): boolean
  /** `chose` records what Auto took, also when the launch then fails. */
  launch(schedule: ProjectSchedule, occurrence: string, current: () => boolean, chose: (choice: string) => void): Promise<string | null>
  changed(): void
}

// Desktop holds the single-instance lock. One SQLite row includes both the next deadline and
// history, so a crash can never commit the launch claim without consuming the slot.
export class ProjectSchedules {
  private readonly db: DatabaseSync
  private readonly rows = new Map<string, ProjectSchedule>()
  private running = false
  private closed = false

  constructor(path: string, private readonly host: ScheduleHost) {
    this.db = new DatabaseSync(path)
    try {
      this.db.exec('CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, data TEXT NOT NULL)')
      for (const record of this.db.prepare('SELECT id, data FROM schedules').all()) {
        const stored = JSON.parse(String(record.data)) as ProjectSchedule
        if (stored?.status === 'launching' && !stored.history?.[0]) throw new Error('Missing scheduled launch record.')
        // Leave unreadable records on disk, outside the timer and the schedule dialog.
        if (typeof stored?.id !== 'string' || !stored.id || stored.id !== record.id) continue
        if (!stored.timing || typeof stored.timing !== 'object') continue
        if (stored.timing.kind === 'daily' && Array.isArray(stored.history)) {
          stored.recentSessionIds = scheduleSessionIds(stored)
        }
        const row = resolveDaily(stored) ?? stored
        if (row.status === 'launching') {
          row.history[0]!.result = 'Launch uncertain after interruption. Check sessions before retrying.'
          this.save({ ...row, status: 'held' })
        } else if (row !== stored) this.save(row)
        else this.rows.set(row.id, row)
      }
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  list(): ProjectSchedule[] { return [...this.rows.values()] }
  close(): void { this.closed = true; this.db.close() }

  private save(row: ProjectSchedule): void {
    this.db.prepare('INSERT OR REPLACE INTO schedules VALUES (?, ?)').run(row.id, JSON.stringify(row))
    this.rows.set(row.id, row)
  }

  create(input: ProjectScheduleInput, snapshot: string, permissions: string, now = Date.now()): void {
    const { projectId, cli } = input
    const timing = input.timing
    if (!projectId || typeof projectId !== 'string' || !CLI_CHOICES.includes(cli)) throw new Error('Select a project and CLI.')
    if (this.rows.size >= SCHEDULE_MAX_ACTIVE || this.list().filter(row => row.projectId === projectId).length >= 10)
      throw new Error('Delete an old schedule first. Desktop keeps 10 per project and 50 in total.')
    if (typeof input.text !== 'string' || input.text.length > SCHEDULE_TEXT_CHARS) throw new Error('Use at most 4,000 characters.')
    const text = redactDiagnosticText(cleanSendText(input.text, SCHEDULE_TEXT_CHARS))
    if (!text) throw new Error('Enter a prompt.')
    const deadline = first(timing, now)
    const cadence = timing.kind === 'once' ? { kind: timing.kind, at: deadline.next }
      : timing.kind === 'daily' ? { kind: timing.kind, time: timing.time } : { kind: timing.kind, minutes: timing.minutes }
    this.save({ projectId, cli, timing: cadence, text, permissions, snapshot, id: randomUUID(), ...deadline, status: 'active', history: [] })
    this.host.changed()
  }

  action(id: string, action: ScheduleAction, now = Date.now()): void {
    const row = this.rows.get(id)
    if (!row) throw new Error('Schedule no longer exists.')
    if (action === 'delete') {
      this.db.prepare('DELETE FROM schedules WHERE id = ?').run(id)
      this.rows.delete(id)
    } else if (action === 'pause' && row.status === 'active') {
      this.save({ ...row, status: 'paused' })
    } else if (action === 'resume' && (row.status === 'paused' || row.status === 'held')) {
      const resumed = resolveDaily(row)
      if (!resumed) throw new Error('Invalid daily schedule. Delete it and create a new one.')
      if (resumed.next === null || (resumed.next <= now && resumed.timing.kind === 'once')) this.save({ ...resumed, status: 'held', next: null })
      else this.save({ ...resumed, status: 'active', ...(resumed.next <= now ? advance(resumed, now) : {}) })
    } else if (action === 'run' && row.status === 'held' && row.timing.kind === 'once') {
      if (this.host.paused(row.projectId)) throw new Error('Automatic work is paused.')
      this.save({ ...row, status: 'active', next: now })
    } else throw new Error('Schedule changed. Check its status and try again.')
    this.host.changed()
  }

  async tick(now = Date.now()): Promise<void> {
    if (this.running || this.closed) return
    this.running = true
    try {
      for (const stored of this.list()) {
        if (this.closed || this.rows.get(stored.id) !== stored || stored.status !== 'active') continue
        const resolved = resolveDaily(stored)
        if (!resolved) continue
        const row = skipExpiredDays(resolved, now)
        if (row.next === null) continue
        if (now < row.next) {
          if (row !== stored) {
            this.save(row)
            this.host.changed()
          }
          continue
        }
        const upcoming = advance(row, now)
        // Recording a missed day can evict the only ID identifying a restored session.
        const skip = now - row.next > SCHEDULE_LATE_MS ? 'Missed time'
          : this.host.paused(row.projectId) ? 'Automatic work paused'
          : this.host.busy(resolved) ? 'Previous session still busy or idle state unknown' : null
        const run: LaunchRecord = { id: randomUUID(), at: now, result: skip ?? 'Launching' }
        const history = [run, ...row.history].slice(0, SCHEDULE_KEPT_OCCURRENCES)
        if (skip) {
          this.save({ ...row, ...upcoming, history, status: upcoming.next === null ? 'held' : 'active' })
          this.host.changed()
          continue
        }
        const claim: ProjectSchedule = { ...row, ...upcoming, history, status: 'launching' }
        this.save(claim)
        this.host.changed()
        const current = () => !this.closed && this.rows.get(row.id) === claim && !this.host.paused(row.projectId)
        let status: ProjectSchedule['status'] = upcoming.next === null ? 'finished' : 'active'
        let result: LaunchRecord
        try {
          const sessionId = await this.host.launch(claim, run.id, current, choice => { run.choice = choice })
          result = { ...run, result: 'Session opened', ...(sessionId ? { sessionId } : {}) }
        } catch (error) {
          status = 'held'
          result = { ...run, result: error instanceof LaunchBlocked ? error.message : 'Launch failed. Check the folder, CLI and session settings.' }
        }
        if (this.closed) return
        if (this.rows.get(row.id) === claim) {
          const completed = { ...claim, status, history: [result, ...history.slice(1)] }
          if (row.timing.kind === 'daily' && result.sessionId) completed.recentSessionIds = scheduleSessionIds(completed)
          this.save(completed)
          this.host.changed()
        }
        // Re-read wall time and availability on the next tick after asynchronous preparation.
        break
      }
    } finally { this.running = false }
  }
}
