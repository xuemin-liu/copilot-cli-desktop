import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AutomationPreview, AutomationRule } from './workflow-automations.js'
import type { AutomationEvent } from './workflow-automation-source.js'
import { validGithubRepository } from './workflow-github.js'

const stages = ['preflight', 'creating', 'checkout', 'session', 'handoff'] as const
export type IssueStage = typeof stages[number]
type References = { name?: string; tabId?: string; sessionId?: string; taskId?: string; deliveryId?: string }
export type IssueCheckpoint = (stage: IssueStage, refs?: References) => void
export interface IssueAttempt extends References {
  id: string
  previous: string | null
  projectId: string
  repository: string
  scopeKey: string
  owner: string | null
  viewer: number
  assignment: string
  budgetDay: number
  stage: IssueStage
  at: number
  failure?: 'interrupted' | 'error' | 'indeterminate' | 'refused' | 'assignment' | 'cancelled' | 'timeout' | 'storage'
}

const uuid = (s: unknown) => typeof s === 'string' && /^[-a-f0-9]{36}$/.test(s)
const hash = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const reference = (s: unknown) => typeof s === 'string' && /^[a-zA-Z0-9_.:-]{1,256}$/.test(s)
function valid(a: IssueAttempt): boolean {
  return !!a && uuid(a.id) && (a.previous === null || uuid(a.previous)) &&
    typeof a.projectId === 'string' && !!a.projectId && a.projectId.length <= 200 &&
    validGithubRepository(a.repository) && hash(a.scopeKey) && (a.owner === null || hash(a.owner)) &&
    Number.isSafeInteger(a.viewer) && a.viewer > 0 && hash(a.assignment) &&
    Number.isSafeInteger(a.budgetDay) && stages.includes(a.stage) && Number.isSafeInteger(a.at) &&
    (a.failure === undefined || ['interrupted','error','indeterminate','refused','assignment','cancelled','timeout','storage'].includes(a.failure)) &&
    (a.name === undefined ? a.stage === 'preflight' : typeof a.name === 'string' && /^desktop-[a-z0-9-]{1,60}$/.test(a.name)) &&
    [a.tabId, a.sessionId, a.taskId, a.deliveryId].every(id => id === undefined || reference(id))
}

/** Classify only known conditions. Never persist messages or command arguments. */
export function launchFailure(a: IssueAttempt, error: unknown, refused: boolean): NonNullable<IssueAttempt['failure']> {
  const message = error instanceof Error ? error.message : ''
  const timeout = /timed? ?out|deadline/i.test(message)
  const cancelled = /cancelled|canceled|aborted|paused/i.test(message)
  // Linux can lose the worker reply. Native investigations start Git inside a tab, asynchronously.
  if (a.stage === 'creating' && (a.owner || a.tabId || timeout || cancelled)) return 'indeterminate'
  if (refused && a.stage === 'preflight') return 'refused'
  if (timeout) return 'timeout'
  if (cancelled) return 'cancelled'
  if (/assignment changed|issue changed|source is no longer available/i.test(message)) return 'assignment'
  if (/storage|SQLITE|disk full/i.test(message)) return 'storage'
  return 'error'
}

const errors: Record<IssueStage, string> = {
  preflight: 'Launch checks failed before checkout creation.',
  creating: 'Could not create the issue checkout.',
  checkout: 'Checkout was created but verification or session setup failed.',
  session: 'The session did not reach a verified prompt.',
  handoff: 'Prompt delivery could not be confirmed. The session may have received it.',
}
export function diagnostic(a: IssueAttempt) {
  const reason = a.failure === 'interrupted' ? 'Desktop restarted without a launch result.'
    : a.failure === 'indeterminate' ? 'Checkout creation could not be verified after a timeout, cancellation or lost result.'
    : a.failure === 'assignment' ? 'The issue or assignment changed during launch.'
    : a.failure === 'cancelled' ? 'The launch was paused or cancelled.'
    : a.failure === 'timeout' ? 'The operation timed out.'
    : a.failure === 'storage' ? 'Desktop could not save the launch or task record.'
    : a.failure === 'refused' ? 'Launch was refused before creation. Check the rule, project and session capacity.'
    : errors[a.stage]
  const { id, stage, at, name, tabId, sessionId, taskId, deliveryId } = a
  return { id, stage, at, reason, name, tabId, sessionId, taskId, deliveryId }
}

