import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  appendFile,
  mkdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import {
  dirname,
  join,
} from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import { detectApprovalPrompt } from './approval-heuristic.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
} from './desktop-config.js'
import type { WorkspaceProfile } from './types.js'
import { findGitForTests } from './fixtures/git-fixture.js'
import type { MeetingResponse } from './meeting-session.js'
import {
  fixture,
  FORK,
  type Harness,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  passTime,
  pause,
  SOURCE,
  waitFor,
} from './main-lifecycle.helpers.suite.js'

test('local Session Chat refreshes choices and refuses stale or blocked picks before starting', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  const host = await h.createMain()
  const id = host.activeTabId!
  const start = (options: object) => h.request('desktop:session-chat-action', id, { type: 'start', text: 'Question', ...options })
  const save = (model: string) => h.requestSettings('desktop-settings:update-preferences', {
    reviewerEntries: [{ id: 'first', cli: 'claude' }, { id: 'second', cli: 'codex', model }],
  })
  await save('initial')
  const old = (await h.request('desktop:get-state')).sessionChatReviewers![1]!
  const before = h.windowFor().messages.length
  await save('updated')
  const update = h.windowFor().messages.slice(before).findLast(m => m.channel === 'desktop:state-changed')
  const selected = (update?.payload as typeof host)?.sessionChatReviewers?.[1]
  assert.ok(selected && selected.label.includes('updated'))
  for (const reviewerKey of [old.key, '', null, undefined, 1, { cli: 'codex' }]) {
    await assert.rejects(start({ reviewerKey }), /reviewer/i)
  }
  await h.requestSettings('desktop-settings:update-preferences', { disabledClis: ['claude'] })
  await assert.rejects(start({ reviewerKey: selected.key }), /disabled/)
  assert.deepEqual((await h.request('desktop:get-state')).sessionChats, [])
  await h.requestSettings('desktop-settings:update-preferences', { disabledClis: [] })
  for (const options of [{ reviewerKey: selected.key }, {}]) {
    await start(options)
    const chat = (await h.request('desktop:get-state')).sessionChats![0]!
    const seats = await waitFor(async () => (await h.request('desktop:get-state')).tempReviewerGroups
      ?.find(group => group.meetingId === chat.id)?.seats, Boolean, 'local Chat seats')
    assert.equal(seats?.length, 'reviewerKey' in options ? 1 : 2)
    assert.match(seats!.at(-1)!.label, /updated/)
    await h.request('desktop:session-chat-action', id, { type: 'stop', chatId: chat.id })
  }
}))

test('meeting start reads pending explicit requests after resume and repeated requests in the same tab', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const path = join(directory, 'session-state', SOURCE, 'events.jsonl')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, line('session.start', {}) + line('user.message', { content: 'PRIVATE old meeting request', interactionId: 'old' }))
  profile.tabs = [{ title: 'Resumed', lastSessionId: SOURCE }]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  const tabId = (await harness.request('desktop:get-state')).activeTabId!
  const history = await harness.meetingCommand(tabId, 'start')
  assert.equal(history.ok, false, 'historical requests never authorize starts')
  assert.match(history.message, /no active user turn observed/)
  const diagnostic = JSON.parse(history.message.split('\nDiagnostics: ')[1]!)
  assert.equal(diagnostic.tabId, tabId)
  assert.equal(diagnostic.monitor.sessionId, SOURCE)
  assert.equal(diagnostic.monitor.logPath, path)
  assert.equal(diagnostic.live, false)
  assert.equal(diagnostic.currentInteractionId, null)
  assert.doesNotMatch(history.message, /PRIVATE/)

  for (const interactionId of ['first', 'again']) {
    // No output notification or timer: the command itself must read the newly appended request.
    await appendFile(path, line('user.message', { content: 'try to start the meeting again', interactionId })
      + line('assistant.turn_start', { turnId: interactionId })
      + line('assistant.message', { interactionId, content: '', toolRequests: [{ id: 'helper' }] })
      + line('assistant.turn_end', { turnId: interactionId }))
    const started = await harness.meetingCommand(tabId, 'start')
    assert.equal(started.ok, true, started.message)
    assert.match(started.message, /Meeting [A-Z0-9]+ is open/)
    await harness.meetingCommand(tabId, 'end')
    await appendFile(path, line('assistant.turn_start', { turnId: 'final' })
      + line('assistant.message', { interactionId, content: 'Done', phase: 'final_answer', toolRequests: [] })
      + line('assistant.turn_end', { turnId: 'final' }))
    const idle = await harness.meetingCommand(tabId, 'start')
    assert.equal(idle.ok, false, 'a completed person turn cannot authorize another meeting')
    assert.match(idle.message, /lastClearedCurrent.*idle.*assistant.turn_end/)
  }

  await appendFile(path, line('user.message', { content: '[meeting K7QF · round 1 · from the desktop]\nPRIVATE prompt', interactionId: 'desktop' }))
  const desktop = await harness.meetingCommand(tabId, 'start')
  assert.equal(desktop.ok, false)
  assert.match(desktop.message, /Desktop-generated turn/)
  assert.doesNotMatch(desktop.message, /PRIVATE/)
}))

test('meeting start after closing a meeting ignores repeated prose redraws but blocks a real approval', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const host = await h.createMain()
  const tabId = host.activeTabId!
  const sessionId = host.tabs[0]!.lastSessionId!
  const path = join(directory, 'session-state', sessionId, 'events.jsonl')
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, line('session.start', { sessionId, startTime: new Date().toISOString() }))
  await writeFile(join(dirname(path), 'inuse.11.lock'), '')
  h.configureBinding(tabId, 10, [10, 11])
  // The CLI may display a helper rejection in the same terminal we scan.
  for (const [reason, message] of Object.entries(h.meetingStartFailures)) {
    assert.equal(detectApprovalPrompt(message), false, reason)
    assert.equal(/resume/i.test(message), ['dormant', 'completed', 'crashed'].includes(reason), reason)
  }
  const start = (hint?: string) => h.meetingCommand(tabId, 'start', hint, 'PRIVATE post', { topic: 'PRIVATE topic' })
  const pty = h.spawns[0]!
  for (const turn of ['control', 'redraw', 'retry', 'approval']) {
    await h.request('desktop:write-tab', tabId, 'start a meeting\r')
    await appendFile(path, line('user.message', { content: 'start a meeting', interactionId: turn }))
    await h.refreshRecords(tabId)
    if (turn === 'approval') {
      pty.emitData('PRIVATE output\r\nDo you want to allow this tool call?\r\n')
      for (const hint of [undefined, sessionId]) {
        const response = await start(hint)
        assert.equal(response.ok, false)
        assert.match(response.message, /approval/i)
        assert.doesNotMatch(response.message, /resume|PRIVATE/i)
      }
      assert.ok(!(await h.request('desktop:get-state')).meetings?.some(meeting => meeting.stage !== 'closed'))
      await h.request('desktop:write-tab', tabId, 'n\r')
    } else if (turn !== 'control') {
      // No input or idle transition between the redraw and start to clear a false badge.
      for (let i = 0; i < 2; i++) {
        pty.emitData('\x1b[2K\rPRIVATE draft needs your app')
        pty.emitData('roval before publication.\r\n\x1b[?25h')
      }
    }
    const opened = await start(turn === 'retry' ? undefined : sessionId)
    assert.equal(opened.ok, true, opened.message)
    assert.equal((await h.meetingCommand(tabId, 'end')).ok, true)
  }
  // A foreign hint invalidates the current binding. Check it only after the positive control.
  pty.emitData('Do you want to allow this tool call?')
  assert.match((await start(FORK)).message, /could not be bound/)
  await h.flushAppLog()
  const log = await readFile(join(directory, 'logs', 'app.log'), 'utf8')
  assert.match(log, /Meeting start rejected: approval-needed/)
  assert.doesNotMatch(log, /PRIVATE/)
}))

