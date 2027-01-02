/**
 * State snapshots sent to the renderer, session windows and their terminals, and requests the main window
 * forwards to its page.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { reviewerDocumentId } from './meeting-windows.js'
import type { PtySession } from './pty-session.js'
import { chatReviewerChoices } from './session-chat-reviewers.js'
import { sessionAttachments } from './wsl-attachments.js'
import {
  BrowserWindow,
  type IpcMainInvokeEvent,
} from 'electron'
import { windowReviewerGroups } from './strip-retention.js'
import type { DesktopSessionTab } from './types.js'
import { visibleSessionTabs } from './session-tab-machine.js'
import type {
  DesktopState,
  RestoredTab,
  SidebarView,
  TempReviewerGroupView,
} from './types.js'
import {
  sessionBrowserAllowed,
  wslBrowserAllowed,
} from './session-tools-policy.js'
import { wslInviteTarget } from './main-wsl-meetings.js'
import { meetingViews } from './main-meeting-commands.js'
import {
  activeWorkspaceRegularTabId,
  focusedDocumentReviewer,
  lastFocusedWorkspaceTab,
  recomputeGitPause,
  sessionWindows,
  windowPeek,
  windowPeeks,
} from './main-tool-windows.js'
import {
  popOutSessionTab,
  refreshMenus,
  restoreMainWindow,
} from './main-window-tray.js'
import {
  cancelCloseSummaryForSender,
  titleRequests,
} from './main-close-summary.js'
import { coldCatalogTabs } from './main-session-catalog.js'
import { effectiveHistoryModel } from './main-wsl-history-model.js'
import {
  broadcastState,
  guestMcp,
  meetingHub,
  meetingReviewers,
  sessionNavigation,
  state,
  stripRetention,
  taskWarnings,
  tempReviewers,
  tieredReviews,
  wslVersions,
} from './main.js'
import {
  automationError,
  deliveryError,
  desktopConfig,
  followupError,
  mainWindow,
  multipleDocuments,
  projectScheduleError,
  projectSchedules,
  projectToolService,
  prPostsError,
  scheduleError,
  tabsState,
  workflowError,
} from './main-variables.js'
import { automationViews } from './main-automation-launch.js'
import {
  deliveryViews,
  followupDefaultViews,
  followupViews,
  operationNotice,
} from './main-workflow-stores.js'
import {
  activeFocusedPeekTabId,
  switchingDocuments,
} from './main-document-mode.js'
import { scheduleViewsNow } from './main-send-timer.js'
import { currentScheduleLimits } from './main-settings-windows.js'
import { waitingForLauncher } from './main-windows.js'
import { desktopControl } from './main-desktop-control-start.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import { shellUrl } from './main-paths.js'
import {
  meetingDeliveryNotices,
  prPostViews,
  workflowsPaused,
  workflowViews,
} from './main-automation.js'
import { workflowNoticeWithDiscovery } from './main-review-launch.js'
import { noteWslWorktrees } from './main-session-start.js'
import { wslChatAvailability } from './main-side-chats.js'
import {
  desktopRecipient,
  desktopSendAvailability,
  keepGoingViews,
} from './main-desktop-sends.js'
import { heldRecipientRefusal } from './main-schedules.js'
import { documentActor } from './main-ipc-helpers.js'

export function requestSidebarView(change: Partial<SidebarView>): void {
  const window = mainWindow
  if (!window || window.isDestroyed()) return
  window.webContents.send('desktop:sidebar-view-request', change)
}

export function requestSessionHistory(): void {
  const window = mainWindow
  if (!window || window.isDestroyed()) return
  restoreMainWindow()
  window.webContents.send('desktop:session-history-request')
}

/**
 * The main window and document windows route both tab shortcuts by focus. A manual pop-out routes Close.
 * Only the page knows which, so a menu accelerator hands the key to it. Answers false when there is no page to ask.
 */
export function forwardTabShortcut(key: 'w' | 't', triggeredByAccelerator: boolean | undefined): boolean {
  if (!triggeredByAccelerator) return false
  const window = BrowserWindow.getFocusedWindow()
  if (!window || window.isDestroyed()) return false
  if (window !== mainWindow && ((key !== 'w' && !multipleDocuments) || !sessionWindowId(window.webContents))) return false
  window.webContents.send('desktop:tab-shortcut-request', key)
  return true
}

