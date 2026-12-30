import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { SessionAlerts, SessionTriageControls } from '../renderer/components/SessionTriage.js'
import { createWorkspaceProfile } from './desktop-config.js'
import type { DesktopSessionRow } from './desktop-session-catalog.js'
import type { DesktopSessionTab, DesktopState } from './types.js'
import { workflowAttention } from './workflow-attention.js'

const tab: DesktopSessionTab = {
  id: 'tab', title: 'Plan', workspaceProfileId: 'work', lastSessionId: 'one', status: 'running', processId: 1,
  cliVersion: null, sessionPermissionPreset: null, sessionPermissionMode: null, permissionWarning: null, remote: false, lastActivityAt: 1,
}

test('Sessions alerts follow live approval hints and launch failures without duplicating closed task actions', () => {
  const state: DesktopState = {
    tabs: [tab], profiles: [{ ...createWorkspaceProfile('work'), id: 'work', name: 'Project' }],
    desktopVersion: 'test', resolution: null, activeProfileId: 'work', activeTabId: tab.id, maxSessionTabs: 10, recentLogs: [], error: null,
    workflowTasks: [{ id: 'closed', sessionId: 'two', projectId: 'work', title: 'Earlier', outcome: 'failed', updatedAt: 1,
      request: '', assignmentId: 'closed', scopeRevision: 1, summary: '', validation: [] }],
  }
  const render = (...tabs: DesktopSessionTab[]) => renderToStaticMarkup(
    <SessionAlerts desktop={{ ...state, tabs }} activate={() => assert.fail('must not auto-activate')} />)
  assert.equal(render(tab), '')
  const pending = { ...tab, screenActivity: 'approval-needed' as const }
  const markup = render(pending)
  assert.match(markup, /Project · Needs approval/)
  assert.doesNotMatch(markup, /Earlier|Send now|Discard/)
  assert.deepEqual(workflowAttention([pending], [], state.workflowTasks).map(item => item.tabId), ['tab', 'task:closed'])
  assert.equal(render({ ...pending, remote: true }, { ...pending, sideChat: true }, { ...pending, reviewer: true }), '')
  const wsl = render({ ...tab, status: 'crashed', wslDistro: 'Ubuntu', wslLaunchProblem: 'private failure text', invalidWslWorktree: true })
  assert.match(wsl, /Ubuntu · Session stopped unexpectedly/)
  assert.match(wsl, /WSL launch failed/)
  assert.match(wsl, /Invalid WSL worktree/)
  assert.doesNotMatch(wsl, /private failure text|Resume/)
  assert.match(render({ ...tab, otherCliBlocked: [{ key: 'model', label: 'Model', value: 'old', reason: 'removed' }],
    folderMissing: { kind: 'workspace', path: '/gone', reason: 'missing', sessions: 1 } }), /Folder unavailable · CLI settings blocked/)
})

test('unavailable WSL rows retain accessible triage controls and a precise local wake time', () => {
  const row: DesktopSessionRow = { id: 'row', title: 'Plan', workspaceId: 'work', workspaceName: 'Project', cli: 'codex',
    status: 'closed', closedAt: 1, lastActivityAt: 1, wsl: { distro: 'Ubuntu', cwd: '/repo' }, summary: '', openBlocked: 'Unavailable' }
  const render = (current: DesktopSessionRow) => renderToStaticMarkup(
    <SessionTriageControls row={current} disabled={false} change={() => assert.fail('must not auto-edit')} />)
  const wakeAt = Date.parse('2026-11-01T07:30:00Z')
  const sleeping = render({ ...row, triage: { state: 'snoozed', wakeAt } })
  assert.match(sleeping, /2026-11-01T07:30:00.000Z/)
  assert.match(sleeping, /<button type="button" aria-label="Wake now · Plan in Project · Ubuntu"/)
  assert.match(sleeping, /Tomorrow at 9 AM/)
  assert.match(render({ ...row, triage: { state: 'done' } }), /Mark active/)
  assert.match(render(row), /Mark as done/)
})
