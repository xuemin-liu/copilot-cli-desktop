import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
} from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import {
  fixture,
  FORK,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  exitAndWaitForCompletionNotice,
  savedUpdateTab,
  SOURCE,
  trackStartup,
} from './main-lifecycle.helpers.suite.js'

test('Session Chat draft ownership follows the live process and first binding, never a replacement', async () => fixture(async (h, directory) => {
  const profile = createWorkspaceProfile(directory)
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const id = (await h.createMain()).activeTabId!
  const tab = async () => (await h.request('desktop:get-state')).tabs.find(candidate => candidate.id === id)!
  const initial = await tab()
  assert.equal(initial.lastSessionId, null)
  assert.ok(initial.chatOwnerGeneration)
  h.updateSessionId(id, SOURCE)
  assert.equal((await tab()).chatOwnerGeneration, initial.chatOwnerGeneration, 'first discovery')
  h.updateSessionId(id, FORK)
  const switched = (await tab()).chatOwnerGeneration
  assert.ok(switched && switched !== initial.chatOwnerGeneration)
  h.updateSessionId(id, SOURCE)
  const returned = (await tab()).chatOwnerGeneration
  assert.ok(returned && returned !== switched && returned !== initial.chatOwnerGeneration, 'A to B to A')
  await assert.rejects(h.request('desktop:session-chat-action', id, {
    type: 'start', text: 'stale', startId: 'request', ownerGeneration: initial.chatOwnerGeneration,
  }), /session changed/)
  assert.deepEqual((await h.request('desktop:get-state')).sessionChats, [])
  await h.request('desktop:restart-tab', id)
  const restarted = await tab()
  assert.ok(restarted.chatOwnerGeneration && restarted.chatOwnerGeneration !== returned)
  await h.request('desktop:unload-tab', id)
  assert.equal((await tab()).chatOwnerGeneration, undefined)
}))

test('pop-out transfers terminal ownership, focuses one window, and docks without stopping the CLI', async () => fixture(async (harness, directory) => {
  const profile = createWorkspaceProfile(directory)
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), notifications: false, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  harness.createTestWindow()
  const initial = await harness.createMain()
  const id = initial.activeTabId!
  harness.spawns[0]!.emitData('before move\r\n')
  const detached = await harness.request('desktop:pop-out-tab', id)
  assert.deepEqual(detached.poppedOutTabIds, [id])
  const window = harness.windowFor(id)
  await harness.request('desktop:pop-out-tab', id)
  assert.equal(harness.windowFor(id), window)
  const focusCount = window.focused
  await harness.request('desktop:activate-tab', id)
  assert.equal(window.focused, focusCount + 1)
  assert.equal((await harness.requestIn(id, 'desktop:get-state')).windowSessionId, id)
  await harness.request('desktop:write-tab', id, 'stale main input')
  await harness.request('desktop:resize-tab', id, 10, 10)
  assert.deepEqual(harness.spawns[0]!.written, [])
  assert.deepEqual(harness.spawns[0]!.resized, [])
  await harness.requestIn(id, 'desktop:write-tab', id, 'popout input')
  await harness.requestIn(id, 'desktop:resize-tab', id, 123, 45)
  assert.deepEqual(harness.spawns[0]!.written, ['popout input'])
  assert.deepEqual(harness.spawns[0]!.resized, [[123, 45]])
  const previousMainMessages = harness.windowFor().messages.length
  harness.spawns[0]!.emitData('during move\r\n')
  assert.equal(harness.windowFor().messages.length, previousMainMessages)
  assert.ok(window.messages.some(message => message.channel === 'desktop:tab-output' && message.payload.data.includes('during move')))
  assert.match(await harness.requestIn(id, 'desktop:get-tab-backlog', id), /before move[\s\S]*during move/)
  const replay = await harness.requestIn(id, 'desktop:get-tab-snapshot', id)
  const output = window.messages.find(message => message.channel === 'desktop:tab-output')!
  assert.equal(replay.sequence, output.payload.sequence)
  assert.match(replay.data, /during move/)
  await harness.request('desktop:rename-tab', id, 'Renamed pop-out')
  assert.match(window.title, /Renamed pop-out/)
  window.close()
  assert.deepEqual((await harness.request('desktop:get-state')).poppedOutTabIds, [])
  assert.equal(harness.spawns.length, 1)
  assert.equal(harness.spawns[0]!.stopped, false)
  await harness.request('desktop:write-tab', id, 'back in main')
  assert.deepEqual(harness.spawns[0]!.written, ['popout input', 'back in main'])
  await harness.request('desktop:pop-out-tab', id)
  const quitCalls = harness.quitCalls()
  harness.windowFor().close()
  assert.equal(harness.quitCalls(), quitCalls + 1, 'closing main with auxiliary windows still requests app quit')
}))

