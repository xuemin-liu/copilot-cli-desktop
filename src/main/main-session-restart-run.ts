/**
 * Restarting a session tab on Windows and in WSL.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { CliDisabledError } from './session-cli.js'
import { requireEnabledCli } from './main-cli-policy.js'
import { dirname } from 'node:path'
import { spawnNodePty } from './node-pty-backend.js'
import { permissionCompatibilityWarning } from './permission-presets.js'
import { PtySession } from './pty-session.js'
import {
  antigravitySessionStored,
  claudeSessionCwd,
  claudeSessionStored,
  storedOtherCliConfig,
} from './agent-cli.js'
import { sessionCliLabel } from './session-cli.js'
import {
  antigravitySingleConversationArgs,
  conversationProcessArgs,
  otherCliModelSelection,
  type PerCliConfig,
  withoutUnusableSelection,
} from './agent-cli-settings.js'
import { supportsSessionFork } from './copilot-rpc.js'
import { copilotSessionRoot } from './session-fork.js'
import { storedSessionCwd } from './session-catalog.js'
import { prepareMeetingSessionEnvironment } from './meeting-session.js'
import {
  listLinkedWorktrees,
  resolveLinkedWorktree,
  sameFolderOnDisk,
} from './git-discovery.js'
import type {
  DesktopSessionTab,
  SessionFolderMissing,
} from './types.js'
import { realPathNative } from './real-path.js'
import {
  isSameOrInside,
  samePath,
} from './host-path.js'
import {
  CLAUDE_SIDE_CHAT_ARGS,
  isSideChatOtherCli,
  otherCliSideChatWarning,
  SIDE_CHAT_PERMISSION_WARNING,
  sideChatProfile,
} from './side-chat.js'
import type { ResumeMode } from './resume-args.js'
import {
  setTabLaunchConfig,
  setTabProcessId,
  setTabStatus,
} from './session-tab-machine.js'
import type {
  DesktopState,
  WorkspaceProfile,
} from './types.js'
import { browserSessionPaths } from './browser-session.js'
import { protectBrowserSessionsRoot } from './browser-session-root.js'
import type {
  PreparedStatusLineSpawn,
  StatusLineBridgeSkipReason,
} from './cli-statusline-bridge.js'
import { withStatusLineArgs } from './cli-statusline-bridge.js'
import {
  persistProfileTabs,
  refreshMenus,
} from './main-window-tray.js'
import {
  checkedOtherCliArgs,
  createOtherCliSession,
  otherCliCanFork,
  otherCliEnvironment,
  otherCliSessionInFolder,
  OtherCliSettingsError,
  otherCliSideChatArgs,
  otherCliSideChatFolder,
  SessionFolderMissingError,
  supportsCodexInline,
  tabFolderProblem,
} from './main-other-cli.js'
import { setTabSessionId } from './main-close-summary.js'
import {
  openCatalogSessions,
  openNativeKey,
  requireCatalogConversation,
  requireCatalogFolder,
} from './main-session-catalog.js'
import {
  activeQuotaSpawns,
  retireAndCleanupQuotaSpawn,
} from './main-usage-update.js'
import {
  managedTabs,
  pendingRestarts,
  queueTabTransition,
  sessionCwdGenerations,
  sessionWorktreeGitDirs,
  shuttingDown,
  tabTransitionQueue,
} from './main-state.js'
import { noteTurn } from './main-git-runtime.js'
import { browserSessionRoot } from './main-paths.js'
import {
  snapshot,
  syncTabState,
} from './main-session-windows.js'
import {
  finalizeSessionArgs,
  prepareDesktopControlEnvironment,
  prepareSessionTools,
  sessionToolEnv,
  type SessionToolLaunch,
  sessionToolSetupFailed,
} from './main-session-launch.js'
import {
  bindSettingsGrantToSession,
  disposeSettingsGrant,
} from './main-settings-tools.js'
import {
  reportOtherCliFolder,
  wslTabWorktrees,
} from './main-session-start.js'
import { withSessionChoices } from './main-attachments.js'
import {
  forgetSessionName,
  suspendHeldInput,
  terminalSizes,
} from './main-session-names.js'
import { worktreeCloses } from './main-session-close.js'
import {
  checkCatalogTarget,
  prepareWslRestart,
  type WslCatalogLaunch,
} from './main-session-restart.js'
import {
  broadcastState,
  buildSessionSpawnPlan,
  bundledPrWorkflows,
  copilotSessionStored,
  meetingControl,
  meetingHub,
  meetingTabTag,
  otherCliHelp,
  otherCliLaunchResolution,
  otherCliMeetingArgs,
  sessionFolderChecks,
  state,
  wsl,
} from './main.js'
import {
  cliQuotaService,
  copilotCapabilities,
  desktopConfig,
  projectToolService,
  setTabsState,
  tabsState,
} from './main-variables.js'
import { wireSessionEvents } from './main-session-events.js'
import {
  setFolderMissing,
  setOtherCliBlocked,
} from './main-other-cli-spawn.js'
import {
  cancelHeldInput,
  trackSessionName,
} from './main-tab-selection.js'
import { scheduleCopilotResolutionRefresh } from './main-copilot-cli.js'
import { desktopControl } from './main-desktop-control-start.js'

async function restartWslTab(tab: DesktopSessionTab, profile: WorkspaceProfile, stopping: () => void, catalog?: WslCatalogLaunch): Promise<DesktopState> {
  if (tab.invalidWslWorktree || tab.launchWorktree || tab.launchWorktreePath) throw new Error('This saved session cannot be started in WSL.')
  const tabId = tab.id
  const previous = managedTabs.get(tabId)?.session
  if (catalog) {
    checkCatalogTarget(tab, profile, catalog)
    if (!['dormant', 'completed', 'crashed'].includes(tab.status)) throw new Error('The session is already starting or running.')
  }
  // Keep a working PTY if the distribution, folder, CLI or saved conversation fails validation.
  let { prepared, worktree } = catalog?.prepared ? { prepared: catalog.prepared, worktree: catalog.worktree }
    : await prepareWslRestart(tab, profile, previous, catalog)
  if (shuttingDown()) throw new Error('The app is shutting down or updating.')
  requireEnabledCli(tab.cli)
  stopping()
  cancelHeldInput(tabId)
  meetingHub.closeChatsForOwner(tabId)
  if (previous) {
    await projectToolService?.stopBridge(tabId)
    await previous.stop()
    previous.removeAllListeners()
    managedTabs.delete(tabId)
  }
  forgetSessionName(tabId)
  try {
    // A final store scan or an exit flush can turn a new launch into a resume.
    if (previous) ({ prepared, worktree } = await prepareWslRestart(tab, profile, previous, catalog))
    if (catalog) {
      const current = tabsState.tabs.find(t => t.id === tabId)
      if (!current || openCatalogSessions().some(entry => openNativeKey(entry) === catalog.native
        && (entry.kind !== 'live' || entry.tab.id !== tabId))) throw new Error('The saved conversation is ambiguous.')
      checkCatalogTarget(current, profile, catalog)
    }
    if (shuttingDown()) throw new Error('The app is shutting down or updating.')
    const { session, config } = prepared
    managedTabs.set(tabId, { session })
    setTabsState({ ...tabsState, tabs: tabsState.tabs.map(candidate => {
      if (candidate.id !== tabId) return candidate
      const { withholdAutoStart: _resumed, wslLaunchProblem: _issue, ...rest } = candidate
      // The name and branch Linux reports now, not the ones saved with the tab.
      return { ...rest, activity: null, activityDetail: null, sessionCwd: null, worktree: null, ...(worktree ? { wslWorktree: worktree } : {}) }
    }) })
    if (worktree) wslTabWorktrees.set(tabId, { profileId: profile.id, root: worktree.path })
    setTabsState(setTabStatus(tabsState, tabId, 'starting'))
    setTabsState(setTabLaunchConfig(tabsState, tabId, config))
    setTabsState(setTabSessionId(tabsState, tabId, session.lastSessionId))
    syncTabState()
    broadcastState()
    refreshMenus()
    wireSessionEvents(tabId, session)
    await session.start(async () => requireEnabledCli(tab.cli))
    if (catalog && session.status !== 'running' && session.status !== 'approval-needed') {
      throw new Error('The Linux CLI exited during resume.')
    }
    persistProfileTabs()
    return snapshot()
  } catch (error) {
    prepared.session.removeAllListeners()
    managedTabs.delete(tabId)
    forgetSessionName(tabId)
    setTabsState(setTabStatus(tabsState, tabId, error instanceof CliDisabledError ? 'dormant' : 'crashed'))
    setTabsState(setTabProcessId(tabsState, tabId, null))
    syncTabState()
    broadcastState()
    throw error
  }
}

export async function restartSessionTab(tabId: string, catalogResume?: { id: string; cwd: string; workspacePath: string }, wslResume?: WslCatalogLaunch): Promise<DesktopState> {
  // Admission check: a shutdown already underway shouldn't accept a new
  // restart even if the per-tab queue is currently free — checked again
  // below, once this restart's turn actually comes up, in case a shutdown
  // starts while it was queued behind another transition on the same tab.
  if (shuttingDown()) throw new Error('An update is installing; sessions cannot be restarted right now')
  // Coalesce with any restart already running or queued for this tab —
  // every caller gets the one outcome instead of a second restart running
  // right after the first and stopping the replacement it just started.
  const pending = pendingRestarts.get(tabId)
  if (wslResume && (pending || tabTransitionQueue.has(tabId))) throw new Error('Wait for the current session transition to finish.')
  if (pending) return pending
  const initialTab = tabsState.tabs.find(tab => tab.id === tabId)
  if (initialTab) requireEnabledCli(initialTab.cli)
  if (initialTab?.remote) throw new Error('A remote session cannot be restarted')
  if (initialTab?.tempReviewer) throw new Error('Use Retry in the PR reviewers bar to restart a temporary reviewer')
  if (initialTab?.reviewer) throw new Error('Sandboxed PR review sessions cannot be restarted; close the tab and start a new review')
  // Setup can fail while the original process remains healthy. Suspend, then either restore that exact recipient or
  // cancel before requesting its stop. A close/unload/native switch independently cancels and wins over restoration.
  const restoreInput=tabTransitionQueue.has(tabId)?undefined:suspendHeldInput(tabId)
  let stopRequested=false
  let sessionTools: SessionToolLaunch | null = null
  const restartPromise = queueTabTransition(tabId, async () => {
    if (worktreeCloses.get(tabId)?.accepted) throw new Error('Session startup cancelled')
    if (shuttingDown()) throw new Error('An update is installing; sessions cannot be restarted right now')
    // Re-read tab/profile fresh: this callback may run well after the
    // caller returned (queued behind another transition on the same tab),
    // by which point the tab could have been closed or its profile removed.
    let tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
    if (!tab) throw new Error('This session tab no longer exists')
    requireEnabledCli(tab.cli)
    // Restarting a remote tab used to work (the old PtySession.restart() just
    // replayed its original --connect argument verbatim), but this function
    // rebuilds args from a workspace profile's current settings, which a
    // remote connection has none of. Keep restart consistently unavailable for
    // remote tabs everywhere (menu/tray/button) rather than silently regress
    // one of those entry points to a runtime error.
    if (tab.remote) throw new Error('A remote session cannot be restarted')
    if (tab.tempReviewer) throw new Error('Use Retry in the PR reviewers bar to restart a temporary reviewer')
    if (tab.reviewer) throw new Error('Sandboxed PR review sessions cannot be restarted; close the tab and start a new review')
    const managed = managedTabs.get(tabId)
    const workspaceProfileId = tab.workspaceProfileId
    const savedProfile = desktopConfig.profiles.find((candidate) => candidate.id === workspaceProfileId)
    if (!savedProfile) throw new Error('This session\'s workspace profile no longer exists')
    if (wslResume && !savedProfile.wsl) throw new Error('The original WSL workspace is unavailable.')
    if (savedProfile.wsl) {
      if (catalogResume) throw new Error('Windows history cannot resume a WSL session.')
      const releasePath = wsl.reservations.reserve(savedProfile.wsl.guid, tab.wslWorktree?.path ?? savedProfile.wsl.root)
      let releaseTools: (() => void) | undefined
      try {
        releaseTools = wsl.tools.selection(savedProfile.wsl).hold()
        return await restartWslTab(tab, savedProfile, () => { stopRequested = true }, wslResume)
      } catch (error) {
        if (error instanceof CliDisabledError) throw error
        // A startup restore has no IPC caller to show the error. Keep the reason with a stopped tab
        // until a successful retry. Failed validation must leave a running session alone.
        const current = tabsState.tabs.find(t => t.id === tabId)
        if (current && (current.status === 'dormant' || current.status === 'crashed' || current.status === 'completed')) {
          const issue = error instanceof Error ? error.message.slice(0, 1024) : 'Check the WSL distribution and Linux CLI.'
          setTabsState(setTabStatus(tabsState, tabId, 'crashed'))
          setTabsState({ ...tabsState, tabs: tabsState.tabs.map(t => t.id === tabId ? { ...t, wslLaunchProblem: issue } : t) })
          syncTabState()
          broadcastState()
          refreshMenus()
        }
        throw error
      } finally {
        releaseTools?.()
        releasePath()
      }
    }
    // A missing folder is never swapped for another one: the session stays where it is (a running process keeps
    // running) and its tab offers Check again or a replacement folder.
    const folderProblem = await tabFolderProblem(tab, savedProfile)
    setFolderMissing(tabId, folderProblem)
    if (folderProblem) throw new SessionFolderMissingError(folderProblem)
    const handleToolSetupFailure = (error: unknown): null => {
      if (projectToolService?.hasSessionBridge(tabId)) throw error
      return sessionToolSetupFailed(error)
    }
    if (tab.cli) {
      // Another CLI: the same program in the same folder, resuming its own session when it stored one.
      const cli = tab.cli
      // A side chat relaunches with its restrictions every time, and only in the folder its session is filed under.
      const sideCli = tab.sideChat ? (isSideChatOtherCli(cli) ? cli : null) : undefined
      if (sideCli === null) throw new Error(`A ${sessionCliLabel(cli)} side chat cannot be started`)
      if (sideCli === 'codex' && !(managed?.session.lastSessionId ?? tab.lastSessionId)) {
        throw new Error('This Codex side chat has no saved session. Close it and fork a new one.')
      }
      const resolution = await otherCliLaunchResolution(cli)
      if (resolution.version === null) throw new Error(resolution.error ?? `${sessionCliLabel(cli)} is not available`)
      const sideFolder = sideCli ? await otherCliSideChatFolder(savedProfile, tab.launchWorktreePath) : null
      const linked = !sideFolder && tab.launchWorktreePath ? await resolveLinkedWorktree(savedProfile.path, tab.launchWorktreePath) : null
      // Checked above; a worktree that stopped resolving since then is refused rather than swapped for the project folder.
      if (!sideFolder && !linked && tab.launchWorktreePath) {
        const problem: SessionFolderMissing = { kind: 'worktree', path: tab.launchWorktreePath, reason: 'unusable', sessions: 1 }
        setFolderMissing(tabId, problem)
        throw new SessionFolderMissingError(problem)
      }
      const cwd = catalogResume?.cwd ?? sideFolder?.cwd ?? linked?.root ?? savedProfile.path
      // Build the permission/model args from the tab's own saved snapshot (never the profile's current settings) and
      // check them against the resolved binary BEFORE stopping the live process, so a saved value this installation
      // cannot apply leaves the session running and names the fields the user can clear. The saved model and effort are
      // only for a new conversation: a stored one keeps what it last used, so it is checked without them.
      const savedConfig = sideCli ? otherCliModelSelection(tab.otherCliConfig) : tab.otherCliConfig
      const help = await otherCliHelp(resolution)
      const configFor = async (id: string | null, resumes: boolean): Promise<PerCliConfig | undefined> => (
        id !== null && resumes ? withoutUnusableSelection(cli, await storedOtherCliConfig(cli, savedConfig, id, process.env, sideCli ? null : resolution.version), help) : savedConfig
      )
      const isStored = async (id: string | null): Promise<boolean> => id !== null && (
        cli === 'codex'
        || (cli === 'claude' && await claudeSessionStored(id))
        || (cli === 'antigravity' && await antigravitySessionStored(id))
      )
      const runningId = managed?.session.lastSessionId ?? tab.lastSessionId ?? null
      const knownStored = catalogResume !== undefined || (sideCli === 'claude' && runningId !== null
        ? typeof await claudeSessionCwd(runningId) === 'string' : await isStored(runningId))
      let configArgs: string[]
      try {
        const config = await configFor(runningId, knownStored)
        configArgs = sideCli ? await otherCliSideChatArgs(sideCli, resolution, config, cwd) : checkedOtherCliArgs(cli, config, help)
      } catch (error) {
        if (error instanceof OtherCliSettingsError) setOtherCliBlocked(tabId, error.fields)
        throw error
      }
      setOtherCliBlocked(tabId, null)
      const meetingArgs = sideCli ? [] : await otherCliMeetingArgs(cli, meetingTabTag(tabId), resolution, cwd)
      const inlineCodex = await supportsCodexInline(resolution)
      sessionTools = await prepareSessionTools(tabId, workspaceProfileId, tab, {}, { resolution, cwd }).catch(handleToolSetupFailure)
      requireEnabledCli(cli)
      stopRequested = true
      meetingHub.closeChatsForOwner(tabId)
      cancelHeldInput(tabId)
      await projectToolService?.stopBridge(tabId)
      if (managed) await managed.session.stop()
      retireAndCleanupQuotaSpawn(tabId, true)
      noteTurn((turns) => turns.tabClosed(tabId))
      managed?.session.removeAllListeners()
      managedTabs.delete(tabId)
      if (!tab.remote && !tab.tempReviewer && !tab.reviewer) {
        cliQuotaService?.noteRegularTabExited(cli, tabId)
      }
      const sessionId = managed?.session.lastSessionId ?? tab.lastSessionId ?? null
      const failStopped = (error: unknown): never => {
        managedTabs.delete(tabId)
        setTabsState(setTabStatus(tabsState, tabId, 'crashed'))
        setTabsState(setTabProcessId(tabsState, tabId, null))
        cliQuotaService?.noteRegularTabExited(cli, tabId)
        syncTabState()
        broadcastState()
        throw error
      }
      // Codex ids are only ever read from its store. Claude Code and Antigravity store a conversation with its first prompt.
      let stored: boolean
      let forkFrom: string | undefined
      if (catalogResume) {
        try {
          if (sessionId !== catalogResume.id) throw new Error('The saved conversation changed.')
          await requireCatalogFolder(savedProfile, catalogResume.workspacePath, cwd, tab.launchWorktreePath)
          await requireCatalogConversation(cli, catalogResume.id, cwd, otherCliEnvironment(cli, resolution, false))
        } catch (error) { return failStopped(error) }
        stored = true
      } else if (sideCli === 'claude') {
        // A Claude Code side chat that was never used forks again into the same id, or starts empty under it again when it
        // was opened empty (with no source); once stored, it resumes it. Its session must have run here: forking into an id
        // that is stored elsewhere would not be a resume.
        try {
          if (!sessionId) throw new Error('This Claude Code side chat has no session id. Close it and fork a new one.')
          stored = await otherCliSessionInFolder('claude', sessionId, cwd, 'this side chat\'s session')
          const source = tab.sideForkSourceId
          if (!stored && source) {
            if (!await otherCliSessionInFolder('claude', source, cwd, 'its source session')) {
              throw new Error('This Claude Code side chat was never used and its source session is no longer stored. Close it and fork a new one.')
            }
            forkFrom = source
          }
        } catch (error) {
          return failStopped(error)
        }
      } else {
        stored = await isStored(sessionId)
      }
      // The stopped process may have stored its conversation, or a last effort, only as it ended. A Codex side chat always
      // resumes, so its flags are final already, and they must stay the ones its MCP servers were checked with.
      if (sideCli !== 'codex') {
        try {
          const config = await configFor(sessionId, stored)
          configArgs = [...checkedOtherCliArgs(cli, config, help),
            ...(sideCli ? CLAUDE_SIDE_CHAT_ARGS : [...conversationProcessArgs(cli, help), ...meetingArgs]),
            ...sessionTools?.terminalArgs ?? [],
            ...sessionTools?.settingsArgs ?? []]
        } catch (error) { return failStopped(error) }
      }
      let quotaSpawn: PreparedStatusLineSpawn | null = null
      let quotaSkipReason: StatusLineBridgeSkipReason | null = null
      if (!sideCli && (cli === 'claude' || cli === 'antigravity') && cliQuotaService) {
        if (!desktopConfig.showCliUsage) {
          quotaSkipReason = 'disabled'
        } else {
          const prep = await cliQuotaService.prepareStatusLineSpawn({
            tabId,
            cli,
            cwd,
            trustFolders: linked ? [cwd, savedProfile.path] : [cwd],
            helpText: help,
            existingArgs: configArgs,
            deferDiagnostic: true,
          }).catch(() => ({ prepared: null, skipReason: null }))
          quotaSkipReason = prep.skipReason
          if (prep.prepared) {
            quotaSpawn = prep.prepared
            configArgs = withStatusLineArgs(configArgs, quotaSpawn)
          }
        }
      }
      if (!sideCli && cli === 'antigravity') {
        configArgs = [...configArgs, ...antigravitySingleConversationArgs(help, configArgs, stored && sessionId !== null)]
      }
      // Capture the latest reported pane size right before constructing the replacement:
      // the old session was already removed from managedTabs before the session-store and
      // quota-setup awaits above, so resizes arriving during setup update terminalSizes only.
      const dimensions = terminalSizes.get(tabId) ?? managed?.session.dimensions
      let replacement: PtySession
      try {
        replacement = createOtherCliSession(cli, resolution, cwd, sessionId, stored, configArgs, {
          inlineCodex, dimensions, extraEnv: quotaSpawn?.envAdditions, toolEnv: sessionTools?.env,
          side: sideCli ? (forkFrom !== undefined ? { forkFrom } : {}) : undefined,
        })
      } catch (error) {
        if (quotaSpawn) {
          quotaSpawn.retireToken()
          void quotaSpawn.cleanupFiles().catch(() => {})
        }
        managedTabs.delete(tabId)
        setTabsState(setTabStatus(tabsState, tabId, 'crashed'))
        setTabsState(setTabProcessId(tabsState, tabId, null))
        cliQuotaService?.noteRegularTabExited(cli, tabId)
        syncTabState()
        broadcastState()
        throw error
      }
      if (quotaSpawn) {
        activeQuotaSpawns.set(tabId, quotaSpawn)
        const ownedSpawn = quotaSpawn
        replacement.once('exit', () => {
          if (activeQuotaSpawns.get(tabId) === ownedSpawn) activeQuotaSpawns.delete(tabId)
          void ownedSpawn.cleanupFiles().catch(() => {})
        })
      }
      managedTabs.set(tabId, { session: replacement })
      setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
        if (candidate.id !== tabId) return candidate
        const { folderMissing: _found, withholdAutoStart: _resumed, ...rest } = candidate
        return { ...rest, activity: null, activityDetail: null, sessionCwd: null, worktree: null }
      }) })
      sessionWorktreeGitDirs.delete(tabId)
      setTabsState(setTabStatus(tabsState, tabId, 'starting'))
      setTabsState(setTabLaunchConfig(tabsState, tabId, {
        cliVersion: resolution.version, sessionPermissionPreset: null, sessionPermissionMode: null,
        permissionWarning: sideCli ? otherCliSideChatWarning(sideCli) : null,
        canFork: sideCli ? false : otherCliCanFork(cli),
      }))
      setTabsState(setTabSessionId(tabsState, tabId, replacement.lastSessionId))
      cliQuotaService?.noteRegularTabOpened(
        cli,
        !sideCli && (cli === 'claude' || cli === 'antigravity') ? { tabId, bridged: quotaSpawn !== null, skipReason: quotaSkipReason } : undefined,
      )
      syncTabState()
      broadcastState()
      refreshMenus()
      wireSessionEvents(tabId, replacement)
      reportOtherCliFolder(tabId, replacement, cwd)
      try {
        if (sessionTools?.settingsLaunchInstance) {
          bindSettingsGrantToSession(tabId, sessionTools.settingsLaunchInstance, workspaceProfileId, cli, false, replacement.lastSessionId, replacement)
        }
        sessionTools?.bridge.activate()
        await replacement.start(async () => requireEnabledCli(cli))
      } catch (error) {
        if (sessionTools?.settingsLaunchInstance) disposeSettingsGrant(tabId, sessionTools.settingsLaunchInstance)
        replacement.removeAllListeners()
        retireAndCleanupQuotaSpawn(tabId, true)
        managedTabs.delete(tabId)
        setTabsState(setTabStatus(tabsState, tabId, error instanceof CliDisabledError ? 'dormant' : 'crashed'))
        setTabsState(setTabProcessId(tabsState, tabId, null))
        cliQuotaService?.noteRegularTabExited(cli, tabId)
        syncTabState()
        broadcastState()
        throw error
      }
      persistProfileTabs()
      return snapshot()
    }
    const sessionPermissionPreset = tab.sideChat
      ? 'read-only'
      : tab.sessionPermissionPreset ?? savedProfile.permissionPreset
    // The launch is rebuilt from the saved project, but the session keeps the worktree choice it started with.
    const profile = tab.sideChat
      ? sideChatProfile(savedProfile, copilotCapabilities)
      : { ...withSessionChoices(savedProfile, tab.launchWorktree === undefined ? {} : { worktree: tab.launchWorktree })!, permissionPreset: sessionPermissionPreset }

    const bestKnownSessionId = managed?.session.lastSessionId ?? tab.lastSessionId ?? null

    // Validate and build against the session's saved settings BEFORE
    // touching the existing process. buildSessionSpawnPlan can reject (an
    // unavailable resolution, a newly saved but unsupported launch option, a
    // credential-store failure) — that must not cost the user an otherwise
    // healthy, running session. Only the fresh/resume-dependent portion of
    // the resulting args (--model, the effort option, --worktree and which resume id to use)
    // may need refreshing once the old process has actually stopped —
    // finalizeSessionArgs() recomputes just that slice, purely and
    // synchronously, from the *final* freshSession decision below, so
    // refreshing it never reintroduces a second point where this can fail
    // after the healthy process is already gone.
    // A tab that never got a prompt has an id Copilot did not store, so it starts fresh below: check the fresh launch's
    // options (its model and effort, which a resume leaves out) now, while the running session is still there.
    const bestKnownStored = bestKnownSessionId !== null && await copilotSessionStored(bestKnownSessionId)
    const plan = await buildSessionSpawnPlan(profile, bestKnownStored ? 'auto-resume' : 'new', bestKnownStored ? bestKnownSessionId : null, [], null, tab.title)
    plan.nameSession = tab.autoTitle !== true
    // A session started in an existing worktree runs there again while it is still one of the project's worktrees.
    const existingWorktree = tab.launchWorktreePath && !tab.sideChat ? await resolveLinkedWorktree(savedProfile.path, tab.launchWorktreePath) : null
    if (existingWorktree) plan.cwd = existingWorktree.root
    // Checked above; a worktree that stopped resolving since then is refused rather than swapped for the project folder.
    if (!existingWorktree && tab.launchWorktreePath && !tab.sideChat) {
      const problem: SessionFolderMissing = { kind: 'worktree', path: tab.launchWorktreePath, reason: 'unusable', sessions: 1 }
      setFolderMissing(tabId, problem)
      throw new SessionFolderMissingError(problem)
    }
    if (catalogResume) plan.cwd = catalogResume.cwd
    // Copilot resumes in the folder it last ran the session in while that folder exists: after a repair, move it to the
    // chosen folder for good. The move stays pending until Copilot's own record shows the chosen folder, and a Copilot
    // that cannot move a session is refused while the recorded folder exists elsewhere.
    // Decided for the session id that resumes: checked here, and again below if the running CLI switched sessions meanwhile.
    const movePending = Boolean(tab.moveOnResume)
    const sessionRoot = copilotSessionRoot({ ...process.env, ...plan.env })
    const decideMove = async (sessionId: string): Promise<'done' | 'move' | 'falls-back'> => {
      const recorded = await storedSessionCwd(sessionRoot, sessionId).catch(() => null)
      if (recorded && (samePath(recorded, plan.cwd) || await sameFolderOnDisk(recorded, plan.cwd))) return 'done'
      // A conversation Copilot runs in a surviving linked worktree of the project stays there, as it would without a repair:
      // only the workspace folder itself moved.
      if (recorded) {
        // Every worktree, not the picker's first few, and the folder as it is on disk (a junction or link to a worktree).
        const canonical = await realPathNative(recorded).catch(() => recorded)
        const worktrees = await listLinkedWorktrees(savedProfile.path, { max: Number.POSITIVE_INFINITY }).catch(() => [])
        if (worktrees.some((worktree) => isSameOrInside(recorded, worktree.root) || isSameOrInside(canonical, worktree.root))) return 'done'
      }
      if (copilotCapabilities.changeDirectory) return 'move'
      if (recorded && await sessionFolderChecks.isDirectory(recorded)) {
        throw new Error(`This Copilot version resumes the conversation in its recorded folder ${recorded} while that folder exists. Update Copilot, or remove or rename that folder, then restart the session.`)
      }
      return 'falls-back'
    }
    const decidedFor = movePending && bestKnownStored ? bestKnownSessionId : null
    let moveDecision = decidedFor ? await decideMove(decidedFor) : null
    if (moveDecision === 'move') plan.changeDirectory = plan.cwd
    let desktopEnvironment: NodeJS.ProcessEnv | null = null
    if (await protectBrowserSessionsRoot(browserSessionRoot()).then(() => true, handleToolSetupFailure)) {
      sessionTools = await prepareSessionTools(
        tabId,
        workspaceProfileId,
        { ...tab, sessionPermissionPreset, launchMode: plan.launch.mode },
        plan.env,
      ).catch(handleToolSetupFailure)
      if (sessionTools) plan.env = sessionTools.env
      plan.env = await prepareMeetingSessionEnvironment(browserSessionPaths(browserSessionRoot(), tabId).directory, await meetingControl.register(tabId), plan.env, { version: plan.cliVersion, sideChat: Boolean(tab.sideChat), remote: tab.remote, preset: sessionPermissionPreset, tempReviewer: Boolean(tab.tempReviewer) }, bundledPrWorkflows())
      if (sessionTools) desktopEnvironment = await prepareDesktopControlEnvironment(tabId, { ...tab, sessionPermissionPreset }, plan.env)
    }
    if (desktopEnvironment) plan.env = desktopEnvironment
    requireEnabledCli()
    await desktopControl?.unregister(tabId, 'Turned off: the session restarted.')

    stopRequested=true
    meetingHub.closeChatsForOwner(tabId)
    cancelHeldInput(tabId)
    await projectToolService?.stopBridge(tabId)
    if (managed) await managed.session.stop()
    // Read the freshest known session id directly off the old session
    // object, before removing its listeners: PtySession.stop() can return as
    // soon as a force-kill timeout fires, ahead of the later 'exit' event
    // that would otherwise copy this into tabsState — relying on tabsState
    // alone here could still be reflecting an earlier cycle's id.
    let resumeSessionId = managed?.session.lastSessionId ?? bestKnownSessionId
    if (resumeSessionId && !await copilotSessionStored(resumeSessionId)) {
      plan.sessionId = resumeSessionId
      resumeSessionId = null
    }
    tab = tabsState.tabs.find((candidate) => candidate.id === tabId) ?? tab
    noteTurn((turns) => turns.tabClosed(tabId))
    managed?.session.removeAllListeners()
    // Checked again on the final record and folders: the session id, its record or its folders may have changed while the
    // old process stopped. The checks before the stop only keep a running session from being stopped for nothing.
    try {
      const finalProblem = await tabFolderProblem(tab, savedProfile)
      if (finalProblem) {
        setFolderMissing(tabId, finalProblem)
        throw new SessionFolderMissingError(finalProblem)
      }
      if (catalogResume) {
        if (resumeSessionId !== catalogResume.id) throw new Error('The saved conversation is no longer available.')
        await requireCatalogFolder(savedProfile, catalogResume.workspacePath, catalogResume.cwd, tab.launchWorktreePath)
        await requireCatalogConversation('copilot', catalogResume.id, catalogResume.cwd, { ...process.env, ...plan.env })
      }
      if (movePending && resumeSessionId) moveDecision = await decideMove(resumeSessionId)
    } catch (error) {
      // The old process is already gone: the tab must not look alive.
      managedTabs.delete(tabId)
      setTabsState(setTabStatus(tabsState, tabId, 'crashed'))
      setTabsState(setTabProcessId(tabsState, tabId, null))
      syncTabState()
      broadcastState()
      throw error
    }
    if (movePending && resumeSessionId) {
      if (moveDecision === 'move') plan.changeDirectory = plan.cwd
      else delete plan.changeDirectory
    }
    // Copilot already records the chosen folder for the session that resumes: the move is done.
    if (resumeSessionId && moveDecision === 'done') {
      setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
        if (candidate.id !== tabId || !candidate.moveOnResume) return candidate
        const { moveOnResume: _moved, ...rest } = candidate
        return rest
      }) })
      tab = tabsState.tabs.find((candidate) => candidate.id === tabId) ?? tab
      syncTabState()
    }
    // Capture the terminal size as the very last step before constructing
    // the replacement — no further awaits happen between this line and
    // `new PtySession(...)` below, so whatever size is current at this exact
    // point (including a resize that landed anywhere up to now, via
    // desktop:resize-tab on this same old, still-referenced session) is what
    // the replacement actually gets. Without any managed session (a dormant
    // or unloaded tab, or a previously failed restart), use the size its
    // pane last reported; only a tab never shown falls back to PtySession's
    // 80x24 default, and its pane's first measurement resizes it.
    const dimensions = managed?.session.dimensions ?? terminalSizes.get(tabId)

    const resumeMode: ResumeMode = resumeSessionId ? 'auto-resume' : 'new'
    let session: PtySession
    let deterministicSessionId: string | null
    try {
      const finalized = finalizeSessionArgs(plan, resumeMode, resumeSessionId)
      deterministicSessionId = finalized.deterministicSessionId
      if (tab.sideChat) finalized.args.push('--mode=interactive')
      if (sessionTools?.settingsArgs.length) finalized.args.push(...sessionTools.settingsArgs)
      session = new PtySession({
        file: plan.file,
        args: finalized.args,
        cwd: plan.cwd,
        env: plan.env,
        closeSummaryLaunch: { command: plan.file, prefixArgs: plan.prefixArgs, version: plan.cliVersion, cwd: plan.cwd, env: plan.env },
        toolEnv: sessionToolEnv(sessionTools, desktopEnvironment),
        spawnPty: spawnNodePty,
        worktreeTimeoutMinutes: desktopConfig.worktreeTimeoutMinutes,
        sessionId: deterministicSessionId,
        discoverSessionIdFromOutput: deterministicSessionId === null,
        ...(finalized.worktreeName ? { discoverSessionIdFromStore: { root: copilotSessionRoot({ ...process.env, ...plan.env }), since: Date.now(), launchCwd: plan.cwd, worktreeName: finalized.worktreeName,
          ...(plan.nameSession === false ? { timeoutMs: Number.POSITIVE_INFINITY } : {}) } } : {}),
        monitorSessionPermissions: true,
        ...(dimensions ? { cols: dimensions.cols, rows: dimensions.rows } : {}),
      })
    } catch (error) {
      // The old process is already gone; a validation failure here (for
      // example capabilities changing during the awaits above) must not leave
      // the tab looking alive with no process behind it.
      managedTabs.delete(tabId)
      setTabsState(setTabStatus(tabsState, tabId, 'crashed'))
      setTabsState(setTabProcessId(tabsState, tabId, null))
      syncTabState()
      broadcastState()
      throw error
    }
    managedTabs.set(tabId, { session })
    trackSessionName(tabId, { ...process.env, ...plan.env }, false)
    setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
      if (candidate.id !== tabId) return candidate
      const { folderMissing: _found, ...rest } = candidate
      return { ...rest, activity: null, activityDetail: null, sessionCwd: null, worktree: null }
    }) })
    sessionCwdGenerations.set(tabId, (sessionCwdGenerations.get(tabId) ?? 0) + 1)
    sessionWorktreeGitDirs.delete(tabId)
    setTabsState(setTabStatus(tabsState, tabId, 'starting'))
    setTabsState(setTabLaunchConfig(tabsState, tabId, {
      cliVersion: plan.cliVersion,
      sessionPermissionPreset,
      sessionPermissionMode: tab.sessionPermissionMode,
      permissionWarning: tab.sideChat ? SIDE_CHAT_PERMISSION_WARNING : permissionCompatibilityWarning(sessionPermissionPreset, copilotCapabilities),
      canFork: !tab.sideChat && supportsSessionFork(state.resolution?.version ?? null),
    }))
    // deterministicSessionId is already correct by construction: it's the
    // id finalizeSessionArgs actually baked into args above, computed from
    // the final (post-stop) freshSession decision rather than a frozen
    // pre-stop guess.
    setTabsState(setTabSessionId(tabsState, tabId, deterministicSessionId))
    syncTabState()
    broadcastState()
    refreshMenus()
    wireSessionEvents(tabId, session)

    try {
      if (sessionTools?.settingsLaunchInstance) {
        bindSettingsGrantToSession(tabId, sessionTools.settingsLaunchInstance, workspaceProfileId, 'copilot', false, session.lastSessionId, session)
      }
      sessionTools?.bridge.activate()
      if (desktopEnvironment) await desktopControl!.register(tabId, dirname(desktopEnvironment.COPILOT_DESKTOP_CONTROL_STATE!))
      if (session.preparingWorktree) {
        if (shuttingDown()) session.cancelWorktreeStart()
        else worktreeCloses.get(tabId)?.prepare(session)
      }
      await session.start(async () => requireEnabledCli())
      // A fresh session starts in the chosen folder; a moved one stays pending until Copilot records that folder.
      if (!resumeSessionId) {
        setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
          if (candidate.id !== tabId || !candidate.moveOnResume) return candidate
          const { moveOnResume: _moved, ...rest } = candidate
          return rest
        }) })
        syncTabState()
      }
      scheduleCopilotResolutionRefresh()
    } catch (error) {
      await desktopControl?.unregister(tabId, 'Turned off: the session failed to start.')
      managedTabs.delete(tabId)
      setTabsState(setTabStatus(tabsState, tabId, error instanceof CliDisabledError ? 'dormant' : 'crashed'))
      // The old process's PID is still sitting in tabsState from its own
      // last 'status' event ('stopping', emitted with the still-live PID
      // just before the kill) — its own exit is 'expected' and emits no
      // further status update to clear it, and the replacement above never
      // reached 'running' to overwrite it. Without this, diagnostics and
      // the tab UI would keep pointing at a PID that no longer exists.
      setTabsState(setTabProcessId(tabsState, tabId, null))
      syncTabState()
      broadcastState()
      const tools = sessionTools
      sessionTools = null
      if (tools?.settingsLaunchInstance) disposeSettingsGrant(tabId, tools.settingsLaunchInstance)
      await tools?.bridge.dispose()
      throw error
    }
    if (tabsState.tabs.some((candidate) => candidate.id === tabId && candidate.withholdAutoStart)) {
      setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
        if (candidate.id !== tabId || !candidate.withholdAutoStart) return candidate
        const { withholdAutoStart: _cleared, ...rest } = candidate
        return rest
      }) })
      syncTabState()
      broadcastState()
    }
    persistProfileTabs()
    return snapshot()
  }).catch(async error => {
    if (sessionTools?.settingsLaunchInstance) disposeSettingsGrant(tabId, sessionTools.settingsLaunchInstance)
    await sessionTools?.bridge.dispose()
    if (!stopRequested) restoreInput?.()
    throw error
  })
  pendingRestarts.set(tabId, restartPromise)
  void restartPromise.catch(() => {}).finally(() => {
    if (pendingRestarts.get(tabId) === restartPromise) pendingRestarts.delete(tabId)
  })
  return restartPromise
}
