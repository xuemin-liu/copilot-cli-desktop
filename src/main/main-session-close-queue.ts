/**
 * Closing sessions: applying a session name, unloading a tab, the close queue and cleaning up a session worktree.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { withLocalGitWorktreeLock } from './pr-review-launch.js'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  app,
  session as electronSession,
  shell,
} from 'electron'
import {
  inspectDesktopWorktree,
  isDesktopWorktreeFolder,
  removeDesktopWorktree,
  sameCleanupPreview,
  worktreeCleanupDecision,
  WorktreeKeptError,
} from './session-worktree-cleanup.js'
import {
  exists,
  keepReason,
  sameRegistration,
} from './session-worktree-operation.js'
import {
  GitRunner,
  resolveGitExecutable,
} from './git-runner.js'
import {
  shutdownActiveReviewerSeats,
  snapshotReviewerSeat,
} from './pr-temp-reviewers.js'
import { isCatalogTab } from './desktop-session-catalog.js'
import { copilotSessionRoot } from './session-fork.js'
import { resolveLinkedWorktree } from './git-discovery.js'
import type { DesktopSessionTab } from './types.js'
import { samePath } from './host-path.js'
import {
  adoptCopilotTitle,
  closeTab,
  confirmTabRename,
  ownedSessionWorktree,
} from './session-tab-machine.js'
import type { DesktopState } from './types.js'
import { browserProfilePaths } from './browser-profile.js'
import {
  browserProfileHasPartition,
  clearBrowserStorage,
  removeBrowserLaunch,
  removeBrowserProfileSettings,
} from './browser-cleanup.js'
import { usesHostCliQuota } from './cli-quota-types.js'
import { forgetMeetingSession } from './main-meeting-commands.js'
import {
  teardownTempReviewerSeats,
  withTempSeatArea,
} from './main-pr-reviewers.js'
import {
  releaseMeetingReviewerSeat,
  settleMeetingReviewerGate,
} from './main-meeting-reviewers.js'
import {
  logBrowserError,
  sessionWindows,
} from './main-tool-windows.js'
import {
  persistProfileTabs,
  refreshMenus,
  showNotification,
} from './main-window-tray.js'
import {
  ambiguousCloseSummarySessions,
  meetingTabTags,
  meetingTabTagsFolder,
  unverifiedSwitchSources,
} from './main-other-cli.js'
import type { UpdateSleepTarget } from './main-app-update.js'
import {
  cancelCloseSummariesForTab,
  CLOSE_SUMMARY_SAVE_FAILED,
  matchesCloseSummarySession,
  setTabSessionId,
  takeCloseSummary,
} from './main-close-summary.js'
import {
  closedCatalogSession,
  closedNativeKey,
} from './main-session-catalog.js'
import { switchRecipients } from './main-agent-switch.js'
import { retireAndCleanupQuotaSpawn } from './main-usage-update.js'
import {
  managedTabs,
  queueTabTransition,
  reportWslCleanup,
  sessionOutputSequences,
  shuttingDown,
  unloadingSessions,
  unrestoredProfileTabs,
} from './main-state.js'
import { noteTurn } from './main-git-runtime.js'
import {
  knownReviewerSessionIds,
  reviewerTasks,
} from './main-reviewer-tasks.js'
import {
  destroySessionWindow,
  snapshot,
  syncTabState,
} from './main-session-windows.js'
import { startedSessions } from './main-session-launch.js'
import {
  cancelInputBeforeClose,
  flushSessionName,
  followActiveTabWorkspace,
  forgetSessionName,
  generatedRenames,
  sendSessionRename,
  sessionNameAction,
  sessionNameRoots,
  terminalSizes,
} from './main-session-names.js'
import {
  askToRemoveWorktree,
  openTabUsesFolder,
  provisionalCatalogTabs,
  type SessionCloseOptions,
  type ToolRelease,
  withSessionWorktree,
} from './main-session-close.js'
import {
  broadcastState,
  copilotSessionStored,
  launchId,
  linuxWorktrees,
  meetingControl,
  meetingHub,
  meetingReviewers,
  projectTools,
  saveClosedSessionPreview,
  sessionLogs,
  tempReviewers,
  writeAppLog,
} from './main.js'
import {
  cliQuotaService,
  desktopConfig,
  followups,
  multipleDocuments,
  projectToolService,
  setTabsState,
  setWorktreeCleanupQueue,
  tabsState,
  worktreeCleanupQueue,
} from './main-variables.js'
import { gitServiceInstance } from './main-git-service.js'
import {
  reviewReservations,
  sweepReviewerAreas,
} from './main-workflow-stores.js'
import {
  focusedPeekTabId,
  setFocusedPeekTabId,
} from './main-document-mode.js'
import { cancelHeldInput } from './main-tab-selection.js'
import { saveClosedSessionArchive } from './main-dormant-tabs.js'
import { desktopControl } from './main-desktop-control-start.js'

export async function applySessionName(tabId: string): Promise<boolean> {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  if (!tab) return false
  const action = sessionNameAction(tab)
  if (action.kind === 'adopt') {
    setTabsState(adoptCopilotTitle(tabsState, tabId, action.title))
    return true
  }
  if (action.kind === 'confirmed') {
    generatedRenames.delete(tabId)
    setTabsState(confirmTabRename(tabsState, tabId))
    return true
  }
  if (action.kind === 'rename') await sendSessionRename(tabId)
  return false
}

/** Stops a session's process and its browser to free their memory, but keeps the tab: it becomes Not running, keeping
 * its conversation, folder and browser data, and resumes when Resume (Restart) is chosen. */
