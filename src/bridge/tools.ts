/**
 * window.copilotDesktop, the tools part. Its calls are answered in src/main/main-ipc-tools.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type {
  BrowserBounds,
  BrowserCaptureSetting,
  BrowserDebugState,
  BrowserViewMode,
} from '../main/browser-debug-types.js'
import type {
  DesktopBridgeParts,
  IpcListener,
} from './parts.js'

export interface ToolsBridge {
  toolsState(initialWidth?: number): Promise<import('../main/tool-tabs.js').ToolsState>
  toolsAction(profileId: string, action: import('../main/tool-tabs.js').ToolsAction): Promise<import('../main/tool-tabs.js').ToolsState>
  toolTerminal(profileId: string, request: Record<string, unknown>): Promise<unknown>
  onToolTerminalOutput(listener: (profileId: string, state: import('../main/tool-terminal.js').TerminalSnapshot) => void): () => void
  onToolTunnelsChanged(listener: (profileId: string, channelId: string) => void): () => void
  toolTerminalHandoff(profileId: string, tabId: string, frames: import('../main/tool-terminal.js').TerminalViewHandoff[]): Promise<void>
  toolTerminalHandoffRead(profileId: string, tabId: string): Promise<import('../main/tool-terminal.js').TerminalViewHandoff[]>
  myTerminal(profileId: string, method: string, args: unknown[]): Promise<unknown>
  myTerminalDrop(profileId: string): Promise<string[]>
  showBrowserInMain(tabId: string): Promise<void>
  onToolsChanged(listener: (state: import('../main/tool-tabs.js').ToolsState) => void): () => void
  /** In a window that shows one tool tab: that tab and what its panel needs; null in any other window. */
  toolWindowState(): Promise<import('../renderer/tool-window-state.js').ToolWindowState | null>
  onToolWindowChanged(listener: (state: import('../renderer/tool-window-state.js').ToolWindowState) => void): () => void
  onToolWindowNotice(listener: (message: string) => void): () => void
  /** Main asks a Git tab's window for its drafts before the window closes; answer with toolWindowFlushed. */
  onToolWindowFlush(listener: (requestId: string) => void): () => void
  toolWindowFlushed(requestId: string): Promise<void>
  /** From a session's browser window: paste into that session's prompt box in the window that shows its terminal. */
  insertToolPrompt(request: import('../renderer/tool-window-state.js').ToolPromptInsert): Promise<import('../renderer/tool-window-state.js').ToolPromptResult>
  onToolPromptRequest(listener: (requestId: string, tabId: string) => void): () => void
  /** Answer whether a terminal pane in this window took the insert. */
  acceptToolPrompt(requestId: string, tabId: string): Promise<boolean>
  /** Keep a Git tab's commit message drafts (by repository) in main, so a move between windows keeps them. */
  gitDrafts(profileId: string, tabId: string, drafts: import('../main/tool-tabs.js').GitHandoff): Promise<void>
  gitDraftsRead(profileId: string, tabId: string): Promise<import('../main/tool-tabs.js').GitHandoff | null>
  browserOpen(tabId: string): Promise<BrowserDebugState>
  browserState(tabId: string): Promise<BrowserDebugState>
  browserNavigate(tabId: string, url: string): Promise<BrowserDebugState>
  browserAction(tabId: string, action: 'new-page' | 'back' | 'forward' | 'reload' | 'hard-reload' | 'zoom-in' | 'zoom-out' | 'zoom-reset' | 'clear' | 'clear-console' | 'clear-network' | 'devtools' | `testing:${'on' | 'off'}` | `view:${BrowserViewMode}` | `${BrowserCaptureSetting}:${'on' | 'off'}` | `select-page:${number}` | `close-page:${number}` | 'forget-permissions' | `forget-permission:${number}` | `certificate-${'proceed' | 'back'}:${number}`): Promise<BrowserDebugState>
  browserPick(tabId: string): Promise<string | null>
  browserPickMany(tabId: string): Promise<void>
  onBrowserPicked(listener: (tabId: string, text: string) => void): () => void
  browserDialog(tabId: string, accept: boolean, pageId: number): Promise<BrowserDebugState>
  browserScreenshot(tabId: string): Promise<{ redacted: boolean }>
  browserFind(tabId: string, text: string, forward: boolean, next: boolean): Promise<BrowserDebugState>
  browserFindStop(tabId: string): Promise<BrowserDebugState>
  onBrowserShortcut(listener: (tabId: string, name: 'find' | 'find-close') => void): () => void
  browserPickCancel(tabId: string): Promise<void>
  browserExport(tabId: string, kind: 'console' | 'network'): Promise<void>
  browserRecordStart(tabId: string, options: { includeText: boolean; labels: boolean }): Promise<import('../main/browser-recording.js').RecordingSummary>
  browserRecordPause(tabId: string, pause: boolean): Promise<void>
  browserRecordStop(tabId: string): Promise<import('../main/browser-recording.js').RecordingSummary>
  browserRecordReview(tabId: string, id: string, labels: boolean): Promise<{ recording: import('../main/browser-recording.js').RecordingExport; lines: string[] }>
  browserRecordRename(tabId: string, id: string, name: string): Promise<void>
  browserRecordPrompt(tabId: string, id: string, target: string, labels: boolean): Promise<string>
  browserRecordShare(tabId: string, id: string, target: string, labels: boolean): Promise<void>
  browserRecordSave(tabId: string, id: string, labels: boolean): Promise<boolean>
  browserRecordClose(tabId: string, id: string, discard: boolean): Promise<void>
  browserBounds(tabId: string, bounds: BrowserBounds | null): Promise<void>
}

