/**
 * Selecting a session in the main window, renaming a tab, held input and tracking a session's name.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { reviewerDocumentId } from './meeting-windows.js'
import { copilotSessionRoot } from './session-fork.js'
import {
  PromptDraft,
  renameCommand,
} from './session-name-sync.js'
import { heldKeysText } from './session-task.js'
import {
  activateTab,
  confirmTabRename,
  renameTab,
} from './session-tab-machine.js'
import type { DesktopState } from './types.js'
import {
  sessionWindows,
  updateWindowPeek,
  validatedLastDockedSession,
} from './main-tool-windows.js'
import {
  persistProfileTabs,
  refreshMenus,
  restoreMainWindow,
} from './main-window-tray.js'
import { observe } from './main-workspaces.js'
import {
  cancelAutomaticTitle,
  titleRequests,
} from './main-close-summary.js'
import {
  keepUnsentInput,
  openDocument,
  snapshot,
  syncTabState,
  syncWorkspaceState,
} from './main-session-windows.js'
import {
  followActiveTabWorkspace,
  type GeneratedRename,
  generatedRenames,
  heldInput,
  heldInputStages,
  knownSessionName,
  promptDrafts,
  publishSessionNames,
  recordSubmittedRename,
  renamesSent,
  sessionNameRoots,
  syncSessionName,
  wslDeliveryHolds,
} from './main-session-names.js'
import {
  broadcastState,
  persistConfig,
  writeAppLog,
} from './main.js'
import {
  desktopConfig,
  mainWindow,
  multipleDocuments,
  setTabsState,
  setWorkflowNotice,
  tabsState,
} from './main-variables.js'
import {
  requestPeekReviewerInMain,
  setFocusedPeekTabId,
} from './main-document-mode.js'
import { applySessionName } from './main-session-close-queue.js'

export function selectSessionInMain(tabId: string, raise = true): DesktopState {
  const target = tabsState.tabs.find((tab) => tab.id === tabId)
  if (target?.tempReviewer && multipleDocuments) {
    const id = reviewerDocumentId(tabsState.tabs, target.tempReviewer.hostTabId)
    if (id) {
      selectSessionInMain(id, false)
      openDocument(id)
      if (sessionWindows.has(id)) updateWindowPeek(id, tabId, 'show')
    } else {
      if (desktopConfig.activeProfileId !== target.workspaceProfileId) {
        desktopConfig.activeProfileId = target.workspaceProfileId
        syncWorkspaceState()
        void persistConfig().catch(error => void writeAppLog(`Failed to save the active workspace: ${String(error)}`))
      }
      restoreMainWindow()
      updateWindowPeek(undefined, tabId, 'show')
    }
    return snapshot()
  }
  if (target?.tempReviewer) {
    const previous = tabsState.activeTabId
    const previousProfile = desktopConfig.activeProfileId
    const hostId = target.tempReviewer.hostTabId
    const current = tabsState.tabs.find((tab) => tab.id === tabsState.activeTabId) ?? null
    let realTargetId: string | null = null
    if (hostId && tabsState.tabs.some((tab) => tab.id === hostId && !tab.tempReviewer)) {
      const alreadyOnHost = current !== null && !current.tempReviewer
        && (current.id === hostId || current.sideParentTabId === hostId)
      realTargetId = alreadyOnHost ? current.id : hostId
    } else if (current && !current.tempReviewer && current.workspaceProfileId === target.workspaceProfileId) {
      realTargetId = current.id
    } else {
      realTargetId = validatedLastDockedSession(target.workspaceProfileId)
        ?? tabsState.tabs.find((tab) => !tab.tempReviewer && !tab.sideChat && tab.workspaceProfileId === target.workspaceProfileId)?.id
        ?? null
    }
    if (realTargetId && realTargetId !== tabsState.activeTabId) {
      setTabsState(activateTab(tabsState, realTargetId))
      syncTabState()
      if (tabsState.activeTabId !== previous) persistProfileTabs()
      followActiveTabWorkspace()
    } else if (desktopConfig.activeProfileId !== target.workspaceProfileId
      && desktopConfig.profiles.some((profile) => profile.id === target.workspaceProfileId)) {
      desktopConfig.activeProfileId = target.workspaceProfileId
      syncWorkspaceState()
      void persistConfig().catch((error) => void writeAppLog(`Failed to save the active workspace: ${String(error)}`))
    }
    if (tabsState.activeTabId !== previous || desktopConfig.activeProfileId !== previousProfile) {
      broadcastState()
      refreshMenus()
    }
    const realTarget = realTargetId ? tabsState.tabs.find((tab) => tab.id === realTargetId) : null
    const targetPeekKey = realTarget ? (realTarget.sideParentTabId ?? realTarget.id) : `profile:${target.workspaceProfileId}`
    restoreMainWindow()
    requestPeekReviewerInMain(target.id, targetPeekKey)
    return snapshot()
  }
  const previous = tabsState.activeTabId
  setFocusedPeekTabId(null)
  setTabsState(activateTab(tabsState, tabId))
  syncTabState()
  // The saved tabs mark the one on screen, which a restart shows again.
  if (tabsState.activeTabId !== previous) persistProfileTabs()
  followActiveTabWorkspace()
  if (raise) restoreMainWindow()
  broadcastState()
  refreshMenus()
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop:clear-peek-focus-request', tabId)
  }
  return snapshot()
}


export function cancelGeneratedRename(tabId: string, followCopilot = false): void {
  if (!generatedRenames.delete(tabId)) return
  setTabsState(confirmTabRename(tabsState, tabId, followCopilot))
}

export function renameSessionTab(tabId: string, title: string, generated?: GeneratedRename): DesktopState {
  cancelAutomaticTitle(tabId)
  titleRequests.get(tabId)?.abort()
  cancelGeneratedRename(tabId)
  setTabsState(renameTab(tabsState, tabId, title))
  const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
  const sync = tab && !tab.cli && !tab.remote
  if (sync && generated) generatedRenames.set(tabId, generated)
  if (!sync) setTabsState(confirmTabRename(tabsState, tabId))
  syncTabState()
  persistProfileTabs()
  broadcastState()
  refreshMenus()
  // Generation just refreshed the name. Starting another background read
  // here can race the first confirmation after the click.
  if (sync) {
    const update = generated ? applySessionName(tabId) : syncSessionName(tabId)
    observe(update.then(publishSessionNames), 'Could not rename the Copilot session')
  }
  return snapshot()
}



/** A restart or native conversation switch invalidates the old typist. Its held keys never reach the new recipient. */
export function cancelHeldInput(tabId: string,conversationChanged=false): void {
  const held=heldInput.get(tabId)
  heldInput.delete(tabId)
  if(held){
    const stage=heldInputStages.get(held)
    // Run the original cancelled callback once, so task delivery ownership is reconciled too.
    if(stage){stage.paused=false;setTimeout(stage.fire,0)}
  }
  if (held?.length && wslDeliveryHolds.has(held)) {
    const text = heldKeysText(held)
    if (text) keepUnsentInput(tabId, text)
  } else if(conversationChanged&&held?.length){
    setWorkflowNotice('Input held during a conversation switch was not sent. Inspect the prompt before continuing.')
    broadcastState()
  }
}

