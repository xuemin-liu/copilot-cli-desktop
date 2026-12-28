import './meeting-windows.js'
import {
  buildAboutPanelOptions,
  REPOSITORY_URL,
  resolveAboutPanelIconPath,
} from './about-panel.js'
import './pr-feedback-page.js'
import { ProjectToolService } from './project-tools.js'
import { ToolWindows } from './tool-windows.js'
import './tool-tabs.js'
import './tool-window-placement.js'
import './workflow-capabilities.js'
import { TaskWarnings } from './task-warnings.js'
import './keep-going.js'
import {
  ScheduleRejected,
  WorkflowSchedules,
} from './workflow-schedules.js'
import { randomUUID } from 'node:crypto'
import 'node:util'
import './terminal-activity.js'
import {
  GithubPollBudget,
  WorkflowFollowups,
} from './workflow-followups.js'
import { PrLoopPosts } from './pr-loop-posts.js'
import './pr-loop-request.js'
import {
  PrReviewQueue,
  QUEUE_FILE,
  startupReopens,
} from './pr-review-queue.js'
import { pruneReviewerAreas } from './pr-review-launch.js'
import './pr-reviewer-sandbox.js'
import './pr-loop-rules.js'
import {
  githubCliApi,
  githubCliWrite,
} from './workflow-github.js'
import './terminal-pr-preview-types.js'
import './terminal-pr-preview.js'
import './wsl-desktop-send.js'
import { wslLaunchIds } from './wsl-session.js'
import './wsl-skills.js'
import { switchHistory } from './switch-history.js'
import './switch-destination.js'
import './wsl-meeting.js'
import './wsl-meeting-invitation.js'
import type { LocalReview } from '../../resources/pr-workflows/local-review-snapshot.mjs'
import './wsl-local-review.js'
import './wsl-local-review.js'
import './wsl-review-intent.js'
import './wsl-question.js'
import './wsl-review-repo.js'
import './wsl-verdict.js'
import './wsl-pr-review.js'
import { WslCheckpoints } from './wsl-checkpoints.js'
import { WslWorkspaces } from './wsl-workspaces.js'
import { WslWorktreeLifecycle } from './wsl-worktree-lifecycle.js'
import { WslWorktreeStore } from './wsl-worktree-store.js'
import { worktreeHolders } from './wsl-worktree-access.js'
import { WslTelemetry } from './wsl-telemetry.js'
import { WslCliVersions } from './wsl-cli-versions.js'
import './wsl-attachments.js'
import './wsl-personal-skills.js'
import { distributionRunning } from './wsl-process.js'
import './wsl-workflow-source.js'
import { LinuxReviewJobs } from './wsl-workflow-reviews.js'
import './wsl-workflow-reviews.js'
import './workflow-types.js'
import {
  localFolder,
  wslKey,
} from './wsl-location.js'
import { TieredReviews } from './tiered-review.js'
import './tiered-review-input.js'
import './tiered-review-provider.js'
import './session-title.js'
import './session-close-summary.js'
import './session-transfer.js'
import './session-transfer-file.js'
import { validateTransfer } from './session-transfer-format.js'
import { type SwitchFolder } from './session-agent-switch.js'
import './session-agent-switch.js'
import './session-close-summary-owner.js'
import { stopWindowsCloseSummaryProbes } from './session-close-summary-windows.js'
import './tiered-review-settings.js'
import { ReviewReservations } from './pr-review-reservations.js'
import './pr-review-reservations.js'
import './workflow-checkout.js'
import { ProjectSchedules } from './project-schedules.js'
import './automation-delivery.js'
import { AutomationSessionCloses } from './automation-session-close.js'
import { DeliveryTiming } from './delivery-timing.js'
import './rule-checkout.js'
import './project-schedule-policy.js'
import './automation-limits.js'
import { WorkflowAutomations } from './workflow-automations.js'
import './workflow-automations.js'
import './workflow-automation-source.js'
import { journalMeetingDelivery } from './workflow-meeting-journal.js'
import { WorkflowStore } from './workflow-store.js'
import './workflow-store.js'
import { WorkflowDeliveries } from './workflow-deliveries.js'
import { writeFileAtomic } from './atomic-file.js'
import './config-recovery.js'
import {
  access,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { SessionLogs } from './session-logs.js'
import { createLocalStorageMeasure } from './local-storage.js'
import './general-workspace.js'
import { existsSync } from 'node:fs'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  resolve,
} from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  type IpcMainInvokeEvent,
  powerMonitor,
  safeStorage,
} from 'electron'
import 'electron-updater'
import './access-status.js'
import {
  EMPTY_RESOLUTION_REFRESH_FAILURE_STATE,
  sameCopilotResolution,
  shouldAdoptRefreshedResolution,
  trackResolutionRefreshFailure,
  TRANSIENT_REFRESH_FAILURE_TOLERANCE,
} from './copilot-resolution-state.js'
import {
  activeWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
  type DesktopConfig,
  queueConfigWrite,
  WorkspaceSourceChangedError,
  writeDesktopConfig,
  writeDesktopConfigExclusive,
} from './desktop-config.js'
import './workspace-defaults.js'
import './workspace-settings-save.js'
import { redactDiagnosticText } from './desktop-diagnostics.js'
import { type AttentionItem } from './workflow-attention.js'
import './workflow-attention.js'
import { WorkflowResources } from './workflow-resources.js'
import { WorkflowNotifications } from './workflow-notifications.js'
import './worktree-timeout.js'
import './session-worktree-cleanup.js'
import { evidenceReader } from './pr-test-evidence.js'
import {
  appendBoundedLog,
  pruneSessionLogDirectories,
} from './log-retention.js'
import {
  type CopilotCapabilities,
  discoverCopilotCapabilities,
  EMPTY_COPILOT_CAPABILITIES,
  runCopilotCommand,
} from './copilot-command.js'
import {
  type CopilotMaintenanceState,
  DEFAULT_COPILOT_MAINTENANCE_STATE,
} from './copilot-maintenance.js'
import './copilot-auto-update.js'
import {
  type CopilotResourcesState,
  DEFAULT_COPILOT_RESOURCES_STATE,
} from './copilot-resources.js'
import { isLauncherShellUrl } from './renderer-trust.js'
import { isLocalFilesystemPath } from './external-targets.js'
import './file-quote.js'
import './session-collections.js'
import './file-view.js'
import './workspace-folder.js'
import './file-clipboard.js'
import './wsl-file-copy.js'
import { pruneEmailAttachments } from './email-attachment-staging.js'
import { spawnNodePty } from './node-pty-backend.js'
import { GitService } from './git-service.js'
import './git-service.js'
import './git-branch.js'
import {
  type CheckoutContext,
  resolveCheckoutGit,
} from './checkout-git.js'
import {
  GitRunner,
  resolveGitExecutable,
} from './git-runner.js'
import './checkpoint-store.js'
import './turn-checkpoints.js'
import './turn-checkpoint-target.js'
import './git-trust.js'
import { registerGitIpc } from './git-ipc.js'
import type { GitIpcEvent } from './git-ipc.js'
import './git-diff-notes.js'
import './git-prompt.js'
import { configureWindowsProcessWatchdogReporter } from './windows-process-watchdog.js'
import {
  describeProcessExit,
  observeProcessFailures,
} from './process-diagnostics.js'
import './fan-out-readiness.js'
import './wsl-fan-out.js'
import {
  assertPermissionPresetSupported,
  PERMISSION_PRESET_INFO,
  type PermissionCapabilities,
} from './permission-presets.js'
import './permission-modes.js'
import { providerEnvironment } from './provider-config.js'
import { PtySession } from './pty-session.js'
import './pty-session.js'
import {
  agentCliHelp,
  type AgentCliResolution,
  codexAcceptsMcpOverride,
  resolveAgentCli,
} from './agent-cli.js'
import { createOtherCliCache } from './agent-cli-cache.js'
import { ModelCatalogCache } from './model-catalog-cache.js'
import {
  type CliModelOption,
  readCopilotModelCatalog,
  readOtherCliModelCatalog,
} from './cli-model-catalog.js'
import { configureAntigravityMeetingMcp } from './antigravity-mcp.js'
import {
  provisionExistingCliPrWorkflowSkills,
  provisionPrWorkflowSkillsForCli,
} from './pr-workflow-skills.js'
import './reviewer-settings.js'
import {
  type OtherCli,
  SESSION_CLIS,
  type SessionCli,
  sessionCliLabel,
} from './session-cli.js'
import { withNativeCliUpdatePreference } from './cli-update-preferences.js'
import './codex-npm-update.js'
import '../cli/runtime-core.js'
import './process-tree.js'
import {
  fetchForgePullEvidence,
  type ForgePullEvidenceSnapshot,
  type ParsedForgeEndpoint,
  resolveTrustedForgeEndpoint,
  resolveVerifiedForgeKind,
} from './pr-forge-evidence.js'
import type { TargetAdvance } from './pr-review-retention.js'
import {
  type TempReviewerGroup,
  TempReviewerRegistry,
} from './pr-temp-reviewers.js'
import { MeetingReviewerRegistry } from './meeting-reviewers.js'
import { StripRetention } from './strip-retention.js'
import './agent-cli-settings.js'
import './antigravity-fork.js'
import './codex-side-chat.js'
import { isForkSessionId } from './copilot-rpc.js'
import {
  type ClosedDesktopSession,
  type CloseIntent,
  type DesktopSessionArchive,
  recordDesktopSessionClose,
} from './desktop-session-catalog.js'
import { workspaceRoomProblem } from './desktop-config.js'
import './desktop-config.js'
import { copilotSessionRoot } from './session-fork.js'
import { readSessionStart } from './session-store-discovery.js'
import './session-catalog.js'
import { isValidSessionId } from './session-id.js'
import './session-worktree-launch.js'
import './session-name.js'
import './wsl-worktree-workspace.js'
import './session-name-sync.js'
import { taskPasteSequence } from './session-task.js'
import './skill-packs.js'
import './pack-scope.js'
import './bundled-skills.js'
import {
  MAX_MEETING_PARTICIPANTS,
  meetingPlaceError,
} from './reviewer-capacity.js'
import {
  MeetingError,
  MeetingHub,
  realMeetingTimers,
} from './meeting.js'
import './session-chat-types.js'
import { deliveryExpiresAt } from './deliver-pr.js'
import { FollowUpMeetingConfirmations } from './meeting-follow-up.js'
import './meeting-settings.js'
import { minorDeferralRounds } from './review-deferral.js'
import './pr-review-limit.js'
import { type PrVerificationMode } from './pr-verification.js'
import './pr-verification.js'
import './pr-verification-session.js'
import { DEFAULT_MAX_SESSION_TABS } from './session-tab-limit.js'
import { MeetingOutbox } from './meeting-delivery.js'
import { MeetingWrites } from './meeting-writes.js'
import {
  guestContactKey,
  GuestStallNotices,
  meetingStalls,
  meetingWaitingOn,
} from './meeting-contact.js'
import './meeting-turns.js'
import { NativeLocalHosts } from './native-local-host.js'
import './session-activity.js'
import {
  MAX_MEETING_POST_CHARS,
  MAX_MEETING_REPLY_CHARS,
  roundPaths,
} from './meeting-messages.js'
import {
  GUEST_ID_PATTERN,
  GUEST_MCP_SERVER_NAME,
  GUEST_SEATS_FILE,
  guestDeliveryText,
  type GuestDeps,
  GuestMailbox,
  guestSeatFolder,
  handleGuestRequest,
} from './meeting-guests.js'
import { GuestMcpServer } from './meeting-guest-mcp.js'
import {
  guestWakeText,
  queueCodexWake,
} from './meeting-guest-wake.js'
import { folderChanges } from './meeting-folder-changes.js'
import {
  MeetingControlServer,
  pruneMeetingFolders,
  writeMeetingFile,
} from './meeting-session.js'
import { GitResolverClaims } from './git-resolver.js'
import './pr-review-checkout.js'
import {
  inspectSessionWorktree,
  resolveLinkedWorktree,
  sameFolderOnDisk,
} from './git-discovery.js'
import type { DesktopSessionTab } from './types.js'
import { type ReplacementChecks } from './folder-recovery.js'
import './folder-recovery.js'
import { realPathNative } from './real-path.js'
import './loopback-peer.js'
import './meeting-grants.js'
import { isSameOrInside } from './host-path.js'
import { desktopPosixPath } from './posix-executables.js'
import './linux-autostart.js'
import './side-chat.js'
import {
  windowsSystemDirectory,
  windowsSystemExecutable,
  withCopilotPathAdditions,
} from './resolve-copilot.js'
import {
  runProbe,
  stopBackgroundExec,
} from './background-exec.js'
import { stopBackgroundGit } from './background-exec-git.js'
import { stopPipedProcesses } from './piped-process.js'
import {
  hasWindowsPtys,
  stopWindowsPtys,
} from './windows-pty.js'
import {
  buildResumeArgs,
  type ResumeMode,
} from './resume-args.js'
import './session-launch.js'
import {
  protectedStorage,
  secretEnvArgs,
  SecureCredentialStore,
} from './secure-credentials.js'
import {
  closeTab,
  EMPTY_TABS_STATE,
  type TabsState,
  visibleSessionTabs,
} from './session-tab-machine.js'
import { SessionNavigation } from './session-navigation.js'
import type {
  CopilotResolution,
  DesktopState,
  WorkspaceProfile,
} from './types.js'
import './update-artifact.js'
import {
  DesktopUpdateController,
  type DesktopUpdateState,
} from './update-controller.js'
import './update-controller.js'
import { UsageService } from './usage-service.js'
import './usage-service.js'
import './terminal-update.js'
import { withShutdownDeadline } from './shutdown-deadline.js'
import './browser-session.js'
import './codex-terminal-mcp.js'
import './codex-voice.js'
import './session-tools-policy.js'
import './linux-desktop-control.js'
import './desktop-control.js'
import './desktop-control-session.js'
import './browser-profile.js'
import {
  pruneBrowserLaunches,
  pruneBrowserProfiles,
  removeBrowserLaunch,
} from './browser-cleanup.js'
import { shareDevtoolsSettings } from './browser-devtools-settings.js'
import './browser-history.js'
import './browser-permissions.js'
import './browser-zoom.js'
import type { BrowserBounds } from './browser-debug-types.js'
import { MigrationService } from './migration-service.js'
import { recoverMigrationReport } from './migration-import.js'
import { assertMigrationWritersStopped } from './migration-writers.js'
import { CliQuotaService } from './cli-quota-service.js'
import { usesHostCliQuota } from './cli-quota-types.js'
import {
  confirmMeetingPrompt,
  coWorkTabFolder,
  deliveryGrants,
  endMeetingJournal,
  lostMeetingDeliveries,
  meetingBlockReason,
  meetingJournalTurns,
  meetingPromptChecks,
  meetingPromptShown,
  meetingReader,
  meetingRoot,
  reportBlockedDeliveries,
} from './main-meeting-delivery.js'
import {
  deliverToGuest,
  guestHostTitle,
  guestRoot,
  linuxPulls,
  wslInvitations,
} from './main-wsl-meetings.js'
import {
  captureMeetingStart,
  handleMeetingCommand,
  meetingGrants,
  meetingStatus,
  meetingViews,
  nativeLocalReviewDelivery,
  nativeReviewerSession,
  startGuestMcp,
  stoppedMeetingSession,
} from './main-meeting-commands.js'
import {
  explicitHttpOriginFromGitOrigin,
  finishMcpTempReviewers,
  handleTempSeatRequest,
  refreshLinuxPull,
  roundMcpTempReviewers,
  startTempReviewersMcp,
  waitMcpTempReviewers,
} from './main-pr-reviewers.js'
import { reviewerUsage } from './main-reviewer-capacity.js'
import {
  meetingCopilotSeatOf,
  meetingReviewerPlacesUsed,
  onMeetingCopilotSeatSilent,
  onMeetingReviewerJoined,
  onMeetingReviewerSeatGone,
  prepareMcpReview,
  reapMeetingReviewers,
  retryHostedReviewer,
  reviewerCapacityError,
  startMeetingReviewers,
} from './main-meeting-reviewers.js'
import {
  activateToolProject,
  createToolWindow,
  deliverPromptToSession,
  lastDockedToolSession,
  lastFocusedWorkspaceTab,
  logBrowserError,
  notifyToolWindows,
  recomputeGitPause,
  requestToolWindowFlush,
  saveBrowserRecording,
  sessionForTools,
  sessionWindows,
  sharedBrowserHistory,
  sharedBrowserZoom,
  sharedSitePermissions,
  shellWindowByContentsId,
  toolWindowMayClose,
  validatedLastDockedSession,
} from './main-tool-windows.js'
import {
  applyGlobalShortcut,
  consumeStartupVisibility,
  handleSecondInstance,
  persistProfileTabs,
  restoreMainWindow,
  showNotification,
} from './main-window-tray.js'
import {
  ambiguousCloseSummarySessions,
  antigravityMeetingTabTag,
  discoveredCloseSummarySessions,
  invalidateCopilotModelCatalog,
  meetingTabTags,
  meetingTabTagsFolder,
  newMeetingTabTag,
  otherCliHelps,
  unverifiedSwitchSources,
  verifiedCloseSummaryIds,
} from './main-other-cli.js'
import {
  observe,
  restoreSavedWorkspaceTabs,
  restoreTabsForProfile,
} from './main-workspaces.js'
import {
  broadcastCopilotSettingsState,
  broadcastSettingsPreferences,
  broadcastUpdateState,
  COPILOT_MAINTENANCE_BLOCKS_SESSIONS,
  installApplicationMenu,
  resolvedCopilot,
  resourceCopilotEnvironment,
} from './main-settings-windows.js'
import './main-app-update.js'
import {
  cancelAllCloseSummaries,
  type CloseSummaryReady,
  desktopCatalogId,
  summaryNoteRevisions,
  titleRequests,
} from './main-close-summary.js'
import {
  coldCatalogTabs,
  editDesktopSessionArchive,
  openSessionFromHistory,
} from './main-session-catalog.js'
import {
  staleSwitch,
  switchProgram,
  switchRecipients,
  switchSource,
} from './main-agent-switch.js'
import {
  gitDiffNotes,
  gitDiffNotesService,
} from './main-git-notes.js'
import './main-file-tabs.js'
import {
  BACKGROUND_START_ARGUMENT,
  broadcastCliQuotas,
  createUpdateController,
  PACKAGE_SMOKE_ENVIRONMENT,
  PACKAGE_SMOKE_READY_MARKER,
} from './main-usage-update.js'
import {
  FallbackDestinationChangedError,
  managedTabs,
  profilesWithSessionTabs,
  reportWslCleanup,
  SESSION_NAME_POLL_MS,
  shuttingDown,
  unrestoredProfileTabs,
  WORKTREE_BRANCH_POLL_MS,
  wslFolderActivity,
} from './main-state.js'
import {
  gitTrustStore,
  pruneTurnCheckpoints,
  toggleBrowserGit,
  turnCheckpointRuntime,
} from './main-git-runtime.js'
import {
  appLogPath,
  assertTrustedIpcSender,
  configPath,
  protectedCredentialPath,
  sessionLogPath,
  settingsUrl,
  shellUrl,
} from './main-paths.js'
import {
  attentionItems,
  automaticTurns,
  linkTaskContext,
  meetingDeliveryNotices,
  workflowsPaused,
} from './main-automation.js'
import {
  interruptAutomatic,
  linuxTabProfile,
  workflowDestinationBlocked,
} from './main-followups.js'
import {
  collectKnownReviewerSessionIds,
  knownReviewerSessionIds,
  reviewerAreaBase,
  sanitizeLegacyReviewerTabsInConfig,
} from './main-reviewer-tasks.js'
import {
  reviewCandidates,
  ruleReviewsNewPulls,
  startPrReview,
} from './main-review-launch.js'
import {
  sessionIsFocused,
  sessionWindowChatState,
  sessionWindowData,
  sessionWindowTitle,
  snapshot,
  syncTabState,
  syncWorkspaceState,
  terminalPullRequests,
} from './main-session-windows.js'
import {
  type SessionSpawnPlan,
  sessionWorktreeIn,
  validatedLaunchArgs,
  WSL_WORKTREE_BRANCH_POLL_MS,
} from './main-session-launch.js'
import {
  codexStartupUpdate,
  codexUpdateState,
  confirmWslWorktree,
  holdStartingWorkspace,
  isScriptedDevLaunch,
  NOT_A_PROJECT_WORKTREE,
  shouldProvisionCliSkills,
  startCodexStartupUpdate,
  wslSessionClient,
  wslSessionWorktrees,
} from './main-session-start.js'
import './main-side-chats.js'
import './main-attachments.js'
import {
  activateSessionTab,
  generatedRenames,
  refreshSessionNames,
  skillProvisioningFailed,
} from './main-session-names.js'
import {
  desktopRecipient,
  desktopSendSnapshot,
  desktopSendsStarting,
  desktopSendTurns,
  pauseForScheduleLock,
  scheduleSetupRefusal,
  sendSessionCommand,
  sendSessionTask,
  startDesktopSends,
} from './main-desktop-sends.js'
import {
  editableSchedule,
  KEEP_GOING_TAB,
  launchProjectSchedule,
  previousRunBusy,
  tickProjectSchedules,
} from './main-schedules.js'
import './main-meeting-windows.js'
import { stopAllSessions } from './main-session-close.js'
import { wakingTabs } from './main-session-restart.js'
import './main-desktop-control.js'
import './main-session-transfer.js'
import './main-prompt-input.js'
import './main-skills.js'
import {
  assertWslRepairIdle,
  checkMigrationIdle,
  documentActor,
  openWorkflowUrl,
} from './main-ipc-helpers.js'
import {
  loadDesktopConfigWithRecovery,
  recoverUpdateAttempt,
  saveSettingsAtStartup,
  setWorkspaceUpgradeSource,
  startUsageCollection,
  workspaceUpgradeSource,
} from './main-startup.js'
import { gitServiceInstance } from './main-git-service.js'
import {
  meetingDeliveryNotice,
  openAutomations,
  restoreDeliveryMarkers,
} from './main-automation-launch.js'
import {
  deliveryViews,
  openFollowups,
  openLinuxReviews,
  operationNotice,
  reportEndedReviews,
  reviewReservations,
  sweepReviewerAreas,
  workflows,
} from './main-workflow-stores.js'
import {
  activeFocusedPeekTabId,
  switchingDocuments,
} from './main-document-mode.js'
import {
  dismissClosePromptForUpdate,
  tray,
  updateTrayVisibility,
} from './main-window-close.js'
import {
  refreshWorktreeBranches,
  refreshWslWorktreeBranches,
} from './main-fan-out.js'
import {
  desktopSendTick,
  stopProjectSchedules,
  workflowSchedules,
} from './main-send-timer.js'
import {
  meetingPumpTimer,
  scheduleMeetingPump,
  writeGuestEndpoint,
} from './main-reviewer-seats.js'
import {
  guestsReadyAt,
  restoreMeetings,
} from './main-session-reopen.js'
import { reconcileMigratedWorkspaces } from './main-workspace-switch.js'
import {
  copilotBeingReplaced,
  copilotResolutionRefreshTimer,
  probeCopilotResolution,
} from './main-copilot-cli.js'
import {
  createWindow,
  scheduleAutomaticUpdateCheck,
  settingsWindow,
  showSettingsWindow,
  updateCheckTimer,
} from './main-windows.js'
import {
  desktopControl,
  desktopOverlay,
  startDesktopControl,
  startLinuxDesktopControl,
} from './main-desktop-control-start.js'
import {
  registerFileAssetIpc,
  registerFileCommandIpc,
  registerFileIpc,
  registerWslFileIpc,
} from './main-ipc-files.js'
import {
  registerKeepGoingIpc,
  registerProjectScheduleIpc,
  registerWorkflowIpc,
} from './main-ipc-workflows.js'
import {
  registerBrowserIpc,
  registerToolTabIpc,
} from './main-ipc-tools.js'
import {
  registerDesktopStateIpc,
  registerSessionCreateIpc,
  registerSessionTabIpc,
  registerSessionWindowIpc,
} from './main-ipc-session-tabs.js'
import { registerDesktopControlIpc } from './main-ipc-desktop-control.js'
import { registerWorkspaceIpc } from './main-ipc-workspaces.js'
import { registerSessionTransferIpc } from './main-ipc-transfers.js'
import { registerSessionControlIpc } from './main-ipc-session-control.js'
import { registerSkillIpc } from './main-ipc-skills.js'
import {
  registerAutomationIpc,
  registerReviewIpc,
} from './main-ipc-reviews.js'
import { registerMeetingIpc } from './main-ipc-meetings.js'
import { registerGitNoteIpc } from './main-ipc-git-notes.js'
import { registerTerminalIpc } from './main-ipc-terminal.js'
import {
  installInProgress,
  preparingUpdate,
  registerSettingsIpc,
  registerUpdateIpc,
  updateQuitTimer,
} from './main-ipc-settings.js'
import { registerCopilotSettingsIpc } from './main-ipc-copilot-settings.js'
import {
  registerMigrationIpc,
  registerUsageIpc,
} from './main-ipc-usage-migration.js'

