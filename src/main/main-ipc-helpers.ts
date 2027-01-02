/**
 * Small helpers that the IPC handlers in main.ts call.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import {
  type IpcMainInvokeEvent,
  shell,
} from 'electron'
import { parseSafeHttpUrl } from './external-targets.js'
import {
  SESSION_CLIS,
  type SessionCli,
} from './session-cli.js'
import type { DesktopState } from './types.js'
import type { BrowserDebug } from './browser-debug.js'
import type { MigrationService } from './migration-service.js'
import {
  type CliQuotasState,
  emptyCliQuotasState,
} from './cli-quota-types.js'
import {
  activeWorkspaceRegularTabId,
  sessionWindows,
} from './main-tool-windows.js'
import { restoreMainWindow } from './main-window-tray.js'
import { assertSessionWorkIdle } from './main-app-update.js'
import { pendingCatalogOpens } from './main-session-catalog.js'
import { gitNotesStores } from './main-git-notes.js'
import {
  projectTools,
  toolWindows,
  wsl,
  wslTelemetry,
} from './main.js'
import {
  cliQuotaService,
  configWritesBlocked,
  copilotMaintenance,
  copilotResources,
  desktopConfig,
  mainWindow,
  migrationService,
  multipleDocuments,
  projectToolService,
  settingsWarning,
  tabsState,
} from './main-variables.js'
import { workspaceUpgradeSource } from './main-startup.js'
import { pendingSessionCreations } from './main-session-spawn.js'
import { activateProfile } from './main-workspace-switch.js'
import { cloningWorkspace } from './main-workspace-clone.js'
import {
  installInProgress,
  preparingUpdate,
} from './main-ipc-settings.js'
import { quotaState } from './main-usage-update.js'
import {
  managedTabs,
  shuttingDown,
  tabTransitionQueue,
} from './main-state.js'
import { assertTrustedIpcSender } from './main-paths.js'
import {
  ownsSessionTerminal,
  unsentInputs,
} from './main-session-windows.js'
import {
  codexUpdateState,
  startingWorkspaceSessions,
} from './main-session-start.js'

// --- IPC: main window -------------------------------------------------
// The renderer cannot name its document. Bind each request to the live window registry,
// including when the launcher is showing a different project.
export function documentActor(sender: { id: number }) {
  if (!multipleDocuments) return undefined
  for (const [id, window] of sessionWindows) {
    if (window.isDestroyed() || window.webContents !== sender) continue
    const tab = tabsState.tabs.find(item => item.id === id)
    if (!tab || tab.tempReviewer || tab.reviewer || tab.remote || tab.sideChat) return undefined
    return { document: true, sessionId: id, profileId: tab.workspaceProfileId, ownerId: tab.browserProfileId ?? id }
  }
  return undefined
}

export function panelActor(event: IpcMainInvokeEvent, profileId?: unknown) {
  if (event.sender === mainWindow?.webContents) return undefined
  const actor = documentActor(event.sender)
  if (!actor || (profileId !== undefined && profileId !== actor.profileId)) throw new Error('This panel belongs to another window')
  return actor
}

export function browserForSender(event: IpcMainInvokeEvent, tabId: unknown): { browser: BrowserDebug; pageId: number; allowedPageIds: ReadonlySet<number> } {
  assertTrustedIpcSender(event)
  if (typeof tabId !== 'string') throw new Error('Browser controls belong to the main window')
  const isMain = Boolean(mainWindow && event.sender === mainWindow.webContents)
  const actor = !isMain && multipleDocuments ? documentActor(event.sender) : undefined
  if (!isMain && !actor) throw new Error('Browser controls belong to the main window')
  const resource = projectTools().resource(tabId)
  const pageId = resource.tab.pageId!
  if (isMain) {
    if (multipleDocuments && resource.tab.ownerId) throw new Error('Session pages belong to their session window')
    if (resource.browser.snapshot.activePageId !== pageId) throw new Error('Select this Browser tab first')
  } else {
    if (!resource.project || resource.project.profileId !== actor!.profileId || resource.tab.ownerId !== actor!.ownerId || resource.tab.detached) {
      throw new Error('This browser tab belongs to another window')
    }
    if (!projectTools().isDocumentBrowserTabActive(actor!.profileId, actor!.ownerId, resource.tab.id)) {
      throw new Error('Select this Browser tab first')
    }
  }
  const allowedPageIds = projectTools().allowedPanelPagesFor(resource.project?.profileId ?? null, pageId)
  return { browser: resource.browser, pageId, allowedPageIds }
}

/** A recording request from a Browser tab of the main window: the tab, once checked. */
export function recordingTab(event: IpcMainInvokeEvent, tabId: unknown): string {
  browserForSender(event, tabId)
  return tabId as string
}
export const recordingId = (value: unknown): string => {
  if (typeof value !== 'string' || !/^r[1-9]\d{0,5}$/.test(value)) throw new Error('Invalid recording')
  return value
}
export const recordingFlag = (value: unknown): boolean => {
  if (typeof value !== 'boolean') throw new Error('Invalid recording request')
  return value
}

