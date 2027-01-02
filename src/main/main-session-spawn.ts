/**
 * Starting a Copilot session tab on Windows and in WSL, and WSL worktree sessions.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { requireEnabledCli } from './main-cli-policy.js'
import {
  type ReviewerArea,
  type ReviewerPolicy,
  verifyReviewerPolicy,
} from './pr-review-launch.js'
import {
  reviewerEnvironment,
  reviewerLaunchArguments,
} from './pr-reviewer-sandbox.js'
import {
  prepareWslRemote,
  prepareWslSession,
} from './wsl-session.js'
import type { WslSession } from './wsl-protocol.js'
import type { WorktreePurpose } from './wsl-worktree-store.js'
import { sessionAttachments } from './wsl-attachments.js'
import {
  localFolder,
  workspaceIdentity,
  wslKey,
} from './wsl-location.js'
import { LaunchBlocked } from './project-schedules.js'
import { dirname } from 'node:path'
import { app } from 'electron'
import { activeWorkspaceProfile } from './desktop-config.js'
import { spawnNodePty } from './node-pty-backend.js'
import {
  permissionCompatibilityWarning,
  type PermissionPreset,
} from './permission-presets.js'
import type { SessionPermissionMode } from './permission-modes.js'
import { PtySession } from './pty-session.js'
import {
  type OtherCli,
  sessionCliLabel,
} from './session-cli.js'
import { supportsSessionFork } from './copilot-rpc.js'
import { copilotSessionRoot } from './session-fork.js'
import { worktreeNameFor } from './session-store-discovery.js'
import { wslWorktreeChoice } from './wsl-worktree-workspace.js'
import { prepareMeetingSessionEnvironment } from './meeting-session.js'
import { resolveLinkedWorktree } from './git-discovery.js'
import type { SessionWorktreeInfo } from './types.js'
import {
  SIDE_CHAT_PERMISSION_WARNING,
  sideChatProfile,
} from './side-chat.js'
import type { ResumeMode } from './resume-args.js'
import {
  createTab,
  regularTabCount,
} from './session-tab-machine.js'
import type {
  DesktopState,
  WorkspaceProfile,
} from './types.js'
import { browserSessionPaths } from './browser-session.js'
import { protectBrowserSessionsRoot } from './browser-session-root.js'
import { selectBrowserProfileId } from './browser-profile.js'
import { removeBrowserLaunch } from './browser-cleanup.js'
import {
  wslMeetingFor,
  wslToolsFor,
} from './main-wsl-meetings.js'
import { carryStandalonePeekToHost } from './main-tool-windows.js'
import {
  persistProfileTabs,
  refreshMenus,
} from './main-window-tray.js'
import { requireWorkspaceFolder } from './main-other-cli.js'
import { observeWslSession } from './main-usage-update.js'
import {
  managedTabs,
  queueTabTransition,
  shuttingDown,
} from './main-state.js'
import { browserSessionRoot } from './main-paths.js'
import {
  openDocument,
  selectionBeforeLaunch,
  snapshot,
  syncTabState,
  syncWorkspaceState,
} from './main-session-windows.js'
import {
  anyCopilotSessionStored,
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
  assertSavedTabCapacity,
  assertWorkspaceListed,
  confirmWslWorktree,
  createSessionTab,
  holdStartingWorkspace,
  NOT_A_PROJECT_WORKTREE,
  registerNewProfileTab,
  type RuleLaunch,
  type SessionTabOptions,
  wslDiscovery,
  type WslSideStart,
  wslTabWorktrees,
} from './main-session-start.js'
import {
  withSessionChoices,
  type WslLaunchFiles,
} from './main-attachments.js'
import { skillProvisioningFailed } from './main-session-names.js'
import { worktreeCloses } from './main-session-close.js'
import {
  broadcastState,
  buildSessionSpawnPlan,
  bundledPrWorkflows,
  copilotSessionStored,
  launchId,
  linuxWorktrees,
  meetingControl,
  state,
  takeNextTabSequence,
  writeAppLog,
  wsl,
  wslWorkflows,
} from './main.js'
import {
  copilotCapabilities,
  desktopConfig,
  setTabsState,
  tabsState,
  usageService,
} from './main-variables.js'
import { discardFailedSessionTab } from './main-document-mode.js'
import { wireSessionEvents } from './main-session-events.js'
import { startOtherCliTab } from './main-other-cli-spawn.js'
import { trackSessionName } from './main-tab-selection.js'
import { scheduleCopilotResolutionRefresh } from './main-copilot-cli.js'
import { desktopControl } from './main-desktop-control-start.js'

export let pendingSessionCreations = 0
export function setPendingSessionCreations(value: typeof pendingSessionCreations): typeof pendingSessionCreations { return pendingSessionCreations = value }

/** `where`: an existing worktree's `path`, or the `name` and `start` commit of a new one. */
export async function wslWorktreeSession(source: WorkspaceProfile, title: string | null,
  where: { path: string } | { purpose: WorktreePurpose; name?: string; start?: string }, starter: {
  ruleCheckout?: import('./checkout-git.js').CheckoutContext
  made?(path: string): void
  /** Throws when whoever asked may not start this any more. */
  check(): void
  /** The settings this session uses, made again from the project's settings each time those are read. */
  derive(profile: WorkspaceProfile): WorkspaceProfile
  options(worktree: SessionWorktreeInfo): SessionTabOptions
  onCreated?(tabId: string, session: PtySession): void
}): Promise<DesktopState> {
  const target = source.wsl
  if (!target) throw new Error('Choose a WSL workspace.')
  /** The project as it is now: its settings may be edited while Linux works. */
  const ready = (): WorkspaceProfile => {
    starter.check()
    if (shuttingDown()) throw new Error('The app is shutting down or updating.')
    if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new Error(`No more than ${desktopConfig.maxSessionTabs} session tabs can be open`)
    const current = desktopConfig.profiles.find((profile) => profile.id === source.id)
    if (!current?.wsl || current.wsl.name !== target.name || wslKey(current.wsl) !== wslKey(target)) throw new Error('This WSL workspace changed. Try again.')
    assertSavedTabCapacity(current.id)
    return starter.derive(current)
  }
  ready()
  const chosen = 'path' in where ? where.path : undefined
  if (chosen !== undefined && !wslWorktreeChoice(chosen, target.root)) throw new Error(NOT_A_PROJECT_WORKTREE)
  // Held for the whole flow, like a session that is starting: the workspace cannot be removed, and an update waits.
  const release = holdStartingWorkspace(source.id)
  pendingSessionCreations++
  try {
    const launch = async (path: string, owner?: string): Promise<DesktopState> => {
      const worktree = await confirmWslWorktree(ready(), path)
      const project = ready()
      if (!worktree) throw new Error(NOT_A_PROJECT_WORKTREE)
      return createSessionTab(project, 'new', null, [], null, title, {
        ...starter.options(worktree), wslWorktree: worktree, ...(owner ? { wslWorktreeOwner: owner } : {}),
      }, null, null, starter.onCreated ?? null)
    }
    if ('path' in where) {
      const releasePath = wsl.reservations.reserve(target.guid, where.path)
      try { return await launch(where.path) } finally { releasePath() }
    }
    const name = where.name ?? worktreeNameFor(title ?? source.name)
    return await linuxWorktrees.create(source.id, target, name, where.start, desktopConfig.worktreeTimeoutMinutes,
      where.purpose, () => { ready() }, launch, starter.made, starter.ruleCheckout)
  } finally {
    pendingSessionCreations--
    release()
  }
}

