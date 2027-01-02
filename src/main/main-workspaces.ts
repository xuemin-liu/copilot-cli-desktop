/**
 * Workspaces: restoring a workspace's saved tabs and meetings, selecting, creating and updating workspaces.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { validateReviewerChoices } from './session-cli.js'
import {
  isWslShare,
  workspaceLabel,
} from './wsl-location.js'
import { rmdir } from 'node:fs/promises'
import {
  createGeneralWorkspaceFolder,
  GENERAL_WORKSPACES_FOLDER,
} from './general-workspace.js'
import { join } from 'node:path'
import {
  app,
  dialog,
} from 'electron'
import {
  activeWorkspaceProfile,
  sameReviewerEntries,
} from './desktop-config.js'
import {
  reviewerListError,
  validateActiveList,
} from './reviewer-capacity.js'
import {
  assertWorkspaceChanges,
  changedWorkspaceFields,
  normalizeWorkspaceDefaults,
  replaceLaunchSettings,
  usesDesktopDefaults,
  type WorkspaceChanges,
  workspaceDraft,
  workspaceValue,
} from './workspace-defaults.js'
import { launchChecks } from './workspace-settings-save.js'
import {
  isPermissionPreset,
  type PermissionPreset,
} from './permission-presets.js'
import {
  type ReviewerEntry,
  reviewersCheckedOnSave,
  setWorkspaceReviewers,
  validateReviewerEntries,
  validateWorkspaceReviewerEntries,
  workspaceOwnReviewers,
} from './reviewer-settings.js'
import { validateOtherCliConfig } from './agent-cli-settings.js'
import { copilotSessionRoot } from './session-fork.js'
import { isPrVerificationMode } from './pr-verification.js'
import { readHistoryModel } from './wsl-history-model.js'
import { pendingHistorySettings } from './main-wsl-history-model.js'
import { MAX_MAX_SESSION_TABS } from './session-tab-limit.js'
import type { DesktopSessionTab } from './types.js'
import {
  isResumeMode,
  type ResumeMode,
} from './resume-args.js'
import {
  normalizeSessionLaunchConfig,
  type SessionLaunchConfig,
} from './session-launch.js'
import { visibleSessionTabs } from './session-tab-machine.js'
import type {
  DesktopState,
  RestoredTab,
  WorkspaceProfile,
} from './types.js'
import {
  broadcastState,
  persistConfig,
  writeAppLog,
} from './main.js'
import {
  desktopConfig,
  mainWindow,
  tabsState,
} from './main-variables.js'
import {
  addDormantSessionTab,
  startDormantTab,
} from './main-dormant-tabs.js'
import {
  publishRestoredTabs,
  restoreMeetings,
} from './main-session-reopen.js'
import { activateProfile } from './main-workspace-switch.js'
import {
  pendingProfileRestores,
  shuttingDown,
  unrestoredProfileTabs,
} from './main-state.js'
import {
  collectKnownReviewerSessionIds,
  isAmbiguousUnboundReviewerTabForProfile,
  sanitizeLegacyReviewerTabsInConfig,
} from './main-reviewer-tasks.js'
import {
  restoredSelections,
  snapshot,
  syncTabState,
  syncWorkspaceState,
} from './main-session-windows.js'
import {
  activateWorkspace,
  assertWorkspaceListed,
  createSessionTab,
} from './main-session-start.js'
import { parentsFirst } from './main-session-restart.js'
import { lastFocusedWorkspaceTab } from './main-tool-windows.js'
import {
  isCopilotResolved,
  persistProfileTabs,
  refreshMenus,
} from './main-window-tray.js'
import {
  broadcastSettingsSnapshot,
  bumpSettingsRevision,
} from './main-settings-windows.js'
import { persistReviewerSettings } from './main-other-cli.js'

/** `activate`: show this project's last saved tab; restoring other projects' tabs in the background leaves focus alone. */
export async function restoreTabsForProfile(
  profile = activeWorkspaceProfile(desktopConfig),
  activate = true,
  allowFreshSession = true,
): Promise<void> {
  if (!profile || (!profile.wsl && !isCopilotResolved())) return
  const pending = pendingProfileRestores.get(profile.id)
  if (pending) return pending
  const reviewerSessionIds = collectKnownReviewerSessionIds()
  const normalSessionRoot = copilotSessionRoot(process.env)
  const isAmbiguousUnboundReviewerTab = (saved: RestoredTab): boolean => !profile.wsl && isAmbiguousUnboundReviewerTabForProfile(profile.path, saved, normalSessionRoot)
  const isLegacyReviewerTab = (saved: RestoredTab): boolean => (
    Boolean(!profile.wsl && saved.lastSessionId && reviewerSessionIds.has(saved.lastSessionId))
  )
  let droppedLegacyReviewerTabs = false
  if (profile.tabs.some(isLegacyReviewerTab)) {
    profile.tabs = profile.tabs.filter((saved) => !isLegacyReviewerTab(saved))
    droppedLegacyReviewerTabs = true
  }
  if (unrestoredProfileTabs.has(profile.id)) {
    const prev = unrestoredProfileTabs.get(profile.id)!
    const filtered = prev.filter((saved) => !isLegacyReviewerTab(saved))
    if (filtered.length !== prev.length) droppedLegacyReviewerTabs = true
    if (filtered.length > 0) unrestoredProfileTabs.set(profile.id, filtered)
    else unrestoredProfileTabs.delete(profile.id)
  }
  if (tabsState.tabs.some((tab) => tab.workspaceProfileId === profile.id && !tab.tempReviewer) && !unrestoredProfileTabs.get(profile.id)?.length) {
    if (droppedLegacyReviewerTabs) void persistConfig().catch((error) => void writeAppLog(`Failed to save session tabs: ${String(error)}`))
    return
  }
  if (!unrestoredProfileTabs.has(profile.id) && profile.tabs.length > 0) {
    unrestoredProfileTabs.set(profile.id, [...profile.tabs])
  }
  const operation = (async () => {
    const restored = parentsFirst(unrestoredProfileTabs.get(profile.id) ?? [])
    // A fresh tab for an empty workspace is not a saved session to retain.
    if (!restored.length) {
      if (droppedLegacyReviewerTabs) void persistConfig().catch((error) => void writeAppLog(`Failed to save session tabs: ${String(error)}`))
      if (!activate || !allowFreshSession || desktopConfig.disabledClis.includes('copilot') || profile.manualSessionStart || profile.wsl) return
      try {
        await createSessionTab(profile, 'new', null, [], null, profile.name, {
          carryStandalonePeek: true,
          expectedActiveProfileId: desktopConfig.activeProfileId,
          userInteractive: true,
        })
      }
      catch (error) { await writeAppLog(`Failed to start a session for ${workspaceLabel(profile)}: ${String(error)}`) }
      return
    }
    // The tab that was on screen when it was saved is shown again; a config from an older release shows the last one.
    let last: string | null = null
    let shown: string | null = null
    let nonAmbiguousLast: string | null = null
    let nonAmbiguousShown: string | null = null
    const ambiguousUnboundTabIds = new Set<string>()
    for (const candidate of restored) {
      // Saved tabs come back even above a limit lowered since they were opened; only new tabs follow the setting.
      if (shuttingDown() || tabsState.tabs.length >= MAX_MAX_SESSION_TABS) break
      const ambiguous = candidate.withholdAutoStart === true || isAmbiguousUnboundReviewerTab(candidate)
      try { last = addDormantSessionTab(profile, ambiguous ? { ...candidate, withholdAutoStart: true } : candidate, activate) }
      catch (error) { await writeAppLog(`Failed to restore tab for ${workspaceLabel(profile)}: ${String(error)}`); continue }
      if (ambiguous) {
        ambiguousUnboundTabIds.add(last)
      } else {
        nonAmbiguousLast = last
        if (candidate.active) nonAmbiguousShown = last
      }
      if (candidate.active) {
        shown = last
        restoredSelections.set(candidate, last)
      }
      const remaining = (unrestoredProfileTabs.get(profile.id) ?? []).filter(saved => saved !== candidate)
      if (remaining.length) unrestoredProfileTabs.set(profile.id, remaining)
      else unrestoredProfileTabs.delete(profile.id)
    }
    const target = nonAmbiguousShown ?? nonAmbiguousLast ?? shown ?? last
    if (!activate && shown) {
      const remembered = lastFocusedWorkspaceTab.get(profile.id)
      if (!tabsState.tabs.some(tab => tab.workspaceProfileId === profile.id && tab.id === remembered && !tab.tempReviewer && !tab.reviewer && !tab.remote)) {
        lastFocusedWorkspaceTab.set(profile.id, shown)
      }
    }
    publishRestoredTabs(profile, activate ? target : null)
    // A restore that showed its tab starts it, with its side chat on screen, and is over once they have started. One
    // that only listed its tabs starts nothing. Ambiguous pre-beforePaste tabs stay dormant until the person resumes them.
    // Restoring a WSL tab must never launch a distro, even one that was running at the last host probe.
    if (!activate || !target || profile.wsl) return
    const visible = visibleSessionTabs(tabsState)
    await Promise.all([visible.main?.id, visible.side?.id].flatMap(id => id && !ambiguousUnboundTabIds.has(id) ? [startDormantTab(id)] : []))
  })()
  pendingProfileRestores.set(profile.id, operation)
  try {
    await operation
  } finally {
    if (pendingProfileRestores.get(profile.id) === operation) pendingProfileRestores.delete(profile.id)
  }
}

