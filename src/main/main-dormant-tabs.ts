/**
 * Dormant tabs: adding one, using the CLI's settings for a tab, repairing or choosing a tab's folder, starting a
 * dormant tab and archiving a closed session.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { CliDisabledError } from './session-cli.js'
import { isWslShare } from './wsl-location.js'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  app,
  type BrowserWindow,
  dialog,
} from 'electron'
import { profilePathKey } from './desktop-config.js'
import { permissionCompatibilityWarning } from './permission-presets.js'
import { sessionCliLabel } from './session-cli.js'
import type { PerCliConfig } from './agent-cli-settings.js'
import {
  type ClosedDesktopSession,
  type CloseIntent,
} from './desktop-session-catalog.js'
import { copilotSessionRoot } from './session-fork.js'
import { storedSessionCwd } from './session-catalog.js'
import { savedWslWorktree } from './wsl-worktree-workspace.js'
import { MAX_MAX_SESSION_TABS } from './session-tab-limit.js'
import { sameFolderOnDisk } from './git-discovery.js'
import type { DesktopSessionTab } from './types.js'
import {
  nearestExistingParent,
  repairedWorkspaceName,
  validateReplacement,
} from './folder-recovery.js'
import { samePath } from './host-path.js'
import {
  isSideChatOtherCli,
  otherCliSideChatWarning,
  SIDE_CHAT_PERMISSION_WARNING,
} from './side-chat.js'
import {
  addDormantTab,
  closeTab,
  setTabStatus,
} from './session-tab-machine.js'
import type {
  DesktopState,
  RestoredTab,
  WorkspaceProfile,
} from './types.js'
import { selectBrowserProfileId } from './browser-profile.js'
import {
  persistProfileTabs,
  refreshMenus,
} from './main-window-tray.js'
import {
  otherCliCanFork,
  OtherCliSettingsError,
  SessionFolderMissingError,
  tabFolderProblem,
  unverifiedSwitchSources,
} from './main-other-cli.js'
import { desktopCatalogId } from './main-close-summary.js'
import { archiveSessionClose } from './main-session-catalog.js'
import { switchRecipients } from './main-agent-switch.js'
import {
  dormantFolderReads,
  managedTabs,
  profilesWithSessionTabs,
  shuttingDown,
  unrestoredProfileTabs,
} from './main-state.js'
import {
  snapshot,
  syncTabState,
  syncWorkspaceState,
} from './main-session-windows.js'
import { assertWorkspaceListed } from './main-session-start.js'
import {
  copilotTab,
  isSavedSideParent,
  runsInWorkspaceFolder,
  wakingTabs,
} from './main-session-restart.js'
import {
  applyDormantSessionCwd,
  broadcastState,
  persistConfig,
  sessionFolderChecks,
  takeNextTabSequence,
  writeAppLog,
  writeProfileTabsIntoConfig,
  wsl,
} from './main.js'
import {
  cliQuotaService,
  configWritesBlocked,
  copilotCapabilities,
  desktopConfig,
  folderRepairs,
  mainWindow,
  setFolderRepairs,
  setTabsState,
  tabsState,
} from './main-variables.js'
import { setFolderMissing } from './main-other-cli-spawn.js'
import { restartSessionTab } from './main-session-restart-run.js'

/** Lists a saved tab without starting it (bounded only by the hard tab limit: a caller opening a new tab checks the
 * configured one first), so a launch with many saved tabs starts one Copilot process instead of all of
 * them. Showing it does not start it: only Resume does, apart from the starts that call `startDormantTab`. */
