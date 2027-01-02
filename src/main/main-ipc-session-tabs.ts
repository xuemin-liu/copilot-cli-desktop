/**
 * IPC registrations for session tabs: desktop state, session windows, creating tabs, fan-out, activating,
 * renaming and closing tabs, session history and switching a session's agent.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { cleanTransferText } from './session-transfer-format.js'
import { ipcMain } from 'electron'
import { activeWorkspaceProfile } from './desktop-config.js'
import { isSessionTabId } from './external-targets.js'
import type {
  WslFanOutPaste,
  WslFanOutRequest,
} from './types.js'
import { SESSION_CLIS } from './session-cli.js'
import { isForkSessionId } from './copilot-rpc.js'
import {
  newSessionOptions,
  newSessionTitle,
} from './session-name.js'
import { wslWorktreeList } from './wsl-worktree-workspace.js'
import { taskPasteSequence } from './session-task.js'
import { listLinkedWorktrees } from './git-discovery.js'
import type { SessionWorktreeInfo } from './types.js'
import { isResumeMode } from './resume-args.js'
import {
  activeWorkspaceRegularTabId,
  sessionWindows,
  updateWindowPeek,
  writePromptPaste,
} from './main-tool-windows.js'
import {
  dockSessionTab,
  popOutSessionTab,
  refreshMenus,
} from './main-window-tray.js'
import {
  listSessionClis,
  OtherCliSettingsError,
} from './main-other-cli.js'
import { answerAutoCli } from './main-auto-cli.js'
import {
  cancelCloseSummary,
  CLOSE_SUMMARY_SAVE_FAILED,
  closeSummaryRequests,
  prepareCloseSummary,
  refineCloseSummary,
  renameFromHistory,
} from './main-close-summary.js'
import {
  listDesktopSessions,
  listSessionHistory,
} from './main-session-catalog.js'
import {
  type AgentSwitchReview,
  staleSwitch,
  switchSessionAgent,
  switchSource,
} from './main-agent-switch.js'
import {
  assertMainWindowSender,
  quoteTrust,
} from './main-file-tabs.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import { assertTrustedIpcSender } from './main-paths.js'
import { readConversationView } from './main-conversation.js'
import { pendingEditForTab } from './main-pending-edit.js'
import {
  assertSessionCommandSender,
  navigableSessionIds,
  ownsSessionTerminal,
  requestNewSession,
  sessionWindowId,
  snapshot,
  syncTabState,
} from './main-session-windows.js'
import { wslFanOutPastes } from './main-session-launch.js'
import {
  createSessionTab,
  startWslWorktreeSession,
} from './main-session-start.js'
import {
  createSessionWithAttachments,
  dialogChoices,
  withSessionChoices,
} from './main-attachments.js'
import {
  activateSessionTab,
  heldInput,
  promptDrafts,
} from './main-session-names.js'
import { wslPromptReady } from './main-desktop-sends.js'
import { closeByUser } from './main-session-close.js'
import { transferWindow } from './main-session-transfer.js'
import {
  canManageCloseSummary,
  requestReopenInMain,
} from './main-ipc-helpers.js'
import {
  broadcastState,
  sessionNavigation,
  wsl,
} from './main.js'
import {
  desktopConfig,
  mainWindow,
  multipleDocuments,
  setTabsState,
  setWorktreeCleanupQueue,
  tabsState,
  worktreeCleanupQueue,
} from './main-variables.js'
import {
  focusedPeekTabId,
  setFocusedPeekTabId,
} from './main-document-mode.js'
import {
  activeWslFanOut,
  fanOutSessions,
} from './main-fan-out.js'
import {
  pendingSessionCreations,
  setPendingSessionCreations,
} from './main-session-spawn.js'
import {
  renameSessionTab,
  selectSessionInMain,
} from './main-tab-selection.js'
import {
  latestSwitchRequest,
  previewAgentSwitch,
  reopenLastClosedSession,
} from './main-session-reopen.js'

let agentSwitchReview: AgentSwitchReview | undefined
export function setAgentSwitchReview(value: typeof agentSwitchReview): typeof agentSwitchReview { return agentSwitchReview = value }

export function registerDesktopStateIpc(): void {
  ipcMain.handle('desktop:get-state', (event) => {
    assertTrustedIpcSender(event)
    return snapshot(sessionWindowId(event.sender))
  })
}

export function registerSessionWindowIpc(): void {
  ipcMain.handle('desktop:new-session-from-window', event => {
    assertTrustedIpcSender(event)
    const id = sessionWindowId(event.sender)
    if (!multipleDocuments || !id || shuttingDown()) return
    if (activeWorkspaceRegularTabId() !== id) selectSessionInMain(id, false)
    requestNewSession(false)
  })
  ipcMain.handle('desktop:pop-out-tab', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId)) throw new Error('Invalid session tab')
    assertSessionCommandSender(event, tabId)
    popOutSessionTab(tabId)
    return snapshot()
  })
  ipcMain.handle('desktop:dock-tab', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId)) throw new Error('Invalid session tab')
    assertSessionCommandSender(event, tabId)
    return dockSessionTab(tabId)
  })
}

export function registerSessionCreateIpc(): void {
  ipcMain.handle('desktop:create-tab', (event, resumeMode: unknown, profileId: unknown, title: unknown, options: unknown) => {
    assertTrustedIpcSender(event)
    const override = isResumeMode(resumeMode) ? resumeMode : null
    const sessionTitle = newSessionTitle(title)
    const choices = newSessionOptions(options)
    if (profileId !== undefined && typeof profileId !== 'string') throw new Error('Invalid workspace profile')
    const profile = profileId === undefined ? activeWorkspaceProfile(desktopConfig) : desktopConfig.profiles.find((candidate) => candidate.id === profileId)
    if (profileId !== undefined && !profile) throw new Error('The selected workspace profile no longer exists')
    if (profile?.wsl && (choices.worktree === true || choices.worktreePath !== undefined)) {
      if (override !== 'new') throw new Error('A WSL worktree session is always a new session.')
      return startWslWorktreeSession(event, profile, sessionTitle, choices)
    }
    return createSessionTab(withSessionChoices(profile ?? null, choices), override, null, [], null, sessionTitle, {
      ...dialogChoices(choices),
      nameFromHistory: !sessionTitle && (override === null || override === 'new'),
      userInteractive: true,
    })
  })
  ipcMain.handle('desktop:list-session-clis', (event, profileId: unknown) => {
    assertTrustedIpcSender(event)
    if (profileId !== undefined) {
      const profile = desktopConfig.profiles.find(p => p.id === profileId)
      if (!profile) throw new Error('The selected workspace is unavailable.')
      if (profile.wsl) {
        assertMainWindowSender(event)
        return wsl.forProfile(profile.id).call({ op: 'clis' })
      }
    }
    return listSessionClis()
  })
  ipcMain.handle('desktop:auto-cli', (event, profileId: unknown, wait: unknown) => {
    assertTrustedIpcSender(event)
    const profile = desktopConfig.profiles.find(p => p.id === profileId)
    if (!profile) throw new Error('The selected workspace is unavailable.')
    if (profile.wsl) assertMainWindowSender(event)
    return answerAutoCli(profile, wait === true)
  })
  ipcMain.handle('desktop:list-session-worktrees', async (event, profileId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof profileId !== 'string') throw new Error('Invalid workspace profile')
    const profile = desktopConfig.profiles.find((candidate) => candidate.id === profileId)
    if (!profile) throw new Error('The selected workspace profile no longer exists')
    if (profile.wsl) {
      assertMainWindowSender(event)
      // Read in Linux from the files Git keeps, with no Git run. What comes back is checked again before it is shown.
      return wslWorktreeList(await wsl.forProfile(profile.id).call({ op: 'worktrees' }), profile.wsl.root)
    }
    return (await listLinkedWorktrees(profile.path)).map(({ root, name, branch }): SessionWorktreeInfo => ({ path: root, name, branch }))
  })
  ipcMain.handle('desktop:create-tab-with-attachments', (event, title: unknown, options: unknown) => {
    assertTrustedIpcSender(event)
    return createSessionWithAttachments(newSessionTitle(title), newSessionOptions(options))
  })
  ipcMain.handle('desktop:fan-out', (event, profileId: unknown, label: unknown, count: unknown, request?: WslFanOutRequest) => {
    assertTrustedIpcSender(event)
    if (typeof profileId !== 'string') throw new Error('Invalid workspace profile')
    const profile = desktopConfig.profiles.find((candidate) => candidate.id === profileId)
    if (!profile) throw new Error('The selected workspace profile no longer exists')
    if (typeof label !== 'string' || label.trim().length === 0 || label.length > 120) throw new Error('Invalid fan-out label')
    if (typeof count !== 'number') throw new Error('Invalid session count')
    return fanOutSessions(event, profile, label.trim(), count, request)
  })
  ipcMain.handle('desktop:stop-wsl-fan-out', (event, runId: unknown) => {
    assertMainWindowSender(event)
    if (activeWslFanOut && activeWslFanOut.runId === runId) activeWslFanOut.stopped = true
  })
  ipcMain.handle('desktop:paste-wsl-fan-out', (event, runId: unknown, tabId: unknown, prompt: unknown): WslFanOutPaste => {
    assertMainWindowSender(event)
    if (!isSessionTabId(tabId) || typeof runId !== 'string' || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 4000) return 'skipped'
    const session = managedTabs.get(tabId)?.session
    if (!session || !session.acceptsInput || session.status === 'crashed' || session.status === 'completed') return 'gone'
    if (wslFanOutPastes.get(session) !== runId) return 'skipped'
    if (!multipleDocuments && sessionWindows.has(tabId)) return 'elsewhere'
    if (multipleDocuments && !sessionWindows.has(tabId)) return 'gone'
    if (quoteTrust.get(session)?.blocked()) return 'waiting'
    if (heldInput.has(tabId) || !promptDrafts.get(tabId)?.empty) return 'skipped'
    // The current composer also recognizes narrow Copilot prompts. Never trust a footer in scrollback.
    if (!wslPromptReady(tabId, session, 'paste')) return 'waiting'
    wslFanOutPastes.delete(session)
    writePromptPaste(tabId, session, taskPasteSequence(prompt))
    return 'pasted'
  })
}

export function registerSessionTabIpc(): void {
  ipcMain.handle('desktop:set-conversation-only', (event, tabId: unknown, enabled: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId) || !ownsSessionTerminal(event, tabId) || typeof enabled !== 'boolean') throw new Error('Invalid session view')
    setTabsState({ ...tabsState, tabs: tabsState.tabs.map(tab => tab.id === tabId && !tab.reviewer && !tab.tempReviewer
      ? { ...tab, conversationOnly: enabled } : tab) })
    syncTabState()
    broadcastState()
  })
  ipcMain.handle('desktop:read-conversation', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId) || !ownsSessionTerminal(event, tabId)) throw new Error('Invalid conversation request')
    return readConversationView(event, tabId)
  })
  ipcMain.handle('desktop:read-pending-edit', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId) || !ownsSessionTerminal(event, tabId)) throw new Error('Invalid edit preview request')
    return pendingEditForTab(event, tabId)
  })
  ipcMain.handle('desktop:activate-tab', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string') throw new Error('Invalid session tab')
    return activateSessionTab(tabId)
  })
  ipcMain.handle('desktop:document-peek', (event, tabId: unknown, action: unknown) => {
    assertTrustedIpcSender(event)
    if (!multipleDocuments || typeof tabId !== 'string' || (action !== 'show' && action !== 'hide' && action !== 'focus' && action !== 'blur')) {
      throw new Error('Invalid document peek')
    }
    const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
    const id = sessionWindowId(event.sender)
    if (!tab?.tempReviewer || !ownsSessionTerminal(event, tabId)
      || (!id && tab.workspaceProfileId !== desktopConfig.activeProfileId)) throw new Error('Reviewer unavailable in this window')
    updateWindowPeek(id, tabId, action)
  })
  ipcMain.handle('desktop:focused-peek-tab', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (multipleDocuments || event.sender !== mainWindow?.webContents) return
    if (tabId !== null && typeof tabId !== 'string') throw new Error('Invalid peek tab')
    const next = typeof tabId === 'string' && tabsState.tabs.some((tab) => (
      tab.id === tabId && Boolean(tab.tempReviewer) && tab.workspaceProfileId === desktopConfig.activeProfileId
    )) ? tabId : null
    if (focusedPeekTabId === next) return
    setFocusedPeekTabId(next)
    refreshMenus()
  })
  ipcMain.handle('desktop:navigate-session', (event, direction: unknown) => {
    assertTrustedIpcSender(event)
    if (event.sender !== mainWindow?.webContents || (direction !== 'back' && direction !== 'forward')) {
      throw new Error('Invalid session navigation request')
    }
    const tabId = sessionNavigation.move(direction, navigableSessionIds())
    return tabId === null ? snapshot() : activateSessionTab(tabId)
  })
  ipcMain.handle('desktop:rename-from-history', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId) || !ownsSessionTerminal(event, tabId)) throw new Error('Invalid session title request')
    return renameFromHistory(event, tabId)
  })
  ipcMain.handle('desktop:rename-tab', (event, tabId: unknown, title: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || typeof title !== 'string') throw new Error('Invalid session title')
    return renameSessionTab(tabId, title)
  })

  ipcMain.handle('desktop:close-tab', async (event, tabId: unknown, summaryToken: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string') throw new Error('Invalid session tab')
    assertSessionCommandSender(event, tabId)
    if (summaryToken !== undefined && (!canManageCloseSummary(event, tabId) || !isForkSessionId(summaryToken))) {
      throw new Error('Invalid session summary preview')
    }
    try {
      return await closeByUser(tabId, {
        sender: event.sender,
        ...(typeof summaryToken === 'string' ? { summaryToken } : {}),
      })
    } catch (error) {
      if (error instanceof Error && error.message === CLOSE_SUMMARY_SAVE_FAILED && event.sender.isDestroyed() && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('desktop:tool-window-notice', error.message)
      }
      throw error
    }
  })
  ipcMain.handle('desktop:prepare-close-summary', (event, tabId: unknown, requestId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || !isForkSessionId(requestId) || !canManageCloseSummary(event, tabId)) throw new Error('Invalid session summary request')
    return prepareCloseSummary(event.sender, tabId, requestId)
  })
  ipcMain.handle('desktop:refine-close-summary', (event, tabId: unknown, requestId: unknown, token: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId) || !isForkSessionId(requestId) || !isForkSessionId(token) || !canManageCloseSummary(event, tabId)) {
      throw new Error('Invalid session summary request')
    }
    return refineCloseSummary(event.sender, tabId, requestId, token)
  })
  ipcMain.handle('desktop:cancel-close-summary', (event, requestId: unknown) => {
    assertTrustedIpcSender(event)
    const allowedSender = event.sender === mainWindow?.webContents || (multipleDocuments && sessionWindowId(event.sender) !== undefined)
    if (!allowedSender || !isForkSessionId(requestId)) throw new Error('Invalid session summary request')
    const request = closeSummaryRequests.get(event.sender)
    if (request?.requestId === requestId) cancelCloseSummary(request)
  })
  ipcMain.handle('desktop:list-session-history', (event) => {
    assertTrustedIpcSender(event)
    return listSessionHistory()
  })

  ipcMain.handle('desktop:reopen-session', event => {
    assertTrustedIpcSender(event)
    if (event.sender === mainWindow?.webContents) return reopenLastClosedSession()
    if (multipleDocuments && sessionWindowId(event.sender)) return requestReopenInMain()
    throw new Error('Sessions belong to the main window')
  })
  ipcMain.handle('desktop:list-desktop-sessions', (event, filter: unknown) => {
    assertTrustedIpcSender(event)
    if (event.sender !== mainWindow?.webContents) throw new Error('Sessions belong to the main window')
    return listDesktopSessions(filter)
  })

  ipcMain.handle('desktop:preview-agent-switch', (event, tabId: unknown) => {
    transferWindow(event)
    if (!isSessionTabId(tabId)) throw new Error('Invalid session tab')
    return previewAgentSwitch(tabId)
  })
  ipcMain.handle('desktop:cancel-agent-switch', (event, token: unknown) => {
    transferWindow(event)
    if (agentSwitchReview?.token === token) agentSwitchReview = undefined
  })
  ipcMain.handle('desktop:switch-session-agent', (event, token: unknown, cli: unknown, title: unknown) => {
    transferWindow(event)
    const review = agentSwitchReview
    if (!review || review.token !== token) throw new Error(staleSwitch)
    const destination = SESSION_CLIS.find(candidate => candidate === cli)
    if (!destination || !review.destinations.has(destination)) throw new Error('Choose a different available CLI.')
    if (typeof title !== 'string' || !title || newSessionTitle(title) !== title || cleanTransferText(title) !== title
      || /[\n\t]/.test(title)) throw new Error('Enter a single-line session name.')
    agentSwitchReview = undefined
    const { profile, tab } = switchSource(review.tabId)
    const releasePath = profile.wsl && wsl.reservations.reserve(profile.wsl.guid, tab.wslWorktree?.path ?? profile.wsl.root)
    const launch = worktreeCleanupQueue.then(async () => {
      setPendingSessionCreations(pendingSessionCreations + 1)
      try {
        return await switchSessionAgent(event, review, destination, title)
      } catch (error) {
        if (error instanceof OtherCliSettingsError) throw error
        if (latestSwitchRequest === review.request && review.pending?.id && !(error instanceof Error &&
          (error.message === staleSwitch || error.message.startsWith('This session is unavailable.')))) {
          agentSwitchReview = review
          return { retry: true as const, tabId: '' }
        }
        throw error
      } finally { setPendingSessionCreations(pendingSessionCreations - 1); releasePath?.() }
    })
    setWorktreeCleanupQueue(launch.then(() => {}, () => {}))
    return launch
  })
}