/**
 * Ctrl/Cmd+, from the menu while the main window has focus: the page may have a dialog open that this key must not get past,
 * so it is handed to the page as well. Answers false when the key came from the mouse, another window, or no page.
 */
export function forwardSettingsShortcut(triggeredByAccelerator: boolean | undefined): boolean {
  if (!triggeredByAccelerator) return false
  const window = BrowserWindow.getFocusedWindow()
  if (!window || window.isDestroyed() || window !== mainWindow) return false
  window.webContents.send('desktop:settings-shortcut-request')
  return true
}

export function requestNewSession(attachments: boolean): void {
  const window = mainWindow
  if (!window || window.isDestroyed()) return
  restoreMainWindow()
  window.webContents.send('desktop:new-session-request', attachments)
}

export function navigableSessionIds(): ReadonlySet<string> {
  return new Set(tabsState.tabs.filter(tab => (multipleDocuments || !sessionWindows.has(tab.id)) && !tab.tempReviewer).map(tab => tab.id))
}

// A restart can reuse both the tab ID and the saved conversation ID. Only the live
// process and its current conversation may share a renderer's unsent Chat draft.
const chatOwners = new WeakMap<PtySession, number>()
let nextChatOwner = 0

export function forgetChatOwner(session: PtySession): void {
  chatOwners.delete(session)
}

export function chatOwnerGeneration(tabId: string): number | undefined {
  const session = managedTabs.get(tabId)?.session
  if (!session) return undefined
  let generation = chatOwners.get(session)
  if (generation === undefined) {
    generation = ++nextChatOwner
    chatOwners.set(session, generation)
  }
  return generation
}

export function sessionWindowData(): { tabs: DesktopSessionTab[]; reviewerGroups: TempReviewerGroupView[] } {
  stripRetentionPass()
  return { tabs: state.tabs.map(tab => {
    const liveSession = tab.wslDistro && managedTabs.get(tab.id)?.session
    const attachments = liveSession && sessionAttachments.get(liveSession)
    if (attachments) tab = { ...tab, wslAttachmentCount: attachments.pending?.pending.length ?? 0, wslAttachmentError: !!attachments.error }
    const gitNotesReady = projectToolService?.hasGitNotesBridge(tab.id) ?? false
    const running = tab.status === 'running' || tab.status === 'approval-needed'
    const chatOwner = running && !tab.remote && !tab.sideChat && !tab.tempReviewer && !tab.reviewer
      ? chatOwnerGeneration(tab.id) : undefined
    const eligible = tab.wslDistro ? wslBrowserAllowed(tab) : sessionBrowserAllowed(tab)
    const wslCliCheck = tab.wslDistro && running && wslVersions.view(tab.id,
      desktopConfig.profiles.find(profile => profile.id === tab.workspaceProfileId)?.wsl, tab.cli ?? 'copilot')
    const invite = wslInviteTarget(tab)
    const history = tab.wslDistro && effectiveHistoryModel(tab.workspaceProfileId)
    return { ...tab, gitNotesReady,
      ...(chatOwner !== undefined ? { chatOwnerGeneration: chatOwner } : {}),
      ...(!tab.reviewer && !tab.tempReviewer && (tab.conversationOnly ?? desktopConfig.conversationOnly)
        ? { conversationOnly: true } : {}),
      ...(invite ? { wslInvite: { target: invite.target, label: invite.label } } : {}),
      ...(tab.wslDistro && !tab.cli ? { wslPromptRecipient: desktopRecipient(tab) } : {}),
      ...(tab.cli === 'codex' ? {
        terminalShellOnly: projectToolService?.codexTerminalShellOnly(tab.id) ?? false,
        terminalAccess: projectToolService?.codexTerminalAccess(tab.id) ?? (eligible && running ? 'restart' as const : 'ineligible' as const),
      } : {}),
      ...(tab.wslDistro ? {
        ...(wslCliCheck ? { wslCliCheck } : {}),
        ...(history ? { wslHistory: { title: history.title, summary: history.summary, model: history.model } } : {}),
        wslChat: wslChatAvailability(tab),
        wslSessionTools: !eligible ? 'restricted' as const : running && projectToolService?.wslToolsReady(tab.id) ? 'ready' as const : 'restart' as const,
      } : {}) }
  }), reviewerGroups: [...tempReviewers.views(), ...meetingReviewers.views()] }
}

