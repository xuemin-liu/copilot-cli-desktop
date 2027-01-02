/**
 * window.copilotDesktopSettings, the general part. Its calls are answered in src/main/main-ipc-settings.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type { OtherCliConfig } from '../main/agent-cli-settings.js'
import type { CliModelOption } from '../main/cli-model-catalog.js'
import type { CodexUpdateState } from '../main/codex-npm-update.js'
import type { DesktopPreferences } from '../main/desktop-config.js'
import type { SettingsSnapshotChange } from '../main/main-settings-windows.js'
import type { PermissionPreset } from '../main/permission-presets.js'
import type { CopilotProviderConfig } from '../main/provider-config.js'
import type { ResumeMode } from '../main/resume-args.js'
import type { ReviewerEntry } from '../main/reviewer-settings.js'
import type { SessionCli } from '../main/session-cli.js'
import type { SessionLaunchConfig } from '../main/session-launch.js'
import type {
  DefaultsEdit,
  WorkspaceChanges,
} from '../main/workspace-defaults.js'
import type { DesktopSettingsSnapshot } from '../renderer/global.js'
import type {
  IpcListener,
  SettingsBridgeParts,
} from './parts.js'

export interface SettingsGeneralBridge {
  get(): Promise<DesktopSettingsSnapshot>
  measureLocalStorage(): Promise<import('../main/local-storage.js').LocalStorageResult>
  getModelCatalog(cli: SessionCli, reload: boolean, profileId?: string): Promise<CliModelOption[]>
  updatePreferences(preferences: Partial<DesktopPreferences>): Promise<DesktopSettingsSnapshot>
  setLaunchAtLogin(enabled: boolean): Promise<DesktopSettingsSnapshot>
  clearSharedBrowserData(): Promise<void>
  clearBrowserHistory(): Promise<void>
  clearMeetingPermissions(): Promise<void>
  updateWorkspaceDefaults(edit: DefaultsEdit): Promise<DesktopSettingsSnapshot>
  updateWorkspaceProfile(
    profileId: string,
    name: string,
    permissionPreset: PermissionPreset,
    defaultResumeMode: ResumeMode,
    launch: SessionLaunchConfig,
    otherCli: OtherCliConfig | undefined,
    /** The workspace's own list (empty allowed with the switch); undefined keeps the saved one. */
    reviewerEntries?: ReviewerEntry[] | null,
    /** Whether the workspace uses its own list instead of the global one. */
    reviewerOverride?: boolean,
    changes?: WorkspaceChanges,
    useDesktopDefaults?: boolean,
    /** Omitted preserves the setting. Null restores inheritance. */
    prVerificationMode?: DesktopPreferences['prVerificationMode'] | null,
    wslHistoryModel?: import('../main/wsl-history-model.js').WslHistoryModel | null,
  ): Promise<DesktopSettingsSnapshot>
  removeWorkspaceProfile(profileId: string): Promise<DesktopSettingsSnapshot>
  updateProvider(provider: CopilotProviderConfig): Promise<DesktopSettingsSnapshot>
  checkForUpdates(): Promise<DesktopSettingsSnapshot>
  downloadUpdate(): Promise<DesktopSettingsSnapshot>
  installUpdate(): Promise<void>
  openReleases(): Promise<void>
  openRollbackRelease(): Promise<void>
  onUpdateStateChanged(listener: (state: DesktopSettingsSnapshot['update']) => void): () => void
  onPreferencesChanged(listener: (preferences: DesktopPreferences & { settingsRevision?: number }) => void): () => void
  onSnapshotChanged(listener: (state: SettingsSnapshotChange) => void): () => void
  onOpenSearch(listener: (query: string) => void): () => void
  onCopilotStateChanged(
    listener: (state: Pick<DesktopSettingsSnapshot, 'cliVersion' | 'cliCapabilities' | 'cliMaintenance' | 'copilotModelCatalogRevision'>) => void,
  ): () => void
  onCodexUpdateChanged(listener: (state: CodexUpdateState) => void): () => void
}

