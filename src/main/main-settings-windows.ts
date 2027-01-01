/**
 * The application menu, recovery of the main window's page, the Settings window, the snapshots and preferences it
 * shows, and the checks that keep the Copilot CLI found and usable.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import {
  validateDisabledClis,
  validateReviewerChoices,
} from './session-cli.js'
import { GIT_BUSY_MESSAGE } from './tool-tabs.js'
import {
  type ScheduleLimits,
  scheduleLimitsError,
} from './schedule-limits.js'
import {
  type TieredReviewSettings,
  validateTierCapacity,
} from './tiered-review-settings.js'
import {
  REVIEWER_LIMIT_FIELDS,
  reviewerLimits,
  validateActiveList,
} from './reviewer-capacity.js'
import { reviewerUsage } from './main-reviewer-capacity.js'
import type { ReviewerUsage } from './reviewer-slots.js'
import { join } from 'node:path'
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  Menu,
  shell,
} from 'electron'
import { readAccessStatus } from './access-status.js'
import {
  activeWorkspaceProfile,
  type DesktopPreferences,
  isBrowserOverridesMode,
  isBrowserProfileMode,
  isCloseBehavior,
  preferenceRollback,
} from './desktop-config.js'
import type { WorkspaceDefaults } from './workspace-defaults.js'
import { workspaceRevision } from './workspace-settings-save.js'
import { redactDiagnosticText } from './desktop-diagnostics.js'
import {
  isGitFetchSeconds,
  isGitReadSeconds,
} from './checkout-timeouts.js'
import { isWorktreeTimeoutMinutes } from './worktree-timeout.js'
import { isWorktreeCleanupMode } from './session-worktree-cleanup.js'
import type { CopilotCapabilities } from './copilot-command.js'
import type { CopilotMaintenanceState } from './copilot-maintenance.js'
import {
  type CopilotAutoUpdateState,
  readCopilotAutoUpdate,
} from './copilot-auto-update.js'
import type { CopilotResourcesState } from './copilot-resources.js'
import { isLauncherShellUrl } from './renderer-trust.js'
import { clearCheckpointFolder } from './checkpoint-store.js'
import { WslCheckpointAccountUnavailable } from './wsl-checkpoints.js'
import {
  describeProcessExit,
  ReloadBudget,
} from './process-diagnostics.js'
import type { CopilotProviderConfig } from './provider-config.js'
import {
  desktopReviewerWorkspaces,
  reviewerCatalogClis,
  reviewerWorkspaceModels,
  validateDesktopReviewerModels,
  validateReviewerEntries,
  validateReviewerModelOverrides,
} from './reviewer-settings.js'
import { nativeCliUpdatesDisabledByEnvironment } from './cli-update-preferences.js'
import type { CodexUpdateState } from './codex-npm-update.js'
import { isReopenShortcut } from './desktop-config.js'
import {
  isMeetingMaxRounds,
  isMeetingRoundTimeoutMinutes,
  isMeetingSeatMinutes,
  type MeetingSeatOverride,
  meetingSeatOverride,
} from './meeting-settings.js'
import { isMinorDeferralRounds } from './review-deferral.js'
import {
  isPrReviewerTimeoutMinutes,
  isPrReviewMaxRounds,
} from './pr-review-limit.js'
import { isPrVerificationMode } from './pr-verification.js'
import { isMaxSessionTabs } from './session-tab-limit.js'
import {
  type SecureCredentialStore,
  withoutSensitiveEnvironment,
} from './secure-credentials.js'
import {
  AUTOMATION_FIELDS,
  automationSchedule,
  validAutomationValue,
} from './automation-schedule.js'
import { regularTabCount } from './session-tab-machine.js'
import type {
  CopilotResolution,
  WorkspaceProfile,
} from './types.js'
import type { DesktopUpdateState } from './update-controller.js'
import { reviewerTimeoutOverrideMs } from './main-pr-reviewers.js'
import {
  broadcastState,
  GLOBAL_TOGGLE_SHORTCUT_LABEL,
  linuxTurns,
  RELEASES_URL,
  rendererPath,
  state,
  toolWindows,
  writeAppLog,
  wslTelemetry,
} from './main.js'
import {
  automations,
  cliQuotaService,
  configWritesBlocked,
  copilotCapabilities,
  copilotMaintenance,
  copilotResources,
  credentialStore,
  desktopConfig,
  mainWindow,
  multipleDocuments,
  projectToolService,
  settingsWarning,
  tabsState,
  updateController,
} from './main-variables.js'
import { operationNotice } from './main-workflow-stores.js'
import {
  activeFocusedPeekTabId,
  changeDocumentMode,
} from './main-document-mode.js'
import {
  requestExplicitQuit,
  updateTrayVisibility,
} from './main-window-close.js'
import { unloadSessionTab } from './main-session-close-queue.js'
import { resetSessionTransfers } from './main-session-reopen.js'
import {
  scheduleAutomaticUpdateCheck,
  settingsWindow,
  showSettingsWindow,
} from './main-windows.js'
import { desktopControl } from './main-desktop-control-start.js'
import { sidebarView } from './main-ipc-workspaces.js'
import { installInProgress } from './main-ipc-settings.js'
import {
  GLOBAL_TOGGLE_SHORTCUT,
  shuttingDown,
} from './main-state.js'
import { checkpointRuntime } from './main-git-runtime.js'
import { settingsUrl } from './main-paths.js'
import {
  focusSessionWindow,
  forwardSettingsShortcut,
  forwardTabShortcut,
  requestNewSession,
  requestSessionHistory,
  requestSidebarView,
  sessionWindowId,
  syncWorkspaceState,
} from './main-session-windows.js'
import {
  codexUpdateState,
  createSessionTab,
} from './main-session-start.js'
import { inviteHostFromMenu } from './main-meeting-windows.js'
import { closeByUser } from './main-session-close.js'
import { restartFromWindow } from './main-session-restart.js'
import { requestReopenInMain } from './main-ipc-helpers.js'
import {
  activeWorkspaceRegularTabId,
  focusedDocumentReviewer,
  sessionWindows,
  updateWindowPeek,
} from './main-tool-windows.js'
import {
  applyGlobalShortcut,
  copyDiagnosticsToClipboard,
  dockSessionTab,
  launchAtLoginAvailable,
  launchAtLoginEnabled,
  menuSessionId,
  refreshMenus,
  showApplicationLog,
  showSessionLog,
  tabIsRestartable,
} from './main-window-tray.js'
import {
  copilotModelCatalogRevision,
  persistReviewerSettings,
} from './main-other-cli.js'
import {
  observe,
  selectWorkspace,
} from './main-workspaces.js'
import { cancelCloseSummaryForSender } from './main-close-summary.js'
import { revalidateFileTabs } from './main-file-tabs.js'

/**
 * Records this version in the settings, and saves a migrated file. This is bookkeeping: if the settings cannot be saved
 * now (a full disk, a file another program holds), the app still starts with the settings it read, and the next save
 * writes them. Without the catch, that failure ended the whole startup with "failed to start".
 */