/** `worktree`: the linked worktree the session runs in instead of the workspace's folder. The caller has just had Linux confirm it. */
export async function startWslTab(profile: WorkspaceProfile, request: WslSession, privateOverrides: boolean, expectedActiveProfileId?: string | null,
  worktree?: SessionWorktreeInfo, checkSwitch?: (cwd: string) => Promise<void>,
  onCreated?: ((tabId: string, session: PtySession) => void) | null, files?: WslLaunchFiles, rule?: RuleLaunch,
  side?: WslSideStart, owner?: string, checkTransfer?: (cwd: string) => Promise<void>, remoteId?: string | null,
  nameFromHistory = false, userInteractive = false): Promise<DesktopState> {
  requireEnabledCli(request.cli)
  const target = profile.wsl
  if (!target) throw new Error('Choose a WSL workspace.')
  if (!!side !== !!request.side || (side && (remoteId || checkTransfer))) throw new Error('A side chat needs its restrictions.')
  const workspace = workspaceIdentity(profile)
  const checkRemote = () => {
    const current = activeWorkspaceProfile(desktopConfig)
    if (!current || workspaceIdentity(current) !== workspace || shuttingDown()) {
      throw new Error('The selected workspace changed. Reopen Connect to remote.')
    }
  }
  pendingSessionCreations++
  let prepared: Awaited<ReturnType<typeof prepareWslSession>>
  try {
    const launchRequest = rule && (rule.action ?? 'review') === 'review' && request.cli === 'claude' && worktree
      ? { ...request, reviewRoot: target.root } : request
    const client = wsl.forSession(profile.id, worktree?.path)
    prepared = remoteId ? await prepareWslRemote(client, remoteId, checkRemote)
      : await prepareWslSession(client, launchRequest, wslDiscovery(profile.id, worktree?.path), undefined,
        side ? undefined : wslMeetingFor(profile, request.cli, worktree?.path), side ? undefined : wslWorkflows(),
        side ? undefined : wslToolsFor(profile, request.cli, worktree?.path, rule), checkSwitch, rule, observeWslSession, checkTransfer)
    if (checkSwitch) await checkSwitch(worktree?.path ?? target.root)
    if (checkTransfer) await checkTransfer(worktree?.path ?? target.root)
    await files?.check(worktree)
  } finally { pendingSessionCreations-- }
  if (shuttingDown()) throw new Error('The app is shutting down or updating.')
  if (expectedActiveProfileId !== undefined && desktopConfig.activeProfileId !== expectedActiveProfileId) return snapshot()
  assertWorkspaceListed(profile)
  if (remoteId) checkRemote()
  // Preparing took a while: the main tab may be gone, changed or already paired by now.
  side?.check()
  const { session, config } = prepared
  const id = `tab-${takeNextTabSequence()}`
  const cli = request.cli
  const previousProfileId = desktopConfig.activeProfileId
  if (!remoteId) assertSavedTabCapacity(profile.id)
  const before = selectionBeforeLaunch(profile.id)
  if (rule && !rule.authorized()) throw new Error('Automatic work was paused')
  const withTab = createTab(tabsState, {
    id, title: remoteId ? `Remote ${remoteId.slice(0, 12)}` : request.title || (cli === 'copilot' ? profile.name : sessionCliLabel(cli)),
    ...(cli !== 'copilot' ? { cli, ...(request.config ? { otherCliConfig: request.config } : {}) } : {}),
    browserProfileId: selectBrowserProfileId(undefined, tabsState.tabs.map(tab => tab.browserProfileId)),
    workspaceProfileId: profile.id, wslDistro: target.name,
    remote: !!remoteId, lastSessionId: session.lastSessionId, privateOverrides: !remoteId && privateOverrides,
    launchWorktree: false, autoTitle: !remoteId && !side && cli === 'copilot' && !request.title && !rule && !checkSwitch, ...config,
    ...(worktree ? { wslWorktree: worktree, ...(rule?.action === 'delivery' ? {issueDelivery:true} : {}) } : {}),
    ...(userInteractive && !rule && !side && !remoteId ? { userInteractive: true as const } : {}),
    ...(worktree && owner && !side ? { wslWorktreeOwner: owner } : {}),
    ...(side ? { sideChat: true as const, sideParentTabId: side.parentTabId, ...(side.forkFrom !== undefined ? { sideForkSourceId: side.forkFrom } : {}) } : {}),
  }, desktopConfig.maxSessionTabs)
  // A rule starts in the background: the person stays in the project and tab they are using.
  setTabsState(rule ? { ...withTab, activeTabId: tabsState.activeTabId } : withTab)
  managedTabs.set(id, { session })
  if (files) sessionAttachments.set(session, files.attachments)
  onCreated?.(id, session)
  if (worktree) wslTabWorktrees.set(id, { profileId: profile.id, root: worktree.path })
  registerNewProfileTab(profile.id)
  if (!rule) desktopConfig.activeProfileId = profile.id
  syncWorkspaceState()
  syncTabState()
  broadcastState()
  refreshMenus()
  wireSessionEvents(id, session, { nameFromHistory: nameFromHistory && prepared.freshSession && !request.title && !checkTransfer })
  openDocument(id, !rule && !checkTransfer && (!onCreated || !!checkSwitch))
  try {
    await queueTabTransition(id, async () => {
      if (shuttingDown()) throw new Error('The app is shutting down or updating.')
      await files?.check(worktree)
      if (rule && !rule.authorized()) throw new Error('Automatic work was paused')
      await session.start(async () => requireEnabledCli(request.cli))
      if (shuttingDown()) {
        await session.stop()
        throw new Error('The app is shutting down or updating.')
      }
    })
  } catch (error) {
    if (managedTabs.get(id)?.session === session) {
      session.removeAllListeners()
      const wasActive = tabsState.activeTabId === id
      discardFailedSessionTab(id, before)
      if (wasActive) {
        desktopConfig.activeProfileId = tabsState.tabs.find(tab => tab.id === tabsState.activeTabId)?.workspaceProfileId
          ?? (desktopConfig.activeProfileId === profile.id ? previousProfileId : desktopConfig.activeProfileId)
        syncWorkspaceState()
      }
      syncTabState()
      broadcastState()
      refreshMenus()
      persistProfileTabs()
    }
    throw error
  }
  persistProfileTabs()
  return snapshot()
}

