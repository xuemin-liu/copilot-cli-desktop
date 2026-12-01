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
  describeSessionClosePrompt,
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
  assert.equal(sessionCloseButtonTitle(makeTab('t1', 'Main')), 'Close session (Shift+click to skip confirmation)')
  assert.equal(
    sessionCloseButtonTitle(makeTab('t2', 'Side', { sideChat: true })),
    'Close side chat — keep the main session running (Shift+click to skip confirmation)',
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

test('describeSessionClosePrompt produces accurate copy for session kinds and consequences', () => {
  const running = describeSessionClosePrompt(makeTab('t1', 'API fix', { status: 'running' }))
  assert.equal(running.title, 'Close session?')
  assert.equal(running.confirmLabel, 'Close session')
  assert.equal(running.hint, CLOSE_SHORTCUT_HINT)
  assert.match(running.message, /API fix/)
  assert.match(running.message, /running process will stop/i)
  assert.doesNotMatch(running.message, /worktree/i)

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
  assert.match(hostWithReviewersAndSide.message, /side chat will stay open/i)

  const side = describeSessionClosePrompt(makeTab('t5', 'Side: Host tab', { sideChat: true }))
  assert.equal(side.title, 'Close side chat?')
  assert.equal(side.confirmLabel, 'Close side chat')
  assert.match(side.message, /main session will keep running/i)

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

  const prRev = describeSessionClosePrompt(makeTab('t7', 'PR #9', { reviewer: true }))
  assert.equal(prRev.title, 'Close PR reviewer?')
  assert.equal(prRev.confirmLabel, 'Close reviewer')
  assert.match(prRev.message, /review session will stop/i)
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

test('Sidebar and SessionWorkspace render focus-restoration markers and Shift+click tooltips', async () => {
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
          pluginBuild.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, (args) => ({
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
      />,
    )
    assert.match(workspaceHtml, /data-close-session-id="tab-main"/)
    assert.match(workspaceHtml, /data-close-session-id="tab-side"/)
    assert.match(workspaceHtml, /title="Close session \(Shift\+click to skip confirmation\)"/)
    assert.match(workspaceHtml, /title="Close side chat — keep the main session running \(Shift\+click to skip confirmation\)"/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
