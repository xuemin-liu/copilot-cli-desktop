/**
 * Closing session tabs: close order, what happens to a session worktree, and stopping every session when the
 * application shuts down.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import type { ProjectToolService } from './project-tools.js'
import { dialog } from 'electron'
import {
  type DesktopWorktreeState,
  removalIsSafe,
  worktreeCleanupPrompt,
} from './session-worktree-cleanup.js'
import type { PtySession } from './pty-session.js'
import {
  shutdownActiveReviewerSeats,
  snapshotReviewerSeats,
} from './pr-temp-reviewers.js'
import {
  type CloseIntent,
  isCatalogTab,
} from './desktop-session-catalog.js'
import type { DesktopSessionTab } from './types.js'
import { realPathNative } from './real-path.js'
import {
  isSameOrInside,
  samePath,
} from './host-path.js'
import type {
  DesktopState,
  RestoredTab,
} from './types.js'
import { linuxPulls } from './main-wsl-meetings.js'
import {
  cancelTempSeatLaunch,
  withTempSeatArea,
} from './main-pr-reviewers.js'
import {
  type CloseSummarySender,
  desktopCatalogId,
} from './main-close-summary.js'
import { desktopSessionArchive } from './main-session-catalog.js'
import {
  meetingHub,
  projectTools,
  tempReviewers,
  tieredReviews,
  wslTelemetry,
} from './main.js'
import {
  mainWindow,
  projectToolService,
  tabsState,
} from './main-variables.js'
import { reviewReservations } from './main-workflow-stores.js'
import { cancelHeldInput } from './main-tab-selection.js'
import { queueSessionClose } from './main-session-close-queue.js'
import { settleTabsStoppedForShutdown } from './main-windows.js'
import { retireAndCleanupQuotaSpawn } from './main-usage-update.js'
import {
  dormantFolderReads,
  managedTabs,
  pendingRestarts,
  queueTabTransition,
  tabTransitionQueue,
} from './main-state.js'
import { gitDiffNotesService } from './main-git-notes.js'
import { noteTurn } from './main-git-runtime.js'
import { knownReviewerSessionIds } from './main-reviewer-tasks.js'
import { snapshot } from './main-session-windows.js'
import { inputTransitionPending } from './main-session-names.js'

// The checkout owns the transition in front of Close. Ask guarded pages first, then signal
// that checkout out of band. The queued close still owns all destructive tab cleanup.
export type ToolRelease = Awaited<ReturnType<ProjectToolService['releaseSession']>>
interface WorktreeClose {
  result: Promise<DesktopState>
  prepare(session: PtySession): void
  quit(): void
  accepted?: PtySession
}
export const worktreeCloses = new Map<string, WorktreeClose>()

// Close commands keep their own per-tab queues (including early checkout cancellation).
// Reopen waits only for explicit closes requested before it, never for its own rollback.
let closeSequence = 0
export const explicitCloses = new Set<Promise<DesktopState>>()

export const provisionalCatalogTabs = new Set<string>()

export function currentCloseSequence(): number {
  return Math.max(closeSequence, desktopSessionArchive().recentCloses?.[0]?.sequence ?? 0)
}

// Match Sidebar's regularTabs before grouping. Every visible tab can anchor
// a position, even when it is not itself eligible for the close history.
export function sidebarOrder(tabs: DesktopSessionTab[]): DesktopSessionTab[] {
  return tabs.filter(tab => !tab.tempReviewer)
}

export function closeByUser(tabId: string, options: SessionCloseOptions = {}): Promise<DesktopState> {
  const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
  if (!tab || !isCatalogTab(tab, knownReviewerSessionIds)) return closeSessionTab(tabId, options)
  try { closeSequence = currentCloseSequence() + 1 }
  catch { return closeSessionTab(tabId, options) } // An unreadable archive must not prevent closing.
  const siblings = sidebarOrder(tabsState.tabs)
  const position = siblings.indexOf(tab)
  const following = siblings.slice(position + 1).map(desktopCatalogId)
  const result = closeSessionTab(tabId, { ...options, intent: { sequence: closeSequence, position, following } })
  explicitCloses.add(result)
  const settled = () => explicitCloses.delete(result)
  void result.then(settled, settled)
  return result
}

export interface SessionCloseOptions {
  /** Close only the verified live rule process. Preserve the worktree and never type into the PTY. */
  automation?: () => boolean
  intent?: CloseIntent
  /** Discard a temporary tab without archiving it. Return a saved tab to the pending list on removal. */
  failedCatalogResume?: true | RestoredTab
  summaryToken?: string
  sender?: CloseSummarySender
}

export async function closeSessionTab(tabId: string, options: SessionCloseOptions = {}): Promise<DesktopState> {
  if (options.automation && (inputTransitionPending(tabId) || !options.automation())) return snapshot()
  const previous = worktreeCloses.get(tabId)
  if (previous) return previous.result
  const session = managedTabs.get(tabId)?.session
  if (!session?.preparingWorktree && !pendingRestarts.has(tabId)) return queueSessionClose(tabId, options)

  // A veto must return to the caller without waiting for the checkout. Likewise, Quit must
  // be able to pass the reserved queue slot without waiting for an open beforeunload dialog.
  let skip!: () => void
  let fail!: (error: unknown) => void
  const skipped = new Promise<null>((resolve, reject) => { skip = () => resolve(null); fail = reject })
  let early: Promise<ToolRelease> | undefined
  let abandoned = false
  const queued = queueSessionClose(tabId, options, () => early)
  const close: WorktreeClose = {
    result: Promise.race([queued, skipped.then(() => snapshot())]),
    prepare(starting) {
      if (!starting.preparingWorktree) return
      // Restart can replace the checkout before or after the page answers.
      if (close.accepted) { starting.cancelWorktreeStart(); return }
      if (early) return
      const release = projectTools().releaseSession(tabId, false).then(finish => {
        if (abandoned) { finish?.(); return null }
        if (!finish) { skip(); return null }
        const current = managedTabs.get(tabId)?.session
        close.accepted = current ?? starting
        current?.cancelWorktreeStart()
        return finish
      }, error => { fail(error); return null })
      early = Promise.race([release, skipped.catch(() => null)])
    },
    quit() {
      // Only abandon a pending early page decision. Ordinary queued closes own their result.
      if (!early || close.accepted) return
      abandoned = true
      skip()
    },
  }
  worktreeCloses.set(tabId, close)
  try {
    if (session) close.prepare(session)
    return await close.result
  } finally {
    worktreeCloses.delete(tabId)
  }
}