export let migrationService: MigrationService | null = null

export let usageService: UsageService | null = null
export function setUsageService(value: typeof usageService): typeof usageService { return usageService = value }
export let cliQuotaService: CliQuotaService | null = null
let usageQuitCleanupComplete = false

export const wslTelemetry: WslTelemetry = new WslTelemetry(() => usageService, () => {
  if (cliQuotaService && !quittingAllSessions) broadcastCliQuotas(cliQuotaService.snapshot())
})

export const wslVersions: WslCliVersions = new WslCliVersions(() => { if (!quittingAllSessions) broadcastState() })

function startCliQuotaCollection(packageSmokeTest: boolean): void {
  if (cliQuotaService || quittingAllSessions) return
  cliQuotaService = new CliQuotaService({
    userDataDir: app.getPath('userData'),
    initialEnabled: desktopConfig.showCliUsage,
    getCopilotResolution: () => state.resolution,
    getCopilotEnv: async () => {
      const vault = credentialStore ? await credentialStore.resolveEnvironment() : {}
      const inherited: NodeJS.ProcessEnv = { ...process.env, ...vault }
      const env: NodeJS.ProcessEnv = { ...inherited, ...providerEnvironment(desktopConfig.provider, inherited) }
      return {
        env,
        providerType: env.COPILOT_PROVIDER_TYPE || '',
        offline: desktopConfig.provider.offline || env.COPILOT_OFFLINE === 'true',
      }
    },
    getOtherCliResolution: (cli, fresh) => otherCliResolution(cli, fresh),
    hasOpenRegularTab: (cli) => tabsState.tabs.some(tab => usesHostCliQuota(tab) && (tab.cli ?? 'copilot') === cli),
    getRunningStatusLineTabs: () => tabsState.tabs
      .filter((tab): tab is DesktopSessionTab & { cli: 'claude' | 'antigravity' } => usesHostCliQuota(tab)
        && (tab.cli === 'claude' || tab.cli === 'antigravity')
        && (tab.status === 'starting' || tab.status === 'running' || tab.status === 'approval-needed')
        && managedTabs.has(tab.id))
      .map((tab) => ({ tabId: tab.id, cli: tab.cli })),
    onChange: broadcastCliQuotas,
    diagnostic: (message) => { void writeAppLog(`CLI Quota: ${message}`).catch(() => {}) },
    skipStartupDeferredRefresh: packageSmokeTest,
  })
  wslTelemetry.setEnabled(desktopConfig.showCliUsage)
  void cliQuotaService.start().catch((error) => {
    void writeAppLog(`CLI Quota startup failed: ${String(error)}`).catch(() => {})
  })
}

// Packaged smoke runs must never read/write the user's normal desktop profile.
if (app.isPackaged && process.env[PACKAGE_SMOKE_ENVIRONMENT] === '1') {
  const isolatedDirectory = app.commandLine.getSwitchValue('user-data-dir')
  if (!isolatedDirectory) throw new Error('Packaged smoke requires an isolated user-data-dir')
  app.setPath('userData', resolve(isolatedDirectory))
}
export const GLOBAL_TOGGLE_SHORTCUT_LABEL = process.platform === 'darwin' ? 'Command+Alt+H' : 'Ctrl+Alt+H'
export const RELEASES_URL = `${REPOSITORY_URL}/releases`

export let mainWindow: BrowserWindow | null = null
export function setMainWindow(value: typeof mainWindow): typeof mainWindow { return mainWindow = value }
export let projectToolService: ProjectToolService | null = null

export function projectTools(): ProjectToolService {
  return projectToolService ??= new ProjectToolService({
    shuttingDown,
    userData: app.getPath('userData'), owner: () => mainWindow,
    multipleDocuments: () => multipleDocuments,
    documentWindow: (profileId, ownerId) => {
      const tab = sessionForTools(profileId, ownerId)
      return tab ? sessionWindows.get(tab.id) ?? null : null
    },
    project: id => desktopConfig.profiles.find(profile => profile.id === id),
    wslToolSelection: target => wsl.tools.selection(target),
    reserveWslTerminal: (profileId, ownerId, started) => {
      const target = desktopConfig.profiles.find(profile => profile.id === profileId)?.wsl
      if (!target) throw new Error('The WSL workspace is unavailable.')
      const owner = ownerId === undefined ? undefined : tabsState.tabs.find(tab => tab.workspaceProfileId === profileId && (tab.browserProfileId ?? tab.id) === ownerId)
      return wsl.reservations.reserve(target.guid, started ?? owner?.wslWorktree?.path ?? target.root)
    },
    wslTerminalRoot: async (profileId, ownerId, started) => {
      const profile = desktopConfig.profiles.find(candidate => candidate.id === profileId)
      const owner = ownerId === undefined ? undefined : tabsState.tabs.find(tab => tab.workspaceProfileId === profileId && (tab.browserProfileId ?? tab.id) === ownerId)
      // The folder the shell first started in stays its folder, with or without the session that opened it.
      const folder = started ?? owner?.wslWorktree?.path
      if (!profile?.wsl || folder === undefined) return undefined
      if (!await confirmWslWorktree(profile, folder, owner?.wslWorktree?.path === folder ? owner.id : undefined)) throw new Error(NOT_A_PROJECT_WORKTREE + '.')
      return folder
    },
    session: id => tabsState.tabs.find(tab => tab.id === id),
    currentSession: () => {
      if (multipleDocuments) return null
      const profileId = desktopConfig.activeProfileId
      const rawActive = tabsState.tabs.find((tab) => tab.id === tabsState.activeTabId) ?? null
      if (rawActive?.tempReviewer) {
        const lastDocked = validatedLastDockedSession(profileId)
        if (lastDocked) return lastDocked
        const hostId = rawActive.tempReviewer.hostTabId
        if (hostId) {
          const host = tabsState.tabs.find((tab) => tab.id === hostId)
          if (host && !host.tempReviewer && host.workspaceProfileId === profileId && !sessionWindows.has(host.id)) return host.id
        }
        return null
      }
      const { main } = visibleSessionTabs(tabsState)
      if (!main || main.tempReviewer || main.reviewer || main.workspaceProfileId !== profileId) return null
      if (sessionWindows.has(main.id)) return validatedLastDockedSession(main.workspaceProfileId)
      return main.id
    },
    currentProject: () => desktopConfig.activeProfileId ?? null,
    activateProject: activateToolProject,
    ownerPanelShown: (profileId, ownerId) => {
      const owner = sessionForTools(profileId, ownerId)
      return multipleDocuments || !owner || !sessionWindows.has(owner.id)
    },
    deliverPrompt: (window, profileId, sessionId, text, current) => {
      const paste = taskPasteSequence(text)
      if (!paste.slice(6, -6).trim()) return Promise.resolve({ result: 'refused', message: 'There is no text to add to the prompt.' })
      return deliverPromptToSession(window, profileId, sessionId, paste, current, write => { write(); return null })
    },
    saveRecording: (window, name, json) => saveBrowserRecording(window, name, json),
    gitNotesAction: (sessionId, profileId, ownerId, request) => gitDiffNotes().handleCliRequest(sessionId, profileId, ownerId, request),
    windows: {
      open: (profileId, tab, atCursor) => { toolWindows.open(profileId, tab, atCursor) }, close: id => toolWindows.close(id), focus: id => toolWindows.focus(id), window: id => toolWindows.window(id),
      flush: async id => {
        const entry = toolWindows.list().find(item => item.tabId === id)
        if (entry && !await requestToolWindowFlush(entry) && entry.kind === 'git') operationNotice('The latest commit message edit in the closed Git window may not have been saved.')
      },
    },
    flushDocument: async sessionId => {
      const window = sessionWindows.get(sessionId)
      if (window && !await requestToolWindowFlush({ window, kind: 'panel' })) {
        throw new Error('Could not save the session’s Git draft. Try unloading again.')
      }
    },
    gitBusy: id => wsl.busy(id) || !!gitService?.hasPendingWrites(id),
    defaults: () => ({ shared: desktopConfig.browserProfile === 'shared', overrides: desktopConfig.browserOverrides }),
    browserOptions: () => ({ history: sharedBrowserHistory(), sitePermissions: sharedSitePermissions(), zoom: sharedBrowserZoom(), reportError: logBrowserError,
      onAppShortcut: (name, pageId) => {
        if (name !== 'git-toggle') return false
        observe(toggleBrowserGit(pageId), 'Could not open Git')
        return true
      } }),
    changed: () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('desktop:tools-changed', projectToolService?.panelState())
      if (multipleDocuments) for (const window of sessionWindows.values()) {
        if (window.isDestroyed()) continue
        const actor = documentActor(window.webContents)
        if (actor) window.webContents.send('desktop:tools-changed', projectToolService?.panelState(actor))
      }
      notifyToolWindows()
    },
    error: error => logBrowserError(String(error)),
  })
}

