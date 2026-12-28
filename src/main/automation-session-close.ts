import type { CompletedDelivery, DeliveryPull, LiveDelivery } from './issue-delivery-workers.js'
import type { TempReviewerGroup } from './pr-temp-reviewers.js'
import type { AutomationRule } from './workflow-automations.js'

type Process = LiveDelivery['session']
type Verify = (current: () => boolean) => Promise<boolean>
type Action =
  | { kind: 'delivery'; taskId?: string }
  | { kind: 'review'; verify: Verify }
  | { kind: 'investigation'; taskId: string }

export interface RuleSession {
  id: string
  session: Process
  projectId: string
  ruleId: string
  conversation: string | null
  action: Action
  prompt?: string
}

interface Run extends RuleSession {
  working: boolean
  idleAt?: number
  revision: number
  expires?: number
  waitingForWork?: boolean
  pull?: DeliveryPull
  verify?: Verify
  attempts: number
  next: number
}

const LIFETIME = 10 * 60_000
const SETTLE = 10_000
const idle = (session: Process) => session.status === 'running' && session.activity !== 'working'
  && session.screenActivity !== 'working' && session.screenActivity !== 'approval-needed'
  && (session.activity ?? session.screenActivity) === 'idle'

/**
 * Slot accounting can survive a restart. Permission to close belongs only to the
 * process that received the rule's prompt, and ends on a change of conversation.
 */
export class AutomationSessionCloses {
  private readonly runs = new Map<string, Run>()

  constructor(private now: () => number = Date.now) {}

  /** Measurement may follow only the original automated conversation. */
  ownsDelivery(id: string): boolean { return this.runs.get(id)?.action.kind === 'delivery' }

  forget(id: string): void { this.runs.delete(id) }

  started(id: string, session: Process, rule: Pick<AutomationRule, 'id' | 'projectId'>, action: Action, prompt?: string): void {
    const run: Run = { id, session, ruleId: rule.id, projectId: rule.projectId, conversation: session.lastSessionId,
      action, ...(prompt ? { prompt } : {}), working: false, revision: 0, attempts: 0, next: 0 }
    this.runs.set(id, run)
    // Investigations register only at a clean turn end. They still need a person's Completed action.
    if (action.kind === 'investigation') run.idleAt = this.now()
    else this.note(id, session, 'activity')
  }

  interrupt(projectId?: string, ruleId?: string): void {
    for (const run of this.runs.values()) {
      if ((!projectId || projectId === run.projectId) && (!ruleId || ruleId === run.ruleId)) this.runs.delete(run.id)
    }
  }

  input(id: string, answersPrompt?: () => boolean): void {
    const run = this.runs.get(id)
    if (!run) return
    run.revision++
    if (run.expires || run.action.kind === 'investigation') return this.forget(id)
    // A new message takes over the session, even if the CLI is still working.
    if (!answersPrompt?.()) this.forget(id)
  }

  note(id: string, session: Process, event: 'activity' | 'status' | 'binding' | 'reset'): void {
    const run = this.runs.get(id)
    if (!run) return
    if (session !== run.session || event === 'reset' || run.conversation && session.lastSessionId !== run.conversation
      || ['stopping', 'crashed', 'completed'].includes(session.status)) {
      this.runs.delete(id)
      return
    }
    run.conversation = session.lastSessionId
    run.revision++
    if (((run.verify && !run.waitingForWork) || run.action.kind === 'investigation') && !idle(session)) {
      this.runs.delete(id)
      return
    }
    if (event !== 'activity') return
    if (session.activity === 'working' || session.screenActivity === 'working') {
      run.working = true
      delete run.idleAt
    } else if (run.working && idle(session)) {
      run.working = false
      run.idleAt = this.now()
      run.waitingForWork = false
      if (run.action.kind === 'review') {
        run.verify = run.action.verify
        run.expires = run.idleAt + LIFETIME
      }
    }
  }

