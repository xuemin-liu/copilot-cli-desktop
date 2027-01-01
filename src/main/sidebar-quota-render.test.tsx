import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { Sidebar } from '../renderer/components/Sidebar.js'
import { SessionQuotaDetails } from '../renderer/components/SessionQuotaDetails.js'
import { UsageSettings } from '../renderer/components/UsageSettings.js'
import { applyTabQuotaDiagnostic, emptyCliQuotaSnapshot, emptyCliQuotasState, type CliQuotasState } from './cli-quota-types.js'
import { DEFAULT_SESSION_LAUNCH_CONFIG } from './session-launch.js'
import type { DesktopSessionTab, WorkspaceProfile } from './types.js'

const PROFILE: WorkspaceProfile = {
  id: '0123456789abcdef',
  name: 'demo-repo',
  path: '/tmp/demo-repo',
  permissionPreset: 'default',
  defaultResumeMode: 'new',
  launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG },
  tabs: [],
}

function makeTab(id: string, title: string, extra: Partial<DesktopSessionTab> = {}): DesktopSessionTab {
  return {
    id,
    title,
    workspaceProfileId: PROFILE.id,
    lastSessionId: '11111111-1111-4111-8111-111111111111',
    status: 'running',
    processId: 100,
    cliVersion: '1.0.117',
    sessionPermissionPreset: 'default',
    sessionPermissionMode: null,
    permissionWarning: null,
    remote: false,
    lastActivityAt: 1000,
    ...extra,
  }
}

const NOOP = () => {}

