import { randomBytes, randomUUID } from 'node:crypto'

/**
 * Keep going (docs/keep-going.md): an opt-in loop for one Copilot session that, each time the session goes idle, waits a
 * moment and types a fixed desktop nudge to continue its task list, until the agent says it is done, reports a task
 * outcome, stops making progress, fails, uses up its budget, or the person steps in.
 *
 * This file is the pure part: the loop's state, the nudge text, the marker and the stop reasons. Main does the typing,
 * the journal and every recheck of the live session (main.ts, "Desktop sends").
 */

/** The line an agent ends its final answer with when its whole list is done. Matched as a whole line, trimmed. */
export const KEEP_GOING_MARKER = 'KEEP-GOING: DONE'
export const KEEP_GOING_DELAY = { default: 60, min: 20, max: 3_600 } as const
export const KEEP_GOING_BUDGET = { default: 10, step: 10, ceiling: 50 } as const
export const KEEP_GOING_MESSAGE_CHARS = 500
/** Task-report outcomes that stop the loop; `working` never does. */
export const KEEP_GOING_STOP_OUTCOMES: readonly string[] = ['ready', 'blocked', 'needs-input', 'failed']
/** Two nudges in a row in which the session used no tool of its own. */
export const KEEP_GOING_TOOL_FREE_LIMIT = 2

export type DesktopSendKind = 'keep going' | 'scheduled'

/** The first line of every desktop send: the turn reader matches a recorded prompt to it exactly. */
export function desktopNonceLine(kind: DesktopSendKind, nonce: string): string {
  return `[Copilot CLI Desktop · ${kind} · ${nonce}]`
}
export function newNonce(): string {
  return randomBytes(6).toString('hex')
}

