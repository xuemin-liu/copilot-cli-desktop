/**
 * Workspaces: activating a profile, removing a workspace and reconciling migrated workspaces.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { GIT_BUSY_MESSAGE } from './tool-tabs.js'
import {
  wslKey,
  type WslLocation,
} from './wsl-location.js'
import { app } from 'electron'
import {
  type DesktopConfig,
  type RemovedWorkspaceProfile,
  removeWorkspaceProfile,
  restoreWorkspaceProfile,
} from './desktop-config.js'
import { removeWorkspaceGitDiffNotes } from './git-diff-notes.js'
import { MAX_MAX_SESSION_TABS } from './session-tab-limit.js'
import {
  activateTab,
  closeTab,
} from './session-tab-machine.js'
import type {
  DesktopState,
  RestoredTab,
} from './types.js'
import {
  activeWorkspaceRegularTabId,
  lastDockedToolSession,
  lastFocusedWorkspaceTab,
  sessionWindows,
} from './main-tool-windows.js'
import {
  isCopilotResolved,
  persistProfileTabs,
  refreshMenus,
} from './main-window-tray.js'
import { unverifiedSwitchSources } from './main-other-cli.js'
import {
  restoreTabsForProfile,
  workspaceTabToShow,
} from './main-workspaces.js'
import { switchRecipients } from './main-agent-switch.js'
import { gitNotesStores } from './main-git-notes.js'
import {
  profilesWithSessionTabs,
  unrestoredProfileTabs,
} from './main-state.js'
import { retireReviewQueue } from './main-review-launch.js'
import {
  destroySessionWindow,
  focusSessionWindow,
  snapshot,
  syncTabState,
  syncWorkspaceState,
} from './main-session-windows.js'
import {
  startingWorkspaceSessions,
  wslTabWorktrees,
  wslWorktreesTold,
} from './main-session-start.js'
import { activateSessionTab } from './main-session-names.js'
import { removeProjectSchedules } from './main-schedules.js'
import { parentsFirst } from './main-session-restart.js'
import {
  broadcastState,
  persistConfig,
  wsl,
} from './main.js'
import {
  desktopConfig,
  mainWindow,
  multipleDocuments,
  projectToolService,
  setTabsState,
  tabsState,
} from './main-variables.js'
import { setFocusedPeekTabId } from './main-document-mode.js'
import { selectSessionInMain } from './main-tab-selection.js'
import { addDormantSessionTab } from './main-dormant-tabs.js'
import {
  broadcastActiveProfile,
  broadcastSettingsSnapshot,
  bumpSettingsRevision,
} from './main-settings-windows.js'
import { publishRestoredTabs } from './main-session-reopen.js'

export async function activateProfile(profileId: string, { allowFreshSession = true } = {}): Promise<DesktopState> {
  const profile = desktopConfig.profiles.find((candidate) => candidate.id === profileId)
  if (!profile) throw new Error('The selected workspace profile no longer exists')
  desktopConfig.activeProfileId = profile.id
  setFocusedPeekTabId(null)
  const activeTabBelongsToProfile = tabsState.tabs.some((tab) => tab.id === tabsState.activeTabId && !tab.tempReviewer && tab.workspaceProfileId === profile.id)
  const profileTab = activeTabBelongsToProfile ? undefined : workspaceTabToShow(profile.id)
  const needsRestore = !activeTabBelongsToProfile && !profileTab
  // A regular switch to a legacy workspace can retain the previous tab for a quick return.
  if (needsRestore && (profile.manualSessionStart || !allowFreshSession) && tabsState.activeTabId !== null) {
    setTabsState({ ...tabsState, activeTabId: null })
    syncTabState()
  }
  syncWorkspaceState()
  broadcastState()
  broadcastActiveProfile(profile.id)
  refreshMenus()
  // Tabs from an inactive profile keep running rather than closing, so
  // switching TO a profile that already has tabs must switch the active tab
  // to one of them — otherwise activeProfileId and activeTabId/terminal
  // input can end up pointing at two different profiles.
  // Publish workspace and focus transitions synchronously before awaiting
  // persistence so a subsequent reviewer selection made while saving cannot be
  // cancelled by a delayed clear-peek-focus request.
  if (activeTabBelongsToProfile) {
    if (mainWindow && !mainWindow.isDestroyed() && tabsState.activeTabId) {
      mainWindow.webContents.send('desktop:clear-peek-focus-request', tabsState.activeTabId)
    }
  } else if (profileTab) {
    if (multipleDocuments) activateSessionTab(profileTab.id)
    else {
      selectSessionInMain(profileTab.id)
      const popout = sessionWindows.get(profileTab.id)
      if (popout) focusSessionWindow(popout)
    }
  }
  await persistConfig()
  if (needsRestore && desktopConfig.activeProfileId === profile.id && !activeWorkspaceRegularTabId()) {
    // Startup may have listed this workspace's saved tabs while the selection was being saved.
    const restoredTab = workspaceTabToShow(profile.id)
    if (restoredTab) publishRestoredTabs(profile, restoredTab.id)
    else if (profile.wsl || isCopilotResolved()) await restoreTabsForProfile(profile, true, allowFreshSession)
  }
  return snapshot()
}

/** Forgets a workspace with no sessions open in it. Its folder is not touched. */
export async function removeWorkspace(profileId: string): Promise<void> {
  let removed: RemovedWorkspaceProfile | null = null
  let target: WslLocation | undefined
  let fallbackProfileId: string | null = null
  // Checked and applied when this save's turn comes, so a session opened in the
  // meantime still blocks it.
  await persistConfig(() => {
    const profile = desktopConfig.profiles.find((candidate) => candidate.id === profileId)
    if (!profile) throw new Error('The selected workspace profile no longer exists')
    if (wsl.busy(profileId)) throw new Error(GIT_BUSY_MESSAGE)
    const open = tabsState.tabs.filter((tab) => tab.workspaceProfileId === profileId).length
    if (open > 0) {
      throw new Error(`Close the ${open === 1 ? 'session' : `${open} sessions`} open in ${profile.name} before removing it`)
    }
    // Its tab is registered only after the launch is prepared, so it is not in tabsState yet.
    if (startingWorkspaceSessions.has(profileId)) {
      throw new Error(`A session is starting in ${profile.name}. Close it once it opens, then remove the workspace`)
    }
    // The active session's workspace takes over, so the sidebar and the session stay in step.
    const activeTabProfileId = tabsState.tabs.find((tab) => tab.id === tabsState.activeTabId)?.workspaceProfileId ?? null
    removed = removeWorkspaceProfile(desktopConfig, profileId, activeTabProfileId)
    target = removed.profile.wsl
    if (removed.previousActiveId === profileId) fallbackProfileId = removed.activeIdAfterRemoval
    profilesWithSessionTabs.delete(profileId)
    unrestoredProfileTabs.delete(profileId)
    syncWorkspaceState()
  }, () => {
    if (!removed) return
    restoreWorkspaceProfile(desktopConfig, removed)
    syncWorkspaceState()
    broadcastState()
    broadcastSettingsSnapshot()
    refreshMenus()
  }, 'reject', () => {
    bumpSettingsRevision()
    broadcastSettingsSnapshot()
  })
  wsl.remove(profileId)
  removeProjectSchedules(profileId)
  void retireReviewQueue(profileId).catch(() => {})
  lastFocusedWorkspaceTab.delete(profileId)
  if (fallbackProfileId && desktopConfig.activeProfileId === fallbackProfileId && tabsState.activeTabId === null) {
    const tab = workspaceTabToShow(fallbackProfileId)
    if (tab) {
      setTabsState(activateTab(tabsState, tab.id))
      syncTabState()
      persistProfileTabs()
    }
  }
  await projectToolService?.removeProject(profileId)
  await (gitNotesStores ? gitNotesStores.removeWorkspace(profileId) : removeWorkspaceGitDiffNotes(app.getPath('userData'), profileId))
  broadcastState()
  refreshMenus()
}

