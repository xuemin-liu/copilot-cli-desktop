/**
 * Side chats: forking a session into a side chat on Windows, in WSL and for Antigravity, and WSL chats.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { meetingEntries } from './main-wsl-meetings.js'
import { chatReviewerOverride } from './session-chat-reviewers.js'
import { requireEnabledCli } from './main-cli-policy.js'
import { randomUUID } from 'node:crypto'
import { wslLaunchIds } from './wsl-session.js'
import {
  type LinuxMeeting,
  meetingHeadChange,
} from './wsl-local-review.js'
import { wslKey } from './wsl-location.js'
import { ownsDiscoveredCloseSummary } from './session-close-summary-owner.js'
import type { IpcMainInvokeEvent } from 'electron'
import { otherCliModelSelection } from './agent-cli-settings.js'
import {
  checkAntigravityForkStore,
  forkAntigravitySession,
} from './antigravity-fork.js'
import {
  isForkSessionId,
  supportsSessionFork,
} from './copilot-rpc.js'
import { forkSessionSnapshot } from './session-fork.js'
import type { DesktopSessionTab } from './types.js'
import {
  isSideChatOtherCli,
  sideChatProfile,
} from './side-chat.js'
import { regularTabCount } from './session-tab-machine.js'
import type {
  DesktopState,
  WorkspaceProfile,
} from './types.js'
import { wslBrowserAllowed } from './session-tools-policy.js'
import {
  automaticWslLaunch,
  meetingRoster,
  readWslMeetingPin,
  reviewSettings,
  wslMeetings,
} from './main-wsl-meetings.js'
import { startMeetingReviewers } from './main-meeting-reviewers.js'
import {
  assertSideChatParent,
  beginAntigravityImport,
  claimOtherCliSession,
  forkOtherCliSideChat,
  otherCliEnvironment,
} from './main-other-cli.js'
import {
  assertProtectionWritable,
  beginCopilotCopy,
  isProtectedSession,
  protectSession,
  switchFolder,
  switchRecipients,
  switchSettings,
  switchSource,
} from './main-agent-switch.js'
import {
  automationCloses,
  buildSessionSpawnPlan,
  meetingHub,
  otherCliResolution,
  state,
  wsl,
} from './main.js'
import {
  copilotCapabilities,
  desktopConfig,
  mainWindow,
  tabsState,
} from './main-variables.js'
import { startWslTab } from './main-session-spawn.js'
import { startOtherCliTab } from './main-other-cli-spawn.js'
import {
  managedTabs,
  pendingForks,
  queueTabTransition,
  shuttingDown,
} from './main-state.js'
import { promptHash } from './main-followups.js'
import {
  mainChatOwnerTabId,
  ownsSessionTerminal,
} from './main-session-windows.js'
import {
  assertSavedTabCapacity,
  confirmWslWorktree,
  createSessionTab,
  holdStartingWorkspace,
  NOT_A_PROJECT_WORKTREE,
  wslDiscovery,
  wslSessionClient,
} from './main-session-start.js'

/**
 * Forks a WSL main tab's stored conversation into a side chat beside it, in the same distribution and the same folder or
 * worktree. Linux verifies the source there, copies it and answers only with IDs. The side chat then starts through the
 * usual WSL launch, which rebuilds its restrictions and refuses without them.
 */
