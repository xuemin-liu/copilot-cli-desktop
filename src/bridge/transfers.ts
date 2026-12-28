/**
 * window.copilotDesktop, the transfers part. Its calls are answered in src/main/main-ipc-transfers.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type { SessionCli } from '../main/session-cli.js'
import type {
  SessionTransfer,
  TransferDestination,
} from '../main/session-transfer-format.js'
import type { DesktopBridgeParts } from './parts.js'

export interface TransfersBridge {
  previewSessionTransfer(id: string): Promise<SessionTransfer>
  saveSessionTransfer(data: SessionTransfer): Promise<boolean>
  importSessionTransfer(): Promise<SessionTransfer | null>
  startSessionTransfer(profileId: string, cli: SessionCli, data: SessionTransfer, target: TransferDestination): Promise<string>
  pasteSessionTransfer(tabId: string, data: SessionTransfer, promptConfirmed: boolean): Promise<void>
  /** Typed text that was held back and not passed on to this session. */
  unsentInput(tabId: string): Promise<string>
  /** Forgets it, unless more was added after `revision`. */
  dismissUnsentInput(tabId: string, revision: number): Promise<void>
  dismissSessionTransfer(tabId: string): Promise<void>
  editSessionCollection(action: import('../main/session-collections.js').CollectionAction): Promise<void>
}

export const transfersBridge = ({ ipcRenderer }: DesktopBridgeParts): TransfersBridge => ({
  previewSessionTransfer: (id) => ipcRenderer.invoke('desktop:preview-session-transfer', id),
  saveSessionTransfer: (data) => ipcRenderer.invoke('desktop:save-session-transfer', data),
  importSessionTransfer: () => ipcRenderer.invoke('desktop:import-session-transfer'),
  startSessionTransfer: (profileId, cli, data, target) => ipcRenderer.invoke('desktop:start-session-transfer', profileId, cli, data, target),
  pasteSessionTransfer: (tabId, data, promptConfirmed) => ipcRenderer.invoke('desktop:paste-session-transfer', tabId, data, promptConfirmed),
  unsentInput: (tabId) => ipcRenderer.invoke('desktop:unsent-input', tabId),
  dismissUnsentInput: (tabId, revision) => ipcRenderer.invoke('desktop:dismiss-unsent-input', tabId, revision),
  dismissSessionTransfer: (tabId) => ipcRenderer.invoke('desktop:dismiss-session-transfer', tabId),
  editSessionCollection: (action) => ipcRenderer.invoke('desktop:edit-session-collection', action),
})
