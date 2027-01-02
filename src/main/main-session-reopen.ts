/**
 * Reopening sessions: previewing an agent switch, restoring a close position, reopening the last closed session,
 * resuming a WSL catalog session, publishing restored tabs, restoring meetings and resetting session transfers.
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
import type { WslLocation } from './wsl-location.js'
import {
  agentSwitchChoice,
  type AgentSwitchPreview,
} from './session-agent-switch.js'
import { settleSupersededHostDeliveries } from './workflow-meeting-journal.js'
import { writeFileAtomic } from './atomic-file.js'
import {
  readdir,
  readFile,
} from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { redactDiagnosticText } from './desktop-diagnostics.js'
import type { PtySession } from './pty-session.js'
import type { RecentClose } from './desktop-session-catalog.js'
import type { TrustScreenTracker } from './bundled-skills.js'
import {
  MEETING_ID_PATTERN,
  MEETING_STATE_FILE,
} from './meeting.js'
import { GUEST_ID_PATTERN } from './meeting-guests.js'
import type { DesktopSessionTab } from './types.js'
import {
  activateTab,
  regularTabCount,
} from './session-tab-machine.js'
import type {
  DesktopState,
  RestoredTab,
  WorkspaceProfile,
} from './types.js'
import { meetingRoot } from './main-meeting-delivery.js'
import { restoreGuestSeats } from './main-meeting-commands.js'
import { carryStandalonePeekToHost } from './main-tool-windows.js'
import {
  persistProfileTabs,
  refreshMenus,
} from './main-window-tray.js'
import { listSessionClis } from './main-other-cli.js'
import { observe } from './main-workspaces.js'
import {
  catalogWorkspace,
  coldCatalogTabs,
  desktopSessionArchive,
  openCatalogSessions,
  openNativeKey,
  recentTarget,
  reopenThrough,
} from './main-session-catalog.js'
import {
  staleSwitch,
  switchFolder,
  switchSettings,
  switchSource,
} from './main-agent-switch.js'
import {
  pendingProfileRestores,
  shuttingDown,
  unrestoredProfileTabs,
} from './main-state.js'
import {
  openDocument,
  syncTabState,
  syncWorkspaceState,
} from './main-session-windows.js'
import {
  assertSavedTabCapacity,
  holdStartingWorkspace,
  SessionCapacityError,
} from './main-session-start.js'
import {
  activateSessionTab,
  inputTransitionPending,
} from './main-session-names.js'
import {
  closeSessionTab,
  currentCloseSequence,
  explicitCloses,
  provisionalCatalogTabs,
  sidebarOrder,
} from './main-session-close.js'
import {
  checkCatalogTarget,
  prepareWslRestart,
  type WslCatalogLaunch,
} from './main-session-restart.js'
import type { LinuxTransferTarget } from './main-session-transfer.js'
import {
  broadcastState,
  guestMailbox,
  meetingHub,
  readSwitch,
  wsl,
} from './main.js'
import {
  deliveryError,
  deliveryJournal,
  desktopConfig,
  mainWindow,
  reopenQueue,
  setGuestsReady,
  setReopenQueue,
  setTabsState,
  tabsState,
} from './main-variables.js'
import {
  pendingSessionCreations,
  setPendingSessionCreations,
} from './main-session-spawn.js'
import { restartSessionTab } from './main-session-restart-run.js'
import {
  addDormantSessionTab,
  startDormantTab,
} from './main-dormant-tabs.js'
import { setAgentSwitchReview } from './main-ipc-session-tabs.js'

export let guestsReadyAt = 0

export let latestSwitchRequest = 0

export async function previewAgentSwitch(tabId: string): Promise<AgentSwitchPreview> {
  const request = ++latestSwitchRequest
  setAgentSwitchReview(undefined)
  const initial = switchSource(tabId)
  if (initial.session?.lastSessionId === null && (initial.tab.cli === 'codex' || initial.tab.cli === 'antigravity')) {
    await initial.session.refreshDiscoveredSessionId(AbortSignal.timeout(5_000)).catch(() => {})
  }
  const current = switchSource(tabId)
  if (current.session !== initial.session) throw new Error(staleSwitch)
  const folder = await switchFolder(current)
  const available = current.profile.wsl ? await wsl.forProfile(current.profile.id).call({ op: 'clis' }) : await listSessionClis()
  const { revision, transfer, turns } = await readSwitch(current, folder)
  const { tab, profile, source } = switchSource(tabId)
  if (request !== latestSwitchRequest || source !== current.source || transfer.cli !== (tab.cli ?? 'copilot')) throw new Error(staleSwitch)
  const providerModel = desktopConfig.provider.type === 'github' ? '' : desktopConfig.provider.model
  const choices = available.filter(choice => choice.cli !== transfer.cli)
    .map(choice => agentSwitchChoice(profile, choice, profile.wsl ? '' : process.env.COPILOT_MODEL || providerModel))
  const token = randomUUID()
  setAgentSwitchReview({
    token, request, tabId, source, folder, revision,
    destinations: new Map(choices.filter(choice => !choice.error).map(choice => [choice.cli, switchSettings(profile, choice.cli)])),
  })
  return { token, title: tab.title, folder: folder.cwd, transfer, turns, choices }
}


export function restoreClosePosition(tabId: string, recent?: RecentClose): void {
  if (!recent) return
  const tab = tabsState.tabs.find(item => item.id === tabId)!
  const tabs = tabsState.tabs.filter(item => item !== tab)
  const siblings = sidebarOrder(tabs)
  const next = siblings.find(other => other.catalogId && recent.following?.includes(other.catalogId)) ?? siblings[recent.position]
  if (!next) return
  tabs.splice(tabs.indexOf(next), 0, tab)
  setTabsState({ ...tabsState, tabs })
}

export function reopenLastClosedSession(): Promise<void> {
  const cutoff = currentCloseSequence()
  const ready = Promise.allSettled([...explicitCloses, reopenQueue])
  const operation = ready.then(() => reopenThrough(cutoff))
  setReopenQueue(operation.catch(() => {}))
  return operation
}

export async function resumeWslCatalogSession(id: string, profile: WorkspaceProfile, tab: RestoredTab | DesktopSessionTab,
  native: string, location: WslLocation, recent?: RecentClose): Promise<DesktopState> {
  const launch: WslCatalogLaunch = { profile, native, location: { ...location }, cwd: tab.wslWorktree?.path ?? location.root }
  const resolve = () => {
    if (shuttingDown()) throw new Error('Desktop is closing.')
    if (recent) recentTarget(recent)
    const matches = openCatalogSessions().filter(entry => entry.id === id || openNativeKey(entry) === native)
    const entry = matches[0]
    if (matches.length > 1 || (entry && openNativeKey(entry) !== native)) throw new Error('The saved conversation is ambiguous.')
    if (entry) checkCatalogTarget(entry.tab, entry.profile, launch)
    else {
      const closed = desktopSessionArchive().closed.find(row => row.id === id)
      if (!closed || catalogWorkspace(closed) !== profile || closed.cwd !== launch.cwd) throw new Error('The saved conversation changed.')
      checkCatalogTarget(closed.tab, profile, launch)
    }
    return entry
  }
  const releasePath = wsl.reservations.reserve(location.guid, launch.cwd)
  let release: (() => void) | undefined
  setPendingSessionCreations(pendingSessionCreations + 1)
  try {
    release = holdStartingWorkspace(profile.id)
    await pendingProfileRestores.get(profile.id)
    let entry = resolve()
    if (entry?.kind !== 'live') {
      // Don't publish or persist a new tab while the distribution, worktree and native store are still being verified.
      requireEnabledCli(tab.cli)
      const checked = await prepareWslRestart(entry?.tab ?? tab, profile, undefined, launch)
      launch.prepared = checked.prepared
      if (checked.worktree) launch.worktree = checked.worktree
      await pendingProfileRestores.get(profile.id)
      entry = resolve()
    }
    if (entry?.kind === 'live') {
      const current = entry.tab
      if (recent) return activateSessionTab(current.id)
      if (inputTransitionPending(current.id) || current.status === 'stopping') throw new Error('Wait for the session transition to finish.')
      if (['running', 'starting', 'approval-needed'].includes(current.status)) return activateSessionTab(current.id)
      await restartSessionTab(current.id, undefined, launch)
      return activateSessionTab(current.id)
    }
    if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new SessionCapacityError('Close a session tab to resume this conversation.')
    if (!entry) assertSavedTabCapacity(profile.id)
    const saved = entry?.tab ?? desktopSessionArchive().closed.find(row => row.id === id)!.tab
    const remaining = coldCatalogTabs(profile).filter(candidate => candidate !== saved)
    requireEnabledCli(tab.cli)
    const tabId = addDormantSessionTab(profile, { ...saved, catalogId: entry?.id ?? id }, false)
    // A saved tab can be the only record of this conversation. If a user close
    // wins the race with rollback, it must still archive that tab in Sessions.
    if (!entry) {
      restoreClosePosition(tabId, recent)
      provisionalCatalogTabs.add(tabId)
    }
    if (remaining.length) unrestoredProfileTabs.set(profile.id, remaining)
    else unrestoredProfileTabs.delete(profile.id)
    try {
      await restartSessionTab(tabId, undefined, launch)
    } catch (error) {
      await closeSessionTab(tabId, { failedCatalogResume: entry?.tab ?? true })
      throw error
    } finally { provisionalCatalogTabs.delete(tabId) }
    return activateSessionTab(tabId)
  } catch (error) {
    if (error instanceof SessionCapacityError) throw error
    throw new Error(`${error instanceof Error ? error.message : String(error)} Check ${location.name}, open the original WSL workspace to reconnect, then retry.`)
  } finally {
    setPendingSessionCreations(pendingSessionCreations - 1)
    release?.()
    releasePath()
  }
}

export function publishRestoredTabs(profile: WorkspaceProfile, tabId: string | null): void {
  if (tabId) {
    setTabsState(activateTab(tabsState, tabId))
    desktopConfig.activeProfileId = profile.id
    syncWorkspaceState()
  }
  syncTabState()
  persistProfileTabs()
  broadcastState()
  if (tabId && mainWindow?.isVisible()) openDocument(tabId, false)
  if (tabId) carryStandalonePeekToHost(profile.id, tabId)
  refreshMenus()
}

/**
 * Meetings that were open when the app closed go on: each saved session is found among the restored tabs by its Copilot
 * session id, and the tabs taking part are started, since a meeting cannot wait for each of them to be resumed.
 */