export async function startSessionTab(
  profile: WorkspaceProfile | null = activeWorkspaceProfile(desktopConfig),
  resumeModeOverride: ResumeMode | null = null,
  restoreLastSessionId: string | null = null,
  attachmentPaths: string[] = [],
  connectSessionId: string | null = null,
  titleOverride: string | null = null,
  /** `privateOverrides`: the new-session dialog's choice; absent means the Settings default (or, restored, as saved).
   * `worktreePath`: the existing worktree chosen there, checked against the project's worktrees before anything starts. */
  sideOptions: { scheduledSpawn?: typeof spawnNodePty; sideChat?: true; sideParentTabId?: string; privateOverrides?: boolean; worktreePath?: string; issueDelivery?: true; authorizeAutomatic?:()=>boolean; cli?: OtherCli; carryStandalonePeek?: true
    /** A separately approved MCP task. No helper injection, even when this is an ordinary visible tab. */
    mcpTask?: true
    /** Only an unnamed New session dialog can request this. Never inferred from a placeholder or restored tab. */
    nameFromHistory?: boolean
    /** Explicit dialog request only. Other CLIs never inherit Copilot's worktree setting. */
    newWorktree?: true
    /** Copilot's own new worktree, for a rule: the commit it starts from instead of the project's `HEAD`. */
    ruleCheckout?: import('./checkout-git.js').CheckoutContext
    worktreeStart?: string
    plannedWorktree?: string
    /** WSL only: the linked worktree, just confirmed in Linux, that the session runs in instead of the workspace's folder. */
    wslWorktree?: SessionWorktreeInfo
    /** Only the session which created the checkout can trigger its close policy. */
    wslWorktreeOwner?: string
    wslFanOut?: true
    /** WSL only: with `sideChat`, the conversation `forkWslSideChat` prepared. */
    wslSide?: WslSideStart
    wslFiles?: WslLaunchFiles
    /** Fresh WSL import. Check the exact destination again after any helper setup. */
    checkTransfer?: (cwd: string) => Promise<void>
    /** A reviewed agent switch must still refer to the same source, folder and launch settings. */
    checkSwitch?: (cwd: string) => Promise<void>
    /** WSL only: a rule starts this session, in the background and with its own first prompt. */
    ruleLaunch?: RuleLaunch
    /** A fresh tab offered by workspace restoration is only wanted while this workspace is still selected. */
    expectedActiveProfileId?: string | null
    /** A review loop's session: sandboxed, in the desktop's own clone of the PR, with its own Copilot home (pr-review-launch.ts). */
    reviewer?: { area: ReviewerArea; policy: ReviewerPolicy }
    /** Explicit positive launch provenance for user-initiated interactive sessions (default-deny). */
    userInteractive?: true } = {},
  sessionPermissionPresetOverride: PermissionPreset | null = null,
  sessionPermissionModeOverride: SessionPermissionMode | null = null,
  /** Called with the new tab's id the moment it is registered, before anything else can create a tab. */
  onCreated: ((tabId: string, session: PtySession) => void) | null = null,
): Promise<DesktopState> {
  if (!profile) throw new Error('Select a workspace before starting a session')
  requireEnabledCli(sideOptions.cli)
  if (!sideOptions.reviewer && !connectSessionId) assertSavedTabCapacity(profile.id)
  if (profile.wsl) {
    const side = sideOptions.wslSide
    if (!!sideOptions.sideChat !== !!side || (side && (sideOptions.checkSwitch || sideOptions.checkTransfer || sideOptions.ruleLaunch || sideOptions.wslFiles || sideOptions.wslFanOut))
      || sideOptions.scheduledSpawn || sideOptions.authorizeAutomatic || sideOptions.reviewer || sideOptions.worktreePath || attachmentPaths.length
      || (sideOptions.wslFanOut && (!sideOptions.wslWorktree || sideOptions.checkSwitch || sideOptions.checkTransfer || sideOptions.ruleLaunch))
      || (onCreated && !sideOptions.checkSwitch && !sideOptions.ruleLaunch && !sideOptions.checkTransfer && !sideOptions.wslFanOut)
      || (connectSessionId && (side || sideOptions.cli || sideOptions.wslWorktree || sideOptions.wslFiles || onCreated || restoreLastSessionId
        || sideOptions.checkSwitch || sideOptions.checkTransfer || sideOptions.ruleLaunch || resumeModeOverride !== 'new')) || sessionPermissionModeOverride) {
      throw new Error('This session action is unavailable in a WSL workspace.')
    }
    if (shuttingDown()) throw new Error('The app is shutting down or updating.')
    if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new Error(`No more than ${desktopConfig.maxSessionTabs} session tabs can be open`)
    return startWslTab(profile, {
      cli: sideOptions.cli ?? 'copilot', title: titleOverride?.trim().slice(0, 120) || null,
      launch: { ...profile.launch, worktree: false }, preset: side ? 'read-only' : sessionPermissionPresetOverride ?? profile.permissionPreset,
      config: side ? side.config : sideOptions.cli ? profile.otherCli?.[sideOptions.cli] : undefined,
      resumeMode: resumeModeOverride ?? 'new', id: restoreLastSessionId,
      ...(side ? { side: side.forkFrom !== undefined ? { forkFrom: side.forkFrom } : {} } : {}),
      ...(sideOptions.checkSwitch ? { imported: true } : {}),
    }, sideOptions.privateOverrides ?? desktopConfig.browserOverrides === 'private', sideOptions.expectedActiveProfileId, sideOptions.wslWorktree,
    sideOptions.checkSwitch, onCreated, sideOptions.wslFiles, sideOptions.ruleLaunch, side, sideOptions.wslWorktreeOwner,
    sideOptions.checkTransfer, connectSessionId, sideOptions.nameFromHistory,
    sideOptions.userInteractive === true && !sideOptions.ruleLaunch && !side && !connectSessionId)
  }
  if (sideOptions.wslSide) throw new Error('Only a WSL side chat starts this way.')
  if (sideOptions.ruleLaunch) throw new Error('Only a WSL session starts this way.')
  if (sideOptions.wslWorktree) throw new Error('Only a WSL session runs in a Linux worktree.')
  if (sideOptions.reviewer && (sideOptions.sideChat || sideOptions.cli || sideOptions.worktreePath || connectSessionId || attachmentPaths.length)) throw new Error('A review session takes no other session options')
  if (sideOptions.sideChat) profile = sideChatProfile(profile, copilotCapabilities)
  // An existing worktree: chosen now, it must still be one of the project's, or nothing starts.
  const requestedWorktree = connectSessionId || sideOptions.sideChat ? undefined : sideOptions.worktreePath
  const existingWorktree = requestedWorktree === undefined ? null : await resolveLinkedWorktree(localFolder(profile), requestedWorktree)
  if (requestedWorktree !== undefined && !existingWorktree) throw new Error(NOT_A_PROJECT_WORKTREE)
  if (existingWorktree) profile = withSessionChoices(profile, { worktree: false })!
  if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new Error(`No more than ${desktopConfig.maxSessionTabs} session tabs can be open`)
  if (shuttingDown()) throw new Error('The app is shutting down or updating; new sessions cannot be started right now')
  if(sideOptions.authorizeAutomatic&&!sideOptions.authorizeAutomatic())throw new Error('Automatic work was paused')
  if (sideOptions.cli) {
    if (connectSessionId || sideOptions.sideChat || attachmentPaths.length > 0) throw new Error(`${sessionCliLabel(sideOptions.cli)} sessions cannot be remote, side chats or started with attachments`)
    return startOtherCliTab(profile, sideOptions.cli, titleOverride, existingWorktree?.root ?? null, sideOptions, onCreated,
      sideOptions.checkSwitch ? restoreLastSessionId : null)
  }

  const id = `tab-${takeNextTabSequence()}`
  let resumeMode = resumeModeOverride ?? profile.defaultResumeMode
  let resumeSessionId = restoreLastSessionId
  let reusedSessionId: string | null = null
  if (restoreLastSessionId && !connectSessionId && !await copilotSessionStored(restoreLastSessionId)) {
    if (sideOptions.checkSwitch) throw new Error('The imported Copilot conversation is no longer available.')
    reusedSessionId = restoreLastSessionId
    resumeSessionId = null
    resumeMode = 'new'
  }
  // A resume keeps the session's own model and effort, but with nothing stored Copilot starts a new conversation:
  // start it as one, so it gets the workspace's model and effort. A new conversation started from inside a populated
  // picker gets Copilot's own default instead: no launch option applies only to it, and `--model` or COPILOT_MODEL
  // would also replace the model of whichever saved session is picked.
  if (!connectSessionId && (resumeMode === 'continue' || resumeMode === 'picker') && !await anyCopilotSessionStored()) resumeMode = 'new'
  const sessionTitle = titleOverride?.trim().slice(0, 120) || profile.name
  // An unnamed tab follows Copilot's native title even if Desktop supplies a label first.
  const autoTitle = !connectSessionId && !titleOverride?.trim()
  const sessionPermissionPreset = connectSessionId
    ? null
    : sideOptions.sideChat
      ? 'read-only'
      : sessionPermissionPresetOverride ?? profile.permissionPreset
  const launchProfile = sessionPermissionPreset
    ? { ...profile, permissionPreset: sessionPermissionPreset }
    : profile
  const sessionPermissionMode = connectSessionId || sideOptions.sideChat ? null : sessionPermissionModeOverride
  pendingSessionCreations++
  let plan: Awaited<ReturnType<typeof buildSessionSpawnPlan>>
  let desktopEnvironment: NodeJS.ProcessEnv | null = null
  let sessionTools: SessionToolLaunch | null = null
  try {
    // Counted as starting first, so nothing slips in while the folder is checked.
    if (!sideOptions.reviewer) await requireWorkspaceFolder(profile)
    plan = await buildSessionSpawnPlan(launchProfile, resumeMode, resumeSessionId, attachmentPaths, connectSessionId, sessionTitle)
    if (sideOptions.expectedActiveProfileId !== undefined && desktopConfig.activeProfileId !== sideOptions.expectedActiveProfileId) return snapshot()
    if (sideOptions.scheduledSpawn && (copilotCapabilities.probeFailed || !copilotCapabilities.supportedOptions.includes('--interactive')))
      throw new LaunchBlocked('This Copilot CLI needs --interactive support.')
    plan.nameSession = !autoTitle
    if (existingWorktree) plan.cwd = existingWorktree.root
    if (reusedSessionId) plan.sessionId = reusedSessionId
    const reviewer = sideOptions.reviewer
    if (reviewer) {
      // Nothing of the person's desktop reaches a reviewer: no browser or desktop-control helper, its own home, and a
      // helper folder the sandbox may read; the policy is checked once more just before the session starts.
      plan.cwd = reviewer.area.checkout
      plan.env = reviewerEnvironment(plan.env, reviewer.area.home, reviewer.area.github)
      plan.env = await prepareMeetingSessionEnvironment(reviewer.area.helper, await meetingControl.register(id), plan.env, { version: plan.cliVersion, sideChat: false, remote: false, preset: sessionPermissionPreset })
      await verifyReviewerPolicy(reviewer.area, reviewer.policy)
    } else if (!sideOptions.mcpTask && await protectBrowserSessionsRoot(browserSessionRoot()).then(() => true, sessionToolSetupFailed)) {
      const interactiveLaunch = sideOptions.userInteractive === true && !sideOptions.mcpTask && !sideOptions.scheduledSpawn && !sideOptions.authorizeAutomatic
        && !sideOptions.issueDelivery && !sideOptions.reviewer && !sideOptions.sideChat && connectSessionId === null
      sessionTools = await prepareSessionTools(id, profile.id, {
        ...(sideOptions.sideChat ? { sideChat: true } : {}),
        remote: Boolean(connectSessionId),
        sessionPermissionPreset,
        ...(sideOptions.issueDelivery ? { issueDelivery: true } : {}),
        ...(interactiveLaunch ? { userInteractive: true } : {}),
        launchMode: plan.launch.mode,
      }, plan.env).catch(sessionToolSetupFailed)
      if (sessionTools) plan.env = sessionTools.env
      plan.env = await prepareMeetingSessionEnvironment(browserSessionPaths(browserSessionRoot(), id).directory, await meetingControl.register(id), plan.env, { version: plan.cliVersion, sideChat: Boolean(sideOptions.sideChat), remote: Boolean(connectSessionId), preset: sessionPermissionPreset }, bundledPrWorkflows())
      if (sessionTools) desktopEnvironment = await prepareDesktopControlEnvironment(id, {
        sessionPermissionPreset, ...(sideOptions.sideChat ? { sideChat: true } : {}), remote: Boolean(connectSessionId),
      }, plan.env)
      if (desktopEnvironment) plan.env = desktopEnvironment
    }
    if (sideOptions.issueDelivery && (!plan.env.COPILOT_DESKTOP_MEETING_HELPER || skillProvisioningFailed.has('copilot')))
      throw new Error('Desktop meeting tools or delivery skills unavailable')
    if (sideOptions.checkSwitch) await sideOptions.checkSwitch(plan.cwd)
  } catch (error) {
    await sessionTools?.bridge.dispose()
    throw error
  }
  finally { pendingSessionCreations-- }
  // Recheck after credential resolution: another creation or shutdown may
  // have completed during the await. Register the new tab synchronously.
  if (sideOptions.expectedActiveProfileId !== undefined && desktopConfig.activeProfileId !== sideOptions.expectedActiveProfileId) {
    await sessionTools?.bridge.dispose()
    meetingControl.forget(id)
    await removeBrowserLaunch(app.getPath('userData'), launchId, id)
      .catch((error) => writeAppLog(`Could not remove the unused session helpers for ${id}: ${String(error)}`))
    return snapshot()
  }
  let session: PtySession
  let nameFromHistory: boolean
  let nextTabs: typeof tabsState
  const before = selectionBeforeLaunch(profile.id)
  try {
    if (shuttingDown()) throw new Error('The app is shutting down or updating')
    if(sideOptions.authorizeAutomatic&&!sideOptions.authorizeAutomatic())throw new Error('Automatic work was paused')
    if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new Error(`No more than ${desktopConfig.maxSessionTabs} session tabs can be open`)
    assertWorkspaceListed(profile)
    if (!sideOptions.reviewer && !connectSessionId) assertSavedTabCapacity(profile.id)
    const { args, freshSession, deterministicSessionId, worktreeName } = finalizeSessionArgs(plan, resumeMode, resumeSessionId, !!sideOptions.checkSwitch, sideOptions.plannedWorktree)
    nameFromHistory = !!sideOptions.nameFromHistory && autoTitle && freshSession && !restoreLastSessionId
      && !sideOptions.scheduledSpawn && !sideOptions.authorizeAutomatic && !sideOptions.issueDelivery && !sideOptions.reviewer && !sideOptions.sideChat
    if (sideOptions.sideChat) args.push('--mode=interactive')
    if (sideOptions.reviewer) args.push(...reviewerLaunchArguments(sideOptions.reviewer.area.home))
    if (sessionTools?.settingsArgs.length) args.push(...sessionTools.settingsArgs)

    session = new PtySession({
      file: plan.file,
      args,
      cwd: plan.cwd,
      env: plan.env,
      closeSummaryLaunch: { command: plan.file, prefixArgs: plan.prefixArgs, version: plan.cliVersion, cwd: plan.cwd, env: plan.env },
      toolEnv: sessionToolEnv(sessionTools, desktopEnvironment),
      spawnPty: sideOptions.scheduledSpawn ?? spawnNodePty,
      ...(sideOptions.ruleCheckout ? { ruleCheckout: sideOptions.ruleCheckout } : {}),
      ...(sideOptions.worktreeStart ? { worktreeStart: sideOptions.worktreeStart } : {}),
      worktreeTimeoutMinutes: desktopConfig.worktreeTimeoutMinutes,
      sessionId: deterministicSessionId,
      discoverSessionIdFromOutput: deterministicSessionId === null && connectSessionId === null,
      // An unnamed session reaches the store only with its first prompt, which can come any time.
      ...(worktreeName ? { discoverSessionIdFromStore: { root: copilotSessionRoot({ ...process.env, ...plan.env }), since: Date.now(), launchCwd: plan.cwd, worktreeName,
        ...(plan.nameSession === false ? { timeoutMs: Number.POSITIVE_INFINITY } : {}) } } : {}),
      monitorSessionPermissions: connectSessionId === null,
      ...(connectSessionId !== null ? { screenCli: 'copilot' as const } : {}),
    })
    nextTabs = createTab(tabsState, {
      id,
      title: connectSessionId ? `Remote ${connectSessionId.slice(0, 12)}` : sessionTitle,
      ...(sideOptions.reviewer ? {} : { browserProfileId: selectBrowserProfileId(undefined, tabsState.tabs.map(tab => tab.browserProfileId)) }),
      workspaceProfileId: profile.id,
      sessionPermissionPreset,
      sessionPermissionMode,
      permissionWarning: sideOptions.sideChat ? SIDE_CHAT_PERMISSION_WARNING : connectSessionId ? null : permissionCompatibilityWarning(sessionPermissionPreset!, copilotCapabilities),
      remote: connectSessionId !== null,
      cliVersion: plan.cliVersion,
      lastSessionId: deterministicSessionId,
      ...(sideOptions.sideChat ? { sideChat: true as const } : {}),
      ...(sideOptions.sideParentTabId ? { sideParentTabId: sideOptions.sideParentTabId } : {}),
      ...(sideOptions.reviewer ? { reviewer: true as const } : {}),
      privateOverrides: !connectSessionId && !sideOptions.reviewer && (sideOptions.privateOverrides
        ?? desktopConfig.browserOverrides === 'private'),
      canFork: !connectSessionId && !sideOptions.sideChat && !sideOptions.reviewer && supportsSessionFork(state.resolution?.version ?? null),
      ...(connectSessionId || sideOptions.reviewer ? {} : { launchWorktree: profile.launch.worktree === true }),
      ...(existingWorktree ? { launchWorktreePath: existingWorktree.root } : {}),
      // An omitted marker identifies legacy issue deliveries when Desktop restores an owned Copilot worktree.
      ...(sideOptions.mcpTask && existingWorktree ? { ownsLaunchWorktree: true as const, issueDelivery: false } : {}),
      ...(sideOptions.issueDelivery ? { ownsLaunchWorktree: true as const, issueDelivery: true as const } : {}),
      ...(sideOptions.userInteractive === true && !sideOptions.mcpTask && !sideOptions.scheduledSpawn && !sideOptions.authorizeAutomatic
        && !sideOptions.issueDelivery && !sideOptions.reviewer && !sideOptions.sideChat && connectSessionId === null
        ? { userInteractive: true as const } : {}),
      autoTitle,
    }, desktopConfig.maxSessionTabs)
    onCreated?.(id, session)
  } catch (error) {
    await sessionTools?.bridge.dispose()
    throw error
  }
  managedTabs.set(id, { session })
  trackSessionName(id, { ...process.env, ...plan.env }, resumeMode === 'picker')
  registerNewProfileTab(profile.id)
  if (session.lastSessionId && !connectSessionId) usageService?.associate(session.lastSessionId, sideOptions.sideChat === true)
  const previousProfileId = desktopConfig.activeProfileId
  setTabsState(sideOptions.scheduledSpawn ? { ...nextTabs, activeTabId: tabsState.activeTabId } : nextTabs)
  if (!sideOptions.scheduledSpawn) desktopConfig.activeProfileId = profile.id
  syncWorkspaceState()
  syncTabState()
  broadcastState()
  openDocument(id, !sideOptions.scheduledSpawn && !sideOptions.authorizeAutomatic && !onCreated)
  if (sideOptions.carryStandalonePeek) carryStandalonePeekToHost(profile.id, id)
  refreshMenus()
  wireSessionEvents(id, session, { awaitingResumeId: resumeMode === 'picker' || resumeMode === 'continue', nameFromHistory })

  await queueTabTransition(id, async () => {
    try {
      if (shuttingDown()) throw new Error('The app is shutting down or updating')
      if(sideOptions.authorizeAutomatic&&!sideOptions.authorizeAutomatic())throw new Error('Automatic work was paused')
      if (sessionTools?.settingsLaunchInstance) {
        bindSettingsGrantToSession(id, sessionTools.settingsLaunchInstance, profile.id, 'copilot', false, session.lastSessionId, session)
      }
      sessionTools?.bridge.activate()
      if (desktopEnvironment) await desktopControl!.register(id, dirname(desktopEnvironment.COPILOT_DESKTOP_CONTROL_STATE!))
      await session.start(async cwd => { await sideOptions.checkSwitch?.(cwd); requireEnabledCli() })
      if (shuttingDown()) {
        await session.stop()
        throw new Error('The app is shutting down or updating')
      }
    } catch (error) {
      if (sessionTools?.settingsLaunchInstance) disposeSettingsGrant(id, sessionTools.settingsLaunchInstance)
      await sessionTools?.bridge.dispose()
      // An accepted close needs the tab and its browser profile for its own cleanup.
      if (worktreeCloses.get(id)?.accepted === session) throw error
      if (managedTabs.get(id)?.session === session) {
        await desktopControl?.forget(id)
        session.removeAllListeners()
        const wasActive = tabsState.activeTabId === id
        discardFailedSessionTab(id, before)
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
      throw error
    }
  })
  scheduleCopilotResolutionRefresh()
  persistProfileTabs()
  return snapshot()
}