// --- Windows of detached tool tabs (Git, File, terminals) ------------------------
export const toolWindows: ToolWindows<BrowserWindow> = new ToolWindows<BrowserWindow>({
  create: (profileId, tab, atCursor) => createToolWindow(profileId, tab.id, tab.kind, tab.windowBounds, atCursor),
  docked: (profileId, tabId, failure) => {
    projectToolService?.toolWindowGone(profileId, tabId, failure)
    recomputeGitPause()
  },
  beforeClose: entry => toolWindowMayClose(entry),
  shuttingDown: () => shuttingDown(),
  error: error => logBrowserError(String(error)),
})



// Only the saved mode controls window ownership. Config may be tentative while a write is pending.
export let multipleDocuments = false
export function setMultipleDocuments(value: typeof multipleDocuments): typeof multipleDocuments { return multipleDocuments = value }

export let credentialStore: SecureCredentialStore | null = null
export let updateController: DesktopUpdateController | null = null
let copilotResolutionRefreshFailureState = EMPTY_RESOLUTION_REFRESH_FAILURE_STATE
export let quittingAllSessions = false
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
/** Set when an unreadable desktop.json could not be preserved: never replace the only copy. */
export let configWritesBlocked = false
export function setConfigWritesBlocked(value: typeof configWritesBlocked): typeof configWritesBlocked { return configWritesBlocked = value }
export let settingsWarning: string | undefined
export function setSettingsWarning(value: typeof settingsWarning): typeof settingsWarning { return settingsWarning = value }

let pendingFallbackExclusiveCreate = false
export function setPendingFallbackExclusiveCreate(value: typeof pendingFallbackExclusiveCreate): typeof pendingFallbackExclusiveCreate { return pendingFallbackExclusiveCreate = value }
let appLogWriteQueue: Promise<void> = Promise.resolve()
let nextTabSequence = 1
export function takeNextTabSequence(): number { return nextTabSequence++ }
export let copilotCapabilities: CopilotCapabilities = { ...EMPTY_COPILOT_CAPABILITIES }
let capabilityProbeGeneration = 0
let capabilityProbe: {
  resolution: CopilotResolution
  generation: number
  promise: Promise<CopilotCapabilities>
} | null = null
export let copilotMaintenance: CopilotMaintenanceState = { ...DEFAULT_COPILOT_MAINTENANCE_STATE }
export function setCopilotMaintenance(value: typeof copilotMaintenance): typeof copilotMaintenance { return copilotMaintenance = value }
export let copilotResources: CopilotResourcesState = { ...DEFAULT_COPILOT_RESOURCES_STATE }
export function setCopilotResources(value: typeof copilotResources): typeof copilotResources { return copilotResources = value }

export let tabsState: TabsState = EMPTY_TABS_STATE
export function setTabsState(value: typeof tabsState): typeof tabsState { return tabsState = value }
export const sessionNavigation: SessionNavigation = new SessionNavigation()
/** The one pending activity broadcast, for every tab: see `scheduleActivityBroadcast`. */
export let activityBroadcastTimer: NodeJS.Timeout | null = null
export function setActivityBroadcastTimer(value: typeof activityBroadcastTimer): typeof activityBroadcastTimer { return activityBroadcastTimer = value }

// The Git panel's service. Created on first use, and never again once shutdown starts, so no git process can
// start while the app is closing. It runs git only while a renderer has the panel open.
const wslGitShutdown = new AbortController()
export const wsl: WslWorkspaces = new WslWorkspaces({
  readTurns: (client, sender, channel, args) => linuxTurns.read(client, sender, channel, args),
  sessionWorktrees: id => wslSessionWorktrees(id),
  gitHost: {
    idle: id => !shuttingDown() && !wslFolderActivity(id),
    confirm: async (sender, message, detail, requestSignal, kind) => {
      const signal = AbortSignal.any([requestSignal, wslGitShutdown.signal])
      const switching = kind === 'switch'
      const owner = shellWindowByContentsId(sender)
      if (shuttingDown() || !owner || owner.isDestroyed() || signal.aborted) return false
      const answer = await dialog.showMessageBox(owner, {
        type: switching ? 'question' : 'warning', buttons: [switching ? 'Switch branch' : 'Discard', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true,
        title: switching ? 'Switch WSL branch' : 'Discard WSL changes', message, detail, signal,
      })
      return answer.response === 0 && !shuttingDown() && !signal.aborted && !owner.isDestroyed() && shellWindowByContentsId(sender) === owner
    },
  },
  userData: () => app.getPath('userData'),
  profile: id => desktopConfig.profiles.find(profile => profile.id === id),
  notify: (sender, profileId, event, value) => {
    const contents = shellWindowByContentsId(sender)?.webContents
    if (event === 'changed') contents?.send('desktop:git-changed', { profileId, view: value })
    else if (event === 'disconnected') contents?.send('desktop:git-changed', { profileId, connection: 'disconnected', error: value })
    else contents?.send('desktop:git-progress', { profileId, event: value })
  },
})

export const linuxTurns: WslCheckpoints = new WslCheckpoints({
  workspaces: wsl,
  userData: () => app.getPath('userData'),
  enabled: () => desktopConfig.turnCheckpoints && !shuttingDown(),
  error: error => { void writeAppLog(`WSL checkpoint failed: ${redactDiagnosticText(String(error)).slice(0, 300)}`).catch(() => {}) },
})

let wslWorktreeStore: WslWorktreeStore | undefined
export const linuxWorktrees: WslWorktreeLifecycle = new WslWorktreeLifecycle({
  wsl,
  store: () => wslWorktreeStore ??= new WslWorktreeStore(join(app.getPath('userData'), 'wsl-worktrees.json')),
  profile: id => desktopConfig.profiles.find(profile => profile.id === id),
  hold: holdStartingWorkspace,
  holders: (location, path) => worktreeHolders(location, path, desktopConfig.profiles, tabsState.tabs,
    coldCatalogTabs, id => projectTools().wslToolFolders(id)),
  mode: () => desktopConfig.worktreeCleanup,
  stopped: () => shuttingDown() || !!migrationService?.exclusive,
  notify: reportWslCleanup,
  confirm: async (sender, detail, signal) => {
    const window = () => sender === undefined ? mainWindow : shellWindowByContentsId(sender)
    const owner = window()
    if (!owner || owner.isDestroyed() || !owner.isVisible() || signal.aborted || shuttingDown()) return false
    const answer = await dialog.showMessageBox(owner, {
      type: 'warning', title: 'Remove WSL worktree', message: 'Permanently remove this Linux checkout?', detail,
      buttons: ['Remove worktree', 'Keep worktree'], defaultId: 1, cancelId: 1, noLink: true,
      signal: AbortSignal.any([signal, wslGitShutdown.signal]),
    })
    return answer.response === 0 && owner === window() && !owner.isDestroyed() && !signal.aborted && !shuttingDown()
  },
})

export let gitService: GitService | null = null
export function setGitService(value: typeof gitService): typeof gitService { return gitService = value }
export let gitServiceStopped = false
let gitShutdown: Promise<void> | undefined

/** Repositories sessions were asked to resolve a pull in (Resolve with Copilot). */
export const gitResolvers: GitResolverClaims = new GitResolverClaims()


/** A hardened Git runner, as the Git panel has, for the changes an outside host attaches; null without Git. */
let meetingRunner: Promise<GitRunner | null> | null = null
export function meetingGitRunner(checkout?: CheckoutContext): Promise<GitRunner | null> {
  const runner = (executable: NonNullable<Awaited<ReturnType<typeof resolveGitExecutable>>>) =>
    new GitRunner({ gitPath: executable.path, gitVersion: executable.version, hooksDirectory: join(app.getPath('userData'), 'git-no-hooks') })
  // An automation launch needs a fresh, cancellable probe with a specific failure reason.
  if (checkout) return resolveCheckoutGit({}, checkout.signal).then(runner)
  meetingRunner ??= resolveGitExecutable().then(executable => executable?.supported ? runner(executable) : null)
  // Git installed later is found on the next try.
  void meetingRunner.then((runner) => { if (!runner) meetingRunner = null })
  return meetingRunner
}



export const state: DesktopState = {
  desktopVersion: 'unknown',
  resolution: null,
  profiles: [],
  activeProfileId: null,
  tabs: [],
  activeTabId: null,
  maxSessionTabs: DEFAULT_MAX_SESSION_TABS,
  recentLogs: [],
  error: null,
}

export function rendererPath(file: string): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'renderer', file)
}

export function preloadPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'preload', 'preload.cjs')
}

export function settingsPreloadPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'preload', 'settings-preload.cjs')
}

// Tab ids (`tab-1`, `tab-2`, …) reset to 1 every launch, so scoping session
// logs under a per-launch directory keeps a later launch from silently
// appending to — and exposing — a previous launch's transcript at the same
// filename.
export const launchId = randomUUID()

export function writeAppLog(line: string): Promise<void> {
  const operation = appLogWriteQueue.then(() => appendBoundedLog(
    appLogPath(),
    `${new Date().toISOString()} ${line}\n`,
  ))
  appLogWriteQueue = operation.catch(() => undefined)
  return appLogWriteQueue
}

export const sessionLogs: SessionLogs = new SessionLogs(sessionLogPath)

configureWindowsProcessWatchdogReporter((message) => void writeAppLog(message))

export let deliveryJournal: WorkflowDeliveries | null = null
export let deliveryError: string | null = null
export function setDeliveryError(value: typeof deliveryError): typeof deliveryError { return deliveryError = value }
export let workflowStore: WorkflowStore | null = null
export function setWorkflowStore(value: typeof workflowStore): typeof workflowStore { return workflowStore = value }
export let workflowError: string | null = null
export function setWorkflowError(value: typeof workflowError): typeof workflowError { return workflowError = value }
export let workflowNotice: string | null = null
export function setWorkflowNotice(value: typeof workflowNotice): typeof workflowNotice { return workflowNotice = value }
export const taskWarnings: TaskWarnings = new TaskWarnings(message => { void writeAppLog(message) })

export let followups: WorkflowFollowups | null = null
export function setFollowups(value: typeof followups): typeof followups { return followups = value }
export let followupError: string | null = null
export function setFollowupError(value: typeof followupError): typeof followupError { return followupError = value }
/** The PR loops' checked GitHub writes and their receipts (pr-loop-posts.ts); opened with follow-ups. */
export let prPosts: PrLoopPosts | null = null
export let prPostsError: string | null = null
let prPostTimer: NodeJS.Timeout | null = null
export let automations:WorkflowAutomations|null=null
export function setAutomations(value: typeof automations): typeof automations { return automations = value }
export let automationError:string|null=null
export function setAutomationError(value: typeof automationError): typeof automationError { return automationError = value }

export const automationCloses: AutomationSessionCloses = new AutomationSessionCloses()
export const deliveryTiming = process.env.COPILOT_DESKTOP_DELIVERY_TIMING === '1'
  ? new DeliveryTiming(() => join(app.getPath('userData'), 'delivery-timing'), id => {
    if (!automationCloses.ownsDelivery(id)) return
    const tab = tabsState.tabs.find(candidate => candidate.id === id && candidate.issueDelivery)
    const path = tab?.wslWorktree?.path ?? tab?.launchWorktreePath
    return path ? basename(path) : undefined
  })
  : undefined


export async function prepareIssueSkills(cli: SessionCli) {
  if (!shouldProvisionCliSkills(cli)) throw new Error('Delivery skills unavailable')
  await provisionPrWorkflowSkillsForCli(cli, bundledPrWorkflows().tools)
}



export async function linuxProof(tab:DesktopSessionTab,session:PtySession,pr?:Pick<import('./workflow-github.js').GithubSnapshot,'repository'|'branch'|'head'>) {
  const profile = linuxTabProfile(tab,session)
  if (!profile?.wsl || !await distributionRunning(profile.wsl)) throw new Error('Start the original WSL distribution and open this Copilot session.')
  const client = await wslSessionClient(profile,tab.wslWorktree?.path,tab.id)
  if (pr && !await client.call({op:'workflow-checkout',repository:pr.repository,branch:pr.branch,head:pr.head}))
    throw new Error('Open a clean, trusted Linux checkout at the current PR head.')
  const proof = await client.call({op:'workflow-observe',sessionId:tab.lastSessionId!,launch:wslLaunchIds.get(session)!})
  const current = linuxTabProfile(tab,session)
  if (!proof || !current?.wsl || wslKey(current.wsl)!==wslKey(profile.wsl)) throw new Error('Could not verify the Linux conversation. Check the session and retry.')
  return proof
}

export let startupConfigPending=false
export let legacyTabSanitizationUnflushed=false
export function setLegacyTabSanitizationUnflushed(value: typeof legacyTabSanitizationUnflushed): typeof legacyTabSanitizationUnflushed { return legacyTabSanitizationUnflushed = value }
export let configRecoveryHold=false
export function setConfigRecoveryHold(value: typeof configRecoveryHold): typeof configRecoveryHold { return configRecoveryHold = value }
export let reservations:ReviewReservations|null=null
export function setReservations(value: typeof reservations): typeof reservations { return reservations = value }

export const tieredReviews: TieredReviews = new TieredReviews(plan => reviewerCapacityError(plan.concurrency, plan.reviewers.length), () => broadcastState())

/**
 * Review a PR (docs/pr-loops-plan.md, Phases 2-3): the person's consent, a same-repository PR by the person's own account,
 * a project whose origin is that repository, the desktop's own clone at the PR head, a sandboxed session there with the
 * first review as its first prompt, and then the review loop.
 */
export const githubPollBudget: GithubPollBudget=new GithubPollBudget()
export let linuxReviews:LinuxReviewJobs|undefined
export function setLinuxReviews(value: typeof linuxReviews): typeof linuxReviews { return linuxReviews = value }

export let reviewQueue:PrReviewQueue|null=null
let reviewQueueTimer:NodeJS.Timeout|null=null
export async function openReviewQueue():Promise<PrReviewQueue>{
  if(!reviewQueue)reviewQueue=new PrReviewQueue(join(app.getPath('userData'),QUEUE_FILE),{candidates:reviewCandidates,start:(url,profileId,owner,current)=>startPrReview(url,profileId,owner,current).then(()=>{}),
      paused:profileId=>workflowsPaused(profileId) || githubPollBudget.limited(),
      ruleReviews:ruleReviewsNewPulls,exists:profileId=>desktopConfig.profiles.some(profile=>profile.id===profileId)})
  // Every caller waits for the one read of the file, also a second one that comes while the first still reads.
  await reviewQueue.load()
  if(!reviewQueueTimer){reviewQueueTimer=setInterval(()=>{if(shuttingDown())return;void reviewQueue?.tick().then(()=>broadcastState()).catch(()=>{})},30_000);reviewQueueTimer.unref()}
  return reviewQueue
}
export async function ensurePrLoopPosts():Promise<PrLoopPosts>{
  if(prPosts)return prPosts
  const api=await githubCliApi(app.getPath('userData'))
  const write=await githubCliWrite(app.getPath('userData'))
  if(shuttingDown())throw new Error('Desktop is closing')
  if(!prPosts){
    try{prPosts=new PrLoopPosts(join(app.getPath('userData'),'pr-loop-posts.sqlite'),{api,write});prPostsError=null}
    catch(error){prPostsError='PR loops are unavailable: their reply records could not be opened. Task follow-ups still work; restart Desktop to try again.';void writeAppLog('PR loop receipts could not be opened').catch(()=>{});throw error}
  }
  if(!prPostTimer){prPostTimer=setInterval(()=>{void prPosts?.reconcile().then(()=>{tempReviewers.wakeAll();broadcastState()}).catch(()=>{});void sweepReviewerAreas().catch(()=>{});void reportEndedReviews().catch(()=>{})},60_000);prPostTimer.unref()}
  return prPosts
}

