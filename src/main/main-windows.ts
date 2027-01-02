/**
 * Windows of the application: creating the main window, the settings window, the automatic update check and
 * settling tabs that were stopped for shutdown.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import {
  app,
  BrowserWindow,
  type WebContents,
} from 'electron'
import { isLauncherShellUrl } from './renderer-trust.js'
import { usesHostCliQuota } from './cli-quota-types.js'
import { forgetMeetingSession } from './main-meeting-commands.js'
import { onMeetingReviewerExit } from './main-meeting-reviewers.js'
import {
  logBrowserError,
  recomputeGitPause,
} from './main-tool-windows.js'
import { refreshMenus } from './main-window-tray.js'
import { observe } from './main-workspaces.js'
import {
  recoverMainWindowPage,
  revealOnStartup,
} from './main-settings-windows.js'
import { cancelCloseSummaryForSender } from './main-close-summary.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import { installGitShortcut } from './main-git-runtime.js'
import {
  iconPath,
  settingsUrl,
  shellUrl,
} from './main-paths.js'
import {
  focusSessionWindow,
  openDocument,
  syncTabState,
} from './main-session-windows.js'
import { settleEndedTempSeat } from './main-session-start.js'
import { tabsStoppedForShutdown } from './main-session-close.js'
import {
  broadcastState,
  preloadPath,
  rendererPath,
  settingsPreloadPath,
  tempReviewers,
  writeAppLog,
  wslTelemetry,
} from './main.js'
import {
  cliQuotaService,
  closePromptAbort,
  desktopConfig,
  explicitQuitRequested,
  gitService,
  migrationService,
  projectToolService,
  setMainWindow,
  setTabsState,
  tabsState,
  updateController,
} from './main-variables.js'
import {
  finishClosePrompt,
  hideWindowToTray,
  promptForWindowClose,
  tray,
} from './main-window-close.js'
import { resetSessionTransfers } from './main-session-reopen.js'
import { desktopControl } from './main-desktop-control-start.js'

export let waitingForLauncher = false

export let settingsWindow: BrowserWindow | null = null
let settingsWindowReadyForSearch = false
let pendingSettingsSearchQuery: string | null = null

export function consumePendingSettingsSearch(sender: WebContents): string | undefined {
  if (!settingsWindow || settingsWindow.isDestroyed() || sender !== settingsWindow.webContents) return undefined
  settingsWindowReadyForSearch = true
  const query = pendingSettingsSearchQuery
  pendingSettingsSearchQuery = null
  return query ?? undefined
}

export async function openSettingsWithQuery(query?: string, platform = process.platform): Promise<void> {
  const trimmed = query?.trim() ?? ''
  if (!trimmed) {
    await showSettingsWindow(platform)
    return
  }
  if (settingsWindow && !settingsWindow.isDestroyed() && settingsWindowReadyForSearch
    && isLauncherShellUrl(settingsWindow.webContents.getURL(), settingsUrl())) {
    await showSettingsWindow(platform)
    if (settingsWindow && !settingsWindow.isDestroyed()
      && isLauncherShellUrl(settingsWindow.webContents.getURL(), settingsUrl())) {
      settingsWindow.webContents.send('desktop-settings:open-search', trimmed)
    }
    return
  }
  pendingSettingsSearchQuery = trimmed
  await showSettingsWindow(platform)
  // If desktop-settings:get answered while showSettingsWindow was awaiting, push now so it is never stranded.
  if (pendingSettingsSearchQuery === trimmed && settingsWindow && !settingsWindow.isDestroyed()
    && settingsWindowReadyForSearch && isLauncherShellUrl(settingsWindow.webContents.getURL(), settingsUrl())) {
    pendingSettingsSearchQuery = null
    settingsWindow.webContents.send('desktop-settings:open-search', trimmed)
  }
}

export let updateCheckTimer: NodeJS.Timeout | null = null

export function createWindow(
  showOnReady = true,
  packageSmokeCallbacks?: { didFinishLoad: () => void; didFailLoad: (description: string) => void },
): BrowserWindow {
  const window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 820,
    minHeight: 560,
    show: false,
    backgroundColor: '#0b1020',
    icon: iconPath(),
    title: 'Copilot CLI Desktop',
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged,
    },
  })
  window.webContents.session.setPermissionCheckHandler(() => false)
  window.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
  let mainFrameLoadFailed = false
  if (packageSmokeCallbacks) {
    window.webContents.once('did-fail-load', (_event, _errorCode, errorDescription, _validatedUrl, isMainFrame) => {
      if (!isMainFrame) return
      mainFrameLoadFailed = true
      packageSmokeCallbacks.didFailLoad(errorDescription)
    })
    window.webContents.once('did-finish-load', () => {
      if (!mainFrameLoadFailed) packageSmokeCallbacks.didFinishLoad()
    })
  }
  waitingForLauncher = true
  window.once('show', () => {
    waitingForLauncher = false
    if (tabsState.activeTabId) openDocument(tabsState.activeTabId, false)
  })
  if (showOnReady) revealOnStartup(window)
  window.on('focus', refreshMenus)
  window.on('focus', () => {
    cliQuotaService?.noteWindowVisibility(true)
    wslTelemetry.noteWindowVisibility(true)
    if (desktopConfig.activeProfileId) gitService?.requestRefresh(desktopConfig.activeProfileId)
  })
  // A hidden window (tray mode) or a minimized one must not keep running git.
  window.on('hide', () => {
    recomputeGitPause()
    cliQuotaService?.noteWindowVisibility(false)
    wslTelemetry.noteWindowVisibility(false)
  })
  installGitShortcut(window)
  window.on('minimize', () => {
    recomputeGitPause()
    cliQuotaService?.noteWindowVisibility(false)
    wslTelemetry.noteWindowVisibility(false)
  })
  window.on('show', () => {
    recomputeGitPause()
    cliQuotaService?.noteWindowVisibility(true)
    wslTelemetry.noteWindowVisibility(true)
  })
  window.on('restore', () => {
    recomputeGitPause()
    cliQuotaService?.noteWindowVisibility(true)
    wslTelemetry.noteWindowVisibility(true)
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event, targetUrl) => {
    if (targetUrl !== shellUrl()) event.preventDefault()
  })
  window.webContents.on('will-frame-navigate', event => {
    if (!event.isMainFrame && event.url !== 'about:srcdoc') event.preventDefault()
  })
  window.on('close', (event) => {
    if (explicitQuitRequested || desktopConfig.closeBehavior === 'quit') return
    if (desktopConfig.closeBehavior === 'tray' && tray && !tray.isDestroyed()) {
      event.preventDefault()
      hideWindowToTray(window)
      return
    }
    event.preventDefault()
    observe(promptForWindowClose(window), 'Could not show close confirmation')
  })
  const mainSender = window.webContents
  // A replacement renderer has no import previews. Loading a file viewer's
  // embedded frame (for example, an email body) keeps the current renderer.
  mainSender.on('did-navigate', () => {
    resetSessionTransfers()
    cancelCloseSummaryForSender(mainSender)
  })
  recoverMainWindowPage(window)
  window.on('closed', () => {
    finishClosePrompt(window, closePromptAbort)
    cancelCloseSummaryForSender(mainSender)
    setMainWindow(null)
    // Auxiliary windows must not keep the app alive after closing the main
    // window with Quit selected. before-quit owns all session cleanup.
    if (!explicitQuitRequested) app.quit()
  })
  observe(window.loadFile(rendererPath('index.html')), 'Could not load application window')
  return window
}

export async function showSettingsWindow(platform = process.platform): Promise<void> {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    if (platform === 'linux') focusSessionWindow(settingsWindow)
    else {
      settingsWindow.show()
      settingsWindow.focus()
    }
    return
  }
  const window = new BrowserWindow({
    width: 760,
    height: 760,
    minWidth: 600,
    minHeight: 560,
    show: false,
    backgroundColor: '#07101e',
    icon: iconPath(),
    title: 'Desktop Settings',
    webPreferences: {
      preload: settingsPreloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged,
    },
  })
  window.webContents.session.setPermissionCheckHandler(() => false)
  window.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
  settingsWindow = window
  cliQuotaService?.noteSettingsOpen(true)
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event, targetUrl) => {
    if (targetUrl !== settingsUrl()) event.preventDefault()
  })
  revealOnStartup(window, platform)
  window.on('closed', () => {
    if (settingsWindow === window) {
      migrationService?.cancel()
      settingsWindow = null
      settingsWindowReadyForSearch = false
      pendingSettingsSearchQuery = null
      cliQuotaService?.noteSettingsOpen(false)
    }
  })
  try {
    await window.loadFile(rendererPath('settings.html'))
  } catch (error) {
    // A window whose page did not load would stay hidden and be shown, blank, by the next Open Settings.
    if (!window.isDestroyed()) window.destroy()
    throw error
  }
}

export function scheduleAutomaticUpdateCheck(delayMs = 15_000): void {
  if (updateCheckTimer) clearTimeout(updateCheckTimer)
  updateCheckTimer = null
  if (!desktopConfig.automaticUpdateChecks || !updateController) return
  updateCheckTimer = setTimeout(() => {
    updateCheckTimer = null
    const enabled = () => desktopConfig.automaticUpdateChecks && !shuttingDown()
    const operation = enabled() && updateController?.snapshot.canCheck ? updateController.check(enabled) : Promise.resolve()
    void operation.catch((error) => writeAppLog(`Automatic update check failed: ${String(error)}`))
      .finally(() => scheduleAutomaticUpdateCheck(6 * 60 * 60 * 1_000))
  }, delayMs)
  updateCheckTimer.unref()
}

export function settleTabsStoppedForShutdown(): void {
  if (shuttingDown() || tabsStoppedForShutdown.size === 0) return
  const ids = [...tabsStoppedForShutdown]
  tabsStoppedForShutdown.clear()
  let settled = false
  for (const id of ids) {
    const tab = tabsState.tabs.find((candidate) => candidate.id === id)
    if (!tab || managedTabs.has(id)) continue
    const regular = !tab.remote && !tab.tempReviewer && !tab.reviewer
    // A regular session resumes from Not running; the others are not resumed, so they show as ended. None is closed.
    setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => candidate.id === id
      ? { ...candidate, status: regular ? 'dormant' as const : 'completed' as const, processId: null, activity: null, activityDetail: null }
      : candidate) })
    void projectToolService?.stopBridge(id).catch(error => logBrowserError(String(error)))
    void desktopControl?.unregister(id, 'Turned off: the session ended.').catch(error => logBrowserError(String(error)))
    if (usesHostCliQuota(tab)) cliQuotaService?.noteRegularTabExited(tab.cli ?? 'copilot', id)
    settled = true
    // One tab's cleanup failing leaves the others to settle: the set they were in is already cleared.
    try {
      const tempSeat = tempReviewers.seatByTabId(id)
      if (tempSeat) settleEndedTempSeat(tempSeat, 'completed', null, tab.lastSessionId ?? null)
      onMeetingReviewerExit(id, 'completed')
      // As after an exit: a session that is not running cannot answer, so it leaves its meeting (closing it, for a host).
      forgetMeetingSession(id)
    } catch (error) {
      void writeAppLog(`Could not settle session ${id} after an update install: ${String(error)}`).catch(() => {})
    }
  }
  if (!settled) return
  syncTabState()
  broadcastState()
  refreshMenus()
}
