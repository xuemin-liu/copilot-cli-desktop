/**
 * The application's presence on the desktop: popping sessions out and docking them, saving open tabs, start at
 * login, the global shortcut, notifications, the tray menu, logs and diagnostics.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { GIT_BUSY_MESSAGE } from './tool-tabs.js'
import {
  appendFile,
  mkdir,
} from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  app,
  BrowserWindow,
  clipboard,
  globalShortcut,
  Menu,
  Notification,
  shell,
} from 'electron'
import {
  activeWorkspaceProfile,
  type CloseBehavior,
} from './desktop-config.js'
import { formatDesktopDiagnostics } from './desktop-diagnostics.js'
import { attentionTitle } from './workflow-attention.js'
import { describeSessionPermission } from './permission-modes.js'
import { sessionCliLabel } from './session-cli.js'
import {
  linuxAutostartEnabled,
  setLinuxAutostart,
} from './linux-autostart.js'
import { regularTabCount } from './session-tab-machine.js'
import type {
  DesktopEvent,
  DesktopState,
} from './types.js'
import {
  broadcastState,
  persistConfig,
  preloadPath,
  rendererPath,
  state,
  workflowNotifications,
  writeAppLog,
  writeProfileTabsIntoConfig,
} from './main.js'
import {
  desktopConfig,
  gitService,
  mainWindow,
  multipleDocuments,
  projectToolService,
  tabsState,
  workflowAttentionReady,
} from './main-variables.js'
import { operationNotice } from './main-workflow-stores.js'
import {
  activeFocusedPeekTabId,
  switchingDocuments,
} from './main-document-mode.js'
import {
  requestExplicitQuit,
  tray,
} from './main-window-close.js'
import { selectSessionInMain } from './main-tab-selection.js'
import { showSettingsWindow } from './main-windows.js'
import { installInProgress } from './main-ipc-settings.js'
import { BACKGROUND_START_ARGUMENT } from './main-usage-update.js'
import {
  GLOBAL_TOGGLE_SHORTCUT,
  managedTabs,
  shuttingDown,
} from './main-state.js'
import { installGitShortcut } from './main-git-runtime.js'
import {
  appLogPath,
  iconPath,
  sessionLogPath,
} from './main-paths.js'
import { attentionItems } from './main-automation.js'
import {
  focusSessionWindow,
  hardenPopoutWindow,
  requestNewSession,
  sessionIsFocused,
  sessionWindowId,
  sessionWindowTitle,
  snapshot,
} from './main-session-windows.js'
import { activateSessionTab } from './main-session-names.js'
import { restartFromWindow } from './main-session-restart.js'
import {
  activeWorkspaceRegularTabId,
  focusedDocumentReviewer,
  recomputeGitPause,
  requestToolWindowFlush,
  sessionWindows,
  windowPeeks,
} from './main-tool-windows.js'
import { observe } from './main-workspaces.js'
import {
  broadcastSettingsPreferences,
  broadcastSettingsSnapshot,
  bumpSettingsRevision,
  installApplicationMenu,
  revealOnStartup,
} from './main-settings-windows.js'
import {
  cancelCloseSummaryForSender,
  titleRequests,
} from './main-close-summary.js'

export function popOutSessionTab(tabId: string, focus = true): void {
  if (shuttingDown()) throw new Error('The application is shutting down')
  const tab = tabsState.tabs.find(tab => tab.id === tabId)
  if (!tab) throw new Error('Unknown session tab')
  if (tab.tempReviewer) throw new Error('Temporary reviewer sessions cannot be opened in a separate window')
  if (tab.reviewer) throw new Error('Sandboxed PR review sessions cannot be opened in a separate window')
  const existing = sessionWindows.get(tabId)
  if (existing) { if (focus) focusSessionWindow(existing); return }
  const window = new BrowserWindow({
    width: multipleDocuments ? 1200 : 1000, height: 760, minWidth: 500, minHeight: 360,
    show: false, backgroundColor: '#0b1020', icon: iconPath(),
    title: sessionWindowTitle(tab),
    webPreferences: { preload: preloadPath(), contextIsolation: true, nodeIntegration: false, sandbox: true, devTools: !app.isPackaged },
  })
  const sender = window.webContents
  sessionWindows.set(tabId, window)
  titleRequests.get(tabId)?.abort()
  hardenPopoutWindow(window)
  installGitShortcut(window)
  window.webContents.on('render-process-gone', () => {
    projectToolService?.detachBrowserHost(window)
    if (!window.isDestroyed()) window.destroy()
  })
  window.webContents.on('will-frame-navigate', event => {
    if (!event.isMainFrame && event.url !== 'about:srcdoc') event.preventDefault()
  })
  window.on('show', recomputeGitPause)
  window.on('hide', recomputeGitPause)
  window.on('minimize', recomputeGitPause)
  window.on('restore', recomputeGitPause)
  let closing = false
  const onDocumentFocus = (): void => {
    if (closing || !multipleDocuments || switchingDocuments || shuttingDown() || sessionWindows.get(tabId) !== window) return
    // Archiving can remove the tab before its window finishes closing.
    const current = tabsState.tabs.find(candidate => candidate.id === tabId)
    if (!current) return
    if (activeWorkspaceRegularTabId() !== tabId) selectSessionInMain(tabId, false)
    gitService?.requestRefresh(current.workspaceProfileId)
  }
  window.on('focus', onDocumentFocus)
  revealOnStartup(window, process.platform, () => {
    if (shuttingDown() || sessionWindows.get(tabId) !== window) return
    if (focus && (!multipleDocuments || activeWorkspaceRegularTabId() === tabId)) focusSessionWindow(window)
    else window.showInactive()
  })
  const busy = (): boolean => {
    if (!projectToolService?.documentGitBusy(tab.browserProfileId ?? tabId)) return false
    window.webContents.send('desktop:tool-window-notice', GIT_BUSY_MESSAGE)
    return true
  }
  window.on('close', event => {
    if (!multipleDocuments || shuttingDown() || sessionWindows.get(tabId) !== window) return
    event.preventDefault()
    if (closing || busy()) return
    closing = true
    void requestToolWindowFlush({ window, kind: 'panel' }).then(saved => {
      closing = false
      if (window.isDestroyed()) return
      if (busy()) {
        if (window.isFocused()) onDocumentFocus()
        return
      }
      if (!saved) operationNotice('Some terminal history or Git drafts could not be transferred.')
      projectToolService?.detachBrowserHost(window)
      window.destroy()
    })
  })
  window.on('closed', () => {
    projectToolService?.detachBrowserHost(window)
    cancelCloseSummaryForSender(sender)
    if (sessionWindows.get(tabId) !== window) return
    titleRequests.get(tabId)?.abort()
    sessionWindows.delete(tabId)
    windowPeeks.delete(tabId)
    if (!shuttingDown()) refreshMenus()
    projectToolService?.resetDocument(tab.browserProfileId ?? tabId)
    recomputeGitPause()
    if (!multipleDocuments && !shuttingDown() && tabsState.tabs.some(tab => tab.id === tabId)) activateSessionTab(tabId)
    else broadcastState()
  })
  if (!switchingDocuments) broadcastState()
  observe(window.loadFile(rendererPath('index.html')).catch(error => {
    projectToolService?.detachBrowserHost(window)
    if (!window.isDestroyed()) window.destroy()
    throw error
  }), 'Could not open session window')
}

export function dockSessionTab(tabId: string): DesktopState {
  sessionWindows.get(tabId)?.close()
  return snapshot()
}

/**
 * Tabs from an inactive profile keep running in the background (switching
 * profiles does not stop them), so a tab whose state just changed may not
 * belong to the currently active profile. Re-derive every profile's
 * persisted tab list from the live tab state rather than only touching
 * `activeWorkspaceProfile()`, so a change to a background tab is not lost —
 * and does not get papered over by whichever profile happens to be active
 * when this runs.
 */