export async function unloadSessionTab(tabId: string, update?: {
  check: (transition: Promise<unknown>) => void
  target: UpdateSleepTarget
}): Promise<DesktopState> {
  const requested = tabsState.tabs.find(tab => tab.id === tabId)
  if (!update && requested && !requested.remote && !requested.tempReviewer && !requested.reviewer && requested.status !== 'dormant') cancelInputBeforeClose(tabId)
  const transition = queueTabTransition(tabId, async (): Promise<DesktopState> => {
    update?.check(transition)
    const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
    if (!tab) throw new Error('This session tab no longer exists')
    if (tab.remote && !update) throw new Error('A remote session cannot be unloaded')
    if (tab.tempReviewer) throw new Error('Temporary PR reviewer sessions cannot be unloaded; use Stop reviewers or Dismiss instead')
    if (tab.reviewer) throw new Error('Sandboxed PR review sessions cannot be unloaded; close the tab to end the review')
    if (tab.status === 'dormant') return snapshot()
    const finishTools = await projectTools().releaseSession(tabId, !tab.remote)
    if (!finishTools) {
      if (update) throw new Error('A tool prevented the session from sleeping.')
      return snapshot()
    }
    try {
      update?.check(transition)
      if (!update) cancelInputBeforeClose(tabId)
      const managed = managedTabs.get(tabId)
      if (managed) {
        // A closing rename types into the PTY. Keep renamePending for Resume instead during updates.
        if (!update) await flushSessionName(tabId).catch((error) => void writeAppLog(`Could not rename session ${tabId} before unloading: ${String(error)}`))
        if (update) {
          // Only a silent sleep relies on the conversation still being saved.
          if (update.target.quiet && (!tab.lastSessionId || !await copilotSessionStored(tab.lastSessionId))) {
            throw new Error('The saved conversation changed. Try the update again.')
          }
          update.check(transition)
          cancelHeldInput(tabId)
          // A force-kill timeout can resolve stop before exit, even on backends without a PID.
          let exited = false
          const onExit = (): void => { exited = true }
          managed.session.once('exit', onExit)
          // An ID published while the dialog was open already belongs to the live tab.
          // Only suppress the last folder scan for overlapping tabs that are still unbound.
          const skipDiscovery = managed.session.lastSessionId === null && ambiguousCloseSummarySessions.has(managed.session)
          try { await managed.session.stop({ skipDiscovery }) }
          finally { managed.session.off('exit', onExit) }
          if (!exited || managed.session.processId !== null) throw new Error('The CLI process has not exited.')
        } else {
          // The CLI may clear the screen or leave its alternate buffer during shutdown.
          unloadingSessions.add(managed.session)
          await managed.session.stop().catch((error) => void writeAppLog(`Failed to stop session ${tabId}: ${String(error)}`))
        }
        // A stop can return before `exit` fires, and the listeners go next.
        retireAndCleanupQuotaSpawn(tabId, true)
        noteTurn((turns) => turns.tabClosed(tabId))
        managed.session.removeAllListeners()
        managedTabs.delete(tabId)
        if (usesHostCliQuota(tab)) cliQuotaService?.noteRegularTabExited(tab.cli ?? 'copilot', tabId)
        if (managed.session.lastSessionId) setTabsState(setTabSessionId(tabsState, tabId, managed.session.lastSessionId))
      }
      forgetSessionName(tabId)
      // An unloaded session cannot answer: it leaves its meeting (closing it, for a host).
      if (!update || !meetingHub.views().some(meeting => meeting.stage !== 'closed')) forgetMeetingSession(tabId)
      // Until the tab is marked as not running, a browser request finds it closing rather than creating a new browser.
      await projectToolService?.stopBridge(tabId)
      // Keep local folders and worktrees protected for Resume. An update only ends a remote connection.
      const status = tab.remote ? 'completed' : 'dormant'
      setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => candidate.id === tabId
        ? { ...candidate, status, processId: null, activity: null, activityDetail: null,
            ...(update?.target.holdSideChat ? { withholdAutoStart: true as const } : {}) }
        : candidate) })
      if (multipleDocuments) destroySessionWindow(tabId)
      else sessionWindows.get(tabId)?.close()
      syncTabState()
      persistProfileTabs()
      broadcastState()
      refreshMenus()
      return snapshot()
    } finally { finishTools() }
  })
  return transition
}