async function forkWslSideChat(parent: DesktopSessionTab, profile: WorkspaceProfile, sourceSessionId: string, title: string): Promise<DesktopState> {
  const cli = parent.cli && isSideChatOtherCli(parent.cli) ? parent.cli : 'copilot'
  const target = profile.wsl!
  const root = parent.wslWorktree?.path
  /** The workspace as it is now: Linux may take a while, and the main tab can be closed or repaired meanwhile. */
  const ready = (): WorkspaceProfile => {
    requireEnabledCli(cli)
    if (shuttingDown()) throw new Error('The app is shutting down or updating.')
    assertSideChatParent(parent.id)
    const tab = tabsState.tabs.find(candidate => candidate.id === parent.id)!
    const current = desktopConfig.profiles.find(candidate => candidate.id === profile.id)
    if (!current?.wsl || current.wsl.name !== target.name || wslKey(current.wsl) !== wslKey(target) || tab.workspaceProfileId !== profile.id
      || tab.wslDistro !== target.name || tab.invalidWslWorktree || tab.wslWorktree?.path !== root) {
      throw new Error('The main session or its WSL workspace changed. Try again.')
    }
    assertSavedTabCapacity(current.id)
    return current
  }
  const release = holdStartingWorkspace(profile.id)
  try {
    const worktree = root === undefined ? undefined : await confirmWslWorktree(ready(), root, parent.id) ?? undefined
    if (root !== undefined && !worktree) throw new Error(`${NOT_A_PROJECT_WORKTREE}: ${root}.`)
    // Linux finds the main tab's own conversation by the spelling its CLI was given.
    const own = parent.lastSessionId?.toLowerCase() === sourceSessionId.toLowerCase()
    const source = own ? parent.lastSessionId! : sourceSessionId
    const sessionTitle = title.trim().slice(0, 120) || `Side: ${parent.title}`.slice(0, 120)
    const config = cli === 'copilot' ? undefined : otherCliModelSelection(parent.otherCliConfig)
    const protectFork = switchRecipients.has(parent.id) || isProtectedSession(source) || (cli === 'copilot' && !!desktopConfig.pendingCopilotImports?.length)
    if (protectFork) assertProtectionWritable()
    ready()
    // Copilot picks the copy's ID. Until it is known, the pending entry protects it, also when the answer never comes.
    const operation = protectFork && cli === 'copilot' ? randomUUID() : undefined
    if (operation) await beginCopilotCopy(operation)
    const fork = await wsl.forSession(profile.id, root).call({ op: 'side-fork', cli, sourceId: source, own, title: sessionTitle, ...(config ? { config } : {}) })
    const { forkFrom } = fork
    if (!isForkSessionId(fork.id) || fork.id.toLowerCase() === source.toLowerCase()
      || (forkFrom === undefined ? cli === 'claude' && !own : cli !== 'claude' || forkFrom.toLowerCase() !== source.toLowerCase())) {
      throw new Error('Linux did not report an independent copy of this conversation.')
    }
    // No other tab in this folder may take the copy for its own new conversation.
    wslDiscovery(profile.id, root).claims.add(fork.id.toLowerCase())
    try {
      if (protectFork) await protectSession(fork.id, operation)
      return await createSessionTab(ready(), 'auto-resume', fork.id, [], null, sessionTitle, {
        sideChat: true, privateOverrides: parent.privateOverrides === true, ...(cli === 'copilot' ? {} : { cli }), ...(worktree ? { wslWorktree: worktree } : {}),
        wslSide: { parentTabId: parent.id, check: ready, ...(forkFrom !== undefined ? { forkFrom } : {}), ...(config ? { config } : {}) },
      })
    } catch (error) {
      // Claude Code copies only once it has started. The other copies are saved, and stay.
      if (cli === 'claude') throw error
      const reason = (error instanceof Error ? error.message : String(error)).replace(/\.?$/, '.')
      throw new Error(`Fork ${fork.id} was saved, but its side terminal could not open: ${reason} Resume that ID in ${target.name} to recover it.`)
    }
  } finally { release() }
}

