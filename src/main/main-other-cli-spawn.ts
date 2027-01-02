/**
 * Starting a tab for another CLI, and marking a tab blocked or its folder missing.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { requireEnabledCli } from './main-cli-policy.js'
import { randomUUID } from 'node:crypto'
import { LaunchBlocked } from './project-schedules.js'
import type { spawnNodePty } from './node-pty-backend.js'
import type { PtySession } from './pty-session.js'
import type { AgentCliResolution } from './agent-cli.js'
import { configureAntigravityMeetingMcp } from './antigravity-mcp.js'
import {
  type OtherCli,
  sessionCliLabel,
} from './session-cli.js'
import {
  antigravitySingleConversationArgs,
  conversationProcessArgs,
  helpListsFlag,
  type IncompatibleField,
} from './agent-cli-settings.js'
import { assertAntigravityForkVersion } from './antigravity-fork.js'
import { codexWithoutMcp } from './codex-side-chat.js'
import { worktreeNameFor } from './session-store-discovery.js'
import { createOtherCliWorktree } from './session-worktree-launch.js'
import { resolveLinkedWorktree } from './git-discovery.js'
import type { SessionFolderMissing } from './types.js'
import {
  assertSideChatFlags,
  CLAUDE_SIDE_CHAT_ARGS,
  CODEX_EXTENSIONS_OFF,
  isSideChatOtherCli,
  otherCliSideChatWarning,
} from './side-chat.js'
import {
  createTab,
  regularTabCount,
} from './session-tab-machine.js'
import type {
  DesktopState,
  WorkspaceProfile,
} from './types.js'
import { selectBrowserProfileId } from './browser-profile.js'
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
  assertSideChatParent,
  createOtherCliSession,
  meetingTabTags,
  newMeetingTabTag,
  otherCliEnvironment,
  otherCliCanFork,
  otherCliLaunchArgs,
  OtherCliSettingsError,
  type OtherCliSideChatStart,
  requireWorkspaceFolder,
  supportsCodexInline,
} from './main-other-cli.js'
import {
  activeQuotaSpawns,
  retireAndCleanupQuotaSpawn,
} from './main-usage-update.js'
import {
  managedTabs,
  queueTabTransition,
  shuttingDown,
} from './main-state.js'
import { gitTrustStore } from './main-git-runtime.js'
import {
  openDocument,
  selectionBeforeLaunch,
  snapshot,
  syncTabState,
  syncWorkspaceState,
} from './main-session-windows.js'
import {
  prepareSessionTools,
  type SessionToolLaunch,
  sessionToolSetupFailed,
} from './main-session-launch.js'
import {
  bindSettingsGrantToSession,
  disposeSettingsGrant,
} from './main-settings-tools.js'
import {
  assertSavedTabCapacity,
  assertWorkspaceListed,
  registerNewProfileTab,
  reportOtherCliFolder,
} from './main-session-start.js'
import { skillProvisioningFailed } from './main-session-names.js'
import {
  broadcastState,
  guestMcp,
  otherCliHelp,
  otherCliLaunchResolution,
  otherCliMeetingArgs,
  takeNextTabSequence,
} from './main.js'
import {
  cliQuotaService,
  desktopConfig,
  setTabsState,
  tabsState,
} from './main-variables.js'
import { discardFailedSessionTab } from './main-document-mode.js'
import { wireSessionEvents } from './main-session-events.js'
import {
  pendingSessionCreations,
  setPendingSessionCreations,
} from './main-session-spawn.js'

/** Record (or clear) which saved settings stopped a tab from launching, for its recovery notice. */
export function setOtherCliBlocked(tabId: string, fields: IncompatibleField[] | null): void {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  if (!tab || (!fields && !tab.otherCliBlocked)) return
  setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
    if (candidate.id !== tabId) return candidate
    const { otherCliBlocked: _previous, ...rest } = candidate
    return fields && fields.length > 0 ? { ...rest, otherCliBlocked: fields } : rest
  }) })
  syncTabState()
  broadcastState()
}

export function setFolderMissing(tabId: string, problem: SessionFolderMissing | null): void {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  if (!tab || (!problem && !tab.folderMissing)) return
  setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
    if (candidate.id !== tabId) return candidate
    const { folderMissing: _previous, ...rest } = candidate
    return problem ? { ...rest, folderMissing: problem } : rest
  }) })
  syncTabState()
  broadcastState()
}