export async function queueSessionClose(tabId: string, options: SessionCloseOptions, early?: () => Promise<ToolRelease> | undefined): Promise<DesktopState> {
  const { automation } = options
  const preview = automation ? undefined : takeCloseSummary(tabId, options.summaryToken, options.sender)
  if (!automation) cancelInputBeforeClose(tabId)
  // The running turn is only ended once the close goes ahead (below): a page can still refuse it (`beforeunload`).
  // Share the queue with restartSessionTab: closing a tab while its restart
  // is still in flight could otherwise stop the very session the restart is
  // about to replace, then delete the tab from tabsState — after which the
  // restart would still go on to managedTabs.set() a brand-new process for a
  // tab that no longer exists anywhere the app can reach it. Queueing (rather
  // than rejecting outright) means a Close that arrives mid-restart still
  // takes effect once the restart's turn finishes, instead of silently
  // dropping the user's click.
  return queueTabTransition(tabId, async () => {
    if (automation && !automation()) return snapshot()
    const finishTools = await (early?.() ?? projectTools().releaseSession(tabId, false))
    if (!finishTools) return snapshot()
    try {
      if (automation && !automation()) return snapshot()
      cancelCloseSummariesForTab(tabId)
      const closingBeforeStop = tabsState.tabs.find((tab) => tab.id === tabId)
      const closingSessionId = managedTabs.get(tabId)?.session.lastSessionId ?? closingBeforeStop?.lastSessionId ?? null
      if (closingBeforeStop?.reviewer) {
        const revokedTaskIds = new Set<string>()
        for (const [taskId, entry] of reviewerTasks) {
          if (entry.tabId === tabId) {
            revokedTaskIds.add(taskId)
            reviewerTasks.delete(taskId)
          }
        }
        for (const grant of followups?.list() ?? []) {
          if (grant.enabled && grant.role === 'reviewer' && (revokedTaskIds.has(grant.taskId) || (closingSessionId !== null && grant.sessionId === closingSessionId))) {
            try { followups?.pause(grant.id) } catch { /* Already paused or removed. */ }
          }
        }
      }
      if (!automation) {
        cancelInputBeforeClose(tabId)
        await projectToolService?.stopBridge(tabId)
      }
      const managed = managedTabs.get(tabId)
      const previewMatches = preview && managed?.session === preview.session && await matchesCloseSummarySession(preview).catch(() => false)
      if (managed) {
        if (!automation) await flushSessionName(tabId).catch((error) => void writeAppLog(`Could not rename session ${tabId} before closing: ${String(error)}`))
        if (automation && !automation()) return snapshot()
        await managed.session.stop().catch((error) => void writeAppLog(`Failed to stop session ${tabId}: ${String(error)}`))
        if (automation) await projectToolService?.stopBridge(tabId).catch(error => logBrowserError(String(error)))
        // A stop can return before `exit` fires, and the listeners go next.
        retireAndCleanupQuotaSpawn(tabId, true)
        noteTurn((turns) => turns.tabClosed(tabId))
        managed.session.removeAllListeners()
        managedTabs.delete(tabId)
        if (closingBeforeStop && usesHostCliQuota(closingBeforeStop)) {
          cliQuotaService?.noteRegularTabExited(closingBeforeStop.cli ?? 'copilot', tabId)
        }
      }
      const copilotRoot = sessionNameRoots.get(tabId) ?? copilotSessionRoot(process.env)
      forgetSessionName(tabId)
      terminalSizes.delete(tabId)
      forgetMeetingSession(tabId)
      meetingControl.forget(tabId)
      for (const [tag, owner] of meetingTabTags) {
        if (owner === tabId) {
          meetingTabTags.delete(tag)
          void rm(join(meetingTabTagsFolder(), `${tag}.json`), { force: true }).catch(() => {})
        }
      }
      // Read before the tab is dropped: its worktree is cleaned up once it is gone.
      const closing = tabsState.tabs.find((tab) => tab.id === tabId)
      const catalogClose = !options.failedCatalogResume && !provisionalCatalogTabs.has(tabId) && closing && isCatalogTab(closing, knownReviewerSessionIds)
        ? await closedCatalogSession(closing, managed?.session.lastSessionId ?? closing.lastSessionId, managed?.session.sessionCwd, copilotRoot)
        : null
      const reportBrowserError = (message: string): void => { void writeAppLog(message).catch(() => {}) }
      try {
        const profileId = tabsState.tabs.find(tab => tab.id === tabId)?.browserProfileId
        if (profileId) {
          const paths = browserProfilePaths(app.getPath('userData'), profileId)
          // Older versions gave each session its own browser profile; a session on the shared profile leaves it to the others.
          if (await browserProfileHasPartition(app.getPath('userData'), profileId)) {
            await clearBrowserStorage(electronSession.fromPartition(paths.partition), reportBrowserError)
          }
          await removeBrowserProfileSettings(app.getPath('userData'), profileId)
        }
      } catch (error) { reportBrowserError(`Failed to remove browser profile for ${tabId}: ${String(error)}`) }
      try { await desktopControl?.forget(tabId) }
      catch (error) { reportBrowserError(`Failed to turn off desktop control for ${tabId}: ${String(error)}`) }
      try { await removeBrowserLaunch(app.getPath('userData'), launchId, tabId) }
      catch (error) { reportBrowserError(`Failed to remove browser helper for ${tabId}: ${String(error)}`) }
      let summarySaveFailed = false
      if (catalogClose) {
        // A nonzero exit can end a long-running conversation. Exclude only a launch that never ran.
        const eligible = closingBeforeStop?.status === 'dormant' || (managed && startedSessions.has(managed.session))
        const intent = eligible && !catalogClose.tab.unverifiedDiscovery ? options.intent : undefined
        const confirmed = previewMatches && catalogClose.id === preview.catalogId && closedNativeKey(catalogClose) === preview.nativeKey
        if (confirmed) {
          try {
            await saveClosedSessionPreview(catalogClose, preview, intent)
          } catch (error) {
            summarySaveFailed = true
            void writeAppLog(`Could not save the close summary: ${String(error)}`).catch(() => {})
          }
        }
        if (!confirmed || summarySaveFailed) {
          try {
            await saveClosedSessionArchive(catalogClose, tabId, intent)
          } catch (error) {
            void writeAppLog(`Could not save the closed session record: ${String(error)}`).catch(() => {})
          }
        }
      }
      setTabsState(closeTab(tabsState, tabId))
      const saved = options.failedCatalogResume
      if (closing && saved && saved !== true) {
        // Background restoration can drain siblings during spawn. Return only this tab, atomically with removal.
        const pending = unrestoredProfileTabs.get(closing.workspaceProfileId) ?? []
        if (!pending.some(candidate => candidate.catalogId === saved.catalogId)) {
          unrestoredProfileTabs.set(closing.workspaceProfileId, [...pending, saved])
        }
      }
      if (focusedPeekTabId === tabId) setFocusedPeekTabId(null)
      if (closing?.tempReviewer) {
        const seat = tempReviewers.group(closing.tempReviewer.groupId)?.requiredSeats.get(closing.tempReviewer.seatId)
        if (seat && seat.tabId === tabId) {
          seat.tabId = null
          if (seat.lifecycle === 'starting' || seat.lifecycle === 'running') {
            tempReviewers.revokeSeat(seat, 'stopped', 'Reviewer tab was closed.')
          }
          await shutdownActiveReviewerSeats([snapshotReviewerSeat(seat)], reviewReservations(), undefined, withTempSeatArea)
        }
      }
      // The same for a meeting's hidden reviewer: its seat has no tab any more, and one that was in the meeting has left.
      const closedMeetingSeat = closing?.tempReviewer?.meetingId ? meetingReviewers.tabClosed(tabId) : null
      if (closedMeetingSeat) {
        await releaseMeetingReviewerSeat(closedMeetingSeat.seat, 'This reviewer\'s tab was closed.', { fromCloseTab: true }).catch(() => {})
        if (closedMeetingSeat.wasLive) settleMeetingReviewerGate(closedMeetingSeat.group)
      }
      // Runs this tab hosted that had already ended stay whole for a late host-key wait or finish, bounded per workspace.
      tempReviewers.hostTabClosed(tabId)
      const hostedTempGroup = tempReviewers.activeForHost(tabId)
      if (hostedTempGroup) {
        const seats = tempReviewers.endGroup(hostedTempGroup.id, 'stopped', 'Host session closed.')
        void teardownTempReviewerSeats(seats).finally(() => {
          tempReviewers.forgetEnded(hostedTempGroup.id)
          broadcastState()
        })
      }
      syncTabState()
      followActiveTabWorkspace()
      destroySessionWindow(tabId)
      persistProfileTabs()
      await sessionLogs.settled(tabId)
      sessionLogs.forget(tabId)
      switchRecipients.delete(tabId)
      unverifiedSwitchSources.delete(tabId)
      sessionOutputSequences.delete(tabId)
      broadcastState()
      refreshMenus()
      if (closing?.reviewer) void sweepReviewerAreas().catch(() => {})
      if (closing && !automation && !options.failedCatalogResume) cleanUpSessionWorktree(closing)
      if (summarySaveFailed) throw new Error(CLOSE_SUMMARY_SAVE_FAILED)
      return snapshot()
    } finally { finishTools() }
  })
}