export const workflowResources: WorkflowResources=new WorkflowResources(async path=>{
  try{return (await stat(path)).isDirectory()}catch(error){return ['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code??'')?false:null}
},()=>broadcastState())
export let workflowAttentionReady=false
export const workflowNotifications: WorkflowNotifications=new WorkflowNotifications((item:AttentionItem)=>!sessionIsFocused(item.tabId),notice=>showNotification(notice.title,notice.body,()=>{
  const item=notice.items.length===1?notice.items[0]:undefined
  if(item?.recovery){restoreMainWindow();workflowNotice=item.recovery;broadcastState()}
  else if(item?.reviewUrl){
    restoreMainWindow()
    void openWorkflowUrl(item.reviewUrl).catch(()=>{workflowNotice='The PR could not be opened. Check Tasks.';broadcastState()})
  }
  else if(item?.sessionId){restoreMainWindow();void openSessionFromHistory(item.sessionId).catch(()=>{workflowNotice='The task session could not be opened. Its task record is retained.';broadcastState()})}
  else if(item&&tabsState.tabs.some(tab=>tab.id===item.tabId))activateSessionTab(item.tabId)
  else restoreMainWindow()
}))


let lastReviewerUsage: string | undefined

function updateReviewerUsage(): void {
  // Sample completions even when Settings is closed. Contact changes need updates at unchanged counts.
  const usage = reviewerUsage()
  if (settingsWindow && !settingsWindow.isDestroyed() && settingsWindow.webContents.getURL() === settingsUrl()) {
    const key = JSON.stringify(usage)
    if (key !== lastReviewerUsage) settingsWindow.webContents.send('desktop-settings:reviewer-usage', usage)
    lastReviewerUsage = key
  } else lastReviewerUsage = undefined
}

export function broadcastState(): void {
  // A periodic notification must not expose a partially reloaded tab list. Migration publishes once it unlocks.
  if (migrationService?.exclusive) return
  automations?.reviewerCapacityChanged()
  activeFocusedPeekTabId()
  for (const preview of terminalPullRequests.values()) if (!preview.current()) preview.controller.abort()
  const { main } = visibleSessionTabs(tabsState)
  if (main && !main.tempReviewer && !main.reviewer && !sessionWindows.has(main.id)) lastDockedToolSession.set(main.workspaceProfileId, main.id)
  projectToolService?.refreshConnections()
  const windowData = sessionWindowData()
  const shared=snapshot(undefined, windowData)
  updateReviewerUsage()
  // Desktop notifications include background seats hosted in any window.
  if (workflowAttentionReady) workflowNotifications.update(attentionItems({ ...shared, tabs: windowData.tabs }), desktopConfig.notifications)
  const window = mainWindow
  if (window && !window.isDestroyed() && isLauncherShellUrl(window.webContents.getURL(), shellUrl())) {
    window.webContents.send('desktop:state-changed', shared)
  }
  for (const [tabId, popout] of sessionWindows) {
    if (popout.isDestroyed()) continue
    // The native caption can change while the shell is still loading.
    popout.setTitle(sessionWindowTitle(state.tabs.find(tab => tab.id === tabId)))
    if (isLauncherShellUrl(popout.webContents.getURL(), shellUrl())) {
      popout.webContents.send('desktop:state-changed', { ...shared, windowSessionId: tabId, ...sessionWindowChatState(tabId, windowData) })
    }
  }
  notifyToolWindows()
  // Refresh open windows when the next finished item leaves the strip, even if nothing else happens until then.
  const deadlines = [meetingHub.nextForgetAt(), stripRetention.nextGroupDeadline(windowData.reviewerGroups, (id) => meetingHub.has(id))]
    .filter((deadline): deadline is number => deadline !== null)
  stripRetention.arm(deadlines.length ? Math.min(...deadlines) : null, () => broadcastState())
}

export let modeTransition = Promise.resolve()
export function setModeTransition(value: typeof modeTransition): typeof modeTransition { return modeTransition = value }

/**
 * `change`, when given, runs when this write's turn comes, right before the config is copied, and
 * `onFailure` undoes it before the next queued write copies the config: a change that fails to save
 * is never written by another write.
 */
export async function persistConfig(change?: () => void, onFailure?: () => void, whenBlocked: 'reject' | 'memory' = 'reject'): Promise<void> {
  let started = false
  const { operation, queue } = queueConfigWrite(
    configWriteQueue,
    async () => {
      if (configWritesBlocked) {
        if (whenBlocked === 'memory') change?.()
        else if (change) throw new Error(settingsWarning ?? 'Desktop settings are read-only until recovery is complete.')
        return
      }
      started = true
      change?.()
      const nextConfig = structuredClone(desktopConfig)
      if (!pendingFallbackExclusiveCreate) {
        // Every writer passes this gate until a verified upgrade actually reaches disk.
        try {
          await writeDesktopConfig(configPath(), nextConfig, workspaceUpgradeSource)
          setWorkspaceUpgradeSource(undefined)
          settingsWarning = undefined
        } catch (error) {
          if (error instanceof WorkspaceSourceChangedError) {
            configWritesBlocked = true
            settingsWarning = 'Desktop settings changed on disk. Restart to load the restored settings.'
          } else if (workspaceUpgradeSource) {
            settingsWarning = 'Could not back up and upgrade workspace settings. Desktop will retry on the next save.'
          }
          throw error
        }
        legacyTabSanitizationUnflushed = false
        return
      }
      try {
        await writeDesktopConfigExclusive(configPath(), nextConfig)
        pendingFallbackExclusiveCreate = false
        legacyTabSanitizationUnflushed = false
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          pendingFallbackExclusiveCreate = false
          configWritesBlocked = true
          throw new FallbackDestinationChangedError('desktop.json was created before fallback settings were written')
        }
        throw error
      }
    },
    () => { if (started) onFailure?.() },
  )
  configWriteQueue = queue
  await operation
}

/** Copies the open tabs into their profiles' saved tabs, ready for the next config write. */
export function writeProfileTabsIntoConfig(): void {
  const rawActive = tabsState.tabs.find((tab) => tab.id === tabsState.activeTabId)
  const activeForPersist = rawActive?.tempReviewer
    ? (visibleSessionTabs(tabsState).main?.id ?? null)
    : rawActive?.reviewer
      ? (tabsState.tabs.find((tab) => tab.workspaceProfileId === rawActive.workspaceProfileId && !tab.remote && !tab.tempReviewer && !tab.reviewer)?.id ?? null)
      : tabsState.activeTabId
  const activeWorkspaceForPersist = tabsState.tabs.find((tab) => tab.id === activeForPersist)?.workspaceProfileId
  for (const profile of desktopConfig.profiles) {
    if (!profilesWithSessionTabs.has(profile.id)) continue
    const focusedTabId = activeWorkspaceForPersist === profile.id ? activeForPersist : lastFocusedWorkspaceTab.get(profile.id)
    profile.tabs = tabsState.tabs
      .filter((tab) => tab.workspaceProfileId === profile.id && !tab.remote && !tab.tempReviewer && !tab.reviewer && (profile.wsl || !tab.lastSessionId || !knownReviewerSessionIds.has(tab.lastSessionId)))
      .map((tab) => {
        const parent = tabsState.tabs.find(candidate => candidate.id === tab.sideParentTabId)
        return {
          title: tab.title,
          lastSessionId: tab.lastSessionId,
          ...(!tab.sideChat ? { catalogId: desktopCatalogId(tab), lastActivityAt: tab.lastActivityAt } : {}),
          ...(tab.cli ? { cli: tab.cli } : {}),
          ...(tab.cli && tab.otherCliConfig && Object.keys(tab.otherCliConfig).length > 0 ? { otherCliConfig: tab.otherCliConfig } : {}),
          ...(tab.launchWorktree !== undefined ? { launchWorktree: tab.launchWorktree } : {}),
          ...(tab.launchWorktreePath ? { launchWorktreePath: tab.launchWorktreePath } : {}),
          ...(tab.ownsLaunchWorktree ? { ownsLaunchWorktree: true as const, issueDelivery: tab.issueDelivery } : {}),
          ...(profile.wsl && tab.wslWorktree ? { wslWorktree: tab.wslWorktree, ...(tab.issueDelivery ? {issueDelivery:true} : {}) } : {}),
          ...(profile.wsl && tab.wslWorktree && tab.wslWorktreeOwner ? { wslWorktreeOwner: tab.wslWorktreeOwner } : {}),
          ...(tab.invalidWslWorktree ? { invalidWslWorktree: true as const } : {}),
          ...(tab.requireStoredWslSession ? { requireStoredWslSession: true as const } : {}),
          ...(tab.privateOverrides ? { privateOverrides: true as const } : {}),
          ...(tab.autoTitle !== undefined ? { autoTitle: tab.autoTitle } : {}),
          ...(tab.renamePending && !generatedRenames.has(tab.id) ? { renamePending: true as const } : {}),
          ...(tab.withholdAutoStart ? { withholdAutoStart: true as const } : {}),
          ...(switchRecipients.has(tab.id) ? { switched: true as const } : {}),
          ...(unverifiedSwitchSources.get(tab.id) === tab.lastSessionId ? { unverifiedDiscovery: true as const } : {}),
          ...(tab.moveOnResume ? { moveOnResume: true as const } : {}),
          ...(tab.id === focusedTabId ? { active: true as const } : {}),
          ...(tab.browserProfileId ? { browserProfileId: tab.browserProfileId } : {}),
          ...(tab.sessionPermissionPreset ? { sessionPermissionPreset: tab.sessionPermissionPreset } : {}),
          ...(tab.lastSessionId && tab.sessionPermissionMode && !tab.sideChat
            ? { sessionPermissionMode: tab.sessionPermissionMode }
            : {}),
          ...(tab.sideChat ? { sideChat: true as const } : {}),
          ...(parent?.lastSessionId ? { sideParentSessionId: parent.lastSessionId }
            : parent?.browserProfileId ? { sideParentBrowserProfileId: parent.browserProfileId } : {}),
          ...(tab.sideChat && tab.sideForkSourceId ? { sideForkSourceId: tab.sideForkSourceId } : {}),
        }
      })
    // A newly focused tab supersedes the old selection. Leave the pending objects intact
    // so restoration can drain them by identity and a failed launch can restore their focus.
    const pending = unrestoredProfileTabs.get(profile.id)
    if (pending) {
      const focused = profile.tabs.some(tab => tab.active)
      for (const saved of pending) {
        if (focused && saved.active) {
          // Sessions may assign a legacy tab its first catalog ID after this write.
          // Establish it before copying so a summary stays attached across restarts.
          if (!saved.sideChat) desktopCatalogId(saved)
          const { active, ...remaining } = saved
          profile.tabs.push(remaining)
        } else profile.tabs.push(saved)
      }
    }
  }
}

/**
 * Copilot stores a session started without `--name` only once it gets its first prompt, so a tab that was opened and
 * never used has an id Copilot does not know, and resuming it would fail. Such a tab starts fresh under the same id.
 */
export async function copilotSessionStored(sessionId: string): Promise<boolean> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) return true
  try { await access(join(copilotSessionRoot(process.env), sessionId, 'events.jsonl')); return true } catch { return false }
}

/**
 * Resolves a profile's current settings (permission preset, launch config,
 * provider config, credentials) into everything a `PtySession` spawn needs
 * *except* the parts that depend on whether the launch is actually starting
 * fresh or resuming a conversation — see finalizeSessionArgs() for those.
 * Shared by session creation and restart. Callers pass a profile snapshot
 * whose permission is the session-owned value; profile edits only affect new
 * sessions.
 */
export async function buildSessionSpawnPlan(
  profile: WorkspaceProfile,
  resumeMode: ResumeMode,
  restoreLastSessionId: string | null,
  attachmentPaths: string[],
  connectSessionId: string | null,
  sessionTitle: string,
  reviewerCheckout?: string,
): Promise<SessionSpawnPlan> {
  // The program is being replaced: a session started now would run a half-written install, or keep its files in use.
  if (copilotBeingReplaced) throw new Error(COPILOT_MAINTENANCE_BLOCKS_SESSIONS)
  await refreshCopilotResolutionIfChanged()
  // A tab started right after launch would otherwise be validated against empty capabilities while the startup
  // probe is still running, and be refused for a launch option the CLI does support.
  await capabilityProbe?.promise
  const resolution = state.resolution
  if (!resolution || resolution.version === null) {
    throw new Error('The copilot CLI is not available. Resolve it from the diagnostics screen first.')
  }
  if (connectSessionId && !copilotCapabilities.remoteSessions) {
    throw new Error('This Copilot CLI version does not support remote sessions; update it from Settings')
  }
  // Best-guess freshSession, so an unsupported launch option surfaces here,
  // before the existing process is touched, in the overwhelmingly common
  // case where the final freshSession (decided in finalizeSessionArgs, once
  // the true resume id is known) agrees with this guess.
  const likelyFreshSession = !connectSessionId
    && (resumeMode === 'new' || (resumeMode === 'auto-resume' && buildResumeArgs({ mode: resumeMode, lastSessionId: restoreLastSessionId }).length === 0))
  // A connected session takes no permission flags. For the others, Restricted mode must not start on a guess: ask the
  // CLI once more, then refuse, here, before a restart has stopped the tab's process. This comes before the launch
  // options are checked, which refuse a failed probe too, so a probe that only failed at startup can recover for both.
  if (!connectSessionId && profile.permissionPreset === 'read-only' && copilotCapabilities.probeFailed) {
    await recheckCopilotCapabilities()
    if (state.resolution !== resolution) throw new Error('The copilot CLI changed while the session was starting. Try again.')
  }
  // What was checked here is what the session is started with: a probe that finishes during the awaits below must not
  // change the flags after a restart has stopped the old process.
  const permissionCapabilities: PermissionCapabilities = { toolAllowlist: copilotCapabilities.toolAllowlist, probeFailed: copilotCapabilities.probeFailed }
  if (!connectSessionId) assertPermissionPresetSupported(profile.permissionPreset, permissionCapabilities)
  validatedLaunchArgs(profile.launch, connectSessionId, likelyFreshSession)
  const vaultEnvironment = credentialStore ? await credentialStore.resolveEnvironment() : {}
  const inheritedEnvironment = { ...process.env, ...vaultEnvironment }
  const configuredEnvironment = providerEnvironment(desktopConfig.provider, inheritedEnvironment)
  const environment = withCopilotPathAdditions(
    { ...inheritedEnvironment, ...configuredEnvironment },
    resolution.pathAdditions,
  )
  if (!connectSessionId && shouldProvisionCliSkills('copilot', environment as NodeJS.ProcessEnv)) {
    await provisionPrWorkflowSkillsForCli('copilot', bundledPrWorkflows().tools, environment as NodeJS.ProcessEnv).then(() => {
      skillProvisioningFailed.delete('copilot')
    }, async (error) => {
      skillProvisioningFailed.set('copilot', String(error))
      await writeAppLog(`Could not provision PR workflow skills for Copilot CLI: ${String(error)}`).catch(() => {})
    })
  }
  return {
    file: resolution.command,
    cliVersion: resolution.version,
    cwd: reviewerCheckout ?? localFolder(profile),
    env: environment as NodeJS.ProcessEnv,
    prefixArgs: resolution.prefixArgs,
    attachmentPaths,
    launch: profile.launch,
    permissionPreset: profile.permissionPreset,
    permissionCapabilities,
    // This must receive the full environment that PtySession will pass to
    // Copilot, not only provider/vault overrides. Ambient credentials also
    // reach Copilot through PtySession's process.env merge and must be named
    // here so they are withheld from shell commands and MCP servers.
    secretArgs: secretEnvArgs(environment),
    connectSessionId,
    sessionTitle,
  }
}

/** A dormant tab runs nowhere yet, but its session will resume in the folder it started in: read from the stored
 * `session.start` record so the sidebar, Git panel and worktree cleanup know it before the tab is first shown. */
export async function applyDormantSessionCwd(id: string, sessionId: string): Promise<void> {
  if (!isValidSessionId(sessionId)) return
  const start = await readSessionStart(join(copilotSessionRoot(process.env), sessionId, 'events.jsonl'))
  const tab = tabsState.tabs.find((candidate) => candidate.id === id)
  if (!start?.cwd || tab?.status !== 'dormant') return
  // The folder alone is enough to keep a worktree it resumes in; the worktree chip is extra.
  const { worktree } = await sessionWorktreeIn(desktopConfig.profiles.find((candidate) => candidate.id === tab.workspaceProfileId), start.cwd)
    .catch(() => ({ worktree: null }))
  // Woken meanwhile: the running session reports its own folder.
  if (tabsState.tabs.find((candidate) => candidate.id === id)?.status !== 'dormant') return
  tabsState = { ...tabsState, tabs: tabsState.tabs.map((candidate) => candidate.id === id ? { ...candidate, sessionCwd: start.cwd, worktree } : candidate) }
  linkTaskContext(id)
  syncTabState()
  broadcastState()
}

/** How long one fan-out session gets to report where it runs before the fan-out stops (tests shorten it). */
export const FAN_OUT_WAIT_MS = Number(process.env.DESKTOP_FAN_OUT_WAIT_MS) > 0 ? Number(process.env.DESKTOP_FAN_OUT_WAIT_MS) : 90_000


export function bundledPrWorkflows(): { tools: string; state: string } {
  const devRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
  const appPathCandidate = join(app.getAppPath(), 'resources', 'pr-workflows')
  const tools = app.isPackaged
    ? join(process.resourcesPath, 'pr-workflows')
    : existsSync(appPathCandidate)
      ? appPathCandidate
      : join(devRoot, 'resources', 'pr-workflows')
  return { tools, state: join(app.getPath('userData'), 'pr-workflow-state') }
}

