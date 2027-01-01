/**
 * Events of a running session: wiring a session's output, exit and state changes to its tab, the permission mode,
 * and the throttled activity broadcast.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { wslLaunchIds } from './wsl-session.js'
import { wslPromptActivity } from './wsl-attachments.js'
import type { SessionPermissionMode } from './permission-modes.js'
import type {
  PtySession,
  PtySessionExit,
} from './pty-session.js'
import { isForkSessionId } from './copilot-rpc.js'
import { isCatalogTab } from './desktop-session-catalog.js'
import { PromptDraft } from './session-name-sync.js'
import { TrustScreenTracker } from './bundled-skills.js'
import {
  confirmTabRename,
  setTabPermissionMode,
  setTabProcessId,
  setTabStatus,
  touchTab,
} from './session-tab-machine.js'
import type { DesktopEvent } from './types.js'
import { usesHostCliQuota } from './cli-quota-types.js'
import {
  deliveryGrants,
  endMeetingJournal,
  meetingReader,
  sessionLastOutputAt,
} from './main-meeting-delivery.js'
import { wslMeetings } from './main-wsl-meetings.js'
import {
  forgetMeetingSession,
  onMeetingIdle,
  onMeetingRecord,
} from './main-meeting-commands.js'
import {
  reconcileTempReviewerSeatEvidence,
  tempSeatLaunchCancelled,
} from './main-pr-reviewers.js'
import {
  onMeetingCopilotSeatSwitched,
  onMeetingReviewerExit,
} from './main-meeting-reviewers.js'
import { logBrowserError } from './main-tool-windows.js'
import {
  handleDesktopEvent,
  persistProfileTabs,
  refreshMenus,
} from './main-window-tray.js'
import {
  discoveredCloseSummarySessions,
  unverifiedSwitchSources,
} from './main-other-cli.js'
import { observe } from './main-workspaces.js'
import {
  setTabSessionId,
  startAutomaticTitle,
  titleRequests,
  verifyDiscoveredCloseSummary,
} from './main-close-summary.js'
import {
  isProtectedSession,
  switchRecipients,
} from './main-agent-switch.js'
import { quoteTrust } from './main-file-tabs.js'
import {
  managedTabs,
  sessionCwdGenerations,
  sessionOutputSequences,
  shuttingDown,
  unloadingSessions,
} from './main-state.js'
import {
  noteTurn,
  sessionStateOf,
} from './main-git-runtime.js'
import { wslQuestionEchoes } from './main-git-notes.js'
import { noteReviewActivity } from './main-automation.js'
import { endAutomatic } from './main-followups.js'
import { knownReviewerSessionIds } from './main-reviewer-tasks.js'
import {
  syncTabState,
  terminalWindow,
} from './main-session-windows.js'
import { startedSessions } from './main-session-launch.js'
import { settleEndedTempSeat } from './main-session-start.js'
import {
  copilotNames,
  forgetSessionName,
  otherCliInput,
  promptDrafts,
  refreshSessionNames,
  renamesSent,
  wslLocalConversations,
  wslReviewIntents,
} from './main-session-names.js'
import {
  endDesktopSends,
  firstConversations,
  wslPromptRecovery,
} from './main-desktop-sends.js'
import {
  automationCloses,
  broadcastState,
  followUpConfirmations,
  gitResolvers,
  meetingHub,
  meetingOutbox,
  nativeHosts,
  sessionLogs,
  taskWarnings,
  tempReviewers,
  writeAppLog,
  wslTelemetry,
} from './main.js'
import {
  activityBroadcastMs,
  activityBroadcastTimer,
  automations,
  cliQuotaService,
  desktopConfig,
  gitService,
  projectToolService,
  setActivityBroadcastTimer,
  setTabsState,
  tabsState,
  usageService,
} from './main-variables.js'
import { applySessionCwd } from './main-fan-out.js'
import {
  cancelGeneratedRename,
  cancelHeldInput,
  trackSessionName,
} from './main-tab-selection.js'
import { scheduleMeetingPump } from './main-reviewer-seats.js'
import { transferGrants } from './main-session-reopen.js'
import { desktopControl } from './main-desktop-control-start.js'
import { preparingUpdate } from './main-ipc-settings.js'

/**
 * Tool starts and completions change a tab's activity line many times a second. They are shown at most a second late,
 * by one broadcast for all tabs. A timer per tab sent the whole state once a second for every busy tab: five sessions
 * working meant five full snapshots a second, each built and sent to every window.
 */