export function addDormantSessionTab(profile: WorkspaceProfile, candidate: RestoredTab, takeFocusWhenEmpty = true): string {
  assertWorkspaceListed(profile)
  if (profile.wsl && wsl.reservations.busy(profile.wsl.guid, candidate.wslWorktree?.path ?? profile.wsl.root, true)) {
    throw new Error('This Linux checkout is being removed.')
  }
  const id = `tab-${takeNextTabSequence()}`
  if (candidate.switched) switchRecipients.add(id)
  if (candidate.unverifiedDiscovery && candidate.lastSessionId) unverifiedSwitchSources.set(id, candidate.lastSessionId)
  if (profile.wsl && (candidate.launchWorktreePath || candidate.launchWorktree)) throw new Error('Unsupported WSL session type.')
  // Checked against this workspace whatever the tab was read from. It names where the tab asks to run, and confirms nothing.
  const wslWorktree = profile.wsl ? savedWslWorktree(candidate.wslWorktree, profile.wsl.root) : null
  const invalidWslWorktree = candidate.invalidWslWorktree || (candidate.wslWorktree !== undefined && !wslWorktree)
  const stored = {
    ...(profile.wsl && candidate.requireStoredWslSession ? { requireStoredWslSession: true as const } : {}),
    ...(wslWorktree && !invalidWslWorktree && candidate.wslWorktreeOwner ? { wslWorktreeOwner: candidate.wslWorktreeOwner } : {}),
  }
  const parent = tabsState.tabs.find(tab => tab.workspaceProfileId === profile.id && isSavedSideParent(tab, candidate))
  if (candidate.cli) {
    // Another CLI's tab: no Copilot permission or name to restore, and its folder is the one it started in. A side chat
    // keeps its restriction notice and its pairing; a saved side chat of a CLI that cannot run one was dropped on load.
    const sideCli = candidate.sideChat && isSideChatOtherCli(candidate.cli) ? candidate.cli : null
    if (candidate.sideChat && !sideCli) throw new Error(`A ${sessionCliLabel(candidate.cli)} side chat cannot be restored`)
    setTabsState(addDormantTab(tabsState, {
      id,
      title: candidate.title.trim().slice(0, 120) || sessionCliLabel(candidate.cli),
      cli: candidate.cli,
      ...(profile.wsl ? { wslDistro: profile.wsl.name, ...(wslWorktree ? { wslWorktree } : {}), ...(invalidWslWorktree ? { invalidWslWorktree: true as const } : {}) } : {}),
      ...stored,
      ...(candidate.otherCliConfig && Object.keys(candidate.otherCliConfig).length > 0 ? { otherCliConfig: candidate.otherCliConfig } : {}),
      browserProfileId: selectBrowserProfileId(candidate.browserProfileId, tabsState.tabs.map(tab => tab.browserProfileId)),
      workspaceProfileId: profile.id,
      lastSessionId: candidate.lastSessionId,
      ...(!candidate.sideChat ? { catalogId: desktopCatalogId(candidate), ...(candidate.lastActivityAt ? { lastActivityAt: candidate.lastActivityAt } : {}) } : {}),
      sessionPermissionPreset: null,
      sessionPermissionMode: null,
      permissionWarning: sideCli ? otherCliSideChatWarning(sideCli) : null,
      remote: false,
      cliVersion: null,
      canFork: sideCli || profile.wsl ? false : otherCliCanFork(candidate.cli),
      privateOverrides: candidate.privateOverrides === true,
      launchWorktree: false,
      ...(candidate.issueDelivery!==undefined && (profile.wsl ? wslWorktree : candidate.launchWorktreePath) && !candidate.sideChat ? { issueDelivery: candidate.issueDelivery } : {}),
      ...(candidate.userInteractive === true && !candidate.sideChat && candidate.issueDelivery !== true ? { userInteractive: true as const } : {}),
      ...(candidate.ownsLaunchWorktree && candidate.launchWorktreePath && !sideCli ? { ownsLaunchWorktree: true as const } : {}),
      ...(candidate.launchWorktreePath ? { launchWorktreePath: candidate.launchWorktreePath } : {}),
      autoTitle: false,
      ...(sideCli ? {
        sideChat: true as const,
        ...(candidate.withholdAutoStart ? { withholdAutoStart: true as const } : {}),
        ...(parent && !tabsState.tabs.some((tab) => tab.sideParentTabId === parent.id) ? { sideParentTabId: parent.id } : {}),
        ...(sideCli === 'claude' && candidate.sideForkSourceId ? { sideForkSourceId: candidate.sideForkSourceId } : {}),
      } : {}),
    }, MAX_MAX_SESSION_TABS, takeFocusWhenEmpty))
    profilesWithSessionTabs.add(profile.id)
    if (!profile.wsl && !sideCli && (candidate.cli === 'claude' || candidate.cli === 'antigravity')) {
      cliQuotaService?.noteStatusLineTabRestored(candidate.cli)
    }
    return id
  }
  const sessionPermissionPreset = candidate.sideChat ? 'read-only' : candidate.sessionPermissionPreset ?? profile.permissionPreset
  setTabsState(addDormantTab(tabsState, {
    id,
    title: candidate.title.trim().slice(0, 120) || profile.name,
    ...(profile.wsl ? { wslDistro: profile.wsl.name, canFork: false, ...(wslWorktree ? { wslWorktree } : {}), ...(invalidWslWorktree ? { invalidWslWorktree: true as const } : {}) } : {}),
    ...stored,
    browserProfileId: selectBrowserProfileId(candidate.browserProfileId, tabsState.tabs.map(tab => tab.browserProfileId)),
    workspaceProfileId: profile.id,
    lastSessionId: candidate.lastSessionId,
    ...(!candidate.sideChat ? { catalogId: desktopCatalogId(candidate), ...(candidate.lastActivityAt ? { lastActivityAt: candidate.lastActivityAt } : {}) } : {}),
    sessionPermissionPreset,
    sessionPermissionMode: candidate.sideChat ? null : candidate.sessionPermissionMode ?? null,
    permissionWarning: candidate.sideChat ? SIDE_CHAT_PERMISSION_WARNING : profile.wsl ? null : permissionCompatibilityWarning(sessionPermissionPreset, copilotCapabilities),
    remote: false,
    cliVersion: null,
    ...(candidate.sideChat ? { sideChat: true as const } : {}),
    ...(parent && !tabsState.tabs.some((tab) => tab.sideParentTabId === parent.id) ? { sideParentTabId: parent.id } : {}),
    privateOverrides: candidate.privateOverrides === true,
    launchWorktree: !profile.wsl && !candidate.sideChat && (candidate.launchWorktree ?? profile.launch.worktree === true),
    ...(candidate.launchWorktreePath && !candidate.sideChat ? { launchWorktreePath: candidate.launchWorktreePath } : {}),
    ...(candidate.issueDelivery!==undefined && (profile.wsl ? wslWorktree : candidate.launchWorktreePath) && !candidate.sideChat ? { issueDelivery: candidate.issueDelivery } : {}),
    ...(candidate.userInteractive === true && !candidate.sideChat && candidate.issueDelivery !== true ? { userInteractive: true as const } : {}),
    ...(candidate.ownsLaunchWorktree && candidate.launchWorktreePath && !candidate.sideChat && !profile.wsl ? { ownsLaunchWorktree: true as const } : {}),
    // Older WSL labels were Desktop-only. Keep them unless explicitly marked automatic.
    autoTitle: candidate.autoTitle ?? (!profile.wsl && candidate.title === profile.name),
    renamePending: candidate.renamePending === true,
    ...(candidate.withholdAutoStart ? { withholdAutoStart: true as const } : {}),
    ...(candidate.moveOnResume ? { moveOnResume: true as const } : {}),
  }, MAX_MAX_SESSION_TABS, takeFocusWhenEmpty))
  profilesWithSessionTabs.add(profile.id)
  if (candidate.lastSessionId && !profile.wsl) {
    const reading = applyDormantSessionCwd(id, candidate.lastSessionId)
      .catch((error) => void writeAppLog(`Could not read a saved session's folder: ${String(error)}`).catch(() => {}))
      .finally(() => dormantFolderReads.delete(id))
    dormantFolderReads.set(id, reading)
  }
  return id
}