/**
 * Before the runs are read: the hub forgets meetings past their linger time first, so the ended hidden-reviewer runs of
 * a forgotten meeting go on the same pass, and the strip's removed items are kept only while their record is.
 */
function stripRetentionPass(): void {
  meetingHub.prune()
  meetingReviewers.forgetEndedWithoutMeeting((meetingId) => meetingHub.has(meetingId))
  stripRetention.prune({
    meeting: (id) => meetingHub.has(id),
    group: (id) => tempReviewers.group(id) !== null || meetingReviewers.group(id) !== null,
  })
}

export function snapshot(windowSessionId?: string, windowData = sessionWindowData()): DesktopState {
  const navigable = navigableSessionIds()
  const tasks = workflowViews()
  const schedules = scheduleViewsNow()
  const availability = desktopSendAvailability(tasks)
  const paused = workflowsPaused()
  const automation = automationViews(state.profiles)
  return {
    ...state,
    sessionNavigation: {
      back: sessionNavigation.canMove('back', navigable),
      forward: sessionNavigation.canMove('forward', navigable),
    },
    multipleDocuments,
    poppedOutTabIds: [...sessionWindows.keys()],
    ...(windowSessionId ? { windowSessionId } : {}),
    profiles: state.profiles.map((profile) => ({ ...profile, tabs: profile.tabs.map((tab) => ({ ...tab })) })),
    ...sessionWindowChatState(windowSessionId ?? mainChatOwnerTabId(), windowData),
    recentLogs: [...state.recentLogs],
    disabledClis: desktopConfig.disabledClis,
    reopenShortcut: desktopConfig.reopenShortcut,
    newSessionPrivateOverrides: desktopConfig.browserOverrides === 'private',
    // The strip's history leaves out closed meetings the person removed; other readers use meetingViews() itself.
    meetings: stripRetention.meetings(meetingViews()),
    tieredReviews: tieredReviews.views(),
    tieredReviewDefault: desktopConfig.tieredReview,
    workflowTasks: tasks,
    taskWarnings: taskWarnings.views(tabsState.tabs),
    workflowFollowups: followupViews(),
    workflowPrPosts: prPostViews(),
    workflowPrPostsError: prPostsError,
    workflowFollowupDefaults:followupDefaultViews(),
    workflowFollowupError: followupError,
    workflowAutomaticPaused: paused || !!automation.workflowAutomation.polling?.stopped,
    ...automation,
    workflowAutomationError: automationError,
    projectSchedules: projectSchedules?.list().map(({ snapshot, text, ...row }) => ({ ...row, preview: text.slice(0, 160) })) ?? [],
    projectScheduleError: projectScheduleError ?? null,
    workflowDeliveries: deliveryViews(),
    keepGoing: keepGoingViews(),
    desktopSendAvailability: availability,
    scheduleLimits: currentScheduleLimits(),
    schedules: schedules.map(schedule => {
      if (schedule.pending?.hold !== 'target' && schedule.pending?.hold !== 'receipt') return schedule
      const reason = heldRecipientRefusal(schedule.sessionId, availability).reason
      return reason ? { ...schedule, pending: { ...schedule.pending, sendBlocked: reason } } : schedule
    }),
    scheduleError,
    workflowDeliveryError: deliveryError??(meetingDeliveryNotices.size?`${meetingDeliveryNotices.size} meeting handoff(s) are waiting: ${[...meetingDeliveryNotices.values()][0]}. Other handoffs and recovery controls remain available.`:null),
    workflowError,
    workflowNotice:workflowNoticeWithDiscovery(),
    meetingToolsUrl: guestMcp.url(),
    meetingToolsFallback: guestMcp.usesFallbackPort(),
    desktopControlAllowed: desktopControl !== null && desktopConfig.desktopControl,
    desktopControlReadyTabIds: state.tabs.filter(tab => desktopControl?.isRegistered(tab.id)).map(tab => tab.id),
    ...(desktopControl ? { desktopControl: Object.fromEntries(state.tabs.map(tab => [tab.id, desktopControl!.view(tab.id)])) } : {}),
  }
}

export function syncWorkspaceState(): void {
  state.profiles = desktopConfig.profiles.map((profile) => ({ ...profile }))
  state.activeProfileId = desktopConfig.activeProfileId
  state.maxSessionTabs = desktopConfig.maxSessionTabs
}