export function scheduleActivityBroadcast(): void {
  if (activityBroadcastTimer) return
  setActivityBroadcastTimer(setTimeout(() => {
    setActivityBroadcastTimer(null)
    // Nothing is left to show it to once the app is closing.
    if (shuttingDown()) return
    syncTabState()
    broadcastState()
  }, activityBroadcastMs))
}

/** Wires a session's lifecycle events to tab state for the given tab id.
 * Shared by session creation and restart, since a restarted tab keeps its
 * id but is backed by a brand-new `PtySession` instance. */
export function wireSessionEvents(id: string, session: PtySession, options: { awaitingResumeId?: boolean; nameFromHistory?: boolean } = {}): void {
  let awaitingResumeId = options.awaitingResumeId ?? false
  automationCloses.note(id, session, 'reset')
  deliveryGrants.delete(id)
  // A new process (a restart): no keep-going loop goes on, and a send of the old one is uncertain.
  endDesktopSends(id, 'closed')
  followUpConfirmations.clear(id)
  taskWarnings.clear(id)
  meetingReader(id).reset('process-attached')
  const wiredTab = tabsState.tabs.find((candidate) => candidate.id === id)
  const noteDelivery = (event: 'activity' | 'status' | 'binding' | 'reset') => {
    if (managedTabs.get(id)?.session === session) automationCloses.note(id, session, event)
    if (!wiredTab?.issueDelivery || managedTabs.get(id)?.session !== session) return
    const tab = tabsState.tabs.find(candidate => candidate.id === id)
    if (tab) automations?.workers?.note(tab, session, event)
  }
  if (wiredTab?.lastSessionId && isProtectedSession(wiredTab.lastSessionId)) switchRecipients.add(id)
  if (!wiredTab?.cli && desktopConfig.pendingCopilotImports?.length && !session.freshCopilotLaunch) switchRecipients.add(id)
  if (wiredTab && usesHostCliQuota(wiredTab)) {
    cliQuotaService?.noteRegularTabOpened(wiredTab.cli ?? 'copilot')
  }
  // Each new process of another CLI starts with an empty prompt and no trust screen seen yet.
  const naming = options.nameFromHistory ? startAutomaticTitle(id, session) : undefined
  // Submissions invalidate an old read but never trigger naming by themselves.
  if (naming) session.on('submit-input', () => naming.interrupt())
  if (wiredTab?.cli) {
    const draft = new PromptDraft({}, naming && (input => {
      if (input.kind === 'rename' || input.kind === 'switch') naming.stop()
      else naming.interrupt()
    }))
    otherCliInput.set(id, { session, draft, trust: new TrustScreenTracker() })
  } else {
    otherCliInput.delete(id)
    if (wiredTab?.wslDistro) {
      // Keep the same draft invalidation rules, without ever consulting the Windows store.
      forgetSessionName(id)
      if (!wiredTab.remote) trackSessionName(id, null, false)
      else promptDrafts.set(id, new PromptDraft())
    }
    quoteTrust.set(session, new TrustScreenTracker())
  }
  session.on('session-record-reset', (reason: string) => {
    if (managedTabs.get(id)?.session !== session) return
    noteDelivery(reason === 'monitor-attached' ? 'binding' : 'reset')
    titleRequests.get(id)?.abort()
    wslReviewIntents.get(session)?.invalidate()
    deliveryGrants.delete(id)
    endDesktopSends(id, 'changed')
    followUpConfirmations.clear(id)
    meetingReader(id).reset(reason)
  })
  session.on('screen-activity', () => {
    if (managedTabs.get(id)?.session !== session) return
    noteDelivery('activity')
    noteReviewActivity(id, session)
    if (wiredTab?.cli || wiredTab?.wslDistro) naming?.screen(session.screenActivity, !!session.lastSessionId)
    if (wiredTab?.wslDistro) {
      const other = otherCliInput.get(id)
      wslPromptActivity(wiredTab.cli ?? 'copilot', session.screenActivity, promptDrafts.get(id),
        other?.session === session ? other.draft : undefined)
      // Claude Code, Codex and Antigravity keep no Linux log: the screen says whether an invited turn ran and ended.
      if (wiredTab.cli) wslMeetings.get(session)?.invitation?.screen(session.screenActivity)
    }
    // Linux Copilot has no host event log to end approval suppression.
    if (wiredTab?.wslDistro && !wiredTab.cli) {
      const draft = promptDrafts.get(id)
      if (session.screenActivity === 'working' && draft) {
        const pending = wslPromptRecovery.get(draft)
        if (pending && pending.revision === draft.revision) pending.sawWorking = true
      }
      if (session.screenActivity === 'approval-needed') draft?.suppressContext()
      // A single key may answer a Linux approval without Enter. Discard those keys only for a visibly empty box.
      const workingFrame = draft?.approvalPending && session.screenActivity === 'working' && session.copilotInputFrame
      if (draft?.approvalPending && (session.idleCopilotPrompt === 'empty' || (workingFrame && workingFrame.empty))) {
        const pending = wslPromptRecovery.get(draft)
        const question = wslQuestionEchoes.get(session)
        const revision = draft.revision
        draft.clearApprovalInput()
        // This empty frame is itself the redraw after the last approval key.
        if (pending?.revision === revision) pending.revision = draft.revision
        // Clearing the approval tracker is a redraw. Preserve the question only if no keys intervened.
        if (question?.revision === revision) question.revision = draft.revision
      }
      else if (workingFrame || session.screenActivity === 'idle') draft?.approvalEnded()
    }
    scheduleActivityBroadcast()
  })
  session.on('reported-activity', () => {
    if (managedTabs.get(id)?.session === session) scheduleActivityBroadcast()
  })
  session.on('display-ready', () => {
    if (managedTabs.get(id)?.session === session) scheduleActivityBroadcast()
  })
  session.on('delivery-binding-changed', () => {
    if (managedTabs.get(id)?.session === session) automationCloses.note(id, session, 'binding')
    if (managedTabs.get(id)?.session === session) scheduleActivityBroadcast()
  })
  session.on('activity', () => {
    if (managedTabs.get(id)?.session !== session) return
    noteDelivery('activity')
    noteReviewActivity(id, session)
    if (session.activity !== 'idle') naming?.interrupt()
    // The detail event follows this broadcast. Drop the prior turn's tools immediately.
    setTabsState({ ...tabsState, tabs: tabsState.tabs.map(tab => tab.id === id
      ? { ...tab, activity: session.activity, activityDetail: session.activity === 'working' ? tab.activityDetail ?? null : null }
      : tab) })
    gitResolvers.observe(sessionStateOf)
    syncTabState()
    broadcastState()
    // A session doing something probably changed files; the Git panel (if open) refreshes shortly.
    const activeTab = tabsState.tabs.find((tab) => tab.id === id)
    const profileId = activeTab?.workspaceProfileId
    if (profileId) gitService?.requestRefresh(profileId)
    if (session.activity === 'idle') {
      observe(refreshSessionNames(), 'Could not read session names')
      // A turn that ended (an abort, say) took any approval it asked for with it: the next Enter is no answer to one.
      promptDrafts.get(id)?.approvalEnded()
      const turn = onMeetingIdle(id)
      if (!wiredTab?.cli && !wiredTab?.wslDistro && turn?.end === 'final' && !turn.desktop && turn.finalMessage?.trim()) {
        naming?.completed(!!session.lastSessionId)
      }
      noteTurn((turns) => turns.idle(id))
      if (activeTab && usesHostCliQuota(activeTab)
        && (activeTab.cli === 'claude' || activeTab.cli === 'antigravity')) {
        cliQuotaService?.noteTabActivityCompleted(id, activeTab.cli)
      }
    }
    if (session.activity === 'idle') {
      const idleSeat = tempReviewers.seatByTabId(id)
      if (idleSeat && idleSeat.group.stage !== 'ended' && idleSeat.seat.lifecycle === 'running' && !tempSeatLaunchCancelled(idleSeat.seat)) {
        const expectedRound = idleSeat.group.round
        const expectedGeneration = idleSeat.seat.generation
        void reconcileTempReviewerSeatEvidence(idleSeat.group, idleSeat.seat, 'idle', { expectedRound, expectedGeneration })
      }
    }
  })
  session.on('session-record', (line: string, live: boolean, recordEnd: number) => {
    if (managedTabs.get(id)?.session !== session) return
    onMeetingRecord(id, line, live, recordEnd)
  })
  session.on('activity-detail', () => {
    if (managedTabs.get(id)?.session !== session) return
    setTabsState({ ...tabsState, tabs: tabsState.tabs.map((tab) => tab.id === id ? { ...tab, activityDetail: session.activityDetail } : tab) })
    // Tool starts and completions are frequent; ride the debounced broadcast and skip the Git refresh.
    scheduleActivityBroadcast()
  })
  session.on('session-cwd', (cwd: string | null) => {
    if (managedTabs.get(id)?.session !== session) return
    const generation = (sessionCwdGenerations.get(id) ?? 0) + 1
    sessionCwdGenerations.set(id, generation)
    observe(applySessionCwd(id, session, cwd, generation), 'Could not inspect the session folder')
  })
  session.on('status', (status) => {
    if (status === 'running' || status === 'approval-needed') startedSessions.add(session)
    const pidBeforeStatus = managedTabs.get(id)?.session === session ? session.processId : null
    if (status === 'approval-needed') promptDrafts.get(id)?.suppressContext()
    setTabsState(setTabStatus(tabsState, id, status))
    noteDelivery('status')
    setTabsState(setTabProcessId(tabsState, id, session.processId))
    const tempSeat = managedTabs.get(id)?.session === session ? tempReviewers.seatByTabId(id) : null
    // A launch whoever is taking the seat over has cancelled: what its tab does now is no verdict on the seat.
    if (tempSeat && tempSeat.group.stage !== 'ended' && !tempSeatLaunchCancelled(tempSeat.seat)) {
      if (status === 'approval-needed') { tempSeat.seat.needsAttention = true; tempReviewers.wakeAll() }
      else if (status === 'running' && tempSeat.seat.needsAttention) { tempSeat.seat.needsAttention = false; tempReviewers.wakeAll() }
      else if (status === 'crashed' || status === 'completed') settleEndedTempSeat(tempSeat, status, pidBeforeStatus ?? session.processId, session.lastSessionId)
    }
    if (managedTabs.get(id)?.session === session && (status === 'completed' || status === 'crashed')) {
      void projectToolService?.stopBridge(id).catch(error => logBrowserError(String(error)))
      if (!shuttingDown()) onMeetingReviewerExit(id, status)
    }
    // A session whose process ended cannot answer: it leaves its meeting (closing it, for a host). Not while the app quits:
    // its meetings are saved as they stand and go on after the next start.
    if (managedTabs.get(id)?.session === session && (status === 'completed' || status === 'crashed') && !shuttingDown()) forgetMeetingSession(id)
    else scheduleMeetingPump(0)
    syncTabState()
    refreshMenus()
    broadcastState()
  })
  session.on('log', (chunk: string) => {
    sessionLastOutputAt.set(id, Date.now())
    transferGrants.get(session)?.trust?.noteOutput(chunk)
    quoteTrust.get(session)?.noteOutput(chunk)
    const otherInput = otherCliInput.get(id)
    if (otherInput?.session === session) otherInput.trust.noteOutput(chunk)
    promptDrafts.get(id)?.noteSessionPanelOutput(chunk)
    const sequence = (sessionOutputSequences.get(id) ?? 0) + 1
    sessionOutputSequences.set(id, sequence)
    // A Linux CLI may flush terminal output while being stopped or unloaded.
    if (!wiredTab?.wslDistro || session.acceptsInput) setTabsState(touchTab(tabsState, id))
    scheduleActivityBroadcast()
    // The PTY emits the redraw before parsing its session banner, which may span several chunks.
    const draft = otherInput?.draft ?? promptDrafts.get(id)
    if (draft?.awaitingConversation && (desktopConfig.protectedSessionIds?.length || desktopConfig.pendingCopilotImports?.length)) {
      awaitingResumeId = true
    }
    if (!awaitingResumeId && !switchRecipients.has(id)) {
      observe(sessionLogs.write(id, chunk), 'Could not write session log')
    }
    if (unloadingSessions.has(session)) return
    const window = terminalWindow(id)
    if (window && !window.isDestroyed()) window.webContents.send('desktop:tab-output', { tabId: id, data: chunk, sequence })
  })
  session.on('session-id', (sessionId: string) => {
    if (managedTabs.get(id)?.session !== session) return
    tempReviewers.hostLaunch(session, sessionId)
    if (sessionId && isProtectedSession(sessionId)) switchRecipients.add(id)
    if (!wiredTab?.cli && desktopConfig.pendingCopilotImports?.length) switchRecipients.add(id)
    if (isForkSessionId(sessionId)) {
      awaitingResumeId = false
      const other = otherCliInput.get(id)?.draft
      const draft = other ?? promptDrafts.get(id)
      // An explicit resume rules out a fresh conversation. An ordinary edit can set the
      // weaker "possible" flag, so let the history reader verify ownership after it settles.
      if (!wiredTab?.lastSessionId && draft?.explicitResumePending) naming?.stop()
      if (other && !other.awaitingConversation && !firstConversations.has(session)
        && tabsState.tabs.find(candidate => candidate.id === id)?.lastSessionId === null) firstConversations.set(session, sessionId)
      draft?.conversationIdentified()
    }
    const previous = tabsState.tabs.find(candidate => candidate.id === id)?.lastSessionId
    if (previous !== sessionId) {
      const grant = transferGrants.get(session)
      // Codex and Antigravity report their first ID from verified Linux discovery after launch.
      if (grant?.linux && grant.sessionId === null && previous === null && isForkSessionId(sessionId)
        && (grant.linux.cli === 'codex' || grant.linux.cli === 'antigravity') && grant.linux.launchId === wslLaunchIds.get(session)) {
        grant.sessionId = sessionId
      } else transferGrants.delete(session)
      taskWarnings.clear(id)
    }
    if (previous && previous !== sessionId) {
      naming?.stop()
      titleRequests.get(id)?.abort()
      cancelGeneratedRename(id, true)
      if (wiredTab?.wslDistro) {
        copilotNames.delete(id)
        setTabsState(confirmTabRename(tabsState, id))
      }
      renamesSent.delete(id)
      wslLocalConversations.delete(session)
      wslMeetings.get(session)?.close()
      if (wiredTab?.wslDistro) void desktopControl?.unregister(id, 'Turned off: the WSL conversation changed.').catch(error => logBrowserError(String(error)))
      // The tab switched to another conversation: a turn of the earlier one never ends here.
      noteTurn((turns) => turns.tabClosed(id))
      cancelHeldInput(id,true)
      endDesktopSends(id, 'changed')
      endAutomatic(id,false);endMeetingJournal(id,false)
      sessionLastOutputAt.delete(id)
      meetingHub.closeChatsForOwner(id)
      meetingHub.leave(id)
      meetingOutbox.forget(id)
      onMeetingCopilotSeatSwitched(id)
      nativeHosts.end(id)
    }
    setTabsState(setTabSessionId(tabsState, id, sessionId))
    if (!previous && isForkSessionId(sessionId)) naming?.identified()
    noteDelivery(previous && previous !== sessionId ? 'reset' : 'binding')
    const tab = tabsState.tabs.find((candidate) => candidate.id === id)
    if ((tab?.cli === 'codex' || tab?.cli === 'antigravity') && discoveredCloseSummarySessions.has(session)
      && !tab.wslDistro && isCatalogTab(tab, knownReviewerSessionIds)) {
      unverifiedSwitchSources.set(id, sessionId)
      void verifyDiscoveredCloseSummary(session, tab.cli, sessionId)
    }
    if (tab?.wslDistro && !tab.remote && !tab.cli) {
      const target = desktopConfig.profiles.find(p => p.id === tab.workspaceProfileId)?.wsl
      if (target?.name === tab.wslDistro) wslTelemetry.associate(target.guid, sessionId, tab.sideChat === true)
    } else if (tab && !tab.remote && !tab.cli) usageService?.associate(sessionId, tab.sideChat === true)
    syncTabState()
    persistProfileTabs()
    broadcastState()
  })
  session.on('permission-mode', (mode: SessionPermissionMode) => applySessionPermissionMode(id, session, mode))
  session.on('permission-monitor-error', (message: string) => {
    observe(writeAppLog(`Could not monitor session permissions: ${message}`), 'Could not write permission monitor error')
  })
  session.on('desktop-event', (event: DesktopEvent) => handleDesktopEvent(id, event))
  session.on('exit', (exit: PtySessionExit) => {
    naming?.stop()
    transferGrants.delete(session)
    if (managedTabs.get(id)?.session === session) {
      // Not for a session a restart already replaced: the tab's open turn would be the new session's.
      noteTurn((turns) => turns.tabClosed(id))
      void projectToolService?.stopBridge(id).catch(error => logBrowserError(String(error)))
      void desktopControl?.unregister(id, 'Turned off: the session ended.').catch(error => logBrowserError(String(error)))
    }
    usageService?.noteSourceChanged()
    if (managedTabs.get(id)?.session === session && session.lastSessionId) {
      setTabsState(setTabSessionId(tabsState, id, session.lastSessionId))
      const tab = tabsState.tabs.find((candidate) => candidate.id === id)
      if (!tab?.wslDistro && !tab?.remote && !tab?.cli) usageService?.associate(session.lastSessionId, tab?.sideChat === true)
    }
    if (usageService && !preparingUpdate) observe(usageService.collect(), 'Could not collect final session usage')
    const exitedTab = tabsState.tabs.find((candidate) => candidate.id === id)
    if (managedTabs.get(id)?.session === session && exitedTab && usesHostCliQuota(exitedTab)) {
      cliQuotaService?.noteRegularTabExited(exitedTab.cli ?? 'copilot', id)
    }
    syncTabState()
    persistProfileTabs()
    broadcastState()
    const window = terminalWindow(id)
    if (window && !window.isDestroyed()) window.webContents.send('desktop:tab-exit', { tabId: id, exit })
  })
}

function applySessionPermissionMode(id: string, session: PtySession, mode: SessionPermissionMode): void {
  if (managedTabs.get(id)?.session !== session) return
  const tab = tabsState.tabs.find((candidate) => candidate.id === id)
  if (!tab || tab.remote || tab.sessionPermissionMode === mode) return
  setTabsState(setTabPermissionMode(tabsState, id, mode))
  syncTabState()
  persistProfileTabs()
  broadcastState()
  refreshMenus()
}
