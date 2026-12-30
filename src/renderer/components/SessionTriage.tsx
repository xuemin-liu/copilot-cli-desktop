import type { JSX } from 'react'
import type { DesktopSessionRow, SessionTriageAction } from '../../main/desktop-session-catalog.js'
import type { DesktopState } from '../../main/types.js'
import { workflowAttention } from '../../main/workflow-attention.js'

/** Read the live snapshot independently of pagination, list refreshes and the user's triage. */
export function SessionAlerts({ desktop, activate }: {
  desktop: DesktopState
  activate(tabId: string): void
}): JSX.Element | null {
  const tabs = desktop.tabs.filter(tab => !tab.remote && !tab.sideChat && !tab.reviewer && !tab.tempReviewer)
  const attention = workflowAttention(tabs, desktop.meetings ?? [], desktop.workflowTasks, desktop.workflowFollowups,
    desktop.workflowDeliveries, desktop.workflowPrPosts, Date.now(), { keepGoing: desktop.keepGoing ?? [], schedules: desktop.schedules ?? [] })
  const byTab = new Map(attention.map(item => [item.tabId, item.reasons]))
  // Synthetic closed-task and schedule IDs retain their own routing and controls in Needs you.
  const alerts = tabs.flatMap(tab => {
    const reasons: string[] = [...(byTab.get(tab.id) ?? [])]
    if (tab.folderMissing) reasons.push('Folder unavailable')
    if (tab.otherCliBlocked) reasons.push('CLI settings blocked')
    if (tab.invalidWslWorktree) reasons.push('Invalid WSL worktree')
    if (tab.wslLaunchProblem) reasons.push('WSL launch failed')
    if (!reasons.length) return []
    const workspace = desktop.profiles.find(profile => profile.id === tab.workspaceProfileId)?.name
    return <button type="button" key={tab.id} onClick={() => activate(tab.id)}>
      <strong>{tab.title}</strong> · {workspace && `${workspace} · `}{tab.wslDistro && `${tab.wslDistro} · `}{reasons.join(' · ')}
    </button>
  })
  return alerts.length ? <section className="session-alerts" aria-label="Sessions needing attention" aria-live="polite">
    <strong>Needs attention · All workspaces</strong>
    {alerts}
  </section> : null
}

export function SessionTriageControls({ row, disabled, change }: {
  row: DesktopSessionRow
  disabled: boolean
  change(action: SessionTriageAction): void
}): JSX.Element {
  const session = `${row.title} in ${row.workspaceName}${row.wsl ? ' · ' + row.wsl.distro : ''}`
  const triage = row.triage
  const wake = triage?.state === 'snoozed' ? new Date(triage.wakeAt) : null
  const restore = wake ? 'Wake now' : 'Mark active'
  return <div className="session-triage">
    <span className={`session-triage-${triage?.state ?? 'active'}`}>
      {wake ? <>Snoozed until <time dateTime={wake.toISOString()}>{wake.toLocaleString(undefined, {
        year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'shortOffset',
      })}</time></> : triage ? 'Done' : 'Active'}
    </span>
    {triage && <button type="button" disabled={disabled} aria-label={`${restore} · ${session}`}
      onClick={() => change('active')}>{restore}</button>}
    <select value="" aria-label={`Snooze ${session}`} disabled={disabled}
      onChange={event => change(event.target.value as SessionTriageAction)}>
      <option disabled value="">Snooze…</option>
      <option value="15m">15 minutes</option>
      <option value="1h">1 hour</option>
      <option value="tomorrow">Tomorrow at 9 AM</option>
    </select>
    {triage?.state !== 'done' && <button type="button" disabled={disabled} aria-label={`Mark as done · ${session}`}
      onClick={() => change('done')}>Mark as done</button>}
  </div>
}
