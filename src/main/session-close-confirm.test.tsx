import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { renderToStaticMarkup } from 'react-dom/server'
import { CloseSessionDialog } from '../renderer/components/CloseSessionDialog.js'
import { Sidebar } from '../renderer/components/Sidebar.js'
import {
  CLOSE_SHORTCUT_HINT,
  buildSessionClosePromptContext,
  describeSessionClosePrompt,
  hasLiveMainSession,
  mayAutoRemoveSessionWorktree,
  sessionCloseButtonLabel,
  sessionCloseButtonTitle,
  shouldSkipCloseConfirm,
} from '../renderer/session-close-confirm.js'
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
    cliVersion: '1.0.114',
    sessionPermissionPreset: 'default',
    sessionPermissionMode: null,
    permissionWarning: null,
    remote: false,
    lastActivityAt: 1000,
    ...extra,
  }
}

test('shouldSkipCloseConfirm only bypasses for Shift+pointer clicks, not keyboard clicks', () => {
  assert.equal(shouldSkipCloseConfirm({ shiftKey: true, detail: 1 }), true)
  assert.equal(shouldSkipCloseConfirm({ shiftKey: true, detail: 2 }), true)
  assert.equal(shouldSkipCloseConfirm({ shiftKey: true, detail: 0 }), false)
  assert.equal(shouldSkipCloseConfirm({ shiftKey: false, detail: 1 }), false)
  assert.equal(shouldSkipCloseConfirm({ shiftKey: false, detail: 0 }), false)
})

test('sessionCloseButtonTitle advertises Shift+click skip for every tab kind', () => {
  const mainRunning = makeTab('t1', 'Main', { status: 'running' })
  const mainStopping = makeTab('t1-stopping', 'Stopping main', { status: 'stopping' })
  const mainDormant = makeTab('t1-dormant', 'Dormant main', { status: 'dormant' })
  const pairedLiveSide = makeTab('t2', 'Side', { sideChat: true, sideParentTabId: 't1' })
  const pairedStoppingSide = makeTab('t2-stopping', 'Side stopping parent', { sideChat: true, sideParentTabId: 't1-stopping' })
  const pairedDormantSide = makeTab('t2-dormant', 'Side dormant parent', { sideChat: true, sideParentTabId: 't1-dormant' })
  const detachedSide = makeTab('t2-detached', 'Detached side', { sideChat: true })

  assert.equal(sessionCloseButtonTitle(mainRunning), 'Close session (Shift+click to skip confirmation)')
  assert.equal(
    sessionCloseButtonTitle(pairedLiveSide, [mainRunning, pairedLiveSide]),
    'Close side chat — keep the main session running (Shift+click to skip confirmation)',
  )
  assert.equal(
    sessionCloseButtonTitle(pairedStoppingSide, [mainStopping, pairedStoppingSide]),
    'Close side chat (Shift+click to skip confirmation)',
  )
  assert.equal(
    sessionCloseButtonTitle(pairedDormantSide, [mainDormant, pairedDormantSide]),
    'Close side chat (Shift+click to skip confirmation)',
  )
  assert.equal(
    sessionCloseButtonTitle(detachedSide, [detachedSide]),
    'Close side chat (Shift+click to skip confirmation)',
  )
  assert.equal(
    sessionCloseButtonTitle(makeTab('t3', 'Reviewer', {
      tempReviewer: {
        groupId: 'g-1',
        hostTabId: 't1',
        seatId: 'copilot',
        cli: 'copilot',
        repository: 'demo-repo',
        prLabel: 'PR #1',
        prNumber: 1,
        prUrl: 'https://example.test/pr/1',
      },
    })),
    'Close temporary reviewer (Shift+click to skip confirmation)',
  )
  assert.equal(
    sessionCloseButtonTitle(makeTab('t4', 'PR Reviewer', { reviewer: true })),
    'Close PR reviewer (Shift+click to skip confirmation)',
  )
})

