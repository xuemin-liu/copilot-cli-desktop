import { useState } from 'react'
import type { AutomationRuleView, PendingItem, WaitReason } from '../../main/automation-status.js'
import type { AutomationPreview } from '../../main/workflow-automations.js'

export function issueReference(key:string):string|undefined {
  const issue=/^github\/([\w.-]+\/[\w.-]+)\/issue\/([1-9]\d*)$/.exec(key)
  return issue ? issue[1]+'#'+issue[2] : undefined
}

const reasons: Record<WaitReason, string> = {
  off: 'Polling stopped (Off)',
  stopped: 'Polling stopped',
  failed: 'Polling stopped after a storage failure. Restart Desktop',
  startup: 'Waiting for Desktop to start polling',
  paused: 'Polling paused. Resume automatic work',
  'project-paused': 'Polling paused. Resume this project',
  baseline: 'Waiting for a fresh baseline',
  source: 'Source backoff',
  cooldown: 'Shared GitHub rate limit. Waiting for the cooldown to end',
  unavailable: 'Project or CLI unavailable',
  settings: 'Project settings changed. Edit and save the rule',
  storage: 'Task or delivery history unavailable',
  shutdown: 'Desktop is shutting down',
  workers: 'All project slots are in use. Waiting for a free worker',
  preflight: 'Waiting for project launch checks to finish',
  tabs: 'Close a session tab',
  'saved-tabs': 'Close a saved tab in this project',
  'reviewer-settings': 'Check the project reviewer list',
  'reviewer-limit': 'Reviewer group exceeds a limit. Check Settings → Reviewers',
  reviewers: 'Waiting for shared reviewer seats',
  'delivery-turn': 'Waiting for other deliveries to finish setup or the next capacity check',
  'older-delivery': 'An older issue delivery has priority on this check',
  'same-source': 'Waiting for another launch of this item to finish',
  launch: 'Waiting for this rule’s current launch to finish',
  daily: 'Daily limit reached. Waiting for the UTC reset or a higher limit',
  refused: 'Retry delay after a refused launch',
  draft: 'Waiting for the draft to be ready for review',
  start: 'Select Start in preview history',
  review: 'Review the issue on GitHub before selecting Start',
  edit: 'Update settings and save the rule. Review this PR manually',
  check: 'Waiting for the next automatic check',
}

export function automationSummary(rule: AutomationRuleView): string {
  const status = rule.status
  if (!status) return rule.health
  const messages: string[] = []
  if (status.launching.length) messages.push('Launch in progress')
  if (status.uncertain.length) messages.push('Manual recovery needed')
  if (rule.health === 'history limit') messages.push('History full. New items cannot be added')
  for (const condition of status.conditions) {
    if (condition !== 'launch') messages.push(reasons[condition])
  }
  if (status.manual.length) messages.push('Waiting for you')
  return messages.join(' · ') || (status.queue.length ? reasons.check : 'Polling enabled')
}

// Index once for the whole history, including previews beyond the first page.
export function refusalFilter(rules: AutomationRuleView[]) {
  const visible = new Set<string>()
  const live = new Set<string>()
  for (const rule of rules) {
    if (!rule.status) continue
    live.add(rule.id)
    for (const item of [...rule.status.queue, ...rule.status.manual]) if (item.showRefusal) visible.add(item.id)
  }
  return (preview: AutomationPreview) => !!preview.refusal && preview.state === 'preview'
    && (!live.has(preview.ruleId) || visible.has(preview.id))
}

export function scanSummary({ checked, listed, more, failed }: NonNullable<AutomationRuleView['scan']>): string {
  const progress = more
    ? `Checked ${checked} assigned issue${checked === 1 ? '' : 's'} in this pass. More remain.`
    : `Checked ${checked} of ${listed} assigned issues in this pass.`
  return failed ? `${progress} ${failed} could not be read and will be tried again.` : progress
}

function Timestamp({ at }: { at: number }) {
  const date = new Date(at)
  return <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>
}

