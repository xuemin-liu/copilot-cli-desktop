import { startsToday, UTC_DAY, type ProjectCapacity } from './automation-limits.js'
import type { AutomationPreview, AutomationRule } from './workflow-automations.js'

export interface ReviewerPoolUsage {
  used: number
  limit: number
  listLimit: number
  meetingLimit: number
}

export interface LaunchDelay {
  at: number
  cause: 'daily' | 'draft' | 'refused'
  refusal?: string
}

export type ProjectBlock = 'storage' | 'shutdown' | 'saved-tabs' | 'tabs'
type PollBlock = 'off' | 'paused' | 'project-paused' | 'startup' | 'stopped' | 'failed'
export type WaitReason = PollBlock | ProjectBlock | LaunchDelay['cause']
  | 'baseline' | 'source' | 'unavailable' | 'settings' | 'workers' | 'preflight'
  | 'reviewer-settings' | 'reviewer-limit' | 'reviewers' | 'delivery-turn' | 'older-delivery'
  | 'same-source' | 'launch' | 'start' | 'review' | 'edit' | 'check'

export interface PendingItem {
  id: string
  reasons: WaitReason[]
  /** Only the diagnostic from the current attempt. Capacity is always reported live. */
  showRefusal?: true
  /** Earliest automatic check after all timed gates. Absent when an event is required. */
  retryAt?: number
}

export interface AutomationStatus {
  conditions: WaitReason[]
  source?: { message: string; retryAt?: number }
  reviewers?: ReviewerPoolUsage & { needed: number | null }
  queue: PendingItem[]
  manual: PendingItem[]
  launching: string[]
  uncertain: string[]
}

export interface AutomationRuleView extends AutomationRule {
  status?: AutomationStatus
}

// Views and dispatch both receive history newest first. The stable sort retains insertion order for ties.
export function pendingInOrder(rule: AutomationRule, history: AutomationPreview[]): AutomationPreview[] {
  const pending = history.filter(p => p.ruleId === rule.id && p.revision === rule.revision && p.state === 'preview').reverse()
  return rule.delivery ? pending.sort((a, b) => a.createdAt - b.createdAt) : pending
}

export function requiresPerson(preview: AutomationPreview): boolean {
  return !!(preview.reviewRequired || preview.needsPerson)
}

interface StatusInput {
  now: number
  history: AutomationPreview[]
  pollBlock: PollBlock | undefined
  failure: { health: string; retryAt: number } | undefined
  nextPoll: number
  delays: ReadonlyMap<string, LaunchDelay>
  yielded: ReadonlySet<string> | undefined
  scope: string | null
  projectBlock: ProjectBlock | undefined
  projectStarting: number
  deliveryPreflights: number
  starting: ReadonlySet<string>
  startingSources: ReadonlySet<string>
  reviewers: AutomationStatus['reviewers']
  occupiedSeats: number
}

/** Observations only. A queue position is the order of checks within a rule, never a reservation. */
export function automationStatus(rule: AutomationRule, capacity: ProjectCapacity, input: StatusInput): AutomationStatus {
  const { history, now, pollBlock, reviewers, failure } = input
  const status: AutomationStatus = { conditions: [], queue: [], manual: [], launching: [], uncertain: [] }
  if (reviewers) status.reviewers = reviewers
  for (const p of history) {
    if (p.state === 'launching' || input.starting.has(p.id)) status.launching.push(p.id)
    else if (p.state === 'uncertain') status.uncertain.push(p.id)
  }

  const gates: WaitReason[] = []
  if (pollBlock) gates.push(pollBlock)
  if (rule.mode === 'off') return { ...status, conditions: gates }
  if (rule.held) gates.push('baseline')
  if (input.scope === null) gates.push('unavailable')
  else if (input.scope !== rule.scopeKey) gates.push('settings')
  if (input.projectBlock) gates.push(input.projectBlock)
  if (capacity.active >= capacity.limit) gates.push('workers')
  else if (input.projectStarting >= capacity.limit ||
    (rule.delivery && capacity.active + input.deliveryPreflights >= capacity.limit)) gates.push('preflight')

  if (reviewers) {
    const { needed, used, limit, listLimit, meetingLimit } = reviewers
    if (needed === null) gates.push('reviewer-settings')
    else if (needed > Math.min(limit, listLimit, meetingLimit)) gates.push('reviewer-limit')
    else if (needed > limit - used) gates.push('reviewers')
    else if (needed > limit - used - input.occupiedSeats) gates.push('delivery-turn')
  }
  const day = Math.floor(now / UTC_DAY)
  const reset = rule.dailyLimit !== null && startsToday(rule, day) >= rule.dailyLimit ? (day + 1) * UTC_DAY : 0
  if (reset) gates.push('daily')
  const conditions = new Set(gates)
  if (failure) {
    const eligible = Math.max(input.nextPoll, failure.retryAt)
    status.source = { message: failure.health, ...(!pollBlock && eligible > now && { retryAt: eligible }) }
    conditions.add('source')
  }

  for (const p of pendingInOrder(rule, history)) {
    if (input.starting.has(p.id)) continue
    const manual = rule.mode === 'preview' || requiresPerson(p)
    const reasons = [...gates]
    const delay = input.delays.get(p.id)
    const item: PendingItem = { id: p.id, reasons }
    if (p.refusal && ((manual && !p.delivery) ||
      (delay?.cause === 'refused' && delay.at > now && delay.refusal === p.refusal))) item.showRefusal = true
    if (input.startingSources.has(p.key)) reasons.push('same-source')
    else if (status.launching.length) reasons.push('launch')
    if (manual) {
      reasons.push(p.reviewRequired ? 'review' : p.needsPerson === 'rule' ? 'edit' : 'start')
      status.manual.push(item)
      continue
    }

    // Manual Start bypasses these two clocks. Normal poll cadence does not gate dispatch.
    if (input.yielded?.has(p.id)) reasons.push('older-delivery')
    let retryAt = reset
    if (failure && failure.retryAt > now) {
      retryAt = Math.max(retryAt, failure.retryAt)
      reasons.push('source')
    }
    if (delay && delay.at > now && delay.cause !== 'daily') {
      retryAt = Math.max(retryAt, delay.at)
      reasons.push(delay.cause)
    }
    for (const reason of reasons) conditions.add(reason)
    const timed = reasons.every(reason => ['daily', 'source', 'draft', 'refused'].includes(reason))
    if (!reasons.length) reasons.push('check')
    if (timed && retryAt > now) item.retryAt = retryAt
    status.queue.push(item)
  }
  status.conditions = [...conditions]
  return status
}