test('storage inspection stays available in a visible session window with the launcher minimized', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const id = (await h.createMain()).activeTabId!
  Object.assign(h.windowFor(), { isMinimized: () => true })
  assert.equal(h.gitShouldPause(), false)
  Object.assign(h.windowFor(id), { isMinimized: () => true })
  assert.equal(h.gitShouldPause(), true)
}))

test('document focus and New session reselect the workspace even when the launcher retained the tab ID', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  const empty = createWorkspaceProfile(join(directory, 'empty'))
  await mkdir(empty.path!)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile, empty], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const id = (await h.createMain()).activeTabId!
  h.setUnresolvedCopilot()
  const selectEmpty = async () => {
    const state = await h.request('desktop:activate-profile', empty.id)
    assert.equal(state.activeProfileId, empty.id)
    assert.equal(state.activeTabId, id)
  }
  await selectEmpty()
  h.windowFor(id).emit('focus')
  assert.equal((await h.request('desktop:get-state')).activeProfileId, profile.id)
  await selectEmpty()
  await h.requestIn(id, 'desktop:new-session-from-window')
  assert.equal((await h.request('desktop:get-state')).activeProfileId, profile.id)
  assert.ok(h.windowFor().messages.some(message => message.channel === 'desktop:new-session-request'))
}))

test('document focus ignores a tab removed during its archive write', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const { id } = await savedUpdateTab(h, directory)
  const window = h.windowFor(id)
  const active = (await h.createMain()).activeTabId
  await h.flushConfig()
  const refreshes = h.observeGitRefresh()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => {
    h.holdDesktopConfigWrite(config => !!(config.sessionArchive as { closed?: unknown[] })?.closed?.length, () => held, resolve)
  })
  const close = h.request('desktop:close-tab', id)
  try {
    await Promise.race([started, close])
    assert.equal(window.destroyed, false)
    // The renderer snapshot isn't published until after the save.
    assert.equal(h.hasLiveTab(id), false)
    refreshes.length = 0
    window.emit('focus')
    assert.deepEqual(refreshes, [])
    assert.equal((await h.request('desktop:get-state')).activeTabId, active)
  } finally {
    release()
    await close
  }
  assert.equal(window.destroyed, true)
}))

test('document focus waits for a pending close and recovers after a Git veto', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const id = (await h.createMain()).activeTabId!
  const window = h.windowFor(id)
  await h.requestIn(id, 'desktop:tools-action', profile.id, { type: 'add', kind: 'git' })
  const active = (await h.createMain()).activeTabId
  const git = h.simulateDocumentGit()
  const refreshes = h.observeGitRefresh()
  Object.assign(window.webContents, { isLoading: () => false })
  window.emit('close', { preventDefault() {} })
  const flush = window.messages.find(m => m.channel === 'desktop:tool-window-flush')
  assert.ok(flush)
  h.focusDocument(id)
  assert.deepEqual(refreshes, [])
  assert.equal((await h.request('desktop:get-state')).activeTabId, active)
  git.writing = true
  await h.requestIn(id, 'desktop:tool-window-flushed', flush.payload)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(window.destroyed, false)
  assert.equal((await h.request('desktop:get-state')).activeTabId, id)
  assert.deepEqual(refreshes, [profile.id])
  git.writing = false
}))

test('Resolve with Copilot uses the Git document owner even when another session is active', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const first = (await h.createMain()).activeTabId!
  const other = (await h.createMain()).activeTabId!
  h.mockDocumentRepo(first)
  h.spawns[0]!.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  const resolve = (sender: string, project = profile.id) => h.requestIn(sender, 'desktop:git-resolve', project, 'repo-1', first, 'Resolve conflicts')
  assert.equal((await resolve(other)).result, 'refused')
  assert.equal((await resolve(first, '0123456789abcdef')).result, 'refused')
  assert.deepEqual(h.spawns[0]!.written, [])
  assert.equal((await resolve(first)).result, 'sent')
  assert.match(h.spawns[0]!.written.join(''), /Resolve conflicts/)
  assert.deepEqual(h.spawns[1]!.written, [])
  assert.equal((await h.request('desktop:get-state')).activeTabId, other)
}))

