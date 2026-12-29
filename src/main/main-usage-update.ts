/**
 * Usage collection, CLI quota collection and the application update controller.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { wslLaunchIds } from './wsl-session.js'
import type { WslClient } from './wsl-client.js'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'
import electronUpdater from 'electron-updater'
import type { PtySession } from './pty-session.js'
import type { SessionCli } from './session-cli.js'
import { updateFormat } from './update-artifact.js'
import { DesktopUpdateController } from './update-controller.js'
import { withShutdownDeadline } from './shutdown-deadline.js'
import type { CliQuotasState } from './cli-quota-types.js'
import type { PreparedStatusLineSpawn } from './cli-statusline-bridge.js'
import {
  linuxTurns,
  writeAppLog,
  wslTelemetry,
  wslVersions,
} from './main.js'
import {
  cliQuotaService,
  desktopConfig,
  mainWindow,
  tabsState,
} from './main-variables.js'
import { settingsWindow } from './main-windows.js'
import { managedTabs } from './main-state.js'
import {
  settingsUrl,
  shellUrl,
} from './main-paths.js'

export const activeQuotaSpawns = new Map<string, PreparedStatusLineSpawn>()

export function observeWslSession(session: PtySession, client: WslClient, cli: SessionCli, version: string, boundary?: number): () => void {
  const tab = tabsState.tabs.find(t => managedTabs.get(t.id)?.session === session)
  if (!tab?.wslDistro || tab.remote || tab.reviewer || tab.tempReviewer) return () => {}
  const releaseUsage = wslTelemetry.attach(tab.id, client, cli, session.lastSessionId, tab.sideChat === true)
  const releaseVersion = wslVersions.attach(tab.id, client, cli, version)
  const launch = wslLaunchIds.get(session)
  const target = desktopConfig.profiles.find(p => p.id === tab.workspaceProfileId)?.wsl
  const stop = cli === 'copilot' && !tab.sideChat && target && target.guid === client.target.guid
    && (tab.wslWorktree?.path ?? target.root) === client.target.root && launch && session.lastSessionId
    ? linuxTurns.observe(tab.workspaceProfileId, target, {
      launch, sessionId: session.lastSessionId, folder: client.target.root, boundary: boundary ?? null,
    }) : null
  return () => { stop?.(); releaseVersion(); releaseUsage() }
}

export function quotaState(host: CliQuotasState): CliQuotasState {
  return host.enabled ? { ...host, wsl: wslTelemetry.entries() } : host
}

export function broadcastCliQuotas(host: CliQuotasState): void {
  const quotas = quotaState(host)
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.getURL() === shellUrl()) {
    mainWindow.webContents.send('desktop:cli-quotas-changed', quotas)
  }
  if (settingsWindow && !settingsWindow.isDestroyed() && settingsWindow.webContents.getURL() === settingsUrl()) {
    settingsWindow.webContents.send('desktop-settings:cli-quotas-changed', quotas)
  }
}

export function retireAndCleanupQuotaSpawn(tabId: string, cleanupNow = false): void {
  const spawn = activeQuotaSpawns.get(tabId)
  if (spawn) {
    spawn.retireToken()
    activeQuotaSpawns.delete(tabId)
    if (cleanupNow) void spawn.cleanupFiles().catch(() => {})
  }
  cliQuotaService?.bridge.retireTabTokens(tabId)
}

export async function bestEffortUsage(work: Promise<unknown> | undefined): Promise<void> {
  try { await withShutdownDeadline(work ?? Promise.resolve(), 15_000) }
  catch (error) { void writeAppLog(`Usage maintenance failed: ${String(error)}`).catch(() => {}) }
}

export async function createUpdateController(): Promise<DesktopUpdateController> {
  const marker = app.isPackaged && process.platform === 'linux'
    ? await readFile(join(process.resourcesPath, 'package-type'), 'utf8').catch(() => '') : ''
  const format = updateFormat(app.isPackaged, process.platform, process.arch, process.resourcesPath, process.env, marker.trim())
  const adapter = format === 'deb' ? new electronUpdater.DebUpdater()
    : format === 'AppImage' ? new electronUpdater.AppImageUpdater()
    : format === 'exe' ? new electronUpdater.NsisUpdater() : null
  return new DesktopUpdateController(adapter, app.getVersion(), format,
    app.isPackaged ? 'Get new versions from the Releases page (Help → Open Releases).' : undefined)
}
export const BACKGROUND_START_ARGUMENT = '--background'
export const PACKAGE_SMOKE_ENVIRONMENT = 'COPILOT_DESKTOP_PACKAGE_SMOKE'
export const PACKAGE_SMOKE_READY_MARKER = '[package-smoke] renderer-ready'