/** Typed text that was held back and not passed on, by session tab. This is the only copy, and stays out of saved and broadcast state. */
export const unsentInputs = new Map<string, { revision: number; text: string }>()
let unsentInputRevision = 0

export function keepUnsentInput(tabId: string, text: string): void {
  if (!tabsState.tabs.some(tab => tab.id === tabId)) return
  const earlier = unsentInputs.get(tabId)?.text
  unsentInputs.set(tabId, { revision: ++unsentInputRevision, text: earlier ? `${earlier}\n${text}` : text })
  syncTabState()
  broadcastState()
}

export function syncTabState(): void {
  noteWslWorktrees()
  for (const id of unsentInputs.keys()) if (!tabsState.tabs.some(tab => tab.id === id)) unsentInputs.delete(id)
  state.tabs = tabsState.tabs.map(tab => {
    const session = managedTabs.get(tab.id)?.session
    const unsent = unsentInputs.get(tab.id)
    const view = unsent ? { ...tab, unsentInput: unsent.revision } : { ...tab }
    if (session?.displayReady) view.displayReady = true
    if (session?.reportedActivity) view.reportedActivity = session.reportedActivity
    if (session?.screenActivity) return { ...view, screenActivity: session.screenActivity }
    return view
  })
  state.activeTabId = tabsState.activeTabId
  const active = tabsState.tabs.find((tab) => tab.id === tabsState.activeTabId)
  if (active && !active.tempReviewer) lastFocusedWorkspaceTab.set(active.workspaceProfileId, active.id)
  sessionNavigation.record(tabsState)
}

export function sessionWindowTitle(tab: DesktopSessionTab | undefined): string {
  const title = tab?.title ?? 'Session'
  const workspace = multipleDocuments && tab
    ? desktopConfig.profiles.find(profile => profile.id === tab.workspaceProfileId)?.name.trim()
    : undefined
  // Until the first prompt names a new session, its title is already the workspace name.
  const session = multipleDocuments ? title.trim() || 'Session' : title
  const caption = workspace && workspace !== session ? `${workspace} - ${session}` : session
  return `${caption} — Copilot CLI Desktop`
}

export function sessionWindowId(sender: IpcMainInvokeEvent['sender']): string | undefined {
  return [...sessionWindows].find(([, window]) => window.webContents === sender)?.[0]
}

// Ownership changes synchronously, before either renderer processes its next
// state update. Ignore stale input/resize messages from the previous terminal.
export function ownsSessionTerminal(event: IpcMainInvokeEvent, tabId: string): boolean {
  return terminalWindow(tabId)?.webContents === event.sender
}

export const terminalPullRequests = new Map<string, { id: string; sender: IpcMainInvokeEvent['sender']; controller: AbortController; current: () => boolean }>()

export function terminalPullContext(event: IpcMainInvokeEvent, tabId: string) {
  const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
  if (!tab || event.sender.isDestroyed() || !ownsSessionTerminal(event, tabId)) return null
  const profile = desktopConfig.profiles.find(candidate => candidate.id === tab.workspaceProfileId)
  if (!profile) return null
  const documentId = sessionWindowId(event.sender)
  const activeId = documentId ? focusedDocumentReviewer(documentId) ?? documentId : activeFocusedPeekTabId() ?? activeWorkspaceRegularTabId()
  if (activeId !== tabId) return null
  // Only the Desktop's chosen launch folder can establish the repository. The running CLI can report any sessionCwd.
  const eligible = !tab.remote && !profile.general && !tab.reviewer && !tab.tempReviewer && !tab.invalidWslWorktree
  const folder = eligible && !profile.wsl ? profile.path : null
  const autoWorktree = folder && tab.launchWorktree && !tab.launchWorktreePath ? tab.worktree?.path ?? null : undefined
  return { tab, profile, eligible, folder, autoWorktree, identity: JSON.stringify([profile.id, profile.path, profile.wsl, eligible, autoWorktree,
    tab.processId, tab.status, tab.launchWorktree, tab.launchWorktreePath, tab.remote, tab.wslDistro, tab.wslWorktree?.path, documentId]) }
}

export function terminalWindow(tabId: string): BrowserWindow | null {
  const tab = tabsState.tabs.find(entry => entry.id === tabId)
  if (multipleDocuments && tab?.tempReviewer) {
    const id = reviewerDocumentId(tabsState.tabs, tab.tempReviewer.hostTabId)
    return id ? sessionWindows.get(id) ?? null : mainWindow
  }
  return sessionWindows.get(tabId) ?? (multipleDocuments && tab && !tab.reviewer ? null : mainWindow)
}

