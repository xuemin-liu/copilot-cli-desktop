/**
 * window.copilotDesktop, the session-control part. Its calls are answered in src/main/main-ipc-session-control.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type {
  DesktopSessionQuery,
  SessionTriageAction,
} from '../main/desktop-session-catalog.js'
import type { DesktopState } from '../main/types.js'
import type { DesktopBridgeParts } from './parts.js'

export interface SessionControlBridge {
  openSessionHistory(sessionId: string): Promise<DesktopState>
  continueWslSession(filter: DesktopSessionQuery): Promise<DesktopState>
  openDesktopSession(id: string, collectionId?: string | null): Promise<DesktopState>
  saveSessionSummary(id: string, summary: string): Promise<void>
  setSessionTriage(id: string, action: SessionTriageAction): Promise<void>
  onSessionClockResumed(listener: () => void): () => void
  restartTab(tabId: string): Promise<DesktopState>
  useCliSettings(tabId: string, keys: string[]): Promise<DesktopState>
  /** For a tab whose folder is missing: pick a replacement folder, confirm what it changes, and start the tab there. */
  chooseTabFolder(tabId: string): Promise<DesktopState>
  unloadTab(tabId: string): Promise<DesktopState>
  forkAntigravityTab(tabId: string, sourceId: string, title: string): Promise<DesktopState>
  forkSideChat(tabId: string, sourceSessionId: string, title: string): Promise<DesktopState>
  writeTab(tabId: string, data: string, gitCursorContext?: string, cursorReport?: boolean): Promise<{ gitCursorContextAttached: boolean; voiceArmed?: boolean }>
  retryCodexVoice(tabId: string, processId: number, sequence: number): Promise<boolean>
}

export const sessionControlBridge = ({ ipcRenderer, listen }: DesktopBridgeParts): SessionControlBridge => ({
  openSessionHistory: (sessionId) => ipcRenderer.invoke('desktop:open-session-history', sessionId),
  continueWslSession: (filter) => ipcRenderer.invoke('desktop:continue-wsl-session', filter),
  openDesktopSession: (id, collectionId) => ipcRenderer.invoke('desktop:open-desktop-session', id, collectionId),
  saveSessionSummary: (id, summary) => ipcRenderer.invoke('desktop:save-session-summary', id, summary),
  setSessionTriage: (id, action) => ipcRenderer.invoke('desktop:set-session-triage', id, action),
  onSessionClockResumed: listener => listen('desktop:session-clock-resumed', listener),
  restartTab: (tabId) => ipcRenderer.invoke('desktop:restart-tab', tabId),
  useCliSettings: (tabId, keys) => ipcRenderer.invoke('desktop:use-cli-settings', tabId, keys),
  chooseTabFolder: (tabId) => ipcRenderer.invoke('desktop:choose-tab-folder', tabId),
  unloadTab: (tabId) => ipcRenderer.invoke('desktop:unload-tab', tabId),
  forkAntigravityTab: (tabId, sourceId, title) => ipcRenderer.invoke('desktop:fork-antigravity-tab', tabId, sourceId, title),
  forkSideChat: (tabId, sourceSessionId, title) => ipcRenderer.invoke('desktop:fork-side-chat', tabId, sourceSessionId, title),
  writeTab: (tabId, data, gitCursorContext, cursorReport) => ipcRenderer.invoke('desktop:write-tab', tabId, data, gitCursorContext, cursorReport),
  retryCodexVoice: (tabId, processId, sequence) => ipcRenderer.invoke('desktop:retry-codex-voice', tabId, processId, sequence),
})
