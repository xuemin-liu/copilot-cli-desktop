/**
 * Shared state of the main process that code in several areas reads: shortcuts and other constants, window and
 * service handles, the collections that track tabs, sessions and pending work, and WSL folder activity.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { projectActivity } from './git-branch.js'
import type { PtySession } from './pty-session.js'
import { linuxFoldersOverlap } from './wsl-worktree-workspace.js'
import type {
  DesktopState,
  RestoredTab,
} from './types.js'
import { showNotification } from './main-window-tray.js'
import { titleRequests } from './main-close-summary.js'
import {
  writeAppLog,
} from './main.js'
import {
  desktopConfig,
  explicitQuitRequested,
  migrationService,
  quittingAllSessions,
  tabsState,
} from './main-variables.js'
import { installInProgress } from './main-ipc-settings.js'
import { wslSessionWorktrees } from './main-session-start.js'

export const GLOBAL_TOGGLE_SHORTCUT = 'CommandOrControl+Alt+H'

// Turns desktop control off everywhere; registered only while it is on in a session.
export const DESKTOP_STOP_SHORTCUT = 'Control+Alt+Shift+X'
export const DESKTOP_STOP_SHORTCUT_LABEL = 'Ctrl+Alt+Shift+X'

export const COPILOT_RESOLUTION_REFRESH_DELAYS_MS = [10_000, 60_000, 5 * 60_000] as const

export const sessionOutputSequences = new Map<string, number>()

export class FallbackDestinationChangedError extends Error {}

interface ManagedTab {
  session: PtySession
}

export const managedTabs = new Map<string, ManagedTab>()
// An explicit Unload freezes the mounted terminal. Resume reuses the tab ID with a new PTY.
export const unloadingSessions = new WeakSet<PtySession>()
// An unloaded profile is not an empty profile. Keep saved entries until their
// replacement process starts successfully, including across failed attempts.
export const profilesWithSessionTabs = new Set<string>()
export const unrestoredProfileTabs = new Map<string, RestoredTab[]>()

/** Per dormant tab: the read of the folder its saved session started in, until it settles. Until then the tab may still
 * resume in any worktree, so nothing may treat that worktree as unused. */
export const dormantFolderReads = new Map<string, Promise<void>>()
/** Per tab: the number of the latest cwd event, so an older inspection that finishes later cannot overwrite a newer one. */
export const sessionCwdGenerations = new Map<string, number>()
/** Per tab: the git directory of the worktree it runs in, so its HEAD can be read again when the branch changes. */
export const sessionWorktreeGitDirs = new Map<string, string>()
export const WORKTREE_BRANCH_POLL_MS = 5_000
/** How often tab titles and Copilot session names are compared; Copilot has no event for a name. */
export const SESSION_NAME_POLL_MS = 3_000

/**
 * Whether a session may be changing files that a discard in this WSL workspace's Git panel could touch. The panel
 * covers the workspace's folder and the worktrees its sessions run in, and another workspace of the same distribution
 * can be open on one of those folders (a worktree opened as a workspace of its own, or the project above this one).
 * So every WSL tab of the distribution counts whose folder is the same as one of this workspace's, inside it or
 * around it. A tab's folder is the worktree saved with it even before Linux confirmed it: the cautious reading.
 */
export function wslFolderActivity(profileId: string): boolean {
  const target = desktopConfig.profiles.find(profile => profile.id === profileId)?.wsl
  if (!target) return projectActivity(tabsState.tabs, profileId, Date.now()).busy
  const mine = [target.root, ...wslSessionWorktrees(profileId)]
  const related = tabsState.tabs.filter(tab => {
    if (tab.workspaceProfileId === profileId) return true
    const other = desktopConfig.profiles.find(profile => profile.id === tab.workspaceProfileId)?.wsl
    if (!other || other.guid !== target.guid) return false
    const folder = tab.wslWorktree?.path ?? other.root
    return mine.some(root => linuxFoldersOverlap(folder, root))
  })
  return projectActivity(related.map(tab => ({ ...tab, workspaceProfileId: profileId })), profileId, Date.now()).busy
}

export function reportWslCleanup(message: string): void {
  void writeAppLog(message).catch(() => {})
  try { showNotification('WSL worktree', message) } catch { /* The log still contains the result. */ }
}

// Serializes every operation that stops/replaces/removes a tab's managed
// session (restart, close, and the global stop-all used by quit/update
// install) against every other one on the *same* tab. Restart alone is
// reachable from several entry points at once (the tab button, the app menu
// accelerator, the tray menu, direct IPC); close can race a restart that's
// already in flight; and a global shutdown can race either one. Without this,
// two such operations can both capture the same managed session, and
// whichever finishes last either orphans a live, untracked Copilot PTY (a
// second restart, or a shutdown snapshot taken before a restart's
// replacement is registered), or resets managedTabs for a tab another
// operation already deleted from tabsState — a replacement process nothing
// can ever reach again.
//
// A caller queued behind another one simply waits for it to settle (success
// or failure, via the leading .catch(() => {})) before running, rather than
// being rejected outright — closing a tab mid-restart should work once the
// restart finishes, not fail and strand the user's click.
export const tabTransitionQueue = new Map<string, Promise<unknown>>()

export function queueTabTransition<T>(tabId: string, fn: () => Promise<T>): Promise<T> {
  titleRequests.get(tabId)?.abort()
  const previous = tabTransitionQueue.get(tabId) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(fn)
  tabTransitionQueue.set(tabId, next)
  void next.catch(() => {}).finally(() => {
    if (tabTransitionQueue.get(tabId) === next) tabTransitionQueue.delete(tabId)
  })
  return next
}

/** True once a global shutdown (quit or update install) has started stopping
 * every session — checked before *admitting* a new restart so shutdown can't
 * be raced by one that slips into the per-tab queue just ahead of it (a
 * pointless spawn immediately followed by stopAllSessions killing it). */
export function shuttingDown(): boolean {
  return installInProgress || quittingAllSessions || explicitQuitRequested || migrationService?.exclusive === true
}

/** The in-flight restart promise for a tab, if any. A rapid double-click (two
 * `click` events before the first restart has changed the tab's status), or
 * the same restart being triggered again from the menu/tray/IPC while one is
 * already running, must not both be admitted to tabTransitionQueue: the
 * second would run right after the first finishes and immediately stop the
 * replacement PTY the first just started, causing a pointless second restart
 * (and another chance to lose continuity). restartSessionTab() returns this
 * same promise to every caller instead of queueing a second one — unlike
 * Close, which still needs to run once the restart it's queued behind
 * finishes, a second Restart on the same tab is redundant with the first. */
export const pendingRestarts = new Map<string, Promise<DesktopState>>()
export const pendingProfileRestores = new Map<string, Promise<void>>()
export const pendingForks = new Map<string, Promise<DesktopState>>()