export function sameSnapshotBytes(left: Buffer | null, right: Buffer | null): boolean {
  return left === null ? right === null : right !== null && left.equals(right)
}

export const COPILOT_MAINTENANCE_BLOCKS_SESSIONS = 'Copilot CLI is being installed or updated. Start the session when that has finished.'

export function resolvedCopilot(): CopilotResolution {
  const resolution = state.resolution
  if (!resolution || resolution.version === null) throw new Error('Install Copilot CLI before managing Copilot resources')
  return resolution
}

export function resourceCopilotEnvironment(): NodeJS.ProcessEnv {
  // Resource discovery and installation must not inherit provider or GitHub
  // credentials. Private authenticated installs remain available directly in
  // Copilot CLI, where the user can make that trust decision explicitly.
  return withoutSensitiveEnvironment(process.env)
}

export function installApplicationMenu(): void {
  const menuTabId = menuSessionId()
  const mac = process.platform === 'darwin'
  const settingsItem = { label: mac ? 'Settings…' : 'Desktop Settings…', accelerator: 'CmdOrCtrl+,',
    click: (_item: unknown, _window: unknown, event?: { triggeredByAccelerator?: boolean }) => {
      if (!forwardSettingsShortcut(event?.triggeredByAccelerator)) observe(showSettingsWindow(), 'Could not open Settings')
    } }
  const quitItem = { label: mac ? 'Quit Copilot CLI Desktop' : 'Quit', accelerator: 'CmdOrCtrl+Q', click: () => void requestExplicitQuit() }
  const menu = Menu.buildFromTemplate([
    // macOS puts About, Settings and Quit in the application menu, and its copy and paste keys work only through an Edit menu.
    ...(mac ? [{
      label: app.name,
      submenu: [
        { role: 'about' as const },
        { type: 'separator' as const },
        settingsItem,
        { type: 'separator' as const },
        { role: 'hide' as const },
        { role: 'hideOthers' as const },
        { role: 'unhide' as const },
        { type: 'separator' as const },
        quitItem,
      ],
    }, { role: 'editMenu' as const }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'Open Workspace…', accelerator: 'CmdOrCtrl+O', click: () => observe(selectWorkspace(), 'Could not open workspace') },
        {
          label: 'New Session Tab',
          accelerator: 'CmdOrCtrl+T',
          enabled: !installInProgress && desktopConfig.activeProfileId !== null && regularTabCount(tabsState) < desktopConfig.maxSessionTabs,
          click: (_item: unknown, _window: unknown, event?: { triggeredByAccelerator?: boolean }) => { if (!forwardTabShortcut('t', event?.triggeredByAccelerator)) requestNewSession(false) },
        },
        {
          label: 'Host a Meeting from an Outside Agent…',
          click: () => observe(inviteHostFromMenu(), 'Could not make a host invitation'),
        },
        {
          label: 'Close Session Tab',
          accelerator: 'CmdOrCtrl+W',
          enabled: menuTabId !== null,
          click: (_item: unknown, _window: unknown, event?: { triggeredByAccelerator?: boolean }) => {
            if (forwardTabShortcut('w', event?.triggeredByAccelerator)) return
            const focused = BrowserWindow.getFocusedWindow()
            const poppedOut = focused ? sessionWindowId(focused.webContents) : undefined
            if (poppedOut) {
              const peek = focusedDocumentReviewer(poppedOut)
              if (peek) updateWindowPeek(poppedOut, peek, 'hide')
              else dockSessionTab(poppedOut)
              return
            }
            if (activeFocusedPeekTabId()) {
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('desktop:hide-peek-request')
              }
              return
            }
            const closeTarget = activeWorkspaceRegularTabId()
            if (closeTarget) observe(closeByUser(closeTarget), 'Could not close session tab')
          },
        },
        {
          label: 'Resume Session…',
          enabled: !desktopConfig.disabledClis.includes('copilot') && !activeWorkspaceProfile(desktopConfig)?.wsl && !installInProgress && desktopConfig.activeProfileId !== null && regularTabCount(tabsState) < desktopConfig.maxSessionTabs,
          click: () => observe(createSessionTab(undefined, 'picker'), 'Could not open session picker'),
        },
        {
          label: 'New Session with Attachments…',
          enabled: !installInProgress && desktopConfig.activeProfileId !== null && regularTabCount(tabsState) < desktopConfig.maxSessionTabs,
          click: () => requestNewSession(true),
        },
        {
          label: 'Restart Active Session',
          accelerator: 'CmdOrCtrl+Shift+R',
          enabled: !shuttingDown() && tabIsRestartable(menuTabId),
          click: () => menuTabId && observe(restartFromWindow(menuTabId), 'Could not restart session tab'),
        },
        {
          label: 'Reopen Last Closed Session',
          // A native accelerator would also fire inside a browser or a tool terminal.
          enabled: !shuttingDown(),
          click: () => requestReopenInMain(),
        },
        {
          label: 'Session History…',
          accelerator: 'CmdOrCtrl+Shift+H',
          enabled: !installInProgress,
          click: () => requestSessionHistory(),
        },
        {
          label: 'Unload Active Session',
          enabled: !shuttingDown() && tabsState.tabs.some(tab => tab.id === menuTabId && !tab.remote && !tab.tempReviewer && !tab.reviewer && tab.status !== 'dormant'),
          // A refusal the person can act on (a Git write in the session's Git window) is shown, not only logged.
          click: () => menuTabId && observe(unloadSessionTab(menuTabId).catch((error: unknown) => {
            if (error instanceof Error && error.message === GIT_BUSY_MESSAGE) operationNotice(GIT_BUSY_MESSAGE)
            throw error
          }), 'Could not unload session tab'),
        },
        ...(mac ? [] : [settingsItem, { type: 'separator' as const }, quitItem]),
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Group Sessions',
          submenu: [
            { label: 'By Workspace', type: 'radio', checked: sidebarView.group === 'workspace', click: () => requestSidebarView({ group: 'workspace' }) },
            { label: 'In One List', type: 'radio', checked: sidebarView.group === 'list', click: () => requestSidebarView({ group: 'list' }) },
          ],
        },
        {
          label: 'Order Sessions',
          submenu: [
            { label: 'Manually', type: 'radio', checked: sidebarView.order === 'manual', click: () => requestSidebarView({ order: 'manual' }) },
            { label: 'By Last Updated', type: 'radio', checked: sidebarView.order === 'last-updated', click: () => requestSidebarView({ order: 'last-updated' }) },
          ],
        },
        { type: 'separator' },
        ...(!app.isPackaged ? [
          { role: 'reload' as const },
          { role: 'toggleDevTools' as const },
          { type: 'separator' as const },
        ] : []),
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Show Active Session Log',
          enabled: menuTabId !== null,
          click: () => menuTabId && observe(showSessionLog(menuTabId), 'Could not show session log'),
        },
        { label: 'Show Application Log', click: () => observe(showApplicationLog(), 'Could not show application log') },
        { label: 'Copy Diagnostics', click: copyDiagnosticsToClipboard },
        { type: 'separator' },
        { label: 'Open Releases', click: () => observe(shell.openExternal(RELEASES_URL), 'Could not open releases') },
        ...(mac ? [] : [{ role: 'about' as const }]),
      ],
    },
    ...(mac ? [{ role: 'windowMenu' as const }] : []),
  ])
  Menu.setApplicationMenu(menu)
  // On Windows/Linux this setter installs the menu on every existing window.
  // Remove it again from pop-outs, including its main-window accelerators.
  for (const window of sessionWindows.values()) if (!window.isDestroyed()) window.setMenu(null)
  for (const { window } of toolWindows.list()) window.setMenu(null)
}

