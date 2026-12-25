import { useState } from 'react'
import type { JSX } from 'react'
import type { WorkflowDelivery } from '../../main/workflow-deliveries.js'
import { isRuleInvestigation } from '../../main/workflow-types.js'
import { WorkflowSessionLink, type WorkflowSessions } from './WorkflowSessionLink.js'

/** Keep-going nudges and scheduled prompts are never sent again from here: Discard, then turn keep going on or use Send now. */
export function desktopSendDelivery(delivery: Pick<WorkflowDelivery, 'scope'>): boolean {
  return delivery.scope.startsWith('keep-going:') || delivery.scope.startsWith('schedule:')
}

export function DeliveryQueue({ deliveries, error, tabs, tasks }: WorkflowSessions & { deliveries: readonly WorkflowDelivery[]; error: string | null }): JSX.Element | null {
  const [failure, setFailure] = useState<string | null>(null)
  const pending = deliveries.filter(d => !['answered','cancelled'].includes(d.state))
  if (!pending.length && !error) return null
  const act = (id: string, action: 'retry' | 'discard'): void => {
    setFailure(null)
    void window.copilotDesktop.deliveryAction(id, action).catch(() => setFailure('The handoff changed or could not be updated.'))
  }
  return <details className="needs-you" open><summary>Handoffs · {pending.length}</summary>
    {(error || failure) && <p role="status">{error || failure}</p>}
    <ul>{pending.map(d => <li key={d.id}><strong>{d.source}</strong><span>{d.state}</span>
      <WorkflowSessionLink sessionId={d.sessionId} tabs={tabs} tasks={tasks} onError={setFailure} />
      {d.state === 'uncertain' && (isRuleInvestigation(d.source) ? <>
        <p>This investigation may have already run. Inspect the linked session and continue there manually if needed. Discard this handoff to release its slot.</p>
        <button type="button" onClick={() => act(d.id, 'discard')}>Discard handoff</button>
      </> : desktopSendDelivery(d) ? <>
        <p>This {d.scope.startsWith('schedule:') ? 'scheduled prompt' : 'keep-going nudge'} may have already run. Inspect the linked session, then discard it here.
          {d.scope.startsWith('schedule:') ? ' Discarding resolves this occurrence and may end its schedule.' : ' Turn keep going on again to continue.'}</p>
        <button type="button" onClick={() => act(d.id, 'discard')}>Discard handoff</button>
      </> : <>
        <p>This input may have already run. Inspect the linked session before choosing to send it again.</p>
        <button type="button" onClick={() => act(d.id, 'retry')}>Send again</button>
        <button type="button" onClick={() => act(d.id, 'discard')}>Discard handoff</button>
      </>)}
      {d.state==='queued'&&<button type="button" onClick={()=>act(d.id,'discard')}>Discard queued handoff</button>}
    </li>)}</ul>
  </details>
}