export function wslWorkflows() {
  return { tools: bundledPrWorkflows().tools, explicitOnly: isScriptedDevLaunch() }
}


export let quitAfterCodexUpdate = false
export const codexStartupUpdateAbort: AbortController = new AbortController()
export const otherCliResolution = createOtherCliCache(async (cli, fresh) => {
  if (cli === 'codex') await codexStartupUpdate
  return resolveAgentCli(cli, { fresh })
})

export const modelCatalogs: ModelCatalogCache = new ModelCatalogCache()

export function getModelCatalog(cli: SessionCli, reload = false): Promise<CliModelOption[]> {
  const provider = desktopConfig.provider
  const providerKey = cli === 'copilot' ? JSON.stringify(provider) : ''
  return modelCatalogs.get(cli, providerKey, reload, load)

  async function load(): Promise<CliModelOption[]> {
    const models = cli === 'copilot'
      ? await loadCopilot()
      : await readOtherCliModelCatalog(await otherCliResolution(cli, reload), withNativeCliUpdatePreference(cli, desktopConfig, process.env))
    return [...new Map(models.map((model) => [model.id, model])).values()]
  }

  async function loadCopilot(): Promise<CliModelOption[]> {
    const resolution = (!reload && state.resolution) || (await probeCopilotResolution()).resolution
    const inherited = { ...process.env, ...await credentialStore?.resolveEnvironment() }
    return readCopilotModelCatalog(resolution, { ...inherited, ...providerEnvironment(provider, inherited) })
  }
}



/**
 * Found again for each launch, never from the minute-long cache: a CLI updated in place a moment ago would otherwise
 * start as the new version while the tab records, and reads launch flags for, the old one. The fresh look is kept.
 */
export async function otherCliLaunchResolution(cli: OtherCli): Promise<AgentCliResolution> {
  const resolution = await otherCliResolution(cli, true)
  if (resolution.version !== null) {
    const prWorkflows = bundledPrWorkflows()
    await mkdir(prWorkflows.state, { recursive: true, mode: 0o700 }).catch(() => {})
    if (shouldProvisionCliSkills(cli, process.env)) {
      await provisionPrWorkflowSkillsForCli(cli, prWorkflows.tools, process.env).then(() => {
        skillProvisioningFailed.delete(cli)
      }, async (error) => {
        skillProvisioningFailed.set(cli, String(error))
        await writeAppLog(`Could not provision PR workflow skills for ${sessionCliLabel(cli)}: ${String(error)}`).catch(() => {})
      })
    }
    if (cli === 'antigravity') {
      const url = guestMcp.url()
      if (url !== null) {
        await configureAntigravityMeetingMcp(url).catch(async (error) => {
          await writeAppLog(`Could not configure Antigravity's meeting tools: ${String(error)}`).catch(() => {})
        })
      }
    }
  }
  return resolution
}

export function meetingTabTag(tabId: string): string {
  for (const [tag, owner] of meetingTabTags) if (owner === tabId) return tag
  const tag = newMeetingTabTag()
  meetingTabTags.set(tag, tabId)
  return tag
}

/**
 * Flags that point a Claude Code or Codex tab at the meeting tools by its tagged address. They name the server the setup
 * guide names, so they take the place of the person's own entry for this process only. Antigravity reads one shared file.
 */
export async function otherCliMeetingArgs(cli: OtherCli, tag: string, resolution: AgentCliResolution, cwd: string, issueDelivery = false): Promise<string[]> {
  const url = guestMcp.url()
  if (url === null) return []
  const tagged = `${url}?tab=${tag}`
  if (cli === 'codex') {
    // Codex reads a value that is not TOML as a string, so the address needs no quotes for Windows to mangle. The
    // override merges into the person's own entry, which may be one Codex cannot take a `url` with (a stdio server):
    // then the tab keeps that entry and starts as before, only without the meeting shown on it.
    const override = ['-c', `mcp_servers.${GUEST_MCP_SERVER_NAME}.url=${tagged}`]
    if (await codexAcceptsMcpOverride(resolution, override, GUEST_MCP_SERVER_NAME, cwd, issueDelivery ? { requiredMeetingUrl: tagged } : {})) return override
    await writeAppLog(`Codex's own ${GUEST_MCP_SERVER_NAME} entry cannot take the desktop's address; the tab keeps it.`).catch(() => {})
    return []
  }
  if (cli !== 'claude') return []
  try {
    // A file, not inline JSON: a Windows command line can mangle the quotes on the way to a shim.
    const folder = meetingTabTagsFolder()
    await mkdir(folder, { recursive: true })
    const file = join(folder, `${tag}.json`)
    await writeFile(file, JSON.stringify({ mcpServers: { [GUEST_MCP_SERVER_NAME]: { type: 'http', url: tagged } } }), 'utf8')
    return ['--mcp-config', file]
  } catch (error) {
    await writeAppLog(`Could not give a Claude Code tab its meeting tools address: ${String(error)}`).catch(() => {})
    return []
  }
}

export function otherCliHelp(resolution: AgentCliResolution): Promise<string | null> {
  const key = [resolution.command, ...resolution.prefixArgs, resolution.version ?? ''].join('\0')
  const known = otherCliHelps.get(key)
  if (known) return known
  const help = agentCliHelp(resolution)
  otherCliHelps.set(key, help)
  void help.then((text) => { if (text === null && otherCliHelps.get(key) === help) otherCliHelps.delete(key) })
  return help
}

export const sessionFolderChecks: ReplacementChecks = {
  isDirectory: async (path) => { try { return (await stat(path)).isDirectory() } catch { return false } },
  linkedWorktree: (projectPath, path) => resolveLinkedWorktree(projectPath, path),
  worktreeIssue: async (path) => (await inspectSessionWorktree(path, () => true).catch(() => null))?.issue ?? null,
  sameFolder: sameFolderOnDisk,
}

registerWslFileIpc()




/**
 * Types a task the desktop composed into the session and presses Enter, at the same safe moment as `/rename`: idle, nothing
 * typed in the prompt box and no key pressed just now. Keys pressed meanwhile are held back, then passed on in order. When
 * that moment is not now the answer is `busy`, and the renderer pastes the task for the person to send.
 */
export function scheduleTaskEnter(action:()=>void):void {setTimeout(action,300)}

export const meetingWrites: MeetingWrites = new MeetingWrites(
  (id, path, text) => writeMeetingFile(meetingRoot(), id, path, text),
  id => {
    void writeAppLog(`A meeting ${id} file could not be saved. Desktop will retry.`).catch(() => {})
    if (!quittingAllSessions) scheduleMeetingPump()
  },
)
/** A one-time Desktop confirmation for a follow-up from a native meeting's agreed close. */
export const followUpConfirmations: FollowUpMeetingConfirmations = new FollowUpMeetingConfirmations()


export let projectSchedules: ProjectSchedules | undefined
export function setProjectSchedules(value: typeof projectSchedules): typeof projectSchedules { return projectSchedules = value }
export let projectScheduleError: string | undefined
export function setProjectScheduleError(value: typeof projectScheduleError): typeof projectScheduleError { return projectScheduleError = value }
export let projectScheduleTimer: NodeJS.Timeout | undefined

registerProjectScheduleIpc()

export let scheduleStore: WorkflowSchedules | null = null
export function setScheduleStore(value: typeof scheduleStore): typeof scheduleStore { return scheduleStore = value }
export let scheduleError: string | null = null
export function setScheduleError(value: typeof scheduleError): typeof scheduleError { return scheduleError = value }
let desktopSendTimer: NodeJS.Timeout | null = null







export let desktopSendsStartedAt = 0


/** Once saved tabs and meetings are restored: from now on a due prompt finds its session if it is there. */
function startDesktopSendTimer(): void {
  desktopSendsStartedAt = Date.now()
  desktopSendTimer ??= setInterval(desktopSendTick, 1_000)
  desktopSendTimer.unref?.()
}




export const meetingOutbox: MeetingOutbox = new MeetingOutbox({
  deliveryBlocked: delivery => meetingWrites.blocked(delivery.meetingId),
  settled:(tabId,delivery)=>{
    if(meetingHub.superseded(tabId,delivery))return true
    if(delivery.kind==='add-dir'||!deliveryJournal||deliveryError)return false
    const sessionId=tabsState.tabs.find(t=>t.id===tabId)?.lastSessionId
    if(!sessionId)return false
    try{
      const item=journalMeetingDelivery(deliveryJournal,sessionId,delivery,broadcastState)
      if(meetingDeliveryNotices.delete(delivery.id??delivery.meetingId))broadcastState()
      if (item?.state === 'cancelled' && delivery.id) meetingHub.hostDeliveryDiscarded(tabId, delivery.meetingId, delivery.id)
      else if (item?.state === 'answered') meetingHub.hostDeliveryConfirmed(tabId, delivery)
      return item!==null&&['answered','cancelled'].includes(item.state)
    }catch(error){meetingDeliveryNotice(delivery,error);return false}
  },
  sendTask: (tabId, text,delivery) => {
    if(automaticTurns.has(tabId)||desktopSendTurns.has(tabId)||desktopSendsStarting.has(tabId)||workflowDestinationBlocked(tabsState.tabs.find(t=>t.id===tabId)?.lastSessionId??null))return {result:'busy',message:'A workflow handoff needs reconciliation.'}
    const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
    // Nothing is starting a stopped session, so waiting for it would never end.
    if (tab?.status === 'dormant' && !wakingTabs.has(tabId)) return { result: 'refused', message: 'This session is not running. Resume it first.' }
    // A session restored with its meeting is still starting: its messages wait instead of being dropped.
    if (tab && (tab.status === 'dormant' || tab.status === 'starting' || !meetingPromptShown(tabId))) return { result: 'busy', message: 'The session is starting.' }
    if(!deliveryJournal||deliveryError||!tab?.lastSessionId||workflowsPaused(tab.workspaceProfileId))return {result:'busy',message:'Meeting delivery is paused or unavailable.'}
    const session=managedTabs.get(tabId)?.session,sessionId=tab.lastSessionId
    if(!session)return {result:'busy',message:'The session is unavailable.'}
    const journal=deliveryJournal
    const chatDeliveryCurrent = (): boolean => !meetingHub.isChat(delivery.meetingId) || !meetingHub.superseded(tabId, delivery)
    try{
      const item=journalMeetingDelivery(journal,sessionId,delivery,broadcastState)
      if(!item||item.state!=='queued')return {result:'busy',message:'Inspect the meeting handoff in Handoffs.'}
      return sendSessionTask(tabId,delivery.text,false,{
        maximumChars:MAX_MEETING_POST_CHARS+MAX_MEETING_REPLY_CHARS*MAX_MEETING_PARTICIPANTS,
        beforePaste:()=>{
          if(!meetingPromptShown(tabId)||!journal.begin(item.id,()=>!shuttingDown()&&!workflowsPaused(tab.workspaceProfileId)&&meetingPromptShown(tabId)&&chatDeliveryCurrent()))return false
          meetingJournalTurns.set(tabId,{id:item.id,session,sessionId,meetingId:delivery.meetingId,deliveryId:delivery.id,stopping:false});return true
        },
        beforeEnter:()=>session.sessionBindingReady&&!shuttingDown()&&!workflowsPaused(tab.workspaceProfileId)&&meetingJournalTurns.get(tabId)?.stopping===false&&tabsState.tabs.find(t=>t.id===tabId)?.lastSessionId===sessionId&&chatDeliveryCurrent(),
        aborted:()=>{
          if(meetingJournalTurns.get(tabId)?.id!==item.id)return
          clearTimeout(meetingPromptChecks.get(tabId)); meetingPromptChecks.delete(tabId)
          endMeetingJournal(tabId,false)
          followUpConfirmations.wakeEnded(tabId,meetingOutbox.turnEnded(tabId))
          meetingReader(tabId).cancelExpectedDesktopPrompt()
          broadcastState()
          scheduleMeetingPump(0)
        },
      })
    }catch(error){endMeetingJournal(tabId,false);meetingReader(tabId).cancelExpectedDesktopPrompt();meetingDeliveryNotice(delivery,error);return {result:'busy',message:'This handoff is waiting; inspect Handoffs.'}}
  },
  sendCommand: (tabId, command) => {
    const allowed=():boolean=>!shuttingDown()&&!workflowsPaused(tabsState.tabs.find(t=>t.id===tabId)?.workspaceProfileId)
    return allowed()&&!automaticTurns.has(tabId)&&!workflowDestinationBlocked(tabsState.tabs.find(t=>t.id===tabId)?.lastSessionId??null)&&meetingPromptShown(tabId)&&sendSessionCommand(tabId,command,allowed)
  },
  sent: (tabId,delivery) => {
    const run=meetingJournalTurns.get(tabId)
    if(run)deliveryJournal?.submitted(run.id)
    const reader=meetingReader(tabId)
    reader.expectDesktopPrompt(delivery.text, delivery.id)
    if(run){run.promptsBefore=reader.desktopPromptCount;confirmMeetingPrompt(tabId,run.id,reader.desktopPromptCount)}
    broadcastState()
  },
  refused: (tabId, delivery, message) => {
    void writeAppLog(`Meeting ${delivery.meetingId} could not reach session ${tabId}: ${message}`).catch(() => {})
  },
  now: () => Date.now(),
  blockReason: meetingBlockReason,
})

export const meetingHub: MeetingHub = new MeetingHub(meetingRoot, {
  deliver: (tabId, delivery) => {
    if (GUEST_ID_PATTERN.test(tabId)) { deliverToGuest(tabId, delivery); return }
    meetingOutbox.enqueue(tabId, nativeLocalReviewDelivery(tabId, delivery))
    scheduleMeetingPump(0)
  },
  cancel: (meetingId, tabId) => {
    meetingOutbox.cancel(meetingId, tabId); guestMailbox.cancel(meetingId, tabId)
    const sessionId=tabId?tabsState.tabs.find(t=>t.id===tabId)?.lastSessionId:null
    for(const d of deliveryViews())if(d.scope===`meeting/${meetingId}`&&d.state==='queued'&&(!tabId||d.sessionId===sessionId))deliveryJournal?.discard(d.id)
  },
  write: (meetingId, path, text) => {
    meetingWrites.write(meetingId, path, text)
  },
  changed: () => {
    // Not while meetings are being restored one by one: a guest's meeting may simply not be back yet.
    if (guestsReady) guestMailbox.closeEnded((id) => meetingHub.isOpen(id))
    for (const [id, entries] of wslInvitations) {
      if (meetingHub.isOpen(id)) continue
      for (const invitation of entries.values()) invitation.fail('cancelled')
      wslInvitations.delete(id)
    }
    for (const [tabId, grant] of deliveryGrants) {
      if (Date.now() >= deliveryExpiresAt(grant)) deliveryGrants.delete(tabId)
      else if (grant.agreedPost === undefined && !meetingHub.isOpen(grant.meetingId)) {
        const post = meetingHub.agreedPost(grant.meetingId, tabId)
        if (post === null) deliveryGrants.delete(tabId)
        else grant.agreedPost = post
      }
    }
    followUpConfirmations.meetingChanged(Date.now(), (id) => meetingHub.isOpen(id), (id, tabId) => meetingHub.agreedPost(id, tabId))
    // Hidden reviewers the desktop started for a meeting end with it, however it closed.
    reapMeetingReviewers()
    broadcastState()
  },
  notify: (meetingId, message) => {
    void writeAppLog(message).catch(() => {})
    const meeting = meetingHub.views().find((view) => view.id === meetingId)
    if (meeting?.stage === 'paused' || meeting?.hostBlock) {
      if (workflowAttentionReady) workflowNotifications.update(attentionItems(), desktopConfig.notifications)
    }
    else showNotification('Copilot CLI Desktop', 'A review meeting finished. Open Desktop to review its result.')
  },
  sessionIdOf: (tabId) => {
    if (GUEST_ID_PATTERN.test(tabId)) return tabId
    const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
    return tab?.lastSessionId ?? managedTabs.get(tabId)?.session.lastSessionId ?? null
  },
  folderExists: (id) => existsSync(join(meetingRoot(), id)),
  // An outside agent that stopped polling would hold every round to its timeout; a Copilot tab is the person's to judge.
  // A hidden Copilot reviewer is not: nobody is looking at its tab, so it goes by the rule for the other hidden seats.
  dropsWhenSilent: (tabId) => GUEST_ID_PATTERN.test(tabId) || meetingCopilotSeatOf(tabId) !== null,
  dropped: (tabId, message) => {
    if (!GUEST_ID_PATTERN.test(tabId)) { onMeetingCopilotSeatSilent(tabId); return }
    guestMailbox.close(tabId, message)
    onMeetingReviewerSeatGone(tabId, 'The meeting took it out after two rounds without a reply.')
  },
  // A message typed and never confirmed has not asked that session anything either, as far as anyone can tell.
  undelivered: (tabId, meetingId, delivery) => {
    if (GUEST_ID_PATTERN.test(tabId)) return delivery !== undefined && guestMailbox.given(tabId)?.id !== delivery.id
    if (meetingOutbox.undelivered(tabId, meetingId) ||
      lostMeetingDeliveries().some((item) => item.tabId === tabId && item.meetingId === meetingId)) return true
    // A refused prompt can leave a queued journal row after the outbox dropped it.
    return delivery?.id !== undefined && deliveryViews().some((item) => item.state === 'queued' &&
      item.source === `meeting/${meetingId}/${delivery.id}`)
  },
  inTurn: (tabId, delivery) => delivery.id !== undefined && meetingOutbox.inTurn(tabId)?.id === delivery.id,
  canNudgePending: (tabId) => GUEST_ID_PATTERN.test(tabId),
  turnFailed: (meetingId, tabId, error, retrying) => {
    const title = tabsState.tabs.find((tab) => tab.id === tabId)?.title ?? 'A session'
    void writeAppLog(`Meeting ${meetingId}: the model failed in "${title}" (${tabId})${retrying ? '; its message goes in again' : '; no more tries'}: ${error}`).catch(() => {})
    if (!retrying && !(meetingHub.isCoWork(meetingId) && meetingHub.meetingOf(tabId)?.role === 'host')) {
      showNotification('Copilot CLI Desktop', `Meeting ${meetingId}: the model of "${title}" keeps failing, so it has not answered. ${error}`)
    }
  },
}, () => ({ meetingParticipantLimit: desktopConfig.meetingParticipantLimit, maxRounds: desktopConfig.meetingMaxRounds, roundTimeoutMinutes: desktopConfig.meetingRoundTimeoutMinutes, discussion: desktopConfig.meetingDiscussion, minorDeferralRounds: minorDeferralRounds(desktopConfig) }))