export async function restoreSavedWorkspaceTabs(): Promise<void> {
  const activeProfile = activeWorkspaceProfile(desktopConfig)
  if (!activeProfile) return
  // Reviewer sessions may have been identified since startup, before a CLI retry.
  // Remove them before deciding which workspace has a session to show.
  if (sanitizeLegacyReviewerTabsInConfig()) {
    void persistConfig().catch((error) => void writeAppLog(`Failed to save session tabs: ${String(error)}`))
  }
  const savedProfiles = desktopConfig.profiles.filter(profile => profile.tabs.length > 0)
  // Older empty workspaces fall back to a saved session when there is one.
  const shownProfile = activeProfile.manualSessionStart || activeProfile.tabs.length > 0
    ? activeProfile : savedProfiles[0] ?? activeProfile
  await restoreTabsForProfile(shownProfile, true, false)
  for (const profile of savedProfiles) {
    if (profile !== shownProfile) await restoreTabsForProfile(profile, false)
  }
  syncWorkspaceState()
  syncTabState()
  persistProfileTabs()
  broadcastState()
  refreshMenus()
  await restoreMeetings().catch((error) => writeAppLog(`Could not restore meetings: ${String(error)}`))
}

export function observe(operation: Promise<unknown>, context: string): void {
  void operation.catch((error) => writeAppLog(`${context}: ${String(error)}`))
}