test('meeting start distinguishes a replaced process, a dormant tab and a closed tab', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const host = await h.createMain()
  const tabId = host.activeTabId!
  const sessionId = host.tabs[0]!.lastSessionId!
  const startDuring = (transition: 'desktop:restart-tab' | 'desktop:unload-tab') => {
    h.configureBinding(tabId, 10, [10, 11])
    const reader = h.bindingReader(tabId)
    const read = reader.read.bind(reader)
    reader.read = async (current, requested) => {
      if (requested === sessionId) {
        reader.read = read
        await h.request(transition, tabId)
      }
      return read(current, requested)
    }
    return h.meetingCommand(tabId, 'start', sessionId)
  }
  const replaced = await startDuring('desktop:restart-tab')
  assert.equal(replaced.ok, false)
  assert.match(replaced.message, /replaced/i)
  assert.doesNotMatch(replaced.message, /resume/i)
  const checkStopped = async () => {
    for (const hint of [undefined, sessionId]) {
      const stopped = await h.meetingCommand(tabId, 'start', hint)
      assert.equal(stopped.ok, false)
      assert.match(stopped.message, /resume/i)
    }
  }
  h.spawns.at(-1)!.emitExit()
  await waitFor(() => h.request('desktop:get-state'), state => state.tabs[0]?.status === 'completed', 'session exit')
  await checkStopped()
  await h.request('desktop:restart-tab', tabId)
  const unloaded = await startDuring('desktop:unload-tab')
  assert.equal(unloaded.ok, false)
  assert.match(unloaded.message, /resume/i)
  await checkStopped()
  await h.request('desktop:close-tab', tabId)
  const missing = await h.meetingCommand(tabId, 'start')
  assert.equal(missing.ok, false)
  assert.match(missing.message, /not open/i)
  assert.doesNotMatch(missing.message, /resume/i)
  await h.flushAppLog()
  const log = await readFile(join(directory, 'logs', 'app.log'), 'utf8')
  for (const reason of ['replaced', 'completed', 'dormant', 'missing-tab']) {
    assert.ok(log.includes('Meeting start rejected: ' + reason), reason)
  }
}))

test('only the bound native host can retry a hidden seat and see a background launch failure', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const host = await h.createMain()
  const tabId = host.activeTabId!
  const sessionId = host.tabs.find(tab => tab.id === tabId)!.lastSessionId!
  const path = join(directory, 'session-state', sessionId, 'events.jsonl')
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, line('session.start', { sessionId, startTime: new Date().toISOString() })
    + line('user.message', { content: 'Start a review meeting', interactionId: 'host' }))
  await writeFile(join(dirname(path), 'inuse.11.lock'), '')
  h.configureBinding(tabId, 10, [10, 11])
  const start = await h.meetingCommand(tabId, 'start', sessionId)
  assert.equal(start.ok, true, start.message)
  h.seedFailedReviewer(tabId, profile.id, directory)
  h.spawns[0]!.emitData('The previous pull request is waiting for approval.')
  assert.equal((await h.request('desktop:get-state')).tabs.find(tab => tab.id === tabId)?.status, 'running')
  const retry = (id: string) => h.meetingCommand(tabId, 'retry-reviewer', id, '', { seatId: 'seat-a' })
  assert.equal((await retry(FORK)).ok, false, 'a different conversation cannot borrow the host seat')
  assert.match((await h.meetingCommand(tabId, 'status', sessionId)).message, /failed \(Did not join\.\) \[seat_id: seat-a\]/)
  const [accepted, duplicate] = await Promise.all([retry(sessionId), retry(sessionId)])
  assert.equal(accepted.ok, true, accepted.message)
  assert.equal(duplicate.ok, false, 'a concurrent helper retry cannot replace even a fast-failing launch')
  // The harness has no MCP server listening, so launching the replacement fails before any CLI is started.
  await waitFor(() => h.meetingCommand(tabId, 'status', sessionId),
    answer => /failed \(The meeting tools are not served/.test(answer.message), 'the retry failure to reach host status')
  await h.meetingCommand(tabId, 'end', sessionId)
  assert.equal((await retry(sessionId)).ok, false)
}))

test('native co-work start requires the person’s request and uses manual invitations', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const path = join(directory, 'session-state', SOURCE, 'events.jsonl')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, line('session.start', {}))
  profile.tabs = [{ title: 'Host', lastSessionId: SOURCE }]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  const tabId = (await harness.request('desktop:get-state')).activeTabId!
  const ask = (content: string, id: string) => appendFile(path, line('user.message', { content, interactionId: id })
    + line('assistant.turn_start', { turnId: id }) + line('assistant.message', { interactionId: id, content: '', toolRequests: [{ id: 'helper' }] }))

  await ask('Start a meeting to review my plan.', 'review')
  const unauthorized = await harness.meetingCommand(tabId, 'start', undefined, 'Plan', { coWork: true })
  assert.equal(unauthorized.ok, false)
  assert.match(unauthorized.message, /new request from the person/)
  await ask('/co-work Coordinate the tests', 'cowork')
  const hidden = await harness.meetingCommand(tabId, 'start', undefined, 'Goal', { coWork: true, reviewers: true })
  assert.equal(hidden.ok, false)
  assert.match(hidden.message, /manual invitations/)
  const started = await harness.meetingCommand(tabId, 'start', undefined, 'Work in each assigned workspace.', { coWork: true })
  assert.equal(started.ok, true, started.message)
  assert.match(started.message, /^Co-work meeting/)
  assert.match(started.message, /each session that should work on it/)
  assert.match((await harness.meetingCommand(tabId, 'status')).message, /Co-work meeting/)
  assert.equal((await harness.meetingCommand(tabId, 'retry-reviewer', undefined, '', { seatId: 'seat-a' })).ok, false)
}))

