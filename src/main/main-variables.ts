/**
 * The variables of the main process that are assigned again while the app runs: the settings and tabs in use, the
 * windows and services that are created at startup, and the flags and queues several areas share. Each has a setter,
 * because only the module that declares a variable can assign it.
 *
 * Split out of main.ts. Three rules keep it working:
 * - Import nothing here from main.ts or from another main-*.ts file, except types: this file must be able to load
 *   before any of them, so that code reading these variables never finds one that is not set up yet.
 * - Read these variables inside functions only. At the top level of a module a read does not fail: it gets the
 *   starting value below, for good and without an error, because the app has not set the variable yet.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import type {
  ProjectToolService,
} from './project-tools.js'
import type {
  WorkflowSchedules,
} from './workflow-schedules.js'
import type {
  WorkflowFollowups,
} from './workflow-followups.js'
import type {
  PrLoopPosts,
} from './pr-loop-posts.js'
import type {
  PrReviewQueue,
} from './pr-review-queue.js'
import type {
  LinuxReviewJobs,
} from './wsl-workflow-reviews.js'
import type {
  ReviewReservations,
} from './pr-review-reservations.js'
import type {
  ProjectSchedules,
} from './project-schedules.js'
import type {
  WorkflowAutomations,
} from './workflow-automations.js'
import type {
  WorkflowStore,
} from './workflow-store.js'
import type {
  WorkflowDeliveries,
} from './workflow-deliveries.js'
import type {
  BrowserWindow,
} from 'electron'
import type {
  DesktopConfig,
} from './desktop-config.js'
import {
  DEFAULT_DESKTOP_CONFIG,
} from './desktop-config.js'
import type {
  CopilotCapabilities,
} from './copilot-command.js'
import {
  EMPTY_COPILOT_CAPABILITIES,
} from './copilot-command.js'
import type {
  CopilotMaintenanceState,
} from './copilot-maintenance.js'
import {
  DEFAULT_COPILOT_MAINTENANCE_STATE,
} from './copilot-maintenance.js'
import type {
  CopilotResourcesState,
} from './copilot-resources.js'
import {
  DEFAULT_COPILOT_RESOURCES_STATE,
} from './copilot-resources.js'
import type {
  GitService,
} from './git-service.js'
import type {
  SecureCredentialStore,
} from './secure-credentials.js'
import type {
  TabsState,
} from './session-tab-machine.js'
import {
  EMPTY_TABS_STATE,
} from './session-tab-machine.js'
import type {
  DesktopUpdateController,
} from './update-controller.js'
import type {
  UsageService,
} from './usage-service.js'
import type {
  MigrationService,
} from './migration-service.js'
import type {
  CliQuotaService,
} from './cli-quota-service.js'

export let migrationService: MigrationService | null = null
export function setMigrationService(value: typeof migrationService): typeof migrationService { return migrationService = value }

export let usageService: UsageService | null = null
export function setUsageService(value: typeof usageService): typeof usageService { return usageService = value }
export let cliQuotaService: CliQuotaService | null = null
export function setCliQuotaService(value: typeof cliQuotaService): typeof cliQuotaService { return cliQuotaService = value }

export let mainWindow: BrowserWindow | null = null
export function setMainWindow(value: typeof mainWindow): typeof mainWindow { return mainWindow = value }
export let projectToolService: ProjectToolService | null = null
export function setProjectToolService(value: typeof projectToolService): typeof projectToolService { return projectToolService = value }

// Only the saved mode controls window ownership. Config may be tentative while a write is pending.
export let multipleDocuments = false
export function setMultipleDocuments(value: typeof multipleDocuments): typeof multipleDocuments { return multipleDocuments = value }

export let credentialStore: SecureCredentialStore | null = null
export function setCredentialStore(value: typeof credentialStore): typeof credentialStore { return credentialStore = value }
export let updateController: DesktopUpdateController | null = null
export function setUpdateController(value: typeof updateController): typeof updateController { return updateController = value }

export let quittingAllSessions = false
export function setQuittingAllSessions(value: typeof quittingAllSessions): typeof quittingAllSessions { return quittingAllSessions = value }
export let explicitQuitRequested = false
export function setExplicitQuitRequested(value: typeof explicitQuitRequested): typeof explicitQuitRequested { return explicitQuitRequested = value }
export let closePromptWindow: BrowserWindow | null = null
export function setClosePromptWindow(value: typeof closePromptWindow): typeof closePromptWindow { return closePromptWindow = value }
export let closePromptAbort: AbortController | null = null
export function setClosePromptAbort(value: typeof closePromptAbort): typeof closePromptAbort { return closePromptAbort = value }
export let quitAfterClosePrompt = false
export function setQuitAfterClosePrompt(value: typeof quitAfterClosePrompt): typeof quitAfterClosePrompt { return quitAfterClosePrompt = value }
export let desktopConfig: DesktopConfig = { ...DEFAULT_DESKTOP_CONFIG }
export function setDesktopConfig(value: typeof desktopConfig): typeof desktopConfig { return desktopConfig = value }
export let configWriteQueue: Promise<void> = Promise.resolve()
export function setConfigWriteQueue(value: typeof configWriteQueue): typeof configWriteQueue { return configWriteQueue = value }
/** Set when an unreadable desktop.json could not be preserved: never replace the only copy. */
export let configWritesBlocked = false
export function setConfigWritesBlocked(value: typeof configWritesBlocked): typeof configWritesBlocked { return configWritesBlocked = value }
export let settingsWarning: string | undefined
export function setSettingsWarning(value: typeof settingsWarning): typeof settingsWarning { return settingsWarning = value }