/** The ledger is independent of preview JSON. Unreadable evidence blocks only this issue. */
export class IssueAttempts {
  constructor(private db: DatabaseSync, private now: () => number) {
    db.exec(`CREATE TABLE IF NOT EXISTS issue_attempts(
      id TEXT PRIMARY KEY, preview TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS attempts_by_preview ON issue_attempts(preview);
      CREATE TRIGGER IF NOT EXISTS forget_issue_attempts AFTER DELETE ON previews
      BEGIN DELETE FROM issue_attempts WHERE preview=OLD.id; END;`)
  }

  read(preview: string): { attempts: IssueAttempt[]; invalid: boolean } {
    const attempts: IssueAttempt[] = []
    let invalid = false
    for (const row of this.db.prepare('SELECT id,value FROM issue_attempts WHERE preview=? ORDER BY rowid').all(preview)) {
      try {
        const a: IssueAttempt = JSON.parse(row.value as string)
        if (!valid(a) || a.id !== row.id || a.previous !== (attempts.at(-1)?.id ?? null)) invalid = true
        else attempts.push(a)
      } catch { invalid = true }
    }
    return { attempts, invalid }
  }

  /** Called inside the same transaction that changes the preview to launching. */
  begin(preview: AutomationPreview, rule: AutomationRule, event: AutomationEvent, budgetDay: number, previous: string | null = null) {
    const a: IssueAttempt = {
      id: randomUUID(), previous, projectId: rule.projectId, repository: rule.repository, scopeKey: rule.scopeKey,
      owner: rule.owner ?? null, viewer: event.viewer!, assignment: event.version, budgetDay, stage: 'preflight', at: this.now(),
    }
    if (!valid(a)) throw new Error('Invalid issue launch identity')
    this.db.prepare('INSERT INTO issue_attempts VALUES(?,?,?)').run(a.id, preview.id, JSON.stringify(a))
    return a
  }

  private save(a: IssueAttempt, next: IssueAttempt) {
    if (!valid(next) || this.db.prepare('UPDATE issue_attempts SET value=? WHERE id=? AND value=?')
      .run(JSON.stringify(next), a.id, JSON.stringify(a)).changes !== 1) throw new Error('Issue launch evidence changed')
    Object.assign(a, next)
  }

  checkpoint(a: IssueAttempt): IssueCheckpoint {
    return (stage, refs = {}) => {
      // A prompt guard can be called repeatedly. Never move back across a side-effect boundary.
      if (a.failure || stages.indexOf(stage) < stages.indexOf(a.stage)) throw new Error('Issue launch already advanced')
      this.save(a, { ...a, ...refs, stage, at: this.now() })
    }
  }

  fail(a: IssueAttempt, failure: NonNullable<IssueAttempt['failure']>) {
    this.save(a, { ...a, failure, at: this.now() })
  }

  refuseRetryForCapacity(a: IssueAttempt, previous: IssueAttempt) {
    if (a.previous !== previous.id || a.stage !== 'preflight' || a.failure) throw new Error('Issue launch already advanced')
    this.save(a, { ...a, budgetDay: previous.budgetDay, failure: 'refused', at: this.now() })
  }

  interrupt(preview: string) {
    const { attempts, invalid } = this.read(preview)
    const last = attempts.at(-1)
    if (last && !invalid && !last.failure) this.save(last, { ...last, failure: 'interrupted' })
  }

  discard(a: IssueAttempt) {
    this.db.prepare('DELETE FROM issue_attempts WHERE id=?').run(a.id)
  }
}