test('co-work native join, Add session, and Desktop-tab MCP folder resolution follow own-workspace rules without changing review meetings', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const secondDir = join(directory, 'second-workspace')
  const worktreeDir = join(directory, 'worktree-workspace')
  const explicitHostDir = join(directory, 'explicit-host-workspace')
  await mkdir(secondDir, { recursive: true })
  await mkdir(worktreeDir, { recursive: true })
  await mkdir(explicitHostDir, { recursive: true })
  const secondProfile: WorkspaceProfile = { ...profile, id: 'second-profile', name: 'Second', path: secondDir, tabs: [{ title: 'Native Attendee', lastSessionId: FORK }] }
  const generalProfile: WorkspaceProfile = { ...profile, id: 'general-profile', name: 'General', path: directory, general: true, tabs: [] }
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  for (const id of [SOURCE, FORK]) {
    await mkdir(join(directory, 'session-state', id), { recursive: true })
    await writeFile(join(directory, 'session-state', id, 'events.jsonl'), line('session.start', {}))
  }
  profile.tabs = [
    { title: 'Claude Attendee', cli: 'claude', lastSessionId: null, launchWorktreePath: worktreeDir },
    { title: 'Host', lastSessionId: SOURCE },
  ]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile, secondProfile, generalProfile], activeProfileId: profile.id }, capabilities)
  harness.mockOtherCliSideChat()
  await harness.restoreSaved()

  const state = await harness.request('desktop:get-state')
  const hostTab = state.tabs.find(t => t.title === 'Host')!
  const claudeTab = state.tabs.find(t => t.title === 'Claude Attendee')!
  const nativeAttendeeTab = state.tabs.find(t => t.title === 'Native Attendee')!
  const addedNativeTab = (await harness.request('desktop:create-tab', 'new', secondProfile.id)).tabs.find(t => t.workspaceProfileId === secondProfile.id && t.id !== nativeAttendeeTab.id)!
  const generalClaudeTab = (await harness.request('desktop:create-tab', 'new', generalProfile.id, undefined, { cli: 'claude' })).tabs.find(t => t.workspaceProfileId === generalProfile.id)!
  assert.equal(claudeTab.sessionCwd ?? null, null, 'other-CLI Desktop tab has null sessionCwd')
  if (hostTab.status !== 'running') {
    await harness.request('desktop:activate-tab', hostTab.id)
    await harness.request('desktop:restart-tab', hostTab.id)
  }

  const hostEvents = join(directory, 'session-state', SOURCE, 'events.jsonl')
  await appendFile(hostEvents, line('user.message', { content: '/co-work Coordinate workspaces', interactionId: 'cw' })
    + line('assistant.turn_start', { turnId: 'cw' }) + line('assistant.message', { interactionId: 'cw', content: '', toolRequests: [{ id: 'helper' }] }))
  const started = await harness.meetingCommand(hostTab.id, 'start', undefined, 'Implement changes in your own workspace.', { coWork: true })
  assert.equal(started.ok, true, started.message)
  const meetingId = /^Co-work meeting ([0-9A-Z]{4}) is open/.exec(started.message)![1]!

  // Native co-work join confirmation includes the own-workspace default rule.
  await harness.request('desktop:activate-tab', nativeAttendeeTab.id)
  await harness.request('desktop:restart-tab', nativeAttendeeTab.id)
  const nativeJoinEvents = join(directory, 'session-state', FORK, 'events.jsonl')
  await appendFile(nativeJoinEvents, line('user.message', { content: `join meeting ${meetingId}`, interactionId: 'join-cw' })
    + line('assistant.turn_start', { turnId: 'join-cw' }) + line('assistant.message', { interactionId: 'join-cw', content: '', toolRequests: [{ id: 'helper' }] }))
  const joined = await harness.meetingCommand(nativeAttendeeTab.id, 'join')
  assert.equal(joined.ok, true, joined.message)
  assert.match(joined.message, /Make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace/)

  // Desktop-hosted other-CLI tab with sessionCwd === null gets its launchWorktreePath in Your workspace:.
  const guest = harness.guestMeetingForTest()
  const claudeTag = '1'.repeat(32)
  const secondTag = '2'.repeat(32)
  const generalTag = '3'.repeat(32)
  guest.tagTab(claudeTab.id, claudeTag)
  guest.tagTab(addedNativeTab.id, secondTag)
  guest.tagTab(generalClaudeTab.id, generalTag)

  const claudeJoin = guest.joinGuest(meetingId, 'Claude Code', claudeTag)
  assert.equal(claudeJoin.failure, null)
  const round1 = guest.nextGuestMessage(claudeJoin.seatId)
  assert.ok(round1)
  assert.match(round1.text, new RegExp(`Your workspace: ${worktreeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.match(round1.text, /Make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace/)

  // "Add session…" fallback on a co-work meeting records the tab's profile path when sessionCwd is null.
  assert.equal(addedNativeTab.sessionCwd ?? null, null)
  await harness.request('desktop:meeting-action', meetingId, 'join', addedNativeTab.id)
  await harness.flushMeetingWrites(meetingId)
  const meetingFolder = guest.meetingFolder(meetingId)
  assert.ok(meetingFolder)
  const transcriptAfterAdd = await readFile(join(meetingFolder, 'transcript.md'), 'utf8')
  assert.ok(transcriptAfterAdd.includes(secondDir), 'Add session records the profile workspace fallback in co-work')

  await harness.meetingCommand(hostTab.id, 'end')

  // MCP co-work host with explicit seat.folder is NOT overwritten by onDesktopTag (even from a general tab),
  // while an attendee rebound to a different tab updates its workspace folder on the next round.
  const mcpHost = guest.startHost('Host MCP', explicitHostDir, true, 'Explicit host folder', 'Round 1')
  guest.rebindTag(mcpHost.seatId, generalTag)
  const attendee = guest.joinGuest(mcpHost.meetingId, 'Attendee MCP', claudeTag)
  assert.equal(attendee.failure, null)
  const r1 = guest.nextGuestMessage(attendee.seatId)!
  assert.match(r1.text, new RegExp(`Your workspace: ${worktreeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  guest.postGuestReply(attendee.seatId, r1, 'Done round 1.')
  const hostDigest = guest.nextGuestMessage(mcpHost.seatId)!
  assert.match(hostDigest.text, new RegExp(`Your workspace: ${explicitHostDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), 'explicit host folder must not be overwritten by general tab tag')
  guest.rebindTag(attendee.seatId, secondTag)
  assert.equal(guest.postHostRound(mcpHost.seatId, 'Round 2').ok, true)
  const r2 = guest.nextGuestMessage(attendee.seatId)!
  assert.match(r2.text, new RegExp(`Your workspace: ${secondDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), 'attendee rebind updates workspace for subsequent rounds')
  guest.endHost(mcpHost.seatId)

  // Review (non-co-work) meeting guest join from a tagged Desktop tab keeps folder === null in partyLabel.
  const reviewHost = guest.startHost('Review Host', explicitHostDir, false, 'Plan review', 'Check the plan.')
  const reviewGuest = guest.joinGuest(reviewHost.meetingId, 'Reviewer MCP', claudeTag)
  assert.equal(reviewGuest.failure, null)
  const reviewR1 = guest.nextGuestMessage(reviewGuest.seatId)!
  assert.doesNotMatch(reviewR1.text, /Your workspace:/)
  guest.postGuestReply(reviewGuest.seatId, reviewR1, 'Looks solid.')
  const reviewDigest = guest.nextGuestMessage(reviewHost.seatId)!
  assert.match(reviewDigest.text, /## "Reviewer MCP \(guest\)"\n/)
  assert.doesNotMatch(reviewDigest.text, new RegExp(worktreeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  guest.endHost(reviewHost.seatId)
}))

test('co-work omits main profile path for worktree-launched native tabs until sessionCwd arrives and syncs updates via applySessionCwd', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const mainCheckout = join(directory, 'main-checkout')
  const reportedWorktree = join(directory, 'real-worktree')
  await mkdir(mainCheckout, { recursive: true })
  await mkdir(reportedWorktree, { recursive: true })
  const worktreeProfile: WorkspaceProfile = {
    ...profile, id: 'wt-profile', name: 'Worktree Repo', path: mainCheckout,
    launch: { ...profile.launch, worktree: true }, tabs: [],
  }
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile, worktreeProfile], activeProfileId: worktreeProfile.id }, capabilities)
  await harness.restoreSaved()
  const created = await harness.request('desktop:create-tab', 'new', worktreeProfile.id)
  const wtTab = created.tabs.find(t => t.workspaceProfileId === worktreeProfile.id)!
  assert.equal(wtTab.launchWorktree, true)
  assert.equal(wtTab.sessionCwd ?? null, null)
  assert.equal(wtTab.worktree ?? null, null)
  assert.equal(wtTab.launchWorktreePath ?? null, null)

  const guest = harness.guestMeetingForTest()
  const host = guest.startHost('Host MCP', mainCheckout, true, 'Worktree isolation', 'Implement in your own workspace.')
  await harness.request('desktop:meeting-action', host.meetingId, 'join', wtTab.id)
  const round1Text = guest.pendingNativeDelivery(wtTab.id)
  assert.ok(round1Text)
  assert.match(round1Text, /Make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace/)
  assert.doesNotMatch(round1Text, /Your workspace:/, 'must not point a --worktree tab at the main profile checkout before its worktree cwd is known')

  // Once Copilot reports the real worktree cwd, applySessionCwd syncs it to MeetingHub for subsequent rounds.
  await guest.applyTabCwd(wtTab.id, reportedWorktree)
  guest.answerNativeDelivery(wtTab.id, 'Implemented in my worktree.')
  const digest = guest.nextGuestMessage(host.seatId)
  assert.ok(digest)
  assert.match(digest.text, new RegExp(reportedWorktree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.equal(guest.postHostRound(host.seatId, 'Round 2 follow-up.').ok, true)
  const round2Text = guest.pendingNativeDelivery(wtTab.id)
  assert.ok(round2Text)
  assert.match(round2Text, new RegExp(`Your workspace: ${reportedWorktree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  guest.endHost(host.seatId)
}))

test('meeting authorization stays with each session through tab switching and process replacement', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  for (const id of [SOURCE, FORK]) {
    await mkdir(join(directory, 'session-state', id), { recursive: true })
    await writeFile(join(directory, 'session-state', id, 'events.jsonl'), line('session.start', {}))
  }
  profile.tabs = [{ title: 'First', lastSessionId: SOURCE }, { title: 'Second', lastSessionId: FORK }]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  const state = await harness.request('desktop:get-state')
  const firstTab = state.tabs.find(tab => tab.id === state.activeTabId)!
  const secondTab = state.tabs.find(tab => tab.id !== state.activeTabId)!
  const first = firstTab.id, second = secondTab.id
  await appendFile(join(directory, 'session-state', firstTab.lastSessionId!, 'events.jsonl'), line('user.message', { content: 'start a meeting', interactionId: 'source' }))
  await harness.refreshRecords(first)
  await harness.request('desktop:activate-tab', second)
  await harness.request('desktop:restart-tab', second)
  assert.equal(harness.spawns.length, 2, 'the selected session resumes')
  assert.equal((await harness.meetingCommand(second, 'start')).ok, false, 'the other tab cannot borrow authorization')
  const targetPath = join(directory, 'session-state', secondTab.lastSessionId!, 'events.jsonl')
  await appendFile(targetPath, line('user.message', { content: 'start a meeting', interactionId: 'target' }))
  assert.equal((await harness.meetingCommand(second, 'start')).ok, true)
  await harness.meetingCommand(second, 'end')
  await harness.request('desktop:restart-tab', second)
  assert.equal((await harness.meetingCommand(second, 'start')).ok, false, 'replacement process cannot inherit a live reader')
  await appendFile(targetPath, line('user.message', { content: 'try to start the meeting again', interactionId: 'resumed' }))
  assert.equal((await harness.meetingCommand(second, 'start')).ok, true)
}))

test('meeting start safely follows A to B to A within the same tab and PTY, including repeated explicit requests', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const path = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  await mkdir(dirname(path(FORK)), { recursive: true })
  await writeFile(path(FORK), line('session.start', { sessionId: FORK, startTime: '2026-10-29T00:00:00Z' })
    + line('user.message', { content: 'PRIVATE old start request', interactionId: 'history' }))
  const state = await harness.createMain()
  const tab = state.tabs.find(candidate => candidate.id === state.activeTabId)!
  const a = tab.lastSessionId!, b = FORK
  await mkdir(dirname(path(a)), { recursive: true })
  await writeFile(path(a), line('session.start', { sessionId: a, startTime: new Date().toISOString() })
    + line('user.message', { content: 'start a meeting in A', interactionId: 'a1' }))
  await writeFile(join(dirname(path(a)), 'inuse.11.lock'), '')
  harness.configureBinding(tab.id, 10, [10, 11])
  assert.equal((await harness.meetingCommand(tab.id, 'start', a)).ok, true)

  await writeFile(join(dirname(path(b)), 'inuse.11.lock'), '')
  const historical = await harness.meetingCommand(tab.id, 'start', b)
  assert.equal(historical.ok, false)
  assert.match(historical.message, /no active user turn observed/)
  assert.doesNotMatch(historical.message, /PRIVATE/)
  assert.match((await harness.meetingCommand(tab.id, 'status', b)).message, /not bound to an open meeting/, 'A\'s meeting cannot follow the tab into B')
  assert.equal((await harness.request('desktop:get-state')).tabs.find(candidate => candidate.id === tab.id)?.lastSessionId, a, 'a rejected start cannot publish the candidate binding')
  assert.match((await harness.meetingCommand(tab.id, 'status', a)).message, /you are the host/, 'a rejected start cannot close A\'s meeting')
  await appendFile(path(b), line('session.resume', { resumeTime: new Date().toISOString() })
    + line('user.message', { content: '[meeting K7QF · round 1 · from the desktop]\nStart another meeting', interactionId: 'candidate-desktop' })
    + line('session.usage_checkpoint', { totalNanoAiu: 20e9, totalPremiumRequests: 10 }))
  assert.match((await harness.meetingCommand(tab.id, 'start', b)).message, /Desktop-generated/)
  const existing = (await harness.request('desktop:get-state')).meetings?.find(meeting => meeting.hostTabId === tab.id && meeting.stage !== 'closed')
  assert.deepEqual(existing?.cost, { aiCredits: 0, premiumRequests: 0 }, 'candidate B cannot charge usage to A\'s meeting')
  for (const interactionId of ['b1', 'b2']) {
    await appendFile(path(b), line('session.resume', { resumeTime: new Date().toISOString() })
      + line('user.message', { content: 'try to start the meeting again', interactionId }))
    const started = await harness.meetingCommand(tab.id, 'start', b)
    assert.equal(started.ok, true, started.message)
    assert.match(started.message, /Automatic meeting messages are paused/, 'retained sessions cannot receive misdirected terminal input')
    assert.match(started.message, /tell them this: "Automatic meeting messages are paused\. Keep the conversation in this meeting open, and close the other running conversations in the Copilot CLI sidebar/, 'the agent relays which conversation to keep')
    assert.equal((await harness.meetingCommand(tab.id, 'end', a)).ok, false, 'stale background controls cannot close B\'s meeting')
    await harness.meetingCommand(tab.id, 'end', b)
  }
  await appendFile(path(b), line('user.message', { content: '[meeting K7QF · round 1 · from the desktop]\nReview', interactionId: 'desktop' }))
  assert.match((await harness.meetingCommand(tab.id, 'start', b)).message, /Desktop-generated/)
  assert.equal((await harness.meetingCommand(tab.id, 'start', a)).ok, false, 'returning to A does not reuse its old authorization')
  await appendFile(path(a), line('user.message', { content: 'try again in A', interactionId: 'a2' }))
  assert.equal((await harness.meetingCommand(tab.id, 'start', a)).ok, true)
  assert.equal(harness.spawns.length, 1, 'every request used the same underlying PTY')
  assert.equal((await harness.request('desktop:get-state')).tabs.find(candidate => candidate.id === tab.id)?.lastSessionId, a)
  assert.equal((await harness.meetingCommand(tab.id, 'start', '../foreign')).ok, false)
}))

test('a live join after /resume registers the resumed conversation and delivers once it is alone in the same PTY', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  const lockPath = (id: string) => join(dirname(sessionPath(id)), 'inuse.11.lock')
  async function writeSession(id: string, startTime: string, events = ''): Promise<void> {
    await mkdir(dirname(sessionPath(id)), { recursive: true })
    await writeFile(sessionPath(id), line('session.start', { sessionId: id, startTime }) + events)
  }

  const host = await harness.createMain()
  const hostId = host.activeTabId!
  const hostLog = host.tabs.find(tab => tab.id === hostId)!.lastSessionId!
  await writeSession(hostLog, new Date().toISOString(), line('user.message', { content: 'Start a meeting about this plan' }))
  assert.equal((await harness.meetingCommand(hostId, 'start', undefined, 'Review this proposal from the host')).ok, true)
  const meetingId = (await harness.request('desktop:get-state')).meetings![0]!.id
  const prompt = `join meeting ${meetingId} as correctness reviewer`

  await writeSession(FORK, '2026-10-29T00:00:00Z', line('user.message', { content: prompt }))
  const reviewer = await harness.request('desktop:create-tab', 'new', profile.id)
  const tabId = reviewer.activeTabId!
  const original = reviewer.tabs.find(tab => tab.id === tabId)!.lastSessionId!
  const terminal = harness.spawns[1]!
  await writeSession(original, new Date().toISOString())
  await writeFile(lockPath(original), '')
  harness.configureBinding(tabId, 10, [10, 11])
  await harness.refreshRecords(tabId)
  await writeFile(lockPath(FORK), '')
  await appendFile(sessionPath(FORK), line('session.resume', { resumeTime: new Date().toISOString() }))

  const { port, token } = JSON.parse(await readFile(terminal.env.COPILOT_DESKTOP_MEETING_STATE!, 'utf8'))
  async function joinResumedConversation(): Promise<MeetingResponse> {
    const response = await fetch(`http://127.0.0.1:${port}/join`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: FORK }),
    })
    assert.equal(response.status, 200)
    return response.json() as Promise<MeetingResponse>
  }

  assert.equal((await joinResumedConversation()).ok, false, 'an old join request cannot register a reviewer')
  await appendFile(sessionPath(FORK), line('user.message', { content: `[meeting ${meetingId} · round 1 · from the desktop]\n${prompt}` }))
  assert.equal((await joinResumedConversation()).ok, false, 'a Desktop message cannot authorize a join')
  const before = await harness.request('desktop:get-state')
  assert.equal(before.tabs.find(tab => tab.id === tabId)?.lastSessionId, original)
  assert.equal(before.meetings![0]!.participants.length, 0)

  await appendFile(sessionPath(FORK), line('user.message', { content: prompt, interactionId: 'join' }))
  const joined = await joinResumedConversation()
  assert.equal(joined.ok, true, joined.message)
  assert.match(joined.message, /Tell the person this, then end your turn: "Automatic meeting messages are paused\. Keep the conversation in this meeting open, and close the other running conversations in the Copilot CLI sidebar: closing the one in this meeting leaves the meeting\."/)
  const joinedState = await harness.request('desktop:get-state')
  assert.equal(joinedState.tabs.find(tab => tab.id === tabId)?.lastSessionId, FORK)
  assert.deepEqual(joinedState.meetings![0]!.participants.map(({ tabId, role }) => ({ tabId, role })), [{ tabId, role: 'correctness reviewer' }])
  assert.equal((await joinResumedConversation()).ok, true, 'a repeat confirms the same seat')
  assert.equal((await harness.request('desktop:get-state')).meetings![0]!.participants.length, 1)

  await appendFile(sessionPath(FORK), line('assistant.turn_start', { turnId: 'finish' })
    + line('assistant.message', { interactionId: 'join', content: 'Joined.', phase: 'final_answer', toolRequests: [] })
    + line('assistant.turn_end', { turnId: 'finish' }))
  await harness.refreshRecords(tabId)
  terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  // In real time: the app's own delivery timer tries again meanwhile, and that must not type anything either.
  await pause(1600)
  await harness.pumpMeetingDelivery()
  assert.deepEqual(terminal.written, [], 'the earlier conversation could still receive terminal input')

  await rm(lockPath(original))
  await harness.refreshRecords(tabId)
  await waitFor(async () => {
    await harness.pumpMeetingDelivery()
    return terminal.written
  }, written => written.some(text => text.includes('Review this proposal from the host')), 'meeting material reaches the resumed conversation')
  assert.equal(harness.spawns.length, 2, 'the host and reviewer still use their original PTY processes')
  assert.equal(terminal.stopped, false)
}))