export let copilotCapabilities: CopilotCapabilities = { ...EMPTY_COPILOT_CAPABILITIES }
export function setCopilotCapabilities(value: typeof copilotCapabilities): typeof copilotCapabilities { return copilotCapabilities = value }

export let copilotMaintenance: CopilotMaintenanceState = { ...DEFAULT_COPILOT_MAINTENANCE_STATE }
export function setCopilotMaintenance(value: typeof copilotMaintenance): typeof copilotMaintenance { return copilotMaintenance = value }
export let copilotResources: CopilotResourcesState = { ...DEFAULT_COPILOT_RESOURCES_STATE }
export function setCopilotResources(value: typeof copilotResources): typeof copilotResources { return copilotResources = value }

export let tabsState: TabsState = EMPTY_TABS_STATE
export function setTabsState(value: typeof tabsState): typeof tabsState { return tabsState = value }

/** How long an activity change may wait for the next broadcast: see `scheduleActivityBroadcast`. Only tests change it. */
export let activityBroadcastMs = 1_000
export function setActivityBroadcastMs(value: number): number { return activityBroadcastMs = value }

/** The one pending activity broadcast, for every tab: see `scheduleActivityBroadcast`. */
export let activityBroadcastTimer: NodeJS.Timeout | null = null
export function setActivityBroadcastTimer(value: typeof activityBroadcastTimer): typeof activityBroadcastTimer { return activityBroadcastTimer = value }

export let gitService: GitService | null = null
export function setGitService(value: typeof gitService): typeof gitService { return gitService = value }
export let gitServiceStopped = false
export function setGitServiceStopped(value: typeof gitServiceStopped): typeof gitServiceStopped { return gitServiceStopped = value }

export let deliveryJournal: WorkflowDeliveries | null = null
export function setDeliveryJournal(value: typeof deliveryJournal): typeof deliveryJournal { return deliveryJournal = value }
export let deliveryError: string | null = null
export function setDeliveryError(value: typeof deliveryError): typeof deliveryError { return deliveryError = value }
export let workflowStore: WorkflowStore | null = null
export function setWorkflowStore(value: typeof workflowStore): typeof workflowStore { return workflowStore = value }
export let workflowError: string | null = null
export function setWorkflowError(value: typeof workflowError): typeof workflowError { return workflowError = value }
export let workflowNotice: string | null = null
export function setWorkflowNotice(value: typeof workflowNotice): typeof workflowNotice { return workflowNotice = value }

export let followups: WorkflowFollowups | null = null
export function setFollowups(value: typeof followups): typeof followups { return followups = value }
export let followupError: string | null = null
export function setFollowupError(value: typeof followupError): typeof followupError { return followupError = value }
/** The PR loops' checked GitHub writes and their receipts (pr-loop-posts.ts); opened with follow-ups. */
export let prPosts: PrLoopPosts | null = null
export function setPrPosts(value: typeof prPosts): typeof prPosts { return prPosts = value }
export let prPostsError: string | null = null
export function setPrPostsError(value: typeof prPostsError): typeof prPostsError { return prPostsError = value }