export function sessionIsFocused(tabId: string): boolean {
  const window = terminalWindow(tabId)
  if (!window?.isFocused()) return false
  if (window === mainWindow) return (activeFocusedPeekTabId() ?? activeWorkspaceRegularTabId()) === tabId
  const id = sessionWindowId(window.webContents)
  return (focusedDocumentReviewer(id) ?? id) === tabId
}

export function assertSessionCommandSender(event: IpcMainInvokeEvent, tabId: string): void {
  if (multipleDocuments && event.sender !== mainWindow?.webContents && !ownsSessionTerminal(event, tabId)) {
    throw new Error('This session belongs to another window')
  }
}

export function mainChatOwnerTabId(): string | undefined {
  if (multipleDocuments) return undefined
  const { main } = visibleSessionTabs(tabsState, null, desktopConfig.activeProfileId)
  return main && !sessionWindows.has(main.id) ? main.id : undefined
}

export function sessionWindowChatState(ownerTabId: string | undefined, { tabs, reviewerGroups }: ReturnType<typeof sessionWindowData>) {
  const { otherChatGroups, shown } = windowReviewerGroups(reviewerGroups, ownerTabId, stripRetention, (id) => meetingHub.has(id))
  const owner = tabs.find(tab => tab.id === ownerTabId)
  const profile = owner && !owner.remote && !owner.sideChat && !owner.reviewer && !owner.tempReviewer
    ? desktopConfig.profiles.find(p => p.id === owner.workspaceProfileId && !p.general) : undefined
  return {
    sessionChatReviewers: profile ? chatReviewerChoices(profile, desktopConfig.reviewerEntries) : [],
    tabs: tabs.filter(tab => !tab.tempReviewer || !otherChatGroups.has(tab.tempReviewer.groupId)),
    tempReviewerGroups: shown,
    windowPeek: windowPeek(ownerTabId),
    sessionChats: ownerTabId === undefined ? [] : meetingHub.chatViews(ownerTabId),
  }
}

/** The shell's own pop-out windows load only its page and grant nothing. */
export function hardenPopoutWindow(window: BrowserWindow): void {
  // Keep the session name authoritative even when the shared HTML loads or
  // changes its document title while this session is idle.
  window.on('page-title-updated', event => event.preventDefault())
  window.on('focus', refreshMenus)
  window.setMenu(null)
  window.webContents.session.setPermissionCheckHandler(() => false)
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event, url) => { if (url !== shellUrl()) event.preventDefault() })
}

export function focusSessionWindow(window: BrowserWindow): void {
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

// Open on a creation or explicit selection, never as a side effect of a state broadcast.
// A closed or crashed document stays closed even as its CLI continues producing output.
export function openDocument(tabId: string, focus = true): void {
  const tab = tabsState.tabs.find(entry => entry.id === tabId)
  if (waitingForLauncher || !multipleDocuments || !tab || tab.tempReviewer || tab.reviewer || shuttingDown()) return
  try { popOutSessionTab(tabId, focus) }
  catch (error) { operationNotice('Could not open session window: ' + String(error)) }
}

export function destroySessionWindow(id: string): void {
  const window = sessionWindows.get(id)
  if (!window) return
  if (!window.isDestroyed()) {
    const sender = window.webContents
    cancelCloseSummaryForSender(sender)
    const actor = documentActor(sender)
    if (actor) projectToolService?.resetDocument(actor.ownerId)
  }
  projectToolService?.detachBrowserHost(window, !switchingDocuments)
  titleRequests.get(id)?.abort()
  sessionWindows.delete(id)
  windowPeeks.delete(id)
  window.destroy()
  if (!switchingDocuments) recomputeGitPause()
}

// Background restoration can turn the saved selection into a live tab while a launch
// is waiting for its process. Match the saved object, even for shared conversation IDs.
export const restoredSelections = new WeakMap<RestoredTab, string>()

export function selectionBeforeLaunch(profileId: string) {
  const profile = desktopConfig.profiles.find(p => p.id === profileId)
  return {
    profileId, activeTabId: tabsState.activeTabId, remembered: lastFocusedWorkspaceTab.get(profileId),
    saved: profile && coldCatalogTabs(profile).find(tab => tab.active),
  }
}