test('a host whose CLI retains another conversation gets the round digest once that conversation is closed (#351)', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  const lockPath = (id: string, pid: number) => join(dirname(sessionPath(id)), `inuse.${pid}.lock`)
  const writeSession = async (id: string, events = ''): Promise<void> => {
    await mkdir(dirname(sessionPath(id)), { recursive: true })
    await writeFile(sessionPath(id), line('session.start', { sessionId: id, startTime: new Date().toISOString() }) + events)
  }

  const host = await h.createMain()
  const hostId = host.activeTabId!
  const hostSessionId = host.tabs.find(tab => tab.id === hostId)!.lastSessionId!
  const hostSpawn = h.spawns[0]!
  await writeSession(hostSessionId, line('user.message', { content: 'Start a review meeting', interactionId: 'host-start' }))
  await writeFile(lockPath(hostSessionId, 7700), '')
  // The conversation the person left with /resume: the same CLI keeps it running in its sidebar.
  await writeSession(FORK)
  await writeFile(lockPath(FORK, 7700), '')
  h.configureBinding(hostId, 7700, [7700])
  await h.refreshRecords(hostId)
  const started = await h.meetingCommand(hostId, 'start', hostSessionId, 'Initial plan')
  assert.equal(started.ok, true, started.message)
  assert.match(started.message, /Keep the conversation in this meeting open/)
  const meetingId = (await h.request('desktop:get-state')).meetings![0]!.id
  await appendFile(sessionPath(hostSessionId),
    line('assistant.turn_start', { turnId: 'host-1' }) +
    line('assistant.message', { interactionId: 'host-start', phase: 'final_answer', content: `Meeting ${meetingId} is open.` }) +
    line('assistant.turn_end', { turnId: 'host-1' }))
  await h.refreshRecords(hostId)
  hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await passTime(1600)
  await h.pumpMeetingDelivery()
  assert.match(h.meetingBlockReason(hostId) ?? '', /^Keep the conversation in this meeting open, and close the other running conversations/, 'the meeting bar says which conversation to keep')

  const reviewer = await h.request('desktop:create-tab', 'new', profile.id)
  const reviewerId = reviewer.activeTabId!
  const reviewerSessionId = reviewer.tabs.find(tab => tab.id === reviewerId)!.lastSessionId!
  const reviewerSpawn = h.spawns[1]!
  await writeSession(reviewerSessionId, line('user.message', { content: `join meeting ${meetingId}`, interactionId: 'rev-join' }))
  await writeFile(lockPath(reviewerSessionId, 7701), '')
  h.configureBinding(reviewerId, 7701, [7701])
  await h.refreshRecords(reviewerId)
  assert.equal((await h.meetingCommand(reviewerId, 'join', reviewerSessionId)).ok, true)
  await appendFile(sessionPath(reviewerSessionId),
    line('assistant.turn_start', { turnId: 'rev-join-1' }) +
    line('assistant.message', { interactionId: 'rev-join', phase: 'final_answer', content: 'Joined.' }) +
    line('assistant.turn_end', { turnId: 'rev-join-1' }))
  await h.refreshRecords(reviewerId)
  reviewerSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await passTime(1600)
  await waitFor(async () => {
    await h.pumpMeetingDelivery()
    return reviewerSpawn.written
  }, written => written.some(chunk => chunk.includes('Initial plan')), 'the reviewer, alone in its CLI, gets round 1')
  await appendFile(sessionPath(reviewerSessionId),
    line('user.message', { content: `[meeting ${meetingId} · round 1 · from the desktop]\nReview`, interactionId: 'rev-r1' }) +
    line('assistant.turn_start', { turnId: 'rev-r1' }) +
    line('assistant.message', { interactionId: 'rev-r1', phase: 'final_answer', content: 'Four agreed findings.' }) +
    line('assistant.turn_end', { turnId: 'rev-r1' }))
  await h.refreshRecords(reviewerId)
  assert.equal((await h.request('desktop:get-state')).meetings![0]!.stage, 'host')

  await h.pumpMeetingDelivery()
  // In real time: the app's own delivery timer tries again meanwhile, and that must not type anything either.
  await pause(2300)
  await h.pumpMeetingDelivery()
  assert.ok(!hostSpawn.written.some(chunk => chunk.includes('Four agreed findings.')), 'nothing is typed while the CLI holds two conversations')
  await waitFor(() => readFile(join(directory, 'meetings', meetingId, 'transcript.md'), 'utf8').catch(() => ''),
    transcript => transcript.includes('Four agreed findings.'), 'the reply is recorded while delivery waits')

  // The person closes the other conversation in the sidebar. The refresh is explicit here; the PTY's own 30 s timer is
  // covered in pty-session.test.ts.
  await rm(lockPath(FORK, 7700))
  await h.refreshRecords(hostId)
  hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await passTime(1600)
  await waitFor(async () => {
    await h.pumpMeetingDelivery()
    return (await h.request('desktop:get-state')).workflowDeliveries?.find(d => d.scope === `meeting/${meetingId}` && d.sessionId === hostSessionId && d.state !== 'cancelled')?.state
  }, state => state === 'submitted', 'the queued digest is typed and submitted')
  assert.equal(hostSpawn.written.filter(chunk => chunk.includes('Four agreed findings.')).length, 1, 'the digest is typed once')
  assert.equal(h.spawns.length, 2, 'the host keeps its PTY')
}))

