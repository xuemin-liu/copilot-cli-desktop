import { useState } from 'react'
import type { JSX } from 'react'
import type { WorkflowDelivery } from '../../main/workflow-deliveries.js'

/** Keep-going nudges and scheduled prompts are never sent again from here: Discard, then turn keep going on or use Send now. */
export function desktopSendDelivery(delivery: Pick<WorkflowDelivery, 'scope'>): boolean {
  return delivery.scope.startsWith('keep-going:') || delivery.scope.startsWith('schedule:')
}

export async function actOnHandoff(id: string, action: 'retry' | 'discard'): Promise<string | null> {
  try {
    const result = await window.copilotDesktop.deliveryAction(id, action)
    return result === 'checking-history'
      ? 'This conversation has a large history. Keep the tab open and choose Discard handoff again to continue checking it.'
      : null
  } catch { return 'The handoff changed or could not be updated.' }
}

export function DeliveryQueue({ deliveries, error }: { deliveries: readonly WorkflowDelivery[]; error: string | null }): JSX.Element | null {
  const [failure, setFailure] = useState<string | null>(null)
  const pending = deliveries.filter(d => !['answered','cancelled'].includes(d.state))
  if (!pending.length && !error) return null
  const act = (id: string, action: 'retry' | 'discard'): void => {
    setFailure(null)
    void actOnHandoff(id, action).then(setFailure)
  }
  return <details className="needs-you" open><summary>Handoffs · {pending.length}</summary>
    {(error || failure) && <p role="status">{error || failure}</p>}
    <ul>{pending.map(d => <li key={d.id}><strong>{d.source}</strong><span>{d.state}</span>
      <button type="button" onClick={() => { void window.copilotDesktop.openSessionHistory(d.sessionId).catch(() => setFailure('The linked session could not be opened.')) }}>Open session</button>
      {d.state === 'uncertain' && (desktopSendDelivery(d) ? <>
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