test('hasLiveMainSession, mayAutoRemoveSessionWorktree, and buildSessionClosePromptContext match runtime close eligibility', () => {
  const liveParent = makeTab('p-live', 'Parent', { status: 'running' })
  const stoppingParent = makeTab('p-stopping', 'Parent', { status: 'stopping' })
  const dormantParent = makeTab('p-dormant', 'Parent', { status: 'dormant' })
  const pairedLive = makeTab('s-1', 'Side', { sideChat: true, sideParentTabId: 'p-live' })
  const pairedStopping = makeTab('s-stopping', 'Side', { sideChat: true, sideParentTabId: 'p-stopping' })
  const pairedDormant = makeTab('s-2', 'Side', { sideChat: true, sideParentTabId: 'p-dormant' })
  const detached = makeTab('s-3', 'Side', { sideChat: true })

  assert.equal(hasLiveMainSession(pairedLive, [liveParent, pairedLive]), true)
  assert.equal(hasLiveMainSession(pairedStopping, [stoppingParent, pairedStopping]), false)
  assert.equal(hasLiveMainSession(pairedDormant, [dormantParent, pairedDormant]), false)
  assert.equal(hasLiveMainSession(detached, [liveParent, detached]), false)
  assert.equal(hasLiveMainSession(liveParent, [liveParent]), false)

  const openMeetingNoReviewers = buildSessionClosePromptContext(liveParent, {
    tabs: [liveParent],
    meetings: [{ id: 'M1', stage: 'reviewing', hostTabId: 'p-live' }],
    tempReviewerGroups: [],
  })
  assert.equal(openMeetingNoReviewers.hostsOpenMeeting, true)
  assert.equal(openMeetingNoReviewers.hasOpenMeetingReviewers, false)

  const openMeetingWithReviewers = buildSessionClosePromptContext(liveParent, {
    tabs: [liveParent],
    meetings: [{ id: 'M2', stage: 'paused', hostTabId: 'p-live' }],
    tempReviewerGroups: [{ hostTabId: 'p-live', stage: 'active', meetingId: 'M2' }],
  })
  assert.equal(openMeetingWithReviewers.hostsOpenMeeting, true)
  assert.equal(openMeetingWithReviewers.hasOpenMeetingReviewers, true)
  assert.equal(openMeetingWithReviewers.hasActiveTempReviewers, false)

  const closedAndForeignMeetings = buildSessionClosePromptContext(liveParent, {
    tabs: [liveParent],
    meetings: [
      { id: 'M3', stage: 'closed', hostTabId: 'p-live' },
      { id: 'M4', stage: 'reviewing', hostTabId: 'guest:abc' },
    ],
    tempReviewerGroups: [],
  })
  assert.equal(closedAndForeignMeetings.hostsOpenMeeting, false)
  assert.equal(closedAndForeignMeetings.hasOpenMeetingReviewers, false)

  const worktree = { path: '/tmp/wt/desktop-feat-1', name: 'desktop-feat-1', branch: 'desktop-feat-1' }
  assert.equal(mayAutoRemoveSessionWorktree(makeTab('w-1', 'WT', { worktree, launchWorktree: true })), true)
  assert.equal(mayAutoRemoveSessionWorktree(makeTab('w-2', 'Existing WT', { worktree, launchWorktree: true, launchWorktreePath: worktree.path })), false)
  assert.equal(mayAutoRemoveSessionWorktree(makeTab('w-3', 'No launch flag', { worktree, launchWorktree: false })), false)
  assert.equal(mayAutoRemoveSessionWorktree(makeTab('w-4', 'Side WT', { worktree, launchWorktree: true, sideChat: true })), false)
  const delivery = makeTab('w-delivery', 'Fix issue', { status: 'dormant', launchWorktree:false, launchWorktreePath:worktree.path, ownsLaunchWorktree:true })
  assert.equal(mayAutoRemoveSessionWorktree(delivery), true)
  assert.equal(mayAutoRemoveSessionWorktree({ ...delivery, sideChat: true }), false)
  const dormant = makeTab('w-cli', 'Owned', { cli: 'claude', status: 'dormant', launchWorktreePath: worktree.path, ownsLaunchWorktree: true })
  assert.match(describeSessionClosePrompt(dormant).message, /Desktop-created worktree/i)
  assert.equal(mayAutoRemoveSessionWorktree({ ...dormant, sideChat: true }), false)
  assert.equal(mayAutoRemoveSessionWorktree(makeTab('w-5', 'Remote WT', { worktree, launchWorktree: true, remote: true })), false)
  const wsl = makeTab('w-6', 'WSL', { wslDistro: 'Ubuntu', wslWorktree: worktree })
  assert.equal(mayAutoRemoveSessionWorktree(wsl), false)
  const creator = { ...wsl, wslWorktreeOwner: '11111111-2222-3333-4444-555555555555' }
  assert.equal(mayAutoRemoveSessionWorktree(creator), true)
  const attempt = { ...creator, fanOutGroupId: 'group' }
  assert.equal(mayAutoRemoveSessionWorktree(attempt), true)
  assert.match(describeSessionClosePrompt(attempt).message, /keeps checkouts with changes, ignored files or unique commits/)
  assert.equal(mayAutoRemoveSessionWorktree({ ...creator, invalidWslWorktree: true }), false)
  assert.match(describeSessionClosePrompt(creator).message, /keeps checkouts with changes, ignored files or unique commits/)
  assert.doesNotMatch(describeSessionClosePrompt(wsl).message, /remove/)
})