test('a conversation whose session store could not be listed is not told to close other conversations (#351)', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const host = await h.createMain()
  const hostId = host.activeTabId!
  const hostSessionId = host.tabs.find(tab => tab.id === hostId)!.lastSessionId!
  const folder = join(directory, 'session-state', hostSessionId)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'events.jsonl'), line('session.start', { sessionId: hostSessionId, startTime: new Date().toISOString() })
    + line('user.message', { content: 'Start a review meeting', interactionId: 'host-start' }))
  await writeFile(join(folder, 'inuse.7700.lock'), '')
  h.configureBindingWithoutInventory(hostId, 7700, [7700])
  await h.refreshRecords(hostId)
  const unidentified = await h.meetingCommand(hostId, 'start')
  assert.equal(unidentified.ok, false)
  assert.match(unidentified.message, /Update Copilot CLI, or ask again in a moment/, 'a helper without a session id is still told to update')
  assert.doesNotMatch(unidentified.message, /sidebar|several retained/, 'no other conversation is known to exist')
  const started = await h.meetingCommand(hostId, 'start', hostSessionId)
  assert.equal(started.ok, true, started.message)
  assert.match(started.message, /tell them this: "Automatic meeting messages are paused until the desktop verifies this conversation\."/)
  assert.doesNotMatch(started.message, /sidebar/, 'no other conversation is known to exist')
  await appendFile(join(folder, 'events.jsonl'), line('assistant.turn_start', { turnId: 'host-1' })
    + line('assistant.message', { interactionId: 'host-start', phase: 'final_answer', content: 'Meeting open.' })
    + line('assistant.turn_end', { turnId: 'host-1' }))
  await h.refreshRecords(hostId)
  const verifying = 'The desktop is still verifying this conversation.'
  assert.equal(h.meetingBlockReason(hostId), verifying)

  // A retry is in flight: the reader has cleared its last failure and not read the store yet. The reason must not change
  // in that window, because it comes from the last completed read, not from the reader's live state.
  const reader = h.bindingReader(hostId) as unknown as { read: (...args: unknown[]) => Promise<unknown>; failure: string | null }
  const read = reader.read.bind(reader)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  reader.read = async (...args) => { reader.failure = null; await gate; return read(...args) }
  const retry = h.refreshRecords(hostId)
  await pause(50)
  assert.equal(h.meetingBlockReason(hostId), verifying, 'a pending re-read does not turn the reason into retention')
  release()
  await retry
  reader.read = read
  assert.equal(h.meetingBlockReason(hostId), verifying)
}))