/** Starts a stopped tab's process without a click on Resume: the tab on screen at launch, a restored meeting's sessions,
 * and a session opened from History. It resumes the saved conversation the way Restart does. A failure leaves the tab
 * crashed, with its Restart button. Settles once the start is over. */
/**
 * The recovery for a tab whose saved settings could not be applied: drop just the named fields from this tab's own
 * snapshot (not the workspace profile, which cannot unblock it, and not the whole snapshot, which would lose its other
 * still-valid choices) so those fields fall back to the CLI's settings, then start the tab again.
 */
export async function useCliSettingsForTab(tabId: string, keys: string[]): Promise<DesktopState> {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  if (!tab?.cli) throw new Error('This session tab does not run another CLI')
  const remaining: PerCliConfig = { ...(tab.otherCliConfig ?? {}) }
  for (const key of keys) delete remaining[key]
  setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
    if (candidate.id !== tabId) return candidate
    const { otherCliConfig: _old, otherCliBlocked: _blocked, ...rest } = candidate
    return Object.keys(remaining).length > 0 ? { ...rest, otherCliConfig: remaining } : rest
  }) })
  syncTabState()
  broadcastState()
  persistProfileTabs()
  return restartSessionTab(tabId)
}

function queueFolderRepair<T>(work: () => Promise<T>): Promise<T> {
  const next = folderRepairs.catch(() => {}).then(work)
  setFolderRepairs(next.catch(() => {}))
  return next
}