test('document captions follow the owning workspace and session across activation and renames', async () => fixture(async (h, directory) => {
  const a = { ...createWorkspaceProfile(directory), name: 'Workspace A' }
  const b = { ...createWorkspaceProfile(join(directory, 'second')), name: 'Workspace B' }
  await mkdir(b.path)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, reviewerEntries: [], profiles: [a, b], activeProfileId: a.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  const first = (await h.createMain()).activeTabId!
  const left = h.windowFor(first)
  assert.equal(left.initialTitle, 'Workspace A — Copilot CLI Desktop', 'the default title already names the workspace')
  await h.request('desktop:rename-tab', first, 'Review changes')
  const second = (await h.request('desktop:create-tab', null, b.id, 'Review changes')).activeTabId!
  const right = h.windowFor(second)
  assert.equal(right.initialTitle, 'Workspace B - Review changes — Copilot CLI Desktop')
  assert.equal(left.title, 'Workspace A - Review changes — Copilot CLI Desktop')
  await h.request('desktop:activate-profile', a.id)
  assert.equal(right.title, 'Workspace B - Review changes — Copilot CLI Desktop')
  await h.requestSettings('desktop-settings:update-workspace-profile', b.id, 'Renamed', b.permissionPreset, b.defaultResumeMode, b.launch, undefined)
  assert.equal(right.title, 'Renamed - Review changes — Copilot CLI Desktop')
  assert.equal(left.title, 'Workspace A - Review changes — Copilot CLI Desktop')
}))

test('document captions omit a blank workspace name', async () => fixture(async (h, directory) => {
  const profile = { ...createWorkspaceProfile(directory), name: '  ' }
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  const id = (await h.request('desktop:create-tab', null, profile.id, 'Review changes')).activeTabId!
  assert.equal(h.windowFor(id).title, 'Review changes — Copilot CLI Desktop')
}))

test('document mode switches live windows, keeps closed documents unowned and preserves processes', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const first = (await h.createMain()).activeTabId!
  const mode = (multipleDocuments: unknown) => h.requestSettings('desktop-settings:update-preferences', { multipleDocuments })
  await assert.rejects(mode('yes'), /Invalid desktop preferences/)
  assert.equal((await h.request('desktop:get-state')).multipleDocuments, false)
  await h.request('desktop:rename-tab', first, 'Review changes')
  await h.request('desktop:pop-out-tab', first)
  const popout = h.windowFor(first)
  // Finish the mock's asynchronous load before simulating a page still loading during the switch.
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(popout.title, 'Review changes — Copilot CLI Desktop')
  const url = popout.url
  popout.url = ''
  const messages = popout.messages.length
  await mode(true)
  assert.equal(h.windowFor(first), popout, 'switching adopts an existing pop-out')
  assert.equal(popout.title, `${profile.name} - Review changes — Copilot CLI Desktop`)
  assert.ok(!popout.messages.slice(messages).some(message => message.channel === 'desktop:state-changed'), 'no state sent before the shell loads')
  popout.url = url
  await h.flushConfig()
  const path = join(directory, 'desktop.json')
  const saved = await readFile(path, 'utf8')
  await rm(path)
  await mkdir(path)
  await assert.rejects(mode(false))
  assert.equal((await h.requestSettings('desktop-settings:get') as { multipleDocuments: boolean }).multipleDocuments, true)
  assert.equal((await h.request('desktop:get-state')).multipleDocuments, true)
  assert.equal(h.windowFor(first), popout, 'a failed save leaves window ownership alone')
  await rm(path, { recursive: true })
  await writeFile(path, saved)
  const second = (await h.createMain()).activeTabId!
  assert.deepEqual((await h.request('desktop:get-state')).poppedOutTabIds, [first, second])
  const a = h.windowFor(first)
  a.close()
  h.spawns[0]!.emitData('still running')
  await h.request('desktop:write-tab', first, 'stale input')
  assert.deepEqual(h.spawns[0]!.written, [])
  assert.deepEqual((await h.request('desktop:get-state')).poppedOutTabIds, [second])
  await h.request('desktop:activate-tab', first)
  assert.notEqual(h.windowFor(first), a)
  assert.match(await h.requestIn(first, 'desktop:get-tab-backlog', first), /still running/)
  await assert.rejects(async () => h.requestIn(second, 'desktop:get-tab-snapshot', first), /another window/)
  await assert.rejects(async () => h.requestIn(second, 'desktop:dock-tab', first), /another window/)
  await assert.rejects(async () => h.requestIn(second, 'desktop:restart-tab', first), /another window/)
  await h.requestIn(second, 'desktop:write-tab', first, 'sibling input')
  await h.requestIn(first, 'desktop:write-tab', first, 'owned')
  assert.deepEqual(h.spawns[0]!.written, ['owned'])
  h.windowFor(first).webContents.emit('render-process-gone')
  assert.deepEqual((await h.request('desktop:get-state')).poppedOutTabIds, [second])
  await mode(false)
  assert.deepEqual((await h.request('desktop:get-state')).poppedOutTabIds, [])
  assert.equal(h.spawns.length, 2)
  assert.ok(h.spawns.every(spawn => !spawn.stopped))
  await h.request('desktop:write-tab', first, 'docked')
  assert.deepEqual(h.spawns[0]!.written, ['owned', 'docked'])
  assert.equal((await h.request('desktop:get-state')).activeProfileId, profile.id)
}))

