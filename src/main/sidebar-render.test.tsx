import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { DEFAULT_SESSION_LAUNCH_CONFIG } from './session-launch.js'
import type { DesktopSessionTab, WorkspaceProfile } from './types.js'
import { Sidebar } from '../renderer/components/Sidebar.js'
import { SIDE_CHAT_PERMISSION_WARNING } from './side-chat.js'

function renderAccess(profiles: WorkspaceProfile[], tab: DesktopSessionTab, collapsed = false, tabs = [tab]): string {
  return renderToStaticMarkup(
    <Sidebar
      profiles={profiles}
      tabs={tabs}
      installedCliVersion="1.0.82"
      activeProfileId={profiles[0]?.id ?? null}
      activeTabId={tab.id}
      canOpenTab
      collapsed={collapsed}
      onToggleCollapsed={() => undefined}
      onSelectWorkspace={() => undefined}
      onActivateProfile={() => undefined}
      onRemoveProfile={() => undefined}
      onActivateTab={() => undefined} onPopOutTab={() => undefined}
      onRenameTab={() => undefined}
      onCloseTab={() => undefined}
      onRestartTab={() => undefined}
      onUnloadTab={() => undefined}
      onOpenHistory={() => undefined}
      onCreateTab={() => undefined}
      onCreateTabWithAttachments={() => undefined} onFanOut={() => undefined}
      onResumePicker={() => undefined}
      onConnectRemote={() => undefined}
      onOpenSettings={() => undefined}
    />,
  )
}

test('collapsed sidebar exposes the Projects flyout trigger, named session navigation, and background actions', () => {
  const profiles: WorkspaceProfile[] = ['one', 'two'].map((id) => ({
    id, name: id, path: `D:\\${id}`, permissionPreset: 'default', defaultResumeMode: 'new',
    launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG }, tabs: [],
  }))
  const active: DesktopSessionTab = {
    id: 'active', title: 'Active', workspaceProfileId: 'one', lastSessionId: null,
    status: 'running', processId: 42, cliVersion: '1.0.82', sessionPermissionPreset: 'default',
    sessionPermissionMode: null, permissionWarning: null, remote: false, lastActivityAt: 1,
  }
  const background = { ...active, id: 'background', title: 'Background', workspaceProfileId: 'two', status: 'starting' as const }
  const remote = { ...background, id: 'remote', title: 'Remote', remote: true }
  const markup = renderAccess(profiles, active, true, [active, background, remote])
  assert.match(markup, /aria-label="Projects" title="Projects — one" aria-expanded="false" aria-haspopup="dialog"/)
  assert.equal((markup.match(/aria-label="Projects"/g) ?? []).length, 1)
  assert.doesNotMatch(markup, /aria-label="Workspaces"/)
  assert.doesNotMatch(markup, /aria-label="two"/)
  assert.doesNotMatch(markup, /sidebar-projects-popover/)
  assert.doesNotMatch(markup, /aria-label="New session in two"/)
  assert.match(markup, /sidebar-compact-sessions/)
  assert.match(markup, /aria-label="1: Active[^\"]*" aria-current="true"/)
  assert.match(markup, /sidebar-session-title">1</)
  assert.match(markup, /aria-label="Actions for Background"/)
  assert.match(markup, /aria-label="Actions for Background"[^>]*aria-expanded="false"/)
  assert.doesNotMatch(markup, /aria-label="Close Background"/)
  assert.doesNotMatch(markup, /aria-label="Restart Remote"/)
  assert.doesNotMatch(markup, /workspace-sessions-flat/)
})

