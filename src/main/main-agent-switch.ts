/**
 * Switching a session to another agent CLI: the review shown first, protected sessions, and the switch itself.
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
import type { SwitchProgram } from './switch-history.js'
import {
  createContinuation,
  type SwitchDestination,
  verifyContinuation,
} from './switch-destination.js'
import { checkDistribution } from './wsl-process.js'
import { localFolder } from './wsl-location.js'
import {
  agentSwitchFolder,
  type AgentSwitchResult,
  type SwitchFolder,
} from './session-agent-switch.js'
import { isAbsolute } from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import { isLocalFilesystemPath } from './external-targets.js'
import { assertPermissionPresetSupported } from './permission-presets.js'
import type { PtySession } from './pty-session.js'
import type { SessionCli } from './session-cli.js'
import { isForkSessionId } from './copilot-rpc.js'
import { copilotSessionRoot } from './session-fork.js'
import { storedSessionCwd } from './session-catalog.js'
import { sameFolderOnDisk } from './git-discovery.js'
import { withCopilotPathAdditions } from './resolve-copilot.js'
import { regularTabCount } from './session-tab-machine.js'
import type { WorkspaceProfile } from './types.js'
import {
  otherCliLaunchResolution,
  otherCliResolution,
  persistConfig,
  readSwitch,
  state,
} from './main.js'
import {
  configWritesBlocked,
  copilotCapabilities,
  desktopConfig,
  tabsState,
} from './main-variables.js'
import { latestSwitchRequest } from './main-session-reopen.js'
import { copilotBeingReplaced } from './main-copilot-cli.js'
import { managedTabs } from './main-state.js'
import { knownReviewerSessionIds } from './main-reviewer-tasks.js'
import { validatedLaunchArgs } from './main-session-launch.js'
import {
  confirmWslWorktree,
  createSessionTab,
  wslDiscovery,
} from './main-session-start.js'
import { withSessionChoices } from './main-attachments.js'
import { inputTransitionPending } from './main-session-names.js'
import { transferWindow } from './main-session-transfer.js'
import {
  beginAntigravityImport,
  claimedOtherCliSessions,
  otherCliEnvironment,
  otherCliLaunchArgs,
} from './main-other-cli.js'
import { desktopSessionArchive } from './main-session-catalog.js'

// The main window has one switch dialog. Keep only its launch constraints here, never the conversation
// or a strong reference to a process that could be closed while the dialog is open.
export interface AgentSwitchReview {
  token: string
  request: number
  tabId: string
  source: string
  folder: SwitchFolder
  destinations: Map<SessionCli, string>
  revision: string
  pending?: { destination: SwitchDestination; id?: string }
}

const switchProcessIds = new WeakMap<PtySession, string>()
export const staleSwitch = 'The session, folder or agent settings changed. Review the switch again.'

function switchProcessId(session: PtySession): string {
  const id = switchProcessIds.get(session) ?? randomUUID()
  switchProcessIds.set(session, id)
  return id
}

export const switchRecipients = new Set<string>()

export function isProtectedSession(id: string): boolean {
  return desktopConfig.protectedSessionIds?.includes(id.toLowerCase()) === true
}

export function assertProtectionWritable(): void {
  if (configWritesBlocked) throw new Error('Desktop settings are read-only. Restore write access before transferring a conversation.')
}

function rememberProtectedSession(id: string): void {
  if (!isProtectedSession(id)) (desktopConfig.protectedSessionIds ??= []).push(id.toLowerCase())
}

function clearPendingCopy(operation: string): void {
  if (!desktopConfig.pendingCopilotImports) return
  desktopConfig.pendingCopilotImports = desktopConfig.pendingCopilotImports.filter(value => value !== operation)
  if (!desktopConfig.pendingCopilotImports.length) delete desktopConfig.pendingCopilotImports
}

export async function beginCopilotCopy(operation: string, recheck?: () => Promise<unknown>): Promise<void> {
  // Copilot assigns the ID after writing the transcript. If the process or disk fails in between,
  // the last successful settings snapshot must still protect resumes of the unknown ID.
  await persistConfig(() => {
    const pending = desktopConfig.pendingCopilotImports ??= []
    if (!pending.includes(operation)) pending.push(operation)
  }, () => clearPendingCopy(operation))
  try { await recheck?.() }
  catch (error) {
    // The source changed before the CLI received anything. No unknown copy can exist.
    await persistConfig(() => clearPendingCopy(operation))
    throw error
  }
}

export function protectSession(id: string, operation?: string): Promise<void> {
  // Protect concurrent opens even while another settings write is in flight. Reapply to the queued
  // snapshot so a changed config retains the ID and a blocked write rejects the launch.
  rememberProtectedSession(id)
  return persistConfig(() => {
    rememberProtectedSession(id)
    if (operation) clearPendingCopy(operation)
  })
}

export function protectHistoryRedraws(id: string): boolean {
  if (isProtectedSession(id)) return true
  try {
    return desktopSessionArchive().closed.some(row => !row.wsl && !row.tab.cli && row.tab.lastSessionId === id && row.tab.switched)
  } catch {
    // Native History still works when Desktop's separate archive cannot be read.
    return true
  }
}

export function switchSource(tabId: string) {
  const tab = tabsState.tabs.find(item => item.id === tabId)
  const profile = desktopConfig.profiles.find(item => item.id === tab?.workspaceProfileId)
  const session = managedTabs.get(tabId)?.session
  if (!tab || !profile || tab.remote || tab.sideChat || tab.reviewer || tab.tempReviewer
    || tab.wslDistro !== profile.wsl?.name || inputTransitionPending(tabId)
    || tab.status === 'starting' || tab.status === 'stopping' || tab.folderMissing || tab.moveOnResume || tab.otherCliBlocked
    || session?.screenActivity === 'working' || session?.screenActivity === 'approval-needed' || session?.activity === 'working'
    || (tab.lastSessionId && knownReviewerSessionIds.has(tab.lastSessionId))
    || (session?.lastSessionId && knownReviewerSessionIds.has(session.lastSessionId))) {
    throw new Error('This session is unavailable. Wait for the conversation to finish and check its folder before switching.')
  }
  const source = JSON.stringify([tab.id, tab.catalogId, tab.title, tab.cli, tab.lastSessionId, session?.lastSessionId,
    session && switchProcessId(session), tab.status, profile.id, profile.path, profile.wsl, tab.wslWorktree,
    tab.launchWorktree, tab.launchWorktreePath, session?.sessionCwd ?? session?.closeSummaryLaunch?.cwd ?? tab.sessionCwd])
  return { tab, profile, session, source }
}
export function switchSettings(profile: WorkspaceProfile, cli: SessionCli): string {
  return JSON.stringify(cli === 'copilot'
    ? [profile.permissionPreset, { ...profile.launch, worktree: false }, desktopConfig.provider]
    : profile.otherCli?.[cli] ?? {})
}

export async function switchFolder({ tab, profile, session }: ReturnType<typeof switchSource>): Promise<SwitchFolder> {
  if (profile.wsl) {
    await checkDistribution(profile.wsl)
    const linked = tab.wslWorktree && await confirmWslWorktree(profile, tab.wslWorktree.path, tab.id)
    if (tab.wslWorktree && (!linked || linked.branch !== tab.wslWorktree.branch)) throw new Error(staleSwitch)
    return { cwd: linked?.path ?? profile.wsl.root, identity: JSON.stringify([profile.wsl, linked]) }
  }
  // A dormant Copilot session can have a more recent cwd in workspace.yaml than its initial event.
  const recorded = !tab.cli && isForkSessionId(tab.lastSessionId)
    ? await storedSessionCwd(copilotSessionRoot(session?.closeSummaryLaunch?.env ?? process.env), tab.lastSessionId) : null
  const reported = session?.sessionCwd ?? (tab.cli ? session?.closeSummaryLaunch?.cwd : null)
  if (recorded && reported && recorded !== reported
    && (!isAbsolute(recorded) || !isLocalFilesystemPath(recorded) || !isLocalFilesystemPath(reported)
      || !await sameFolderOnDisk(recorded, reported))) throw new Error(staleSwitch)
  return agentSwitchFolder(localFolder(profile), tab, recorded ?? reported ?? null)
}

export async function switchProgram(cli: SessionCli, cwd: string): Promise<SwitchProgram> {
  if (cli === 'copilot') {
    const resolution = state.resolution
    if (!resolution?.version) throw new Error('Copilot CLI is unavailable.')
    return { command: resolution.command, prefixArgs: resolution.prefixArgs, cwd,
      env: withCopilotPathAdditions(process.env, resolution.pathAdditions) }
  }
  const resolution = await otherCliResolution(cli, true)
  if (!resolution.version) throw new Error('The selected CLI is unavailable.')
  return { command: resolution.command, prefixArgs: resolution.prefixArgs, cwd, env: otherCliEnvironment(cli, resolution, true) }
}

export async function switchSessionAgent(event: IpcMainInvokeEvent, review: AgentSwitchReview, cli: SessionCli,
  title: string): Promise<AgentSwitchResult> {
  const { folder, tabId, revision } = review
  const current = () => {
    assertProtectionWritable()
    requireEnabledCli(cli)
    transferWindow(event)
    const value = switchSource(tabId)
    if (review.request !== latestSwitchRequest || value.source !== review.source
      || review.destinations.get(cli) !== switchSettings(value.profile, cli)
      || (cli === 'copilot' && copilotBeingReplaced)) throw new Error(staleSwitch)
    return value
  }
  const { tab, profile } = current()
  const check = async (cwd: string) => {
    const fresh = await switchFolder(current())
    if (cwd !== folder.cwd || fresh.cwd !== cwd || fresh.identity !== folder.identity) throw new Error(staleSwitch)
    const history = await readSwitch(current(), fresh)
    if (history.revision !== revision) throw new Error(staleSwitch)
    current()
    return history
  }
  if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new Error('Close a session to make room for the new agent.')
  const history = await check(folder.cwd)
  const pending = review.pending ??= {
    destination: { cli, title, operation: randomUUID(), config: cli === 'copilot' ? undefined : profile.otherCli?.[cli] },
  }
  const { destination } = pending
  if (destination.cli !== cli || destination.title !== title) throw new Error(staleSwitch)
  // Reserve the new ID before discovery may claim it, even on a failed acknowledgement.
  const discovers = cli === 'codex' || cli === 'antigravity'
  const claims = profile.wsl ? wslDiscovery(profile.id, tab.wslWorktree?.path).claims : claimedOtherCliSessions
  const remember = (id: string) => {
    if (!isForkSessionId(id) || (pending.id && pending.id !== id)) throw new Error(staleSwitch)
    if (pending.id === id) return
    if (discovers) {
      if (claims.has(id.toLowerCase()) || tabsState.tabs.some(t => t.lastSessionId === id && t.cli === cli && !t.remote
        && desktopConfig.profiles.find(p => p.id === t.workspaceProfileId)?.wsl?.guid === profile.wsl?.guid)) throw new Error(staleSwitch)
      claims.add(id.toLowerCase())
    }
    pending.id = id
    rememberProtectedSession(id)
  }
  let finishImport: ReturnType<typeof beginAntigravityImport> | undefined
  try {
    if (history.linux) {
      const { client, source } = history.linux
      // Validate the complete interactive settings in Linux before any native import or paid turn.
      await client.call({ op: 'launch', session: { cli, id: null, resumeMode: 'new', title,
        preset: profile.permissionPreset, launch: { ...profile.launch, worktree: false }, config: destination.config } }, current)
      if (cli === 'copilot' && !pending.id) await beginCopilotCopy(destination.operation, () => check(folder.cwd))
      else await check(folder.cwd)
      const result = await client.call({ op: 'switch-create', source, revision, destination,
        ...(pending.id ? { existingId: pending.id } : {}) }, current)
      remember(result.id)
      await protectSession(result.id, destination.operation)
      if (result.verified !== true) throw new Error('The Linux destination could not be verified.')
    } else {
      if (cli === 'copilot') {
        assertPermissionPresetSupported(profile.permissionPreset, copilotCapabilities)
        validatedLaunchArgs({ ...profile.launch, worktree: false }, null, true)
      } else {
        await otherCliLaunchArgs(cli, await otherCliLaunchResolution(cli), destination.config)
      }
      const program = await switchProgram(cli, folder.cwd)
      const beforeSend = async () => {
        if (cli === 'copilot') await beginCopilotCopy(destination.operation, () => check(folder.cwd))
        else await check(folder.cwd)
        if (cli === 'antigravity') finishImport = beginAntigravityImport(program)
      }
      if (!pending.id) remember(await createContinuation(program, history, destination, beforeSend, remember))
      if (!pending.id) throw new Error(staleSwitch)
      await protectSession(pending.id, destination.operation)
      await verifyContinuation(program, history, destination, pending.id)
    }
  } finally { finishImport?.(!!pending.id) }
  if (!pending.id) throw new Error(staleSwitch)
  const id = pending.id
  const checkSwitch = async (cwd: string) => { await check(cwd) }
  await checkSwitch(folder.cwd)
  let created = ''
  await createSessionTab(withSessionChoices(profile, { worktree: false }), 'auto-resume', id, [], null, title, {
    checkSwitch,
    ...(tab.userInteractive === true ? { userInteractive: true as const } : {}),
    ...(cli === 'copilot' ? {} : { cli }),
    ...(tab.wslWorktree ? { wslWorktree: tab.wslWorktree } : {}),
    ...(folder.worktreePath ? { worktreePath: folder.worktreePath } : {}),
  }, null, null, tabId => {
    created = tabId
    switchRecipients.add(tabId)
  })
  if (!created || managedTabs.get(created)?.session.lastSessionId !== id) throw new Error(staleSwitch)
  return { tabId: created }
}
