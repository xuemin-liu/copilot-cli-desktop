/**
 * Starting session tabs: workspace activation, tab capacity, WSL worktree sessions and their options, and the
 * Codex startup update.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { requireEnabledCli } from './main-cli-policy.js'
import type { WslRuleLaunch } from './wsl-session.js'
import type { WslClient } from './wsl-client.js'
import {
  workspaceLabel,
  wslKey,
  type WslLocation,
} from './wsl-location.js'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  app,
  type IpcMainInvokeEvent,
} from 'electron'
import {
  activateWorkspaceProfile,
  activeWorkspaceProfile,
} from './desktop-config.js'
import { removeWorkspaceGitDiffNotes } from './git-diff-notes.js'
import type { PtySession } from './pty-session.js'
import { cliHasExplicitEnvOverride } from './pr-workflow-skills.js'
import type { SessionCli } from './session-cli.js'
import {
  checkCodexNpmUpdate,
  type CodexUpdateState,
} from './codex-npm-update.js'
import { killProcessTree } from './process-tree.js'
import {
  shutdownActiveReviewerSeats,
  snapshotReviewerSeat,
  type TempReviewerGroup,
  type TempReviewerSeat,
} from './pr-temp-reviewers.js'
import type { PerCliConfig } from './agent-cli-settings.js'
import type { NewSessionOptions } from './session-name.js'
import {
  wslChosenWorktree,
  wslWorktreeChoice,
} from './wsl-worktree-workspace.js'
import { MAX_MAX_SESSION_TABS } from './session-tab-limit.js'
import type { SessionWorktreeInfo } from './types.js'
import type {
  DesktopState,
  WorkspaceProfile,
} from './types.js'
import {
  reconcileTempReviewerSeatEvidence,
  tempSeatLaunchCancelled,
  withTempSeatArea,
} from './main-pr-reviewers.js'
import { lastFocusedWorkspaceTab } from './main-tool-windows.js'
import { observe } from './main-workspaces.js'
import { coldCatalogTabs } from './main-session-catalog.js'
import { gitNotesStores } from './main-git-notes.js'
import { assertMainWindowSender } from './main-file-tabs.js'
import {
  afterConfigWrite,
  codexStartupUpdateAbort,
  isConfigWriteInFlight,
  writeAppLog,
  wsl,
} from './main.js'
import {
  desktopConfig,
  projectSchedules,
  projectToolService,
  tabsState,
} from './main-variables.js'
import { reviewReservations } from './main-workflow-stores.js'
import { applySessionCwd } from './main-fan-out.js'
import {
  startSessionTab,
  wslWorktreeSession,
} from './main-session-spawn.js'
import {
  broadcastActiveProfile,
  broadcastSettingsSnapshot,
} from './main-settings-windows.js'
import { settingsWindow } from './main-windows.js'
import { PACKAGE_SMOKE_ENVIRONMENT } from './main-usage-update.js'
import {
  managedTabs,
  profilesWithSessionTabs,
  sessionCwdGenerations,
  shuttingDown,
  unrestoredProfileTabs,
} from './main-state.js'
import { settingsUrl } from './main-paths.js'
import {
  dialogChoices,
  type WslLaunchFiles,
} from './main-attachments.js'
import { removeProjectSchedules } from './main-schedules.js'

/**
 * A temporary reviewer seat whose session ended: its process tree is ended, its credentials are cleaned while the seat is
 * still on that generation, and its verdict is read from the PR. Not while the app quits, and not for a seat that is
 * ended, being taken over, or already past its run.
 */