/** Guests are answered once saved meetings are restored; before that a guest's meeting may only look closed. */
export let guestsReady = false
export function setGuestsReady(value: typeof guestsReady): typeof guestsReady { return guestsReady = value }
let guestSeatsWrite: Promise<void> = Promise.resolve()
export let guestEndpointWrite: Promise<void> = Promise.resolve()
export function setGuestEndpointWrite(value: typeof guestEndpointWrite): typeof guestEndpointWrite { return guestEndpointWrite = value }
export const guestMailbox: GuestMailbox = new GuestMailbox(realMeetingTimers, () => {
  const text = guestMailbox.serialize()
  guestSeatsWrite = guestSeatsWrite.then(() => writeFileAtomic(join(guestRoot(), GUEST_SEATS_FILE), text))
    .catch((error) => writeAppLog(`Could not save meeting guests: ${String(error)}`).catch(() => {}))
  broadcastState()
}, (seat, delivery) => guestDeliveryText(seat, delivery, meetingHub.folderOf(delivery.meetingId), guestRoot()),
  (seatId, delivery) => !meetingHub.awaits(seatId, delivery))


export const guestDeps: GuestDeps = {
  ready: () => guestsReady,
  isOpen: (id) => meetingHub.isOpen(id),
  isCoWork: (id) => meetingHub.isCoWork(id),
  isChat: (id) => meetingHub.isChat(id),
  join: (seat, reserved = false) => {
    // A direct join by ID has just created its mailbox seat. Invitations secured their place earlier.
    if (!reserved) {
      const error = meetingPlaceError(meetingReviewerPlacesUsed(seat.meetingId) - 1, desktopConfig.meetingParticipantLimit)
      if (error) return error
    }
    // A hidden reviewer that takes the place of an earlier launch of its seat starts with the next round.
    const managed = meetingReviewers.seatByGuest(seat.id)
    const replacement = managed?.seat.replacement === true
    const taggedTabId = seat.desktopTag ? meetingTabTags.get(seat.desktopTag) : undefined
    const folder = meetingHub.isCoWork(seat.meetingId) && taggedTabId ? coWorkTabFolder(taggedTabId) : null
    const chatSeat = managed?.group.meetingId === seat.meetingId && managed.group.chat === true
    const title = chatSeat ? managed.seat.label : `${seat.name} (guest)`
    try { meetingHub.join({ tabId: seat.id, title, folder }, seat.meetingId, { reserved, role: seat.role, ...(replacement ? { nextRound: true } : {}), ...(chatSeat ? { chatSeat: true } : {}) }) }
    catch (error) { if (error instanceof MeetingError) return error.message; throw error }
    onMeetingReviewerJoined(seat.id)
    return null
  },
  onDesktopTag: (seat) => {
    if (!seat.meetingId || !meetingHub.isCoWork(seat.meetingId)) return
    const taggedTabId = seat.desktopTag ? meetingTabTags.get(seat.desktopTag) : undefined
    if (!taggedTabId) return
    if (seat.kind === 'host' && seat.folder !== null) return
    meetingHub.setPartyFolder(seat.id, coWorkTabFolder(taggedTabId))
  },
  leave: (seat) => { meetingHub.leave(seat.id); onMeetingReviewerSeatGone(seat.id, 'It left the meeting.') },
  turnCompleted: (seat, delivery, reply) => meetingHub.turnCompleted(seat.id, delivery, reply),
  material: async (id, name, round) => {
    const folder = meetingHub.folderOf(id)
    if (!folder) return null
    await meetingWrites.get(id)
    const paths = roundPaths(folder, round)
    return readFile(name === 'transcript' ? paths.transcript : paths[name], 'utf8').catch(() => null)
  },
  start: (seat, topic, post, changes, coWork) => {
    if (shuttingDown()) return { error: 'Desktop is closing.' }
    try { return { meetingId: meetingHub.start({ tabId: seat.id, title: guestHostTitle(seat), folder: seat.folder }, { topic, post, changes, coWork: coWork === true }).id } }
    catch (error) { if (error instanceof MeetingError) return { error: error.message }; throw error }
  },
  post: (seat, kind, text, changes, verifiedVote) => {
    try { return { ok: true, message: meetingHub.post(seat.id, kind, text, changes, verifiedVote) } }
    catch (error) { if (error instanceof MeetingError) return { ok: false, message: error.message }; throw error }
  },
  end: (seat) => {
    try { meetingHub.end(seat.id); return { ok: true, message: 'The meeting is closed.' } }
    catch (error) { if (error instanceof MeetingError) return { ok: false, message: error.message }; throw error }
  },
  status: (seat) => {
    const reviewers = seat.meetingId ? meetingReviewers.statusText(seat.meetingId) : ''
    return reviewers ? `${meetingStatus(seat.id)}\n${reviewers}` : meetingStatus(seat.id)
  },
  prepareReview: prepareMcpReview,
  startReviewers: (seat, desktopTag) => startMeetingReviewers({ meetingId: seat.meetingId, desktopTag, folder: seat.folder }),
  retryReviewer: (seat, seatId) => retryHostedReviewer(seat.id, seatId),
  waitingOn: (seat) => {
    const view = meetingHub.views().find((meeting) => meeting.id === seat.meetingId)
    return view ? meetingWaitingOn(view, seat.id) : null
  },
  reviewRound: (id) => {
    const group = meetingReviewers.forMeeting(id)
    const view = meetingHub.views().find(meeting => meeting.id === id)
    return group && view ? { group, view } : null
  },
  changes: async (seat, signal, local) => {
    const runner = await meetingGitRunner()
    if (!runner) throw new Error('Git is not available on this computer, so no changes can be attached.')
    return folderChanges(seat.folder!, { runner, trust: gitTrustStore(), ...(signal ? { signal } : {}) }, local)
  },
  nativeReader: (seat) => nativeReviewerSession(seat),
  approveChanges: (seat, wanted) => seat.folder === null ? Promise.resolve('denied' as const) : meetingGrants().attachChanges(seat.name, seat.folder, wanted),
  approveMaterial: (seat, wanted) => meetingGrants().readChanges(seat.name, seat.meetingId, wanted),
  canonicalFolder: (folder) => realPathNative(folder),
  checkFolder: async (folder) => {
    if (!isAbsolute(folder) || folder.length > 4096) return 'Pass your project folder as an absolute path.'
    // Checked before anything touches it: a network path would be opened by the stat below.
    if (!isLocalFilesystemPath(folder)) return `${folder} is not on this computer. Pass a local project folder.`
    if (!(await stat(folder).then((info) => info.isDirectory(), () => false))) return `${folder} is not a folder.`
    return null
  },
  prWakeOffer: (id, round) => tempReviewers.offerWake(id, round),
  prWakeLookup: (key) => tempReviewers.lookupWake(key),
  prReviewersStart: (options) => startTempReviewersMcp(options),
  prReviewersWait: (hostKey, desktopTag, waitSeconds, signal) => waitMcpTempReviewers(hostKey, desktopTag, waitSeconds, signal),
  prReviewersRound: (hostKey, desktopTag, options) => roundMcpTempReviewers(hostKey, desktopTag, options),
  prReviewersFinish: finishMcpTempReviewers,
}

/**
 * Copilot has no meeting tools. On Windows its own helper is the verified channel of a local review: a hidden Copilot
 * reviewer reads the snapshot page by page through it, and a Copilot tab hosts through a seat Desktop keeps for it.
 * The other systems' helper has neither command yet, so nothing there is told to use them.
 */
export const NATIVE_LOCAL_REVIEW = process.platform === 'win32'

/** Asked for every local review a Copilot tab hosts. A folder permission saved for ordinary meetings is not consulted. */
export const nativeHosts: NativeLocalHosts = new NativeLocalHosts(guestMailbox, guestDeps, {
  current: (tabId, owner) => !shuttingDown() && managedTabs.get(tabId)?.session === owner.session && (owner.session as PtySession).status === 'running'
    && tabsState.tabs.find((tab) => tab.id === tabId)?.lastSessionId === owner.sessionId,
  askSharing: async (_tab, _seat, _local, wanted, current) => wanted() && current(),
  startReviewers: (tabId, seat) => startMeetingReviewers({ meetingId: seat.meetingId, desktopTag: null, folder: null, hostTabId: tabId,
    ...(seat.folder ? { checkout: seat.folder } : {}), localReview: true }),
  changed: () => broadcastState(),
})

export const tempReviewers: TempReviewerRegistry = new TempReviewerRegistry(Date.now, deliveryTiming?.observe.bind(deliveryTiming))
export const meetingReviewers: MeetingReviewerRegistry = new MeetingReviewerRegistry()
export const stripRetention: StripRetention = new StripRetention()


export async function loadForgeEvidenceForGroup(
  group: Pick<TempReviewerGroup, 'origin' | 'prNumber' | 'prUrl' | 'repository' | 'projectPath'>,
  options: { metadataOnly?: boolean; liveBranchTips?: boolean; advancedFrom?: string } = {},
): Promise<{ supported: true; snapshot: ForgePullEvidenceSnapshot; advance?: TargetAdvance } | { supported: false }> {
  const linux = linuxPulls.get(group as TempReviewerGroup)
  if (linux) {
    // Only the Linux worker can inspect the Linux checkout, so its answer comes with the same read.
    const { snapshot, advance } = await refreshLinuxPull(linux, options.metadataOnly, options.liveBranchTips, options.advancedFrom)
    return { supported: true, snapshot, ...(advance ? { advance } : {}) }
  }
  const allowHttpOrigin = explicitHttpOriginFromGitOrigin(group.origin)
  let endpoint: ParsedForgeEndpoint | null = resolveTrustedForgeEndpoint({
    origin: group.origin,
    prNumber: group.prNumber,
    prUrl: group.prUrl,
    allowHttpOrigin,
  })
  if (!endpoint && process.env.COPILOT_DESKTOP_TEST_FORGE_EVIDENCE_FILE) {
    endpoint = {
      forge: 'gitea',
      httpOrigin: 'http://127.0.0.1',
      host: '127.0.0.1',
      hostname: '127.0.0.1',
      protocol: 'http',
      repoPath: group.repository || 'local/test',
      prNumber: group.prNumber ?? 1,
    }
  }
  if (!endpoint) return { supported: false }
  const runner = await meetingGitRunner().catch(() => null)
  const verifiedEndpoint = process.env.COPILOT_DESKTOP_TEST_FORGE_EVIDENCE_FILE
    ? { ...endpoint, forge: endpoint.forge === 'probe' ? 'gitea' as const : endpoint.forge }
    : await resolveVerifiedForgeKind({ endpoint, projectCwd: group.projectPath, runner })
  if (!verifiedEndpoint) return { supported: false }
  const snapshot = await fetchForgePullEvidence({
    ...options,
    endpoint: verifiedEndpoint,
    userDataDir: app.getPath('userData'),
    projectCwd: group.projectPath,
    runner,
  })
  return { supported: true, snapshot }
}


export let tempReviewerConsentChain: Promise<void> = Promise.resolve()
export function setTempReviewerConsentChain(value: typeof tempReviewerConsentChain): typeof tempReviewerConsentChain { return tempReviewerConsentChain = value }

// Hidden reviewers for a review meeting (docs/review-meeting-plan.md). The meeting is the hub's; this starts one hidden
// session per configured reviewer CLI, each with a meeting seat the desktop made for it, holds round 1 until each has
// joined or failed, and closes them when the meeting closes.





export const meetingControl: MeetingControlServer = new MeetingControlServer(handleMeetingCommand, {
  handle: async (token, command, fields, signal) => {
    const seat = guestMailbox.seatOf(token)
    if (!seat) return null
    // Every request says the guest is still there, which the meeting strip shows.
    try { return await handleGuestRequest(guestMailbox, guestDeps, seat, command, fields, signal) } finally { broadcastState() }
  },
  release: () => guestMailbox.release(),
}, writeGuestEndpoint, handleTempSeatRequest, captureMeetingStart)

// Start MCP before tabs can connect. The meeting hub tracks when restored meetings are ready to join.
export const guestMcp: GuestMcpServer = new GuestMcpServer(guestMailbox, guestDeps, () => broadcastState(), antigravityMeetingTabTag)

/** Unused invitations expire; seats over for an hour are forgotten, with their reply folders. */
const guestSweepTimer = setInterval(() => {
  for (const seat of guestMailbox.sweep()) void rm(guestSeatFolder(guestRoot(), seat.id), { recursive: true, force: true }).catch(() => {})
}, 60_000)
guestSweepTimer.unref()

/** An outside agent that ended its turn and is owed a message gets woken, if it can be (meeting-guest-wake.ts), once per quiet spell. */
const guestWakeTimer = setInterval(() => {
  if (!guestsReady) return
  const due = guestMailbox.wakeDue(Date.now(), guestsReadyAt)
  for (const seat of due) {
    const text = guestWakeText(seat, guestMailbox.given(seat.id) !== null)
    guestMailbox.woke(seat.id)
    if (seat.codexThread === null) { void writeAppLog(`Meeting ${seat.meetingId}: woke ${seat.name} through its background command.`).catch(() => {}); continue }
    void queueCodexWake(seat.codexThread, text).then((queued) => writeAppLog(`Meeting ${seat.meetingId}: ${queued ? `queued a wake-up for ${seat.name} in Codex thread ${seat.codexThread}` : `could not wake ${seat.name}: no Codex here took the message`}.`)).catch(() => {})
  }
  if (due.length) broadcastState()
}, 5_000)
guestWakeTimer.unref()

/**
 * An outside agent that cannot be woken, or that a wake-up did not bring back, would stall with nothing to tell: the person
 * hears, once per quiet spell, and the meeting goes on as it was. A wait starting makes no state update of its own, so the bar is
 * told about changes here.
 */
const guestStallNotices = new GuestStallNotices()
let guestContactShown = ''
const guestContactTimer = setInterval(() => {
  if (!guestsReady) return
  for (const stall of guestStallNotices.take(meetingStalls(meetingViews(), Date.now(), guestsReadyAt))) {
    const who = stall.host ? `${stall.title}, its host,` : stall.title
    void writeAppLog(`Meeting ${stall.meetingId}: ${who} stopped checking in.`).catch(() => {})
    const next = guestMailbox.seat(stall.seatId)?.wsl ? 'run sh "$COPILOT_DESKTOP_MEETING_HELPER" next' : 'call meeting_next'
    showNotification('Copilot CLI Desktop', `Meeting ${stall.meetingId}: ${who} stopped checking in. Tell it to ${next} until the meeting is closed.`)
  }
  reportBlockedDeliveries()
  const contact = guestContactKey(guestMailbox.views())
  if (contact !== guestContactShown) { guestContactShown = contact; broadcastState() }
  else if (settingsWindow && !migrationService?.exclusive) updateReviewerUsage() // A quiet guest can cross the threshold without a new event.
}, 30_000)
guestContactTimer.unref()

export const meetingStartFailures = {
  'missing-tab': 'This session is not open in the desktop.',
  'missing-session': 'Desktop cannot find the process for this tab. Check the tab and ask again.',
  replaced: 'The session in this tab was replaced. Ask to start the meeting again in the current conversation.',
  'approval-needed': 'This session has a pending approval. Answer the prompt in the session tab, then ask to start the meeting again.',
  starting: 'This session is still starting. Wait for it to start, then ask again.',
  stopping: 'This session is stopping. Wait for it to finish before trying again.',
  dormant: stoppedMeetingSession,
  completed: stoppedMeetingSession,
  crashed: stoppedMeetingSession,
}