/** A new tab that runs another CLI in the project folder or a new or existing linked worktree. */
export async function startOtherCliTab(
  profile: WorkspaceProfile,
  cli: OtherCli,
  titleOverride: string | null,
  worktreeRoot: string | null,
  options: { nameFromHistory?: boolean; scheduledSpawn?: typeof spawnNodePty; mcpTask?: true; issueDelivery?: true; privateOverrides?: boolean; authorizeAutomatic?: () => boolean; side?: OtherCliSideChatStart; antigravityFork?: true; newWorktree?: true; checkSwitch?: (cwd: string) => Promise<void>; userInteractive?: true },
  onCreated: ((tabId: string, session: PtySession) => void) | null,
  continuation: string | null = null,
): Promise<DesktopState> {
  requireEnabledCli(cli)
  const label = sessionCliLabel(cli)
  const side = options.side
  // Snapshot the workspace's settings for this CLI now, so a later profile edit never changes how this tab relaunches.
  // A side chat keeps only its parent's model and effort.
  const otherCliConfig = side ? side.config : profile.otherCli?.[cli]
  if (profile.wsl) throw new Error('Use a Linux CLI in a WSL workspace.')
  let cwd = worktreeRoot ?? profile.path
  let createdName: string | undefined
  const launchFailure = (error: unknown): unknown => createdName
    ? new Error(`Created worktree and branch ${createdName} at ${cwd}, but could not start ${label}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    : error
  const checkLaunch = (): void => {
    if (shuttingDown()) throw new Error('The app is shutting down or updating')
    if (options.authorizeAutomatic && !options.authorizeAutomatic()) throw new Error('Automatic work was paused')
    if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new Error(`No more than ${desktopConfig.maxSessionTabs} session tabs can be open`)
    assertWorkspaceListed(profile)
    assertSavedTabCapacity(profile.id)
    if (side) assertSideChatParent(side.parentTabId)
  }
  const id = `tab-${takeNextTabSequence()}`
  setPendingSessionCreations(pendingSessionCreations + 1)
  let resolution: AgentCliResolution
  let configArgs: string[]
  let inlineCodex: boolean
  let quotaSpawn: PreparedStatusLineSpawn | null = null
  let quotaSkipReason: StatusLineBridgeSkipReason | null = null
  let sessionTools: SessionToolLaunch | null = null
  const meetingTag = newMeetingTabTag()
  try {
    await requireWorkspaceFolder(profile)
    if (side) {
      // Prepared by the fork: the restricted flags, checked against this resolution. No meeting tools or status line.
      resolution = side.resolution
      configArgs = side.launchArgs
    } else {
      resolution = await otherCliLaunchResolution(cli)
      if (resolution.version === null) throw new Error(resolution.error ?? `${label} is not available`)
      if (options.scheduledSpawn && cli === 'antigravity' && !helpListsFlag(await otherCliHelp(resolution) ?? '', '--prompt-interactive'))
        throw new LaunchBlocked('Antigravity needs --prompt-interactive support.')
      configArgs = await otherCliLaunchArgs(cli, resolution, otherCliConfig)
      if (options.newWorktree) {
        requireEnabledCli(cli)
        checkLaunch()
        const name = worktreeNameFor(titleOverride || label)
        cwd = await createOtherCliWorktree(name, {
          cwd: profile.path, env: process.env, worktreeTimeoutMinutes: desktopConfig.worktreeTimeoutMinutes,
        }, gitTrustStore())
        createdName = name
        checkLaunch()
        const linked = await resolveLinkedWorktree(profile.path, cwd)
        if (!linked || linked.branch !== name) throw new Error('Could not verify the new worktree in this project')
        cwd = linked.root
        worktreeRoot = cwd
      }
      const meetingArgs = options.mcpTask ? [] : await otherCliMeetingArgs(cli, meetingTag, resolution, cwd, options.issueDelivery)
      if (options.issueDelivery) {
        const url = guestMcp.url()
        if (!url || skillProvisioningFailed.has(cli) ||
          !(cli === 'antigravity' ? await configureAntigravityMeetingMcp(url) : meetingArgs.length))
          throw new Error('Desktop meeting tools or delivery skills unavailable')
      }
      const processArgs = conversationProcessArgs(cli, cli === 'claude' ? null : await otherCliHelp(resolution))
      if (options.antigravityFork) {
        assertAntigravityForkVersion(resolution.version)
        if (cli !== 'antigravity' || !continuation || !processArgs.includes('--no-server')) throw new Error('Cannot resume this Antigravity fork.')
      }
      configArgs = [...configArgs, ...processArgs, ...meetingArgs]
      if (options.mcpTask && isSideChatOtherCli(cli)) {
        assertSideChatFlags(cli, await otherCliHelp(resolution))
        configArgs = cli === 'claude' ? [...configArgs, ...CLAUDE_SIDE_CHAT_ARGS]
          : await codexWithoutMcp(resolution, [...configArgs, ...CODEX_EXTENSIONS_OFF], cwd, otherCliEnvironment(cli, resolution, true))
      }
    }
    inlineCodex = await supportsCodexInline(resolution)
    if (!side && !options.mcpTask && (cli === 'claude' || cli === 'antigravity') && cliQuotaService) {
      if (!desktopConfig.showCliUsage) {
        quotaSkipReason = 'disabled'
      } else {
        const prep = await cliQuotaService.prepareStatusLineSpawn({
          tabId: id,
          cli,
          cwd,
          trustFolders: worktreeRoot ? [cwd, profile.path] : [cwd],
          helpText: await otherCliHelp(resolution),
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
    if (!side && cli === 'antigravity') {
      configArgs = [...configArgs, ...antigravitySingleConversationArgs(
        await otherCliHelp(resolution),
        configArgs,
        !!continuation || !!options.scheduledSpawn,
      )]
    }
    const interactiveLaunch = options.userInteractive === true && !side && !options.mcpTask && !options.scheduledSpawn && !options.authorizeAutomatic && !options.issueDelivery
    if (!side && !options.mcpTask) sessionTools = await prepareSessionTools(id, profile.id, {
      cli, ...(otherCliConfig ? { otherCliConfig } : {}),
      ...(options.issueDelivery ? { issueDelivery: true } : {}),
      ...(interactiveLaunch ? { userInteractive: true } : {}),
    }, {}, { resolution, cwd }).catch(sessionToolSetupFailed)
    if (sessionTools) configArgs.push(...sessionTools.terminalArgs, ...sessionTools.settingsArgs)
    if (options.checkSwitch) await options.checkSwitch(cwd)
  } catch (error) {
    if (sessionTools?.settingsLaunchInstance) disposeSettingsGrant(id, sessionTools.settingsLaunchInstance)
    await sessionTools?.bridge.dispose()
    if (quotaSpawn) {
      quotaSpawn.retireToken()
      void quotaSpawn.cleanupFiles().catch(() => {})
    }
    if (error instanceof OtherCliSettingsError) throw new Error(`${error.message} Change this workspace's ${label} settings in Settings, then try again.`)
    throw launchFailure(error)
  } finally { setPendingSessionCreations(pendingSessionCreations - 1) }
  // Recheck synchronously after ALL awaits: another creation or a shutdown may have completed during setup.
  try {
    checkLaunch()
  } catch (error) {
    if (sessionTools?.settingsLaunchInstance) disposeSettingsGrant(id, sessionTools.settingsLaunchInstance)
    await sessionTools?.bridge.dispose()
    if (quotaSpawn) {
      quotaSpawn.retireToken()
      void quotaSpawn.cleanupFiles().catch(() => {})
    }
    throw launchFailure(error)
  }

  // Claude Code takes the id of a new session. The other CLIs pick their own ids. A Codex side chat resumes the fork it
  // was given; a Claude Code one forks at launch into its own new id, or starts empty under it when it has no source.
  const before = selectionBeforeLaunch(profile.id)
  let session: PtySession
  try {
    session = side
      ? createOtherCliSession(cli, resolution, cwd, side.sessionId, cli === 'codex', configArgs, {
        inlineCodex, side: side.forkFrom !== undefined ? { forkFrom: side.forkFrom } : {},
      })
      : createOtherCliSession(cli, resolution, cwd, continuation ?? (cli === 'claude' ? randomUUID() : null), !!continuation, configArgs, {
        inlineCodex, scheduledSpawn: options.scheduledSpawn, extraEnv: quotaSpawn?.envAdditions, toolEnv: sessionTools?.env, mcpTask: options.mcpTask,
      })
    setTabsState(createTab(tabsState, {
      id,
      title: titleOverride?.trim().slice(0, 120) || label,
      cli,
      ...(otherCliConfig && Object.keys(otherCliConfig).length > 0 ? { otherCliConfig } : {}),
      browserProfileId: selectBrowserProfileId(undefined, tabsState.tabs.map(tab => tab.browserProfileId)),
      workspaceProfileId: profile.id,
      sessionPermissionPreset: null,
      sessionPermissionMode: null,
      permissionWarning: side && isSideChatOtherCli(cli) ? otherCliSideChatWarning(cli) : null,
      remote: false,
      cliVersion: resolution.version,
      lastSessionId: session.lastSessionId,
      privateOverrides: options.privateOverrides ?? desktopConfig.browserOverrides === 'private',
      canFork: side ? false : otherCliCanFork(cli),
      launchWorktree: false,
      ...(createdName || options.issueDelivery || (options.mcpTask && worktreeRoot) ? { ownsLaunchWorktree: true as const, issueDelivery: options.issueDelivery===true } : {}),
      ...(options.userInteractive === true && !side && !options.mcpTask && !options.scheduledSpawn && !options.authorizeAutomatic && !options.issueDelivery ? { userInteractive: true as const } : {}),
      ...(worktreeRoot ? { launchWorktreePath: worktreeRoot } : {}),
      autoTitle: false,
      ...(side ? {
        sideChat: true as const,
        sideParentTabId: side.parentTabId,
        ...(side.forkFrom !== undefined ? { sideForkSourceId: side.forkFrom } : {}),
      } : {}),
    }, desktopConfig.maxSessionTabs))
    if (options.scheduledSpawn) tabsState.activeTabId = before.activeTabId
  } catch (error) {
    if (sessionTools?.settingsLaunchInstance) disposeSettingsGrant(id, sessionTools.settingsLaunchInstance)
    await sessionTools?.bridge.dispose()
    if (quotaSpawn) {
      quotaSpawn.retireToken()
      void quotaSpawn.cleanupFiles().catch(() => {})
    }
    throw launchFailure(error)
  }
  if (!side) meetingTabTags.set(meetingTag, id)
  if (quotaSpawn) {
    activeQuotaSpawns.set(id, quotaSpawn)
    const ownedSpawn = quotaSpawn
    session.once('exit', () => {
      if (activeQuotaSpawns.get(id) === ownedSpawn) activeQuotaSpawns.delete(id)
      void ownedSpawn.cleanupFiles().catch(() => {})
    })
  }
  managedTabs.set(id, { session })
  cliQuotaService?.noteRegularTabOpened(
    cli,
    !side && (cli === 'claude' || cli === 'antigravity') ? { tabId: id, bridged: quotaSpawn !== null, skipReason: quotaSkipReason } : undefined,
  )
  registerNewProfileTab(profile.id)
  const previousProfileId = desktopConfig.activeProfileId
  onCreated?.(id, session)
  if (!options.scheduledSpawn) desktopConfig.activeProfileId = profile.id
  syncWorkspaceState()
  syncTabState()
  broadcastState()
  refreshMenus()
  wireSessionEvents(id, session, {
    nameFromHistory: !!options.nameFromHistory && !titleOverride && !continuation && !side
      && !options.scheduledSpawn && !options.authorizeAutomatic && !options.issueDelivery && !options.checkSwitch,
  })
  openDocument(id, !options.scheduledSpawn)
  reportOtherCliFolder(id, session, cwd)

  try {
    await queueTabTransition(id, async () => {
      if (shuttingDown()) throw new Error('The app is shutting down or updating')
      if (options.authorizeAutomatic && !options.authorizeAutomatic()) throw new Error('Automatic work was paused')
      if (sessionTools?.settingsLaunchInstance) {
        bindSettingsGrantToSession(id, sessionTools.settingsLaunchInstance, profile.id, cli, false, session.lastSessionId, session)
      }
      sessionTools?.bridge.activate()
      await session.start(async cwd => { await options.checkSwitch?.(cwd); requireEnabledCli(cli) })
      if (shuttingDown()) {
        await session.stop()
        throw new Error('The app is shutting down or updating')
      }
    })
  } catch (error) {
    if (sessionTools?.settingsLaunchInstance) disposeSettingsGrant(id, sessionTools.settingsLaunchInstance)
    await sessionTools?.bridge.dispose()
    if (managedTabs.get(id)?.session === session) {
      session.removeAllListeners()
      retireAndCleanupQuotaSpawn(id, true)
      const wasActive = tabsState.activeTabId === id
      discardFailedSessionTab(id, before)
      cliQuotaService?.noteRegularTabExited(cli, id)
      if (wasActive) {
        desktopConfig.activeProfileId = tabsState.tabs.find((tab) => tab.id === tabsState.activeTabId)?.workspaceProfileId
          ?? (desktopConfig.activeProfileId === profile.id ? previousProfileId : desktopConfig.activeProfileId)
        syncWorkspaceState()
      }
    }
    syncTabState()
    broadcastState()
    refreshMenus()
    persistProfileTabs()
    throw launchFailure(error)
  }
  persistProfileTabs()
  return snapshot()
}