export async function restoreMeetings(): Promise<void> {
  await restoreGuestSeats()
  try {
    let entries
    try { entries = await readdir(meetingRoot(), { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !MEETING_ID_PATTERN.test(entry.name)) continue
      const folder = join(meetingRoot(), entry.name)
      let saved: unknown
      try { saved = JSON.parse(await readFile(join(folder, MEETING_STATE_FILE), 'utf8')) } catch { continue }
      const old=saved as {outstanding?:{delivery?:{id?:unknown}}[]}|null
      if(Array.isArray(old?.outstanding)&&old.outstanding.some(item=>!item?.delivery?.id)){
        const backup=join(folder,'meeting.pre-journal.json')
        if(!existsSync(backup))await writeFileAtomic(backup,JSON.stringify(saved,(_key,value:unknown)=>typeof value==='string'?redactDiagnosticText(value):value))
      }
      const transcript = await readFile(join(folder, 'transcript.md'), 'utf8').catch(() => '')
      const tabs = meetingHub.restore(saved, transcript, (sessionId) => {
        // A guest comes back with its seat, if the seat is still open and belongs to this meeting.
        if (GUEST_ID_PATTERN.test(sessionId)) {
          const seat = guestMailbox.seat(sessionId)
          return seat && seat.closed === null && seat.joined && seat.meetingId === entry.name ? { tabId: seat.id, title: `${seat.name} (guest)`, folder: null } : null
        }
        const tab = tabsState.tabs.find((candidate) => candidate.lastSessionId === sessionId && !candidate.remote && !candidate.wslDistro)
        return tab ? { tabId: tab.id, title: tab.title, folder: tab.sessionCwd ?? null } : null
      })
      if (tabs && deliveryJournal && !deliveryError) {
        const view = meetingHub.views().find((meeting) => meeting.id === entry.name)
        const hostSessionId = view ? tabsState.tabs.find((candidate) => candidate.id === view.hostTabId)?.lastSessionId : null
        if (view && hostSessionId) {
          settleSupersededHostDeliveries(deliveryJournal, {
            id: view.id,
            hostSessionId,
            round: view.round,
            stage: view.stage,
            pauseReason: view.pauseReason,
            outstandingHostDeliveryId: meetingHub.outstandingHostDeliveryId(view.id),
          })
        }
      }
      for (const tabId of tabs ?? []) if (!GUEST_ID_PATTERN.test(tabId)) observe(startDormantTab(tabId), 'Could not start a session of a restored meeting')
    }
  } finally {
    setGuestsReady(true)
    guestsReadyAt = Date.now()
    guestMailbox.closeEnded((id) => meetingHub.isOpen(id))
    broadcastState()
  }
}

export let transferGrants = new WeakMap<PtySession, {
  linux?: LinuxTransferTarget
  digest: string
  sessionId: string | null
  trust: TrustScreenTracker | null
}>()

export function resetSessionTransfers(): void {
  transferGrants = new WeakMap()
  setAgentSwitchReview(undefined)
  latestSwitchRequest++
}
