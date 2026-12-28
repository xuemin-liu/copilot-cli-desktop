import { startsToday, UTC_DAY, type ProjectCapacity } from './automation-limits.js'
import type { ScanProgress } from './workflow-automation-source.js'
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
}

export type ProjectBlock = 'storage' | 'shutdown' | 'saved-tabs' | 'tabs'
type PollBlock = 'off' | 'paused' | 'project-paused' | 'startup' | 'stopped' | 'failed'
export type WaitReason = PollBlock | ProjectBlock | LaunchDelay['cause']
  | 'baseline' | 'source' | 'cooldown' | 'unavailable' | 'settings' | 'workers' | 'preflight'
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
  /** Present while a long list of assigned issues has been read only in part. */
  scan?: ScanProgress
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
  cooldown: number
  delayFor(id: string): LaunchDelay | undefined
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
  if (input.cooldown > now) conditions.add('cooldown')
  if (failure) {
    const eligible = Math.max(input.nextPoll, failure.retryAt)
    status.source = { message: failure.health, ...(!pollBlock && eligible > now && { retryAt: eligible }) }
    conditions.add('source')
  }

  for (const p of pendingInOrder(rule, history)) {
    if (input.starting.has(p.id)) continue
    const manual = rule.mode === 'preview' || requiresPerson(p)
    const reasons = [...gates]
    const delay = input.delayFor(p.id)
    const item: PendingItem = { id: p.id, reasons }
    // A manual diagnostic survives the automatic timer and restart. Capacity comes from the live snapshot.
    if (p.refusal && p.refusalKind !== 'capacity' &&
      (manual || (delay?.cause === 'refused' && delay.at > now))) item.showRefusal = true
    if (input.startingSources.has(p.key)) reasons.push('same-source')
    else if (status.launching.length) reasons.push('launch')
    if (manual) {
      reasons.push(p.reviewRequired ? 'review' : p.needsPerson === 'rule' ? 'edit' : 'start')
      status.manual.push(item)
      continue
    }

    // Manual Start bypasses source and launch delays. Normal discovery cadence does not gate dispatch.
    if (input.yielded?.has(p.id)) reasons.push('older-delivery')
    let retryAt = reset
    if (input.cooldown > now) {
      retryAt = Math.max(retryAt, input.cooldown)
      reasons.push('cooldown')
    }
    if (failure && failure.retryAt > now) {
      retryAt = Math.max(retryAt, failure.retryAt)
      reasons.push('source')
    }
    if (delay && delay.at > now && delay.cause !== 'daily') {
      retryAt = Math.max(retryAt, delay.at)
      reasons.push(delay.cause)
    }
    for (const reason of reasons) conditions.add(reason)
    const timed = reasons.every(reason => ['daily', 'source', 'cooldown', 'draft', 'refused'].includes(reason))
    if (!reasons.length) reasons.push('check')
    if (timed && retryAt > now) item.retryAt = retryAt
    status.queue.push(item)
  }
  status.conditions = [...conditions]
  return status
}
