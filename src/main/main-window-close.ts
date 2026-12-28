/**
 * Closing the main window: the tray, the close prompt and an explicit quit.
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
  type BrowserWindow,
  dialog,
  nativeImage,
  Tray,
} from 'electron'
import {
  rebuildTrayMenu,
  rememberCloseBehavior,
  restoreMainWindow,
  showNotification,
} from './main-window-tray.js'
import { iconPath } from './main-paths.js'
import {
  writeAppLog,
} from './main.js'
import {
  closePromptAbort,
  closePromptWindow,
  desktopConfig,
  explicitQuitRequested,
  mainWindow,
  multipleDocuments,
  quitAfterClosePrompt,
  setClosePromptAbort,
  setClosePromptWindow,
  setExplicitQuitRequested,
  setQuitAfterClosePrompt,
} from './main-variables.js'

export let tray: Tray | null = null

let trayHintShown = false

export function hideWindowToTray(window: BrowserWindow): boolean {
  if (!tray || tray.isDestroyed() || window.isDestroyed()) return false
  window.hide()
  if (!trayHintShown) {
    trayHintShown = true
    showNotification(
      'Copilot CLI Desktop is still running',
      'Windows may place its icon under Show hidden icons in the notification area.',
    )
  }
  return true
}

export function finishClosePrompt(window: BrowserWindow, owner: AbortController | null): void {
  if (closePromptWindow !== window || closePromptAbort !== owner) return
  setClosePromptWindow(null)
  setClosePromptAbort(null)
  const shouldResumeQuit = quitAfterClosePrompt && explicitQuitRequested
  setQuitAfterClosePrompt(false)
  if (shouldResumeQuit) setImmediate(() => app.quit())
}

export function dismissClosePromptForUpdate(): void {
  closePromptAbort?.abort()
  setClosePromptAbort(null)
  setClosePromptWindow(null)
  setQuitAfterClosePrompt(false)
}

export async function promptForWindowClose(window: BrowserWindow): Promise<void> {
  if (closePromptWindow || window.isDestroyed()) return
  setClosePromptWindow(window)
  const abort = new AbortController()
  setClosePromptAbort(abort)
  try {
    const canMinimizeToTray = tray !== null && !tray.isDestroyed()
    const buttons = canMinimizeToTray
      ? ['Exit application', 'Minimize to tray', 'Cancel']
      : ['Exit application', 'Cancel']
    const result = await dialog.showMessageBox(window, {
      signal: abort.signal,
      type: 'question',
      title: 'Close Copilot CLI Desktop',
      message: 'What should happen when this window closes?',
      detail: multipleDocuments ? 'Exiting stops every session, including sessions in other windows.' : canMinimizeToTray
        ? 'Minimizing keeps Copilot sessions running. Windows may place the app icon under Show hidden icons in the notification area.'
        : 'The tray icon is disabled, so the application cannot remain available in the notification area.',
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
      noLink: true,
      checkboxLabel: 'Remember my choice',
      checkboxChecked: false,
    })

    if (window.isDestroyed()) return
    // Process this dialog's own Exit response before honoring a quit that
    // was already in flight (for example, quitAndInstall). If that earlier
    // updater quit fails and clears explicitQuitRequested while a remembered
    // preference is being persisted, requestExplicitQuit below reasserts the
    // user's independent Exit choice.
    if (result.response === 0) {
      if (result.checkboxChecked) await rememberCloseBehavior('quit')
      await requestExplicitQuit()
      return
    }
    if (explicitQuitRequested) return
    if (canMinimizeToTray && result.response === 1) {
      // The independent Settings window can disable and destroy the tray
      // while this native dialog is open. Re-check immediately before the
      // synchronous hide so that choice can never strand the main window.
      if (!tray || tray.isDestroyed()) {
        await dialog.showMessageBox(window, {
          type: 'warning',
          title: 'Tray icon unavailable',
          message: 'The window was not minimized.',
          detail: 'The tray icon was disabled while the close dialog was open. Enable it in Desktop Settings before minimizing to the tray.',
          buttons: ['OK'],
          defaultId: 0,
        })
        return
      }
      if (!hideWindowToTray(window)) return
      if (result.checkboxChecked) await rememberCloseBehavior('tray')
    }
  } catch (error) {
    if (!explicitQuitRequested && !window.isDestroyed()) {
      await writeAppLog(`Close dialog failed: ${String(error)}`).catch(() => {})
    }
  } finally {
    finishClosePrompt(window, abort)
  }
}

export function updateTrayVisibility(): void {
  if (desktopConfig.trayEnabled && !tray) {
    // macOS draws menu-bar icons at their pixel size, so the window icon would fill the bar.
    tray = new Tray(process.platform === 'darwin' ? nativeImage.createFromPath(iconPath()).resize({ width: 18, height: 18 }) : iconPath())
    tray.setToolTip('Copilot CLI Desktop')
    tray.on('click', restoreMainWindow)
    rebuildTrayMenu()
  } else if (!desktopConfig.trayEnabled) {
    // Restore a hidden window only when this call is actually removing a
    // live tray at runtime. At startup tray is null; showing there would
    // defeat --background and bypass the ready-to-show flash guard.
    if (!tray) return
    tray.destroy()
    tray = null
    const window = mainWindow
    if (window && !window.isDestroyed() && !window.isVisible()) restoreMainWindow()
  }
}

export async function requestExplicitQuit(): Promise<void> {
  setExplicitQuitRequested(true)
  app.quit()
}