/** A settings reload does not close dormant tabs. Never let a tab of the old registration overwrite the repaired file. */
export function reconcileMigratedWorkspaces(previous: DesktopConfig): void {
  for (const old of previous.profiles) {
    const profile = desktopConfig.profiles.find(candidate => candidate.id === old.id)
    if (!old.wsl) {
      if (!profile || !tabsState.tabs.some(tab => tab.workspaceProfileId === old.id)) {
        profilesWithSessionTabs.delete(old.id)
        unrestoredProfileTabs.delete(old.id)
      }
      continue
    }
    if (profile?.wsl && old.wsl.name === profile.wsl.name && wslKey(old.wsl) === wslKey(profile.wsl)) continue
    wsl.remove(old.id)
    wslWorktreesTold.delete(old.id)
    for (const [id, entry] of wslTabWorktrees) if (entry.profileId === old.id) wslTabWorktrees.delete(id)
    gitNotesStores?.invalidateWorkspace(old.id)
    lastFocusedWorkspaceTab.delete(old.id)
    lastDockedToolSession.delete(old.id)
    profilesWithSessionTabs.delete(old.id)
    unrestoredProfileTabs.delete(old.id)
    const listed = tabsState.tabs.filter(tab => tab.workspaceProfileId === old.id)
    const focused = listed.some(tab => tab.id === tabsState.activeTabId)
    for (const tab of listed) {
      destroySessionWindow(tab.id)
      switchRecipients.delete(tab.id)
      unverifiedSwitchSources.delete(tab.id)
      setTabsState(closeTab(tabsState, tab.id))
    }
    if (focused) setTabsState({ ...tabsState, activeTabId: null })
    if (!profile?.wsl || !listed.length) continue
    // Rebuild only previously listed tabs, without running restore/activation or scheduling a settings write.
    const pending: RestoredTab[] = []
    let selected: string | undefined
    for (const saved of parentsFirst(profile.tabs)) {
      if (tabsState.tabs.length >= MAX_MAX_SESSION_TABS || saved.launchWorktree || saved.launchWorktreePath) {
        pending.push(saved)
        continue
      }
      const id = addDormantSessionTab(profile, saved, false)
      if (!selected || saved.active) selected = id
    }
    if (pending.length) unrestoredProfileTabs.set(old.id, pending)
    if (selected) {
      lastFocusedWorkspaceTab.set(old.id, selected)
      if (focused) setTabsState(activateTab(tabsState, selected))
    }
  }
  syncTabState()
}
