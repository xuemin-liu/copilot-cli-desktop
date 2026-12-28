/**
 * IPC registrations of the settings window for usage reports, CLI quotas and workspace migration.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { listWslDistributions } from './wsl-process.js'
import {
  dialog,
  ipcMain,
  shell,
} from 'electron'
import type {
  MigrationChoices,
  MigrationSelection,
  WslRepair,
} from './migration-types.js'
import { emptyCliQuotasState } from './cli-quota-types.js'
import { quotaState } from './main-usage-update.js'
import {
  assertTrustedIpcSender,
  assertTrustedSettingsSender,
} from './main-paths.js'
import {
  getMigrationService,
  migrationRequest,
  refreshQuotas,
} from './main-ipc-helpers.js'
import {
  wslTelemetry,
} from './main.js'
import {
  cliQuotaService,
  desktopConfig,
  usageService,
} from './main-variables.js'

export function registerUsageIpc(): void {
  ipcMain.handle('desktop-settings:usage-report', async (event, month: unknown, scope: unknown, timezone: unknown) => {
    assertTrustedSettingsSender(event)
    if (typeof month !== 'string' || (scope !== 'all' && scope !== 'app') || (timezone !== undefined && (typeof timezone !== 'string' || timezone.length > 100))) throw new Error('Invalid usage query')
    if (!usageService) throw new Error('Usage collection is unavailable')
    const report = await usageService.report(month, scope, timezone)
    report.warnings.push(...wslTelemetry.warnings(desktopConfig.profiles.flatMap(p => p.wsl ? [p.wsl] : [])))
    return report
  })
  ipcMain.handle('desktop-settings:usage-refresh', async (event) => {
    assertTrustedSettingsSender(event)
    if (!usageService) throw new Error('Usage collection is unavailable')
    await wslTelemetry.collectAll()
    await usageService.collect()
  })
  ipcMain.handle('desktop-settings:usage-export', async (event) => {
    assertTrustedSettingsSender(event)
    if (!usageService) throw new Error('Usage collection is unavailable')
    const result = await dialog.showSaveDialog({ title: 'Export usage backup', defaultPath: `copilot-usage-${new Date().toISOString().slice(0,10)}.sqlite`, filters: [{ name: 'Usage database', extensions: ['sqlite'] }] })
    if (!result.canceled && result.filePath) await usageService.exportTo(result.filePath)
    return !result.canceled
  })
  ipcMain.handle('desktop-settings:usage-restore', async (event) => {
    assertTrustedSettingsSender(event)
    if (!usageService) throw new Error('Usage collection is unavailable')
    const result = await dialog.showOpenDialog({ title: 'Restore usage backup (merge with saved usage)', properties: ['openFile'], filters: [{ name: 'Usage database', extensions: ['sqlite'] }] })
    if (!result.canceled && result.filePaths[0]) await usageService.restoreFrom(result.filePaths[0])
    return !result.canceled
  })

  ipcMain.handle('desktop:cli-quotas', (event) => {
    assertTrustedIpcSender(event)
    return cliQuotaService ? quotaState(cliQuotaService.snapshot()) : emptyCliQuotasState(desktopConfig.showCliUsage)
  })
  ipcMain.handle('desktop:refresh-cli-quotas', async (event, cli: unknown, distribution?: unknown) => {
    assertTrustedIpcSender(event)
    return refreshQuotas(cli, distribution)
  })
  ipcMain.handle('desktop-settings:cli-quotas', (event) => {
    assertTrustedSettingsSender(event)
    return cliQuotaService ? quotaState(cliQuotaService.snapshot()) : emptyCliQuotasState(desktopConfig.showCliUsage)
  })
  ipcMain.handle('desktop-settings:refresh-cli-quotas', async (event, cli: unknown, distribution?: unknown) => {
    assertTrustedSettingsSender(event)
    return refreshQuotas(cli, distribution)
  })
}

export function registerMigrationIpc(): void {
  ipcMain.handle('desktop-settings:migration-inventory', (event, selection: MigrationSelection) => {
    assertTrustedSettingsSender(event, true)
    return migrationRequest(event, (service) => service.inventory(selection))
  })
  ipcMain.handle('desktop-settings:migration-export', async (event, selection: MigrationSelection) => {
    assertTrustedSettingsSender(event, true)
    const result = await dialog.showSaveDialog({ title: 'Export Copilot migration archive', defaultPath: `copilot-migration-${new Date().toISOString().slice(0, 10)}.zip`, filters: [{ name: 'Migration archive', extensions: ['zip'] }] })
    if (result.canceled || !result.filePath) return false
    const exported = await migrationRequest(event, async (service) => { await service.export(result.filePath!, selection); return true })
    if (!exported) return false
    shell.showItemInFolder(result.filePath)
    return true
  })
  ipcMain.handle('desktop-settings:migration-open', async (event) => {
    assertTrustedSettingsSender(event, true)
    const result = await dialog.showOpenDialog({ title: 'Select Copilot migration archive', properties: ['openFile'], filters: [{ name: 'Migration archive', extensions: ['zip'] }] })
    if (result.canceled || !result.filePaths[0]) return null
    return migrationRequest(event, (service) => service.open(result.filePaths[0]!))
  })
  ipcMain.handle('desktop-settings:migration-map', async (event, id: unknown) => {
    assertTrustedSettingsSender(event, true)
    if (typeof id !== 'string') throw new Error('Invalid project')
    const result = await dialog.showOpenDialog({ title: 'Choose destination workspace', properties: ['openDirectory'] })
    if (result.canceled || !result.filePaths[0]) return null
    getMigrationService().mapProject(id, result.filePaths[0])
    return result.filePaths[0]
  })
  ipcMain.handle('desktop-settings:migration-preview', (event, choices: MigrationChoices) => {
    assertTrustedSettingsSender(event, true)
    return migrationRequest(event, (service) => service.preview(choices))
  })
  ipcMain.handle('desktop-settings:migration-wsl-distributions', event => {
    assertTrustedSettingsSender(event)
    return listWslDistributions()
  })
  ipcMain.handle('desktop-settings:migration-repair-preview', (event, repair: WslRepair) => {
    assertTrustedSettingsSender(event)
    if (process.platform !== 'win32') throw new Error('WSL workspaces require Windows.')
    return migrationRequest(event, service => service.previewRepair(repair))
  })
  ipcMain.handle('desktop-settings:migration-repair-apply', (event, id: unknown) => {
    assertTrustedSettingsSender(event)
    if (process.platform !== 'win32' || typeof id !== 'string') throw new Error('Invalid WSL repair preview')
    return migrationRequest(event, service => service.apply(id, true))
  })
  ipcMain.handle('desktop-settings:migration-apply', (event, id: unknown) => {
    assertTrustedSettingsSender(event, true)
    if (typeof id !== 'string') throw new Error('Invalid import preview')
    return migrationRequest(event, (service) => service.apply(id))
  })
  ipcMain.handle('desktop-settings:migration-cancel', (event) => {
    assertTrustedSettingsSender(event, true)
    getMigrationService().cancel()
  })
  ipcMain.handle('desktop-settings:migration-status', async (event) => {
    assertTrustedSettingsSender(event, true)
    await getMigrationService().ensureBackups()
    return getMigrationService().status()
  })
  ipcMain.handle('desktop-settings:migration-recover', (event) => {
    assertTrustedSettingsSender(event, true)
    return migrationRequest(event, (service) => service.recover())
  })
  ipcMain.handle('desktop-settings:migration-dismiss-recovery', (event, id: unknown, sha256: unknown) => {
    assertTrustedSettingsSender(event, true)
    if (typeof id !== 'string' || typeof sha256 !== 'string') throw new Error('Invalid recovery journal selection')
    return migrationRequest(event, (service) => service.dismissRecovery(id, sha256))
  })
  ipcMain.handle('desktop-settings:migration-backups', (event) => {
    assertTrustedSettingsSender(event, true)
    return getMigrationService().refreshBackups()
  })
  ipcMain.handle('desktop-settings:migration-delete-backup', (event, id: unknown, token: unknown) => {
    assertTrustedSettingsSender(event, true)
    if (typeof id !== 'string' || typeof token !== 'string') throw new Error('Invalid backup selection')
    return migrationRequest(event, (service) => service.deleteBackup(id, token))
  })
}