test('Sidebar applies amber/red title classes when 5h or weekly limits are close and gates remote, reviewer, provisional, and crashed tabs', () => {
  const future = new Date(Date.now() + 2 * 3600_000).toISOString()
  const quotas: CliQuotasState = emptyCliQuotasState(true)
  quotas.snapshots.claude = {
    cli: 'claude',
    installed: true,
    planLabel: 'Claude Max',
    source: 'statusline',
    provisional: false,
    updatedAt: new Date().toISOString(),
    staleReason: null,
    error: null,
    windows: [{ id: 'five_hour', label: '5h', usedPercent: 84, remainingPercent: 16, windowMinutes: 300, resetsAt: future }],
  }
  quotas.snapshots.codex = {
    cli: 'codex',
    installed: true,
    planLabel: 'Pro Lite',
    source: 'rpc',
    provisional: false,
    updatedAt: new Date().toISOString(),
    staleReason: null,
    error: null,
    windows: [{ id: 'codex:primary', label: 'Weekly', usedPercent: 96, remainingPercent: 4, windowMinutes: 10080, resetsAt: future }],
  }
  quotas.snapshots.antigravity = {
    cli: 'antigravity',
    installed: true,
    planLabel: null,
    source: 'cached',
    provisional: true,
    updatedAt: new Date().toISOString(),
    staleReason: null,
    error: null,
    windows: [{ id: 'gemini-weekly', label: 'Gemini weekly', usedPercent: 97, remainingPercent: 3, windowMinutes: 10080, resetsAt: future }],
  }
  quotas.snapshots.copilot = {
    cli: 'copilot',
    installed: true,
    planLabel: 'GitHub Copilot',
    source: 'rpc',
    provisional: false,
    updatedAt: new Date().toISOString(),
    staleReason: null,
    error: null,
    windows: [{ id: 'chat', label: 'Chat', usedPercent: 96, remainingPercent: 4, resetsAt: future }],
  }

  const tabs = [
    makeTab('tab-claude', 'Claude Warn', { cli: 'claude' }),
    makeTab('tab-codex', 'Codex Critical', { cli: 'codex' }),
    makeTab('tab-codex-crashed', 'Codex Crashed', { cli: 'codex', status: 'crashed' }),
    makeTab('tab-agy', 'Agy Provisional', { cli: 'antigravity' }),
    makeTab('tab-remote', 'Copilot Remote', { remote: true }),
    makeTab('tab-wsl', 'Claude Linux', { cli: 'claude', wslDistro: 'Test' }),
    makeTab('tab-linux', 'Linux quota', { wslDistro: 'Ubuntu' }),
    makeTab('tab-reviewer', 'Copilot Reviewer', { reviewer: true }),
  ]

  const html = renderToStaticMarkup(
    <Sidebar
      profiles={[PROFILE]}
      tabs={tabs}
      installedCliVersion="1.0.117"
      activeProfileId={PROFILE.id}
      activeTabId="tab-claude"
      cliQuotas={{ ...quotas, wsl: [{ name: 'Ubuntu', guid: 'ubuntu', tabIds: ['tab-linux'], refreshing: false,
        snapshot: { ...quotas.snapshots.copilot, windows: [{ id: 'chat', label: 'Chat', usedPercent: 81, remainingPercent: 19, resetsAt: null }] } }] }}
      canOpenTab
      collapsed={false}
      onToggleCollapsed={NOOP}
      onSelectWorkspace={NOOP}
      onActivateProfile={NOOP}
      onRemoveProfile={NOOP}
      onActivateTab={NOOP}
      onPopOutTab={NOOP}
      onRenameTab={NOOP}
      onCloseTab={NOOP}
      onRestartTab={NOOP}
      onUnloadTab={NOOP}
      onCreateTab={NOOP}
      onCreateTabWithAttachments={NOOP}
      onFanOut={NOOP}
      onResumePicker={NOOP}
      onOpenHistory={NOOP}
      onConnectRemote={NOOP}
      onOpenSettings={NOOP}
    />,
  )

  assert.match(html, /sidebar-session-title sidebar-session-quota-warn">Claude Warn/)
  assert.match(html, /5h limit 84% used/)
  assert.match(html, /sidebar-session-title sidebar-session-quota-critical">Codex Critical/)
  assert.match(html, /Weekly limit 96% used/)
  // Crashed, provisional, remote, and reviewer tabs must NOT receive quota warning/critical title classes.
  assert.match(html, /sidebar-session-title">Codex Crashed/)
  assert.match(html, /sidebar-session-title">Agy Provisional/)
  assert.match(html, /sidebar-session-title">Copilot Remote/)
  assert.match(html, /sidebar-session-title">Claude Linux/)
  assert.match(html, /sidebar-session-title sidebar-session-quota-warn">Linux quota/)
  assert.match(html, /Chat limit 81% used/)
  assert.match(html, /sidebar-session-title">Copilot Reviewer/)
})

test('Sidebar shows no quota highlight on a render after resetsAt', () => {
  const realDateNow = Date.now
  let fakeNow = Date.parse('2026-11-29T10:00:00.000Z')
  Date.now = () => fakeNow
  try {
    const resetsAt = new Date(fakeNow + 60_000).toISOString()
    const quotas: CliQuotasState = emptyCliQuotasState(true)
    quotas.snapshots.claude = {
      cli: 'claude',
      installed: true,
      planLabel: 'Claude Max',
      source: 'statusline',
      provisional: false,
      updatedAt: new Date(fakeNow).toISOString(),
      staleReason: null,
      error: null,
      windows: [{ id: 'five_hour', label: '5h', usedPercent: 96, remainingPercent: 4, windowMinutes: 300, resetsAt }],
    }
    const tabs = [makeTab('tab-claude', 'Claude Idle', { cli: 'claude', activity: 'idle', activityDetail: null })]
    const renderSidebar = (q: CliQuotasState): string => renderToStaticMarkup(
      <Sidebar
        profiles={[PROFILE]}
        tabs={tabs}
        installedCliVersion="1.0.117"
        activeProfileId={PROFILE.id}
        activeTabId="tab-claude"
        cliQuotas={q}
        canOpenTab
        collapsed={false}
        onToggleCollapsed={NOOP}
        onSelectWorkspace={NOOP}
        onActivateProfile={NOOP}
        onRemoveProfile={NOOP}
        onActivateTab={NOOP}
        onPopOutTab={NOOP}
        onRenameTab={NOOP}
        onCloseTab={NOOP}
        onRestartTab={NOOP}
        onUnloadTab={NOOP}
        onCreateTab={NOOP}
        onCreateTabWithAttachments={NOOP}
        onFanOut={NOOP}
        onResumePicker={NOOP}
        onOpenHistory={NOOP}
        onConnectRemote={NOOP}
        onOpenSettings={NOOP}
      />,
    )

    const beforeHtml = renderSidebar(quotas)
    assert.match(beforeHtml, /sidebar-session-title sidebar-session-quota-critical">Claude Idle/)

    // A static render runs no effects, so this does not cover the timer that renders again at the reset.
    fakeNow += 120_000
    const decayedQuotas: CliQuotasState = {
      ...quotas,
      snapshots: {
        ...quotas.snapshots,
        claude: { ...quotas.snapshots.claude, staleReason: 'window-reset' },
      },
    }
    const afterHtml = renderSidebar(decayedQuotas)
    assert.match(afterHtml, /sidebar-session-title">Claude Idle/)
    assert.doesNotMatch(afterHtml, /sidebar-session-quota-critical/)
  } finally {
    Date.now = realDateNow
  }
})

test('SessionQuotaDetails distinguishes an unchecked CLI from a missing CLI', () => {
  const unchecked = emptyCliQuotasState().snapshots.antigravity
  const withoutTabDiagnostic = applyTabQuotaDiagnostic({ ...unchecked, staleReason: 'restart-required' }, undefined)
  const uncheckedHtml = renderToStaticMarkup(<SessionQuotaDetails snapshot={withoutTabDiagnostic} />)
  assert.match(uncheckedHtml, /No live limits captured yet/)
  assert.doesNotMatch(uncheckedHtml, /not installed|Awaiting first turn/)

  const missing = { ...unchecked, installed: false, staleReason: 'not-installed' as const }
  const missingHtml = renderToStaticMarkup(<SessionQuotaDetails snapshot={missing} />)
  assert.match(missingHtml, /Antigravity CLI is not installed/)
})

test('SessionQuotaDetails renders aria-disabled refresh button, provisional badge, counts, and empty hints', () => {
  const future = new Date(Date.now() + 3600_000).toISOString()
  const html = renderToStaticMarkup(
    <SessionQuotaDetails
      snapshot={{
        cli: 'copilot',
        installed: true,
        planLabel: 'GitHub Copilot',
        source: 'cached',
        provisional: true,
        updatedAt: new Date().toISOString(),
        staleReason: null,
        error: null,
        windows: [{ id: 'chat', label: 'Chat', usedPercent: 16, remainingPercent: 84, usedCount: 32, limitCount: 200, resetsAt: future }],
      }}
      refreshing
      onRefresh={NOOP}
    />,
  )
  assert.match(html, /aria-disabled="true"/)
  assert.doesNotMatch(html, /disabled=""/)
  assert.match(html, /cached/)
  assert.match(html, /16% \(32\/200\)/)

  const emptyHtml = renderToStaticMarkup(
    <SessionQuotaDetails
      snapshot={{
        cli: 'claude',
        installed: true,
        planLabel: null,
        source: 'none',
        provisional: false,
        updatedAt: null,
        staleReason: 'no-telemetry',
        error: null,
        windows: [],
      }}
    />,
  )
  assert.match(emptyHtml, /No live limits reported by Claude Code yet/)

  // Retained windows + restart-required diagnostic must display both the window and the restart guidance.
  const retainedWithRestartHtml = renderToStaticMarkup(
    <SessionQuotaDetails
      snapshot={applyTabQuotaDiagnostic({
        cli: 'antigravity',
        installed: true,
        planLabel: null,
        source: 'statusline',
        provisional: false,
        updatedAt: new Date().toISOString(),
        staleReason: null,
        error: null,
        windows: [{ id: 'gemini_pro', label: 'Gemini Pro', usedPercent: 96, remainingPercent: 4, resetsAt: future }],
      }, { staleReason: 'restart-required', message: null })}
    />,
  )
  assert.match(retainedWithRestartHtml, /Restart this Antigravity CLI tab to report live limits/)
  assert.match(retainedWithRestartHtml, /96%/)

  // Per-tab diagnostics keep a blocked workspace tab's policy reason separate from a bridged tab's menu.
  const sharedBase = {
    cli: 'antigravity' as const,
    installed: true,
    planLabel: null,
    source: 'none' as const,
    provisional: false,
    updatedAt: null,
    staleReason: 'awaiting-session' as const,
    error: null,
    windows: [],
  }
  const blockedMenuHtml = renderToStaticMarkup(
    <SessionQuotaDetails
      snapshot={applyTabQuotaDiagnostic(sharedBase, {
        staleReason: 'unsupported',
        message: 'Antigravity CLI settings or hooks policy blocks automatic quota telemetry.',
      })}
    />,
  )
  const bridgedMenuHtml = renderToStaticMarkup(
    <SessionQuotaDetails snapshot={applyTabQuotaDiagnostic(sharedBase, undefined)} />,
  )
  assert.match(blockedMenuHtml, /policy blocks automatic quota telemetry/)
  assert.match(bridgedMenuHtml, /Awaiting first turn in Antigravity CLI/)
  assert.doesNotMatch(bridgedMenuHtml, /Restart this Antigravity CLI tab/)

  // Completed/unloaded tab alongside a live sibling with restart-required or unsupported retains shared windows
  // without displaying the live sibling's restart prompt or workspace policy error.
  const cliWideRestartWithWindows = {
    cli: 'antigravity' as const,
    installed: true,
    planLabel: null,
    source: 'statusline' as const,
    provisional: false,
    updatedAt: new Date().toISOString(),
    staleReason: 'restart-required' as const,
    error: null,
    windows: [{ id: 'gemini_pro', label: 'Gemini Pro', usedPercent: 64, remainingPercent: 36, resetsAt: future }],
  }
  const completedTabHtml = renderToStaticMarkup(
    <SessionQuotaDetails snapshot={applyTabQuotaDiagnostic(cliWideRestartWithWindows, undefined)} />,
  )
  assert.match(completedTabHtml, /64%/)
  assert.doesNotMatch(completedTabHtml, /Restart this Antigravity CLI tab/)

  const cliWidePolicyEmpty = {
    cli: 'antigravity' as const,
    installed: true,
    planLabel: null,
    source: 'none' as const,
    provisional: false,
    updatedAt: null,
    staleReason: 'unsupported' as const,
    error: 'Antigravity CLI settings or hooks policy blocks automatic quota telemetry.',
    windows: [],
  }
  const inactiveAlongsideBlockedHtml = renderToStaticMarkup(
    <SessionQuotaDetails snapshot={applyTabQuotaDiagnostic(cliWidePolicyEmpty, undefined)} />,
  )
  assert.doesNotMatch(inactiveAlongsideBlockedHtml, /policy blocks automatic quota telemetry/)
  assert.match(inactiveAlongsideBlockedHtml, /Awaiting first turn in Antigravity CLI/)
})

test('the refresh button of a WSL reading does not promise status line updates', () => {
  for (const cli of ['claude', 'antigravity'] as const) {
    const label = cli === 'claude' ? 'Claude Code' : 'Antigravity CLI'
    const snapshot = { ...emptyCliQuotaSnapshot(cli, true), source: 'check' as const, staleReason: 'signed-out' as const, updatedAt: new Date().toISOString() }
    const host = renderToStaticMarkup(<SessionQuotaDetails snapshot={snapshot} onRefresh={NOOP} />)
    assert.match(host, new RegExp(`title="Check latest ${label} telemetry \\(updates on native CLI turns\\)"`))
    // A Linux session has no status line. Its button runs the CLI's usage command in the distribution.
    const linux = renderToStaticMarkup(<SessionQuotaDetails snapshot={snapshot} linux onRefresh={NOOP} />)
    assert.match(linux, new RegExp(`title="Refresh ${label} limits"`))
    assert.doesNotMatch(linux, /native CLI turns/)
    assert.match(linux, new RegExp(`Sign in to ${label} to see its limits\\.`))
    assert.match(renderToStaticMarkup(<SessionQuotaDetails snapshot={{ ...snapshot, staleReason: 'unsupported' }} linux onRefresh={NOOP} />),
      new RegExp(`Live limits are unavailable for ${label}`))
  }
})

test('UsageSettings renders Live CLI quotas section, toggle, and all 4 CLIs', () => {
  const html = renderToStaticMarkup(<UsageSettings showCliUsage onToggleCliUsage={NOOP} />)
  assert.match(html, /Live CLI quotas/)
  assert.match(html, /Show automatic CLI usage alerts and details in sidebar/)
  assert.match(html, /Copilot CLI/)
  assert.match(html, /Claude Code/)
  assert.match(html, /Codex CLI/)
  assert.match(html, /Antigravity CLI/)
})

test('SessionQuotaDetails highlights Antigravity activeBucketId only on live snapshots', () => {
  const future = new Date(Date.now() + 3600_000).toISOString()
  const base = {
    cli: 'antigravity' as const,
    installed: true,
    planLabel: 'Pro',
    source: 'statusline' as const,
    provisional: false,
    updatedAt: new Date().toISOString(),
    staleReason: null,
    error: null,
    windows: [
      { id: 'gemini-5h', label: 'Gemini 5h', usedPercent: 18, remainingPercent: 82, resetsAt: future },
      { id: 'gemini-weekly', label: 'Gemini weekly', usedPercent: 84, remainingPercent: 16, resetsAt: future },
    ],
  }
  const liveHtml = renderToStaticMarkup(<SessionQuotaDetails snapshot={base} activeBucketId="gemini-weekly" />)
  assert.match(liveHtml, /session-quota-plan">Pro</)
  assert.match(liveHtml, /Gemini weekly<span class="session-quota-active"[^>]*>active<\/span>/)
  assert.doesNotMatch(liveHtml, /Gemini 5h<span class="session-quota-active"/)
  assert.doesNotMatch(renderToStaticMarkup(<SessionQuotaDetails snapshot={base} />), /session-quota-active/)
  const cachedHtml = renderToStaticMarkup(<SessionQuotaDetails snapshot={{ ...base, provisional: true }} activeBucketId="gemini-weekly" />)
  assert.doesNotMatch(cachedHtml, /session-quota-active/)
})