export function revealOnStartup(window: BrowserWindow, platform = process.platform, show?: () => void): void {
  // A hidden Linux window can finish loading without painting its first frame.
  // An explicit show (e.g. from the tray) also satisfies the startup request.
  const contents = window.webContents
  function cancel() {
    window.off('ready-to-show', reveal)
    contents.off('did-finish-load', reveal)
    window.off('show', cancel)
    window.off('closed', cancel)
  }
  function reveal() {
    cancel()
    if (window.isDestroyed() || contents.isDestroyed()) return
    if (show) show()
    else if (platform === 'linux') focusSessionWindow(window)
    else window.show()
  }
  window.once('ready-to-show', reveal)
  if (platform === 'linux') contents.once('did-finish-load', reveal)
  window.once('show', cancel)
  window.once('closed', cancel)
}

/**
 * The sessions live in this process, so when the main window's page process dies they are still running behind a dead
 * window. Load the page again, which reads everything back, but only a few times: a page that dies on every load asks
 * first. A window that only stopped responding is left alone, since it usually recovers and a reload would lose typing.
 */
export function recoverMainWindowPage(window: BrowserWindow): void {
  let reloads = new ReloadBudget()
  const sender = window.webContents
  const reload = (): void => observe(window.loadFile(rendererPath('index.html')), 'Could not reload application window')
  sender.on('render-process-gone', (_event, details) => {
    resetSessionTransfers()
    cancelCloseSummaryForSender(sender)
    const exit = describeProcessExit(details)
    if (window.isDestroyed() || shuttingDown() || details?.reason === 'clean-exit') {
      void writeAppLog(`Main window page process ended: ${exit}`)
      return
    }
    if (reloads.take()) {
      void writeAppLog(`Main window page process ended (${exit}); loading the page again`)
      reload()
      return
    }
    void writeAppLog(`Main window page process ended (${exit}); it keeps ending, so asking before another reload`)
    observe(dialog.showMessageBox(window, {
      type: 'error',
      buttons: ['Reload', 'Not Now'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
      message: 'This window keeps stopping',
      detail: 'Your sessions are still running. Reload to show them again. Help > Show Application Log has the details.',
    }).then(({ response }) => {
      if (response !== 0 || window.isDestroyed() || shuttingDown()) return
      reloads = new ReloadBudget()
      reloads.take()
      reload()
    }), 'Could not ask about reloading the window')
  })
  window.on('unresponsive', () => { void writeAppLog('Main window stopped responding') })
  window.on('responsive', () => { void writeAppLog('Main window is responding again') })
}

export interface DesktopSettingsSnapshot extends DesktopPreferences, ReviewerUsage {
  workspaceDefaults: WorkspaceDefaults
  workspaceRevision: string
  settingsWarning?: string
  settingsReadOnly: boolean
  tieredReview: TieredReviewSettings
  launchAtLogin: boolean
  launchAtLoginAvailable: boolean
  globalShortcutRegistered: boolean
  globalShortcutAccelerator: string
  credentials: Awaited<ReturnType<SecureCredentialStore['status']>> | null
  update: DesktopUpdateState
  profiles: WorkspaceProfile[]
  activeProfileId: string | null
  rollbackVersion: string | null
  access: Awaited<ReturnType<typeof readAccessStatus>>
  provider: CopilotProviderConfig
  copilotModelCatalogRevision: number
  cliVersion: string | null
  cliCapabilities: CopilotCapabilities
  cliMaintenance: CopilotMaintenanceState
  cliAutoUpdate: CopilotAutoUpdateState
  codexUpdate: CodexUpdateState
  prReviewerTimeoutOverrideMs: number | null
  meetingSeatJoinOverrideMs: MeetingSeatOverride
  meetingSeatDeliveryOverrideMs: MeetingSeatOverride
  nativeCliUpdatesBlocked: ReturnType<typeof nativeCliUpdatesDisabledByEnvironment>
  resources: CopilotResourcesState
}

export function copilotUserSettingsPath(): string {
  const configDirectory = process.env.COPILOT_HOME || join(app.getPath('home'), '.copilot')
  return join(configDirectory, 'settings.json')
}

// The write queue stages preferences in memory before writing desktop.json. A prompt created
// during that write must never capture a grace period that fails to reach disk.
let previousScheduleLimits: ScheduleLimits | undefined
export function currentScheduleLimits(): ScheduleLimits {
  return previousScheduleLimits ?? desktopConfig.scheduleLimits
}

function settingsPreferences(scheduleLimits = currentScheduleLimits()): DesktopPreferences {
  return {
    closeBehavior: desktopConfig.closeBehavior,
    trayEnabled: desktopConfig.trayEnabled,
    notifications: desktopConfig.notifications,
    automaticUpdateChecks: desktopConfig.automaticUpdateChecks,
    allowClaudeAutoUpdate: desktopConfig.allowClaudeAutoUpdate,
    allowAntigravityAutoUpdate: desktopConfig.allowAntigravityAutoUpdate,
    autoUpdateCodex: desktopConfig.autoUpdateCodex,
    globalShortcutEnabled: desktopConfig.globalShortcutEnabled,
    reopenShortcut: desktopConfig.reopenShortcut,
    browserProfile: desktopConfig.browserProfile,
    browserOverrides: desktopConfig.browserOverrides,
    scheduleLimits: { ...scheduleLimits },
    gitReadTimeoutSeconds: desktopConfig.gitReadTimeoutSeconds,
    gitFetchTimeoutSeconds: desktopConfig.gitFetchTimeoutSeconds,
    ...automationSchedule(desktopConfig),
    worktreeTimeoutMinutes: desktopConfig.worktreeTimeoutMinutes,
    worktreeCleanup: desktopConfig.worktreeCleanup,
    meetingMaxRounds: desktopConfig.meetingMaxRounds,
    meetingRoundTimeoutMinutes: desktopConfig.meetingRoundTimeoutMinutes,
    meetingSeatJoinMinutes: desktopConfig.meetingSeatJoinMinutes,
    meetingSeatDeliveryMinutes: desktopConfig.meetingSeatDeliveryMinutes,
    meetingDiscussion: desktopConfig.meetingDiscussion,
    multipleDocuments: desktopConfig.multipleDocuments,
    maxSessionTabs: desktopConfig.maxSessionTabs,
    conversationOnly: desktopConfig.conversationOnly,
    hiddenReviewerSlots: desktopConfig.hiddenReviewerSlots,
    reviewerListLimit: desktopConfig.reviewerListLimit,
    meetingParticipantLimit: desktopConfig.meetingParticipantLimit,
    desktopControl: desktopConfig.desktopControl,
    openFilesOutsideWorkspace: desktopConfig.openFilesOutsideWorkspace,
    turnCheckpoints: desktopConfig.turnCheckpoints,
    reviewerEntries: desktopConfig.reviewerEntries.map((entry) => ({ ...entry })),
    reviewerAllowAll: desktopConfig.reviewerAllowAll,
    prReviewRoundLimit: desktopConfig.prReviewRoundLimit,
    prVerificationMode: desktopConfig.prVerificationMode,
    prReviewMaxRounds: desktopConfig.prReviewMaxRounds,
    prReviewerTimeoutMinutes: desktopConfig.prReviewerTimeoutMinutes,
    rereviewOnTargetAdvance: desktopConfig.rereviewOnTargetAdvance,
    minorFindingDeferral: desktopConfig.minorFindingDeferral,
    minorFindingDeferralRounds: desktopConfig.minorFindingDeferralRounds,
    disabledClis: [...desktopConfig.disabledClis],
    showCliUsage: desktopConfig.showCliUsage,
  }
}

export function broadcastSettingsPreferences(): void {
  const window = settingsWindow
  if (!window || window.isDestroyed() || window.webContents.getURL() !== settingsUrl()) return
  window.webContents.send('desktop-settings:preferences-changed', settingsPreferences())
}

export async function settingsSnapshot(): Promise<DesktopSettingsSnapshot> {
  const activeProfile = activeWorkspaceProfile(desktopConfig)
  const [credentials, access, cliAutoUpdate] = await Promise.all([
    credentialStore ? credentialStore.status() : Promise.resolve(null),
    readAccessStatus(activeProfile?.permissionPreset ?? desktopConfig.workspaceDefaults.permissionPreset, copilotCapabilities),
    readCopilotAutoUpdate(copilotUserSettingsPath()),
  ])
  return {
    ...settingsPreferences(),
    ...reviewerUsage(),
    workspaceDefaults: structuredClone(desktopConfig.workspaceDefaults),
    workspaceRevision: workspaceRevision(desktopConfig),
    settingsReadOnly: configWritesBlocked,
    ...(settingsWarning ? { settingsWarning } : {}),
    tieredReview: desktopConfig.tieredReview,
    launchAtLogin: launchAtLoginEnabled(),
    launchAtLoginAvailable: launchAtLoginAvailable(),
    globalShortcutRegistered: globalShortcut.isRegistered(GLOBAL_TOGGLE_SHORTCUT),
    globalShortcutAccelerator: GLOBAL_TOGGLE_SHORTCUT_LABEL,
    credentials,
    profiles: desktopConfig.profiles.map((profile) => ({ ...profile })),
    activeProfileId: desktopConfig.activeProfileId,
    rollbackVersion: desktopConfig.rollbackVersion,
    access,
    provider: { ...desktopConfig.provider },
    copilotModelCatalogRevision,
    cliVersion: state.resolution?.version ?? null,
    cliCapabilities: { ...copilotCapabilities },
    cliMaintenance: { ...copilotMaintenance },
    cliAutoUpdate,
    codexUpdate: codexUpdateState,
    prReviewerTimeoutOverrideMs: reviewerTimeoutOverrideMs(),
    meetingSeatJoinOverrideMs: meetingSeatOverride(process.env.COPILOT_DESKTOP_MEETING_SEAT_JOIN_MS),
    meetingSeatDeliveryOverrideMs: meetingSeatOverride(process.env.COPILOT_DESKTOP_MEETING_SEAT_DELIVERY_MS),
    nativeCliUpdatesBlocked: nativeCliUpdatesDisabledByEnvironment(process.env),
    resources: { ...copilotResources },
    update: updateController?.snapshot ?? {
      status: 'unavailable',
      currentVersion: app.getVersion(),
      availableVersion: null,
      downloadPercent: null,
      message: 'Update service is not initialized.',
      deb: false,
      canCheck: false,
      canDownload: false,
      canInstall: false,
    },
  }
}

export function broadcastUpdateState(update: DesktopUpdateState): void {
  const window = settingsWindow
  if (window && !window.isDestroyed() && isLauncherShellUrl(window.webContents.getURL(), settingsUrl())) {
    window.webContents.send('desktop-settings:update-state-changed', update)
  }
}

export function broadcastCopilotSettingsState(): void {
  const window = settingsWindow
  if (window && !window.isDestroyed() && isLauncherShellUrl(window.webContents.getURL(), settingsUrl())) {
    window.webContents.send('desktop-settings:copilot-state-changed', {
      cliVersion: state.resolution?.version ?? null,
      cliCapabilities: { ...copilotCapabilities },
      cliMaintenance: { ...copilotMaintenance },
      copilotModelCatalogRevision,
    })
  }
}

export async function updateDesktopPreferences(values: Record<string, unknown>): Promise<DesktopSettingsSnapshot> {
  const allowedKeys = new Set<keyof DesktopPreferences>([
    'closeBehavior',
    'trayEnabled',
    'notifications',
    'automaticUpdateChecks',
    'allowClaudeAutoUpdate',
    'allowAntigravityAutoUpdate',
    'autoUpdateCodex',
    'globalShortcutEnabled',
    'reopenShortcut',
    'browserProfile',
    'browserOverrides',
    'scheduleLimits',
    'gitReadTimeoutSeconds',
    'gitFetchTimeoutSeconds',
    ...AUTOMATION_FIELDS.map(field => field.key),
    'worktreeTimeoutMinutes',
    'worktreeCleanup',
    'meetingMaxRounds',
    'meetingRoundTimeoutMinutes',
    'meetingSeatJoinMinutes',
    'meetingSeatDeliveryMinutes',
    'meetingDiscussion',
    'multipleDocuments',
    'maxSessionTabs',
    'conversationOnly',
    ...REVIEWER_LIMIT_FIELDS.map(field => field.key),
    'desktopControl',
    'openFilesOutsideWorkspace',
    'turnCheckpoints',
    'reviewerEntries',
    'reviewerAllowAll',
    'prReviewRoundLimit',
    'prVerificationMode',
    'prReviewMaxRounds',
    'prReviewerTimeoutMinutes',
    'rereviewOnTargetAdvance',
    'minorFindingDeferral',
    'minorFindingDeferralRounds',
    'disabledClis',
    'showCliUsage',
  ])
  const keys = Object.keys(values)
  if (keys.length === 0 || keys.some((key) => !allowedKeys.has(key as keyof DesktopPreferences))) {
    throw new Error('Invalid desktop preferences')
  }
  const disabledClis = 'disabledClis' in values ? validateDisabledClis(values.disabledClis) : undefined
  const validatedReviewerEntries = 'reviewerEntries' in values ? validateReviewerEntries(values.reviewerEntries) : null
  if (
    ('closeBehavior' in values && !isCloseBehavior(values.closeBehavior))
    || ('trayEnabled' in values && typeof values.trayEnabled !== 'boolean')
    || ('notifications' in values && typeof values.notifications !== 'boolean')
    || ('automaticUpdateChecks' in values && typeof values.automaticUpdateChecks !== 'boolean')
    || ('allowClaudeAutoUpdate' in values && typeof values.allowClaudeAutoUpdate !== 'boolean')
    || ('allowAntigravityAutoUpdate' in values && typeof values.allowAntigravityAutoUpdate !== 'boolean')
    || ('autoUpdateCodex' in values && typeof values.autoUpdateCodex !== 'boolean')
    || ('reopenShortcut' in values && !isReopenShortcut(values.reopenShortcut))
    || ('globalShortcutEnabled' in values && typeof values.globalShortcutEnabled !== 'boolean')
    || ('browserProfile' in values && !isBrowserProfileMode(values.browserProfile))
    || ('browserOverrides' in values && !isBrowserOverridesMode(values.browserOverrides))
    || AUTOMATION_FIELDS.some(field => field.key in values && !validAutomationValue(field, values[field.key]))
    || ('gitReadTimeoutSeconds' in values && !isGitReadSeconds(values.gitReadTimeoutSeconds))
    || ('gitFetchTimeoutSeconds' in values && !isGitFetchSeconds(values.gitFetchTimeoutSeconds))
    || ('worktreeTimeoutMinutes' in values && !isWorktreeTimeoutMinutes(values.worktreeTimeoutMinutes))
    || ('worktreeCleanup' in values && !isWorktreeCleanupMode(values.worktreeCleanup))
    || ('meetingMaxRounds' in values && !isMeetingMaxRounds(values.meetingMaxRounds))
    || ('meetingRoundTimeoutMinutes' in values && !isMeetingRoundTimeoutMinutes(values.meetingRoundTimeoutMinutes))
    || ('meetingSeatJoinMinutes' in values && !isMeetingSeatMinutes(values.meetingSeatJoinMinutes))
    || ('meetingSeatDeliveryMinutes' in values && !isMeetingSeatMinutes(values.meetingSeatDeliveryMinutes))
    || ('meetingDiscussion' in values && typeof values.meetingDiscussion !== 'boolean')
    || ('multipleDocuments' in values && typeof values.multipleDocuments !== 'boolean')
    || ('maxSessionTabs' in values && !isMaxSessionTabs(values.maxSessionTabs))
    || ('conversationOnly' in values && typeof values.conversationOnly !== 'boolean')
    || ('desktopControl' in values && typeof values.desktopControl !== 'boolean')
    || ('openFilesOutsideWorkspace' in values && typeof values.openFilesOutsideWorkspace !== 'boolean')
    || ('turnCheckpoints' in values && typeof values.turnCheckpoints !== 'boolean')
    || ('reviewerAllowAll' in values && typeof values.reviewerAllowAll !== 'boolean')
    || ('prReviewRoundLimit' in values && typeof values.prReviewRoundLimit !== 'boolean')
    || ('prVerificationMode' in values && !isPrVerificationMode(values.prVerificationMode))
    || ('prReviewerTimeoutMinutes' in values && !isPrReviewerTimeoutMinutes(values.prReviewerTimeoutMinutes))
    || ('rereviewOnTargetAdvance' in values && typeof values.rereviewOnTargetAdvance !== 'boolean')
    || ('prReviewMaxRounds' in values && !isPrReviewMaxRounds(values.prReviewMaxRounds))
    || ('minorFindingDeferral' in values && typeof values.minorFindingDeferral !== 'boolean')
    || ('minorFindingDeferralRounds' in values && !isMinorDeferralRounds(values.minorFindingDeferralRounds))
    || ('showCliUsage' in values && typeof values.showCliUsage !== 'boolean')
  ) {
    throw new Error('Invalid desktop preferences')
  }

  let before: DesktopPreferences | null = null
  let applied: DesktopPreferences | null = null
  let stagedScheduleLimits: ScheduleLimits | undefined
  let updateChecksChanged = false
  let shortcutChanged = false
  let overridesChanged = false
  let desktopControlChanged = false
  let outsideFilesChanged = false
  let maxTabsChanged = false
  let checkpointsTurnedOn = false
  let checkpointsTurnedOff = false
  let showCliUsageChanged = false
  // The change is made when this save's turn in the write queue comes, not now, so no
  // other write can carry it to disk unless this save's own write succeeds.
  const requiredClis = validatedReviewerEntries
    ? () => reviewerCatalogClis(
        validatedReviewerEntries,
        [reviewerWorkspaceModels(desktopConfig.workspaceDefaults.launch, desktopConfig.workspaceDefaults.otherCli),
          ...desktopReviewerWorkspaces(desktopConfig.profiles).map(({ models }) => models)],
      )
    : null
  await persistReviewerSettings(requiredClis, (catalogs) => {
    if ('scheduleLimits' in values) {
      const error = scheduleLimitsError(values.scheduleLimits)
      if (error) throw new Error(error)
    }
    // A catalog probe or another queued write can change the lists and limits together.
    const limits = reviewerLimits(values, desktopConfig)
    const decreased = limits.reviewerListLimit < desktopConfig.reviewerListLimit
      || limits.hiddenReviewerSlots < desktopConfig.hiddenReviewerSlots
    if (validatedReviewerEntries || decreased) {
      validateActiveList((validatedReviewerEntries ?? desktopConfig.reviewerEntries).length, limits, 'The Desktop list')
    }
    if (decreased) {
      validateTierCapacity(desktopConfig.tieredReview, limits, 'Desktop tiered review')
      for (const profile of desktopConfig.profiles) {
        if (profile.general) continue
        if (profile.reviewerOverride) validateActiveList(profile.reviewerEntries?.length ?? 0, limits, `Workspace "${profile.name}"`)
        if (profile.tieredReview) validateTierCapacity(profile.tieredReview, limits, `Tiered review for "${profile.name}"`)
      }
    }
    if (validatedReviewerEntries) {
      validateReviewerChoices(disabledClis ?? desktopConfig.disabledClis, validatedReviewerEntries, desktopConfig.reviewerEntries)
      validateDesktopReviewerModels(validatedReviewerEntries, desktopConfig.profiles, catalogs)
      validateReviewerModelOverrides(validatedReviewerEntries, catalogs,
        reviewerWorkspaceModels(desktopConfig.workspaceDefaults.launch, desktopConfig.workspaceDefaults.otherCli), 'Desktop defaults')
    }
    if (typeof values.multipleDocuments === 'boolean' && values.multipleDocuments !== multipleDocuments
      && projectToolService?.documentGitBusy()) throw new Error(GIT_BUSY_MESSAGE)
    // The previous queued write is already durable here, even if its caller is still
    // returning from a reviewer-catalog save. Roll back to that committed group.
    before = settingsPreferences(desktopConfig.scheduleLimits)
    if ('scheduleLimits' in values) {
      previousScheduleLimits = desktopConfig.scheduleLimits
      stagedScheduleLimits = { ...values.scheduleLimits as ScheduleLimits }
      desktopConfig.scheduleLimits = stagedScheduleLimits
    }
    updateChecksChanged = typeof values.automaticUpdateChecks === 'boolean'
      && desktopConfig.automaticUpdateChecks !== values.automaticUpdateChecks
    shortcutChanged = typeof values.globalShortcutEnabled === 'boolean'
      && desktopConfig.globalShortcutEnabled !== values.globalShortcutEnabled
    if (isCloseBehavior(values.closeBehavior)) desktopConfig.closeBehavior = values.closeBehavior
    if (typeof values.trayEnabled === 'boolean') desktopConfig.trayEnabled = values.trayEnabled
    if (typeof values.notifications === 'boolean') desktopConfig.notifications = values.notifications
    if (typeof values.automaticUpdateChecks === 'boolean') {
      desktopConfig.automaticUpdateChecks = values.automaticUpdateChecks
    }
    if (typeof values.allowClaudeAutoUpdate === 'boolean') desktopConfig.allowClaudeAutoUpdate = values.allowClaudeAutoUpdate
    if (typeof values.allowAntigravityAutoUpdate === 'boolean') desktopConfig.allowAntigravityAutoUpdate = values.allowAntigravityAutoUpdate
    if (typeof values.autoUpdateCodex === 'boolean') desktopConfig.autoUpdateCodex = values.autoUpdateCodex
    if (isReopenShortcut(values.reopenShortcut)) desktopConfig.reopenShortcut = values.reopenShortcut
    if (typeof values.globalShortcutEnabled === 'boolean') {
      desktopConfig.globalShortcutEnabled = values.globalShortcutEnabled
    }
    // Browsers already open keep their profile until their session closes or the app restarts.
    if (isBrowserProfileMode(values.browserProfile)) desktopConfig.browserProfile = values.browserProfile
    // Only new sessions follow it; the new-session dialog shows it as its default.
    overridesChanged = isBrowserOverridesMode(values.browserOverrides) && desktopConfig.browserOverrides !== values.browserOverrides
    if (isBrowserOverridesMode(values.browserOverrides)) desktopConfig.browserOverrides = values.browserOverrides
    if (isGitReadSeconds(values.gitReadTimeoutSeconds)) desktopConfig.gitReadTimeoutSeconds = values.gitReadTimeoutSeconds
    if (isGitFetchSeconds(values.gitFetchTimeoutSeconds)) desktopConfig.gitFetchTimeoutSeconds = values.gitFetchTimeoutSeconds
    if (isWorktreeTimeoutMinutes(values.worktreeTimeoutMinutes)) desktopConfig.worktreeTimeoutMinutes = values.worktreeTimeoutMinutes
    if (isWorktreeCleanupMode(values.worktreeCleanup)) desktopConfig.worktreeCleanup = values.worktreeCleanup
    // Open meetings keep their round limit; the round timeout applies from the next round.
    if (isMeetingMaxRounds(values.meetingMaxRounds)) desktopConfig.meetingMaxRounds = values.meetingMaxRounds
    if (isMeetingRoundTimeoutMinutes(values.meetingRoundTimeoutMinutes)) desktopConfig.meetingRoundTimeoutMinutes = values.meetingRoundTimeoutMinutes
    if (isMeetingSeatMinutes(values.meetingSeatJoinMinutes)) desktopConfig.meetingSeatJoinMinutes = values.meetingSeatJoinMinutes
    if (isMeetingSeatMinutes(values.meetingSeatDeliveryMinutes)) desktopConfig.meetingSeatDeliveryMinutes = values.meetingSeatDeliveryMinutes
    // Read when a round's reviews are all in, so it applies to open meetings from their next round.
    if (typeof values.meetingDiscussion === 'boolean') desktopConfig.meetingDiscussion = values.meetingDiscussion
    if (typeof values.multipleDocuments === 'boolean') desktopConfig.multipleDocuments = values.multipleDocuments
    // Tabs already open stay open when the limit is lowered; only opening more is refused.
    maxTabsChanged = isMaxSessionTabs(values.maxSessionTabs) && values.maxSessionTabs !== desktopConfig.maxSessionTabs
    if (isMaxSessionTabs(values.maxSessionTabs)) desktopConfig.maxSessionTabs = values.maxSessionTabs
    if (typeof values.conversationOnly === 'boolean') desktopConfig.conversationOnly = values.conversationOnly
    // Sessions started from now on get the helper; turning it off also turns control off everywhere at once.
    desktopControlChanged = typeof values.desktopControl === 'boolean' && desktopConfig.desktopControl !== values.desktopControl
    if (typeof values.desktopControl === 'boolean') desktopConfig.desktopControl = values.desktopControl
    outsideFilesChanged = typeof values.openFilesOutsideWorkspace === 'boolean' && values.openFilesOutsideWorkspace !== desktopConfig.openFilesOutsideWorkspace
    if (typeof values.openFilesOutsideWorkspace === 'boolean') desktopConfig.openFilesOutsideWorkspace = values.openFilesOutsideWorkspace
    // New turns follow it at once. Turning it off also deletes every snapshot taken so far.
    checkpointsTurnedOn = values.turnCheckpoints === true && !desktopConfig.turnCheckpoints
    checkpointsTurnedOff = values.turnCheckpoints === false && desktopConfig.turnCheckpoints
    if (typeof values.turnCheckpoints === 'boolean') desktopConfig.turnCheckpoints = values.turnCheckpoints
    for (const field of AUTOMATION_FIELDS) {
      const value = values[field.key]
      if (validAutomationValue(field, value)) desktopConfig[field.key] = value
    }
    Object.assign(desktopConfig, limits)
    if (validatedReviewerEntries) desktopConfig.reviewerEntries = validatedReviewerEntries
    if (typeof values.reviewerAllowAll === 'boolean') desktopConfig.reviewerAllowAll = values.reviewerAllowAll
    // Read when reviewers are about to start, so a start already waiting on its question still asks.
    if (typeof values.prReviewRoundLimit === 'boolean') desktopConfig.prReviewRoundLimit = values.prReviewRoundLimit
    if (isPrVerificationMode(values.prVerificationMode)) desktopConfig.prVerificationMode = values.prVerificationMode
    if (isPrReviewerTimeoutMinutes(values.prReviewerTimeoutMinutes)) desktopConfig.prReviewerTimeoutMinutes = values.prReviewerTimeoutMinutes
    // Read at each finish and pre-merge check, so it applies to reviews already running.
    if (typeof values.rereviewOnTargetAdvance === 'boolean') desktopConfig.rereviewOnTargetAdvance = values.rereviewOnTargetAdvance
    if (isPrReviewMaxRounds(values.prReviewMaxRounds)) desktopConfig.prReviewMaxRounds = values.prReviewMaxRounds
    // Read as each new review round is sent, so it applies to running reviews and meetings from their next round.
    if (typeof values.minorFindingDeferral === 'boolean') desktopConfig.minorFindingDeferral = values.minorFindingDeferral
    if (isMinorDeferralRounds(values.minorFindingDeferralRounds)) desktopConfig.minorFindingDeferralRounds = values.minorFindingDeferralRounds
    if (disabledClis) desktopConfig.disabledClis = disabledClis
    showCliUsageChanged = typeof values.showCliUsage === 'boolean' && desktopConfig.showCliUsage !== values.showCliUsage
    if (typeof values.showCliUsage === 'boolean') desktopConfig.showCliUsage = values.showCliUsage
    // A remembered tray action is unusable without a tray icon. Move back to
    // the explicit prompt and restore a hidden window before persisting.
    if (!desktopConfig.trayEnabled && desktopConfig.closeBehavior === 'tray') {
      desktopConfig.closeBehavior = 'ask'
    }
    if (shortcutChanged) applyGlobalShortcut(desktopConfig.globalShortcutEnabled)
    updateTrayVisibility()
    applied = settingsPreferences(desktopConfig.scheduleLimits)
  }, () => {
    // Settings reads this in-memory config, so an unsaved change would otherwise
    // keep showing, keep taking effect, and be written by the next save.
    // When applying the change threw partway, undo whatever it had set.
    if (!before) return
    const current = settingsPreferences(desktopConfig.scheduleLimits)
    Object.assign(desktopConfig, preferenceRollback(before, applied ?? current, current))
    if ('scheduleLimits' in values) previousScheduleLimits = undefined
    if (shortcutChanged) applyGlobalShortcut(desktopConfig.globalShortcutEnabled)
    updateTrayVisibility()
    broadcastSettingsPreferences()
    // A session window may have seen the staged list in an unrelated state update.
    if (validatedReviewerEntries) broadcastState()
  })
  // A later queued save may already be staging its own group. Only publish ours.
  if (desktopConfig.scheduleLimits === stagedScheduleLimits) previousScheduleLimits = undefined
  broadcastSettingsPreferences()
  // Only a committed preference change may wake automatic work.
  const scheduleChanged = AUTOMATION_FIELDS.some(({ key }) => key in values)
  if (scheduleChanged) automations?.setSchedule(automationSchedule(desktopConfig))
  if (scheduleChanged || 'scheduleLimits' in values || overridesChanged || isReopenShortcut(values.reopenShortcut)
    || validatedReviewerEntries || 'conversationOnly' in values || REVIEWER_LIMIT_FIELDS.some(({ key }) => key in values)) broadcastState()
  if (typeof values.multipleDocuments === 'boolean') await changeDocumentMode(values.multipleDocuments)
  if (disabledClis) { broadcastState(); refreshMenus() }
  if (maxTabsChanged) { syncWorkspaceState(); broadcastState(); refreshMenus() }
  if (desktopControlChanged) {
    if (!desktopConfig.desktopControl) await desktopControl?.disableAll('Turned off: desktop control was turned off in Settings.')
    broadcastState()
  }
  if (showCliUsageChanged) {
    wslTelemetry.setEnabled(desktopConfig.showCliUsage)
    await cliQuotaService?.setEnabled(desktopConfig.showCliUsage)
  }
  // Only once the change is saved: a save that failed was rolled back, and the tabs keep what they show.
  if (outsideFilesChanged) await revalidateFileTabs()
  if (checkpointsTurnedOn) linuxTurns.enable()
  if (checkpointsTurnedOff) {
    // Deleting needs only the app's own folder, so it works when Git is gone. The store's queue is used when there is one.
    const runtime = checkpointRuntime ? await checkpointRuntime : null
    // First, so no turn that is open adds a snapshot after the delete.
    runtime?.turns.turnedOff()
    try {
      const results = await Promise.allSettled([
        linuxTurns.clear(),
        runtime ? runtime.store.clear() : clearCheckpointFolder(join(app.getPath('userData'), 'checkpoints')),
      ])
      for (const result of results) if (result.status === 'rejected') throw result.reason
    } catch (error) {
      void writeAppLog(`Could not delete turn checkpoints: ${redactDiagnosticText(String(error)).slice(0, 300)}`).catch(() => {})
      if (error instanceof AggregateError && error.errors.some(e => e instanceof WslCheckpointAccountUnavailable)) {
        throw new Error('Turn checkpoints are now off, but some snapshots remain. For each affected WSL distribution, restore the original default Linux user and home folder, then turn the setting on and off again to retry.')
      }
      throw new Error('Turn checkpoints are now off, but the saved snapshots could not all be deleted. Turn the setting on and off again to retry.')
    }
  }
  if (updateChecksChanged) scheduleAutomaticUpdateCheck(1_000)
  return settingsSnapshot()
}