export function persistProfileTabs(): void {
  writeProfileTabsIntoConfig()
  void persistConfig().catch((error) => void writeAppLog(`Failed to save session tabs: ${String(error)}`))
}

function loginItemOptions(): { path: string; args: string[] } {
  // An AppImage runs from a temporary mount; APPIMAGE names the file to start next time.
  return { path: process.platform === 'linux' && process.env.APPIMAGE ? process.env.APPIMAGE : process.execPath, args: [BACKGROUND_START_ARGUMENT] }
}

export function launchAtLoginAvailable(): boolean {
  return app.isPackaged
}

export function launchAtLoginEnabled(): boolean {
  if (!launchAtLoginAvailable()) return false
  if (process.platform === 'linux') return linuxAutostartEnabled()
  return app.getLoginItemSettings(loginItemOptions()).openAtLogin
}

export function setLaunchAtLogin(enabled: boolean): void {
  if (!launchAtLoginAvailable()) throw new Error('Launch at login is available in installed builds.')
  const options = loginItemOptions()
  if (process.platform === 'linux') setLinuxAutostart(enabled, options.path, options.args)
  else app.setLoginItemSettings({ openAtLogin: enabled, ...options })
}

export function applyGlobalShortcut(enabled: boolean): void {
  globalShortcut.unregister(GLOBAL_TOGGLE_SHORTCUT)
  if (!enabled) return
  globalShortcut.register(GLOBAL_TOGGLE_SHORTCUT, () => {
    const window = mainWindow
    if (window && !window.isDestroyed() && window.isVisible() && window.isFocused()) {
      window.hide()
      return
    }
    restoreMainWindow()
  })
}