/**
 * After a session tab closes, remove the worktree the desktop made for it, as Settings → General says: without asking
 * when nothing can be lost, otherwise after a prompt (or never). Only the desktop's own `desktop-*` worktrees qualify; an
 * existing worktree the session was started in, a side chat's folder and one another open tab uses are left alone.
 */
function cleanUpSessionWorktree(tab: DesktopSessionTab): void {
  if (tab.wslDistro) {
    void linuxWorktrees.closed(tab).catch((error: unknown) => {
      reportWslCleanup(`${tab.wslDistro} · ${tab.wslWorktree?.path}\n${error instanceof Error ? error.message : 'Check Git → Branches.'}`)
    })
    return
  }
  const folder = ownedSessionWorktree(tab)
  if (!folder || !isDesktopWorktreeFolder(folder)) return
  if (desktopConfig.worktreeCleanup === 'keep') return
  const log = (message: string): void => { void writeAppLog(message).catch(() => {}) }
  const notify = (title: string, message: string): void => {
    log(`${title}: ${message} (${folder})`)
    // A rejected queue would skip every later cleanup.
    try { showNotification(title, `${message}\n${folder}`.trim()) }
    catch (error) { log(`Could not show a notification: ${String(error)}`) }
  }
  const kept = async (reason: string): Promise<void> => {
    const present = await exists(folder).catch(() => null)
    if (present !== false) notify(present ? 'Worktree kept' : 'Worktree cleanup skipped', reason)
  }
  const unavailable = async () => shuttingDown() || desktopConfig.worktreeCleanup === 'keep' || await openTabUsesFolder(folder)
  const owned = async () => {
    if (!tab.ownsLaunchWorktree) return true
    // Dormant tabs may only have a saved path. Verify it still names a linked checkout of this project.
    const profile = desktopConfig.profiles.find(entry => entry.id === tab.workspaceProfileId)
    const linked = profile && !profile.wsl && await resolveLinkedWorktree(profile.path, folder)
    return !!linked && samePath(linked.root, folder)
  }
  setWorktreeCleanupQueue(worktreeCleanupQueue.then(async () => {
    if (await unavailable()) return
    if (!await owned()) return kept(keepReason('unknown'))
    const executable = await resolveGitExecutable()
    if (!executable) return kept('Git is unavailable. Check this worktree with git status before removing it.')
    const runner = new GitRunner({ gitPath: executable.path, gitVersion: executable.version, hooksDirectory: join(app.getPath('userData'), 'git-no-hooks') })
    const runGit = (request: Parameters<GitRunner['run']>[0]): ReturnType<GitRunner['run']> => runner.run(request)
    const inspect = () => inspectDesktopWorktree(folder, runGit).catch(() => null)
    let state = await inspect()
    // A just-stopped CLI may still be releasing a lock. Never wait for a paused operation or hold a lock while waiting.
    if (state?.operation === 'busy' && !state.locked) {
      await delay(1000)
      if (await unavailable()) return
      if (!await owned()) return kept(keepReason('unknown'))
      const retry = await inspect()
      if (!retry || !sameRegistration(state.registration, retry.registration)) return kept(keepReason('unknown'))
      state = retry
    }
    if (!state) return kept(keepReason('unknown'))
    if (state.operation !== 'idle') return kept(keepReason(state.operation))
    const decision = worktreeCleanupDecision(desktopConfig.worktreeCleanup, state)
    const asked = decision === 'ask'
    if (decision === 'keep' || (asked && !await askToRemoveWorktree(state))) return
    if (await unavailable()) return
    // Either the prompt or a lock wait can outlive the preview. Inspect inside all three guards.
    const service = gitServiceInstance()
    if (!service) return
    const remove = async (): Promise<void> => {
      if (await unavailable()) return
      if (!await owned()) return kept(keepReason('unknown'))
      const current = await inspect()
      if (!current) return kept(keepReason('unknown'))
      if (current.operation !== 'idle') return kept(keepReason(current.operation))
      if (!sameCleanupPreview(state, current)) return kept('The worktree changed. Check git status before removing it.')
      if (await unavailable() || (!asked && worktreeCleanupDecision(desktopConfig.worktreeCleanup, current) !== 'remove')) return
      const removed = await removeDesktopWorktree(current, runGit, { trash: (path) => shell.trashItem(path) })
      log(`Removed the worktree of a closed session${removed.branchDeleted ? ' and its branch' : ''}: ${current.path}`)
      if (removed.warning) notify('Worktree removed', removed.warning)
    }
    await service.withWorktreeRemoval(folder, () => withSessionWorktree(folder, () => withLocalGitWorktreeLock(runner, state.mainPath, remove)))
  }).catch(async (error: unknown) => {
    if (error instanceof WorktreeKeptError) return kept(error.message)
    notify('Worktree cleanup failed', error instanceof Error ? error.message : String(error))
  }))
}