export let reopenQueue = Promise.resolve()
export function setReopenQueue(value: typeof reopenQueue): typeof reopenQueue { return reopenQueue = value }

/** Worktree cleanups run one at a time: two in one repository contend for its worktree records, and prompts would stack. */
export let worktreeCleanupQueue: Promise<void> = Promise.resolve()
export function setWorktreeCleanupQueue(value: typeof worktreeCleanupQueue): typeof worktreeCleanupQueue { return worktreeCleanupQueue = value }


/** Folder repairs run one at a time, whichever workspace they are for: two dialogs cannot both commit, and two workspaces
 * cannot both be repaired to one folder. */
export let folderRepairs: Promise<unknown> = Promise.resolve()
export function setFolderRepairs(value: typeof folderRepairs): typeof folderRepairs { return folderRepairs = value }

export const sameOrInside = isSameOrInside



export const ALLOWED_CLOSE_SUMMARY_OWNERSHIP_DETAILS = new Set([
  'handle-query-failed', 'too-many-handles', 'too-many-descendants', 'process-open-failed',
  'root-resolve-failed', 'probe-timeout', 'probe-queue-full', 'helper-exited',
  'owner-exited', 'no-store-handle', 'multiple-store-handles', 'store-id-mismatch',
  'invalid-pid', 'unsupported-platform', 'probe-error', 'exited-unverified',
  'ambiguous', 'session-changed', 'unverified',
])



export async function saveClosedSessionPreview(row: ClosedDesktopSession, request: CloseSummaryReady, intent?: CloseIntent): Promise<void> {
  let fallback: DesktopSessionArchive | undefined
  let updated: ReturnType<typeof editDesktopSessionArchive> | undefined
  await persistConfig(() => {
    if (configWritesBlocked) throw new Error('Desktop settings are read-only until configuration recovery is complete.')
    const archive = editDesktopSessionArchive()
    recordDesktopSessionClose(archive, row, intent)
    fallback = { ...archive, summaries: { ...archive.summaries } }
    if (summaryNoteRevisions.get(request.nativeKey) === request.noteRevision
      && summaryNoteRevisions.get(row.id) === request.catalogNoteRevision) archive.summaries[row.id] = request.preview.text
    desktopConfig.sessionArchive = updated = archive
    // A manual save queued earlier still sees the open row until this archive update takes its turn.
    tabsState = closeTab(tabsState, request.tabId)
    writeProfileTabsIntoConfig()
  }, () => {
    if (updated && desktopConfig.sessionArchive === updated) desktopConfig.sessionArchive = fallback
  })
}



export async function readSwitch(current: ReturnType<typeof switchSource>, folder: SwitchFolder) {
  const { tab, profile, session } = current
  const id = session?.lastSessionId ?? tab.lastSessionId
  if (!isForkSessionId(id) || (session && session.lastSessionId !== id)) throw new Error('No saved conversation is available yet.')
  const cli = tab.cli ?? 'copilot'
  const live = session?.acceptsInput
  if (!live && (unverifiedSwitchSources.get(tab.id) === id || (session && discoveredCloseSummarySessions.has(session)
    && (ambiguousCloseSummarySessions.has(session) || verifiedCloseSummaryIds.get(session) !== id)))) {
    throw new Error('Could not verify this conversation before the agent stopped.')
  }
  if (profile.wsl) {
    const launchId = live ? wslLaunchIds.get(session) : null
    if (launchId === undefined) throw new Error(staleSwitch)
    const source = { cli, id, launchId } as const
    const client = await wslSessionClient(profile, tab.wslWorktree?.path, tab.id)
    const history = await client.call({ op: 'switch-read', source })
    validateTransfer(history.transfer)
    return { ...history, linux: { source, client } }
  }
  const pid = live ? session.processId : null
  if (live && !pid) throw new Error(staleSwitch)
  const program = session?.closeSummaryLaunch ?? await switchProgram(cli, folder.cwd)
  const history = await switchHistory({ cli, id, pid }, { ...program, prefixArgs: [...program.prefixArgs], cwd: folder.cwd })
  if (session && live && session.acceptsInput && session.lastSessionId === id && !ambiguousCloseSummarySessions.has(session)) {
    verifiedCloseSummaryIds.set(session, id)
    if (unverifiedSwitchSources.delete(tab.id)) persistProfileTabs()
  }
  return { ...history, linux: null }
}


export async function retryResolution(restoreAllWorkspaces = false): Promise<DesktopState> {
  const wasUnresolved = state.resolution?.version === null
  const probe = await probeCopilotResolution()
  const copilotChanged = Boolean(state.resolution && !sameCopilotResolution(state.resolution, probe.resolution))
  if (copilotChanged) invalidateCopilotModelCatalog()
  state.resolution = probe.resolution
  if (copilotChanged) void cliQuotaService?.invalidateCopilotContext()
  copilotResolutionRefreshFailureState = EMPTY_RESOLUTION_REFRESH_FAILURE_STATE
  await recheckCopilotCapabilities()
  broadcastState()
  broadcastCopilotSettingsState()
  const activeProfile = activeWorkspaceProfile(desktopConfig)
  const canRestore = state.resolution.version !== null || activeProfile?.wsl
    || (restoreAllWorkspaces && desktopConfig.profiles.some(p => p.wsl && p.tabs.length))
  // Inactive WSL tabs may already have been listed while Windows Copilot was unavailable.
  const recoveringLocal = wasUnresolved && !activeProfile?.wsl && tabsState.tabs.every(t => t.wslDistro)
  if (canRestore && activeProfile && (tabsState.tabs.length === 0 || recoveringLocal)) {
    const recoveringEmptyWorkspace = wasUnresolved && activeProfile.tabs.length === 0
    if (restoreAllWorkspaces || recoveringEmptyWorkspace) await restoreSavedWorkspaceTabs()
    else await restoreTabsForProfile(activeProfile, true, false)
  }
  return snapshot()
}

/** Re-resolve the executable without disturbing running processes. Copilot's
 * native updater may replace the on-disk CLI at session start; existing PTYs
 * keep their captured version while future sessions use the refreshed one. */
export async function refreshCopilotResolutionIfChanged(): Promise<boolean> {
  if (migrationService?.exclusive) return false
  const previousVersion = state.resolution?.version ?? null
  const probe = await probeCopilotResolution()
  const next = probe.resolution
  const previousFailureState = copilotResolutionRefreshFailureState
  copilotResolutionRefreshFailureState = trackResolutionRefreshFailure(
    state.resolution,
    next,
    previousFailureState,
    probe.sequence,
  )
  const countedFailure = copilotResolutionRefreshFailureState !== previousFailureState
  if (!shouldAdoptRefreshedResolution(state.resolution, next, copilotResolutionRefreshFailureState.consecutiveFailures)) {
    if (countedFailure && !sameCopilotResolution(state.resolution, next) && next.version === null) {
      await writeAppLog(
        `Ignored transient Copilot CLI refresh failure (${copilotResolutionRefreshFailureState.consecutiveFailures}/${TRANSIENT_REFRESH_FAILURE_TOLERANCE}): ${next.error ?? 'version probe failed'}`,
      ).catch(() => {})
    }
    return false
  }
  state.resolution = next
  invalidateCopilotModelCatalog()
  void cliQuotaService?.invalidateCopilotContext()
  copilotResolutionRefreshFailureState = EMPTY_RESOLUTION_REFRESH_FAILURE_STATE
  await recheckCopilotCapabilities()
  broadcastState()
  broadcastCopilotSettingsState()
  if (previousVersion && next.version && previousVersion !== next.version) {
    await writeAppLog(`Detected Copilot CLI version change: ${previousVersion} -> ${next.version}`).catch(() => {})
  }
  return true
}

export async function recheckCopilotCapabilities(): Promise<void> {
  const resolution = state.resolution
  if (!resolution || resolution.version === null) {
    capabilityProbeGeneration += 1
    copilotCapabilities = { ...EMPTY_COPILOT_CAPABILITIES }
    return
  }
  if (capabilityProbe?.resolution === resolution) {
    await capabilityProbe.promise
    return
  }

  const generation = ++capabilityProbeGeneration
  const promise = discoverCopilotCapabilities(resolution)
  capabilityProbe = { resolution, generation, promise }
  try {
    const discovered = await promise
    if (capabilityProbeGeneration === generation && state.resolution === resolution) {
      copilotCapabilities = discovered
    }
  } finally {
    if (capabilityProbe?.generation === generation) capabilityProbe = null
  }
}

registerToolTabIpc()

registerBrowserIpc()

registerDesktopStateIpc()

registerGitIpc({
  ipcMain: ipcMain as unknown as Parameters<typeof registerGitIpc>[0]['ipcMain'],
  service: gitServiceInstance,
  assertCanWrite: event => {
    // A save can take time. Do not begin a Git write in a panel while its renderer is being transferred.
    const actor = documentActor(event.sender)
    if (actor && projectToolService?.isReleasing(actor.ownerId)) throw new Error('Session tools are closing')
    if ((event.sender === mainWindow?.webContents || actor) && (desktopConfig.multipleDocuments !== multipleDocuments || switchingDocuments)) {
      throw new Error('Wait for the document mode change to finish')
    }
  },
  workspaceGit: (profileId, sender, channel, args) => linuxWorktrees.git(profileId, sender, channel, args) ?? wsl.git(profileId, sender, channel, args),
  releaseWorkspaceGit: sender => { linuxWorktrees.cancel(sender); wsl.unsubscribe(sender); gitDiffNotesService?.releaseSender(sender) },
  assertTrustedSender: (event: GitIpcEvent) => assertTrustedIpcSender(event as unknown as IpcMainInvokeEvent),
  isMainWindowSender: (event: GitIpcEvent) => mainWindow !== null && !mainWindow.isDestroyed() && mainWindow.webContents.id === event.sender.id,
  // A Git tab's own window reaches its own workspace only.
  isGitWindowSender: (event: GitIpcEvent, profileId: string) => {
    const entry = toolWindows.forSender(event.sender)
    return documentActor(event.sender)?.profileId === profileId || Boolean(entry && entry.kind === 'git' && entry.profileId === profileId)
  },
  // The Turns tab reads the store only while the feature is on: turning it off deletes the snapshots.
  checkpoints: async () => desktopConfig.turnCheckpoints ? (await turnCheckpointRuntime())?.store ?? null : null,
})

registerSessionWindowIpc()

registerDesktopControlIpc()

registerWorkspaceIpc()

registerSessionCreateIpc()

registerSessionTabIpc()

registerSessionTransferIpc()

registerSessionControlIpc()

registerSkillIpc()

registerKeepGoingIpc()

