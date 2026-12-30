import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  appendFile,
  mkdir,
  readFile,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { existsSync } from 'node:fs'
import {
  dirname,
  join,
} from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
} from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import { realPathNative } from './real-path.js'
import { findGitForTests } from './fixtures/git-fixture.js'
import { repository } from './test/meeting-repository.js'
import type { CompletedTurn } from './meeting-turns.js'
import {
  fixture,
  FORK,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  exitAndWaitForCompletionNotice,
  localReviewBranches,
  pause,
  SOURCE,
  waitFor,
} from './main-lifecycle.helpers.suite.js'

test('tempReviewer activation redirects to peek without changing activeTabId, tool panel ownership, or lastDockedToolSession, and rejects popout/browser/gitCursorContext', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.createTestWindow()
  h.focusMainWindow(true)
  const first = await h.createMain()
  const tab1Id = first.activeTabId!
  const second = await h.request('desktop:create-tab', 'new', profile.id)
  const tab2Id = second.activeTabId!
  const tab2BrowserProfileId = second.tabs.find(tab => tab.id === tab2Id)!.browserProfileId!

  // Open a session-owned Git tool tab on tab-2:
  await h.request('desktop:tools-state', 420)
  const toolsBefore = await h.request<{ projects: Array<{ profileId: string; ownerId?: string; visible: boolean; tabs: Array<{ kind: string; ownerId?: string }> }> }>('desktop:tools-action', profile.id, { type: 'add', kind: 'git' })
  const pBefore = toolsBefore.projects.find(project => project.profileId === profile.id)!
  assert.equal(pBefore.ownerId, tab2BrowserProfileId)
  assert.equal(pBefore.visible, true)

  // Spawn a profile-scoped (hostTabId: null) temporary reviewer in the same workspace:
  const revId = await h.addBackgroundReviewer(profile.id, null)
  const revSpawn = h.spawns[h.spawns.length - 1]!
  revSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')

  // Attempting to activate the reviewer (e.g. notification click or direct IPC) must keep tab-2 active (not revId, not tab-1),
  // preserve tab-2's right-side panel ownership, and emit desktop:peek-reviewer-request with the resolved peekKey:
  const win = h.windowFor()
  const beforeMessages = win.messages.length
  const afterActivate = await h.request('desktop:activate-tab', revId)
  assert.equal(afterActivate.activeTabId, tab2Id, 'activeTabId stays on tab-2, never moving to reviewer or tab-1')
  assert.ok(
    win.messages.slice(beforeMessages).some(msg => msg.channel === 'desktop:peek-reviewer-request' && msg.payload?.tabId === revId && msg.payload?.peekKey === tab2Id),
    'main sends desktop:peek-reviewer-request with tabId and resolved peekKey',
  )
  const toolsAfter = await h.request<{ projects: Array<{ profileId: string; ownerId?: string; visible: boolean }> }>('desktop:tools-state', 420)
  const pAfter = toolsAfter.projects.find(project => project.profileId === profile.id)!
  assert.equal(pAfter.ownerId, tab2BrowserProfileId, 'right-side panel stays owned by tab-2')
  assert.equal(pAfter.visible, true)
  assert.equal(afterActivate.tabs.find(tab => tab.id === revId)?.browserProfileId, undefined, 'tempReviewer does not allocate a browserProfileId')

  // Clicking File -> Close Session Tab (non-accelerator) while a hosted peek is focused must hide the peek via
  // desktop:hide-peek-request instead of closing the host session or routing through desktop:tab-shortcut-request,
  // and Restart/Unload Active Session must be disabled while the reviewer peek has focus:
  h.refreshAppMenu()
  await h.request('desktop:focused-peek-tab', revId)
  const findFileMenuItem = (label: string) => {
    const menu = h.windowFor().menu as Array<{ label: string; submenu?: Array<{ label: string; enabled?: boolean; click?: (i: unknown, w: unknown, e?: { triggeredByAccelerator?: boolean }) => void }> }>
    const fileMenu = menu.find(item => item.label === 'File')!
    return fileMenu.submenu!.find(item => item.label === label)!
  }
  assert.equal(findFileMenuItem('Restart Active Session').enabled, false, 'Restart Active Session is disabled while a temporary reviewer peek has focus')
  assert.equal(findFileMenuItem('Unload Active Session').enabled, false, 'Unload Active Session is disabled while a temporary reviewer peek has focus')
  // Help -> Show Active Session Log targets the focused reviewer while a peek has focus:
  const findHelpMenuItem = (label: string) => {
    const menu = h.windowFor().menu as Array<{ label: string; submenu?: Array<{ label: string; enabled?: boolean; click?: () => void }> }>
    const helpMenu = menu.find(item => item.label === 'Help')!
    return helpMenu.submenu!.find(item => item.label === label)!
  }
  const beforeLogShellCalls = h.shellCalls.length
  const showLogItem = findHelpMenuItem('Show Active Session Log')
  assert.equal(showLogItem.enabled, true, 'Show Active Session Log stays enabled while a temporary reviewer peek has focus')
  showLogItem.click?.()
  await waitFor(
    () => h.shellCalls.slice(beforeLogShellCalls).some(call => call.action === 'reveal' && call.target.endsWith(`${revId}.log`)),
    Boolean,
    'Show Active Session Log opens the focused reviewer log, not the host log',
  )
  const beforeHostedClose = win.messages.length
  findFileMenuItem('Close Session Tab').click?.({}, {}, { triggeredByAccelerator: false })
  await pause(50)
  assert.ok(
    win.messages.slice(beforeHostedClose).some(msg => msg.channel === 'desktop:hide-peek-request'),
    'hosted focused peek menu click sends dedicated desktop:hide-peek-request',
  )
  assert.equal(
    win.messages.slice(beforeHostedClose).some(msg => msg.channel === 'desktop:tab-shortcut-request'),
    false,
    'hosted focused peek menu click does not reuse desktop:tab-shortcut-request',
  )
  const afterHostedClose = await h.request('desktop:get-state')
  assert.ok(afterHostedClose.tabs.some(tab => tab.id === tab2Id), 'host tab-2 survives File -> Close Session Tab while hosted peek is focused')

  // While the peeked reviewer has focus in a focused main window, notifications from the regular host tab still fire
  // (only the focused reviewer's own notifications are suppressed), and clicking/activating the host transfers focus
  // back to the host in both main and renderer even when activeTabId is already tab2Id:
  ;(win as unknown as { isFocused: () => boolean }).isFocused = () => true
  await exitAndWaitForCompletionNotice(h, 1, 'regular host session completion still notifies while peeked reviewer has focus')
  const beforeHostRefocus = win.messages.length
  await h.request('desktop:activate-tab', tab2Id)
  assert.ok(
    win.messages.slice(beforeHostRefocus).some(msg => msg.channel === 'desktop:clear-peek-focus-request' && msg.payload === tab2Id),
    'explicit activation of the already-active host clears reviewer focus in the renderer',
  )
  assert.equal(findFileMenuItem('Restart Active Session').enabled, true, 'Restart Active Session re-enables once focus returns to host')
  assert.equal(findFileMenuItem('Unload Active Session').enabled, true, 'Unload Active Session re-enables once focus returns to host')

  // Even when main already saw focusedPeekTabId === null (e.g. after switching to an intervening tab), explicit
  // regular-tab activation still emits desktop:clear-peek-focus-request so stale renderer focus cannot revive:
  const beforeSecondSelect = win.messages.length
  await h.request('desktop:activate-tab', tab1Id)
  assert.ok(
    win.messages.slice(beforeSecondSelect).some(msg => msg.channel === 'desktop:clear-peek-focus-request'),
    'explicit regular-tab activation always emits desktop:clear-peek-focus-request',
  )
  await h.request('desktop:activate-tab', tab2Id)

  // Popped-out host A + active tab B: activating A's hosted reviewer selects A in the main window (so A + peeked reviewer
  // display in main instead of only raising A's detached window) and keeps tab-2's docked panel ownership:
  const revOf1 = await h.addBackgroundReviewer(profile.id, tab1Id)
  await h.request('desktop:pop-out-tab', tab1Id)
  await h.request('desktop:activate-tab', tab2Id)
  const beforePopoutRev = win.messages.length
  const afterPopoutRev = await h.request('desktop:activate-tab', revOf1)
  assert.equal(afterPopoutRev.activeTabId, tab1Id, 'activating reviewer of popped-out host A selects host A in main window')
  assert.ok(
    win.messages.slice(beforePopoutRev).some(msg => msg.channel === 'desktop:peek-reviewer-request' && msg.payload?.tabId === revOf1 && msg.payload?.peekKey === tab1Id),
    'main emits desktop:peek-reviewer-request anchored to popped-out host A',
  )
  const toolsWithPopoutHost = await h.request<{ projects: Array<{ profileId: string; ownerId?: string }> }>('desktop:tools-state', 420)
  assert.equal(toolsWithPopoutHost.projects.find(project => project.profileId === profile.id)?.ownerId, tab2BrowserProfileId, 'docked right-side panel remains on tab-2 while popped-out host A is selected')
  await h.request('desktop:activate-tab', tab2Id)

  // Reject pop-out and show-browser-in-main for tempReviewer tabs:
  await assert.rejects(async () => h.request('desktop:pop-out-tab', revId), /cannot be opened in a separate window/)
  await assert.rejects(async () => h.request('desktop:browser-show-main', revId), /do not have a tools panel or browser/)

  // Pressing Enter in a tempReviewer must not attach the host's gitCursorContext:
  const writeResult = await h.request<{ gitCursorContextAttached: boolean }>('desktop:write-tab', revId, '\r', 'host diff excerpt')
  assert.equal(writeResult.gitCursorContextAttached, false)
  assert.equal(revSpawn.written.some(chunk => chunk.includes('host diff excerpt')), false)

  // Persisted tool layouts never include the tempReviewer:
  await h.flushToolPersistence()
  const savedTools = JSON.parse(await readFile(join(directory, 'workspace-tool-tabs-v2.json'), 'utf8')) as {
    projects: Array<{ profileId: string; layouts: Record<string, unknown> }>
  }
  const savedProject = savedTools.projects.find(project => project.profileId === profile.id)!
  assert.equal(revId in savedProject.layouts, false, 'tempReviewer id is never persisted as a tool panel layout owner')
  assert.equal(tab2BrowserProfileId in savedProject.layouts, true, 'host tab-2 layout is persisted')
}))

