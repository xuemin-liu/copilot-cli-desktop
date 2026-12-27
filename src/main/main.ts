import { reviewerDocumentId } from './meeting-windows.js'
import {
  buildAboutPanelOptions,
  REPOSITORY_URL,
  resolveAboutPanelIconPath,
} from './about-panel.js'
import './pr-feedback-page.js'
import {
  ProjectToolService,
  toolWindowActor,
} from './project-tools.js'
import { ToolWindows } from './tool-windows.js'
import {
  GIT_BUSY_MESSAGE,
  isTerminalKind,
  type ToolsAction,
} from './tool-tabs.js'
import './tool-window-placement.js'
import {
  isTaskConversation,
  isWorkflowCliVersion,
} from './workflow-capabilities.js'
import { TaskWarnings } from './task-warnings.js'
import './keep-going.js'
import {
  parseScheduleScope,
  recoverOccurrence,
  SCHEDULE_LATE_MS,
  ScheduleRejected,
  scheduleScope,
  scheduleTick,
  type ScheduleView,
  scheduleViews,
  WorkflowSchedules,
} from './workflow-schedules.js'
import { randomUUID } from 'node:crypto'
import 'node:util'
import './terminal-activity.js'
import {
  type FollowupGrant,
  GithubPollBudget,
  WorkflowFollowups,
} from './workflow-followups.js'
import { PrLoopPosts } from './pr-loop-posts.js'
import './pr-loop-request.js'
import {
  PrReviewQueue,
  QUEUE_FILE,
  QueueBlocked,
  startupReopens,
} from './pr-review-queue.js'
import {
  endedReviewNote,
  makeReviewerArea,
  planReviewerArea,
  prepareAgnosticReviewWorktree,
  prepareMeetingReviewWorktree,
  projectOrigin,
  pruneReviewerAreas,
  refreshReviewCheckout,
  removeReviewerAreaDetailed,
  type ReviewerArea,
  type ReviewerAreaRemovalResult,
  type ReviewerPolicy,
  verifyReviewerPolicy,
  withLocalGitWorktreeLock,
} from './pr-review-launch.js'
import {
  reviewerEnvironment,
  reviewerLaunchArguments,
} from './pr-reviewer-sandbox.js'
import './pr-loop-rules.js'
import {
  githubCliApi,
  githubCliWrite,
  GithubReadFailed,
  githubRemoteRepository,
  hasRuleReview,
  parseGithubPullUrl,
} from './workflow-github.js'
import {
  parseTerminalPullUrl,
  type TerminalPullPreview,
} from './terminal-pr-preview-types.js'
import {
  authorizeTerminalPullPreview,
  readTerminalPullPreview,
  terminalPullRepository,
} from './terminal-pr-preview.js'
import { wslPromptRelays } from './wsl-desktop-send.js'
import {
  prepareWslRemote,
  prepareWslSession,
  wslLaunchIds,
} from './wsl-session.js'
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
import type { WslSession } from './wsl-protocol.js'
import './wsl-verdict.js'
import './wsl-pr-review.js'
import { WslCheckpoints } from './wsl-checkpoints.js'
import { WslWorkspaces } from './wsl-workspaces.js'
import { WslWorktreeLifecycle } from './wsl-worktree-lifecycle.js'
import {
  type WorktreePurpose,
  WslWorktreeStore,
} from './wsl-worktree-store.js'
import { worktreeHolders } from './wsl-worktree-access.js'
import { WslTelemetry } from './wsl-telemetry.js'
import { WslCliVersions } from './wsl-cli-versions.js'
import {
  type FileAction,
  type FileTarget,
  sessionAttachments,
  wslPromptActivity,
} from './wsl-attachments.js'
import { snapshotSkills } from './wsl-personal-skills.js'
import {
  checkDistribution,
  checkWslToolDirectories,
  distributionRunning,
  listWslDistributions,
} from './wsl-process.js'
import './wsl-workflow-source.js'
import { LinuxReviewJobs } from './wsl-workflow-reviews.js'
import { isRuleInvestigation } from './workflow-types.js'
import {
  isWslShare,
  localFolder,
  readWslLocation,
  validDistribution,
  workspaceIdentity,
  wslKey,
  type WslLocation,
} from './wsl-location.js'
import { TieredReviews } from './tiered-review.js'
import './tiered-review-input.js'
import './tiered-review-provider.js'
import './session-title.js'
import './session-close-summary.js'
import './session-transfer.js'
import {
  importTransfer,
  writeTransfer,
} from './session-transfer-file.js'
import {
  cleanTransferText,
  type TransferDestination,
  transferPrompt,
  validateTransfer,
} from './session-transfer-format.js'
import {
  agentSwitchChoice,
  type AgentSwitchPreview,
  type SwitchFolder,
} from './session-agent-switch.js'
import './session-close-summary-owner.js'
import { stopWindowsCloseSummaryProbes } from './session-close-summary-windows.js'
import {
  invalidTieredModel,
  REVIEW_TIER_LABEL,
  TIERED_REVIEW_CLIS,
  tieredReviewPlan,
  type TieredReviewSettings,
  validateTieredReview,
} from './tiered-review-settings.js'
import { ReviewReservations } from './pr-review-reservations.js'
import { verifyWorkflowCheckout } from './workflow-checkout.js'
import {
  interactivePromptArgs,
  LaunchBlocked,
  type ProjectScheduleInput,
  ProjectSchedules,
  type ScheduleAction,
} from './project-schedules.js'
import {
  deliveryPrompt,
  type IssueDelivery,
  pullRequestNumber,
  type PullReview,
  pullReviewPrompt,
  validDelivery,
  validPullReview,
} from './automation-delivery.js'
import { AutomationSessionCloses } from './automation-session-close.js'
import {
  prepareRuleBase,
  RuleRefusal,
} from './rule-checkout.js'
import './project-schedule-policy.js'
import './automation-limits.js'
import {
  AutomationLaunchRefused,
  type AutomationPreview,
  type AutomationRule,
  WorkflowAutomations,
} from './workflow-automations.js'
import {
  assignmentStillCurrent,
  AUTOMATION_TEMPLATES,
  type AutomationEvent,
  type AutomationTemplate,
} from './workflow-automation-source.js'
import {
  journalMeetingDelivery,
  meetingDeliverySource,
  settleSupersededHostDeliveries,
} from './workflow-meeting-journal.js'
import { WorkflowStore } from './workflow-store.js'
import {
  WorkflowDeliveries,
  WorkflowDeliveryRejected,
} from './workflow-deliveries.js'
import { writeFileAtomic } from './atomic-file.js'
import {
  type ConfigRecoveryOutcome,
  type RecoveryOperations,
  resolveConfigRecovery,
} from './config-recovery.js'
import {
  access,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { SessionLogs } from './session-logs.js'
import {
  createLocalStorageMeasure,
  type LocalStorageResult,
} from './local-storage.js'
import './general-workspace.js'
import {
  existsSync,
  statSync,
} from 'node:fs'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  resolve,
} from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  type IpcMainInvokeEvent,
  Menu,
  nativeImage,
  powerMonitor,
  safeStorage,
  screen,
  session as electronSession,
  shell,
  Tray,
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
  type DesktopConfigReadSnapshot,
  profilePathKey,
  queueConfigWrite,
  readDesktopConfigSnapshot,
  recordDesktopVersion,
  type RemovedWorkspaceProfile,
  removeWorkspaceProfile,
  restoreWorkspaceProfile,
  WorkspaceSourceChangedError,
  writeDesktopConfig,
  writeDesktopConfigExclusive,
} from './desktop-config.js'
import { type DefaultsEdit } from './workspace-defaults.js'
import './workspace-defaults.js'
import { prepareDefaultsEdit } from './workspace-settings-save.js'
import { redactDiagnosticText } from './desktop-diagnostics.js'
import { type AttentionItem } from './workflow-attention.js'
import './workflow-attention.js'
import { WorkflowResources } from './workflow-resources.js'
import { WorkflowNotifications } from './workflow-notifications.js'
import './worktree-timeout.js'
import {
  inspectDesktopWorktree,
  removalIsSafe,
  removeDesktopWorktree,
  worktreeCleanupDecision,
} from './session-worktree-cleanup.js'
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
  installCopilotCli,
  updateCopilotCli,
} from './copilot-maintenance.js'
import {
  isCopilotUpdateChannel,
  writeCopilotAutoUpdate,
} from './copilot-auto-update.js'
import {
  buildPluginInstallArgs,
  buildRemoteMcpAddArgs,
  buildResourceMutationArgs,
  buildSkillInstallArgs,
  type CopilotResourcesState,
  DEFAULT_COPILOT_RESOURCES_STATE,
  isCopilotResourceAction,
  isCopilotResourceKind,
} from './copilot-resources.js'
import { isLauncherShellUrl } from './renderer-trust.js'
import {
  isLocalFilesystemPath,
  isPathWithinRoot,
  isSessionTabId,
} from './external-targets.js'
import {
  composeFileQuote,
  readFileQuote,
} from './file-quote.js'
import { type CollectionAction } from './session-collections.js'
import './session-collections.js'
import type { FileQuote } from './source-selection.js'
import {
  checkedWslEmail,
  emailAttachmentFromBytes,
  fileOpenable,
  type FileViewResult,
  locateInRoots,
  type OpenFileResult,
  previewWslEmail,
  readEmailAttachment,
  readFileAsset,
  readFileView,
  readViewerAsset,
  resolveInRoot,
} from './file-view.js'
import {
  listWorkspaceFolder,
  workspaceFolderEntry,
  type WorkspaceFolderOpenResult,
} from './workspace-folder.js'
import {
  copyWorkspaceFile,
  writeFileReference,
} from './file-clipboard.js'
import {
  validCopySize,
  verifiedWslPath,
  wslCopyPath,
  wslOpenable,
} from './wsl-file-copy.js'
import {
  openStagedEmailAttachment,
  pruneEmailAttachments,
} from './email-attachment-staging.js'
import { spawnNodePty } from './node-pty-backend.js'
import { GitService } from './git-service.js'
import { projectActivity } from './git-branch.js'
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
import {
  type GitNotesRequestOutcome,
  removeWorkspaceGitDiffNotes,
} from './git-diff-notes.js'
import {
  composeAddDiffNotesPrompt,
  composeNoteQuestionPrompt,
} from './git-prompt.js'
import { configureWindowsProcessWatchdogReporter } from './windows-process-watchdog.js'
import {
  describeProcessExit,
  observeProcessFailures,
} from './process-diagnostics.js'
import { fanOutReadiness } from './fan-out-readiness.js'
import { runWslFanOut } from './wsl-fan-out.js'
import type {
  WslFanOutPaste,
  WslFanOutRequest,
} from './types.js'
import {
  assertPermissionPresetSupported,
  PERMISSION_PRESET_INFO,
  type PermissionCapabilities,
  permissionCompatibilityWarning,
  type PermissionPreset,
} from './permission-presets.js'
import { type SessionPermissionMode } from './permission-modes.js'
import './permission-modes.js'
import {
  type CopilotProviderConfig,
  isCopilotProviderType,
  providerEnvironment,
  validateProviderConfig,
} from './provider-config.js'
import {
  PtySession,
  type PtySessionExit,
} from './pty-session.js'
import {
  agentCliHelp,
  type AgentCliResolution,
  antigravityDataRoot,
  AntigravitySessionDiscovery,
  antigravitySessionStored,
  claudeProjectTrusted,
  claudeSessionCwd,
  claudeSessionStored,
  codexAcceptsMcpOverride,
  CodexSessionDiscovery,
  codexSessionsRoot,
  resolveAgentCli,
  storedOtherCliConfig,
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
  cliSkillsLocations,
  provisionExistingCliPrWorkflowSkills,
  provisionPrWorkflowSkillsForCli,
} from './pr-workflow-skills.js'
import './reviewer-settings.js'
import {
  isReviewerCli,
  type OtherCli,
  SESSION_CLIS,
  type SessionCli,
  sessionCliLabel,
} from './session-cli.js'
import { withNativeCliUpdatePreference } from './cli-update-preferences.js'
import './codex-npm-update.js'
import '../cli/runtime-core.js'
import { killProcessTree } from './process-tree.js'
import {
  fetchForgePullEvidence,
  type ForgePullEvidenceSnapshot,
  type ParsedForgeEndpoint,
  resolveTrustedForgeEndpoint,
  resolveVerifiedForgeKind,
} from './pr-forge-evidence.js'
import {
  buildCopilotOneShotReviewerArgs,
  buildOtherCliReviewerCliArgs,
  CLAUDE_REVIEWER_SETTINGS_FILE,
  claudeBypassesPermissions,
  claudeTrustFolderForCheckout,
  cleanupReviewerSeatCredentials,
  otherCliReviewerOneShot,
  recoverSweptReviewerCredentials,
  resolveCopilotReviewerPreset,
  resolveOtherCliReviewerArgs,
  reviewerHelperDirAccess,
  reviewerPromptLine,
  shutdownActiveReviewerSeats,
  snapshotReviewerSeat,
  type TempReviewerGroup,
  TempReviewerRegistry,
  type TempReviewerSeat,
} from './pr-temp-reviewers.js'
import {
  MEETING_REVIEWER_BRIEF_FILE,
  meetingReviewerBrief,
  type MeetingReviewerGroup,
  meetingReviewerPromptLine,
  MeetingReviewerRegistry,
  type MeetingReviewerSeat,
} from './meeting-reviewers.js'
import {
  parseStripHideRequest,
  StripRetention,
} from './strip-retention.js'
import {
  conversationProcessArgs,
  helpListsFlag,
  type IncompatibleField,
  otherCliModelSelection,
  type PerCliConfig,
  withoutUnusableSelection,
} from './agent-cli-settings.js'
import { assertAntigravityForkVersion } from './antigravity-fork.js'
import './codex-side-chat.js'
import {
  isForkSessionId,
  supportsSessionFork,
} from './copilot-rpc.js'
import {
  type ClosedDesktopSession,
  type CloseIntent,
  type DesktopSessionArchive,
  isCatalogTab,
  normalizeCatalogId,
  type RecentClose,
  recordDesktopSessionClose,
} from './desktop-session-catalog.js'
import { workspaceRoomProblem } from './desktop-config.js'
import './desktop-config.js'
import { copilotSessionRoot } from './session-fork.js'
import {
  readSessionStart,
  worktreeNameFor,
} from './session-store-discovery.js'
import { storedSessionCwd } from './session-catalog.js'
import {
  isRemoteSessionId,
  isValidSessionId,
} from './session-id.js'
import { createOtherCliWorktree } from './session-worktree-launch.js'
import {
  newSessionOptions,
  newSessionTitle,
} from './session-name.js'
import {
  savedWslWorktree,
  wslWorktreeChoice,
  wslWorktreeList,
} from './wsl-worktree-workspace.js'
import {
  PromptDraft,
  renameCommand,
} from './session-name-sync.js'
import {
  heldKeysText,
  isPassiveTerminalInput,
  type SessionTaskSend,
  taskPasteSequence,
} from './session-task.js'
import type { ToolPromptInsert } from '../renderer/tool-window-state.js'
import { readPackSource } from './skill-packs.js'
import './pack-scope.js'
import type { PluginChange } from './wsl-protocol.js'
import {
  isPrWorkflowSkillName,
  TrustScreenTracker,
} from './bundled-skills.js'
import {
  MAX_MEETING_PARTICIPANTS,
  MEETING_ID_PATTERN,
  MEETING_STATE_FILE,
  type MeetingDelivery,
  MeetingError,
  MeetingHub,
  realMeetingTimers,
} from './meeting.js'
import { MAX_SESSION_CHAT_POST_CHARS } from './session-chat-types.js'
import { deliveryExpiresAt } from './deliver-pr.js'
import { FollowUpMeetingConfirmations } from './meeting-follow-up.js'
import './meeting-settings.js'
import { minorDeferralRounds } from './review-deferral.js'
import './pr-review-limit.js'
import { type PrVerificationMode } from './pr-verification.js'
import './pr-verification.js'
import { clearVerificationCopies } from './pr-verification-session.js'
import {
  DEFAULT_MAX_SESSION_TABS,
  MAX_MAX_SESSION_TABS,
} from './session-tab-limit.js'
import { MeetingOutbox } from './meeting-delivery.js'
import { MeetingWrites } from './meeting-writes.js'
import {
  guestContactKey,
  GuestStallNotices,
  meetingStalls,
  meetingWaitingOn,
} from './meeting-contact.js'
import { promptFirstLine } from './meeting-turns.js'
import { NativeLocalHosts } from './native-local-host.js'
import './session-activity.js'
import {
  cleanTopic,
  MAX_MEETING_POST_CHARS,
  MAX_MEETING_REPLY_CHARS,
  roundPaths,
} from './meeting-messages.js'
import {
  cleanGuestName,
  GUEST_ENDPOINT_FILE,
  GUEST_HELPER,
  GUEST_HELPER_SH,
  GUEST_ID_PATTERN,
  GUEST_MCP_SERVER_NAME,
  GUEST_SEATS_FILE,
  guestDeliveryText,
  type GuestDeps,
  guestHelperCommand,
  guestInvitation,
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
  type MeetingRequest,
  type MeetingResponse,
  prepareMeetingSessionEnvironment,
  pruneMeetingFolders,
  writeMeetingFile,
} from './meeting-session.js'
import { GitResolverClaims } from './git-resolver.js'
import './pr-review-checkout.js'
import {
  inspectSessionWorktree,
  listLinkedWorktrees,
  readWorktreeBranch,
  resolveLinkedWorktree,
  sameFolderOnDisk,
} from './git-discovery.js'
import type {
  DesktopSessionTab,
  FanOutResult,
  SessionFolderMissing,
  SessionWorktreeInfo,
} from './types.js'
import {
  nearestExistingParent,
  repairedWorkspaceName,
  type ReplacementChecks,
  validateReplacement,
} from './folder-recovery.js'
import { realPathNative } from './real-path.js'
import './loopback-peer.js'
import './meeting-grants.js'
import {
  hostPath,
  isSameOrInside,
  samePath,
} from './host-path.js'
import { desktopPosixPath } from './posix-executables.js'
import './linux-autostart.js'
import {
  CLAUDE_SIDE_CHAT_ARGS,
  isSideChatOtherCli,
  otherCliSideChatWarning,
  SIDE_CHAT_PERMISSION_WARNING,
  sideChatProfile,
} from './side-chat.js'
import {
  resolveCopilotBinary,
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
  isResumeMode,
  type ResumeMode,
} from './resume-args.js'
import { type SessionLaunchConfig } from './session-launch.js'
import './session-launch.js'
import {
  type CredentialName,
  isCredentialName,
  protectedStorage,
  secretEnvArgs,
  SecureCredentialStore,
} from './secure-credentials.js'
import {
  activateTab,
  addDormantTab,
  adoptCopilotTitle,
  closeTab,
  confirmTabRename,
  createBackgroundTab,
  createTab,
  EMPTY_TABS_STATE,
  fanOutAvailableSlots,
  MAX_TEMP_REVIEWER_TABS,
  ownedSessionWorktree,
  regularTabCount,
  renameTab,
  setTabLaunchConfig,
  setTabPermissionMode,
  setTabProcessId,
  setTabStatus,
  type TabsState,
  touchTab,
  visibleSessionTabs,
} from './session-tab-machine.js'
import { SessionNavigation } from './session-navigation.js'
import type {
  CopilotResolution,
  DesktopEvent,
  DesktopState,
  RestoredTab,
  RevealPathResult,
  SidebarView,
  WorkspaceProfile,
} from './types.js'
import { discardUnopenedDeb } from './update-artifact.js'
import {
  DesktopUpdateController,
  type DesktopUpdateState,
} from './update-controller.js'
import './update-controller.js'
import {
  UsageService,
  UsageServiceUnavailableError,
} from './usage-service.js'
import './terminal-update.js'
import { withShutdownDeadline } from './shutdown-deadline.js'
import {
  browserSessionPaths,
  protectBrowserSessionsRoot,
} from './browser-session.js'
import './codex-terminal-mcp.js'
import {
  supportsVoiceRetry,
  VOICE_RETRY_DELAYS,
  VOICE_START_TIMEOUT,
} from './codex-voice.js'
import { canCopyWslSkills } from './session-tools-policy.js'
import { LinuxDesktopControl } from './linux-desktop-control.js'
import {
  DesktopControl,
  DesktopControlError,
} from './desktop-control.js'
import './desktop-control-session.js'
import {
  browserProfilePaths,
  selectBrowserProfileId,
  SHARED_BROWSER_PROFILE_ID,
} from './browser-profile.js'
import {
  browserProfileHasPartition,
  clearBrowserStorage,
  pruneBrowserLaunches,
  pruneBrowserProfiles,
  removeBrowserLaunch,
  removeBrowserProfileSettings,
} from './browser-cleanup.js'
import { shareDevtoolsSettings } from './browser-devtools-settings.js'
import './browser-history.js'
import './browser-permissions.js'
import './browser-zoom.js'
import type { BrowserBounds } from './browser-debug-types.js'
import { MigrationService } from './migration-service.js'
import { recoverMigrationReport } from './migration-import.js'
import { assertMigrationWritersStopped } from './migration-writers.js'
import type {
  MigrationChoices,
  MigrationSelection,
  WslRepair,
} from './migration-types.js'
import { CliQuotaService } from './cli-quota-service.js'
import {
  emptyCliQuotasState,
  usesHostCliQuota,
} from './cli-quota-types.js'
import type {
  PreparedStatusLineSpawn,
  StatusLineBridgeSkipReason,
} from './cli-statusline-bridge.js'
import {
  confirmMeetingPrompt,
  coWorkMeetingParty,
  coWorkTabFolder,
  deliveryGrants,
  endMeetingJournal,
  lostMeetingDeliveries,
  meetingBlockReason,
  meetingJournalTurns,
  meetingParty,
  meetingPromptChecks,
  meetingPromptSettled,
  meetingPromptShown,
  meetingReader,
  meetingReaders,
  meetingRoot,
  pumpMeetingOutbox,
  reportBlockedDeliveries,
  sessionAnswers,
  sessionDialogMayBeOpen,
  sessionLastOutputAt,
  tabOfSession,
} from './main-meeting-delivery.js'
import {
  confirmWslAction,
  deliverToGuest,
  guestHostTitle,
  guestRoot,
  inviteWslSession,
  linuxPulls,
  meetingRoster,
  reviewSettings,
  wslInvitations,
  wslMeetingFor,
  wslMeetings,
  wslToolsFor,
} from './main-wsl-meetings.js'
import {
  captureMeetingStart,
  forgetMeetingSession,
  handleMeetingCommand,
  meetingGrants,
  meetingStatus,
  meetingViews,
  nativeLocalReviewDelivery,
  nativeReviewerSession,
  onMeetingIdle,
  onMeetingRecord,
  restoreGuestSeats,
  startGuestMcp,
  stoppedMeetingSession,
} from './main-meeting-commands.js'
import {
  cancelTempSeatLaunch,
  cleanupTempReviewerSeat,
  clearTempSeatTimer,
  explicitHttpOriginFromGitOrigin,
  finishMcpTempReviewers,
  handleTempSeatRequest,
  launchTempReviewerSeat,
  reconcileTempReviewerSeatEvidence,
  refreshLinuxPull,
  requireDeliveryEvidence,
  roundMcpTempReviewers,
  settleTempSeatLaunch,
  startTempReviewersMcp,
  startTempSeatRoundTimer,
  stopAndCloseTempReviewerTabOnly,
  teardownTempReviewerSeats,
  tempSeatLaunchCancelled,
  type TempSeatLaunchControl,
  waitMcpTempReviewers,
  withTempSeatArea,
  writeTempReviewerBrief,
} from './main-pr-reviewers.js'
import {
  discardMeetingReviewerArea,
  hiddenReviewerSlotsInUse,
  joinMeetingCopilotSeat,
  launchLinuxReviewer,
  meetingCopilotSeatOf,
  meetingPreflight,
  meetingReviewerAction,
  meetingReviewerPlacesUsed,
  meetingSeatJoinMs,
  meetingSeatJoinTimers,
  MeetingTrustDeclined,
  onMeetingCopilotSeatSilent,
  onMeetingCopilotSeatSwitched,
  onMeetingReviewerExit,
  onMeetingReviewerJoined,
  onMeetingReviewerSeatGone,
  prepareMcpReview,
  reapMeetingReviewers,
  releaseMeetingReviewerSeat,
  resolveMeetingHostTab,
  retryHostedReviewer,
  settleMeetingReviewerGate,
  startMeetingReviewers,
  trustReviewerFolderOnce,
  withMeetingSeatArea,
} from './main-meeting-reviewers.js'
import {
  activateToolProject,
  activeWorkspaceRegularTabId,
  carryStandalonePeekToHost,
  createToolWindow,
  deliverPromptToSession,
  focusedDocumentReviewer,
  gitViewShown,
  insertToolPrompt,
  lastDockedToolSession,
  lastFocusedWorkspaceTab,
  logBrowserError,
  notifyToolWindows,
  pendingToolFlushes,
  pendingToolPrompts,
  recomputeGitPause,
  requestingToolPrompts,
  requestToolWindowFlush,
  saveBrowserRecording,
  sessionForTools,
  sessionWindows,
  sharedBrowserHistory,
  sharedBrowserZoom,
  sharedSitePermissions,
  shellWindowByContentsId,
  toolWindowMayClose,
  toolWindowState,
  updateWindowPeek,
  validatedLastDockedSession,
  windowPeeks,
  writePromptPaste,
} from './main-tool-windows.js'
import {
  applyGlobalShortcut,
  consumeStartupVisibility,
  copyDiagnosticsToClipboard,
  dockSessionTab,
  handleDesktopEvent,
  handleSecondInstance,
  isCopilotResolved,
  persistProfileTabs,
  popOutSessionTab,
  rebuildTrayMenu,
  refreshMenus,
  rememberCloseBehavior,
  restoreMainWindow,
  setLaunchAtLogin,
  showNotification,
  showSessionLog,
} from './main-window-tray.js'
import {
  ambiguousCloseSummarySessions,
  antigravityMeetingTabTag,
  assertSideChatParent,
  checkedOtherCliArgs,
  claimOtherCliSession,
  createOtherCliSession,
  discoveredCloseSummarySessions,
  invalidateCopilotModelCatalog,
  listSessionClis,
  meetingTabTags,
  meetingTabTagsFolder,
  newMeetingTabTag,
  otherCliCanFork,
  otherCliEnvironment,
  otherCliHelps,
  otherCliLaunchArgs,
  otherCliSessionInFolder,
  OtherCliSettingsError,
  otherCliSideChatArgs,
  otherCliSideChatFolder,
  type OtherCliSideChatStart,
  persistReviewerSettings,
  requireWorkspaceFolder,
  SessionFolderMissingError,
  supportsCodexInline,
  tabFolderProblem,
  unverifiedSwitchSources,
  verifiedCloseSummaryIds,
} from './main-other-cli.js'
import {
  createGeneralWorkspace,
  observe,
  restoreSavedWorkspaceTabs,
  restoreTabsForProfile,
  selectWorkspace,
  updateWorkspaceProfile,
  workspaceTabToShow,
} from './main-workspaces.js'
import {
  broadcastCopilotSettingsState,
  broadcastSettingsPreferences,
  broadcastUpdateState,
  COPILOT_MAINTENANCE_BLOCKS_SESSIONS,
  copilotUserSettingsPath,
  type DesktopSettingsSnapshot,
  installApplicationMenu,
  recoverMainWindowPage,
  resolvedCopilot,
  resourceCopilotEnvironment,
  revealOnStartup,
  sameSnapshotBytes,
  settingsSnapshot,
  updateDesktopPreferences,
} from './main-settings-windows.js'
import {
  assertUpdateIdle,
  assertUpdateReady,
  prepareUpdateSessions,
  type UpdateSleepTarget,
} from './main-app-update.js'
import {
  cancelAllCloseSummaries,
  cancelCloseSummariesForTab,
  cancelCloseSummary,
  cancelCloseSummaryForSender,
  CLOSE_SUMMARY_SAVE_FAILED,
  type CloseSummaryReady,
  closeSummaryRequests,
  desktopCatalogId,
  matchesCloseSummarySession,
  prepareCloseSummary,
  renameFromHistory,
  setTabSessionId,
  summaryNoteRevisions,
  takeCloseSummary,
  titleRequests,
  verifyDiscoveredCloseSummary,
} from './main-close-summary.js'
import {
  catalogWorkspace,
  closedCatalogSession,
  closedNativeKey,
  coldCatalogTabs,
  desktopSessionArchive,
  editDesktopSessionArchive,
  editSessionCollection,
  listDesktopSessions,
  listSessionHistory,
  openCatalogSessions,
  openDesktopCatalogSession,
  openNativeKey,
  openSessionFromHistory,
  previewSessionTransfer,
  recentTarget,
  reopenThrough,
  requireCatalogConversation,
  requireCatalogFolder,
  requireCollectionMember,
  saveDesktopSessionSummary,
} from './main-session-catalog.js'
import {
  type AgentSwitchReview,
  isProtectedSession,
  staleSwitch,
  switchFolder,
  switchProgram,
  switchRecipients,
  switchSessionAgent,
  switchSettings,
  switchSource,
} from './main-agent-switch.js'
import {
  assertGitNotesSender,
  gitDiffNotes,
  gitDiffNotesService,
  gitNotesRepo,
  gitNotesRequests,
  hasActiveReservedTurn,
  sendWslGitNoteQuestion,
  submitGitNotesRequest,
  validGitDiffContext,
  validGitFilePath,
  validGitRepoId,
} from './main-git-notes.js'
import {
  assertFileTabSender,
  assertMainWindowSender,
  bindFileSelection,
  connectedFileClient,
  equivalentFileLocations,
  filePosition,
  fileRoots,
  openWslFile,
  outsideLocation,
  pathExists,
  quoteDestination,
  quoteTrust,
  showFileInPanel,
  trustedFile,
  workspaceFolderContext,
  workspaceFolderContextCurrent,
  wslFolderClient,
} from './main-file-tabs.js'
import {
  activeQuotaSpawns,
  BACKGROUND_START_ARGUMENT,
  bestEffortUsage,
  broadcastCliQuotas,
  createUpdateController,
  observeWslSession,
  PACKAGE_SMOKE_ENVIRONMENT,
  PACKAGE_SMOKE_READY_MARKER,
  quotaState,
  retireAndCleanupQuotaSpawn,
} from './main-usage-update.js'
import {
  COPILOT_RESOLUTION_REFRESH_DELAYS_MS,
  DESKTOP_STOP_SHORTCUT,
  DESKTOP_STOP_SHORTCUT_LABEL,
  dormantFolderReads,
  FallbackDestinationChangedError,
  GLOBAL_TOGGLE_SHORTCUT,
  managedTabs,
  pendingProfileRestores,
  pendingRestarts,
  profilesWithSessionTabs,
  queueTabTransition,
  reportWslCleanup,
  SESSION_NAME_POLL_MS,
  sessionCwdGenerations,
  sessionOutputSequences,
  sessionWorktreeGitDirs,
  shuttingDown,
  tabTransitionQueue,
  unrestoredProfileTabs,
  WORKTREE_BRANCH_POLL_MS,
  wslFolderActivity,
} from './main-state.js'
import {
  gitTrustStore,
  installGitShortcut,
  noteTurn,
  pruneTurnCheckpoints,
  sessionStateOf,
  toggleBrowserGit,
  turnCheckpointRuntime,
} from './main-git-runtime.js'
import {
  appLogPath,
  assertTrustedIpcSender,
  assertTrustedSettingsSender,
  browserSessionRoot,
  configPath,
  iconPath,
  protectedCredentialPath,
  sessionLogPath,
  settingsUrl,
  shellUrl,
} from './main-paths.js'
import {
  attentionItems,
  automaticProjectReady,
  automaticSlots,
  automaticTurnLimit,
  automaticTurns,
  automationScope,
  beginAutomaticLaunch,
  checkIssueDelivery,
  checkLocalReview,
  checkPullReview,
  checkWslReview,
  interruptAutomaticProject,
  launchAutomationTask,
  linkTaskContext,
  meetingDeliveryNotices,
  noteReviewActivity,
  pendingAutomaticLaunches,
  projectSource,
  readyToCloseAutomation,
  type ReserveAutomationWorktree,
  reviewRuns,
  ruleRefused,
  startLocalReview,
  startWslReview,
  taskContext,
  workflowsPaused,
  workflowViews,
} from './main-automation.js'
import {
  endAutomatic,
  followupPermission,
  followupReady,
  followupTab,
  interruptAutomatic,
  linuxPromptReady,
  linuxTabProfile,
  promptHash,
  releaseAutomatic,
  taskHandoffBlocked,
  watchLinuxPrompt,
  workflowDestinationBlocked,
} from './main-followups.js'
import {
  clearDetachedReviewHold,
  collectKnownReviewerSessionIds,
  currentRunReviewLaunchIds,
  isReviewerTask,
  knownReviewerSessionIds,
  lookupReservedTaskSession,
  purgeResolvedLegacyReviewerSession,
  reportingReviews,
  reviewerAreaBase,
  reviewerTasks,
  reviewLaunches,
  runningReviews,
  sameRealPath,
  sanitizeLegacyReviewerTabsInConfig,
  unverifiedProvenanceLaunchIds,
  validReviewerTask,
} from './main-reviewer-tasks.js'
import {
  linuxPullReserved,
  retireReviewQueue,
  reviewCandidates,
  ruleReviewsNewPulls,
  startPrReview,
  startTieredPrReview,
} from './main-review-launch.js'
import {
  assertSessionCommandSender,
  destroySessionWindow,
  focusSessionWindow,
  keepUnsentInput,
  navigableSessionIds,
  openDocument,
  ownsSessionTerminal,
  requestNewSession,
  restoredSelections,
  selectionBeforeLaunch,
  sessionIsFocused,
  sessionWindowChatState,
  sessionWindowData,
  sessionWindowId,
  sessionWindowTitle,
  snapshot,
  syncTabState,
  syncWorkspaceState,
  terminalPullContext,
  terminalPullRequests,
  terminalWindow,
  unsentInputs,
} from './main-session-windows.js'
import {
  anyCopilotSessionStored,
  FAN_OUT_MAX,
  finalizeSessionArgs,
  pendingFanOutPastes,
  prepareDesktopControlEnvironment,
  prepareSessionTools,
  type SessionSpawnPlan,
  sessionToolEnv,
  type SessionToolLaunch,
  sessionToolSetupFailed,
  sessionWorktreeIn,
  startedSessions,
  validatedLaunchArgs,
  WSL_WORKTREE_BRANCH_POLL_MS,
  wslFanOutPastes,
} from './main-session-launch.js'
import {
  activateWorkspace,
  assertSavedTabCapacity,
  assertWorkspaceListed,
  codexStartupUpdate,
  codexUpdateState,
  confirmWslWorktree,
  createSessionTab,
  holdStartingWorkspace,
  isScriptedDevLaunch,
  NOT_A_PROJECT_WORKTREE,
  registerNewProfileTab,
  reportOtherCliFolder,
  type RuleLaunch,
  SessionCapacityError,
  type SessionTabOptions,
  settleEndedTempSeat,
  shouldProvisionCliSkills,
  startCodexStartupUpdate,
  startingWorkspaceSessions,
  startWslWorktreeSession,
  wslDiscovery,
  wslSessionClient,
  wslSessionWorktrees,
  type WslSideStart,
  wslTabWorktrees,
  wslWorktreesTold,
} from './main-session-start.js'
import {
  canControlSessionChat,
  forkAntigravityTab,
  forkSideChat,
  startWslChat,
} from './main-side-chats.js'
import {
  createSessionWithAttachments,
  dialogChoices,
  filePickers,
  openAttachmentPicker,
  withSessionChoices,
  type WslLaunchFiles,
} from './main-attachments.js'
import {
  activateSessionTab,
  cancelInputBeforeClose,
  copilotNames,
  flushSessionName,
  followActiveTabWorkspace,
  forgetSessionName,
  type GeneratedRename,
  generatedRenames,
  heldInput,
  heldInputStages,
  inputTransitionPending,
  knownSessionName,
  otherCliInput,
  promptDrafts,
  publishSessionNames,
  recordSubmittedRename,
  refreshSessionNames,
  renamesSent,
  scheduleHeldInput,
  sendSessionRename,
  sessionNameAction,
  sessionNameRoots,
  skillProvisioningFailed,
  suspendHeldInput,
  syncSessionName,
  terminalSizes,
  wslDeliveryHolds,
  wslLocalConversations,
  wslReviewIntents,
} from './main-session-names.js'
import {
  abortDesktopSend,
  confirmDesktopSend,
  desktopRecipient,
  desktopSendBlocker,
  desktopSendBound,
  desktopSendQuiet,
  type DesktopSendRequest,
  desktopSendSnapshot,
  desktopSendsStarting,
  desktopSendTurns,
  enableKeepGoing,
  endDesktopSends,
  finishKeepGoing,
  keepGoingCheck,
  keepGoingLoops,
  keepGoingMoreRefusal,
  noteDesktopSendInput,
  nudgeKeepGoing,
  pasteWslPrompt,
  pauseForScheduleLock,
  pollWslPrompt,
  promptRelay,
  receiptOverdue,
  reportDesktopSendFailure,
  reserveWslReceipt,
  retireDesktopSendScope,
  sameSessionRecipient,
  scheduleRetryAt,
  scheduleSetupRefusal,
  sendOccurrence,
  sendSessionCommand,
  sendSessionTask,
  sessionRecordedPrompt,
  sessionTaskAvailability,
  startDesktopSends,
  stopKeepGoing,
  unsentDesktopSends,
  wslPasteLanded,
  wslPasteReadyToEnter,
  wslPromptReady,
  wslPromptRecovery,
} from './main-desktop-sends.js'
import {
  confirmWslInput,
  editableSchedule,
  heldRecipient,
  KEEP_GOING_TAB,
  launchProjectSchedule,
  previousRunBusy,
  projectTarget,
  receiptConfirmation,
  removeProjectSchedules,
  tickProjectSchedules,
} from './main-schedules.js'
import {
  assertMeetingWindow,
  assertRunWindow,
  inviteHost,
} from './main-meeting-windows.js'
import {
  askToRemoveWorktree,
  closeByUser,
  closeSessionTab,
  currentCloseSequence,
  explicitCloses,
  openTabUsesFolder,
  provisionalCatalogTabs,
  type SessionCloseOptions,
  sidebarOrder,
  stopAllSessions,
  tabsStoppedForShutdown,
  type ToolRelease,
  withSessionWorktree,
  worktreeCloses,
} from './main-session-close.js'
import {
  checkCatalogTarget,
  copilotTab,
  isSavedSideParent,
  parentsFirst,
  prepareWslRestart,
  restartFromWindow,
  runsInWorkspaceFolder,
  wakingTabs,
  type WslCatalogLaunch,
} from './main-session-restart.js'
import {
  askDesktopApproval,
  desktopControlTab,
  desktopSessionRefusal,
  terminalPrompts,
} from './main-desktop-control.js'
import {
  checkTransferWorktree,
  type LinuxTransferTarget,
  transferDigest,
  transferFilters,
  transferProfile,
  transferRecipient,
  transferWindow,
  wslInputKind,
} from './main-session-transfer.js'
import {
  gitCursorDraft,
  noteOtherCliInput,
  notePromptInput,
  voiceStarts,
} from './main-prompt-input.js'
import {
  insertBundledSkill,
  linuxPluginContext,
  packContext,
  packViews,
  skillImports,
} from './main-skills.js'
import {
  assertWslRepairIdle,
  browserForSender,
  canManageCloseSummary,
  checkMigrationIdle,
  documentActor,
  getMigrationService,
  migrationRequest,
  openSelectedProfile,
  openWorkflowUrl,
  ownsActiveSession,
  panelActor,
  recordingFlag,
  recordingId,
  recordingTab,
  refreshQuotas,
  requestReopenInMain,
} from './main-ipc-helpers.js'

export let migrationService: MigrationService | null = null
export let pendingSessionCreations = 0
function setPendingSessionCreations(value: typeof pendingSessionCreations): typeof pendingSessionCreations { return pendingSessionCreations = value }

let usageService: UsageService | null = null
function setUsageService(value: typeof usageService): typeof usageService { return usageService = value }
export let cliQuotaService: CliQuotaService | null = null
let usageQuitCleanupComplete = false
export let preparingUpdate = false
export let updatePreparationFailed = false
function setUpdatePreparationFailed(value: typeof updatePreparationFailed): typeof updatePreparationFailed { return updatePreparationFailed = value }
let updateQuitTimer: NodeJS.Timeout | undefined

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

function recoverUpdateAttempt(): void {
  if (quittingAllSessions) return
  clearTimeout(updateQuitTimer)
  if (preparingUpdate) { setUpdatePreparationFailed(true); return }
  setInstallInProgress(false)
  setExplicitQuitRequested(false)
  usageService?.resumeCollection()
  wslTelemetry.setEnabled(desktopConfig.showCliUsage)
  if (desktopConfig.showCliUsage) void cliQuotaService?.setEnabled(true).catch(() => {})
  updateController?.installationDidNotQuit()
  // The sessions the install stopped stay stopped: they are shown as such, and can be resumed.
  settleTabsStoppedForShutdown()
  refreshMenus()
}

function startUsageCollection(): void {
  if (usageService || quittingAllSessions) return
  setUsageService(new UsageService(join(app.getPath('userData'), 'usage.sqlite'), process.env.COPILOT_HOME || join(app.getPath('home'), '.copilot'),
    (message) => { void writeAppLog(`Usage: ${message}`).catch(() => {}) }))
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
function setMainWindow(value: typeof mainWindow): typeof mainWindow { return mainWindow = value }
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
export function operationNotice(message: string): void {
  setWorkflowNotice(message)
  broadcastState()
}



let focusedPeekTabId: string | null = null
function setFocusedPeekTabId(value: typeof focusedPeekTabId): typeof focusedPeekTabId { return focusedPeekTabId = value }
// Only the saved mode controls window ownership. Config may be tentative while a write is pending.
export let multipleDocuments = false
function setMultipleDocuments(value: typeof multipleDocuments): typeof multipleDocuments { return multipleDocuments = value }
export let switchingDocuments = false
export let waitingForLauncher = false

export function activeFocusedPeekTabId(): string | null {
  if (multipleDocuments) return focusedDocumentReviewer()
  if (!focusedPeekTabId) return null
  const valid = tabsState.tabs.some((tab) => (
    tab.id === focusedPeekTabId && Boolean(tab.tempReviewer) && tab.workspaceProfileId === desktopConfig.activeProfileId
  ))
  if (!valid) { focusedPeekTabId = null; return null }
  return focusedPeekTabId
}

export function requestPeekReviewerInMain(tabId: string, peekKey: string): void {
  if (focusedPeekTabId !== tabId) {
    focusedPeekTabId = tabId
    refreshMenus()
  }
  const window = mainWindow
  if (!window || window.isDestroyed()) return
  window.webContents.send('desktop:peek-reviewer-request', { tabId, peekKey })
}

export let settingsWindow: BrowserWindow | null = null
export let tray: Tray | null = null
export let credentialStore: SecureCredentialStore | null = null
export let updateController: DesktopUpdateController | null = null
export let desktopControl: DesktopControl | LinuxDesktopControl | null = null
let desktopOverlay: import('./desktop-capture.js').DesktopOverlay | null = null
let desktopScreenLocked = false
let updateCheckTimer: NodeJS.Timeout | null = null
let copilotResolutionRefreshTimer: NodeJS.Timeout | null = null
let copilotResolutionProbePromise: Promise<{ resolution: CopilotResolution; sequence: number }> | null = null
let copilotResolutionProbeSequence = 0
let copilotResolutionRefreshFailureState = EMPTY_RESOLUTION_REFRESH_FAILURE_STATE
export let installInProgress = false
function setInstallInProgress(value: typeof installInProgress): typeof installInProgress { return installInProgress = value }
export let quittingAllSessions = false
export let explicitQuitRequested = false
function setExplicitQuitRequested(value: typeof explicitQuitRequested): typeof explicitQuitRequested { return explicitQuitRequested = value }
let trayHintShown = false
export let closePromptWindow: BrowserWindow | null = null
function setClosePromptWindow(value: typeof closePromptWindow): typeof closePromptWindow { return closePromptWindow = value }
let closePromptAbort: AbortController | null = null
function setClosePromptAbort(value: typeof closePromptAbort): typeof closePromptAbort { return closePromptAbort = value }
let quitAfterClosePrompt = false
function setQuitAfterClosePrompt(value: typeof quitAfterClosePrompt): typeof quitAfterClosePrompt { return quitAfterClosePrompt = value }
export let desktopConfig: DesktopConfig = { ...DEFAULT_DESKTOP_CONFIG }
function setDesktopConfig(value: typeof desktopConfig): typeof desktopConfig { return desktopConfig = value }
let configWriteQueue: Promise<void> = Promise.resolve()
/** Set when an unreadable desktop.json could not be preserved: never replace the only copy. */
export let configWritesBlocked = false
function setConfigWritesBlocked(value: typeof configWritesBlocked): typeof configWritesBlocked { return configWritesBlocked = value }
export let workspaceUpgradeSource: Buffer | undefined
function setWorkspaceUpgradeSource(value: typeof workspaceUpgradeSource): typeof workspaceUpgradeSource { return workspaceUpgradeSource = value }
export let settingsWarning: string | undefined
function setSettingsWarning(value: typeof settingsWarning): typeof settingsWarning { return settingsWarning = value }

function useSettingsSnapshot(snapshot: DesktopConfigReadSnapshot, writesBlocked: boolean): void {
  setDesktopConfig(snapshot.config)
  setMultipleDocuments(desktopConfig.multipleDocuments)
  setConfigWritesBlocked(writesBlocked || !!snapshot.readOnlyReason)
  setSettingsWarning(snapshot.readOnlyReason ?? (writesBlocked ? 'Settings are read-only until recovery is complete.' : undefined))
  workspaceUpgradeSource = snapshot.upgradeWorkspaceDefaults ? snapshot.rawBytes ?? undefined : undefined
}
let pendingFallbackExclusiveCreate = false
function setPendingFallbackExclusiveCreate(value: typeof pendingFallbackExclusiveCreate): typeof pendingFallbackExclusiveCreate { return pendingFallbackExclusiveCreate = value }
let appLogWriteQueue: Promise<void> = Promise.resolve()
let nextTabSequence = 1
function takeNextTabSequence(): number { return nextTabSequence++ }
export let copilotCapabilities: CopilotCapabilities = { ...EMPTY_COPILOT_CAPABILITIES }
let capabilityProbeGeneration = 0
let capabilityProbe: {
  resolution: CopilotResolution
  generation: number
  promise: Promise<CopilotCapabilities>
} | null = null
export let copilotMaintenance: CopilotMaintenanceState = { ...DEFAULT_COPILOT_MAINTENANCE_STATE }
function setCopilotMaintenance(value: typeof copilotMaintenance): typeof copilotMaintenance { return copilotMaintenance = value }
export let copilotResources: CopilotResourcesState = { ...DEFAULT_COPILOT_RESOURCES_STATE }
function setCopilotResources(value: typeof copilotResources): typeof copilotResources { return copilotResources = value }

export let tabsState: TabsState = EMPTY_TABS_STATE
function setTabsState(value: typeof tabsState): typeof tabsState { return tabsState = value }
export const sessionNavigation: SessionNavigation = new SessionNavigation()
/** The one pending activity broadcast, for every tab: see `scheduleActivityBroadcast`. */
let activityBroadcastTimer: NodeJS.Timeout | null = null
function setActivityBroadcastTimer(value: typeof activityBroadcastTimer): typeof activityBroadcastTimer { return activityBroadcastTimer = value }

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
const linuxWorktrees = new WslWorktreeLifecycle({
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
function setGitService(value: typeof gitService): typeof gitService { return gitService = value }
let gitServiceStopped = false
let gitShutdown: Promise<void> | undefined
/** Ask the main window for its new-session dialog, where the session is named before it starts (menu and tray). */
// Mirrors the renderer's saved choice so the View menu can check the right items.
export let sidebarView: SidebarView = { group: 'workspace', order: 'manual' }

/** Repositories sessions were asked to resolve a pull in (Resolve with Copilot). */
export const gitResolvers: GitResolverClaims = new GitResolverClaims()


/** A hardened Git runner, as the Git panel has, for the changes an outside host attaches; null without Git. */
let meetingRunner: Promise<GitRunner | null> | null = null
export function meetingGitRunner(): Promise<GitRunner | null> {
  meetingRunner ??= resolveGitExecutable().then((executable) => executable?.supported
    ? new GitRunner({ gitPath: executable.path, gitVersion: executable.version, hooksDirectory: join(app.getPath('userData'), 'git-no-hooks') })
    : null)
  // Git installed later is found on the next try.
  void meetingRunner.then((runner) => { if (!runner) meetingRunner = null })
  return meetingRunner
}


export function gitServiceInstance(): GitService | null {
  if (gitServiceStopped || shuttingDown()) return null
  gitService ?? setGitService(new GitService({
    getRuntime: async () => {
      const executable = await resolveGitExecutable()
      return executable ? { executable, runner: new GitRunner({ gitPath: executable.path, gitVersion: executable.version, hooksDirectory: join(app.getPath('userData'), 'git-no-hooks') }) } : null
    },
    trustStore: gitTrustStore(),
    worktreeGithubApi: (signal) => githubCliApi(app.getPath('userData'), signal),
    resolveProject: (profileId) => desktopConfig.profiles.find((profile) => profile.id === profileId)?.path ?? null,
    onProgress: (subscriberId, profileId, event) => {
      shellWindowByContentsId(subscriberId)?.webContents.send('desktop:git-progress', { profileId, event })
    },
    onChanged: (subscriberId, profileId, view) => {
      shellWindowByContentsId(subscriberId)?.webContents.send('desktop:git-changed', { profileId, view })
    },
    // A branch switch rewrites files, so it is refused while a session in the project is working and otherwise confirmed in a native window.
    sessionActivity: (profileId) => projectActivity(tabsState.tabs, profileId, Date.now()),
    // A repository a session was asked to resolve a pull in: the panel's writes there wait for it.
    resolverFor: (folder) => gitResolvers.forFolder(folder, sessionStateOf),
    // Folders the profile's sessions report running in; the service lists those that are worktrees of its repositories.
    sessionWorktrees: (profileId) => tabsState.tabs.flatMap(tab => {
      const cwd = tab.sessionCwd ?? tab.launchWorktreePath
      return tab.workspaceProfileId === profileId && cwd ? [cwd] : []
    }),
    storageTerminalFolders: () => projectToolService?.storageTerminalFolders() ?? [],
    storageReviewerRoot: reviewerAreaBase(),
    withStorageWorktree: withSessionWorktree,
    // A dormant CLI may have only a saved checkout path. Keep it protected even before its first restart.
    liveSessionFolders: () => tabsState.tabs.flatMap((tab) => {
      if (tab.status !== 'dormant') return tab.status !== 'completed' && tab.status !== 'crashed' ? [tab.sessionCwd ?? null] : []
      if (dormantFolderReads.has(tab.id)) return [null]
      const folder = tab.sessionCwd ?? tab.launchWorktreePath
      return folder ? [folder] : []
    }),
    // Discarding saves a copy of each tracked file here first, and sends untracked files to the Recycle Bin (never deletes them outright).
    snapshotDirectory: join(app.getPath('userData'), 'git-discarded'),
    trash: (absolutePath) => shell.trashItem(absolutePath),
    confirm: async (_profileId, request, subscriberId) => {
      // Asked over the window the request came from: a Git tab's own window, or the main one.
      const window = (subscriberId === undefined ? null : shellWindowByContentsId(subscriberId)) ?? mainWindow
      if (!window || window.isDestroyed()) return false
      const answer = await dialog.showMessageBox(window, {
        type: request.danger ? 'warning' : 'question', buttons: [request.confirmLabel, 'Cancel'], defaultId: 1, cancelId: 1, noLink: true,
        title: request.title, message: request.title, detail: request.detail,
      })
      return answer.response === 0
    },
    // Hidden or minimized windows (including tray mode), shutdown and migration all pause refreshing.
    // Match recomputeGitPause, including Git panels in visible session windows.
    shouldPause: () => shuttingDown() || !gitViewShown(),
  }))
  return gitService
}


/**
 * Tool starts and completions change a tab's activity line many times a second. They are shown at most a second late,
 * by one broadcast for all tabs. A timer per tab sent the whole state once a second for every busy tab: five sessions
 * working meant five full snapshots a second, each built and sent to every window.
 */
export function scheduleActivityBroadcast(): void {
  if (activityBroadcastTimer) return
  setActivityBroadcastTimer(setTimeout(() => {
    setActivityBroadcastTimer(null)
    // Nothing is left to show it to once the app is closing.
    if (shuttingDown()) return
    syncTabState()
    broadcastState()
  }, 1_000))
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

function settingsPreloadPath(): string {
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

const sessionLogs = new SessionLogs(sessionLogPath)

configureWindowsProcessWatchdogReporter((message) => void writeAppLog(message))

export let deliveryJournal: WorkflowDeliveries | null = null
export let deliveryError: string | null = null
function setDeliveryError(value: typeof deliveryError): typeof deliveryError { return deliveryError = value }
function meetingDeliveryNotice(delivery:MeetingDelivery,error:unknown):void {
  if(error instanceof WorkflowDeliveryRejected){
    const key=delivery.id??delivery.meetingId
    if(meetingDeliveryNotices.get(key)===error.message)return
    meetingDeliveryNotices.set(key,error.message)
  }else {
    if(deliveryError)return
    setDeliveryError('Meeting handoff history could not be saved; automatic delivery is disabled.')
  }
  broadcastState()
}
export let workflowStore: WorkflowStore | null = null
function setWorkflowStore(value: typeof workflowStore): typeof workflowStore { return workflowStore = value }
export let workflowError: string | null = null
function setWorkflowError(value: typeof workflowError): typeof workflowError { return workflowError = value }
export let workflowNotice: string | null = null
function setWorkflowNotice(value: typeof workflowNotice): typeof workflowNotice { return workflowNotice = value }
export const taskWarnings: TaskWarnings = new TaskWarnings(message => { void writeAppLog(message) })

export function taskStoreUnavailable(): void {
  if (!workflowError) void writeAppLog('Task tracking: store unavailable')
  setWorkflowError('Task tracking is unavailable. Your terminal sessions remain usable.')
}
export let followups: WorkflowFollowups | null = null
function setFollowups(value: typeof followups): typeof followups { return followups = value }
export let followupError: string | null = null
function setFollowupError(value: typeof followupError): typeof followupError { return followupError = value }
let followupOpening: Promise<WorkflowFollowups> | null = null
/** The PR loops' checked GitHub writes and their receipts (pr-loop-posts.ts); opened with follow-ups. */
export let prPosts: PrLoopPosts | null = null
export let prPostsError: string | null = null
let prPostTimer: NodeJS.Timeout | null = null
export let automations:WorkflowAutomations|null=null
function setAutomations(value: typeof automations): typeof automations { return automations = value }
export let automationError:string|null=null
function setAutomationError(value: typeof automationError): typeof automationError { return automationError = value }
let automaticPauseRequest=0

export function automationViews():{rules:AutomationRule[];previews:AutomationPreview[]} {
  try {if(automations?.failed)setAutomationError('Automatic work stopped after a storage failure. Restart Desktop to recover.');return {rules:automations?.views()??[],previews:automations?.previews()??[]}}
  catch {setAutomationError('Automation history is unavailable; automatic work is disabled.');automations?.stop();return {rules:[],previews:[]}}
}
export const automationCloses: AutomationSessionCloses = new AutomationSessionCloses()


function openAutomations():WorkflowAutomations {
  if(automations)return automations
  if(!deliveryJournal||deliveryError||!workflows())throw new Error('Workflow storage is unavailable')
  let apiPromise:ReturnType<typeof githubCliApi>|null=null
  const controller=new WorkflowAutomations(join(app.getPath('userData'),'workflow-automations.sqlite'),{
    source:projectSource,
    api:async(path,paged)=>{apiPromise??=githubCliApi(app.getPath('userData'));try{return await (await apiPromise)(path,paged)}catch(error){apiPromise=null;throw error}},
    changed:()=>broadcastState(),interrupt:interruptAutomaticProject,scopeKey:automationScope,ready:automaticProjectReady,
    capacity:projectId=>({active:automaticSlots(projectId).size,tabLimit:desktopConfig.maxSessionTabs}),
    deliveries:()=>shuttingDown()?[]:tabsState.tabs.flatMap(tab=>{
      if(!tab.issueDelivery || tab.sideChat || !['running','approval-needed'].includes(tab.status))return []
      const profile=desktopConfig.profiles.find(p=>p.id===tab.workspaceProfileId)
      if(!profile || profile.wsl?.name!==tab.wslDistro)return []
      const session=managedTabs.get(tab.id)?.session
      return session?[{tab,session}]:[]
    }),
    launch:launchAutomationTask,
    deliveryCompleted:(live, evidence)=>automationCloses.delivered(live, evidence),
    closeCompleted:allowed=>automationCloses.poll(allowed, readyToCloseAutomation, (id, valid) =>
      closeSessionTab(id, { automation: valid })),
    loadReviewQueue:async()=>{if(reviewQueue||existsSync(join(app.getPath('userData'),QUEUE_FILE)))await openReviewQueue()},
    reviewQueueOn:repository=>reviewQueue?.reviews(repository)===true,
  })
  setAutomations(controller)
  setAutomationError(null)
  if (!startupConfigPending) controller.start()
  return controller
}

// On upgrade, recover identity from the original worktree folder even if Git has switched branches.
function restoreDeliveryMarkers(controller:WorkflowAutomations|null):void {
  // A rule can move projects after launch. The saved worktree belongs to the original profile.
  let receipts:Set<string>|undefined
  if (controller) {
    try { receipts=new Set(controller.previews().flatMap(p=>p.deliveryBranch?[p.deliveryBranch]:[])) }
    catch {
      controller.stop()
      setAutomationError('Automation history is unavailable; automatic work is disabled.')
    }
  }
  for (const profile of desktopConfig.profiles) for (const tab of profile.tabs) {
    if (!tab.ownsLaunchWorktree || !tab.launchWorktreePath || tab.sideChat || tab.issueDelivery!==undefined) continue
    const folder=basename(tab.launchWorktreePath)
    // V1 retained owned checkouts after rule deletion and history pruning. Only deliveries
    // pre-created owned Copilot tabs. For other CLIs conservatively count matching delivery
    // names (worktreeNameFor truncates the slug to 24 characters before adding six hex digits).
    if (!tab.cli || receipts?.has(folder) || /^desktop-fix-issue-[1-9][0-9]{0,13}-[a-f0-9]{6}$/.test(folder))
      tab.issueDelivery=true
    else if (receipts) tab.issueDelivery=false
  }
}

export async function prepareIssueSkills(cli: SessionCli) {
  if (!shouldProvisionCliSkills(cli)) throw new Error('Delivery skills unavailable')
  await provisionPrWorkflowSkillsForCli(cli, bundledPrWorkflows().tools)
}


export async function launchIssueDelivery(rule:AutomationRule, delivery:IssueDelivery, event:AutomationEvent, authorized:()=>boolean, reserve?:ReserveAutomationWorktree) {
  const {projectId, repository} = rule
  const {cli} = delivery
  const runner = await meetingGitRunner()
  const current = () => authorized() && !shuttingDown() && !migrationService?.exclusive
  if (!runner || rule.template !== 'assigned-issue' || !current()) throw new AutomationLaunchRefused('Issue delivery is unavailable')
  const prompt = deliveryPrompt(delivery, repository, event.key, event.head)
  const snapshot = {repository, headRepository:repository, branch:event.branch, head:event.head, base:event.head,
    open:true, checks:'absent' as const, feedback:[]}
  let profile: Awaited<ReturnType<typeof checkIssueDelivery>>
  try {
    profile = await checkIssueDelivery(projectId, delivery)
    if (profile.wsl) throw new Error('Use Linux delivery.')
    assertSavedTabCapacity(projectId)
    if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new Error('Session tab limit reached')
    await prepareIssueSkills(cli)
  } catch {
    throw new AutomationLaunchRefused('Check CLI, model, skill and meeting availability, workspace permissions and tab capacity')
  }
  const verify = async (cwd:string, branch:string) => {
    await verifyWorkflowCheckout(cwd, {...snapshot, branch}, runner, gitTrustStore())
    // Match native delivery's single fetch and push requirement, even with an explicit pushurl.
    for (const flags of [[], ['--push']]) {
      const result = await runner.run({cwd, kind:'read', args:['remote','get-url',...flags,'--all','origin'], timeoutMs:15_000, maxStdoutBytes:4096})
      const urls = result.stdout.toString('utf8').trim().split(/\r?\n/)
      if (result.exitCode !== 0 || result.stdoutTruncated || result.cancelled || result.timedOut ||
          urls.length !== 1 || githubRemoteRepository(urls[0]!) !== repository) throw new Error('Unexpected origin destination')
    }
  }
  const { start } = await prepareRuleBase(profile.path, runner, gitTrustStore(), { repository, head:event.head, branch:event.branch }).catch(error => { throw ruleRefused(error) })
  if (cli === 'codex') {
    const args = await otherCliResolution(cli, true)
      .then(resolution => otherCliMeetingArgs(cli, newMeetingTabTag(), resolution, profile.path, true))
      .catch(() => [])
    if (!args.length) throw new AutomationLaunchRefused('Check Codex MCP settings. Enable copilot-meeting and allow Desktop’s HTTP address and review tools.')
  }
  if (cli === 'antigravity') {
    const url = guestMcp.url()
    if (!url || !await configureAntigravityMeetingMcp(url).catch(() => false)) {
      throw new AutomationLaunchRefused('Check Antigravity MCP settings. Enable copilot-meeting at the running Desktop address or let Desktop manage the entry.')
    }
  }
  // Meetings use the workspace's full reviewer configuration, including an explicitly empty override.
  const workspace = desktopConfig.profiles.find(p => p.id === projectId)
  if (!workspace) throw new AutomationLaunchRefused('Select an existing local workspace')
  const settings = reviewSettings(workspace)
  const problem = await meetingPreflight(workspace, false)
  if (problem) throw new AutomationLaunchRefused(problem)
  const latest = desktopConfig.profiles.find(p => p.id === projectId)
  if (!latest || reviewSettings(latest) !== settings) throw new AutomationLaunchRefused('Reviewer settings changed. Try again.')
  if (!current() || !automaticProjectReady(projectId)) throw new AutomationLaunchRefused('Automatic work is paused or busy')
  // Keep maintenance out between this check and the session's own launch guard, including worktree creation.
  if (cli === 'copilot' && copilotBeingReplaced) throw new AutomationLaunchRefused(COPILOT_MAINTENANCE_BLOCKS_SESSIONS)
  const pending=beginAutomaticLaunch(projectId)
  if (cli === 'copilot') setPendingSessionCreations(pendingSessionCreations + 1)
  // From here onward even a failure might have created a checkout. Never refund or retry it automatically.
  try {
    const title = 'Fix issue #' + event.key.split('/').at(-1)
    const branch = worktreeNameFor(title)
    const path = await createOtherCliWorktree(branch, {
      cwd:profile.path, env:process.env, worktreeTimeoutMinutes:desktopConfig.worktreeTimeoutMinutes,
    }, gitTrustStore(), start)
    pending.path=path
    let consumed = false
    const scheduledSpawn: typeof spawnNodePty = (file, args, options) => spawnNodePty(file, args, options, () => {
      const tab = tabsState.tabs.find(t => t.id === pending.tabId)
      if (consumed || !current() || !tab?.launchWorktreePath || !sameRealPath(path, options.cwd)) throw new LaunchBlocked('Issue delivery cancelled')
      // Use the resolved path that the tab saves, even when the original project path was a link.
      reserve?.(branch, tab.launchWorktreePath)
      consumed = true
      return interactivePromptArgs(cli, prompt, file)
    })
    const checkSwitch = async (cwd:string) => {
      if (!current() || !sameRealPath(path, cwd) || sameRealPath(profile.path,cwd)) throw new Error('Issue checkout changed')
      const linked = await resolveLinkedWorktree(profile.path, cwd)
      if (linked?.branch !== branch) throw new Error('Issue branch changed')
      await verify(cwd, branch)
    }
    // The default branch may have moved on by now. The deliver-pr skill brings in what it needs before merging.
    if (!await assignmentStillCurrent(await githubCliApi(app.getPath('userData')), repository, event)) throw new Error('Issue assignment changed')
    await createSessionTab(profile, 'new', null, [], null, title, {
      ...(cli==='copilot'?{}:{cli}), scheduledSpawn, issueDelivery:true, worktreePath:path, authorizeAutomatic:current, checkSwitch,
    },null,null,(id,session)=>{pending.tabId=id;pending.session=session})
    if (!consumed) throw new Error('Issue session did not start')
    if (pending.tabId && pending.session && managedTabs.get(pending.tabId)?.session === pending.session && current())
      automationCloses.started(pending.tabId, pending.session, rule, { kind:'delivery' }, prompt)
    return {deliveryBranch:branch}
  } catch (error) {
    if (error instanceof AutomationLaunchRefused) throw new Error('Check issue worktree and session')
    throw error
  } finally {
    if (cli === 'copilot') setPendingSessionCreations(pendingSessionCreations - 1)
    pendingAutomaticLaunches.delete(pending)
    broadcastState()
  }
}

/** Starts one review of a new pull request, in its own worktree of the default branch. It never contains the pull request's code. */
export async function launchPullReview(rule:AutomationRule, choice:PullReview, event:AutomationEvent, authorized:()=>boolean, reserve:(worktreeName:string)=>void, recheck:()=>Promise<void>) {
  const { projectId, repository } = rule
  const { cli } = choice
  const number = pullRequestNumber(repository, event.key)
  const title = 'Review PR #' + number
  const current = () => authorized() && !shuttingDown() && !migrationService?.exclusive
  const project = desktopConfig.profiles.find(p => p.id === projectId)
  if (!project) throw new AutomationLaunchRefused('Select an existing project for this rule', 'rule')
  /** What passes by itself. It is checked first, so waiting for a slot never starts a WSL distribution. */
  const free = () => {
    if (!current() || !automaticProjectReady(projectId)) throw new AutomationLaunchRefused('Automatic work is paused or busy')
    if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new AutomationLaunchRefused('Close a session tab and retry')
    try { assertSavedTabCapacity(projectId) }
    catch { throw new AutomationLaunchRefused('Close a saved tab in this project and retry') }
    if (!project.wsl && cli === 'copilot' && copilotBeingReplaced) throw new AutomationLaunchRefused(COPILOT_MAINTENANCE_BLOCKS_SESSIONS)
  }
  free()
  const runner = project.wsl ? null : await meetingGitRunner()
  if (!project.wsl && !runner) throw ruleRefused(new RuleRefusal('git'))
  let start: string
  try {
    const found = runner ? await checkLocalReview(projectId, choice, event, runner) : await checkWslReview(projectId, choice, event, title)
    if (found.repository !== repository) throw new RuleRefusal('origin')
    start = found.start
  } catch (error) {
    if (error instanceof AutomationLaunchRefused) throw error
    throw ruleRefused(error)
  }
  // Missing identity prevents automatic closing, not the already authorized review.
  const source = async () => {
    const result = await projectSource(projectId, repository, rule.owner)
    if (result.owner !== rule.owner) throw new Error('Review source changed')
    return result.api
  }
  const account = await source().then(api => api('user')).catch(() => null) as { id?: number } | null
  const viewer = account?.id
  const marker = viewer && Number.isSafeInteger(viewer) && viewer > 0 ? 'desktop-review:' + randomUUID().replaceAll('-', '') : undefined
  const prompt = pullReviewPrompt(choice, repository, event.key, marker)
  // The checks can take a while. The pull request must still be the one that was chosen, open and ready.
  await recheck()
  free()
  const pending = beginAutomaticLaunch(projectId)
  setPendingSessionCreations(pendingSessionCreations + 1)
  // From here on a worktree may exist, so nothing is refunded or tried again by itself.
  try {
    const name = worktreeNameFor(title)
    reserve(name)
    let consumed = false
    const initialArgs = (file:string) => {
      if (consumed || !current()) throw new LaunchBlocked('Pull request review cancelled')
      consumed = true
      return interactivePromptArgs(cli, prompt, file)
    }
    const onCreated = (id:string, session:PtySession) => {
      pending.tabId = id
      pending.session = session
      reviewRuns.set(id, { session, projectId, worked:false, finished:false })
    }
    const verify = (at:{ repository:string; head:string; branch:string }) => {
      if (!current() || at.repository !== repository || at.head !== start || at.branch !== name) throw new Error('The review worktree changed')
    }
    const started = Date.now()
    if (runner) await startLocalReview(projectId, choice, title, name, start, runner, { current, initialArgs, onCreated, verify })
    else await startWslReview(project, choice, title, name, start, { current, initialArgs, onCreated, verify }, recheck)
    if (!consumed) throw new Error('The review session did not start')
    if (marker && viewer && pending.tabId && pending.session && managedTabs.get(pending.tabId)?.session === pending.session && current())
      automationCloses.started(pending.tabId, pending.session, rule, { kind:'review',
        verify: async valid => hasRuleReview(await source(), { repository, number, viewer, marker, started }, valid) }, prompt)
    return { worktreeName:name }
  } catch (error) {
    void writeAppLog('A pull request review did not start: ' + (error instanceof Error ? error.message : String(error))).catch(() => {})
    if (error instanceof AutomationLaunchRefused) throw new Error('Check the review worktree and session')
    throw error
  } finally {
    setPendingSessionCreations(pendingSessionCreations - 1)
    pendingAutomaticLaunches.delete(pending)
    broadcastState()
  }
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

/** Held keystrokes belong to the person. Never append them to an unsubmitted paste or a new session. */
async function releaseLinuxTyping(held:string[], replay?: (input:string)=>void) {
  if (replay) {
    for (const input of held) replay(input)
    return
  }
  setWorkflowNotice('The Linux follow-up stopped. Inspect and clear any unsent automatic prompt before continuing.')
  broadcastState()
  // Offer plain text only, without terminal commands, navigation sequences or a trailing submission.
  const text=held.join('').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'').replace(/\r\n?/g,'\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,'').replace(/\n+$/,'')
  if (!text) return
  const options:Electron.MessageBoxOptions={
    type:'question',title:'Recover unsent typing',message:'Copy your unsent typing to the clipboard?',
    detail:'The Linux follow-up stopped before your typing could be delivered. Clear any automatic prompt and check the copied text before submitting it. Editing keys are omitted.',
    buttons:['Discard typing','Copy text'],defaultId:1,cancelId:0,noLink:true,
  }
  const result=mainWindow && !mainWindow.isDestroyed() ? await dialog.showMessageBox(mainWindow,options) : await dialog.showMessageBox(options)
  if (result.response===1) clipboard.writeText(text)
}

async function sendLinuxFollowup(controller:WorkflowFollowups,delivery:{id:string;text:string},grant:FollowupGrant,
  pr:import('./workflow-github.js').GithubSnapshot,tab:DesktopSessionTab,session:PtySession):Promise<'sent'|'busy'> {
  const id=tab.id, draft=promptDrafts.get(id), journal=deliveryJournal, store=workflows()
  if (!grant.owner || !draft || !store || !journal || !followupReady(grant)) return 'busy'
  const recipient=desktopRecipient(tab)
  const relay=promptRelay(tab)
  if (!relay || !recipient) return 'busy'
  const current=()=>controller.authorized(grant) && !!linuxTabProfile(tab,session) && !meetingHub.meetingOf(id)
    && promptRelay(tab)===relay && desktopRecipient(tab)===recipient && !workflowDestinationBlocked(recipient)
    && store.active(grant.sessionId)?.id===grant.taskId && !inputTransitionPending(id)
  const verify=async()=>{
    const fresh=await controller.linuxPullMetadata(grant)
    if (!fresh.open || fresh.head!==pr.head || fresh.base!==pr.base || fresh.author!==pr.author
      || fresh.baseBranch!==pr.baseBranch || fresh.branch!==pr.branch || fresh.headRepository!==pr.headRepository) throw new Error('PR changed.')
    return linuxProof(tab,session,pr)
  }
  const proof=await verify()
  if (proof.activity!=='idle' || !current() || !followupReady(grant)) return 'busy'
  const initial=await relay.probe({fresh:true})
  if (!initial?.idle || initial.userMessages===undefined || !current() || !followupReady(grant)) return 'busy'
  const paste=taskPasteSequence(delivery.text)
  if (!journal.begin(delivery.id,current)) return 'busy'
  const held:string[]=[]
  let submitted=false
  heldInput.set(id,held)
  const timer=setTimeout(()=>interruptAutomatic(grant),automaticTurnLimit(grant))
  timer.unref()
  automaticTurns.set(id,{deliveryId:delivery.id,proofOwner:proof.owner,afterOffset:proof.offset,grant,session,timer,stopping:false,authorized:current,digest:promptHash(paste.slice(6,-6))})
  try {
    store.submitted(grant.sessionId,grant.projectId,delivery.text,taskContext(tab))
    draft.note(paste)
    session.write(paste)
    const deadline=Date.now()+1500
    while (!wslPasteLanded(session,delivery.text)) {
      if (Date.now()>=deadline || heldInput.get(id)!==held || automaticTurns.get(id)?.deliveryId!==delivery.id)
        throw new Error('Could not confirm the Linux follow-up text.')
      await new Promise(resolve=>setTimeout(resolve,100))
    }
    const beforeEnter=await verify()
    const status=await relay.probe({fresh:true})
    const run=automaticTurns.get(id)
    if (run?.deliveryId!==delivery.id || run.stopping || !current() || heldInput.get(id)!==held
      || beforeEnter.owner!==proof.owner || beforeEnter.offset!==proof.offset || beforeEnter.activity!=='idle'
      || !status?.idle || status.offset!==initial.offset || status.userMessages!==initial.userMessages
      || !wslPasteReadyToEnter(id,session,delivery.text,draft))
      throw new Error('Linux prompt changed before submission.')
    const output=sessionOutputSequences.get(id)??0
    session.write('\r')
    submitted=true
    draft.note('\r')
    draft.commandOpensNoDialog()
    // Reserve this Enter before replaying keys. The next question may arrive
    // before the Linux history shows the follow-up, so it needs a separate receipt.
    reserveWslReceipt(draft,relay,recipient,output,status.userMessages)
    void watchLinuxPrompt(id,session,delivery.id,proof.offset,proof.owner)
    return 'sent'
  } catch(error) {
    if (automaticTurns.get(id)?.deliveryId===delivery.id) endAutomatic(id,false)
    throw error
  } finally {
    const owned=heldInput.get(id)===held
    if (owned) heldInput.delete(id)
    const replay=owned && submitted && linuxTabProfile(tab,session) && automaticTurns.get(id)?.deliveryId===delivery.id
    if (held.length || !submitted) void releaseLinuxTyping(held,replay ? input=>{notePromptInput(id,input);quoteTrust.get(session)?.noteInput(input);session.write(input)} : undefined)
      .catch(()=>{ setWorkflowNotice('Could not copy the unsent typing. Check the Linux prompt.');broadcastState() })
  }
}

export function followupViews(): FollowupGrant[] {
  try { if(followups?.failed)setFollowupError('Automatic follow-ups stopped after a storage failure. Restart Desktop to recover.'); return followups?.list()??[] }
  catch { setFollowupError('Follow-up history is unavailable; automatic work is disabled.');followups?.stop();return [] }
}
let startupConfigPending=false
let legacyTabSanitizationUnflushed=false
function setLegacyTabSanitizationUnflushed(value: typeof legacyTabSanitizationUnflushed): typeof legacyTabSanitizationUnflushed { return legacyTabSanitizationUnflushed = value }
let configRecoveryHold=false
function setConfigRecoveryHold(value: typeof configRecoveryHold): typeof configRecoveryHold { return configRecoveryHold = value }
/**
 * A review loop ends when its PR is merged or closed; nothing is posted after that (the post path checks the PR is
 * open). The person is told if it merged at a head the loop had not approved, or with the last review's findings open.
 */
async function reportEndedReviews():Promise<void>{
  for(const grant of followups?.list()??[]){
    if(grant.role!=='reviewer')continue
    if(grant.enabled){runningReviews.add(grant.id);continue}
    if(!runningReviews.has(grant.id))continue
    if(grant.health!=='closed'){runningReviews.delete(grant.id);continue}
    if(reportingReviews.has(grant.id))continue
    reportingReviews.add(grant.id)
    try{
      const pull=await (await githubCliApi(app.getPath('userData')))(`repos/${grant.repository}/pulls/${grant.number}`).catch(()=>null)
      const note=endedReviewNote(grant.number,pull,(prPosts?.list()??[]).filter(r=>r.grantId===grant.id&&r.state==='posted'))
      // A failed or unclear read is no answer: the next pass (within a minute) asks GitHub again.
      if(!note)continue
      runningReviews.delete(grant.id)
      setWorkflowNotice(note);broadcastState()
    }finally{reportingReviews.delete(grant.id)}
  }
}
let reservations:ReviewReservations|null=null
function setReservations(value: typeof reservations): typeof reservations { return reservations = value }
/** Which review owns which reviewer folder and worktree (pr-review-reservations.ts). */
export function reviewReservations():ReviewReservations|null{
  if(typeof app.isReady==='function'&&!app.isReady())return null
  try{return (reservations ?? setReservations(new ReviewReservations(join(app.getPath('userData'),'pr-review-reservations.json'))))}catch{return null}
}
let sweeping=false
/**
 * A review that ended (merged, closed, stopped, or a start that failed) and whose tab is gone leaves its worktree in
 * the person's project, its ref, its Copilot home and a dead session's token: remove them, by the record that says
 * they are this desktop's. A worktree with changes is kept for the person, and said so once.
 */
export async function sweepReviewerAreas():Promise<void>{
  const store=reviewReservations()
  if(!store||sweeping)return
  sweeping=true
  try{
    for(const record of store.list()){
      // A kept worktree is the person's until they remove it; then its ref and folder go, and the PR can be reviewed again.
      // A kept folder a clean removal left behind (`detachedAt`: only deleting it failed) is not the person's: it is tried again here.
      // However, if a kept record still has a pending rotated Codex credential (`codexAuthSync`), retry syncing it first.
      if(reviewLaunches.has(record.launchId))continue
      const temporary=record.reviewer.startsWith('temp:')
      if(!temporary&&record.kept&&!record.codexAuthSync&&record.detachedAt===undefined&&existsSync(record.checkout))continue
      if(unverifiedProvenanceLaunchIds.has(record.launchId)){
        if(!record.taskId){
          unverifiedProvenanceLaunchIds.delete(record.launchId)
        }else{
          const retryLookup=lookupReservedTaskSession(record.taskId)
          if(retryLookup.status==='failed')continue
          if(retryLookup.status==='resolved'){
            knownReviewerSessionIds.add(retryLookup.sessionId)
            if(await purgeResolvedLegacyReviewerSession(retryLookup.sessionId)){
              setLegacyTabSanitizationUnflushed(true)
              await persistConfig().catch(()=>{})
            }
            if(legacyTabSanitizationUnflushed||configWritesBlocked||configRecoveryHold)continue
          }
          unverifiedProvenanceLaunchIds.delete(record.launchId)
        }
      }
      if(!currentRunReviewLaunchIds.has(record.launchId)&&!record.reviewer.startsWith('temp:')&&!record.reviewer.startsWith('meeting:')){
        if(startupConfigPending||legacyTabSanitizationUnflushed||configWritesBlocked||configRecoveryHold)continue
      }
      if(tempReviewers.list().some(g=>g.stage!=='ended'&&[...g.requiredSeats.values()].some(s=>s.launchId===record.launchId)))continue
      if(meetingReviewers.holdsLaunch(record.launchId))continue
      const grant=record.taskId?followups?.list().find(g=>g.taskId===record.taskId&&g.role==='reviewer'):undefined
      if(grant?.enabled)continue
      const open=[...managedTabs.values()].some(({session})=>session.sessionCwd&&sameRealPath(session.sessionCwd,record.checkout))
      if(open)continue
      // A locked verification copy may have outlived the reviewer. The dirty checkout stays untouched.
      if(temporary&&resolve(record.root)===resolve(reviewerAreaBase(),record.launchId)){
        if(!await clearVerificationCopies(record.root))await writeAppLog('Could not remove temporary PR verification copies. Will retry.').catch(()=>{})
      }
      if(temporary&&record.kept&&!record.codexAuthSync&&record.detachedAt===undefined&&existsSync(record.checkout))continue
      const credOutcome = await recoverSweptReviewerCredentials(record, store)
      if (credOutcome === 'retry-sync') continue
      if (record.kept && record.detachedAt === undefined && existsSync(record.checkout)) continue
      const removal=await removeReviewerAreaDetailed(record,await meetingGitRunner(),record.detachedAt!==undefined?{detachedAt:record.detachedAt,folderRetries:1}:undefined).catch(():ReviewerAreaRemovalResult=>({outcome:'kept',reason:'git-failed'}))
      if(record.taskId)reviewerTasks.delete(record.taskId)
      if(removal.outcome==='removed')await store.release(record.launchId)
      else if(removal.reason==='detached')await store.keep(record.launchId,removal.detachedAt)
      else if(record.detachedAt!==undefined&&removal.reason==='dirty'){await store.undetach(record.launchId);setWorkflowNotice(`Files were saved in the leftover review folder of PR #${record.number}, so it was kept: ${record.checkout}. Look at it, then delete the folder.`);broadcastState()}
      else if(!record.kept){await store.keep(record.launchId);setWorkflowNotice(`The review worktree of ${record.repository.startsWith('meeting/')?`meeting ${record.repository.slice(8)}`:`PR #${record.number}`} has changes, so it was kept: ${record.checkout}. Look at it, then remove it with git worktree remove.`);broadcastState()}
    }
  }finally{sweeping=false}
}

export const tieredReviews: TieredReviews = new TieredReviews(() => MAX_TEMP_REVIEWER_TABS - hiddenReviewerSlotsInUse(), () => broadcastState())

/**
 * Review a PR (docs/pr-loops-plan.md, Phases 2-3): the person's consent, a same-repository PR by the person's own account,
 * a project whose origin is that repository, the desktop's own clone at the PR head, a sandboxed session there with the
 * first review as its first prompt, and then the review loop.
 */
export const githubPollBudget: GithubPollBudget=new GithubPollBudget()
export let linuxReviews:LinuxReviewJobs|undefined
function setLinuxReviews(value: typeof linuxReviews): typeof linuxReviews { return linuxReviews = value }
export function openLinuxReviews() {
  if (linuxReviews) return linuxReviews
  const tasks=workflows()
  if (!tasks) throw new Error('Task storage is unavailable.')
  const profile=(id:string)=>desktopConfig.profiles.find(p=>p.id===id)
  const jobs=new LinuxReviewJobs(join(app.getPath('userData'),'linux-reviews.sqlite'),{
    tasks,budget:githubPollBudget,source:projectSource,paused:workflowsPaused,changed:()=>broadcastState(),
    async project(id) {
      const p=profile(id)
      if (!p?.wsl || !await distributionRunning(p.wsl)) throw new Error('Start the original WSL distribution before reviewing.')
      const target=p.wsl
      const settings=reviewSettings(p)
      const {reviewers}=await meetingRoster(p,true)
      return {workspace:wslKey(target),settings,client:()=>wsl.forProfile(id),reviewer:()=>wsl.reviewer(target,()=>{}),
        reviewers:reviewers.map(seat=>{
          const {model,reasoningEffort}=seat.cli==='copilot'?seat.launch:seat.config
          return {id:seat.id,cli:seat.cli,...(model?{model}:{}),...(reasoningEffort?{reasoningEffort}:{})}
        })}
    },
    allowed(id,workspace,settings) {
      const p=profile(id)
      return !!p?.wsl && wslKey(p.wsl)===workspace && (settings===undefined || reviewSettings(p)===settings)
        && !workflowsPaused(id) && !preparingUpdate && !shuttingDown() && !migrationService?.exclusive
    },
    capacity(id,repo,number) {
      const grants=followups?.list().filter(g=>g.enabled)??[]
      return automaticProjectReady(id) && hiddenReviewerSlotsInUse()<MAX_TEMP_REVIEWER_TABS
        && grants.length+tempReviewers.activeCount()*2+jobs.count() <= (jobs.has(repo,number)?5:4)
        && !linuxPullReserved(repo,number,grants)
    },
    async confirm(id,url,body,current) {
      const p=profile(id)
      return !!p?.wsl && await confirmWslAction(p,'Post this Linux review comment?',url+'\n'+body,current)
    },
  })
  setLinuxReviews(jobs)
  const tick=()=>{if (!shuttingDown())void jobs.tick().catch(()=>{setWorkflowNotice('Check Linux review storage in Tasks.');broadcastState()})}
  setInterval(tick,60_000).unref()
  tick()
  return jobs
}

/**
 * "review PR 287" / "watch PR 286 and fix the review feedback", typed by the person in a Copilot tab. A review starts in
 * the background (cloning and launching outlast the helper's request) and reports back in that tab's task notice; a fix
 * loop starts here, for this conversation's task, with the person's own account as the reviewer whose feedback counts.
 */
export async function startPrLoopFromChat(tab:DesktopSessionTab,sessionId:string,asked:import('./pr-loop-request.js').PrLoopRequest):Promise<MeetingResponse>{
  const profile=desktopConfig.profiles.find(candidate=>candidate.id===tab.workspaceProfileId)
  if (profile?.wsl) return {ok:false,message:'Use pr-start from the original WSL conversation.'}
  const runner=await meetingGitRunner()
  const tierSettings = profile?.tieredReview ?? desktopConfig.tieredReview
  const tiered = asked.kind === 'review' && tierSettings.tier !== 'existing'
  let repository=asked.repository
  if(!repository){
    if(!profile||profile.general||!runner)return {ok:false,message:'Name the PR by its URL: this conversation is not in a project with a GitHub origin.'}
    const origin=await runner.run({cwd:profile.path,args:['remote','get-url','origin'],kind:'read',timeoutMs:30_000,maxStdoutBytes:64_000}).catch(()=>null)
    repository=origin&&origin.exitCode===0?githubRemoteRepository(origin.stdout.toString('utf8').trim()):null
    if(!repository)return {ok:false,message:'Name the PR by its URL: this project\'s origin is not a github.com repository.'}
  }
  const api=await githubCliApi(app.getPath('userData')).catch(()=>null)
  if(!api)return {ok:false,message:'GitHub CLI is not available; install it and sign in.'}
  if(asked.kind==='review'&&asked.number===null){
    // "review my PR": the person's own open PR here. Several: they choose. None: like /review-pr, wait for the next one.
    if(!profile||profile.general)return {ok:false,message:'Ask from a Copilot tab in the project whose pull request should be reviewed.'}
    let listing:import('./pr-review-queue.js').QueueListing
    try{listing=await reviewCandidates(profile.id,tiered)}catch(error){return {ok:false,message:`GitHub did not list the pull requests: ${error instanceof Error?error.message:'unknown error'}`}}
    const mine=listing.pulls.filter(pull=>pull.reason===null)
    if(mine.length>1)return {ok:true,message:`You have ${mine.length} open pull requests here that can be reviewed: ${mine.slice(0,20).map(pull=>`#${pull.number} ${pull.title}`).join('; ')}. Tell the person to say which one, for example "review PR ${mine[0]!.number}".`}
    if(mine.length===1){asked={...asked,number:mine[0]!.number}}
    else{
      if (tiered) return { ok: false, message: 'No open pull request of yours is available for a tiered review in this workspace.' }
      try{await (await openReviewQueue()).enable(profile.id,repository);broadcastState()}
      catch(error){return {ok:false,message:`No open pull request of yours here can be reviewed now, and new ones could not be watched: ${error instanceof Error?error.message:'unknown error'}`}}
      return {ok:true,message:`No open pull request of yours in ${repository} can be reviewed now, so the desktop waits for the next one: each new PR of yours here gets a sandboxed review loop in its own tab as it opens. Say "stop reviewing new PRs" to turn that off.`}
    }
  }
  if(asked.kind==='fix'&&asked.number===null){
    // "fix my PR": the PR of the branch this conversation is on, read from its own folder.
    const folder=managedTabs.get(tab.id)?.session.sessionCwd
    if(!folder||!runner)return {ok:false,message:'This conversation has no project folder; name the PR by its number.'}
    const read=async(args:string[]):Promise<string|null>=>{const result=await runner.run({cwd:folder,args,kind:'read',timeoutMs:30_000,maxStdoutBytes:64_000}).catch(()=>null);return result&&result.exitCode===0?result.stdout.toString('utf8').trim():null}
    const branch=await read(['symbolic-ref','--quiet','--short','HEAD']),own=githubRemoteRepository(await read(['remote','get-url','origin'])??'')
    if(!branch||!own)return {ok:false,message:'This conversation\'s folder is not on a branch of a github.com repository; name the PR by its number.'}
    const pulls=await api(`repos/${own}/pulls?state=open&head=${encodeURIComponent(`${own.split('/')[0]}:${branch}`)}&per_page=10`).catch(()=>null)
    const found=Array.isArray(pulls)?pulls.filter((pull):pull is {number:number}=>Number.isSafeInteger((pull as {number?:unknown})?.number)):[]
    if(found.length!==1)return {ok:false,message:found.length?`Branch ${branch} has ${found.length} open pull requests; name one by its number.`:`Branch ${branch} has no open pull request in ${own} yet. Create it first, or name the PR by its number.`}
    repository=own;asked={...asked,number:found[0]!.number}
  }
  const number=asked.number as number,url=`https://github.com/${repository}/pull/${number}`
  if (tiered) {
    if (!profile || profile.general) return { ok: false, message: 'Start a tiered review from the workspace that owns the PR.' }
    try {
      await startTieredPrReview(url, profile, tierSettings)
      return { ok: true, message: `Started a ${REVIEW_TIER_LABEL[tierSettings.tier]} review of PR #${number}. The assigned providers receive the PR diff and relevant code for analysis. Track the run and results in Tasks.` }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'The tiered review could not start.' }
    }
  }
  if(asked.kind==='review'){
    // A PR asked for by number that GitHub does not know yet (it is being created in another tab) is waited for.
    const exists=await api(`repos/${repository}/pulls/${number}`).then(()=>true,(error:unknown)=>error instanceof GithubReadFailed&&error.status===404?false:true)
    if(!exists){
      if(!profile||profile.general||!runner)return {ok:false,message:`PR #${number} does not exist in ${repository} yet.`}
      // Waited for only in a project of that repository: the queue starts it from this project's own listing.
      const origin=await runner.run({cwd:profile.path,args:['remote','get-url','origin'],kind:'read',timeoutMs:30_000,maxStdoutBytes:64_000}).catch(()=>null)
      if(!origin||origin.exitCode!==0||githubRemoteRepository(origin.stdout.toString('utf8').trim())!==repository.toLowerCase())
        return {ok:false,message:`PR #${number} does not exist in ${repository} yet, and this project is not that repository; ask again from its project once the PR is open.`}
      try{await (await openReviewQueue()).expect(profile.id,repository,number);broadcastState()}
      catch(error){return {ok:false,message:`PR #${number} does not exist yet, and could not be waited for: ${error instanceof Error?error.message:'unknown error'}`}}
      return {ok:true,message:`PR #${number} does not exist in ${repository} yet. The desktop checks every thirty seconds for the next hour and starts its review as soon as it opens. ${ruleReviewsNewPulls(repository)?'An Automation rule reviews other new pull requests there.':'After the review starts, Desktop also reviews new pull requests of yours in this project. Say "stop reviewing new PRs" to turn off discovery.'}`}
    }
    void startPrReview(url,profile?.id).then(async({profileId})=>{
      setWorkflowNotice(`Review loop started for PR #${number}.`)
      // Like /review-pr's Stage C: once a review started, the next new PRs of the project it used are reviewed too.
      try{await (await openReviewQueue()).enable(profileId,repository!)}catch(error){setWorkflowNotice(workflowNotice + (error instanceof QueueBlocked?` ${error.message}`:' New pull requests could not be watched: GitHub did not list them.'))}
      broadcastState()
    },(error:unknown)=>{setWorkflowNotice(`The review of PR #${number} did not start: ${error instanceof Error?error.message:'unknown error'}`);broadcastState()})
    return {ok:true,message:`Starting a sandboxed review of ${url} in a new tab. It posts its review on the PR and reviews again when the author pushes or replies; you confirm any approval. ${ruleReviewsNewPulls(repository)?'An Automation rule reviews other new pull requests there.':'Once it starts, new pull requests in that project are reviewed the same way as they open (say "stop reviewing new PRs" to turn that off).'} If it cannot start, the Tasks section says why.`}
  }
  try{
    const controller=await openFollowups(),store=workflows()
    const task=store?.active(sessionId)
    if(!task)return {ok:false,message:'This conversation has no tracked task, so there is nothing for a fix loop to continue. Ask again in a new message.'}
    const me=await (await githubCliApi(app.getPath('userData')))('user') as {login?:unknown}
    if(!me||typeof me.login!=='string')return {ok:false,message:'GitHub CLI is not signed in.'}
    const existing=controller.list().find(g=>g.enabled&&g.taskId===task.id)
    if(existing)return {ok:false,message:`This conversation already has a ${existing.role==='author'?'fix loop':'follow-up'} for ${existing.repository} #${existing.number}. Stop it in Tasks first.`}
    const grant=await controller.enroll(task.id,url,[me.login],false,false,{role:'author',includeExisting:true})
    workflows()?.link(grant.sessionId,{pullUrl:url});broadcastState()
    return {ok:true,message:`The fix loop is on for ${url}. Desktop continues this conversation whenever new review feedback from ${me.login} arrives (feedback already on the PR comes first); reply on threads with pr-reply, starting each reply with the marker. It ends when you confirm an approval of the PR's current head, or when the PR is merged or closed.`}
  }catch(error){return {ok:false,message:`The fix loop did not start: ${error instanceof Error?error.message:'unknown error'}`}}
}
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
export function followupDefaultViews():import('./workflow-followups.js').FollowupDefault[]{
  try{return followups?.defaults()??[]}catch{setFollowupError('Project follow-up defaults are unavailable; automatic work is disabled.');followups?.stop();return []}
}
async function ensurePrLoopPosts():Promise<PrLoopPosts>{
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
export async function openFollowups():Promise<WorkflowFollowups> {
  if(followups)return followups
  if(followupOpening)return followupOpening
  followupOpening=(async()=>{
    if(!deliveryJournal||deliveryError||!workflows())throw new Error('Workflow storage is unavailable')
    const api: import('./workflow-github.js').GithubApi = async (path,paged) => (await githubCliApi(app.getPath('userData')))(path,paged)
    if(shuttingDown())throw new Error('Desktop is closing')
    await ensurePrLoopPosts().catch(()=>{})
    const controller=new WorkflowFollowups(join(app.getPath('userData'),'workflow-followups.sqlite'),{
      api,budget:githubPollBudget,source:projectSource,journal:deliveryJournal,projectAvailable:id=>desktopConfig.profiles.some(profile=>profile.id===id),
      postsSettled:id=>prPosts?.settled(id)??false,
      externalReviewerActive:(repo,num)=>tempReviewers.activeForPull(repo,num)!==null || !!linuxReviews?.has(repo,num),
      externalActiveSources:()=>tempReviewers.activeCount()*2+(linuxReviews?.count()??0),
      complete:(task,snapshot,grant)=>{
        const store=workflows(),current=store?.active(task.sessionId)
        if(!store||snapshot.open||snapshot.merged!==true||current?.id!==task.id||current.assignmentId!==task.assignmentId||current.scopeRevision!==task.scopeRevision)throw new Error('Task changed before verified merge completion')
        store.mergeCompleted(task.id,grant.repository,grant.number,snapshot.head,snapshot.base)
      },task:id=>workflowViews().find(task=>task.id===id)??null,permissionKey:followupPermission,
      verifyRepository:async(task,pr,role)=>{
        const tab=followupTab(task)
        if (tab?.wslDistro) {
          const session=managedTabs.get(tab.id)?.session
          if (!session || role==='reviewer' || !followupPermission(task)) throw new Error('Verify the WSL task and session first.')
          await linuxProof(tab,session,pr)
          return
        }
        const folder=tab?managedTabs.get(tab.id)?.session.sessionCwd:null,runner=await meetingGitRunner()
        if(!folder||!runner)throw new Error('Open the local task checkout first')
        if(role==='reviewer'||isReviewerTask(task.id)){
          // The reviewer's clone has no branch: the desktop moves it to the PR's head while it is clean.
          const review=reviewerTasks.get(task.id)
          if(!review||!validReviewerTask(task.id,tab)||!sameRealPath(folder,review.area.checkout))throw new Error('The review session is not in its own checkout')
          await verifyReviewerPolicy(review.area,review.policy)
          const head=await refreshReviewCheckout(runner,review.area,review.origin,pr.head,review.number,pr.base)
          const grant=followups?.list().find(g=>g.enabled&&g.taskId===task.id&&g.role==='reviewer')
          if(grant)followups?.markCheckedOut(grant.id,head,pr.base)
          return
        }
        await verifyWorkflowCheckout(folder,pr,runner,gitTrustStore())
      },
      ready:followupReady,
      send:async(delivery,grant,snapshot)=>{
        const task=workflowViews().find(task=>task.id===grant.taskId),tab=task?followupTab(task):null,session=tab?managedTabs.get(tab.id)?.session:null
        if(tab?.wslDistro && session)return sendLinuxFollowup(controller,delivery,grant,snapshot,tab,session)
        if(!tab||!session||!meetingPromptSettled(tab.id))return 'busy'
        if((grant.role==='reviewer'||isReviewerTask(grant.taskId))&&!validReviewerTask(grant.taskId,tab))return 'busy'
        const ready=await session.prepareMeetingDelivery(grant.sessionId)
        if(!ready()||!controller.authorized(grant)||automaticTurns.has(tab.id)||meetingOutbox.inTurn(tab.id)||meetingOutbox.readyTabs().includes(tab.id)
          ||!automaticProjectReady(grant.projectId,tab.id))return 'busy'
        const result=sendSessionTask(tab.id,delivery.text,true,{
          beforePaste:()=>{
            const store=workflows()
            if(!store||store.active(grant.sessionId)?.id!==grant.taskId)return false
            if(!ready()||!controller.authorized(grant)||!deliveryJournal?.begin(delivery.id,()=>controller.authorized(grant)))return false
            store.submitted(grant.sessionId,grant.projectId,delivery.text)
            const timer=setTimeout(()=>{interruptAutomatic(grant);broadcastState()},automaticTurnLimit(grant));timer.unref()
            automaticTurns.set(tab.id,{deliveryId:delivery.id,grant,session,timer,stopping:false,authorized:()=>controller.authorized(grant)})
            meetingReader(tab.id).expectDesktopPrompt(delivery.text)
            return true
          },
          beforeEnter:()=>automaticTurns.get(tab.id)?.deliveryId===delivery.id&&controller.authorized(grant)&&managedTabs.get(tab.id)?.session===session&&!automaticTurns.get(tab.id)?.stopping,
          aborted:()=>{if(automaticTurns.get(tab.id)?.deliveryId===delivery.id)endAutomatic(tab.id,false)},
        })
        return result.result==='sent'?'sent':'busy'
      },interrupt:interruptAutomatic,changed:()=>{broadcastState();void reportEndedReviews().catch(()=>{})},
    })
    setFollowups(controller);setFollowupError(null);controller.start()
    // A project that had new-PR reviews on keeps them after a restart.
    void openReviewQueue().catch(()=>{})
    return controller
  })()
  try{return await followupOpening}finally{followupOpening=null}
}
export function workflows(): WorkflowStore | null {
  if (typeof app.isReady !== 'function' || !app.isReady() || workflowError) return null
  try { return (workflowStore ?? setWorkflowStore(new WorkflowStore(join(app.getPath('userData'), 'workflows.sqlite')))) }
  catch { taskStoreUnavailable(); return null }
}

export function deliveryViews(): import('./workflow-deliveries.js').WorkflowDelivery[] {
  try {
    return deliveryJournal?.list().map(row=>row.batch && row.state==='uncertain' && !followups?.canRetryBatch(row.scope,row.sessionId)
      ? {...row,retryUnavailable:true as const} : row) ?? []
  }
  catch { setDeliveryError('Handoff history is unavailable; automatic delivery is disabled.'); return [] }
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


export function broadcastState(): void {
  // A periodic notification must not expose a partially reloaded tab list. Migration publishes once it unlocks.
  if (migrationService?.exclusive) return
  activeFocusedPeekTabId()
  for (const preview of terminalPullRequests.values()) if (!preview.current()) preview.controller.abort()
  const { main } = visibleSessionTabs(tabsState)
  if (main && !main.tempReviewer && !main.reviewer && !sessionWindows.has(main.id)) lastDockedToolSession.set(main.workspaceProfileId, main.id)
  projectToolService?.refreshConnections()
  const windowData = sessionWindowData()
  const shared=snapshot(undefined, windowData)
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

// A window may already be visible while the CLI is still starting. Release its
// panel while the tab is still present so the owner can be identified.
function discardFailedSessionTab(id: string, before: ReturnType<typeof selectionBeforeLaunch>): void {
  switchRecipients.delete(id)
  destroySessionWindow(id)
  const wasActive = tabsState.activeTabId === id
  setTabsState(closeTab(tabsState, id))
  if (wasActive && (before.activeTabId === null || tabsState.tabs.some(tab => tab.id === before.activeTabId))) {
    setTabsState({ ...tabsState, activeTabId: before.activeTabId })
  }
  if (lastFocusedWorkspaceTab.get(before.profileId) === id) {
    const previous = [before.remembered, before.saved && restoredSelections.get(before.saved)]
      .find(candidate => candidate && tabsState.tabs.some(tab => tab.id === candidate && tab.workspaceProfileId === before.profileId))
    if (previous) lastFocusedWorkspaceTab.set(before.profileId, previous)
    else lastFocusedWorkspaceTab.delete(before.profileId)
  }
  managedTabs.delete(id)
  forgetSessionName(id)
  terminalSizes.delete(id)
}

let modeTransition = Promise.resolve()
function setModeTransition(value: typeof modeTransition): typeof modeTransition { return modeTransition = value }
export function changeDocumentMode(enabled: boolean): Promise<void> {
  const apply = async (): Promise<void> => {
    if (multipleDocuments === enabled || shuttingDown()) return
    switchingDocuments = true
    try {
      const sources = enabled ? [mainWindow] : [...sessionWindows.values()]
      await Promise.all(sources.map(async window => {
        if (window && !await requestToolWindowFlush({ window, kind: 'panel' })) {
          operationNotice('Some terminal history or Git drafts could not be transferred.')
        }
      }))
      if (shuttingDown()) return
      projectToolService?.resetDocument()
      focusedPeekTabId = null
      windowPeeks.clear()
      setMultipleDocuments(enabled)
      if (enabled) {
        for (const tab of tabsState.tabs) {
          if (tab.status !== 'dormant' || tab.id === tabsState.activeTabId) openDocument(tab.id, false)
        }
      } else {
        for (const id of sessionWindows.keys()) destroySessionWindow(id)
        restoreMainWindow()
      }
      projectToolService?.showProject(desktopConfig.activeProfileId)
      broadcastState()
      refreshMenus()
      recomputeGitPause()
    } finally { switchingDocuments = false }
  }
  setModeTransition(modeTransition.then(apply, apply))
  return modeTransition
}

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

function hideWindowToTray(window: BrowserWindow): boolean {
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

function finishClosePrompt(window: BrowserWindow, owner: AbortController | null): void {
  if (closePromptWindow !== window || closePromptAbort !== owner) return
  setClosePromptWindow(null)
  setClosePromptAbort(null)
  const shouldResumeQuit = quitAfterClosePrompt && explicitQuitRequested
  setQuitAfterClosePrompt(false)
  if (shouldResumeQuit) setImmediate(() => app.quit())
}

function dismissClosePromptForUpdate(): void {
  closePromptAbort?.abort()
  setClosePromptAbort(null)
  setClosePromptWindow(null)
  setQuitAfterClosePrompt(false)
}

async function promptForWindowClose(window: BrowserWindow): Promise<void> {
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

/** The folder a session reports is data the CLI wrote: it is shown as a worktree only after the filesystem checks in
 * `inspectSessionWorktree` pass and the repository it belongs to lies inside the workspace folder. */
export async function applySessionCwd(id: string, session: PtySession, cwd: string | null, generation: number): Promise<void> {
  const tab = tabsState.tabs.find((candidate) => candidate.id === id)
  const profile = tab ? desktopConfig.profiles.find((candidate) => candidate.id === tab.workspaceProfileId) : undefined
  const { worktree, gitDir } = await sessionWorktreeIn(profile, cwd)
  // A newer cwd event (or a log reset) for this tab has been applied meanwhile: this result is stale, and none of it,
  // the polling directory included, may take effect.
  if (managedTabs.get(id)?.session !== session || sessionCwdGenerations.get(id) !== generation) return
  if (gitDir) sessionWorktreeGitDirs.set(id, gitDir)
  else sessionWorktreeGitDirs.delete(id)
  setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => candidate.id === id ? { ...candidate, sessionCwd: cwd, worktree } : candidate) })
  meetingHub.setPartyFolder(id, cwd ?? coWorkTabFolder(id))
  linkTaskContext(id)
  syncTabState()
  broadcastState()
  if (profile) gitService?.requestRefresh(profile.id)
}

/** A dormant tab runs nowhere yet, but its session will resume in the folder it started in: read from the stored
 * `session.start` record so the sidebar, Git panel and worktree cleanup know it before the tab is first shown. */
async function applyDormantSessionCwd(id: string, sessionId: string): Promise<void> {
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
const FAN_OUT_WAIT_MS = Number(process.env.DESKTOP_FAN_OUT_WAIT_MS) > 0 ? Number(process.env.DESKTOP_FAN_OUT_WAIT_MS) : 90_000
let fanOutRunning = false
let activeWslFanOut: { runId: string; stopped: boolean } | null = null

async function fanOutWslSessions(event: IpcMainInvokeEvent, profile: WorkspaceProfile, label: string, count: number, request: WslFanOutRequest) {
  const target = readWslLocation(request?.target)
  if (!target || !profile.wsl || target.name !== profile.wsl.name || wslKey(target) !== wslKey(profile.wsl) || !isForkSessionId(request.runId)) {
    throw new Error('This WSL workspace changed. Open Fan out again.')
  }
  assertMainWindowSender(event)
  assertSavedTabCapacity(profile.id, count)
  const run = { runId: request.runId, stopped: false }
  const group = randomUUID()
  const release = holdStartingWorkspace(profile.id)
  activeWslFanOut = run
  setPendingSessionCreations(pendingSessionCreations + 1)
  const check = () => {
    if (run.stopped) throw new Error('Stopped at your request.')
    assertMainWindowSender(event)
    if (shuttingDown()) throw new Error('The app is shutting down or updating.')
    const current = desktopConfig.profiles.find(item => item.id === profile.id)?.wsl
    if (!current || current.name !== target.name || wslKey(current) !== wslKey(target)) throw new Error('The WSL workspace changed.')
  }
  try {
    check()
    const base = await wsl.forProfile(profile.id).call({ op: 'fan-out-base', session: {
      cli: 'copilot', title: null, id: null, resumeMode: 'new', preset: profile.permissionPreset, launch: { ...profile.launch, worktree: false },
    } })
    return await runWslFanOut(base, label, count, {
      check,
      inspect: name => wsl.forProfile(profile.id).call({ op: 'fan-out-inspect', name }),
      async launch(index, name, start, made) {
        const title = `${profile.name.slice(0, 100)} ${index}/${count}`
        let created: { id: string; session: PtySession } | undefined
        await wslWorktreeSession(profile, title, { purpose: 'session', name, start }, {
          check, derive: current => current, made,
          options: worktree => {
            if (worktree.branch !== name) throw new Error('The new worktree changed branches.')
            return { wslFanOut: true }
          },
          onCreated(id, session) {
            created = { id, session }
            wslFanOutPastes.set(session, run.runId)
            setTabsState({ ...tabsState, tabs: tabsState.tabs.map(tab => tab.id === id
              ? { ...tab, fanOutLabel: label, fanOutGroupId: group } : tab) })
          },
        })
        // Registration precedes PTY startup and can be rolled back. Never target a replacement process.
        if (!created || managedTabs.get(created.id)?.session !== created.session || !created.session.acceptsInput
          || !tabsState.tabs.some(tab => tab.id === created?.id && tab.status !== 'crashed' && tab.status !== 'completed')) {
          throw new Error(`Session ${index} ended during launch. Its worktree was kept.`)
        }
        return created.id
      },
    })
  } finally {
    activeWslFanOut = null
    setPendingSessionCreations(pendingSessionCreations - 1)
    release()
  }
}

async function fanOutSessions(event: IpcMainInvokeEvent, profile: WorkspaceProfile, label: string, count: number, request?: WslFanOutRequest): Promise<FanOutResult> {
  if (fanOutRunning) throw new Error('A fan-out is already starting sessions; wait for it to finish')
  if (!Number.isInteger(count) || count < 2 || count > FAN_OUT_MAX) throw new Error(`Fan out into 2 to ${FAN_OUT_MAX} sessions`)
  const availableSlots = fanOutAvailableSlots(tabsState, desktopConfig.maxSessionTabs)
  if (availableSlots < count) throw new Error(`Only ${availableSlots} more session tabs can be open`)
  if (!!profile.wsl !== !!request) throw new Error('Workspace changed. Open Fan out again.')
  if (!profile.wsl && !copilotCapabilities.supportedOptions.includes('--worktree')) throw new Error('This Copilot CLI version does not support worktrees, which a fan-out needs; update it from Settings')
  fanOutRunning = true
  if (request) {
    try { return await fanOutWslSessions(event, profile, label, count, request) }
    finally { fanOutRunning = false }
  }
  const tabIds: string[] = []
  const comparisonGroup=randomUUID()
  let stopped: string | null = null
  try {
    for (let index = 1; index <= count; index += 1) {
      // A fresh session in its own worktree, whatever the profile's own launch setting says. Another tab can be created
      // while this one is being prepared, so the id comes from the creation itself, never from a before/after diff.
      let createdId: string | null = null
      await createSessionTab({ ...profile, launch: { ...profile.launch, worktree: true } }, 'new', null, [], null, `${profile.name} ${index}/${count}`, {}, null, null, (tabId) => { createdId = tabId })
      const created = createdId === null ? undefined : tabsState.tabs.find((tab) => tab.id === createdId)
      if (!created) { stopped = 'The session tab could not be found after it started.'; break }
      tabIds.push(created.id)
      const session = managedTabs.get(created.id)?.session
      if (session && multipleDocuments) pendingFanOutPastes.add(session)
      setTabsState({ ...tabsState, tabs: tabsState.tabs.map((tab) => tab.id === created.id ? { ...tab, fanOutLabel: label,fanOutGroupId:comparisonGroup } : tab) })
      syncTabState()
      broadcastState()
      const deadline = Date.now() + FAN_OUT_WAIT_MS
      let reported = false
      while (Date.now() < deadline) {
        const current = tabsState.tabs.find((tab) => tab.id === created.id)
        if (!current || current.status === 'crashed' || current.status === 'completed') { stopped = `Session ${index} of ${count} ended before it reported where it runs.`; break }
        if (current.sessionCwd) { reported = true; break }
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
      if (stopped) break
      if (!reported) { stopped = `Session ${index} of ${count} did not report where it runs within ${Math.round(FAN_OUT_WAIT_MS / 1000)} seconds, so no more were started.`; break }
    }
  } catch (error) {
    stopped = `${error instanceof Error ? error.message : String(error)} (${tabIds.length} of ${count} started).`
  } finally {
    fanOutRunning = false
  }
  return { tabIds, requested: count, stopped, label }
}

/** The chip names the branch the worktree has checked out now, not the one it had when the session started: a switch or
 * rename inside the worktree changes its HEAD file, which is read again here, without git, for every worktree tab. */
async function refreshWorktreeBranches(): Promise<void> {
  let changed = false
  for (const [id, gitDir] of [...sessionWorktreeGitDirs]) {
    const tab = tabsState.tabs.find((candidate) => candidate.id === id)
    if (!tab?.worktree || !managedTabs.has(id)) { sessionWorktreeGitDirs.delete(id); continue }
    const branch = await readWorktreeBranch(gitDir)
    const current = tabsState.tabs.find((candidate) => candidate.id === id)
    if (!current?.worktree || current.worktree.branch === branch || sessionWorktreeGitDirs.get(id) !== gitDir) continue
    setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => candidate.id === id && candidate.worktree ? { ...candidate, worktree: { ...candidate.worktree, branch } } : candidate) })
    changed = true
  }
  if (changed) { syncTabState(); broadcastState() }
}

let readingWslBranches = false
/**
 * The same for a WSL tab in a worktree, where the HEAD file is in Linux: the workspace's worker reads it, with no Git
 * run, once per worktree whatever the number of tabs. Only while a window is on screen and for sessions that are
 * running, so a hidden app does not keep a distribution awake, and one round at a time. A read that fails keeps the
 * label; an answer that the folder is no worktree any more keeps it too, and the tab stops counting as confirmed.
 */
async function refreshWslWorktreeBranches(): Promise<void> {
  if (readingWslBranches || shuttingDown() || !wslTabWorktrees.size || !gitViewShown()) return
  readingWslBranches = true
  try {
    const asked = new Map<string, { profileId: string; root: string }>()
    for (const [tabId, entry] of wslTabWorktrees) {
      const status = tabsState.tabs.find(candidate => candidate.id === tabId)?.status
      if (managedTabs.has(tabId) && (status === 'running' || status === 'approval-needed')) asked.set(entry.profileId + '\0' + entry.root, entry)
    }
    let changed = false
    for (const { profileId, root } of asked.values()) {
      const profile = desktopConfig.profiles.find(candidate => candidate.id === profileId)
      if (!profile?.wsl || shuttingDown()) continue
      const client = wsl.existing(profileId)
      if (!client) continue
      const found = await confirmWslWorktree(profile, root, undefined, client).catch(() => null)
      if (!found) continue
      setTabsState({ ...tabsState, tabs: tabsState.tabs.map(candidate => {
        const shown = candidate.wslWorktree
        if (candidate.workspaceProfileId !== profileId || shown?.path !== root || (shown.branch === found.branch && shown.name === found.name)) return candidate
        changed = true
        return { ...candidate, wslWorktree: found }
      }) })
    }
    if (changed) { syncTabState(); broadcastState(); persistProfileTabs() }
  } finally { readingWslBranches = false }
}

/** Wires a session's lifecycle events to tab state for the given tab id.
 * Shared by session creation and restart, since a restarted tab keeps its
 * id but is backed by a brand-new `PtySession` instance. */
function wireSessionEvents(id: string, session: PtySession, awaitingResumeId = false): void {
  automationCloses.note(id, session, 'reset')
  deliveryGrants.delete(id)
  // A new process (a restart): no keep-going loop goes on, and a send of the old one is uncertain.
  endDesktopSends(id, 'closed')
  followUpConfirmations.clear(id)
  taskWarnings.clear(id)
  meetingReader(id).reset('process-attached')
  const wiredTab = tabsState.tabs.find((candidate) => candidate.id === id)
  const noteDelivery = (event: 'activity' | 'status' | 'binding' | 'reset') => {
    if (managedTabs.get(id)?.session === session) automationCloses.note(id, session, event)
    if (!wiredTab?.issueDelivery || managedTabs.get(id)?.session !== session) return
    const tab = tabsState.tabs.find(candidate => candidate.id === id)
    if (tab) automations?.workers?.note(tab, session, event)
  }
  if (wiredTab?.lastSessionId && isProtectedSession(wiredTab.lastSessionId)) switchRecipients.add(id)
  if (!wiredTab?.cli && desktopConfig.pendingCopilotImports?.length && !session.freshCopilotLaunch) switchRecipients.add(id)
  if (wiredTab && usesHostCliQuota(wiredTab)) {
    cliQuotaService?.noteRegularTabOpened(wiredTab.cli ?? 'copilot')
  }
  // Each new process of another CLI starts with an empty prompt and no trust screen seen yet.
  if (wiredTab?.cli) otherCliInput.set(id, { session, draft: new PromptDraft(), trust: new TrustScreenTracker() })
  else {
    otherCliInput.delete(id)
    if (wiredTab?.wslDistro) {
      // Keep the same draft invalidation rules, without ever consulting the Windows store.
      forgetSessionName(id)
      if (!wiredTab.remote) trackSessionName(id, null, false)
      else promptDrafts.set(id, new PromptDraft())
    }
    quoteTrust.set(session, new TrustScreenTracker())
  }
  session.on('session-record-reset', (reason: string) => {
    if (managedTabs.get(id)?.session !== session) return
    noteDelivery(reason === 'monitor-attached' ? 'binding' : 'reset')
    titleRequests.get(id)?.abort()
    wslReviewIntents.get(session)?.invalidate()
    deliveryGrants.delete(id)
    endDesktopSends(id, 'changed')
    followUpConfirmations.clear(id)
    meetingReader(id).reset(reason)
  })
  session.on('screen-activity', () => {
    if (managedTabs.get(id)?.session !== session) return
    noteDelivery('activity')
    noteReviewActivity(id, session)
    if (wiredTab?.wslDistro) {
      const other = otherCliInput.get(id)
      wslPromptActivity(wiredTab.cli ?? 'copilot', session.screenActivity, promptDrafts.get(id),
        other?.session === session ? other.draft : undefined)
    }
    // Linux Copilot has no host event log to end approval suppression.
    if (wiredTab?.wslDistro && !wiredTab.cli) {
      const draft = promptDrafts.get(id)
      if (session.screenActivity === 'working' && draft) {
        const pending = wslPromptRecovery.get(draft)
        if (pending && pending.revision === draft.revision) pending.sawWorking = true
      }
      if (session.screenActivity === 'approval-needed') draft?.suppressContext()
      // A single key may answer a Linux approval without Enter. Discard those keys only for a visibly empty box.
      const workingFrame = draft?.approvalPending && session.screenActivity === 'working' && session.copilotInputFrame
      if (draft?.approvalPending && (session.idleCopilotPrompt === 'empty' || (workingFrame && workingFrame.empty))) {
        const pending = wslPromptRecovery.get(draft)
        const revision = draft.revision
        draft.clearApprovalInput()
        // This empty frame is itself the redraw after the last approval key.
        if (pending?.revision === revision) pending.revision = draft.revision
      }
      else if (workingFrame || session.screenActivity === 'idle') draft?.approvalEnded()
    }
    scheduleActivityBroadcast()
  })
  session.on('display-ready', () => {
    if (managedTabs.get(id)?.session === session) scheduleActivityBroadcast()
  })
  session.on('delivery-binding-changed', () => {
    if (managedTabs.get(id)?.session === session) automationCloses.note(id, session, 'binding')
    if (managedTabs.get(id)?.session === session) scheduleActivityBroadcast()
  })
  session.on('activity', () => {
    if (managedTabs.get(id)?.session !== session) return
    noteDelivery('activity')
    noteReviewActivity(id, session)
    // The detail event follows this broadcast. Drop the prior turn's tools immediately.
    setTabsState({ ...tabsState, tabs: tabsState.tabs.map(tab => tab.id === id
      ? { ...tab, activity: session.activity, activityDetail: session.activity === 'working' ? tab.activityDetail ?? null : null }
      : tab) })
    gitResolvers.observe(sessionStateOf)
    syncTabState()
    broadcastState()
    // A session doing something probably changed files; the Git panel (if open) refreshes shortly.
    const activeTab = tabsState.tabs.find((tab) => tab.id === id)
    const profileId = activeTab?.workspaceProfileId
    if (profileId) gitService?.requestRefresh(profileId)
    if (session.activity === 'idle') {
      observe(refreshSessionNames(), 'Could not read session names')
      // A turn that ended (an abort, say) took any approval it asked for with it: the next Enter is no answer to one.
      promptDrafts.get(id)?.approvalEnded()
      onMeetingIdle(id)
      noteTurn((turns) => turns.idle(id))
      if (activeTab && usesHostCliQuota(activeTab)
        && (activeTab.cli === 'claude' || activeTab.cli === 'antigravity')) {
        cliQuotaService?.noteTabActivityCompleted(id, activeTab.cli)
      }
    }
    if (session.activity === 'idle') {
      const idleSeat = tempReviewers.seatByTabId(id)
      if (idleSeat && idleSeat.group.stage !== 'ended' && idleSeat.seat.lifecycle === 'running' && !tempSeatLaunchCancelled(idleSeat.seat)) {
        const expectedRound = idleSeat.group.round
        const expectedGeneration = idleSeat.seat.generation
        void reconcileTempReviewerSeatEvidence(idleSeat.group, idleSeat.seat, 'idle', { expectedRound, expectedGeneration })
      }
    }
  })
  session.on('session-record', (line: string, live: boolean, recordEnd: number) => {
    if (managedTabs.get(id)?.session !== session) return
    onMeetingRecord(id, line, live, recordEnd)
  })
  session.on('activity-detail', () => {
    if (managedTabs.get(id)?.session !== session) return
    setTabsState({ ...tabsState, tabs: tabsState.tabs.map((tab) => tab.id === id ? { ...tab, activityDetail: session.activityDetail } : tab) })
    // Tool starts and completions are frequent; ride the debounced broadcast and skip the Git refresh.
    scheduleActivityBroadcast()
  })
  session.on('session-cwd', (cwd: string | null) => {
    if (managedTabs.get(id)?.session !== session) return
    const generation = (sessionCwdGenerations.get(id) ?? 0) + 1
    sessionCwdGenerations.set(id, generation)
    observe(applySessionCwd(id, session, cwd, generation), 'Could not inspect the session folder')
  })
  session.on('status', (status) => {
    if (status === 'running' || status === 'approval-needed') startedSessions.add(session)
    const pidBeforeStatus = managedTabs.get(id)?.session === session ? session.processId : null
    if (status === 'approval-needed') promptDrafts.get(id)?.suppressContext()
    setTabsState(setTabStatus(tabsState, id, status))
    noteDelivery('status')
    setTabsState(setTabProcessId(tabsState, id, session.processId))
    const tempSeat = managedTabs.get(id)?.session === session ? tempReviewers.seatByTabId(id) : null
    // A launch whoever is taking the seat over has cancelled: what its tab does now is no verdict on the seat.
    if (tempSeat && tempSeat.group.stage !== 'ended' && !tempSeatLaunchCancelled(tempSeat.seat)) {
      if (status === 'approval-needed') { tempSeat.seat.needsAttention = true; tempReviewers.wakeAll() }
      else if (status === 'running' && tempSeat.seat.needsAttention) { tempSeat.seat.needsAttention = false; tempReviewers.wakeAll() }
      else if (status === 'crashed' || status === 'completed') settleEndedTempSeat(tempSeat, status, pidBeforeStatus ?? session.processId, session.lastSessionId)
    }
    if (managedTabs.get(id)?.session === session && (status === 'completed' || status === 'crashed')) {
      void projectToolService?.stopBridge(id).catch(error => logBrowserError(String(error)))
      if (!shuttingDown()) onMeetingReviewerExit(id, status)
    }
    // A session whose process ended cannot answer: it leaves its meeting (closing it, for a host). Not while the app quits:
    // its meetings are saved as they stand and go on after the next start.
    if (managedTabs.get(id)?.session === session && (status === 'completed' || status === 'crashed') && !shuttingDown()) forgetMeetingSession(id)
    else scheduleMeetingPump(0)
    syncTabState()
    refreshMenus()
    broadcastState()
  })
  session.on('log', (chunk: string) => {
    sessionLastOutputAt.set(id, Date.now())
    transferGrants.get(session)?.trust?.noteOutput(chunk)
    quoteTrust.get(session)?.noteOutput(chunk)
    const otherInput = otherCliInput.get(id)
    if (otherInput?.session === session) otherInput.trust.noteOutput(chunk)
    promptDrafts.get(id)?.noteSessionPanelOutput(chunk)
    const sequence = (sessionOutputSequences.get(id) ?? 0) + 1
    sessionOutputSequences.set(id, sequence)
    // A Linux CLI may flush terminal output while being stopped or unloaded.
    if (!wiredTab?.wslDistro || session.acceptsInput) setTabsState(touchTab(tabsState, id))
    scheduleActivityBroadcast()
    // The PTY emits the redraw before parsing its session banner, which may span several chunks.
    const draft = otherInput?.draft ?? promptDrafts.get(id)
    if (draft?.awaitingConversation && (desktopConfig.protectedSessionIds?.length || desktopConfig.pendingCopilotImports?.length)) {
      awaitingResumeId = true
    }
    if (!awaitingResumeId && !switchRecipients.has(id)) {
      observe(sessionLogs.write(id, chunk), 'Could not write session log')
    }
    const window = terminalWindow(id)
    if (window && !window.isDestroyed()) window.webContents.send('desktop:tab-output', { tabId: id, data: chunk, sequence })
  })
  session.on('session-id', (sessionId: string) => {
    if (managedTabs.get(id)?.session !== session) return
    tempReviewers.hostLaunch(session, sessionId)
    if (sessionId && isProtectedSession(sessionId)) switchRecipients.add(id)
    if (!wiredTab?.cli && desktopConfig.pendingCopilotImports?.length) switchRecipients.add(id)
    if (isForkSessionId(sessionId)) {
      awaitingResumeId = false
      const draft = otherCliInput.get(id)?.draft ?? promptDrafts.get(id)
      draft?.conversationIdentified()
    }
    const previous = tabsState.tabs.find(candidate => candidate.id === id)?.lastSessionId
    if (previous !== sessionId) {
      const grant = transferGrants.get(session)
      // Codex and Antigravity report their first ID from verified Linux discovery after launch.
      if (grant?.linux && grant.sessionId === null && previous === null && isForkSessionId(sessionId)
        && (grant.linux.cli === 'codex' || grant.linux.cli === 'antigravity') && grant.linux.launchId === wslLaunchIds.get(session)) {
        grant.sessionId = sessionId
      } else transferGrants.delete(session)
      taskWarnings.clear(id)
    }
    if (previous && previous !== sessionId) {
      titleRequests.get(id)?.abort()
      cancelGeneratedRename(id, true)
      if (wiredTab?.wslDistro) {
        copilotNames.delete(id)
        setTabsState(confirmTabRename(tabsState, id))
      }
      renamesSent.delete(id)
      wslLocalConversations.delete(session)
      wslMeetings.get(session)?.close()
      if (wiredTab?.wslDistro) void desktopControl?.unregister(id, 'Turned off: the WSL conversation changed.').catch(error => logBrowserError(String(error)))
      // The tab switched to another conversation: a turn of the earlier one never ends here.
      noteTurn((turns) => turns.tabClosed(id))
      cancelHeldInput(id,true)
      endDesktopSends(id, 'changed')
      endAutomatic(id,false);endMeetingJournal(id,false)
      sessionLastOutputAt.delete(id)
      meetingHub.closeChatsForOwner(id)
      meetingHub.leave(id)
      meetingOutbox.forget(id)
      onMeetingCopilotSeatSwitched(id)
      nativeHosts.end(id)
    }
    setTabsState(setTabSessionId(tabsState, id, sessionId))
    noteDelivery(previous && previous !== sessionId ? 'reset' : 'binding')
    const tab = tabsState.tabs.find((candidate) => candidate.id === id)
    if ((tab?.cli === 'codex' || tab?.cli === 'antigravity') && discoveredCloseSummarySessions.has(session)
      && !tab.wslDistro && isCatalogTab(tab, knownReviewerSessionIds)) {
      unverifiedSwitchSources.set(id, sessionId)
      void verifyDiscoveredCloseSummary(session, tab.cli, sessionId)
    }
    if (tab?.wslDistro && !tab.remote && !tab.cli) {
      const target = desktopConfig.profiles.find(p => p.id === tab.workspaceProfileId)?.wsl
      if (target?.name === tab.wslDistro) wslTelemetry.associate(target.guid, sessionId, tab.sideChat === true)
    } else if (tab && !tab.remote && !tab.cli) usageService?.associate(sessionId, tab.sideChat === true)
    syncTabState()
    persistProfileTabs()
    broadcastState()
  })
  session.on('permission-mode', (mode: SessionPermissionMode) => applySessionPermissionMode(id, session, mode))
  session.on('permission-monitor-error', (message: string) => {
    observe(writeAppLog(`Could not monitor session permissions: ${message}`), 'Could not write permission monitor error')
  })
  session.on('desktop-event', (event: DesktopEvent) => handleDesktopEvent(id, event))
  session.on('exit', (exit: PtySessionExit) => {
    transferGrants.delete(session)
    if (managedTabs.get(id)?.session === session) {
      // Not for a session a restart already replaced: the tab's open turn would be the new session's.
      noteTurn((turns) => turns.tabClosed(id))
      void projectToolService?.stopBridge(id).catch(error => logBrowserError(String(error)))
      void desktopControl?.unregister(id, 'Turned off: the session ended.').catch(error => logBrowserError(String(error)))
    }
    usageService?.noteSourceChanged()
    if (managedTabs.get(id)?.session === session && session.lastSessionId) {
      setTabsState(setTabSessionId(tabsState, id, session.lastSessionId))
      const tab = tabsState.tabs.find((candidate) => candidate.id === id)
      if (!tab?.wslDistro && !tab?.remote && !tab?.cli) usageService?.associate(session.lastSessionId, tab?.sideChat === true)
    }
    if (usageService && !preparingUpdate) observe(usageService.collect(), 'Could not collect final session usage')
    const exitedTab = tabsState.tabs.find((candidate) => candidate.id === id)
    if (managedTabs.get(id)?.session === session && exitedTab && usesHostCliQuota(exitedTab)) {
      cliQuotaService?.noteRegularTabExited(exitedTab.cli ?? 'copilot', id)
    }
    syncTabState()
    persistProfileTabs()
    broadcastState()
    const window = terminalWindow(id)
    if (window && !window.isDestroyed()) window.webContents.send('desktop:tab-exit', { tabId: id, exit })
  })
}

function applySessionPermissionMode(id: string, session: PtySession, mode: SessionPermissionMode): void {
  if (managedTabs.get(id)?.session !== session) return
  const tab = tabsState.tabs.find((candidate) => candidate.id === id)
  if (!tab || tab.remote || tab.sessionPermissionMode === mode) return
  setTabsState(setTabPermissionMode(tabsState, id, mode))
  syncTabState()
  persistProfileTabs()
  broadcastState()
  refreshMenus()
}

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


/** `where`: an existing worktree's `path`, or the `name` and `start` commit of a new one. */
export async function wslWorktreeSession(source: WorkspaceProfile, title: string | null,
  where: { path: string } | { purpose: WorktreePurpose; name?: string; start?: string }, starter: {
  made?(path: string): void
  /** Throws when whoever asked may not start this any more. */
  check(): void
  /** The settings this session uses, made again from the project's settings each time those are read. */
  derive(profile: WorkspaceProfile): WorkspaceProfile
  options(worktree: SessionWorktreeInfo): SessionTabOptions
  onCreated?(tabId: string, session: PtySession): void
}): Promise<DesktopState> {
  starter.check()
  const target = source.wsl
  if (!target) throw new Error('Choose a WSL workspace.')
  /** The project as it is now: its settings may be edited while Linux works. */
  const ready = (): WorkspaceProfile => {
    if (shuttingDown()) throw new Error('The app is shutting down or updating.')
    if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new Error(`No more than ${desktopConfig.maxSessionTabs} session tabs can be open`)
    const current = desktopConfig.profiles.find((profile) => profile.id === source.id)
    if (!current?.wsl || current.wsl.name !== target.name || wslKey(current.wsl) !== wslKey(target)) throw new Error('This WSL workspace changed. Try again.')
    assertSavedTabCapacity(current.id)
    return starter.derive(current)
  }
  ready()
  const chosen = 'path' in where ? where.path : undefined
  if (chosen !== undefined && !wslWorktreeChoice(chosen, target.root)) throw new Error(NOT_A_PROJECT_WORKTREE)
  // Held for the whole flow, like a session that is starting: the workspace cannot be removed, and an update waits.
  const release = holdStartingWorkspace(source.id)
  pendingSessionCreations++
  try {
    const launch = async (path: string, owner?: string): Promise<DesktopState> => {
      starter.check()
      const worktree = await confirmWslWorktree(ready(), path)
      starter.check()
      const project = ready()
      if (!worktree) throw new Error(NOT_A_PROJECT_WORKTREE)
      return createSessionTab(project, 'new', null, [], null, title, {
        ...starter.options(worktree), wslWorktree: worktree, ...(owner ? { wslWorktreeOwner: owner } : {}),
      }, null, null, starter.onCreated ?? null)
    }
    if ('path' in where) {
      const releasePath = wsl.reservations.reserve(target.guid, where.path)
      try { return await launch(where.path) } finally { releasePath() }
    }
    const name = where.name ?? worktreeNameFor(title ?? source.name)
    return await linuxWorktrees.create(source.id, target, name, where.start, desktopConfig.worktreeTimeoutMinutes,
      where.purpose, () => { ready(); starter.check() }, launch, starter.made)
  } finally {
    pendingSessionCreations--
    release()
  }
}

/** `worktree`: the linked worktree the session runs in instead of the workspace's folder. The caller has just had Linux confirm it. */
export async function startWslTab(profile: WorkspaceProfile, request: WslSession, privateOverrides: boolean, expectedActiveProfileId?: string | null,
  worktree?: SessionWorktreeInfo, checkSwitch?: (cwd: string) => Promise<void>,
  onCreated?: ((tabId: string, session: PtySession) => void) | null, files?: WslLaunchFiles, rule?: RuleLaunch,
  side?: WslSideStart, owner?: string, checkTransfer?: (cwd: string) => Promise<void>, remoteId?: string | null): Promise<DesktopState> {
  const target = profile.wsl
  if (!target) throw new Error('Choose a WSL workspace.')
  if (!!side !== !!request.side || (side && (remoteId || checkTransfer))) throw new Error('A side chat needs its restrictions.')
  const workspace = workspaceIdentity(profile)
  const checkRemote = () => {
    const current = activeWorkspaceProfile(desktopConfig)
    if (!current || workspaceIdentity(current) !== workspace || shuttingDown()) {
      throw new Error('The selected workspace changed. Reopen Connect to remote.')
    }
  }
  pendingSessionCreations++
  let prepared: Awaited<ReturnType<typeof prepareWslSession>>
  try {
    const launchRequest = rule && (rule.action ?? 'review') === 'review' && request.cli === 'claude' && worktree
      ? { ...request, reviewRoot: target.root } : request
    const client = wsl.forSession(profile.id, worktree?.path)
    prepared = remoteId ? await prepareWslRemote(client, remoteId, checkRemote)
      : await prepareWslSession(client, launchRequest, wslDiscovery(profile.id, worktree?.path), undefined,
        side ? undefined : wslMeetingFor(profile, request.cli, worktree?.path), side ? undefined : wslWorkflows(),
        side ? undefined : wslToolsFor(profile, request.cli, worktree?.path, rule), checkSwitch, rule, observeWslSession, checkTransfer)
    if (checkSwitch) await checkSwitch(worktree?.path ?? target.root)
    if (checkTransfer) await checkTransfer(worktree?.path ?? target.root)
    await files?.check(worktree)
  } finally { pendingSessionCreations-- }
  if (shuttingDown()) throw new Error('The app is shutting down or updating.')
  if (expectedActiveProfileId !== undefined && desktopConfig.activeProfileId !== expectedActiveProfileId) return snapshot()
  assertWorkspaceListed(profile)
  if (remoteId) checkRemote()
  // Preparing took a while: the main tab may be gone, changed or already paired by now.
  side?.check()
  const { session, config } = prepared
  const id = `tab-${takeNextTabSequence()}`
  const cli = request.cli
  const previousProfileId = desktopConfig.activeProfileId
  if (!remoteId) assertSavedTabCapacity(profile.id)
  const before = selectionBeforeLaunch(profile.id)
  if (rule && !rule.authorized()) throw new Error('Automatic work was paused')
  const withTab = createTab(tabsState, {
    id, title: remoteId ? `Remote ${remoteId.slice(0, 12)}` : request.title || (cli === 'copilot' ? profile.name : sessionCliLabel(cli)),
    ...(cli !== 'copilot' ? { cli, ...(request.config ? { otherCliConfig: request.config } : {}) } : {}),
    browserProfileId: selectBrowserProfileId(undefined, tabsState.tabs.map(tab => tab.browserProfileId)),
    workspaceProfileId: profile.id, wslDistro: target.name,
    remote: !!remoteId, lastSessionId: session.lastSessionId, privateOverrides: !remoteId && privateOverrides,
    launchWorktree: false, autoTitle: !remoteId && !side && cli === 'copilot' && !request.title && !rule && !checkSwitch, ...config,
    ...(worktree ? { wslWorktree: worktree, ...(rule?.action === 'delivery' ? {issueDelivery:true} : {}) } : {}),
    ...(worktree && owner && !side ? { wslWorktreeOwner: owner } : {}),
    ...(side ? { sideChat: true as const, sideParentTabId: side.parentTabId, ...(side.forkFrom !== undefined ? { sideForkSourceId: side.forkFrom } : {}) } : {}),
  }, desktopConfig.maxSessionTabs)
  // A rule starts in the background: the person stays in the project and tab they are using.
  setTabsState(rule ? { ...withTab, activeTabId: tabsState.activeTabId } : withTab)
  managedTabs.set(id, { session })
  if (files) sessionAttachments.set(session, files.attachments)
  onCreated?.(id, session)
  if (worktree) wslTabWorktrees.set(id, { profileId: profile.id, root: worktree.path })
  registerNewProfileTab(profile.id)
  if (!rule) desktopConfig.activeProfileId = profile.id
  syncWorkspaceState()
  syncTabState()
  broadcastState()
  refreshMenus()
  wireSessionEvents(id, session)
  openDocument(id, !rule && !checkTransfer && (!onCreated || !!checkSwitch))
  try {
    await queueTabTransition(id, async () => {
      if (shuttingDown()) throw new Error('The app is shutting down or updating.')
      await files?.check(worktree)
      if (rule && !rule.authorized()) throw new Error('Automatic work was paused')
      await session.start()
      if (shuttingDown()) {
        await session.stop()
        throw new Error('The app is shutting down or updating.')
      }
    })
  } catch (error) {
    if (managedTabs.get(id)?.session === session) {
      session.removeAllListeners()
      const wasActive = tabsState.activeTabId === id
      discardFailedSessionTab(id, before)
      if (wasActive) {
        desktopConfig.activeProfileId = tabsState.tabs.find(tab => tab.id === tabsState.activeTabId)?.workspaceProfileId
          ?? (desktopConfig.activeProfileId === profile.id ? previousProfileId : desktopConfig.activeProfileId)
        syncWorkspaceState()
      }
      syncTabState()
      broadcastState()
      refreshMenus()
      persistProfileTabs()
    }
    throw error
  }
  persistProfileTabs()
  return snapshot()
}

export async function startSessionTab(
  profile: WorkspaceProfile | null = activeWorkspaceProfile(desktopConfig),
  resumeModeOverride: ResumeMode | null = null,
  restoreLastSessionId: string | null = null,
  attachmentPaths: string[] = [],
  connectSessionId: string | null = null,
  titleOverride: string | null = null,
  /** `privateOverrides`: the new-session dialog's choice; absent means the Settings default (or, restored, as saved).
   * `worktreePath`: the existing worktree chosen there, checked against the project's worktrees before anything starts. */
  sideOptions: { scheduledSpawn?: typeof spawnNodePty; sideChat?: true; sideParentTabId?: string; privateOverrides?: boolean; worktreePath?: string; issueDelivery?: true; authorizeAutomatic?:()=>boolean; cli?: OtherCli; carryStandalonePeek?: true
    /** Explicit dialog request only. Other CLIs never inherit Copilot's worktree setting. */
    newWorktree?: true
    /** Copilot's own new worktree, for a rule: the commit it starts from instead of the project's `HEAD`. */
    worktreeStart?: string
    /** WSL only: the linked worktree, just confirmed in Linux, that the session runs in instead of the workspace's folder. */
    wslWorktree?: SessionWorktreeInfo
    /** Only the session which created the checkout can trigger its close policy. */
    wslWorktreeOwner?: string
    wslFanOut?: true
    /** WSL only: with `sideChat`, the conversation `forkWslSideChat` prepared. */
    wslSide?: WslSideStart
    wslFiles?: WslLaunchFiles
    /** Fresh WSL import. Check the exact destination again after any helper setup. */
    checkTransfer?: (cwd: string) => Promise<void>
    /** A reviewed agent switch must still refer to the same source, folder and launch settings. */
    checkSwitch?: (cwd: string) => Promise<void>
    /** WSL only: a rule starts this session, in the background and with its own first prompt. */
    ruleLaunch?: RuleLaunch
    /** A fresh tab offered by workspace restoration is only wanted while this workspace is still selected. */
    expectedActiveProfileId?: string | null
    /** A review loop's session: sandboxed, in the desktop's own clone of the PR, with its own Copilot home (pr-review-launch.ts). */
    reviewer?: { area: ReviewerArea; policy: ReviewerPolicy } } = {},
  sessionPermissionPresetOverride: PermissionPreset | null = null,
  sessionPermissionModeOverride: SessionPermissionMode | null = null,
  /** Called with the new tab's id the moment it is registered, before anything else can create a tab. */
  onCreated: ((tabId: string, session: PtySession) => void) | null = null,
): Promise<DesktopState> {
  if (!profile) throw new Error('Select a workspace before starting a session')
  if (!sideOptions.reviewer && !connectSessionId) assertSavedTabCapacity(profile.id)
  if (profile.wsl) {
    const side = sideOptions.wslSide
    if (!!sideOptions.sideChat !== !!side || (side && (sideOptions.checkSwitch || sideOptions.checkTransfer || sideOptions.ruleLaunch || sideOptions.wslFiles || sideOptions.wslFanOut))
      || sideOptions.scheduledSpawn || sideOptions.authorizeAutomatic || sideOptions.reviewer || sideOptions.worktreePath || attachmentPaths.length
      || (sideOptions.wslFanOut && (!sideOptions.wslWorktree || sideOptions.checkSwitch || sideOptions.checkTransfer || sideOptions.ruleLaunch))
      || (onCreated && !sideOptions.checkSwitch && !sideOptions.ruleLaunch && !sideOptions.checkTransfer && !sideOptions.wslFanOut)
      || (connectSessionId && (side || sideOptions.cli || sideOptions.wslWorktree || sideOptions.wslFiles || onCreated || restoreLastSessionId
        || sideOptions.checkSwitch || sideOptions.checkTransfer || sideOptions.ruleLaunch || resumeModeOverride !== 'new')) || sessionPermissionModeOverride) {
      throw new Error('This session action is unavailable in a WSL workspace.')
    }
    if (shuttingDown()) throw new Error('The app is shutting down or updating.')
    if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new Error(`No more than ${desktopConfig.maxSessionTabs} session tabs can be open`)
    return startWslTab(profile, {
      cli: sideOptions.cli ?? 'copilot', title: titleOverride?.trim().slice(0, 120) || null,
      launch: { ...profile.launch, worktree: false }, preset: side ? 'read-only' : sessionPermissionPresetOverride ?? profile.permissionPreset,
      config: side ? side.config : sideOptions.cli ? profile.otherCli?.[sideOptions.cli] : undefined,
      resumeMode: resumeModeOverride ?? 'new', id: restoreLastSessionId,
      ...(side ? { side: side.forkFrom !== undefined ? { forkFrom: side.forkFrom } : {} } : {}),
      ...(sideOptions.checkSwitch ? { imported: true } : {}),
    }, sideOptions.privateOverrides ?? desktopConfig.browserOverrides === 'private', sideOptions.expectedActiveProfileId, sideOptions.wslWorktree,
    sideOptions.checkSwitch, onCreated, sideOptions.wslFiles, sideOptions.ruleLaunch, side, sideOptions.wslWorktreeOwner,
    sideOptions.checkTransfer, connectSessionId)
  }
  if (sideOptions.wslSide) throw new Error('Only a WSL side chat starts this way.')
  if (sideOptions.ruleLaunch) throw new Error('Only a WSL session starts this way.')
  if (sideOptions.wslWorktree) throw new Error('Only a WSL session runs in a Linux worktree.')
  if (sideOptions.reviewer && (sideOptions.sideChat || sideOptions.cli || sideOptions.worktreePath || connectSessionId || attachmentPaths.length)) throw new Error('A review session takes no other session options')
  if (sideOptions.sideChat) profile = sideChatProfile(profile, copilotCapabilities)
  // An existing worktree: chosen now, it must still be one of the project's, or nothing starts.
  const requestedWorktree = connectSessionId || sideOptions.sideChat ? undefined : sideOptions.worktreePath
  const existingWorktree = requestedWorktree === undefined ? null : await resolveLinkedWorktree(localFolder(profile), requestedWorktree)
  if (requestedWorktree !== undefined && !existingWorktree) throw new Error(NOT_A_PROJECT_WORKTREE)
  if (existingWorktree) profile = withSessionChoices(profile, { worktree: false })!
  if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new Error(`No more than ${desktopConfig.maxSessionTabs} session tabs can be open`)
  if (shuttingDown()) throw new Error('The app is shutting down or updating; new sessions cannot be started right now')
  if(sideOptions.authorizeAutomatic&&!sideOptions.authorizeAutomatic())throw new Error('Automatic work was paused')
  if (sideOptions.cli) {
    if (connectSessionId || sideOptions.sideChat || attachmentPaths.length > 0) throw new Error(`${sessionCliLabel(sideOptions.cli)} sessions cannot be remote, side chats or started with attachments`)
    return startOtherCliTab(profile, sideOptions.cli, titleOverride, existingWorktree?.root ?? null, sideOptions, onCreated,
      sideOptions.checkSwitch ? restoreLastSessionId : null)
  }

  const id = `tab-${takeNextTabSequence()}`
  let resumeMode = resumeModeOverride ?? profile.defaultResumeMode
  let resumeSessionId = restoreLastSessionId
  let reusedSessionId: string | null = null
  if (restoreLastSessionId && !connectSessionId && !await copilotSessionStored(restoreLastSessionId)) {
    if (sideOptions.checkSwitch) throw new Error('The imported Copilot conversation is no longer available.')
    reusedSessionId = restoreLastSessionId
    resumeSessionId = null
    resumeMode = 'new'
  }
  // A resume keeps the session's own model and effort, but with nothing stored Copilot starts a new conversation:
  // start it as one, so it gets the workspace's model and effort. A new conversation started from inside a populated
  // picker gets Copilot's own default instead: no launch option applies only to it, and `--model` or COPILOT_MODEL
  // would also replace the model of whichever saved session is picked.
  if (!connectSessionId && (resumeMode === 'continue' || resumeMode === 'picker') && !await anyCopilotSessionStored()) resumeMode = 'new'
  const sessionTitle = titleOverride?.trim().slice(0, 120) || profile.name
  // Nobody named it: the tab shows the project's name until Copilot names the session from its first prompt.
  const autoTitle = !connectSessionId && !titleOverride?.trim()
  const sessionPermissionPreset = connectSessionId
    ? null
    : sideOptions.sideChat
      ? 'read-only'
      : sessionPermissionPresetOverride ?? profile.permissionPreset
  const launchProfile = sessionPermissionPreset
    ? { ...profile, permissionPreset: sessionPermissionPreset }
    : profile
  const sessionPermissionMode = connectSessionId || sideOptions.sideChat ? null : sessionPermissionModeOverride
  pendingSessionCreations++
  let plan: Awaited<ReturnType<typeof buildSessionSpawnPlan>>
  let desktopEnvironment: NodeJS.ProcessEnv | null = null
  let sessionTools: SessionToolLaunch | null = null
  try {
    // Counted as starting first, so nothing slips in while the folder is checked.
    if (!sideOptions.reviewer) await requireWorkspaceFolder(profile)
    plan = await buildSessionSpawnPlan(launchProfile, resumeMode, resumeSessionId, attachmentPaths, connectSessionId, sessionTitle)
    if (sideOptions.expectedActiveProfileId !== undefined && desktopConfig.activeProfileId !== sideOptions.expectedActiveProfileId) return snapshot()
    if (sideOptions.scheduledSpawn && (copilotCapabilities.probeFailed || !copilotCapabilities.supportedOptions.includes('--interactive')))
      throw new LaunchBlocked('This Copilot CLI needs --interactive support.')
    plan.nameSession = !autoTitle
    if (existingWorktree) plan.cwd = existingWorktree.root
    if (reusedSessionId) plan.sessionId = reusedSessionId
    const reviewer = sideOptions.reviewer
    if (reviewer) {
      // Nothing of the person's desktop reaches a reviewer: no browser or desktop-control helper, its own home, and a
      // helper folder the sandbox may read; the policy is checked once more just before the session starts.
      plan.cwd = reviewer.area.checkout
      plan.env = reviewerEnvironment(plan.env, reviewer.area.home, reviewer.area.github)
      plan.env = await prepareMeetingSessionEnvironment(reviewer.area.helper, await meetingControl.register(id), plan.env, { version: plan.cliVersion, sideChat: false, remote: false, preset: sessionPermissionPreset })
      await verifyReviewerPolicy(reviewer.area, reviewer.policy)
    } else if (await protectBrowserSessionsRoot(browserSessionRoot()).then(() => true, sessionToolSetupFailed)) {
      sessionTools = await prepareSessionTools(id, profile.id, {
        ...(sideOptions.sideChat ? { sideChat: true } : {}), remote: Boolean(connectSessionId), sessionPermissionPreset,
      }, plan.env).catch(sessionToolSetupFailed)
      if (sessionTools) plan.env = sessionTools.env
      plan.env = await prepareMeetingSessionEnvironment(browserSessionPaths(browserSessionRoot(), id).directory, await meetingControl.register(id), plan.env, { version: plan.cliVersion, sideChat: Boolean(sideOptions.sideChat), remote: Boolean(connectSessionId), preset: sessionPermissionPreset }, bundledPrWorkflows())
      if (sessionTools) desktopEnvironment = await prepareDesktopControlEnvironment(id, {
        sessionPermissionPreset, ...(sideOptions.sideChat ? { sideChat: true } : {}), remote: Boolean(connectSessionId),
      }, plan.env)
      if (desktopEnvironment) plan.env = desktopEnvironment
    }
    if (sideOptions.issueDelivery && (!plan.env.COPILOT_DESKTOP_MEETING_HELPER || skillProvisioningFailed.has('copilot')))
      throw new Error('Desktop meeting tools or delivery skills unavailable')
    if (sideOptions.checkSwitch) await sideOptions.checkSwitch(plan.cwd)
  } catch (error) {
    await sessionTools?.bridge.dispose()
    throw error
  }
  finally { pendingSessionCreations-- }
  // Recheck after credential resolution: another creation or shutdown may
  // have completed during the await. Register the new tab synchronously.
  if (sideOptions.expectedActiveProfileId !== undefined && desktopConfig.activeProfileId !== sideOptions.expectedActiveProfileId) {
    await sessionTools?.bridge.dispose()
    meetingControl.forget(id)
    await removeBrowserLaunch(app.getPath('userData'), launchId, id)
      .catch((error) => writeAppLog(`Could not remove the unused session helpers for ${id}: ${String(error)}`))
    return snapshot()
  }
  let session: PtySession
  let nextTabs: typeof tabsState
  const before = selectionBeforeLaunch(profile.id)
  try {
    if (shuttingDown()) throw new Error('The app is shutting down or updating')
    if(sideOptions.authorizeAutomatic&&!sideOptions.authorizeAutomatic())throw new Error('Automatic work was paused')
    if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new Error(`No more than ${desktopConfig.maxSessionTabs} session tabs can be open`)
    assertWorkspaceListed(profile)
    if (!sideOptions.reviewer && !connectSessionId) assertSavedTabCapacity(profile.id)
    const { args, deterministicSessionId, worktreeName } = finalizeSessionArgs(plan, resumeMode, resumeSessionId, !!sideOptions.checkSwitch)
    if (sideOptions.sideChat) args.push('--mode=interactive')
    if (sideOptions.reviewer) args.push(...reviewerLaunchArguments(sideOptions.reviewer.area.home))

    session = new PtySession({
      file: plan.file,
      args,
      cwd: plan.cwd,
      env: plan.env,
      closeSummaryLaunch: { command: plan.file, prefixArgs: plan.prefixArgs, version: plan.cliVersion, cwd: plan.cwd, env: plan.env },
      toolEnv: sessionToolEnv(sessionTools, desktopEnvironment),
      spawnPty: sideOptions.scheduledSpawn ?? spawnNodePty,
      ...(sideOptions.worktreeStart ? { worktreeStart: sideOptions.worktreeStart } : {}),
      worktreeTimeoutMinutes: desktopConfig.worktreeTimeoutMinutes,
      sessionId: deterministicSessionId,
      discoverSessionIdFromOutput: deterministicSessionId === null && connectSessionId === null,
      // An unnamed session reaches the store only with its first prompt, which can come any time.
      ...(worktreeName ? { discoverSessionIdFromStore: { root: copilotSessionRoot({ ...process.env, ...plan.env }), since: Date.now(), launchCwd: plan.cwd, worktreeName,
        ...(plan.nameSession === false ? { timeoutMs: Number.POSITIVE_INFINITY } : {}) } } : {}),
      monitorSessionPermissions: connectSessionId === null,
      ...(connectSessionId !== null ? { screenCli: 'copilot' as const } : {}),
    })
    nextTabs = createTab(tabsState, {
      id,
      title: connectSessionId ? `Remote ${connectSessionId.slice(0, 12)}` : sessionTitle,
      ...(sideOptions.reviewer ? {} : { browserProfileId: selectBrowserProfileId(undefined, tabsState.tabs.map(tab => tab.browserProfileId)) }),
      workspaceProfileId: profile.id,
      sessionPermissionPreset,
      sessionPermissionMode,
      permissionWarning: sideOptions.sideChat ? SIDE_CHAT_PERMISSION_WARNING : connectSessionId ? null : permissionCompatibilityWarning(sessionPermissionPreset!, copilotCapabilities),
      remote: connectSessionId !== null,
      cliVersion: plan.cliVersion,
      lastSessionId: deterministicSessionId,
      ...(sideOptions.sideChat ? { sideChat: true as const } : {}),
      ...(sideOptions.sideParentTabId ? { sideParentTabId: sideOptions.sideParentTabId } : {}),
      ...(sideOptions.reviewer ? { reviewer: true as const } : {}),
      privateOverrides: !connectSessionId && !sideOptions.reviewer && (sideOptions.privateOverrides
        ?? desktopConfig.browserOverrides === 'private'),
      canFork: !connectSessionId && !sideOptions.sideChat && !sideOptions.reviewer && supportsSessionFork(state.resolution?.version ?? null),
      ...(connectSessionId || sideOptions.reviewer ? {} : { launchWorktree: profile.launch.worktree === true }),
      ...(existingWorktree ? { launchWorktreePath: existingWorktree.root } : {}),
      ...(sideOptions.issueDelivery ? { ownsLaunchWorktree: true as const, issueDelivery: true as const } : {}),
      autoTitle,
    }, desktopConfig.maxSessionTabs)
    onCreated?.(id, session)
  } catch (error) {
    await sessionTools?.bridge.dispose()
    throw error
  }
  managedTabs.set(id, { session })
  trackSessionName(id, { ...process.env, ...plan.env }, resumeMode === 'picker')
  registerNewProfileTab(profile.id)
  if (session.lastSessionId && !connectSessionId) usageService?.associate(session.lastSessionId, sideOptions.sideChat === true)
  const previousProfileId = desktopConfig.activeProfileId
  setTabsState(sideOptions.scheduledSpawn ? { ...nextTabs, activeTabId: tabsState.activeTabId } : nextTabs)
  if (!sideOptions.scheduledSpawn) desktopConfig.activeProfileId = profile.id
  syncWorkspaceState()
  syncTabState()
  broadcastState()
  openDocument(id, !sideOptions.scheduledSpawn && !sideOptions.authorizeAutomatic && !onCreated)
  if (sideOptions.carryStandalonePeek) carryStandalonePeekToHost(profile.id, id)
  refreshMenus()
  wireSessionEvents(id, session, resumeMode === 'picker' || resumeMode === 'continue')

  await queueTabTransition(id, async () => {
    try {
      if (shuttingDown()) throw new Error('The app is shutting down or updating')
      if(sideOptions.authorizeAutomatic&&!sideOptions.authorizeAutomatic())throw new Error('Automatic work was paused')
      sessionTools?.bridge.activate()
      if (desktopEnvironment) await desktopControl!.register(id, dirname(desktopEnvironment.COPILOT_DESKTOP_CONTROL_STATE!))
      await session.start(sideOptions.checkSwitch)
      if (shuttingDown()) {
        await session.stop()
        throw new Error('The app is shutting down or updating')
      }
    } catch (error) {
      await sessionTools?.bridge.dispose()
      // An accepted close needs the tab and its browser profile for its own cleanup.
      if (worktreeCloses.get(id)?.accepted === session) throw error
      if (managedTabs.get(id)?.session === session) {
        await desktopControl?.forget(id)
        session.removeAllListeners()
        const wasActive = tabsState.activeTabId === id
        discardFailedSessionTab(id, before)
        if (wasActive) {
          desktopConfig.activeProfileId = tabsState.tabs.find((tab) => tab.id === tabsState.activeTabId)?.workspaceProfileId
            ?? (desktopConfig.activeProfileId === profile.id ? previousProfileId : desktopConfig.activeProfileId)
          syncWorkspaceState()
        }
      }
      syncTabState()
      broadcastState()
      refreshMenus()
      persistProfileTabs()
      throw error
    }
  })
  scheduleCopilotResolutionRefresh()
  persistProfileTabs()
  return snapshot()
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
async function otherCliMeetingArgs(cli: OtherCli, tag: string, resolution: AgentCliResolution, cwd: string, issueDelivery = false): Promise<string[]> {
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

/** Record (or clear) which saved settings stopped a tab from launching, for its recovery notice. */
function setOtherCliBlocked(tabId: string, fields: IncompatibleField[] | null): void {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  if (!tab || (!fields && !tab.otherCliBlocked)) return
  setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
    if (candidate.id !== tabId) return candidate
    const { otherCliBlocked: _previous, ...rest } = candidate
    return fields && fields.length > 0 ? { ...rest, otherCliBlocked: fields } : rest
  }) })
  syncTabState()
  broadcastState()
}

export const sessionFolderChecks: ReplacementChecks = {
  isDirectory: async (path) => { try { return (await stat(path)).isDirectory() } catch { return false } },
  linkedWorktree: (projectPath, path) => resolveLinkedWorktree(projectPath, path),
  worktreeIssue: async (path) => (await inspectSessionWorktree(path, () => true).catch(() => null))?.issue ?? null,
  sameFolder: sameFolderOnDisk,
}

function setFolderMissing(tabId: string, problem: SessionFolderMissing | null): void {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  if (!tab || (!problem && !tab.folderMissing)) return
  setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
    if (candidate.id !== tabId) return candidate
    const { folderMissing: _previous, ...rest } = candidate
    return problem ? { ...rest, folderMissing: problem } : rest
  }) })
  syncTabState()
  broadcastState()
}

/** A new tab that runs another CLI in the project folder or a new or existing linked worktree. */
export async function startOtherCliTab(
  profile: WorkspaceProfile,
  cli: OtherCli,
  titleOverride: string | null,
  worktreeRoot: string | null,
  options: { scheduledSpawn?: typeof spawnNodePty; issueDelivery?: true; privateOverrides?: boolean; authorizeAutomatic?: () => boolean; side?: OtherCliSideChatStart; antigravityFork?: true; newWorktree?: true; checkSwitch?: (cwd: string) => Promise<void> },
  onCreated: ((tabId: string, session: PtySession) => void) | null,
  continuation: string | null = null,
): Promise<DesktopState> {
  const label = sessionCliLabel(cli)
  const side = options.side
  // Snapshot the workspace's settings for this CLI now, so a later profile edit never changes how this tab relaunches.
  // A side chat keeps only its parent's model and effort.
  const otherCliConfig = side ? side.config : profile.otherCli?.[cli]
  if (profile.wsl) throw new Error('Use a Linux CLI in a WSL workspace.')
  let cwd = worktreeRoot ?? profile.path
  let createdName: string | undefined
  const launchFailure = (error: unknown): unknown => createdName
    ? new Error(`Created worktree and branch ${createdName} at ${cwd}, but could not start ${label}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    : error
  const checkLaunch = (): void => {
    if (shuttingDown()) throw new Error('The app is shutting down or updating')
    if (options.authorizeAutomatic && !options.authorizeAutomatic()) throw new Error('Automatic work was paused')
    if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new Error(`No more than ${desktopConfig.maxSessionTabs} session tabs can be open`)
    assertWorkspaceListed(profile)
    assertSavedTabCapacity(profile.id)
    if (side) assertSideChatParent(side.parentTabId)
  }
  const id = `tab-${takeNextTabSequence()}`
  setPendingSessionCreations(pendingSessionCreations + 1)
  let resolution: AgentCliResolution
  let configArgs: string[]
  let inlineCodex: boolean
  let quotaSpawn: PreparedStatusLineSpawn | null = null
  let quotaSkipReason: StatusLineBridgeSkipReason | null = null
  let sessionTools: SessionToolLaunch | null = null
  const meetingTag = newMeetingTabTag()
  try {
    await requireWorkspaceFolder(profile)
    if (side) {
      // Prepared by the fork: the restricted flags, checked against this resolution. No meeting tools or status line.
      resolution = side.resolution
      configArgs = side.launchArgs
    } else {
      resolution = await otherCliLaunchResolution(cli)
      if (resolution.version === null) throw new Error(resolution.error ?? `${label} is not available`)
      if (options.scheduledSpawn && cli === 'antigravity' && !helpListsFlag(await otherCliHelp(resolution) ?? '', '--prompt-interactive'))
        throw new LaunchBlocked('Antigravity needs --prompt-interactive support.')
      configArgs = await otherCliLaunchArgs(cli, resolution, otherCliConfig)
      if (options.newWorktree) {
        checkLaunch()
        const name = worktreeNameFor(titleOverride || label)
        cwd = await createOtherCliWorktree(name, {
          cwd: profile.path, env: process.env, worktreeTimeoutMinutes: desktopConfig.worktreeTimeoutMinutes,
        }, gitTrustStore())
        createdName = name
        checkLaunch()
        const linked = await resolveLinkedWorktree(profile.path, cwd)
        if (!linked || linked.branch !== name) throw new Error('Could not verify the new worktree in this project')
        cwd = linked.root
        worktreeRoot = cwd
      }
      const meetingArgs = await otherCliMeetingArgs(cli, meetingTag, resolution, cwd, options.issueDelivery)
      if (options.issueDelivery) {
        const url = guestMcp.url()
        if (!url || skillProvisioningFailed.has(cli) ||
          !(cli === 'antigravity' ? await configureAntigravityMeetingMcp(url) : meetingArgs.length))
          throw new Error('Desktop meeting tools or delivery skills unavailable')
      }
      const processArgs = conversationProcessArgs(cli, cli === 'claude' ? null : await otherCliHelp(resolution))
      if (options.antigravityFork) {
        assertAntigravityForkVersion(resolution.version)
        if (cli !== 'antigravity' || !continuation || !processArgs.includes('--no-server')) throw new Error('Cannot resume this Antigravity fork.')
      }
      configArgs = [...configArgs, ...processArgs, ...meetingArgs]
    }
    inlineCodex = await supportsCodexInline(resolution)
    if (!side && (cli === 'claude' || cli === 'antigravity') && cliQuotaService) {
      if (!desktopConfig.showCliUsage) {
        quotaSkipReason = 'disabled'
      } else {
        const prep = await cliQuotaService.prepareStatusLineSpawn({
          tabId: id,
          cli,
          cwd,
          trustFolders: worktreeRoot ? [cwd, profile.path] : [cwd],
          helpText: await otherCliHelp(resolution),
          existingArgs: configArgs,
          deferDiagnostic: true,
        }).catch(() => ({ prepared: null, skipReason: null }))
        quotaSkipReason = prep.skipReason
        if (prep.prepared) {
          quotaSpawn = prep.prepared
          configArgs = [...configArgs, ...quotaSpawn.args]
        }
      }
    }
    if (!side) sessionTools = await prepareSessionTools(id, profile.id, {
      cli, ...(otherCliConfig ? { otherCliConfig } : {}),
    }, {}, { resolution, cwd }).catch(sessionToolSetupFailed)
    if (sessionTools) configArgs.push(...sessionTools.terminalArgs)
    if (options.checkSwitch) await options.checkSwitch(cwd)
  } catch (error) {
    await sessionTools?.bridge.dispose()
    if (quotaSpawn) {
      quotaSpawn.retireToken()
      void quotaSpawn.cleanupFiles().catch(() => {})
    }
    if (error instanceof OtherCliSettingsError) throw new Error(`${error.message} Change this workspace's ${label} settings in Settings, then try again.`)
    throw launchFailure(error)
  } finally { setPendingSessionCreations(pendingSessionCreations - 1) }
  // Recheck synchronously after ALL awaits: another creation or a shutdown may have completed during setup.
  try {
    checkLaunch()
  } catch (error) {
    await sessionTools?.bridge.dispose()
    if (quotaSpawn) {
      quotaSpawn.retireToken()
      void quotaSpawn.cleanupFiles().catch(() => {})
    }
    throw launchFailure(error)
  }

  // Claude Code takes the id of a new session. The other CLIs pick their own ids. A Codex side chat resumes the fork it
  // was given; a Claude Code one forks at launch into its own new id, or starts empty under it when it has no source.
  const before = selectionBeforeLaunch(profile.id)
  let session: PtySession
  try {
    session = side
      ? createOtherCliSession(cli, resolution, cwd, side.sessionId, cli === 'codex', configArgs, {
        inlineCodex, side: side.forkFrom !== undefined ? { forkFrom: side.forkFrom } : {},
      })
      : createOtherCliSession(cli, resolution, cwd, continuation ?? (cli === 'claude' ? randomUUID() : null), !!continuation, configArgs, {
        inlineCodex, scheduledSpawn: options.scheduledSpawn, extraEnv: quotaSpawn?.envAdditions, toolEnv: sessionTools?.env,
      })
    setTabsState(createTab(tabsState, {
      id,
      title: titleOverride?.trim().slice(0, 120) || label,
      cli,
      ...(otherCliConfig && Object.keys(otherCliConfig).length > 0 ? { otherCliConfig } : {}),
      browserProfileId: selectBrowserProfileId(undefined, tabsState.tabs.map(tab => tab.browserProfileId)),
      workspaceProfileId: profile.id,
      sessionPermissionPreset: null,
      sessionPermissionMode: null,
      permissionWarning: side && isSideChatOtherCli(cli) ? otherCliSideChatWarning(cli) : null,
      remote: false,
      cliVersion: resolution.version,
      lastSessionId: session.lastSessionId,
      privateOverrides: options.privateOverrides ?? desktopConfig.browserOverrides === 'private',
      canFork: side ? false : otherCliCanFork(cli),
      launchWorktree: false,
      ...(createdName || options.issueDelivery ? { ownsLaunchWorktree: true as const, issueDelivery: options.issueDelivery===true } : {}),
      ...(worktreeRoot ? { launchWorktreePath: worktreeRoot } : {}),
      autoTitle: false,
      ...(side ? {
        sideChat: true as const,
        sideParentTabId: side.parentTabId,
        ...(side.forkFrom !== undefined ? { sideForkSourceId: side.forkFrom } : {}),
      } : {}),
    }, desktopConfig.maxSessionTabs))
    if (options.scheduledSpawn) tabsState.activeTabId = before.activeTabId
  } catch (error) {
    await sessionTools?.bridge.dispose()
    if (quotaSpawn) {
      quotaSpawn.retireToken()
      void quotaSpawn.cleanupFiles().catch(() => {})
    }
    throw launchFailure(error)
  }
  if (!side) meetingTabTags.set(meetingTag, id)
  if (quotaSpawn) {
    activeQuotaSpawns.set(id, quotaSpawn)
    const ownedSpawn = quotaSpawn
    session.once('exit', () => {
      if (activeQuotaSpawns.get(id) === ownedSpawn) activeQuotaSpawns.delete(id)
      void ownedSpawn.cleanupFiles().catch(() => {})
    })
  }
  managedTabs.set(id, { session })
  cliQuotaService?.noteRegularTabOpened(
    cli,
    !side && (cli === 'claude' || cli === 'antigravity') ? { tabId: id, bridged: quotaSpawn !== null, skipReason: quotaSkipReason } : undefined,
  )
  registerNewProfileTab(profile.id)
  const previousProfileId = desktopConfig.activeProfileId
  onCreated?.(id, session)
  if (!options.scheduledSpawn) desktopConfig.activeProfileId = profile.id
  syncWorkspaceState()
  syncTabState()
  broadcastState()
  refreshMenus()
  wireSessionEvents(id, session)
  openDocument(id, !options.scheduledSpawn)
  reportOtherCliFolder(id, session, cwd)

  try {
    await queueTabTransition(id, async () => {
      if (shuttingDown()) throw new Error('The app is shutting down or updating')
      if (options.authorizeAutomatic && !options.authorizeAutomatic()) throw new Error('Automatic work was paused')
      sessionTools?.bridge.activate()
      await session.start(options.checkSwitch)
      if (shuttingDown()) {
        await session.stop()
        throw new Error('The app is shutting down or updating')
      }
    })
  } catch (error) {
    await sessionTools?.bridge.dispose()
    if (managedTabs.get(id)?.session === session) {
      session.removeAllListeners()
      retireAndCleanupQuotaSpawn(id, true)
      const wasActive = tabsState.activeTabId === id
      discardFailedSessionTab(id, before)
      cliQuotaService?.noteRegularTabExited(cli, id)
      if (wasActive) {
        desktopConfig.activeProfileId = tabsState.tabs.find((tab) => tab.id === tabsState.activeTabId)?.workspaceProfileId
          ?? (desktopConfig.activeProfileId === profile.id ? previousProfileId : desktopConfig.activeProfileId)
        syncWorkspaceState()
      }
    }
    syncTabState()
    broadcastState()
    refreshMenus()
    persistProfileTabs()
    throw launchFailure(error)
  }
  persistProfileTabs()
  return snapshot()
}

function registerWslFileIpc(): void {
  ipcMain.handle('desktop:wsl-files', (event, target: FileTarget) => {
    assertTrustedIpcSender(event)
    if (filePickers.get(event.sender)?.busy) throw new Error('An attachment operation is already in progress.')
    const picker = openAttachmentPicker(event, target)
    filePickers.set(event.sender, picker)
    picker.current()
    return picker.view()
  })
  ipcMain.handle('desktop:wsl-file-action', (event, token: string, action: FileAction) => {
    assertTrustedIpcSender(event)
    const picker = filePickers.get(event.sender)
    if (!picker || picker.token !== token) throw new Error('Reopen Attach files.')
    return picker.act(action)
  })
}
registerWslFileIpc()

export function selectSessionInMain(tabId: string, raise = true): DesktopState {
  const target = tabsState.tabs.find((tab) => tab.id === tabId)
  if (target?.tempReviewer && multipleDocuments) {
    const id = reviewerDocumentId(tabsState.tabs, target.tempReviewer.hostTabId)
    if (id) {
      selectSessionInMain(id, false)
      openDocument(id)
      if (sessionWindows.has(id)) updateWindowPeek(id, tabId, 'show')
    } else {
      if (desktopConfig.activeProfileId !== target.workspaceProfileId) {
        desktopConfig.activeProfileId = target.workspaceProfileId
        syncWorkspaceState()
        void persistConfig().catch(error => void writeAppLog(`Failed to save the active workspace: ${String(error)}`))
      }
      restoreMainWindow()
      updateWindowPeek(undefined, tabId, 'show')
    }
    return snapshot()
  }
  if (target?.tempReviewer) {
    const previous = tabsState.activeTabId
    const previousProfile = desktopConfig.activeProfileId
    const hostId = target.tempReviewer.hostTabId
    const current = tabsState.tabs.find((tab) => tab.id === tabsState.activeTabId) ?? null
    let realTargetId: string | null = null
    if (hostId && tabsState.tabs.some((tab) => tab.id === hostId && !tab.tempReviewer)) {
      const alreadyOnHost = current !== null && !current.tempReviewer
        && (current.id === hostId || current.sideParentTabId === hostId)
      realTargetId = alreadyOnHost ? current.id : hostId
    } else if (current && !current.tempReviewer && current.workspaceProfileId === target.workspaceProfileId) {
      realTargetId = current.id
    } else {
      realTargetId = validatedLastDockedSession(target.workspaceProfileId)
        ?? tabsState.tabs.find((tab) => !tab.tempReviewer && !tab.sideChat && tab.workspaceProfileId === target.workspaceProfileId)?.id
        ?? null
    }
    if (realTargetId && realTargetId !== tabsState.activeTabId) {
      setTabsState(activateTab(tabsState, realTargetId))
      syncTabState()
      if (tabsState.activeTabId !== previous) persistProfileTabs()
      followActiveTabWorkspace()
    } else if (desktopConfig.activeProfileId !== target.workspaceProfileId
      && desktopConfig.profiles.some((profile) => profile.id === target.workspaceProfileId)) {
      desktopConfig.activeProfileId = target.workspaceProfileId
      syncWorkspaceState()
      void persistConfig().catch((error) => void writeAppLog(`Failed to save the active workspace: ${String(error)}`))
    }
    if (tabsState.activeTabId !== previous || desktopConfig.activeProfileId !== previousProfile) {
      broadcastState()
      refreshMenus()
    }
    const realTarget = realTargetId ? tabsState.tabs.find((tab) => tab.id === realTargetId) : null
    const targetPeekKey = realTarget ? (realTarget.sideParentTabId ?? realTarget.id) : `profile:${target.workspaceProfileId}`
    restoreMainWindow()
    requestPeekReviewerInMain(target.id, targetPeekKey)
    return snapshot()
  }
  const previous = tabsState.activeTabId
  setFocusedPeekTabId(null)
  setTabsState(activateTab(tabsState, tabId))
  syncTabState()
  // The saved tabs mark the one on screen, which a restart shows again.
  if (tabsState.activeTabId !== previous) persistProfileTabs()
  followActiveTabWorkspace()
  if (raise) restoreMainWindow()
  broadcastState()
  refreshMenus()
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop:clear-peek-focus-request', tabId)
  }
  return snapshot()
}


export function cancelGeneratedRename(tabId: string, followCopilot = false): void {
  if (!generatedRenames.delete(tabId)) return
  setTabsState(confirmTabRename(tabsState, tabId, followCopilot))
}

export function renameSessionTab(tabId: string, title: string, generated?: GeneratedRename): DesktopState {
  titleRequests.get(tabId)?.abort()
  cancelGeneratedRename(tabId)
  setTabsState(renameTab(tabsState, tabId, title))
  const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
  const sync = tab && !tab.cli && !tab.remote
  if (sync && generated) generatedRenames.set(tabId, generated)
  if (!sync) setTabsState(confirmTabRename(tabsState, tabId))
  syncTabState()
  persistProfileTabs()
  broadcastState()
  refreshMenus()
  // Generation just refreshed the name. Starting another background read
  // here can race the first confirmation after the click.
  if (sync) {
    const update = generated ? applySessionName(tabId) : syncSessionName(tabId)
    observe(update.then(publishSessionNames), 'Could not rename the Copilot session')
  }
  return snapshot()
}



/** A restart or native conversation switch invalidates the old typist. Its held keys never reach the new recipient. */
export function cancelHeldInput(tabId: string,conversationChanged=false): void {
  const held=heldInput.get(tabId)
  heldInput.delete(tabId)
  if(held){
    const stage=heldInputStages.get(held)
    // Run the original cancelled callback once, so task delivery ownership is reconciled too.
    if(stage){stage.paused=false;setTimeout(stage.fire,0)}
  }
  if (held?.length && wslDeliveryHolds.has(held)) {
    const text = heldKeysText(held)
    if (text) keepUnsentInput(tabId, text)
  } else if(conversationChanged&&held?.length){
    setWorkflowNotice('Input held during a conversation switch was not sent. Inspect the prompt before continuing.')
    broadcastState()
  }
}

/** A new process for the tab: its prompt starts empty, or on the resume picker. */
function trackSessionName(tabId: string, env: NodeJS.ProcessEnv | null, picker: boolean): void {
  cancelGeneratedRename(tabId)
  if (env) sessionNameRoots.set(tabId, copilotSessionRoot(env))
  promptDrafts.set(tabId, new PromptDraft({ awaitingFirstEnter: picker }, input => {
    // Opening a picker does not change the recipient. Hold the command
    // until dismissal and recheck its original binding before delivery.
    if (input.kind === 'panel') return
    titleRequests.get(tabId)?.abort()
    // An untracked command breaks the ordering proof for older names. A
    // dismissed switch panel leaves it intact until the recipient changes.
    if (input.kind === 'uncertain') renamesSent.delete(tabId)
    if (input.kind === 'rename') recordSubmittedRename(tabId, input.name)
    const generated = generatedRenames.has(tabId)
    const pending = tabsState.tabs.find(tab => tab.id === tabId && tab.renamePending)
    // Before an edit, polling may already have seen the requested sidebar
    // name while still waiting for older commands. Do not resend it on top
    // of the edit after dropping that queue.
    const sidebar = pending && (input.kind === 'rename' || (!env && input.kind === 'switch') || (input.kind === 'uncertain'
      && renameCommand(pending.title) === '/rename ' + knownSessionName(pending)?.name))
    if (generated || sidebar) {
      // A later typed command supersedes either source. Preserve a manually
      // chosen sidebar label, while a generated label follows Copilot again.
      if (generated) cancelGeneratedRename(tabId, true)
      else setTabsState(confirmTabRename(tabsState, tabId))
      syncTabState()
      persistProfileTabs()
      broadcastState()
    }
  }))
  renamesSent.delete(tabId)
}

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
let meetingPumpTimer: NodeJS.Timeout | null = null


export let projectSchedules: ProjectSchedules | undefined
function setProjectSchedules(value: typeof projectSchedules): typeof projectSchedules { return projectSchedules = value }
export let projectScheduleError: string | undefined
function setProjectScheduleError(value: typeof projectScheduleError): typeof projectScheduleError { return projectScheduleError = value }
let projectScheduleTimer: NodeJS.Timeout | undefined

function stopProjectSchedules(): void {
  clearInterval(projectScheduleTimer)
  projectSchedules?.close()
  setProjectSchedules(undefined)
}

export function failProjectSchedules(): void {
  stopProjectSchedules()
  setProjectScheduleError('Project schedules stopped. Check Desktop storage and restart.')
  broadcastState()
}

function registerProjectScheduleIpc(): void {
  ipcMain.handle('desktop:project-schedule-create', (event, input: ProjectScheduleInput) => {
    assertTrustedIpcSender(event)
    if (!projectSchedules || !input) throw new Error('Project schedules are unavailable.')
    const { snapshot, permissions } = projectTarget(input.projectId, input.cli)
    projectSchedules.create(input, snapshot, permissions)
  })
  ipcMain.handle('desktop:project-schedule-action', (event, id: string, action: ScheduleAction) => {
    assertTrustedIpcSender(event)
    if (!projectSchedules) throw new Error('Project schedules are unavailable.')
    projectSchedules.action(id, action)
  })
}
registerProjectScheduleIpc()

let scheduleStore: WorkflowSchedules | null = null
function setScheduleStore(value: typeof scheduleStore): typeof scheduleStore { return scheduleStore = value }
export let scheduleError: string | null = null
function setScheduleError(value: typeof scheduleError): typeof scheduleError { return scheduleError = value }
let desktopSendTimer: NodeJS.Timeout | null = null

export function workflowSchedules(): WorkflowSchedules | null {
  if (typeof app.isReady !== 'function' || !app.isReady() || scheduleError) return null
  try { return (scheduleStore ?? setScheduleStore(new WorkflowSchedules(join(app.getPath('userData'), 'workflow-schedules.sqlite')))) }
  catch { setScheduleError('Scheduled prompts are unavailable: their history could not be opened.'); return null }
}



/**
 * Types one desktop send. Rechecked after the recipient is verified, before paste and before Enter; the journal commits
 * intent before anything is typed. The prompt counts as submitted only when the session records it with this send's
 * nonce line (the confirm timer and onMeetingIdle decide), never because the paste went out.
 */
export async function startDesktopSend(request: DesktopSendRequest): Promise<'sent' | 'busy' | 'refused'> {
  const { tabId, sessionId } = request
  const session = managedTabs.get(tabId)?.session, journal = deliveryJournal
  if (!session || !journal || desktopSendsStarting.has(tabId)) return 'busy'
  const ok = (): boolean => request.wanted() && !shuttingDown() && managedTabs.get(tabId)?.session === session
    && desktopSendBlocker(tabId) === null && desktopSendBound(tabId, sessionId)
    && (!sessionId.startsWith('wsl:') || !workflowDestinationBlocked(session.lastSessionId))
  if (!ok() || !desktopSendQuiet(tabId, sessionId)) return 'busy'
  desktopSendsStarting.add(tabId)
  try {
    const relay = sessionId.startsWith('wsl:') ? wslPromptRelays.get(session) : undefined
    const status = await relay?.probe({ nonce: promptFirstLine(request.text), fresh: true })
    const ready = relay ? () => !!status?.idle && relay.status === status && wslPromptRelays.get(session) === relay
      : await session.prepareMeetingDelivery(sessionId)
    if (!ready() || !ok() || !desktopSendQuiet(tabId, sessionId)) return 'busy'
    let delivery: import('./workflow-deliveries.js').WorkflowDelivery
    try { delivery = journal.enqueue({ sessionId, source: request.kind, revision: request.revision, scope: request.scope, text: request.text }) }
    catch (error) {
      if (!(error instanceof WorkflowDeliveryRejected)) setDeliveryError('Handoff history could not be saved; automatic delivery is disabled.')
      return 'refused'
    }
    const nonceLine = promptFirstLine(delivery.text)
    const reader = meetingReader(tabId)
    let scheduleBegun = false, pasteAuthorized = false
    const cleanUnsent = (): void => {
      const state = journal.get(delivery.id)?.state
      if (state !== 'queued' && state !== 'submitting') return
      // A failure inside journal.begin may leave its intent behind. This gate never authorized the paste.
      if (state === 'submitting') journal.notSubmitted(delivery.id)
      if (scheduleBegun) { request.notBegun?.(); scheduleBegun = false }
      journal.removeUnsent(delivery.id)
    }
    try {
      const hooks = {
        beforePaste: () => {
          if (!ready() || !ok()) return false
          if (relay) {
            const tab=tabsState.tabs.find(t=>t.id===tabId)
            if (!tab?.lastSessionId || desktopRecipient(tab)!==sessionId) return false
            journal.bindWslTarget(sessionId,tab.workspaceProfileId,tab.lastSessionId)
          }
          if (request.beforeBegin) {
            if (!request.beforeBegin()) return false
            scheduleBegun = true
          }
          if (!journal.begin(delivery.id, () => ready() && ok())) return false
          desktopSendTurns.set(tabId, { kind: request.kind, deliveryId: delivery.id, nonceLine, scope: request.scope, session, sessionId,
            promptsBefore: reader.desktopPromptCount, reporting: request.reporting, takenOver: false, recorded: false, ...(request.occurrenceId ? { occurrenceId: request.occurrenceId } : {}) })
          if (!relay) reader.expectExactDesktopPrompt(nonceLine)
          request.began?.(delivery.id)
          pasteAuthorized = true
          return true
        },
        // The paste itself ends the delivery revision `ready` was taken at. Recheck the bound recipient before Enter.
        beforeEnter: () => {
          const run = desktopSendTurns.get(tabId)
          try { return run?.deliveryId === delivery.id && !run.takenOver && ok() }
          catch (error) { reportDesktopSendFailure(error); return false }
        },
        aborted: () => abortDesktopSend(tabId, delivery.id),
      }
      const result = relay && status ? pasteWslPrompt(tabId, session, relay, status.offset, delivery.text, hooks)
        : sendSessionTask(tabId, delivery.text, false, hooks)
      if (result.result === 'sent' && pasteAuthorized) {
        journal.submitted(delivery.id)
        return 'sent'
      }
      return result.result === 'refused' ? 'refused' : 'busy'
    } finally {
      if (pasteAuthorized) {
        confirmDesktopSend(tabId, delivery.id)
        broadcastState()
      } else {
        try { cleanUnsent() }
        catch (error) { unsentDesktopSends.set(delivery.id, cleanUnsent); reportDesktopSendFailure(error) }
      }
    }
  } finally { desktopSendsStarting.delete(tabId) }
}





export let desktopSendsStartedAt = 0


function desktopSendTick(): void {
  if (shuttingDown()) return
  for (const entries of wslInvitations.values()) for (const invitation of entries.values()) invitation.current()
  const now = Date.now()
  let changed = false
  for (const [tabId, loop] of keepGoingLoops) {
    if (!tabsState.tabs.some(t => t.id === tabId)) { endDesktopSends(tabId, 'closed'); keepGoingLoops.delete(tabId); changed = true; continue }
    if (!loop.active) continue
    const session = managedTabs.get(tabId)?.session
    if (session && wslPromptRelays.get(session)?.awaitingRefresh) continue
    const reason = keepGoingCheck(loop)
    if (reason) { stopKeepGoing(loop, reason); changed = true; continue }
    if (loop.isDue(now)) void nudgeKeepGoing(loop).catch(error => { loop.backOff(Date.now()); reportDesktopSendFailure(error) })
  }
  const store = workflowSchedules()
  if (now >= scheduleRetryAt) {
    for (const [id, clean] of unsentDesktopSends) {
      try { clean(); unsentDesktopSends.delete(id); changed = true }
      catch (error) { reportDesktopSendFailure(error); if (Date.now() < scheduleRetryAt) break }
    }
  }
  if (store && Date.now() >= scheduleRetryAt) {
    try {
      for (const schedule of store.list()) {
        if (schedule.state !== 'active') continue
        const action = scheduleTick(schedule, store.pending(schedule.id) !== null, now)
        if (action.kind !== 'none') { store.apply(schedule.id, action); changed = true }
      }
      for (const occurrence of store.unsettled()) if (occurrence.state === 'minted' && occurrence.hold === null && occurrence.dueAt <= now) void sendOccurrence(store, occurrence).catch(reportDesktopSendFailure)
    } catch (error) {
      if (!pauseForScheduleLock(error)) { setScheduleError('Scheduled prompts stopped after a storage failure. Restart Desktop to recover.'); changed = true }
    }
  }
  for (const tab of tabsState.tabs) {
    if (!tab.wslDistro || tab.cli || !isWorkflowCliVersion(tab.cliVersion)) continue
    const relay = promptRelay(tab)
    if (!relay || relay.busy || heldInput.has(tab.id) || desktopSendsStarting.has(tab.id)) continue
    if (!relay.connected) {
      if (desktopSendTurns.has(tab.id)) { endDesktopSends(tab.id, 'closed'); changed = true }
    } else void pollWslPrompt(tab, relay).catch(reportDesktopSendFailure)
  }
  if (changed) broadcastState()
}

/**
 * At startup: keep-going activations do not survive a restart, so their queued rows are cancelled and resolved scopes
 * retired; uncertain rows wait for Discard. Each scheduled occurrence is reconciled with its journal row (FVAR/RSZ2 table).
 */
export function reconcileDesktopSends(): void {
  const journal = deliveryJournal
  if (!journal || deliveryError) return
  const rows = deliveryViews()
  for (const scope of new Set(rows.filter(r => r.scope.startsWith('keep-going:')).map(r => r.scope))) { journal.cancelScope(scope); journal.retireScope(scope) }
  const store = workflowSchedules()
  if (!store) return
  const now = Date.now()
  const rank = (state: string): number => ['submitting', 'submitted', 'uncertain'].includes(state) ? 0 : state === 'queued' ? 1 : state === 'answered' ? 2 : 3
  try {
    for (const occurrence of store.occurrences()) {
      const schedule = store.get(occurrence.scheduleId)
      if (!schedule) continue
      const scope = scheduleScope(schedule.id, occurrence.id)
      const row = rows.filter(r => r.scope === scope).sort((a, b) => rank(a.state) - rank(b.state))[0] ?? null
      const recovery = recoverOccurrence(occurrence, schedule.kind, row?.state ?? null, now - occurrence.dueAt > SCHEDULE_LATE_MS)
      const cancelQueued = (): void => { journal.cancelScope(scope) }
      switch (recovery.kind) {
        case 'send': cancelQueued(); break
        case 'hold': cancelQueued(); store.hold(occurrence.id, recovery.hold); break
        case 'cancel-and-settle': cancelQueued(); store.settle(occurrence.id, recovery.outcome); journal.retireScope(scope); break
        case 'settle': store.settle(occurrence.id, recovery.outcome); journal.retireScope(scope); break
        case 'retire': journal.retireScope(scope); break
        case 'keep': case 'await-person': break
      }
    }
    // A scope whose occurrence is gone (its schedule was removed) is retired once resolved.
    for (const scope of new Set(rows.map(r => r.scope))) {
      const ref = parseScheduleScope(scope)
      if (ref && !store.occurrence(ref.occurrenceId)) journal.retireScope(scope)
    }
  } catch { setScheduleError('Scheduled prompts could not be reconciled. Restart Desktop to recover.') }
}

/** Once saved tabs and meetings are restored: from now on a due prompt finds its session if it is there. */
function startDesktopSendTimer(): void {
  desktopSendsStartedAt = Date.now()
  desktopSendTimer ??= setInterval(desktopSendTick, 1_000)
  desktopSendTimer.unref?.()
}

export function scheduleViewsNow(): ScheduleView[] {
  const store = workflowSchedules()
  if (!store) return []
  try { return scheduleViews(store.list(), store.unsettled()) }
  catch { setScheduleError('Scheduled prompts are unavailable: their history could not be read.'); return [] }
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
}, () => ({ maxRounds: desktopConfig.meetingMaxRounds, roundTimeoutMinutes: desktopConfig.meetingRoundTimeoutMinutes, discussion: desktopConfig.meetingDiscussion, minorDeferralRounds: minorDeferralRounds(desktopConfig) }))

/** Guests are answered once saved meetings are restored; before that a guest's meeting may only look closed. */
export let guestsReady = false
function setGuestsReady(value: typeof guestsReady): typeof guestsReady { return guestsReady = value }
let guestsReadyAt = 0
let guestSeatsWrite: Promise<void> = Promise.resolve()
export let guestEndpointWrite: Promise<void> = Promise.resolve()
function setGuestEndpointWrite(value: typeof guestEndpointWrite): typeof guestEndpointWrite { return guestEndpointWrite = value }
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
  join: (seat) => {
    if (meetingReviewerPlacesUsed(seat.meetingId) > MAX_MEETING_PARTICIPANTS) {
      return `Meeting ${seat.meetingId} already has ${MAX_MEETING_PARTICIPANTS} reviewers and invitations.`
    }
    // A hidden reviewer that takes the place of an earlier launch of its seat starts with the next round.
    const managed = meetingReviewers.seatByGuest(seat.id)
    const replacement = managed?.seat.replacement === true
    const taggedTabId = seat.desktopTag ? meetingTabTags.get(seat.desktopTag) : undefined
    const folder = meetingHub.isCoWork(seat.meetingId) && taggedTabId ? coWorkTabFolder(taggedTabId) : null
    const chatSeat = managed?.group.meetingId === seat.meetingId && managed.group.chat === true
    const title = chatSeat ? managed.seat.label : `${seat.name} (guest)`
    try { meetingHub.join({ tabId: seat.id, title, folder }, seat.meetingId, { role: seat.role, ...(replacement ? { nextRound: true } : {}), ...(chatSeat ? { chatSeat: true } : {}) }) }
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

/** The helper and the endpoint file, written each time the endpoint starts: its port changes with every app start. */
function writeGuestEndpoint(port: number): void {
  const windows = process.platform === 'win32'
  setGuestEndpointWrite(guestEndpointWrite.then(async () => {
    await mkdir(guestRoot(), { recursive: true })
    await writeFileAtomic(join(guestRoot(), windows ? 'meeting-guest.ps1' : 'meeting-guest.sh'), windows ? GUEST_HELPER : GUEST_HELPER_SH)
    await writeFileAtomic(join(guestRoot(), GUEST_ENDPOINT_FILE), JSON.stringify({ pid: process.pid, port }))
  }).catch((error) => writeAppLog(`Could not write the meeting guest endpoint: ${String(error)}`).catch(() => {})))
}

export const tempReviewers: TempReviewerRegistry = new TempReviewerRegistry()
export const meetingReviewers: MeetingReviewerRegistry = new MeetingReviewerRegistry()
export const stripRetention: StripRetention = new StripRetention()


export async function cleanupTempReviewerAreaOnly(seat: TempReviewerSeat): Promise<void> {
  const area = seat.area
  seat.area = null
  const store = reviewReservations()
  await cleanupReviewerSeatCredentials(area)
  if (seat.launchId) await store?.setCodexAuthSync(seat.launchId, null).catch(() => {})
  if (!area) return
  const runner = await meetingGitRunner().catch(() => null)
  const removal = await removeReviewerAreaDetailed(area, runner).catch(
    (error): Awaited<ReturnType<typeof removeReviewerAreaDetailed>> => ({
      outcome: 'kept',
      reason: 'git-failed',
      detail: error instanceof Error ? error.message : String(error),
    }),
  )
  if (removal.outcome === 'removed') {
    await store?.release(seat.launchId).catch(() => {})
  } else if (seat.launchId) {
    await store?.keep(seat.launchId, removal.reason === 'detached' ? removal.detachedAt : undefined).catch(() => {})
    seat.keptCheckoutPath = area.checkout
    const group = tempReviewers.group(seat.groupId)
    const msg = removal.reason === 'dirty'
      ? `The ${seat.label} review worktree for ${group?.prLabel ?? 'this PR'} has local changes and was kept at ${area.checkout}.`
      : `The ${seat.label} review worktree for ${group?.prLabel ?? 'this PR'} could not be removed (${removal.detail ?? removal.reason}) and was kept at ${area.checkout}.`
    if (group) group.notice = group.notice ? `${group.notice} ${msg}` : msg
    setWorkflowNotice(msg)
  }
}

export async function loadForgeEvidenceForGroup(
  group: Pick<TempReviewerGroup, 'origin' | 'prNumber' | 'prUrl' | 'repository' | 'projectPath'>,
  options: { metadataOnly?: boolean; liveBranchTips?: boolean } = {},
): Promise<{ supported: true; snapshot: ForgePullEvidenceSnapshot } | { supported: false }> {
  const linux = linuxPulls.get(group as TempReviewerGroup)
  if (linux) return { supported: true, snapshot: (await refreshLinuxPull(linux, options.metadataOnly, options.liveBranchTips)).snapshot }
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


export async function launchTempReviewerSeatNow(
  group: TempReviewerGroup,
  seat: TempReviewerSeat,
  profile: WorkspaceProfile,
  cancel: Readonly<TempSeatLaunchControl>,
  options?: { reuseArea?: boolean },
): Promise<void> {
  const expectedGeneration = seat.generation
  const expectedRound = group.round
  const isSeatCancelled = (): boolean => (
    shuttingDown()
    || group.stage === 'ended'
    || !group.consentGranted
    || group.round !== expectedRound
    || group.requiredSeats.get(seat.id) !== seat
    || seat.generation !== expectedGeneration
    || seat.lifecycle === 'stopped'
    || cancel.timedOut === true
    || cancel.cancelled
  )
  if (isSeatCancelled()) throw new Error('Temporary review stopped')
  const runner = await meetingGitRunner()
  const store = reviewReservations()
  if (!runner) throw new Error('Git is not available')
  if (!store) throw new Error('Review reservations are unavailable')
  if (isSeatCancelled()) throw new Error('Temporary review stopped')
  // The revision this launch was asked for. A round that replaces it cancels this launch (the round check above).
  const head = group.head, base = group.base
  const reusingExistingArea = Boolean(options?.reuseArea && seat.area && seat.launchId)
  const area = reusingExistingArea ? seat.area! : planReviewerArea(reviewerAreaBase())
  const launchId = reusingExistingArea ? seat.launchId : basename(area.root)
  seat.launchId = launchId
  seat.area = area
  if (!reusingExistingArea) {
    await clearDetachedReviewHold(store, group.repository, group.prNumber ?? 1, `temp:${group.id}:${seat.id}`)
    await store.reserve({
      launchId,
      repository: group.repository,
      number: group.prNumber ?? 1,
      reviewer: `temp:${group.id}:${seat.id}`,
      project: resolve(group.projectPath),
      root: area.root,
      checkout: area.checkout,
      ref: area.ref,
    })
  }
  reviewLaunches.add(launchId)
  let allocatedTabId: string | null = null
  let handedOff = false
  try {
    await makeReviewerArea(area)
    if (!reusingExistingArea) {
      await prepareAgnosticReviewWorktree(runner, group.projectPath, seat.origin, area, head, base, group.prNumber, {
        signal: cancel.controller.signal,
        isCancelled: isSeatCancelled,
      })
      seat.checkedOut = head
      seat.checkedOutBase = base
    }
    if (group.deliveryTarget) {
      requireDeliveryEvidence(group, await loadForgeEvidenceForGroup(group), head, base)
      if (isSeatCancelled()) throw new Error('Temporary review stopped')
    }
    const { tools, seatStateDir, seatReceiptPath, briefPath, timeoutMs } = await writeTempReviewerBrief(group, seat, area, expectedRound)
    const allowHttpOrigin = explicitHttpOriginFromGitOrigin(seat.origin)
    const prompt = reviewerPromptLine(group.prUrl ?? `${group.repository} ${group.prLabel}`, briefPath)
    const tempMeta = {
      groupId: group.id,
      hostTabId: group.hostTabId,
      seatId: seat.id,
      cli: seat.cli,
      prLabel: group.prLabel,
      prNumber: group.prNumber,
      repository: group.repository,
      prUrl: group.prUrl,
    }
    const title = `Review ${group.prLabel} · ${seat.label}`

    const allowAll = group.allowAll

    if (seat.cli === 'copilot') {
      const reviewerPreset: PermissionPreset = resolveCopilotReviewerPreset(seat.permissionPreset, allowAll, profile.name)
      const launchProfile: WorkspaceProfile = { ...profile, permissionPreset: reviewerPreset, launch: seat.launch }
      const id = `tab-${takeNextTabSequence()}`
      allocatedTabId = id
      const canResumeCopilot = seat.lastSessionId && await copilotSessionStored(seat.lastSessionId)
      const copilotResumeMode: ResumeMode = canResumeCopilot ? 'auto-resume' : 'new'
      const copilotResumeId = canResumeCopilot ? seat.lastSessionId : null
      setPendingSessionCreations(pendingSessionCreations + 1)
      let plan: SessionSpawnPlan
      try {
        plan = await buildSessionSpawnPlan(launchProfile, copilotResumeMode, copilotResumeId, [], null, title, area.checkout)
        plan.nameSession = true
        if (!canResumeCopilot) plan.sessionId = seat.generation
        plan.env = await prepareMeetingSessionEnvironment(
          area.helper,
          await meetingControl.register(id),
          plan.env,
          { version: plan.cliVersion, sideChat: false, remote: false, preset: reviewerPreset, tempReviewer: true },
          { tools, state: seatStateDir },
        )
        plan.env = {
          ...plan.env,
          COPILOT_DESKTOP_SEAT_RECEIPT: seatReceiptPath,
          ...(allowHttpOrigin ? { COPILOT_DESKTOP_ALLOW_HTTP_ORIGIN: allowHttpOrigin } : {}),
        }
      } finally {
        setPendingSessionCreations(pendingSessionCreations - 1)
      }
      if (isSeatCancelled()) throw new Error('Temporary review stopped while launching')
      assertWorkspaceListed(profile)
      const finalized = finalizeSessionArgs(plan, copilotResumeMode, copilotResumeId)
      const addDirSupported = copilotCapabilities.supportedOptions.includes('--add-dir')
      const useOneShotCopilot = allowAll && copilotCapabilities.supportedOptions.includes('--prompt')
      const args = useOneShotCopilot
        ? buildCopilotOneShotReviewerArgs(finalized.args, addDirSupported, area, prompt)
        : [
            ...finalized.args,
            ...(addDirSupported ? ['--add-dir', area.checkout, '--add-dir', area.helper] : []),
          ]
      const deterministicSessionId = finalized.deterministicSessionId
      const session = new PtySession({
        file: plan.file,
        args,
        cwd: plan.cwd,
        env: plan.env,
        spawnPty: spawnNodePty,
        worktreeTimeoutMinutes: desktopConfig.worktreeTimeoutMinutes,
        sessionId: deterministicSessionId,
        discoverSessionIdFromOutput: deterministicSessionId === null,
        cols: Math.min(512, Math.max(160, area.checkout.length + 16)),
        rows: 42,
        watchMeetingTrust: !useOneShotCopilot,
        monitorSessionPermissions: !useOneShotCopilot,
      })
      managedTabs.set(id, { session })
      trackSessionName(id, { ...process.env, ...plan.env }, false)
      registerNewProfileTab(profile.id)
      if (deterministicSessionId) {
        seat.lastSessionId = deterministicSessionId
        usageService?.associate(deterministicSessionId, false)
      }
      setTabsState(createBackgroundTab(tabsState, {
        id,
        title,
        workspaceProfileId: profile.id,
        sessionPermissionPreset: reviewerPreset,
        sessionPermissionMode: null,
        permissionWarning: permissionCompatibilityWarning(reviewerPreset, copilotCapabilities),
        remote: false,
        cliVersion: plan.cliVersion,
        lastSessionId: deterministicSessionId,
        privateOverrides: true,
        canFork: false,
        launchWorktree: false,
        autoTitle: false,
        tempReviewer: tempMeta,
      }))
      seat.tabId = id
      seat.lifecycle = 'running'
      startTempSeatRoundTimer(group, seat, timeoutMs)
      syncTabState()
      broadcastState()
      refreshMenus()
      wireSessionEvents(id, session)
      await queueTabTransition(id, async () => {
        if (isSeatCancelled()) throw new Error('Temporary review stopped')
        await session.start()
      })
      if (useOneShotCopilot) {
        if (isSeatCancelled()) throw new Error('Temporary review stopped')
        broadcastState()
        return
      }
      const deadline = Date.now() + 60_000
      let sent = false
      while (Date.now() < deadline && !isSeatCancelled() && !sent) {
        const current = tabsState.tabs.find((t) => t.id === id)
        if (!current || managedTabs.get(id)?.session !== session || current.status === 'crashed' || current.status === 'completed') {
          throw new Error('The Copilot reviewer session exited before starting its review')
        }
        if (session.meetingFolderTrust) {
          await trustReviewerFolderOnce(session, () => !isSeatCancelled() && managedTabs.get(id)?.session === session && session.acceptsInput
            && (deterministicSessionId === null || session.lastSessionId === deterministicSessionId))
        } else if (current.lastSessionId && meetingPromptSettled(id)) {
          const res = sendSessionTask(id, prompt, false)
          if (res.result === 'sent') sent = true
        }
        if (!sent) await new Promise((resolveWait) => setTimeout(resolveWait, 250))
      }
      if (isSeatCancelled()) throw new Error('Temporary review stopped')
      session.stopWatchingMeetingTrust()
      if (!sent) throw new Error('The Copilot reviewer session did not reach an interactive prompt in time')
      broadcastState()
      return
    }

    const cli = seat.cli
    const savedConfig = seat.config
    const resolution = await otherCliLaunchResolution(cli)
    if (resolution.version === null) throw new Error(resolution.error ?? `${sessionCliLabel(cli)} is not installed`)
    const help = await otherCliHelp(resolution)
    const { configForLaunch, allowAllArgs } = resolveOtherCliReviewerArgs(cli, savedConfig, allowAll, help, profile.name)
    const configArgs = [...await otherCliLaunchArgs(cli, resolution, configForLaunch), ...allowAllArgs]
    const claudeSettingsPath = join(area.helper, CLAUDE_REVIEWER_SETTINGS_FILE)
    // Claude Code runs interactively (its work shows in the tab) only where it will not stop at its workspace trust
    // question: the reviewer checkout is a worktree, which takes its trust from the project's main repository folder,
    // also when the project itself is a linked worktree with a trust record of its own.
    const claudeTrustsProject = cli === 'claude' && allowAll && await claudeProjectTrusted([claudeTrustFolderForCheckout(area.commonDir)])
    const helperAccess = reviewerHelperDirAccess(cli, help, area.helper, claudeSettingsPath, cli === 'claude' && claudeBypassesPermissions(configArgs))
    if (helperAccess.settings !== null) {
      await writeFile(claudeSettingsPath, helperAccess.settings, { encoding: 'utf8', mode: 0o600 })
    }
    const addDirArgs = helperAccess.args
    const env = withNativeCliUpdatePreference(cli, desktopConfig, {
      ...withCopilotPathAdditions(process.env, resolution.pathAdditions),
      COPILOT_DESKTOP_PR_TOOLS: tools,
      COPILOT_DESKTOP_PR_STATE: seatStateDir,
      COPILOT_DESKTOP_SEAT_RECEIPT: seatReceiptPath,
      ...(allowHttpOrigin ? { COPILOT_DESKTOP_ALLOW_HTTP_ORIGIN: allowHttpOrigin } : {}),
    })
    delete env.COPILOT_HOME
    let verifiedResumeId: string | null = null
    if (seat.lastSessionId) {
      if (cli === 'claude' && await claudeSessionStored(seat.lastSessionId, env)) {
        verifiedResumeId = seat.lastSessionId
      } else if (cli === 'antigravity' && await antigravitySessionStored(seat.lastSessionId, env)) {
        verifiedResumeId = seat.lastSessionId
      }
    }
    const cliArgs = buildOtherCliReviewerCliArgs(cli, {
      configArgs,
      addDirArgs,
      generation: seat.generation,
      prompt,
      help,
      oneShot: otherCliReviewerOneShot(cli, allowAll, claudeTrustsProject),
      resumeSessionId: verifiedResumeId,
    })
    if (isSeatCancelled()) throw new Error('Temporary review stopped while launching')
    assertWorkspaceListed(profile)
    const id = `tab-${takeNextTabSequence()}`
    allocatedTabId = id
    const knownSessionId = cli === 'claude' ? (verifiedResumeId ?? seat.generation) : verifiedResumeId
    const session = new PtySession({
      file: resolution.command,
      args: [...resolution.prefixArgs, ...cliArgs],
      cwd: area.checkout,
      env,
      spawnPty: spawnNodePty,
      sessionId: knownSessionId,
      discoverSessionIdFromOutput: false,
      monitorSessionPermissions: false,
      detectApprovals: false,
      processLabel: sessionCliLabel(cli),
      ...(cli === 'codex' ? { sessionIdDiscovery: new CodexSessionDiscovery({ root: codexSessionsRoot(env), cwd: area.checkout, claim: claimOtherCliSession }) } : {}),
      ...(cli === 'antigravity' && !knownSessionId ? { sessionIdDiscovery: new AntigravitySessionDiscovery({ root: antigravityDataRoot(env), cwd: area.checkout, claim: claimOtherCliSession }) } : {}),
    })
    if (knownSessionId) seat.lastSessionId = knownSessionId
    managedTabs.set(id, { session })
    registerNewProfileTab(profile.id)
    setTabsState(createBackgroundTab(tabsState, {
      id,
      title,
      cli,
      workspaceProfileId: profile.id,
      sessionPermissionPreset: null,
      sessionPermissionMode: null,
      permissionWarning: null,
      remote: false,
      cliVersion: resolution.version,
      lastSessionId: session.lastSessionId,
      privateOverrides: true,
      canFork: false,
      launchWorktree: false,
      autoTitle: false,
      tempReviewer: tempMeta,
    }))
    seat.tabId = id
    seat.lifecycle = 'running'
    startTempSeatRoundTimer(group, seat, timeoutMs)
    syncTabState()
    broadcastState()
    refreshMenus()
    wireSessionEvents(id, session)
    reportOtherCliFolder(id, session, area.checkout)
    await queueTabTransition(id, async () => {
      if (isSeatCancelled()) throw new Error('Temporary review stopped')
      await session.start()
    })
    if (isSeatCancelled()) throw new Error('Temporary review stopped')
    broadcastState()
  } catch (error) {
    // Expiry already detached the tab and owns cleanup. Keep the timed-out verdict and checkout for Retry.
    if (cancel.timedOut) return
    // A newer generation's round timer is not this launch's to clear.
    if (seat.generation === expectedGeneration) clearTempSeatTimer(seat)
    if (allocatedTabId) {
      // Detach the seat from this tab first: its process may report an exit while it is stopped, and that exit is not
      // a verdict on the seat whoever cancelled this launch now owns.
      if (seat.generation === expectedGeneration && seat.tabId === allocatedTabId) seat.tabId = null
      const managed = managedTabs.get(allocatedTabId)
      const pid = managed?.session.processId ?? null
      if (process.platform !== 'win32' && pid && pid > 1) await killProcessTree(pid).catch(() => {})
      if (managed) {
        await managed.session.stop().catch(() => {})
        managed.session.removeAllListeners()
        managedTabs.delete(allocatedTabId)
      }
      forgetSessionName(allocatedTabId)
      meetingControl.forget(allocatedTabId)
      if (tabsState.tabs.some((t) => t.id === allocatedTabId)) {
        setTabsState(closeTab(tabsState, allocatedTabId))
      }
      if (seat.generation === expectedGeneration) seat.tabId = null
      syncTabState()
      broadcastState()
      refreshMenus()
    }
    // A newer generation of this seat that kept this area owns it now: leave its checkout, helper files and reservation.
    handedOff = seat.area === area && seat.generation !== expectedGeneration
    if (!handedOff) {
      await cleanupReviewerSeatCredentials(area)
      await store.setCodexAuthSync(launchId, null).catch(() => {})
      const removal = await removeReviewerAreaDetailed(area, runner).catch((): ReviewerAreaRemovalResult => ({ outcome: 'kept', reason: 'git-failed' }))
      if (removal.outcome === 'removed') await store.release(launchId).catch(() => {})
      else await store.keep(launchId, removal.reason === 'detached' ? removal.detachedAt : undefined).catch(() => {})
      if (seat.generation === expectedGeneration) seat.area = null
    }
    throw error
  } finally {
    if (!handedOff) reviewLaunches.delete(launchId)
  }
}

let tempReviewerConsentChain: Promise<void> = Promise.resolve()
function setTempReviewerConsentChain(value: typeof tempReviewerConsentChain): typeof tempReviewerConsentChain { return tempReviewerConsentChain = value }

export function queueReviewerDecision<T>(ask: () => Promise<T>): Promise<T> {
  const answer = tempReviewerConsentChain.then(ask)
  setTempReviewerConsentChain(answer.then(() => {}, () => {}))
  return answer
}

// Hidden reviewers for a review meeting (docs/review-meeting-plan.md). The meeting is the hub's; this starts one hidden
// session per configured reviewer CLI, each with a meeting seat the desktop made for it, holds round 1 until each has
// joined or failed, and closes them when the meeting closes.




export async function launchMeetingReviewerSeatNow(
  group: MeetingReviewerGroup,
  seat: MeetingReviewerSeat,
  profile: WorkspaceProfile,
  signal: AbortSignal,
): Promise<void> {
  const generation = seat.generation
  const cancelled = (): boolean => (
    signal.aborted || shuttingDown() || group.stage === 'ended' || group.seats.get(seat.id) !== seat || seat.generation !== generation
    || seat.lifecycle !== 'starting' || !meetingHub.isOpen(group.meetingId) || group.wslReviewCurrent?.() === false
  )
  const cli = seat.cli
  if (group.linuxMeeting) return launchLinuxReviewer(group, seat, profile, group.linuxMeeting, cancelled)
  if (group.linuxReview) return launchLinuxReviewer(group, seat, profile, group.linuxReview, cancelled)
  if (cli !== 'copilot' && guestMcp.url() === null) throw new Error('The meeting tools are not served on this computer, so this reviewer could not join.')
  const store = reviewReservations()
  if (!store) throw new Error('Review reservations are unavailable')
  const runner = await meetingGitRunner().catch(() => null)
  if (cancelled()) throw new Error('The meeting reviewer was stopped before it started')
  const area = planReviewerArea(reviewerAreaBase())
  const launchId = basename(area.root)
  seat.launchId = launchId
  seat.area = area
  // Recorded before anything is made: a crash leaves nothing the next start cannot account for.
  // A plan-only launch makes no worktree: recorded without a project, so the sweep after a crash removes the folder
  // itself instead of asking Git about a folder that may be no repository.
  const project = group.commit ? resolve(group.projectPath) : ''
  await store.reserve({ launchId, repository: `meeting/${group.meetingId}`, number: 1, reviewer: `meeting:${group.id}:${seat.id}:${generation}`, project, root: area.root, checkout: area.checkout, ref: area.ref })
  reviewLaunches.add(launchId)
  try {
    await makeReviewerArea(area)
    if (cancelled()) throw new Error('The meeting reviewer was stopped while starting')
    if (group.commit) {
      if (!runner) throw new Error('Git is not available')
      await prepareMeetingReviewWorktree(runner, group.projectPath, area, group.commit, { signal, isCancelled: cancelled })
    } else {
      // Plan-only: there is nothing to check out, so the reviewer starts in an empty folder of its own.
      await mkdir(area.checkout, { recursive: true, mode: 0o700 })
    }
    if (cancelled()) throw new Error('The meeting reviewer was stopped while starting')
    if (cli === 'copilot') {
      await launchMeetingCopilotSeat(group, seat, profile, area, cancelled)
      return
    }
    const label = seat.label
    const taken = new Set(guestMailbox.seatsOf(group.meetingId).map((guest) => guest.name))
    for (const sibling of group.seats.values()) {
      if (sibling !== seat && sibling.guestName) taken.add(sibling.guestName)
    }
    if (!seat.guestName) {
      const preferred = cleanGuestName(label)
      seat.guestName = preferred
      for (let count = 2; taken.has(seat.guestName); count++) {
        seat.guestName = cleanGuestName(`${seat.name} guest ${count}`)
      }
    }
    // A seat the desktop makes for the person who allowed this run: granted, as an invitation the person makes is.
    const { seat: guest, token } = guestMailbox.invite(group.meetingId, seat.guestName, null, { managed: true })
    seat.guestSeatId = guest.id
    await mkdir(guestSeatFolder(guestRoot(), guest.id), { recursive: true })
    const briefPath = join(area.helper, MEETING_REVIEWER_BRIEF_FILE)
    await writeFile(briefPath, meetingReviewerBrief({ name: guest.name, meetingId: group.meetingId, token, checkout: area.checkout, commit: group.commit, serverName: GUEST_MCP_SERVER_NAME, chat: group.chat === true }), { encoding: 'utf8', mode: 0o600 })
    const prompt = meetingReviewerPromptLine(group.meetingId, briefPath, group.chat === true)

    // The mode the person allowed for this run, not the setting as it is now.
    const allowAll = group.allowAll
    const resolution = await otherCliLaunchResolution(cli)
    if (resolution.version === null) throw new Error(resolution.error ?? `${label} is not installed`)
    const help = await otherCliHelp(resolution)
    // A meeting's reviewer talks to this computer only, so the check a pull request reviewer needs (a sandbox that
    // can reach the pull request host) is not applied.
    const { configForLaunch, allowAllArgs } = resolveOtherCliReviewerArgs(cli, seat.config, allowAll, help, profile.name, false)
    // Its own address for the meeting tools, as a tab that runs this CLI gets. Antigravity reads the one shared file.
    const meetingArgs = await otherCliMeetingArgs(cli, newMeetingTabTag(), resolution, area.checkout)
    const configArgs = [...await otherCliLaunchArgs(cli, resolution, configForLaunch), ...allowAllArgs, ...meetingArgs]
    const claudeSettingsPath = join(area.helper, CLAUDE_REVIEWER_SETTINGS_FILE)
    const claudeTrustsProject = cli === 'claude' && allowAll && await claudeProjectTrusted([claudeTrustFolderForCheckout(area.commonDir)])
    const helperAccess = reviewerHelperDirAccess(cli, help, area.helper, claudeSettingsPath, cli === 'claude' && claudeBypassesPermissions(configArgs))
    if (helperAccess.settings !== null) await writeFile(claudeSettingsPath, helperAccess.settings, { encoding: 'utf8', mode: 0o600 })
    const env = withNativeCliUpdatePreference(cli, desktopConfig, { ...withCopilotPathAdditions(process.env, resolution.pathAdditions) })
    delete env.COPILOT_HOME
    const cliArgs = buildOtherCliReviewerCliArgs(cli, {
      configArgs,
      addDirArgs: helperAccess.args,
      generation,
      prompt,
      help,
      // One turn serves the whole meeting: the agent stays in it, calling meeting_next, until the meeting closes.
      oneShot: otherCliReviewerOneShot(cli, allowAll, claudeTrustsProject),
      resumeSessionId: null,
    })
    if (cancelled()) throw new Error('The meeting reviewer was stopped while starting')
    assertWorkspaceListed(profile)
    const id = `tab-${takeNextTabSequence()}`
    const session = new PtySession({
      file: resolution.command,
      args: [...resolution.prefixArgs, ...cliArgs],
      cwd: area.checkout,
      env,
      spawnPty: spawnNodePty,
      sessionId: cli === 'claude' ? generation : null,
      discoverSessionIdFromOutput: false,
      monitorSessionPermissions: false,
      detectApprovals: false,
      processLabel: label,
      ...(cli === 'codex' ? { sessionIdDiscovery: new CodexSessionDiscovery({ root: codexSessionsRoot(env), cwd: area.checkout, claim: claimOtherCliSession }) } : {}),
      ...(cli === 'antigravity' ? { sessionIdDiscovery: new AntigravitySessionDiscovery({ root: antigravityDataRoot(env), cwd: area.checkout, claim: claimOtherCliSession }) } : {}),
    })
    // The tab first: when no hidden slot is free this throws, and nothing was registered for a tab that does not exist.
    setTabsState(createBackgroundTab(tabsState, {
      id,
      title: `Meeting ${group.meetingId} · ${label}`,
      cli,
      workspaceProfileId: profile.id,
      sessionPermissionPreset: null,
      sessionPermissionMode: null,
      permissionWarning: null,
      remote: false,
      cliVersion: resolution.version,
      lastSessionId: session.lastSessionId,
      privateOverrides: true,
      canFork: false,
      launchWorktree: false,
      autoTitle: false,
      tempReviewer: { groupId: group.id, seatId: seat.id, hostTabId: group.hostTabId, cli, repository: profile.name, prLabel: `Meeting ${group.meetingId}`, prNumber: null, prUrl: null, meetingId: group.meetingId },
    }))
    managedTabs.set(id, { session })
    registerNewProfileTab(profile.id)
    seat.tabId = id
    syncTabState()
    broadcastState()
    refreshMenus()
    wireSessionEvents(id, session)
    reportOtherCliFolder(id, session, area.checkout)
    await queueTabTransition(id, async () => {
      if (cancelled()) throw new Error('The meeting reviewer was stopped while starting')
      await session.start()
    })
    if (cancelled()) throw new Error('The meeting reviewer was stopped while starting')
    // Running is not joined: the seat fails unless its agent takes it in time.
    const joinMs = meetingSeatJoinMs()
    const timer = setTimeout(() => {
      meetingSeatJoinTimers.delete(generation)
      if (!meetingReviewers.failSeat(seat, generation, `It did not join the meeting within ${Math.max(1, Math.round(joinMs / 60_000))} minute(s). Look at its tab with Peek, then Retry or Dismiss.`)) return
      void releaseMeetingReviewerSeat(seat, 'This reviewer did not join in time.', { keepTab: true }).then(() => { settleMeetingReviewerGate(group); broadcastState() })
    }, joinMs)
    timer.unref?.()
    meetingSeatJoinTimers.set(generation, timer)
    broadcastState()
  } catch (error) {
    // The seat was released while this launch was still going (the meeting closed, or the seat was let go, during the
    // checkout): that release ran before the worktree, the meeting seat or the tab of this launch existed. What this
    // launch made since is its own to take back, or it would stay with nothing to account for it. The seat's fields
    // hold what was made after the release; the folder is no longer on the seat, so it is taken by its own name.
    if (seat.area !== area) {
      await releaseMeetingReviewerSeat(seat, 'This reviewer was stopped while starting.', { fromLaunchCatch: true }).catch(() => {})
      await withMeetingSeatArea(seat, () => discardMeetingReviewerArea(area, launchId)).catch(() => {})
    }
    throw error
  } finally {
    reviewLaunches.delete(launchId)
  }
}


/**
 * A hidden Copilot reviewer: an interactive session (a one-shot one could take no second message) in the seat's checkout.
 * It is given one first prompt, which makes it a stored session the desktop can type into, and is joined to the meeting
 * by the desktop once the delivery pump would accept it. Starting returns as soon as the session runs, so the other
 * seats are not kept waiting; joining goes on, and fails the seat with its reason when it does not get there in time.
 */
async function launchMeetingCopilotSeat(group: MeetingReviewerGroup, seat: Extract<MeetingReviewerSeat, { cli: 'copilot' }>, profile: WorkspaceProfile, area: ReviewerArea, cancelled: () => boolean): Promise<void> {
  const generation = seat.generation
  const preset: PermissionPreset = group.allowAll ? 'full-access' : seat.permissionPreset
  const launchProfile: WorkspaceProfile = { ...profile, permissionPreset: preset, launch: seat.launch }
  const id = `tab-${takeNextTabSequence()}`
  const title = `Meeting ${group.meetingId} · ${seat.label}`
  setPendingSessionCreations(pendingSessionCreations + 1)
  let plan: SessionSpawnPlan
  try {
    plan = await buildSessionSpawnPlan(launchProfile, 'new', null, [], null, title, area.checkout)
    plan.nameSession = true
    plan.sessionId = generation
    plan.env = await prepareMeetingSessionEnvironment(area.helper, await meetingControl.register(id), plan.env, { version: plan.cliVersion, sideChat: false, remote: false, preset, tempReviewer: true })
  } catch (error) {
    meetingControl.forget(id)
    throw error
  } finally {
    setPendingSessionCreations(pendingSessionCreations - 1)
  }
  if (cancelled()) { meetingControl.forget(id); throw new Error('The meeting reviewer was stopped while starting') }
  assertWorkspaceListed(profile)
  const finalized = finalizeSessionArgs(plan, 'new', null)
  const addDirs = copilotCapabilities.supportedOptions.includes('--add-dir') ? ['--add-dir', area.checkout, '--add-dir', area.helper] : []
  const deterministicSessionId = finalized.deterministicSessionId
  const session = new PtySession({
    file: plan.file,
    args: [...finalized.args, ...addDirs],
    cwd: plan.cwd,
    env: plan.env,
    // Leave room for Copilot to display the complete temporary path before a Peek resize.
    cols: Math.min(512, Math.max(160, area.checkout.length + 16)),
    rows: 42,
    watchMeetingTrust: true,
    spawnPty: spawnNodePty,
    worktreeTimeoutMinutes: desktopConfig.worktreeTimeoutMinutes,
    sessionId: deterministicSessionId,
    discoverSessionIdFromOutput: deterministicSessionId === null,
    monitorSessionPermissions: true,
  })
  // The tab first: when no hidden slot is free this throws, and nothing was registered for a tab that does not exist.
  try {
    setTabsState(createBackgroundTab(tabsState, {
    id,
    title,
    workspaceProfileId: profile.id,
    sessionPermissionPreset: preset,
    sessionPermissionMode: null,
    permissionWarning: permissionCompatibilityWarning(preset, copilotCapabilities),
    remote: false,
    cliVersion: plan.cliVersion,
    lastSessionId: deterministicSessionId,
    privateOverrides: true,
    canFork: false,
    launchWorktree: false,
    autoTitle: false,
    tempReviewer: { groupId: group.id, seatId: seat.id, hostTabId: group.hostTabId, cli: 'copilot', repository: profile.name, prLabel: `Meeting ${group.meetingId}`, prNumber: null, prUrl: null, meetingId: group.meetingId },
    }))
  } catch (error) {
    meetingControl.forget(id)
    throw error
  }
  managedTabs.set(id, { session })
  trackSessionName(id, { ...process.env, ...plan.env }, false)
  registerNewProfileTab(profile.id)
  if (deterministicSessionId) usageService?.associate(deterministicSessionId, false)
  seat.tabId = id
  syncTabState()
  broadcastState()
  refreshMenus()
  wireSessionEvents(id, session)
  await queueTabTransition(id, async () => {
    if (cancelled()) throw new Error('The meeting reviewer was stopped while starting')
    await session.start()
  })
  if (cancelled()) throw new Error('The meeting reviewer was stopped while starting')
  void joinMeetingCopilotSeat(group, seat, id, session, area, deterministicSessionId, cancelled).catch(async (error) => {
    if (meetingReviewers.failSeat(seat, generation, error instanceof Error ? error.message : String(error))) {
      await releaseMeetingReviewerSeat(seat, 'This reviewer could not join the meeting.', { keepTab: !(error instanceof MeetingTrustDeclined) })
    }
    settleMeetingReviewerGate(group)
    broadcastState()
  }).finally(() => session.stopWatchingMeetingTrust())
}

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
}, 30_000)
guestContactTimer.unref()

export function scheduleMeetingPump(delayMs = 1_000): void {
  if (meetingPumpTimer) {
    if (delayMs > 0) return
    clearTimeout(meetingPumpTimer)
  }
  meetingPumpTimer = setTimeout(() => {
    meetingPumpTimer = null
    void pumpMeetingOutbox().catch(error => { void writeAppLog(`Meeting delivery verification failed: ${String(error)}`).catch(() => {}) })
  }, delayMs)
  meetingPumpTimer.unref()
}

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


export async function askFollowUpConfirmation(tabId: string, meetingId: string, checkout: string | null, request: MeetingRequest, signal: AbortSignal, stillCurrent: () => boolean): Promise<boolean> {
  if (signal.aborted) return false
  const answer = tempReviewerConsentChain.then(async () => {
    const owner = sessionWindows.get(tabId) ?? mainWindow
    if (!owner || owner.isDestroyed() || signal.aborted || !stillCurrent()) return false
    if (owner.isMinimized()) owner.restore()
    if (!owner.isVisible()) owner.show()
    owner.focus()
    if (!owner.isFocused()) owner.flashFrame(true)
    const display = (value: string): string => cleanTopic(value.replace(/\p{Bidi_Control}/gu, ''))
    // Keep valid paths intact. Quote and escape a path if it contains characters that can alter the dialog layout.
    const pathControls = /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u
    const displayedCheckout = checkout && pathControls.test(checkout)
      ? JSON.stringify(checkout).replaceAll(new RegExp(pathControls, 'gu'), (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
      : checkout
    const { response } = await dialog.showMessageBox(owner, {
      type: 'question',
      title: 'Follow-up review meeting',
      message: `Start a follow-up to meeting ${meetingId}?`,
      detail: [
        `Session: ${display(meetingParty(tabId).title) || 'Untitled session'}`,
        `Workspace: ${displayedCheckout ?? 'No workspace folder'}`,
        `Topic proposed by the agent: ${display(request.topic) || 'Untitled meeting'}`,
        request.reviewers
          ? 'This request starts the configured hidden reviewers.'
          : 'No hidden reviewers requested.',
        request.changes?.trim()
          ? 'The attached patch will be shared with meeting reviewers, including agents who join with the meeting ID.'
          : 'No patch attached.',
      ].join('\n\n'),
      buttons: ['Cancel', 'Start follow-up'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      signal,
    })
    return response === 1
  })
  setTempReviewerConsentChain(answer.then(() => {}, () => {}))
  let cancel!: () => void
  const canceled = new Promise<boolean>((resolveCanceled) => { cancel = () => resolveCanceled(false) })
  signal.addEventListener('abort', cancel, { once: true })
  try { return await Promise.race([answer, canceled]) }
  finally { signal.removeEventListener('abort', cancel) }
}

export async function applySessionName(tabId: string): Promise<boolean> {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  if (!tab) return false
  const action = sessionNameAction(tab)
  if (action.kind === 'adopt') {
    setTabsState(adoptCopilotTitle(tabsState, tabId, action.title))
    return true
  }
  if (action.kind === 'confirmed') {
    generatedRenames.delete(tabId)
    setTabsState(confirmTabRename(tabsState, tabId))
    return true
  }
  if (action.kind === 'rename') await sendSessionRename(tabId)
  return false
}

/** Stops a session's process and its browser to free their memory, but keeps the tab: it becomes Not running, keeping
 * its conversation, folder and browser data, and resumes when Resume (Restart) is chosen. */
export async function unloadSessionTab(tabId: string, update?: {
  check: (transition: Promise<unknown>) => void
  target: UpdateSleepTarget
}): Promise<DesktopState> {
  const requested = tabsState.tabs.find(tab => tab.id === tabId)
  if (!update && requested && !requested.remote && !requested.tempReviewer && !requested.reviewer && requested.status !== 'dormant') cancelInputBeforeClose(tabId)
  const transition = queueTabTransition(tabId, async (): Promise<DesktopState> => {
    update?.check(transition)
    const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
    if (!tab) throw new Error('This session tab no longer exists')
    if (tab.remote && !update) throw new Error('A remote session cannot be unloaded')
    if (tab.tempReviewer) throw new Error('Temporary PR reviewer sessions cannot be unloaded; use Stop reviewers or Dismiss instead')
    if (tab.reviewer) throw new Error('Sandboxed PR review sessions cannot be unloaded; close the tab to end the review')
    if (tab.status === 'dormant') return snapshot()
    const finishTools = await projectTools().releaseSession(tabId, !tab.remote)
    if (!finishTools) {
      if (update) throw new Error('A tool prevented the session from sleeping.')
      return snapshot()
    }
    try {
      update?.check(transition)
      if (!update) cancelInputBeforeClose(tabId)
      const managed = managedTabs.get(tabId)
      if (managed) {
        // A closing rename types into the PTY. Keep renamePending for Resume instead during updates.
        if (!update) await flushSessionName(tabId).catch((error) => void writeAppLog(`Could not rename session ${tabId} before unloading: ${String(error)}`))
        if (update) {
          // Only a silent sleep relies on the conversation still being saved.
          if (update.target.quiet && (!tab.lastSessionId || !await copilotSessionStored(tab.lastSessionId))) {
            throw new Error('The saved conversation changed. Try the update again.')
          }
          update.check(transition)
          cancelHeldInput(tabId)
          // A force-kill timeout can resolve stop before exit, even on backends without a PID.
          let exited = false
          const onExit = (): void => { exited = true }
          managed.session.once('exit', onExit)
          // An ID published while the dialog was open already belongs to the live tab.
          // Only suppress the last folder scan for overlapping tabs that are still unbound.
          const skipDiscovery = managed.session.lastSessionId === null && ambiguousCloseSummarySessions.has(managed.session)
          try { await managed.session.stop({ skipDiscovery }) }
          finally { managed.session.off('exit', onExit) }
          if (!exited || managed.session.processId !== null) throw new Error('The CLI process has not exited.')
        } else await managed.session.stop().catch((error) => void writeAppLog(`Failed to stop session ${tabId}: ${String(error)}`))
        // A stop can return before `exit` fires, and the listeners go next.
        retireAndCleanupQuotaSpawn(tabId, true)
        noteTurn((turns) => turns.tabClosed(tabId))
        managed.session.removeAllListeners()
        managedTabs.delete(tabId)
        if (usesHostCliQuota(tab)) cliQuotaService?.noteRegularTabExited(tab.cli ?? 'copilot', tabId)
        if (managed.session.lastSessionId) setTabsState(setTabSessionId(tabsState, tabId, managed.session.lastSessionId))
      }
      forgetSessionName(tabId)
      // An unloaded session cannot answer: it leaves its meeting (closing it, for a host).
      if (!update || !meetingHub.views().some(meeting => meeting.stage !== 'closed')) forgetMeetingSession(tabId)
      // Until the tab is marked as not running, a browser request finds it closing rather than creating a new browser.
      await projectToolService?.stopBridge(tabId)
      // Keep local folders and worktrees protected for Resume. An update only ends a remote connection.
      const status = tab.remote ? 'completed' : 'dormant'
      setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => candidate.id === tabId
        ? { ...candidate, status, processId: null, activity: null, activityDetail: null,
            ...(update?.target.holdSideChat ? { withholdAutoStart: true as const } : {}) }
        : candidate) })
      if (multipleDocuments) destroySessionWindow(tabId)
      else sessionWindows.get(tabId)?.close()
      syncTabState()
      persistProfileTabs()
      broadcastState()
      refreshMenus()
      return snapshot()
    } finally { finishTools() }
  })
  return transition
}


let reopenQueue = Promise.resolve()
function setReopenQueue(value: typeof reopenQueue): typeof reopenQueue { return reopenQueue = value }

export async function queueSessionClose(tabId: string, options: SessionCloseOptions, early?: () => Promise<ToolRelease> | undefined): Promise<DesktopState> {
  const { automation } = options
  const preview = automation ? undefined : takeCloseSummary(tabId, options.summaryToken, options.sender)
  if (!automation) cancelInputBeforeClose(tabId)
  // The running turn is only ended once the close goes ahead (below): a page can still refuse it (`beforeunload`).
  // Share the queue with restartSessionTab: closing a tab while its restart
  // is still in flight could otherwise stop the very session the restart is
  // about to replace, then delete the tab from tabsState — after which the
  // restart would still go on to managedTabs.set() a brand-new process for a
  // tab that no longer exists anywhere the app can reach it. Queueing (rather
  // than rejecting outright) means a Close that arrives mid-restart still
  // takes effect once the restart's turn finishes, instead of silently
  // dropping the user's click.
  return queueTabTransition(tabId, async () => {
    if (automation && !automation()) return snapshot()
    const finishTools = await (early?.() ?? projectTools().releaseSession(tabId, false))
    if (!finishTools) return snapshot()
    try {
      if (automation && !automation()) return snapshot()
      cancelCloseSummariesForTab(tabId)
      const closingBeforeStop = tabsState.tabs.find((tab) => tab.id === tabId)
      const closingSessionId = managedTabs.get(tabId)?.session.lastSessionId ?? closingBeforeStop?.lastSessionId ?? null
      if (closingBeforeStop?.reviewer) {
        const revokedTaskIds = new Set<string>()
        for (const [taskId, entry] of reviewerTasks) {
          if (entry.tabId === tabId) {
            revokedTaskIds.add(taskId)
            reviewerTasks.delete(taskId)
          }
        }
        for (const grant of followups?.list() ?? []) {
          if (grant.enabled && grant.role === 'reviewer' && (revokedTaskIds.has(grant.taskId) || (closingSessionId !== null && grant.sessionId === closingSessionId))) {
            try { followups?.pause(grant.id) } catch { /* Already paused or removed. */ }
          }
        }
      }
      if (!automation) {
        cancelInputBeforeClose(tabId)
        await projectToolService?.stopBridge(tabId)
      }
      const managed = managedTabs.get(tabId)
      const previewMatches = preview && managed?.session === preview.session && await matchesCloseSummarySession(preview).catch(() => false)
      if (managed) {
        if (!automation) await flushSessionName(tabId).catch((error) => void writeAppLog(`Could not rename session ${tabId} before closing: ${String(error)}`))
        if (automation && !automation()) return snapshot()
        await managed.session.stop().catch((error) => void writeAppLog(`Failed to stop session ${tabId}: ${String(error)}`))
        if (automation) await projectToolService?.stopBridge(tabId).catch(error => logBrowserError(String(error)))
        // A stop can return before `exit` fires, and the listeners go next.
        retireAndCleanupQuotaSpawn(tabId, true)
        noteTurn((turns) => turns.tabClosed(tabId))
        managed.session.removeAllListeners()
        managedTabs.delete(tabId)
        if (closingBeforeStop && usesHostCliQuota(closingBeforeStop)) {
          cliQuotaService?.noteRegularTabExited(closingBeforeStop.cli ?? 'copilot', tabId)
        }
      }
      const copilotRoot = sessionNameRoots.get(tabId) ?? copilotSessionRoot(process.env)
      forgetSessionName(tabId)
      terminalSizes.delete(tabId)
      forgetMeetingSession(tabId)
      meetingControl.forget(tabId)
      for (const [tag, owner] of meetingTabTags) {
        if (owner === tabId) {
          meetingTabTags.delete(tag)
          void rm(join(meetingTabTagsFolder(), `${tag}.json`), { force: true }).catch(() => {})
        }
      }
      // Read before the tab is dropped: its worktree is cleaned up once it is gone.
      const closing = tabsState.tabs.find((tab) => tab.id === tabId)
      const catalogClose = !options.failedCatalogResume && !provisionalCatalogTabs.has(tabId) && closing && isCatalogTab(closing, knownReviewerSessionIds)
        ? await closedCatalogSession(closing, managed?.session.lastSessionId ?? closing.lastSessionId, managed?.session.sessionCwd, copilotRoot)
        : null
      const reportBrowserError = (message: string): void => { void writeAppLog(message).catch(() => {}) }
      try {
        const profileId = tabsState.tabs.find(tab => tab.id === tabId)?.browserProfileId
        if (profileId) {
          const paths = browserProfilePaths(app.getPath('userData'), profileId)
          // Older versions gave each session its own browser profile; a session on the shared profile leaves it to the others.
          if (await browserProfileHasPartition(app.getPath('userData'), profileId)) {
            await clearBrowserStorage(electronSession.fromPartition(paths.partition), reportBrowserError)
          }
          await removeBrowserProfileSettings(app.getPath('userData'), profileId)
        }
      } catch (error) { reportBrowserError(`Failed to remove browser profile for ${tabId}: ${String(error)}`) }
      try { await desktopControl?.forget(tabId) }
      catch (error) { reportBrowserError(`Failed to turn off desktop control for ${tabId}: ${String(error)}`) }
      try { await removeBrowserLaunch(app.getPath('userData'), launchId, tabId) }
      catch (error) { reportBrowserError(`Failed to remove browser helper for ${tabId}: ${String(error)}`) }
      let summarySaveFailed = false
      if (catalogClose) {
        // A nonzero exit can end a long-running conversation. Exclude only a launch that never ran.
        const eligible = closingBeforeStop?.status === 'dormant' || (managed && startedSessions.has(managed.session))
        const intent = eligible && !catalogClose.tab.unverifiedDiscovery ? options.intent : undefined
        const confirmed = previewMatches && catalogClose.id === preview.catalogId && closedNativeKey(catalogClose) === preview.nativeKey
        if (confirmed) {
          try {
            await saveClosedSessionPreview(catalogClose, preview, intent)
          } catch (error) {
            summarySaveFailed = true
            void writeAppLog(`Could not save the close summary: ${String(error)}`).catch(() => {})
          }
        }
        if (!confirmed || summarySaveFailed) {
          try {
            await saveClosedSessionArchive(catalogClose, tabId, intent)
          } catch (error) {
            void writeAppLog(`Could not save the closed session record: ${String(error)}`).catch(() => {})
          }
        }
      }
      setTabsState(closeTab(tabsState, tabId))
      const saved = options.failedCatalogResume
      if (closing && saved && saved !== true) {
        // Background restoration can drain siblings during spawn. Return only this tab, atomically with removal.
        const pending = unrestoredProfileTabs.get(closing.workspaceProfileId) ?? []
        if (!pending.some(candidate => candidate.catalogId === saved.catalogId)) {
          unrestoredProfileTabs.set(closing.workspaceProfileId, [...pending, saved])
        }
      }
      if (focusedPeekTabId === tabId) setFocusedPeekTabId(null)
      if (closing?.tempReviewer) {
        const seat = tempReviewers.group(closing.tempReviewer.groupId)?.requiredSeats.get(closing.tempReviewer.seatId)
        if (seat && seat.tabId === tabId) {
          seat.tabId = null
          if (seat.lifecycle === 'starting' || seat.lifecycle === 'running') {
            tempReviewers.revokeSeat(seat, 'stopped', 'Reviewer tab was closed.')
          }
          await shutdownActiveReviewerSeats([snapshotReviewerSeat(seat)], reviewReservations(), undefined, withTempSeatArea)
        }
      }
      // The same for a meeting's hidden reviewer: its seat has no tab any more, and one that was in the meeting has left.
      const closedMeetingSeat = closing?.tempReviewer?.meetingId ? meetingReviewers.tabClosed(tabId) : null
      if (closedMeetingSeat) {
        await releaseMeetingReviewerSeat(closedMeetingSeat.seat, 'This reviewer\'s tab was closed.', { fromCloseTab: true }).catch(() => {})
        if (closedMeetingSeat.wasLive) settleMeetingReviewerGate(closedMeetingSeat.group)
      }
      // Runs this tab hosted that had already ended stay whole for a late host-key wait or finish, bounded per workspace.
      tempReviewers.hostTabClosed(tabId)
      const hostedTempGroup = tempReviewers.activeForHost(tabId)
      if (hostedTempGroup) {
        const seats = tempReviewers.endGroup(hostedTempGroup.id, 'stopped', 'Host session closed.')
        void teardownTempReviewerSeats(seats).finally(() => {
          tempReviewers.forgetEnded(hostedTempGroup.id)
          broadcastState()
        })
      }
      syncTabState()
      followActiveTabWorkspace()
      destroySessionWindow(tabId)
      persistProfileTabs()
      await sessionLogs.settled(tabId)
      sessionLogs.forget(tabId)
      switchRecipients.delete(tabId)
      unverifiedSwitchSources.delete(tabId)
      sessionOutputSequences.delete(tabId)
      broadcastState()
      refreshMenus()
      if (closing?.reviewer) void sweepReviewerAreas().catch(() => {})
      if (closing && !automation && !options.failedCatalogResume) cleanUpSessionWorktree(closing)
      if (summarySaveFailed) throw new Error(CLOSE_SUMMARY_SAVE_FAILED)
      return snapshot()
    } finally { finishTools() }
  })
}

/** Worktree cleanups run one at a time: two in one repository contend for its worktree records, and prompts would stack. */
let worktreeCleanupQueue: Promise<void> = Promise.resolve()
function setWorktreeCleanupQueue(value: typeof worktreeCleanupQueue): typeof worktreeCleanupQueue { return worktreeCleanupQueue = value }

/**
 * After a session tab closes, remove the worktree the desktop made for it, as Settings → General says: without asking
 * when nothing can be lost, otherwise after a prompt (or never). Only the desktop's own `desktop-*` worktrees qualify; an
 * existing worktree the session was started in, a side chat's folder and one another open tab uses are left alone.
 */
function cleanUpSessionWorktree(tab: DesktopSessionTab): void {
  if (tab.wslDistro) {
    void linuxWorktrees.closed(tab).catch((error: unknown) => {
      reportWslCleanup(`${tab.wslDistro} · ${tab.wslWorktree?.path}\n${error instanceof Error ? error.message : 'Check Git → Branches.'}`)
    })
    return
  }
  const folder = ownedSessionWorktree(tab)
  if (!folder) return
  if (desktopConfig.worktreeCleanup === 'keep') return
  const log = (message: string): void => { void writeAppLog(message).catch(() => {}) }
  setWorktreeCleanupQueue(worktreeCleanupQueue.then(async () => {
    if (shuttingDown() || await openTabUsesFolder(folder)) return
    if (tab.ownsLaunchWorktree) {
      // Dormant tabs may only have a saved path. Verify it still names a linked checkout of this project.
      const profile = desktopConfig.profiles.find(entry => entry.id === tab.workspaceProfileId)
      const linked = profile && !profile.wsl && await resolveLinkedWorktree(profile.path, folder)
      if (!linked || !samePath(linked.root, folder)) return
    }
    const executable = await resolveGitExecutable()
    if (!executable) return
    const runner = new GitRunner({ gitPath: executable.path, gitVersion: executable.version, hooksDirectory: join(app.getPath('userData'), 'git-no-hooks') })
    const runGit = (request: Parameters<GitRunner['run']>[0]): ReturnType<GitRunner['run']> => runner.run(request)
    const state = await inspectDesktopWorktree(folder, runGit)
    if (!state) { log(`Kept the worktree of a closed session; it could not be checked: ${folder}`); return }
    const decision = worktreeCleanupDecision(desktopConfig.worktreeCleanup, state)
    const asked = decision === 'ask'
    if (decision === 'keep' || (asked && !await askToRemoveWorktree(state))) return
    // The prompt can stay open a long time: a tab may have started there, or the worktree changed, since it was read.
    if (shuttingDown() || await openTabUsesFolder(folder)) return
    const remove = async (): Promise<void> => {
      const current = await inspectDesktopWorktree(folder, runGit)
      if (!current || current.locked || current.head !== state.head || current.branch !== state.branch || current.changes !== state.changes
        || (!asked && !removalIsSafe(current))) {
        log(`Kept the worktree of a closed session; it changed while it was being checked: ${folder}`)
        return
      }
      const removed = await withSessionWorktree(folder, () => withLocalGitWorktreeLock(runner, current.mainPath, async () => {
        if (shuttingDown() || await openTabUsesFolder(folder)) return null
        return removeDesktopWorktree(current, runGit, { trash: (path) => shell.trashItem(path) })
      }))
      if (!removed) return
      const { branchDeleted } = removed
      log(`Removed the worktree of a closed session${branchDeleted ? ' and its branch' : ''}: ${current.path}`)
    }
    // The first Git panel can open while the trash operation is still pending.
    const service = gitServiceInstance()
    if (service) await service.withWorktreeRemoval(folder, remove)
  }).catch((error: unknown) => {
    log(`Could not remove the worktree of a closed session (${folder}): ${String(error)}`)
    // A rejected queue would skip every later cleanup, so a failing notification must not reject it.
    try { showNotification('Worktree cleanup failed', `${error instanceof Error ? error.message : ''}\n${folder}`.trim()) }
    catch (notifyError) { log(`Could not show a notification: ${String(notifyError)}`) }
  }))
}


async function restartWslTab(tab: DesktopSessionTab, profile: WorkspaceProfile, stopping: () => void, catalog?: WslCatalogLaunch): Promise<DesktopState> {
  if (tab.invalidWslWorktree || tab.launchWorktree || tab.launchWorktreePath) throw new Error('This saved session cannot be started in WSL.')
  const tabId = tab.id
  const previous = managedTabs.get(tabId)?.session
  if (catalog) {
    checkCatalogTarget(tab, profile, catalog)
    if (!['dormant', 'completed', 'crashed'].includes(tab.status)) throw new Error('The session is already starting or running.')
  }
  // Keep a working PTY if the distribution, folder, CLI or saved conversation fails validation.
  let { prepared, worktree } = catalog?.prepared ? { prepared: catalog.prepared, worktree: catalog.worktree }
    : await prepareWslRestart(tab, profile, previous, catalog)
  if (shuttingDown()) throw new Error('The app is shutting down or updating.')
  stopping()
  cancelHeldInput(tabId)
  meetingHub.closeChatsForOwner(tabId)
  if (previous) {
    await projectToolService?.stopBridge(tabId)
    await previous.stop()
    previous.removeAllListeners()
    managedTabs.delete(tabId)
  }
  forgetSessionName(tabId)
  try {
    // A final store scan or an exit flush can turn a new launch into a resume.
    if (previous) ({ prepared, worktree } = await prepareWslRestart(tab, profile, previous, catalog))
    if (catalog) {
      const current = tabsState.tabs.find(t => t.id === tabId)
      if (!current || openCatalogSessions().some(entry => openNativeKey(entry) === catalog.native
        && (entry.kind !== 'live' || entry.tab.id !== tabId))) throw new Error('The saved conversation is ambiguous.')
      checkCatalogTarget(current, profile, catalog)
    }
    if (shuttingDown()) throw new Error('The app is shutting down or updating.')
    const { session, config } = prepared
    managedTabs.set(tabId, { session })
    setTabsState({ ...tabsState, tabs: tabsState.tabs.map(candidate => {
      if (candidate.id !== tabId) return candidate
      const { withholdAutoStart: _resumed, wslLaunchProblem: _issue, ...rest } = candidate
      // The name and branch Linux reports now, not the ones saved with the tab.
      return { ...rest, activity: null, activityDetail: null, sessionCwd: null, worktree: null, ...(worktree ? { wslWorktree: worktree } : {}) }
    }) })
    if (worktree) wslTabWorktrees.set(tabId, { profileId: profile.id, root: worktree.path })
    setTabsState(setTabStatus(tabsState, tabId, 'starting'))
    setTabsState(setTabLaunchConfig(tabsState, tabId, config))
    setTabsState(setTabSessionId(tabsState, tabId, session.lastSessionId))
    syncTabState()
    broadcastState()
    refreshMenus()
    wireSessionEvents(tabId, session)
    await session.start()
    if (catalog && session.status !== 'running' && session.status !== 'approval-needed') {
      throw new Error('The Linux CLI exited during resume.')
    }
    persistProfileTabs()
    return snapshot()
  } catch (error) {
    prepared.session.removeAllListeners()
    managedTabs.delete(tabId)
    forgetSessionName(tabId)
    setTabsState(setTabStatus(tabsState, tabId, 'crashed'))
    setTabsState(setTabProcessId(tabsState, tabId, null))
    syncTabState()
    broadcastState()
    throw error
  }
}

export async function restartSessionTab(tabId: string, catalogResume?: { id: string; cwd: string; workspacePath: string }, wslResume?: WslCatalogLaunch): Promise<DesktopState> {
  // Admission check: a shutdown already underway shouldn't accept a new
  // restart even if the per-tab queue is currently free — checked again
  // below, once this restart's turn actually comes up, in case a shutdown
  // starts while it was queued behind another transition on the same tab.
  if (shuttingDown()) throw new Error('An update is installing; sessions cannot be restarted right now')
  // Coalesce with any restart already running or queued for this tab —
  // every caller gets the one outcome instead of a second restart running
  // right after the first and stopping the replacement it just started.
  const pending = pendingRestarts.get(tabId)
  if (wslResume && (pending || tabTransitionQueue.has(tabId))) throw new Error('Wait for the current session transition to finish.')
  if (pending) return pending
  const initialTab = tabsState.tabs.find(tab => tab.id === tabId)
  if (initialTab?.remote) throw new Error('A remote session cannot be restarted')
  if (initialTab?.tempReviewer) throw new Error('Use Retry in the PR reviewers bar to restart a temporary reviewer')
  if (initialTab?.reviewer) throw new Error('Sandboxed PR review sessions cannot be restarted; close the tab and start a new review')
  // Setup can fail while the original process remains healthy. Suspend, then either restore that exact recipient or
  // cancel before requesting its stop. A close/unload/native switch independently cancels and wins over restoration.
  const restoreInput=tabTransitionQueue.has(tabId)?undefined:suspendHeldInput(tabId)
  let stopRequested=false
  let sessionTools: SessionToolLaunch | null = null
  const restartPromise = queueTabTransition(tabId, async () => {
    if (worktreeCloses.get(tabId)?.accepted) throw new Error('Session startup cancelled')
    if (shuttingDown()) throw new Error('An update is installing; sessions cannot be restarted right now')
    // Re-read tab/profile fresh: this callback may run well after the
    // caller returned (queued behind another transition on the same tab),
    // by which point the tab could have been closed or its profile removed.
    let tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
    if (!tab) throw new Error('This session tab no longer exists')
    // Restarting a remote tab used to work (the old PtySession.restart() just
    // replayed its original --connect argument verbatim), but this function
    // rebuilds args from a workspace profile's current settings, which a
    // remote connection has none of. Keep restart consistently unavailable for
    // remote tabs everywhere (menu/tray/button) rather than silently regress
    // one of those entry points to a runtime error.
    if (tab.remote) throw new Error('A remote session cannot be restarted')
    if (tab.tempReviewer) throw new Error('Use Retry in the PR reviewers bar to restart a temporary reviewer')
    if (tab.reviewer) throw new Error('Sandboxed PR review sessions cannot be restarted; close the tab and start a new review')
    const managed = managedTabs.get(tabId)
    const workspaceProfileId = tab.workspaceProfileId
    const savedProfile = desktopConfig.profiles.find((candidate) => candidate.id === workspaceProfileId)
    if (!savedProfile) throw new Error('This session\'s workspace profile no longer exists')
    if (wslResume && !savedProfile.wsl) throw new Error('The original WSL workspace is unavailable.')
    if (savedProfile.wsl) {
      if (catalogResume) throw new Error('Windows history cannot resume a WSL session.')
      const releasePath = wsl.reservations.reserve(savedProfile.wsl.guid, tab.wslWorktree?.path ?? savedProfile.wsl.root)
      let releaseTools: (() => void) | undefined
      try {
        releaseTools = wsl.tools.selection(savedProfile.wsl).hold()
        return await restartWslTab(tab, savedProfile, () => { stopRequested = true }, wslResume)
      } catch (error) {
        // A startup restore has no IPC caller to show the error. Keep the reason with a stopped tab
        // until a successful retry. Failed validation must leave a running session alone.
        const current = tabsState.tabs.find(t => t.id === tabId)
        if (current && (current.status === 'dormant' || current.status === 'crashed' || current.status === 'completed')) {
          const issue = error instanceof Error ? error.message.slice(0, 1024) : 'Check the WSL distribution and Linux CLI.'
          setTabsState(setTabStatus(tabsState, tabId, 'crashed'))
          setTabsState({ ...tabsState, tabs: tabsState.tabs.map(t => t.id === tabId ? { ...t, wslLaunchProblem: issue } : t) })
          syncTabState()
          broadcastState()
          refreshMenus()
        }
        throw error
      } finally {
        releaseTools?.()
        releasePath()
      }
    }
    // A missing folder is never swapped for another one: the session stays where it is (a running process keeps
    // running) and its tab offers Check again or a replacement folder.
    const folderProblem = await tabFolderProblem(tab, savedProfile)
    setFolderMissing(tabId, folderProblem)
    if (folderProblem) throw new SessionFolderMissingError(folderProblem)
    const handleToolSetupFailure = (error: unknown): null => {
      if (projectToolService?.hasSessionBridge(tabId)) throw error
      return sessionToolSetupFailed(error)
    }
    if (tab.cli) {
      // Another CLI: the same program in the same folder, resuming its own session when it stored one.
      const cli = tab.cli
      // A side chat relaunches with its restrictions every time, and only in the folder its session is filed under.
      const sideCli = tab.sideChat ? (isSideChatOtherCli(cli) ? cli : null) : undefined
      if (sideCli === null) throw new Error(`A ${sessionCliLabel(cli)} side chat cannot be started`)
      if (sideCli === 'codex' && !(managed?.session.lastSessionId ?? tab.lastSessionId)) {
        throw new Error('This Codex side chat has no saved session. Close it and fork a new one.')
      }
      const resolution = await otherCliLaunchResolution(cli)
      if (resolution.version === null) throw new Error(resolution.error ?? `${sessionCliLabel(cli)} is not available`)
      const sideFolder = sideCli ? await otherCliSideChatFolder(savedProfile, tab.launchWorktreePath) : null
      const linked = !sideFolder && tab.launchWorktreePath ? await resolveLinkedWorktree(savedProfile.path, tab.launchWorktreePath) : null
      // Checked above; a worktree that stopped resolving since then is refused rather than swapped for the project folder.
      if (!sideFolder && !linked && tab.launchWorktreePath) {
        const problem: SessionFolderMissing = { kind: 'worktree', path: tab.launchWorktreePath, reason: 'unusable', sessions: 1 }
        setFolderMissing(tabId, problem)
        throw new SessionFolderMissingError(problem)
      }
      const cwd = catalogResume?.cwd ?? sideFolder?.cwd ?? linked?.root ?? savedProfile.path
      // Build the permission/model args from the tab's own saved snapshot (never the profile's current settings) and
      // check them against the resolved binary BEFORE stopping the live process, so a saved value this installation
      // cannot apply leaves the session running and names the fields the user can clear. The saved model and effort are
      // only for a new conversation: a stored one keeps what it last used, so it is checked without them.
      const savedConfig = sideCli ? otherCliModelSelection(tab.otherCliConfig) : tab.otherCliConfig
      const help = await otherCliHelp(resolution)
      const configFor = async (id: string | null, resumes: boolean): Promise<PerCliConfig | undefined> => (
        id !== null && resumes ? withoutUnusableSelection(cli, await storedOtherCliConfig(cli, savedConfig, id), help) : savedConfig
      )
      const isStored = async (id: string | null): Promise<boolean> => id !== null && (
        cli === 'codex'
        || (cli === 'claude' && await claudeSessionStored(id))
        || (cli === 'antigravity' && await antigravitySessionStored(id))
      )
      const runningId = managed?.session.lastSessionId ?? tab.lastSessionId ?? null
      const knownStored = catalogResume !== undefined || (sideCli === 'claude' && runningId !== null
        ? typeof await claudeSessionCwd(runningId) === 'string' : await isStored(runningId))
      let configArgs: string[]
      try {
        const config = await configFor(runningId, knownStored)
        configArgs = sideCli ? await otherCliSideChatArgs(sideCli, resolution, config, cwd) : checkedOtherCliArgs(cli, config, help)
      } catch (error) {
        if (error instanceof OtherCliSettingsError) setOtherCliBlocked(tabId, error.fields)
        throw error
      }
      setOtherCliBlocked(tabId, null)
      const meetingArgs = sideCli ? [] : await otherCliMeetingArgs(cli, meetingTabTag(tabId), resolution, cwd)
      const inlineCodex = await supportsCodexInline(resolution)
      sessionTools = await prepareSessionTools(tabId, workspaceProfileId, tab, {}, { resolution, cwd }).catch(handleToolSetupFailure)
      stopRequested = true
      meetingHub.closeChatsForOwner(tabId)
      cancelHeldInput(tabId)
      await projectToolService?.stopBridge(tabId)
      if (managed) await managed.session.stop()
      retireAndCleanupQuotaSpawn(tabId, true)
      noteTurn((turns) => turns.tabClosed(tabId))
      managed?.session.removeAllListeners()
      managedTabs.delete(tabId)
      if (!tab.remote && !tab.tempReviewer && !tab.reviewer) {
        cliQuotaService?.noteRegularTabExited(cli, tabId)
      }
      const sessionId = managed?.session.lastSessionId ?? tab.lastSessionId ?? null
      const failStopped = (error: unknown): never => {
        managedTabs.delete(tabId)
        setTabsState(setTabStatus(tabsState, tabId, 'crashed'))
        setTabsState(setTabProcessId(tabsState, tabId, null))
        cliQuotaService?.noteRegularTabExited(cli, tabId)
        syncTabState()
        broadcastState()
        throw error
      }
      // Codex ids are only ever read from its store. Claude Code and Antigravity store a conversation with its first prompt.
      let stored: boolean
      let forkFrom: string | undefined
      if (catalogResume) {
        try {
          if (sessionId !== catalogResume.id) throw new Error('The saved conversation changed.')
          await requireCatalogFolder(savedProfile, catalogResume.workspacePath, cwd, tab.launchWorktreePath)
          await requireCatalogConversation(cli, catalogResume.id, cwd, otherCliEnvironment(cli, resolution, false))
        } catch (error) { return failStopped(error) }
        stored = true
      } else if (sideCli === 'claude') {
        // A Claude Code side chat that was never used forks again into the same id, or starts empty under it again when it
        // was opened empty (with no source); once stored, it resumes it. Its session must have run here: forking into an id
        // that is stored elsewhere would not be a resume.
        try {
          if (!sessionId) throw new Error('This Claude Code side chat has no session id. Close it and fork a new one.')
          stored = await otherCliSessionInFolder('claude', sessionId, cwd, 'this side chat\'s session')
          const source = tab.sideForkSourceId
          if (!stored && source) {
            if (!await otherCliSessionInFolder('claude', source, cwd, 'its source session')) {
              throw new Error('This Claude Code side chat was never used and its source session is no longer stored. Close it and fork a new one.')
            }
            forkFrom = source
          }
        } catch (error) {
          return failStopped(error)
        }
      } else {
        stored = await isStored(sessionId)
      }
      // The stopped process may have stored its conversation, or a last effort, only as it ended. A Codex side chat always
      // resumes, so its flags are final already, and they must stay the ones its MCP servers were checked with.
      if (sideCli !== 'codex') {
        try {
          const config = await configFor(sessionId, stored)
          configArgs = [...checkedOtherCliArgs(cli, config, help),
            ...(sideCli ? CLAUDE_SIDE_CHAT_ARGS : [...conversationProcessArgs(cli, help), ...meetingArgs]),
            ...sessionTools?.terminalArgs ?? []]
        } catch (error) { return failStopped(error) }
      }
      let quotaSpawn: PreparedStatusLineSpawn | null = null
      let quotaSkipReason: StatusLineBridgeSkipReason | null = null
      if (!sideCli && (cli === 'claude' || cli === 'antigravity') && cliQuotaService) {
        if (!desktopConfig.showCliUsage) {
          quotaSkipReason = 'disabled'
        } else {
          const prep = await cliQuotaService.prepareStatusLineSpawn({
            tabId,
            cli,
            cwd,
            trustFolders: linked ? [cwd, savedProfile.path] : [cwd],
            helpText: help,
            existingArgs: configArgs,
            deferDiagnostic: true,
          }).catch(() => ({ prepared: null, skipReason: null }))
          quotaSkipReason = prep.skipReason
          if (prep.prepared) {
            quotaSpawn = prep.prepared
            configArgs = [...configArgs, ...quotaSpawn.args]
          }
        }
      }
      // Capture the latest reported pane size right before constructing the replacement:
      // the old session was already removed from managedTabs before the session-store and
      // quota-setup awaits above, so resizes arriving during setup update terminalSizes only.
      const dimensions = terminalSizes.get(tabId) ?? managed?.session.dimensions
      let replacement: PtySession
      try {
        replacement = createOtherCliSession(cli, resolution, cwd, sessionId, stored, configArgs, {
          inlineCodex, dimensions, extraEnv: quotaSpawn?.envAdditions, toolEnv: sessionTools?.env,
          side: sideCli ? (forkFrom !== undefined ? { forkFrom } : {}) : undefined,
        })
      } catch (error) {
        if (quotaSpawn) {
          quotaSpawn.retireToken()
          void quotaSpawn.cleanupFiles().catch(() => {})
        }
        managedTabs.delete(tabId)
        setTabsState(setTabStatus(tabsState, tabId, 'crashed'))
        setTabsState(setTabProcessId(tabsState, tabId, null))
        cliQuotaService?.noteRegularTabExited(cli, tabId)
        syncTabState()
        broadcastState()
        throw error
      }
      if (quotaSpawn) {
        activeQuotaSpawns.set(tabId, quotaSpawn)
        const ownedSpawn = quotaSpawn
        replacement.once('exit', () => {
          if (activeQuotaSpawns.get(tabId) === ownedSpawn) activeQuotaSpawns.delete(tabId)
          void ownedSpawn.cleanupFiles().catch(() => {})
        })
      }
      managedTabs.set(tabId, { session: replacement })
      setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
        if (candidate.id !== tabId) return candidate
        const { folderMissing: _found, withholdAutoStart: _resumed, ...rest } = candidate
        return { ...rest, activity: null, activityDetail: null, sessionCwd: null, worktree: null }
      }) })
      sessionWorktreeGitDirs.delete(tabId)
      setTabsState(setTabStatus(tabsState, tabId, 'starting'))
      setTabsState(setTabLaunchConfig(tabsState, tabId, {
        cliVersion: resolution.version, sessionPermissionPreset: null, sessionPermissionMode: null,
        permissionWarning: sideCli ? otherCliSideChatWarning(sideCli) : null,
        canFork: sideCli ? false : otherCliCanFork(cli),
      }))
      setTabsState(setTabSessionId(tabsState, tabId, replacement.lastSessionId))
      cliQuotaService?.noteRegularTabOpened(
        cli,
        !sideCli && (cli === 'claude' || cli === 'antigravity') ? { tabId, bridged: quotaSpawn !== null, skipReason: quotaSkipReason } : undefined,
      )
      syncTabState()
      broadcastState()
      refreshMenus()
      wireSessionEvents(tabId, replacement)
      reportOtherCliFolder(tabId, replacement, cwd)
      try {
        sessionTools?.bridge.activate()
        await replacement.start()
      } catch (error) {
        replacement.removeAllListeners()
        retireAndCleanupQuotaSpawn(tabId, true)
        managedTabs.delete(tabId)
        setTabsState(setTabStatus(tabsState, tabId, 'crashed'))
        setTabsState(setTabProcessId(tabsState, tabId, null))
        cliQuotaService?.noteRegularTabExited(cli, tabId)
        syncTabState()
        broadcastState()
        throw error
      }
      persistProfileTabs()
      return snapshot()
    }
    const sessionPermissionPreset = tab.sideChat
      ? 'read-only'
      : tab.sessionPermissionPreset ?? savedProfile.permissionPreset
    // The launch is rebuilt from the saved project, but the session keeps the worktree choice it started with.
    const profile = tab.sideChat
      ? sideChatProfile(savedProfile, copilotCapabilities)
      : { ...withSessionChoices(savedProfile, tab.launchWorktree === undefined ? {} : { worktree: tab.launchWorktree })!, permissionPreset: sessionPermissionPreset }

    const bestKnownSessionId = managed?.session.lastSessionId ?? tab.lastSessionId ?? null

    // Validate and build against the session's saved settings BEFORE
    // touching the existing process. buildSessionSpawnPlan can reject (an
    // unavailable resolution, a newly saved but unsupported launch option, a
    // credential-store failure) — that must not cost the user an otherwise
    // healthy, running session. Only the fresh/resume-dependent portion of
    // the resulting args (--model, the effort option, --worktree and which resume id to use)
    // may need refreshing once the old process has actually stopped —
    // finalizeSessionArgs() recomputes just that slice, purely and
    // synchronously, from the *final* freshSession decision below, so
    // refreshing it never reintroduces a second point where this can fail
    // after the healthy process is already gone.
    // A tab that never got a prompt has an id Copilot did not store, so it starts fresh below: check the fresh launch's
    // options (its model and effort, which a resume leaves out) now, while the running session is still there.
    const bestKnownStored = bestKnownSessionId !== null && await copilotSessionStored(bestKnownSessionId)
    const plan = await buildSessionSpawnPlan(profile, bestKnownStored ? 'auto-resume' : 'new', bestKnownStored ? bestKnownSessionId : null, [], null, tab.title)
    plan.nameSession = tab.autoTitle !== true
    // A session started in an existing worktree runs there again while it is still one of the project's worktrees.
    const existingWorktree = tab.launchWorktreePath && !tab.sideChat ? await resolveLinkedWorktree(savedProfile.path, tab.launchWorktreePath) : null
    if (existingWorktree) plan.cwd = existingWorktree.root
    // Checked above; a worktree that stopped resolving since then is refused rather than swapped for the project folder.
    if (!existingWorktree && tab.launchWorktreePath && !tab.sideChat) {
      const problem: SessionFolderMissing = { kind: 'worktree', path: tab.launchWorktreePath, reason: 'unusable', sessions: 1 }
      setFolderMissing(tabId, problem)
      throw new SessionFolderMissingError(problem)
    }
    if (catalogResume) plan.cwd = catalogResume.cwd
    // Copilot resumes in the folder it last ran the session in while that folder exists: after a repair, move it to the
    // chosen folder for good. The move stays pending until Copilot's own record shows the chosen folder, and a Copilot
    // that cannot move a session is refused while the recorded folder exists elsewhere.
    // Decided for the session id that resumes: checked here, and again below if the running CLI switched sessions meanwhile.
    const movePending = Boolean(tab.moveOnResume)
    const sessionRoot = copilotSessionRoot({ ...process.env, ...plan.env })
    const decideMove = async (sessionId: string): Promise<'done' | 'move' | 'falls-back'> => {
      const recorded = await storedSessionCwd(sessionRoot, sessionId).catch(() => null)
      if (recorded && (samePath(recorded, plan.cwd) || await sameFolderOnDisk(recorded, plan.cwd))) return 'done'
      // A conversation Copilot runs in a surviving linked worktree of the project stays there, as it would without a repair:
      // only the workspace folder itself moved.
      if (recorded) {
        // Every worktree, not the picker's first few, and the folder as it is on disk (a junction or link to a worktree).
        const canonical = await realPathNative(recorded).catch(() => recorded)
        const worktrees = await listLinkedWorktrees(savedProfile.path, { max: Number.POSITIVE_INFINITY }).catch(() => [])
        if (worktrees.some((worktree) => isSameOrInside(recorded, worktree.root) || isSameOrInside(canonical, worktree.root))) return 'done'
      }
      if (copilotCapabilities.changeDirectory) return 'move'
      if (recorded && await sessionFolderChecks.isDirectory(recorded)) {
        throw new Error(`This Copilot version resumes the conversation in its recorded folder ${recorded} while that folder exists. Update Copilot, or remove or rename that folder, then restart the session.`)
      }
      return 'falls-back'
    }
    const decidedFor = movePending && bestKnownStored ? bestKnownSessionId : null
    let moveDecision = decidedFor ? await decideMove(decidedFor) : null
    if (moveDecision === 'move') plan.changeDirectory = plan.cwd
    let desktopEnvironment: NodeJS.ProcessEnv | null = null
    if (await protectBrowserSessionsRoot(browserSessionRoot()).then(() => true, handleToolSetupFailure)) {
      sessionTools = await prepareSessionTools(tabId, workspaceProfileId, { ...tab, sessionPermissionPreset }, plan.env).catch(handleToolSetupFailure)
      if (sessionTools) plan.env = sessionTools.env
      plan.env = await prepareMeetingSessionEnvironment(browserSessionPaths(browserSessionRoot(), tabId).directory, await meetingControl.register(tabId), plan.env, { version: plan.cliVersion, sideChat: Boolean(tab.sideChat), remote: tab.remote, preset: sessionPermissionPreset, tempReviewer: Boolean(tab.tempReviewer) }, bundledPrWorkflows())
      if (sessionTools) desktopEnvironment = await prepareDesktopControlEnvironment(tabId, { ...tab, sessionPermissionPreset }, plan.env)
    }
    if (desktopEnvironment) plan.env = desktopEnvironment
    await desktopControl?.unregister(tabId, 'Turned off: the session restarted.')

    stopRequested=true
    meetingHub.closeChatsForOwner(tabId)
    cancelHeldInput(tabId)
    await projectToolService?.stopBridge(tabId)
    if (managed) await managed.session.stop()
    // Read the freshest known session id directly off the old session
    // object, before removing its listeners: PtySession.stop() can return as
    // soon as a force-kill timeout fires, ahead of the later 'exit' event
    // that would otherwise copy this into tabsState — relying on tabsState
    // alone here could still be reflecting an earlier cycle's id.
    let resumeSessionId = managed?.session.lastSessionId ?? bestKnownSessionId
    if (resumeSessionId && !await copilotSessionStored(resumeSessionId)) {
      plan.sessionId = resumeSessionId
      resumeSessionId = null
    }
    tab = tabsState.tabs.find((candidate) => candidate.id === tabId) ?? tab
    noteTurn((turns) => turns.tabClosed(tabId))
    managed?.session.removeAllListeners()
    // Checked again on the final record and folders: the session id, its record or its folders may have changed while the
    // old process stopped. The checks before the stop only keep a running session from being stopped for nothing.
    try {
      const finalProblem = await tabFolderProblem(tab, savedProfile)
      if (finalProblem) {
        setFolderMissing(tabId, finalProblem)
        throw new SessionFolderMissingError(finalProblem)
      }
      if (catalogResume) {
        if (resumeSessionId !== catalogResume.id) throw new Error('The saved conversation is no longer available.')
        await requireCatalogFolder(savedProfile, catalogResume.workspacePath, catalogResume.cwd, tab.launchWorktreePath)
        await requireCatalogConversation('copilot', catalogResume.id, catalogResume.cwd, { ...process.env, ...plan.env })
      }
      if (movePending && resumeSessionId) moveDecision = await decideMove(resumeSessionId)
    } catch (error) {
      // The old process is already gone: the tab must not look alive.
      managedTabs.delete(tabId)
      setTabsState(setTabStatus(tabsState, tabId, 'crashed'))
      setTabsState(setTabProcessId(tabsState, tabId, null))
      syncTabState()
      broadcastState()
      throw error
    }
    if (movePending && resumeSessionId) {
      if (moveDecision === 'move') plan.changeDirectory = plan.cwd
      else delete plan.changeDirectory
    }
    // Copilot already records the chosen folder for the session that resumes: the move is done.
    if (resumeSessionId && moveDecision === 'done') {
      setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
        if (candidate.id !== tabId || !candidate.moveOnResume) return candidate
        const { moveOnResume: _moved, ...rest } = candidate
        return rest
      }) })
      tab = tabsState.tabs.find((candidate) => candidate.id === tabId) ?? tab
      syncTabState()
    }
    // Capture the terminal size as the very last step before constructing
    // the replacement — no further awaits happen between this line and
    // `new PtySession(...)` below, so whatever size is current at this exact
    // point (including a resize that landed anywhere up to now, via
    // desktop:resize-tab on this same old, still-referenced session) is what
    // the replacement actually gets. Without any managed session (a dormant
    // or unloaded tab, or a previously failed restart), use the size its
    // pane last reported; only a tab never shown falls back to PtySession's
    // 80x24 default, and its pane's first measurement resizes it.
    const dimensions = managed?.session.dimensions ?? terminalSizes.get(tabId)

    const resumeMode: ResumeMode = resumeSessionId ? 'auto-resume' : 'new'
    let session: PtySession
    let deterministicSessionId: string | null
    try {
      const finalized = finalizeSessionArgs(plan, resumeMode, resumeSessionId)
      deterministicSessionId = finalized.deterministicSessionId
      if (tab.sideChat) finalized.args.push('--mode=interactive')
      session = new PtySession({
        file: plan.file,
        args: finalized.args,
        cwd: plan.cwd,
        env: plan.env,
        closeSummaryLaunch: { command: plan.file, prefixArgs: plan.prefixArgs, version: plan.cliVersion, cwd: plan.cwd, env: plan.env },
        toolEnv: sessionToolEnv(sessionTools, desktopEnvironment),
        spawnPty: spawnNodePty,
        worktreeTimeoutMinutes: desktopConfig.worktreeTimeoutMinutes,
        sessionId: deterministicSessionId,
        discoverSessionIdFromOutput: deterministicSessionId === null,
        ...(finalized.worktreeName ? { discoverSessionIdFromStore: { root: copilotSessionRoot({ ...process.env, ...plan.env }), since: Date.now(), launchCwd: plan.cwd, worktreeName: finalized.worktreeName,
          ...(plan.nameSession === false ? { timeoutMs: Number.POSITIVE_INFINITY } : {}) } } : {}),
        monitorSessionPermissions: true,
        ...(dimensions ? { cols: dimensions.cols, rows: dimensions.rows } : {}),
      })
    } catch (error) {
      // The old process is already gone; a validation failure here (for
      // example capabilities changing during the awaits above) must not leave
      // the tab looking alive with no process behind it.
      managedTabs.delete(tabId)
      setTabsState(setTabStatus(tabsState, tabId, 'crashed'))
      setTabsState(setTabProcessId(tabsState, tabId, null))
      syncTabState()
      broadcastState()
      throw error
    }
    managedTabs.set(tabId, { session })
    trackSessionName(tabId, { ...process.env, ...plan.env }, false)
    setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
      if (candidate.id !== tabId) return candidate
      const { folderMissing: _found, ...rest } = candidate
      return { ...rest, activity: null, activityDetail: null, sessionCwd: null, worktree: null }
    }) })
    sessionCwdGenerations.set(tabId, (sessionCwdGenerations.get(tabId) ?? 0) + 1)
    sessionWorktreeGitDirs.delete(tabId)
    setTabsState(setTabStatus(tabsState, tabId, 'starting'))
    setTabsState(setTabLaunchConfig(tabsState, tabId, {
      cliVersion: plan.cliVersion,
      sessionPermissionPreset,
      sessionPermissionMode: tab.sessionPermissionMode,
      permissionWarning: tab.sideChat ? SIDE_CHAT_PERMISSION_WARNING : permissionCompatibilityWarning(sessionPermissionPreset, copilotCapabilities),
      canFork: !tab.sideChat && supportsSessionFork(state.resolution?.version ?? null),
    }))
    // deterministicSessionId is already correct by construction: it's the
    // id finalizeSessionArgs actually baked into args above, computed from
    // the final (post-stop) freshSession decision rather than a frozen
    // pre-stop guess.
    setTabsState(setTabSessionId(tabsState, tabId, deterministicSessionId))
    syncTabState()
    broadcastState()
    refreshMenus()
    wireSessionEvents(tabId, session)

    try {
      sessionTools?.bridge.activate()
      if (desktopEnvironment) await desktopControl!.register(tabId, dirname(desktopEnvironment.COPILOT_DESKTOP_CONTROL_STATE!))
      if (session.preparingWorktree) {
        if (shuttingDown()) session.cancelWorktreeStart()
        else worktreeCloses.get(tabId)?.prepare(session)
      }
      await session.start()
      // A fresh session starts in the chosen folder; a moved one stays pending until Copilot records that folder.
      if (!resumeSessionId) {
        setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
          if (candidate.id !== tabId || !candidate.moveOnResume) return candidate
          const { moveOnResume: _moved, ...rest } = candidate
          return rest
        }) })
        syncTabState()
      }
      scheduleCopilotResolutionRefresh()
    } catch (error) {
      await desktopControl?.unregister(tabId, 'Turned off: the session failed to start.')
      managedTabs.delete(tabId)
      setTabsState(setTabStatus(tabsState, tabId, 'crashed'))
      // The old process's PID is still sitting in tabsState from its own
      // last 'status' event ('stopping', emitted with the still-live PID
      // just before the kill) — its own exit is 'expected' and emits no
      // further status update to clear it, and the replacement above never
      // reached 'running' to overwrite it. Without this, diagnostics and
      // the tab UI would keep pointing at a PID that no longer exists.
      setTabsState(setTabProcessId(tabsState, tabId, null))
      syncTabState()
      broadcastState()
      const tools = sessionTools
      sessionTools = null
      await tools?.bridge.dispose()
      throw error
    }
    if (tabsState.tabs.some((candidate) => candidate.id === tabId && candidate.withholdAutoStart)) {
      setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
        if (candidate.id !== tabId || !candidate.withholdAutoStart) return candidate
        const { withholdAutoStart: _cleared, ...rest } = candidate
        return rest
      }) })
      syncTabState()
      broadcastState()
    }
    persistProfileTabs()
    return snapshot()
  }).catch(async error => {
    await sessionTools?.bridge.dispose()
    if (!stopRequested) restoreInput?.()
    throw error
  })
  pendingRestarts.set(tabId, restartPromise)
  void restartPromise.catch(() => {}).finally(() => {
    if (pendingRestarts.get(tabId) === restartPromise) pendingRestarts.delete(tabId)
  })
  return restartPromise
}

/** Lists a saved tab without starting it (bounded only by the hard tab limit: a caller opening a new tab checks the
 * configured one first), so a launch with many saved tabs starts one Copilot process instead of all of
 * them. Showing it does not start it: only Resume does, apart from the starts that call `startDormantTab`. */
export function addDormantSessionTab(profile: WorkspaceProfile, candidate: RestoredTab, takeFocusWhenEmpty = true): string {
  assertWorkspaceListed(profile)
  if (profile.wsl && wsl.reservations.busy(profile.wsl.guid, candidate.wslWorktree?.path ?? profile.wsl.root, true)) {
    throw new Error('This Linux checkout is being removed.')
  }
  const id = `tab-${takeNextTabSequence()}`
  if (candidate.switched) switchRecipients.add(id)
  if (candidate.unverifiedDiscovery && candidate.lastSessionId) unverifiedSwitchSources.set(id, candidate.lastSessionId)
  if (profile.wsl && (candidate.launchWorktreePath || candidate.launchWorktree)) throw new Error('Unsupported WSL session type.')
  // Checked against this workspace whatever the tab was read from. It names where the tab asks to run, and confirms nothing.
  const wslWorktree = profile.wsl ? savedWslWorktree(candidate.wslWorktree, profile.wsl.root) : null
  const invalidWslWorktree = candidate.invalidWslWorktree || (candidate.wslWorktree !== undefined && !wslWorktree)
  const stored = {
    ...(profile.wsl && candidate.requireStoredWslSession ? { requireStoredWslSession: true as const } : {}),
    ...(wslWorktree && !invalidWslWorktree && candidate.wslWorktreeOwner ? { wslWorktreeOwner: candidate.wslWorktreeOwner } : {}),
  }
  const parent = tabsState.tabs.find(tab => tab.workspaceProfileId === profile.id && isSavedSideParent(tab, candidate))
  if (candidate.cli) {
    // Another CLI's tab: no Copilot permission or name to restore, and its folder is the one it started in. A side chat
    // keeps its restriction notice and its pairing; a saved side chat of a CLI that cannot run one was dropped on load.
    const sideCli = candidate.sideChat && isSideChatOtherCli(candidate.cli) ? candidate.cli : null
    if (candidate.sideChat && !sideCli) throw new Error(`A ${sessionCliLabel(candidate.cli)} side chat cannot be restored`)
    setTabsState(addDormantTab(tabsState, {
      id,
      title: candidate.title.trim().slice(0, 120) || sessionCliLabel(candidate.cli),
      cli: candidate.cli,
      ...(profile.wsl ? { wslDistro: profile.wsl.name, ...(wslWorktree ? { wslWorktree } : {}), ...(invalidWslWorktree ? { invalidWslWorktree: true as const } : {}) } : {}),
      ...stored,
      ...(candidate.otherCliConfig && Object.keys(candidate.otherCliConfig).length > 0 ? { otherCliConfig: candidate.otherCliConfig } : {}),
      browserProfileId: selectBrowserProfileId(candidate.browserProfileId, tabsState.tabs.map(tab => tab.browserProfileId)),
      workspaceProfileId: profile.id,
      lastSessionId: candidate.lastSessionId,
      ...(!candidate.sideChat ? { catalogId: desktopCatalogId(candidate), ...(candidate.lastActivityAt ? { lastActivityAt: candidate.lastActivityAt } : {}) } : {}),
      sessionPermissionPreset: null,
      sessionPermissionMode: null,
      permissionWarning: sideCli ? otherCliSideChatWarning(sideCli) : null,
      remote: false,
      cliVersion: null,
      canFork: sideCli || profile.wsl ? false : otherCliCanFork(candidate.cli),
      privateOverrides: candidate.privateOverrides === true,
      launchWorktree: false,
      ...(candidate.issueDelivery!==undefined && (profile.wsl ? wslWorktree : candidate.launchWorktreePath) && !candidate.sideChat ? { issueDelivery: candidate.issueDelivery } : {}),
      ...(candidate.ownsLaunchWorktree && candidate.launchWorktreePath && !sideCli ? { ownsLaunchWorktree: true as const } : {}),
      ...(candidate.launchWorktreePath ? { launchWorktreePath: candidate.launchWorktreePath } : {}),
      autoTitle: false,
      ...(sideCli ? {
        sideChat: true as const,
        ...(candidate.withholdAutoStart ? { withholdAutoStart: true as const } : {}),
        ...(parent && !tabsState.tabs.some((tab) => tab.sideParentTabId === parent.id) ? { sideParentTabId: parent.id } : {}),
        ...(sideCli === 'claude' && candidate.sideForkSourceId ? { sideForkSourceId: candidate.sideForkSourceId } : {}),
      } : {}),
    }, MAX_MAX_SESSION_TABS, takeFocusWhenEmpty))
    profilesWithSessionTabs.add(profile.id)
    if (!profile.wsl && !sideCli && (candidate.cli === 'claude' || candidate.cli === 'antigravity')) {
      cliQuotaService?.noteStatusLineTabRestored(candidate.cli)
    }
    return id
  }
  const sessionPermissionPreset = candidate.sideChat ? 'read-only' : candidate.sessionPermissionPreset ?? profile.permissionPreset
  setTabsState(addDormantTab(tabsState, {
    id,
    title: candidate.title.trim().slice(0, 120) || profile.name,
    ...(profile.wsl ? { wslDistro: profile.wsl.name, canFork: false, ...(wslWorktree ? { wslWorktree } : {}), ...(invalidWslWorktree ? { invalidWslWorktree: true as const } : {}) } : {}),
    ...stored,
    browserProfileId: selectBrowserProfileId(candidate.browserProfileId, tabsState.tabs.map(tab => tab.browserProfileId)),
    workspaceProfileId: profile.id,
    lastSessionId: candidate.lastSessionId,
    ...(!candidate.sideChat ? { catalogId: desktopCatalogId(candidate), ...(candidate.lastActivityAt ? { lastActivityAt: candidate.lastActivityAt } : {}) } : {}),
    sessionPermissionPreset,
    sessionPermissionMode: candidate.sideChat ? null : candidate.sessionPermissionMode ?? null,
    permissionWarning: candidate.sideChat ? SIDE_CHAT_PERMISSION_WARNING : profile.wsl ? null : permissionCompatibilityWarning(sessionPermissionPreset, copilotCapabilities),
    remote: false,
    cliVersion: null,
    ...(candidate.sideChat ? { sideChat: true as const } : {}),
    ...(parent && !tabsState.tabs.some((tab) => tab.sideParentTabId === parent.id) ? { sideParentTabId: parent.id } : {}),
    privateOverrides: candidate.privateOverrides === true,
    launchWorktree: !profile.wsl && !candidate.sideChat && (candidate.launchWorktree ?? profile.launch.worktree === true),
    ...(candidate.launchWorktreePath && !candidate.sideChat ? { launchWorktreePath: candidate.launchWorktreePath } : {}),
    ...(candidate.issueDelivery!==undefined && (profile.wsl ? wslWorktree : candidate.launchWorktreePath) && !candidate.sideChat ? { issueDelivery: candidate.issueDelivery } : {}),
    ...(candidate.ownsLaunchWorktree && candidate.launchWorktreePath && !candidate.sideChat && !profile.wsl ? { ownsLaunchWorktree: true as const } : {}),
    // Older WSL labels were Desktop-only. Keep them unless explicitly marked automatic.
    autoTitle: candidate.autoTitle ?? (!profile.wsl && candidate.title === profile.name),
    renamePending: candidate.renamePending === true,
    ...(candidate.withholdAutoStart ? { withholdAutoStart: true as const } : {}),
    ...(candidate.moveOnResume ? { moveOnResume: true as const } : {}),
  }, MAX_MAX_SESSION_TABS, takeFocusWhenEmpty))
  profilesWithSessionTabs.add(profile.id)
  if (candidate.lastSessionId && !profile.wsl) {
    const reading = applyDormantSessionCwd(id, candidate.lastSessionId)
      .catch((error) => void writeAppLog(`Could not read a saved session's folder: ${String(error)}`).catch(() => {}))
      .finally(() => dormantFolderReads.delete(id))
    dormantFolderReads.set(id, reading)
  }
  return id
}

/** Starts a stopped tab's process without a click on Resume: the tab on screen at launch, a restored meeting's sessions,
 * and a session opened from History. It resumes the saved conversation the way Restart does. A failure leaves the tab
 * crashed, with its Restart button. Settles once the start is over. */
/**
 * The recovery for a tab whose saved settings could not be applied: drop just the named fields from this tab's own
 * snapshot (not the workspace profile, which cannot unblock it, and not the whole snapshot, which would lose its other
 * still-valid choices) so those fields fall back to the CLI's settings, then start the tab again.
 */
async function useCliSettingsForTab(tabId: string, keys: string[]): Promise<DesktopState> {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  if (!tab?.cli) throw new Error('This session tab does not run another CLI')
  const remaining: PerCliConfig = { ...(tab.otherCliConfig ?? {}) }
  for (const key of keys) delete remaining[key]
  setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
    if (candidate.id !== tabId) return candidate
    const { otherCliConfig: _old, otherCliBlocked: _blocked, ...rest } = candidate
    return Object.keys(remaining).length > 0 ? { ...rest, otherCliConfig: remaining } : rest
  }) })
  syncTabState()
  broadcastState()
  persistProfileTabs()
  return restartSessionTab(tabId)
}

/** Folder repairs run one at a time, whichever workspace they are for: two dialogs cannot both commit, and two workspaces
 * cannot both be repaired to one folder. */
let folderRepairs: Promise<unknown> = Promise.resolve()
function setFolderRepairs(value: typeof folderRepairs): typeof folderRepairs { return folderRepairs = value }
function queueFolderRepair<T>(work: () => Promise<T>): Promise<T> {
  const next = folderRepairs.catch(() => {}).then(work)
  setFolderRepairs(next.catch(() => {}))
  return next
}

/**
 * The recovery for a tab whose folder is missing: the person picks a replacement folder and confirms what it changes, and
 * only then is the binding changed and the tab started. A workspace folder is changed for every saved session of the
 * workspace (which keeps its id, so its tabs, browser and tools stay with it); a worktree only for this session. Nothing is
 * moved, created or removed, and a cancelled or refused choice changes nothing.
 */
async function chooseTabFolder(tabId: string, owner: BrowserWindow | null): Promise<DesktopState> {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  if (!tab) throw new Error('This session tab no longer exists')
  if (tab.remote || tab.tempReviewer || tab.reviewer) throw new Error('This session has no folder of its own to replace')
  const profile = desktopConfig.profiles.find((candidate) => candidate.id === tab.workspaceProfileId)
  if (!profile) throw new Error('This session\'s workspace profile no longer exists')
  if (profile.wsl) throw new Error('Restore the Linux folder or use Settings → Migration → Repair WSL workspace.')
  if (configWritesBlocked) throw new Error('Settings cannot be saved right now, so the folder cannot be changed. Restart the app and try again.')
  const problem = await tabFolderProblem(tab, profile)
  setFolderMissing(tabId, problem)
  // The folder is back: start the tab the usual way.
  if (!problem) return restartSessionTab(tabId)
  const oldPath = profile.path
  const window = owner ?? mainWindow
  const pickerOptions: Electron.OpenDialogOptions = {
    title: problem.kind === 'workspace' ? `Choose the new folder of ${profile.name}` : 'Choose the folder this session runs in',
    properties: ['openDirectory'],
    defaultPath: await nearestExistingParent(problem.kind === 'workspace' ? problem.path : profile.path, sessionFolderChecks.isDirectory) ?? app.getPath('home'),
  }
  const picked = window ? await dialog.showOpenDialog(window, pickerOptions) : await dialog.showOpenDialog(pickerOptions)
  const chosenRaw = picked.filePaths[0]
  if (picked.canceled || !chosenRaw) return snapshot()
  if (process.platform === 'win32' && isWslShare(chosenRaw)) throw new Error('Open this folder as a separate workspace using Add workspace → WSL.')
  const chosen = resolve(chosenRaw)
  const otherWorkspacePaths = (): string[] => desktopConfig.profiles.filter((candidate) => candidate.id !== profile.id).flatMap(candidate => candidate.wsl ? [] : [candidate.path])
  const choice = await validateReplacement(problem, chosen, { profilePath: profile.path, otherWorkspacePaths: otherWorkspacePaths() }, sessionFolderChecks)
  if (!choice.ok) throw new Error(choice.error)
  // Copilot resumes in the folder it last ran the session in while that folder exists; without -C it cannot be moved. A
  // workspace repair moves only the sessions that run in the workspace folder itself, never one in its own worktree.
  const moves = choice.kind === 'worktree' ? copilotTab(tab) : runsInWorkspaceFolder(tab)
  const launchFolder = choice.kind === 'workspace' ? choice.path : (choice.worktree ?? profile.path)
  const copilotSession = moves ? managedTabs.get(tabId)?.session.lastSessionId ?? tab.lastSessionId : null
  if (copilotSession && !copilotCapabilities.changeDirectory) {
    const recorded = await storedSessionCwd(copilotSessionRoot(process.env), copilotSession).catch(() => null)
    if (recorded && await sessionFolderChecks.isDirectory(recorded) && !samePath(recorded, launchFolder) && !await sameFolderOnDisk(recorded, launchFolder)) {
      throw new Error(`This Copilot version resumes the conversation in its recorded folder ${recorded} while that folder exists. Update Copilot, or fix that folder (for a worktree: "git worktree repair") and use Check again.`)
    }
  }
  const worktreeHint = 'Linked worktrees still point at the old location: run "git worktree repair <worktree folders>" in the new folder, then use Check again on their sessions (or choose their new folders).'
  const confirmation: Electron.MessageBoxOptions = choice.kind === 'workspace'
    ? {
        type: 'question', buttons: ['Use this folder', 'Cancel'], defaultId: 0, cancelId: 1, noLink: true,
        title: 'Replace the workspace folder',
        message: `Use ${choice.path} as the folder of ${profile.name}?`,
        detail: `It replaces ${oldPath} for all ${problem.sessions} saved session${problem.sessions === 1 ? '' : 's'} of this workspace. Worktrees are not changed, and no files are moved. ${worktreeHint}`,
      }
    : {
        type: 'question', buttons: ['Use this folder', 'Cancel'], defaultId: 0, cancelId: 1, noLink: true,
        title: 'Replace this session\'s folder',
        message: `Run "${tab.title}" in ${choice.worktree ?? `the project folder ${profile.path}`}?`,
        detail: `It replaces ${problem.path} for this session only. The project folder and other worktrees are not changed, and no files are moved.`,
      }
  const answer = window ? await dialog.showMessageBox(window, confirmation) : await dialog.showMessageBox(confirmation)
  if (answer.response !== 0) return snapshot()
  await queueFolderRepair(async () => {
    // Everything may have changed while the dialogs were open: check it all again before changing anything.
    const current = tabsState.tabs.find((candidate) => candidate.id === tabId)
    if (!current) throw new Error('This session tab was closed while the dialog was open')
    const currentProfile = desktopConfig.profiles.find((candidate) => candidate.id === current.workspaceProfileId)
    if (!currentProfile || currentProfile.wsl || currentProfile.id !== profile.id || currentProfile.path !== oldPath) throw new Error('This workspace was changed while the dialog was open. Try again.')
    const still = await tabFolderProblem(current, currentProfile)
    if (!still || still.kind !== problem.kind || still.path !== problem.path) throw new Error('This session\'s folder changed while the dialog was open. Try again.')
    const again = await validateReplacement(problem, chosen, { profilePath: currentProfile.path, otherWorkspacePaths: otherWorkspacePaths() }, sessionFolderChecks)
    if (!again.ok) throw new Error(again.error)
    if (configWritesBlocked) throw new Error('Settings cannot be saved right now, so the folder cannot be changed. Restart the app and try again.')
    // What the repair changes, put back if the change cannot be saved; everything else about the tabs is left as it is then.
    // Taken when the write runs, and put back only once the repair was applied, so nothing saved meanwhile is undone.
    type RepairedFields = { [K in 'moveOnResume' | 'launchWorktree' | 'launchWorktreePath' | 'ownsLaunchWorktree' | 'issueDelivery' | 'folderMissing']: DesktopSessionTab[K] | undefined }
    let fieldsBefore = new Map<string, RepairedFields>()
    let unrestoredBefore: ReturnType<typeof unrestoredProfileTabs.get>
    let profileBefore = { path: currentProfile.path, name: currentProfile.name }
    let applied = false
    const rollBack = (): void => {
      if (!applied) return
      applied = false
      currentProfile.path = profileBefore.path
      currentProfile.name = profileBefore.name
      setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
        const before = fieldsBefore.get(candidate.id)
        if (!before) return candidate
        const { moveOnResume: _move, launchWorktree: _made, launchWorktreePath: _chosen, ownsLaunchWorktree: _owned, issueDelivery: _delivery, folderMissing: _missing, ...rest } = candidate
        return { ...rest, ...Object.fromEntries(Object.entries(before).filter(([, value]) => value !== undefined)) } as DesktopSessionTab
      }) })
      if (unrestoredBefore) unrestoredProfileTabs.set(currentProfile.id, unrestoredBefore)
      writeProfileTabsIntoConfig()
    }
    // Applied as the settings are written, after one last check, so nothing else is written in between.
    const change = (): void => {
      // The chosen folder may have gone while the write waited its turn: the saved binding is then left as it was.
      const target = again.kind === 'workspace' ? again.path : (again.worktree ?? currentProfile.path)
      let present = false
      try { present = statSync(target).isDirectory() } catch { present = false }
      if (!present) throw new Error(`${target} no longer exists, so the folder was not changed.`)
      // The folder may have become another workspace's meanwhile: two workspaces never share one folder.
      if (again.kind === 'workspace' && desktopConfig.profiles.some((candidate) => candidate.id !== currentProfile.id && profilePathKey(candidate.wsl ?? candidate.path) === profilePathKey(again.path))) {
        throw new Error(`${again.path} is already the folder of another workspace.`)
      }
      fieldsBefore = new Map(tabsState.tabs.filter((candidate) => candidate.workspaceProfileId === currentProfile.id)
        .map((candidate) => [candidate.id, { moveOnResume: candidate.moveOnResume, launchWorktree: candidate.launchWorktree, launchWorktreePath: candidate.launchWorktreePath, ownsLaunchWorktree: candidate.ownsLaunchWorktree, issueDelivery: candidate.issueDelivery, folderMissing: candidate.folderMissing }]))
      unrestoredBefore = unrestoredProfileTabs.get(currentProfile.id)
      profileBefore = { path: currentProfile.path, name: currentProfile.name }
      applied = true
      if (again.kind === 'workspace') {
        currentProfile.path = again.path
        currentProfile.name = repairedWorkspaceName(profileBefore.name, profileBefore.path, again.path)
        // Every session that runs in the workspace folder moves with it; one in its own worktree stays there.
        setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
          if (candidate.workspaceProfileId !== currentProfile.id) return candidate
          const { folderMissing, ...rest } = candidate
          const kept = folderMissing && folderMissing.kind !== 'workspace' ? { ...rest, folderMissing } : rest
          return runsInWorkspaceFolder(candidate) && copilotTab(candidate) ? { ...kept, moveOnResume: true as const } : kept
        }) })
        const unrestored = unrestoredProfileTabs.get(currentProfile.id)
        // A saved tab from an older release has no launchWorktree: it is restored with the workspace's setting, so it is
        // judged by that here too.
        if (unrestored) unrestoredProfileTabs.set(currentProfile.id, unrestored.map((saved) => !saved.cli && !saved.sideChat
          && runsInWorkspaceFolder({ launchWorktree: saved.launchWorktree ?? currentProfile.launch.worktree === true, ...(saved.launchWorktreePath ? { launchWorktreePath: saved.launchWorktreePath } : {}) })
          ? { ...saved, moveOnResume: true as const } : saved))
      } else if (again.kind === 'worktree') {
        setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => {
          if (candidate.id !== tabId) return candidate
          const { launchWorktreePath: _chosen, ownsLaunchWorktree: _owned, issueDelivery: _delivery, folderMissing: _missing, ...rest } = candidate
          // It runs in the folder chosen from now on, never in a new worktree of the desktop's, even on a fresh restart.
          return { ...rest, launchWorktree: false, ...(again.worktree ? { launchWorktreePath: again.worktree } : {}),
            ...(copilotTab(candidate) ? { moveOnResume: true as const } : {}) }
        }) })
      }
      writeProfileTabsIntoConfig()
    }
    try {
      await persistConfig(change, rollBack)
    } catch (error) {
      rollBack()
      throw error
    }
    // A write that could not be made durable must not leave the repair in memory only.
    if (configWritesBlocked) {
      rollBack()
      throw new Error('Settings cannot be saved right now, so the folder was not changed. Restart the app and try again.')
    }
    syncWorkspaceState()
    refreshMenus()
    void writeAppLog(again.kind === 'workspace'
      ? `Workspace ${currentProfile.id} folder replaced: ${profileBefore.path} -> ${again.path}`
      : `Session ${tabId} folder replaced: ${problem.path} -> ${again.worktree ?? currentProfile.path}`).catch(() => {})
    syncTabState()
    broadcastState()
  })
  return restartSessionTab(tabId)
}

export function startDormantTab(tabId: string): Promise<void> {
  const pending = wakingTabs.get(tabId)
  if (pending) return pending
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  if (shuttingDown() || tab?.status !== 'dormant' || tab.withholdAutoStart) return Promise.resolve()
  const waking = restartSessionTab(tabId).then(() => {}, (error) => {
    void writeAppLog(`Could not start restored session ${tabId}: ${String(error)}`).catch(() => {})
    if (tabsState.tabs.find((tab) => tab.id === tabId)?.status !== 'dormant') return
    // Saved settings the installed CLI cannot apply stopped it before any process started: it stays Not running, with
    // its notice naming the fields, rather than being shown as a session that stopped unexpectedly.
    if (error instanceof OtherCliSettingsError) return
    // Likewise a missing folder: the tab stays Not running and offers Check again or a replacement folder.
    if (error instanceof SessionFolderMissingError) return
    setTabsState(setTabStatus(tabsState, tabId, 'crashed'))
    syncTabState()
    broadcastState()
    refreshMenus()
  }).finally(() => wakingTabs.delete(tabId))
  wakingTabs.set(tabId, waking)
  return waking
}

export const sameOrInside = isSameOrInside



export const ALLOWED_CLOSE_SUMMARY_OWNERSHIP_DETAILS = new Set([
  'handle-query-failed', 'too-many-handles', 'too-many-descendants', 'process-open-failed',
  'root-resolve-failed', 'probe-timeout', 'probe-queue-full', 'helper-exited',
  'owner-exited', 'no-store-handle', 'multiple-store-handles', 'store-id-mismatch',
  'invalid-pid', 'unsupported-platform', 'probe-error', 'exited-unverified',
  'ambiguous', 'session-changed', 'unverified',
])



async function saveClosedSessionPreview(row: ClosedDesktopSession, request: CloseSummaryReady, intent?: CloseIntent): Promise<void> {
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

// Closing a live process must still remove the tab in memory during recovery.
async function saveClosedSessionArchive(row: ClosedDesktopSession, tabId: string, intent?: CloseIntent): Promise<void> {
  await persistConfig(() => {
    const archive = editDesktopSessionArchive()
    recordDesktopSessionClose(archive, row, intent)
    desktopConfig.sessionArchive = archive
    setTabsState(closeTab(tabsState, tabId))
    writeProfileTabsIntoConfig()
  }, undefined, 'memory')
}

let agentSwitchReview: AgentSwitchReview | undefined
function setAgentSwitchReview(value: typeof agentSwitchReview): typeof agentSwitchReview { return agentSwitchReview = value }
export let latestSwitchRequest = 0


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

async function previewAgentSwitch(tabId: string): Promise<AgentSwitchPreview> {
  const request = ++latestSwitchRequest
  setAgentSwitchReview(undefined)
  const initial = switchSource(tabId)
  if (initial.session?.lastSessionId === null && (initial.tab.cli === 'codex' || initial.tab.cli === 'antigravity')) {
    await initial.session.refreshDiscoveredSessionId(AbortSignal.timeout(5_000)).catch(() => {})
  }
  const current = switchSource(tabId)
  if (current.session !== initial.session) throw new Error(staleSwitch)
  const folder = await switchFolder(current)
  const available = current.profile.wsl ? await wsl.forProfile(current.profile.id).call({ op: 'clis' }) : await listSessionClis()
  const { revision, transfer } = await readSwitch(current, folder)
  const { tab, profile, source } = switchSource(tabId)
  if (request !== latestSwitchRequest || source !== current.source || transfer.cli !== (tab.cli ?? 'copilot')) throw new Error(staleSwitch)
  const providerModel = desktopConfig.provider.type === 'github' ? '' : desktopConfig.provider.model
  const choices = available.filter(choice => choice.cli !== transfer.cli)
    .map(choice => agentSwitchChoice(profile, choice, profile.wsl ? '' : process.env.COPILOT_MODEL || providerModel))
  const token = randomUUID()
  setAgentSwitchReview({
    token, request, tabId, source, folder, revision,
    destinations: new Map(choices.filter(choice => !choice.error).map(choice => [choice.cli, switchSettings(profile, choice.cli)])),
  })
  return { token, title: tab.title, folder: folder.cwd, transfer, choices }
}


export function restoreClosePosition(tabId: string, recent?: RecentClose): void {
  if (!recent) return
  const tab = tabsState.tabs.find(item => item.id === tabId)!
  const tabs = tabsState.tabs.filter(item => item !== tab)
  const siblings = sidebarOrder(tabs)
  const next = siblings.find(other => other.catalogId && recent.following?.includes(other.catalogId)) ?? siblings[recent.position]
  if (!next) return
  tabs.splice(tabs.indexOf(next), 0, tab)
  setTabsState({ ...tabsState, tabs })
}

function reopenLastClosedSession(): Promise<void> {
  const cutoff = currentCloseSequence()
  const ready = Promise.allSettled([...explicitCloses, reopenQueue])
  const operation = ready.then(() => reopenThrough(cutoff))
  setReopenQueue(operation.catch(() => {}))
  return operation
}

export async function resumeWslCatalogSession(id: string, profile: WorkspaceProfile, tab: RestoredTab | DesktopSessionTab,
  native: string, location: WslLocation, recent?: RecentClose): Promise<DesktopState> {
  const launch: WslCatalogLaunch = { profile, native, location: { ...location }, cwd: tab.wslWorktree?.path ?? location.root }
  const resolve = () => {
    if (shuttingDown()) throw new Error('Desktop is closing.')
    if (recent) recentTarget(recent)
    const matches = openCatalogSessions().filter(entry => entry.id === id || openNativeKey(entry) === native)
    const entry = matches[0]
    if (matches.length > 1 || (entry && openNativeKey(entry) !== native)) throw new Error('The saved conversation is ambiguous.')
    if (entry) checkCatalogTarget(entry.tab, entry.profile, launch)
    else {
      const closed = desktopSessionArchive().closed.find(row => row.id === id)
      if (!closed || catalogWorkspace(closed) !== profile || closed.cwd !== launch.cwd) throw new Error('The saved conversation changed.')
      checkCatalogTarget(closed.tab, profile, launch)
    }
    return entry
  }
  const releasePath = wsl.reservations.reserve(location.guid, launch.cwd)
  let release: (() => void) | undefined
  setPendingSessionCreations(pendingSessionCreations + 1)
  try {
    release = holdStartingWorkspace(profile.id)
    await pendingProfileRestores.get(profile.id)
    let entry = resolve()
    if (entry?.kind !== 'live') {
      // Don't publish or persist a new tab while the distribution, worktree and native store are still being verified.
      const checked = await prepareWslRestart(entry?.tab ?? tab, profile, undefined, launch)
      launch.prepared = checked.prepared
      if (checked.worktree) launch.worktree = checked.worktree
      await pendingProfileRestores.get(profile.id)
      entry = resolve()
    }
    if (entry?.kind === 'live') {
      const current = entry.tab
      if (recent) return activateSessionTab(current.id)
      if (inputTransitionPending(current.id) || current.status === 'stopping') throw new Error('Wait for the session transition to finish.')
      if (['running', 'starting', 'approval-needed'].includes(current.status)) return activateSessionTab(current.id)
      await restartSessionTab(current.id, undefined, launch)
      return activateSessionTab(current.id)
    }
    if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new SessionCapacityError('Close a session tab to resume this conversation.')
    if (!entry) assertSavedTabCapacity(profile.id)
    const saved = entry?.tab ?? desktopSessionArchive().closed.find(row => row.id === id)!.tab
    const remaining = coldCatalogTabs(profile).filter(candidate => candidate !== saved)
    const tabId = addDormantSessionTab(profile, { ...saved, catalogId: entry?.id ?? id }, false)
    // A saved tab can be the only record of this conversation. If a user close
    // wins the race with rollback, it must still archive that tab in Sessions.
    if (!entry) {
      restoreClosePosition(tabId, recent)
      provisionalCatalogTabs.add(tabId)
    }
    if (remaining.length) unrestoredProfileTabs.set(profile.id, remaining)
    else unrestoredProfileTabs.delete(profile.id)
    try {
      await restartSessionTab(tabId, undefined, launch)
    } catch (error) {
      await closeSessionTab(tabId, { failedCatalogResume: entry?.tab ?? true })
      throw error
    } finally { provisionalCatalogTabs.delete(tabId) }
    return activateSessionTab(tabId)
  } catch (error) {
    if (error instanceof SessionCapacityError) throw error
    throw new Error(`${error instanceof Error ? error.message : String(error)} Check ${location.name}, open the original WSL workspace to reconnect, then retry.`)
  } finally {
    setPendingSessionCreations(pendingSessionCreations - 1)
    release?.()
    releasePath()
  }
}

export function publishRestoredTabs(profile: WorkspaceProfile, tabId: string | null): void {
  if (tabId) {
    setTabsState(activateTab(tabsState, tabId))
    desktopConfig.activeProfileId = profile.id
    syncWorkspaceState()
  }
  syncTabState()
  persistProfileTabs()
  broadcastState()
  if (tabId && mainWindow?.isVisible()) openDocument(tabId, false)
  if (tabId) carryStandalonePeekToHost(profile.id, tabId)
  refreshMenus()
}

/**
 * Meetings that were open when the app closed go on: each saved session is found among the restored tabs by its Copilot
 * session id, and the tabs taking part are started, since a meeting cannot wait for each of them to be resumed.
 */
export async function restoreMeetings(): Promise<void> {
  await restoreGuestSeats()
  try {
    let entries
    try { entries = await readdir(meetingRoot(), { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !MEETING_ID_PATTERN.test(entry.name)) continue
      const folder = join(meetingRoot(), entry.name)
      let saved: unknown
      try { saved = JSON.parse(await readFile(join(folder, MEETING_STATE_FILE), 'utf8')) } catch { continue }
      const old=saved as {outstanding?:{delivery?:{id?:unknown}}[]}|null
      if(Array.isArray(old?.outstanding)&&old.outstanding.some(item=>!item?.delivery?.id)){
        const backup=join(folder,'meeting.pre-journal.json')
        if(!existsSync(backup))await writeFileAtomic(backup,JSON.stringify(saved,(_key,value:unknown)=>typeof value==='string'?redactDiagnosticText(value):value))
      }
      const transcript = await readFile(join(folder, 'transcript.md'), 'utf8').catch(() => '')
      const tabs = meetingHub.restore(saved, transcript, (sessionId) => {
        // A guest comes back with its seat, if the seat is still open and belongs to this meeting.
        if (GUEST_ID_PATTERN.test(sessionId)) {
          const seat = guestMailbox.seat(sessionId)
          return seat && seat.closed === null && seat.joined && seat.meetingId === entry.name ? { tabId: seat.id, title: `${seat.name} (guest)`, folder: null } : null
        }
        const tab = tabsState.tabs.find((candidate) => candidate.lastSessionId === sessionId && !candidate.remote && !candidate.wslDistro)
        return tab ? { tabId: tab.id, title: tab.title, folder: tab.sessionCwd ?? null } : null
      })
      if (tabs && deliveryJournal && !deliveryError) {
        const view = meetingHub.views().find((meeting) => meeting.id === entry.name)
        const hostSessionId = view ? tabsState.tabs.find((candidate) => candidate.id === view.hostTabId)?.lastSessionId : null
        if (view && hostSessionId) {
          settleSupersededHostDeliveries(deliveryJournal, {
            id: view.id,
            hostSessionId,
            round: view.round,
            stage: view.stage,
            pauseReason: view.pauseReason,
            outstandingHostDeliveryId: meetingHub.outstandingHostDeliveryId(view.id),
          })
        }
      }
      for (const tabId of tabs ?? []) if (!GUEST_ID_PATTERN.test(tabId)) observe(startDormantTab(tabId), 'Could not start a session of a restored meeting')
    }
  } finally {
    setGuestsReady(true)
    guestsReadyAt = Date.now()
    guestMailbox.closeEnded((id) => meetingHub.isOpen(id))
    broadcastState()
  }
}

export async function activateProfile(profileId: string, { allowFreshSession = true } = {}): Promise<DesktopState> {
  const profile = desktopConfig.profiles.find((candidate) => candidate.id === profileId)
  if (!profile) throw new Error('The selected workspace profile no longer exists')
  desktopConfig.activeProfileId = profile.id
  setFocusedPeekTabId(null)
  const activeTabBelongsToProfile = tabsState.tabs.some((tab) => tab.id === tabsState.activeTabId && !tab.tempReviewer && tab.workspaceProfileId === profile.id)
  const profileTab = activeTabBelongsToProfile ? undefined : workspaceTabToShow(profile.id)
  const needsRestore = !activeTabBelongsToProfile && !profileTab
  // A regular switch to a legacy workspace can retain the previous tab for a quick return.
  if (needsRestore && (profile.manualSessionStart || !allowFreshSession) && tabsState.activeTabId !== null) {
    setTabsState({ ...tabsState, activeTabId: null })
    syncTabState()
  }
  syncWorkspaceState()
  broadcastState()
  refreshMenus()
  // Tabs from an inactive profile keep running rather than closing, so
  // switching TO a profile that already has tabs must switch the active tab
  // to one of them — otherwise activeProfileId and activeTabId/terminal
  // input can end up pointing at two different profiles.
  // Publish workspace and focus transitions synchronously before awaiting
  // persistence so a subsequent reviewer selection made while saving cannot be
  // cancelled by a delayed clear-peek-focus request.
  if (activeTabBelongsToProfile) {
    if (mainWindow && !mainWindow.isDestroyed() && tabsState.activeTabId) {
      mainWindow.webContents.send('desktop:clear-peek-focus-request', tabsState.activeTabId)
    }
  } else if (profileTab) {
    if (multipleDocuments) activateSessionTab(profileTab.id)
    else {
      selectSessionInMain(profileTab.id)
      const popout = sessionWindows.get(profileTab.id)
      if (popout) focusSessionWindow(popout)
    }
  }
  await persistConfig()
  if (needsRestore && desktopConfig.activeProfileId === profile.id && !activeWorkspaceRegularTabId()) {
    // Startup may have listed this workspace's saved tabs while the selection was being saved.
    const restoredTab = workspaceTabToShow(profile.id)
    if (restoredTab) publishRestoredTabs(profile, restoredTab.id)
    else if (profile.wsl || isCopilotResolved()) await restoreTabsForProfile(profile, true, allowFreshSession)
  }
  return snapshot()
}

/** Forgets a workspace with no sessions open in it. Its folder is not touched. */
async function removeWorkspace(profileId: string): Promise<void> {
  let removed: RemovedWorkspaceProfile | null = null
  let target: WslLocation | undefined
  let fallbackProfileId: string | null = null
  // Checked and applied when this save's turn comes, so a session opened in the
  // meantime still blocks it.
  await persistConfig(() => {
    const profile = desktopConfig.profiles.find((candidate) => candidate.id === profileId)
    if (!profile) throw new Error('The selected workspace profile no longer exists')
    if (wsl.busy(profileId)) throw new Error(GIT_BUSY_MESSAGE)
    const open = tabsState.tabs.filter((tab) => tab.workspaceProfileId === profileId).length
    if (open > 0) {
      throw new Error(`Close the ${open === 1 ? 'session' : `${open} sessions`} open in ${profile.name} before removing it`)
    }
    // Its tab is registered only after the launch is prepared, so it is not in tabsState yet.
    if (startingWorkspaceSessions.has(profileId)) {
      throw new Error(`A session is starting in ${profile.name}. Close it once it opens, then remove the workspace`)
    }
    // The active session's workspace takes over, so the sidebar and the session stay in step.
    const activeTabProfileId = tabsState.tabs.find((tab) => tab.id === tabsState.activeTabId)?.workspaceProfileId ?? null
    removed = removeWorkspaceProfile(desktopConfig, profileId, activeTabProfileId)
    target = removed.profile.wsl
    if (removed.previousActiveId === profileId) fallbackProfileId = removed.activeIdAfterRemoval
    profilesWithSessionTabs.delete(profileId)
    unrestoredProfileTabs.delete(profileId)
    syncWorkspaceState()
  }, () => {
    if (!removed) return
    restoreWorkspaceProfile(desktopConfig, removed)
    syncWorkspaceState()
    broadcastState()
    refreshMenus()
  })
  wsl.remove(profileId)
  removeProjectSchedules(profileId)
  void retireReviewQueue(profileId).catch(() => {})
  lastFocusedWorkspaceTab.delete(profileId)
  if (fallbackProfileId && desktopConfig.activeProfileId === fallbackProfileId && tabsState.activeTabId === null) {
    const tab = workspaceTabToShow(fallbackProfileId)
    if (tab) {
      setTabsState(activateTab(tabsState, tab.id))
      syncTabState()
      persistProfileTabs()
    }
  }
  await projectToolService?.removeProject(profileId)
  await (gitDiffNotesService ? gitDiffNotesService.removeWorkspace(profileId) : removeWorkspaceGitDiffNotes(app.getPath('userData'), profileId))
  broadcastState()
  refreshMenus()
}

async function retryResolution(restoreAllWorkspaces = false): Promise<DesktopState> {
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

/** Share the executable/version probe across manual and background checks so
 * a Settings recheck cannot race the post-session-start refresh. */
async function probeCopilotResolution(): Promise<{ resolution: CopilotResolution; sequence: number }> {
  if (copilotResolutionProbePromise) return copilotResolutionProbePromise
  const sequence = ++copilotResolutionProbeSequence
  const probe = resolveCopilotBinary().then((resolution) => ({ resolution, sequence }))
  copilotResolutionProbePromise = probe
  try {
    return await probe
  } finally {
    if (copilotResolutionProbePromise === probe) copilotResolutionProbePromise = null
  }
}

/** Re-resolve the executable without disturbing running processes. Copilot's
 * native updater may replace the on-disk CLI at session start; existing PTYs
 * keep their captured version while future sessions use the refreshed one. */
async function refreshCopilotResolutionIfChanged(): Promise<boolean> {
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

function scheduleCopilotResolutionRefresh(attempt = 0): void {
  const delayMs = COPILOT_RESOLUTION_REFRESH_DELAYS_MS[attempt]
  if (delayMs === undefined) return
  if (copilotResolutionRefreshTimer) clearTimeout(copilotResolutionRefreshTimer)
  copilotResolutionRefreshTimer = setTimeout(() => {
    copilotResolutionRefreshTimer = null
    void refreshCopilotResolutionIfChanged()
      .then((changed) => {
        if (!changed) scheduleCopilotResolutionRefresh(attempt + 1)
      })
      .catch((error) => {
        void writeAppLog(`Failed to refresh Copilot CLI version: ${String(error)}`).catch(() => {})
        scheduleCopilotResolutionRefresh(attempt + 1)
      })
  }, delayMs)
  copilotResolutionRefreshTimer.unref()
}

async function recheckCopilotCapabilities(): Promise<void> {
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

async function saveSettingsAtStartup(migrated: boolean): Promise<boolean> {
  if (!recordDesktopVersion(desktopConfig, app.getVersion()) && !migrated) return !configWritesBlocked
  if (configWritesBlocked) return false
  try {
    await persistConfig()
    return true
  } catch (error) {
    if (error instanceof FallbackDestinationChangedError || error instanceof WorkspaceSourceChangedError) {
      // A restore created or replaced desktop.json after recovery's last read and before fallback defaults
      // were published. Retain `configRecoveryHold`, and if the new file is valid JSON, reload and sanitize
      // it into memory; otherwise keep `configWritesBlocked = true` so the in-progress restore stays untouched.
      const lateSnapshot = await readDesktopConfigSnapshot(configPath()).catch(() => null)
      if (lateSnapshot && lateSnapshot.rawBytes !== null && !lateSnapshot.unparseable) {
        for (const message of lateSnapshot.migrations) void writeAppLog(message)
        useSettingsSnapshot(lateSnapshot, false)
        const reSanitized = sanitizeLegacyReviewerTabsInConfig(desktopConfig)
        setLegacyTabSanitizationUnflushed(reSanitized)
        syncWorkspaceState()
        if (configWritesBlocked) return false
        const versionChanged = recordDesktopVersion(desktopConfig, app.getVersion())
        if (!versionChanged && !reSanitized && lateSnapshot.migrations.length === 0) {
          return true
        }
        try {
          await persistConfig()
          return true
        } catch (saveError) {
          void writeAppLog(`Could not save restored settings at startup: ${String(saveError)}`).catch(() => {})
          return false
        }
      }
      return false
    }
    void writeAppLog(`Could not save the settings at startup; continuing with the ones that were read: ${String(error)}`).catch(() => {})
    return false
  }
}

async function loadDesktopConfigWithRecovery(
  onMigrated?: (message: string) => void,
  betweenReadAndRecovery?: () => Promise<void>,
  recoveryOperations?: RecoveryOperations,
): Promise<{ migrated: boolean; recovery: ConfigRecoveryOutcome }> {
  const file = configPath()
  const recoveryMarker = join(app.getPath('userData'), 'config-recovery.json')
  const markerExistedBeforeRead = await stat(recoveryMarker).then(
    () => true,
    (error) => (error as NodeJS.ErrnoException).code !== 'ENOENT',
  )
  let snapshot = await readDesktopConfigSnapshot(file)
  if (betweenReadAndRecovery) await betweenReadAndRecovery()
  let recovery = await resolveConfigRecovery(file, recoveryMarker, snapshot.unparseable, recoveryOperations)
  // Re-read desktop.json whenever the file changed (for example, a backup restore completed after an initial
  // partial/malformed or fallback read) or a pre-existing recovery hold lifted without preserving or blocking.
  for (let attempt = 0; attempt < 3 && !recovery.newlyPreserved && !recovery.writesBlocked; attempt++) {
    const latest = await readDesktopConfigSnapshot(file)
    if (sameSnapshotBytes(latest.rawBytes, snapshot.rawBytes) && !snapshot.unparseable && !(markerExistedBeforeRead && !recovery.hold)) {
      break
    }
    snapshot = latest
    if (!snapshot.unparseable) {
      break
    }
    recovery = await resolveConfigRecovery(file, recoveryMarker, true, recoveryOperations)
  }
  let fallbackCanCreateExclusively = false
  if (recovery.newlyPreserved) {
    const postPreserveSnapshot = await readDesktopConfigSnapshot(file)
    if (postPreserveSnapshot.rawBytes === null) {
      fallbackCanCreateExclusively = true
    } else if (!postPreserveSnapshot.unparseable) {
      snapshot = postPreserveSnapshot
      recovery = { hold: recovery.hold, writesBlocked: false, newlyPreserved: false }
    } else {
      const confirmSnapshot = await readDesktopConfigSnapshot(file)
      if (confirmSnapshot.rawBytes === null) {
        fallbackCanCreateExclusively = true
      } else if (!confirmSnapshot.unparseable) {
        snapshot = confirmSnapshot
        recovery = { hold: recovery.hold, writesBlocked: false, newlyPreserved: false }
      } else {
        // Keep `recovery.hold` and defer publishing defaults whenever an unparseable file remains at
        // `desktop.json` (whether recreated after a move or left in place by the copy fallback).
        recovery = { hold: recovery.hold, writesBlocked: true, newlyPreserved: false }
      }
    }
  } else if (snapshot.unparseable && !recovery.writesBlocked) {
    const finalSnapshot = await readDesktopConfigSnapshot(file)
    if (!finalSnapshot.unparseable) {
      snapshot = finalSnapshot
    } else {
      recovery = { ...recovery, writesBlocked: true }
    }
  }
  setPendingFallbackExclusiveCreate(fallbackCanCreateExclusively && !recovery.writesBlocked)
  for (const message of snapshot.migrations) onMigrated?.(message)
  useSettingsSnapshot(snapshot, recovery.writesBlocked)
  setConfigRecoveryHold(Boolean(recovery.hold))
  return { migrated: snapshot.migrations.length > 0, recovery }
}

/**
 * True only while the install or update command itself runs. The maintenance operation goes on after it, to find the new
 * program and open the selected workspace's sessions again, and those starts must be let through.
 */
export let copilotBeingReplaced = false

async function maintainCopilotCli(operation: 'install' | 'update'): Promise<void> {
  if (shuttingDown()) throw new Error('Desktop is closing.')
  if (copilotMaintenance.status === 'running') throw new Error('A Copilot CLI maintenance operation is already running')
  // Only Copilot's own sessions run the program being replaced; a Claude Code or Codex tab is no reason to refuse.
  const copilotTabs = tabsState.tabs.filter((tab) => managedTabs.has(tab.id) && (tab.cli ?? 'copilot') === 'copilot').length
  if (copilotTabs > 0) throw new Error('Close all running Copilot sessions before installing or updating the CLI')
  // A session that is being prepared, restarted or stopped is not in that list yet, or is about to be again.
  if (tabTransitionQueue.size > 0 || pendingSessionCreations > 0) throw new Error('A session is starting or stopping. Install or update the CLI when it has finished.')
  const current = state.resolution
  if (operation === 'update' && (!current || current.version === null)) {
    throw new Error('Copilot CLI is not installed; use Install first')
  }
  setCopilotMaintenance({
    status: 'running',
    operation,
    message: operation === 'install' ? 'Installing @github/copilot…' : 'Updating Copilot CLI…',
  })
  // Set in the same turn as the checks above, before the first await: a session admitted while usage is being flushed
  // would otherwise start, and the command below would then replace the program under it.
  copilotBeingReplaced = true
  try {
    let output: string
    try {
      await bestEffortUsage(usageService?.flush())
      output = operation === 'install'
        ? await installCopilotCli()
        : await updateCopilotCli(current!)
    } finally { copilotBeingReplaced = false }
    await bestEffortUsage(usageService?.collect())
    invalidateCopilotModelCatalog()
    void cliQuotaService?.invalidateCopilotContext()
    await retryResolution()
    if (!state.resolution || state.resolution.version === null) {
      throw new Error('The command completed, but Copilot CLI still could not be resolved')
    }
    setCopilotMaintenance({
      status: 'succeeded',
      operation,
      message: `${operation === 'install' ? 'Installed' : 'Updated'} Copilot CLI ${state.resolution.version}.${output ? ` ${output.slice(-500)}` : ''}`,
    })
  } catch (error) {
    setCopilotMaintenance({
      status: 'failed',
      operation,
      message: error instanceof Error ? error.message : String(error),
    })
    throw error
  }
}

async function refreshCopilotResources(environment?: NodeJS.ProcessEnv): Promise<void> {
  if (activeWorkspaceProfile(desktopConfig)?.wsl) throw new Error('Use Copilot extensions in the active WSL workspace.')
  if (!copilotCapabilities.plugins) throw new Error('This Copilot CLI version does not expose plugin management; update it first')
  const previousOutput = copilotResources.output
  setCopilotResources({ status: 'loading', output: copilotResources.output, message: 'Loading Copilot resources…' })
  try {
    const result = await runCopilotCommand(resolvedCopilot(), ['plugins', 'list', '--json'], {
      cwd: activeWorkspaceProfile(desktopConfig)?.path ?? undefined,
      env: environment ?? resourceCopilotEnvironment(),
    })
    const output = (result.stdout || result.stderr).trim().slice(0, 500_000)
    setCopilotResources({
      status: 'ready',
      output,
      message: output ? 'Resources discovered for the active workspace.' : 'No Copilot resources were reported.',
    })
  } catch (error) {
    setCopilotResources({
      status: 'error',
      output: previousOutput,
      message: error instanceof Error ? error.message : String(error),
    })
    throw error
  }
}

async function runCopilotResourceMutation(args: string[]): Promise<void> {
  if (activeWorkspaceProfile(desktopConfig)?.wsl) throw new Error('Use Copilot extensions in the active WSL workspace.')
  const environment = resourceCopilotEnvironment()
  await runCopilotCommand(resolvedCopilot(), args, {
    cwd: activeWorkspaceProfile(desktopConfig)?.path ?? undefined,
    timeout: 2 * 60_000,
    env: environment,
  })
  try {
    await refreshCopilotResources(environment)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    setCopilotResources({
      ...copilotResources,
      status: 'error',
      message: `The change succeeded, but resources could not be refreshed: ${message}`,
    })
    void writeAppLog(`Copilot resource mutation succeeded but refresh failed: ${message}`).catch(() => {})
  }
}

function createWindow(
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
    if (desktopConfig.activeProfileId) gitService?.requestRefresh(desktopConfig.activeProfileId)
  })
  // A hidden window (tray mode) or a minimized one must not keep running git.
  window.on('hide', () => {
    recomputeGitPause()
    cliQuotaService?.noteWindowVisibility(false)
  })
  installGitShortcut(window)
  window.on('minimize', () => {
    recomputeGitPause()
    cliQuotaService?.noteWindowVisibility(false)
  })
  window.on('show', () => {
    recomputeGitPause()
    cliQuotaService?.noteWindowVisibility(true)
  })
  window.on('restore', () => {
    recomputeGitPause()
    cliQuotaService?.noteWindowVisibility(true)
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

function registerToolTabIpc(): void {
  ipcMain.handle('desktop:tools-state', (event, width: unknown) => {
    assertTrustedIpcSender(event)
    const actor = panelActor(event)
    const initialWidth = typeof width === 'number' ? width : undefined
    if (actor) projectTools().showDocument(actor.profileId, initialWidth)
    else projectTools().showProject(desktopConfig.activeProfileId, initialWidth)
    return projectTools().panelState(actor)
  })
  ipcMain.handle('desktop:tools-action', async (event, profileId: unknown, action: unknown) => {
    assertTrustedIpcSender(event)
    const windowed = toolWindows.forSender(event.sender)
    if (typeof profileId !== 'string' || !action || typeof action !== 'object' || typeof (action as { type?: unknown }).type !== 'string') throw new Error('Invalid tools request')
    if (windowed) {
      // A tab's own window returns, renames or closes that tab only.
      const request = action as { type: string; id?: unknown }
      if (profileId !== windowed.profileId || request.id !== windowed.tabId) throw new Error('This window can only change its own tab')
      if (request.type === 'return') { await projectTools().returnToolToPanel(profileId, windowed.tabId); return null }
      const { expectedOwnerId: _ignored, ...own } = action as ToolsAction
      await projectTools().action(profileId, own as ToolsAction, toolWindowActor(windowed.tabId))
      return null
    }
    const actor = panelActor(event, profileId)
    await projectTools().action(profileId, action as ToolsAction, actor)
    return projectTools().panelState(panelActor(event, profileId))
  })
  ipcMain.handle('desktop:tool-window-state', (event) => {
    assertTrustedIpcSender(event)
    return toolWindowState(event.sender)
  })
  ipcMain.handle('desktop:tool-prompt-insert', (event, input: unknown) => {
    assertTrustedIpcSender(event)
    const entry = toolWindows.forSender(event.sender)
    const request = input as Partial<ToolPromptInsert> | null
    if (!entry || (!isTerminalKind(entry.kind) && entry.kind !== 'git') || !request || !isSessionTabId(request.tabId)
      || typeof request.text !== 'string' || !request.text.trim() || request.text.length > 12_000
      || (entry.kind === 'git' ? (typeof request.repoId !== 'string' || !/^repo-[1-9]\d{0,8}$/.test(request.repoId)) : request.repoId !== undefined)
      || (request.resolve !== undefined && (request.resolve !== true || entry.kind !== 'git'))) throw new Error('Invalid tool prompt request')
    return insertToolPrompt(entry, request as ToolPromptInsert)
  })
  ipcMain.handle('desktop:tool-prompt-accept', (event, id: unknown, tabId: unknown) => {
    assertTrustedIpcSender(event)
    const request = typeof id === 'string' ? pendingToolPrompts.get(id) : undefined
    return Boolean(request && request.sender === event.sender && request.tabId === tabId && request.accept())
  })
  ipcMain.handle('desktop:tool-window-flushed', (event, requestId: unknown) => {
    assertTrustedIpcSender(event)
    const pending = typeof requestId === 'string' ? pendingToolFlushes.get(requestId) : undefined
    if (pending?.sender === event.sender) pending.accept()
  })
  ipcMain.handle('desktop:tool-terminal-handoff', (event, profileId: unknown, tabId: unknown, frames: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof profileId !== 'string' || typeof tabId !== 'string') throw new Error('Invalid terminal scrollback request')
    projectTools().setTerminalHandoff(profileId, tabId, frames, event.sender.id)
  })
  ipcMain.handle('desktop:tool-terminal-handoff-read', (event, profileId: unknown, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof profileId !== 'string' || typeof tabId !== 'string') throw new Error('Invalid terminal scrollback request')
    return projectTools().takeTerminalHandoff(profileId, tabId, event.sender.id)
  })
  ipcMain.handle('desktop:git-drafts', (event, profileId: unknown, tabId: unknown, drafts: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof profileId !== 'string' || typeof tabId !== 'string') throw new Error('Invalid Git tab')
    projectTools().setGitDrafts(profileId, tabId, drafts, event.sender.id)
  })
  ipcMain.handle('desktop:git-drafts-read', (event, profileId: unknown, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof profileId !== 'string' || typeof tabId !== 'string') throw new Error('Invalid Git tab')
    return projectTools().gitDraftsFor(profileId, tabId, event.sender.id)
  })
  ipcMain.handle('desktop:tool-terminal', (event, profileId: unknown, request: unknown) => {
    assertTrustedIpcSender(event)
    const windowed = toolWindows.forSender(event.sender)
    if (windowed) {
      if (!isTerminalKind(windowed.kind) || profileId !== windowed.profileId) throw new Error('Terminal does not belong to this window')
      return projectTools().terminalAction(windowed.profileId, request, toolWindowActor(windowed.tabId))
    }
    const actor = panelActor(event, profileId)
    if (typeof profileId !== 'string' || (!actor && profileId !== desktopConfig.activeProfileId && !['read', 'resize'].includes(String((request as { action?: unknown } | null)?.action)))) throw new Error('Terminal controls belong to the current project in the main window')
    return projectTools().terminalAction(profileId, request, actor)
  })
  ipcMain.handle('desktop:myterminal', async (event, profileId: unknown, method: unknown, args: unknown) => {
    assertTrustedIpcSender(event)
    const windowed = toolWindows.forSender(event.sender)
    if (windowed) {
      if (!isTerminalKind(windowed.kind) || profileId !== windowed.profileId || typeof method !== 'string' || !Array.isArray(args)) throw new Error('Terminal features belong to this window\'s terminal')
      return projectTools().terminalFeature(windowed.profileId, method, args, windowed.tabId, windowed.window)
    }
    const actor = panelActor(event, profileId)
    if (typeof profileId !== 'string' || (!actor && profileId !== desktopConfig.activeProfileId) || typeof method !== 'string' || !Array.isArray(args)) throw new Error('Terminal features belong to the current project')
    const result = await projectTools().terminalFeature(profileId, method, args, undefined, BrowserWindow.fromWebContents(event.sender), actor)
    return method === 'sessions:connectTemporary' ? projectTools().panelState(panelActor(event, profileId)) : result
  })
  ipcMain.handle('desktop:myterminal-drop', (event, profileId: unknown, paths: unknown) => {
    assertTrustedIpcSender(event)
    const windowed = toolWindows.forSender(event.sender)
    if ((windowed ? !isTerminalKind(windowed.kind) || profileId !== windowed.profileId : (!panelActor(event, profileId) && profileId !== desktopConfig.activeProfileId)) || typeof profileId !== 'string' || !Array.isArray(paths) || paths.length > 1000 || !paths.every(path => typeof path === 'string')) throw new Error('Invalid terminal file drop')
    projectTools().terminalDrop(profileId, paths)
  })
}
registerToolTabIpc()

function registerBrowserIpc(): void {
  ipcMain.handle('desktop:browser-show-main', async (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || event.sender !== sessionWindows.get(tabId)?.webContents && event.sender !== mainWindow?.webContents) throw new Error('Session window mismatch')
    const tab = tabsState.tabs.find(tab => tab.id === tabId); if (!tab) throw new Error('Session closed')
    if (tab.tempReviewer) throw new Error('Temporary reviewer sessions do not have a tools panel or browser')
    if (tab.reviewer) throw new Error('Sandboxed PR review sessions do not have a tools panel or browser')
    if (projectTools().showSessionWindow(tab.id)) return
    if (multipleDocuments) {
      const actor = panelActor(event, tab.workspaceProfileId)
      if (!actor || actor.sessionId !== tabId) throw new Error('Open the browser from its session window.')
      const page = projectTools().panelState(actor).projects[0]?.tabs.find(entry => entry.kind === 'browser')
      await projectTools().action(actor.profileId, page ? { type: 'select', id: page.id } : { type: 'add', kind: 'browser' }, actor)
      return
    }
    await activateProfile(tab.workspaceProfileId)
    lastDockedToolSession.set(tab.workspaceProfileId, tab.id)
    selectSessionInMain(tab.id)
    // The session's page is in its own window: bring that window forward instead of opening another page.
    if (projectTools().showSessionWindow(tab.id)) return
    await projectTools().action(tab.workspaceProfileId, { type: 'add', kind: 'browser' })
    if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus() }
  })

  ipcMain.handle('desktop:browser-open', (event, tabId: unknown) => browserForSender(event, tabId).snapshot)
  ipcMain.handle('desktop:browser-state', (event, tabId: unknown) => {
    const state = browserForSender(event, tabId).snapshot
    // Only the panel's own session's recording; never part of what a CLI reads.
    try { state.recording = projectTools().recordingState(tabId as string) } catch { /* The tab is closing. */ }
    return state
  })
  ipcMain.handle('desktop:browser-record-start', (event, tabId: unknown, options: unknown) => {
    const id = recordingTab(event, tabId)
    const { includeText, labels } = (options ?? {}) as { includeText?: unknown; labels?: unknown }
    return projectTools().startRecording(id, { includeText: recordingFlag(includeText), labels: recordingFlag(labels) })
  })
  ipcMain.handle('desktop:browser-record-pause', (event, tabId: unknown, pause: unknown) => projectTools().pauseRecording(recordingTab(event, tabId), recordingFlag(pause)))
  ipcMain.handle('desktop:browser-record-stop', (event, tabId: unknown) => projectTools().stopRecording(recordingTab(event, tabId)))
  ipcMain.handle('desktop:browser-record-review', (event, tabId: unknown, id: unknown, labels: unknown) =>
    projectTools().reviewRecording(recordingTab(event, tabId), recordingId(id), recordingFlag(labels)))
  ipcMain.handle('desktop:browser-record-rename', (event, tabId: unknown, id: unknown, name: unknown) => {
    if (typeof name !== 'string' || name.length > 500) throw new Error('Invalid recording name')
    projectTools().renameRecording(recordingTab(event, tabId), recordingId(id), name)
  })
  // Add to prompt: the target session is checked before the text is inserted, and again before its CLI may read the recording.
  ipcMain.handle('desktop:browser-record-prompt', (event, tabId: unknown, id: unknown, target: unknown, labels: unknown) =>
    projectTools().recordingPromptFor(recordingTab(event, tabId), recordingId(id), target, recordingFlag(labels)))
  ipcMain.handle('desktop:browser-record-share', (event, tabId: unknown, id: unknown, target: unknown, labels: unknown) => {
    projectTools().shareRecording(recordingTab(event, tabId), recordingId(id), target, recordingFlag(labels))
  })
  ipcMain.handle('desktop:browser-record-save', async (event, tabId: unknown, id: unknown, labels: unknown) => {
    const { name, json } = projectTools().recordingJson(recordingTab(event, tabId), recordingId(id), recordingFlag(labels))
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner || owner.isDestroyed()) throw new Error('Browser window has closed')
    return saveBrowserRecording(owner, name, json)
  })
  ipcMain.handle('desktop:browser-record-close', (event, tabId: unknown, id: unknown, discard: unknown) => {
    projectTools().closeRecordingReview(recordingTab(event, tabId), recordingId(id), recordingFlag(discard))
  })
  ipcMain.handle('desktop:browser-navigate', (event, tabId: unknown, url: unknown) => {
    const browser = browserForSender(event, tabId)
    if (typeof url !== 'string' || url.length > 8192) throw new Error('Invalid browser URL')
    return browser.navigate(url)
  })
  ipcMain.handle('desktop:browser-action', (event, tabId: unknown, action: unknown) => {
    const browser = browserForSender(event, tabId)
    if (typeof action !== 'string') throw new Error('Invalid browser action')
    return browser.action(action)
  })
  ipcMain.handle('desktop:browser-pick', (event, tabId: unknown) => browserForSender(event, tabId).pickElement())
  ipcMain.handle('desktop:browser-pick-many', async (event, tabId: unknown) => {
    const browser = browserForSender(event, tabId)
    await browser.pickElement(text => { if (!event.sender.isDestroyed()) event.sender.send('desktop:browser-picked', tabId, text) })
  })
  ipcMain.handle('desktop:browser-dialog', (event, tabId: unknown, accept: unknown, pageId?: unknown) => {
    const browser = browserForSender(event, tabId)
    if (typeof accept !== 'boolean' || (pageId !== undefined && typeof pageId !== 'number')) throw new Error('Invalid dialog answer')
    return browser.answerDialog(accept, pageId)
  })
  ipcMain.handle('desktop:browser-screenshot', (event, tabId: unknown) => browserForSender(event, tabId).screenshotToClipboard())
  ipcMain.handle('desktop:browser-find', (event, tabId: unknown, text: unknown, forward: unknown, next: unknown) => {
    const browser = browserForSender(event, tabId)
    if (typeof text !== 'string' || text.length > 500 || typeof forward !== 'boolean' || typeof next !== 'boolean') throw new Error('Invalid find request')
    return browser.find(text, forward, next)
  })
  ipcMain.handle('desktop:browser-find-stop', (event, tabId: unknown) => browserForSender(event, tabId).stopFind())
  ipcMain.handle('desktop:browser-pick-cancel', (event, tabId: unknown) => { browserForSender(event, tabId).cancelPick() })
  ipcMain.handle('desktop:browser-export', async (event, tabId: unknown, kind: unknown) => {
    const browser = browserForSender(event, tabId)
    if (kind !== 'console' && kind !== 'network') throw new Error('Invalid browser export')
    // One copy of the state: `snapshot` copies all of it each time it is read, and this used to read it once per entry.
    const captured = browser.snapshot
    const data = JSON.stringify(captured[kind].filter(entry => entry.pageId === captured.activePageId), null, 2)
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner || owner.isDestroyed()) throw new Error('Browser window has closed')
    const result = await dialog.showSaveDialog(owner, { title: `Save captured ${kind} log`,
      defaultPath: `browser-${kind}-${new Date().toISOString().replaceAll(':', '-')}.json`,
      filters: [{ name: 'JSON log', extensions: ['json'] }] })
    if (!result.canceled && result.filePath) await writeFileAtomic(result.filePath, data)
  })
  ipcMain.handle('desktop:browser-bounds', (event, tabId: unknown, bounds: unknown) => {
    assertTrustedIpcSender(event)
    if (event.sender !== mainWindow?.webContents || typeof tabId !== 'string') throw new Error('Invalid browser owner')
    if (bounds !== null && (!bounds || typeof bounds !== 'object' || !['x', 'y', 'width', 'height'].every(key => typeof (bounds as Record<string, unknown>)[key] === 'number' && Number.isFinite((bounds as Record<string, number>)[key]) && (bounds as Record<string, number>)[key]! >= 0 && (bounds as Record<string, number>)[key]! <= 20000))) throw new Error('Invalid browser bounds')
    projectTools().bounds(tabId, bounds as import('./browser-debug-types.js').BrowserBounds | null)
  })
}
registerBrowserIpc()

function registerDesktopStateIpc(): void {
  ipcMain.handle('desktop:get-state', (event) => {
    assertTrustedIpcSender(event)
    return snapshot(sessionWindowId(event.sender))
  })
}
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

function registerSessionWindowIpc(): void {
  ipcMain.handle('desktop:new-session-from-window', event => {
    assertTrustedIpcSender(event)
    const id = sessionWindowId(event.sender)
    if (!multipleDocuments || !id || shuttingDown()) return
    if (activeWorkspaceRegularTabId() !== id) selectSessionInMain(id, false)
    requestNewSession(false)
  })
  ipcMain.handle('desktop:pop-out-tab', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId)) throw new Error('Invalid session tab')
    assertSessionCommandSender(event, tabId)
    popOutSessionTab(tabId)
    return snapshot()
  })
  ipcMain.handle('desktop:dock-tab', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId)) throw new Error('Invalid session tab')
    assertSessionCommandSender(event, tabId)
    return dockSessionTab(tabId)
  })
}
registerSessionWindowIpc()

function startLinuxDesktopControl(): void {
  const controller = new LinuxDesktopControl({
    sessionRefusal: desktopSessionRefusal, changed: broadcastState, locked: () => desktopScreenLocked,
    log: message => { void writeAppLog(message).catch(() => {}) },
  })
  desktopControl = controller
  powerMonitor.on('lock-screen', () => { desktopScreenLocked = true; void controller.disableAll('Screen locked.') })
  powerMonitor.on('unlock-screen', () => { desktopScreenLocked = false })
  powerMonitor.on('suspend', () => { void controller.disableAll('Computer suspended.') })
}

async function startDesktopControl(): Promise<void> {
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

function registerDesktopControlIpc(): void {
  ipcMain.handle('desktop:codex-terminal-access', async (event, id: unknown, enabled: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(id) || typeof enabled !== 'boolean') throw new Error('Invalid terminal access request')
    const owner = terminalWindow(id)
    const session = managedTabs.get(id)?.session
    const validate = (): void => {
      assertTrustedIpcSender(event)
      if (!owner || owner.isDestroyed() || owner !== terminalWindow(id) || event.sender !== owner.webContents
        || !session || managedTabs.get(id)?.session !== session) throw new Error('Invalid terminal access target')
    }
    validate()
    if (terminalPrompts.has(id)) throw new Error('Terminal access confirmation already open.')
    terminalPrompts.add(id)
    try {
      await projectTools().setCodexTerminalAccess(id, enabled, async () => {
        const tab = tabsState.tabs.find(t => t.id === id)!
        const { response } = await dialog.showMessageBox(owner!, {
          type: 'warning', buttons: ['Cancel', 'Allow terminal'], defaultId: 0, cancelId: 0,
          ...(tab.wslDistro ? {
            message: `Allow Codex in “${tab.title}” to control its WSL terminals in ${tab.wslDistro}?`,
            detail: `Codex can read output, interrupt programs and run commands as your Linux user, outside its sandbox and approval prompts, in ${tab.wslDistro} terminals owned by this session. Other processes of this session can use the same connection. Using /clear, /resume or /permissions in Codex does not revoke access. Use Revoke terminal or end the session process.`,
          } : {
            message: `Allow Codex in “${tab.title}” to control its local terminals?`,
            detail: 'Codex can read output, interrupt programs and run commands outside its sandbox and approval prompts in local terminals owned by this session. Changing /permissions does not revoke access. Use Revoke terminal or end the session process.',
          }),
        })
        if (response !== 1) return false
        validate()
        return true
      })
      broadcastState()
    } finally {
      terminalPrompts.delete(id)
    }
  })

  ipcMain.handle('desktop:desktop-control-set', async (event, tabId: unknown, enabled: unknown) => {
    const id = desktopControlTab(event, tabId)
    if (typeof enabled !== 'boolean') throw new Error('Invalid desktop control state')
    try {
      if (enabled) await desktopControl!.enable(id)
      else await desktopControl!.disable(id)
    } catch (error) {
      if (error instanceof DesktopControlError) throw new Error(error.message)
      throw error
    }
    broadcastState()
    return snapshot(sessionWindowId(event.sender))
  })
  ipcMain.handle('desktop:desktop-control-resume', (event, tabId: unknown) => {
    desktopControl!.resume(desktopControlTab(event, tabId))
    return snapshot(sessionWindowId(event.sender))
  })
  ipcMain.handle('desktop:desktop-control-pause', (event, tabId: unknown) => {
    const id = desktopControlTab(event, tabId)
    if (!(desktopControl instanceof LinuxDesktopControl)) throw new Error('No virtual display.')
    desktopControl.pause(id)
    return snapshot(sessionWindowId(event.sender))
  })
  ipcMain.handle('desktop:desktop-control-preview', (event, tabId: unknown, frame: unknown) => {
    const id = desktopControlTab(event, tabId)
    if (event.sender !== mainWindow?.webContents && sessionWindows.get(id)?.webContents !== event.sender) throw new Error('Invalid display owner.')
    if (!(desktopControl instanceof LinuxDesktopControl) || typeof frame !== 'string') return null
    return desktopControl.preview(id, frame)
  })
  ipcMain.handle('desktop:desktop-control-revoke', (event, tabId: unknown, key: unknown) => {
    const id = desktopControlTab(event, tabId)
    if (typeof key !== 'string' || key.length > 2048) throw new Error('Invalid app')
    if (!(desktopControl instanceof DesktopControl)) throw new Error('No physical desktop.')
    desktopControl.revoke(id, key)
    return snapshot(sessionWindowId(event.sender))
  })
  ipcMain.handle('desktop:desktop-control-full-screen', (event, tabId: unknown, allowed: unknown) => {
    const id = desktopControlTab(event, tabId)
    if (tabsState.tabs.find(tab => tab.id === id)?.wslDistro) throw new Error('WSL can capture application windows only.')
    if (typeof allowed !== 'boolean') throw new Error('Invalid full-screen choice')
    if (!(desktopControl instanceof DesktopControl)) throw new Error('No physical desktop.')
    desktopControl.setFullScreen(id, allowed)
    return snapshot(sessionWindowId(event.sender))
  })
}
registerDesktopControlIpc()

function registerWorkspaceIpc(): void {
  ipcMain.handle('desktop:sidebar-view-changed', (event, view: unknown) => {
    // The renderer also reports this on mount. It only mirrors the sidebar's selection in the native menu.
    assertTrustedIpcSender(event, true)
    const { group, order } = (view ?? {}) as Partial<Record<keyof SidebarView, unknown>>
    if ((group !== 'workspace' && group !== 'list') || (order !== 'manual' && order !== 'last-updated')) throw new Error('Invalid sidebar view')
    sidebarView = { group, order }
    refreshMenus()
  })
  ipcMain.handle('desktop:select-workspace', (event) => {
    assertTrustedIpcSender(event)
    return selectWorkspace()
  })
  ipcMain.handle('desktop:wsl-distributions', event => {
    assertMainWindowSender(event)
    return listWslDistributions()
  })
  ipcMain.handle('desktop:wsl-tool-preferences', async (event, distro: unknown) => {
    assertMainWindowSender(event)
    if (!validDistribution(distro)) throw new Error('Choose a WSL distribution.')
    await checkDistribution(distro)
    assertMainWindowSender(event)
    return wsl.tools.read(distro)
  })
  ipcMain.handle('desktop:wsl-save-tool-paths', async (event, distro: unknown, directories: unknown) => {
    assertMainWindowSender(event)
    if (!validDistribution(distro)) throw new Error('Choose a WSL distribution.')
    const check = async () => {
      await checkDistribution(distro)
      assertMainWindowSender(event)
      if (shuttingDown() || configWritesBlocked) throw new Error('Desktop cannot save Linux tool paths right now.')
    }
    await check()
    return wsl.tools.save(distro, directories, async paths => {
      const answer = await dialog.showMessageBox(mainWindow!, {
        type: 'warning', title: 'Linux tools', message: `Trust these tool directories in ${distro.name}?`,
        detail: 'Desktop will look here first for programs used by all workspaces, sessions, helpers and background checks in this distribution. Only add directories you trust.\n\n'
          + paths.join('\n'),
        buttons: ['Cancel', 'Trust and save'], cancelId: 0, defaultId: 0,
      })
      if (answer.response !== 1) throw new Error('Linux tool paths were not changed.')
      assertMainWindowSender(event)
      await checkWslToolDirectories(distro, paths)
    }, check)
  })
  ipcMain.handle('desktop:wsl-inspect-tools', (event, distro: unknown) => {
    assertMainWindowSender(event)
    return wsl.inspectTools(distro)
  })
  ipcMain.handle('desktop:wsl-recheck-cli', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    const tab = tabsState.tabs.find(t => t.id === tabId)
    if (!tab?.wslDistro || !ownsSessionTerminal(event, tab.id) || (tab.status !== 'running' && tab.status !== 'approval-needed')
      || !wslVersions.view(tab.id, desktopConfig.profiles.find(p => p.id === tab.workspaceProfileId)?.wsl, tab.cli ?? 'copilot')) {
      throw new Error('Recheck from the running WSL tab.')
    }
    return wslVersions.recheck(tab.id)
  })
  ipcMain.handle('desktop:wsl-browse', (event, distro: unknown, path: unknown) => {
    assertMainWindowSender(event)
    return wsl.browse(distro, path)
  })
  ipcMain.handle('desktop:wsl-open', async (event, distro: unknown, path: unknown) => {
    assertMainWindowSender(event)
    if (typeof path !== 'string') throw new Error('Enter a Linux folder.')
    const { target } = await wsl.browse(distro, path)
    assertMainWindowSender(event)
    if (shuttingDown() || configWritesBlocked) throw new Error('Desktop cannot add a workspace right now.')
    const profile = activateWorkspace(target, { manualSessionStart: true })
    return openSelectedProfile(profile.id)
  })

  ipcMain.handle('desktop:create-general-workspace', (event, name: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof name !== 'string') throw new Error('Invalid workspace name')
    return createGeneralWorkspace(name)
  })
  ipcMain.handle('desktop:activate-profile', (event, profileId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof profileId !== 'string') throw new Error('Invalid workspace profile')
    if (multipleDocuments && tabsState.activeTabId && tabsState.tabs.some(tab => tab.id === tabsState.activeTabId && tab.workspaceProfileId === profileId)) {
      openDocument(tabsState.activeTabId)
    }
    return openSelectedProfile(profileId)
  })
  ipcMain.handle('desktop:remove-profile', async (event, profileId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof profileId !== 'string') throw new Error('Invalid workspace profile')
    await removeWorkspace(profileId)
    return snapshot()
  })
}
registerWorkspaceIpc()

function registerSessionCreateIpc(): void {
  ipcMain.handle('desktop:create-tab', (event, resumeMode: unknown, profileId: unknown, title: unknown, options: unknown) => {
    assertTrustedIpcSender(event)
    const override = isResumeMode(resumeMode) ? resumeMode : null
    const sessionTitle = newSessionTitle(title)
    const choices = newSessionOptions(options)
    if (profileId !== undefined && typeof profileId !== 'string') throw new Error('Invalid workspace profile')
    const profile = profileId === undefined ? activeWorkspaceProfile(desktopConfig) : desktopConfig.profiles.find((candidate) => candidate.id === profileId)
    if (profileId !== undefined && !profile) throw new Error('The selected workspace profile no longer exists')
    if (profile?.wsl && (choices.worktree === true || choices.worktreePath !== undefined)) {
      if (override !== 'new') throw new Error('A WSL worktree session is always a new session.')
      return startWslWorktreeSession(event, profile, sessionTitle, choices)
    }
    return createSessionTab(withSessionChoices(profile ?? null, choices), override, null, [], null, sessionTitle, dialogChoices(choices))
  })
  ipcMain.handle('desktop:list-session-clis', (event, profileId: unknown) => {
    assertTrustedIpcSender(event)
    if (profileId !== undefined) {
      const profile = desktopConfig.profiles.find(p => p.id === profileId)
      if (!profile) throw new Error('The selected workspace is unavailable.')
      if (profile.wsl) {
        assertMainWindowSender(event)
        return wsl.forProfile(profile.id).call({ op: 'clis' })
      }
    }
    return listSessionClis()
  })
  ipcMain.handle('desktop:list-session-worktrees', async (event, profileId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof profileId !== 'string') throw new Error('Invalid workspace profile')
    const profile = desktopConfig.profiles.find((candidate) => candidate.id === profileId)
    if (!profile) throw new Error('The selected workspace profile no longer exists')
    if (profile.wsl) {
      assertMainWindowSender(event)
      // Read in Linux from the files Git keeps, with no Git run. What comes back is checked again before it is shown.
      return wslWorktreeList(await wsl.forProfile(profile.id).call({ op: 'worktrees' }), profile.wsl.root)
    }
    return (await listLinkedWorktrees(profile.path)).map(({ root, name, branch }): SessionWorktreeInfo => ({ path: root, name, branch }))
  })
  ipcMain.handle('desktop:create-tab-with-attachments', (event, title: unknown, options: unknown) => {
    assertTrustedIpcSender(event)
    return createSessionWithAttachments(newSessionTitle(title), newSessionOptions(options))
  })
  ipcMain.handle('desktop:fan-out', (event, profileId: unknown, label: unknown, count: unknown, request?: WslFanOutRequest) => {
    assertTrustedIpcSender(event)
    if (typeof profileId !== 'string') throw new Error('Invalid workspace profile')
    const profile = desktopConfig.profiles.find((candidate) => candidate.id === profileId)
    if (!profile) throw new Error('The selected workspace profile no longer exists')
    if (typeof label !== 'string' || label.trim().length === 0 || label.length > 120) throw new Error('Invalid fan-out label')
    if (typeof count !== 'number') throw new Error('Invalid session count')
    return fanOutSessions(event, profile, label.trim(), count, request)
  })
  ipcMain.handle('desktop:stop-wsl-fan-out', (event, runId: unknown) => {
    assertMainWindowSender(event)
    if (activeWslFanOut && activeWslFanOut.runId === runId) activeWslFanOut.stopped = true
  })
  ipcMain.handle('desktop:paste-wsl-fan-out', (event, runId: unknown, tabId: unknown, prompt: unknown): WslFanOutPaste => {
    assertMainWindowSender(event)
    if (!isSessionTabId(tabId) || typeof runId !== 'string' || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 4000) return 'skipped'
    const session = managedTabs.get(tabId)?.session
    if (!session || !session.acceptsInput || session.status === 'crashed' || session.status === 'completed') return 'gone'
    if (wslFanOutPastes.get(session) !== runId) return 'skipped'
    if (!multipleDocuments && sessionWindows.has(tabId)) return 'elsewhere'
    if (multipleDocuments && !sessionWindows.has(tabId)) return 'gone'
    if (quoteTrust.get(session)?.blocked()) return 'waiting'
    if (heldInput.has(tabId) || !promptDrafts.get(tabId)?.empty) return 'skipped'
    // The current composer also recognizes narrow Copilot prompts. Never trust a footer in scrollback.
    if (!wslPromptReady(tabId, session, 'paste')) return 'waiting'
    wslFanOutPastes.delete(session)
    writePromptPaste(tabId, session, taskPasteSequence(prompt))
    return 'pasted'
  })
}
registerSessionCreateIpc()

function registerSessionTabIpc(): void {
  ipcMain.handle('desktop:activate-tab', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string') throw new Error('Invalid session tab')
    return activateSessionTab(tabId)
  })
  ipcMain.handle('desktop:document-peek', (event, tabId: unknown, action: unknown) => {
    assertTrustedIpcSender(event)
    if (!multipleDocuments || typeof tabId !== 'string' || (action !== 'show' && action !== 'hide' && action !== 'focus' && action !== 'blur')) {
      throw new Error('Invalid document peek')
    }
    const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
    const id = sessionWindowId(event.sender)
    if (!tab?.tempReviewer || !ownsSessionTerminal(event, tabId)
      || (!id && tab.workspaceProfileId !== desktopConfig.activeProfileId)) throw new Error('Reviewer unavailable in this window')
    updateWindowPeek(id, tabId, action)
  })
  ipcMain.handle('desktop:focused-peek-tab', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (multipleDocuments || event.sender !== mainWindow?.webContents) return
    if (tabId !== null && typeof tabId !== 'string') throw new Error('Invalid peek tab')
    const next = typeof tabId === 'string' && tabsState.tabs.some((tab) => (
      tab.id === tabId && Boolean(tab.tempReviewer) && tab.workspaceProfileId === desktopConfig.activeProfileId
    )) ? tabId : null
    if (focusedPeekTabId === next) return
    setFocusedPeekTabId(next)
    refreshMenus()
  })
  ipcMain.handle('desktop:navigate-session', (event, direction: unknown) => {
    assertTrustedIpcSender(event)
    if (event.sender !== mainWindow?.webContents || (direction !== 'back' && direction !== 'forward')) {
      throw new Error('Invalid session navigation request')
    }
    const tabId = sessionNavigation.move(direction, navigableSessionIds())
    return tabId === null ? snapshot() : activateSessionTab(tabId)
  })
  ipcMain.handle('desktop:rename-from-history', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId) || !ownsSessionTerminal(event, tabId)) throw new Error('Invalid session title request')
    return renameFromHistory(event, tabId)
  })
  ipcMain.handle('desktop:rename-tab', (event, tabId: unknown, title: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || typeof title !== 'string') throw new Error('Invalid session title')
    return renameSessionTab(tabId, title)
  })

  ipcMain.handle('desktop:close-tab', async (event, tabId: unknown, summaryToken: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string') throw new Error('Invalid session tab')
    assertSessionCommandSender(event, tabId)
    if (summaryToken !== undefined && (!canManageCloseSummary(event, tabId) || !isForkSessionId(summaryToken))) {
      throw new Error('Invalid session summary preview')
    }
    try {
      return await closeByUser(tabId, {
        sender: event.sender,
        ...(typeof summaryToken === 'string' ? { summaryToken } : {}),
      })
    } catch (error) {
      if (error instanceof Error && error.message === CLOSE_SUMMARY_SAVE_FAILED && event.sender.isDestroyed() && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('desktop:tool-window-notice', error.message)
      }
      throw error
    }
  })
  ipcMain.handle('desktop:prepare-close-summary', (event, tabId: unknown, requestId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || !isForkSessionId(requestId) || !canManageCloseSummary(event, tabId)) throw new Error('Invalid session summary request')
    return prepareCloseSummary(event.sender, tabId, requestId)
  })
  ipcMain.handle('desktop:cancel-close-summary', (event, requestId: unknown) => {
    assertTrustedIpcSender(event)
    const allowedSender = event.sender === mainWindow?.webContents || (multipleDocuments && sessionWindowId(event.sender) !== undefined)
    if (!allowedSender || !isForkSessionId(requestId)) throw new Error('Invalid session summary request')
    const request = closeSummaryRequests.get(event.sender)
    if (request?.requestId === requestId) cancelCloseSummary(request)
  })
  ipcMain.handle('desktop:list-session-history', (event) => {
    assertTrustedIpcSender(event)
    return listSessionHistory()
  })

  ipcMain.handle('desktop:reopen-session', event => {
    assertTrustedIpcSender(event)
    if (event.sender === mainWindow?.webContents) return reopenLastClosedSession()
    if (multipleDocuments && sessionWindowId(event.sender)) return requestReopenInMain()
    throw new Error('Sessions belong to the main window')
  })
  ipcMain.handle('desktop:list-desktop-sessions', (event, filter: unknown) => {
    assertTrustedIpcSender(event)
    if (event.sender !== mainWindow?.webContents) throw new Error('Sessions belong to the main window')
    return listDesktopSessions(filter)
  })

  ipcMain.handle('desktop:preview-agent-switch', (event, tabId: unknown) => {
    transferWindow(event)
    if (!isSessionTabId(tabId)) throw new Error('Invalid session tab')
    return previewAgentSwitch(tabId)
  })
  ipcMain.handle('desktop:cancel-agent-switch', (event, token: unknown) => {
    transferWindow(event)
    if (agentSwitchReview?.token === token) agentSwitchReview = undefined
  })
  ipcMain.handle('desktop:switch-session-agent', (event, token: unknown, cli: unknown, title: unknown) => {
    transferWindow(event)
    const review = agentSwitchReview
    if (!review || review.token !== token) throw new Error(staleSwitch)
    const destination = SESSION_CLIS.find(candidate => candidate === cli)
    if (!destination || !review.destinations.has(destination)) throw new Error('Choose a different available CLI.')
    if (typeof title !== 'string' || !title || newSessionTitle(title) !== title || cleanTransferText(title) !== title
      || /[\n\t]/.test(title)) throw new Error('Enter a single-line session name.')
    agentSwitchReview = undefined
    const { profile, tab } = switchSource(review.tabId)
    const releasePath = profile.wsl && wsl.reservations.reserve(profile.wsl.guid, tab.wslWorktree?.path ?? profile.wsl.root)
    const launch = worktreeCleanupQueue.then(async () => {
      setPendingSessionCreations(pendingSessionCreations + 1)
      try {
        return await switchSessionAgent(event, review, destination, title)
      } catch (error) {
        if (error instanceof OtherCliSettingsError) throw error
        if (latestSwitchRequest === review.request && review.pending?.id && !(error instanceof Error &&
          (error.message === staleSwitch || error.message.startsWith('This session is unavailable.')))) {
          agentSwitchReview = review
          return { retry: true as const, tabId: '' }
        }
        throw error
      } finally { setPendingSessionCreations(pendingSessionCreations - 1); releasePath?.() }
    })
    setWorktreeCleanupQueue(launch.then(() => {}, () => {}))
    return launch
  })
}
registerSessionTabIpc()

export let transferGrants = new WeakMap<PtySession, {
  linux?: LinuxTransferTarget
  digest: string
  sessionId: string | null
  trust: TrustScreenTracker | null
}>()

export function resetSessionTransfers(): void {
  transferGrants = new WeakMap()
  setAgentSwitchReview(undefined)
  latestSwitchRequest++
}

function registerSessionTransferIpc(): void {
  ipcMain.handle('desktop:start-session-transfer', async (event, profileId: unknown, cli: unknown, value: unknown, target?: TransferDestination) => {
    transferWindow(event)
    if (typeof profileId !== 'string' || !SESSION_CLIS.some(choice => choice === cli) || !target) throw new Error('Choose a workspace and CLI for the transfer.')
    const choices = newSessionOptions({ cli, worktree: false })
    const kind = choices.cli ?? 'copilot'
    const digest = transferDigest(transferPrompt(value))
    const grants = transferGrants
    const { settings, worktree: selection } = target
    const check = () => {
      transferWindow(event)
      if (grants !== transferGrants) throw new Error('The transfer was cancelled.')
      return transferProfile(profileId, kind, settings)
    }
    const profile = check()
    const chosen = profile.wsl ? savedWslWorktree(selection, profile.wsl.root) : null
    if (selection !== null && !chosen && !(profile.wsl && selection === 'new')) throw new Error('Choose a valid destination folder.')
    let worktree: SessionWorktreeInfo | null = null
    const checkTransfer = async (cwd: string) => {
      const current = check()
      if (!current.wsl || cwd !== (worktree?.path ?? current.wsl.root)) throw new Error('The destination folder changed.')
      await checkDistribution(current.wsl)
      if (worktree) checkTransferWorktree(worktree, await confirmWslWorktree(check(), worktree.path))
      check()
    }
    let createdId: string | undefined
    const onCreated = (id: string, session: PtySession) => {
      createdId = id
      // Like a switch, the new tab can redraw private imported text into the terminal log.
      switchRecipients.add(id)
      const launchId = wslLaunchIds.get(session)
      if (launchId) session.once('submit-input', () => grants.delete(session))
      grants.set(session, {
        digest, sessionId: session.lastSessionId, trust: choices.cli ? null : new TrustScreenTracker(),
        ...(launchId ? { linux: { profileId, settings, worktree, cli: kind, launchId } } : {}),
      })
    }
    const options = { ...dialogChoices(choices), ...(profile.wsl ? { checkTransfer } : {}) }
    if (profile.wsl && selection !== null) {
      // Check for missing tools before creating a checkout and keep that search path through launch.
      const release = holdStartingWorkspace(profileId)
      try {
        await checkDistribution(profile.wsl)
        const installed = await wsl.forProfile(check().id).call({ op: 'clis' })
        if (!installed.some(entry => entry.cli === kind && entry.error === null)) throw new Error('Install the selected CLI in this WSL distribution first.')
        await checkDistribution(profile.wsl)
        await wslWorktreeSession(check(), null, chosen ? { path: chosen.path } : { purpose: 'session' }, {
          check, derive: current => current, onCreated,
          options(confirmed) {
            if (chosen) checkTransferWorktree(chosen, confirmed)
            worktree = confirmed
            return options
          },
        })
      } finally { release() }
    } else {
      await createSessionTab(withSessionChoices(profile, choices), 'new', null, [], null, null, options, null, null, onCreated)
    }
    check()
    if (!createdId || !managedTabs.has(createdId)) throw new Error('The new session is no longer open.')
    return createdId
  })
  ipcMain.handle('desktop:unsent-input', (event, tabId: unknown): string => {
    assertTrustedIpcSender(event)
    return (typeof tabId === 'string' && unsentInputs.get(tabId)?.text) || ''
  })
  ipcMain.handle('desktop:dismiss-unsent-input', (event, tabId: unknown, revision: unknown): void => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || unsentInputs.get(tabId)?.revision !== revision) return
    unsentInputs.delete(tabId)
    syncTabState()
    broadcastState()
  })
  ipcMain.handle('desktop:dismiss-session-transfer', (event, tabId: unknown) => {
    transferWindow(event)
    const session = typeof tabId === 'string' && managedTabs.get(tabId)?.session
    if (session) transferGrants.delete(session)
  })

  ipcMain.handle('desktop:paste-session-transfer', async (event, tabId: unknown, value: unknown, promptConfirmed: unknown) => {
    transferWindow(event)
    if (typeof tabId !== 'string' || promptConfirmed !== true) throw new Error('Confirm the empty CLI prompt before pasting.')
    const prompt = transferPrompt(value)
    const digest = transferDigest(prompt)
    const { session, grant, draft, revision, id } = transferRecipient(event, tabId, digest)
    const target = grant.linux
    if (target) {
      const { profileId, cli, settings, worktree, launchId } = target
      const profile = transferProfile(profileId, cli, settings)
      if (!profile.wsl) throw new Error('The destination workspace changed.')
      await checkDistribution(profile.wsl)
      if (worktree) checkTransferWorktree(worktree, await confirmWslWorktree(profile, worktree.path))
      transferProfile(profileId, cli, settings)
      const client = wsl.forSession(profileId, worktree?.path)
      const valid = await client.call({ op: 'transfer-ready', cli, id, launchId,
        ...(worktree ? { linked: { project: profile.wsl.root, branch: worktree.branch } } : {}) })
      const current = transferRecipient(event, tabId, digest)
      if (valid !== true || current.session !== session || current.id !== id || current.grant !== grant || current.draft !== draft || current.revision !== revision) {
        throw new Error('Could not verify the empty Linux conversation. Check the destination before pasting manually.')
      }
    }
    // A validated transfer can exceed the usual task limit. Paste it intact, without Enter.
    transferGrants.delete(session)
    writePromptPaste(tabId, session, taskPasteSequence(prompt, prompt.length))
  })

  ipcMain.handle('desktop:preview-session-transfer', async (event, rawId: unknown) => {
    transferWindow(event)
    const id = normalizeCatalogId(rawId)
    if (!id) throw new Error('Invalid Desktop session request')
    const grants = transferGrants
    const data = await previewSessionTransfer(id)
    transferWindow(event)
    if (grants !== transferGrants) throw new Error('The transfer was cancelled.')
    return data
  })
  ipcMain.handle('desktop:save-session-transfer', async (event, value: unknown) => {
    const owner = transferWindow(event)
    const data = validateTransfer(value)
    const result = await dialog.showSaveDialog(owner, {
      title: 'Save session transfer as a new file', defaultPath: `session-${data.cli}-${Date.now()}.json`, filters: transferFilters,
    })
    if (result.canceled || !result.filePath) return false
    transferWindow(event)
    await writeTransfer(result.filePath, data)
    return true
  })
  ipcMain.handle('desktop:import-session-transfer', async event => {
    const result = await dialog.showOpenDialog(transferWindow(event), {
      title: 'Import session transfer', filters: transferFilters, properties: ['openFile'],
    })
    if (result.canceled || !result.filePaths[0]) return null
    transferWindow(event)
    return importTransfer(result.filePaths[0])
  })
  ipcMain.handle('desktop:edit-session-collection', (event, action: CollectionAction) => {
    assertTrustedIpcSender(event)
    if (event.sender !== mainWindow?.webContents || shuttingDown()) throw new Error('Collections belong to the main window.')
    return editSessionCollection(action)
  })
}
registerSessionTransferIpc()

function registerSessionControlIpc(): void {
  ipcMain.handle('desktop:continue-wsl-session', (event, filter: unknown) => {
    assertTrustedIpcSender(event)
    if (event.sender !== mainWindow?.webContents) throw new Error('Sessions belong to the main window')
    const page = listDesktopSessions(filter)
    if (page.archiveError) throw new Error(page.archiveError)
    if (!page.latestWslId) throw new Error('No matching saved WSL conversation. Select a WSL workspace and retry.')
    return openDesktopCatalogSession(page.latestWslId)
  })
  ipcMain.handle('desktop:open-desktop-session', (event, rawId: unknown, collectionId?: unknown) => {
    assertTrustedIpcSender(event)
    const id = normalizeCatalogId(rawId)
    if (event.sender !== mainWindow?.webContents || !id) throw new Error('Invalid Desktop session request')
    if (collectionId != null) {
      const collection = normalizeCatalogId(collectionId)
      if (!collection) throw new Error('Invalid collection.')
      requireCollectionMember(collection, id)
    }
    return openDesktopCatalogSession(id)
  })
  ipcMain.handle('desktop:save-session-summary', (event, rawId: unknown, summary: unknown) => {
    assertTrustedIpcSender(event)
    const id = normalizeCatalogId(rawId)
    if (event.sender !== mainWindow?.webContents || !id) throw new Error('Invalid Desktop session request')
    return saveDesktopSessionSummary(id, summary)
  })
  ipcMain.handle('desktop:open-session-history', (event, sessionId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof sessionId !== 'string' || (!isForkSessionId(sessionId) && !/^wsl:[a-f0-9]{64}$/.test(sessionId))) throw new Error('Invalid session id')
    return openSessionFromHistory(sessionId)
  })
  ipcMain.handle('desktop:unload-tab', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string') throw new Error('Invalid session tab')
    assertSessionCommandSender(event, tabId)
    return unloadSessionTab(tabId)
  })
  ipcMain.handle('desktop:restart-tab', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string') throw new Error('Invalid session tab')
    assertSessionCommandSender(event, tabId)
    return restartFromWindow(tabId)
  })
  ipcMain.handle('desktop:choose-tab-folder', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string') throw new Error('Invalid session tab')
    return chooseTabFolder(tabId, BrowserWindow.fromWebContents(event.sender))
  })
  ipcMain.handle('desktop:use-cli-settings', (event, tabId: unknown, keys: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || !Array.isArray(keys) || keys.length === 0 || keys.length > 16 || keys.some((key) => typeof key !== 'string')) {
      throw new Error('Invalid session tab settings')
    }
    return useCliSettingsForTab(tabId, keys as string[])
  })
  ipcMain.handle('desktop:fork-antigravity-tab', (event, tabId: unknown, sourceId: unknown, title: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || !isForkSessionId(sourceId) || typeof title !== 'string' || title.length > 120) {
      throw new Error('Invalid Antigravity fork request')
    }
    return forkAntigravityTab(tabId, sourceId, title)
  })
  ipcMain.handle('desktop:fork-side-chat', (event, tabId: unknown, sourceSessionId: unknown, title: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || typeof sourceSessionId !== 'string' || typeof title !== 'string' || title.length > 120) {
      throw new Error('Invalid side-chat request')
    }
    return forkSideChat(tabId, sourceSessionId, title)
  })

  ipcMain.handle('desktop:retry-codex-voice', (event, tabId: unknown, processId: unknown, sequence: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || typeof processId !== 'number' || typeof sequence !== 'number'
      || !ownsSessionTerminal(event, tabId) || !sessionIsFocused(tabId)) return false
    const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
    const session = managedTabs.get(tabId)?.session
    const input = otherCliInput.get(tabId)
    if (!tab || !supportsVoiceRetry(tab, process.platform === 'win32') || !session?.acceptsInput
      || session.processId !== processId || session.status !== 'running' || !session.bracketedPaste
      || session.screenActivity === 'working' || session.screenActivity === 'approval-needed'
      || input?.session !== session || !input.draft.empty || !input.draft.lastCommandWas('/voice') || input.trust.blocked()
      || inputTransitionPending(tabId) || heldInput.has(tabId)) return false
    const start = voiceStarts.get(session)
    if (!start || start.revision !== input.draft.revision || start.expires < Date.now()
      || sequence !== sessionOutputSequences.get(tabId) || sequence <= start.sequence) return false
    const frame = session.codexVoiceFrame
    if (!frame?.failed || frame.failures <= start.baseline.failures || frame.stops !== start.baseline.stops) return false
    // Track the paste and its Enter separately to keep PromptDraft exact, then
    // write them together so no later user keystroke can be submitted by us.
    const paste = taskPasteSequence('/voice')
    noteOtherCliInput(tabId, paste)
    noteOtherCliInput(tabId, '\r')
    start.baseline.dispose()
    if (++start.retries >= VOICE_RETRY_DELAYS.length) voiceStarts.delete(session)
    else {
      start.sequence = sequence
      start.revision = input.draft.revision
      start.baseline = frame.mark()
      start.expires = Date.now() + VOICE_START_TIMEOUT
    }
    session.write(paste + '\r')
    return true
  })

  ipcMain.handle('desktop:write-tab', (event, tabId: unknown, data: unknown, gitCursorContext?: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || typeof data !== 'string') throw new Error('Invalid pty input')
    if (!ownsSessionTerminal(event, tabId)) return { gitCursorContextAttached: false }
    if (keepGoingLoops.has(tabId) || desktopSendTurns.has(tabId)) noteDesktopSendInput(tabId, data)
    const held = heldInput.get(tabId)
    if (held) {
      if (!isPassiveTerminalInput(data)) automationCloses.input(tabId)
      held.push(data)
      return { gitCursorContextAttached: false }
    }
    const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
    const session = managedTabs.get(tabId)?.session
    const intent = session && wslReviewIntents.get(session)
    const noteInput = (input: string) => notePromptInput(tabId, input, false)
    const transferKey = session && wslInputKind(tab, session, data)
    if (session) {
      const transferTrust = transferGrants.get(session)?.trust
      const trust = quoteTrust.get(session)
      // Check before noteInput: a selection restarts the tracker's settle period. A trust-menu key
      // belongs to neither the prompt draft nor the Linux message log. A real composer wins
      // even if text above it happens to mention folder trust.
      const selectingTrust = transferKey === 'folder-trust' || (wslFanOutPastes.has(session) && trust?.blocked() && !session.copilotInputFrame
        && /^(?:[1-9yYnN]|\r|\x1b(?:\[|O)[AB])+$/.test(data))
      // Copilot accepts either Yes option by number alone, without a following Enter.
      if (selectingTrust && (data === '1' || data === '2')) {
        transferTrust?.noteSelection()
        trust?.noteSelection()
      } else {
        transferTrust?.noteInput(data)
        trust?.noteInput(data)
      }
      if (selectingTrust) {
        if (transferKey === 'folder-trust') promptDrafts.get(tabId)?.noteDialogKey()
        session.write(data, 'folder-trust')
        return { gitCursorContextAttached: false }
      }
    }
    const draft = data === '\r' && tab && session && typeof gitCursorContext === 'string' && gitCursorContext.trim() && gitCursorContext.length <= 8_000
      ? gitCursorDraft(tab, session) : undefined
    if (tab && session && draft?.canAttachContext) {
      // This Enter belongs to the person. Append one bracketed excerpt to their existing draft, then submit once it has
      // landed, holding subsequent input just as sendSessionTask does. No cursor movement or draft replacement is needed.
      const paste = taskPasteSequence(`\n\n${gitCursorContext}`)
      const queued: string[] = []
      const recipientId=tab.lastSessionId
      // This Enter supersedes the previous request even during the delay before the paste lands.
      intent?.invalidate()
      heldInput.set(tabId, queued)
      noteInput(paste)
      session.write(paste)
      scheduleHeldInput(queued,() => {
        if (heldInput.get(tabId) !== queued) return
        if(!sameSessionRecipient(tabId,session,recipientId)){cancelHeldInput(tabId,true);return}
        heldInput.delete(tabId)
        noteInput('\r')
        session.write('\r')
        for (const input of queued) { noteInput(input); session.write(input) }
      }, 300)
      return { gitCursorContextAttached: true }
    }
    if (transferKey === 'trust-navigation') {
      // Selecting a trust option does not recall history or edit the underlying draft.
      const prompt = otherCliInput.get(tabId)?.draft ?? promptDrafts.get(tabId)
      prompt?.noteDialogKey()
    } else {
      // Even an empty Copilot Enter needs the redraw and idle checks before the next paste.
      notePromptInput(tabId, data, sessionDialogMayBeOpen(tabId), true)
      noteOtherCliInput(tabId, data, Boolean(tab?.wslDistro && session?.screenActivity === 'approval-needed'))
    }
    let voiceArmed = false
    if (session && tab?.cli === 'codex' && !isPassiveTerminalInput(data)) {
      voiceStarts.get(session)?.baseline.dispose()
      voiceStarts.delete(session)
      const input = otherCliInput.get(tabId)
      if (data === '\r' && supportsVoiceRetry(tab, process.platform === 'win32') && sessionIsFocused(tabId)
        && input?.session === session && input.draft.lastCommandWas('/voice')) {
        const frame = session.codexVoiceFrame
        if (frame?.command) {
          voiceStarts.set(session, {
            revision: input.draft.revision, sequence: sessionOutputSequences.get(tabId) ?? 0,
            baseline: frame.mark(), retries: 0, expires: Date.now() + VOICE_START_TIMEOUT,
          })
          voiceArmed = true
        }
      }
    }
    session?.write(data, transferKey === 'empty-enter' || transferKey === 'empty-enter-no-relay' ? transferKey : undefined)
    return voiceArmed ? { gitCursorContextAttached: false, voiceArmed } : { gitCursorContextAttached: false }
  })
}
registerSessionControlIpc()

function registerSkillIpc(): void {
  ipcMain.handle('desktop:copy-wsl-skills', async (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || skillImports.has(tabId)) throw new Error('Choose one active WSL session.')
    const owner = sessionWindows.get(tabId) ?? mainWindow
    const session = managedTabs.get(tabId)?.session
    const profileId = tabsState.tabs.find(tab => tab.id === tabId)?.workspaceProfileId
    const target = desktopConfig.profiles.find(profile => profile.id === profileId)?.wsl
    if (!owner || !session || !profileId || !target || !shouldProvisionCliSkills('copilot')) throw new Error('Open a WSL Copilot session.')
    const check = () => {
      const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
      const current = desktopConfig.profiles.find(profile => profile.id === profileId)?.wsl
      if (!tab || !canCopyWslSkills(tab) || tab.workspaceProfileId !== profileId || tab.wslDistro !== target.name
        || !current || wslKey(current) !== wslKey(target) || current.name !== target.name
        || managedTabs.get(tabId)?.session !== session || !session.acceptsInput
        || !['running', 'approval-needed'].includes(session.status)
        || owner.isDestroyed() || !ownsSessionTerminal(event, tabId) || shuttingDown() || migrationService?.exclusive) {
        throw new Error('Copy skills from a live WSL Copilot session with shell access in this window.')
      }
    }
    check()
    const { skillsDir } = cliSkillsLocations('copilot')
    if (!/^[a-z]:\\/i.test(skillsDir) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(skillsDir)) throw new Error('Use a local Windows Copilot home.')
    skillImports.add(tabId)
    try {
      const choice = await dialog.showOpenDialog(owner, {
        title: 'Select personal skill folders inside ' + skillsDir, defaultPath: skillsDir,
        properties: ['openDirectory', 'multiSelections', 'dontAddToRecent'],
      })
      if (choice.canceled || !choice.filePaths.length) return null
      check()
      const { skills, bytes, files, listing } = await snapshotSkills(skillsDir, choice.filePaths)
      check()
      const answer = await dialog.showMessageBox(owner, {
        title: 'Copy Windows skills to WSL', type: 'warning', buttons: ['Copy skills', 'Cancel'],
        defaultId: 1, cancelId: 1, noLink: true,
        message: `Copy ${skills.length} personal ${skills.length === 1 ? 'skill' : 'skills'} to Copilot in ${target.name}?`,
        detail: `From ${skillsDir} to the Linux Copilot skills folder in ${target.name}. All workspaces using that Linux home can use these skills.\n\n`
          + 'Only copy trusted files. They may contain private data or executable instructions. Existing skills are skipped. '
          + 'This is a one-time copy. Files stay until manually removed. Bytes and line endings are preserved. Files are non-executable (0600) and Windows commands are unchanged.\n\n'
          + `${files} files, ${bytes} bytes\n${listing}`,
      })
      if (answer.response !== 0) return null
      await checkDistribution(target)
      check()
      const results = await wsl.forProfile(profileId).call({ op: 'import-skills', skills, explicitOnly: isScriptedDevLaunch() }, check)
        .catch(() => null)
      if (!Array.isArray(results) || results.length !== skills.length || results.some(value => !['copied', 'exists', 'failed'].includes(value))) {
        return 'Could not confirm the copy. Check your Linux Copilot skills folder before retrying.'
      }
      const labels = { copied: 'Copied', exists: 'Skipped existing skill', failed: 'Copy failed, check the destination' }
      const summary = results.map((value, i) => labels[value] + ' — ' + skills[i]!.name).join('. ')
      return summary + (results.includes('copied') ? '. Restart the session and verify with copilot skill list in WSL.' : '.')
    } finally {
      skillImports.delete(tabId)
    }
  })

  ipcMain.handle('desktop:skill-packs', async (event, tabId: unknown) => {
    const { owner, scope, list } = packContext(event, tabId)
    const result = await list()
    const key = randomUUID()
    packViews.set(owner, { scope, target: result.target, key })
    return { ...result, key }
  })

  ipcMain.handle('desktop:preview-skill-pack', async (event, id: unknown, key: unknown) => {
    const { owner, view } = packContext(event, id)
    delete view(key).pending
    const { canceled, filePaths } = await dialog.showOpenDialog(owner, {
      title: 'Open a Desktop skill pack', properties: ['openFile'], filters: [{ name: 'Skill pack', extensions: ['json'] }],
    })
    const source = filePaths[0]
    if (canceled || !source) return null
    if (/[\p{Cc}\p{Cf}]/u.test(source)) throw new Error('Invalid skill pack path.')
    view(key)
    const file = await readPackSource(source)
    const preview = { ...file.pack, source, token: randomUUID() }
    view(key).pending = { preview, source: file.source }
    return preview
  })

  ipcMain.handle('desktop:change-skill-pack', async (event, tabId: unknown, action: unknown, token: unknown, key: unknown) => {
    const { owner, scope: { cli, distro }, list, view, local, changeLinux } = packContext(event, tabId)
    const current = view(key)
    const check = () => { view(key) }
    if (typeof token !== 'string' || (action !== 'install' && action !== 'remove' && action !== 'forget')) throw new Error('Invalid skill pack action.')
    const label = sessionCliLabel(cli) + (distro ? ' in ' + distro.name : '')
    const prefix = cli === 'codex' ? '$' : '/'
    const confirm = async (button: string, message: string, detail: string) => {
      check()
      const { response } = await dialog.showMessageBox(owner, {
        type: 'warning', title: 'Desktop skill packs', buttons: ['Cancel', button], defaultId: 0, cancelId: 0,
        message, detail: detail + '\n\n' + current.target,
      })
      check()
      return response === 1
    }
    if (action === 'install') {
      const pending = current.pending
      if (!pending || pending.preview.token !== token) {
        throw new Error('Preview expired. Choose the file again.')
      }
      const pack = pending.preview
      const names = pack.skills.map(skill => prefix + skill.name).join(', ')
      if (!await confirm('Trust and install', 'Install ' + pack.id + ' ' + pack.version + ' for all ' + label + ' projects?',
        'Only install instructions you trust. The agent may use them automatically, even in running sessions. They can influence commands and shadow existing skills or commands.\n\n'
        + names + '\n\nFrom ' + pack.source)) return false
      if (current.pending !== pending) throw new Error('Preview expired. Choose the file again.')
      if (local) await local.install(pack, check)
      else await changeLinux(current.target, { action, source: pending.source }, check)
      if (current.pending === pending) delete current.pending
    } else {
      const result = await list()
      const pack = result.target === current.target && result.packs.find(item => item.token === token)
      if (!pack) throw new Error('Pack changed. Reopen the skill packs list.')
      const forget = action === 'forget'
      if (!await confirm(forget ? 'Forget' : 'Remove', (forget ? 'Forget ' : 'Remove ') + pack.id + ' ' + pack.version + ' for ' + label + '?',
        (forget ? 'Keep all files. Skills will remain active and Desktop will no longer manage them.'
          : 'Remove these skills from all projects for this CLI.') + '\n\n' + pack.names.map(name => prefix + name).join(', '))) return false
      if (local) await local.remove(pack.id, token, forget, check)
      else await changeLinux(current.target, { action, id: pack.id, token }, check)
    }
    return true
  })

  ipcMain.handle('desktop:insert-skill', (event, tabId: unknown, skill: unknown, promptConfirmed: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || !isPrWorkflowSkillName(skill) || (promptConfirmed !== undefined && typeof promptConfirmed !== 'boolean')) {
      throw new Error('Invalid skill insert')
    }
    return insertBundledSkill(event, tabId, skill, { promptConfirmed: promptConfirmed === true })
  })
}
registerSkillIpc()

function registerKeepGoingIpc(): void {
  ipcMain.handle('desktop:keep-going-set', (event, tabId: unknown, enabled: unknown, options: unknown): void => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || !KEEP_GOING_TAB.test(tabId) || typeof enabled !== 'boolean') throw new Error('Invalid keep-going request')
    if (enabled) {
      const value = (options && typeof options === 'object' && !Array.isArray(options) ? options : {}) as Record<string, unknown>
      if (value.message !== undefined && (typeof value.message !== 'string' || value.message.length > 2_000)) throw new Error('Invalid keep-going message')
      const tab = tabsState.tabs.find(t => t.id === tabId)
      if (tab?.wslDistro && value.recipient !== desktopRecipient(tab)) throw new Error('The Linux conversation changed.')
      const snapshot = tab?.wslDistro && desktopSendSnapshot(tabId)
      const check = snapshot && receiptOverdue(tab) ? receiptConfirmation('keep-going', { tabId, snapshot }) : null
      if (check || value.confirmation !== undefined) {
        if (!check || check.token !== value.confirmation) throw new Error('Check the last input in Copilot and start Keep going again.')
        check.session.confirmEmptyCopilotPrompt()
        if (check.session.idleCopilotPrompt !== 'empty') throw new Error('Wait for an empty Copilot prompt and try again.')
      }
      enableKeepGoing(tabId, { delaySeconds: value.delaySeconds, budget: value.budget, message: value.message })
      if (check) confirmWslInput(check.draft)
    } else {
      const loop = keepGoingLoops.get(tabId)
      if (loop) stopKeepGoing(loop, 'off')
    }
    broadcastState()
  })
  ipcMain.handle('desktop:keep-going-action', (event, tabId: unknown, action: unknown): void => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || !KEEP_GOING_TAB.test(tabId) || (action !== 'more' && action !== 'dismiss')) throw new Error('Invalid keep-going request')
    const loop = keepGoingLoops.get(tabId)
    if (!loop) return
    if (action === 'more') {
      const reason = keepGoingMoreRefusal(loop)
      if (reason) throw new Error(reason)
      loop.allowMore()
      if (loop.active && managedTabs.get(tabId)?.session.activity === 'idle') loop.idle(Date.now())
    } else if (!loop.active && loop.inFlight === null) {
      finishKeepGoing(loop)
      keepGoingLoops.delete(tabId)
    }
    broadcastState()
  })

  ipcMain.handle('desktop:schedule-edit', (event, tabId: unknown, id: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string') throw new Error('Invalid session')
    const reason = scheduleSetupRefusal(tabId)
    if (reason) throw new Error(reason)
    const store = workflowSchedules(), tab = tabsState.tabs.find(t => t.id === tabId)!
    if (!store) throw new Error('Scheduled prompts are unavailable.')
    return store.editDetails(editableSchedule(tabId, id), desktopRecipient(tab)!, desktopSendSnapshot(tabId)!)
  })
}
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
      text: typeof value.text === 'string' ? value.text.slice(0, 20_000) : '', kind: value.kind as 'once' | 'every', at: Number(value.at),
      ...(value.everyMinutes !== undefined ? { everyMinutes: Number(value.everyMinutes) } : {}),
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

function registerWorkflowIpc(): void {
  ipcMain.handle('desktop:schedule-delete', (event, id: unknown): void => {
    assertTrustedIpcSender(event)
    if (typeof id !== 'string' || !isValidSessionId(id)) throw new Error('Invalid schedule')
    const store = workflowSchedules()
    if (!store) throw new Error(scheduleError ?? 'Scheduled prompts are unavailable.')
    const schedule = store.get(id)
    if (!schedule) return
    if (schedule.state === 'active') {
      const pending = store.pending(id)
      store.end(id, 'deleted')
      if (pending) retireDesktopSendScope(scheduleScope(id, pending.id))
    } else store.remove(id)
    broadcastState()
  })

  /** What Send now would change for a held prompt: the session as it is now, if it differs from the scheduled one. */
  ipcMain.handle('desktop:schedule-recipient', (event, id: unknown): { change: string; token: string; unconfirmed?: boolean } | null => {
    assertTrustedIpcSender(event)
    if (typeof id !== 'string' || !isValidSessionId(id)) throw new Error('Invalid scheduled prompt')
    const store = workflowSchedules()
    if (!store) throw new Error(scheduleError ?? 'Scheduled prompts are unavailable.')
    const occurrence = store.occurrence(id)
    if (!occurrence || occurrence.state !== 'minted') throw new Error('This scheduled prompt has already been sent or settled.')
    if (occurrence.hold !== 'target' && occurrence.hold !== 'receipt') return null
    const recipient = heldRecipient(store, occurrence.scheduleId)
    const check = occurrence.hold === 'receipt' && receiptConfirmation(id, recipient)
    if (check) return { change: recipient.change ?? '', token: check.token, unconfirmed: true }
    return recipient.change === null ? null : { change: recipient.change, token: recipient.snapshot }
  })
  ipcMain.handle('desktop:schedule-occurrence', (event, id: unknown, action: unknown, token: unknown): void => {
    assertTrustedIpcSender(event)
    if (action === 'send-now-here' && (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token))) throw new Error('Invalid scheduled prompt action')
    if (typeof id !== 'string' || !isValidSessionId(id) || (action !== 'send-now' && action !== 'send-now-here' && action !== 'discard')) throw new Error('Invalid scheduled prompt action')
    const store = workflowSchedules()
    if (!store) throw new Error(scheduleError ?? 'Scheduled prompts are unavailable.')
    const occurrence = store.occurrence(id)
    if (!occurrence || occurrence.state !== 'minted') throw new Error('This scheduled prompt has already been sent or settled.')
    if (action === 'send-now' || action === 'send-now-here') {
      let confirmed: PromptDraft | undefined
      if (occurrence.hold === 'target' || occurrence.hold === 'receipt') {
        const recipient = heldRecipient(store, occurrence.scheduleId)
        const check = occurrence.hold === 'receipt' ? receiptConfirmation(id, recipient) : null
        if ((check || recipient.change !== null) && action !== 'send-now-here') throw new Error('Confirm the session and its last input before sending.')
        // Only the recipient the person saw and confirmed, even if the session has since returned to the scheduled one:
        // a confirmation of anything else needs a fresh one.
        if (action === 'send-now-here' && (check?.token ?? recipient.snapshot) !== token) throw new Error('The session changed again since you confirmed. Check it and use Send now again.')
        if (check) {
          check.session.confirmEmptyCopilotPrompt()
          if (check.session.idleCopilotPrompt !== 'empty') throw new Error('Wait for an empty Copilot prompt and try Send now again.')
          confirmed = check.draft
        }
        if (recipient.change !== null) store.retarget(occurrence.scheduleId, recipient.snapshot)
      } else if (action === 'send-now-here') throw new Error('This scheduled prompt is not waiting for a changed session. Use Send now.')
      if (!store.release(id)) throw new Error('This scheduled prompt is not waiting for you.')
      if (confirmed) confirmWslInput(confirmed)
    } else {
      const scope = scheduleScope(occurrence.scheduleId, id)
      store.settle(id, 'discarded')
      deliveryJournal?.cancelScope(scope)
      retireDesktopSendScope(scope)
    }
    broadcastState()
    desktopSendTick()
  })
  ipcMain.handle('desktop:delivery-action', async (event, id: unknown, action: unknown): Promise<void | 'checking-history'> => {
    assertTrustedIpcSender(event)
    if (typeof id !== 'string' || !isValidSessionId(id) || (action !== 'retry' && action !== 'discard')) throw new Error('Invalid handoff action')
    if (!deliveryJournal || deliveryError) throw new Error('Handoff history is unavailable')
    const target = deliveryJournal.get(id)
    if (action==='retry' && target?.batch && !followups?.canRetryBatch(target.scope,target.sessionId))
      throw new Error('The original follow-up enrollment is unavailable. Inspect the session and continue manually if needed.')
    if (action==='retry' && target && isRuleInvestigation(target.source))
      throw new Error('Inspect the investigation session, continue there manually if needed, then discard the handoff.')
    const desktopSend = target !== null && (target.scope.startsWith('keep-going:') || parseScheduleScope(target.scope) !== null)
    if (action === 'retry' && desktopSend) throw new Error('A keep-going or scheduled prompt is never sent again by itself. Discard it, then use Send now on the schedule or turn keep going on again.')
    if (action === 'discard' && desktopSend && target) {
      const ref = parseScheduleScope(target.scope)
      // A prompt the CLI recorded while Desktop was not reading its log (a restart in between) still used its slot.
      const log = ref ? await sessionRecordedPrompt(target.sessionId, promptFirstLine(target.text)) : { recorded: false, done: false }
      if (log === 'checking-history') return log
      const journal = deliveryJournal
      if (!journal || deliveryError) throw new Error('Handoff history is unavailable')
      // It may have moved on while the log was read: only a handoff still waiting for a decision is discarded.
      const live = journal.get(id)?.state
      if (live !== 'queued' && live !== 'uncertain') throw new Error('This handoff is not waiting for a decision.')
      // The occurrence's outcome and count are saved first, in one write: if it fails, or Desktop exits before the journal
      // write below, the handoff stays to be discarded again and the count is not lost. A settled occurrence ignores a repeat.
      if (ref) {
        const store = workflowSchedules()
        if (!store) throw new Error(scheduleError ?? 'Scheduled prompts are unavailable. Restart Desktop, then discard it.')
        // An answer the session gave, done marker included, still ends the schedule the way it asked.
        try { store.settle(ref.occurrenceId, 'discarded', log.done, log.recorded) }
        catch { throw new Error('The scheduled prompt could not be updated. Try again in a moment.') }
      }
      journal.discard(id)
      retireDesktopSendScope(target.scope)
      broadcastState()
      return
    }
    const ref = target ? meetingDeliverySource(target) : null
    const tabId = ref && target ? tabOfSession(target.sessionId) : null
    if (action === 'retry') {
      deliveryJournal.retry(id)
      if (ref && tabId && !meetingOutbox.hasDelivery(tabId, ref.deliveryId)) {
        const outstanding = meetingHub.outstandingDelivery(tabId, ref.meetingId, ref.deliveryId)
        if (outstanding) {
          const { recovered: _recovered, ...fresh } = outstanding
          meetingOutbox.enqueue(tabId, fresh)
        }
      }
    } else {
      deliveryJournal.discard(id)
      if (ref && tabId) meetingHub.hostDeliveryDiscarded(tabId, ref.meetingId, ref.deliveryId)
    }
    // The journal now reflects the person's decision. Only release the held turn.
    for (const [idOfTab,run] of automaticTurns)
      if (run.deliveryId===id && run.digest && run.checkHeld) releaseAutomatic(idOfTab)
    scheduleMeetingPump(0)
    broadcastState()
  })
  ipcMain.handle('desktop:task-create', async (event,tabId:unknown,title:unknown,replace:unknown):Promise<void>=>{
    assertTrustedIpcSender(event)
    if(typeof tabId!=='string'||typeof title!=='string'||title.length>120||typeof replace!=='boolean')throw new Error('Invalid task choice')
    const tab=tabsState.tabs.find(tab=>tab.id===tabId),store=workflows()
    if(!tab?.lastSessionId||!store)throw new Error('Open a known session before tracking it')
    if(tab.cli)throw new Error(`Tasks track Copilot sessions; this one runs ${sessionCliLabel(tab.cli)}.`)
    if (!isTaskConversation(tab)) throw new Error('Choose a local Copilot conversation to track.')
    const recipient=managedTabs.get(tabId)?.session
    const evidence=tab.wslDistro && recipient ? await linuxProof(tab,recipient) : null
    if (tab.wslDistro && (!evidence || workflows()!==store)) throw new Error('Verify the Linux Copilot session first.')
    const verifiedIdle=evidence ? evidence.activity==='idle' && !!recipient && linuxPromptReady(tab,recipient) : recipient?.sessionBindingReady&&recipient.bindingDiagnostic.kind==='bound'&&recipient.bindingDiagnostic.sessionId===tab.lastSessionId&&recipient.lastSessionId===tab.lastSessionId&&recipient.activity==='idle'
    // Adoption is bookkeeping. Replacement additionally requires proof that no old worker/input is in flight.
    if(replace&&(!verifiedIdle||meetingHub.meetingOf(tabId)||automaticTurns.has(tabId)||meetingJournalTurns.has(tabId)||desktopSendTurns.has(tabId)||desktopSendsStarting.has(tabId)||(meetingOutbox.inTurn(tabId)||meetingOutbox.next(tabId))||taskHandoffBlocked(tab.lastSessionId,tab.workspaceProfileId,!!tab.wslDistro)
      ||!tab.wslDistro && (sessionTaskAvailability(tabId,false).result!=='sent'||managedTabs.get(tabId)?.session.sessionBindingPending)))throw new Error('Finish the meeting, wait for a verified idle, empty prompt and reconcile handoffs before starting another task')
    const previous=store.active(tab.lastSessionId)
    if(Boolean(previous)!==replace)throw new Error('Task state changed; refresh the task list')
    const scoped=tab.wslDistro && desktopRecipient(tab)
    if (scoped) deliveryJournal?.bindWslTarget(scoped,tab.workspaceProfileId,tab.lastSessionId)
    store.manual(tab.lastSessionId,tab.workspaceProfileId,title,replace,taskContext(tab))
    automationCloses.forget(tabId)
    if(previous)for(const grant of followupViews().filter(g=>g.taskId===previous.id&&g.enabled))followups?.pause(grant.id)
    taskWarnings.clear(tabId);broadcastState()
  })
  ipcMain.handle('desktop:task-action', (event, id: unknown, action: unknown): void => {
    assertTrustedIpcSender(event)
    if (typeof id !== 'string' || !isValidSessionId(id) || !['unknown','working','needs-input','ready','blocked','failed','completed','cancelled','delete'].includes(String(action))) throw new Error('Invalid task action')
    const store = workflows()
    if (!store) throw new Error('Task tracking is unavailable')
    if(action==='delete'){
      const task=store.list().find(task=>task.id===id)
      if(!task||taskHandoffBlocked(task.sessionId,task.projectId,!!task.repositoryPath?.startsWith('wsl:'))||[...automaticTurns.values()].some(run=>run.grant.taskId===id))throw new Error('Reconcile active work and handoffs before deleting its task history')
      store.remove(id);broadcastState();return
    }
    const sessionId = store.sessionIdForTask(id)
    const finish = action === 'completed' || action === 'cancelled'
    const previous = action === 'completed' && sessionId ? store.active(sessionId) : null
    if (finish) store.finish(id, action)
    else store.manualOutcome(id, action as import('./workflow-types.js').TaskOutcome)
    if (previous?.id === id && previous.outcome !== 'failed') automationCloses.completed(id)
    for (const tab of tabsState.tabs) {
      if (sessionId && tab.lastSessionId === sessionId) taskWarnings.clear(tab.id)
    }
    if (!finish) { broadcastState(); return }
    linuxReviews?.cancel(id)
    for(const run of automaticTurns.values())if(run.grant.taskId===id)interruptAutomatic(run.grant)
    for(const grant of followupViews().filter(g=>g.taskId===id&&g.enabled))followups?.pause(grant.id)
    broadcastState()
  })
  ipcMain.handle('desktop:followup-enroll', async(event,taskId:unknown,url:unknown,reviewers:unknown,checks:unknown,completeOnMerge:unknown=false,options:unknown={}):Promise<void>=>{
    assertTrustedIpcSender(event)
    if(typeof taskId!=='string'||typeof url!=='string'||!Array.isArray(reviewers)||!reviewers.every(r=>typeof r==='string')||typeof checks!=='boolean'||typeof completeOnMerge!=='boolean')throw new Error('Invalid follow-up settings')
    const parsed=options&&typeof options==='object'&&!Array.isArray(options)?options as Record<string,unknown>:null
    if(!parsed||Object.keys(parsed).some(key=>key!=='role'&&key!=='includeExisting')||(parsed.role!==undefined&&parsed.role!=='author'&&parsed.role!=='follow-up')||(parsed.includeExisting!==undefined&&typeof parsed.includeExisting!=='boolean'))throw new Error('Invalid follow-up settings')
    const enrollOptions:import('./workflow-followups.js').EnrollOptions=parsed.role==='author'?{role:'author',includeExisting:parsed.includeExisting===true}:{}
    const controller=await openFollowups()
    const grant=await controller.enroll(taskId,url,reviewers,checks,completeOnMerge,enrollOptions);workflows()?.link(grant.sessionId,{pullUrl:`https://github.com/${grant.repository}/pull/${grant.number}`});broadcastState()
  })
  ipcMain.handle('desktop:followup-default-save',async(event,projectId:unknown,url:unknown,names:unknown,checks:unknown,complete:unknown):Promise<void>=>{
    assertTrustedIpcSender(event)
    if(typeof projectId!=='string'||!desktopConfig.profiles.some(profile=>profile.id===projectId&&!profile.general)||typeof url!=='string'||url.length>300
      ||!Array.isArray(names)||!names.every(name=>typeof name==='string')||typeof checks!=='boolean'||typeof complete!=='boolean')throw new Error('Invalid project defaults')
    const repository=parseGithubPullUrl(url).repository,controller=await openFollowups()
    await controller.saveDefault(projectId,repository,names,checks,complete);broadcastState()
  })
  ipcMain.handle('desktop:followup-default-remove',(event,projectId:unknown):void=>{
    assertTrustedIpcSender(event)
    if(typeof projectId!=='string'||!followups)throw new Error('Project defaults are unavailable')
    followups.removeDefault(projectId);broadcastState()
  })
}
registerWorkflowIpc()

const readReviewEvidence = evidenceReader(id => tempReviewers.group(id), () => githubCliApi(app.getPath('userData')))

function registerReviewIpc(): void {
  ipcMain.handle('desktop:pr-test-evidence', async (event, id: unknown, head: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof id !== 'string' || !isValidSessionId(id) || typeof head !== 'string' || meetingReviewers.group(id)) return null
    return readReviewEvidence(id, head)
  })

  ipcMain.handle('desktop:temp-reviewer-action', async (event, groupId: unknown, action: unknown, payload?: unknown): Promise<DesktopState> => {
    assertTrustedIpcSender(event)
    if (typeof groupId !== 'string' || !isValidSessionId(groupId)) throw new Error('Unknown temporary review group')
    const meetingGroup = meetingReviewers.group(groupId)
    if (meetingGroup?.chat && (!meetingGroup.hostTabId || !canControlSessionChat(event, meetingGroup.hostTabId))) {
      throw new Error('Chat controls belong to the host session window.')
    }
    const windowId = sessionWindowId(event.sender)
    if (meetingGroup) {
      assertRunWindow(event, meetingGroup)
      return meetingReviewerAction(meetingGroup, action, payload, windowId)
    }
    const group = tempReviewers.group(groupId)
    if (!group) throw new Error('This temporary review group is no longer listed')
    assertRunWindow(event, group)
    if (action === 'dismiss-ended') {
      tempReviewers.forgetEnded(groupId)
      broadcastState()
      return snapshot(windowId)
    }
    if (action === 'stop') {
      const seats = tempReviewers.endGroup(groupId, 'stopped', 'Stopped by user.')
      await teardownTempReviewerSeats(seats)
      broadcastState()
      return snapshot(windowId)
    }
    if (action === 'dismiss') {
      if (typeof payload !== 'string') throw new Error('Invalid reviewer seat')
      const { removed } = tempReviewers.dismissSeat(groupId, payload)
      await cleanupTempReviewerSeat(removed)
      broadcastState()
      return snapshot(windowId)
    }
    if (action === 'retry') {
      if (typeof payload !== 'string') throw new Error('Invalid reviewer seat')
      if (!group.consentGranted) throw new Error('Wait until the reviewers have started.')
      const previous = group.requiredSeats.get(payload)
      const retryRound = group.round
      if (!previous) throw new Error('That reviewer seat is not in this group')
      if (group.stage === 'ended') {
        broadcastState()
        return snapshot(windowId)
      }
      // A round still starting its seats (its confirmation perhaps still open) launches them itself: a Retry now would
      // start a reviewer on a revision nobody has confirmed yet.
      if (group.stage === 'starting' || !group.consentGranted) throw new Error('This run is still starting its reviewers. Retry once it has.')
      const profile = desktopConfig.profiles.find((p) => p.id === group.profileId)
      if (!profile) throw new Error('Workspace profile is no longer available')
      // The slot limit is shared with meetings: a seat that still has its tab keeps that slot through the retry, and one
      // without a tab needs a free one, or it would take the slot another run has already been admitted for.
      if (previous.lifecycle === 'starting') {
        throw new Error('That reviewer seat is already starting.')
      }
      if (previous.tabId === null && !(linuxPulls.has(group) && previous.lifecycle === 'running') && hiddenReviewerSlotsInUse() + 1 > MAX_TEMP_REVIEWER_TABS) {
        throw new Error(`All ${MAX_TEMP_REVIEWER_TABS} hidden reviewer slots are in use. Close a finished reviewer run, then retry.`)
      }
      // Reserve the slot synchronously before awaiting tab/area cleanup so a concurrent start cannot claim it mid-retry.
      previous.lifecycle = 'starting'
      previous.needsAttention = false
      previous.error = null
      // In the seat's queue, like a round's handover: an earlier launch is cancelled and settled, and a refresh in
      // progress finishes, before the area goes and the generation moves on.
      // A round that began while this Retry waited owns the seat now: it relaunches it at its own revision.
      const overtaken = (): boolean => group.stage === 'ended' || group.stage === 'starting' || !group.consentGranted || group.round !== retryRound || group.requiredSeats.get(payload) !== previous
      let reset: TempReviewerSeat | null
      try {
        if (overtaken()) {
          broadcastState()
          return snapshot(windowId)
        }
        const pendingLaunch = cancelTempSeatLaunch(previous)
        await stopAndCloseTempReviewerTabOnly(previous)
        if (pendingLaunch) await pendingLaunch
        if (overtaken()) {
          broadcastState()
          return snapshot(windowId)
        }
        await stopAndCloseTempReviewerTabOnly(previous)
        reset = await withTempSeatArea(previous, async () => {
          if (overtaken()) return null
          await settleTempSeatLaunch(previous)
          if (overtaken()) return null
          await cleanupTempReviewerAreaOnly(previous)
          if (overtaken()) return null
          return tempReviewers.resetSeatGeneration(groupId, payload, { clearForceSkip: true })
        })
      } catch (error) {
        if (!overtaken() && group.requiredSeats.get(payload) === previous) {
          tempReviewers.revokeSeat(previous, 'failed', error instanceof Error ? error.message : 'Retry failed during cleanup')
          broadcastState()
        }
        throw error
      }
      if (!reset) {
        broadcastState()
        return snapshot(windowId)
      }
      broadcastState()
      const launchedGeneration = reset.generation
      try {
        await launchTempReviewerSeat(group, reset, profile)
      } catch (error) {
        // A round that began during the launch cancelled it and owns the seat now: nothing failed that is this Retry's.
        if (overtaken() || group.requiredSeats.get(payload) !== reset || reset.generation !== launchedGeneration) {
          broadcastState()
          return snapshot(windowId)
        }
        tempReviewers.revokeSeat(reset, 'failed', error instanceof Error ? error.message : String(error))
        broadcastState()
        throw error
      }
      return snapshot(windowId)
    }
    throw new Error('Invalid temporary reviewer action')
  })
  ipcMain.handle('desktop:pr-review-start',async(event,url:unknown,consent:unknown,profileId?:unknown,expectedTier?:unknown):Promise<void>=>{
    assertTrustedIpcSender(event)
    if (typeof url !== 'string' || url.length > 300 || consent !== true) throw new Error('Confirm the review before starting')
    const profile = desktopConfig.profiles.find(candidate => candidate.id === profileId && !candidate.general)
    if (profileId !== undefined && !profile) throw new Error('Choose an open repository workspace')
    const settings = profile?.tieredReview ?? desktopConfig.tieredReview
    if ((expectedTier ?? 'existing') !== settings.tier) throw new Error('The review settings changed. Check the displayed tier and confirm again.')
    if (settings.tier !== 'existing') {
      if (!profile) throw new Error('Choose a workspace for the tiered review')
      await startTieredPrReview(url, profile, settings)
      return
    }
    if (profile && !profile.wsl) {
      const runner = await meetingGitRunner()
      if (!runner) throw new Error('Git is unavailable')
      await projectOrigin(runner, localFolder(profile), parseGithubPullUrl(url).repository)
    }
    await startPrReview(url, profile?.id)
  })
  ipcMain.handle('desktop:tiered-review-cancel', (event, id: unknown): void => {
    assertTrustedIpcSender(event)
    if (typeof id !== 'string' || id.length !== 36) throw new Error('Invalid review')
    tieredReviews.cancel(id)
  })
  ipcMain.handle('desktop-settings:save-tiered-review', async (event, profileId: unknown, value: unknown): Promise<DesktopSettingsSnapshot> => {
    assertTrustedSettingsSender(event)
    const profile = desktopConfig.profiles.find(candidate => candidate.id === profileId && !candidate.general)
    if (profileId !== null && !profile) throw new Error('Choose an open repository workspace')
    const settings = value === null && profile ? undefined : validateTieredReview(value)
    if (settings && settings.tier !== 'existing') {
      const plan = tieredReviewPlan(settings)
      const seats = [...plan.reviewers, ...(plan.checker ? [plan.checker] : [])]
      await Promise.all(seats.map(async (entry, index) => {
        const label = index === plan.reviewers.length ? 'Checker' : `Reviewer ${index + 1}`
        const cli = TIERED_REVIEW_CLIS.find(cli => cli === entry.cli)
        if (!cli) throw new Error(`${label} needs a supported CLI for tiered review`)
        const problem = invalidTieredModel(entry, profile?.wsl ? await wsl.forProfile(profile.id).call({op:'tier-catalog',cli}) : await getModelCatalog(cli))
        if (problem) throw new Error(`${label}. ${problem}`)
      }))
    }
    let previous: TieredReviewSettings | undefined
    await persistReviewerSettings(null, () => {
      if (profile) {
        assertWorkspaceListed(profile)
        previous = profile.tieredReview
        if (settings) profile.tieredReview = settings
        else delete profile.tieredReview
        syncWorkspaceState()
      } else {
        previous = desktopConfig.tieredReview
        desktopConfig.tieredReview = settings!
      }
    }, () => {
      if (profile) {
        if (previous) profile.tieredReview = previous
        else delete profile.tieredReview
        syncWorkspaceState()
      } else if (previous) desktopConfig.tieredReview = previous
    })
    broadcastState()
    return settingsSnapshot()
  })
}
registerReviewIpc()

function registerAutomationIpc(): void {
  ipcMain.handle('desktop:followup-confirm-approval',async(event,id:unknown,shown:unknown):Promise<void>=>{
    assertTrustedIpcSender(event)
    if(typeof id!=='string'||!isValidSessionId(id)||!followups)throw new Error('Unknown enrollment')
    const value=shown&&typeof shown==='object'&&!Array.isArray(shown)?shown as Record<string,unknown>:null
    if(!value||(value.kind!=='review'&&value.kind!=='text')||typeof value.head!=='string'||typeof value.base!=='string'||typeof value.ref!=='string'||typeof value.at!=='number')throw new Error('Show the approval again before confirming it')
    await followups.confirmApproval(id,{kind:value.kind,head:value.head,base:value.base,ref:value.ref,at:value.at});broadcastState()
  })
  ipcMain.handle('desktop:followup-extend',(event,id:unknown):void=>{
    assertTrustedIpcSender(event)
    if (typeof id==='string' && id.startsWith('linux-review:')) {
      if (!linuxReviews) throw new Error('Unknown Linux review')
      linuxReviews.extendLimit(id)
      return
    }
    if(typeof id!=='string'||!isValidSessionId(id)||!followups)throw new Error('Unknown enrollment')
    followups.extendLimit(id);broadcastState()
  })
  ipcMain.handle('desktop:pr-post-dismiss',(event,id:unknown):void=>{
    assertTrustedIpcSender(event)
    if(typeof id!=='string'||!isValidSessionId(id)||!prPosts)throw new Error('Unknown reply')
    prPosts.dismiss(id);broadcastState()
  })
  ipcMain.handle('desktop:followup-pause', (event,id:unknown):void=>{
    assertTrustedIpcSender(event)
    if(typeof id!=='string'||!isValidSessionId(id)||!followups)throw new Error('Unknown enrollment')
    followups.pause(id);broadcastState()
  })
  ipcMain.handle('desktop:automation-models', (event, cli:unknown) => {
    assertTrustedIpcSender(event)
    if (!SESSION_CLIS.includes(cli as SessionCli)) throw new Error('Unknown CLI')
    return getModelCatalog(cli as SessionCli)
  })
  ipcMain.handle('desktop:automation-configure',async(event,projectId:unknown,repository:unknown,template:unknown,names:unknown,id:unknown,delivery:unknown,pullReview:unknown):Promise<void>=>{
    assertTrustedIpcSender(event)
    if(typeof projectId!=='string'||typeof repository!=='string'||!AUTOMATION_TEMPLATES.includes(template as AutomationTemplate)||!Array.isArray(names)||!names.every(n=>typeof n==='string')||(id!==undefined&&typeof id!=='string'))throw new Error('Invalid automation settings')
    if (delivery !== undefined) {
      if (!validDelivery(delivery) || template !== 'assigned-issue') throw new Error('Invalid issue delivery settings')
      await checkIssueDelivery(projectId, delivery)
    }
    if (pullReview !== undefined) {
      if (!validPullReview(pullReview) || template !== 'opened-pr') throw new Error('Invalid pull request review settings')
      await checkPullReview(projectId, pullReview)
    }
    await openAutomations().configure(projectId,repository,template as AutomationTemplate,names,id as string|undefined,delivery,pullReview);broadcastState()
  })
  ipcMain.handle('desktop:automation-limits',(event,id:unknown,revision:unknown,version:unknown,daily:unknown,concurrency:unknown,confirmed:unknown)=>{
    assertTrustedIpcSender(event)
    if(typeof id!=='string'||!isValidSessionId(id)||typeof revision!=='string'||typeof version!=='string')
      throw new Error('Invalid automation limits')
    openAutomations().setLimits(id,revision,version,daily,concurrency,confirmed)
  })
  ipcMain.handle('desktop:automation-action',async(event,id:unknown,action:unknown,revision:unknown,version:unknown,confirmed:unknown):Promise<void>=>{
    assertTrustedIpcSender(event)
    if(typeof id!=='string'||!isValidSessionId(id)||!['off','preview','automatic','start','delete'].includes(String(action)))throw new Error('Invalid automation action')
    const controller=openAutomations()
    if(action==='start')await controller.startPreview(id)
    else if(action==='delete')await controller.remove(id)
    else {
      if (typeof revision !== 'string') throw new Error('Review the current rule before changing its mode')
      if(version!==undefined&&typeof version!=='string')throw new Error('Invalid limit version')
      await controller.setMode(id,action as 'off'|'preview'|'automatic',revision,version,confirmed===true)
    }
    broadcastState()
  })
  ipcMain.handle('desktop:automation-pause',async(event,paused:unknown,projectId:unknown):Promise<void>=>{
    assertTrustedIpcSender(event)
    if(typeof paused!=='boolean'||(projectId!==undefined&&(typeof projectId!=='string'||!desktopConfig.profiles.some(p=>p.id===projectId))))throw new Error('Invalid pause control')
    const request=++automaticPauseRequest,controller=openAutomations(),project=projectId as string|undefined
    if(paused)followups?.hold(project)
    else await followups?.rebaseline(project)
    if(request!==automaticPauseRequest)throw new Error('Pause changed while resuming; try again')
    await controller.setPaused(paused,project);broadcastState()
  })
}
registerAutomationIpc()

function registerMeetingIpc(): void {
  ipcMain.handle('desktop:session-chat-action', async (event, tabId: unknown, request: unknown): Promise<void> => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId) || !canControlSessionChat(event, tabId)) {
      throw new Error('Select the host session to control this chat.')
    }
    if (!request || typeof request !== 'object') throw new Error('Invalid chat action.')
    const action = request as Record<string, unknown>
    if (action.type === 'start' || action.type === 'send') {
      if (typeof action.text !== 'string' || action.text.length > MAX_SESSION_CHAT_POST_CHARS) throw new Error('Invalid chat message.')
      if (action.type === 'start') {
        const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
        if (tab?.wslDistro) return startWslChat(tab, action.wslTarget, action.text)
        if (action.wslTarget !== undefined) throw new Error('The Linux session changed. Reopen Chat.')
        const host = resolveMeetingHostTab(tabId)
        if (shuttingDown() || !host.ok || !host.hostTab || !managedTabs.has(tabId) ||
          (host.hostTab.status !== 'running' && host.hostTab.status !== 'approval-needed')) {
          throw new Error('Start a local project session before opening a chat.')
        }
        const id = meetingHub.startChat(meetingParty(tabId), action.text)
        void startMeetingReviewers({ meetingId: id, desktopTag: null, folder: null, hostTabId: tabId })
          .catch((error: unknown) => meetingHub.closeChat(id, error instanceof Error ? error.message : String(error)))
        return
      }
    }
    const { chatId } = action
    if (typeof chatId !== 'string' || !MEETING_ID_PATTERN.test(chatId)) throw new Error('Invalid chat.')
    if (action.type === 'send' && typeof action.text === 'string' && typeof action.round === 'number' && Number.isSafeInteger(action.round)) {
      if (meetingReviewers.forMeeting(chatId)?.wslReviewCurrent?.() === false) throw new Error('The Linux session changed. Start a new chat.')
      meetingHub.sendChat(tabId, chatId, action.round, action.text)
    } else if (action.type === 'stop') {
      meetingHub.stopChat(tabId, chatId)
    } else if (action.type === 'transcript' && meetingHub.chatViews(tabId).some(chat => chat.id === chatId)) {
      const folder = meetingHub.folderOf(chatId)
      if (!folder) throw new Error('The chat transcript is unavailable.')
      await meetingWrites.get(chatId)
      const error = await shell.openPath(join(folder, 'transcript.md'))
      if (error) throw new Error(error)
    } else {
      throw new Error('Invalid chat action.')
    }
  })

  /** The person's controls for a meeting: stop it, let a paused one go on, add a session, open its transcript. */
  // The meeting strip's × and Clear all: every member of a history entry at once (a closed meeting and all its runs), so
  // no half of it comes back on its own. Display only: the hub and the registries keep their records and final results.
  ipcMain.handle('desktop:hide-strip-items', async (event, request: unknown): Promise<void> => {
    assertTrustedIpcSender(event)
    const { meetings, groups } = parseStripHideRequest(request)
    for (const meetingId of meetings) {
      if (!MEETING_ID_PATTERN.test(meetingId) || !meetingHub.has(meetingId) || meetingHub.isChat(meetingId)) throw new Error('That meeting is no longer listed.')
      assertMeetingWindow(event, meetingId)
      if (meetingHub.isOpen(meetingId)) throw new Error('Only a closed meeting can be removed from the strip.')
    }
    for (const groupId of groups) {
      if (!isValidSessionId(groupId)) throw new Error('Unknown reviewer run.')
      const meetingGroup = meetingReviewers.group(groupId)
      const group = meetingGroup ?? tempReviewers.group(groupId)
      if (!group) throw new Error('That reviewer run is no longer listed.')
      assertRunWindow(event, group)
      if (group.stage !== 'ended') throw new Error('Only a finished reviewer run can be removed from the strip.')
      if (meetingGroup?.chat && (!meetingGroup.hostTabId || !canControlSessionChat(event, meetingGroup.hostTabId))) {
        throw new Error('Chat controls belong to the host session window.')
      }
    }
    stripRetention.hide({ meetings, groups })
    broadcastState()
  })

  ipcMain.handle('desktop:meeting-action', async (event, meetingId: unknown, action: unknown, tabId: unknown, role: unknown, target?: unknown): Promise<void> => {
    assertTrustedIpcSender(event)
    if (typeof meetingId !== 'string' || !MEETING_ID_PATTERN.test(meetingId)) throw new Error('Invalid meeting')
    if (meetingHub.isChat(meetingId)) throw new Error('Use the Chat dialog to control this session chat.')
    assertMeetingWindow(event, meetingId)
    if (action === 'stop') meetingHub.stop(meetingId)
    else if (action === 'invite-wsl') await inviteWslSession(event, meetingId, tabId, role, target)
    else if (action === 'resume') meetingHub.resume(meetingId)
    else if (action === 'remove') {
      // An outside agent, joined or only invited: it leaves the round, and its token answers why from now on.
      const seat = typeof tabId === 'string' ? guestMailbox.seat(tabId) : null
      if (!seat || seat.meetingId !== meetingId) throw new Error('That guest is not in this meeting')
      const reviewer = meetingReviewers.seatByGuest(seat.id)
      if (reviewer) assertRunWindow(event, reviewer.group)
      if (seat.joined) meetingHub.leave(seat.id)
      guestMailbox.close(seat.id, 'The person removed you from the meeting.')
      onMeetingReviewerSeatGone(seat.id, 'You removed it from the meeting.')
    } else if (action === 'join') {
      if (!isSessionTabId(tabId)) throw new Error('Invalid session')
      const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
      if (!tab || tab.wslDistro || tab.remote) throw new Error('Only a local session can join a meeting')
      if (tab.cli) throw new Error(`${sessionCliLabel(tab.cli)} joins as an outside agent: ask it to join the meeting by its id.`)
      // Nothing can be typed into a session without a running CLI: it would sit in the round as a reviewer that never answers.
      if (!managedTabs.has(tabId) || (tab.status !== 'running' && tab.status !== 'approval-needed')) {
        throw new Error(`"${tab.title}" is not running. Resume it, then add it to the meeting.`)
      }
      if (role !== undefined && role !== null && (typeof role !== 'string' || role.length > 200)) throw new Error('Invalid role')
      if (nativeHosts.hosting(tabId)) throw new Error(`"${tab.title}" hosts a local review. End that review before adding it to another meeting.`)
      const meeting = meetingHub.views().find((candidate) => candidate.id === meetingId)
      if (meetingReviewerPlacesUsed(meetingId) >= MAX_MEETING_PARTICIPANTS && !meeting?.participants.some((participant) => participant.tabId === tabId)) {
        throw new Error(`Meeting ${meetingId} already has ${MAX_MEETING_PARTICIPANTS} reviewers and invitations.`)
      }
      const party = meetingHub.isCoWork(meetingId) ? coWorkMeetingParty(tabId) : meetingParty(tabId)
      nativeHosts.release(tabId)
      try { meetingHub.join(party, meetingId, { role: role || null, usage: meetingReaders.get(tabId)?.usage ?? null }) }
      catch (error) { throw error instanceof MeetingError ? new Error(error.message) : error }
    } else if (action === 'use-answer') {
      if (!isSessionTabId(tabId) || meetingHub.meetingOf(tabId)?.id !== meetingId) throw new Error('Invalid session')
      const answer = sessionAnswers.get(tabId)
      if (!answer) throw new Error('That session has no answer to hand in.')
      if (!meetingHub.postAnswer(tabId, answer.text)) throw new Error('That session owes the meeting no reply now.')
      sessionAnswers.delete(tabId)
      // The person has settled what that session owed, so a handoff left uncertain no longer holds up the rounds to come.
      const sessionId = tabsState.tabs.find((candidate) => candidate.id === tabId)?.lastSessionId
      for (const delivery of deliveryViews()) if (delivery.scope === `meeting/${meetingId}` && delivery.sessionId === sessionId && delivery.state === 'uncertain') deliveryJournal?.discard(delivery.id)
      scheduleMeetingPump(0)
    } else if (action === 'transcript') {
      const folder = meetingHub.folderOf(meetingId)
      if (!folder) throw new Error('That meeting is no longer listed')
      const failure = await shell.openPath(join(folder, 'transcript.md'))
      if (failure) throw new Error(failure)
    } else throw new Error('Invalid meeting action')
  })

  /**
   * The person invites an outside agent (Claude Code, Codex CLI, …) to review: a seat with its own token, and the invitation
   * to paste into that agent, also put on the clipboard. An agent with the meeting tools needs none: it joins by meeting id.
   */
  ipcMain.handle('desktop:meeting-invite', async (event, meetingId: unknown, name: unknown, role: unknown, short: unknown): Promise<string> => {
    assertTrustedIpcSender(event)
    if (typeof meetingId !== 'string' || !MEETING_ID_PATTERN.test(meetingId)) throw new Error('Invalid meeting')
    if (meetingHub.isChat(meetingId)) throw new Error('Session chats are open to their Desktop participants only.')
    if (typeof name !== 'string' || name.length > 200) throw new Error('Invalid name')
    if (role !== undefined && role !== null && (typeof role !== 'string' || role.length > 200)) throw new Error('Invalid role')
    if (short !== undefined && typeof short !== 'boolean') throw new Error('Invalid invitation kind')
    if (short && guestMcp.url() === null) throw new Error('The meeting tools are not served, so the agent needs the full invitation.')
    // The endpoint file must be there before the guest's first call, even if no session has started the server yet.
    await meetingControl.port()
    await guestEndpointWrite
    if (!meetingHub.isOpen(meetingId)) throw new Error(`There is no open meeting ${meetingId}.`)
    assertMeetingWindow(event, meetingId)
    if (meetingReviewerPlacesUsed(meetingId) >= MAX_MEETING_PARTICIPANTS) {
      throw new Error(`Meeting ${meetingId} already has ${MAX_MEETING_PARTICIPANTS} reviewers and invitations.`)
    }
    const { seat, token } = guestMailbox.invite(meetingId, name, typeof role === 'string' ? role : null)
    await mkdir(guestSeatFolder(guestRoot(), seat.id), { recursive: true })
    const helper = join(guestRoot(), process.platform === 'win32' ? 'meeting-guest.ps1' : 'meeting-guest.sh')
    const invitation = guestInvitation({
      meetingId, role: seat.role, token, helper: guestHelperCommand(helper), tools: guestMcp.url() !== null, toolsOnly: short === true, coWork: meetingHub.isCoWork(meetingId),
    })
    clipboard.writeText(invitation)
    return invitation
  })

  ipcMain.handle('desktop:meeting-host-invite', async (event, folder: unknown, short: unknown): Promise<string> => {
    assertTrustedIpcSender(event)
    if (folder !== null && (typeof folder !== 'string' || !isAbsolute(folder) || folder.length > 4096)) throw new Error('Invalid folder')
    if (short !== undefined && typeof short !== 'boolean') throw new Error('Invalid invitation kind')
    // Checked before anything touches it: a network path would be opened by the stat below.
    if (folder !== null && !isLocalFilesystemPath(folder)) throw new Error(`${folder} is not on this computer. Pick a local project folder.`)
    if (folder !== null && !(await stat(folder).then((info) => info.isDirectory(), () => false))) throw new Error(`${folder} is not a folder`)
    return inviteHost(folder, short === true)
  })
}
registerMeetingIpc()

function registerGitNoteIpc(): void {
  // Resolve with Copilot: the task goes to the session, and the repository is claimed for it in main, so the panel's writes
  // there are refused while it works, however often the panel is closed and reopened.
  ipcMain.handle('desktop:git-resolve', (event, profileId: unknown, repoId: unknown, tabId: unknown, text: unknown): SessionTaskSend => {
    assertTrustedIpcSender(event)
    if (typeof profileId !== 'string' || !/^[0-9a-f]{16}$/.test(profileId) || typeof repoId !== 'string' || !/^repo-[1-9]\d{0,8}$/.test(repoId)
      || !isSessionTabId(tabId) || typeof text !== 'string' || text.trim() === '') throw new Error('Invalid session task')
    // Only the window that shows the session's terminal may type into it, as for its keystrokes.
    if (!ownsSessionTerminal(event, tabId)) return { result: 'refused', message: 'This session is open in another window.' }
    const actor = documentActor(event.sender)
    const current = multipleDocuments
      ? actor?.sessionId === tabId && actor.profileId === profileId
      : activeWorkspaceRegularTabId() === tabId && desktopConfig.activeProfileId === profileId
    if (!current) {
      return { result: 'refused', message: 'The current session changed. Try the task again in the current session.' }
    }
    const service = gitServiceInstance()
    if (!service) return { result: 'refused', message: 'The Git panel has stopped.' }
    const folder = service.repoFolder(event.sender.id, profileId, repoId)
    const title = tabsState.tabs.find((tab) => tab.id === tabId)?.title ?? 'A session'
    const decision = gitResolvers.request(folder, tabId, title, sessionStateOf, () => sendSessionTask(tabId, text))
    if (decision.result !== 'refused') service.requestRefresh(profileId)
    return decision
  })


  ipcMain.handle('desktop:git-notes-request', async (event, report: unknown, tabId: unknown): Promise<GitNotesRequestOutcome> => {
    const asked = validGitDiffContext(event, report)
    if (!isSessionTabId(tabId)) throw new Error('Invalid notes request')
    const refused = (message: string): GitNotesRequestOutcome => ({ result: 'refused', message })
    const tab = tabsState.tabs.find(candidate => candidate.id === tabId && candidate.workspaceProfileId === asked.profileId)
    const session = managedTabs.get(tabId)?.session
    if (!tab || !session?.acceptsInput || (tab.status !== 'running' && tab.status !== 'approval-needed')) {
      return refused('The target session is no longer running in this workspace.')
    }
    projectTools().refreshConnections()
    const ownerId = projectTools().gitNotesOwner(tabId, asked.profileId)
    if (!ownerId || !projectTools().hasGitNotesBridge(tabId)) {
      return refused('This session does not have an active Git notes bridge. Use a running local or WSL Copilot session.')
    }
    const detached = toolWindows.forSender(event.sender)?.kind === 'git'
    if (detached && tab.wslDistro) return refused('Return this Git tab to the panel to send to a WSL session.')
    if (gitNotesRequests.has(tabId)) return refused('A request for notes is already being sent to this session.')
    const senderId = event.sender.id
    const repo = gitNotesRepo(asked.profileId, senderId, asked.repoId)
    if (!repo) return refused('This repository is no longer available. Rescan repositories and try again.')
    const diff = () => gitDiffNotes().openDiffMatches(tabId, ownerId, senderId, asked)
    if (diff() !== 'same') return refused('This session would read another open diff. Close its other Git tab, or select this file there, and try again.')
    const prompt = composeAddDiffNotesPrompt({ repoName: repo.name, folder: repo.folder, path: asked.path, staged: asked.staged, wsl: Boolean(tab.wslDistro) })
    if (detached) return { result: 'paste', reason: 'detached', prompt }
    gitNotesRequests.add(tabId)
    try {
      const outcome = await submitGitNotesRequest(tabId, session, prompt, () => ownsActiveSession(event, tabId, asked.profileId), diff)
      if (outcome.result === 'paste') return { ...outcome, prompt }
      if (outcome.result === 'sent' || !outcome.typed) return { result: outcome.result }
      // Kept here, because the Git panel and any window can move or close before this answer arrives.
      keepUnsentInput(tabId, outcome.typed)
      return { result: outcome.result, typed: true }
    } finally { gitNotesRequests.delete(tabId) }
  })

  ipcMain.handle('desktop:git-diff-context', (event, report: unknown, clearTarget?: unknown): void => {
    if (report === null) {
      if (!clearTarget || typeof clearTarget !== 'object' || Array.isArray(clearTarget)) return
      const target = clearTarget as { profileId?: unknown; toolTabId?: unknown }
      const profileId = assertGitNotesSender(event, target.profileId)
      if (typeof target.toolTabId !== 'string' || !/^[a-f0-9-]{36}$/.test(target.toolTabId)) return
      gitDiffNotes().reportDiffContext(event.sender.id, null, { profileId, toolTabId: target.toolTabId })
      return
    }
    gitDiffNotes().reportDiffContext(event.sender.id, validGitDiffContext(event, report))
  })

  ipcMain.handle('desktop:git-notes-get', (event, profileId: unknown, repoId: unknown, path: unknown, staged: unknown, wholeFile?: unknown) => {
    const pid = assertGitNotesSender(event, profileId)
    if (typeof staged !== 'boolean') throw new Error('Invalid diff side')
    return gitDiffNotes().getFileNotes(pid, event.sender.id, validGitRepoId(repoId), validGitFilePath(path), staged, wholeFile === true)
  })

  ipcMain.handle('desktop:git-notes-delete', (event, profileId: unknown, repoId: unknown, path: unknown, staged: unknown, noteId: unknown) => {
    const pid = assertGitNotesSender(event, profileId)
    if (typeof staged !== 'boolean' || typeof noteId !== 'string') throw new Error('Invalid note request')
    return gitDiffNotes().deleteNoteFromUi(pid, event.sender.id, validGitRepoId(repoId), validGitFilePath(path), staged, noteId)
  })

  ipcMain.handle('desktop:git-notes-clear', (event, profileId: unknown, repoId: unknown, path: unknown, staged: unknown) => {
    const pid = assertGitNotesSender(event, profileId)
    if (typeof staged !== 'boolean') throw new Error('Invalid note request')
    return gitDiffNotes().clearFileNotesFromUi(pid, event.sender.id, validGitRepoId(repoId), validGitFilePath(path), staged)
  })

  ipcMain.handle('desktop:git-notes-delete-question', (event, profileId: unknown, repoId: unknown, path: unknown, staged: unknown, noteId: unknown, questionId: unknown) => {
    const pid = assertGitNotesSender(event, profileId)
    if (typeof staged !== 'boolean' || typeof noteId !== 'string' || typeof questionId !== 'string') throw new Error('Invalid question request')
    return gitDiffNotes().deleteQuestionFromUi(pid, event.sender.id, validGitRepoId(repoId), validGitFilePath(path), staged, noteId, questionId)
  })

  ipcMain.handle('desktop:git-notes-ask', async (event, profileId: unknown, repoId: unknown, path: unknown, staged: unknown, wholeFile: unknown, noteId: unknown, tabId: unknown, question: unknown) => {
    const pid = assertGitNotesSender(event, profileId)
    const rid = validGitRepoId(repoId)
    const filePath = validGitFilePath(path)
    if (typeof staged !== 'boolean' || typeof wholeFile !== 'boolean' || typeof noteId !== 'string' || !isSessionTabId(tabId) || typeof question !== 'string' || !question.trim()) {
      throw new Error('Invalid note question request')
    }
    const initialTab = tabsState.tabs.find(candidate => candidate.id === tabId && candidate.workspaceProfileId === pid)
    const initialSession = managedTabs.get(tabId)?.session
    if (!initialTab || !initialSession || !initialSession.acceptsInput || (initialTab.status !== 'running' && initialTab.status !== 'approval-needed')) {
      return { result: 'refused' as const, message: 'The target session is no longer running in this workspace.' }
    }
    const initialRecipientId = initialTab.lastSessionId
    projectTools().refreshConnections()
    if (!projectTools().hasGitNotesBridge(tabId)) {
      return { result: 'refused' as const, message: 'This session does not have an active Git notes bridge. Use a running local or WSL Copilot session.' }
    }
    const isDetachedGitWindow = Boolean(toolWindows.forSender(event.sender)?.kind === 'git')
    if (isDetachedGitWindow && initialTab.wslDistro) {
      return { result: 'refused' as const, message: 'Return this Git tab to the panel to send questions to a WSL session.' }
    }
    const created = await gitDiffNotes().createQuestionFromUi({
      profileId: pid,
      senderId: event.sender.id,
      repoId: rid,
      path: filePath,
      staged,
      wholeFile,
      noteId,
      question,
      targetSessionId: tabId,
    })
    const rollback = async (): Promise<void> => {
      await gitDiffNotes().deleteQuestionByFolder(pid, created.repoFolder, filePath, staged, noteId, created.questionId).catch(() => undefined)
    }
    // Re-validate identity, liveness, and bridge after async persistence so a switched/stopped session never receives a paste.
    const liveTab = tabsState.tabs.find(candidate => candidate.id === tabId && candidate.workspaceProfileId === pid)
    const liveSession = managedTabs.get(tabId)?.session
    projectTools().refreshConnections()
    const sameInitialSession = liveSession === initialSession && sameSessionRecipient(tabId, initialSession, initialRecipientId)
    if (!liveTab || !sameInitialSession || !initialSession.acceptsInput || (liveTab.status !== 'running' && liveTab.status !== 'approval-needed')) {
      await rollback()
      return { result: 'refused' as const, message: 'The target session changed or stopped before the question could be sent.' }
    }
    if (!projectTools().hasGitNotesBridge(tabId)) {
      await rollback()
      return { result: 'refused' as const, message: 'This session lost its Git notes bridge before the question could be sent.' }
    }
    const stillDetachedGitWindow = Boolean(toolWindows.forSender(event.sender)?.kind === 'git')
    if (stillDetachedGitWindow && liveTab.wslDistro) {
      await rollback()
      return { result: 'refused' as const, message: 'Return this Git tab to the panel to send questions to a WSL session.' }
    }
    const history = created.note.thread
      .filter(m => m.id !== created.questionId)
      .map(m => ({ role: m.role, text: m.text }))
    const prompt = composeNoteQuestionPrompt({
      repoName: created.repoName,
      folder: created.repoFolder,
      path: filePath,
      staged,
      noteId,
      questionId: created.questionId,
      side: created.note.side,
      startLine: created.note.startLine,
      endLine: created.note.endLine,
      title: created.note.title,
      noteBody: created.note.body,
      excerpt: created.excerpt,
      sensitive: created.sensitive,
      history,
      question,
      wsl: Boolean(liveTab.wslDistro),
    })
    const isActiveOwner = (): boolean => ownsActiveSession(event, tabId, pid)
    if (liveTab.wslDistro) {
      const wslOutcome = await sendWslGitNoteQuestion(
        tabId,
        pid,
        initialSession,
        initialRecipientId,
        prompt,
        {
          isActiveOwner,
          canPaste: () => !hasActiveReservedTurn(tabId) && projectTools().hasGitNotesBridge(tabId),
          canEnter: () => !hasActiveReservedTurn(tabId) && projectTools().hasGitNotesBridge(tabId),
          onSubmitted: () => {
            void gitDiffNotes().markQuestionSubmitted(pid, created.repoFolder, filePath, staged, noteId, created.questionId)
          },
          onAborted: rollback,
        },
      )
      if (wslOutcome.result === 'sent') return { result: 'sent' as const, questionId: created.questionId }
      if (wslOutcome.result === 'pasted') return { result: 'pasted' as const, questionId: created.questionId }
      if (wslOutcome.result === 'refused') return { result: 'refused' as const, message: wslOutcome.message }
      return { result: 'paste' as const, questionId: created.questionId, prompt }
    }
    // Auto-send only from a terminal-owning renderer to an idle Host Copilot CLI with no active reserved turn.
    const canAutoSend = !liveTab.cli && isActiveOwner()
    if (canAutoSend && !hasActiveReservedTurn(tabId)) {
      const decision = sendSessionTask(tabId, prompt, false, {
        beforePaste: () => !hasActiveReservedTurn(tabId) && projectTools().hasGitNotesBridge(tabId),
        beforeEnter: () => {
          if (hasActiveReservedTurn(tabId) || !projectTools().hasGitNotesBridge(tabId)) return false
          void gitDiffNotes().markQuestionSubmitted(pid, created.repoFolder, filePath, staged, noteId, created.questionId)
          return true
        },
        aborted: () => {
          void rollback()
        },
      })
      if (decision.result === 'sent') return { result: 'sent' as const, questionId: created.questionId }
      if (decision.result === 'refused') {
        await rollback()
        return { result: 'refused' as const, message: decision.message }
      }
    }
    return { result: 'paste' as const, questionId: created.questionId, prompt }
  })
}
registerGitNoteIpc()

function registerTerminalIpc(): void {
  ipcMain.handle('desktop:resize-tab', (event, tabId: unknown, cols: unknown, rows: unknown) => {
    assertTrustedIpcSender(event)
    if (
      !isSessionTabId(tabId)
      || typeof cols !== 'number'
      || typeof rows !== 'number'
      || !Number.isFinite(cols)
      || !Number.isFinite(rows)
      || cols < 1 || rows < 1 || cols > 1_000 || rows > 1_000
    ) {
      throw new Error('Invalid pty resize request')
    }
    if (!ownsSessionTerminal(event, tabId) || !tabsState.tabs.some((tab) => tab.id === tabId)) return
    const size = { cols: Math.max(1, Math.round(cols)), rows: Math.max(1, Math.round(rows)) }
    // Kept even when the tab has no process yet: a dormant tab's pane measures itself before its process starts.
    terminalSizes.set(tabId, size)
    managedTabs.get(tabId)?.session.resize(size.cols, size.rows)
  })
  ipcMain.handle('desktop:get-tab-backlog', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string') throw new Error('Invalid session tab')
    if (multipleDocuments && !ownsSessionTerminal(event, tabId)) throw new Error('This terminal belongs to another window')
    return managedTabs.get(tabId)?.session.recentOutputText ?? ''
  })
  // One small answer per poll: the page used to fetch the whole application state and the session's whole output for it.
  ipcMain.handle('desktop:fan-out-readiness', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId)) throw new Error('Invalid session tab')
    const managed = managedTabs.get(tabId)
    return fanOutReadiness(managed ? { poppedOut: sessionWindows.has(tabId) && !multipleDocuments, recentOutput: managed.session.recentOutputText } : null)
  })
  // The launcher has no terminal pane in Multiple mode. Only a just-created fan-out process can
  // receive this one unsent paste, and only while the prompt is ready and its document is open.
  ipcMain.handle('desktop:fan-out-paste', (event, tabId: unknown, prompt: unknown) => {
    assertMainWindowSender(event)
    if (!multipleDocuments || !isSessionTabId(tabId) || typeof prompt !== 'string' || !sessionWindows.has(tabId)) return false
    const session = managedTabs.get(tabId)?.session
    if (!session || !pendingFanOutPastes.delete(session) || !session.acceptsInput || !session.bracketedPaste
      || heldInput.has(tabId) || sessionDialogMayBeOpen(tabId)
      || fanOutReadiness({ poppedOut: false, recentOutput: session.recentOutputText }) !== 'ready') return false
    writePromptPaste(tabId, session, taskPasteSequence(prompt))
    return true
  })
  ipcMain.handle('desktop:get-tab-snapshot', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId)) throw new Error('Invalid session tab')
    if (multipleDocuments && !ownsSessionTerminal(event, tabId)) throw new Error('This terminal belongs to another window')
    return { data: managedTabs.get(tabId)?.session.recentOutputText ?? '', sequence: sessionOutputSequences.get(tabId) ?? 0 }
  })
  ipcMain.handle('desktop:open-settings', (event) => {
    assertTrustedIpcSender(event, true)
    return showSettingsWindow()
  })
  ipcMain.handle('desktop:show-session-log', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId) || !tabsState.tabs.some((tab) => tab.id === tabId)) throw new Error('Invalid session tab')
    return showSessionLog(tabId)
  })
  ipcMain.handle('desktop:copy-diagnostics', (event) => {
    assertTrustedIpcSender(event)
    copyDiagnosticsToClipboard()
  })
  ipcMain.handle('desktop:read-clipboard-text', (event) => {
    assertTrustedIpcSender(event)
    return clipboard.readText()
  })
  ipcMain.handle('desktop:copy-text', (event, text: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof text !== 'string') throw new Error('Invalid clipboard text')
    // Keep an accidentally huge terminal selection from blocking Electron's
    // main process while still allowing comfortably large command output.
    if (text.length > 1_000_000) throw new Error('Clipboard text is too large')
    clipboard.writeText(text)
  })
  ipcMain.handle('desktop:show-terminal-context-menu', (event, text: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof text !== 'string' || text.length === 0) throw new Error('Invalid clipboard text')
    if (text.length > 1_000_000) throw new Error('Clipboard text is too large')
    const owner = BrowserWindow.fromWebContents(event.sender)
    Menu.buildFromTemplate([
      { label: 'Copy', click: () => clipboard.writeText(text) },
    ]).popup(owner ? { window: owner } : {})
  })
  ipcMain.handle('desktop:terminal-pr-preview', async (event, tabId: unknown, id: unknown, url: unknown, processId: unknown): Promise<TerminalPullPreview> => {
    assertTrustedIpcSender(event)
    const target = parseTerminalPullUrl(url)
    if (!isSessionTabId(tabId) || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || !target) return { kind: 'unavailable' }
    const context = terminalPullContext(event, tabId)
    if (!context || context.tab.processId !== processId) return { kind: 'cancelled' }
    terminalPullRequests.get(tabId)?.controller.abort()
    const controller = new AbortController()
    const current = () => !controller.signal.aborted && terminalPullContext(event, tabId)?.identity === context.identity
    const entry = { id, sender: event.sender, controller, current }
    terminalPullRequests.set(tabId, entry)
    const destroyed = () => controller.abort()
    event.sender.once('destroyed', destroyed)
    try {
      const authorized = await authorizeTerminalPullPreview(target, current,
        () => terminalPullRepository(context.folder, context.tab.launchWorktreePath, controller.signal, meetingGitRunner), async repository => {
        const owner = BrowserWindow.fromWebContents(event.sender)
        if (!owner) return false
        const consent = await dialog.showMessageBox(owner, {
          type: 'question', title: 'Preview GitHub PR', message: `Read ${target.owner}/${target.repository} with your signed-in GitHub account?`,
          detail: `Workspace repository: ${repository ?? 'Unknown'}\n${target.url}`,
          buttons: ['Cancel', 'Preview'], defaultId: 0, cancelId: 0, signal: controller.signal,
        })
        return consent.response === 1
      })
      if (!authorized) return { kind: 'cancelled' }
      return await readTerminalPullPreview(target, app.getPath('userData'), controller.signal, current)
    } catch {
      return { kind: current() ? 'unavailable' : 'cancelled' }
    } finally {
      event.sender.removeListener('destroyed', destroyed)
      if (terminalPullRequests.get(tabId) === entry) terminalPullRequests.delete(tabId)
    }
  })
  ipcMain.handle('desktop:cancel-terminal-pr-preview', (event, tabId: unknown, id: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId)) return
    const request = terminalPullRequests.get(tabId)
    if (request?.sender === event.sender && request.id === id) request.controller.abort()
  })
  ipcMain.handle('desktop:retry-resolution', (event) => {
    assertTrustedIpcSender(event)
    return retryResolution()
  })
  ipcMain.handle('desktop:install-copilot', async (event) => {
    assertTrustedIpcSender(event)
    await maintainCopilotCli('install')
    return snapshot()
  })
  ipcMain.handle('desktop:connect-remote-session', (event, sessionId: unknown, workspace: unknown) => {
    assertTrustedIpcSender(event)
    if (!isRemoteSessionId(sessionId)) throw new Error('Enter a valid remote session or task ID')
    const profile = activeWorkspaceProfile(desktopConfig)
    if (!profile || workspace !== workspaceIdentity(profile)) throw new Error('The selected workspace changed. Reopen Connect to remote.')
    if (profile.wsl) assertMainWindowSender(event)
    return createSessionTab(profile, 'new', null, [], sessionId)
  })
  ipcMain.handle('desktop:open-external-url', async (event, url: unknown) => {
    assertTrustedIpcSender(event)
    await openWorkflowUrl(url)
  })
}
registerTerminalIpc()

function registerFileIpc(): void {
  ipcMain.handle('desktop:reveal-path', async (event, tabId: unknown, candidate: unknown): Promise<RevealPathResult> => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 4_096) {
      throw new Error('Invalid file path')
    }
    if (!isSessionTabId(tabId) || !isLocalFilesystemPath(candidate)) throw new Error('Only local file paths can be revealed')
    const tab = tabsState.tabs.find((item) => item.id === tabId)
    if (!tab) throw new Error('Invalid session tab')
    const owningProfile = desktopConfig.profiles.find((profile) => profile.id === tab.workspaceProfileId)
    if (!owningProfile) throw new Error('The session workspace is unavailable')
    if (owningProfile.wsl) return { ok: false, reason: 'outside-workspace' }
    const baseDirectory = owningProfile.path
    const resolved = resolve(baseDirectory, candidate)
    if (!desktopConfig.openFilesOutsideWorkspace && !isPathWithinRoot(baseDirectory, resolved)) return { ok: false, reason: 'outside-workspace' }
    // A path-shaped token is not necessarily a real file (e.g. a diff header).
    // Report ordinary misses as a result so the renderer can give quiet feedback.
    if (!(await pathExists(resolved))) return { ok: false, reason: 'missing' }
    shell.showItemInFolder(resolved)
    return { ok: true }
  })



  ipcMain.handle('desktop:workspace-folder-list', async (event, profileId: unknown, tabId: unknown, relative: unknown, refresh: unknown, expectedRoot: unknown) => {
    const context = workspaceFolderContext(event, profileId, tabId)
    if (expectedRoot !== undefined && expectedRoot !== context.root) throw new Error('The session changed. Refresh the folder.')
    try {
      const listing = context.profile.wsl
        ? await (await wslFolderClient(context, refresh === true)).call({ op: 'list', path: relative })
        : await listWorkspaceFolder(context.root, relative)
      // Reselecting the active Files tab bumps the selection revision without starting another listing.
      // Validate the current tab and checkout here. Only opening a file needs an uninterrupted selection.
      return workspaceFolderContextCurrent(event, context) ? listing : null
    } catch (error) {
      if (workspaceFolderContextCurrent(event, context)) throw error
      return null
    }
  })

  ipcMain.handle('desktop:workspace-folder-open', async (event, profileId: unknown, tabId: unknown, relative: unknown, expectedRoot: unknown): Promise<WorkspaceFolderOpenResult> => {
    const context = workspaceFolderContext(event, profileId, tabId)
    if (expectedRoot !== undefined && expectedRoot !== context.root) return { ok: false, reason: 'canceled' }
    if (context.profile.wsl) {
      const client = await wslFolderClient(context, true)
      if (!workspaceFolderContextCurrent(event, context, true)) return { ok: false, reason: 'canceled' }
      const file = await client.call({ op: 'open', path: relative })
      if (!workspaceFolderContextCurrent(event, context, true)) return { ok: false, reason: 'canceled' }
      if (!file.ok) return file
      return showFileInPanel(context.profileId, { root: context.root, path: file.path }, { ...(multipleDocuments && context.owner ? { ownerId: context.owner } : {}), dock: true, originFolderId: context.tabId })
    }
    const file = await workspaceFolderEntry(context.root, relative, 'file')
    if (!workspaceFolderContextCurrent(event, context, true)) return { ok: false, reason: 'canceled' }
    if (!file.ok) return file
    const location = { root: hostPath.resolve(context.root), path: file.canonical }
    const equivalent = await equivalentFileLocations(context.root, location, file.realRoot)
    if (!workspaceFolderContextCurrent(event, context, true)) return { ok: false, reason: 'canceled' }
    const opened = showFileInPanel(context.profileId, location, { ...(multipleDocuments && context.owner ? { ownerId: context.owner } : {}), dock: true, equivalent, originFolderId: context.tabId })
    return opened.ok ? { ok: true } : opened
  })

  /**
   * Open a clicked path in a File tab. `source` says where the click was: a session terminal (relative paths start at the
   * session's folder), a File tab (a link in a Markdown file, relative to that file) or a Git panel repository folder.
   * Folders, and clicks in a session's own window, are shown in the file manager as before.
   */
  ipcMain.handle('desktop:open-file', async (event, source: unknown, candidate: unknown, location: unknown): Promise<OpenFileResult> => {
    assertTrustedIpcSender(event)
    const from = source as { tabId?: unknown; profileId?: unknown; fileTabId?: unknown; folder?: unknown } | null
    if (!from || typeof from !== 'object' || typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 4_096 || !isLocalFilesystemPath(candidate)) throw new Error('Invalid file path')
    let profile: WorkspaceProfile | undefined
    let base: string
    let roots: string[]
    if (from.tabId !== undefined) {
      if (!isSessionTabId(from.tabId)) throw new Error('Invalid session tab')
      const tab = tabsState.tabs.find(item => item.id === from.tabId)
      if (!tab || (multipleDocuments && !ownsSessionTerminal(event, tab.id))) throw new Error('Invalid session tab')
      profile = desktopConfig.profiles.find(item => item.id === tab.workspaceProfileId)
      if (!profile) throw new Error('The session workspace is unavailable')
      if (profile.wsl) {
        if (tab.remote) return { ok: false, reason: 'outside-workspace' }
        if (!ownsSessionTerminal(event, tab.id)) throw new Error('Invalid session window.')
        // Relative paths start where the session runs.
        return openWslFile(event, profile, tab.wslWorktree?.path ?? profile.wsl.root, candidate, location, [tab.wslWorktree?.path], tab.id)
      }
      roots = await fileRoots(profile, [tab.worktree?.path, tab.launchWorktreePath, tab.remote ? null : tab.sessionCwd])
      // Relative paths start where the session runs, when that is a folder a File tab may read.
      const cwd = tab.remote ? null : tab.sessionCwd ?? tab.worktree?.path ?? tab.launchWorktreePath
      base = cwd && hostPath.isAbsolute(cwd) && roots.some(root => isSameOrInside(cwd, root)) ? cwd : roots[0]!
    } else {
      // A link in a File tab's or Git tab's own window opens in its workspace's panel, as from the main window.
      const windowed = toolWindows.forSender(event.sender)
      if (typeof from.fileTabId === 'string') assertFileTabSender(event, from.profileId, from.fileTabId)
      if ((event.sender !== mainWindow?.webContents && documentActor(event.sender)?.profileId !== from.profileId && !(windowed && windowed.profileId === from.profileId && (typeof from.fileTabId !== 'string' || from.fileTabId === windowed.tabId)))
        || typeof from.profileId !== 'string') throw new Error('Invalid file request')
      profile = desktopConfig.profiles.find(item => item.id === from.profileId)
      if (!profile) throw new Error('The workspace is unavailable')
      if (typeof from.fileTabId === 'string') {
        const opener = await trustedFile(profile.id, from.fileTabId, 'explicit')
        if (opener.guest) return openWslFile(event, profile, posix.dirname(posix.join(opener.guest.root, opener.file.path)), candidate, location, [opener.guest.root])
        if (profile.wsl) return { ok: false, reason: 'outside-workspace' }
        if (!opener.trusted) return { ok: false, reason: 'outside-workspace' }
        roots = await fileRoots(profile, [opener.file.root])
        base = hostPath.dirname(hostPath.resolve(opener.file.root, opener.file.path))
      } else if (profile.wsl && typeof from.folder === 'string') {
        return openWslFile(event, profile, from.folder, candidate, location, wslSessionWorktrees(profile.id))
      } else if (typeof from.folder === 'string' && hostPath.isAbsolute(from.folder)) {
        roots = await fileRoots(profile, [from.folder])
        base = from.folder
      } else throw new Error('Invalid file request')
    }
    const target = hostPath.resolve(base, candidate)
    let located = locateInRoots(roots, target) ?? (desktopConfig.openFilesOutsideWorkspace ? await outsideLocation(target, roots) : null)
    if (!located) return { ok: false, reason: 'outside-workspace' }
    // A path inside the workspace can lead out of it through a link. With the setting on, it is read where it really is.
    if (located.path !== '' && desktopConfig.openFilesOutsideWorkspace && (await resolveInRoot(located.root, located.path)).ok === false) {
      const outside = await outsideLocation(target, roots)
      if (outside) located = outside
    }
    if (located.path === '') {
      // The workspace folder or a worktree folder itself: a folder, so it is shown in the file manager.
      if (!(await pathExists(located.root))) return { ok: false, reason: 'missing' }
      shell.showItemInFolder(located.root)
      return { ok: true, revealed: true }
    }
    const resolved = await resolveInRoot(located.root, located.path)
    if (!resolved.ok) return { ok: false, reason: resolved.reason === 'outside' ? 'outside-workspace' : 'missing' }
    const info = await Promise.race([stat(resolved.absolute).catch(() => null), new Promise<null>(done => { setTimeout(() => done(null), 3_000).unref() })])
    if (!info) return { ok: false, reason: 'missing' }
    const where = location as { line?: unknown; column?: unknown; reveal?: unknown } | null | undefined
    const file = { root: located.root, path: resolved.canonical }
    const equivalent = info.isFile() && where?.reveal !== true ? await equivalentFileLocations(localFolder(profile), file) : []
    const fromToolWindow = from.tabId === undefined ? toolWindows.forSender(event.sender) : undefined
    const ownerId = documentActor(event.sender)?.ownerId ?? (multipleDocuments && fromToolWindow ? projectTools().detachedTab(profile.id, fromToolWindow.tabId)?.ownerId : undefined)
    if (!info.isFile() || where?.reveal === true || (!ownerId && !fromToolWindow && (event.sender !== mainWindow?.webContents || profile.id !== desktopConfig.activeProfileId))) {
      shell.showItemInFolder(resolved.absolute)
      return { ok: true, revealed: true }
    }
    if (fromToolWindow) {
      // Opened in the workspace's panel: its workspace, and the session owning the tab the link was in, come forward first.
      await activateToolProject(profile.id, projectTools().detachedTab(fromToolWindow.profileId, fromToolWindow.tabId)?.ownerId)
    }
    // The tab is kept under the file system's own spelling of the path, so another spelling finds the same tab.
    const opened = showFileInPanel(profile.id, { ...file, ...filePosition(where) }, { equivalent, ...(ownerId ? { ownerId } : {}) })
    if (!opened.ok) return opened
    if (!ownerId && fromToolWindow && !opened.windowed && mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show(); mainWindow.focus()
    }
    return { ok: true }
  })

  ipcMain.handle('desktop:file-quote', async (event, profileId: string, fileId: string, quote: FileQuote): Promise<string> => {
    assertTrustedIpcSender(event)
    panelActor(event, profileId)
    if (!mainWindow || typeof profileId !== 'string' || typeof fileId !== 'string' || typeof quote?.target?.id !== 'string'
      || typeof quote.root !== 'string' || typeof quote.path !== 'string' || !quote.selection) throw new Error('Invalid file selection.')
    const window = BrowserWindow.fromWebContents(event.sender) ?? mainWindow
    if (requestingToolPrompts.has(window.id)) return 'A prompt confirmation is already open.'
    const key = window.id
    requestingToolPrompts.add(key)
    try {
      const before = quoteDestination(event, profileId, fileId, quote)
      const recheck = () => {
        const now = quoteDestination(event, profileId, fileId, quote)
        if (now.session !== before.session || now.draft !== before.draft || now.revision !== before.revision || now.output !== before.output
          || now.cwd !== before.cwd || now.project !== before.project || now.owner !== before.owner
          || now.guest?.name !== before.guest?.name || now.relay !== before.relay || now.recipient !== before.recipient
          || now.confirmRecipient !== before.confirmRecipient || now.selectionRevision !== before.selectionRevision || now.openRevision !== before.openRevision) {
          throw new Error('The session or selection changed. Select the text again.')
        }
        return now
      }
      const { response } = await dialog.showMessageBox(window, { type: 'question', title: 'Quote in prompt',
        message: 'Is the idle CLI prompt visible in “' + before.title + '”?',
        detail: (before.confirmRecipient || (before.guest && !quote.target.lastSessionId)
          ? 'Confirm this is the intended conversation. Desktop cannot verify the current conversation.\n\n' : '')
          + 'Check that no menu or approval is open. The selection will be added to the draft without sending it.',
        buttons: ['Cancel', 'Quote in prompt'], defaultId: 0, cancelId: 0, noLink: true })
      if (response !== 1) return ''
      let text: string
      if (before.guest) {
        const verifyCheckout = async () => {
          recheck()
          const { guest } = await trustedFile(profileId, fileId, 'explicit')
          recheck()
          if (!guest || guest.root !== before.cwd || wslKey(guest) !== quote.root) throw new Error('The Linux checkout changed. Reopen the file.')
        }
        await verifyCheckout()
        const source = await wsl.forSession(profileId, before.cwd).call({ op: 'quote-source', path: quote.path, revision: quote.revision })
        if (source.path !== quote.path || typeof source.text !== 'string') throw new Error('The file changed. Select the text again.')
        text = composeFileQuote(quote.path, source.text, quote)
        await verifyCheckout()
      } else text = await readFileQuote(before.project, before.cwd, quote)
      const now = recheck()
      if (before.guest) wslReviewIntents.get(now.session)?.invalidate()
      writePromptPaste(now.id, now.session, taskPasteSequence((now.draft.empty ? '' : '\n\n') + text))
      return 'Quote added. Review the draft before sending.'
    } catch (error) {
      return error instanceof Error && !('code' in error) ? error.message : 'Could not read the file. Select the text again.'
    } finally { requestingToolPrompts.delete(key) }
  })

  ipcMain.handle('desktop:file-read', async (event, profileId: unknown, toolTabId: unknown, known: unknown, reload: unknown, poll: unknown): Promise<FileViewResult> => {
    assertFileTabSender(event, profileId, toolTabId)
    const background = poll === true && reload !== true
    const { file, trusted, guest, workspace } = await trustedFile(profileId, toolTabId, reload === true ? 'explicit' : background ? 'poll' : 'passive')
    const revision = typeof known === 'string' && known.length <= 64 ? known : null
    // `guest.root` is the workspace's folder or a worktree Linux has just confirmed: the read is rooted in that folder.
    if (guest && typeof profileId === 'string' && typeof toolTabId === 'string') {
      const client = reload === true ? wsl.forSession(profileId, guest.root)
        : background ? connectedFileClient(profileId, guest.root) : await wsl.passive(profileId, guest.root)
      const raw = await client.call({ op: 'read', path: file.path, known: revision, ...(background ? { poll: true } : {}) })
      const result = raw.status === 'email-bytes' ? await previewWslEmail(file.path, raw) : raw
      assertFileTabSender(event, profileId, toolTabId)
      const current = projectTools().fileTab(profileId, toolTabId)
      if (current.root !== file.root || current.path !== file.path) return { status: 'root-missing' }
      // Use only the existing read and local name checks for the button. No share or distribution probes.
      const supported = process.platform === 'win32' && !!wslCopyPath(guest, file.path)
      if (result.status === 'ok') {
        result.copyable = supported && validCopySize(result.size)
        const kind = result.kind === 'other' && result.reason === 'too-large' ? result.viewer : result.kind
        result.openable = result.openable && supported && wslOpenable(guest, file.path, result.size, kind)
        if (!supported) result.windowsPathError = 'Windows needs compatible names and a path of up to 259 characters. Use Copy path to work in Linux.'
      }
      if (result.status === 'unchanged') {
        if (supported) delete result.copyable // The displayed revision already includes size.
        else result.copyable = false
      }
      return result
    }
    if (!trusted) return { status: 'root-missing' }
    const result = await readFileView(file.root, file.path, revision)
    // Workspace membership can change independently of the file. Keep the viewer's cached bytes and zoom.
    if (result.status === 'ok' || result.status === 'unchanged') {
      result.copyable = Boolean(workspace && (await workspaceFolderEntry(file.root, file.path, 'file')).ok)
    }
    return result
  })
}
registerFileIpc()

let openingEmailAttachment = false

function registerFileAssetIpc(): void {
  ipcMain.handle('desktop:file-open-email-attachment', async (event, profileId: unknown, toolTabId: unknown, digest: unknown, index: unknown): Promise<void> => {
    assertFileTabSender(event, profileId, toolTabId)
    if (typeof profileId !== 'string' || typeof toolTabId !== 'string' || typeof digest !== 'string' || typeof index !== 'number') throw new Error('Invalid attachment request')
    if (openingEmailAttachment) throw new Error('An email attachment is already opening')
    openingEmailAttachment = true
    try {
      const wslFile = projectTools().fileTab(profileId, toolTabId).root.startsWith('wsl:')
      const assertCurrent = wslFile ? bindFileSelection(event, profileId, toolTabId) : undefined
      const { file, trusted, guest } = await trustedFile(profileId, toolTabId, 'explicit')
      if (!trusted && !guest) throw new Error('The email is no longer available')
      let revision: string | undefined
      const readAttachment = async () => {
        if (!guest) return readEmailAttachment(file.root, file.path, digest, index)
        assertCurrent?.()
        const raw = await wsl.forSession(profileId, guest.root).call({ op: 'read', path: file.path, known: null })
        if (raw.status !== 'email-bytes') return null
        revision = raw.revision
        return emailAttachmentFromBytes(file.path, checkedWslEmail(file.path, raw), digest, index)
      }
      const attachment = await readAttachment()
      if (!attachment) throw new Error('This attachment cannot be opened. Reload the email if it changed.')
      assertCurrent?.()
      await openStagedEmailAttachment(app.getPath('userData'), attachment, async path => {
        const current = await trustedFile(profileId, toolTabId, 'explicit')
        if (current.file.root !== file.root || current.file.path !== file.path) throw new Error('The email is no longer available')
        if (guest) {
          if (!current.guest || !revision || (await wsl.forSession(profileId, guest.root).call({
            op: 'read', path: file.path, known: revision,
          })).status !== 'unchanged') throw new Error('Reload the email and try again.')
          assertCurrent?.()
        } else if (!current.trusted) throw new Error('The email is no longer available')
        assertFileTabSender(event, profileId, toolTabId)
        return shell.openPath(path)
      })
    } finally { openingEmailAttachment = false }
  })
  ipcMain.handle('desktop:file-asset', async (event, profileId: unknown, toolTabId: unknown, href: unknown): Promise<string | null> => {
    assertFileTabSender(event, profileId, toolTabId)
    if (typeof profileId !== 'string' || typeof toolTabId !== 'string' || typeof href !== 'string' || !href || href.length > 2048) return null
    const source = await trustedFile(profileId, toolTabId, 'poll').catch(() => null)
    if (!source) return null
    const { file, trusted, guest } = source
    if (!guest) return trusted ? readFileAsset(file.root, file.path, href) : null
    const data = await wsl.existingSession(profileId, guest.root)?.call({ op: 'file-asset', path: file.path, href })
    assertFileTabSender(event, profileId, toolTabId)
    const current = projectTools().fileTab(profileId, toolTabId)
    return current.root === file.root && current.path === file.path && typeof data === 'string'
      && /^data:image\/(?:png|jpeg|gif|webp|bmp|x-icon|avif);base64,[A-Za-z0-9+/]+=*$/.test(data) ? data : null
  })
  ipcMain.handle('desktop:viewer-asset', async (event, kind: unknown, filename: unknown): Promise<Uint8Array> => {
    // PDF resources, for a File tab in the main window or in its own window.
    assertTrustedIpcSender(event)
    if (toolWindows.forSender(event.sender)?.kind !== 'file') panelActor(event)
    return readViewerAsset(rendererPath('pdf'), kind, filename)
  })
  ipcMain.handle('desktop:file-watch', async (event, profileId: unknown, toolTabId: unknown, on: unknown): Promise<void> => {
    assertTrustedIpcSender(event)
    if (event.sender !== mainWindow?.webContents && !documentActor(event.sender) && !toolWindows.forSender(event.sender)) throw new Error('File tabs belong to the window that shows them')
    if (typeof profileId !== 'string' || typeof toolTabId !== 'string') throw new Error('Invalid file tab')
    // Stopping never fails: the panel stops watching as it goes away, which can be after its tab closed. Main ignores a
    // start or stop from a window that no longer shows the tab, and checks again once the file is resolved.
    if (on !== true) { projectTools().watchFile(profileId, toolTabId, null, event.sender.id); return }
    const { file, trusted } = await trustedFile(profileId, toolTabId)
    projectTools().watchFile(profileId, toolTabId, trusted ? hostPath.resolve(file.root, file.path) : null, event.sender.id)
  })
}
registerFileAssetIpc()

// The clipboard is shared by all File windows. A later copy supersedes an older one still checking the disk.
let fileCopyRequest = 0
let fileViewerRequest = 0

function registerFileCommandIpc(): void {
  ipcMain.handle('desktop:file-command', async (event, profileId: unknown, toolTabId: unknown, command: unknown, revision: unknown): Promise<void> => {
    assertFileTabSender(event, profileId, toolTabId)
    const request = command === 'copy-file' || command === 'copy-path' ? ++fileCopyRequest : null
    const assertLatest = () => {
      if (request !== fileCopyRequest) throw new Error('A newer copy replaced this request.')
    }
    const windowsView = (command === 'open' || command === 'reveal') && typeof profileId === 'string' && typeof toolTabId === 'string'
      && projectTools().fileTab(profileId, toolTabId).root.startsWith('wsl:')
    if (command === 'copy-file' || windowsView) {
      if (typeof profileId !== 'string' || typeof toolTabId !== 'string' || typeof revision !== 'string' || revision.length !== 64) throw new Error('Reload the file and try again.')
      const viewer = windowsView ? ++fileViewerRequest : null
      const selected = bindFileSelection(event, profileId, toolTabId)
      const assertCurrent = () => {
        if (viewer === null) assertLatest()
        else if (viewer !== fileViewerRequest) throw new Error('A newer viewing request replaced this one.')
        selected()
      }
      const { file, workspace, guest } = await trustedFile(profileId, toolTabId, 'explicit')
      if (guest) {
        const target = { ...guest }
        if (!wslCopyPath(target, file.path)) throw new Error('Windows cannot use this path. Check the names and the 259-character limit, or use Copy path in Linux.')
        const path = await verifiedWslPath(target, file.path, command, async () => {
          assertCurrent()
          const current = await trustedFile(profileId, toolTabId, 'explicit')
          if (!current.guest || current.guest.name !== target.name || wslKey(current.guest) !== wslKey(target)
            || current.file.path !== file.path) throw new Error('Select the WSL file again.')
          assertCurrent()
          const client = wsl.forSession(profileId, target.root)
          return command === 'reveal'
            ? client.call({ op: 'reveal-size', path: file.path, revision })
            : client.call({ op: 'file-proof', path: file.path, revision, forOpen: command === 'open' })
        }, checkDistribution, assertCurrent)
        assertCurrent()
        if (command === 'copy-file') return writeFileReference(path)
        if (command === 'reveal') return shell.showItemInFolder(path)
        const failure = await shell.openPath(path)
        if (failure) throw new Error('Windows could not open this WSL file. Check the default app and share, or use Reveal in Explorer.')
        return
      }
      if (windowsView) throw new Error('The WSL worktree is unavailable. Reopen the file.')
      if (!workspace) throw new Error(file.root.startsWith('wsl:')
        ? 'The WSL worktree is unavailable. Reopen the file.'
        : 'Copy file is only available for local workspace files.')
      return copyWorkspaceFile(file.root, file.path, revision, async () => {
        assertCurrent()
        const current = await trustedFile(profileId, toolTabId)
        if (!current.workspace || current.file.root !== file.root || current.file.path !== file.path) throw new Error('Select the file again.')
      }, assertCurrent)
    }
    const { file, trusted, guest } = await trustedFile(profileId, toolTabId, 'explicit')
    if (guest) {
      if (command !== 'copy-path') throw new Error('Open this file from the Linux terminal.')
      assertLatest()
      await clipboard.writeText(posix.join(guest.root, file.path))
      return
    }
    const resolved = trusted ? await resolveInRoot(file.root, file.path) : null
    if (!resolved?.ok) throw new Error('The file is no longer available')
    if (command === 'reveal') shell.showItemInFolder(resolved.absolute)
    else if (command === 'copy-path') {
      assertLatest()
      await clipboard.writeText(resolved.absolute)
    } else if (command === 'open') {
      // Only files the panel can show are opened, and never programs or scripts; the panel offers Reveal in folder for the rest.
      const openable = await fileOpenable(file.root, file.path)
      if (!openable) throw new Error('This kind of file is not opened from here. Use Reveal in folder.')
      const failure = await shell.openPath(openable)
      if (failure) throw new Error(failure)
    } else throw new Error('Unknown file command')
  })
}
registerFileCommandIpc()

// --- IPC: settings window ----------------------------------------------
const measureLocalStorage = createLocalStorageMeasure(() => app.getPath('userData'))
let checkpointSettingsWrites = 0
let localStorageRevision = 0

function registerSettingsIpc(): void {
  ipcMain.handle('desktop-settings:measure-local-storage', async (event): Promise<LocalStorageResult> => {
    assertTrustedSettingsSender(event)
    if (!settingsWindow || settingsWindow.isDestroyed() || event.sender !== settingsWindow.webContents
      || event.senderFrame !== settingsWindow.webContents.mainFrame) {
      throw new Error('Local storage measurement requires the Settings window.')
    }
    if (checkpointSettingsWrites) return { status: 'checkpoint-update' }
    const revision = localStorageRevision
    const result = await measureLocalStorage(revision)
    return revision === localStorageRevision ? result : { status: 'checkpoint-update' }
  })
  ipcMain.handle('desktop-settings:get', (event) => {
    assertTrustedSettingsSender(event, true)
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:model-catalog', (event, cli: unknown, reload: unknown, profileId?: unknown) => {
    assertTrustedSettingsSender(event, true)
    if (!isReviewerCli(cli) || typeof reload !== 'boolean') throw new Error('Invalid model catalog request')
    if (profileId !== undefined) {
      if ((cli!=='claude' && cli!=='codex') || typeof profileId!=='string'
        || !desktopConfig.profiles.some(p=>p.id===profileId && p.wsl && !p.general)) throw new Error('Invalid Linux catalog request.')
      return wsl.forProfile(profileId).call({op:'tier-catalog',cli})
    }
    return getModelCatalog(cli, reload)
  })
  ipcMain.handle('desktop-settings:update-preferences', async (event, preferences: unknown) => {
    assertTrustedSettingsSender(event)
    if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)) {
      throw new Error('Invalid desktop preferences')
    }
    const values = preferences as Record<string, unknown>
    if (typeof values.turnCheckpoints !== 'boolean') return updateDesktopPreferences(values)
    // This spans the preference write and checkpoint deletion, even if Settings is reopened.
    localStorageRevision++
    checkpointSettingsWrites++
    try {
      return await updateDesktopPreferences(values)
    } finally {
      checkpointSettingsWrites--
    }
  })

  ipcMain.handle('desktop-settings:clear-shared-browser-data', async (event) => {
    assertTrustedSettingsSender(event)
    const userData = app.getPath('userData')
    const { partition } = browserProfilePaths(userData, SHARED_BROWSER_PROFILE_ID)
    // Signs every session out of the shared profile; open pages stay where they are.
    if (!projectToolService?.hasPartition(partition) && !await browserProfileHasPartition(userData, SHARED_BROWSER_PROFILE_ID)) return
    let failed = false
    await clearBrowserStorage(electronSession.fromPartition(partition), message => { failed = true; logBrowserError(message) })
    if (failed) throw new Error('Some shared browser data could not be cleared. See the app log.')
  })
  ipcMain.handle('desktop-settings:clear-meeting-permissions', async (event) => {
    assertTrustedSettingsSender(event)
    await meetingGrants().clear()
  })
  ipcMain.handle('desktop-settings:clear-browser-history', async (event) => {
    assertTrustedSettingsSender(event)
    const history = sharedBrowserHistory()
    history.clear()
    await history.flush()
  })
  ipcMain.handle('desktop-settings:set-launch-at-login', (event, enabled: unknown) => {
    assertTrustedSettingsSender(event)
    if (typeof enabled !== 'boolean') throw new Error('Invalid launch-at-login preference')
    setLaunchAtLogin(enabled)
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:update-workspace-defaults', async (event, edit: DefaultsEdit) => {
    assertTrustedSettingsSender(event)
    let undo: (() => void) | undefined
    await persistReviewerSettings(() => prepareDefaultsEdit(desktopConfig, edit).required, catalogs => {
      undo = prepareDefaultsEdit(desktopConfig, edit).apply(catalogs)
      syncWorkspaceState()
    }, () => {
      if (!undo) return
      undo()
      syncWorkspaceState()
      broadcastState()
    })
    broadcastState()
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:update-workspace-profile', async (
    event,
    profileId: unknown,
    name: unknown,
    permissionPreset: unknown,
    defaultResumeMode: unknown,
    launch: unknown,
    otherCli: unknown,
    reviewerEntries?: unknown,
    reviewerOverride?: unknown,
    changes?: unknown,
    useDesktopDefaults?: unknown,
    prVerificationMode?: unknown,
  ) => {
    assertTrustedSettingsSender(event)
    if (
      typeof profileId !== 'string'
      || typeof name !== 'string'
      || typeof permissionPreset !== 'string'
      || typeof defaultResumeMode !== 'string'
      || !launch
      || typeof launch !== 'object'
      || Array.isArray(launch)
      || (otherCli !== undefined && (typeof otherCli !== 'object' || otherCli === null || Array.isArray(otherCli)))
      || (reviewerEntries !== undefined && reviewerEntries !== null && !Array.isArray(reviewerEntries))
      || (reviewerOverride !== undefined && typeof reviewerOverride !== 'boolean')
    ) {
      throw new Error('Invalid workspace profile')
    }
    await updateWorkspaceProfile(
      profileId,
      name,
      permissionPreset as PermissionPreset,
      defaultResumeMode as ResumeMode,
      launch as SessionLaunchConfig,
      otherCli,
      reviewerEntries,
      reviewerOverride,
      changes,
      useDesktopDefaults,
      prVerificationMode,
    )
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:remove-workspace-profile', async (event, profileId: unknown) => {
    assertTrustedSettingsSender(event)
    if (typeof profileId !== 'string') throw new Error('Invalid workspace profile')
    await removeWorkspace(profileId)
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:update-provider', async (event, provider: unknown) => {
    assertTrustedSettingsSender(event)
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) {
      throw new Error('Invalid Copilot provider configuration')
    }
    const value = provider as Record<string, unknown>
    if (
      !isCopilotProviderType(value.type)
      || typeof value.baseUrl !== 'string'
      || typeof value.model !== 'string'
      || typeof value.offline !== 'boolean'
    ) {
      throw new Error('Invalid Copilot provider configuration')
    }
    const next: CopilotProviderConfig = {
      type: value.type,
      baseUrl: value.baseUrl.trim().slice(0, 2_048),
      model: value.model.trim().slice(0, 200),
      offline: value.offline,
    }
    validateProviderConfig(next)
    // Changed when this save's turn in the write queue comes, and undone if it is not written,
    // so a provider that failed to save neither takes effect nor reaches disk with a later write.
    let previous: { provider: CopilotProviderConfig } | null = null
    let providerChanged = false
    await persistConfig(() => {
      previous = { provider: desktopConfig.provider }
      providerChanged = JSON.stringify(desktopConfig.provider) !== JSON.stringify(next)
      desktopConfig.provider = next
      if (providerChanged) invalidateCopilotModelCatalog()
    }, () => {
      if (!previous) return
      desktopConfig.provider = previous.provider
      // A catalog or usage refresh may have started for the provider that was not saved.
      if (providerChanged) {
        invalidateCopilotModelCatalog()
        void cliQuotaService?.invalidateCopilotContext()
      }
    })
    if (providerChanged) void cliQuotaService?.invalidateCopilotContext()
    return settingsSnapshot()
  })
}
registerSettingsIpc()

function registerUpdateIpc(): void {
  ipcMain.handle('desktop-settings:check-for-updates', async (event) => {
    assertTrustedSettingsSender(event)
    if (installInProgress) throw new Error('An update installation is already in progress')
    await updateController?.check()
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:download-update', async (event) => {
    assertTrustedSettingsSender(event)
    if (installInProgress) throw new Error('An update installation is already in progress')
    await updateController?.download()
    return settingsSnapshot()
  })


  ipcMain.handle('desktop-settings:install-update', async (event) => {
    assertTrustedSettingsSender(event)
    if (installInProgress) throw new Error('An update installation is already in progress')
    if (quittingAllSessions || explicitQuitRequested) throw new Error('The app is shutting down')
    if (!updateController?.snapshot.canInstall) throw new Error('No downloaded update is ready to install')
    assertUpdateReady()
    installInProgress = true
    const slept: string[] = []
    const disconnected: string[] = []
    let closedTerminals = 0
    preparingUpdate = true
    updatePreparationFailed = false
    let staged: string | null = null
    refreshMenus()
    try {
      if (!await prepareUpdateSessions(slept, disconnected, () => { closedTerminals++ })) {
        preparingUpdate = false
        installInProgress = false
        refreshMenus()
        return
      }
      assertUpdateIdle()
      await withShutdownDeadline(stopAllSessions().then(() => configWriteQueue))
      if (quittingAllSessions) return
      assertUpdateIdle()
      // Flush before the installer can launch, retaining the service until before-quit.
      // A failed or no-op installer therefore never requires a second database owner.
      try {
        wslTelemetry.setEnabled(false)
        usageService?.pauseCollection()
        await withShutdownDeadline(Promise.all([
          usageService?.flush() ?? Promise.resolve(),
          cliQuotaService?.setEnabled(false) ?? Promise.resolve(),
        ]))
      } catch (error) {
        if (!(error instanceof UsageServiceUnavailableError)) throw error
        await writeAppLog(`Usage unavailable during update preparation: ${String(error)}`).catch(() => {})
      }
      if (quittingAllSessions) return
      assertUpdateIdle()
      staged = await updateController.prepareInstall(app.getPath('downloads'))
      if (quittingAllSessions || explicitQuitRequested) return
      if (updatePreparationFailed) throw new Error('The updater failed while preparing installation')
      assertUpdateIdle()
      if (staged) {
        const deb = staged
        staged = null
        // The handler can be a store or even an archive viewer. A successful
        // launch is not proof of installation. Never invoke DebUpdater.doInstall.
        const error = await shell.openPath(deb)
        if (error) throw new Error(`Could not open the package installer. Find the .deb in Downloads. ${error}`)
        preparingUpdate = false
        app.quit()
        return
      }
      preparingUpdate = false
      setExplicitQuitRequested(true)
      dismissClosePromptForUpdate()
      // quitAndInstall can return without quitting or emitting an error.
      updateQuitTimer = setTimeout(recoverUpdateAttempt, 10_000)
      updateQuitTimer.unref()
      updateController.install()
    } catch (error) {
      preparingUpdate = false
      recoverUpdateAttempt()
      if (quittingAllSessions) return
      if (slept.length || disconnected.length || closedTerminals) {
        throw new Error([
          error instanceof Error ? error.message : String(error),
          closedTerminals && `Closed terminals: ${closedTerminals}.`,
          slept.length && `Sleeping tabs: ${slept.join(', ')}.`,
          disconnected.length && `Disconnected tabs: ${disconnected.join(', ')}.`,
        ].filter(Boolean).join(' '))
      }
      throw error
    } finally {
      preparingUpdate = false
      if (staged) await discardUnopenedDeb(staged)
    }
  })
  ipcMain.handle('desktop-settings:open-releases', async (event) => {
    assertTrustedSettingsSender(event)
    await shell.openExternal(RELEASES_URL)
  })
  ipcMain.handle('desktop-settings:open-rollback-release', async (event) => {
    assertTrustedSettingsSender(event)
    const version = desktopConfig.rollbackVersion
    if (!version || !/^[0-9A-Za-z.+-]{1,50}$/.test(version)) throw new Error('No previous desktop release is recorded')
    await shell.openExternal(`${RELEASES_URL}/tag/v${encodeURIComponent(version)}`)
  })
}
registerUpdateIpc()

function registerCopilotSettingsIpc(): void {
  ipcMain.handle('desktop-settings:save-credential', async (event, name: unknown, secret: unknown) => {
    assertTrustedSettingsSender(event)
    if (!isCredentialName(name) || typeof secret !== 'string') throw new Error('Invalid protected credential')
    if (!credentialStore) throw new Error('Protected credential storage is not initialized')
    await credentialStore.saveCredential(name as CredentialName, secret)
    invalidateCopilotModelCatalog()
    void cliQuotaService?.invalidateCopilotContext()
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:delete-credential', async (event, name: unknown) => {
    assertTrustedSettingsSender(event)
    if (!isCredentialName(name)) throw new Error('Invalid protected credential')
    if (!credentialStore) throw new Error('Protected credential storage is not initialized')
    await credentialStore.deleteCredential(name as CredentialName)
    invalidateCopilotModelCatalog()
    void cliQuotaService?.invalidateCopilotContext()
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:install-copilot', async (event) => {
    assertTrustedSettingsSender(event)
    await maintainCopilotCli('install')
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:update-copilot', async (event) => {
    assertTrustedSettingsSender(event)
    await maintainCopilotCli('update')
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:set-copilot-auto-update', async (event, enabled: unknown, channel: unknown) => {
    assertTrustedSettingsSender(event)
    if (typeof enabled !== 'boolean' || !isCopilotUpdateChannel(channel)) {
      throw new Error('Invalid Copilot CLI update preference')
    }
    await writeCopilotAutoUpdate(copilotUserSettingsPath(), enabled, channel)
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:recheck-copilot-capabilities', async (event) => {
    assertTrustedSettingsSender(event)
    await recheckCopilotCapabilities()
    return settingsSnapshot()
  })

  ipcMain.handle('desktop-settings:linux-plugins', async (event, id: unknown, key: unknown) => {
    const { check, client, explicitOnly } = linuxPluginContext(event, id, key)
    const list = await client().call({ op: 'plugins', explicitOnly }, check)
    check()
    return list
  })

  ipcMain.handle('desktop-settings:change-linux-plugin', async (event, id: unknown, key: unknown, target: unknown, action: unknown, value: unknown) => {
    const { check, name, client, explicitOnly } = linuxPluginContext(event, id, key)
    if (typeof target !== 'string' || !target.startsWith('/') || target.length > 4096 || typeof value !== 'string'
      || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(target + value) || (action !== 'install' && !isCopilotResourceAction(action))) {
      throw new Error('Invalid Linux plugin request.')
    }
    const args = action === 'install' ? buildPluginInstallArgs(value) : buildResourceMutationArgs(action, 'plugin', value)
    if (args[2] !== value) throw new Error('Invalid plugin name or source.')
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner) throw new Error('Settings window closed.')
    const button = action[0]!.toUpperCase() + action.slice(1)
    const { response } = await dialog.showMessageBox(owner, {
      type: 'warning', title: 'Linux Copilot plugins', buttons: ['Cancel', button], defaultId: 0, cancelId: 0,
      message: button + ' plugin in ' + name + '?',
      detail: 'Linux Copilot CLI · ' + target + '\n\n' + value + '\n\nOnly use trusted plugins. They can execute commands.',
    })
    if (response !== 1) return false
    check()
    const change: PluginChange = { action, value }
    return client().call({ op: 'change-plugin', explicitOnly, target, change }, check)
  })

  ipcMain.handle('desktop-settings:refresh-copilot-resources', async (event) => {
    assertTrustedSettingsSender(event)
    await refreshCopilotResources()
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:mutate-copilot-resource', async (
    event,
    action: unknown,
    kind: unknown,
    name: unknown,
  ) => {
    assertTrustedSettingsSender(event)
    if (!isCopilotResourceAction(action) || !isCopilotResourceKind(kind) || typeof name !== 'string') {
      throw new Error('Invalid Copilot resource operation')
    }
    await runCopilotResourceMutation(buildResourceMutationArgs(action, kind, name))
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:install-copilot-plugin', async (event, source: unknown) => {
    assertTrustedSettingsSender(event)
    if (typeof source !== 'string') throw new Error('Invalid plugin source')
    await runCopilotResourceMutation(buildPluginInstallArgs(source))
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:install-copilot-skill', async (event, source: unknown, project: unknown) => {
    assertTrustedSettingsSender(event)
    if (typeof source !== 'string' || typeof project !== 'boolean') throw new Error('Invalid skill source')
    await runCopilotResourceMutation(buildSkillInstallArgs(source, project))
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:add-copilot-mcp', async (
    event,
    name: unknown,
    url: unknown,
    transport: unknown,
  ) => {
    assertTrustedSettingsSender(event)
    if (typeof name !== 'string' || typeof url !== 'string' || (transport !== 'http' && transport !== 'sse')) {
      throw new Error('Invalid MCP server configuration')
    }
    await runCopilotResourceMutation(buildRemoteMcpAddArgs(name, url, transport))
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:open-copilot-config', async (event) => {
    assertTrustedSettingsSender(event)
    const configDirectory = process.env.COPILOT_HOME || join(app.getPath('home'), '.copilot')
    await mkdir(configDirectory, { recursive: true })
    const error = await shell.openPath(configDirectory)
    if (error) throw new Error(error)
  })
}
registerCopilotSettingsIpc()

function registerUsageIpc(): void {
  ipcMain.handle('desktop-settings:usage-report', async (event, month: unknown, scope: unknown, timezone: unknown) => {
    assertTrustedSettingsSender(event)
    if (typeof month !== 'string' || (scope !== 'all' && scope !== 'app') || (timezone !== undefined && (typeof timezone !== 'string' || timezone.length > 100))) throw new Error('Invalid usage query')
    if (!usageService) throw new Error('Usage collection is unavailable')
    const report = await usageService.report(month, scope, timezone)
    report.warnings.push(...wslTelemetry.warnings(desktopConfig.profiles.flatMap(p => p.wsl ? [p.wsl] : [])))
    return report
  })
  ipcMain.handle('desktop-settings:usage-refresh', async (event) => {
    assertTrustedSettingsSender(event)
    if (!usageService) throw new Error('Usage collection is unavailable')
    await wslTelemetry.collectAll()
    await usageService.collect()
  })
  ipcMain.handle('desktop-settings:usage-export', async (event) => {
    assertTrustedSettingsSender(event)
    if (!usageService) throw new Error('Usage collection is unavailable')
    const result = await dialog.showSaveDialog({ title: 'Export usage backup', defaultPath: `copilot-usage-${new Date().toISOString().slice(0,10)}.sqlite`, filters: [{ name: 'Usage database', extensions: ['sqlite'] }] })
    if (!result.canceled && result.filePath) await usageService.exportTo(result.filePath)
    return !result.canceled
  })
  ipcMain.handle('desktop-settings:usage-restore', async (event) => {
    assertTrustedSettingsSender(event)
    if (!usageService) throw new Error('Usage collection is unavailable')
    const result = await dialog.showOpenDialog({ title: 'Restore usage backup (merge with saved usage)', properties: ['openFile'], filters: [{ name: 'Usage database', extensions: ['sqlite'] }] })
    if (!result.canceled && result.filePaths[0]) await usageService.restoreFrom(result.filePaths[0])
    return !result.canceled
  })

  ipcMain.handle('desktop:cli-quotas', (event) => {
    assertTrustedIpcSender(event)
    return cliQuotaService ? quotaState(cliQuotaService.snapshot()) : emptyCliQuotasState(desktopConfig.showCliUsage)
  })
  ipcMain.handle('desktop:refresh-cli-quotas', async (event, cli: unknown, distribution?: unknown) => {
    assertTrustedIpcSender(event)
    return refreshQuotas(cli, distribution)
  })
  ipcMain.handle('desktop-settings:cli-quotas', (event) => {
    assertTrustedSettingsSender(event)
    return cliQuotaService ? quotaState(cliQuotaService.snapshot()) : emptyCliQuotasState(desktopConfig.showCliUsage)
  })
  ipcMain.handle('desktop-settings:refresh-cli-quotas', async (event, cli: unknown, distribution?: unknown) => {
    assertTrustedSettingsSender(event)
    return refreshQuotas(cli, distribution)
  })
}
registerUsageIpc()

function registerMigrationIpc(): void {
  ipcMain.handle('desktop-settings:migration-inventory', (event, selection: MigrationSelection) => {
    assertTrustedSettingsSender(event, true)
    return migrationRequest(event, (service) => service.inventory(selection))
  })
  ipcMain.handle('desktop-settings:migration-export', async (event, selection: MigrationSelection) => {
    assertTrustedSettingsSender(event, true)
    const result = await dialog.showSaveDialog({ title: 'Export Copilot migration archive', defaultPath: `copilot-migration-${new Date().toISOString().slice(0, 10)}.zip`, filters: [{ name: 'Migration archive', extensions: ['zip'] }] })
    if (result.canceled || !result.filePath) return false
    const exported = await migrationRequest(event, async (service) => { await service.export(result.filePath!, selection); return true })
    if (!exported) return false
    shell.showItemInFolder(result.filePath)
    return true
  })
  ipcMain.handle('desktop-settings:migration-open', async (event) => {
    assertTrustedSettingsSender(event, true)
    const result = await dialog.showOpenDialog({ title: 'Select Copilot migration archive', properties: ['openFile'], filters: [{ name: 'Migration archive', extensions: ['zip'] }] })
    if (result.canceled || !result.filePaths[0]) return null
    return migrationRequest(event, (service) => service.open(result.filePaths[0]!))
  })
  ipcMain.handle('desktop-settings:migration-map', async (event, id: unknown) => {
    assertTrustedSettingsSender(event, true)
    if (typeof id !== 'string') throw new Error('Invalid project')
    const result = await dialog.showOpenDialog({ title: 'Choose destination workspace', properties: ['openDirectory'] })
    if (result.canceled || !result.filePaths[0]) return null
    getMigrationService().mapProject(id, result.filePaths[0])
    return result.filePaths[0]
  })
  ipcMain.handle('desktop-settings:migration-preview', (event, choices: MigrationChoices) => {
    assertTrustedSettingsSender(event, true)
    return migrationRequest(event, (service) => service.preview(choices))
  })
  ipcMain.handle('desktop-settings:migration-wsl-distributions', event => {
    assertTrustedSettingsSender(event)
    return listWslDistributions()
  })
  ipcMain.handle('desktop-settings:migration-repair-preview', (event, repair: WslRepair) => {
    assertTrustedSettingsSender(event)
    if (process.platform !== 'win32') throw new Error('WSL workspaces require Windows.')
    return migrationRequest(event, service => service.previewRepair(repair))
  })
  ipcMain.handle('desktop-settings:migration-repair-apply', (event, id: unknown) => {
    assertTrustedSettingsSender(event)
    if (process.platform !== 'win32' || typeof id !== 'string') throw new Error('Invalid WSL repair preview')
    return migrationRequest(event, service => service.apply(id, true))
  })
  ipcMain.handle('desktop-settings:migration-apply', (event, id: unknown) => {
    assertTrustedSettingsSender(event, true)
    if (typeof id !== 'string') throw new Error('Invalid import preview')
    return migrationRequest(event, (service) => service.apply(id))
  })
  ipcMain.handle('desktop-settings:migration-cancel', (event) => {
    assertTrustedSettingsSender(event, true)
    getMigrationService().cancel()
  })
  ipcMain.handle('desktop-settings:migration-status', async (event) => {
    assertTrustedSettingsSender(event, true)
    await getMigrationService().ensureBackups()
    return getMigrationService().status()
  })
  ipcMain.handle('desktop-settings:migration-recover', (event) => {
    assertTrustedSettingsSender(event, true)
    return migrationRequest(event, (service) => service.recover())
  })
  ipcMain.handle('desktop-settings:migration-dismiss-recovery', (event, id: unknown, sha256: unknown) => {
    assertTrustedSettingsSender(event, true)
    if (typeof id !== 'string' || typeof sha256 !== 'string') throw new Error('Invalid recovery journal selection')
    return migrationRequest(event, (service) => service.dismissRecovery(id, sha256))
  })
  ipcMain.handle('desktop-settings:migration-backups', (event) => {
    assertTrustedSettingsSender(event, true)
    return getMigrationService().refreshBackups()
  })
  ipcMain.handle('desktop-settings:migration-delete-backup', (event, id: unknown, token: unknown) => {
    assertTrustedSettingsSender(event, true)
    if (typeof id !== 'string' || typeof token !== 'string') throw new Error('Invalid backup selection')
    return migrationRequest(event, (service) => service.deleteBackup(id, token))
  })
}
registerMigrationIpc()

/** A settings reload does not close dormant tabs. Never let a tab of the old registration overwrite the repaired file. */
function reconcileMigratedWorkspaces(previous: DesktopConfig): void {
  for (const old of previous.profiles) {
    const profile = desktopConfig.profiles.find(candidate => candidate.id === old.id)
    if (!old.wsl) {
      if (!profile || !tabsState.tabs.some(tab => tab.workspaceProfileId === old.id)) {
        profilesWithSessionTabs.delete(old.id)
        unrestoredProfileTabs.delete(old.id)
      }
      continue
    }
    if (profile?.wsl && old.wsl.name === profile.wsl.name && wslKey(old.wsl) === wslKey(profile.wsl)) continue
    wsl.remove(old.id)
    wslWorktreesTold.delete(old.id)
    for (const [id, entry] of wslTabWorktrees) if (entry.profileId === old.id) wslTabWorktrees.delete(id)
    gitDiffNotesService?.invalidateWorkspace(old.id)
    lastFocusedWorkspaceTab.delete(old.id)
    lastDockedToolSession.delete(old.id)
    profilesWithSessionTabs.delete(old.id)
    unrestoredProfileTabs.delete(old.id)
    const listed = tabsState.tabs.filter(tab => tab.workspaceProfileId === old.id)
    const focused = listed.some(tab => tab.id === tabsState.activeTabId)
    for (const tab of listed) {
      destroySessionWindow(tab.id)
      switchRecipients.delete(tab.id)
      unverifiedSwitchSources.delete(tab.id)
      setTabsState(closeTab(tabsState, tab.id))
    }
    if (focused) setTabsState({ ...tabsState, activeTabId: null })
    if (!profile?.wsl || !listed.length) continue
    // Rebuild only previously listed tabs, without running restore/activation or scheduling a settings write.
    const pending: RestoredTab[] = []
    let selected: string | undefined
    for (const saved of parentsFirst(profile.tabs)) {
      if (tabsState.tabs.length >= MAX_MAX_SESSION_TABS || saved.launchWorktree || saved.launchWorktreePath) {
        pending.push(saved)
        continue
      }
      const id = addDormantSessionTab(profile, saved, false)
      if (!selected || saved.active) selected = id
    }
    if (pending.length) unrestoredProfileTabs.set(old.id, pending)
    if (selected) {
      lastFocusedWorkspaceTab.set(old.id, selected)
      if (focused) setTabsState(activateTab(tabsState, selected))
    }
  }
  syncTabState()
}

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
    if(existsSync(join(app.getPath('userData'),'workflow-automations.sqlite')))try{openAutomations()}catch{automationError='Automation history is unavailable; automatic work is disabled.'}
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
