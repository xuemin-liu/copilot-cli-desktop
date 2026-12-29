/**
 * Starting desktop control for a session on Windows and on Linux.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import {
  globalShortcut,
  powerMonitor,
  screen,
} from 'electron'
import { browserSessionPaths } from './browser-session.js'
import { LinuxDesktopControl } from './linux-desktop-control.js'
import { DesktopControl } from './desktop-control.js'
import {
  DESKTOP_STOP_SHORTCUT,
  DESKTOP_STOP_SHORTCUT_LABEL,
  GLOBAL_TOGGLE_SHORTCUT,
} from './main-state.js'
import { browserSessionRoot } from './main-paths.js'
import {
  askDesktopApproval,
  desktopSessionRefusal,
} from './main-desktop-control.js'
import {
  broadcastState,
  writeAppLog,
} from './main.js'
import {
  tabsState,
} from './main-variables.js'

export let desktopControl: DesktopControl | LinuxDesktopControl | null = null
export let desktopOverlay: import('./desktop-capture.js').DesktopOverlay | null = null
let desktopScreenLocked = false

export function startLinuxDesktopControl(): void {
  const controller = new LinuxDesktopControl({
    sessionRefusal: desktopSessionRefusal, changed: broadcastState, locked: () => desktopScreenLocked,
    log: message => { void writeAppLog(message).catch(() => {}) },
  })
  desktopControl = controller
  powerMonitor.on('lock-screen', () => { desktopScreenLocked = true; void controller.disableAll('Screen locked.') })
  powerMonitor.on('unlock-screen', () => { desktopScreenLocked = false })
  powerMonitor.on('suspend', () => { void controller.disableAll('Computer suspended.') })
}

export async function startDesktopControl(): Promise<void> {
  const [{ DesktopOverlay, captureDesktopArea, desktopDisplays, encodeDesktopPng }, { WindowsDesktopInputMonitor, WindowsDesktopNative }] = await Promise.all([
    import('./desktop-capture.js'),
    import('./desktop-native.js'),
  ])
  const overlay = new DesktopOverlay(DESKTOP_STOP_SHORTCUT_LABEL)
  desktopOverlay = overlay
  const controller = new DesktopControl({
    ownProgramPath: process.execPath,
    ownPid: process.pid,
    reservedAccelerators: () => [GLOBAL_TOGGLE_SHORTCUT, DESKTOP_STOP_SHORTCUT],
    stopKeyLabel: DESKTOP_STOP_SHORTCUT_LABEL,
    sessionFolder: tabId => browserSessionPaths(browserSessionRoot(), tabId).directory,
    sessionRefusal: desktopSessionRefusal,
    sessionTitle: tabId => tabsState.tabs.find(tab => tab.id === tabId)?.title ?? 'Session',
    approve: askDesktopApproval,
    displays: desktopDisplays,
    capture: captureDesktopArea,
    encodePng: encodeDesktopPng,
    overlay: state => overlay.update(state),
    stopKey: (active, stop) => {
      if (!active) { globalShortcut.unregister(DESKTOP_STOP_SHORTCUT); return true }
      return globalShortcut.isRegistered(DESKTOP_STOP_SHORTCUT) || globalShortcut.register(DESKTOP_STOP_SHORTCUT, stop)
    },
    changed: broadcastState,
    locked: () => desktopScreenLocked,
    log: message => { void writeAppLog(message).catch(() => {}) },
  }, new WindowsDesktopNative(), new WindowsDesktopInputMonitor())
  desktopControl = controller
  // Frames from before a lock, sleep or display change are never used.
  powerMonitor.on('lock-screen', () => { desktopScreenLocked = true; controller.invalidateFrames(); void controller.disableAll('Screen locked.') })
  powerMonitor.on('unlock-screen', () => { desktopScreenLocked = false; controller.invalidateFrames() })
  powerMonitor.on('suspend', () => { controller.invalidateFrames(); void controller.disableAll('Turned off: the computer went to sleep.') })
  screen.on('display-metrics-changed', () => controller.invalidateFrames())
  screen.on('display-added', () => controller.invalidateFrames())
  screen.on('display-removed', () => controller.invalidateFrames())
}