test('a newly loaded document never steals focus back after a different selection or explicit show', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const first = h.windowFor((await h.createMain()).activeTabId!)
  const second = h.windowFor((await h.createMain()).activeTabId!)
  const calls = trackStartup(first)
  Object.assign(first, { showInactive: () => calls.push('inactive') })
  first.webContents.emit('did-finish-load')
  first.emit('ready-to-show')
  assert.deepEqual(calls, ['inactive'])
  const explicit = trackStartup(second)
  second.emit('show')
  second.webContents.emit('did-finish-load')
  second.emit('ready-to-show')
  assert.deepEqual(explicit, [])
}))

test('document reviewers follow only their host window through focus, close, replay and mode changes', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const host = (await h.createMain()).activeTabId!
  const other = (await h.createMain()).activeTabId!
  const reviewer = await h.addBackgroundReviewer(profile.id, host)
  const pty = h.spawns.at(-1)!
  const mode = (multipleDocuments: boolean) => h.requestSettings('desktop-settings:update-preferences', { multipleDocuments })
  const peek = async (id: string) => (await h.requestIn(id, 'desktop:get-state')).windowPeek
  const change = (action: string) => h.requestIn(host, 'desktop:document-peek', reviewer, action)
  pty.emitData('before transfer')
  await h.request('desktop:activate-tab', reviewer)
  await mode(true)
  assert.equal((await h.request('desktop:get-state')).windowPeek, null)
  assert.equal(await peek(host), null)
  const first = h.windowFor(host)
  h.refreshAppMenu()
  h.focusDocument(host)
  assert.equal(h.sessionIsFocused(host), true)
  assert.equal(h.sessionIsFocused(reviewer), false, 'hidden reviewers still need notifications')
  await h.request('desktop:write-tab', reviewer, 'stale')
  await h.requestIn(other, 'desktop:write-tab', reviewer, 'sibling')
  await h.requestIn(other, 'desktop:resize-tab', reviewer, 8, 8)
  await assert.rejects(async () => h.request('desktop:get-tab-backlog', reviewer), /another window/)
  await assert.rejects(async () => h.requestIn(other, 'desktop:get-tab-snapshot', reviewer), /another window/)
  await assert.rejects(async () => h.requestIn(other, 'desktop:close-tab', reviewer), /another window/)
  await assert.rejects(async () => h.requestIn(other, 'desktop:document-peek', reviewer, 'show'), /unavailable/)
  await assert.rejects(async () => h.request('desktop:document-peek', reviewer, 'show'), /unavailable/)
  await change('show')
  assert.equal(h.sessionIsFocused(reviewer), true)
  assert.equal(h.sessionIsFocused(host), false)
  h.focusDocument(other)
  h.focusDocument(host)
  assert.equal(h.sessionIsFocused(reviewer), true, 'raising a window retains its current pane')
  await h.request('desktop:activate-tab', host)
  assert.equal(h.sessionIsFocused(reviewer), false, 'explicitly selecting the host returns the keyboard to it')
  assert.equal(h.sessionIsFocused(host), true)
  assert.partialDeepStrictEqual(await peek(host), { tabId: reviewer, focused: false })
  await change('focus')
  await change('blur')
  assert.partialDeepStrictEqual(await peek(host), { tabId: reviewer, focused: false })
  assert.equal(h.sessionIsFocused(reviewer), false)
  assert.equal(h.sessionIsFocused(host), true)
  await change('focus')
  const file = (h.windowFor().menu as { label: string; submenu: { label: string; enabled: boolean; click(): void }[] }[]).find(menu => menu.label === 'File')!
  assert.equal(file.submenu.find(item => item.label === 'Restart Active Session')!.enabled, false)
  file.submenu.find(item => item.label === 'Close Session Tab')!.click()
  assert.equal(first.destroyed, false)
  assert.equal(await peek(host), null)
  h.focusDocument(other)
  const focused = first.focused
  const selected = await h.request('desktop:activate-tab', reviewer)
  assert.equal(selected.activeTabId, host)
  assert.ok(first.focused > focused)
  assert.partialDeepStrictEqual(await peek(host), { tabId: reviewer, focused: true })
  assert.equal(await peek(other), null)
  await h.requestIn(host, 'desktop:write-tab', reviewer, 'owner')
  await h.requestIn(host, 'desktop:resize-tab', reviewer, 96, 28)
  assert.deepEqual(pty.written, ['owner'])
  assert.deepEqual(pty.resized, [[96, 28]])
  pty.emitData('owner output')
  const gotOutput = (id?: string) => h.windowFor(id).messages.some(message => message.channel === 'desktop:tab-output' && message.payload.data.includes('owner output'))
  assert.ok(gotOutput(host))
  assert.ok(!gotOutput() && !gotOutput(other))
  first.close()
  pty.emitData('while closed')
  await assert.rejects(async () => h.request('desktop:get-tab-snapshot', reviewer), /another window/)
  await h.request('desktop:activate-tab', reviewer)
  const reopened = h.windowFor(host)
  assert.notEqual(reopened, first)
  const reveal = trackStartup(reopened)
  reopened.webContents.emit('did-finish-load')
  const expected = ['restore', 'show', 'focus']
  assert.deepEqual(reveal, process.platform === 'linux' ? expected : [], 'a hidden Linux document can load without a first paint')
  reopened.emit('ready-to-show')
  assert.deepEqual(reveal, expected, 'only one reveal even when both events arrive')
  assert.partialDeepStrictEqual(await peek(host), { tabId: reviewer, focused: true }, 'initial state carries activation, even before the renderer subscribed')
  assert.match((await h.requestIn(host, 'desktop:get-tab-snapshot', reviewer)).data, /before transfer.*owner output.*while closed/)
  h.windowFor(host).webContents.emit('render-process-gone')
  await h.request('desktop:activate-tab', host)
  assert.equal(await peek(host), null, 'a crash drops the peek')
  await change('show')
  await mode(false)
  assert.equal((await h.request('desktop:get-state')).windowPeek, null)
  assert.match((await h.request<{ data: string }>('desktop:get-tab-snapshot', reviewer)).data, /while closed/)
  await mode(true)
  assert.equal(await peek(host), null)
  await change('show')
  await h.requestIn(host, 'desktop:close-tab', reviewer)
  assert.equal(await peek(host), null)
  assert.equal(pty.stopped, true)
  assert.equal(h.spawns[0]!.stopped, false)
}))

