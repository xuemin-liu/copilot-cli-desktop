/**
 * Paths and URLs of the application, checks that an IPC sender is one of our windows, and the session and
 * application logs.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  app,
  type IpcMainInvokeEvent,
} from 'electron'
import { isLauncherShellUrl } from './renderer-trust.js'
import { isSessionTabId } from './external-targets.js'
import {
  launchId,
  rendererPath,
} from './main.js'
import {
  migrationService,
} from './main-variables.js'

export function iconPath(): string {
  return join(app.getAppPath(), 'build', 'icon.png')
}

export function shellUrl(): string {
  return pathToFileURL(rendererPath('index.html')).href
}

export function settingsUrl(): string {
  return pathToFileURL(rendererPath('settings.html')).href
}

export function assertTrustedIpcSender(event: IpcMainInvokeEvent, migration = false): void {
  if (!migration && migrationService?.exclusive) throw new Error('Wait for migration to finish or cancel it in Settings')
  if (!isLauncherShellUrl(event.senderFrame?.url, shellUrl())) {
    throw new Error('Desktop IPC request rejected from an untrusted renderer')
  }
}

export function assertTrustedSettingsSender(event: IpcMainInvokeEvent, migration = false): void {
  if (!migration && migrationService?.exclusive) throw new Error('Wait for migration to finish or cancel it')
  if (!isLauncherShellUrl(event.senderFrame?.url, settingsUrl())) {
    throw new Error('Settings IPC request rejected from an untrusted renderer')
  }
}

export function configPath(): string {
  return join(app.getPath('userData'), 'desktop.json')
}

export function protectedCredentialPath(): string {
  return join(app.getPath('userData'), 'protected-credentials.json')
}

export function browserSessionRoot(): string { return join(app.getPath('userData'), 'browser-sessions', launchId) }

export function sessionLogPath(tabId: string): string {
  if (!isSessionTabId(tabId)) throw new Error('Invalid session tab')
  return join(app.getPath('userData'), 'logs', 'sessions', launchId, `${tabId}.log`)
}

export function appLogPath(): string {
  return join(app.getPath('userData'), 'logs', 'app.log')
}
