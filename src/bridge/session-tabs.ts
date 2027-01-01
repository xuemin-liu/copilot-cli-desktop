/**
 * window.copilotDesktop, the session-tabs part. Its calls are answered in src/main/main-ipc-session-tabs.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type { AutoCliAnswer } from '../main/auto-cli.js'
import type {
  DesktopSessionQuery,
  DesktopSessionsPage,
} from '../main/desktop-session-catalog.js'
import type { ResumeMode } from '../main/resume-args.js'
import type {
  AgentSwitchPreview,
  AgentSwitchResult,
} from '../main/session-agent-switch.js'
import type {
  SessionCli,
  SessionCliChoice,
} from '../main/session-cli.js'
import type { NewSessionOptions } from '../main/session-name.js'
import type { SessionNavigationDirection } from '../main/session-navigation.js'
import type {
  DesktopState,
  FanOutResult,
  SessionHistoryEntry,
  SessionWorktreeInfo,
  SidebarView,
} from '../main/types.js'
import type {
  DesktopBridgeParts,
  IpcListener,
} from './parts.js'

export interface SessionTabsBridge {
  getState(): Promise<DesktopState>
  /** `title` names the session; empty or absent uses the project's name. */
  createTab(resumeMode?: ResumeMode | null, profileId?: string, title?: string | null, options?: NewSessionOptions | null): Promise<DesktopState>
  /** The project's existing linked worktrees a new session can start in, read from the filesystem. */
  listSessionWorktrees(profileId: string): Promise<SessionWorktreeInfo[]>
  /** The CLIs a new session tab can run, and whether each was found on this computer. */
  listSessionClis(profileId?: string): Promise<SessionCliChoice[]>
  /** The CLI Auto takes in this workspace. `wait`: read the limits that are missing or old first, which can take 30 seconds. */
  autoCli(profileId: string, wait: boolean): Promise<AutoCliAnswer>
  createTabWithAttachments(title?: string | null, options?: NewSessionOptions | null): Promise<DesktopState>
  newSessionFromWindow(): Promise<void>
  /** The menu or tray asked for a new session; the renderer names it in its dialog first. */
  onNewSessionRequest(listener: (attachments: boolean) => void): () => void
  /** Ctrl/Cmd+W or Ctrl/Cmd+T arrived as a menu accelerator; the page decides what has focus. */
  onTabShortcutRequest(listener: (key: 'w' | 't') => void): () => void
  /** Ctrl/Cmd+, arrived as a menu accelerator in the main window; the page opens Settings unless a dialog is open. */
  onSettingsShortcutRequest(listener: () => void): () => void
  listSessionHistory(): Promise<SessionHistoryEntry[]>
  previewAgentSwitch(tabId: string): Promise<AgentSwitchPreview>
  cancelAgentSwitch(token: string): Promise<void>
  switchSessionAgent(token: string, cli: SessionCli, title: string): Promise<AgentSwitchResult>
  listDesktopSessions(filter: DesktopSessionQuery): Promise<DesktopSessionsPage>
  reopenSession(): Promise<void>
  onReopenSessionRequest(listener: () => void): () => void
  onSessionHistoryRequest(listener: () => void): () => void
  /** The View menu picked a sidebar grouping or order. */
  onSidebarViewRequest(listener: (change: Partial<SidebarView>) => void): () => void
  fanOut(profileId: string, label: string, count: number, wsl?: import('../main/types.js').WslFanOutRequest): Promise<FanOutResult>
  stopWslFanOut(runId: string): Promise<void>
  pasteWslFanOut(runId: string, tabId: string, prompt: string): Promise<import('../main/types.js').WslFanOutPaste>
  activateTab(tabId: string): Promise<DesktopState>
  setConversationOnly(tabId: string, enabled: boolean): Promise<void>
  readConversation(tabId: string): Promise<import('../main/conversation-view.js').ConversationView>
  readPendingEdit(tabId: string): Promise<import('../main/pending-edit.js').PendingEdit | null>
  documentPeek(tabId: string, action: 'show' | 'hide' | 'focus' | 'blur'): Promise<void>
  setFocusedPeekTab(tabId: string | null): Promise<void>
  onPeekReviewerRequest(listener: (payload: { tabId: string; peekKey: string }) => void): () => void
  onHidePeekRequest(listener: () => void): () => void
  onClearPeekFocusRequest(listener: (tabId: string | null) => void): () => void
  navigateSession(direction: SessionNavigationDirection): Promise<DesktopState>
  popOutTab(tabId: string): Promise<DesktopState>
  dockTab(tabId: string): Promise<DesktopState>
  renameFromHistory(tabId: string): Promise<string | import('../main/wsl-history-model.js').HistoryTitleNotice | null>
  renameTab(tabId: string, title: string): Promise<DesktopState>
  closeTab(tabId: string, summaryToken?: string): Promise<DesktopState>
  prepareCloseSummary(tabId: string, requestId: string): Promise<import('../main/session-close-summary.js').CloseSummaryPreview | null>
  refineCloseSummary(tabId: string, requestId: string, token: string): Promise<import('../main/session-close-summary.js').CloseSummaryPreview | null>
  cancelCloseSummary(requestId: string): Promise<void>
  onStateChanged(listener: (state: DesktopState) => void): () => void
}