export async function selectWorkspace(): Promise<DesktopState> {
  if (!mainWindow) return snapshot()
  const selection = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose a Copilot workspace',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: activeWorkspaceProfile(desktopConfig)?.path ?? app.getPath('home'),
  })
  const workspace = selection.filePaths[0]
  if (selection.canceled || !workspace) return snapshot()
  if (process.platform === 'win32' && isWslShare(workspace)) {
    await dialog.showMessageBox(mainWindow, {
      type: 'info', title: 'Open a WSL workspace', message: 'Choose Add workspace → WSL to open this Linux folder.',
      detail: 'Select its distribution and browse to the folder so sessions, terminals and Git run inside Linux.',
    })
    return snapshot()
  }
  let profile: WorkspaceProfile
  try {
    profile = activateWorkspace(workspace, { manualSessionStart: true })
  } catch (error) {
    await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'Workspace limit reached',
      message: error instanceof Error ? error.message : String(error),
    })
    return snapshot()
  }
  return activateProfile(profile.id, { allowFreshSession: false })
}

/** Adds a workspace for work with no project: the desktop makes its folder, so the person only gives it a name. */
export async function createGeneralWorkspace(name: string): Promise<DesktopState> {
  const folder = await createGeneralWorkspaceFolder(join(app.getPath('documents'), GENERAL_WORKSPACES_FOLDER), name)
  let profile: WorkspaceProfile
  try {
    profile = activateWorkspace(folder, { general: true, manualSessionStart: true })
  } catch (error) {
    await rmdir(folder).catch(() => {})
    throw error
  }
  return activateProfile(profile.id, { allowFreshSession: false })
}

