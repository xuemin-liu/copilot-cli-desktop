import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { CatalogStatus, sessionStatus, SessionStatus } from '../renderer/components/SessionStatus.js'
import type { DesktopSessionRow } from './desktop-session-catalog.js'
import type { DesktopSessionTab } from './types.js'

test('lifecycle overrides even stale working detail and startup readiness', () => {
  for (const [status, label] of [['approval-needed', 'Needs approval'], ['starting', 'Starting'], ['stopping', 'Stopping'],
    ['dormant', 'Not running'], ['completed', 'Completed'], ['crashed', 'Crashed'], ['closed', 'Closed']] as const) {
    const tab = { status, activity: 'working', displayReady: true, activityDetail: { kind: 'thinking', since: 1 } } as const
    assert.equal(sessionStatus(tab).detail, null)
    assert.ok(renderToStaticMarkup(<SessionStatus tab={tab} />).includes(label))
  }
  assert.equal(sessionStatus({ status: 'running', displayReady: true }).label, 'Idle')
  assert.equal(sessionStatus({ status: 'running', displayReady: true, activity: 'working' }).label, 'Working')
})

test('catalog overlays current activity by live tab id without refetching the row', () => {
  const row: DesktopSessionRow = { id: 'catalog', tabId: 'live', title: 'Chat', workspaceId: 'one', workspaceName: 'One',
    cli: 'copilot', status: 'running', closedAt: null, lastActivityAt: null, openBlocked: null, summary: '' }
  const tabs = new Map<string, DesktopSessionTab>()
  const render = () => renderToStaticMarkup(<CatalogStatus row={row} tabs={tabs} />)
  assert.match(render(), /Unknown/)
  for (const activity of ['working', 'idle'] as const) {
    tabs.set('live', { id: 'live', title: row.title, workspaceProfileId: 'one', lastSessionId: null, status: 'running',
      activity, processId: 42, cliVersion: null, sessionPermissionPreset: 'default', sessionPermissionMode: null,
      permissionWarning: null, remote: false, lastActivityAt: 1 })
    assert.match(render(), new RegExp('tab-status-' + activity))
  }
})

test('screen hints stay below lifecycle, native activity and local prompt readiness', () => {
  assert.equal(sessionStatus({ status: 'running', screenActivity: 'working' }).label, 'Working')
  assert.equal(sessionStatus({ status: 'running', screenActivity: 'approval-needed' }).label, 'Needs approval')
  assert.equal(sessionStatus({ status: 'approval-needed', screenActivity: 'idle' }).label, 'Needs approval')
  assert.equal(sessionStatus({ status: 'running', activity: 'working', screenActivity: 'idle' }).label, 'Working')
  assert.equal(sessionStatus({ status: 'running', displayReady: true, screenActivity: 'working' }).label, 'Idle')
})