/** A reviewer tab that left FORK's conversation with /resume: its CLI still keeps the first one running in the sidebar. */
async function resumedReviewer(harness: Harness, directory: string) {
  const { profile } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  const lockPath = (id: string) => join(dirname(sessionPath(id)), 'inuse.11.lock')
  async function writeSession(id: string, startTime: string, events = ''): Promise<void> {
    await mkdir(dirname(sessionPath(id)), { recursive: true })
    await writeFile(sessionPath(id), line('session.start', { sessionId: id, startTime }) + events)
  }
  const host = await harness.createMain()
  const hostId = host.activeTabId!
  const hostLog = host.tabs.find(tab => tab.id === hostId)!.lastSessionId!
  await writeSession(hostLog, new Date().toISOString(), line('user.message', { content: 'Start a meeting about this plan' }))
  assert.equal((await harness.meetingCommand(hostId, 'start', undefined, 'Review this proposal from the host')).ok, true)
  const meetingId = (await harness.request('desktop:get-state')).meetings![0]!.id

  await writeSession(FORK, '2026-10-29T00:00:00Z')
  const reviewer = await harness.request('desktop:create-tab', 'new', profile.id)
  const tabId = reviewer.activeTabId!
  const original = reviewer.tabs.find(tab => tab.id === tabId)!.lastSessionId!
  const terminal = harness.spawns[1]!
  await writeSession(original, new Date().toISOString())
  await writeFile(lockPath(original), '')
  harness.configureBinding(tabId, 10, [10, 11])
  await harness.refreshRecords(tabId)
  await writeFile(lockPath(FORK), '')
  await appendFile(sessionPath(FORK), line('session.resume', { resumeTime: new Date().toISOString() }))

  const { port, token } = JSON.parse(await readFile(terminal.env.COPILOT_DESKTOP_MEETING_STATE!, 'utf8'))
  const helper = async (command: 'join' | 'start', body: object = {}): Promise<MeetingResponse> => {
    const response = await fetch(`http://127.0.0.1:${port}/${command}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: FORK, ...body }),
    })
    assert.equal(response.status, 200)
    return response.json() as Promise<MeetingResponse>
  }
  /** Keys typed through the desktop, as the person types them. */
  const type = async (...keys: string[]): Promise<void> => { for (const key of keys) await harness.request('desktop:write-tab', tabId, key) }
  const record = (content: string, interactionId: string) => appendFile(sessionPath(FORK), line('user.message', { content, interactionId }))
  const finishTurn = async (interactionId: string) => {
    await appendFile(sessionPath(FORK), line('assistant.turn_start', { turnId: interactionId })
      + line('assistant.message', { interactionId, content: 'Done.', phase: 'final_answer', toolRequests: [] })
      + line('assistant.turn_end', { turnId: interactionId }))
    await harness.refreshRecords(tabId)
  }
  // The turn's spinner said "Esc to cancel" after the prompt's footer last drew: hints a dialog would show too.
  const staleHints = () => terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n Thinking (Esc to cancel)\r\n')
  const closeOther = async () => { await rm(lockPath(original)); await harness.refreshRecords(tabId) }
  const material = (written: string[]) => written.some(text => text.includes('Review this proposal from the host'))
  /** Records of the conversation the tab still follows, before the switch. */
  const inOriginal = async (events: Array<[string, object]>) => {
    await appendFile(sessionPath(original), events.map(([type, data]) => line(type, data)).join(''))
    await harness.refreshRecords(tabId)
  }
  return { meetingId, tabId, terminal, helper, type, record, finishTurn, staleHints, closeOther, material, inOriginal }
}

test('a slash-command join that switches the tab to the resumed conversation clears its dialog flag, so delivery resumes once the other conversation closes (#352)', async () => fixture(async (harness, directory) => {
  const r = await resumedReviewer(harness, directory)
  const prompt = `/review-meeting join meeting ${r.meetingId}`
  // The earlier conversation's turn asked for an approval, answered with Enter.
  r.terminal.emitData('Allow this command?')
  assert.equal((await harness.request('desktop:get-state')).tabs.find(tab => tab.id === r.tabId)?.status, 'approval-needed')
  await r.type('\r')
  // Then the person resumed the conversation with /resume, moving through its picker and choosing with Enter.
  await r.type(...'/resume', '\r')
  r.terminal.emitData(' Resume a session  ↑/↓ to navigate · Enter to select · Esc to cancel\r\n')
  await r.type('\x1b[B', '\r')
  r.terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  // Right and Enter on the empty box send nothing.
  await r.type('\x1b[C', '\r')
  await r.type(prompt, '\r')
  await r.record(prompt, 'join')
  const joined = await r.helper('join')
  assert.equal(joined.ok, true, joined.message)
  await r.finishTurn('join')
  r.staleHints()
  await passTime(1600)
  assert.match(harness.meetingBlockReason(r.tabId) ?? '', /^Keep the conversation in this meeting open/, 'the retained conversation is the reason, not a dialog')

  // Up recalls history once the command is known to have opened no dialog. While the other conversation is retained, no
  // Ctrl+C goes in to clear it, and nothing is pasted.
  await r.type('\x1b[A')
  const written = r.terminal.written.length
  // In real time: the app's own delivery timer tries again meanwhile, and that must not type anything either.
  await pause(5_200)
  await harness.pumpMeetingDelivery()
  assert.deepEqual(r.terminal.written.slice(written), [], 'no input reaches a terminal that another conversation may receive')

  await r.closeOther()
  await waitFor(async () => {
    await harness.pumpMeetingDelivery()
    return r.terminal.written.slice(written)
  }, input => input[0] === '\x03' && r.material(input), 'the recalled prompt is cleared, then the material is typed')
}))

test('a slash-command start that switches the tab clears its dialog flag too (#352)', async () => fixture(async (harness, directory) => {
  const r = await resumedReviewer(harness, directory)
  const prompt = '/review-meeting plan for the login race'
  await r.type(...prompt, '\r')
  await r.record(prompt, 'start')
  const started = await r.helper('start', { topic: 'Login race', text: 'Plan v1', changes: null })
  assert.equal(started.ok, true, started.message)
  await r.finishTurn('start')
  r.staleHints()
  await passTime(1600)
  assert.doesNotMatch(harness.meetingBlockReason(r.tabId) ?? '', /dialog|prompt box/, 'the accepted command opened no dialog')
}))

for (const when of ['after the record of the accepted prompt', 'before the record of the accepted prompt', 'before the record of the accepted prompt, under stale hints',
  'before the record of the accepted prompt, finished with Tab under stale hints',
  'before the record of the accepted prompt, after a caret move under stale hints',
  'before the record of the accepted prompt, in one chunk with its Enter under stale hints',
  'the same command again before its record', 'the same command again after the first was sent with a caret edit',
  'the same command again after the first was sent with a caret edit and an empty Enter under stale hints',
  'the same command again after 31 commands that got no record']) {
  test(`a newer slash command typed ${when} keeps its dialog flag after the switch (#352)`, async () => fixture(async (harness, directory) => {
    const r = await resumedReviewer(harness, directory)
    const prompt = `/review-meeting join meeting ${r.meetingId}`
    const newer = when.includes('31 commands') ? [...Array.from({ length: 31 }, () => ['/add-dir .', '\r']).flat(), prompt, '\r']
      : when.startsWith('the same') ? [prompt, '\r'] : when.includes('with Tab') ? ['/mo', '\t', '\r']
      : when.includes('caret move') ? ['/model', '\x1b[D', '\x1b[C', '\r'] : when.includes('one chunk') ? ['/model\r'] : ['/model', '\r']
    // Left and back: the text is unchanged, but the desktop no longer knows it.
    await r.type(prompt, ...(when.includes('caret edit') ? ['\x1b[D', '\x1b[C'] : []), '\r')
    // The accepted command's turn shows "Esc to cancel" as the newer one is typed.
    if (when.endsWith('stale hints')) r.staleHints()
    if (when.includes('empty Enter')) await r.type('\r')
    if (!when.startsWith('after')) await r.type(...newer)
    await r.record(prompt, 'join')
    if (when.startsWith('after')) await r.type(...newer)
    const joined = await r.helper('join')
    assert.equal(joined.ok, true, joined.message)
    await r.finishTurn('join')
    // /model drew its picker after the footer.
    r.terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n Select a model  ↑/↓ to navigate · Enter to select · Esc to cancel\r\n')
    await passTime(1600)
    const written = r.terminal.written.length
    await r.closeOther()
    await harness.pumpMeetingDelivery()
    assert.equal(harness.meetingBlockReason(r.tabId), 'It may have a menu or dialog open. Close it with Esc, and the message goes in.')
    assert.deepEqual(r.terminal.written.slice(written), [], 'nothing is typed into the picker')
  }))
}

test('two late records of submissions dropped at the cap cannot prove the newest join (#352)', async () => fixture(async (harness, directory) => {
  const r = await resumedReviewer(harness, directory)
  const prompt = `/review-meeting join meeting ${r.meetingId}`
  await r.type('hello', '\r', prompt, '\r')
  await r.type(...Array.from({ length: 30 }, () => ['/add-dir .', '\r']).flat())
  await r.type(prompt, '\r')
  await r.record('hello', 'hello')
  await r.record(prompt, 'join')
  const joined = await r.helper('join')
  assert.equal(joined.ok, true, joined.message)
  await r.finishTurn('join')
  r.terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n Select a model  ↑/↓ to navigate · Enter to select · Esc to cancel\r\n')
  await passTime(1600)
  const written = r.terminal.written.length
  await r.closeOther()
  await harness.pumpMeetingDelivery()
  assert.equal(harness.meetingBlockReason(r.tabId), 'It may have a menu or dialog open. Close it with Esc, and the message goes in.')
  assert.deepEqual(r.terminal.written.slice(written), [], 'both records may belong to the dropped submissions')
}))