export const toolsBridge = ({ ipcRenderer, listen, terminalDropPaths }: DesktopBridgeParts): ToolsBridge => ({
  toolsState: (width) => ipcRenderer.invoke('desktop:tools-state', width),
  toolsAction: (profileId, action) => ipcRenderer.invoke('desktop:tools-action', profileId, action),
  toolTerminal: (profileId, request) => ipcRenderer.invoke('desktop:tool-terminal', profileId, request),
  onToolTerminalOutput: listener => { const handler: IpcListener = (_event, profileId, state) => listener(profileId, state); ipcRenderer.on('desktop:tool-terminal-output', handler); return () => ipcRenderer.removeListener('desktop:tool-terminal-output', handler) },
  onToolTunnelsChanged: listener => listen('desktop:tool-tunnels-changed', listener),
  toolTerminalHandoff: (profileId, tabId, frames) => ipcRenderer.invoke('desktop:tool-terminal-handoff', profileId, tabId, frames),
  toolTerminalHandoffRead: (profileId, tabId) => ipcRenderer.invoke('desktop:tool-terminal-handoff-read', profileId, tabId),
  myTerminal: (profileId, method, args) => ipcRenderer.invoke('desktop:myterminal', profileId, method, args),
  myTerminalDrop: async (profileId) => {
    const paths = terminalDropPaths.splice(0)
    if (paths.length) await ipcRenderer.invoke('desktop:myterminal-drop', profileId, paths)
    return paths
  },
  showBrowserInMain: (tabId) => ipcRenderer.invoke('desktop:browser-show-main', tabId),
  onToolsChanged: (listener) => { const handler: IpcListener = (_event, state) => listener(state); ipcRenderer.on('desktop:tools-changed', handler); return () => ipcRenderer.removeListener('desktop:tools-changed', handler) },
  toolWindowState: () => ipcRenderer.invoke('desktop:tool-window-state'),
  onToolWindowChanged: (listener) => { const handler: IpcListener = (_event, state) => listener(state); ipcRenderer.on('desktop:tool-window-changed', handler); return () => ipcRenderer.removeListener('desktop:tool-window-changed', handler) },
  onToolWindowNotice: (listener) => { const handler: IpcListener = (_event, message) => listener(message); ipcRenderer.on('desktop:tool-window-notice', handler); return () => ipcRenderer.removeListener('desktop:tool-window-notice', handler) },
  onToolWindowFlush: (listener) => { const handler: IpcListener = (_event, requestId) => listener(requestId); ipcRenderer.on('desktop:tool-window-flush', handler); return () => ipcRenderer.removeListener('desktop:tool-window-flush', handler) },
  toolWindowFlushed: (requestId) => ipcRenderer.invoke('desktop:tool-window-flushed', requestId),
  insertToolPrompt: request => ipcRenderer.invoke('desktop:tool-prompt-insert', request),
  onToolPromptRequest: listener => listen('desktop:tool-prompt-request', listener),
  acceptToolPrompt: (requestId, tabId) => ipcRenderer.invoke('desktop:tool-prompt-accept', requestId, tabId),
  gitDrafts: (profileId, tabId, drafts) => ipcRenderer.invoke('desktop:git-drafts', profileId, tabId, drafts),
  gitDraftsRead: (profileId, tabId) => ipcRenderer.invoke('desktop:git-drafts-read', profileId, tabId),
  browserOpen: (tabId) => ipcRenderer.invoke('desktop:browser-open', tabId),
  browserState: (tabId) => ipcRenderer.invoke('desktop:browser-state', tabId),
  browserNavigate: (tabId, url) => ipcRenderer.invoke('desktop:browser-navigate', tabId, url),
  browserAction: (tabId, action) => ipcRenderer.invoke('desktop:browser-action', tabId, action),
  browserPick: (tabId) => ipcRenderer.invoke('desktop:browser-pick', tabId),
  browserPickMany: (tabId) => ipcRenderer.invoke('desktop:browser-pick-many', tabId),
  onBrowserPicked: (listener) => {
    const handler: IpcListener = (_event, tabId, text) => listener(tabId, text)
    ipcRenderer.on('desktop:browser-picked', handler)
    return () => ipcRenderer.removeListener('desktop:browser-picked', handler)
  },
  browserDialog: (tabId, accept, pageId) => ipcRenderer.invoke('desktop:browser-dialog', tabId, accept, pageId),
  browserScreenshot: (tabId) => ipcRenderer.invoke('desktop:browser-screenshot', tabId),
  browserFind: (tabId, text, forward, next) => ipcRenderer.invoke('desktop:browser-find', tabId, text, forward, next),
  browserFindStop: (tabId) => ipcRenderer.invoke('desktop:browser-find-stop', tabId),
  onBrowserShortcut: (listener) => {
    const handler: IpcListener = (_event, tabId, name) => listener(tabId, name)
    ipcRenderer.on('desktop:browser-shortcut', handler)
    return () => ipcRenderer.removeListener('desktop:browser-shortcut', handler)
  },
  browserPickCancel: (tabId) => ipcRenderer.invoke('desktop:browser-pick-cancel', tabId),
  browserExport: (tabId, kind) => ipcRenderer.invoke('desktop:browser-export', tabId, kind),
  browserRecordStart: (tabId, options) => ipcRenderer.invoke('desktop:browser-record-start', tabId, options),
  browserRecordPause: (tabId, pause) => ipcRenderer.invoke('desktop:browser-record-pause', tabId, pause),
  browserRecordStop: (tabId) => ipcRenderer.invoke('desktop:browser-record-stop', tabId),
  browserRecordReview: (tabId, id, labels) => ipcRenderer.invoke('desktop:browser-record-review', tabId, id, labels),
  browserRecordRename: (tabId, id, name) => ipcRenderer.invoke('desktop:browser-record-rename', tabId, id, name),
  browserRecordPrompt: (tabId, id, target, labels) => ipcRenderer.invoke('desktop:browser-record-prompt', tabId, id, target, labels),
  browserRecordShare: (tabId, id, target, labels) => ipcRenderer.invoke('desktop:browser-record-share', tabId, id, target, labels),
  browserRecordSave: (tabId, id, labels) => ipcRenderer.invoke('desktop:browser-record-save', tabId, id, labels),
  browserRecordClose: (tabId, id, discard) => ipcRenderer.invoke('desktop:browser-record-close', tabId, id, discard),
  browserBounds: (tabId, bounds) => ipcRenderer.invoke('desktop:browser-bounds', tabId, bounds),
})
