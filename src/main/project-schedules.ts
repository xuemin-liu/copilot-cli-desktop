import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { redactDiagnosticText } from './desktop-diagnostics.js'
import { cleanSendText } from './keep-going.js'
import { SESSION_CLIS, type SessionCli } from './session-cli.js'
import { SCHEDULE_KEPT_OCCURRENCES, SCHEDULE_LATE_MS, SCHEDULE_MAX_ACTIVE, SCHEDULE_MAX_EVERY_MINUTES, SCHEDULE_TEXT_CHARS } from './workflow-schedules.js'

export interface ProjectScheduleInput {
  projectId: string
  cli: SessionCli
  text: string
  timing: { kind: 'once'; at: number } | { kind: 'every'; minutes: number } | { kind: 'daily'; time: string }
}
export type ScheduleAction = 'pause' | 'resume' | 'delete' | 'run'
interface LaunchRecord { id: string; at: number; result: string; sessionId?: string }
export interface ProjectSchedule extends ProjectScheduleInput {
  id: string
  snapshot: string
  permissions: string
  next: number | null
  status: 'active' | 'paused' | 'held' | 'finished' | 'launching'
  history: LaunchRecord[]
}

export class LaunchBlocked extends Error {}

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

// Date selects the earlier repeated hour and rolls a nonexistent time through the spring gap.
export function nextDaily(time: string, after: number): number {
  const date = new Date(after)
  const hour = Number(time.slice(0, 2)), minute = Number(time.slice(3))
  date.setHours(hour, minute, 0, 0)
  if (date.getTime() <= after) {
    date.setDate(date.getDate() + 1)
    date.setHours(hour, minute, 0, 0)
  }
  return date.getTime()
}

function advance(row: ProjectSchedule, now: number): number | null {
  const timing = row.timing
  if (timing.kind === 'once') return null
  const due = row.next!
  if (timing.kind === 'daily') return nextDaily(timing.time, Math.max(due, now))
  const interval = timing.minutes * 60000
  return due + (1 + Math.max(0, Math.floor((now - due) / interval))) * interval
}

function first(timing: ProjectScheduleInput['timing'], now: number): number {
  if (timing?.kind === 'once' && Number.isSafeInteger(timing.at) && timing.at > now && timing.at <= 8640000000000000) return timing.at
  if (timing?.kind === 'every' && Number.isInteger(timing.minutes) && timing.minutes >= 15 && timing.minutes <= SCHEDULE_MAX_EVERY_MINUTES) return now + timing.minutes * 60000
  if (timing?.kind === 'daily' && typeof timing.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(timing.time)) return nextDaily(timing.time, now)
  throw new Error('Choose a future time, a daily time or an interval from 15 to 10,080 minutes.')
}

export interface ScheduleHost {
  paused(projectId: string): boolean
  busy(schedule: ProjectSchedule): boolean
  launch(schedule: ProjectSchedule, occurrence: string, current: () => boolean): Promise<string | null>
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
      for (const record of this.db.prepare('SELECT data FROM schedules').all()) {
        const row = JSON.parse(String(record.data)) as ProjectSchedule
        if (row.status === 'launching') {
          const pending = row.history?.[0]
          if (!pending) throw new Error('Missing scheduled launch record.')
          pending.result = 'Launch uncertain after interruption. Check sessions before retrying.'
          this.save({ ...row, status: 'held' })
        } else this.rows.set(row.id, row)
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
    if (!projectId || typeof projectId !== 'string' || !SESSION_CLIS.includes(cli)) throw new Error('Select a project and CLI.')
    if (this.rows.size >= SCHEDULE_MAX_ACTIVE || this.list().filter(row => row.projectId === projectId).length >= 10)
      throw new Error('Delete an old schedule first. Desktop keeps 10 per project and 50 in total.')
    if (typeof input.text !== 'string' || input.text.length > SCHEDULE_TEXT_CHARS) throw new Error('Use at most 4,000 characters.')
    const text = redactDiagnosticText(cleanSendText(input.text, SCHEDULE_TEXT_CHARS))
    if (!text) throw new Error('Enter a prompt.')
    const next = first(timing, now)
    const cadence = timing.kind === 'once' ? { kind: timing.kind, at: next }
      : timing.kind === 'daily' ? { kind: timing.kind, time: timing.time } : { kind: timing.kind, minutes: timing.minutes }
    this.save({ projectId, cli, timing: cadence, text, permissions, snapshot, id: randomUUID(), next, status: 'active', history: [] })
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
      if (row.next === null || (row.next <= now && row.timing.kind === 'once')) this.save({ ...row, status: 'held', next: null })
      else this.save({ ...row, status: 'active', next: row.next <= now ? advance(row, now) : row.next })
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
      for (const row of this.list()) {
        if (this.closed || this.rows.get(row.id) !== row || row.status !== 'active' || row.next === null || now < row.next) continue
        const next = advance(row, now)
        const skip = now - row.next > SCHEDULE_LATE_MS ? 'Missed time'
          : this.host.paused(row.projectId) ? 'Automatic work paused'
          : this.host.busy(row) ? 'Previous session still busy or idle state unknown' : null
        const run: LaunchRecord = { id: randomUUID(), at: now, result: skip ?? 'Launching' }
        const history = [run, ...row.history].slice(0, SCHEDULE_KEPT_OCCURRENCES)
        if (skip) {
          this.save({ ...row, next, history, status: next === null ? 'held' : 'active' })
          this.host.changed()
          continue
        }
        const claim: ProjectSchedule = { ...row, next, history, status: 'launching' }
        this.save(claim)
        this.host.changed()
        const current = () => !this.closed && this.rows.get(row.id) === claim && !this.host.paused(row.projectId)
        let status: ProjectSchedule['status'] = next === null ? 'finished' : 'active'
        let result: LaunchRecord
        try {
          const sessionId = await this.host.launch(claim, run.id, current)
          result = { ...run, result: 'Session opened', ...(sessionId ? { sessionId } : {}) }
        } catch (error) {
          status = 'held'
          result = { ...run, result: error instanceof LaunchBlocked ? error.message : 'Launch failed. Check the folder, CLI and session settings.' }
        }
        if (this.closed) return
        if (this.rows.get(row.id) === claim) {
          this.save({ ...claim, status, history: [result, ...history.slice(1)] })
          this.host.changed()
        }
        // Re-read wall time and availability on the next tick after asynchronous preparation.
        break
      }
    } finally { this.running = false }
  }
}