export function workspaceTabToShow(profileId: string): DesktopSessionTab | undefined {
  const tabs = tabsState.tabs.filter((tab) => tab.workspaceProfileId === profileId && !tab.tempReviewer)
  return tabs.find((tab) => tab.id === lastFocusedWorkspaceTab.get(profileId)) ?? tabs[0]
}

type SavedWorkspaceReviewers = { [K in 'reviewerOverride' | 'reviewerEntries' | 'inactiveReviewerEntries']: WorkspaceProfile[K] | undefined }

export async function updateWorkspaceProfile(
  profileId: string,
  name: string,
  permissionPreset: PermissionPreset,
  defaultResumeMode: ResumeMode,
  launch: SessionLaunchConfig,
  otherCli: unknown,
  reviewerEntries?: unknown,
  reviewerOverride?: unknown,
  changes?: unknown,
  useDesktopDefaults?: unknown,
  prVerificationMode?: unknown,
  wslHistoryModel?: unknown,
  options?: { preserveName?: boolean; preCommitCheck?: () => void; onCommitted?: () => void },
): Promise<void> {
  const profile = desktopConfig.profiles.find((candidate) => candidate.id === profileId)
  if (!profile) throw new Error('The selected workspace profile no longer exists')
  const normalizedName = name.trim()
  if (!options?.preserveName && (!normalizedName || normalizedName.length > 100)) {
    throw new Error('Workspace name must contain 1–100 characters')
  }
  if (!isPermissionPreset(permissionPreset)) throw new Error('Invalid permission preset')
  if (!isResumeMode(defaultResumeMode)) throw new Error('Invalid resume mode')
  // With the switch, the list is the workspace's own (0 or more rows, or omitted to keep the saved one). Without it, as
  // before: a list of 1 or more turns the override on, and null turns it off and clears the workspace's own list.
  if (reviewerOverride !== undefined && typeof reviewerOverride !== 'boolean') throw new Error('Invalid workspace reviewers')
  if (typeof reviewerOverride === 'boolean' && reviewerEntries === null) throw new Error('Invalid workspace reviewers')
  // Check the submitted settings before changing anything, so a malformed value fails the save instead of being dropped.
  if (changes !== undefined) assertWorkspaceChanges(changes, true)
  if (useDesktopDefaults !== undefined && typeof useDesktopDefaults !== 'boolean') throw new Error('Invalid launch mode')
  if (prVerificationMode !== undefined && (profile.general || (prVerificationMode !== null && !isPrVerificationMode(prVerificationMode)))) {
    throw new Error('Invalid PR verification mode')
  }
  const history = readHistoryModel(wslHistoryModel, profile.wsl)
  if (wslHistoryModel !== undefined && (!profile.wsl || profile.general || (wslHistoryModel !== null && !history))) {
    throw new Error('Check the WSL workspace, model ID and GitHub account for session history.')
  }
  // Accept pre-inheritance callers, pinning only the values they actually changed.
  const edits: WorkspaceChanges = changes ?? {}
  if (changes === undefined) {
    const submitted = { permissionPreset, defaultResumeMode, launch: normalizeSessionLaunchConfig(launch), otherCli: validateOtherCliConfig(otherCli, profile.otherCli) }
    for (const field of changedWorkspaceFields(profile, submitted)) edits[field] = { value: workspaceValue(submitted, field) }
  }
  const submittedReviewers = reviewerEntries == null ? undefined
    : reviewerOverride === undefined ? validateReviewerEntries(reviewerEntries) : validateWorkspaceReviewerEntries(reviewerEntries)
  // Read when this save's turn comes, so a field it leaves out keeps what earlier saves wrote.
  const nextReviewers = (): { override: boolean; own: ReviewerEntry[] | undefined } | 'clear' | null => {
    if (reviewerOverride === undefined) return reviewerEntries === undefined ? null : reviewerEntries === null ? 'clear' : { override: true, own: submittedReviewers }
    return { override: reviewerOverride as boolean, own: reviewerEntries === undefined ? workspaceOwnReviewers(profile) : submittedReviewers }
  }
  const usedReviewers = () => reviewersCheckedOnSave(profile, nextReviewers(), desktopConfig.reviewerEntries)
  const draft = () => {
    const defaults = desktopConfig.workspaceDefaults
    const settings = workspaceDraft(defaults, profile, edits, useDesktopDefaults)
    // Preserve already saved future CLI selectors on restore, without trusting new values from the renderer.
    const savedSelectors = workspaceDraft(defaults, profile, {}, useDesktopDefaults)
    const checks = launchChecks(profile, settings, usedReviewers(), savedSelectors)
    if (useDesktopDefaults !== undefined && useDesktopDefaults !== usesDesktopDefaults(profile)) {
      // Defaults may have changed while this switch waited for a catalog or an earlier write.
      const shown = normalizeWorkspaceDefaults({ permissionPreset, defaultResumeMode, launch, otherCli })
      if (changedWorkspaceFields(settings, shown).length) throw new Error('Launch settings changed. Review the workspace settings again before saving.')
    }
    return { settings, checks }
  }
  const requiredClis = () => draft().checks.required
  let before: { profile: WorkspaceProfile; reviewers: SavedWorkspaceReviewers } | null = null
  const restoreReviewers = (saved: Partial<SavedWorkspaceReviewers>): void => {
    for (const key of ['reviewerOverride', 'reviewerEntries', 'inactiveReviewerEntries'] as const) {
      if (saved[key] === undefined) delete profile[key]
      else (profile as unknown as Record<string, unknown>)[key] = saved[key]
    }
  }
  await persistReviewerSettings(requiredClis, (catalogs) => {
    assertWorkspaceListed(profile)
    options?.preCommitCheck?.()
    if (history && !readHistoryModel(history, profile.wsl)) throw new Error('The WSL workspace changed. Reopen Settings.')
    const effectiveName = options?.preserveName ? profile.name : normalizedName
    const { settings, checks } = draft()
    checks.validate(catalogs)
    const next = nextReviewers()
    if (next && next !== 'clear' && !profile.general) {
      validateReviewerChoices(desktopConfig.disabledClis, next.own ?? [], workspaceOwnReviewers(profile) ?? desktopConfig.reviewerEntries)
      const changed = !sameReviewerEntries(next.own ?? [], workspaceOwnReviewers(profile) ?? [])
      const label = `Workspace "${effectiveName}"`
      if (next.override && (changed || !profile.reviewerOverride)) {
        validateActiveList(next.own?.length ?? 0, desktopConfig, label)
      } else if (changed) {
        const error = reviewerListError(next.own?.length ?? 0, desktopConfig, label)
        if (error) throw new Error(error)
      }
    }
    before = {
      profile: { ...profile },
      reviewers: { reviewerOverride: profile.reviewerOverride, reviewerEntries: profile.reviewerEntries, inactiveReviewerEntries: profile.inactiveReviewerEntries },
    }
    profile.name = effectiveName
    replaceLaunchSettings(profile, settings)
    if (next === 'clear') restoreReviewers({})
    else if (next) setWorkspaceReviewers(profile, next.override, next.own)
    if (prVerificationMode === null) delete profile.prVerificationMode
    else if (prVerificationMode !== undefined) profile.prVerificationMode = prVerificationMode
    if (wslHistoryModel === null) delete profile.wslHistoryModel
    else if (history) {
      pendingHistorySettings.add(history)
      profile.wslHistoryModel = history
    }
    syncWorkspaceState()
  }, () => {
    // The settings were not saved: they must neither stay in effect nor be written by the next save.
    const saved = before
    if (!saved) return
    profile.name = saved.profile.name
    replaceLaunchSettings(profile, saved.profile)
    restoreReviewers(saved.reviewers)
    if (saved.profile.prVerificationMode === undefined) delete profile.prVerificationMode
    else profile.prVerificationMode = saved.profile.prVerificationMode
    if (saved.profile.wslHistoryModel) profile.wslHistoryModel = saved.profile.wslHistoryModel
    else delete profile.wslHistoryModel
    syncWorkspaceState()
    // A window sent state while the write was pending holds the unsaved profile until told again.
    broadcastState()
    broadcastSettingsSnapshot()
  }, () => {
    bumpSettingsRevision()
    broadcastSettingsSnapshot()
    options?.onCommitted?.()
  })
  if (history) pendingHistorySettings.delete(history)
  broadcastState()
}
