import { DisabledClis } from './disabled-clis.js'
import { insertIntoPrompt } from './prompt-insert.js'
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import type { FormEvent, JSX } from 'react'
import { MessageCircle } from 'lucide-react'
import type { DesktopSessionTab, DesktopState, FanOutResult, SessionHistoryEntry, SessionWorktreeInfo } from '../main/types.js'
import type { WslFanOutRequest } from '../main/types.js'
import { WslFanOutReport, prefillWslAttempt, type WslFanOutReportData } from './components/WslFanOutReport.js'
import { DiagnosticsView } from './components/DiagnosticsView.js'
import { useRecentSessions } from './components/RecentSessionsDialog.js'
import { Sidebar } from './components/Sidebar.js'
import { SessionArrowIcon } from './components/Icons.js'
import { SessionWorkspace } from './components/SessionWorkspace.js'
import { ImportedSessions } from './components/ImportedContext.js'
import { SessionTransferPanel } from './components/SessionTransferPanel.js'
import type { SessionTransfer } from '../main/session-transfer-format.js'
import { SessionWindow } from './components/SessionWindow.js'
import { ManualReviewProvider } from './components/ManualReview.js'
import { TERMINAL_PULL_PREVIEW_MODAL } from './terminal-pr-preview-events.js'
import { SessionHistoryDialog } from './components/SessionHistoryDialog.js'
import { CloseSessionDialog } from './components/CloseSessionDialog.js'
import { SkillPacksDialog } from './components/SkillPacksDialog.js'
import { SwitchAgentDialog, SwitchHistoryDialog, type CompletedSwitch } from './components/SwitchAgentDialog.js'
import { CloseChatDialog, DetachedSessionChatDock, SessionChatPanel, SESSION_CHAT_TOOL_ID } from './components/SessionChatPanel.js'
import { flushGitDrafts } from './git-drafts.js'
import { flushTerminalHandoff } from './tool-terminal-handoff.js'
import { ToolPanelWorkspace } from './components/ToolPanelWorkspace.js'
import { latestToolsState, panelTabs, panelButtonLabel, type ToolsAction } from '../main/tool-tabs.js'
import { readToolDockPreferences } from './tool-dock-state.js'
import { OperationError } from './components/OperationError.js'
import { MeetingStrip, type StripDock } from './components/MeetingStrip.js'
import { regularTabCount, resolvePeekHostAndTab, visibleSessionTabs } from '../main/session-tab-machine.js'
import { activeWorkspaceRegularTab, applyPeekReviewerRequest, clearPeekForActivatedTab, resolveCloseShortcutAction, sessionPaneTabs } from './peek-state.js'
import { errorMessage } from './errors.js'
import { canOpenSessionTab, desktopViewMode } from './desktop-view-state.js'
import { MAX_SESSION_TITLE_CHARS, newSessionStartIn, offersExistingWorktrees, worktreeNamePrefix } from '../main/session-name.js'
import { AUTO_CLI, defaultSessionCli, disabledCliReason, SESSION_CLIS, OTHER_CLI_UPDATES, OTHER_CLIS, otherCliLaunchKey, sessionCliLabel, type CliChoice, type OtherCli, type SessionCli, type SessionCliChoice } from '../main/session-cli.js'
import { autoCliText, useAutoCli } from './auto-cli-choice.js'
import { emptyCliQuotasState, type CliQuotasState } from '../main/cli-quota-types.js'
import { isSideChatOtherCli, otherCliSideChatWarning } from '../main/side-chat.js'
import { isShortcutModifier, isWindows } from './platform.js'
import { WslFiles } from './components/WslFiles.js'
import { WslPicker } from './components/WslPicker.js'
import { useWorkspaceClone } from './components/WorkspaceClone.js'
import { workspaceIdentity, workspaceLabel, type WslDistribution } from '../main/wsl-location.js'
import { isNewTabKey, isReopenKey, tabShortcutOwner } from './tab-shortcuts.js'
import {
  bindChatTabSelection, canOpenSessionChat, chatDraftOwner, chatDraftReducer, chatTabSelected, closeChatTab,
  dockToggleSendsTools, draftForChat, openChatTab, ownsChatTab, pruneChatTabs, replayPendingDockShow,
  setChatTabVisible, type ChatTabs, type ChatToolsInfo,
} from './session-chat-tabs.js'
import { buildSessionClosePromptContext, type SessionCloseOptions, type SessionCloseSource } from './session-close-confirm.js'
import type { CloseSummaryPreview } from '../main/session-close-summary.js'

interface CloseConfirmDialogState {
  requestId: number
  tabId: string
  source: SessionCloseSource
  pending: boolean
  error: string | null
  summaryRequestId: string | null
  summary?: CloseSummaryPreview | null
}

const SESSION_TERMINAL_INPUT = ':is(.session-pane-focused, .project-dock-main > .session-window) .xterm-helper-textarea'

function cancelCloseSummary(requestId: string | null): void {
  if (requestId) void window.copilotDesktop.cancelCloseSummary(requestId).catch(() => {})
}