test('foreign-workspace activeTabId survives Close Session Tab menu while standalone focused peek enables shortcut, and activateProfile ignores tempReviewer when restoring', async () => fixture(async (h, directory) => {
  const ws1Dir = join(directory, 'ws1')
  const ws2Dir = join(directory, 'ws2')
  const ws3Dir = join(directory, 'ws3')
  await Promise.all([mkdir(ws1Dir, { recursive: true }), mkdir(ws2Dir, { recursive: true }), mkdir(ws3Dir, { recursive: true })])
  const ws1 = createWorkspaceProfile(ws1Dir)
  const ws2 = createWorkspaceProfile(ws2Dir)
  const ws3 = createWorkspaceProfile(ws3Dir)
  ws3.tabs = [{ title: 'Saved WS3', lastSessionId: SOURCE, active: true }]
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [ws1, ws2, ws3], activeProfileId: ws1.id }, { ...EMPTY_COPILOT_CAPABILITIES, supportedOptions: ['--resume', '--add-dir'] })
  h.createTestWindow()
  h.focusMainWindow(true)

  const ws1State = await h.createMain()
  const ws1TabId = ws1State.activeTabId!
  const ws2RevId = await h.addBackgroundReviewer(ws2.id, null)
  const ws3RevId = await h.addBackgroundReviewer(ws3.id, null)

  // With Copilot unresolved, switching to ws2 (which only has a standalone reviewer) retains ws1TabId as activeTabId.
  // activateProfile must refresh the native menu itself (no manual refreshAppMenu call here):
  h.refreshAppMenu()
  h.setUnresolvedCopilot()
  await h.request('desktop:activate-profile', ws2.id)
  const findMenuItem = (menuLabel: string, itemLabel: string) => {
    const menu = h.windowFor().menu as Array<{ label: string; submenu?: Array<{ label: string; enabled?: boolean; click?: (i: unknown, w: unknown, e?: { triggeredByAccelerator?: boolean }) => void }> }>
    const top = menu.find(item => item.label === menuLabel)!
    return top.submenu!.find(item => item.label === itemLabel)!
  }
  const closeBeforeFocus = findMenuItem('File', 'Close Session Tab')
  assert.equal(closeBeforeFocus.enabled, false, 'activateProfile refreshes menu: Close Session Tab is disabled with foreign activeTabId and no focused peek')
  assert.equal(findMenuItem('File', 'Restart Active Session').enabled, false, 'Restart Active Session is disabled with foreign activeTabId in an empty workspace')
  assert.equal(findMenuItem('File', 'Unload Active Session').enabled, false, 'Unload Active Session is disabled with foreign activeTabId in an empty workspace')
  assert.equal(findMenuItem('Help', 'Show Active Session Log').enabled, false, 'Show Active Session Log is disabled with foreign activeTabId and no focused peek')
  closeBeforeFocus.click?.({}, {}, { triggeredByAccelerator: false })
  await pause(50)
  const afterDirectClick = await h.request('desktop:get-state')
  assert.ok(afterDirectClick.tabs.some(tab => tab.id === ws1TabId), 'retained foreign-workspace session survives Close Session Tab')

  // While the main window is focused on empty workspace ws2 (retaining ws1TabId as activeTabId), a completion event from
  // the hidden ws1 session is not treated as focused and still delivers its notification:
  const ws2Win = h.windowFor()
  ;(ws2Win as unknown as { isFocused: () => boolean }).isFocused = () => true
  await exitAndWaitForCompletionNotice(h, 0, 'completion from inactive workspace session notifies while main window is focused on an empty workspace')

  // Reporting focused standalone peek enables Close Session Tab (sending desktop:hide-peek-request) and Show Active
  // Session Log (targeting the standalone reviewer) while keeping Restart/Unload disabled and ws1TabId untouched:
  await h.request('desktop:focused-peek-tab', ws2RevId)
  const closeWithPeek = findMenuItem('File', 'Close Session Tab')
  assert.equal(closeWithPeek.enabled, true, 'Close Session Tab is enabled when standalone peek is focused')
  assert.equal(findMenuItem('File', 'Restart Active Session').enabled, false, 'Restart stays disabled for focused standalone peek')
  assert.equal(findMenuItem('File', 'Unload Active Session').enabled, false, 'Unload stays disabled for focused standalone peek')
  const standaloneLogItem = findMenuItem('Help', 'Show Active Session Log')
  assert.equal(standaloneLogItem.enabled, true, 'Show Active Session Log enables for focused standalone peek')
  const beforeStandaloneLog = h.shellCalls.length
  standaloneLogItem.click?.({}, {})
  await waitFor(
    () => h.shellCalls.slice(beforeStandaloneLog).some(call => call.action === 'reveal' && call.target.endsWith(`${ws2RevId}.log`)),
    Boolean,
    'Show Active Session Log opens the focused standalone reviewer log',
  )
  const win = h.windowFor()
  const beforeShortcut = win.messages.length
  closeWithPeek.click?.({}, {}, { triggeredByAccelerator: false })
  assert.ok(
    win.messages.slice(beforeShortcut).some(msg => msg.channel === 'desktop:hide-peek-request'),
    'standalone focused peek sends dedicated desktop:hide-peek-request to renderer',
  )
  const afterPeekShortcut = await h.request('desktop:get-state')
  assert.ok(afterPeekShortcut.tabs.some(tab => tab.id === ws1TabId), 'foreign-workspace session still survives standalone peek close shortcut')

  // Activating a ws1 reviewer while on empty ws2 switches back to ws1 and emits desktop:peek-reviewer-request
  // without emitting desktop:clear-peek-focus-request:
  const ws1RevId = await h.addBackgroundReviewer(ws1.id, ws1TabId)
  const beforeCrossWsPeek = win.messages.length
  const afterCrossWsPeek = await h.request('desktop:activate-tab', ws1RevId)
  assert.equal(afterCrossWsPeek.activeProfileId, ws1.id, 'cross-workspace reviewer click switches activeProfileId to ws1')
  assert.equal(afterCrossWsPeek.activeTabId, ws1TabId, 'cross-workspace reviewer click keeps ws1TabId as activeTabId')
  assert.ok(
    win.messages.slice(beforeCrossWsPeek).some(msg => msg.channel === 'desktop:peek-reviewer-request' && msg.payload?.tabId === ws1RevId && msg.payload?.peekKey === ws1TabId),
    'cross-workspace reviewer click emits desktop:peek-reviewer-request',
  )
  assert.equal(
    win.messages.slice(beforeCrossWsPeek).some(msg => msg.channel === 'desktop:clear-peek-focus-request'),
    false,
    'cross-workspace reviewer click does not emit desktop:clear-peek-focus-request',
  )

  // Switching back to ws2 and deliberately selecting ws1 via activateProfile emits desktop:clear-peek-focus-request
  // with ws1TabId (even though ws1TabId already belonged to ws1) and re-enables session menu items automatically:
  await h.request('desktop:activate-profile', ws2.id)
  const beforeDeliberateReturn = win.messages.length
  await h.request('desktop:activate-profile', ws1.id)
  assert.ok(
    win.messages.slice(beforeDeliberateReturn).some(msg => msg.channel === 'desktop:clear-peek-focus-request' && msg.payload === ws1TabId),
    'deliberate activateProfile back to ws1 emits desktop:clear-peek-focus-request with ws1TabId',
  )
  assert.equal(findMenuItem('File', 'Close Session Tab').enabled, true, 'switching back to ws1 refreshes Close Session Tab back to enabled')
  assert.equal(findMenuItem('File', 'Restart Active Session').enabled, true, 'switching back to ws1 re-enables Restart Active Session')
  assert.equal(findMenuItem('File', 'Unload Active Session').enabled, true, 'switching back to ws1 re-enables Unload Active Session')
  assert.equal(findMenuItem('Help', 'Show Active Session Log').enabled, true, 'switching back to ws1 re-enables Show Active Session Log')

  // Overlap case: with a side chat focused in ws1, switch to a new empty ws2, then select ws1 while its
  // config write is still pending and immediately click ws1's reviewer. The clear-peek-focus-request must precede
  // desktop:peek-reviewer-request so the earlier workspace switch cannot cancel the later reviewer selection:
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [ws1, ws2, ws3], activeProfileId: ws1.id }, { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true, supportedOptions: ['--resume', '--add-dir', '--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export'] })
  const ws1SideState = await h.createSide(ws1, ws1TabId)
  const ws1SideTabId = ws1SideState.activeTabId!
  assert.notEqual(ws1SideTabId, ws1TabId)
  ws2.manualSessionStart = true
  h.setUnresolvedCopilot()
  assert.equal((await h.request('desktop:activate-profile', ws2.id)).activeTabId, null)
  let releaseConfigWrite!: () => void
  h.holdConfigWrite(new Promise<void>((resolve) => { releaseConfigWrite = resolve }))
  const beforeOverlap = win.messages.length
  const pendingProfileSwitch = h.request('desktop:activate-profile', ws1.id)
  await h.request('desktop:activate-tab', ws1RevId)
  releaseConfigWrite()
  await pendingProfileSwitch
  const overlapMessages = win.messages.slice(beforeOverlap)
  const clearIdx = overlapMessages.findIndex(msg => msg.channel === 'desktop:clear-peek-focus-request' && msg.payload === ws1SideTabId)
  const peekIdx = overlapMessages.findIndex(msg => msg.channel === 'desktop:peek-reviewer-request' && msg.payload?.tabId === ws1RevId && msg.payload?.peekKey === ws1TabId)
  assert.ok(clearIdx >= 0, 'overlap switch emits desktop:clear-peek-focus-request for retained side chat')
  assert.ok(peekIdx > clearIdx, 'reviewer peek request arrives after the earlier workspace switch clear-peek-focus-request')
  assert.equal(
    overlapMessages.slice(peekIdx + 1).some(msg => msg.channel === 'desktop:clear-peek-focus-request'),
    false,
    'no delayed clear-peek-focus-request arrives after the reviewer peek request once persistConfig resolves',
  )

  // Switching to ws3 with Copilot resolved restores ws3's saved regular tab instead of activating ws3RevId.
  // If the user selects ws3's standalone reviewer while the workspace save is still pending, restoration carries that
  // peek synchronously when the restored host tab is published (before dormant-tab startup finishes), so a second
  // reviewer chosen via Reviewer Bar during saved-tab startup is never overwritten when startup completes:
  const ws3Rev2Id = await h.addBackgroundReviewer(ws3.id, null)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [ws1, ws2, ws3], activeProfileId: ws2.id }, { ...EMPTY_COPILOT_CAPABILITIES, supportedOptions: ['--resume', '--add-dir'] })
  let releaseWs3Save!: () => void
  h.holdConfigWrite(new Promise<void>((resolve) => { releaseWs3Save = resolve }))
  let releaseWs3Spawn!: () => void
  h.blockSpawnPlan(new Promise<void>((resolve) => { releaseWs3Spawn = resolve }))
  const beforeWs3Restore = win.messages.length
  const pendingWs3 = h.request('desktop:activate-profile', ws3.id)
  await h.request('desktop:activate-tab', ws3RevId)
  assert.ok(
    win.messages.slice(beforeWs3Restore).some(msg => msg.channel === 'desktop:peek-reviewer-request' && msg.payload?.tabId === ws3RevId && msg.payload?.peekKey === `profile:${ws3.id}`),
    'selecting standalone reviewer while ws3 save is pending initially peeks under profile:<ws3>',
  )
  releaseWs3Save()
  const restoredHostTab = await waitFor(
    async () => (await h.request('desktop:get-state')).tabs.find(tab => tab.workspaceProfileId === ws3.id && !tab.tempReviewer),
    Boolean,
    'the restored host tab is published',
  )
  assert.equal(restoredHostTab?.title, 'Saved WS3', 'saved regular tab in ws3 is published before startup finishes')
  assert.ok(
    win.messages.slice(beforeWs3Restore).some(msg => msg.channel === 'desktop:peek-reviewer-request' && msg.payload?.tabId === ws3RevId && msg.payload?.peekKey === restoredHostTab!.id),
    'restoring ws3 saved tab carries the pending standalone reviewer peek synchronously before startup completes',
  )
  // User selects a second reviewer via Reviewer Bar while the restored host tab is still starting:
  await h.request('desktop:focused-peek-tab', ws3Rev2Id)
  const afterSecondSeat = win.messages.length
  releaseWs3Spawn()
  const ws3State = await pendingWs3
  assert.notEqual(ws3State.activeTabId, ws3RevId, 'activateProfile never activates a background tempReviewer')
  assert.equal(ws3State.activeTabId, restoredHostTab!.id, 'saved regular tab in ws3 remains active')
  assert.equal(
    win.messages.slice(afterSecondSeat).some(msg => msg.channel === 'desktop:peek-reviewer-request'),
    false,
    'completing restored host startup does not reissue desktop:peek-reviewer-request for the earlier reviewer',
  )
  assert.equal(findMenuItem('File', 'Restart Active Session').enabled, false, 'focused second reviewer stays focused after ws3 tab startup')
  const beforeSecondLog = h.shellCalls.length
  findMenuItem('Help', 'Show Active Session Log').click?.({}, {})
  await waitFor(
    () => h.shellCalls.slice(beforeSecondLog).some(call => call.action === 'reveal' && call.target.endsWith(`${ws3Rev2Id}.log`)),
    Boolean,
    'Show Active Session Log targets the second reviewer selected during startup',
  )
}))