export const sessionTabsBridge = ({ ipcRenderer }: DesktopBridgeParts): SessionTabsBridge => ({
  getState: () => ipcRenderer.invoke('desktop:get-state'),
  createTab: (resumeMode, profileId, title, options) => ipcRenderer.invoke('desktop:create-tab', resumeMode ?? null, profileId, title ?? null, options ?? null),
  listSessionWorktrees: (profileId) => ipcRenderer.invoke('desktop:list-session-worktrees', profileId),
  listSessionClis: profileId => ipcRenderer.invoke('desktop:list-session-clis', profileId),
  autoCli: (profileId, wait) => ipcRenderer.invoke('desktop:auto-cli', profileId, wait),
  createTabWithAttachments: (title, options) => ipcRenderer.invoke('desktop:create-tab-with-attachments', title ?? null, options ?? null),
  newSessionFromWindow: () => ipcRenderer.invoke('desktop:new-session-from-window'),
  onNewSessionRequest: (listener) => {
    const handler: IpcListener = (_event, attachments) => listener(attachments === true)
    ipcRenderer.on('desktop:new-session-request', handler)
    return () => ipcRenderer.removeListener('desktop:new-session-request', handler)
  },
  onTabShortcutRequest: (listener) => {
    const handler: IpcListener = (_event, key) => { if (key === 'w' || key === 't') listener(key) }
    ipcRenderer.on('desktop:tab-shortcut-request', handler)
    return () => ipcRenderer.removeListener('desktop:tab-shortcut-request', handler)
  },
  onSettingsShortcutRequest: (listener) => {
    const handler: IpcListener = () => listener()
    ipcRenderer.on('desktop:settings-shortcut-request', handler)
    return () => ipcRenderer.removeListener('desktop:settings-shortcut-request', handler)
  },
  listSessionHistory: () => ipcRenderer.invoke('desktop:list-session-history'),
  previewAgentSwitch: (tabId) => ipcRenderer.invoke('desktop:preview-agent-switch', tabId),
  cancelAgentSwitch: (token) => ipcRenderer.invoke('desktop:cancel-agent-switch', token),
  switchSessionAgent: (token, cli, title) => ipcRenderer.invoke('desktop:switch-session-agent', token, cli, title),
  listDesktopSessions: (filter) => ipcRenderer.invoke('desktop:list-desktop-sessions', filter),
  reopenSession: () => ipcRenderer.invoke('desktop:reopen-session'),
  onReopenSessionRequest: (listener) => {
    const handler: IpcListener = () => listener()
    ipcRenderer.on('desktop:reopen-session-request', handler)
    return () => ipcRenderer.removeListener('desktop:reopen-session-request', handler)
  },
  onSessionHistoryRequest: (listener) => {
    const handler: IpcListener = () => listener()
    ipcRenderer.on('desktop:session-history-request', handler)
    return () => ipcRenderer.removeListener('desktop:session-history-request', handler)
  },
  onSidebarViewRequest: (listener) => {
    const handler: IpcListener = (_event, change) => listener(change)
    ipcRenderer.on('desktop:sidebar-view-request', handler)
    return () => ipcRenderer.removeListener('desktop:sidebar-view-request', handler)
  },
  fanOut: (profileId, label, count, wsl) => ipcRenderer.invoke('desktop:fan-out', profileId, label, count, wsl),
  stopWslFanOut: runId => ipcRenderer.invoke('desktop:stop-wsl-fan-out', runId),
  pasteWslFanOut: (runId, tabId, prompt) => ipcRenderer.invoke('desktop:paste-wsl-fan-out', runId, tabId, prompt),
  activateTab: (tabId) => ipcRenderer.invoke('desktop:activate-tab', tabId),
  setConversationOnly: (tabId, enabled) => ipcRenderer.invoke('desktop:set-conversation-only', tabId, enabled),
  readConversation: tabId => ipcRenderer.invoke('desktop:read-conversation', tabId),
  readPendingEdit: tabId => ipcRenderer.invoke('desktop:read-pending-edit', tabId),
  documentPeek: (tabId, action) => ipcRenderer.invoke('desktop:document-peek', tabId, action),
  setFocusedPeekTab: (tabId) => ipcRenderer.invoke('desktop:focused-peek-tab', tabId ?? null),
  onPeekReviewerRequest: (listener) => {
    const handler: IpcListener = (_event, payload) => {
      if (payload && typeof payload.tabId === 'string' && typeof payload.peekKey === 'string') {
        listener({ tabId: payload.tabId, peekKey: payload.peekKey })
      }
    }
    ipcRenderer.on('desktop:peek-reviewer-request', handler)
    return () => ipcRenderer.removeListener('desktop:peek-reviewer-request', handler)
  },
  onHidePeekRequest: (listener) => {
    const handler: IpcListener = () => listener()
    ipcRenderer.on('desktop:hide-peek-request', handler)
    return () => ipcRenderer.removeListener('desktop:hide-peek-request', handler)
  },
  onClearPeekFocusRequest: (listener) => {
    const handler: IpcListener = (_event, tabId) => listener(typeof tabId === 'string' ? tabId : null)
    ipcRenderer.on('desktop:clear-peek-focus-request', handler)
    return () => ipcRenderer.removeListener('desktop:clear-peek-focus-request', handler)
  },
  navigateSession: (direction) => ipcRenderer.invoke('desktop:navigate-session', direction),
  popOutTab: (tabId) => ipcRenderer.invoke('desktop:pop-out-tab', tabId),
  dockTab: (tabId) => ipcRenderer.invoke('desktop:dock-tab', tabId),
  renameFromHistory: tabId => ipcRenderer.invoke('desktop:rename-from-history', tabId),
  renameTab: (tabId, title) => ipcRenderer.invoke('desktop:rename-tab', tabId, title),
  closeTab: (tabId, summaryToken) => ipcRenderer.invoke('desktop:close-tab', tabId, summaryToken),
  prepareCloseSummary: (tabId, requestId) => ipcRenderer.invoke('desktop:prepare-close-summary', tabId, requestId),
  refineCloseSummary: (tabId, requestId, token) => ipcRenderer.invoke('desktop:refine-close-summary', tabId, requestId, token),
  cancelCloseSummary: (requestId) => ipcRenderer.invoke('desktop:cancel-close-summary', requestId),
  onStateChanged: (listener) => {
    const handler: IpcListener = (_event, state) => listener(state)
    ipcRenderer.on('desktop:state-changed', handler)
    return () => ipcRenderer.removeListener('desktop:state-changed', handler)
  },
})