test('describeSessionClosePrompt produces accurate copy for session kinds and consequences', () => {
  const running = describeSessionClosePrompt(makeTab('t1', 'API fix', { status: 'running' }))
  assert.equal(running.title, 'Close session?')
  assert.equal(running.confirmLabel, 'Close session')
  assert.equal(running.hint, CLOSE_SHORTCUT_HINT)
  assert.equal(sessionCloseButtonLabel(makeTab('t1', 'API fix')), 'Close session')
  assert.equal(sessionCloseButtonLabel(makeTab('t5', 'Side', { sideChat: true })), 'Close side chat')
  assert.equal(describeSessionClosePrompt(makeTab('t5', 'Side', { sideChat: true, status: 'running' })).hint, CLOSE_SHORTCUT_HINT)
  assert.match(running.message, /API fix/)
  assert.match(running.message, /running process will stop/i)
  assert.doesNotMatch(running.message, /worktree/i)

  const desktopWorktree = describeSessionClosePrompt(makeTab('t1-wt', 'WT fix', {
    status: 'running',
    launchWorktree: true,
    worktree: { path: '/tmp/wt/desktop-wt-fix', name: 'desktop-wt-fix', branch: 'desktop-wt-fix' },
  }))
  assert.match(desktopWorktree.message, /Desktop-created worktree/i)
  assert.match(desktopWorktree.message, /ignored files/i)
  assert.match(desktopWorktree.message, /removed automatically/i)

  const existingWorktree = describeSessionClosePrompt(makeTab('t1-existing-wt', 'Existing WT', {
    status: 'running',
    launchWorktree: true,
    launchWorktreePath: '/tmp/wt/existing',
    worktree: { path: '/tmp/wt/existing', name: 'existing', branch: 'feat/existing' },
  }))
  assert.doesNotMatch(existingWorktree.message, /worktree/i)

  const dormant = describeSessionClosePrompt(makeTab('t2', 'Idle tab', { status: 'dormant' }))
  assert.match(dormant.message, /Idle tab/)
  assert.doesNotMatch(dormant.message, /running process will stop/i)

  const remote = describeSessionClosePrompt(makeTab('t3', 'Remote box', { remote: true, status: 'running' }))
  assert.match(remote.message, /disconnects from the remote session/i)

  const hostWithReviewersAndSide = describeSessionClosePrompt(
    makeTab('t4', 'Host tab', { status: 'running' }),
    { hasActiveTempReviewers: true, hasSideChat: true },
  )
  assert.match(hostWithReviewersAndSide.message, /temporary reviewers hosted by this session will also stop/i)
  assert.match(hostWithReviewersAndSide.message, /clean review worktrees \(including ignored files such as \.env\) may be removed automatically/i)
  assert.match(hostWithReviewersAndSide.message, /side chat will stay open/i)

  const meetingHostOnly = describeSessionClosePrompt(
    makeTab('t4-meeting', 'Meeting host', { status: 'running' }),
    { hostsOpenMeeting: true, hasOpenMeetingReviewers: false },
  )
  assert.match(meetingHostOnly.message, /open review meeting hosted by this session will end\./i)
  assert.doesNotMatch(meetingHostOnly.message, /hidden reviewers/i)

  const meetingHostWithReviewers = describeSessionClosePrompt(
    makeTab('t4-meeting-rev', 'Meeting host', { status: 'running' }),
    { hostsOpenMeeting: true, hasOpenMeetingReviewers: true },
  )
  assert.match(meetingHostWithReviewers.message, /open review meeting hosted by this session will end, its hidden reviewers will stop, and their clean review worktrees \(including ignored files such as \.env\) may be removed automatically\./i)

  const pairedSide = describeSessionClosePrompt(
    makeTab('t5', 'Side: Host tab', { sideChat: true, sideParentTabId: 't4', status: 'running' }),
    { hasLiveMainSession: true },
  )
  assert.equal(pairedSide.title, 'Close side chat?')
  assert.equal(pairedSide.confirmLabel, 'Close side chat')
  assert.match(pairedSide.message, /running process will stop/i)
  assert.match(pairedSide.message, /main session will keep running/i)

  const detachedSide = describeSessionClosePrompt(
    makeTab('t5-detached', 'Side: Closed host', { sideChat: true, status: 'running' }),
    { hasLiveMainSession: false },
  )
  assert.equal(detachedSide.title, 'Close side chat?')
  assert.equal(detachedSide.confirmLabel, 'Close side chat')
  assert.match(detachedSide.message, /running process will stop/i)
  assert.doesNotMatch(detachedSide.message, /main session will keep running/i)

  const sideMeetingHost = describeSessionClosePrompt(
    makeTab('t5-meeting', 'Side: Meeting host', { sideChat: true, sideParentTabId: 't4', status: 'running' }),
    { hasLiveMainSession: true, hostsOpenMeeting: true, hasOpenMeetingReviewers: false },
  )
  assert.match(sideMeetingHost.message, /main session will keep running/i)
  assert.match(sideMeetingHost.message, /open review meeting hosted by this session will end\./i)

  const sideMeetingHostWithReviewers = describeSessionClosePrompt(
    makeTab('t5-meeting-rev', 'Side: Meeting host', { sideChat: true, status: 'running' }),
    { hasLiveMainSession: false, hostsOpenMeeting: true, hasOpenMeetingReviewers: true },
  )
  assert.match(sideMeetingHostWithReviewers.message, /open review meeting hosted by this session will end, its hidden reviewers will stop, and their clean review worktrees \(including ignored files such as \.env\) may be removed automatically\./i)

  const tempRev = describeSessionClosePrompt(makeTab('t6', 'PR #9 · Codex', {
    tempReviewer: {
      groupId: 'g-1',
      hostTabId: 't4',
      seatId: 'codex',
      cli: 'codex',
      repository: 'demo-repo',
      prLabel: 'PR #9',
      prNumber: 9,
      prUrl: null,
    },
  }))
  assert.equal(tempRev.title, 'Close temporary reviewer?')
  assert.equal(tempRev.confirmLabel, 'Close reviewer')
  assert.match(tempRev.message, /review session will stop/i)
  assert.match(tempRev.message, /reviewer seat/i)
  assert.doesNotMatch(tempRev.message, /review worktree/i)

  const meetingTempRev = describeSessionClosePrompt(makeTab('t6-meeting', 'Meeting M1 · Codex', {
    tempReviewer: {
      groupId: 'g-2',
      hostTabId: 't4',
      seatId: 'codex',
      cli: 'codex',
      repository: 'demo-repo',
      prLabel: 'Meeting M1',
      prNumber: null,
      prUrl: null,
      meetingId: 'M1',
    },
  }))
  assert.match(meetingTempRev.message, /review worktree/i)
  assert.match(meetingTempRev.message, /ignored files/i)

  const prRev = describeSessionClosePrompt(makeTab('t7', 'PR #9', { reviewer: true }))
  assert.equal(prRev.title, 'Close PR reviewer?')
  assert.equal(prRev.confirmLabel, 'Close reviewer')
  assert.match(prRev.message, /review session will stop/i)
  assert.match(prRev.message, /review worktree/i)
  assert.match(prRev.message, /ignored files/i)

  const prRevMeetingHost = describeSessionClosePrompt(
    makeTab('t7-meeting', 'PR #9', { reviewer: true }),
    { hostsOpenMeeting: true, hasOpenMeetingReviewers: true },
  )
  assert.match(prRevMeetingHost.message, /review worktree/i)
  assert.match(prRevMeetingHost.message, /open review meeting hosted by this session will end, its hidden reviewers will stop, and their clean review worktrees \(including ignored files such as \.env\) may be removed automatically\./i)
})