test('automation offers local and WSL projects and selects a local one first, even with a WSL workspace first and active', () => {
  const defaults = { permissionPreset: 'default', defaultResumeMode: 'new', launch: DEFAULT_SESSION_LAUNCH_CONFIG } as const
  const local: WorkspaceProfile = { ...defaults, tabs: [], id: 'one', name: 'Local', path: 'D:/one' }
  const guest: WorkspaceProfile = { ...defaults, tabs: [], id: 'two', name: 'Linux', path: null,
    wsl: { name: 'Test', guid: '11111111-2222-3333-4444-555555555555', root: '/home/sam' } }
  const tab: DesktopSessionTab = { id: 'tab', title: 'Chat', workspaceProfileId: guest.id, wslDistro: 'Test',
    status: 'running', processId: 42, cliVersion: '1.0.82', sessionPermissionPreset: 'default', sessionPermissionMode: null,
    permissionWarning: null, remote: false, lastSessionId: null, lastActivityAt: 1 }
  const form = renderAccess([guest, local], tab).match(/<details class="workflow-automations".*?<\/details>/s)?.[0]
  assert.ok(form)
  assert.match(form, /<option value="one" selected="">Local<\/option>/)
  assert.match(form, /<option value="two">Linux \(WSL\)<\/option>/)
})

test('WSL badges compare only known Linux versions on live tabs', () => {
  const guest: WorkspaceProfile = { permissionPreset: 'default', defaultResumeMode: 'new', launch: DEFAULT_SESSION_LAUNCH_CONFIG,
    tabs: [], id: 'guest', name: 'Linux', path: null, wsl: { name: 'Test', guid: '11111111-2222-3333-4444-555555555555', root: '/home/sam' } }
  const tab: DesktopSessionTab = { id: 'tab', title: 'Chat', workspaceProfileId: guest.id, wslDistro: 'Test',
    status: 'running', processId: 42, cliVersion: '1.0.10', sessionPermissionPreset: 'default', sessionPermissionMode: null,
    permissionWarning: null, remote: false, lastSessionId: null, lastActivityAt: 1 }
  const render = (version: string | null, changes: Partial<DesktopSessionTab> = {}) =>
    renderAccess([guest], { ...tab, wslCliCheck: { version, checking: false }, ...changes })
  assert.match(render('1.0.11'), /Old CLI.*restart this session to use 1\.0\.11/)
  assert.match(render('1.0.9'), /CLI changed/)
  for (const cli of ['claude', 'codex', 'antigravity'] as const) {
    assert.match(render('1.0.11', { cli, status: 'approval-needed' }), /CLI changed/)
  }
  for (const html of [renderAccess([guest], tab), render(null), render('1.0.10'), render('1.0.11', { status: 'stopping' }),
    render('1.0.11', { status: 'dormant' }), render('1.0.11', { cliVersion: null })]) {
    assert.doesNotMatch(html, /Old CLI|CLI changed|restart this session to use 1\.0\.82/)
  }
})

test('sidebar distinguishes an open process, active work, idle, and approval', () => {
  const profile: WorkspaceProfile = { id: 'one', name: 'one', path: 'D:/one', permissionPreset: 'default', defaultResumeMode: 'new', launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG }, tabs: [] }
  const tab: DesktopSessionTab = { id: 'one', title: 'Chat', workspaceProfileId: 'one', status: 'running', processId: 42, cliVersion: '1.0.82', sessionPermissionPreset: 'default', sessionPermissionMode: null, permissionWarning: null, remote: false, lastSessionId: null, lastActivityAt: 1 }
  for (const [activity, label] of [[null, 'Unknown'], ['working', 'Working'], ['idle', 'Idle']] as const) {
    assert.match(renderAccess([profile], { ...tab, activity }), new RegExp(`Chat — ${label}`))
    assert.match(renderAccess([profile], { ...tab, activity }, true), new RegExp(`Chat — ${label}`))
  }
  assert.match(renderAccess([profile], { ...tab, activity: 'idle', status: 'approval-needed' }), /Chat — Needs approval/)
})

