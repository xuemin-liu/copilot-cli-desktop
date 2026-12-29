/**
 * window.copilotDesktopSettings, the usage-migration part. Its calls are answered in src/main/main-ipc-usage-migration.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type {
  MigrationChoices,
  MigrationInventory,
  MigrationPreview,
  MigrationProgress,
  MigrationResult,
  MigrationSelection,
  MigrationStatus,
  OpenMigrationArchive,
  WslRepair,
} from '../main/migration-types.js'
import type { SessionCli } from '../main/session-cli.js'
import type { WslDistribution } from '../main/wsl-location.js'
import type {
  IpcListener,
  SettingsBridgeParts,
} from './parts.js'

export interface SettingsUsageMigrationBridge {
  migrationInventory(selection: MigrationSelection): Promise<MigrationInventory>
  migrationExport(selection: MigrationSelection): Promise<boolean>
  migrationOpen(): Promise<OpenMigrationArchive | null>
  migrationMap(id: string): Promise<string | null>
  migrationWslDistributions(): Promise<WslDistribution[]>
  migrationPreviewRepair(repair: WslRepair): Promise<MigrationPreview>
  migrationApplyRepair(id: string): Promise<MigrationResult>
  migrationPreview(choices: MigrationChoices): Promise<MigrationPreview>
  migrationApply(id: string): Promise<MigrationResult>
  migrationCancel(): Promise<void>
  migrationStatus(): Promise<MigrationStatus>
  migrationRecover(): Promise<MigrationStatus>
  migrationDismissRecovery(id: string, sha256: string): Promise<MigrationStatus>
  migrationBackups(): Promise<MigrationStatus>
  migrationDeleteBackup(id: string, token: string): Promise<MigrationStatus>
  onMigrationProgress(listener: (progress: MigrationProgress) => void): () => void
  usageReport(month: string, scope: import('../main/usage-types.js').UsageScope, timezone?: string): Promise<import('../main/usage-types.js').UsageReport>
  refreshUsage(): Promise<void>
  exportUsage(): Promise<boolean>
  restoreUsage(): Promise<boolean>
  getCliQuotas(): Promise<import('../main/cli-quota-types.js').CliQuotasState>
  refreshCliQuotas(cli?: SessionCli | null, guid?: string): Promise<import('../main/cli-quota-types.js').CliQuotasState>
  onCliQuotasChanged(listener: (state: import('../main/cli-quota-types.js').CliQuotasState) => void): () => void
}

export const settingsUsageMigrationBridge = ({ ipcRenderer }: SettingsBridgeParts): SettingsUsageMigrationBridge => ({
  migrationInventory: (selection) => ipcRenderer.invoke('desktop-settings:migration-inventory', selection),
  migrationExport: (selection) => ipcRenderer.invoke('desktop-settings:migration-export', selection),
  migrationOpen: () => ipcRenderer.invoke('desktop-settings:migration-open'),
  migrationMap: (id) => ipcRenderer.invoke('desktop-settings:migration-map', id),
  migrationWslDistributions: () => ipcRenderer.invoke('desktop-settings:migration-wsl-distributions'),
  migrationPreviewRepair: (repair) => ipcRenderer.invoke('desktop-settings:migration-repair-preview', repair),
  migrationApplyRepair: (id) => ipcRenderer.invoke('desktop-settings:migration-repair-apply', id),
  migrationPreview: (choices) => ipcRenderer.invoke('desktop-settings:migration-preview', choices),
  migrationApply: (id) => ipcRenderer.invoke('desktop-settings:migration-apply', id),
  migrationCancel: () => ipcRenderer.invoke('desktop-settings:migration-cancel'),
  migrationStatus: () => ipcRenderer.invoke('desktop-settings:migration-status'),
  migrationRecover: () => ipcRenderer.invoke('desktop-settings:migration-recover'),
  migrationDismissRecovery: (id, sha256) => ipcRenderer.invoke('desktop-settings:migration-dismiss-recovery', id, sha256),
  migrationBackups: () => ipcRenderer.invoke('desktop-settings:migration-backups'),
  migrationDeleteBackup: (id, token) => ipcRenderer.invoke('desktop-settings:migration-delete-backup', id, token),
  onMigrationProgress: (listener) => {
    const handler: IpcListener = (_event, progress) => listener(progress)
    ipcRenderer.on('desktop-settings:migration-progress', handler)
    return () => ipcRenderer.removeListener('desktop-settings:migration-progress', handler)
  },
  usageReport: (month, scope, timezone) => ipcRenderer.invoke('desktop-settings:usage-report', month, scope, timezone),
  refreshUsage: () => ipcRenderer.invoke('desktop-settings:usage-refresh'),
  exportUsage: () => ipcRenderer.invoke('desktop-settings:usage-export'),
  restoreUsage: () => ipcRenderer.invoke('desktop-settings:usage-restore'),
  getCliQuotas: () => ipcRenderer.invoke('desktop-settings:cli-quotas'),
  refreshCliQuotas: (cli, guid) => ipcRenderer.invoke('desktop-settings:refresh-cli-quotas', cli ?? null, guid),
  onCliQuotasChanged: (listener) => {
    const handler: IpcListener = (_event, state) => listener(state)
    ipcRenderer.on('desktop-settings:cli-quotas-changed', handler)
    return () => ipcRenderer.removeListener('desktop-settings:cli-quotas-changed', handler)
  },
})
