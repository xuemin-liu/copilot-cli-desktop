/**
 * window.copilotDesktop, the desktop-control part. Its calls are answered in src/main/main-ipc-desktop-control.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type { DesktopState } from '../main/types.js'
import type { DesktopBridgeParts } from './parts.js'

export interface DesktopControlBridge {
  setCodexTerminalAccess(id: string, enabled: boolean): Promise<void>
  /** Turn desktop control on or off for a session; only the person can, from this window. */
  desktopControlSet(tabId: string, enabled: boolean): Promise<DesktopState>
  desktopControlResume(tabId: string): Promise<DesktopState>
  desktopControlPause(tabId: string): Promise<DesktopState>
  desktopControlPreview(tabId: string, frame: string): Promise<string | null>
  desktopControlRevoke(tabId: string, appKey: string): Promise<DesktopState>
  desktopControlFullScreen(tabId: string, allowed: boolean): Promise<DesktopState>
}

export const desktopControlBridge = ({ ipcRenderer }: DesktopBridgeParts): DesktopControlBridge => ({
  setCodexTerminalAccess: (id, enabled) => ipcRenderer.invoke('desktop:codex-terminal-access', id, enabled),
  desktopControlSet: (tabId, enabled) => ipcRenderer.invoke('desktop:desktop-control-set', tabId, enabled),
  desktopControlResume: (tabId) => ipcRenderer.invoke('desktop:desktop-control-resume', tabId),
  desktopControlPause: (tabId) => ipcRenderer.invoke('desktop:desktop-control-pause', tabId),
  desktopControlPreview: (tabId, frame) => ipcRenderer.invoke('desktop:desktop-control-preview', tabId, frame),
  desktopControlRevoke: (tabId, key) => ipcRenderer.invoke('desktop:desktop-control-revoke', tabId, key),
  desktopControlFullScreen: (tabId, allowed) => ipcRenderer.invoke('desktop:desktop-control-full-screen', tabId, allowed),
})
