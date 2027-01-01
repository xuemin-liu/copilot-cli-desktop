import type { DesktopSessionTab } from '../../main/types.js'
import { shownScreenActivity } from '../../main/program-status.js'
import type { DesktopSessionRow } from '../../main/desktop-session-catalog.js'

const labels = {
  dormant: 'Not running', starting: 'Starting', running: 'Unknown', working: 'Working', idle: 'Idle',
  'approval-needed': 'Needs approval', stopping: 'Stopping', completed: 'Completed', crashed: 'Crashed', closed: 'Closed',
}

const statusLabels = Object.values(labels).join('\n')

type StatusSource = Pick<DesktopSessionTab, 'activity' | 'screenActivity' | 'reportedActivity' | 'displayReady' | 'activityDetail'> & { status: DesktopSessionRow['status'] }

export function sessionStatus(tab: StatusSource) {
  const kind = tab.status === 'running' ? tab.activity ?? (tab.displayReady ? 'idle' : shownScreenActivity(tab) ?? 'running') : tab.status
  return { kind, label: labels[kind], detail: kind === 'working' ? tab.activityDetail : null }
}

export function SessionStatus({ tab, reserveWidth = false }: { tab: StatusSource; reserveWidth?: boolean }) {
  const { kind, label } = sessionStatus(tab)
  return <span className="session-status">
    <span className={`sidebar-status-dot tab-status-${kind}`} aria-hidden="true" />
    {reserveWidth ? <span data-status-labels={statusLabels}>{label}</span> : label}
  </span>
}

export function CatalogStatus({ row, tabs }: { row: DesktopSessionRow; tabs: ReadonlyMap<string, DesktopSessionTab> }) {
  const live = row.tabId ? tabs.get(row.tabId) : undefined
  return <SessionStatus tab={live ?? row} />
}