test('compact navigation honors saved ordering and workspace grouping', () => {
  const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  let group = 'list'
  let order = 'last-updated'
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => key === 'sidebar-group-mode' ? group : key === 'sidebar-order-mode' ? order : null,
  } })
  try {
    const profiles: WorkspaceProfile[] = ['one', 'two'].map((id) => ({
      id, name: id, path: `D:\\${id}`, permissionPreset: 'default', defaultResumeMode: 'new',
      launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG }, tabs: [],
    }))
    const older: DesktopSessionTab = {
      id: 'older', title: 'Older', workspaceProfileId: 'one', lastSessionId: null,
      status: 'running', processId: 42, cliVersion: '1.0.82', sessionPermissionPreset: 'default',
      sessionPermissionMode: null, permissionWarning: null, remote: false, lastActivityAt: 1,
    }
    const newest = { ...older, id: 'newest', title: 'Newest', workspaceProfileId: 'two', lastActivityAt: 3 }
    const middle = { ...older, id: 'middle', title: 'Middle', lastActivityAt: 2 }
    const tabs = [older, newest, middle]
    const flat = renderAccess(profiles, older, true, tabs)
    assert.match(flat, /aria-label="1: Newest/)
    assert.match(flat, /aria-label="2: Middle/)
    const expanded = renderAccess(profiles, older, false, tabs)
    assert.match(expanded, /aria-label="Workspaces"/)
    assert.match(expanded, /aria-label="two" title="two — D:\\two"/)
    assert.match(flat, /aria-label="Projects" title="Projects — one" aria-expanded="false"/)
    assert.doesNotMatch(flat, /aria-label="Workspaces"|aria-label="two"|sidebar-projects-popover/)
    group = 'workspace'
    const grouped = renderAccess(profiles, older, true, tabs)
    assert.match(grouped, /aria-label="1: Middle/)
    assert.match(grouped, /aria-label="2: Older/)
    assert.match(grouped, /aria-label="3: Newest/)
    order = 'manual'
    const manualGrouped = renderAccess(profiles, older, true, tabs)
    assert.match(manualGrouped, /aria-label="1: Older/)
    assert.match(manualGrouped, /aria-label="2: Middle/)
    group = 'list'
    const manualList = renderAccess(profiles, older, true, tabs)
    assert.match(manualList, /aria-label="1: Older/)
    assert.match(manualList, /aria-label="2: Newest/)
    assert.match(manualList, /aria-label="3: Middle/)
  } finally {
    if (storageDescriptor) Object.defineProperty(globalThis, 'localStorage', storageDescriptor)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

test('Sidebar groups live sessions under their workspace and exposes primary actions', () => {
  const markup = renderToStaticMarkup(
    <Sidebar
      profiles={[{
        id: 'workspace-1',
        name: 'copilot-cli-desktop',
        path: 'D:\\work\\copilot-cli-desktop',
        permissionPreset: 'default',
        defaultResumeMode: 'new',
        launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG },
        tabs: [],
      }]}
      tabs={[{
        id: 'tab-1',
        title: 'Review pull request',
        workspaceProfileId: 'workspace-1',
        lastSessionId: null,
        status: 'running',
        processId: 42,
        cliVersion: '1.0.82',
        sessionPermissionPreset: 'default',
        sessionPermissionMode: null,
        permissionWarning: null,
        remote: false,
        lastActivityAt: 123,
      }]}
      activeProfileId="workspace-1"
      installedCliVersion="1.0.82"
      activeTabId="tab-1"
      canOpenTab
      collapsed={false}
      onToggleCollapsed={() => undefined}
      onSelectWorkspace={() => undefined}
      onActivateProfile={() => undefined}
      onRemoveProfile={() => undefined}
      onActivateTab={() => undefined} onPopOutTab={() => undefined}
      onRenameTab={() => undefined}
      onCloseTab={() => undefined}
      onRestartTab={() => undefined}
      onUnloadTab={() => undefined}
      onOpenHistory={() => undefined}
      onCreateTab={() => undefined}
      onCreateTabWithAttachments={() => undefined} onFanOut={() => undefined}
      onResumePicker={() => undefined}
      onConnectRemote={() => undefined}
      onOpenSettings={() => undefined}
    />,
  )

  assert.match(markup, /aria-label="New session in copilot-cli-desktop"/)
  assert.match(markup, /title="New session in copilot-cli-desktop \(Ctrl\+T\)"/)
  assert.doesNotMatch(markup, /new-session-button/)
  assert.match(markup, /Workspaces/)
  assert.match(markup, /copilot-cli-desktop/)
  assert.match(markup, /Review pull request/)
  assert.match(markup, /Unknown/)
  assert.match(markup, /Settings/)
})

test('Sidebar shows current session access and marks changed access as applying to new sessions', () => {
  const markup = renderToStaticMarkup(
    <Sidebar
      profiles={[{
        id: 'workspace-1',
        name: 'workspace',
        path: 'D:\\work\\workspace',
        permissionPreset: 'full-access',
        defaultResumeMode: 'new',
        launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG },
        tabs: [],
      }]}
      tabs={[{
        id: 'tab-1',
        title: 'Existing session',
        workspaceProfileId: 'workspace-1',
        lastSessionId: null,
        status: 'running',
        processId: 42,
        cliVersion: '1.0.80',
        sessionPermissionPreset: 'default',
        sessionPermissionMode: null,
        permissionWarning: null,
        remote: false,
        lastActivityAt: 123,
      }]}
      activeProfileId="workspace-1"
      installedCliVersion="1.0.82"
      activeTabId="tab-1"
      canOpenTab
      collapsed={false}
      onToggleCollapsed={() => undefined}
      onSelectWorkspace={() => undefined}
      onActivateProfile={() => undefined}
      onRemoveProfile={() => undefined}
      onActivateTab={() => undefined} onPopOutTab={() => undefined}
      onRenameTab={() => undefined}
      onCloseTab={() => undefined}
      onRestartTab={() => undefined}
      onUnloadTab={() => undefined}
      onOpenHistory={() => undefined}
      onCreateTab={() => undefined}
      onCreateTabWithAttachments={() => undefined} onFanOut={() => undefined}
      onResumePicker={() => undefined}
      onConnectRemote={() => undefined}
      onOpenSettings={() => undefined}
    />,
  )

  assert.match(markup, /Copilot default \(uses CLI setting\)/)
  assert.match(markup, /Profile default for new sessions: Full computer access \(--allow-all\)/)
  assert.match(markup, /Old CLI/)
  assert.match(markup, /restart this session to use 1\.0\.82/)
})

test('Sidebar uses the active tab workspace and surfaces legacy restriction warnings', () => {
  const profiles: WorkspaceProfile[] = [
    { id: 'workspace-1', name: 'one', path: 'D:\\one', permissionPreset: 'default', defaultResumeMode: 'new', launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG }, tabs: [] },
    { id: 'workspace-2', name: 'two', path: 'D:\\two', permissionPreset: 'read-only', defaultResumeMode: 'new', launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG }, tabs: [] },
  ]
  const markup = renderAccess(profiles, {
    id: 'tab-2', title: 'Two', workspaceProfileId: 'workspace-2', lastSessionId: null,
    status: 'running', processId: 42, sessionPermissionPreset: 'read-only',
    sessionPermissionMode: null,
    cliVersion: '1.0.82',
    permissionWarning: 'Only shell and write tools are denied.', remote: false, lastActivityAt: 123,
  })

  assert.match(markup, /Restricted \(explicit read\/search allowlist\)/)
  assert.match(markup, /Legacy restricted mode/)
  assert.doesNotMatch(markup, /Copilot default \(uses CLI setting\)/)
})

test('WSL remote connections stay distinct in the sidebar, including after a manual rename', () => {
  const profile: WorkspaceProfile = { id: 'one', name: 'Project', path: null, permissionPreset: 'full-access',
    defaultResumeMode: 'new', tabs: [], launch: DEFAULT_SESSION_LAUNCH_CONFIG,
    wsl: { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/sam' } }
  const tab: DesktopSessionTab = { id: 'tab', title: 'Edited', workspaceProfileId: profile.id, wslDistro: 'Ubuntu',
    status: 'running', processId: 42, cliVersion: '1.0.82', sessionPermissionPreset: null, sessionPermissionMode: null,
    permissionWarning: null, remote: true, lastSessionId: null, lastActivityAt: 1 }
  const markup = renderAccess([profile], tab)
  assert.match(markup, /Remote · Ubuntu/)
  assert.match(markup, /Remote session access unknown/)
  assert.doesNotMatch(markup, /Restart Edited|Unload Edited|>Full computer access/)
  assert.match(renderAccess([profile], tab, true), /Remote · Ubuntu/)
})

test('Sidebar shows persisted access for stopped sessions and unknown access for untouched remote sessions', () => {
  const profiles: WorkspaceProfile[] = [{
    id: 'workspace-1', name: 'one', path: 'D:\\one', permissionPreset: 'full-access',
    defaultResumeMode: 'new', launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG }, tabs: [],
  }]
  const remoteMarkup = renderAccess(profiles, {
    id: 'remote', title: 'Remote', workspaceProfileId: 'workspace-1', lastSessionId: null,
    status: 'running', processId: 42, sessionPermissionPreset: null, permissionWarning: null,
    sessionPermissionMode: null,
    cliVersion: '1.0.82',
    remote: true, lastActivityAt: 123,
  })
  const stoppedMarkup = renderAccess(profiles, {
    id: 'stopped', title: 'Stopped', workspaceProfileId: 'workspace-1', lastSessionId: null,
    status: 'completed', processId: null, sessionPermissionPreset: 'full-access', permissionWarning: null,
    sessionPermissionMode: null,
    cliVersion: '1.0.82',
    remote: false, lastActivityAt: 123,
  })

  assert.match(remoteMarkup, /Remote session access unknown/)
  assert.doesNotMatch(remoteMarkup, />Full computer access \(--allow-all\)</)
  assert.match(stoppedMarkup, />Full computer access \(--allow-all\)</)
  assert.doesNotMatch(stoppedMarkup, /applies to newly created sessions/)
})

test('Sidebar keeps side chat access restricted even when its workspace allows full access', () => {
  const profiles: WorkspaceProfile[] = [{
    id: 'workspace-1', name: 'one', path: 'D:\\one', permissionPreset: 'full-access',
    defaultResumeMode: 'new', launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG }, tabs: [],
  }]
  for (const status of ['running', 'crashed'] as const) {
    const markup = renderAccess(profiles, {
      id: 'side', title: 'Side', workspaceProfileId: 'workspace-1', lastSessionId: null,
      status, processId: status === 'running' ? 42 : null, sessionPermissionPreset: 'read-only',
      sessionPermissionMode: null,
      permissionWarning: SIDE_CHAT_PERMISSION_WARNING, remote: false, cliVersion: '1.0.82', lastActivityAt: 123, sideChat: true,
    })
    assert.match(markup, /Restricted \(explicit read\/search allowlist\)/)
    assert.doesNotMatch(markup, /Full computer access/)
    assert.doesNotMatch(markup, /Legacy restricted mode/)
  }

  const changedModeMarkup = renderAccess(profiles, {
    id: 'side-mode', title: 'Side mode', workspaceProfileId: 'workspace-1', lastSessionId: null,
    status: 'running', processId: 42, sessionPermissionPreset: 'read-only', sessionPermissionMode: 'allow-all',
    permissionWarning: SIDE_CHAT_PERMISSION_WARNING, remote: false, cliVersion: '1.0.82', lastActivityAt: 124, sideChat: true,
  })
  assert.match(changedModeMarkup, /Restricted tools · Allow all/)
  assert.match(changedModeMarkup, /sidebar-access-read-only/)
  assert.doesNotMatch(changedModeMarkup, />Full computer access/)
})

test('running sessions show which tools run now with an elapsed clock; compact rows and other states do not', () => {
  const profile: WorkspaceProfile = {
    id: 'one', name: 'one', path: 'D:\\one', permissionPreset: 'default', defaultResumeMode: 'new',
    launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG }, tabs: [],
  }
  const base: DesktopSessionTab = {
    id: 'tools', title: 'Tools', workspaceProfileId: 'one', lastSessionId: null,
    status: 'running', activity: 'working', processId: 42, cliVersion: '1.0.82', sessionPermissionPreset: 'default',
    sessionPermissionMode: null, permissionWarning: null, remote: false, lastActivityAt: 1,
    activityDetail: { kind: 'tools', since: Date.now() - 125_000, tools: [{ title: 'Running command', detail: null }, { title: 'Viewing', detail: 'x.ts' }, { title: 'Searching', detail: null }] },
  }
  const thinking = { ...base, id: 'thinking', title: 'Thinking', activityDetail: { kind: 'thinking' as const, since: Date.now() - 3_000 } }
  const approval = { ...base, id: 'approval', title: 'Approval', status: 'approval-needed' as const }
  const idle = { ...base, id: 'idle', title: 'Idle', activity: 'idle' as const, activityDetail: null }
  const markup = renderAccess([profile], base, false, [base, thinking, approval, idle])
  assert.match(markup, /session-activity-detail">Running command, Viewing x\.ts \+1 · 2m \d{1,2}s</)
  assert.match(markup, /aria-label="Tools — Working · Running command, Viewing x\.ts \+1 · 2m \d{1,2}s"/)
  assert.match(markup, /sidebar-session-status">Working</)
  assert.match(markup, /session-activity-detail">Thinking · \d+s</)
  assert.match(markup, /aria-label="Approval — Needs approval"/, 'a pending approval hides the tool detail')
  assert.match(markup, /aria-label="Idle — Idle"/)
  assert.equal((markup.match(/class="sidebar-session-activity"/g) ?? []).length, 2)
  const compact = renderAccess([profile], base, true, [base, thinking])
  assert.doesNotMatch(compact, /sidebar-session-activity/)
  assert.match(compact, /aria-label="1: Tools — Working · Running command, Viewing x\.ts \+1 · 2m \d{1,2}s — one"/, 'the compact tooltip still carries the detail')
})

test('a session that runs in a worktree shows its branch as a chip, in the tooltip too, but not in compact rows', () => {
  const profile: WorkspaceProfile = {
    id: 'one', name: 'one', path: 'D:\\one', permissionPreset: 'default', defaultResumeMode: 'new',
    launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG }, tabs: [],
  }
  const tab: DesktopSessionTab = {
    id: 'wt', title: 'Fix login', workspaceProfileId: 'one', lastSessionId: null,
    status: 'running', activity: 'idle', processId: 42, cliVersion: '1.0.82', sessionPermissionPreset: 'default',
    sessionPermissionMode: null, permissionWarning: null, remote: false, lastActivityAt: 1,
    worktree: { path: 'D:\\one.worktrees\\desktop-fix-login-abc123', name: 'desktop-fix-login-abc123', branch: 'desktop-fix-login-abc123' },
  }
  const detached = { ...tab, id: 'detached', title: 'Detached', worktree: { ...tab.worktree!, branch: null } }
  const plain = { ...tab, id: 'plain', title: 'Plain', worktree: null }
  const markup = renderAccess([profile], tab, false, [tab, detached, plain])
  assert.match(markup, /sidebar-session-activity"><span class="session-worktree-chip" title="Worktree D:\\one\.worktrees\\desktop-fix-login-abc123">⎇ desktop-fix-login-abc123<\/span><\/span>/, 'the chip is the second line of an idle worktree row')
  assert.match(markup, /aria-label="Fix login \(worktree desktop-fix-login-abc123\) — Idle"/)
  assert.match(markup, /aria-label="Detached \(worktree desktop-fix-login-abc123\) — Idle"/, 'a detached worktree is named by its folder')
  assert.match(markup, /aria-label="Plain — Idle"/)
  assert.equal((markup.match(/session-worktree-chip/g) ?? []).length, 2)
  const compact = renderAccess([profile], tab, true, [tab])
  assert.doesNotMatch(compact, /session-worktree-chip/)
  assert.match(compact, /aria-label="1: Fix login \(worktree desktop-fix-login-abc123\) — Idle — one"/)
})

test('the sidebar header keeps Fan out in its More menu, and rows started together share a label chip', () => {
  const profile: WorkspaceProfile = {
    id: 'one', name: 'one', path: 'D:\\one', permissionPreset: 'default', defaultResumeMode: 'new',
    launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG }, tabs: [],
  }
  const tab: DesktopSessionTab = {
    id: 'a', title: 'one 1/2', workspaceProfileId: 'one', lastSessionId: null,
    status: 'running', activity: 'idle', processId: 42, cliVersion: '1.0.82', sessionPermissionPreset: 'default',
    sessionPermissionMode: null, permissionWarning: null, remote: false, lastActivityAt: 1, fanOutLabel: 'fan-out · fix <login>',
    worktree: { path: 'D:\\one.worktrees\\desktop-one-1-2-abc123', name: 'desktop-one-1-2-abc123', branch: 'desktop-one-1-2-abc123' },
  }
  const other = { ...tab, id: 'b', title: 'one 2/2' }
  const plain = { ...tab, id: 'c', title: 'Plain', fanOutLabel: null, worktree: null }
  const markup = renderAccess([profile], tab, false, [tab, other, plain])
  assert.match(markup, /aria-label="More workspace actions" aria-haspopup="menu" aria-expanded="false"/)
  assert.doesNotMatch(markup, /aria-label="Fan out into several sessions"/)
  assert.equal((markup.match(/session-fanout-chip/g) ?? []).length, 2)
  assert.match(markup, /session-fanout-chip" title="Started together: fan-out · fix &lt;login&gt;">fan-out · fix &lt;login&gt;<\/span><span class="session-worktree-chip"/)
  assert.match(markup, /aria-label="one 1\/2 \(worktree desktop-one-1-2-abc123\) \[fan-out · fix &lt;login&gt;\] — Idle"/)
  assert.match(markup, /aria-label="Plain — Idle"/)
})

function renderOtherCliTab(tab: Partial<DesktopSessionTab>, installed: string | null): string {
  const profile: WorkspaceProfile = { id: 'workspace-1', name: 'one', path: 'D:\\one', permissionPreset: 'default', defaultResumeMode: 'new', launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG }, tabs: [] }
  const full: DesktopSessionTab = {
    id: 'tab-1', title: 'Claude Code', workspaceProfileId: 'workspace-1', lastSessionId: null, status: 'running', processId: 42,
    cli: 'claude', cliVersion: '2.1.0', sessionPermissionPreset: null, sessionPermissionMode: null, permissionWarning: null,
    remote: false, lastActivityAt: 123, ...tab,
  }
  return renderToStaticMarkup(
    <Sidebar
      profiles={[profile]} tabs={[full]} installedCliVersion="1.0.82" installedOtherCliVersions={{ claude: installed }}
      activeProfileId="workspace-1" activeTabId="tab-1" canOpenTab collapsed={false}
      onToggleCollapsed={() => undefined} onSelectWorkspace={() => undefined} onActivateProfile={() => undefined}
      onRemoveProfile={() => undefined} onActivateTab={() => undefined} onPopOutTab={() => undefined}
      onRenameTab={() => undefined} onCloseTab={() => undefined} onRestartTab={() => undefined} onUnloadTab={() => undefined}
      onOpenHistory={() => undefined} onCreateTab={() => undefined} onCreateTabWithAttachments={() => undefined}
      onFanOut={() => undefined} onResumePicker={() => undefined} onConnectRemote={() => undefined} onOpenSettings={() => undefined}
    />,
  )
}

test('a running Claude Code tab shows the version it started with and the one a restart would launch', () => {
  const markup = renderOtherCliTab({}, '2.1.5')
  assert.match(markup, /CLI changed/)
  assert.match(markup, /Claude Code 2\.1\.0 runs here; restart this session to use 2\.1\.5/)
  assert.match(markup, /cli-version-outdated/)
})

test('a downgraded CLI is marked as changed, not as old', () => {
  const markup = renderOtherCliTab({}, '2.0.9')
  assert.match(markup, /CLI changed/)
  assert.match(markup, /restart this session to use 2\.0\.9/)
  assert.doesNotMatch(markup, /Old CLI/)
})

test('no mark without a process, a known version on both sides, or a difference', () => {
  for (const [tab, installed] of [
    [{ status: 'dormant' }, '2.1.5'],
    [{ status: 'completed' }, '2.1.5'],
    [{ status: 'crashed' }, '2.1.5'],
    [{}, null],
    [{ cliVersion: 'unknown' }, '2.1.5'],
    [{ cliVersion: null }, '2.1.5'],
    [{}, '2.1.0'],
  ] as const) {
    const markup = renderOtherCliTab(tab, installed)
    assert.doesNotMatch(markup, /CLI changed/, JSON.stringify({ tab, installed }))
    assert.doesNotMatch(markup, /cli-version-outdated/)
  }
})