export function settleEndedTempSeat(tempSeat: { group: TempReviewerGroup; seat: TempReviewerSeat }, status: 'crashed' | 'completed',
  pidToKill: number | null, lastSessionId: string | null): void {
  const { group, seat } = tempSeat
  if (shuttingDown() || group.stage === 'ended' || tempSeatLaunchCancelled(seat)) return
  // A one-shot CLI can complete its receipt before exiting. Its disposable copies still need cleanup.
  const needsVerdict = seat.lifecycle === 'starting' || seat.lifecycle === 'running'
  if (!needsVerdict && !seat.verification) return
  const expectedRound = group.round
  const snapshot = snapshotReviewerSeat(seat)
  // Keep the deadline armed until verification settles, even if exit cleanup or the forge stalls.
  if (lastSessionId) seat.lastSessionId = lastSessionId
  void (async () => {
    if (process.platform !== 'win32' && pidToKill && pidToKill > 1) await killProcessTree(pidToKill).catch(() => {})
    // In the seat's area queue: a round or Retry that takes the seat over (a new generation, perhaps in the same area)
    // runs either before, and this leaves its files alone, or after this has finished.
    await shutdownActiveReviewerSeats([snapshot], reviewReservations(), undefined, withTempSeatArea)
    if (!needsVerdict) return
    await reconcileTempReviewerSeatEvidence(group, seat, status, {
      expectedRound,
      expectedGeneration: snapshot.generation,
    })
  })()
}

/** Sessions still starting in each workspace: their tab does not exist yet, but removing the workspace must wait. */
export const startingWorkspaceSessions = new Map<string, number>()

/** A session can be prepared across awaits while its workspace is removed: no tab may be registered for one that is gone. */
export function assertWorkspaceListed(profile: WorkspaceProfile): void {
  if (!desktopConfig.profiles.some((candidate) => candidate.id === profile.id)) {
    throw new Error(`The workspace ${profile.name} was removed while the session was opening`)
  }
}

/**
 * Workspaces the profile limit must not drop: a session uses or is starting in it, it has sessions saved to open again,
 * tools are open in it, or a Git change is running in its Linux folder. Making room is then the person's choice (Remove
 * workspace), not a side effect of adding one.
 */
export function workspacesInUse(): Set<string> {
  return new Set([
    ...tabsState.tabs.map((tab) => tab.workspaceProfileId), ...startingWorkspaceSessions.keys(),
    ...desktopConfig.profiles.filter((profile) => profile.tabs.length > 0 || (profile.wsl && wsl.busy(profile.id))).map((profile) => profile.id),
    ...unrestoredProfileTabs.keys(),
    ...(projectSchedules?.list().map(row => row.projectId) ?? []),
    ...(projectToolService?.projectsWithTools() ?? []),
  ])
}

/**
 * Adds or selects a workspace. At the limit the least recently used idle workspace makes room, and gets the same
 * cleanup as one removed by hand, so nothing of it keeps running or is offered again under a project that is gone.
 */
export function activateWorkspace(folder: string | WslLocation, options: { general?: boolean; manualSessionStart?: boolean } = {}): WorkspaceProfile {
  if (typeof folder !== 'string' && wsl.reservations.busy(folder.guid, folder.root, true)) throw new Error('This Linux checkout is being removed.')
  const beforeProfileIds = desktopConfig.profiles.map((candidate) => candidate.id)
  const profile = activateWorkspaceProfile(desktopConfig, folder, workspacesInUse(), {
    ...options,
    onEvicted: (evicted) => {
      wsl.remove(evicted.id)
      removeProjectSchedules(evicted.id)
      profilesWithSessionTabs.delete(evicted.id)
      unrestoredProfileTabs.delete(evicted.id)
      lastFocusedWorkspaceTab.delete(evicted.id)
      observe(projectToolService?.removeProject(evicted.id) ?? Promise.resolve(), `Could not clean up the workspace ${evicted.name}`)
      observe(gitNotesStores ? gitNotesStores.removeWorkspace(evicted.id) : removeWorkspaceGitDiffNotes(app.getPath('userData'), evicted.id), `Could not clean up diff notes for ${evicted.name}`)
      void writeAppLog(`The workspace ${evicted.name} (${workspaceLabel(evicted)}) was dropped to make room for ${typeof folder === 'string' ? folder : folder.root}; it had no sessions or tools.`).catch(() => {})
    },
  })
  const profileListChanged = beforeProfileIds.length !== desktopConfig.profiles.length
    || desktopConfig.profiles.some((candidate, index) => candidate.id !== beforeProfileIds[index])
  if (!profileListChanged) {
    broadcastActiveProfile(profile.id)
  } else if (isConfigWriteInFlight()) {
    broadcastActiveProfile(profile.id)
    afterConfigWrite(() => broadcastSettingsSnapshot())
  } else {
    broadcastSettingsSnapshot()
  }
  return profile
}