/** Whether a tab still open (running or not, since it can be restarted) runs in the folder or below it, or was started there. */
export async function openTabUsesFolder(folder: string): Promise<boolean> {
  let target: string
  try { target = await realPathNative(folder) } catch { return false }
  // A dormant tab whose saved folder is still being read may resume in this one.
  await Promise.all(dormantFolderReads.values())
  const folders = [...tabsState.tabs.flatMap(tab => [tab.sessionCwd, tab.launchWorktreePath]), ...(projectToolService?.localTerminalFolders() ?? [])]
  for (const where of folders) {
    if (!where) continue
    let real: string
    try { real = await realPathNative(where) } catch { continue }
    if (isSameOrInside(real, target)) return true
  }
  return false
}

export async function askToRemoveWorktree(state: DesktopWorktreeState): Promise<boolean> {
  const window = mainWindow
  if (!window || window.isDestroyed() || !window.isVisible()) return false
  const { title, detail } = worktreeCleanupPrompt(state)
  const safe = removalIsSafe(state)
  const answer = await dialog.showMessageBox(window, {
    type: safe ? 'question' : 'warning', title, message: title, detail,
    buttons: ['Remove worktree', 'Keep worktree'], defaultId: safe ? 0 : 1, cancelId: 1, noLink: true,
  })
  return answer.response === 0
}

// Serialize only the last removal check and the launch for this checkout. A cleanup
// prompt can stay open indefinitely without blocking a reopen or another checkout.
const worktreeOperations = new Map<string, Promise<void>>()
export async function withSessionWorktree<T>(folder: string, operation: () => Promise<T>): Promise<T> {
  const path = await realPathNative(folder).catch(() => folder)
  const key = [...worktreeOperations.keys()].find(other => samePath(other, path)) ?? path
  const result = (worktreeOperations.get(key) ?? Promise.resolve()).then(operation)
  const done = result.then(() => {}, () => {})
  worktreeOperations.set(key, done)
  try { return await result }
  finally { if (worktreeOperations.get(key) === done) worktreeOperations.delete(key) }
}

/**
 * Tabs a shutdown stopped. A quit never looks at them again. An update install the app outlives (its flush failed, or the
 * installer never quit the app) leaves them stopped without the exit a stop does not report: `settleTabsStoppedForShutdown`
 * then marks them as ended, as an unload or an exit would.
 */
export const tabsStoppedForShutdown = new Set<string>()

export async function stopAllSessions(): Promise<void> {
  meetingHub.closeChatsForShutdown()
  // Each seat as it stands now: a Retry after an install the app outlived gives it a new generation, which the credential
  // cleanup below must leave alone however late it runs.
  const seatSnapshots = snapshotReviewerSeats(tempReviewers.list())
  const linuxStops = tempReviewers.list().filter(group => linuxPulls.has(group))
    .flatMap(group => [...group.requiredSeats.values()].map(cancelTempSeatLaunch))
  // Route every stop through the same per-tab queue restart/close use, so
  // this can't snapshot managedTabs out from under an in-flight restart —
  // stopping the old process it's about to replace while missing the
  // replacement it goes on to register right after, orphaning a process
  // that survives this "stop everything" call entirely. Tabs with a
  // transition already queued (but not yet in managedTabs, e.g. a restart
  // that hasn't reached managedTabs.set() yet) are included too.
  const tabIds = new Set([...managedTabs.keys(), ...tabTransitionQueue.keys()])
  for (const tabId of tabIds) {
    cancelHeldInput(tabId)
    worktreeCloses.get(tabId)?.quit()
    managedTabs.get(tabId)?.session.cancelStart()
  }
  const tabStops = [...tabIds].map((tabId) => queueTabTransition(tabId, async () => {
    cancelHeldInput(tabId)
    const managed = managedTabs.get(tabId)
    if (!managed) return
    await managed.session.stop().catch(() => {})
    // A stop can return before `exit` fires, and the listeners go next.
    retireAndCleanupQuotaSpawn(tabId, true)
    noteTurn((turns) => turns.tabClosed(tabId))
    gitDiffNotesService?.endSession(tabId)
    managed.session.removeAllListeners()
    managedTabs.delete(tabId)
    tabsStoppedForShutdown.add(tabId)
    // A stop that outlasted an install the app survived: the tab is settled now, not left stopping.
    settleTabsStoppedForShutdown()
  }))
  await Promise.all([tieredReviews.stop(), ...linuxStops, ...tabStops])
  await wslTelemetry.drain()
  // Sync any rotated Codex OAuth refresh tokens from active/starting temporary reviewers back to the user's real
  // CODEX_HOME and delete seat credentials before Desktop exits on quit or update install.
  if (seatSnapshots.length > 0) {
    await shutdownActiveReviewerSeats(seatSnapshots, reviewReservations(), undefined, withTempSeatArea)
  }
}
