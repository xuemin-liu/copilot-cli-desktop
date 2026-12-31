/**
 * IPC registrations of the settings window: preferences, browser data, workspace defaults and profiles, providers
 * and application updates.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import type { LocalStorageResult } from './local-storage.js'
import {
  app,
  ipcMain,
  session as electronSession,
  shell,
} from 'electron'
import type { DefaultsEdit } from './workspace-defaults.js'
import { prepareDefaultsEdit } from './workspace-settings-save.js'
import type { PermissionPreset } from './permission-presets.js'
import {
  type CopilotProviderConfig,
  isCopilotProviderType,
  validateProviderConfig,
} from './provider-config.js'
import { isReviewerCli } from './session-cli.js'
import type { ResumeMode } from './resume-args.js'
import type { SessionLaunchConfig } from './session-launch.js'
import { discardUnopenedDeb } from './update-artifact.js'
import { UsageServiceUnavailableError } from './usage-service.js'
import { withShutdownDeadline } from './shutdown-deadline.js'
import {
  browserProfilePaths,
  SHARED_BROWSER_PROFILE_ID,
} from './browser-profile.js'
import {
  browserProfileHasPartition,
  clearBrowserStorage,
} from './browser-cleanup.js'
import { meetingGrants } from './main-meeting-commands.js'
import {
  logBrowserError,
  sharedBrowserHistory,
} from './main-tool-windows.js'
import {
  refreshMenus,
  setLaunchAtLogin,
} from './main-window-tray.js'
import {
  invalidateCopilotModelCatalog,
  persistReviewerSettings,
} from './main-other-cli.js'
import { updateWorkspaceProfile } from './main-workspaces.js'
import {
  settingsSnapshot,
  updateDesktopPreferences,
} from './main-settings-windows.js'
import {
  assertUpdateIdle,
  assertUpdateReady,
  prepareUpdateSessions,
} from './main-app-update.js'
import { assertTrustedSettingsSender } from './main-paths.js'
import { syncWorkspaceState } from './main-session-windows.js'
import { stopAllSessions } from './main-session-close.js'
import {
  broadcastState,
  getModelCatalog,
  measureLocalStorage,
  persistConfig,
  RELEASES_URL,
  writeAppLog,
  wsl,
  wslTelemetry,
} from './main.js'
import {
  cliQuotaService,
  configWriteQueue,
  desktopConfig,
  explicitQuitRequested,
  projectToolService,
  quittingAllSessions,
  setExplicitQuitRequested,
  updateController,
  usageService,
} from './main-variables.js'
import { recoverUpdateAttempt } from './main-startup.js'
import { dismissClosePromptForUpdate } from './main-window-close.js'
import { removeWorkspace } from './main-workspace-switch.js'
import { settingsWindow } from './main-windows.js'

export let preparingUpdate = false
export let updatePreparationFailed = false
export function setUpdatePreparationFailed(value: typeof updatePreparationFailed): typeof updatePreparationFailed { return updatePreparationFailed = value }
export let updateQuitTimer: NodeJS.Timeout | undefined

export let installInProgress = false
export function setInstallInProgress(value: typeof installInProgress): typeof installInProgress { return installInProgress = value }

let checkpointSettingsWrites = 0
let localStorageRevision = 0

export function registerSettingsIpc(): void {
  ipcMain.handle('desktop-settings:measure-local-storage', async (event): Promise<LocalStorageResult> => {
    assertTrustedSettingsSender(event)
    if (!settingsWindow || settingsWindow.isDestroyed() || event.sender !== settingsWindow.webContents
      || event.senderFrame !== settingsWindow.webContents.mainFrame) {
      throw new Error('Local storage measurement requires the Settings window.')
    }
    if (checkpointSettingsWrites) return { status: 'checkpoint-update' }
    const revision = localStorageRevision
    const result = await measureLocalStorage(revision)
    return revision === localStorageRevision ? result : { status: 'checkpoint-update' }
  })
  ipcMain.handle('desktop-settings:get', (event) => {
    assertTrustedSettingsSender(event, true)
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:model-catalog', (event, cli: unknown, reload: unknown, profileId?: unknown) => {
    assertTrustedSettingsSender(event, true)
    if (!isReviewerCli(cli) || typeof reload !== 'boolean') throw new Error('Invalid model catalog request')
    if (profileId !== undefined) {
      if ((cli!=='claude' && cli!=='codex') || typeof profileId!=='string'
        || !desktopConfig.profiles.some(p=>p.id===profileId && p.wsl && !p.general)) throw new Error('Invalid Linux catalog request.')
      return wsl.forProfile(profileId).call({op:'tier-catalog',cli})
    }
    return getModelCatalog(cli, reload)
  })
  ipcMain.handle('desktop-settings:update-preferences', async (event, preferences: unknown) => {
    assertTrustedSettingsSender(event)
    if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)) {
      throw new Error('Invalid desktop preferences')
    }
    const values = preferences as Record<string, unknown>
    if (typeof values.turnCheckpoints !== 'boolean') return updateDesktopPreferences(values)
    // This spans the preference write and checkpoint deletion, even if Settings is reopened.
    localStorageRevision++
    checkpointSettingsWrites++
    try {
      return await updateDesktopPreferences(values)
    } finally {
      checkpointSettingsWrites--
    }
  })

  ipcMain.handle('desktop-settings:clear-shared-browser-data', async (event) => {
    assertTrustedSettingsSender(event)
    const userData = app.getPath('userData')
    const { partition } = browserProfilePaths(userData, SHARED_BROWSER_PROFILE_ID)
    // Signs every session out of the shared profile; open pages stay where they are.
    if (!projectToolService?.hasPartition(partition) && !await browserProfileHasPartition(userData, SHARED_BROWSER_PROFILE_ID)) return
    let failed = false
    await clearBrowserStorage(electronSession.fromPartition(partition), message => { failed = true; logBrowserError(message) })
    if (failed) throw new Error('Some shared browser data could not be cleared. See the app log.')
  })
  ipcMain.handle('desktop-settings:clear-meeting-permissions', async (event) => {
    assertTrustedSettingsSender(event)
    await meetingGrants().clear()
  })
  ipcMain.handle('desktop-settings:clear-browser-history', async (event) => {
    assertTrustedSettingsSender(event)
    const history = sharedBrowserHistory()
    history.clear()
    await history.flush()
  })
  ipcMain.handle('desktop-settings:set-launch-at-login', (event, enabled: unknown) => {
    assertTrustedSettingsSender(event)
    if (typeof enabled !== 'boolean') throw new Error('Invalid launch-at-login preference')
    setLaunchAtLogin(enabled)
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:update-workspace-defaults', async (event, edit: DefaultsEdit) => {
    assertTrustedSettingsSender(event)
    let undo: (() => void) | undefined
    await persistReviewerSettings(() => prepareDefaultsEdit(desktopConfig, edit).required, catalogs => {
      undo = prepareDefaultsEdit(desktopConfig, edit).apply(catalogs)
      syncWorkspaceState()
    }, () => {
      if (!undo) return
      undo()
      syncWorkspaceState()
      broadcastState()
    })
    broadcastState()
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:update-workspace-profile', async (
    event,
    profileId: unknown,
    name: unknown,
    permissionPreset: unknown,
    defaultResumeMode: unknown,
    launch: unknown,
    otherCli: unknown,
    reviewerEntries?: unknown,
    reviewerOverride?: unknown,
    changes?: unknown,
    useDesktopDefaults?: unknown,
    prVerificationMode?: unknown,
    wslHistoryModel?: unknown,
  ) => {
    assertTrustedSettingsSender(event)
    if (
      typeof profileId !== 'string'
      || typeof name !== 'string'
      || typeof permissionPreset !== 'string'
      || typeof defaultResumeMode !== 'string'
      || !launch
      || typeof launch !== 'object'
      || Array.isArray(launch)
      || (otherCli !== undefined && (typeof otherCli !== 'object' || otherCli === null || Array.isArray(otherCli)))
      || (reviewerEntries !== undefined && reviewerEntries !== null && !Array.isArray(reviewerEntries))
      || (reviewerOverride !== undefined && typeof reviewerOverride !== 'boolean')
    ) {
      throw new Error('Invalid workspace profile')
    }
    await updateWorkspaceProfile(
      profileId,
      name,
      permissionPreset as PermissionPreset,
      defaultResumeMode as ResumeMode,
      launch as SessionLaunchConfig,
      otherCli,
      reviewerEntries,
      reviewerOverride,
      changes,
      useDesktopDefaults,
      prVerificationMode,
      wslHistoryModel,
    )
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:remove-workspace-profile', async (event, profileId: unknown) => {
    assertTrustedSettingsSender(event)
    if (typeof profileId !== 'string') throw new Error('Invalid workspace profile')
    await removeWorkspace(profileId)
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:update-provider', async (event, provider: unknown) => {
    assertTrustedSettingsSender(event)
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) {
      throw new Error('Invalid Copilot provider configuration')
    }
    const value = provider as Record<string, unknown>
    if (
      !isCopilotProviderType(value.type)
      || typeof value.baseUrl !== 'string'
      || typeof value.model !== 'string'
      || typeof value.offline !== 'boolean'
    ) {
      throw new Error('Invalid Copilot provider configuration')
    }
    const next: CopilotProviderConfig = {
      type: value.type,
      baseUrl: value.baseUrl.trim().slice(0, 2_048),
      model: value.model.trim().slice(0, 200),
      offline: value.offline,
    }
    validateProviderConfig(next)
    // Changed when this save's turn in the write queue comes, and undone if it is not written,
    // so a provider that failed to save neither takes effect nor reaches disk with a later write.
    let previous: { provider: CopilotProviderConfig } | null = null
    let providerChanged = false
    await persistConfig(() => {
      previous = { provider: desktopConfig.provider }
      providerChanged = JSON.stringify(desktopConfig.provider) !== JSON.stringify(next)
      desktopConfig.provider = next
      if (providerChanged) invalidateCopilotModelCatalog()
    }, () => {
      if (!previous) return
      desktopConfig.provider = previous.provider
      // A catalog or usage refresh may have started for the provider that was not saved.
      if (providerChanged) {
        invalidateCopilotModelCatalog()
        void cliQuotaService?.invalidateCopilotContext()
      }
    })
    if (providerChanged) void cliQuotaService?.invalidateCopilotContext()
    return settingsSnapshot()
  })
}

export function registerUpdateIpc(): void {
  ipcMain.handle('desktop-settings:check-for-updates', async (event) => {
    assertTrustedSettingsSender(event)
    if (installInProgress) throw new Error('An update installation is already in progress')
    await updateController?.check()
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:download-update', async (event) => {
    assertTrustedSettingsSender(event)
    if (installInProgress) throw new Error('An update installation is already in progress')
    await updateController?.download()
    return settingsSnapshot()
  })


  ipcMain.handle('desktop-settings:install-update', async (event) => {
    assertTrustedSettingsSender(event)
    if (installInProgress) throw new Error('An update installation is already in progress')
    if (quittingAllSessions || explicitQuitRequested) throw new Error('The app is shutting down')
    if (!updateController?.snapshot.canInstall) throw new Error('No downloaded update is ready to install')
    assertUpdateReady()
    installInProgress = true
    const slept: string[] = []
    const disconnected: string[] = []
    let closedTerminals = 0
    preparingUpdate = true
    updatePreparationFailed = false
    let staged: string | null = null
    refreshMenus()
    try {
      if (!await prepareUpdateSessions(slept, disconnected, () => { closedTerminals++ })) {
        preparingUpdate = false
        installInProgress = false
        refreshMenus()
        return
      }
      assertUpdateIdle()
      await withShutdownDeadline(stopAllSessions().then(() => configWriteQueue))
      if (quittingAllSessions) return
      assertUpdateIdle()
      // Flush before the installer can launch, retaining the service until before-quit.
      // A failed or no-op installer therefore never requires a second database owner.
      try {
        wslTelemetry.setEnabled(false)
        usageService?.pauseCollection()
        await withShutdownDeadline(Promise.all([
          usageService?.flush() ?? Promise.resolve(),
          cliQuotaService?.setEnabled(false) ?? Promise.resolve(),
        ]))
      } catch (error) {
        if (!(error instanceof UsageServiceUnavailableError)) throw error
        await writeAppLog(`Usage unavailable during update preparation: ${String(error)}`).catch(() => {})
      }
      if (quittingAllSessions) return
      assertUpdateIdle()
      staged = await updateController.prepareInstall(app.getPath('downloads'))
      if (quittingAllSessions || explicitQuitRequested) return
      if (updatePreparationFailed) throw new Error('The updater failed while preparing installation')
      assertUpdateIdle()
      if (staged) {
        const deb = staged
        staged = null
        // The handler can be a store or even an archive viewer. A successful
        // launch is not proof of installation. Never invoke DebUpdater.doInstall.
        const error = await shell.openPath(deb)
        if (error) throw new Error(`Could not open the package installer. Find the .deb in Downloads. ${error}`)
        preparingUpdate = false
        app.quit()
        return
      }
      preparingUpdate = false
      setExplicitQuitRequested(true)
      dismissClosePromptForUpdate()
      // quitAndInstall can return without quitting or emitting an error.
      updateQuitTimer = setTimeout(recoverUpdateAttempt, 10_000)
      updateQuitTimer.unref()
      updateController.install()
    } catch (error) {
      preparingUpdate = false
      recoverUpdateAttempt()
      if (quittingAllSessions) return
      if (slept.length || disconnected.length || closedTerminals) {
        throw new Error([
          error instanceof Error ? error.message : String(error),
          closedTerminals && `Closed terminals: ${closedTerminals}.`,
          slept.length && `Sleeping tabs: ${slept.join(', ')}.`,
          disconnected.length && `Disconnected tabs: ${disconnected.join(', ')}.`,
        ].filter(Boolean).join(' '))
      }
      throw error
    } finally {
      preparingUpdate = false
      if (staged) await discardUnopenedDeb(staged)
    }
  })
  ipcMain.handle('desktop-settings:open-releases', async (event) => {
    assertTrustedSettingsSender(event)
    await shell.openExternal(RELEASES_URL)
  })
  ipcMain.handle('desktop-settings:open-rollback-release', async (event) => {
    assertTrustedSettingsSender(event)
    const version = desktopConfig.rollbackVersion
    if (!version || !/^[0-9A-Za-z.+-]{1,50}$/.test(version)) throw new Error('No previous desktop release is recorded')
    await shell.openExternal(`${RELEASES_URL}/tag/v${encodeURIComponent(version)}`)
  })
}