test('CloseSessionDialog renders modal semantics, pending state, and inline errors', () => {
  const tab = makeTab('t1', 'Feature work')
  const openHtml = renderToStaticMarkup(
    <CloseSessionDialog tab={tab} pending={false} error={null} onCancel={() => {}} onConfirm={() => {}} />,
  )
  assert.match(openHtml, /role="dialog"/)
  assert.match(openHtml, /aria-modal="true"/)
  assert.match(openHtml, /Close session\?/)
  assert.match(openHtml, /Feature work/)
  assert.match(openHtml, /Hold Shift while clicking × to skip this confirmation\./)
  assert.match(openHtml, />Cancel</)
  assert.match(openHtml, />Close session</)

  const pendingHtml = renderToStaticMarkup(
    <CloseSessionDialog tab={tab} pending error={null} onCancel={() => {}} onConfirm={() => {}} />,
  )
  assert.match(pendingHtml, />Closing…</)
  assert.match(pendingHtml, /disabled=""/)

  const errorHtml = renderToStaticMarkup(
    <CloseSessionDialog tab={tab} pending={false} error="Could not stop session" onCancel={() => {}} onConfirm={() => {}} />,
  )
  assert.match(errorHtml, /role="alert">Could not stop session</)
})

test('CloseSessionDialog promises model quota only where a model is asked', () => {
  const progress = (extra: Partial<DesktopSessionTab>) => renderToStaticMarkup(
    <CloseSessionDialog tab={makeTab('t1', 'Feature work', extra)} pending={false} error={null} showSummary summary={undefined}
      onCancel={() => {}} onConfirm={() => {}} />)
  assert.match(progress({}), /Generating a summary\. This may use model quota\./)
  assert.match(progress({ cli: 'claude' }), /with this session’s model\. This may use model quota\./)
  assert.match(progress({ cli: 'codex' }), /Generating a local summary\./)
  // In WSL every CLI's summary is read from its Linux history.
  for (const cli of [undefined, 'claude', 'codex', 'antigravity'] as const) {
    const html = progress({ wslDistro: 'Ubuntu', ...(cli ? { cli } : {}) })
    assert.match(html, /Generating a local summary\./)
    assert.doesNotMatch(html, /quota/)
  }
})