test('meeting join timeout stays fixed during startup and Retry uses the new limit', async t => fixture(async (h, directory) => {
  const repo = join(directory, 'review-project')
  await mkdir(repo)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-q', '-b', 'main')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'initial')
  const { profile, capabilities } = configure(h, repo)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id, trayEnabled: false,
    meetingSeatJoinMinutes: 20, reviewerEntries: [{ cli: 'claude', id: 'a' }] }, capabilities)
  h.mockOtherCliSideChat()
  h.stubDeliveryHelpers()
  h.mockMeetingArgs(['--mcp-config', 'fixture'])
  h.createTestWindow()
  const run = await h.setupHiddenMeetingReviewerForTest({ profileId: profile.id, projectPath: repo, commit: git('rev-parse', 'HEAD') })
  const helpers = h.concurrentReviewerHelpersForTest()
  helpers.reviewerContact(run.guestSeatId, 'left')
  const retry = () => h.request('desktop:temp-reviewer-action', run.groupId, 'retry', run.seatId)
  const seat = async () => (await h.request('desktop:get-state')).tempReviewerGroups!.find(g => g.id === run.groupId)!.seats[0]!
  const previous = process.env.COPILOT_DESKTOP_MEETING_SEAT_JOIN_MS
  delete process.env.COPILOT_DESKTOP_MEETING_SEAT_JOIN_MS
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    await retry()
    await h.requestSettings('desktop-settings:update-preferences', { meetingSeatJoinMinutes: 1 })
    t.mock.timers.tick(20 * 60_000 - 1)
    assert.equal((await seat()).verdict, 'starting')
    t.mock.timers.tick(1)
    assert.match((await seat()).error ?? '', /within 20 minutes/)
    assert.equal(helpers.slotsInUse(), 1, 'the failed reviewer is still running for Peek')
    await retry()
    t.mock.timers.tick(60_000)
    assert.match((await seat()).error ?? '', /within 1 minute\./)
  } finally {
    t.mock.timers.reset()
    if (previous === undefined) delete process.env.COPILOT_DESKTOP_MEETING_SEAT_JOIN_MS
    else process.env.COPILOT_DESKTOP_MEETING_SEAT_JOIN_MS = previous
    await h.request('desktop:meeting-action', run.meetingId, 'stop')
  }
}))