interface Navigation {
  previews: ReadonlyMap<string, AutomationPreview>
  heading: (p: AutomationPreview) => string
  reveal: (id: string) => void
}

function PendingList({ items, ordered, previews, heading, reveal }: Navigation & { items: PendingItem[]; ordered: boolean }) {
  const [limit, setLimit] = useState(10)
  const List = ordered ? 'ol' : 'ul'
  return <>
    <List>{items.slice(0, limit).map(item => {
      const preview = previews.get(item.id)
      if (!preview) return null
      return <li key={item.id}>
        <button type="button" onClick={() => reveal(item.id)}>{heading(preview)}</button>
        <div>{item.reasons.map(reason => reasons[reason]).join(' · ')}</div>
        {item.showRefusal && <div>Last attempt · {preview.refusal}</div>}
        {item.retryAt !== undefined && <div>Next check eligible <Timestamp at={item.retryAt}/></div>}
      </li>
    })}</List>
    {items.length > limit && <button type="button" onClick={() => setLimit(limit + 10)}>Show more waiting items</button>}
  </>
}

export function AutomationRuleStatus({ rule, ...nav }: Navigation & { rule: AutomationRuleView }) {
  const { status } = rule
  const [limit, setLimit] = useState(10)
  const workers = rule.capacity && <p>Workers · {rule.capacity.active} of {rule.capacity.limit} project slots in use</p>
  if (!status) return <>{rule.health !== rule.mode && <p>{rule.health}</p>}{workers}</>
  const { queue, manual, reviewers, source, launching, uncertain } = status
  const pending = queue.length + manual.length
  return <div className="automation-status">
    <p role="status"><strong>Status</strong> · {automationSummary(rule)}</p>
    {source && <p>{source.message}{source.retryAt !== undefined && <> · Next poll eligible <Timestamp at={source.retryAt}/></>}</p>}
    {rule.exhaustedOnUpgrade && <p>Review this previously exhausted rule before enabling Automatic again.</p>}
    <p>Last successful poll for this revision · {rule.lastPollAt === undefined ? 'None recorded' : <Timestamp at={rule.lastPollAt}/>}</p>
    {rule.scan && <p>{scanSummary(rule.scan)}</p>}
    {workers}
    {reviewers && <p>Shared reviewers · {reviewers.used} of {reviewers.limit} seats in use · {reviewers.needed === null
      ? 'Group size unavailable' : <>{reviewers.needed} needed to start</>}
      {status.conditions.includes('reviewer-limit') && <> · List limit {reviewers.listLimit} · Meeting limit {reviewers.meetingLimit}</>}
    </p>}
    {launching.map(id => {
      const preview = nav.previews.get(id)
      return preview && <p key={id}>Launching · {nav.heading(preview)}</p>
    })}
    {pending ? <details className="automation-queue">
      <summary>{pending} pending · {queue.length} automatic · {manual.length} manual</summary>
      {queue.length > 0 && <>
        <p>Check order for this rule. Blocked items can be skipped.</p>
        <PendingList items={queue} ordered {...nav}/>
        {rule.delivery && <p>Older eligible deliveries have priority across rules when their groups fit.</p>}
      </>}
      {manual.length > 0 && <>
        <strong>Needs you</strong>
        <PendingList items={manual} ordered={false} {...nav}/>
      </>}
    </details> : <p>0 pending</p>}
    {uncertain.length > 0 && <div className="automation-recovery">
      <strong>Uncertain launches · {uncertain.length}</strong>
      {uncertain.slice(0, limit).map(id => {
        const preview = nav.previews.get(id)
        return preview && <button key={id} type="button" onClick={() => nav.reveal(id)}>
          {issueReference(preview.key) ? 'Go to inspection' : 'View guidance'} · {nav.heading(preview)}
        </button>
      })}
      {uncertain.length > limit && <button type="button" onClick={() => setLimit(limit + 10)}>Show more uncertain launches</button>}
    </div>}
  </div>
}
