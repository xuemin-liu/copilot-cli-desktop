/**
 * Startup of the main process: CLI quota and usage collection, recovering an interrupted update, applying a
 * settings snapshot, and loading the desktop configuration with recovery.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import {
  type ConfigRecoveryOutcome,
  type RecoveryOperations,
  resolveConfigRecovery,
} from './config-recovery.js'
import { automationSchedule } from './automation-schedule.js'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'
import {
  type DesktopConfigReadSnapshot,
  readDesktopConfigSnapshot,
  recordDesktopVersion,
  WorkspaceSourceChangedError,
} from './desktop-config.js'
import { UsageService } from './usage-service.js'
import { refreshMenus } from './main-window-tray.js'
import { sameSnapshotBytes } from './main-settings-windows.js'
import { FallbackDestinationChangedError } from './main-state.js'
import { configPath } from './main-paths.js'
import { sanitizeLegacyReviewerTabsInConfig } from './main-reviewer-tasks.js'
import { syncWorkspaceState } from './main-session-windows.js'
import {
  persistConfig,
  setPendingFallbackExclusiveCreate,
  writeAppLog,
  wslTelemetry,
} from './main.js'
import {
  automations,
  cliQuotaService,
  configWritesBlocked,
  desktopConfig,
  quittingAllSessions,
  setConfigRecoveryHold,
  setConfigWritesBlocked,
  setDesktopConfig,
  setExplicitQuitRequested,
  setLegacyTabSanitizationUnflushed,
  setMultipleDocuments,
  setSettingsWarning,
  setUsageService,
  updateController,
  usageService,
} from './main-variables.js'
import { settleTabsStoppedForShutdown } from './main-windows.js'
import {
  preparingUpdate,
  setInstallInProgress,
  setUpdatePreparationFailed,
  updateQuitTimer,
} from './main-ipc-settings.js'

export function recoverUpdateAttempt(): void {
  if (quittingAllSessions) return
  clearTimeout(updateQuitTimer)
  if (preparingUpdate) { setUpdatePreparationFailed(true); return }
  setInstallInProgress(false)
  setExplicitQuitRequested(false)
  usageService?.resumeCollection()
  wslTelemetry.setEnabled(desktopConfig.showCliUsage)
  if (desktopConfig.showCliUsage) void cliQuotaService?.setEnabled(true).catch(() => {})
  updateController?.installationDidNotQuit()
  // The sessions the install stopped stay stopped: they are shown as such, and can be resumed.
  settleTabsStoppedForShutdown()
  refreshMenus()
}

export function startUsageCollection(): void {
  if (usageService || quittingAllSessions) return
  setUsageService(new UsageService(join(app.getPath('userData'), 'usage.sqlite'), process.env.COPILOT_HOME || join(app.getPath('home'), '.copilot'),
    (message) => { void writeAppLog(`Usage: ${message}`).catch(() => {}) }))
}

export let workspaceUpgradeSource: Buffer | undefined
export function setWorkspaceUpgradeSource(value: typeof workspaceUpgradeSource): typeof workspaceUpgradeSource { return workspaceUpgradeSource = value }

function useSettingsSnapshot(snapshot: DesktopConfigReadSnapshot, writesBlocked: boolean): void {
  setDesktopConfig(snapshot.config)
  // An existing rule database opens before startup settings load. Imports and recovery also replace the snapshot.
  automations?.setSchedule(automationSchedule(desktopConfig))
  setMultipleDocuments(desktopConfig.multipleDocuments)
  setConfigWritesBlocked(writesBlocked || !!snapshot.readOnlyReason)
  setSettingsWarning(snapshot.readOnlyReason ?? (writesBlocked ? 'Settings are read-only until recovery is complete.' : undefined))
  workspaceUpgradeSource = snapshot.upgradeWorkspaceDefaults ? snapshot.rawBytes ?? undefined : undefined
}

export async function saveSettingsAtStartup(migrated: boolean): Promise<boolean> {
  if (!recordDesktopVersion(desktopConfig, app.getVersion()) && !migrated) return !configWritesBlocked
  if (configWritesBlocked) return false
  try {
    await persistConfig()
    return true
  } catch (error) {
    if (error instanceof FallbackDestinationChangedError || error instanceof WorkspaceSourceChangedError) {
      // A restore created or replaced desktop.json after recovery's last read and before fallback defaults
      // were published. Retain `configRecoveryHold`, and if the new file is valid JSON, reload and sanitize
      // it into memory; otherwise keep `configWritesBlocked = true` so the in-progress restore stays untouched.
      const lateSnapshot = await readDesktopConfigSnapshot(configPath()).catch(() => null)
      if (lateSnapshot && lateSnapshot.rawBytes !== null && !lateSnapshot.unparseable) {
        for (const message of lateSnapshot.migrations) void writeAppLog(message)
        useSettingsSnapshot(lateSnapshot, false)
        const reSanitized = sanitizeLegacyReviewerTabsInConfig(desktopConfig)
        setLegacyTabSanitizationUnflushed(reSanitized)
        syncWorkspaceState()
        if (configWritesBlocked) return false
        const versionChanged = recordDesktopVersion(desktopConfig, app.getVersion())
        if (!versionChanged && !reSanitized && lateSnapshot.migrations.length === 0) {
          return true
        }
        try {
          await persistConfig()
          return true
        } catch (saveError) {
          void writeAppLog(`Could not save restored settings at startup: ${String(saveError)}`).catch(() => {})
          return false
        }
      }
      return false
    }
    void writeAppLog(`Could not save the settings at startup; continuing with the ones that were read: ${String(error)}`).catch(() => {})
    return false
  }
}

export async function loadDesktopConfigWithRecovery(
  onMigrated?: (message: string) => void,
  betweenReadAndRecovery?: () => Promise<void>,
  recoveryOperations?: RecoveryOperations,
): Promise<{ migrated: boolean; recovery: ConfigRecoveryOutcome }> {
  const file = configPath()
  const recoveryMarker = join(app.getPath('userData'), 'config-recovery.json')
  const markerExistedBeforeRead = await stat(recoveryMarker).then(
    () => true,
    (error) => (error as NodeJS.ErrnoException).code !== 'ENOENT',
  )
  let snapshot = await readDesktopConfigSnapshot(file)
  if (betweenReadAndRecovery) await betweenReadAndRecovery()
  let recovery = await resolveConfigRecovery(file, recoveryMarker, snapshot.unparseable, recoveryOperations)
  // Re-read desktop.json whenever the file changed (for example, a backup restore completed after an initial
  // partial/malformed or fallback read) or a pre-existing recovery hold lifted without preserving or blocking.
  for (let attempt = 0; attempt < 3 && !recovery.newlyPreserved && !recovery.writesBlocked; attempt++) {
    const latest = await readDesktopConfigSnapshot(file)
    if (sameSnapshotBytes(latest.rawBytes, snapshot.rawBytes) && !snapshot.unparseable && !(markerExistedBeforeRead && !recovery.hold)) {
      break
    }
    snapshot = latest
    if (!snapshot.unparseable) {
      break
    }
    recovery = await resolveConfigRecovery(file, recoveryMarker, true, recoveryOperations)
  }
  let fallbackCanCreateExclusively = false
  if (recovery.newlyPreserved) {
    const postPreserveSnapshot = await readDesktopConfigSnapshot(file)
    if (postPreserveSnapshot.rawBytes === null) {
      fallbackCanCreateExclusively = true
    } else if (!postPreserveSnapshot.unparseable) {
      snapshot = postPreserveSnapshot
      recovery = { hold: recovery.hold, writesBlocked: false, newlyPreserved: false }
    } else {
      const confirmSnapshot = await readDesktopConfigSnapshot(file)
      if (confirmSnapshot.rawBytes === null) {
        fallbackCanCreateExclusively = true
      } else if (!confirmSnapshot.unparseable) {
        snapshot = confirmSnapshot
        recovery = { hold: recovery.hold, writesBlocked: false, newlyPreserved: false }
      } else {
        // Keep `recovery.hold` and defer publishing defaults whenever an unparseable file remains at
        // `desktop.json` (whether recreated after a move or left in place by the copy fallback).
        recovery = { hold: recovery.hold, writesBlocked: true, newlyPreserved: false }
      }
    }
  } else if (snapshot.unparseable && !recovery.writesBlocked) {
    const finalSnapshot = await readDesktopConfigSnapshot(file)
    if (!finalSnapshot.unparseable) {
      snapshot = finalSnapshot
    } else {
      recovery = { ...recovery, writesBlocked: true }
    }
  }
  setPendingFallbackExclusiveCreate(fallbackCanCreateExclusively && !recovery.writesBlocked)
  for (const message of snapshot.migrations) onMigrated?.(message)
  useSettingsSnapshot(snapshot, recovery.writesBlocked)
  setConfigRecoveryHold(Boolean(recovery.hold))
  return { migrated: snapshot.migrations.length > 0, recovery }
}