// Only Add and explicit sidebar selection may start a worker. Browser events also call activateProfile.
export async function openSelectedProfile(id: string): Promise<DesktopState> {
  const profile = desktopConfig.profiles.find(candidate => candidate.id === id)
  if (!profile?.wsl) return activateProfile(id)
  const client = wsl.forProfile(id)
  const [state] = await Promise.all([activateProfile(id, { allowFreshSession: false }), client.open()])
  // A selected or detached Git panel may already be showing the disconnected state.
  if (wsl.existing(id) === client) {
    const payload = { profileId: id, connection: 'opened' }
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('desktop:git-changed', payload)
    for (const [tabId, window] of sessionWindows) {
      if (!window.isDestroyed() && tabsState.tabs.some(tab => tab.id === tabId && tab.workspaceProfileId === id)) {
        window.webContents.send('desktop:git-changed', payload)
      }
    }
    for (const entry of toolWindows.list()) {
      if (entry.kind === 'git' && entry.profileId === id && !entry.window.isDestroyed()) entry.window.webContents.send('desktop:git-changed', payload)
    }
  }
  return state
}

export function canManageCloseSummary(event: IpcMainInvokeEvent, tabId: string): boolean {
  return event.sender === mainWindow?.webContents || (multipleDocuments && ownsSessionTerminal(event, tabId))
}

export function requestReopenInMain(): void {
  if (!mainWindow || mainWindow.isDestroyed() || shuttingDown()) return
  restoreMainWindow()
  mainWindow.webContents.send('desktop:reopen-session-request')
}

/** Whether this window shows the session's terminal, as the active session of its workspace. */
export function ownsActiveSession(event: IpcMainInvokeEvent, tabId: string, profileId: string): boolean {
  if (event.sender.isDestroyed() || toolWindows.forSender(event.sender)?.kind === 'git' || !ownsSessionTerminal(event, tabId)) return false
  const actor = documentActor(event.sender)
  return multipleDocuments
    ? actor?.sessionId === tabId && actor.profileId === profileId
    : activeWorkspaceRegularTabId() === tabId && desktopConfig.activeProfileId === profileId
}

export async function openWorkflowUrl(url: unknown): Promise<void> {
  if (typeof url !== 'string' || url.length === 0 || url.length > 8_192) throw new Error('Invalid URL')
  const parsed = parseSafeHttpUrl(url)
  await shell.openExternal(parsed.href)
}

function validateOptionalSessionCli(value: unknown): SessionCli | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value === 'string' && (SESSION_CLIS as readonly string[]).includes(value)) return value as SessionCli
  throw new Error('Invalid CLI selection')
}
export async function refreshQuotas(cli: unknown, distribution: unknown): Promise<CliQuotasState> {
  const target = validateOptionalSessionCli(cli)
  if (!cliQuotaService) return emptyCliQuotasState(desktopConfig.showCliUsage)
  if (distribution != null) {
    if (typeof distribution !== 'string' || !distribution || !target) throw new Error('Invalid WSL quota selection')
    await wslTelemetry.refresh(target, true, distribution)
  } else {
    await Promise.all([cliQuotaService.refresh(target, { manual: true }), target ? undefined : wslTelemetry.refresh()])
  }
  return quotaState(cliQuotaService.snapshot())
}

export function getMigrationService(): MigrationService {
  if (!migrationService) throw new Error('Migration is not ready')
  return migrationService
}
export async function migrationRequest<T>(event: IpcMainInvokeEvent, operation: (service: MigrationService) => Promise<T>): Promise<T | null> {
  const service = getMigrationService()
  try { return await operation(service) }
  catch (error) {
    if (event.sender.isDestroyed() && service.isCancellation(error)) return null
    throw error
  }
}

export function checkMigrationIdle(): void {
  if (configWritesBlocked || workspaceUpgradeSource) throw new Error(settingsWarning ?? 'Finish settings recovery before importing.')
  if (cloningWorkspace()) throw new Error('Finish or cancel the workspace clone before importing or repairing a workspace.')
  if (managedTabs.size || tabTransitionQueue.size || pendingSessionCreations) throw new Error('Close every Desktop session before importing or recovering migration data. Tray sessions also count.')
  assertSessionWorkIdle('changing workspace settings')
  if (startingWorkspaceSessions.size || pendingCatalogOpens.size || projectToolService?.hasActiveTerminals()) {
    throw new Error('Wait for session changes and close all tool terminals before importing or repairing a workspace.')
  }
  if (installInProgress || preparingUpdate || codexUpdateState.status === 'updating' || copilotMaintenance.status === 'running' || copilotResources.status === 'loading') throw new Error('Wait for updates and resource operations to finish')
}

export async function assertWslRepairIdle(id: string): Promise<void> {
  if (tabsState.tabs.some(tab => tab.workspaceProfileId === id && unsentInputs.has(tab.id))) {
    throw new Error('Recover unsent input in this workspace before repairing it.')
  }
  await projectTools().assertClosedForRepair(id)
  await gitNotesStores?.flushWorkspace(id)
  if (toolWindows.list().some(tool => tool.profileId === id && !tool.window.isDestroyed())) {
    throw new Error('Close detached tools before repairing this workspace.')
  }
}
