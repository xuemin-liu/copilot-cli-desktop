/**
 * window.copilotDesktop, the terminal part. Its calls are answered in src/main/main-ipc-terminal.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type { DesktopState } from '../main/types.js'
import type {
  TabExitPayload,
  TabOutputPayload,
} from '../renderer/global.js'
import type {
  DesktopBridgeParts,
  IpcListener,
} from './parts.js'

export interface TerminalBridge {
  connectRemoteSession(sessionId: string, workspace: string): Promise<DesktopState>
  resizeTab(tabId: string, cols: number, rows: number): Promise<void>
  getTabBacklog(tabId: string): Promise<string>
  /** Whether a fan-out session can take the task in its prompt box yet. */
  fanOutPaste(tabId: string, prompt: string): Promise<boolean>
  fanOutReadiness(tabId: string): Promise<import('../main/fan-out-readiness.js').FanOutReadiness>
  getTabSnapshot(tabId: string): Promise<{ data: string; sequence: number }>
  openSettings(): Promise<void>
  showSessionLog(tabId: string): Promise<void>
  readClipboardText(): Promise<string>
  copyText(text: string): Promise<void>
  showTerminalContextMenu(text: string): Promise<void>
  /** A native menu at the pointer, or at `position` when it was opened with the keyboard. Answers with the chosen id, or null. */
  showItemMenu(items: import('../main/native-item-menu.js').ItemMenuEntry[], position: { x: number; y: number } | null): Promise<string | null>
  listTerminalPulls(tabId: string, id: string, page: import('../main/terminal-pr-preview-types.js').TerminalPullPage | null, processId: number | null): Promise<import('../main/terminal-pr-preview-types.js').TerminalPullDiscovery>
  previewTerminalPull(tabId: string, id: string, url: string, processId: number | null): Promise<import('../main/terminal-pr-preview-types.js').TerminalPullPreview>
  cancelTerminalPullPreview(tabId: string, id: string): Promise<void>
  openExternalUrl(url: string): Promise<void>
  copyDiagnostics(): Promise<void>
  retryResolution(): Promise<DesktopState>
  installCopilot(): Promise<DesktopState>
  onTabOutput(listener: (payload: TabOutputPayload) => void): () => void
  onTabExit(listener: (payload: TabExitPayload) => void): () => void
}

export const terminalBridge = ({ ipcRenderer }: DesktopBridgeParts): TerminalBridge => ({
  connectRemoteSession: (sessionId, workspace) => ipcRenderer.invoke('desktop:connect-remote-session', sessionId, workspace),
  resizeTab: (tabId, cols, rows) => ipcRenderer.invoke('desktop:resize-tab', tabId, cols, rows),
  getTabBacklog: (tabId) => ipcRenderer.invoke('desktop:get-tab-backlog', tabId),
  fanOutPaste: (tabId, prompt) => ipcRenderer.invoke('desktop:fan-out-paste', tabId, prompt),
  fanOutReadiness: (tabId) => ipcRenderer.invoke('desktop:fan-out-readiness', tabId),
  getTabSnapshot: (tabId) => ipcRenderer.invoke('desktop:get-tab-snapshot', tabId),
  openSettings: () => ipcRenderer.invoke('desktop:open-settings'),
  showSessionLog: (tabId) => ipcRenderer.invoke('desktop:show-session-log', tabId),
  readClipboardText: () => ipcRenderer.invoke('desktop:read-clipboard-text'),
  copyText: (text) => ipcRenderer.invoke('desktop:copy-text', text),
  showItemMenu: (items, position) => ipcRenderer.invoke('desktop:show-item-menu', items, position),
  showTerminalContextMenu: (text) => ipcRenderer.invoke('desktop:show-terminal-context-menu', text),
  listTerminalPulls: (tabId, id, page, processId) => ipcRenderer.invoke('desktop:terminal-pr-list', tabId, id, page, processId),
  previewTerminalPull: (tabId, id, url, processId) => ipcRenderer.invoke('desktop:terminal-pr-preview', tabId, id, url, processId),
  cancelTerminalPullPreview: (tabId, id) => ipcRenderer.invoke('desktop:cancel-terminal-pr-preview', tabId, id),
  openExternalUrl: (url) => ipcRenderer.invoke('desktop:open-external-url', url),
  copyDiagnostics: () => ipcRenderer.invoke('desktop:copy-diagnostics'),
  retryResolution: () => ipcRenderer.invoke('desktop:retry-resolution'),
  installCopilot: () => ipcRenderer.invoke('desktop:install-copilot'),
  onTabOutput: (listener) => {
    const handler: IpcListener = (_event, payload) => listener(payload)
    ipcRenderer.on('desktop:tab-output', handler)
    return () => ipcRenderer.removeListener('desktop:tab-output', handler)
  },
  onTabExit: (listener) => {
    const handler: IpcListener = (_event, payload) => listener(payload)
    ipcRenderer.on('desktop:tab-exit', handler)
    return () => ipcRenderer.removeListener('desktop:tab-exit', handler)
  },
})