for (const ended of ['dismissed with Esc', 'ended by an aborted turn', 'answered with Enter']) for (const moved of [false, true]) test(`after an approval ${moved ? 'moved through with Down and ' : ''}${ended}, a slash-command join clears its own dialog flag (#352)`, async () => fixture(async (harness, directory) => {
  const r = await resumedReviewer(harness, directory)
  const prompt = `/review-meeting join meeting ${r.meetingId}`
  if (ended === 'answered with Enter') {
    r.terminal.emitData('Allow this command?')
    if (moved) await r.type('\x1b[B')
    await r.type('\r')
  } else if (ended === 'dismissed with Esc') {
    r.terminal.emitData('Allow this command?')
    if (moved) await r.type('\x1b[B')
    await r.type('\x1b')
  } else {
    await r.inOriginal([['user.message', { content: 'fix tests', interactionId: 'fix' }], ['assistant.turn_start', { turnId: 'fix' }]])
    r.terminal.emitData('Allow this command?')
    if (moved) await r.type('\x1b[B')
    await r.inOriginal([['abort', {}]])
  }
  r.terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await r.type(prompt, '\r')
  await r.record(prompt, 'join')
  const joined = await r.helper('join')
  assert.equal(joined.ok, true, joined.message)
  await r.finishTurn('join')
  r.staleHints()
  await passTime(1600)
  const written = r.terminal.written.length
  await r.closeOther()
  await waitFor(async () => {
    await harness.pumpMeetingDelivery()
    return r.terminal.written.slice(written)
  }, input => r.material(input), 'the join started a turn, so the material is typed')
}))

for (const redraw of ['the footer', 'only the prompt line', 'an approval dismissed with Esc', 'an approval whose turn was aborted', 'a recall with Up before stale hints appear', 'output that only looks like an approval', 'output that only looks like an approval, with the join recalled with Up', 'output that only looks like an approval, with the join recalled with Up before the badge']) test(`a join sent after ${redraw.startsWith('an approval') || redraw.startsWith('a recall') || redraw.startsWith('output') ? redraw : `a recall with Up under stale hints and a redraw of ${redraw}`} cannot prove a repeat of it (#352)`, async () => fixture(async (harness, directory) => {
  const r = await resumedReviewer(harness, directory)
  const prompt = `/review-meeting join meeting ${r.meetingId}`
  if (redraw.startsWith('output that only looks like an approval')) {
    // Ordinary output matches the approval heuristic; no approval waits, and the join goes to the prompt, typed or recalled.
    const badge = () => r.terminal.emitData('Documentation example: Allow this command?\r\n\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
    if (redraw.endsWith('before the badge')) {
      await r.type('\x1b[A')
      badge()
      assert.equal((await harness.request('desktop:get-state')).tabs.find(tab => tab.id === r.tabId)?.status, 'approval-needed')
      await r.type('\r')
    } else {
      badge()
      if (redraw.endsWith('recalled with Up')) await r.type('\x1b[A', '\r')
      else await r.type(prompt, '\r')
    }
  } else if (redraw === 'a recall with Up before stale hints appear') {
    await r.type('/other', '\r')
    // No hints show as Up recalls the join; the turn's "Esc to cancel" shows before Enter.
    r.terminal.emitData(`\x1b[?2004h> ${prompt}\r\n <- open sidebar | / commands\r\n`)
    await r.type('\x1b[A')
    r.staleHints()
    await r.type('\r')
  } else if (redraw === 'an approval whose turn was aborted') {
    await r.inOriginal([['user.message', { content: 'fix tests', interactionId: 'fix' }], ['assistant.turn_start', { turnId: 'fix' }]])
    r.terminal.emitData('Allow this command?')
    assert.equal((await harness.request('desktop:get-state')).tabs.find(tab => tab.id === r.tabId)?.status, 'approval-needed')
    // The turn ends with the approval unanswered: no key went in.
    await r.inOriginal([['abort', {}]])
    r.terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
    await r.type(prompt, '\r')
  } else if (redraw === 'an approval dismissed with Esc') {
    r.terminal.emitData('Allow this command?')
    await r.type('\x1b')
    r.terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
    await r.type(prompt, '\r')
  } else {
    await r.type('/other', '\r')
    r.staleHints()
    await r.type('\x1b[A')
    // The recalled join is drawn in the box: with the footer the hints are gone, with only the prompt line they stay.
    r.terminal.emitData(redraw === 'the footer' ? `\x1b[?2004h> ${prompt}\r\n <- open sidebar | / commands\r\n` : `\x1b[2K\r> ${prompt}`)
    await r.type('\r')
  }
  await r.type(prompt, '\r')
  await r.record(prompt, 'join')
  const joined = await r.helper('join')
  assert.equal(joined.ok, true, joined.message)
  await r.finishTurn('join')
  r.terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n Select a model  ↑/↓ to navigate · Enter to select · Esc to cancel\r\n')
  await passTime(1600)
  const written = r.terminal.written.length
  await r.closeOther()
  await harness.pumpMeetingDelivery()
  assert.equal(harness.meetingBlockReason(r.tabId), 'It may have a menu or dialog open. Close it with Esc, and the message goes in.')
  assert.deepEqual(r.terminal.written.slice(written), [], 'the record may be the recalled join\'s, so nothing is typed')
}))

test('a recalled prompt is cleared with Ctrl+C only after a fresh check finds no other conversation in its CLI (#352)', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  const lockPath = (id: string) => join(dirname(sessionPath(id)), 'inuse.7700.lock')
  const tab = await h.createMain()
  const tabId = tab.activeTabId!
  const sessionId = tab.tabs.find(candidate => candidate.id === tabId)!.lastSessionId!
  const terminal = h.spawns[0]!
  for (const id of [sessionId, FORK]) {
    await mkdir(dirname(sessionPath(id)), { recursive: true })
    await writeFile(sessionPath(id), line('session.start', { sessionId: id, startTime: new Date().toISOString() }))
  }
  await appendFile(sessionPath(sessionId), line('user.message', { content: 'hello', interactionId: 'one' })
    + line('assistant.turn_start', { turnId: 'one' })
    + line('assistant.message', { interactionId: 'one', phase: 'final_answer', content: 'Hi.' })
    + line('assistant.turn_end', { turnId: 'one' }))
  await writeFile(lockPath(sessionId), '')
  h.configureBinding(tabId, 7700, [7700])
  await h.refreshRecords(tabId)
  terminal.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await h.request('desktop:write-tab', tabId, '\x1b[A')
  // Keep the background pump idle while the recalled prompt's quiet period elapses.
  await passTime(5_200)
  const written = terminal.written.length

  // The person discards the handoff the clear was for while the check reads the store: nothing is left to make room for.
  const reader = h.bindingReader(tabId) as unknown as { read: (...args: unknown[]) => Promise<unknown> }
  const read = reader.read.bind(reader)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let reading = false
  reader.read = async (...args) => { reading = true; await gate; return read(...args) }
  h.queueMeetingDelivery(tabId, 'post')
  const pumping = h.pumpMeetingDelivery()
  await waitFor(() => reading, value => value, 'the recipient check is reading the store')
  const queued = (await h.request('desktop:get-state')).workflowDeliveries?.find(delivery => delivery.state === 'queued')
  assert.ok(queued, 'the handoff is in the journal')
  await h.request('desktop:delivery-action', queued!.id, 'discard')
  release()
  await pumping
  reader.read = read
  assert.deepEqual(terminal.written.slice(written), [], 'no Ctrl+C for a message that is no longer waiting')

  // The same CLI resumes the other conversation in its existing folder: only a fresh read of the store sees it.
  await writeFile(lockPath(FORK), '')
  await appendFile(sessionPath(FORK), line('session.resume', { resumeTime: new Date().toISOString() }))
  h.queueMeetingDelivery(tabId, 'post')
  await h.pumpMeetingDelivery()
  assert.deepEqual(terminal.written.slice(written), [], 'no Ctrl+C, and no paste, while another conversation may receive them')

  await rm(lockPath(FORK))
  await h.refreshRecords(tabId)
  await waitFor(async () => {
    await h.pumpMeetingDelivery()
    return terminal.written.slice(written)
  }, input => input[0] === '\x03' && input.some(text => text.includes('automatic meeting material')), 'alone again, the recalled prompt is cleared and the material typed')
}))

test('a slash-command join refused while the tab switches clears its dialog flag too, once the switch commits by itself (#352)', async () => fixture(async (harness, directory) => {
  const r = await resumedReviewer(harness, directory)
  const prompt = '/review-meeting join meeting ZZZZ'
  await r.type(prompt, '\r')
  await r.record(prompt, 'join')
  assert.equal((await r.helper('join')).ok, false, 'there is no such meeting')
  await r.finishTurn('join')
  r.staleHints()
  await passTime(1600)
  await r.closeOther()
  assert.equal((await harness.request('desktop:get-state')).tabs.find(tab => tab.id === r.tabId)?.lastSessionId, FORK, 'alone, the resumed conversation is the tab\'s')
  assert.doesNotMatch(harness.meetingBlockReason(r.tabId) ?? '', /dialog|prompt box/, 'the command started a turn, so no dialog holds back composed tasks')
}))