test('hidden reviewer slots follow process exit across lost contact, Peek, refused Retry and overlapping PRs', async t => fixture(async (h, directory) => {
  const repo = join(directory, 'review-project')
  await mkdir(repo)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-q', '-b', 'main')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'initial')
  const commit = git('rev-parse', 'HEAD')
  const { profile, capabilities } = configure(h, repo)
  profile.tabs = [{ title: 'Main', cli: 'antigravity', lastSessionId: null }]
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id,
    hiddenReviewerSlots: 1, reviewerEntries: [{ cli: 'claude', id: 'a' }], trayEnabled: false }, capabilities)
  h.mockOtherCliSideChat()
  h.stubDeliveryHelpers()
  h.mockMeetingArgs(['--mcp-config', 'fixture'])
  h.createTestWindow()
  await h.restoreSaved()
  await h.openSettings(process.platform)
  const helpers = h.concurrentReviewerHelpersForTest()
  const usage = () => h.requestSettings('desktop-settings:get') as Promise<import('./reviewer-slots.js').ReviewerUsage>
  const updates = () => h.settingsWindow()!.messages.filter(message => message.channel === 'desktop-settings:reviewer-usage')
  const action = (run: { groupId: string; seatId: string }, kind: string) =>
    h.request('desktop:temp-reviewer-action', run.groupId, kind, run.seatId)
  const init = { profileId: profile.id, projectPath: repo, commit }
  const meeting = await h.setupHiddenMeetingReviewerForTest(init)
  const first = h.spawns.at(-1)!
  assert.equal((await usage()).reviewerSlots[0]?.state, 'Active')
  helpers.reviewerContact(meeting.guestSeatId, 'connected')
  const before = updates().length
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  try {
    t.mock.timers.tick(300_000) // Advance past the startup grace period as well as the quiet threshold.
    helpers.reviewerContact(meeting.guestSeatId, 'quiet')
    assert.equal(helpers.slotsInUse(), 1)
    assert.equal(updates().at(-1)?.payload.reviewerSlots[0]?.state, 'Quiet')
    assert.equal(updates().at(-1)?.payload.reviewerSlots[0]?.finishedAt, null)
    helpers.reviewerContact(meeting.guestSeatId, 'connected')
    assert.equal(updates().at(-1)?.payload.reviewerSlots[0]?.state, 'Active')
    assert.ok(updates().length >= before + 2, 'Settings receives state changes even with one occupied slot')
  } finally { t.mock.timers.reset() }
  helpers.reviewerContact(meeting.guestSeatId, 'left')
  assert.equal(helpers.slotsInUse(), 1, 'leaving does not end the process')
  const departed = (await usage()).reviewerSlots[0]!
  assert.equal(departed.state, 'Disconnected')
  assert.ok(departed.finishedAt)
  first.emitExit(1)
  await waitFor(() => helpers.slotsInUse(), count => count === 0, 'verified meeting exit')
  const ended = await usage()
  assert.equal(ended.reviewerSlots[0]?.state, 'Retained for inspection')
  assert.equal(ended.reviewerSlots[0]?.run, 'Meeting ' + meeting.meetingId)
  assert.equal(ended.recentReleases.length, 1)
  assert.equal(ended.recentReleases[0]!.finishedAt, departed.finishedAt)
  assert.ok(!JSON.stringify(ended.reviewerSlots).includes('review-project'))
  assert.equal(existsSync(meeting.checkoutPath!), true)
  await h.request('desktop:activate-tab', meeting.tabId!)
  assert.ok(h.windowFor().messages.some(m => m.channel === 'desktop:peek-reviewer-request' && m.payload?.tabId === meeting.tabId))

  const pull = await h.setupTempReviewerForTest(init)
  const prSession = h.spawns.at(-1)!
  git('remote', 'add', 'origin', 'https://github.com/owner/repo.git')
  git('update-ref', 'refs/heads/feature', commit)
  git('update-ref', 'refs/remotes/origin/main', commit)
  await localReviewBranches(h, repo)
  h.setGithubApi(async path => {
    if (path === 'user') return { id: 77 }
    if (path.endsWith('/branches/feature')) return { name: 'feature', commit: { sha: commit } }
    if (path.endsWith('/branches/main')) return { name: 'main', commit: { sha: commit } }
    const repo = { id: 9, full_name: 'owner/repo' }
    return { number: 1, state: 'open', user: { id: 77 }, head: { sha: commit, ref: 'feature', repo }, base: { sha: commit, ref: 'main', repo } }
  })
  const prView = async () => (await h.request('desktop:get-state')).tempReviewerGroups?.find(group => group.id === pull.groupId)
  const advance = () => helpers.advanceTempRound(pull.groupId, commit, commit)
  helpers.reviewerOutcome(pull.groupId, 'approved')
  assert.equal(helpers.slotsInUse(), 1, 'a verdict alone does not release a live PR session')
  await assert.rejects(action(meeting, 'retry'), /1\/1 hidden reviewer slots/)
  assert.ok((await h.request('desktop:get-state')).tabs.some(t => t.id === meeting.tabId))
  assert.equal(existsSync(meeting.checkoutPath!), true, 'refusal keeps inspection evidence')
  prSession.emitExit()
  assert.equal(helpers.slotsInUse(), 0)
  assert.equal((await usage()).recentReleases.length, 2)
  const retried = await action(meeting, 'retry')
  const replacement = retried.tempReviewerGroups?.find(group => group.id === meeting.groupId)?.seats[0]
  assert.ok(replacement?.tabId && replacement.tabId !== meeting.tabId)
  assert.equal(helpers.slotsInUse(), 1)
  first.emitExit()
  assert.equal(helpers.slotsInUse(), 1, 'a delayed duplicate exit cannot release the replacement')
  await assert.rejects(action(pull, 'retry'), /1\/1 hidden reviewer slots/)
  const blocked = await advance()
  assert.equal(blocked.ok, false)
  assert.match(blocked.message, /1\/1 hidden reviewer slots/)
  const unchanged = await prView()
  assert.equal(unchanged?.round, 1)
  assert.equal(unchanged?.seats[0]?.verdict, 'approved')
  assert.equal(unchanged?.seats[0]?.tabId, pull.tabId)
  assert.ok(existsSync(pull.checkoutPath))
  await action(meeting, 'dismiss')
  assert.equal(helpers.slotsInUse(), 0)
  const nextRound = await advance()
  assert.ok(nextRound.ok, nextRound.message)
  assert.equal(helpers.slotsInUse(), 1)
  const advanced = await waitFor(prView, view => view?.round === 2 && !!view.seats[0]?.tabId && view.seats[0].tabId !== pull.tabId, 'new PR reviewer tab')
  assert.equal(advanced?.seats[0]?.verdict, 'reviewing')
  prSession.emitExit()
  assert.equal(helpers.slotsInUse(), 1, 'a stale PR exit cannot release a new round')
  await h.request('desktop:close-tab', advanced!.seats[0]!.tabId!)
  assert.equal((await prView())?.seats[0]?.verdict, 'stopped')
  const stopped = (await usage()).reviewerSlots.find(slot => slot.run.startsWith('PR #1'))
  assert.equal(stopped?.state, 'Stopped')
  assert.equal(stopped?.held, false)
  assert.match(stopped?.reason ?? '', /Retry/)
  await action(pull, 'stop')
  await h.request('desktop:meeting-action', meeting.meetingId, 'stop')
  assert.equal(helpers.slotsInUse(), 0)
  assert.equal((await usage()).recentReleases.length, 4, 'closing retained tabs does not release twice')
}))