export function isScriptedDevLaunch(): boolean {
  return !app.isPackaged && !existsSync(join(app.getAppPath(), 'resources', 'pr-workflows'))
}

export function shouldProvisionCliSkills(cli: SessionCli, env: NodeJS.ProcessEnv = process.env): boolean {
  if (app.isPackaged && process.env[PACKAGE_SMOKE_ENVIRONMENT] === '1') return false
  if (isScriptedDevLaunch()) return cliHasExplicitEnvOverride(cli, env)
  return true
}

/**
 * Counts a workspace as in use while a session is on its way to it, before any tab says so: it is neither dropped to make
 * room nor removed by hand. Returns the release, which counts once however often it is called.
 */
export function holdStartingWorkspace(profileId: string): () => void {
  // Include gaps between the worktree, CLI and attachment checks and the PTY taking its own hold.
  const target = desktopConfig.profiles.find(profile => profile.id === profileId)?.wsl
  const releaseTools = target && wsl.tools.selection(target).hold()
  startingWorkspaceSessions.set(profileId, (startingWorkspaceSessions.get(profileId) ?? 0) + 1)
  let held = true
  return () => {
    if (!held) return
    held = false
    releaseTools?.()
    const remaining = (startingWorkspaceSessions.get(profileId) ?? 1) - 1
    if (remaining > 0) startingWorkspaceSessions.set(profileId, remaining)
    else startingWorkspaceSessions.delete(profileId)
  }
}

export async function createSessionTab(...args: Parameters<typeof startSessionTab>): Promise<DesktopState> {
  const profile = args[0] === undefined ? activeWorkspaceProfile(desktopConfig) : args[0]
  if (!profile) return startSessionTab(...args)
  const releasePath = profile.wsl && wsl.reservations.reserve(profile.wsl.guid, args[6]?.wslWorktree?.path ?? profile.wsl.root)
  let release: (() => void) | undefined
  try {
    release = holdStartingWorkspace(profile.id)
    return await startSessionTab(...args)
  } finally {
    release?.()
    releasePath?.()
  }
}

function wslConversationIds(profileId: string): string[] {
  return tabsState.tabs.flatMap(tab => tab.workspaceProfileId === profileId && tab.lastSessionId ? [tab.lastSessionId] : [])
}

/** A Codex or Antigravity tab in WSL finds its new conversation through whichever connection its folder has now. */
export function wslDiscovery(profileId: string, root?: string) {
  return wsl.discoverySource(profileId, () => wslConversationIds(profileId), root)
}

/** What a person is told when the worktree they chose to start in is not one, or not one any more. */
export const NOT_A_PROJECT_WORKTREE = 'That folder is no longer a worktree of this project\'s repository'

/**
 * The worktree each open WSL tab runs in, once Linux has confirmed in this run that it is one of its workspace's
 * repository. Kept in memory only: what a saved tab names is a claim, and gives nothing until Linux confirms it. Only
 * these folders are listed in the workspace's Git panel, may be asked about for Git trust, and count when a discard
 * checks for a busy session.
 */
export const wslTabWorktrees = new Map<string, { profileId: string; root: string }>()
/** What each workspace's connection was last told, to tell it again only on a change. */
export const wslWorktreesTold = new Map<string, string>()

export function wslSessionWorktrees(profileId: string): string[] {
  const roots = new Set<string>()
  for (const [tabId, entry] of wslTabWorktrees) {
    if (entry.profileId !== profileId) continue
    const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
    if (tab?.workspaceProfileId === profileId && tab.wslWorktree?.path === entry.root) roots.add(entry.root)
  }
  return [...roots].sort()
}