ipcMain.handle('desktop:schedule-create', (event, tabId: unknown, input: unknown): void => {
  assertTrustedIpcSender(event)
  if (typeof tabId !== 'string' || !KEEP_GOING_TAB.test(tabId) || !input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid schedule')
  const value = input as Record<string, unknown>
  const reason = scheduleSetupRefusal(tabId)
  if (reason) throw new Error(reason)
  const tab = tabsState.tabs.find(t => t.id === tabId)!, snapshot = desktopSendSnapshot(tabId)
  if (!tab.lastSessionId || !snapshot) throw new Error('The session has not started a conversation yet.')
  const store = workflowSchedules()
  if (!store) {
    if (scheduleError) broadcastState()
    throw new Error(scheduleError ?? 'Scheduled prompts are unavailable.')
  }
  try {
    const sessionId = desktopRecipient(tab)!
    if (tab.wslDistro && value.recipient !== sessionId) throw new ScheduleRejected('The Linux conversation changed. Reopen the schedule.')
    const details = { sessionId, projectId: tab.workspaceProfileId, title: tab.title, snapshot,
      text: typeof value.text === 'string' ? value.text.slice(0, 20_000) : '', kind: value.kind as 'once' | 'every', at: typeof value.at === 'number' ? value.at : NaN,
      ...(typeof value.everyMinutes === 'number' ? { everyMinutes: value.everyMinutes } : {}),
      ...(value.end && typeof value.end === 'object' ? { end: value.end as import('./workflow-schedules.js').ScheduleEnd } : {}) }
    if (value.editId === undefined) store.create(details)
    else {
      if (typeof value.revision !== 'string') throw new ScheduleRejected('Invalid edit')
      store.edit(editableSchedule(tabId, value.editId), value.revision, details)
    }
  } catch (error) {
    if (error instanceof ScheduleRejected) throw new Error(error.message)
    if (pauseForScheduleLock(error)) throw new Error('Scheduled prompts are busy. Try saving again in a moment.')
    scheduleError = 'Scheduled prompts are unavailable: their history could not be saved.'
    broadcastState()
    throw new Error(scheduleError)
  }
  broadcastState()
})

registerWorkflowIpc()

export const readReviewEvidence = evidenceReader(id => tempReviewers.group(id), () => githubCliApi(app.getPath('userData')))

registerReviewIpc()

registerAutomationIpc()

registerMeetingIpc()

registerGitNoteIpc()

registerTerminalIpc()

registerFileIpc()

registerFileAssetIpc()


registerFileCommandIpc()

// --- IPC: settings window ----------------------------------------------
export const measureLocalStorage = createLocalStorageMeasure(() => app.getPath('userData'))

registerSettingsIpc()

registerUpdateIpc()

registerCopilotSettingsIpc()

registerUsageIpc()

registerMigrationIpc()

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', (_event, args) => handleSecondInstance(args))
  app.on('activate', restoreMainWindow)
  observeProcessFailures(process, line => { void writeAppLog(line) }, line => console.error(line))
  app.on('child-process-gone', (_event, details) => { void writeAppLog(`Helper process ended: ${describeProcessExit(details)}`) })

  app.whenReady().then(async () => {
    startupConfigPending = true
    workflows()
    try { deliveryJournal = new WorkflowDeliveries(join(app.getPath('userData'), 'workflow-deliveries.sqlite')) }
    catch { deliveryError = 'Handoff history is unavailable; automatic delivery is disabled.' }
    // Opened from Finder or a launcher, the app lacks the PATH the person's shell sets up, where the Copilot CLI and Git live.
    if (process.platform !== 'win32') process.env.PATH = await desktopPosixPath()
    if(existsSync(join(app.getPath('userData'),'workflow-automations.sqlite')))try{openAutomations()}catch{automationError??='Workflow storage is unavailable. Automatic work is disabled.'}
    setInterval(()=>{for(const run of automaticTurns.values())if(!run.authorized())interruptAutomatic(run.grant)},1000).unref()
    try {
      projectSchedules = new ProjectSchedules(join(app.getPath('userData'), 'project-schedules.sqlite'), {
        paused: workflowsPaused, busy: previousRunBusy, launch: launchProjectSchedule, changed: () => broadcastState(),
      })
    } catch { projectScheduleError = 'Project schedule storage unavailable.' }
    startDesktopSends()
    // Snapshot persisted reviewer session IDs synchronously before sweepReviewerAreas() can release reservations.
    collectKnownReviewerSessionIds()
    const reopen=startupReopens(name=>existsSync(join(app.getPath('userData'),name)))
    if(existsSync(join(app.getPath('userData'),'linux-reviews.sqlite'))) {
      try {openLinuxReviews()} catch {workflowError='Linux review history unavailable. Check workflow storage and restart Desktop.'}
    }
    if(reopen.followups)void openFollowups().catch(()=>{followupError='Follow-ups are unavailable. Check GitHub CLI access and restart Desktop.';broadcastState()})
    // A queue turned on before any review ran has no follow-up database yet: it restarts from its own file.
    if(reopen.queue)void openReviewQueue().catch(()=>{})
    setInterval(() => observe(refreshWorktreeBranches(), 'Could not read a worktree branch'), WORKTREE_BRANCH_POLL_MS).unref()
    setInterval(() => observe(refreshWslWorktreeBranches(), 'Could not read a WSL worktree branch'), WSL_WORKTREE_BRANCH_POLL_MS).unref()
    setInterval(() => observe(refreshSessionNames(), 'Could not read session names'), SESSION_NAME_POLL_MS).unref()
    app.setName('Copilot CLI Desktop')
    const aboutPanelOptions = buildAboutPanelOptions({
      platform: process.platform,
      version: app.getVersion(),
      iconPath: resolveAboutPanelIconPath({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        appPath: app.getAppPath(),
        exists: existsSync,
      }),
    })
    if (aboutPanelOptions) app.setAboutPanelOptions(aboutPanelOptions)
    const recovery = await recoverMigrationReport(app.getPath('userData'))
    migrationService = new MigrationService({
      roots: { copilot: process.env.COPILOT_HOME || join(app.getPath('home'), '.copilot'), agentSkills: join(app.getPath('home'), '.agents', 'skills'), desktop: app.getPath('userData') },
      appVersion: app.getVersion(), cliVersion: () => state.resolution?.version ?? null,
      assertIdle: async () => {
        checkMigrationIdle()
        await configWriteQueue
        await assertMigrationWritersStopped()
      },
      checkIdle: checkMigrationIdle,
      verifyWsl: (target, paths, signal) => wsl.verifyProfile(target, paths, signal),
      assertRepairIdle: assertWslRepairIdle,
      flushSettings: async () => { await configWriteQueue },
      plugins: async (signal) => {
        const result = await runCopilotCommand(resolvedCopilot(), ['plugins', 'list', '--json'], { env: resourceCopilotEnvironment(), signal })
        return JSON.parse(result.stdout) as unknown
      },
      exportUsage: async (path) => { if (!usageService) throw new Error('Usage unavailable'); await usageService.exportTo(path) },
      restoreUsage: async (path) => { if (!usageService) throw new Error('Usage unavailable'); await usageService.restoreFrom(path) },
      progress: (progress) => {
        if (settingsWindow && !settingsWindow.isDestroyed() && isLauncherShellUrl(settingsWindow.webContents.getURL(), settingsUrl())) settingsWindow.webContents.send('desktop-settings:migration-progress', progress)
      },
      reloaded: async () => {
        const previous = desktopConfig
        const { migrated } = await loadDesktopConfigWithRecovery((message) => void writeAppLog(message))
        reconcileMigratedWorkspaces(previous)
        const sanitized = sanitizeLegacyReviewerTabsInConfig(desktopConfig)
        if (sanitized) legacyTabSanitizationUnflushed = true
        if (migrated || sanitized) await saveSettingsAtStartup(true)
        syncWorkspaceState()
      },
      publishSettings: () => { broadcastState(); broadcastSettingsPreferences(); updateTrayVisibility() },
    })
    migrationService.recoveryIssues = recovery.issues
    migrationService.recoveryJournals = recovery.journals
    for (const issue of recovery.issues) void writeAppLog(issue)
    startUsageCollection()
    state.desktopVersion = app.getVersion()
    await pruneSessionLogDirectories(join(app.getPath('userData'), 'logs', 'sessions'))
      .catch((error) => writeAppLog(`Could not prune old session logs: ${String(error)}`))
    // Never replace the unreadable file unless an independent, verified backup exists, and keep
    // browser data (referenced only by that file) until the backup is restored or deleted.
    const { migrated: desktopConfigMigrated, recovery: configRecovery } = await loadDesktopConfigWithRecovery(
      (message) => void writeAppLog(message),
    )
    const recoveryHold = configRecovery.hold
    if (configRecovery.newlyPreserved && recoveryHold) {
      void writeAppLog(`desktop.json could not be parsed; defaults are in use. The original was kept at ${recoveryHold}`)
      showNotification(
        'Copilot CLI Desktop settings were reset',
        `Your settings file was unreadable. It was saved as ${basename(recoveryHold)} in the app data folder. Browser data is kept until you restore or delete that file.`,
      )
    } else if (configRecovery.writesBlocked && recoveryHold) {
      void writeAppLog(`desktop.json could not be parsed; defaults are in use and settings writes are deferred while ${recoveryHold} is kept`)
      showNotification(
        'Copilot CLI Desktop settings recovery pending',
        `Your unreadable settings were backed up as ${basename(recoveryHold)} in the app data folder, and desktop.json was left in place. Settings changes will not be saved this launch until desktop.json is fixed or removed.`,
      )
    } else if (configRecovery.writesBlocked) {
      void writeAppLog('desktop.json could not be parsed and could not be backed up; settings changes will not be saved this launch')
      showNotification(
        'Copilot CLI Desktop could not save settings',
        'Your settings file was unreadable and could not be backed up, so it was left untouched. Changes will not be saved until it is fixed or removed.',
      )
    } else if (recoveryHold) {
      showNotification(
        'Copilot CLI Desktop settings recovery pending',
        `Browser data is kept while ${basename(recoveryHold)} exists. Restore or delete it when you are done.`,
      )
    }
    const legacyTabsSanitized = sanitizeLegacyReviewerTabsInConfig(desktopConfig)
    if (legacyTabsSanitized) legacyTabSanitizationUnflushed = true
    await saveSettingsAtStartup(desktopConfigMigrated || legacyTabsSanitized)
    if (settingsWarning && !configRecovery.writesBlocked) {
      void writeAppLog(settingsWarning)
      showNotification('Copilot CLI Desktop settings', settingsWarning)
    }
    const packageSmokeTest = app.isPackaged && process.env[PACKAGE_SMOKE_ENVIRONMENT] === '1'
    // Publish the gate before startup opens the launcher, quota service, or restored sessions.
    if (!packageSmokeTest) startCodexStartupUpdate()
    // Even a locked store must not prevent recovery of legacy worktree identities.
    restoreDeliveryMarkers(automations)
    startupConfigPending = false
    // Week-old folders no record owns (from an older version); recorded ones are the sweep's, which checks their worktree.
    // Runs only after desktop.json has recorded withholdAutoStart / removed confirmed reviewer tabs (or held the reservation if saving failed or recovery is pending).
    if (!recoveryHold && !configWritesBlocked) {
      void pruneReviewerAreas(reviewerAreaBase(),new Set(reviewReservations()?.list().map(r=>r.root)??[]),Date.now()).catch(()=>{})
    }
    void sweepReviewerAreas().catch(()=>{})
    // Keep DevTools settings from sessions closed last launch before their partitions are pruned.
    const pruneEmailStages = (): void => {
      void pruneEmailAttachments(app.getPath('userData')).catch(error => writeAppLog(`Could not prune staged email attachments: ${String(error)}`).catch(() => undefined))
    }
    pruneEmailStages()
    const emailStageCleanup = setInterval(pruneEmailStages, 60 * 60 * 1_000).unref()
    app.once('will-quit', () => clearInterval(emailStageCleanup))
    try { shareDevtoolsSettings(app.getPath('userData')) }
    catch (error) { void writeAppLog(`Could not share DevTools settings: ${String(error)}`).catch(() => {}) }
    // Browser profiles referenced only by an unreadable or recovered config must survive until the hold is released.
    if (!recoveryHold && !configWritesBlocked && !projectTools().profileRecoveryRequired) {
      await pruneBrowserProfiles(app.getPath('userData'), [...desktopConfig.profiles.flatMap(profile => profile.tabs.map(tab => tab.browserProfileId)), ...projectTools().profileIds()])
        .catch(error => writeAppLog(`Could not prune old browser profiles: ${String(error)}`))
    }
    await pruneBrowserLaunches(app.getPath('userData'), launchId)
      .catch(error => writeAppLog(`Could not prune old browser helpers: ${String(error)}`))
    await pruneMeetingFolders(meetingRoot(), Date.now())
    setTimeout(pruneTurnCheckpoints, 60_000).unref()
    // The turn caps hold after every turn; the rules that need the clock or a look at Copilot's sessions run again here.
    setInterval(pruneTurnCheckpoints, 6 * 60 * 60 * 1000).unref()
    syncWorkspaceState()

    updateController = await createUpdateController()
    let notifiedVersion: string | null = null
    updateController.on('state-changed', (update: DesktopUpdateState) => {
      if (installInProgress && update.status === 'error') {
        recoverUpdateAttempt()
      }
      broadcastUpdateState(update)
      if (update.status === 'downloaded' && notifiedVersion !== update.availableVersion) {
        notifiedVersion = update.availableVersion
        showNotification(
          `Copilot CLI Desktop ${update.availableVersion} is ready`,
          update.deb ? 'Open the installer from Desktop Settings.' : 'Restart to update from Desktop Settings.',
          () => observe(showSettingsWindow(), 'Could not open Settings'),
        )
      }
    })

    credentialStore = new SecureCredentialStore(protectedCredentialPath(), protectedStorage(safeStorage), (message) => void writeAppLog(message))

    await startGuestMcp()
    const startHidden = process.argv.includes(BACKGROUND_START_ARGUMENT)
    startCliQuotaCollection(packageSmokeTest)
    if (!packageSmokeTest) {
      await provisionExistingCliPrWorkflowSkills(bundledPrWorkflows().tools, process.env, undefined, {
        onlyExplicitEnvOverrides: isScriptedDevLaunch(),
      }).catch((error) => {
        void writeAppLog(`Could not provision PR workflow skills at startup: ${String(error)}`).catch(() => {})
      })
    }
    mainWindow = createWindow(consumeStartupVisibility(startHidden), packageSmokeTest
      ? {
        didFinishLoad: () => {
          // Loading the renderer alone cannot detect a worker missing from app.asar.
          void (async () => {
            await usageService?.collect()
            await usageService?.stop()
            usageService = null
            await cliQuotaService?.stop()
            cliQuotaService = null
            // Desktop control's workers load koffi's native addon from app.asar.unpacked.
            if (process.platform === 'win32') {
              // Resolve the cache recovery bindings (including NtSetInformationFile) in the packaged main process.
              if (process.arch === 'x64') await import('./windows-cache-recovery.js')
              // Exercise PTY shutdown under the packaged RunAsNode fuse, without a CLI install.
              const terminal = await spawnNodePty(windowsSystemExecutable('cmd.exe'), ['/d', '/q', '/k', 'echo', 'pty-ready'], {
                cwd: windowsSystemDirectory(), env: process.env, cols: 80, rows: 24,
              })
              try {
                await new Promise<void>((resolve, reject) => {
                  let output = ''
                  let stopping = false
                  const timer = setTimeout(() => reject(new Error('Packaged PTY did not stop')), 10_000)
                  terminal.onExit(() => {
                    clearTimeout(timer)
                    if (stopping) resolve()
                    else reject(new Error('Packaged PTY exited before the stop request'))
                  })
                  terminal.onData(data => {
                    output += data
                    if (!stopping && output.includes('pty-ready')) {
                      stopping = true
                      terminal.kill()
                    }
                  })
                })
              } finally { terminal.dispose?.() }
              // Exercise a real worker launch from app.asar without requiring a CLI installation.
              await runProbe(windowsSystemExecutable('where.exe'), ['where.exe'], {
                cwd: windowsSystemDirectory(), env: process.env, windowsHide: true, timeout: 8_000,
              })
              const { WindowsDesktopInputMonitor, WindowsDesktopNative } = await import('./desktop-native.js')
              const native = new WindowsDesktopNative()
              try { await native.windows() } finally { await native.dispose() }
              const monitor = new WindowsDesktopInputMonitor()
              await monitor.start(() => {})
              await monitor.stop()
            }
            process.stderr.write(`${PACKAGE_SMOKE_READY_MARKER}\n`)
            setTimeout(() => app.exit(0), 250)
          })().catch((error) => {
            process.stderr.write(`[package-smoke] usage-worker-failed: ${String(error)}\n`)
            app.exit(1)
          })
        },
        didFailLoad: (description) => {
          process.stderr.write(`[package-smoke] renderer-load-failed: ${description}\n`)
          setTimeout(() => app.exit(1), 250)
        },
      }
      : undefined)
    updateTrayVisibility()
    installApplicationMenu()
    applyGlobalShortcut(desktopConfig.globalShortcutEnabled)
    if (!packageSmokeTest) {
      for (const cli of SESSION_CLIS) void getModelCatalog(cli)
    }
    if (process.platform === 'win32') await startDesktopControl()
    if (process.platform === 'linux') startLinuxDesktopControl()

    await retryResolution(true)
    automations?.start()
    if (!guestsReady) {
      await restoreMeetings().catch((error) => writeAppLog(`Could not restore meetings: ${String(error)}`))
    }
    startDesktopSendTimer()
    projectScheduleTimer = setInterval(tickProjectSchedules, 1000)
    projectScheduleTimer.unref()
    powerMonitor.on('resume', tickProjectSchedules)
    // A schedule's slot that passed while the computer slept is missed, not sent late: the tick sees how late it is.
    powerMonitor.on('resume', () => desktopSendTick())
    workflowNotifications.prime(attentionItems());workflowAttentionReady=true
    scheduleAutomaticUpdateCheck()
  }).catch((error) => {
    dialog.showErrorBox('Copilot CLI Desktop failed to start', String(error))
    app.quit()
  })
}

app.on('before-quit', (event) => {
  explicitQuitRequested = true
  cancelAllCloseSummaries()
  for (const request of titleRequests.values()) request.abort()
  followUpConfirmations.clearAll()
  // npm may be replacing the package. Let it finish or reach its own deadline before releasing the process watchdog.
  if (codexUpdateState.status === 'updating' && codexStartupUpdate) {
    event.preventDefault()
    if (!quitAfterCodexUpdate) {
      quitAfterCodexUpdate = true
      void codexStartupUpdate.then(() => app.quit())
    }
    return
  }
  codexStartupUpdateAbort.abort()
  // Stop the Git panel first: it aborts every git process it started and refuses new ones.
  gitServiceStopped = true
  wslGitShutdown.abort()
  // A confirmed cache move can still be flushing its recovery record. Keep the original
  // drain promise across repeated before-quit events, under the usual shutdown deadline.
  gitShutdown ??= gitService?.dispose()
  // Codex and Antigravity may need a final store scan while stopping their PTYs.
  if (!managedTabs.size && !usageService) wsl.dispose()
  if (installInProgress && !preparingUpdate) dismissClosePromptForUpdate()
  if (closePromptWindow && !closePromptWindow.isDestroyed()) {
    event.preventDefault()
    quitAfterClosePrompt = true
    return
  }
  if (quittingAllSessions) {
    if (!usageQuitCleanupComplete) event.preventDefault()
    return
  }
  clearTimeout(updateQuitTimer)
  const commandsStopped = stopBackgroundExec()
  if (!gitShutdown && !commandsStopped && !hasWindowsPtys() && managedTabs.size === 0 && tempReviewers.list().length === 0 && !tieredReviews.hasActive() && !usageService && !cliQuotaService && !projectToolService && !desktopControl) return
  event.preventDefault()
  quittingAllSessions = true
  // Each stopped session's 'exit' handler persists its final resume id via
  // persistProfileTabs()/persistConfig() without awaiting the write —
  // reading configWriteQueue here (after those synchronous handlers have
  // already re-chained it) and awaiting it ensures Electron does not exit
  // before that last write actually lands on disk.
  const service = usageService
  const quotaService = cliQuotaService
  void withShutdownDeadline(stopAllSessions()
    .then(() => configWriteQueue)
    .finally(async () => {
      usageService = null
      cliQuotaService = null
      wsl.dispose()
      clearTimeout(meetingPumpTimer ?? undefined)
      meetingHub.dispose()
      // Open meetings are saved as they stand, for the next start to restore.
      await Promise.allSettled([gitShutdown, commandsStopped, projectToolService?.dispose(), service?.stop(), quotaService?.stop(), meetingControl.close(), guestMcp.close(), ...meetingWrites.values(), guestSeatsWrite, desktopControl?.dispose()])
      // After everything above, which can still use git, and inside the deadline.
      await Promise.all([stopBackgroundGit(), stopPipedProcesses(), stopWindowsPtys()])
      desktopOverlay?.dispose()
      await removeBrowserLaunch(app.getPath('userData'), launchId)
        .catch(error => writeAppLog(`Could not remove browser helpers on quit: ${String(error)}`))
    }))
    .catch((error) => {
      void writeAppLog(`Shutdown cleanup failed: ${String(error)}`).catch(() => {})
      void service?.abort().catch(() => {})
    })
    .finally(() => { usageQuitCleanupComplete = true; app.quit() })
})

app.on('will-quit', () => {
  stopWindowsCloseSummaryProbes()
  if (updateCheckTimer) clearTimeout(updateCheckTimer)
  if (copilotResolutionRefreshTimer) clearTimeout(copilotResolutionRefreshTimer)
  if (activityBroadcastTimer) { clearTimeout(activityBroadcastTimer); activityBroadcastTimer = null }
  globalShortcut.unregisterAll()
})

app.on('window-all-closed', () => {
  if (explicitQuitRequested || desktopConfig.closeBehavior !== 'tray' || !tray) app.quit()
})

app.once('will-quit', stopProjectSchedules)
app.once('will-quit', () => { if(desktopSendTimer)clearInterval(desktopSendTimer);desktopSendTimer=null;scheduleError='Desktop is quitting.';scheduleStore?.close();scheduleStore=null;workflowAttentionReady=false;workflowNotifications.close();workflowResources.close();automations?.close();automations=null;followups?.stop(); for(const run of automaticTurns.values())clearTimeout(run.timer); followups?.close(); followups=null; if(prPostTimer)clearInterval(prPostTimer); prPostTimer=null; if(reviewQueueTimer)clearInterval(reviewQueueTimer); reviewQueueTimer=null; prPosts?.close(); prPosts=null;linuxReviews?.close();workflowStore?.close(); workflowStore = null; deliveryJournal?.close(); deliveryJournal = null })