test('an admitted Linux PR round owns its slot even if it overtakes a refused Retry', async () => fixture(async h => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id,
    reviewerEntries: [{ id: 'one', cli: 'claude' }], hiddenReviewerSlots: 1, trayEnabled: false }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const usage = () => h.requestSettings('desktop-settings:get') as Promise<import('./reviewer-slots.js').ReviewerUsage>
  let closes = 0
  const id = await h.startLinuxPrForTest(project.id, 'active', async () => {
    if (++closes === 1) throw new Error('Disconnected')
  })
  await waitFor(usage, s => s.reviewerSlots[0]?.state === 'Active', 'first Linux PR turn')
  await h.requestSettings('desktop-settings:update-preferences', { disabledClis: ['claude'] })
  await assert.rejects(h.request('desktop:temp-reviewer-action', id, 'retry', 'one'), /Claude Code is disabled/)
  const blocked = h.holdLinuxPrHandover(id)
  try {
    await blocked.locked
    const result = await blocked.advance()
    assert.equal(result.ok, false)
    assert.match(result.message, /Claude Code is disabled/)
    assert.equal(closes, 0)
  } finally { blocked.unlock() }
  await h.requestSettings('desktop-settings:update-preferences', { disabledClis: [] })
  const handover = h.holdLinuxPrHandover(id)
  await handover.locked
  const retry = h.request('desktop:temp-reviewer-action', id, 'retry', 'one')
  try {
    await waitFor(usage, s => s.reviewerSlots.some(slot => slot.reason.includes('cleanup unconfirmed')), 'ambiguous close during Retry')
    await h.requestSettings('desktop-settings:update-preferences', { hiddenReviewerSlots: 2 })
    const round = await handover.advance()
    assert.equal(round.ok, true, round.message)
    assert.equal((await usage()).hiddenReviewerSlotsInUse, 2, 'the new round immediately reserves a separate slot')
  } finally { handover.unlock(); await retry }
  await waitFor(usage, s => s.reviewerSlots.some(slot => slot.state === 'Active'), 'second Linux PR turn')
  await h.request('desktop:temp-reviewer-action', id, 'stop')
  assert.equal((await usage()).hiddenReviewerSlotsInUse, 1, 'only the disconnected predecessor remains')
}))

test('Linux PR reviewer slots follow worker cleanup even after a failure or the end of the group', async () => fixture(async h => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id,
    reviewerEntries: [{ id: 'one', cli: 'claude' }], hiddenReviewerSlots: 1, trayEnabled: false }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const usage = () => h.requestSettings('desktop-settings:get') as Promise<import('./reviewer-slots.js').ReviewerUsage>
  const stop = (id: string) => h.request('desktop:temp-reviewer-action', id, 'stop')
  let closes = 0
  const noLaunch = await h.startLinuxPrForTest(project.id, 'never-sent', async () => { closes++ })
  await waitFor(usage, state => state.hiddenReviewerSlotsInUse === 0, 'failed Linux startup')
  assert.equal(closes, 0)
  await stop(noLaunch)
  await h.openSettings(process.platform)
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  const failed = await h.startLinuxPrForTest(project.id, 'turn-failed', async () => { closes++; await gate })
  try {
    await waitFor(() => closes, count => count === 1, 'Linux PR worker closing')
    const state = await usage()
    assert.equal(state.hiddenReviewerSlotsInUse, 1)
    assert.equal(state.reviewerSlots[0]?.state, 'Failed')
    const closing = stop(failed)
    try {
      await waitFor(() => h.settingsWindow()!.messages.filter(m => m.channel === 'desktop-settings:reviewer-usage').at(-1)?.payload,
        state => state?.reviewerSlots[0]?.state === 'Stopping', 'stopping Linux PR worker')
      assert.equal((await usage()).hiddenReviewerSlotsInUse, 1)
    } finally { finish() }
    await closing
    assert.equal((await usage()).hiddenReviewerSlotsInUse, 0)
  } finally { finish() }

  const dirty = await h.startLinuxPrForTest(project.id, 'turn-failed', async () => 'cleanup-error' as const)
  const result = await waitFor(usage, state => state.reviewerSlots.some(s => s.state === 'Failed' || s.state === 'Disconnected'), 'failed turn')
  assert.equal(result.hiddenReviewerSlotsInUse, 0, 'a connected cleanup error follows the end of the failed turn')
  await stop(dirty)
  const lost = await h.startLinuxPrForTest(project.id, 'turn-failed', async () => { throw new Error('Lost connection') })
  await waitFor(usage, state => state.reviewerSlots.some(slot => slot.reason.includes('cleanup unconfirmed')), 'unconfirmed PR hold')
  await assert.rejects(h.request('desktop:temp-reviewer-action', lost, 'retry', 'one'), /1\/1 hidden reviewer slots/)
  await stop(lost)
  assert.equal((await usage()).hiddenReviewerSlotsInUse, 1)
}))

test('Linux meeting reviewer releases its slot on a checkout cleanup error after a failed turn', async () => fixture(async h => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id,
    hiddenReviewerSlots: 1, reviewerEntries: [{ id: 'one', cli: 'copilot' }], trayEnabled: false }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  h.stubWsl(() => ({ problem: 'origin' }), path => path)
  h.answerMessageBoxes(1)
  const review = await h.startWslReviewer(project.id, await h.createWslCopilot(project.id), undefined, 'dirty-checkout')
  try {
    const failed = await waitFor(review.state, s => s.lifecycle === 'left' && !!s.notice, 'failed Linux meeting turn and cleanup')
    assert.match(failed.error ?? '', /checkout was modified/)
    assert.match(failed.notice ?? '', /Inspect .*copilot-local-review/)
    const usage = await h.requestSettings('desktop-settings:get') as import('./reviewer-slots.js').ReviewerUsage
    assert.equal(usage.hiddenReviewerSlotsInUse, 0)
    assert.equal(usage.recentReleases.length, 1)
  } finally { review.close() }
}))