/** Fork into a regular tab only after the separate writable-fork confirmation. Never a side chat fallback. */
export async function forkAntigravityTab(tabId: string, sourceId: string, title: string): Promise<DesktopState> {
  if (pendingForks.has(tabId)) throw new Error('A fork is already in progress for this tab.')
  const original = switchSource(tabId)
  const { tab, profile, session } = original
  const cli = 'antigravity'
  requireEnabledCli(cli)
  const settings = switchSettings(profile, cli)
  const stale = 'Wait for the current Antigravity session to finish and check its saved ID before forking.'
  const current = () => {
    requireEnabledCli(cli)
    const live = switchSource(tabId)
    if (live.source !== original.source || live.session !== session || !session?.acceptsInput || session.status !== 'running'
      || live.tab.cli !== cli || live.tab.status !== 'running' || live.tab.invalidWslWorktree || live.tab.lastSessionId !== sourceId
      || session.lastSessionId !== sourceId || switchSettings(live.profile, cli) !== settings) throw new Error(stale)
  }
  current()
  if (!session || !isForkSessionId(sourceId)) throw new Error(stale)
  if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new Error('Close a tab before forking.')
  assertSavedTabCapacity(profile.id)
  const release = holdStartingWorkspace(profile.id)
  const copy = async () => {
    const folder = await switchFolder(original)
    const { cwd } = folder
    const check = async (path: string) => {
      current()
      const fresh = await switchFolder(original)
      if (path !== cwd || fresh.cwd !== cwd || fresh.identity !== folder.identity) throw new Error(stale)
      current()
    }
    const name = title.trim() || `Fork of ${tab.title}`.slice(0, 120)
    const privateOverrides = tab.privateOverrides === true
    const protect = switchRecipients.has(tabId) || isProtectedSession(sourceId)
    if (protect) assertProtectionWritable()
    const source = sourceId.toLowerCase()
    let id: string
    if (profile.wsl) {
      const launchId = wslLaunchIds.get(session)
      if (!launchId) throw new Error(stale)
      const root = tab.wslWorktree?.path
      const client = await wslSessionClient(profile, root, tabId)
      await check(cwd)
      id = await client.call({ op: 'antigravity-fork', sourceId: source, launchId })
      const claims = wslDiscovery(profile.id, root).claims
      if (!isForkSessionId(id) || id.toLowerCase() === source || claims.has(id.toLowerCase())) throw new Error('Linux did not return an independent Antigravity conversation.')
      id = id.toLowerCase()
      claims.add(id)
    } else {
      const resolution = await otherCliResolution(cli, true)
      const env = otherCliEnvironment(cli, resolution, true)
      if (!await ownsDiscoveredCloseSummary(cli, source, session.processId, env)) throw new Error(stale)
      current()
      let finish: ReturnType<typeof beginAntigravityImport> | undefined
      let claimed = false
      try {
        id = await forkAntigravitySession(resolution, cwd, env, source, async () => {
          await check(cwd)
          if (!await ownsDiscoveredCloseSummary(cli, source, session.processId, env)) throw new Error(stale)
          current()
          finish = beginAntigravityImport({ ...resolution, cwd, env })
        })
        claimed = claimOtherCliSession(id)
        if (!claimed) throw new Error('The returned Antigravity session is already in use.')
      } finally { finish?.(claimed) }
    }
    try {
      if (protect) await protectSession(id)
      await check(cwd)
      if (profile.wsl) {
        return await startWslTab(profile, {
          cli, id, title: name, preset: profile.permissionPreset, launch: { ...profile.launch, worktree: false },
          config: profile.otherCli?.antigravity, resumeMode: 'auto-resume', requireStored: true, antigravityFork: true,
        }, privateOverrides, undefined, tab.wslWorktree, check, undefined, undefined, undefined, undefined, undefined, undefined, undefined, false, tab.userInteractive === true)
      }
      return await startOtherCliTab(profile, cli, name, folder.worktreePath ?? null, {
        privateOverrides, antigravityFork: true,
        ...(tab.userInteractive === true ? { userInteractive: true as const } : {}),
        checkSwitch: async path => {
          await check(path)
          await checkAntigravityForkStore(id, path, process.env)
          current()
        },
      }, null, id)
    } catch (error) {
      throw new Error(`Antigravity saved fork ${id}. Could not open its tab. ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  // Forking takes over a rule-launched session. Keep its original tab even after focus moves to the copy.
  automationCloses.forget(tabId)
  const operation = copy()
  pendingForks.set(tabId, operation)
  try { return await operation } finally {
    release()
    pendingForks.delete(tabId)
  }
}

export async function forkSideChat(tabId: string, sourceSessionId: string, title: string): Promise<DesktopState> {
  if (!isForkSessionId(sourceSessionId)) throw new Error('Enter a full source session UUID')
  const pending = pendingForks.get(tabId)
  if (pending) throw new Error('A side chat is already being created for this session. Wait for it to open.')
  const operation = queueTabTransition(tabId, async () => {
    if (shuttingDown()) throw new Error('The app is shutting down or updating')
    const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
    if (!tab || tab.remote || tab.sideChat || (tab.cli && !isSideChatOtherCli(tab.cli)) || tab.tempReviewer || tab.reviewer) {
      throw new Error('Select a local main Copilot, Claude Code or Codex session to fork into a side chat')
    }
    requireEnabledCli(tab.cli)
    const existing = tabsState.tabs.find((candidate) => candidate.sideParentTabId === tabId)
    if (existing) throw new Error('This session already has a side chat. Close it before creating another fork.')
    if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new Error('Close a session tab before opening a side chat')
    const sourceProfile = desktopConfig.profiles.find((candidate) => candidate.id === tab.workspaceProfileId)
    if (sourceProfile?.wsl) return await forkWslSideChat(tab, sourceProfile, sourceSessionId, title)
    if (tab.cli && isSideChatOtherCli(tab.cli)) return await forkOtherCliSideChat(tab, tab.cli, sourceSessionId, title)
    if (!sourceProfile || !state.resolution) throw new Error('This session workspace is no longer available')
    const profile = sideChatProfile(sourceProfile, copilotCapabilities)
    if (!supportsSessionFork(state.resolution.version)) throw new Error('Side chat needs Copilot CLI 1.0.82 or newer. Update Copilot CLI and restart this tab.')
    const sessionTitle = title.trim().slice(0, 120) || `Side: ${tab.title}`.slice(0, 120)
    const plan = await buildSessionSpawnPlan(profile, 'auto-resume', sourceSessionId, [], null, sessionTitle)
    const protectFork = switchRecipients.has(tabId) || isProtectedSession(sourceSessionId) || !!desktopConfig.pendingCopilotImports?.length
    const operation = protectFork ? randomUUID() : undefined
    if (operation) await beginCopilotCopy(operation)
    requireEnabledCli()
    const forkId = await forkSessionSnapshot(state.resolution, plan.cwd, { ...process.env, ...plan.env }, sourceSessionId, sessionTitle)
    try {
      if (operation) await protectSession(forkId, operation)
      return await createSessionTab(profile, 'auto-resume', forkId, [], null, sessionTitle, { sideChat: true, sideParentTabId: tabId })
    } catch (error) {
      // Never delete copied history after an ambiguous launch failure. The
      // user can recover it from Copilot's own session picker.
      throw new Error(`Fork ${forkId} was saved, but its side terminal could not open: ${error instanceof Error ? error.message : String(error)}. Resume that ID to recover it.`)
    }
  })
  pendingForks.set(tabId, operation)
  void operation.catch(() => {}).finally(() => {
    if (pendingForks.get(tabId) === operation) pendingForks.delete(tabId)
  })
  return operation
}

export function canControlSessionChat(event: IpcMainInvokeEvent, tabId: string): boolean {
  return ownsSessionTerminal(event, tabId) && (event.sender !== mainWindow?.webContents || mainChatOwnerTabId() === tabId)
}

export function wslChatAvailability(tab: DesktopSessionTab): NonNullable<DesktopSessionTab['wslChat']> {
  const profile = desktopConfig.profiles.find(p => p.id === tab.workspaceProfileId)
  if (!profile?.wsl || profile.general || !wslBrowserAllowed(tab)) {
    return { problem: 'Start a regular session with shell access, outside read-only or plan mode.' }
  }
  const session = managedTabs.get(tab.id)?.session
  const launch = session && wslLaunchIds.get(session)
  if (session && automaticWslLaunch(tab, session)) return { problem: 'Start a regular session outside automated work.' }
  if (!launch || (tab.status !== 'running' && tab.status !== 'approval-needed') || !wslMeetings.get(session)?.available) {
    return { problem: 'Start or restart the session to connect its meeting helper.' }
  }
  const entries = meetingEntries(profile)
  if (typeof entries === 'string') return { problem: entries }
  return { target: promptHash(JSON.stringify([launch, tab.lastSessionId, tab.workspaceProfileId, wslKey(profile.wsl), tab.wslWorktree?.path])) }
}

export function startWslChat(tab: DesktopSessionTab, target: unknown, text: string, reviewerKey: unknown, startId?: string): void {
  const availability = wslChatAvailability(tab)
  if ('problem' in availability) throw new Error(availability.problem)
  if (availability.target !== target || shuttingDown()) throw new Error('The Linux session changed. Reopen Chat.')
  const profile = desktopConfig.profiles.find(p => p.id === tab.workspaceProfileId)!
  const session = managedTabs.get(tab.id)!.session
  const root = tab.wslWorktree?.path
  const project = root ?? profile.wsl!.root
  const settings = reviewSettings(profile)
  const overrides = chatReviewerOverride(profile, desktopConfig.reviewerEntries, reviewerKey)
  const id = meetingHub.startChat({ tabId: tab.id, title: tab.title, folder: project }, text, undefined, startId)
  // The roster belongs to the open chat. Later settings edits affect only the next chat.
  const current = () => meetingHub.isOpen(id) && wslMeetings.get(session)?.available === true
    && tabsState.tabs.some(t => t.id === tab.id && managedTabs.get(t.id)?.session === session
      && (tab.lastSessionId === null || t.lastSessionId === tab.lastSessionId) && wslBrowserAllowed(t))
  const read = async () => {
    if (!current()) throw new Error('The Linux session ended.')
    const code = await readWslMeetingPin(profile, root, tab.id)
    if (!current()) throw new Error('The Linux session changed.')
    return code
  }
  const start = async () => {
    const roster = await meetingRoster(profile, true, overrides)
    const code = await read()
    const live = desktopConfig.profiles.find(p => p.id === profile.id)
    if (!live || !current() || reviewSettings(live) !== settings) throw new Error('The session or reviewer settings changed. Start a new chat.')
    const meeting: LinuxMeeting = {
      code, validate: async () => meetingHeadChange(code, await read(), false),
      chatHistory: () => meetingHub.chatViews(tab.id).find(view => view.id === id),
    }
    await startMeetingReviewers({ meetingId: id, desktopTag: null, folder: null, hostTabId: tab.id,
      wsl: { profile: live, hostTab: tab, pin: { project, commit: code.head, meeting, review: { share: false, current } },
        approval: { request: id, roster: { ...roster, allowAll: false }, current } } })
  }
  void start().catch(error => meetingHub.closeChat(id, 'Could not start WSL Chat. ' +
    (error instanceof Error ? error.message + ' ' : '') + 'Check reviewer settings and the trusted Linux checkout and HEAD in the Git panel.'))
}