export let automations:WorkflowAutomations|null=null
export function setAutomations(value: typeof automations): typeof automations { return automations = value }
export let automationError:string|null=null
export function setAutomationError(value: typeof automationError): typeof automationError { return automationError = value }

export let startupConfigPending=false
export function setStartupConfigPending(value: typeof startupConfigPending): typeof startupConfigPending { return startupConfigPending = value }
export let legacyTabSanitizationUnflushed=false
export function setLegacyTabSanitizationUnflushed(value: typeof legacyTabSanitizationUnflushed): typeof legacyTabSanitizationUnflushed { return legacyTabSanitizationUnflushed = value }
export let configRecoveryHold=false
export function setConfigRecoveryHold(value: typeof configRecoveryHold): typeof configRecoveryHold { return configRecoveryHold = value }
export let reservations:ReviewReservations|null=null
export function setReservations(value: typeof reservations): typeof reservations { return reservations = value }

export let linuxReviews:LinuxReviewJobs|undefined
export function setLinuxReviews(value: typeof linuxReviews): typeof linuxReviews { return linuxReviews = value }

export let reviewQueue:PrReviewQueue|null=null
export function setReviewQueue(value: typeof reviewQueue): typeof reviewQueue { return reviewQueue = value }

export let workflowAttentionReady=false
export function setWorkflowAttentionReady(value: typeof workflowAttentionReady): typeof workflowAttentionReady { return workflowAttentionReady = value }

export let modeTransition = Promise.resolve()
export function setModeTransition(value: typeof modeTransition): typeof modeTransition { return modeTransition = value }

export let quitAfterCodexUpdate = false
export function setQuitAfterCodexUpdate(value: typeof quitAfterCodexUpdate): typeof quitAfterCodexUpdate { return quitAfterCodexUpdate = value }

export let projectSchedules: ProjectSchedules | undefined
export function setProjectSchedules(value: typeof projectSchedules): typeof projectSchedules { return projectSchedules = value }
export let projectScheduleError: string | undefined
export function setProjectScheduleError(value: typeof projectScheduleError): typeof projectScheduleError { return projectScheduleError = value }
export let projectScheduleTimer: NodeJS.Timeout | undefined
export function setProjectScheduleTimer(value: typeof projectScheduleTimer): typeof projectScheduleTimer { return projectScheduleTimer = value }

export let scheduleStore: WorkflowSchedules | null = null
export function setScheduleStore(value: typeof scheduleStore): typeof scheduleStore { return scheduleStore = value }
export let scheduleError: string | null = null
export function setScheduleError(value: typeof scheduleError): typeof scheduleError { return scheduleError = value }

export let desktopSendsStartedAt = 0
export function setDesktopSendsStartedAt(value: typeof desktopSendsStartedAt): typeof desktopSendsStartedAt { return desktopSendsStartedAt = value }

/** Guests are answered once saved meetings are restored; before that a guest's meeting may only look closed. */
export let guestsReady = false
export function setGuestsReady(value: typeof guestsReady): typeof guestsReady { return guestsReady = value }

export let guestEndpointWrite: Promise<void> = Promise.resolve()
export function setGuestEndpointWrite(value: typeof guestEndpointWrite): typeof guestEndpointWrite { return guestEndpointWrite = value }

export let tempReviewerConsentChain: Promise<void> = Promise.resolve()
export function setTempReviewerConsentChain(value: typeof tempReviewerConsentChain): typeof tempReviewerConsentChain { return tempReviewerConsentChain = value }

export let reopenQueue = Promise.resolve()
export function setReopenQueue(value: typeof reopenQueue): typeof reopenQueue { return reopenQueue = value }

/** Worktree cleanups run one at a time: two in one repository contend for its worktree records, and prompts would stack. */
export let worktreeCleanupQueue: Promise<void> = Promise.resolve()
export function setWorktreeCleanupQueue(value: typeof worktreeCleanupQueue): typeof worktreeCleanupQueue { return worktreeCleanupQueue = value }

/** Folder repairs run one at a time, whichever workspace they are for: two dialogs cannot both commit, and two workspaces
 * cannot both be repaired to one folder. */
export let folderRepairs: Promise<unknown> = Promise.resolve()
export function setFolderRepairs(value: typeof folderRepairs): typeof folderRepairs { return folderRepairs = value }