test('Linux reviewer slots stay held through close and require independent Retry capacity after disconnect', async () => fixture(async h => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id,
    hiddenReviewerSlots: 1, reviewerEntries: [{ id: 'one', cli: 'copilot' }], trayEnabled: false }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  h.stubWsl(() => ({ problem: 'origin' }), path => path)
  h.answerMessageBoxes(1)
  const tab = await h.createWslCopilot(project.id)
  let closes = 0
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  const review = await h.startWslReviewer(project.id, tab, undefined, async () => {
    if (++closes === 1) throw new Error('Lost transport during close')
    await gate
  })
  const usage = () => h.requestSettings('desktop-settings:get') as Promise<import('./reviewer-slots.js').ReviewerUsage>
  const action = (kind: string) => h.request('desktop:temp-reviewer-action', review.id, kind, 'one')
  try {
    await waitFor(review.state, s => s.lifecycle === 'joined', 'Linux reviewer joined')
    assert.equal((await usage()).hiddenReviewerSlotsInUse, 1)
    await h.requestSettings('desktop-settings:update-preferences', { disabledClis: ['copilot'] })
    await assert.rejects(action('retry'), /Copilot CLI is disabled/)
    assert.equal(review.state().lifecycle, 'joined')
    assert.equal(closes, 0)
    await h.requestSettings('desktop-settings:update-preferences', { disabledClis: [] })
    await assert.rejects(action('retry'), /cleanup is unconfirmed.*1\/1 hidden reviewer slots/)
    assert.equal(review.state().lifecycle, 'failed')
    assert.equal((await usage()).hiddenReviewerSlotsInUse, 1, 'a disconnect during Retry cannot release the predecessor')
    await assert.rejects(action('retry'), /1\/1 hidden reviewer slots/)
    await h.requestSettings('desktop-settings:update-preferences', { hiddenReviewerSlots: 2 })
    await action('retry')
    assert.equal(review.state().lifecycle, 'joined')
    assert.equal((await usage()).hiddenReviewerSlotsInUse, 2, 'the isolated replacement has its own reservation')
    const dismissed = action('dismiss')
    try {
      await waitFor(() => closes, count => count === 2, 'replacement is closing')
      assert.equal((await usage()).hiddenReviewerSlotsInUse, 2, 'dismissal must wait for the close acknowledgment')
    } finally { finish() }
    await dismissed
    const after = await usage()
    assert.equal(after.hiddenReviewerSlotsInUse, 1)
    assert.match(after.reviewerSlots[0]!.reason, /cleanup unconfirmed/)
    assert.equal(after.recentReleases.length, 1)
  } finally { finish(); review.close() }
}))

test('hidden meeting reviewers link desktopTabId without tab tags, release held Round 1 on 0-seat dismiss, and serialize overlapping close-tab + stop teardown', async t => fixture(async (h, directory) => {
  const gitExe = await findGitForTests()
  if (!gitExe) return t.skip('Git unavailable')
  const repo = join(directory, 'meeting-repo')
  await mkdir(repo, { recursive: true })
  const plain = (...args: string[]): string => execFileSync(gitExe.path, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, encoding: 'utf8' })
  plain('init', '-q', '-b', 'main')
  await writeFile(join(repo, 'doc.md'), 'v1\n')
  plain('add', '.')
  plain('commit', '-qm', 'init')
  const head = plain('rev-parse', 'HEAD').trim()

  const { capabilities } = configure(h, directory)
  const profile = createWorkspaceProfile(repo, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()

  // 1. Dismissing the last remaining seat during `'preparing'` ends the group, releases Round 1 (`isGathering === false`),
  //    and leaves the meeting itself open!
  const consentRun = await h.setupHiddenMeetingReviewerForTest({ profileId: profile.id, projectPath: repo, commit: null })
  assert.equal(h.meetingIsGathering(consentRun.meetingId), true, 'Round 1 starts held while hidden reviewers are in consent')
  const afterDismissConsent = await h.request('desktop:temp-reviewer-action', consentRun.groupId, 'dismiss', consentRun.seatId)
  assert.equal(h.meetingIsGathering(consentRun.meetingId), false, 'dismissing last seat releases held Round 1 immediately')
  const endedGroupView = afterDismissConsent.tempReviewerGroups?.find((g) => g.id === consentRun.groupId)
  assert.equal(endedGroupView?.stage, 'ended')
  assert.equal(endedGroupView?.outcome, 'stopped')
  assert.equal(afterDismissConsent.meetings?.find((m) => m.id === consentRun.meetingId)?.stage, 'waiting', 'meeting stays open after all hidden reviewers are dismissed')
  await h.request('desktop:meeting-action', consentRun.meetingId, 'stop')
  await h.request('desktop:temp-reviewer-action', consentRun.groupId, 'dismiss-ended')

  // 2. Live hidden non-Copilot reviewer links `participant.desktopTabId` via `meetingReviewers.seatByGuest`,
  //    and overlapping `desktop:close-tab` + `desktop:temp-reviewer-action` `'stop'` completes without deadlock or orphaned worktrees:
  const liveRun = await h.setupHiddenMeetingReviewerForTest({ profileId: profile.id, projectPath: repo, commit: head })
  const liveState = await h.request('desktop:get-state')
  const meetingView = liveState.meetings!.find((m) => m.id === liveRun.meetingId)!
  const participantView = meetingView.participants.find((p) => p.tabId === liveRun.guestSeatId)!
  assert.equal(participantView.desktopTabId, liveRun.tabId, 'tabOfSeat falls back to meetingReviewers.seatByGuest(partyId)?.seat.tabId')
  assert.equal(existsSync(liveRun.checkoutPath!), true)

  // Fire manual tab close AND the strip's Stop reviewers concurrently:
  await Promise.all([
    h.request('desktop:close-tab', liveRun.tabId!),
    h.request('desktop:temp-reviewer-action', liveRun.groupId, 'stop'),
  ])
  const afterOverlap = await h.request('desktop:get-state')
  assert.equal(afterOverlap.tabs.some((t) => t.id === liveRun.tabId), false, 'reviewer tab closed cleanly')
  assert.equal(existsSync(liveRun.checkoutPath!), false, 'reviewer worktree removed cleanly without race failure')
  assert.equal(h.reservationList().length, 0, 'reviewer reservation released cleanly')
  await h.request('desktop:meeting-action', liveRun.meetingId, 'stop')

  // 3. Delayed tab close during Retry overlapping with Stop (both meetingReviewers and tempReviewers):
  //    Stop must await the in-flight tab closure before removing the reviewer checkout or resolving!
  const delayedMeetingRun = await h.setupHiddenMeetingReviewerForTest({ profileId: profile.id, projectPath: repo, commit: head })
  let releaseMeetingStop!: () => void
  let meetingStopEntered = false
  const holdMeetingStop = new Promise<void>((resolveHold) => { releaseMeetingStop = resolveHold })
  h.blockSessionStop(delayedMeetingRun.tabId!, holdMeetingStop, () => { meetingStopEntered = true })
  const meetingRetry = h.request('desktop:temp-reviewer-action', delayedMeetingRun.groupId, 'retry', delayedMeetingRun.seatId)
  void meetingRetry.catch(() => {})
  await waitFor(async () => meetingStopEntered, Boolean, 'meeting Retry entered session.stop')
  let meetingStopDone = false
  const meetingStop = h.request('desktop:temp-reviewer-action', delayedMeetingRun.groupId, 'stop').then((res) => { meetingStopDone = true; return res })
  await pause(80)
  try {
    assert.equal(meetingStopDone, false, 'meeting Stop waits for Retry in-flight tab close before resolving')
    assert.equal(h.concurrentReviewerHelpersForTest().slotsInUse(), 1, 'the previous launch still owns the slot after the replacement was stopped')
    assert.equal(existsSync(delayedMeetingRun.checkoutPath!), true, 'meeting checkout is not removed while Retry tab close is still in flight')
  } finally { releaseMeetingStop() }
  await Promise.allSettled([meetingRetry, meetingStop])
  assert.equal(meetingStopDone, true)
  assert.equal(h.concurrentReviewerHelpersForTest().slotsInUse(), 0)
  assert.equal(existsSync(delayedMeetingRun.checkoutPath!), false, 'meeting checkout removed after in-flight tab close finishes')
  await h.request('desktop:meeting-action', delayedMeetingRun.meetingId, 'stop')

  const delayedTempRun = await h.setupTempReviewerForTest({ profileId: profile.id, projectPath: repo, commit: head })
  let releaseTempStop!: () => void
  let tempStopEntered = false
  const holdTempStop = new Promise<void>((resolveHold) => { releaseTempStop = resolveHold })
  h.blockSessionStop(delayedTempRun.tabId, holdTempStop, () => { tempStopEntered = true })
  const tempRetry = h.request('desktop:temp-reviewer-action', delayedTempRun.groupId, 'retry', delayedTempRun.seatId)
  void tempRetry.catch(() => {})
  await waitFor(async () => tempStopEntered, Boolean, 'temp Retry entered session.stop')
  let tempStopDone = false
  const tempStop = h.request('desktop:temp-reviewer-action', delayedTempRun.groupId, 'stop').then((res) => { tempStopDone = true; return res })
  await pause(80)
  try {
    assert.equal(tempStopDone, false, 'temp Stop waits for Retry in-flight tab close before resolving')
    assert.equal(h.concurrentReviewerHelpersForTest().slotsInUse(), 1, 'the previous PR session is still closing')
    assert.equal(existsSync(delayedTempRun.checkoutPath), true, 'temp checkout is not removed while Retry tab close is still in flight')
  } finally { releaseTempStop() }
  await Promise.allSettled([tempRetry, tempStop])
  assert.equal(tempStopDone, true)
  assert.equal(h.concurrentReviewerHelpersForTest().slotsInUse(), 0)
  assert.equal(existsSync(delayedTempRun.checkoutPath), false, 'temp checkout removed after in-flight tab close finishes')
  assert.equal(h.reservationList().length, 0, 'all reviewer reservations released cleanly')
}))