// A launcher click can arrive while login startup is still preparing the window.
let foregroundRequested = false

export function handleSecondInstance(args: string[], platform = process.platform): void {
  if (platform === 'linux') {
    if (args.includes(BACKGROUND_START_ARGUMENT) || shuttingDown()) return
    if (!mainWindow) {
      foregroundRequested = true
      return
    }
  }
  restoreMainWindow()
}

export function consumeStartupVisibility(startHidden: boolean): boolean {
  const reveal = !startHidden || foregroundRequested
  foregroundRequested = false
  return reveal
}

export function restoreMainWindow(): void {
  const window = mainWindow
  if (!window || window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

export function showNotification(title: string, body: string, onClick = restoreMainWindow): void {
  if (!desktopConfig.notifications || !Notification.isSupported()) return
  const notification = new Notification({ title, body, icon: iconPath() })
  notification.on('click', onClick)
  notification.show()
}

export async function rememberCloseBehavior(closeBehavior: CloseBehavior): Promise<void> {
  desktopConfig.closeBehavior = closeBehavior
  let committed = false
  try {
    await persistConfig(undefined, undefined, 'reject', () => {
      committed = true
      bumpSettingsRevision()
      broadcastSettingsPreferences()
      broadcastSettingsSnapshot()
    })
  } catch (error) {
    await writeAppLog(`Failed to save close behavior: ${String(error)}`).catch(() => {})
  }
  if (!committed) broadcastSettingsPreferences()
}

// `state.resolution?.version !== null` is true both when resolution
// succeeded AND while it hasn't run yet (resolution is null, so the
// optional-chain short-circuits to `undefined`, and `undefined !== null`).
// Callers that mean "copilot was found" must check both explicitly.
export function isCopilotResolved(): boolean {
  return state.resolution !== null && state.resolution.version !== null
}

function trayStatusLabel(): string {
  const running = tabsState.tabs.filter((tab) => tab.status === 'running' || tab.status === 'approval-needed').length
  if (state.resolution?.version === null) return 'copilot CLI not found'
  if (tabsState.tabs.length === 0) return 'No sessions running'
  return `${running}/${tabsState.tabs.length} session(s) active`
}

function activeAccessLabel(): string {
  const activeTab = tabsState.tabs.find((candidate) => candidate.id === activeWorkspaceRegularTabId())
  if (activeTab?.remote) return 'Unknown (remote session)'
  if (activeTab?.cli) return `Set in ${sessionCliLabel(activeTab.cli)}`
  const preset = activeTab?.sessionPermissionPreset
    ?? activeWorkspaceProfile(desktopConfig)?.permissionPreset
    ?? desktopConfig.workspaceDefaults.permissionPreset
  return describeSessionPermission(preset, activeTab?.sessionPermissionMode ?? null).label
}

export function menuSessionId(): string | null {
  const window = BrowserWindow.getFocusedWindow()
  const id = window ? sessionWindowId(window.webContents) : undefined
  return id ? focusedDocumentReviewer(id) ?? id : activeFocusedPeekTabId() ?? activeWorkspaceRegularTabId()
}

// A remote tab has no workspace-profile launch config to rebuild against, so
// restartSessionTab always rejects it — keep every entry point (menu, tray,
// the tab button) consistently disabled for one instead of only some of them
// surfacing that as a runtime error.
export function tabIsRestartable(id: string | null): boolean {
  const tab = tabsState.tabs.find((candidate) => candidate.id === id)
  return tab !== undefined && !tab.remote && !tab.tempReviewer && !tab.reviewer
}

/**
 * Rebuilds both the tray menu and the application menu. The two menus share
 * enabled/disabled state derived from `installInProgress`, the active
 * profile, and the tab list — call this (not `rebuildTrayMenu` alone)
 * whenever any of those change, or the application menu's "New/Close Session
 * Tab" items go stale (e.g. staying disabled after a workspace is selected).
 */
export function refreshMenus(): void {
  rebuildTrayMenu()
  if (Menu.getApplicationMenu()) installApplicationMenu()
}

export function rebuildTrayMenu(): void {
  if (!tray || tray.isDestroyed()) return
  const menuTabId = menuSessionId()
  const accessLabel = activeWorkspaceRegularTabId() ? 'Active session access' : 'Profile startup access'
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Copilot CLI Desktop', click: restoreMainWindow },
    { label: trayStatusLabel(), enabled: false },
    { label: `${accessLabel}: ${activeAccessLabel()}`, enabled: false },
    { type: 'separator' },
    {
      label: 'New Session Tab',
      enabled: !installInProgress && desktopConfig.activeProfileId !== null && regularTabCount(tabsState) < desktopConfig.maxSessionTabs,
      click: () => requestNewSession(false),
    },
    {
      label: 'Restart Active Session',
      enabled: !shuttingDown() && tabIsRestartable(menuTabId),
      click: () => menuTabId && tabIsRestartable(menuTabId) && observe(restartFromWindow(menuTabId), 'Could not restart session tab'),
    },
    {
      label: 'Show Active Session Log',
      enabled: menuTabId !== null,
      click: () => menuTabId && observe(showSessionLog(menuTabId), 'Could not show session log'),
    },
    { label: 'Desktop Settings…', click: () => observe(showSettingsWindow(), 'Could not open Settings') },
    { type: 'separator' },
    { label: 'Quit', click: () => void requestExplicitQuit() },
  ]))
}