export const settingsGeneralBridge = ({ ipcRenderer }: SettingsBridgeParts): SettingsGeneralBridge => ({
  get: () => ipcRenderer.invoke('desktop-settings:get'),
  measureLocalStorage: () => ipcRenderer.invoke('desktop-settings:measure-local-storage'),
  getModelCatalog: (cli, reload, profileId) => ipcRenderer.invoke('desktop-settings:model-catalog', cli, reload, ...(profileId === undefined ? [] : [profileId])),
  updatePreferences: (preferences) => ipcRenderer.invoke('desktop-settings:update-preferences', preferences),
  setLaunchAtLogin: (enabled) => ipcRenderer.invoke('desktop-settings:set-launch-at-login', enabled),
  clearSharedBrowserData: () => ipcRenderer.invoke('desktop-settings:clear-shared-browser-data'),
  clearBrowserHistory: () => ipcRenderer.invoke('desktop-settings:clear-browser-history'),
  clearMeetingPermissions: () => ipcRenderer.invoke('desktop-settings:clear-meeting-permissions'),
  updateWorkspaceDefaults: (edit) => ipcRenderer.invoke('desktop-settings:update-workspace-defaults', edit),
  updateWorkspaceProfile: (profileId, name, permissionPreset, defaultResumeMode, launch, otherCli, reviewerEntries, reviewerOverride, changes, useDesktopDefaults, prVerificationMode, wslHistoryModel) =>
    ipcRenderer.invoke('desktop-settings:update-workspace-profile', profileId, name, permissionPreset, defaultResumeMode, launch, otherCli, reviewerEntries, reviewerOverride, changes, useDesktopDefaults, prVerificationMode, wslHistoryModel),
  removeWorkspaceProfile: (profileId) => ipcRenderer.invoke('desktop-settings:remove-workspace-profile', profileId),
  updateProvider: (provider) => ipcRenderer.invoke('desktop-settings:update-provider', provider),
  checkForUpdates: () => ipcRenderer.invoke('desktop-settings:check-for-updates'),
  downloadUpdate: () => ipcRenderer.invoke('desktop-settings:download-update'),
  installUpdate: () => ipcRenderer.invoke('desktop-settings:install-update'),
  openReleases: () => ipcRenderer.invoke('desktop-settings:open-releases'),
  openRollbackRelease: () => ipcRenderer.invoke('desktop-settings:open-rollback-release'),
  onUpdateStateChanged: (listener) => {
    const handler: IpcListener = (_event, state) => listener(state)
    ipcRenderer.on('desktop-settings:update-state-changed', handler)
    return () => ipcRenderer.removeListener('desktop-settings:update-state-changed', handler)
  },
  onPreferencesChanged: (listener) => {
    const handler: IpcListener = (_event, preferences) => listener(preferences)
    ipcRenderer.on('desktop-settings:preferences-changed', handler)
    return () => ipcRenderer.removeListener('desktop-settings:preferences-changed', handler)
  },
  onSnapshotChanged: (listener) => {
    const handler: IpcListener = (_event, state) => listener(state)
    ipcRenderer.on('desktop-settings:snapshot-changed', handler)
    return () => ipcRenderer.removeListener('desktop-settings:snapshot-changed', handler)
  },
  onOpenSearch: (listener) => {
    const handler: IpcListener = (_event, query) => listener(query)
    ipcRenderer.on('desktop-settings:open-search', handler)
    return () => ipcRenderer.removeListener('desktop-settings:open-search', handler)
  },
  onCopilotStateChanged: (listener) => {
    const handler: IpcListener = (_event, state) => listener(state)
    ipcRenderer.on('desktop-settings:copilot-state-changed', handler)
    return () => ipcRenderer.removeListener('desktop-settings:copilot-state-changed', handler)
  },
  onCodexUpdateChanged: (listener) => {
    const handler: IpcListener = (_event, state) => listener(state)
    ipcRenderer.on('desktop-settings:codex-update-changed', handler)
    return () => ipcRenderer.removeListener('desktop-settings:codex-update-changed', handler)
  },
})