test('an overlapping stale control cannot close the meeting accepted by another retained session', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const path = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  await mkdir(dirname(path(FORK)), { recursive: true })
  await writeFile(path(FORK), line('session.start', { sessionId: FORK, startTime: '2026-10-29T00:00:00Z' }))
  const state = await harness.createMain()
  const tab = state.tabs.find(candidate => candidate.id === state.activeTabId)!
  const a = tab.lastSessionId!, b = FORK
  await mkdir(dirname(path(a)), { recursive: true })
  await writeFile(path(a), line('session.start', { sessionId: a, startTime: new Date().toISOString() })
    + line('user.message', { content: 'start a meeting in A', interactionId: 'a1' }))
  await writeFile(join(dirname(path(a)), 'inuse.11.lock'), '')
  harness.configureBinding(tab.id, 10, [10, 11])
  assert.equal((await harness.meetingCommand(tab.id, 'start', a)).ok, true)
  await writeFile(join(dirname(path(b)), 'inuse.11.lock'), '')
  await appendFile(path(b), line('session.resume', { resumeTime: new Date().toISOString() })
    + line('user.message', { content: 'start a meeting in B', interactionId: 'b1' }))

  let reached!: () => void, release!: () => void
  const stableBindingRead = new Promise<void>(resolve => { reached = resolve })
  const proceed = new Promise<void>(resolve => { release = resolve })
  const reader = harness.bindingReader(tab.id)
  const read = reader.read.bind(reader)
  let held = false
  reader.read = async (current, requested) => {
    const result = await read(current, requested)
    if (!held && current === b && requested === b) {
      held = true
      reached()
      await proceed
    }
    return result
  }
  try {
    const startingB = harness.meetingCommand(tab.id, 'start', b)
    await stableBindingRead
    // A is still the committed tab session. Queue its end while B's final ownership read is suspended.
    const endingA = harness.meetingCommand(tab.id, 'end', a)
    release()
    const started = await startingB
    assert.equal(started.ok, true, started.message)
    assert.equal((await endingA).ok, false)
    const after = await harness.request('desktop:get-state')
    assert.equal(after.tabs.find(candidate => candidate.id === tab.id)?.lastSessionId, b, 'the rejected control must not restore A')
    const open = after.meetings?.filter(meeting => meeting.hostTabId === tab.id && meeting.stage !== 'closed')
    assert.equal(open?.length, 1, 'B\'s accepted meeting must remain open')
    assert.match(started.message, new RegExp(`Meeting ${open![0]!.id} is open`))
  } finally { release() }
}))

for (const kind of ['post', 'add-dir'] as const) test(`restored meeting ${kind} reaches its initial recipient before the CLI creates an in-use lock`, async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Restored host', lastSessionId: SOURCE }]
  const path = join(directory, 'session-state', SOURCE, 'events.jsonl')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify({ type: 'session.start', data: { sessionId: SOURCE, startTime: '2026-10-29T00:00:00Z' } }) + '\n')
  await harness.restoreSaved()
  const state = await harness.request('desktop:get-state')
  const tab = state.tabs.find(candidate => candidate.id === state.activeTabId)!
  const spawn = harness.spawns[0]!
  assert.ok(spawn.args.includes(`--resume=${SOURCE}`))
  harness.configureBinding(tab.id, 10, [10, 11])
  await harness.refreshRecords(tab.id)
  await harness.request('desktop:write-tab', tab.id, '\x1b[?1;2c\x1b]11;rgb:0000/0000/0000\x1b\\')
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await passTime(1_600)
  harness.queueMeetingDelivery(tab.id, kind)
  await harness.pumpMeetingDelivery()
  assert.ok(spawn.written.some(text => text.includes('automatic meeting material')), 'initial no-owner recipient takes its first delivery')
  if(kind==='post')assert.equal((await harness.request('desktop:get-state')).workflowDeliveries?.[0]?.state,'submitted','meeting intent is durable before Enter')
  await pause(350)
  assert.equal(spawn.written.at(-1), '\r', 'delivery was submitted')
  assert.equal((await harness.meetingCommand(tab.id, 'start')).ok, false, 'startup delivery cannot authorize creating a meeting')
}))

for (const kind of ['post', 'add-dir'] as const) test(`automatic meeting ${kind} verifies the recipient after a no-hint resume into an existing directory`, async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const path = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  const state = await harness.createMain()
  const tab = state.tabs.find(candidate => candidate.id === state.activeTabId)!
  const a = tab.lastSessionId!, b = FORK
  for (const id of [a, b]) {
    await mkdir(dirname(path(id)), { recursive: true })
    await writeFile(path(id), line('session.start', { sessionId: id, startTime: new Date().toISOString() }))
  }
  await writeFile(join(dirname(path(a)), 'inuse.11.lock'), '')
  harness.configureBinding(tab.id, 10, [10, 11])
  await harness.refreshRecords(tab.id)
  const spawn = harness.spawns[0]!
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await passTime(1_600)
  harness.queueMeetingDelivery(tab.id, kind)
  await harness.pumpMeetingDelivery()
  assert.ok(spawn.written.some(text => text.includes('automatic meeting material')), 'unique recipient takes the delivery')
  await passTime(2_400) // Let Enter submit and the prompt draft become quiet again.
  const before = spawn.written.length
  await writeFile(join(dirname(path(b)), 'inuse.11.lock'), '')
  await appendFile(path(b), line('session.resume', { resumeTime: new Date().toISOString() }))
  harness.queueMeetingDelivery(tab.id, kind)
  await harness.pumpMeetingDelivery()
  assert.equal(spawn.written.length, before, 'retaining B blocks automatic terminal input before any helper hint or output')
  assert.equal((await harness.request('desktop:get-state')).tabs.find(candidate => candidate.id === tab.id)?.lastSessionId, a)
}))

test('only Settings can forget saved meeting permissions', async () => fixture(async (h, directory) => {
  configure(h, directory)
  const path = join(directory, 'meeting-change-grants.json')
  await writeFile(path, JSON.stringify({ version: 1, folders: ['existing'] }))
  await assert.rejects(async () => h.request('desktop-settings:clear-meeting-permissions'), /untrusted renderer/i)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).folders, ['existing'])
  await h.requestSettings('desktop-settings:clear-meeting-permissions')
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { version: 3, folders: [] })
}))

test('the meeting strip removes a closed meeting with its runs in one request, refuses anything still open, and keeps the records', async t => fixture(async (h, directory) => {
  const gitExe = await findGitForTests()
  if (!gitExe) return t.skip('Git unavailable')
  const repo = join(directory, 'strip-repo')
  await mkdir(repo, { recursive: true })
  const plain = (...args: string[]): string => execFileSync(gitExe.path, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, encoding: 'utf8' })
  plain('init', '-q', '-b', 'main')
  await writeFile(join(repo, 'doc.md'), 'v1\n')
  plain('add', '.')
  plain('commit', '-qm', 'init')

  const { capabilities } = configure(h, directory)
  const profile = createWorkspaceProfile(repo, 'default')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()

  const run = await h.setupHiddenMeetingReviewerForTest({ profileId: profile.id, projectPath: repo, commit: null })
  await assert.rejects(h.request('desktop:hide-strip-items', { meetings: [run.meetingId], groups: [] }), /Only a closed meeting/)
  await assert.rejects(h.request('desktop:hide-strip-items', { meetings: [], groups: [run.groupId] }), /Only a finished reviewer run/)
  await assert.rejects(h.request('desktop:hide-strip-items', { meetings: [], groups: [] }), /Nothing to remove/)

  await h.request('desktop:meeting-action', run.meetingId, 'stop')
  const closed = await h.request('desktop:get-state')
  assert.equal(closed.meetings?.find((m) => m.id === run.meetingId)?.stage, 'closed')
  assert.equal(closed.tempReviewerGroups?.find((g) => g.id === run.groupId)?.stage, 'ended')
  assert.equal(typeof closed.tempReviewerGroups?.find((g) => g.id === run.groupId)?.endedAt, 'number')

  // All or nothing: an unknown member refuses the whole request, and the closed meeting stays shown.
  await assert.rejects(h.request('desktop:hide-strip-items', { meetings: [run.meetingId], groups: ['00000000-0000-4000-8000-000000000000'] }), /no longer listed/)
  assert.ok((await h.request('desktop:get-state')).meetings?.some((m) => m.id === run.meetingId))

  await h.request('desktop:hide-strip-items', { meetings: [run.meetingId], groups: [run.groupId] })
  const hidden = await h.request('desktop:get-state')
  assert.equal(hidden.meetings?.some((m) => m.id === run.meetingId), false, 'the closed meeting leaves the strip')
  assert.equal(hidden.tempReviewerGroups?.some((g) => g.id === run.groupId), false, 'and so does its run')
  // Display only: the run's record is still there, so the existing delete action still finds it.
  await h.request('desktop:temp-reviewer-action', run.groupId, 'dismiss-ended')
}))