test('a document can participate in a launcher meeting without controlling its hidden reviewers', async () => fixture(async (h, directory) => {
  const repo = join(directory, 'meeting')
  await mkdir(repo)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('commit', '--allow-empty', '-qm', 'initial')
  const { profile, capabilities } = configure(h, repo)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const tab = (await h.createMain()).activeTabId!
  const run = await h.setupHiddenMeetingReviewerForTest({ profileId: profile.id, projectPath: repo, commit: git('rev-parse', 'HEAD') })
  const action = (op: string, target?: string) => h.requestIn(tab, 'desktop:meeting-action', run.meetingId, op, target)
  await assert.rejects(async () => action('stop'), /unavailable/)
  await h.request('desktop:meeting-action', run.meetingId, 'join', tab)
  const view = (await h.request('desktop:get-state')).meetings!.find(m => m.id === run.meetingId)!
  assert.deepEqual(view.reviewerGuestIds, [run.guestSeatId])
  await assert.rejects(async () => action('remove', run.guestSeatId), /Reviewer controls/)
  await assert.rejects(async () => h.requestIn(tab, 'desktop:temp-reviewer-action', run.groupId, 'stop'), /Reviewer controls/)
  await h.request('desktop:temp-reviewer-action', run.groupId, 'stop')
  await action('stop')
  await h.requestIn(tab, 'desktop:hide-strip-items', { meetings: [run.meetingId] })
  assert.ok(!(await h.request('desktop:get-state')).tempReviewerGroups?.some(group => group.id === run.groupId))
}))

test('standalone reviewer peeks remain in the launcher and do not compete with document peeks', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const lone = await h.addBackgroundReviewer(profile.id, null)
  await h.request('desktop:activate-tab', lone)
  const host = (await h.createMain()).activeTabId!
  const first = await h.addBackgroundReviewer(profile.id, host)
  const next = await h.addBackgroundReviewer(profile.id, host)
  await h.requestIn(host, 'desktop:document-peek', first, 'show')
  await h.requestIn(host, 'desktop:document-peek', next, 'show')
  await h.requestIn(host, 'desktop:document-peek', first, 'hide')
  assert.equal((await h.requestIn(host, 'desktop:get-state')).windowPeek.tabId, next)
  assert.equal((await h.request('desktop:get-state')).windowPeek?.tabId, lone)
  await assert.rejects(async () => h.requestIn(host, 'desktop:get-tab-backlog', lone), /another window/)
  await h.request('desktop:write-tab', lone, 'launcher')
  assert.deepEqual(h.spawns[0]!.written, ['launcher'])
  await h.request('desktop:document-peek', lone, 'hide')
  assert.equal((await h.request('desktop:get-state')).windowPeek, null)
  assert.equal((await h.requestIn(host, 'desktop:get-state')).windowPeek.tabId, next)
}))

