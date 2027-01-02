/**
 * Document mode and peeks: the focused peek tab, asking the main window to peek a reviewer, dropping a session
 * tab that failed to start, and switching between one and several documents.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { closeTab } from './session-tab-machine.js'
import {
  focusedDocumentReviewer,
  lastFocusedWorkspaceTab,
  recomputeGitPause,
  requestToolWindowFlush,
  sessionWindows,
  windowPeeks,
} from './main-tool-windows.js'
import {
  refreshMenus,
  restoreMainWindow,
} from './main-window-tray.js'
import { switchRecipients } from './main-agent-switch.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import {
  destroySessionWindow,
  openDocument,
  restoredSelections,
  type selectionBeforeLaunch,
} from './main-session-windows.js'
import {
  forgetSessionName,
  terminalSizes,
} from './main-session-names.js'
import {
  broadcastState,
} from './main.js'
import {
  desktopConfig,
  mainWindow,
  modeTransition,
  multipleDocuments,
  projectToolService,
  setModeTransition,
  setMultipleDocuments,
  setTabsState,
  tabsState,
} from './main-variables.js'
import { operationNotice } from './main-workflow-stores.js'

export let focusedPeekTabId: string | null = null
export function setFocusedPeekTabId(value: typeof focusedPeekTabId): typeof focusedPeekTabId { return focusedPeekTabId = value }

export let switchingDocuments = false

export function activeFocusedPeekTabId(): string | null {
  if (multipleDocuments) return focusedDocumentReviewer()
  if (!focusedPeekTabId) return null
  const valid = tabsState.tabs.some((tab) => (
    tab.id === focusedPeekTabId && Boolean(tab.tempReviewer) && tab.workspaceProfileId === desktopConfig.activeProfileId
  ))
  if (!valid) { focusedPeekTabId = null; return null }
  return focusedPeekTabId
}

export function requestPeekReviewerInMain(tabId: string, peekKey: string): void {
  if (focusedPeekTabId !== tabId) {
    focusedPeekTabId = tabId
    refreshMenus()
  }
  const window = mainWindow
  if (!window || window.isDestroyed()) return
  window.webContents.send('desktop:peek-reviewer-request', { tabId, peekKey })
}

// A window may already be visible while the CLI is still starting. Release its
// panel while the tab is still present so the owner can be identified.
export function discardFailedSessionTab(id: string, before: ReturnType<typeof selectionBeforeLaunch>): void {
  switchRecipients.delete(id)
  destroySessionWindow(id)
  const wasActive = tabsState.activeTabId === id
  setTabsState(closeTab(tabsState, id))
  if (wasActive && (before.activeTabId === null || tabsState.tabs.some(tab => tab.id === before.activeTabId))) {
    setTabsState({ ...tabsState, activeTabId: before.activeTabId })
  }
  if (lastFocusedWorkspaceTab.get(before.profileId) === id) {
    const previous = [before.remembered, before.saved && restoredSelections.get(before.saved)]
      .find(candidate => candidate && tabsState.tabs.some(tab => tab.id === candidate && tab.workspaceProfileId === before.profileId))
    if (previous) lastFocusedWorkspaceTab.set(before.profileId, previous)
    else lastFocusedWorkspaceTab.delete(before.profileId)
  }
  managedTabs.delete(id)
  forgetSessionName(id)
  terminalSizes.delete(id)
}

export function changeDocumentMode(enabled: boolean): Promise<void> {
  const apply = async (): Promise<void> => {
    if (multipleDocuments === enabled || shuttingDown()) return
    switchingDocuments = true
    try {
      const sources = enabled ? [mainWindow] : [...sessionWindows.values()]
      await Promise.all(sources.map(async window => {
        if (window && !await requestToolWindowFlush({ window, kind: 'panel' })) {
          operationNotice('Some terminal history or Git drafts could not be transferred.')
        }
      }))
      if (shuttingDown()) return
      projectToolService?.resetDocument()
      focusedPeekTabId = null
      windowPeeks.clear()
      setMultipleDocuments(enabled)
      projectToolService?.detachAllDocumentBrowserHosts()
      if (enabled) {
        for (const tab of tabsState.tabs) {
          if (tab.status !== 'dormant' || tab.id === tabsState.activeTabId) openDocument(tab.id, false)
        }
      } else {
        for (const id of sessionWindows.keys()) destroySessionWindow(id)
        restoreMainWindow()
      }
      projectToolService?.showProject(desktopConfig.activeProfileId)
      broadcastState()
      refreshMenus()
      recomputeGitPause()
    } finally { switchingDocuments = false }
  }
  setModeTransition(modeTransition.then(apply, apply))
  return modeTransition
}