test('MCP PR reviewers use an explicit nested checkout under a non-Git workspace, without expanding meeting access', async () => fixture(async (h, directory) => {
  const workspace = join(directory, 'project')
  const repo = join(workspace, 'team', 'repo')
  const linked = join(workspace, 'task')
  const outside = join(directory, 'project-other')
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
  for (const root of [repo, outside]) {
    await mkdir(root, { recursive: true })
    git(root, 'init', '-q')
    git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'initial')
  }
  git(repo, 'worktree', 'add', '-q', '--detach', linked)
  const foreign = join(workspace, 'foreign')
  git(outside, 'worktree', 'add', '-q', '--detach', foreign)
  const subdir = join(repo, 'src')
  await mkdir(subdir)
  const escape = join(workspace, 'escape')
  await symlink(outside, escape, process.platform === 'win32' ? 'junction' : 'dir')
  const fake = join(workspace, 'copied')
  await mkdir(fake)
  await writeFile(join(fake, '.git'), await readFile(join(linked, '.git')))
  const redirected = join(workspace, 'redirected')
  await mkdir(join(redirected, '.git'), { recursive: true })
  await writeFile(join(redirected, '.git', 'commondir'), join(outside, '.git'))
  const separate = join(workspace, 'separate')
  await mkdir(separate)
  await writeFile(join(separate, '.git'), `gitdir: ${join(outside, '.git')}\n`)

  const { profile, capabilities } = configure(h, workspace)
  profile.tabs = [{ title: 'Parent', cli: 'antigravity', lastSessionId: null }]
  h.mockOtherCliSideChat()
  h.createTestWindow()
  await h.restoreSaved()
  const tab = (await h.request('desktop:get-state')).tabs.find(t => t.title === 'Parent')!
  const tag = '5'.repeat(32)
  h.guestMeetingForTest().tagTab(tab.id, tag)
  const helpers = h.concurrentReviewerHelpersForTest()
  for (const caller of [tag, null]) {
    for (const folder of [repo, linked]) {
      const selected = await helpers.resolveMcp(caller, folder, 'pr')
      assert.equal(selected.profileId, profile.id)
      assert.equal(selected.checkoutFolder, await realPathNative(folder))
      assert.equal(selected.hostTabId, caller ? tab.id : null)
      assert.equal((await helpers.resolveMcp(caller, folder)).ok, false, 'meetings still require their workspace')
    }
    for (const folder of [undefined, workspace, 'team/repo', subdir, outside, escape, foreign, fake, redirected, separate]) {
      assert.equal((await helpers.resolveMcp(caller, folder, 'pr')).ok, false, String(folder))
    }
  }

  // A tagged tab stays in the parent. Round 2 must resolve HEAD in the linked checkout before checking the missing base.
  const group = await h.setupTempReviewerForTest({ profileId: profile.id, projectPath: linked, commit: git(linked, 'rev-parse', 'HEAD') })
  const round = await helpers.roundFromParent(group.groupId, tag, workspace)
  assert.match(round.message, /Could not resolve base revision "missing-base"/)
  await h.request('desktop:temp-reviewer-action', group.groupId, 'stop')

  const team = createWorkspaceProfile(dirname(repo))
  const direct = createWorkspaceProfile(repo)
  const profiles = [profile, team]
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles, activeProfileId: profile.id }, capabilities)
  assert.equal((await helpers.resolveMcp(null, repo, 'pr')).ok, false, 'ambiguous containing workspaces')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [...profiles, direct], activeProfileId: profile.id }, capabilities)
  for (const folder of [repo, linked]) {
    assert.equal((await helpers.resolveMcp(null, folder, 'pr')).profileId, direct.id, 'direct registration takes precedence')
  }
  const fixtureRepo = join(repo, 'fixture')
  git(repo, 'init', '-q', fixtureRepo)
  assert.equal((await helpers.resolveMcp(null, fixtureRepo, 'pr')).ok, false)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [direct], activeProfileId: direct.id }, capabilities)
  assert.equal((await helpers.resolveMcp(null, fixtureRepo, 'pr')).ok, false, 'Git workspace does not opt in to nested checkouts')
}))