/** Called whenever the tabs change: a closed tab's worktree leaves the list with it, and an open connection is told. */
export function noteWslWorktrees(): void {
  if (!wslTabWorktrees.size && !wslWorktreesTold.size) return
  for (const [tabId, entry] of [...wslTabWorktrees]) {
    const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
    if (!tab || tab.workspaceProfileId !== entry.profileId || tab.wslWorktree?.path !== entry.root) wslTabWorktrees.delete(tabId)
  }
  const profiles = new Set([...wslWorktreesTold.keys(), ...[...wslTabWorktrees.values()].map(entry => entry.profileId)])
  for (const id of profiles) {
    const list = JSON.stringify(wslSessionWorktrees(id))
    if ((wslWorktreesTold.get(id) ?? '[]') === list) continue
    if (list === '[]') wslWorktreesTold.delete(id)
    else wslWorktreesTold.set(id, list)
    wsl.sessionWorktreesChanged(id)
  }
}

/**
 * Asks Linux, now, whether a folder is a linked worktree of the workspace's repository, and exactly that folder. The
 * answer is the worktree, or null when Linux says it is not one: then no tab of the workspace counts as running in a
 * confirmed worktree there any more. When Linux cannot be asked this throws and nothing changes, so a caller that is
 * about to read from the folder stops, and a tab that was confirmed stays so. `tabId` names an open tab that runs
 * there, which a positive answer confirms.
 */
export async function confirmWslWorktree(profile: WorkspaceProfile, root: string, tabId?: string, client?: WslClient): Promise<SessionWorktreeInfo | null> {
  const target = profile.wsl
  if (!target || !wslWorktreeChoice(root, target.root)) return null
  const answer = client?.target?.root === root
    ? await client.call({ op: 'file-worktree', workspace: target.root })
    : await (client ?? wsl.forProfile(profile.id)).call({ op: 'worktrees', path: root })
  const current = desktopConfig.profiles.find(candidate => candidate.id === profile.id)?.wsl
  if (!current || current.name !== target.name || wslKey(current) !== wslKey(target)) throw new Error('This WSL workspace changed. Try again.')
  const found = wslChosenWorktree(answer, root, target.root)
  if (!found) {
    for (const [id, entry] of [...wslTabWorktrees]) if (entry.profileId === profile.id && entry.root === root) wslTabWorktrees.delete(id)
  } else if (tabId !== undefined) {
    const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
    if (tab?.workspaceProfileId === profile.id && tab.wslWorktree?.path === root && managedTabs.has(tabId)) wslTabWorktrees.set(tabId, { profileId: profile.id, root })
  }
  noteWslWorktrees()
  return found
}

/**
 * The connection for what a WSL session reads outside its terminal: the workspace's, or for a session in a worktree one
 * rooted there, after Linux has confirmed the worktree again. Never kept by a caller: a connection closes when idle.
 */
export async function wslSessionClient(profile: WorkspaceProfile, root: string | undefined, tabId?: string, passive = false): Promise<WslClient> {
  // The passive conversation read verifies the linked worktree inside its
  // existing worker. Even confirming it here must not start a distribution.
  if (passive) return wsl.passive(profile.id, root)
  if (root === undefined) return wsl.forProfile(profile.id)
  if (!await confirmWslWorktree(profile, root, tabId)) throw new Error(NOT_A_PROJECT_WORKTREE + '.')
  return wsl.forSession(profile.id, root)
}

/**
 * A new session in a Git worktree of a WSL project: one Linux Git makes now, or with `worktreePath` one that exists. It
 * starts as a tab of the same workspace, as it does for a project on this computer, and runs in the worktree: Linux
 * confirms the folder as a worktree of the workspace's repository, and the session, its conversation lookup, its
 * meetings and reviews, the files it opens and its Git panel then use a connection rooted there. No workspace is added
 * or selected. Nothing made here is removed again on a failure: a result that is unknown or half applied is for the
 * person to look at, not for a second change to guess about.
 */
export async function startWslWorktreeSession(event: IpcMainInvokeEvent, source: WorkspaceProfile, title: string | null, choices: NewSessionOptions,
  files?: WslLaunchFiles): Promise<DesktopState> {
  // Both are spent: the session is told its folder, and takes no other worktree choice.
  const { worktree: _made, worktreePath, ...rest } = choices
  return wslWorktreeSession(source, title, worktreePath === undefined ? { purpose: 'session' } : { path: worktreePath }, {
    check: () => { assertMainWindowSender(event); requireEnabledCli(choices.cli) },
    derive: profile => profile,
    options: () => ({ ...dialogChoices(rest), nameFromHistory: !title, userInteractive: true, ...(files ? { wslFiles: files } : {}) }),
  })
}