test('Sidebar, SessionWorkspace and SessionWindow render close controls and session headers', async () => {
  const tab = makeTab('tab-main', 'Main session')
  const side = makeTab('tab-side', 'Side chat', { sideChat: true, sideParentTabId: 'tab-main' })
  const noop = (): void => {}
  const sidebarHtml = renderToStaticMarkup(
    <Sidebar
      profiles={[PROFILE]}
      tabs={[tab, side]}
      installedCliVersion="1.0.114"
      activeProfileId={PROFILE.id}
      activeTabId={tab.id}
      canOpenTab
      collapsed={false}
      onToggleCollapsed={noop}
      onSelectWorkspace={noop}
      onActivateProfile={noop}
      onRemoveProfile={noop}
      onActivateTab={noop}
      onPopOutTab={noop}
      onRenameTab={noop}
      onCloseTab={noop}
      onRestartTab={noop}
      onUnloadTab={noop}
      onCreateTab={noop}
      onCreateTabWithAttachments={noop}
      onFanOut={noop}
      onResumePicker={noop}
      onOpenHistory={noop}
      onConnectRemote={noop}
      onOpenSettings={noop}
    />,
  )
  assert.match(sidebarHtml, /data-session-actions-toggle-id="tab-main"/)
  assert.match(sidebarHtml, /data-session-actions-toggle-id="tab-side"/)

  const dir = await mkdtemp(join(tmpdir(), 'session-close-confirm-test-'))
  try {
    const outFile = join(dir, 'workspace.mjs')
    const entry = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'src', 'renderer', 'components', 'SessionWorkspace.tsx')
    await build({
      entryPoints: [entry],
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      outfile: outFile,
      plugins: [{
        name: 'stub-terminal',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^react(-dom|\/jsx-runtime)?$/ }, (args) => ({
            path: import.meta.resolve(args.path),
            external: true,
          }))
          pluginBuild.onResolve({ filter: /SessionTerminal\.js$/ }, () => ({ path: 'stub-session-terminal', namespace: 'stub' }))
          pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            loader: 'js',
            contents: `import { jsx } from 'react/jsx-runtime'; export function SessionTerminal({ tab }) { return jsx('div', { 'data-terminal-for': tab.id }); }`,
          }))
        },
      }],
    })
    const { SessionWorkspace } = await import(pathToFileURL(outFile).href) as typeof import('../renderer/components/SessionWorkspace.js')
    const chatControl = <button aria-label="Open session chat">Chat</button>
    const browserActions = (html: string) => {
      const group = html.match(/<span class="session-browser-actions">(.*?)<\/span>/)?.[1] ?? ''
      return Array.from(group.matchAll(/<button[^>]*aria-label="([^"]+)"/g), match => match[1])
    }
    const workspaceHtml = renderToStaticMarkup(
      <SessionWorkspace
        tabs={[tab, side]}
        activeTabId={tab.id}
        activeProfileId={PROFILE.id}
        canOpenTab
        onActivate={noop}
        onFork={noop}
        onClose={noop}
        onRestart={noop}
        onShowLog={noop}
        onCreate={noop}
        onOpenBrowser={noop}
        desktopControlAllowed
        chatControl={chatControl}
      />,
    )
    assert.deepEqual(browserActions(workspaceHtml), ['Open browser', 'Open session chat', 'Fork into side chat', 'Restart Main session', 'Desktop control'])
    const keepGoingButton = /session-keep-going-toggle[^>]*aria-label="Keep going and scheduled prompts for Main session"[^>]*><svg\b[^>]*aria-hidden="true".*?<\/svg><\/button>/
    assert.match(workspaceHtml, keepGoingButton)
    assert.match(workspaceHtml, /data-close-session-id="tab-main"/)
    assert.match(workspaceHtml, /data-close-session-id="tab-side"/)
    assert.match(workspaceHtml, /title="Close session \(Shift\+click to skip confirmation\)"/)
    assert.match(workspaceHtml, /title="Close side chat — keep the main session running \(Shift\+click to skip confirmation\)"/)

    const windowOutFile = join(dir, 'session-window.mjs')
    const windowEntry = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'src', 'renderer', 'components', 'SessionWindow.tsx')
    await build({
      entryPoints: [windowEntry],
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      outfile: windowOutFile,
      plugins: [{
        name: 'stub-terminal',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^react(-dom|\/jsx-runtime)?$/ }, (args) => ({
            path: import.meta.resolve(args.path),
            external: true,
          }))
          pluginBuild.onResolve({ filter: /SessionTerminal\.js$/ }, () => ({ path: 'stub-session-terminal', namespace: 'stub' }))
          pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            loader: 'js',
            contents: `import { jsx } from 'react/jsx-runtime'; export function SessionTerminal({ tab }) { return jsx('div', { 'data-terminal-for': tab.id }); }`,
          }))
        },
      }],
    })
    const { SessionWindow } = await import(pathToFileURL(windowOutFile).href) as typeof import('../renderer/components/SessionWindow.js')
    const remote = makeTab('connected', 'Connected', { remote: true, wslDistro: 'Ubuntu', lastSessionId: null, sessionPermissionPreset: null })
    const local = makeTab('linux', 'Local', { wslDistro: 'Ubuntu', wslCliCheck: { version: '1.0.115', checking: false } })
    for (const render of [
      (current: DesktopSessionTab) => renderToStaticMarkup(<SessionWorkspace tabs={[current]} activeTabId={current.id}
        activeProfileId={PROFILE.id} canOpenTab onActivate={noop} onFork={noop} onClose={noop}
        onRestart={noop} onShowLog={noop} onCreate={noop} />),
      (current: DesktopSessionTab) => renderToStaticMarkup(<SessionWindow tab={current} multipleDocuments
        error={null} onReturn={noop} onRestart={noop} onShowLog={noop} />),
    ]) {
      const connection = render(remote)
      assert.match(connection, /Remote via WSL · Ubuntu/)
      assert.doesNotMatch(connection, /wsl-info-toggle|wsl-attach|aria-label="Restart |bundled-skills-toggle/)
      const session = render(local)
      assert.match(session, /Recheck Linux CLI/)
      assert.match(session, /wsl-attach/)
    }

    const singleDocWindowHtml = renderToStaticMarkup(
      <SessionWindow
        tab={tab}
        tabs={[tab, side]}
        multipleDocuments={false}
        error={null}
        onReturn={noop}
        onClose={noop}
        onRestart={noop}
        onShowLog={noop}
      />,
    )
    assert.match(singleDocWindowHtml, />Return to main window</)
    assert.doesNotMatch(singleDocWindowHtml, /data-close-session-id/)
    assert.doesNotMatch(singleDocWindowHtml, /\bsession-close\b/)

    for (const label of ['Hide tabs', 'Show tabs', false] as const) {
      const html = renderToStaticMarkup(
        <SessionWindow tab={local} multipleDocuments={!!label} toolsControl={label && <button>{label}</button>}
          error={null} onReturn={noop} onRestart={noop} onShowLog={noop} />,
      )
      assert.equal(html.match(/wsl-info-toggle/g)?.length, 1)
      const badge = html.indexOf('wsl-info-toggle')
      const rename = html.indexOf('session-title-button')
      if (label) {
        const toggle = html.indexOf(`</div><button>${label}</button>`)
        assert.ok(badge < toggle && toggle < rename, `WSL info immediately precedes ${label} before Rename`)
      } else {
        assert.ok(rename >= 0 && rename < badge, 'pop-outs without tabs keep WSL info after Rename')
      }
    }

    const multiDocMainHtml = renderToStaticMarkup(
      <SessionWindow
        tab={tab}
        tabs={[tab, side]}
        multipleDocuments
        toolsControl={<button>New tab</button>}
        onToggleGit={noop}
        desktopControl={{ allowed: true, ready: true, view: undefined }}
        chatControl={chatControl}
        error={null}
        onReturn={noop}
        onClose={noop}
        onRestart={noop}
        onShowLog={noop}
      />,
    )
    assert.doesNotMatch(multiDocMainHtml, /Close window|Return to main window/)
    const headerButtons = multiDocMainHtml.match(/<button\b.*?<\/button>/g) ?? []
    assert.equal(headerButtons[0], '<button>New tab</button>')
    assert.match(headerButtons[1] ?? '', /aria-label="Rename from chat history"/)
    assert.match(headerButtons[2] ?? '', /aria-label="Show Git panel"/)
    assert.deepEqual(browserActions(singleDocWindowHtml), ['Show browser', 'Restart Main session'])
    assert.deepEqual(browserActions(multiDocMainHtml), ['Show browser', 'Open session chat', 'Restart Main session', 'Desktop control'])
    for (const html of [singleDocWindowHtml, multiDocMainHtml]) {
      assert.match(html, keepGoingButton)
      assert.match(html, /session-keep-going-toggle[^>]*><svg\b.*?<\/svg><\/button><div class="bundled-skills">/)
      assert.match(html, /aria-label="Show browser"[^>]*><svg\b/)
      assert.doesNotMatch(html, />Show browser</)
    }
    assert.match(multiDocMainHtml, /data-close-session-id="tab-main"/)
    assert.match(multiDocMainHtml, /aria-label="Close session Main session"/)
    assert.match(multiDocMainHtml, /title="Close session \(Shift\+click to skip confirmation\)"/)
    assert.match(multiDocMainHtml, /<button[^>]*class="icon-button session-close"[^>]*data-close-session-id="tab-main"[^>]*>×<\/button>/)

    // Sleep sits right after Restart, only in a document window, and only where the session can be unloaded.
    const sleepWindow = (extra: Partial<DesktopSessionTab> = {}, multipleDocuments = true, source = tab) => renderToStaticMarkup(
      <SessionWindow tab={{ ...source, ...extra }} tabs={[tab, side]} multipleDocuments={multipleDocuments}
        desktopControl={{ allowed: true, ready: true, view: undefined }} chatControl={chatControl}
        error={null} onReturn={noop} onClose={noop} onRestart={noop} onSleep={noop} onShowLog={noop} />,
    )
    const sleepButton = (html: string) => html.match(/<button[^>]*session-sleep[^>]*>☾<\/button>/)?.[0]
    assert.deepEqual(browserActions(sleepWindow()), ['Show browser', 'Open session chat', 'Restart Main session', 'Sleep Main session', 'Desktop control'])
    assert.doesNotMatch(workspaceHtml, /session-sleep/)
    assert.equal(sleepButton(sleepWindow({}, false)), undefined, 'a single document pop-out has no Sleep')
    for (const extra of [
      { status: 'dormant' }, { remote: true },
      { reviewer: true }, { tempReviewer: { repository: 'o/r', prLabel: '#1' } },
    ]) {
      assert.equal(sleepButton(sleepWindow(extra as unknown as Partial<DesktopSessionTab>)), undefined, JSON.stringify(extra))
    }
    for (const status of ['starting', 'stopping'] as const) assert.match(sleepButton(sleepWindow({ status })) ?? '', / disabled=""/, status)
    for (const extra of [{}, { status: 'crashed' }, { status: 'completed' }, { cli: 'codex' }, { wslDistro: 'Ubuntu' }] as Partial<DesktopSessionTab>[]) {
      const button = sleepButton(sleepWindow(extra))
      assert.ok(button && !/disabled/.test(button), JSON.stringify(extra))
    }
    assert.match(sleepButton(sleepWindow({}, true, side)) ?? '', /aria-label="Sleep Side chat"/)

    // Check both the terminal access button and the passive indicator in each host.
    for (const terminalAccess of ['available', 'allow-all'] as const) {
      const codex = { ...tab, cli: 'codex' as const, terminalAccess }
      const controls = { toolsControl: <button>New tab</button>, chatControl, onToggleGit: noop, onRestart: noop, onShowLog: noop, onClose: noop }
      const docked = renderToStaticMarkup(<SessionWorkspace {...controls} tabs={[codex]} activeTabId={codex.id}
        activeProfileId={PROFILE.id} canOpenTab onActivate={noop} onCreate={noop} onFork={noop} onOpenBrowser={noop} onPopOut={noop} />)
      const document = renderToStaticMarkup(<SessionWindow {...controls} tab={codex} multipleDocuments error={null} onReturn={noop} />)
      for (const [mode, html] of Object.entries({ workspace: docked, window: document })) {
        const order = ['New tab', 'session-title-button', 'session-git-toggle', 'terminal-pull-action-slot',
          mode === 'workspace' ? 'Open browser' : 'Show browser', 'Open session chat', 'session-restart', 'bundled-skills-toggle',
          terminalAccess === 'available' ? 'Allow terminal' : 'Terminal on', mode === 'workspace' ? 'Open in new window' : 'role="status"', 'session-close']
        let previous = -1
        for (const control of order) {
          const index = html.indexOf(control)
          assert.ok(index > previous, `${control} missing or out of order in ${mode}`)
          previous = index
        }
      }
    }

    // The terminal indicator stays beside session activity, even with Skills and Chat in the toolbar.
    for (const multipleDocuments of [false, true]) {
      const renderWindow = (extra: Partial<DesktopSessionTab>) => renderToStaticMarkup(
        <SessionWindow tab={{ ...tab, cli: 'codex', ...extra }} multipleDocuments={multipleDocuments}
          chatControl={chatControl} error={null} onReturn={noop} onRestart={noop} onShowLog={noop} />,
      )
      for (const activity of [null, 'working'] as const) {
        const html = renderWindow({ terminalAccess: 'allow-all', activity })
        assert.deepEqual(browserActions(html), ['Show browser', 'Open session chat', 'Restart Main session'])
        assert.match(html, /bundled-skills-toggle.*<span class="session-window-statuses">/)
        assert.match(html, /<span class="session-window-statuses"><span [^>]*>Terminal on<\/span><span role="status"><span class="session-status">/)
        assert.ok(html.includes('>' + (activity ? 'Working' : 'Unknown') + '</span></span></span>'))
      }
      assert.match(renderWindow({ terminalAccess: 'available' }), /aria-pressed="false"[^>]*>Allow terminal<\/button><span role="status">/)
      assert.match(renderWindow({ terminalAccess: 'granted', terminalShellOnly: true }), /aria-pressed="true"[^>]*>Revoke terminal \(shell only\)<\/button><span role="status">/)
      assert.match(renderWindow({}), /<span class="session-window-statuses"><span role="status">/)
    }

    // Text that was held back from a session is shown over its terminal in a window of its own too.
    for (const multipleDocuments of [false, true]) {
      const html = (unsentInput?: number) => renderToStaticMarkup(
        <SessionWindow tab={unsentInput === undefined ? tab : { ...tab, unsentInput }} tabs={[tab]} multipleDocuments={multipleDocuments}
          error={null} onReturn={noop} onRestart={noop} onShowLog={noop} />,
      )
      assert.match(html(1), /aria-label="Text that was not sent"[\s\S]*data-terminal-for="tab-main"/)
      assert.doesNotMatch(html(), /Text that was not sent/)
    }

    const multiDocSideHtml = renderToStaticMarkup(
      <SessionWindow
        tab={side}
        tabs={[tab, side]}
        multipleDocuments
        error={null}
        onReturn={noop}
        onClose={noop}
        onRestart={noop}
        onShowLog={noop}
      />,
    )
    assert.doesNotMatch(multiDocSideHtml, /aria-label="Show browser"/)
    assert.match(multiDocSideHtml, /data-close-session-id="tab-side"/)
    assert.match(multiDocSideHtml, /aria-label="Close side chat Side chat"/)
    assert.match(multiDocSideHtml, /title="Close side chat — keep the main session running \(Shift\+click to skip confirmation\)"/)
    assert.match(multiDocSideHtml, /<button[^>]*class="icon-button session-close"[^>]*data-close-session-id="tab-side"[^>]*>×<\/button>/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