/** Removes control characters and bounds a person's optional extra words. */
export function cleanSendText(text: string, max: number): string {
  return text.replace(/\r\n?/g, '\n').replace(/[\p{Cf}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '').trim().slice(0, max)
}

/** The nudge: fixed desktop words, the person's optional message, and how to stop. */
export function nudgeText(nonce: string, reporting: boolean, message = ''): string {
  const extra = cleanSendText(message, KEEP_GOING_MESSAGE_CHARS)
  const report = reporting
    ? ' Report the result with the task-report helper (outcome ready, blocked, needs-input or failed),'
    : ''
  return [
    desktopNonceLine('keep going', nonce),
    'Continue with the next unfinished item of your task list.',
    ...(extra ? [extra] : []),
    `When every item is done, or you are blocked or need the person:${report} end your final answer with a line that says exactly ${KEEP_GOING_MARKER} and stop.`,
  ].join('\n')
}

/** Whether the final answer has the marker as a line of its own. Null (no final answer) never does. */
export function markerInFinal(finalMessage: string | null): boolean {
  return finalMessage !== null && finalMessage.replace(/\r\n?/g, '\n').split('\n').some(line => line.trim() === KEEP_GOING_MARKER)
}

export type KeepGoingStop =
  | 'off' | 'reported' | 'marker' | 'no-progress' | 'model-error' | 'budget' | 'interrupted' | 'person-typed'
  | 'changed' | 'closed' | 'paused' | 'store-error' | 'lost' | 'unavailable' | 'receipt'

/** Stops the person caused: they need no Needs-you item. */
export const PERSON_STOPS: readonly KeepGoingStop[] = ['off', 'person-typed', 'interrupted']

export function keepGoingStopLabel(reason: KeepGoingStop, reportPending = false): string {
  switch (reason) {
    case 'off': return 'Turned off.'
    case 'reported': return 'The agent reported its task result.'
    case 'marker': return reportPending ? 'The agent said its list is done; its task report is pending.' : 'The agent said its list is done.'
    case 'no-progress': return 'No tools used in two nudges. That does not show the work is done.'
    case 'model-error': return 'The model failed while answering a nudge.'
    case 'budget': return 'All nudges are used. Allow more to go on.'
    case 'interrupted': return 'You interrupted the session.'
    case 'person-typed': return 'You typed in the session.'
    case 'changed': return 'The session, its folder, CLI version, permissions or task changed.'
    case 'closed': return 'The session stopped or was closed.'
    case 'paused': return 'Automatic work is paused.'
    case 'store-error': return 'Handoff history is unavailable.'
    case 'lost': return 'The session did not record a nudge as sent. Check Handoffs.'
    case 'receipt': return 'Desktop could not verify your last input. Check the Copilot prompt before restarting Keep going.'
    case 'unavailable': return 'Keep going is unavailable for this session now.'
  }
}

/** What a nudge's interaction came to, as main read it from the turn reader. `matched`: the recorded prompt was this send's. */
export interface NudgeSettlement {
  matched: boolean
  end: 'final' | 'error' | 'abort'
  rootTool: boolean
  finalMessage: string | null
}

export interface KeepGoingOptions {
  tabId: string
  sessionId: string
  snapshot: string
  delaySeconds: number
  budget: number
  message: string
  /** The task assignment that was active and could report at enable; its reports after `enabledAt` stop the loop. */
  assignment: { taskId: string; assignmentId: string } | null
  now: number
}

export function clampDelaySeconds(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : KEEP_GOING_DELAY.default
  return Math.min(KEEP_GOING_DELAY.max, Math.max(KEEP_GOING_DELAY.min, n))
}
export function clampBudget(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : KEEP_GOING_BUDGET.default
  return Math.min(KEEP_GOING_BUDGET.ceiling, Math.max(1, n))
}

/**
 * One activation. Its journal scope is new and never reused. `used` counts nudges whose prompt the session recorded and
 * whose interaction settled. A stop is final for the activation, except `budget`, which Allow more lifts.
 */
export class KeepGoingLoop {
  readonly id = randomUUID()
  readonly scope = `keep-going:${this.id}`
  readonly tabId: string
  readonly sessionId: string
  readonly snapshot: string
  readonly enabledAt: number
  readonly delayMs: number
  readonly message: string
  readonly assignment: KeepGoingOptions['assignment']
  budget: number
  used = 0
  toolFree = 0
  /** Revision numbers of this scope: every enqueue takes a new one, sent or not. */
  private attempts = 0
  stopped: KeepGoingStop | null = null
  /** A count of stops, so a later stop of the same kind is new evidence for notifications. */
  stopSeq = 0
  /** The marker arrived in a session that can report, without a matching report. */
  reportPending = false
  /** When the next nudge may go; null until the session is seen idle with nothing in flight. */
  dueAt: number | null = null
  /** The delivery of the nudge being answered, from its begin until its interaction settles. */
  inFlight: string | null = null

  constructor(options: KeepGoingOptions) {
    this.tabId = options.tabId
    this.sessionId = options.sessionId
    this.snapshot = options.snapshot
    this.enabledAt = options.now
    this.delayMs = clampDelaySeconds(options.delaySeconds) * 1_000
    this.budget = clampBudget(options.budget)
    this.message = cleanSendText(options.message, KEEP_GOING_MESSAGE_CHARS)
    this.assignment = options.assignment
  }

  get active(): boolean { return this.stopped === null }

  /** The session is idle with nothing of this loop in flight: start the delay, once. */
  idle(now: number): void {
    if (this.active && this.inFlight === null && this.dueAt === null) this.dueAt = now + this.delayMs
  }
  isDue(now: number): boolean {
    return this.active && this.inFlight === null && this.dueAt !== null && now >= this.dueAt && this.used < this.budget
  }
  /** Not now (busy prompt, a meeting turn, a queued handoff): look again shortly, without spending budget. */
  backOff(now: number, ms = 5_000): void { if (this.active && this.inFlight === null) this.dueAt = now + ms }
  nextRevision(): string { return String(++this.attempts) }
  began(deliveryId: string): void { this.inFlight = deliveryId; this.dueAt = null }

  /** The first stop wins: a later one never rewrites why the loop stopped. */
  stop(reason: KeepGoingStop): KeepGoingStop {
    if (this.stopped === null) { this.stopped = reason; this.stopSeq++; this.dueAt = null }
    return this.stopped
  }

  /**
   * The nudge's interaction ended. Abort is read first (the person stopped it), then a model error, the marker, no progress
   * and the budget. Settling after the loop was turned off still counts it, and keeps the first stop.
   */
  settle(result: NudgeSettlement, now: number, reporting: boolean): KeepGoingStop | null {
    this.inFlight = null
    if (!result.matched) return this.stop('lost')
    if (result.end === 'abort') return this.stop('interrupted')
    this.used++
    if (result.end === 'error') return this.stop('model-error')
    if (markerInFinal(result.finalMessage)) { if (this.active && reporting) this.reportPending = true; return this.stop('marker') }
    this.toolFree = result.rootTool ? 0 : this.toolFree + 1
    if (this.toolFree >= KEEP_GOING_TOOL_FREE_LIMIT) return this.stop('no-progress')
    if (this.used >= this.budget) return this.stop('budget')
    if (this.active) this.dueAt = now + this.delayMs
    return this.stopped
  }

  /** A task report from this loop's assignment, filed after it was enabled. */
  reported(assignmentId: string, outcome: string, reportedAt: number): boolean {
    if (!this.assignment || this.assignment.assignmentId !== assignmentId || reportedAt < this.enabledAt) return false
    if (!KEEP_GOING_STOP_OUTCOMES.includes(outcome)) return false
    if (this.stopped === 'marker') { this.reportPending = false; return true }
    this.stop('reported')
    return true
  }

  /** Allow more: raises the budget by a step, up to the ceiling, and lifts a budget stop. */
  /** Its session's process ended or switched conversation: a run stopped earlier cannot be renewed with Allow more. */
  renewable = true
  get canAllowMore(): boolean { return this.renewable && this.budget < KEEP_GOING_BUDGET.ceiling && (this.stopped === null || this.stopped === 'budget') }
  allowMore(): boolean {
    if (!this.canAllowMore) return false
    this.budget = Math.min(KEEP_GOING_BUDGET.ceiling, this.budget + KEEP_GOING_BUDGET.step)
    if (this.stopped === 'budget') this.stopped = null
    return true
  }
}

/** What the renderer shows for a tab's loop. */
export interface KeepGoingView {
  id: string
  tabId: string
  sessionId: string
  state: 'waiting' | 'nudging' | 'stopped'
  used: number
  budget: number
  ceiling: number
  dueAt: number | null
  delaySeconds: number
  /** What stops the loop in this session, for the bar's tooltip. */
  signals: 'report-and-marker' | 'marker'
  stopReason: KeepGoingStop | null
  stopLabel: string | null
  stopSeq: number
  /** A stop the person did not cause, which Needs you lists until they dismiss it. */
  needsAttention: boolean
  /** Stopped by its budget, in the same process: Allow more continues it. */
  canAllowMore: boolean
}

export function keepGoingView(loop: KeepGoingLoop): KeepGoingView {
  return {
    id: loop.id, tabId: loop.tabId, sessionId: loop.sessionId,
    state: loop.stopped !== null ? 'stopped' : loop.inFlight !== null ? 'nudging' : 'waiting',
    used: loop.used, budget: loop.budget, ceiling: KEEP_GOING_BUDGET.ceiling, dueAt: loop.dueAt,
    delaySeconds: Math.round(loop.delayMs / 1_000),
    signals: loop.assignment ? 'report-and-marker' : 'marker',
    stopReason: loop.stopped, stopLabel: loop.stopped === null ? null : keepGoingStopLabel(loop.stopped, loop.reportPending),
    stopSeq: loop.stopSeq,
    // The person stopped it, or its task report already shows in Needs you: nothing more to tell them.
    needsAttention: loop.stopped !== null && !PERSON_STOPS.includes(loop.stopped) && loop.stopped !== 'reported',
    canAllowMore: loop.stopped === 'budget' && loop.canAllowMore,
  }
}