export type SessionTabOptions = NonNullable<Parameters<typeof startSessionTab>[6]>

/** A rule's new WSL session. It is spent by this start, and no restart sees it. */
export interface RuleLaunch extends WslRuleLaunch { authorized(): boolean }

/** A WSL side chat whose conversation Linux has just copied and verified. */
export interface WslSideStart {
  parentTabId: string
  /** Claude Code only: the stored conversation it copies as it starts. Left out, it starts empty. */
  forkFrom?: string
  /** The main tab's model and effort. */
  config?: PerCliConfig
  /** Throws when the main tab was closed or changed, or already has a side chat. */
  check(): unknown
}

export let codexUpdateState: CodexUpdateState = { status: 'idle', message: '' }
export let codexStartupUpdate: Promise<void> | undefined

export function startCodexStartupUpdate(): void {
  if (!desktopConfig.autoUpdateCodex) return
  const status = (next: CodexUpdateState): void => {
    codexUpdateState = next
    const window = settingsWindow
    if (window && !window.isDestroyed() && window.webContents.getURL() === settingsUrl()) {
      window.webContents.send('desktop-settings:codex-update-changed', next)
    }
  }
  status({ status: 'checking', message: 'Checking for a Codex CLI update through npm…' })
  codexStartupUpdate = checkCodexNpmUpdate({
    env: process.env,
    workspaceFolders: desktopConfig.profiles.filter(p => !p.wsl).flatMap(({ path, tabs }) => [path, ...tabs.flatMap((tab) => tab.launchWorktreePath ? [tab.launchWorktreePath] : [])]),
    signal: codexStartupUpdateAbort.signal,
    status,
  }).then(status, () => status({ status: 'failed', message: 'Could not prepare the Codex CLI update.' }))
}

/** Another CLI writes no event log the desktop reads, so the folder its tab runs in is the one it was started in. */
export function reportOtherCliFolder(id: string, session: PtySession, cwd: string): void {
  const generation = (sessionCwdGenerations.get(id) ?? 0) + 1
  sessionCwdGenerations.set(id, generation)
  observe(applySessionCwd(id, session, cwd, generation), 'Could not inspect the session folder')
}

// The config reader caps each project's list separately from the limit on live sessions.
// Check before preparation and again immediately before creating a persistent tab.
export class SessionCapacityError extends Error {}

export function assertSavedTabCapacity(profileId: string, count = 1): void {
  const profile = desktopConfig.profiles.find(p => p.id === profileId)
  if (!profile) return
  const pending = coldCatalogTabs(profile).length
  if (!pending) return
  const live = tabsState.tabs.filter(tab => tab.workspaceProfileId === profileId && !tab.remote && !tab.reviewer && !tab.tempReviewer)
  if (pending + live.length + count > MAX_MAX_SESSION_TABS) {
    const remaining = Math.max(0, MAX_MAX_SESSION_TABS - pending - live.length)
    if (count > 1) throw new SessionCapacityError(`This workspace has room for ${remaining} more saved tab${remaining === 1 ? '' : 's'}.`)
    throw new SessionCapacityError(`This workspace already has ${MAX_MAX_SESSION_TABS} saved tabs. Close a tab in this workspace before opening another.`)
  }
}

// A launch can precede startup restoration. Keep saved tabs before the live list becomes
// authoritative for persistence, even if the launch fails or is a temporary reviewer.
export function registerNewProfileTab(projectId: string): void {
  if (profilesWithSessionTabs.has(projectId)) return
  if (!unrestoredProfileTabs.has(projectId)) {
    const saved = desktopConfig.profiles.find(p => p.id === projectId)?.tabs
    if (saved?.length) unrestoredProfileTabs.set(projectId, [...saved])
  }
  profilesWithSessionTabs.add(projectId)
}