/** A new process for the tab: its prompt starts empty, or on the resume picker. */
export function trackSessionName(tabId: string, env: NodeJS.ProcessEnv | null, picker: boolean): void {
  cancelGeneratedRename(tabId)
  if (env) sessionNameRoots.set(tabId, copilotSessionRoot(env))
  promptDrafts.set(tabId, new PromptDraft({ awaitingFirstEnter: picker }, input => {
    // Opening a picker does not change the recipient. Hold the command
    // until dismissal and recheck its original binding before delivery.
    if (input.kind === 'panel') return
    if (input.kind === 'rename' || input.kind === 'switch') cancelAutomaticTitle(tabId)
    titleRequests.get(tabId)?.abort()
    // An untracked command breaks the ordering proof for older names. A
    // dismissed switch panel leaves it intact until the recipient changes.
    if (input.kind === 'uncertain') renamesSent.delete(tabId)
    if (input.kind === 'rename') recordSubmittedRename(tabId, input.name)
    const generated = generatedRenames.has(tabId)
    const pending = tabsState.tabs.find(tab => tab.id === tabId && tab.renamePending)
    // Before an edit, polling may already have seen the requested sidebar
    // name while still waiting for older commands. Do not resend it on top
    // of the edit after dropping that queue.
    const sidebar = pending && (input.kind === 'rename' || (!env && input.kind === 'switch') || (input.kind === 'uncertain'
      && renameCommand(pending.title) === '/rename ' + knownSessionName(pending)?.name))
    if (generated || sidebar) {
      // A later typed command supersedes either source. Preserve a manually
      // chosen sidebar label, while a generated label follows Copilot again.
      if (generated) cancelGeneratedRename(tabId, true)
      else setTabsState(confirmTabRename(tabsState, tabId))
      syncTabState()
      persistProfileTabs()
      broadcastState()
    }
  }))
  renamesSent.delete(tabId)
}