  /** Keep the reviewed PR on its original run, even after the reviewers have finished. */
  bindDeliveryPull(session: Process, group: Pick<TempReviewerGroup, 'hostTabId' | 'profileId' | 'hostSessionId' | 'prNumber'>,
    repository: string | null): void {
    const { hostTabId, profileId, hostSessionId, prNumber } = group
    const run = hostTabId && this.runs.get(hostTabId)
    if (!run || run.action.kind !== 'delivery') return
    // A second, different PR makes ownership ambiguous for the rest of this run.
    if (run.session !== session || run.projectId !== profileId || !hostSessionId
      || run.conversation !== hostSessionId || session.lastSessionId !== hostSessionId
      || !repository || !prNumber || !Number.isSafeInteger(prNumber) || prNumber < 1
      || run.pull && (run.pull.repository !== repository || run.pull.number !== prNumber)) {
      return this.forget(run.id)
    }
    run.revision++
    run.pull = { repository, number: prNumber }
  }

  delivered({ tab, session }: LiveDelivery, evidence: CompletedDelivery): void {
    const run = this.runs.get(tab.id)
    if (!run || run.action.kind !== 'delivery' || run.session !== session || !run.conversation
      || run.conversation !== tab.lastSessionId || run.projectId !== tab.workspaceProfileId || !idle(session)) return
    // A merge queue may have closed the issue while the CLI was waiting between turns.
    // Allow for GitHub's second precision and clock skew. In doubt wait for another turn.
    run.waitingForWork = evidence.sawOpen || run.idleAt === undefined || run.idleAt <= evidence.closedAt + 2_000
    run.expires = this.now() + LIFETIME
    // The issue may have closed before this session started its PR review.
    run.verify = async current => !!run.pull && evidence.verify(current, run.pull)
  }

  completed(taskId: string): void {
    for (const run of this.runs.values()) {
      if (run.action.kind === 'investigation' && run.action.taskId === taskId) run.expires = this.now() + LIFETIME
    }
  }

  /** Called by the existing automation tick. Never run an unbounded watcher for a missing result. */
  async poll(allowed: (project: string) => boolean, ready: (run: RuleSession) => boolean,
    close: (id: string, valid: () => boolean) => Promise<unknown>): Promise<void> {
    const due: Run[] = []
    const now = this.now()
    for (const run of this.runs.values()) {
      if (run.expires && run.expires <= now) { this.runs.delete(run.id); continue }
      if (run.action.kind === 'delivery' && !run.pull) continue
      // Another project's pause can invalidate just this tick. interrupt() cancels the affected runs.
      if (!run.expires || !allowed(run.projectId) || run.waitingForWork || run.idleAt === undefined || now < run.idleAt + SETTLE
        || now < run.next || !run.conversation || !idle(run.session)) continue
      try { if (!ready(run)) continue } catch { continue } // A failed local check affects only this session.
      due.push(run)
      if (due.length >= 4) break
    }
    await Promise.all(due.map(async run => {
      const revision = run.revision
      let expired = false
      let timer: NodeJS.Timeout | undefined
      const current = () => !expired && this.runs.get(run.id) === run && revision === run.revision
        && this.now() < run.expires! && allowed(run.projectId) && idle(run.session)
        && run.conversation === run.session.lastSessionId
      run.next = now + 120_000
      run.attempts++
      try {
        if (run.verify) {
          const verified = await Promise.race([run.verify(current), new Promise<false>(resolve => {
            timer = setTimeout(() => { expired = true; resolve(false) }, 12_000)
          })])
          clearTimeout(timer)
          if (!verified) return
        }
        const valid = () => current() && ready(run)
        if (!valid()) return
        // Only one close attempt. A veto must not turn into a delayed surprise close.
        try { await close(run.id, valid) } finally { if (this.runs.get(run.id) === run) this.runs.delete(run.id) }
      } catch { /* A failed read or guarded close leaves the tab available. */ }
      finally {
        clearTimeout(timer)
        if (run.attempts >= 3 && this.runs.get(run.id) === run) this.runs.delete(run.id)
      }
    }))
  }
}