/**
 * The recovery for a tab whose folder is missing: the person picks a replacement folder and confirms what it changes, and
 * only then is the binding changed and the tab started. A workspace folder is changed for every saved session of the
 * workspace (which keeps its id, so its tabs, browser and tools stay with it); a worktree only for this session. Nothing is
 * moved, created or removed, and a cancelled or refused choice changes nothing.
 */
export async function chooseTabFolder(tabId: string, owner: BrowserWindow | null): Promise<DesktopState> {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  if (!tab) throw new Error('This session tab no longer exists')
  if (tab.remote || tab.tempReviewer || tab.reviewer) throw new Error('This session has no folder of its own to replace')
  const profile = desktopConfig.profiles.find((candidate) => candidate.id === tab.workspaceProfileId)
  if (!profile) throw new Error('This session\'s workspace profile no longer exists')
  if (profile.wsl) throw new Error('Restore the Linux folder or use Settings → Migration → Repair WSL workspace.')
  if (configWritesBlocked) throw new Error('Settings cannot be saved right now, so the folder cannot be changed. Restart the app and try again.')
  const problem = await tabFolderProblem(tab, profile)
  setFolderMissing(tabId, problem)
  // The folder is back: start the tab the usual way.
  if (!problem) return restartSessionTab(tabId)
  const oldPath = profile.path
  const window = owner ?? mainWindow
  const pickerOptions: Electron.OpenDialogOptions = {
    title: problem.kind === 'workspace' ? `Choose the new folder of ${profile.name}` : 'Choose the folder this session runs in',
    properties: ['openDirectory'],
    defaultPath: await nearestExistingParent(problem.kind === 'workspace' ? problem.path : profile.path, sessionFolderChecks.isDirectory) ?? app.getPath('home'),
  }
  const picked = window ? await dialog.showOpenDialog(window, pickerOptions) : await dialog.showOpenDialog(pickerOptions)
  const chosenRaw = picked.filePaths[0]
  if (picked.canceled || !chosenRaw) return snapshot()
  if (process.platform === 'win32' && isWslShare(chosenRaw)) throw new Error('Open this folder as a separate workspace using Add workspace → WSL.')
  const chosen = resolve(chosenRaw)
  const otherWorkspacePaths = (): string[] => desktopConfig.profiles.filter((candidate) => candidate.id !== profile.id).flatMap(candidate => candidate.wsl ? [] : [candidate.path])
  const choice = await validateReplacement(problem, chosen, { profilePath: profile.path, otherWorkspacePaths: otherWorkspacePaths() }, sessionFolderChecks)
  if (!choice.ok) throw new Error(choice.error)
  // Copilot resumes in the folder it last ran the session in while that folder exists; without -C it cannot be moved. A
  // workspace repair moves only the sessions that run in the workspace folder itself, never one in its own worktree.
  const moves = choice.kind === 'worktree' ? copilotTab(tab) : runsInWorkspaceFolder(tab)
  const launchFolder = choice.kind === 'workspace' ? choice.path : (choice.worktree ?? profile.path)
  const copilotSession = moves ? managedTabs.get(tabId)?.session.lastSessionId ?? tab.lastSessionId : null
  if (copilotSession && !copilotCapabilities.changeDirectory) {
    const recorded = await storedSessionCwd(copilotSessionRoot(process.env), copilotSession).catch(() => null)
    if (recorded && await sessionFolderChecks.isDirectory(recorded) && !samePath(recorded, launchFolder) && !await sameFolderOnDisk(recorded, launchFolder)) {
      throw new Error(`This Copilot version resumes the conversation in its recorded folder ${recorded} while that folder exists. Update Copilot, or fix that folder (for a worktree: "git worktree repair") and use Check again.`)
    }
  }
  const worktreeHint = 'Linked worktrees still point at the old location: run "git worktree repair <worktree folders>" in the new folder, then use Check again on their sessions (or choose their new folders).'
  const confirmation: Electron.MessageBoxOptions = choice.kind === 'workspace'
    ? {
        type: 'question', buttons: ['Use this folder', 'Cancel'], defaultId: 0, cancelId: 1, noLink: true,
        title: 'Replace the workspace folder',
        message: `Use ${choice.path} as the folder of ${profile.name}?`,
        detail: `It replaces ${oldPath} for all ${problem.sessions} saved session${problem.sessions === 1 ? '' : 's'} of this workspace. Worktrees are not changed, and no files are moved. ${worktreeHint}`,
      }
    : {
        type: 'question', buttons: ['Use this folder', 'Cancel'], defaultId: 0, cancelId: 1, noLink: true,
        title: 'Replace this session\'s folder',
        message: `Run "${tab.title}" in ${choice.worktree ?? `the project folder ${profile.path}`}?`,
        detail: `It replaces ${problem.path} for this session only. The project folder and other worktrees are not changed, and no files are moved.`,
      }
  const answer = window ? await dialog.showMessageBox(window, confirmation) : await dialog.showMessageBox(confirmation)
  if (answer.response !== 0) return snapshot()
  await queueFolderRepair(async () => {
    // Everything may have changed while the dialogs were open: check it all again before changing anything.
    const current = tabsState.tabs.find((candidate) => candidate.id === tabId)
    if (!current) throw new Error('This session tab was closed while the dialog was open')
    const currentProfile = desktopConfig.profiles.find((candidate) => candidate.id === current.workspaceProfileId)
    if (!currentProfile || currentProfile.wsl || currentProfile.id !== profile.id || currentProfile.path !== oldPath) throw new Error('This workspace was changed while the dialog was open. Try again.')
    const still = await tabFolderProblem(current, currentProfile)
    if (!still || still.kind !== problem.kind || still.path !== problem.path) throw new Error('This session\'s folder changed while the dialog was open. Try again.')
    const again = await validateReplacement(problem, chosen, { profilePath: currentProfile.path, otherWorkspacePaths: otherWorkspacePaths() }, sessionFolderChecks)
    if (!again.ok) throw new Error(again.error)
    if (configWritesBlocked) throw new Error('Settings cannot be saved right now, so the folder cannot be changed. Restart the app and try again.')
    // What the repair changes, put back if the change cannot be saved; everything else about the tabs is left as it is then.
    // Taken when the write runs, and put back only once the repair was applied, so nothing saved meanwhile is undone.
    type RepairedFields = { [K in 'moveOnResume' | 'launchWorktree' | 'launchWorktreePath' | 'ownsLaunchWorktree' | 'issueDelivery' | 'folderMissing']: DesktopSessionTab[K] | undefined }
    let fieldsBefore = new Map<string, RepairedFields>()
    let unrestoredBefore: ReturnType<typeof unrestoredProfileTabs.get>
    let profileBefore = { path: currentProfile.path, name: currentProfile.name }
    let applied = false
    const rollBack = (): void => {
      if (!applied) return
      applied = false
      currentProfile.path = profileBefore.path
      currentProfile.name = profileBefore.name
      setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
        const before = fieldsBefore.get(candidate.id)
        if (!before) return candidate
        const { moveOnResume: _move, launchWorktree: _made, launchWorktreePath: _chosen, ownsLaunchWorktree: _owned, issueDelivery: _delivery, folderMissing: _missing, ...rest } = candidate
        return { ...rest, ...Object.fromEntries(Object.entries(before).filter(([, value]) => value !== undefined)) } as DesktopSessionTab
      }) })
      if (unrestoredBefore) unrestoredProfileTabs.set(currentProfile.id, unrestoredBefore)
      writeProfileTabsIntoConfig()
    }
    // Applied as the settings are written, after one last check, so nothing else is written in between.
    const change = (): void => {
      // The chosen folder may have gone while the write waited its turn: the saved binding is then left as it was.
      const target = again.kind === 'workspace' ? again.path : (again.worktree ?? currentProfile.path)
      let present = false
      try { present = statSync(target).isDirectory() } catch { present = false }
      if (!present) throw new Error(`${target} no longer exists, so the folder was not changed.`)
      // The folder may have become another workspace's meanwhile: two workspaces never share one folder.
      if (again.kind === 'workspace' && desktopConfig.profiles.some((candidate) => candidate.id !== currentProfile.id && profilePathKey(candidate.wsl ?? candidate.path) === profilePathKey(again.path))) {
        throw new Error(`${again.path} is already the folder of another workspace.`)
      }
      fieldsBefore = new Map(tabsState.tabs.filter((candidate) => candidate.workspaceProfileId === currentProfile.id)
        .map((candidate) => [candidate.id, { moveOnResume: candidate.moveOnResume, launchWorktree: candidate.launchWorktree, launchWorktreePath: candidate.launchWorktreePath, ownsLaunchWorktree: candidate.ownsLaunchWorktree, issueDelivery: candidate.issueDelivery, folderMissing: candidate.folderMissing }]))
      unrestoredBefore = unrestoredProfileTabs.get(currentProfile.id)
      profileBefore = { path: currentProfile.path, name: currentProfile.name }
      applied = true
      if (again.kind === 'workspace') {
        currentProfile.path = again.path
        currentProfile.name = repairedWorkspaceName(profileBefore.name, profileBefore.path, again.path)
        // Every session that runs in the workspace folder moves with it; one in its own worktree stays there.
        setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
          if (candidate.workspaceProfileId !== currentProfile.id) return candidate
          const { folderMissing, ...rest } = candidate
          const kept = folderMissing && folderMissing.kind !== 'workspace' ? { ...rest, folderMissing } : rest
          return runsInWorkspaceFolder(candidate) && copilotTab(candidate) ? { ...kept, moveOnResume: true as const } : kept
        }) })
        const unrestored = unrestoredProfileTabs.get(currentProfile.id)
        // A saved tab from an older release has no launchWorktree: it is restored with the workspace's setting, so it is
        // judged by that here too.
        if (unrestored) unrestoredProfileTabs.set(currentProfile.id, unrestored.map((saved) => !saved.cli && !saved.sideChat
          && runsInWorkspaceFolder({ launchWorktree: saved.launchWorktree ?? currentProfile.launch.worktree === true, ...(saved.launchWorktreePath ? { launchWorktreePath: saved.launchWorktreePath } : {}) })
          ? { ...saved, moveOnResume: true as const } : saved))
      } else if (again.kind === 'worktree') {
        setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
          if (candidate.id !== tabId) return candidate
          const { launchWorktreePath: _chosen, ownsLaunchWorktree: _owned, issueDelivery: _delivery, folderMissing: _missing, ...rest } = candidate
          // It runs in the folder chosen from now on, never in a new worktree of the desktop's, even on a fresh restart.
          return { ...rest, launchWorktree: false, ...(again.worktree ? { launchWorktreePath: again.worktree } : {}),
            ...(copilotTab(candidate) ? { moveOnResume: true as const } : {}) }
        }) })
      }
      writeProfileTabsIntoConfig()
    }
    try {
      await persistConfig(change, rollBack)
    } catch (error) {
      rollBack()
      throw error
    }
    // A write that could not be made durable must not leave the repair in memory only.
    if (configWritesBlocked) {
      rollBack()
      throw new Error('Settings cannot be saved right now, so the folder was not changed. Restart the app and try again.')
    }
    syncWorkspaceState()
    refreshMenus()
    void writeAppLog(again.kind === 'workspace'
      ? `Workspace ${currentProfile.id} folder replaced: ${profileBefore.path} -> ${again.path}`
      : `Session ${tabId} folder replaced: ${problem.path} -> ${again.worktree ?? currentProfile.path}`).catch(() => {})
    syncTabState()
    broadcastState()
  })
  return restartSessionTab(tabId)
}