test('failed launches remove their document windows and leave existing sessions alone', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  h.mockOtherCliSideChat()
  const first = (await h.createMain()).activeTabId!
  const original = h.windowFor(first)
  for (const options of [undefined, { cli: 'codex' }]) {
    let failed!: ReturnType<typeof h.windowFor>
    h.setNextSpawn(async () => {
      const state = await h.request('desktop:get-state')
      assert.notEqual(state.activeTabId, first)
      failed = h.windowFor(state.activeTabId!)
      assert.equal(failed.destroyed, false)
      throw new Error('simulated launch failure')
    })
    await assert.rejects(h.request('desktop:create-tab', 'new', profile.id, undefined, options), /simulated launch failure/)
    assert.equal(failed.destroyed, true)
    const state = await h.request('desktop:get-state')
    assert.deepEqual(state.poppedOutTabIds, [first])
    assert.deepEqual(state.tabs.map(tab => tab.id), [first])
    assert.equal(h.windowFor(first), original)
    assert.equal(original.destroyed, false)
  }
}))

test('document windows protect Git writes during close, promote, mode switch and unload', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const id = (await h.createMain()).activeTabId!
  const window = h.windowFor(id)
  const action = (request: unknown) => h.requestIn(id, 'desktop:tools-action', profile.id, request)
  const git = (await action({ type: 'add', kind: 'git' })).projects[0].activeId
  const write = h.simulateDocumentGit()
  write.writing = true
  window.emit('close', { preventDefault() {} })
  assert.ok(window.messages.some(message => message.channel === 'desktop:tool-window-notice' && /Git operation/.test(message.payload)))
  await assert.rejects(action({ type: 'promote', id: git }), /Git operation/)
  await assert.rejects(h.requestSettings('desktop-settings:update-preferences', { multipleDocuments: false }), /Git operation/)
  await assert.rejects(h.request('desktop:unload-tab', id), /Git operation/)
  await assert.rejects(h.requestIn(id, 'desktop:unload-tab', id), /Git operation/)
  assert.deepEqual(write.flushes, [])
  write.writing = false
  write.writeDuringFlush = true
  await assert.rejects(h.request('desktop:unload-tab', id), /Git operation/)
  assert.equal(h.spawns[0]!.stopped, false)
  assert.equal(h.windowFor(id), window)
  h.spawns[0]!.emitData('still live after refusal')
  assert.ok(window.messages.some(m => m.channel === 'desktop:tab-output' && m.payload.data === 'still live after refusal'))
  write.writing = write.writeDuringFlush = false
  await h.request('desktop:unload-tab', id)
  assert.deepEqual(write.flushes, [id, id])
  assert.equal(window.destroyed, true)
}))

test('a document window puts its own session to sleep, saving its Git draft and leaving other windows open', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const id = (await h.createMain()).activeTabId!
  const other = (await h.createMain()).activeTabId!
  const window = h.windowFor(id), otherWindow = h.windowFor(other)
  await h.requestIn(id, 'desktop:tools-action', profile.id, { type: 'add', kind: 'git' })
  const write = h.simulateDocumentGit()
  await assert.rejects(async () => h.requestIn(other, 'desktop:unload-tab', id), /another window/)
  assert.equal(h.spawns[0]!.stopped, false)
  assert.equal(window.destroyed, false)
  await h.requestIn(id, 'desktop:unload-tab', id)
  assert.deepEqual(write.flushes, [id])
  assert.equal((await h.request('desktop:get-state')).tabs.find(tab => tab.id === id)?.status, 'dormant')
  assert.equal(h.spawns[0]!.stopped, true)
  assert.equal(window.destroyed, true)
  assert.equal(h.spawns[1]!.stopped, false)
  assert.equal(otherWindow.destroyed, false)
  // Selecting it opens its window again without starting the CLI.
  assert.deepEqual((await h.request('desktop:activate-tab', id)).poppedOutTabIds?.toSorted(), [id, other].toSorted())
  assert.equal(h.spawns.length, 2)
}))

test('a focused launcher does not own the CLI or suppress notifications for a closed document', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const id = (await h.createMain()).activeTabId!
  h.windowFor(id).close()
  Object.assign(h.windowFor(), { isFocused: () => true })
  await assert.rejects(h.request('desktop:codex-terminal-access', id, true), /Invalid terminal access target/)
  await exitAndWaitForCompletionNotice(h, 0, 'closed document session notifies while the launcher has focus')
}))