function restoreCloseDialogFocus(target: { tabId: string; source: SessionCloseSource }): void {
  const escapedId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(target.tabId)
    : target.tabId.replace(/["\\]/g, '\\$&')
  const primary = target.source === 'sidebar'
    ? document.querySelector<HTMLElement>(`button[data-session-actions-toggle-id="${escapedId}"]`)
    : target.source === 'window'
      ? document.querySelector<HTMLElement>(`:is(.session-pane-visible, .session-window) button[data-close-session-id="${escapedId}"]`)
      : document.querySelector<HTMLElement>(`.session-pane-visible button[data-close-session-id="${escapedId}"]`)
  const fallback = document.querySelector<HTMLElement>(SESSION_TERMINAL_INPUT)
  const element = primary && !primary.hasAttribute('disabled') && primary.getClientRects().length > 0
    ? primary
    : fallback
  element?.focus()
}

const EMPTY_STATE: DesktopState = {
  desktopVersion: 'unknown',
  resolution: null,
  profiles: [],
  activeProfileId: null,
  tabs: [],
  activeTabId: null,
  maxSessionTabs: 20,
  recentLogs: [],
  error: null,
}

type InputDialog =
  | { kind: 'rename'; tabId: string; value: string; pending: boolean; error: string | null }
  | { kind: 'remote'; workspace: string; location: string; value: string; pending: boolean; error: string | null }
  | { kind: 'fork'; tabId: string; cli?: OtherCli; value: string; sourceSessionId: string; pending: boolean; error: string | null }
  | { kind: 'fan-out'; profileId: string; wsl?: WslFanOutRequest; stopping?: boolean; value: string; count: number; pending: boolean; error: string | null }
  | { kind: 'add-workspace'; mode: 'project' | 'general' | 'wsl' | 'clone'; distro?: WslDistribution | undefined; value: string; pending: boolean; error: string | null }
  /** Names a session before it starts; `profileId` null means the active project. */
  | { kind: 'new-session'; profileId: string | null; attachments: boolean; value: string; pending: boolean; error: string | null
      explicitCli?: boolean
      /** Keep the normal launch draft while reviewing a transfer for this workspace. */
      importReview?: { data: SessionTransfer; profileId: string } | null
      /** Whether this session starts in its own worktree; null until changed, which means the project's setting. */
      worktree: boolean | null
      /** An existing worktree of the project to start in instead; null for the project folder or a new worktree. */
      worktreePath: string | null
      /** Whether its browser uses the shared Local Overrides; null until changed, which means the Settings default. */
      sharedOverrides: boolean | null
      /** The CLI the tab runs. */
      cli: CliChoice }

export function App(): JSX.Element {
  const [snapshot, setState] = useState<DesktopState>(EMPTY_STATE)
  const documentTab = snapshot.multipleDocuments && snapshot.windowSessionId
    ? snapshot.tabs.find(tab => tab.id === snapshot.windowSessionId) : undefined
  const documentTools = Boolean(documentTab && !documentTab.remote && !documentTab.sideChat)
  // Scope the panel and its prompt target to this window, independent of the launcher's selection.
  const state = documentTab ? { ...snapshot, activeProfileId: documentTab.workspaceProfileId, activeTabId: documentTab.id,
    poppedOutTabIds: (snapshot.poppedOutTabIds ?? []).filter(id => id !== documentTab.id) } : snapshot
  const separateIds = state.multipleDocuments && !state.windowSessionId
    ? state.tabs.filter(tab => !tab.tempReviewer && !tab.reviewer).map(tab => tab.id) : state.poppedOutTabIds
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem('sidebar-collapsed') === 'true')
  const [sidebarProjectsOpen, setSidebarProjectsOpen] = useState(false)
  const [cliQuotas, setCliQuotas] = useState<CliQuotasState>(() => emptyCliQuotasState(true))
  useEffect(() => {
    let active = true
    void window.copilotDesktop.getCliQuotas?.().then((next) => { if (active && next) setCliQuotas(next) }).catch(() => {})
    const off = window.copilotDesktop.onCliQuotasChanged?.((next) => { if (active && next) setCliQuotas(next) })
    return () => { active = false; off?.() }
  }, [])
  const handleRefreshCliQuota = useCallback((cli: SessionCli, guid?: string): void => {
    void window.copilotDesktop.refreshCliQuotas?.(cli, guid).then((next) => { if (next) setCliQuotas(next) }).catch(() => {})
  }, [])
  const [inputDialog, setInputDialog] = useState<InputDialog | null>(null)
  const cloning = inputDialog?.kind === 'add-workspace' && inputDialog.mode === 'clone'
  const clone = useWorkspaceClone(cloning, () => setInputDialog(null), isWindows)
  const [fileTarget, setFileTarget] = useState<import('../main/wsl-attachments.js').FileTarget | null>(null)
  const pickingImport = useRef(false)
  const [importNotice, setImportNotice] = useState<string | null>(null)
  const [switchSourceId, setSwitchSourceId] = useState<string | null>(null)
  const [agentSwitch, setAgentSwitch] = useState<(CompletedSwitch & { sourceId: string; showHistory?: boolean }) | null>(null)
  const [history, setHistory] = useState<{ entries: SessionHistoryEntry[] | null; loadError: string | null; pendingSessionId: string | null; openError: string | null } | null>(null)
  const historyRequest = useRef<{ opening: boolean } | null>(null)
  const [closeConfirm, setCloseConfirm] = useState<CloseConfirmDialogState | null>(null)
  const closeConfirmRef = useRef<CloseConfirmDialogState | null>(null)
  closeConfirmRef.current = closeConfirm
  const pendingCloseFocusRef = useRef<{ tabId: string; source: SessionCloseSource } | null>(null)
  const nextCloseRequestId = useRef(1)
  const [tools, setTools] = useReducer(latestToolsState, { sequence: 0, global: { browserProfileId: '', overrides: 'shared', tabs: [] }, projects: [], connections: [] })
  const toolsProject = tools.projects.find(project => project.profileId === state.activeProfileId)
  const globalToolTabs = state.windowSessionId || toolsProject?.documentPanel ? [] : tools.global.tabs
  const projectPanel = toolsProject && { ...toolsProject, tabs: panelTabs(toolsProject, globalToolTabs) }
  const toolSelection = toolsProject?.selectionRevision ?? 0
  // Each main session keeps its own Chat tab while another session is in front.
  const [chatTabs, setChatTabs] = useState<ChatTabs>({})
  const [chatDrafts, updateDraft] = useReducer(chatDraftReducer, {})
  const hasDrafts = Object.keys(chatDrafts).length > 0
  // Only the current composer may consume a click. A new conversation can reuse the same tab.
  const [chatFocus, setChatFocus] = useState<{ owner: string; count: number } | null>(null)
  const chatOwner = state.windowSessionId
    ? state.tabs.find(tab => tab.id === state.windowSessionId)
    : visibleSessionTabs(state, null, state.activeProfileId).main
  const chatOwnerId = chatOwner && ownsChatTab(chatOwner.id, state.windowSessionId, state.poppedOutTabIds, state.multipleDocuments)
    ? chatOwner.id : null
  const chat = state.sessionChats?.find(view => view.ownerTabId === chatOwnerId)
  const draftOwner = chatOwnerId && chatOwner ? chatDraftOwner(chatOwner) : null
  const draft = draftOwner ? draftForChat(chatDrafts[draftOwner], chat) : undefined
  const currentChatTab = chatOwnerId ? chatTabs[chatOwnerId] ?? null : null
  const hasDockedTools = projectPanel?.tabs.some(tab => !tab.detached)
  // Main sends a session switch's tools before its state: another session's tools say nothing about this session's Chat.
  const toolsMatchChatOwner = Boolean(toolsProject && chatOwner && toolsProject.ownerId === (chatOwner.browserProfileId ?? chatOwner.id))
  const chatToolsSkewed = Boolean(toolsProject && currentChatTab) && !toolsMatchChatOwner
  // Each session's last own tools info, used while the tools shown belong to another session (or are still loading).
  const lastChatTools = useRef<Record<string, ChatToolsInfo>>({})
  let chatTools: ChatToolsInfo | null = null
  if (chatOwnerId) {
    if (toolsMatchChatOwner) {
      chatTools = { selection: toolSelection, hasDockedTools: Boolean(hasDockedTools) }
      lastChatTools.current[chatOwnerId] = chatTools
    } else chatTools = lastChatTools.current[chatOwnerId] ?? null
  }
  // Even reselecting the same tool takes over. Chat takes over again when it is the last docked tab.
  const chatSelected = chatTabSelected(currentChatTab ?? undefined, chatTools)
  const chatVisible = chatSelected && currentChatTab?.visible === true
  const dockOpen = chatSelected ? chatVisible : Boolean(projectPanel?.visible)
  const gitOpen = dockOpen && !chatSelected && projectPanel?.tabs.find(tab => tab.id === projectPanel.activeId)?.kind === 'git'
  const toolsLabel = currentChatTab ? (dockOpen ? 'Hide tabs' : 'Show tabs') : panelButtonLabel(projectPanel)
  const canStartChat = (tab: DesktopSessionTab): boolean =>
    !tab.remote && !tab.sideChat && !tab.tempReviewer && !tab.reviewer &&
    (tab.status === 'running' || tab.status === 'approval-needed') &&
    state.profiles.some(profile => profile.id === tab.workspaceProfileId && !profile.general &&
      (profile.wsl ? Boolean(tab.wslChat && 'target' in tab.wslChat) : !tab.wslDistro))
  const showChat = (focusComposer = false): void => {
    if (!chatOwnerId) return
    if ((!state.windowSessionId || documentTools) && toolsMatchChatOwner && !chatSelected && projectPanel?.visible) {
      const folder = projectPanel.tabs.find(tab => tab.kind === 'folder' && tab.id === projectPanel.activeId)
      if (folder) {
        // Chat lives in the renderer, so the dock's saved selection still points at Folder.
        void window.copilotDesktop.toolsAction(projectPanel.profileId, {
          type: 'cancel-folder-open', id: folder.id, expectedOwnerId: projectPanel.ownerId ?? null,
        }).catch(() => { /* The folder may no longer be selected when this reaches main. */ })
      }
    }
    // Until this session's own tools arrive, Chat stays selected and takes the stamp they bring.
    const ownerId = chatOwnerId, selectedAfter = toolsMatchChatOwner ? toolSelection : null
    setChatTabs(current => openChatTab(current, ownerId, selectedAfter))
    if (focusComposer && draftOwner) {
      setChatFocus(current => ({ owner: draftOwner, count: (current?.owner === draftOwner ? current.count : 0) + 1 }))
    }
  }
  const focusAfterChatClose = useRef(false)
  const [chatClose, setChatClose] = useState<{ ownerId: string; chatId: string; draftOwner: string | null } | null>(null)
  const finishChatClose = useCallback((ownerId: string): void => {
    setChatClose(null)
    focusAfterChatClose.current = true
    if (draftOwner) updateDraft({ type: 'close', owner: draftOwner })
    setChatTabs(current => closeChatTab(current, ownerId))
  }, [draftOwner])
  useLayoutEffect(() => {
    if (currentChatTab || !focusAfterChatClose.current) return
    focusAfterChatClose.current = false
    const visible = (selector: string): HTMLElement | undefined =>
      [...document.querySelectorAll<HTMLElement>(selector)].find(element => element.getClientRects().length > 0)
    const target = visible('.workspace-tools [role="tab"][aria-selected="true"]')
      ?? visible(SESSION_TERMINAL_INPUT) ?? visible('.session-chat-toggle')
    target?.focus()
  }, [currentChatTab])
  const sendChatDraft = async (form: HTMLFormElement): Promise<void> => {
    const submitted = draft?.message
    if (!draftOwner || chatOwner?.chatOwnerGeneration === undefined || !submitted || draft.pending) return
    const text = submitted.text.trim()
    const wslTarget = chatOwner.wslChat && 'target' in chatOwner.wslChat ? chatOwner.wslChat.target : undefined
    const action = chat && chat.stage !== 'closed'
      ? { type: 'send' as const, chatId: chat.id, round: chat.round, text }
      : { type: 'start' as const, startId: crypto.randomUUID(), ownerGeneration: chatOwner.chatOwnerGeneration,
        text, ...(draft.reviewer ? { reviewerKey: draft.reviewer.key } : {}), ...(wslTarget ? { wslTarget } : {}) }
    updateDraft({ type: 'submit', owner: draftOwner, submitted, startId: action.type === 'start' ? action.startId : null })
    let success = false
    try {
      const attachment = submitted.image ? { image: new Uint8Array(await submitted.image.arrayBuffer()) } : {}
      // Reading a pasted file can outlive the composer. Do not start a new chat from an unmounted form.
      if (!form.isConnected) return
      await window.copilotDesktop.sessionChatAction(chatOwner.id, { ...action, ...attachment })
      success = true
    } finally {
      updateDraft({ type: 'settle', owner: draftOwner, submitted, success })
    }
  }
  const chatControl = chatOwnerId && chatOwner && canOpenSessionChat(canStartChat(chatOwner), chat, Boolean(draft?.message)) ? (
    <button type="button" aria-expanded={chatVisible} aria-label="Open session chat"
      className="icon-button session-chat-toggle" title="Open session chat"
      aria-controls={currentChatTab ? `tool-content-${SESSION_CHAT_TOOL_ID}` : undefined} onClick={() => showChat(true)}>
      <MessageCircle size={16} aria-hidden="true" focusable="false" />
    </button>
  ) : null
  const chatPanel = currentChatTab && chatOwner ? (
    <SessionChatPanel draft={draft?.message?.text ?? ''} busy={Boolean(draft?.pending)} canEdit={draftOwner !== null}
      reviewers={state.sessionChatReviewers ?? []} reviewerKey={draft?.reviewer?.key ?? ''}
      selectReviewer={key => { if (draftOwner) updateDraft({ type: 'reviewer', owner: draftOwner, chat, key }) }}
      image={draft?.message?.image} wsl={!!chatOwner.wslDistro}
      setImage={image => { if (draftOwner) updateDraft({ type: 'image', owner: draftOwner, chat, image }) }}
      setDraft={text => { if (draftOwner) updateDraft({ type: 'edit', owner: draftOwner, chat, text }) }}
      onClear={() => { if (draftOwner) updateDraft({ type: 'clear', owner: draftOwner }) }}
      onSend={sendChatDraft} key={draftOwner ?? chatOwner.id} tabId={chatOwner.id} title={chatOwner.title} chat={chat}
      group={state.tempReviewerGroups?.find(group => group.sessionChat && group.meetingId === chat?.id)}
      canStart={canStartChat(chatOwner)} active={chatVisible} focusRequest={chatFocus?.owner === draftOwner ? chatFocus.count : 0} />
  ) : null
  useEffect(() => {
    setChatFocus(current => current && current.owner !== draftOwner ? null : current)
    focusAfterChatClose.current = false
    if (pendingDockShow.current !== chatOwnerId) pendingDockShow.current = null
  }, [chatOwnerId, draftOwner])
  useEffect(() => {
    if (chatOwnerId && toolsMatchChatOwner) setChatTabs(current => bindChatTabSelection(current, chatOwnerId, toolSelection))
  }, [chatOwnerId, toolsMatchChatOwner, toolSelection])
  // A closed session's Chat tab goes; so does a popped-out one's here, as its own window keeps its own Chat tab.
  useLayoutEffect(() => {
    const owned = snapshot.tabs.filter(tab => ownsChatTab(tab.id, snapshot.windowSessionId, snapshot.poppedOutTabIds, snapshot.multipleDocuments))
    const live = new Set(owned.map(tab => tab.id))
    setChatTabs(current => pruneChatTabs(current, live))
    if (hasDrafts) updateDraft({ type: 'sync', live: new Set(owned.map(chatDraftOwner).filter(key => key !== null)), owner: draftOwner, chat })
    for (const id of Object.keys(lastChatTools.current)) if (!live.has(id)) delete lastChatTools.current[id]
  }, [snapshot.tabs, snapshot.poppedOutTabIds, snapshot.windowSessionId, snapshot.multipleDocuments, hasDrafts, draftOwner, chat])
  const [packSource, setPackSource] = useState<DesktopSessionTab | null>(null)
  const packTab = packSource && state.tabs.find(tab => tab.id === packSource.id && tab.cli === packSource.cli
    && tab.workspaceProfileId === packSource.workspaceProfileId && tab.wslDistro === packSource.wslDistro
    && (state.windowSessionId ? tab.id === state.windowSessionId : !separateIds?.includes(tab.id)))
  useEffect(() => { if (packSource && !packTab) setPackSource(null) }, [packSource, packTab])
  const packDialog = packTab && <SkillPacksDialog tab={packTab} close={() => setPackSource(null)} />
  const anyModalOpenRef = useRef(false)
  const [pullPreviewTab, setPullPreviewTab] = useState<string | null>(null)
  useEffect(() => {
    const changed = (event: Event) => {
      const { tabId, open } = (event as CustomEvent<{ tabId: string; open: boolean }>).detail
      if (open) anyModalOpenRef.current = true
      setPullPreviewTab(current => open ? tabId : current === tabId ? null : current)
    }
    window.addEventListener(TERMINAL_PULL_PREVIEW_MODAL, changed)
    return () => window.removeEventListener(TERMINAL_PULL_PREVIEW_MODAL, changed)
  }, [])
  const otherModalOpen = Boolean(packTab) || fileTarget !== null || inputDialog !== null || history !== null || closeConfirm !== null
    || chatClose !== null || switchSourceId !== null || agentSwitch?.showHistory === true || pullPreviewTab !== null
  /** A main-window dialog is open: the session and Settings shortcuts wait until it closes. The close dialog's ref is set
   * as it opens, before the render that updates `anyModalOpenRef`. */
  const shortcutsBlocked = useCallback(() => anyModalOpenRef.current || closeConfirmRef.current !== null, [])
  const closeChat = useCallback((): void => {
    if (!chatOwnerId || !currentChatTab || shortcutsBlocked()) return
    if (!chat || chat.stage === 'closed') return finishChatClose(chatOwnerId)
    anyModalOpenRef.current = true
    setChatClose({ ownerId: chatOwnerId, chatId: chat.id, draftOwner })
  }, [chatOwnerId, currentChatTab, chat, draftOwner, shortcutsBlocked, finishChatClose])
  const closingChat = chatClose && currentChatTab && chatClose.ownerId === chatOwnerId && chatClose.chatId === chat?.id
    && chatClose.draftOwner === draftOwner
  useLayoutEffect(() => {
    if (chatClose && !closingChat) setChatClose(null)
  }, [chatClose, closingChat])
  const chatCloseDialog = closingChat && (
    <CloseChatDialog chat={chat} hasDraft={Boolean(draft?.message)}
      onCancel={() => setChatClose(null)} onKeepRunning={() => finishChatClose(chatClose.ownerId)}
      onStopAndClose={() => {
        if (draftOwner) updateDraft({ type: 'discard', owner: draftOwner })
        finishChatClose(chatClose.ownerId)
      }} />
  )
  const previousDockOpen = useRef(dockOpen)
  useLayoutEffect(() => {
    const closing = previousDockOpen.current && !dockOpen
    previousDockOpen.current = dockOpen
    if (!closing) return
    const frame = requestAnimationFrame(() => document.querySelector<HTMLElement>(SESSION_TERMINAL_INPUT)?.focus())
    return () => cancelAnimationFrame(frame)
  }, [dockOpen])
  useEffect(() => window.copilotDesktop.onToolsChanged(next => { if (next) setTools(next) }), [])
  useEffect(() => {
    if (!state.activeProfileId || (state.windowSessionId && !documentTools)) return
    void window.copilotDesktop.toolsState(readToolDockPreferences(localStorage).width).then(setTools).catch(error => setOperationError(errorMessage(error)))
  }, [state.activeProfileId, state.windowSessionId, state.multipleDocuments, documentTools])
  useEffect(() => {
    if (documentTools || !state.windowSessionId) return window.copilotDesktop.onToolWindowNotice(setOperationError)
  }, [documentTools, state.windowSessionId])
  useEffect(() => window.copilotDesktop.onToolWindowFlush(id => {
    const transfers = tools.projects.flatMap(project => project.tabs.filter(tab => tab.ownerId && !tab.detached)
      .map(tab => tab.kind === 'git' ? flushGitDrafts(tab.id) : flushTerminalHandoff(tab.id)))
    void Promise.all(transfers).then(() => window.copilotDesktop.toolWindowFlushed(id)).catch(() => {})
  }), [tools])
  // A Show tabs click made on Chat while this session's own tools were not here yet: decided once they are.
  const pendingDockShow = useRef<string | null>(null)
  const actOnTools = useCallback((profileId: string, action: ToolsAction, applied?: () => void): void => {
    if (action.type === 'visible' && profileId === state.activeProfileId) {
      if (chatOwnerId) setChatTabs(current => setChatTabVisible(current, chatOwnerId, action.visible))
      pendingDockShow.current = action.visible && chatSelected && chatToolsSkewed ? chatOwnerId : null
      if (!dockToggleSendsTools({ chatSelected, toolsSkewed: chatToolsSkewed, panelVisible: Boolean(toolsProject?.visible),
        hasDockedTools: Boolean(hasDockedTools), visible: action.visible })) return
    }
    // The tools shown may still be another session's: the click is for the session in front, and main refuses it if
    // that session is no longer in front there.
    const expectedOwnerId = action.type === 'visible' && profileId === state.activeProfileId && chatToolsSkewed && chatOwner
      ? chatOwner.browserProfileId ?? chatOwner.id : toolsProject?.ownerId ?? null
    void window.copilotDesktop.toolsAction(profileId, { ...action, expectedOwnerId }).then(next => {
      setTools(next)
      applied?.()
    }).catch(error => setOperationError(errorMessage(error)))
  }, [chatOwner, chatOwnerId, chatSelected, chatToolsSkewed, hasDockedTools, state.activeProfileId, toolsProject?.ownerId, toolsProject?.visible])
  useEffect(() => {
    if (pendingDockShow.current === null || !toolsMatchChatOwner) return
    const open = replayPendingDockShow(pendingDockShow.current, chatOwnerId,
      { matchesOwner: toolsMatchChatOwner, panelVisible: Boolean(toolsProject?.visible), hasDockedTools: Boolean(hasDockedTools) })
    pendingDockShow.current = null
    if (open && state.activeProfileId) {
      void window.copilotDesktop.toolsAction(state.activeProfileId, { type: 'visible', visible: true, expectedOwnerId: toolsProject?.ownerId ?? null })
        .then(setTools).catch(error => setOperationError(errorMessage(error)))
    }
  }, [chatOwnerId, hasDockedTools, state.activeProfileId, toolsMatchChatOwner, toolsProject?.ownerId, toolsProject?.visible])
  useEffect(() => {
    if (chatSelected || !projectPanel?.visible || !chatOwnerId || !toolsMatchChatOwner) return
    setChatTabs(current => setChatTabVisible(current, chatOwnerId, true))
  }, [chatOwnerId, chatSelected, projectPanel?.visible, toolSelection, toolsMatchChatOwner])
  // True only while the workspace is on screen, so the shortcut cannot flip the saved state where no panel can show.
  const gitPanelAvailable = useRef(false)
  const [operationError, setOperationError] = useState<string | null>(null)
  const [fanOutNotice, setFanOutNotice] = useState<string | WslFanOutReportData | null>(null)
  const [peekReviewerByHost, setPeekReviewerByHost] = useState<Readonly<Record<string, string | null>>>({})
  const [focusedPeekTabId, setFocusedPeekTabId] = useState<string | null>(null)
  const openRegularTabCount = regularTabCount(state)
  const activeProfile = state.profiles.find((profile) => profile.id === state.activeProfileId) ?? null
  const canOpenLocalTab = canOpenSessionTab(state.resolution, openRegularTabCount, state.maxSessionTabs)
  const canOpenWslTab = openRegularTabCount < state.maxSessionTabs
  const canOpenTab = activeProfile?.wsl ? canOpenWslTab : canOpenLocalTab
  const { peekKey, hostTabId: peekHostTabId, peekTabId: activePeekTabId } = state.multipleDocuments
    ? { peekKey: null, hostTabId: documentTab?.id ?? null, peekTabId: state.windowPeek?.tabId ?? null }
    : resolvePeekHostAndTab(state, peekReviewerByHost, state.activeProfileId)
  const effectiveFocusedPeekTabId = state.multipleDocuments
    ? state.windowPeek?.focused ? activePeekTabId : null
    : focusedPeekTabId === activePeekTabId ? focusedPeekTabId : null
  const activeWorkspaceTabId = activeWorkspaceRegularTab(state.tabs, state.activeTabId, state.activeProfileId)?.id ?? null
  const returnTab = agentSwitch && state.tabs.find(tab => tab.id === agentSwitch.sourceId)
  useEffect(() => {
    // Release the reviewed messages when leaving the destination tab.
    setAgentSwitch(current => current?.tabId === activeWorkspaceTabId ? current : null)
  }, [activeWorkspaceTabId])
  useEffect(() => {
    if (focusedPeekTabId !== null && focusedPeekTabId !== activePeekTabId) {
      setFocusedPeekTabId(null)
    }
  }, [activePeekTabId, focusedPeekTabId])
  useEffect(() => {
    if (state.multipleDocuments || state.windowSessionId) return
    void window.copilotDesktop.setFocusedPeekTab(effectiveFocusedPeekTabId).catch(() => {})
  }, [effectiveFocusedPeekTabId, state.multipleDocuments, state.windowSessionId])
  useEffect(() => {
    if (state.multipleDocuments) {
      setPeekReviewerByHost({})
      setFocusedPeekTabId(null)
    }
  }, [state.multipleDocuments])
  const tabsRef = useRef(state.tabs)
  tabsRef.current = state.tabs
  const activeProfileIdRef = useRef(state.activeProfileId)
  activeProfileIdRef.current = state.activeProfileId
  const updatePeekReviewer = useCallback((nextPeekTabId: string | null): void => {
    if (state.multipleDocuments) {
      const id = nextPeekTabId ?? activePeekTabId
      if (id) void window.copilotDesktop.documentPeek(id, nextPeekTabId ? 'show' : 'hide').catch(error => setOperationError(errorMessage(error)))
      return
    }
    if (!peekKey) return
    setPeekReviewerByHost((prev) => {
      const next: Record<string, string | null> = { ...prev, [peekKey]: nextPeekTabId }
      if (!peekKey.startsWith('profile:') && state.activeProfileId) {
        const profileKey = `profile:${state.activeProfileId}`
        if (profileKey in next) next[profileKey] = null
      }
      return next
    })
    setFocusedPeekTabId(nextPeekTabId)
  }, [activePeekTabId, peekKey, state.activeProfileId, state.multipleDocuments])
  const focusPeek = (tabId: string | null): void => {
    if (!state.multipleDocuments) setFocusedPeekTabId(tabId)
    else if (activePeekTabId) void window.copilotDesktop.documentPeek(activePeekTabId, tabId ? 'focus' : 'blur')
      .catch(error => setOperationError(errorMessage(error)))
  }
  const updatePeekReviewerRef = useRef(updatePeekReviewer)
  // The dock's own takeover decision and session column, which the meeting strip's details stay inside.
  const [stripDock, setStripDock] = useState<StripDock>({ takeover: false, sessionColumn: null })
  const revealImport = useCallback((tab: DesktopSessionTab) => {
    if (!stripDock.takeover) return
    void window.copilotDesktop.toolsAction(tab.workspaceProfileId, {
      type: 'visible', visible: false, expectedOwnerId: tab.browserProfileId ?? null,
    }).then(setTools).catch(error => setOperationError(errorMessage(error)))
  }, [stripDock.takeover])
  const updateStripDock = useCallback((layout: StripDock): void => {
    setStripDock((previous) => previous.takeover === layout.takeover && previous.sessionColumn === layout.sessionColumn ? previous : layout)
  }, [])
  // A narrow tools dock hides the whole terminal area. Reveal it on Peek, without closing any tool tabs.
  const lastPeekRequest = useRef(0)
  const peekRequest = state.windowPeek?.request
  useEffect(() => {
    if (!peekRequest || lastPeekRequest.current === peekRequest || !stripDock.sessionColumn || !state.activeProfileId) return
    lastPeekRequest.current = peekRequest
    if (stripDock.takeover) actOnTools(state.activeProfileId, { type: 'visible', visible: false })
    else if (!shortcutsBlocked()) document.querySelector<HTMLElement>(SESSION_TERMINAL_INPUT)?.focus()
  }, [peekRequest, state.activeProfileId, stripDock, actOnTools, shortcutsBlocked])
  updatePeekReviewerRef.current = updatePeekReviewer
  useEffect(() => window.copilotDesktop.onPeekReviewerRequest(({ tabId, peekKey: requestedKey }) => {
    setPeekReviewerByHost((prev) => applyPeekReviewerRequest(prev, tabsRef.current, { tabId, peekKey: requestedKey }, activeProfileIdRef.current))
    setFocusedPeekTabId(tabId)
  }), [])
  useEffect(() => window.copilotDesktop.onHidePeekRequest(() => {
    updatePeekReviewerRef.current(null)
  }), [])
  useEffect(() => window.copilotDesktop.onClearPeekFocusRequest((selectedTabId) => {
    setFocusedPeekTabId(null)
    if (selectedTabId) {
      setPeekReviewerByHost((prev) => clearPeekForActivatedTab(prev, tabsRef.current, selectedTabId))
    }
  }), [])
  const handleActivateTab = useCallback((tabId: string): void => {
    const tab = state.tabs.find((candidate) => candidate.id === tabId)
    if (!tab?.tempReviewer) {
      setFocusedPeekTabId(null)
      setPeekReviewerByHost((prev) => clearPeekForActivatedTab(prev, state.tabs, tabId))
    }
    setOperationError(null)
    void window.copilotDesktop.activateTab(tabId).catch((error: unknown) => {
      // Closing a session can race selection from the sidebar or the recent list.
      const message = errorMessage(error)
      if (message !== `Session tab ${tabId} does not exist`) setOperationError(message)
    })
  }, [state.tabs])
  const viewMode = desktopViewMode(loading, state.resolution, state.tabs.length > 0 || isWindows)
  // Recent visits follow the focused document even though this window's tools stay on its own tab.
  const recent = useRecentSessions(snapshot, documentTab ? snapshot.activeTabId : activeWorkspaceTabId,
    (!state.windowSessionId || Boolean(documentTab)) && viewMode === 'desktop' && !otherModalOpen, handleActivateTab)
  const anyModalOpen = otherModalOpen || Boolean(recent.dialog)
  anyModalOpenRef.current = anyModalOpen
  const newSessionProfile = inputDialog?.kind === 'new-session'
    ? state.profiles.find((profile) => profile.id === (inputDialog.profileId ?? state.activeProfileId)) ?? null
    : null
  const newSessionDefault = newSessionProfile?.name ?? null
  // With Auto, everything below follows the CLI it stands for, and that CLI is what starts.
  const disabledClis = state.disabledClis ?? []
  const newSessionAuto = inputDialog?.kind === 'new-session' && inputDialog.cli === AUTO_CLI
  const autoCli = useAutoCli(newSessionAuto ? newSessionProfile?.id ?? null : null, disabledClis.join())
  const newSessionCli: SessionCli = inputDialog?.kind !== 'new-session' ? 'copilot' : inputDialog.cli === AUTO_CLI ? autoCli?.cli ?? 'copilot' : inputDialog.cli
  // Only a fresh session can get one; 'continue' and the picker resume an earlier session where it ran.
  // Other CLIs always start fresh and only create a worktree on explicit request.
  const newSessionOther = newSessionCli !== 'copilot'
  const newSessionFresh = inputDialog?.kind === 'new-session' && (inputDialog.attachments || newSessionOther)
    || newSessionProfile?.defaultResumeMode === 'new' || newSessionProfile?.defaultResumeMode === 'auto-resume'
  // The project's existing worktrees, read each time the dialog opens for it and when the CLI changes whether they are
  // offered; empty while they are read, when there are none and when they cannot be read. A list from an earlier opening
  // is never shown again: a worktree chosen from it could be missing from the new one.
  const [projectWorktrees, setProjectWorktrees] = useState<{ profileId: string; items: SessionWorktreeInfo[] } | null>(null)
  const newSessionProfileId = inputDialog?.kind === 'new-session'
    && offersExistingWorktrees({ wsl: Boolean(newSessionProfile?.wsl), fresh: Boolean(newSessionFresh) }) ? newSessionProfile?.id ?? null : null
  useEffect(() => {
    setProjectWorktrees(null)
    if (!newSessionProfileId) return
    let stale = false
    window.copilotDesktop.listSessionWorktrees(newSessionProfileId)
      .then((items) => { if (!stale) setProjectWorktrees({ profileId: newSessionProfileId, items }) })
      .catch(() => { if (!stale) setProjectWorktrees({ profileId: newSessionProfileId, items: [] }) })
    return () => { stale = true }
  }, [newSessionProfileId])
  const newSessionWorktrees = newSessionProfileId && projectWorktrees?.profileId === newSessionProfileId ? projectWorktrees.items : []
  // In WSL only an explicit choice: every WSL session is new, and the project's own worktree setting does not apply there.
  // What the Start in list shows and what is sent both come from this, so an existing worktree the list no longer offers
  // is neither shown as chosen nor started in.
  const newSessionStart = inputDialog?.kind === 'new-session' ? newSessionStartIn({
    wsl: Boolean(newSessionProfile?.wsl), fresh: Boolean(newSessionFresh), worktree: inputDialog.worktree, worktreePath: inputDialog.worktreePath,
    defaultWorktree: !newSessionOther && Boolean(newSessionProfile?.launch?.worktree), offered: newSessionWorktrees.map((worktree) => worktree.path),
  }) : null
  const newSessionExisting = newSessionStart?.existing ?? null
  const newSessionWorktree = newSessionStart?.newWorktree ?? false
  const newSessionWslWorktree = !!newSessionProfile?.wsl && newSessionWorktree
  // A WSL worktree session is a tab of this workspace, like one in a project on this computer.
  const newSessionWslExisting = newSessionProfile?.wsl && newSessionExisting !== null ? newSessionExisting : null
  // This workspace's tabs that run in a worktree. Linux tells folder names apart by case, so the path is matched as written.
  const wslWorktreeUsers = (path: string): string[] => state.tabs
    .filter((tab) => tab.workspaceProfileId === newSessionProfileId && tab.wslWorktree?.path === path).map((tab) => tab.title)
  // Which CLIs are installed, looked up each time the dialog opens: one installed a moment ago is offered at once.
  const [sessionClis, setSessionClis] = useState<SessionCliChoice[] | null>(null)
  const newSessionOpen = inputDialog?.kind === 'new-session'
  // The version each other CLI would launch with now, for the sidebar's "CLI changed" mark on tabs that run another.
  const [installedOtherCliVersions, setInstalledOtherCliVersions] = useState<Partial<Record<OtherCli, string | null>>>({})
  const takeInstalledVersions = useCallback((choices: readonly SessionCliChoice[]) => {
    const versions: Partial<Record<OtherCli, string | null>> = {}
    for (const choice of choices) if (choice.cli !== 'copilot') versions[choice.cli] = choice.error === null ? choice.version : null
    setInstalledOtherCliVersions(versions)
  }, [])
  useEffect(() => {
    if (!newSessionOpen) return
    let stale = false
    setSessionClis(null)
    window.copilotDesktop.listSessionClis(newSessionProfile?.id)
      .then((choices) => { if (!stale) { setSessionClis(choices); if (!newSessionProfile?.wsl) takeInstalledVersions(choices) } })
      .catch(error => {
        if (stale) return
        setSessionClis([])
        if (newSessionProfile?.wsl) setInputDialog(current => current?.kind === 'new-session' ? { ...current, error: errorMessage(error) } : current)
      })
    return () => { stale = true }
  }, [newSessionOpen, newSessionProfile?.id, takeInstalledVersions])
  // Looked up again when the window comes back to the front, so an update made in a terminal shows. Main keeps each
  // lookup for a minute, so this runs each CLI's `--version` at most that often, and only while a tab runs another CLI.
  // Also whenever such a tab starts or restarts with a version: that launch looked fresh and replaced main's kept
  // lookup, so reading it again shows what a restart would launch now instead of what was installed before.
  const otherCliLaunches = otherCliLaunchKey(state.tabs.filter(tab => !tab.wslDistro))
  useEffect(() => {
    if (otherCliLaunches === '') return
    let stale = false
    const refresh = (): void => {
      window.copilotDesktop.listSessionClis()
        .then((choices) => { if (!stale) takeInstalledVersions(choices) })
        .catch(() => {})
    }
    refresh()
    window.addEventListener('focus', refresh)
    return () => { stale = true; window.removeEventListener('focus', refresh) }
  }, [otherCliLaunches, takeInstalledVersions])
  const fixedCopilot = inputDialog?.kind === 'new-session' && inputDialog.attachments && !newSessionProfile?.wsl
  const preferred = sessionClis && !fixedCopilot ? defaultSessionCli(sessionClis, disabledClis) : undefined
  useEffect(() => {
    if (preferred) setInputDialog(current => current?.kind === 'new-session' && !current.pending && !current.explicitCli && current.cli !== preferred
      ? { ...current, cli: preferred } : current)
  }, [preferred])
  const allDisabled = disabledClis.length === SESSION_CLIS.length
  const blockedCli = allDisabled || ((!newSessionAuto || !!autoCli?.cli) && disabledClis.includes(newSessionCli))
  const newSessionCliMissing = sessionClis?.find((choice) => choice.cli === newSessionCli && choice.error !== null) ?? null
  const showLog = (tabId: string): void => {
    void window.copilotDesktop.showSessionLog(tabId).catch((error: unknown) => setOperationError(errorMessage(error)))
  }
  const handleOperation = (operation: Promise<DesktopState>): void => {
    setOperationError(null)
    void operation.catch((error: unknown) => setOperationError(errorMessage(error)))
  }
  const toggleGit = useCallback((): void => {
    if (!state.activeProfileId) return
    actOnTools(state.activeProfileId, gitOpen ? { type: 'visible', visible: false } : { type: 'add', kind: 'git' })
  }, [state.activeProfileId, actOnTools, gitOpen])
  const openBrowser = (tabId: string): void => {
    void window.copilotDesktop.showBrowserInMain(tabId).catch(error => setOperationError(errorMessage(error)))
  }
  /** Every way to start a fresh session asks for its name first; an open dialog is left as it is. */
  const openNewSession = (profileId: string | null = null, attachments = false): void => {
    if (anyModalOpenRef.current || closeConfirmRef.current !== null) return
    setInputDialog((current) => current ?? { kind: 'new-session', profileId, attachments, value: '', worktree: null, worktreePath: null, sharedOverrides: null, cli: 'copilot', pending: false, error: null })
  }
  const openAddWorkspace = (): void => {
    if (anyModalOpenRef.current || closeConfirmRef.current !== null) return
    setInputDialog((current) => current ?? { kind: 'add-workspace', mode: 'project', value: '', pending: false, error: null })
  }
  const requestTabRename = (tabId: string, currentTitle: string): void => {
    if (anyModalOpenRef.current || closeConfirmRef.current !== null) return
    setInputDialog({ kind: 'rename', tabId, value: currentTitle, pending: false, error: null })
  }
  const requestCloseTab = useCallback((tabId: string, options?: SessionCloseOptions): void => {
    if (options?.skipConfirm) {
      setOperationError(null)
      void window.copilotDesktop.closeTab(tabId).catch((error: unknown) => setOperationError(errorMessage(error)))
      return
    }
    if (anyModalOpenRef.current || closeConfirmRef.current !== null) return
    const tab = tabsRef.current.find((tab) => tab.id === tabId)
    if (!tab) return
    const summaryRequestId = !tab.remote && !tab.sideChat && !tab.reviewer && !tab.tempReviewer ? crypto.randomUUID() : null
    const next: CloseConfirmDialogState = {
      requestId: nextCloseRequestId.current++,
      tabId,
      source: options?.source ?? 'header',
      pending: false,
      error: null,
      summaryRequestId,
    }
    closeConfirmRef.current = next
    setCloseConfirm(next)
    if (summaryRequestId) {
      const showSummary = (summary: CloseSummaryPreview | null): void => {
        const current = closeConfirmRef.current
        if (current?.summaryRequestId !== summaryRequestId || current.pending) return
        const updated = { ...current, summary }
        closeConfirmRef.current = updated
        setCloseConfirm(updated)
      }
      void window.copilotDesktop.prepareCloseSummary(tabId, summaryRequestId).then(summary => {
        showSummary(summary)
        if (summary?.historyModel !== 'pending' || closeConfirmRef.current?.summaryRequestId !== summaryRequestId || closeConfirmRef.current.pending) return
        void window.copilotDesktop.refineCloseSummary(tabId, summaryRequestId, summary.token)
          .then(showSummary, () => showSummary({ ...summary, historyModel: 'unavailable' }))
      }, () => showSummary(null))
    }
  }, [])
  const cancelCloseConfirm = useCallback((): void => {
    const current = closeConfirmRef.current
    if (!current || current.pending) return
    const target = { tabId: current.tabId, source: current.source }
    cancelCloseSummary(current.summaryRequestId)
    closeConfirmRef.current = null
    pendingCloseFocusRef.current = target
    setCloseConfirm(null)
  }, [])
  const confirmCloseTab = useCallback((current: CloseConfirmDialogState): void => {
    // Use the token in the rendered dialog, even when a newer preview is queued for React.
    if (closeConfirmRef.current?.requestId !== current.requestId || closeConfirmRef.current.pending) return
    const { requestId, tabId, source } = current
    const pendingState: CloseConfirmDialogState = { ...current, pending: true, error: null }
    closeConfirmRef.current = pendingState
    setCloseConfirm(pendingState)
    setOperationError(null)
    void window.copilotDesktop.closeTab(tabId, current.summary?.token).then(
      () => {
        if (closeConfirmRef.current?.requestId !== requestId) return
        closeConfirmRef.current = null
        pendingCloseFocusRef.current = { tabId, source }
        setCloseConfirm(null)
      },
      (error: unknown) => {
        if (closeConfirmRef.current?.requestId !== requestId || !tabsRef.current.some(tab => tab.id === tabId)) {
          setOperationError(errorMessage(error))
          return
        }
        const failedState: CloseConfirmDialogState = { ...closeConfirmRef.current, pending: false, error: errorMessage(error), summary: null }
        closeConfirmRef.current = failedState
        setCloseConfirm(failedState)
      },
    )
  }, [])

  /** Start the sessions (main does that one by one), then paste the task into each prompt box once the CLI shows its prompt.
   * Nothing is sent: the person presses Enter in each session. A session that never gets ready is left alone and named. */
  const startFanOut = async (profileId: string, prompt: string, count: number, wsl?: WslFanOutRequest): Promise<void> => {
    const label = `fan-out · ${prompt.replace(/\s+/g, ' ').slice(0, 40)}`
    let result: FanOutResult
    try {
      result = await window.copilotDesktop.fanOut(profileId, label, count, wsl)
    } catch (error) {
      setInputDialog(current => current?.kind === 'fan-out' ? { ...current, pending: false, stopping: false, error: errorMessage(error) } : current)
      return
    }
    setInputDialog(null)
    if (wsl) {
      const { runId, target } = wsl
      setFanOutNotice({ runId, distro: target.name, prompt, result, pastes: {} })
      await Promise.all(result.tabIds.map(async tabId => {
        const outcome = await prefillWslAttempt(runId, tabId, prompt)
        setFanOutNotice(current => current && typeof current !== 'string' && current.runId === runId
          ? { ...current, pastes: { ...current.pastes, [tabId]: outcome } } : current)
      }))
      return
    }
    const notReady: string[] = []
    const elsewhere: string[] = []
    await Promise.all(result.tabIds.map(async (tabId) => {
      const deadline = Date.now() + 120_000
      while (Date.now() < deadline) {
        let readiness: Awaited<ReturnType<typeof window.copilotDesktop.fanOutReadiness>>
        try { readiness = await window.copilotDesktop.fanOutReadiness(tabId) } catch { break }
        if (readiness === 'gone') break
        // A session opened in its own window owns its terminal there; a paste from this window cannot reach it.
        if (readiness === 'elsewhere') { elsewhere.push(tabId); return }
        if (readiness === 'ready') {
          // Delivery is the pane's acknowledgement, not the dispatch.
          if (!insertIntoPrompt(tabId, prompt) && !await window.copilotDesktop.fanOutPaste(tabId, prompt).catch(() => false)) elsewhere.push(tabId)
          return
        }
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      notReady.push(tabId)
    }))
    const latest = await window.copilotDesktop.getState().catch(() => null)
    const names = (ids: string[]): string => ids.map((id) => latest?.tabs.find((tab) => tab.id === id)?.title ?? id).join(', ')
    const missed = notReady.length + elsewhere.length
    const notes = [
      `Started ${result.tabIds.length} of ${result.requested} sessions.`,
      result.stopped ? result.stopped : '',
      notReady.length > 0 ? `${names(notReady)} did not show a prompt in time, so the task was not pasted there.` : '',
      elsewhere.length > 0 ? `${names(elsewhere)} ${elsewhere.length === 1 ? 'is' : 'are'} open in a separate window, where this window cannot paste; paste the task there yourself.` : '',
      missed === 0 ? 'The task is in each prompt box; press Enter in each session to send it.' : `The task is in the other ${result.tabIds.length - missed} prompt box${result.tabIds.length - missed === 1 ? '' : 'es'}; press Enter there to send it.`,
    ].filter(Boolean)
    setOperationError(result.stopped || missed > 0 ? notes.join(' ') : null)
    setFanOutNotice(notes.join(' '))
  }

  const importReview = inputDialog?.kind === 'new-session' ? inputDialog.importReview : null
  const pickImport = async (): Promise<void> => {
    if (inputDialog?.kind !== 'new-session' || inputDialog.attachments || !newSessionProfile
      || inputDialog.pending || pickingImport.current || importReview) return
    pickingImport.current = true
    const picking = { ...inputDialog, pending: true, error: null }
    setInputDialog(picking)
    try {
      const data = await window.copilotDesktop.importSessionTransfer()
      const review = data && { data, profileId: newSessionProfile.id }
      setInputDialog(current => current === picking ? { ...picking, pending: false, importReview: review } : current)
    } catch (cause) {
      setInputDialog(current => current === picking ? { ...picking, pending: false, error: errorMessage(cause) } : current)
    } finally {
      pickingImport.current = false
    }
  }

  const submitInputDialog = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (!inputDialog || inputDialog.pending || pickingImport.current || importReview) return
    const value = inputDialog.value.trim()
    const finish = (request: Promise<unknown>): void => {
      void request
        .then(() => setInputDialog(null))
        .catch((error: unknown) => {
          setInputDialog((current) => current ? {
            ...current,
            pending: false,
            error: errorMessage(error),
          } : current)
        })
    }
    if (inputDialog.kind === 'add-workspace') {
      if (inputDialog.mode === 'clone') {
        void clone.submit()
        return
      }
      if (inputDialog.mode === 'wsl') {
        if (!inputDialog.distro || !inputDialog.value) return
        setInputDialog({ ...inputDialog, pending: true, error: null })
        finish(window.copilotDesktop.openWsl(inputDialog.distro, inputDialog.value))
        return
      }
      if (inputDialog.mode === 'project') {
        setInputDialog(null)
        void window.copilotDesktop.selectWorkspace()
        return
      }
      if (!value) {
        setInputDialog({ ...inputDialog, error: 'Enter a name for the workspace.' })
        return
      }
      setInputDialog({ ...inputDialog, pending: true, error: null })
      finish(window.copilotDesktop.createGeneralWorkspace(value))
      return
    }
    if (inputDialog.kind === 'new-session') {
      if (blockedCli || newSessionCliMissing) return
      if (newSessionAuto && !(autoCli?.settled && autoCli.cli)) return
      // Pass a blank name through so a fresh session can be named from local history.
      // Linux can take a while over a WSL worktree. Keep the dialog on the project it was opened for, so trying again after
      // a failure starts in that workspace, whichever one is selected by then.
      setInputDialog({ ...inputDialog, ...((newSessionWslWorktree || newSessionWslExisting !== null) && newSessionProfile ? { profileId: newSessionProfile.id } : {}), pending: true, error: null })
      // Only a choice made here is sent; otherwise the project's setting applies.
      const options = {
        ...(newSessionStart?.options ?? {}),
        ...(inputDialog.sharedOverrides === null ? {} : { sharedOverrides: inputDialog.sharedOverrides }),
        ...(newSessionCli !== 'copilot' ? { cli: newSessionCli } : {}),
      }
      if (inputDialog.attachments && newSessionProfile?.wsl) {
        setInputDialog(null)
        setFileTarget({ profileId: newSessionProfile.id, title: value || null, options })
        return
      }
      finish(inputDialog.attachments
        ? window.copilotDesktop.createTabWithAttachments(value || null, options)
        : window.copilotDesktop.createTab(newSessionProfile?.wsl ? 'new' : null, newSessionProfile?.id ?? inputDialog.profileId ?? undefined, value || null, options))
      return
    }
    if (!value) {
      setInputDialog({ ...inputDialog, error: inputDialog.kind === 'remote' ? 'Enter a session or task ID.' : inputDialog.kind === 'fan-out' ? 'Enter the task to start in every session.' : 'Enter a session title.' })
      return
    }
    if (inputDialog.kind === 'fan-out') {
      setInputDialog({ ...inputDialog, pending: true, error: null })
      void startFanOut(inputDialog.profileId, value, inputDialog.count, inputDialog.wsl)
      return
    }
    setInputDialog({ ...inputDialog, pending: true, error: null })
    const request = inputDialog.kind === 'remote'
      ? window.copilotDesktop.connectRemoteSession(value, inputDialog.workspace)
      : inputDialog.kind === 'fork'
        ? inputDialog.cli === 'antigravity'
          ? window.copilotDesktop.forkAntigravityTab(inputDialog.tabId, inputDialog.sourceSessionId, value)
          : window.copilotDesktop.forkSideChat(inputDialog.tabId, inputDialog.sourceSessionId.trim(), value)
      : window.copilotDesktop.renameTab(inputDialog.tabId, value)
    finish(request)
  }

  useEffect(() => {
    // A broadcast is a complete snapshot. It can recover a failed initial read
    // and must take precedence over an earlier request that finishes late.
    let awaitingInitial = true
    const receive = (next: DesktopState): void => {
      awaitingInitial = false
      setState(next)
      setLoading(false)
      setLoadError(null)
    }
    const unsubscribe = window.copilotDesktop.onStateChanged(receive)
    void window.copilotDesktop.getState().then(
      initial => { if (awaitingInitial) receive(initial) },
      error => { if (awaitingInitial) setLoadError(errorMessage(error)) },
    )
    return () => {
      awaitingInitial = false
      unsubscribe()
    }
  }, [loadAttempt])

  // Ctrl+Shift+G is handled in the main process, before the terminal sees it, and arrives here.
  useEffect(() => window.copilotDesktop.onGitToggle(() => { if (gitPanelAvailable.current) toggleGit() }), [toggleGit])
  // The File menu and the tray ask here, so their sessions are named in the same dialog.
  useEffect(() => window.copilotDesktop.onNewSessionRequest((attachments) => openNewSession(null, attachments)), [])

  const openHistory = useCallback((): void => {
    if (anyModalOpenRef.current || closeConfirmRef.current !== null || historyRequest.current) return
    // Closing and reopening History can leave the previous request in flight.
    const request = { opening: false }
    historyRequest.current = request
    const empty = { entries: null, loadError: null, pendingSessionId: null, openError: null }
    setHistory(empty)
    window.copilotDesktop.listSessionHistory().then(
      entries => { if (historyRequest.current === request) setHistory({ ...empty, entries }) },
      (error: unknown) => { if (historyRequest.current === request) setHistory({ ...empty, entries: [], loadError: errorMessage(error) }) })
  }, [])
  const closeHistory = (): void => {
    historyRequest.current = null
    setHistory(null)
  }
  const openFromHistory = (sessionId: string): void => {
    const request = historyRequest.current
    if (!request || request.opening) return
    request.opening = true
    setHistory((current) => current && { ...current, pendingSessionId: sessionId, openError: null })
    window.copilotDesktop.openSessionHistory(sessionId).then(
      () => { if (historyRequest.current === request) closeHistory() },
      (error: unknown) => {
        if (historyRequest.current !== request) return
        request.opening = false
        setHistory(current => current && { ...current, pendingSessionId: null, openError: errorMessage(error) })
      })
  }
  useEffect(() => {
    const unsubscribe = window.copilotDesktop.onSessionHistoryRequest(openHistory)
    return () => {
      historyRequest.current = null
      unsubscribe()
    }
  }, [openHistory])

  // Install the handler before the form is visible. The native import dialog handles Escape itself.
  const dialogOpen = inputDialog !== null && !importReview
  const dialogPending = inputDialog?.pending === true || clone.pending
  useLayoutEffect(() => {
    if (!dialogOpen) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      // The customizable Run picker receives Escape in the page, before the dialog should close.
      if (document.querySelector('#new-session-cli:open')) return
      event.preventDefault()
      event.stopPropagation()
      if (clone.pending) clone.cancel()
      else if (!dialogPending && !pickingImport.current) setInputDialog(null)
    }
    document.addEventListener('keydown', handleKeyDown, true)
    return () => document.removeEventListener('keydown', handleKeyDown, true)
  }, [dialogOpen, dialogPending, clone.pending, clone.cancel])

  useEffect(() => {
    if (!closeConfirm) return
    if (state.tabs.some((tab) => tab.id === closeConfirm.tabId)) return
    const target = { tabId: closeConfirm.tabId, source: closeConfirm.source }
    if (closeConfirm.error) setOperationError(closeConfirm.error)
    cancelCloseSummary(closeConfirm.summaryRequestId)
    closeConfirmRef.current = null
    pendingCloseFocusRef.current = target
    setCloseConfirm(null)
  }, [closeConfirm, state.tabs])

  useEffect(() => {
    if (closeConfirm !== null || switchSourceId !== null || !pendingCloseFocusRef.current) return
    const target = pendingCloseFocusRef.current
    pendingCloseFocusRef.current = null
    if (anyModalOpenRef.current) return
    restoreCloseDialogFocus(target)
  }, [closeConfirm, switchSourceId])

  const reopenSession = useCallback(() => {
    if (shortcutsBlocked()) return
    setOperationError(null)
    void window.copilotDesktop.reopenSession().catch(error => setOperationError(errorMessage(error)))
  }, [shortcutsBlocked])
  useEffect(() => window.copilotDesktop.onReopenSessionRequest(reopenSession), [reopenSession])
  useEffect(() => {
    const reopenKey = (event: KeyboardEvent): void => {
      if (state.windowSessionId && !state.multipleDocuments) return
      if (!isReopenKey(event, state.reopenShortcut) || shortcutsBlocked()) return
      event.preventDefault()
      event.stopPropagation()
      reopenSession()
    }
    window.addEventListener('keydown', reopenKey, true)
    return () => window.removeEventListener('keydown', reopenKey, true)
  }, [reopenSession, shortcutsBlocked, state.reopenShortcut, state.windowSessionId, state.multipleDocuments])

  const sessionShortcut = useCallback((key: 'w' | 't'): void => {
    if (shortcutsBlocked()) return
    if (key === 't') { if (canOpenTab) openNewSession(); return }
    const action = resolveCloseShortcutAction({ activeWorkspaceTabId, effectiveFocusedPeekTabId })
    if (action.kind === 'hide-peek') {
      updatePeekReviewer(null)
      return
    }
    if (action.kind === 'close-tab') window.copilotDesktop.closeTab(action.tabId).catch((error: unknown) => {
      console.error('Failed to close session tab', error)
    })
  }, [activeWorkspaceTabId, canOpenTab, effectiveFocusedPeekTabId, shortcutsBlocked, updatePeekReviewer])
  const closeDetachedShortcut = useCallback((target: unknown): void => {
    if (!state.windowSessionId) return
    const owner = tabShortcutOwner(target)
    if (owner === 'tools' && !documentTools) closeChat()
    if (owner === 'session') {
      if (state.multipleDocuments && effectiveFocusedPeekTabId) { updatePeekReviewer(null); return }
      setOperationError(null)
      void window.copilotDesktop.dockTab(state.windowSessionId).catch(error => setOperationError(errorMessage(error)))
    }
  }, [closeChat, documentTools, effectiveFocusedPeekTabId, state.multipleDocuments, state.windowSessionId, updatePeekReviewer])
  const newSessionFromWindow = useCallback(() => {
    if (canOpenTab) void window.copilotDesktop.newSessionFromWindow().catch(error => setOperationError(errorMessage(error)))
  }, [canOpenTab])
  // The same keys as a menu accelerator, which reaches the page as a request, not a key event.
  useEffect(() => window.copilotDesktop.onTabShortcutRequest((key) => {
    if (shortcutsBlocked()) return
    if (state.windowSessionId) {
      if (key === 't' && state.multipleDocuments && tabShortcutOwner(document.activeElement) === 'session') newSessionFromWindow()
      if (key === 'w') closeDetachedShortcut(document.activeElement)
    } else if (tabShortcutOwner(document.activeElement) === 'session') sessionShortcut(key)
  }), [closeDetachedShortcut, newSessionFromWindow, sessionShortcut, shortcutsBlocked, state.multipleDocuments, state.windowSessionId])
  useEffect(() => window.copilotDesktop.onSettingsShortcutRequest(() => {
    if (shortcutsBlocked()) return
    void window.copilotDesktop.openSettings()
  }), [shortcutsBlocked])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      const modifier = isShortcutModifier(event)
      if (!modifier) return
      const key = event.key.toLowerCase()
      if (key === 't' && !isNewTabKey(event)) return
      if (shortcutsBlocked() && (key === 't' || key === 'w' || event.key === ',')) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
      if (state.windowSessionId) {
        if (event.key === ',') { event.preventDefault(); void window.copilotDesktop.openSettings() }
        if (documentTools && tabShortcutOwner(event.target) !== 'session') return
        if (key === 't' && state.multipleDocuments && !event.defaultPrevented) {
          event.preventDefault()
          event.stopPropagation()
          newSessionFromWindow()
        }
        if (key === 'w') {
          event.preventDefault()
          event.stopPropagation()
          closeDetachedShortcut(event.target)
        }
        return
      }
      // The workspace tools answer these two keys themselves (ToolPanelWorkspace).
      if ((key === 't' || key === 'w') && tabShortcutOwner(event.target) !== 'session') return
      if (key === 't') {
        event.preventDefault()
        sessionShortcut('t')
      } else if (key === 'w' && (activeWorkspaceTabId || effectiveFocusedPeekTabId)) {
        event.preventDefault()
        sessionShortcut('w')
      } else if (event.key === ',') {
        event.preventDefault()
        void window.copilotDesktop.openSettings()
      }
    }
    const capture = Boolean(state.windowSessionId)
    window.addEventListener('keydown', handleKeyDown, capture)
    return () => window.removeEventListener('keydown', handleKeyDown, capture)
  }, [activeWorkspaceTabId, documentTools, closeDetachedShortcut, effectiveFocusedPeekTabId, newSessionFromWindow, sessionShortcut, shortcutsBlocked, state.multipleDocuments, state.windowSessionId])

  const toolsControl = <button type="button" className="session-tools-toggle" aria-label={toolsLabel} aria-expanded={dockOpen}
    onClick={() => {
      if (!state.activeProfileId) return
      actOnTools(state.activeProfileId, currentChatTab || projectPanel?.tabs.length ? { type: 'visible', visible: !dockOpen } : { type: 'add', kind: 'new' })
    }}>{dockOpen ? '▥' : '+'} {toolsLabel}</button>
  const generalActive = activeProfile?.general === true
  const closeConfirmTab = closeConfirm && state.tabs.find(tab => tab.id === closeConfirm.tabId)
  const closeDialog = closeConfirm && closeConfirmTab && (
    <CloseSessionDialog tab={closeConfirmTab} context={buildSessionClosePromptContext(closeConfirmTab, state)}
      pending={closeConfirm.pending} error={closeConfirm.error} showSummary={closeConfirm.summaryRequestId !== null}
      summary={closeConfirm.summary} onCancel={cancelCloseConfirm} onConfirm={() => confirmCloseTab(closeConfirm)} />
  )
  const meetingStrip = <MeetingStrip {...(state.multipleDocuments ? { documentId: documentTab?.id ?? null } : {})}
      meetings={state.meetings ?? []} groups={state.tempReviewerGroups ?? []} tabs={state.tabs}
      activeTabId={state.multipleDocuments ? documentTab?.id ?? null : activeWorkspaceTabId} focusedPeekTabId={effectiveFocusedPeekTabId} peekHostTabId={peekHostTabId} peekTabId={activePeekTabId}
      activeProfileId={state.activeProfileId} onPeek={updatePeekReviewer}
      toolsUrl={state.meetingToolsUrl ?? null} toolsFallback={state.meetingToolsFallback === true} dock={stripDock} />
  const withSessionProviders = (content: JSX.Element) =>
    <DisabledClis.Provider value={disabledClis}>
      <ManualReviewProvider desktop={state} onError={setOperationError}>{content}</ManualReviewProvider>
    </DisabledClis.Provider>
  const sessionWorkspace = (renderDocument?: (visible: boolean, focused: boolean) => JSX.Element) =>
    <SessionWorkspace onManageSkillPacks={setPackSource} renderDocument={renderDocument} tabs={sessionPaneTabs(state)}
      activeTabId={state.multipleDocuments && !documentTab && activePeekTabId ? null : state.activeTabId} activeProfileId={state.activeProfileId} canOpenTab={canOpenTab}
      toolbarObscured={anyModalOpen || stripDock.takeover}
      peekTabId={activePeekTabId}
      focusedPeekTabId={effectiveFocusedPeekTabId}
      onFocusPeek={focusPeek}
      onClearPeek={() => updatePeekReviewer(null)}
      chatControl={chatControl}
      toolsControl={toolsControl}
      browserOpenId={null} onOpenBrowser={state.multipleDocuments
        ? () => { if (state.activeProfileId) actOnTools(state.activeProfileId, { type: 'add', kind: 'browser' }) }
        : openBrowser}
      gitOpen={gitOpen && !generalActive} {...(generalActive ? {} : { onToggleGit: toggleGit })}
      poppedOutTabIds={separateIds ?? []} documentWindows={state.multipleDocuments ? state.poppedOutTabIds ?? [] : null}
      desktopControlAllowed={state.desktopControlAllowed === true}
      desktopControlReadyTabIds={state.desktopControlReadyTabIds ?? []}
      desktopControl={state.desktopControl ?? {}}
      keepGoing={state.keepGoing ?? []}
      desktopSendAvailability={state.desktopSendAvailability ?? {}}
      scheduleLimits={state.scheduleLimits}
      schedules={state.schedules ?? []}
      scheduleError={state.scheduleError ?? null}
      onPopOut={(tabId) => handleOperation(window.copilotDesktop.popOutTab(tabId))}
      onActivate={handleActivateTab}
      onClose={requestCloseTab}
      onRestart={(tabId) => handleOperation(window.copilotDesktop.restartTab(tabId))}
      onUseCliSettings={(tabId, keys) => handleOperation(window.copilotDesktop.useCliSettings(tabId, keys))}
      onChooseFolder={(tabId) => handleOperation(window.copilotDesktop.chooseTabFolder(tabId))}
      onShowLog={(tabId) => showLog(tabId)}
      onCreate={() => openNewSession()}
      onFork={(tab) => setInputDialog({ kind: 'fork', tabId: tab.id, ...(tab.cli ? { cli: tab.cli } : {}), value: (tab.cli === 'antigravity' ? `Fork of ${tab.title}` : `Side: ${tab.title}`).slice(0, MAX_SESSION_TITLE_CHARS), sourceSessionId: tab.lastSessionId ?? '', pending: false, error: null })} />

  if (state.windowSessionId) {
    const tab = state.tabs.find(tab => tab.id === state.windowSessionId)
    if (!tab) return <div className="loading-screen">Returning session…</div>
    gitPanelAvailable.current = documentTools && !activeProfile?.general
    const renderSession = (active: boolean, focused: boolean) => <SessionWindow active={active} focused={focused} multipleDocuments={Boolean(state.multipleDocuments)}
      toolsControl={documentTools && toolsControl}
      gitOpen={gitOpen} {...(documentTools && !activeProfile?.general ? { onToggleGit: toggleGit } : {})}
      onManageSkillPacks={setPackSource} tab={tab} tabs={state.tabs} error={operationError} chatControl={chatControl}
      keepGoing={state.keepGoing?.find(view => view.tabId === tab.id)} desktopSendAvailability={state.desktopSendAvailability?.[tab.id]}
      schedules={state.schedules ?? []} scheduleError={state.scheduleError ?? null}
      scheduleLimits={state.scheduleLimits}
      desktopControl={{ allowed: state.desktopControlAllowed === true, ready: (state.desktopControlReadyTabIds ?? []).includes(tab.id), view: state.desktopControl?.[tab.id] }}
      onDismissError={() => setOperationError(null)}
      onReturn={() => handleOperation(window.copilotDesktop.dockTab(tab.id))}
      {...(state.multipleDocuments ? { onClose: (options?: SessionCloseOptions) => requestCloseTab(tab.id, options) } : {})}
      onRestart={() => handleOperation(window.copilotDesktop.restartTab(tab.id))}
      onSleep={() => handleOperation(window.copilotDesktop.unloadTab(tab.id))}
      onChooseFolder={() => handleOperation(window.copilotDesktop.chooseTabFolder(tab.id))}
      onShowLog={() => showLog(tab.id)} />
    const session = documentTab ? sessionWorkspace(renderSession) : renderSession(true, true)
    return withSessionProviders(<div className="session-document">{packDialog}{recent.dialog}{closeDialog}{chatCloseDialog}{documentTab && meetingStrip}{documentTools
      ? <ToolPanelWorkspace desktop={state} tools={tools} act={actOnTools} reportError={setOperationError} open={dockOpen}
          chatTab={chatPanel ? { active: chatSelected, content: chatPanel, select: showChat, close: closeChat } : null}
          onDockLayout={updateStripDock} obscured={anyModalOpen}>{session}</ToolPanelWorkspace>
      : <DetachedSessionChatDock chat={chatPanel} onLayout={updateStripDock} onClose={closeChat}>{session}</DetachedSessionChatDock>}</div>)
  }

  gitPanelAvailable.current = viewMode === 'desktop' && state.activeProfileId !== null && !generalActive

  if (viewMode === 'loading') {
    return (
      <div className="loading-screen">
        {loadError === null ? <p>Resolving the copilot CLI…</p> : <div>
          <p role="alert">Could not load the desktop. {loadError}</p>
          <button type="button" onClick={() => { setLoadError(null); setLoadAttempt(value => value + 1) }}>Retry</button>
        </div>}
      </div>
    )
  }

  if (viewMode === 'diagnostics') {
    return (
      <DiagnosticsView
        resolution={state.resolution}
        onRetry={async () => {
          const next = await window.copilotDesktop.retryResolution()
          setState(next)
        }}
        onInstall={async () => {
          const next = await window.copilotDesktop.installCopilot()
          setState(next)
        }}
        onCopyDiagnostics={() => window.copilotDesktop.copyDiagnostics()}
      />
    )
  }

  return withSessionProviders(
    <div className={`app-shell${sidebarCollapsed ? ' app-shell-sidebar-collapsed' : ''}`}>
      <Sidebar
        profiles={state.profiles}
        tabs={state.tabs}
        meetings={state.meetings ?? []}
        taskWarnings={state.taskWarnings ?? []}
        workflowTasks={state.workflowTasks ?? []}
        tieredReviewDefault={state.tieredReviewDefault}
        tieredReviews={state.tieredReviews}
        workflowFollowups={state.workflowFollowups ?? []}
        workflowPrPosts={state.workflowPrPosts ?? []}
        keepGoing={state.keepGoing ?? []}
        schedules={state.schedules ?? []}
        workflowPrPostsError={state.workflowPrPostsError ?? null}
        workflowFollowupDefaults={state.workflowFollowupDefaults??[]}
        workflowFollowupError={state.workflowFollowupError ?? null}
        workflowAutomation={state.workflowAutomation??{rules:[],previews:[]}}
        workflowAutomaticPaused={state.workflowAutomaticPaused??false}
        projectSchedules={state.projectSchedules ?? []} projectScheduleError={state.projectScheduleError ?? null}
        workflowPausedProjects={state.workflowPausedProjects??[]}
        workflowAutomationError={state.workflowAutomationError??null}
        workflowError={state.workflowError ?? null}
        workflowNotice={state.workflowNotice ?? null}
        workflowDeliveries={state.workflowDeliveries ?? []}
        workflowDeliveryError={state.workflowDeliveryError ?? null}
        installedCliVersion={state.resolution?.version ?? null}
        installedOtherCliVersions={installedOtherCliVersions}
        activeProfileId={state.activeProfileId}
        activeTabId={state.activeTabId}
        peekTabId={activePeekTabId}
        cliQuotas={cliQuotas}
        onRefreshCliQuota={handleRefreshCliQuota}
        canOpenTab={canOpenLocalTab} canOpenWslTab={canOpenWslTab} canFanOutWsl={state.maxSessionTabs - openRegularTabCount >= 2}
        collapsed={sidebarCollapsed}
        sessionNavigation={<nav className="session-navigation" aria-label="Session navigation">
          <button type="button" className="icon-button" aria-label="Back" title="Previous session"
            disabled={!state.sessionNavigation?.back} onClick={() => { setFocusedPeekTabId(null); handleOperation(window.copilotDesktop.navigateSession('back')) }}>
            <SessionArrowIcon direction="back" />
          </button>
          <button type="button" className="icon-button" aria-label="Forward" title="Next session"
            disabled={!state.sessionNavigation?.forward} onClick={() => { setFocusedPeekTabId(null); handleOperation(window.copilotDesktop.navigateSession('forward')) }}>
            <SessionArrowIcon direction="forward" />
          </button>
        </nav>}
        onProjectsOpenChange={setSidebarProjectsOpen}
        onToggleCollapsed={() => {
          setSidebarCollapsed((collapsed) => {
            const next = !collapsed
            localStorage.setItem('sidebar-collapsed', String(next))
            return next
          })
        }}
        onSelectWorkspace={openAddWorkspace}
        onActivateProfile={(profileId) => {
          setFocusedPeekTabId(null)
          void window.copilotDesktop.activateProfile(profileId).catch(error => setOperationError(errorMessage(error)))
        }}
        onRemoveProfile={(profile) => {
          if (!window.confirm(`Remove the workspace "${profile.name}" from Copilot CLI Desktop?\n\nIts project folder and files are not changed. Saved SSH connections, terminal preferences and default terminal logs for this workspace will be deleted. Logs in a custom folder are kept. Add the workspace again any time.`)) return
          handleOperation(window.copilotDesktop.removeProfile(profile.id))
        }}
        onActivateTab={handleActivateTab}
        {...(!state.multipleDocuments ? { onPopOutTab: (tabId: string) => handleOperation(window.copilotDesktop.popOutTab(tabId)) } : {})}
        onRenameTab={requestTabRename}
        onCloseTab={requestCloseTab}
        onRestartTab={(tabId) => handleOperation(window.copilotDesktop.restartTab(tabId))}
        onUnloadTab={(tabId) => handleOperation(window.copilotDesktop.unloadTab(tabId))}
        onSwitchAgent={tabId => { if (!shortcutsBlocked()) setSwitchSourceId(tabId) }}
        onShowLog={showLog}
        onMenuError={setOperationError}
        onCreateTab={(profileId) => openNewSession(profileId)}
        onCreateTabWithAttachments={() => openNewSession(null, true)}
        onFanOut={() => activeProfile && setInputDialog({
          kind: 'fan-out', profileId: activeProfile.id, value: '', pending: false, error: null,
          count: Math.max(2, Math.min(3, state.maxSessionTabs - openRegularTabCount)),
          ...(activeProfile.wsl ? { wsl: { runId: crypto.randomUUID(), target: activeProfile.wsl } } : {}),
        })}
        onOpenSettings={() => void window.copilotDesktop.openSettings()}
        onResumePicker={() => handleOperation(window.copilotDesktop.createTab('picker'))}
        onOpenRecent={recent.open}
        onOpenHistory={openHistory}
        onReopenSession={reopenSession}
        onConnectRemote={() => activeProfile && setInputDialog({ kind: 'remote', value: '', pending: false, error: null,
          workspace: workspaceIdentity(activeProfile), location: workspaceLabel(activeProfile) })}
      />
      <ImportedSessions desktop={state} reveal={revealImport}>
      <main className="main-content">
        {state.resolution?.version === null && !activeProfile?.wsl && (
          <DiagnosticsView
            compact
            resolution={state.resolution}
            onRetry={async () => {
              const next = await window.copilotDesktop.retryResolution()
              setState(next)
            }}
            onInstall={async () => {
              const next = await window.copilotDesktop.installCopilot()
              setState(next)
            }}
            onCopyDiagnostics={() => window.copilotDesktop.copyDiagnostics()}
          />
        )}
        {operationError && <OperationError message={operationError} onDismiss={() => setOperationError(null)} />}
        {state.activeProfileId === null ? (
          <div className="empty-state welcome-state">
            <div className="welcome-mark" aria-hidden="true">C</div>
            <h1>Start with a workspace</h1>
            <p>Add a project folder, clone a repository or create a general workspace. Start a session when you’re ready.</p>
            <button type="button" className="primary-button" onClick={openAddWorkspace}>
              Add workspace
            </button>
          </div>
        ) : (
          <>
          {clone.notice}
          {importNotice && <div className="agent-switch-notice" role="status">
            <span>{importNotice}</span>
            <button type="button" className="icon-button" aria-label="Dismiss import notice" onClick={() => setImportNotice(null)}>×</button>
          </div>}
          {agentSwitch && activeWorkspaceTabId === agentSwitch.tabId && <div className="agent-switch-notice" role="status">
            <span>Continuing with <strong>{sessionCliLabel(agentSwitch.cli)}</strong></span>
            <button type="button" aria-haspopup="dialog" onClick={() => setAgentSwitch({ ...agentSwitch, showHistory: true })}>
              View history ({agentSwitch.turns.length})
            </button>
            {returnTab && <button type="button" title={returnTab.title} onClick={() => {
              handleActivateTab(returnTab.id)
              setAgentSwitch(null)
            }}>Back to {sessionCliLabel(returnTab.cli)}</button>}
            <button type="button" className="icon-button" aria-label="Dismiss agent switch" onClick={() => setAgentSwitch(null)}>×</button>
          </div>}
          {meetingStrip}
          <ToolPanelWorkspace desktop={state} tools={tools} act={actOnTools} reportError={setOperationError} open={dockOpen} onDockLayout={updateStripDock}
            chatTab={chatPanel ? { active: chatSelected, content: chatPanel, select: showChat, close: closeChat } : null}
            obscured={anyModalOpen || sidebarProjectsOpen || fanOutNotice !== null}>
            {sessionWorkspace()}
          </ToolPanelWorkspace>
          </>
        )}
      </main>
      {fanOutNotice && (
        <div className="fan-out-notice" role="status">
          {typeof fanOutNotice === 'string' ? <span>{fanOutNotice}</span> : <WslFanOutReport key={fanOutNotice.runId} data={fanOutNotice} />}
          <button type="button" className="icon-button" aria-label="Dismiss" onClick={() => setFanOutNotice(null)}>×</button>
        </div>
      )}
      {packDialog}
      {agentSwitch?.showHistory && <SwitchHistoryDialog result={agentSwitch}
        onClose={() => setAgentSwitch({ ...agentSwitch, showHistory: false })} />}
      {switchSourceId && <SwitchAgentDialog key={switchSourceId} tabId={switchSourceId}
        atLimit={openRegularTabCount >= state.maxSessionTabs} onClose={result => {
          if (!result) pendingCloseFocusRef.current = { tabId: switchSourceId, source: 'sidebar' }
          setSwitchSourceId(null)
          if (!result) return
          setFocusedPeekTabId(null)
          setAgentSwitch({ ...result, sourceId: switchSourceId })
          requestAnimationFrame(() => document.querySelector<HTMLElement>(SESSION_TERMINAL_INPUT)?.focus())
        }} />}
      {recent.dialog}
      {history && (
        <SessionHistoryDialog entries={history.entries} loadError={history.loadError} pendingSessionId={history.pendingSessionId}
          openError={history.openError} onOpen={openFromHistory} onClose={closeHistory} />
      )}
      {closeDialog}
      {chatCloseDialog}
      {importReview ? (
        <SessionTransferPanel preview={{ mode: 'import', data: importReview.data }} desktop={state}
          dialogProfileId={importReview.profileId} close={(notice, started) => {
            setInputDialog(current => {
              if (current?.kind !== 'new-session' || current.importReview !== importReview) return current
              return notice ? null : { ...current, importReview: null }
            })
            if (notice) setImportNotice(started ? null : notice)
          }} />
      ) : inputDialog && (
        <div className="dialog-backdrop" role="presentation">
          <form className="input-dialog" role="dialog" aria-modal="true" aria-labelledby="input-dialog-title" onSubmit={submitInputDialog}>
            {inputDialog.kind === 'new-session' && newSessionProfile && !inputDialog.attachments && (
              <button type="button" className="import-session-button" disabled={inputDialog.pending}
                onClick={() => void pickImport()}>Import session…</button>
            )}
            <h2 id="input-dialog-title">
              {inputDialog.kind === 'add-workspace' ? 'Add workspace' : inputDialog.kind === 'remote' ? 'Connect to remote session' : inputDialog.kind === 'fork' ? (inputDialog.cli === 'antigravity' ? 'Fork into new tab' : 'Fork into side chat') : inputDialog.kind === 'fan-out' ? 'Fan out into several sessions' : inputDialog.kind === 'new-session' ? (inputDialog.attachments ? 'New session with attachments' : 'New session') : 'Rename session'}
            </h2>
            {inputDialog.kind === 'remote' && <p>Connect using Copilot in {inputDialog.location}. The remote host controls access. This connection is not saved.</p>}
            {inputDialog.kind === 'fork' && inputDialog.cli === 'antigravity' && (
              <>
                <p>Copy the saved conversation into a new Antigravity tab. Future messages stay separate.</p>
                <p><strong>The new tab can edit shared files.</strong> It uses normal workspace permissions and shares the original folder and artifacts.
                  Configured MCP servers and hooks may run when you fork.</p>
                <p className="fork-hint">Source session <code>{inputDialog.sourceSessionId}</code>. If you switched conversations in the CLI, check this ID first.</p>
              </>
            )}
            {inputDialog.kind === 'fork' && inputDialog.cli !== 'antigravity' && (
              <>
                <p>Copies saved history into a separate right-hand terminal. The main session keeps running; later messages are not merged.</p>
                <label htmlFor="fork-source-id">Source session UUID</label>
                <input id="fork-source-id" type="text" value={inputDialog.sourceSessionId} required maxLength={36} disabled={inputDialog.pending}
                  onChange={(event) => setInputDialog({ ...inputDialog, sourceSessionId: event.target.value, error: null })} />
                {inputDialog.cli && isSideChatOtherCli(inputDialog.cli) ? (
                  <>
                    <p className="fork-hint">Last ID known to Desktop. If you used /resume, /new, or /clear inside {sessionCliLabel(inputDialog.cli)}, enter the current session ID here. It must be a session that ran in this tab’s folder.</p>
                    <p className="fork-hint">{otherCliSideChatWarning(inputDialog.cli)} Both sessions share files. Unfinished output may not yet be saved.</p>
                  </>
                ) : (
                  <>
                    <p className="fork-hint">Last ID known to Desktop. If you used /fork, /resume, /new, or /clear inside Copilot, check /session and enter the current ID here.</p>
                    <p className="fork-hint">Read/search tools only. Both sessions share files; this is not an OS sandbox and does not isolate local hooks or manually entered commands. Unfinished output may not yet be saved.</p>
                  </>
                )}
              </>
            )}
            {inputDialog.kind === 'fan-out' && (
              <>
                <p>Starts the same task in several fresh sessions, each in its own Git worktree, one after another. The task is pasted into each prompt box; nothing is sent until you press Enter in each session.</p>
                <p className="fork-hint">Each session is a separate Copilot conversation and uses premium requests on its own.</p>
                {inputDialog.wsl && <p className="wsl-fan-out-preview">
                  <strong>{inputDialog.wsl.target.name}</strong> · <code>{inputDialog.wsl.target.root}</code><br />
                  Each branch starts at the current commit. Uncommitted changes stay here. Check folder trust in each tab.
                </p>}
                <label htmlFor="fan-out-count">Sessions</label>
                <select id="fan-out-count" value={inputDialog.count} disabled={inputDialog.pending}
                  onChange={(event) => setInputDialog({ ...inputDialog, count: Number(event.target.value), error: null })}>
                  {[2, 3, 4, 5].map((n) => <option key={n} value={n} disabled={n > state.maxSessionTabs - openRegularTabCount}>{n}</option>)}
                </select>
              </>
            )}
            {inputDialog.kind === 'add-workspace' && (
              <div className="input-dialog-choices" role="radiogroup" aria-label="Workspace type">
                <label className="input-dialog-check">
                  {/* This dialog opens without its text field, so the choice takes the focus: otherwise it stays in the terminal. */}
                  <input type="radio" name="workspace-type" autoFocus checked={inputDialog.mode === 'project'} disabled={dialogPending}
                    onChange={() => setInputDialog({ ...inputDialog, mode: 'project', value: '', distro: undefined, error: null })} />
                  <span><strong>Project folder</strong><small>A folder on this computer that you choose next.</small></span>
                </label>
                <label className="input-dialog-check">
                  <input type="radio" name="workspace-type" checked={inputDialog.mode === 'general'} disabled={dialogPending}
                    onChange={() => setInputDialog({ ...inputDialog, mode: 'general', value: '', distro: undefined, error: null })} />
                  <span><strong>General</strong><small>For work with no project, like investigating this computer. The app makes a folder for it.</small></span>
                </label>
                {isWindows && <label className="input-dialog-check">
                  <input type="radio" name="workspace-type" checked={inputDialog.mode === 'wsl'} disabled={dialogPending}
                    onChange={() => setInputDialog({ ...inputDialog, mode: 'wsl', value: '', error: null })} />
                  <span><strong>WSL</strong><small>Open a Linux folder and run sessions, terminals and Git in its distribution.</small></span>
                </label>}
                <label className="input-dialog-check">
                  <input type="radio" name="workspace-type" checked={cloning} disabled={dialogPending}
                    onChange={() => setInputDialog({ ...inputDialog, mode: 'clone', value: '', distro: undefined, error: null })} />
                  <span><strong>Clone repository…</strong><small>Download a Git repository into a new folder on this computer{isWindows ? ' or in WSL' : ''}.</small></span>
                </label>
              </div>
            )}
            {clone.fields}
            {inputDialog.kind === 'add-workspace' && inputDialog.mode === 'wsl' && (
              <WslPicker disabled={inputDialog.pending} distro={inputDialog.distro} path={inputDialog.value}
                change={(distro, value) => setInputDialog(current =>
                  current?.kind === 'add-workspace' && current.mode === 'wsl' && !current.pending
                    ? { ...current, distro, value, error: null } : current)} />
            )}
            {inputDialog.kind === 'new-session' && newSessionDefault !== null && (!inputDialog.attachments || newSessionProfile?.wsl) && (
              <>
                <label htmlFor="new-session-cli">Run</label>
                <select id="new-session-cli" name="cli" disabled={inputDialog.pending} value={inputDialog.cli}
                  onChange={(event) => setInputDialog({ ...inputDialog, cli: event.target.value as CliChoice, explicitCli: true, error: null })}>
                  <option value={AUTO_CLI} disabled={allDisabled}>Auto (most limit left)</option>
                  {SESSION_CLIS.map((cli) => {
                    const choice = sessionClis?.find((candidate) => candidate.cli === cli)
                    return <option key={cli} value={cli} disabled={disabledClis.includes(cli)}>
                      {sessionCliLabel(cli)}{disabledClis.includes(cli) ? ' (disabled)' : choice?.error ? ' (not found)' : choice?.version && (cli !== 'copilot' || newSessionProfile?.wsl) ? ` ${choice.version}` : ''}
                    </option>
                  })}
                </select>
                {newSessionAuto && <p className="fork-hint" role="status">{autoCliText(autoCli)}</p>}
              </>
            )}
            {(inputDialog.kind !== 'add-workspace' || inputDialog.mode === 'general') && <>
            <label htmlFor="input-dialog-value">
              {inputDialog.kind === 'add-workspace' ? 'Workspace name' : inputDialog.kind === 'remote' ? 'Remote Copilot session or task ID' : inputDialog.kind === 'fan-out' ? 'Task for every session' : inputDialog.kind === 'new-session' ? 'Session name' : 'Session title'}
            </label>
            <input
              id="input-dialog-value"
              type="text"
              autoFocus
              maxLength={inputDialog.kind === 'add-workspace' ? 60 : inputDialog.kind === 'remote' ? 128 : inputDialog.kind === 'fan-out' ? 4000 : MAX_SESSION_TITLE_CHARS}
              value={inputDialog.value}
              placeholder={(newSessionOther ? sessionCliLabel(newSessionCli) : newSessionDefault) ?? undefined}
              disabled={inputDialog.pending}
              onChange={(event) => setInputDialog({ ...inputDialog, value: event.target.value, error: null })}
            />
            </>}
            {inputDialog.kind === 'fan-out' && inputDialog.wsl && inputDialog.value.trim() &&
              <p className="wsl-fan-out-preview"><strong>Preview for {inputDialog.count} sessions</strong><br />{inputDialog.value.trim()}</p>}
            {inputDialog.kind === 'add-workspace' && inputDialog.mode === 'general' && (
              <p className="fork-hint">The folder is created in your Documents folder, under Copilot Workspaces.</p>
            )}
            {inputDialog.kind === 'new-session' && newSessionDefault !== null && !newSessionProfile?.general && !newSessionProfile?.wsl && (
              <>
                <label htmlFor="new-session-start-in">Start in</label>
                <select id="new-session-start-in" name="start-in" disabled={inputDialog.pending || !newSessionFresh}
                  title={newSessionFresh ? undefined : 'This project resumes an earlier session, which keeps the folder it ran in.'}
                  value={newSessionStart?.value ?? 'folder'}
                  onChange={(event) => {
                    const choice = event.target.value
                    setInputDialog(choice.startsWith('existing:')
                      ? { ...inputDialog, worktree: false, worktreePath: choice.slice('existing:'.length), error: null }
                      : { ...inputDialog, worktree: choice === 'new', worktreePath: null, error: null })
                  }}>
                  <option value="folder">The project folder</option>
                  <option value="new">A new Git worktree</option>
                  {newSessionWorktrees.map((worktree) => {
                    const users = state.tabs.filter((tab) => tab.worktree && tab.worktree.path.toLowerCase() === worktree.path.toLowerCase()).map((tab) => tab.title)
                    return <option key={worktree.path} value={`existing:${worktree.path}`} title={worktree.path}>
                      Worktree {worktree.branch ?? `${worktree.name} (detached)`}{users.length > 0 ? ` · used by ${users.join(', ')}` : ''}
                    </option>
                  })}
                </select>
              </>
            )}
            {inputDialog.kind === 'new-session' && newSessionProfile?.wsl && (
              <>
                <label htmlFor="new-session-start-in">Start in</label>
                <select id="new-session-start-in" name="start-in" disabled={inputDialog.pending}
                  value={newSessionStart?.value ?? 'folder'}
                  onChange={(event) => {
                    const choice = event.target.value
                    setInputDialog(choice.startsWith('existing:')
                      ? { ...inputDialog, worktree: false, worktreePath: choice.slice('existing:'.length), error: null }
                      : { ...inputDialog, worktree: choice === 'new', worktreePath: null, error: null })
                  }}>
                  <option value="folder">The project folder</option>
                  <option value="new">A new Git worktree</option>
                  {newSessionWorktrees.map((worktree) => {
                    const users = wslWorktreeUsers(worktree.path)
                    return <option key={worktree.path} value={`existing:${worktree.path}`} title={worktree.path}>
                      Worktree {worktree.branch ?? `${worktree.name} (detached)`}{users.length > 0 ? ` · used by ${users.join(', ')}` : ''}
                    </option>
                  })}
                </select>
              </>
            )}
            {inputDialog.kind === 'new-session' && newSessionDefault !== null && newSessionOther && !newSessionProfile?.wsl && (
              <p className="fork-hint">
                The tab is {sessionCliLabel(newSessionCli)} itself, with its own sign-in, settings and approvals.
                Permission presets and tasks are for Copilot sessions{isSideChatOtherCli(newSessionCli) ? '' : ', and so are side chats'}; it can still join a meeting as an outside agent.
                {newSessionWorktree
                  ? <> It starts in its own Git worktree and branch, <code>{worktreeNamePrefix(inputDialog.value.trim() || sessionCliLabel(newSessionCli))}-…</code>.</>
                  : newSessionExisting !== null
                    ? <> It starts in the existing worktree <code>{newSessionExisting}</code>, on whatever it has checked out.</>
                    : <> It starts in the project folder.</>}
                <> See Settings → CLI updates for automatic updates. For manual updates, use <code>{OTHER_CLI_UPDATES[newSessionCli].command}</code> or follow the
                  <button type="button" className="link-button"
                    onClick={() => { void window.copilotDesktop.openExternalUrl(OTHER_CLI_UPDATES[newSessionCli].url).catch((error: unknown) => setOperationError(errorMessage(error))) }}> update instructions for your installation</button>.</>
              </p>
            )}
            {inputDialog.kind === 'new-session' && newSessionProfile?.wsl && <p className="fork-hint">
              {workspaceLabel(newSessionProfile)}<br />{sessionClis === null ? 'Checking Linux CLIs…'
                : 'Uses Linux sign-in and CLI settings. Select Attach files at the prompt to insert Linux paths.'}
              {newSessionWslWorktree && <><br />Desktop creates the worktree and its branch, <code>{worktreeNamePrefix(inputDialog.value.trim() || newSessionProfile.name)}-…</code>,
                in Linux next to the repository, and the session starts there as a tab of this workspace. A large repository can take a while.
                Your cleanup setting applies when this tab closes. Check the worktree under Git → Branches.</>}
              {newSessionWslExisting !== null && <><br />It starts in the existing worktree <code>{newSessionWslExisting}</code>, on whatever it has checked out,
                as a tab of this workspace.</>}
            </p>}
            {inputDialog.kind === 'new-session' && blockedCli && <p className="input-dialog-error" role="alert">
              {allDisabled ? 'All CLIs are disabled. Enable one in Settings → Enabled CLIs.' : disabledCliReason(newSessionCli)}{' '}
              <button type="button" onClick={() => void window.copilotDesktop.openSettings()}>Open Settings</button>
            </p>}
            {inputDialog.kind === 'new-session' && !blockedCli && newSessionCliMissing && (
              <p className="input-dialog-error" role="alert">{newSessionCliMissing.error?.split('\n', 1)[0]}</p>
            )}
            {inputDialog.kind === 'new-session' && newSessionDefault !== null && (newSessionFresh || newSessionProfile?.wsl) && (
              <p className="fork-hint">
                Leave the name blank for Desktop to name the tab from local history after a useful request finishes.
                {!newSessionOther && <> The tab follows Copilot’s own name when available.</>}
                {!newSessionOther && !newSessionProfile?.wsl && newSessionWorktree && <> It starts in its own Git worktree and branch, <code>{worktreeNamePrefix(inputDialog.value.trim() || newSessionDefault)}-…</code>.</>}
                {!newSessionOther && !newSessionProfile?.wsl && newSessionExisting !== null && <> It starts in the existing worktree <code>{newSessionExisting}</code>, on whatever it has checked out.</>}
              </p>
            )}
            {inputDialog.error && <p className="input-dialog-error" role="alert">{inputDialog.error}</p>}
            {cloning ? clone.actions : <div className="input-dialog-actions">
              {inputDialog.kind === 'fan-out' && inputDialog.wsl && inputDialog.pending
                ? <button type="button" disabled={inputDialog.stopping} onClick={() => {
                  setInputDialog({ ...inputDialog, stopping: true })
                  void window.copilotDesktop.stopWslFanOut(inputDialog.wsl!.runId).catch(error => {
                    setInputDialog(current => current === null || current.kind !== 'fan-out' ? current : { ...current, stopping: false, error: errorMessage(error) })
                  })
                }}>{inputDialog.stopping ? 'Stopping after the current step…' : 'Stop'}</button>
                : <button type="button" disabled={inputDialog.pending} onClick={() => setInputDialog(null)}>Cancel</button>}
              <button type="submit" className="primary-button" disabled={inputDialog.pending
                || (inputDialog.kind === 'fan-out' && inputDialog.count > state.maxSessionTabs - openRegularTabCount)
                || (inputDialog.kind === 'add-workspace' && inputDialog.mode === 'wsl' && (!inputDialog.distro || !inputDialog.value))
                || (newSessionAuto && !(autoCli?.settled && autoCli.cli))
                || (inputDialog.kind === 'new-session' && !!newSessionProfile?.wsl && !sessionClis?.length)
                || (inputDialog.kind === 'new-session' && (blockedCli || newSessionCliMissing !== null))}>
                {inputDialog.pending ? (inputDialog.kind === 'fan-out' ? 'Starting sessions…' : 'Working…') : inputDialog.kind === 'add-workspace'
                  ? (inputDialog.mode === 'wsl' ? (inputDialog.error ? 'Retry opening WSL folder' : 'Open WSL folder') : inputDialog.mode === 'general' ? 'Create workspace' : 'Choose folder…')
                  : inputDialog.kind === 'remote' ? 'Connect' : inputDialog.kind === 'fork' ? (inputDialog.cli === 'antigravity' ? 'Fork into new tab' : 'Fork side chat') : inputDialog.kind === 'fan-out' ? `Start ${inputDialog.count} sessions` : inputDialog.kind === 'new-session' ? (inputDialog.attachments ? 'Choose files…' : 'Start session') : 'Rename'}
              </button>
            </div>}
          </form>
        </div>
      )}
      {fileTarget && <WslFiles target={fileTarget} close={() => setFileTarget(null)} />}
      </ImportedSessions>
    </div>
  )
}