export function startDormantTab(tabId: string): Promise<void> {
  const pending = wakingTabs.get(tabId)
  if (pending) return pending
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  if (shuttingDown() || tab?.status !== 'dormant' || tab.withholdAutoStart) return Promise.resolve()
  const waking = restartSessionTab(tabId).then(() => {}, (error) => {
    if (error instanceof CliDisabledError) return
    void writeAppLog(`Could not start restored session ${tabId}: ${String(error)}`).catch(() => {})
    if (tabsState.tabs.find((tab) => tab.id === tabId)?.status !== 'dormant') return
    // Saved settings the installed CLI cannot apply stopped it before any process started: it stays Not running, with
    // its notice naming the fields, rather than being shown as a session that stopped unexpectedly.
    if (error instanceof OtherCliSettingsError) return
    // Likewise a missing folder: the tab stays Not running and offers Check again or a replacement folder.
    if (error instanceof SessionFolderMissingError) return
    setTabsState(setTabStatus(tabsState, tabId, 'crashed'))
    syncTabState()
    broadcastState()
    refreshMenus()
  }).finally(() => wakingTabs.delete(tabId))
  wakingTabs.set(tabId, waking)
  return waking
}

// Closing a live process must still remove the tab in memory during recovery.
export async function saveClosedSessionArchive(row: ClosedDesktopSession, tabId: string, intent?: CloseIntent): Promise<void> {
  await persistConfig(() => {
    desktopConfig.sessionArchive = archiveSessionClose(row, tabId, intent)
    setTabsState(closeTab(tabsState, tabId))
    writeProfileTabsIntoConfig()
  }, undefined, 'memory')
}