test('document panels isolate same-project sessions, browser connections and background workspaces', async () => fixture(async (h, directory) => {
  const profile = createWorkspaceProfile(directory)
  const other = join(directory, 'other')
  await mkdir(other)
  const next = createWorkspaceProfile(other)
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), multipleDocuments: true, profiles: [profile, next], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const a = (await h.createMain()).activeTabId!
  assert.deepEqual((await h.request('desktop:get-state')).poppedOutTabIds, [], 'background launch')
  h.windowFor().emit('show')
  const b = (await h.createMain()).activeTabId!
  const action = (id: string, request: unknown) => h.requestIn(id, 'desktop:tools-action', profile.id, request)
  const shared = (await h.request<any>('desktop:tools-action', profile.id, { type: 'add', kind: 'browser' })).projects[0].tabs[0]
  const first = await action(a, { type: 'add', kind: 'browser' })
  const own = first.projects[0].tabs[0]
  assert.ok(!own.detached, 'document browser docks in its session panel')
  assert.notEqual(own.pageId, shared.pageId)
  assert.equal(first.connections[0].pageId, own.pageId)
  await h.requestIn(a, 'desktop:browser-navigate', own.resource, 'https://session-a.example/')
  assert.equal((await h.requestIn(a, 'desktop:browser-state', own.resource)).url, 'https://session-a.example/')
  await assert.rejects(async () => h.requestIn(b, 'desktop:browser-state', own.resource), /another window/)
  await assert.rejects(async () => h.request('desktop:browser-state', own.resource), /session window/)
  const popped = await action(a, { type: 'pop-out', id: own.id })
  assert.equal(popped.projects[0].tabs[0].detached, true)
  const returned = await action(a, { type: 'return', id: own.id })
  assert.equal(returned.projects[0].tabs[0].detached, false)
  assert.equal(returned.projects[0].activeId, own.id)
  assert.equal(returned.projects[0].visible, true)
  const another = await action(a, { type: 'add', kind: 'browser' })
  assert.equal(another.connections[0].pageId, another.projects[0].tabs[1].pageId)
  assert.equal((await action(a, { type: 'select', id: own.id })).connections[0].pageId, own.pageId)
  // Promoting a docked browser tab from a document window into an empty launcher syncs the launcher's active page
  // and ignores a late unmount bounds(null) from the old document window.
  await h.request('desktop:tools-state')
  await h.request('desktop:tools-action', profile.id, { type: 'close', id: shared.id })
  await h.requestIn(a, 'desktop:browser-bounds', own.resource, { x: 10, y: 20, width: 400, height: 500 })
  await action(a, { type: 'promote', id: own.id })
  await h.request('desktop:browser-bounds', own.resource, { x: 30, y: 40, width: 600, height: 700 })
  assert.deepEqual(h.browserBounds(), { x: 30, y: 40, width: 600, height: 700 })
  await h.requestIn(a, 'desktop:browser-bounds', own.resource, null)
  assert.deepEqual(h.browserBounds(), { x: 30, y: 40, width: 600, height: 700 }, 'late document unmount null bounds must not clear launcher bounds')
  assert.equal((await h.request<any>('desktop:browser-state', own.resource)).url, 'https://session-a.example/')
  const second = await action(b, { type: 'add', kind: 'git' })
  assert.equal(second.connections[0].pageId, null)
  assert.deepEqual(second.projects[0].tabs.map((tab: { kind: string }) => tab.kind), ['git'])
  await assert.rejects(action(b, { type: 'close', id: another.projects[0].tabs[1].id }), /unavailable/)
  await assert.rejects(action(a, { type: 'select', id: own.id }), /unavailable/)
  const folder = (await action(a, { type: 'add', kind: 'folder' })).projects[0]
  const folderRevision = () => h.folderRevision(profile.id, folder.activeId, folder.ownerId)
  const before = folderRevision()
  await action(b, { type: 'visible', visible: false })
  await action(b, { type: 'width', width: 631 })
  assert.equal((await h.requestIn(a, 'desktop:tools-state')).projects[0].width, folder.width)
  assert.equal((await h.requestIn(b, 'desktop:tools-state')).projects[0].width, 631)
  const c = (await h.request('desktop:create-tab', null, next.id)).activeTabId!
  await assert.rejects(action(c, { type: 'add', kind: 'git' }), /another window/)
  assert.equal(folderRevision(), before, 'another window does not cancel this file lookup')
  await action(a, { type: 'cancel-folder-open', id: folder.activeId })
  assert.notEqual(folderRevision(), before)
  await action(a, { type: 'add', kind: 'folder' })
  assert.equal((await h.requestIn(b, 'desktop:tools-state')).projects[0].activeId, second.projects[0].activeId)
  assert.equal((await h.request('desktop:get-state')).activeProfileId, next.id)
  await h.request('desktop:unload-tab', c)
  assert.deepEqual((await h.request('desktop:get-state')).poppedOutTabIds, [a, b])
  await h.request('desktop:restart-tab', c)
  assert.deepEqual((await h.request('desktop:get-state')).poppedOutTabIds, [a, b, c])
}))

