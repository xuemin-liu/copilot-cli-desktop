/**
 * window.copilotDesktop, the workspaces part. Its calls are answered in src/main/main-ipc-workspaces.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type {
  DesktopState,
  SidebarView,
} from '../main/types.js'
import type {
  WslDirectory,
  WslDistribution,
} from '../main/wsl-location.js'
import type {
  WslToolInfo,
  WslToolPreferences,
} from '../main/wsl-tools.js'
import type { DesktopBridgeParts } from './parts.js'
import type { CloneResult } from '../main/workspace-clone.js'
import type { CloneProgress } from '../main/workspace-clone-source.js'

export interface WorkspacesBridge {
  wslDistributions(): Promise<WslDistribution[]>
  wslToolPreferences(distro: WslDistribution): Promise<WslToolPreferences>
  saveWslToolPaths(distro: WslDistribution, directories: string[]): Promise<WslToolPreferences>
  inspectWslTools(distro: WslDistribution): Promise<WslToolInfo[]>
  recheckWslCli(tabId: string): Promise<void>
  browseWsl(distro: WslDistribution, path: string | null): Promise<WslDirectory>
  openWsl(distro: WslDistribution, path: string): Promise<DesktopState>
  selectWorkspace(): Promise<DesktopState>
  /** With `wsl`, clone inside that distribution, into a new folder of its `parent`. */
  cloneWorkspace(id: string, input: string, folder: string, wsl?: { distro: WslDistribution; parent: string }): Promise<CloneResult>
  cancelWorkspaceClone(id: string): Promise<void>
  onWorkspaceCloneProgress(listener: (progress: CloneProgress & { id: string }) => void): () => void
  createGeneralWorkspace(name: string): Promise<DesktopState>
  activateProfile(profileId: string): Promise<DesktopState>
  removeProfile(profileId: string): Promise<DesktopState>
  /** Shows the workspace's folder in the file manager. */
  revealWorkspace(profileId: string): Promise<void>
  /** Tells the main process the sidebar's current view so the View menu shows it checked. */
  reportSidebarView(view: SidebarView): Promise<void>
}

export const workspacesBridge = ({ ipcRenderer, listen }: DesktopBridgeParts): WorkspacesBridge => ({
  wslDistributions: () => ipcRenderer.invoke('desktop:wsl-distributions'),
  wslToolPreferences: distro => ipcRenderer.invoke('desktop:wsl-tool-preferences', distro),
  saveWslToolPaths: (distro, directories) => ipcRenderer.invoke('desktop:wsl-save-tool-paths', distro, directories),
  inspectWslTools: distro => ipcRenderer.invoke('desktop:wsl-inspect-tools', distro),
  recheckWslCli: tabId => ipcRenderer.invoke('desktop:wsl-recheck-cli', tabId),
  browseWsl: (distro, path) => ipcRenderer.invoke('desktop:wsl-browse', distro, path),
  openWsl: (distro, path) => ipcRenderer.invoke('desktop:wsl-open', distro, path),
  selectWorkspace: () => ipcRenderer.invoke('desktop:select-workspace'),
  // The fourth argument is left out, not undefined, for a clone on this computer.
  cloneWorkspace: (id, input, folder, wsl) => ipcRenderer.invoke('desktop:clone-workspace', ...(wsl ? [id, input, folder, wsl] : [id, input, folder])),
  cancelWorkspaceClone: id => ipcRenderer.invoke('desktop:cancel-workspace-clone', id),
  onWorkspaceCloneProgress: listener => listen('desktop:workspace-clone-progress', listener),
  createGeneralWorkspace: (name) => ipcRenderer.invoke('desktop:create-general-workspace', name),
  activateProfile: (profileId) => ipcRenderer.invoke('desktop:activate-profile', profileId),
  removeProfile: (profileId) => ipcRenderer.invoke('desktop:remove-profile', profileId),
  revealWorkspace: (profileId) => ipcRenderer.invoke('desktop:reveal-workspace', profileId),
  reportSidebarView: (view) => ipcRenderer.invoke('desktop:sidebar-view-changed', view),
})