export async function showSessionLog(tabId: string): Promise<void> {
  const filename = sessionLogPath(tabId)
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 })
  await appendFile(filename, '', { encoding: 'utf8', mode: 0o600 })
  shell.showItemInFolder(filename)
}

export async function showApplicationLog(): Promise<void> {
  const filename = appLogPath()
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 })
  await appendFile(filename, '', { encoding: 'utf8', mode: 0o600 })
  shell.showItemInFolder(filename)
}

export function copyDiagnosticsToClipboard(): void {
  const snap = snapshot()
  clipboard.writeText(formatDesktopDiagnostics({
    desktopVersion: snap.desktopVersion,
    resolution: snap.resolution,
    activeWorkspace: activeWorkspaceProfile(desktopConfig)?.path ?? null,
    tabs: snap.tabs.map(tab => ({ ...tab, screen: managedTabs.get(tab.id)?.session.screenDiagnostic ?? 'none' })),
    recentLogs: snap.recentLogs,
    error: snap.error,
  }))
}

export function handleDesktopEvent(tabId: string, event: DesktopEvent): void {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  const title = attentionTitle(tab?.title ?? 'Copilot session')
  const product = tab?.cli ? sessionCliLabel(tab.cli) : 'Copilot'
  if (sessionIsFocused(tabId)) return
  const openTab = (): void => {
    if (tabsState.tabs.some((candidate) => candidate.id === tabId)) {
      activateSessionTab(tabId)
    } else {
      restoreMainWindow()
    }
  }
  if (event.type === 'approval-needed') {
    if(workflowAttentionReady)workflowNotifications.update(attentionItems(),desktopConfig.notifications)
  } else if (event.type === 'session-completed') {
    showNotification(`${product} session finished`, `"${title}" finished.`, openTab)
  } else if (event.type === 'session-crashed') {
    if(workflowAttentionReady)workflowNotifications.update(attentionItems(),desktopConfig.notifications)
  }
}