test('multiple pop-outs isolate input and survive sibling close, restart, and renderer crash', async () => fixture(async (harness, directory) => {
  const profile = createWorkspaceProfile(directory)
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), notifications: false, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  harness.createTestWindow()
  const first = (await harness.createMain()).activeTabId!
  const second = (await harness.createMain()).activeTabId!
  await harness.request('desktop:pop-out-tab', first)
  await harness.request('desktop:pop-out-tab', second)
  const firstWindow = harness.windowFor(first)
  const secondWindow = harness.windowFor(second)
  await harness.requestIn(first, 'desktop:write-tab', second, 'wrong session')
  assert.deepEqual(harness.spawns[1]!.written, [])
  await harness.requestIn(second, 'desktop:restart-tab', second)
  assert.equal(harness.windowFor(second), secondWindow)
  assert.equal(harness.spawns[1]!.stopped, true)
  assert.equal(harness.spawns[2]!.stopped, false)
  await harness.request('desktop:close-tab', first)
  assert.equal(firstWindow.destroyed, true)
  assert.equal(secondWindow.destroyed, false)
  assert.deepEqual((await harness.request('desktop:get-state')).poppedOutTabIds, [second])
  secondWindow.webContents.emit('render-process-gone')
  assert.deepEqual((await harness.request('desktop:get-state')).poppedOutTabIds, [])
  assert.equal(harness.spawns[2]!.stopped, false)
  await assert.rejects(async () => harness.request('desktop:pop-out-tab', first), /Unknown session/)
  await harness.request('desktop:pop-out-tab', second)
  const beforeQuit = harness.windowFor(second)
  harness.beginQuit()
  beforeQuit.close()
  await harness.flushConfig()
  assert.ok(harness.spawns.every(spawn => spawn.stopped))
  await assert.rejects(async () => harness.request('desktop:pop-out-tab', second), /shutting down/)
}))

test('idle pop-outs retain their title, stay menu-free, and focus on workspace activation', async () => fixture(async (harness, directory) => {
  const first = createWorkspaceProfile(directory)
  const secondPath = join(directory, 'second'); await mkdir(secondPath)
  const second = createWorkspaceProfile(secondPath)
  harness.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), notifications: false, profiles: [first, second], activeProfileId: first.id }, EMPTY_COPILOT_CAPABILITIES)
  harness.createTestWindow()
  harness.refreshAppMenu()
  const firstId = (await harness.createMain()).activeTabId!
  await harness.request('desktop:rename-tab', firstId, 'Idle session title')
  await harness.request('desktop:pop-out-tab', firstId)
  const popout = harness.windowFor(firstId)
  // Flush the mocked page load, which applies the HTML title unless prevented.
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(popout.title, 'Idle session title — Copilot CLI Desktop')
  assert.equal(popout.menu, null)
  harness.refreshAppMenu()
  assert.ok(harness.windowFor().menu)
  assert.equal(popout.menu, null, 'global menu rebuilding must not restore pop-out accelerators')
  const other = await harness.request('desktop:create-tab', null, second.id)
  const raised = await harness.request('desktop:activate-tab', firstId)
  assert.equal(raised.activeProfileId, second.id, 'raising a detached window keeps the main workspace')
  assert.equal(raised.activeTabId, other.activeTabId)
  const previousFocus = popout.focused
  const switched = await harness.request('desktop:activate-profile', first.id)
  assert.equal(popout.focused, previousFocus + 1)
  assert.equal(switched.activeProfileId, first.id)
  assert.equal(switched.activeTabId, firstId)
  assert.equal(popout.menu, null)
  assert.equal(harness.spawns.length, 2)
  assert.ok(harness.spawns.every(spawn => !spawn.stopped))
}))

test('side chat focus and raising a detached session preserve the main panel', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  harness.createTestWindow()
  const first = (await harness.createMain()).activeTabId!
  const tools = await harness.request<any>('desktop:tools-action', profile.id, { type: 'add', kind: 'new' })
  const tabId = tools.projects[0].activeId
  await harness.createSide(profile, first)
  assert.equal((await harness.request<any>('desktop:tools-state')).projects[0].activeId, tabId)
  const second = (await harness.createMain()).activeTabId!
  await harness.request('desktop:pop-out-tab', second)
  await harness.request('desktop:activate-tab', first)
  await harness.request('desktop:activate-tab', second)
  assert.equal((await harness.request<any>('desktop:tools-state')).projects[0].activeId, tabId)
}))
