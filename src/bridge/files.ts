/**
 * window.copilotDesktop, the files part. Its calls are answered in src/main/main-ipc-files.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type { RevealPathResult } from '../main/types.js'
import type {
  DesktopBridgeParts,
  IpcListener,
} from './parts.js'

export interface FilesBridge {
  wslFiles(target: import('../main/wsl-attachments.js').FileTarget): Promise<import('../main/wsl-attachments.js').FilePicker>
  wslFileAction(token: string, action: import('../main/wsl-attachments.js').FileAction): Promise<unknown>
  revealPath(tabId: string, path: string): Promise<RevealPathResult>
  /** Show a clicked path in a File tab. `source` is where the click was: a session terminal, a File tab (a link in its
   * Markdown) or a Git repository folder. `reveal` shows it in the file manager instead, as a folder always is. */
  openFile(source: { tabId: string } | { profileId: string; fileTabId: string } | { profileId: string; folder: string }, path: string,
    location?: { line?: number; column?: number; reveal?: boolean } | null): Promise<import('../main/file-view.js').OpenFileResult>
  listWorkspaceFolder(profileId: string, tabId: string, path: string, refresh?: boolean, root?: string): Promise<import('../main/workspace-folder.js').WorkspaceFolderListing | null>
  openWorkspaceFolderFile(profileId: string, tabId: string, path: string, root?: string): Promise<import('../main/workspace-folder.js').WorkspaceFolderOpenResult>
  fileQuote(profileId: string, tabId: string, quote: import('../main/source-selection.js').FileQuote): Promise<string>
  fileRead(profileId: string, tabId: string, known?: string | null, reload?: boolean, poll?: boolean): Promise<import('../main/file-view.js').FileViewResult>
  fileOpenEmailAttachment(profileId: string, tabId: string, digest: string, index: number): Promise<void>
  /** A picture a Markdown file refers to, as a data URL; null when it is not a local picture under the same root. */
  fileAsset(profileId: string, tabId: string, href: string): Promise<string | null>
  /** A data file shipped with the app that the PDF viewer needs for some documents (character maps, standard fonts, image decoders). */
  viewerAsset(kind: 'cMapUrl' | 'standardFontDataUrl' | 'wasmUrl', filename: string): Promise<Uint8Array>
  fileWatch(profileId: string, tabId: string, on: boolean): Promise<void>
  fileCommand(profileId: string, tabId: string, command: 'reveal' | 'open' | 'copy-path' | 'copy-file', revision?: string): Promise<void>
  onFileChanged(listener: (tabId: string) => void): () => void
}

export const filesBridge = ({ ipcRenderer }: DesktopBridgeParts): FilesBridge => ({
  wslFiles: target => ipcRenderer.invoke('desktop:wsl-files', target),
  wslFileAction: (token, action) => ipcRenderer.invoke('desktop:wsl-file-action', token, action),
  revealPath: (tabId, path) => ipcRenderer.invoke('desktop:reveal-path', tabId, path),
  openFile: (source, path, location) => ipcRenderer.invoke('desktop:open-file', source, path, location ?? null),
  listWorkspaceFolder: (profileId, tabId, path, refresh, root) => ipcRenderer.invoke('desktop:workspace-folder-list', profileId, tabId, path, refresh === true, root),
  openWorkspaceFolderFile: (profileId, tabId, path, root) => ipcRenderer.invoke('desktop:workspace-folder-open', profileId, tabId, path, root),
  fileQuote: (profileId, tabId, quote) => ipcRenderer.invoke('desktop:file-quote', profileId, tabId, quote),
  fileRead: (profileId, tabId, known, reload, poll) => ipcRenderer.invoke('desktop:file-read', profileId, tabId, known ?? null, reload === true, poll === true),
  fileOpenEmailAttachment: (profileId, tabId, digest, index) => ipcRenderer.invoke('desktop:file-open-email-attachment', profileId, tabId, digest, index),
  fileAsset: (profileId, tabId, href) => ipcRenderer.invoke('desktop:file-asset', profileId, tabId, href),
  viewerAsset: (kind, filename) => ipcRenderer.invoke('desktop:viewer-asset', kind, filename),
  fileWatch: (profileId, tabId, on) => ipcRenderer.invoke('desktop:file-watch', profileId, tabId, on),
  fileCommand: (profileId, tabId, command, revision) => ipcRenderer.invoke('desktop:file-command', profileId, tabId, command, revision),
  onFileChanged: (listener) => { const handler: IpcListener = (_event, tabId) => listener(tabId); ipcRenderer.on('desktop:file-changed', handler); return () => ipcRenderer.removeListener('desktop:file-changed', handler) },
})