// The local review commands exist in the PowerShell helper only, so Desktop serves them on Windows only.
test('a Windows Copilot tab hosts a verified local review through its helper, with a hidden Copilot reviewer counted by served pages', { skip: process.platform !== 'win32' }, async () => fixture(async (h, directory) => {
  const repo = await repository()
  try {
    const root = await realPathNative(repo.folder)
    await writeFile(join(root, 'login.cfg'), 'retry = 3\n')
    await writeFile(join(root, 'new.txt'), 'line\n'.repeat(9000))
    const untracked = ['new.txt']
    const { snapshot, manifest } = repo.snapshot(untracked)
    const localReview = { snapshot, untracked }
    const profile = createWorkspaceProfile(root, 'default')
    profile.defaultResumeMode = 'new'
    const capabilities = { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true,
      supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export'] }
    h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id, reviewerEntries: [{ id: 'seat-copilot', cli: 'copilot' }] }, capabilities)
    const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
    const bind = async (tabId: string, sessionId: string, prompt: string, pid = 10): Promise<string> => {
      const path = join(directory, 'session-state', sessionId, 'events.jsonl')
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, line('session.start', { sessionId, startTime: new Date().toISOString() }) + line('user.message', { content: prompt, interactionId: 'first' }))
      await writeFile(join(dirname(path), `inuse.${pid + 1}.lock`), '')
      h.configureBinding(tabId, pid, [pid, pid + 1])
      return path
    }
    h.createTestWindow()
    const created = await h.createMain()
    const tabId = created.activeTabId!
    const sessionId = created.tabs.find(tab => tab.id === tabId)!.lastSessionId!
    const events = await bind(tabId, sessionId, 'Start a review meeting')
    const asked = h.answerMessageBoxes(1) as Array<{ title?: string; message?: string; detail?: string; buttons?: string[] }>
    const local = h.localReviewForTest()
    const start = () => h.meetingCommand(tabId, 'start', sessionId, 'Scope and snapshot', { topic: 'Private local review', reviewers: true, localReview })

    // Only the person's own /review-and-fix-local message opens one, and only with reviewers and no helper patch.
    const unasked = await start()
    assert.equal(unasked.ok, false)
    assert.match(unasked.message, /begins with \/review-and-fix-local/)
    await appendFile(events, line('user.message', { content: '/review-and-fix-local review my changes', interactionId: 'local' }))
    assert.match((await h.meetingCommand(tabId, 'start', sessionId, 'Scope', { localReview })).message, /-Reviewers and -LocalReview/)
    assert.match((await h.meetingCommand(tabId, 'start', sessionId, 'Scope', { reviewers: true, localReview, changes: 'patch' })).message, /without -Changes/)
    assert.match((await h.meetingCommand(tabId, 'start', undefined, 'Scope', { reviewers: true, localReview })).message, /verified, running Copilot conversation/)
    assert.equal((await h.meetingCommand(tabId, 'next', sessionId)).ok, false, 'nothing to poll before a review exists')
    assert.equal(asked.length, 0)
    assert.equal(local.hostSeat(tabId), null)
    assert.match((await start()).message, /Desktop is still starting/)
    local.ready()

    const opened = await start()
    assert.ok(opened.ok, opened.message)
    assert.match(opened.message, new RegExp(`Meeting \\w+ is open\\. Local snapshot ${snapshot}\\..*Only configured reviewers count`))
    assert.equal(asked.length, 0)
    const seat = local.hostSeat(tabId)!
    assert.equal(seat.native, true)
    assert.equal(seat.folder, root)
    assert.doesNotMatch(local.savedSeats(), new RegExp(seat.id))
    const meetingId = seat.meetingId
    const state = await h.request('desktop:get-state')
    assert.equal(state.meetings?.find(meeting => meeting.id === meetingId)?.hostDesktopTabId, tabId, 'the strip shows the meeting on the hosting tab')

    // While it hosts, the tab starts and joins nothing else, and only its own conversation speaks for the seat.
    assert.match((await h.meetingCommand(tabId, 'start', sessionId)).message, /hosts a local review/)
    assert.match((await start()).message, new RegExp(`Finish meeting ${meetingId} first`))
    const guests = h.guestMeetingForTest()
    const other = guests.startHost('Other host', null, false, 'Another meeting', 'Plan')
    await assert.rejects(h.request('desktop:meeting-action', other.meetingId, 'join', tabId), /hosts a local review/)
    guests.endHost(other.seatId)
    assert.equal((await h.meetingCommand(tabId, 'status', FORK)).message.includes(meetingId), false, 'another conversation learns nothing of it')
    const status = await h.meetingCommand(tabId, 'status', sessionId)
    assert.ok(status.ok && status.message.includes(meetingId), status.message)

    // A hidden Copilot reviewer in a second tab. Its round message names the helper call, not the patch file.
    const second = await h.request('desktop:create-tab', 'new', profile.id)
    const reviewerTab = second.tabs.find(tab => tab.id !== tabId)!
    const reviewerSession = reviewerTab.lastSessionId!
    await bind(reviewerTab.id, reviewerSession, 'READY', 20)
    local.seedCopilotReviewer(meetingId, tabId, reviewerTab.id, profile.id, root, manifest.head)
    const message = guests.pendingNativeDelivery(reviewerTab.id)!
    assert.match(message, /Read it only with: & "\$env:COPILOT_DESKTOP_MEETING_HELPER" show -Name changes -Round 1\n/)
    assert.doesNotMatch(message.slice(0, message.indexOf('\n-----\n')), /changes\.patch/)

    const show = (tab: string, session: string, round: number, offset: number, verifySnapshot?: string) =>
      h.meetingCommand(tab, 'show', session, '', { show: { name: 'changes', round, offset, ...(verifySnapshot ? { verifySnapshot } : {}) } })
    const readAll = async (tab: string, session: string, round: number, pages = Number.MAX_SAFE_INTEGER): Promise<string> => {
      let text = ''
      for (let offset = 0, read = 0; read < pages; read++) {
        const page = await show(tab, session, round, offset)
        assert.ok(page.ok, page.message)
        const body = page.message.slice(0, page.message.lastIndexOf('\n['))
        text += body
        offset += body.length
        if (page.message.endsWith('[end]')) break
        assert.match(page.message, tab === tabId ? /more characters: show -Name changes -Round \d+ -Offset \d+\]$/
          : /more characters: & "\$env:COPILOT_DESKTOP_MEETING_HELPER" show -Name changes -Round \d+ -Offset \d+\]$/)
      }
      return text
    }
    const turn = (verified: boolean) => (delivery: { id?: string; meetingId: string; round: number }): CompletedTurn => ({
      content: `[meeting ${delivery.meetingId} · round ${delivery.round} · from the desktop]\nYou are a reviewer.`, desktop: true,
      confirmedDeliveryId: verified ? delivery.id ?? null : null, reply: 'No findings.', failure: null, end: 'final', nonce: null, interactionId: 'review', rootTool: true, finalMessage: 'No findings.',
    })
    const receipt = async (round: number, id: string) => {
      const result = await show(tabId, sessionId, round, 0, id)
      assert.ok(result.ok, result.message)
      return JSON.parse(result.message) as { complete: boolean; hostRead: boolean; head: string; reviewers: Array<{ id: string; delivered: boolean }> }
    }

    // Round 1: host and reviewer read every page, and the reviewer's answer is provably this round's.
    const hostPatch = await readAll(tabId, sessionId, 1)
    assert.ok(hostPatch.startsWith(`# Desktop local review v1 ${snapshot}\n`))
    assert.ok(hostPatch.length > 40_000, 'several pages')
    assert.equal(await readAll(reviewerTab.id, reviewerSession, 1), hostPatch)
    assert.equal((await show(reviewerTab.id, reviewerSession, 1, 0, snapshot)).ok, false, 'a reviewer verifies nothing')
    assert.equal((await show(reviewerTab.id, FORK, 1, 0)).ok, false, 'another conversation in the reviewer tab reads nothing')
    assert.equal((await show(reviewerTab.id, reviewerSession, 1, 0)).ok, true)
    local.answer(reviewerTab.id, 'No findings.', turn(true))
    const first = await receipt(1, snapshot)
    assert.deepEqual(first.reviewers, [{ id: 'seat-copilot', label: 'Copilot CLI', delivered: true }])
    assert.equal(first.hostRead, true)
    assert.equal(first.head, manifest.head)
    assert.equal(first.complete, true)

    // Round 2: the same reading, but the answer cannot be tied to the round (as after a manual "use this answer").
    await writeFile(join(root, 'login.cfg'), 'retry = 5\n')
    const next = repo.snapshot(untracked).snapshot as string
    assert.match((await h.meetingCommand(tabId, 'round', sessionId, 'Fixed')).message, /fresh descriptor/)
    const posted = await h.meetingCommand(tabId, 'round', sessionId, 'Fixed', { localReview: { snapshot: next, untracked } })
    assert.ok(posted.ok, posted.message)
    assert.equal(asked.filter(question => question.title === 'Private local review').length, 0, 'the same selection is not asked about again')
    assert.match(guests.pendingNativeDelivery(reviewerTab.id)!, /show -Name changes -Round 2\n/)
    await readAll(tabId, sessionId, 2)
    await readAll(reviewerTab.id, reviewerSession, 2)
    local.answer(reviewerTab.id, 'No findings.', turn(false))
    const second2 = await receipt(2, next)
    assert.equal(second2.reviewers[0]!.delivered, false)
    assert.equal(second2.hostRead, true)
    assert.equal(second2.complete, false)

    // Round 3: a provable answer after one page only.
    const third = await h.meetingCommand(tabId, 'round', sessionId, 'Again', { localReview: { snapshot: next, untracked } })
    assert.ok(third.ok, third.message)
    await readAll(tabId, sessionId, 3)
    await readAll(reviewerTab.id, reviewerSession, 3, 1)
    local.answer(reviewerTab.id, 'No findings.', turn(true))
    assert.equal((await receipt(3, next)).reviewers[0]!.delivered, false)

    // The host retries a reviewer that left through its own seat: once, and only from its own conversation.
    local.failReviewer(meetingId, 'seat-copilot')
    assert.match((await h.meetingCommand(tabId, 'status', sessionId)).message, /Copilot CLI: left .*\(The session ended\.\) \[seat_id: seat-copilot\]/)
    const retry = (session: string) => h.meetingCommand(tabId, 'retry-reviewer', session, '', { seatId: 'seat-copilot' })
    assert.equal((await retry(FORK)).ok, false, 'another conversation cannot retry for the host')
    const [accepted, duplicate] = await Promise.all([retry(sessionId), retry(sessionId)])
    assert.equal(accepted.ok, true, accepted.message)
    assert.match(accepted.message, /Retry started for seat seat-copilot/)
    assert.equal(duplicate.ok, false, 'a concurrent retry cannot replace the launch')

    // Closing the hosting tab ends the review it hosted.
    assert.ok(local.meetingOpen(meetingId))
    await h.request('desktop:close-tab', tabId)
    assert.equal(local.meetingOpen(meetingId), false)
    assert.equal(local.hostSeat(tabId), null)
  } finally { await repo.cleanup() }
}))
