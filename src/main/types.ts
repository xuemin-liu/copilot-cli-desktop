import type { WorkspaceField, WorkspacePins } from './workspace-defaults.js'
import type { PermissionPreset } from './permission-presets.js'
import type { SessionPermissionMode } from './permission-modes.js'
import type { ResumeMode } from './resume-args.js'
import type { SessionLaunchConfig } from './session-launch.js'
import type { SessionActivity } from './session-activity.js'
import type { ActivityDetail } from './activity-label.js'
import type { MeetingView } from './meeting.js'
import type { SessionChatReviewer, SessionChatView } from './session-chat-types.js'
import type { ReviewerEntry } from './reviewer-settings.js'
import type { TieredReviewSettings } from './tiered-review-settings.js'
import type { TieredReviewView } from './tiered-review.js'
import type { OtherCli, ReviewerCli, SessionCli } from './session-cli.js'
import type { IncompatibleField, OtherCliConfig, PerCliConfig } from './agent-cli-settings.js'

export type RevealPathResult =
  | { ok: true }
  | { ok: false; reason: 'missing' | 'outside-workspace' }

/** Lifecycle status of one spawned `copilot` pty session. */
export type SessionLifecycleStatus =
  /** Shown as Not running: restored from the saved tabs or unloaded. It has no process until it is resumed. */
  | 'dormant'
  | 'starting'
  | 'running'
  | 'approval-needed'
  | 'stopping'
  | 'completed'
  | 'crashed'

export type ScreenActivity = SessionActivity | 'approval-needed'

export interface RestoredTab {
  /** Resuming a transferred conversation can redraw the original text. Keep it out of terminal log files. */
  switched?: true
  /** A folder-based discovery did not prove ownership before exit. */
  unverifiedDiscovery?: true
  title: string
  lastSessionId: string | null
  catalogId?: string
  lastActivityAt?: number
  /** The CLI the tab runs when it is not Copilot; `lastSessionId` is then that CLI's own session id. */
  cli?: OtherCli
  /** For a non-Copilot tab: the permission/model settings snapshotted from the profile when the tab was created, so a
   * later profile edit never changes how this tab relaunches. Absent in older configs — those tabs stay CLI-managed. */
  otherCliConfig?: PerCliConfig
  browserProfileId?: string
  /** Session-owned launch bundle. Missing in config files written by older releases. */
  sessionPermissionPreset?: PermissionPreset
  sessionPermissionMode?: SessionPermissionMode
  sideChat?: true
  sideParentSessionId?: string
  /** Restores the pairing when the parent CLI has not assigned a conversation ID yet. */
  sideParentBrowserProfileId?: string
  /** A Claude Code side chat's source session: it forks from it again while its own session is not stored yet. */
  sideForkSourceId?: string
  /** Whether the session was started in its own Git worktree. Absent in config files written by older releases. */
  launchWorktree?: boolean
  /** The linked worktree the session was started in, when it was. Checked again before every launch. */
  launchWorktreePath?: string
  /** Desktop created this linked checkout for the tab. An existing checkout is never owned. */
  ownsLaunchWorktree?: true
  /** False identifies a known ordinary checkout. Legacy tabs have no marker. */
  issueDelivery?: boolean
  /** Explicitly started interactively by the user (default-deny for Desktop settings tools). */
  userInteractive?: true
  /**
   * WSL only: the linked worktree, in Linux, this session runs in instead of its workspace's folder. Saved with the
   * tab, and never trusted from there: Linux confirms the folder again before every launch and before anything is
   * read from it. The Windows worktree fields above stay unset for a WSL tab, so nothing treats this as a Windows path.
   */
  wslWorktree?: SessionWorktreeInfo
  /** UUID of this tab's creation record, verified independently before close cleanup. */
  wslWorktreeOwner?: string
  invalidWslWorktree?: true
  /** After relocating a WSL profile, an old ID must still belong to a stored session in this folder. */
  requireStoredWslSession?: true
  /** The session's browser keeps DevTools settings and Local Overrides to itself. */
  privateOverrides?: true
  /** The title follows Copilot's name for the session. Absent in config files written by older releases. */
  autoTitle?: boolean
  /** A rename made in the desktop that had not reached Copilot when the tab was saved. */
  renamePending?: true
  /** Keep this saved tab dormant across cold starts until the person explicitly resumes it. */
  withholdAutoStart?: true
  /** Its folder was repaired: the next Copilot resume moves the session there (`-C`), even after a restart. */
  moveOnResume?: true
  /** The tab on screen when it was saved: a restart shows it again instead of the project's last tab. */
  active?: true
}

export type WorkspaceProfile = import('./wsl-location.js').WorkspaceLocation & {
  /** Concrete launch values remain readable by older clients. Only these fields override Desktop. */
  overriddenFields?: WorkspaceField[]
  /** Older profiles infer this from the absence of pins. An individual profile can also have zero pins. */
  useDesktopDefaults?: boolean
  /** Only saved pins, never read by launch consumers. An empty map differs from never having customized. */
  inactiveLaunchPins?: WorkspacePins
  id: string
  name: string
  permissionPreset: PermissionPreset
  defaultResumeMode: ResumeMode
  launch: SessionLaunchConfig
  /** Per-CLI permission/model settings for non-Copilot sessions. Absent = each other CLI uses its own defaults. */
  otherCli?: OtherCliConfig
  /**
   * Whether this workspace uses its own hidden reviewer list instead of the global one. Absent (never set) inherits.
   * Exactly one of the two lists below holds the workspace's own list, so an older build that knows only
   * `reviewerEntries` never runs a list that is turned off.
   */
  reviewerOverride?: boolean
  /** The workspace's own reviewer list while the override is on. May be empty: then no hidden reviewers start. */
  reviewerEntries?: ReviewerEntry[]
  /** The workspace's own reviewer list kept while the override is off. Absent: it never had one. */
  inactiveReviewerEntries?: ReviewerEntry[]
  /** Omit to follow the Desktop verification depth independently of the reviewer list. */
  prVerificationMode?: import('./pr-verification.js').PrVerificationMode
  wslHistoryModel?: import('./wsl-history-model.js').WslHistoryModel
  tieredReview?: TieredReviewSettings
  tabs: RestoredTab[]
  /** An empty workspace waits for an explicit session start, including after the last tab closes. Saved. */
  manualSessionStart?: true
  /** For work with no project behind it, in a folder the desktop made. Saved. */
  general?: true
}

export type CodexTerminalAccess = 'allow-all' | 'granted' | 'available' | 'restart' | 'ineligible'

export interface DesktopSessionTab {
  /** Effective view in the window that currently owns the terminal. */
  conversationOnly?: boolean
  /** Transient count only. File names are available to the owning window on request. */
  wslAttachmentCount?: number
  wslAttachmentError?: boolean
  /** Set from the owning profile, never from a saved session or renderer. */
  wslDistro?: string
  /** Effective permissions displayed in both session toolbars. */
  wslHistory?: { title: boolean; summary: boolean; model: string }
  /** Present only while this tab retains its Linux launch channel. Never persisted. */
  wslCliCheck?: import('./wsl-tools.js').WslCliCheck
  wslPromptRecipient?: string | null
  /** Snapshot of the live meeting relay, independent of browser and terminal tools. */
  wslChat?: { target: string } | { problem: string }
  /** Renderer snapshot only. Changes when the live CLI or its conversation is replaced. */
  chatOwnerGeneration?: number
  wslInvite?: { target: string; label: string }
  /** Derived for renderer snapshots from the current Linux launch only. */
  wslSessionTools?: 'ready' | 'restart' | 'restricted'
  /** Derived for renderer snapshots only: whether this session has a live git-notes tool bridge. */
  gitNotesReady?: boolean
  /** Only the skills verified in the Linux CLI's own home for this launch. */
  wslSkills?: import('./bundled-skills.js').PrWorkflowSkillName[]
  /** Last failed WSL launch. Never persisted with the saved session. */
  wslLaunchProblem?: string
  /** Derived for renderer snapshots only. */
  terminalAccess?: CodexTerminalAccess
  /** This Codex launch could not register the session tools. */
  terminalShellOnly?: boolean
  id: string
  title: string
  catalogId?: string
  /** Set when the tab runs another CLI (Claude Code, Codex CLI) instead of Copilot: a terminal for it in the project
   * folder, without the desktop's Copilot features (permission presets, meetings as a tab, tasks). Claude Code and Codex
   * tabs can fork a side chat. Saved. */
  cli?: OtherCli
  /** For a non-Copilot tab: the permission/model settings this session launches with, snapshotted from the profile
   * at creation and reused verbatim on restart/restore. Absent for Copilot tabs and pre-feature saved tabs. */
  otherCliConfig?: PerCliConfig
  /** The saved settings this tab's last start or restart could not apply, so it did not launch with them. The tab keeps
   * its old process, if any, until the user clears those fields. Runtime-only. */
  otherCliBlocked?: IncompatibleField[]
  /** The folder this session would start in does not exist (or is no longer a usable worktree), so it was not started
   * anywhere else. Set by the last start or restart that refused; cleared by a start that succeeds. Runtime-only. */
  folderMissing?: SessionFolderMissing
  browserProfileId?: string
  workspaceProfileId: string
  lastSessionId: string | null
  status: SessionLifecycleStatus
  /** Display only. Never use as permission to send input. */
  displayReady?: boolean
  /** Terminal UI hint only. Never evidence for automation, approvals or notifications. */
  screenActivity?: ScreenActivity
  /** What the program says about itself. Shown instead of `screenActivity`, and as little evidence. */
  reportedActivity?: ScreenActivity
  /** Main holds typed text that was not passed on to this session. A new number means other text. Runtime-only. */
  unsentInput?: number
  /** Observed task activity; absent when this process has no reliable evidence. */
  activity?: SessionActivity | null
  /** Running tools or thinking inside the current turn, for the sidebar's activity line. Runtime-only. */
  activityDetail?: ActivityDetail | null
  /** The folder the CLI reports the session runs in, from its event log. Runtime-only; data the CLI wrote. */
  sessionCwd?: string | null
  /** Set when `sessionCwd` is a linked worktree of a repository in the workspace folder. Runtime-only. */
  worktree?: SessionWorktreeInfo | null
  /** Sessions started together by one fan-out share this label. Runtime-only; not restored. */
  fanOutLabel?: string | null
  fanOutGroupId?: string
  processId: number | null
  /** Copilot CLI executable version captured when this process was spawned. */
  cliVersion: string | null
  /** Launch-time permission bundle copied from the profile when this session was created. */
  sessionPermissionPreset: PermissionPreset | null
  /** Native Copilot approval mode observed from this session's structured event log. */
  sessionPermissionMode: SessionPermissionMode | null
  permissionWarning: string | null
  remote: boolean
  /** Restricted fork; preserved even when its parent tab is closed. */
  sideChat?: true
  sideParentTabId?: string
  /** A Claude Code side chat's source session: it forks from it again while its own session is not stored yet. Saved. */
  sideForkSourceId?: string
  canFork?: boolean
  /** Last local lifecycle, output, or user-activation activity for sidebar ordering. */
  lastActivityAt: number
  /** Whether the session was started in its own Git worktree: the choice made in the new-session dialog, or the project
   * setting at the time. A fresh restart (a session Copilot has not stored yet) and a restore keep it. Saved. */
  launchWorktree?: boolean
  /** The linked worktree of the project's repository the session was started in, selected or created from the new-session
   * dialog. Restarts and restores launch there again while it is still one of the project's worktrees. Saved. */
  launchWorktreePath?: string
  /** Desktop created this linked checkout for the tab. An existing checkout is never owned. */
  ownsLaunchWorktree?: true
  /** Identifies the original delivery tab, including after its worker slot is released. */
  issueDelivery?: boolean
  /** Explicitly started interactively by the user (default-deny for Desktop settings tools). */
  userInteractive?: true
  /**
   * WSL only: the linked worktree, in Linux, this session runs in instead of its workspace's folder. Saved with the
   * tab, and never trusted from there: Linux confirms the folder again before every launch and before anything is
   * read from it. The Windows worktree fields above stay unset for a WSL tab, so nothing treats this as a Windows path.
   */
  wslWorktree?: SessionWorktreeInfo
  /** Present only on the original tab of a close-managed Linux checkout. */
  wslWorktreeOwner?: string
  invalidWslWorktree?: true
  requireStoredWslSession?: true
  /** The session's browser keeps DevTools settings and Local Overrides (its folder and its on/off switch) to itself instead
   * of using the ones every session shares. Chosen when the session starts; saved. */
  privateOverrides?: true
  /** Nobody named the session, so the title follows the name Copilot gives it; a rename in the desktop clears this and
   * renames the Copilot session instead. Saved. */
  autoTitle?: boolean
  /** Renamed in the desktop; `/rename` is typed into the session at the next safe moment, until Copilot reports the
   * name. Saved, so a rename made just before quitting reaches Copilot after the next start. */
  renamePending?: true
  /** Keep this saved tab dormant across cold starts until the person explicitly resumes it. Saved. */
  withholdAutoStart?: true
  /** Its folder was repaired: Copilot resumes in the folder it last ran the session in while that folder exists, so the
   * next resume moves the session to the repaired folder (`-C`). Cleared once a start succeeds. Saved. */
  moveOnResume?: true
  /** Ephemeral PR reviewer session owned by `hostTabId`; hidden from the main sidebar list and never persisted. */
  tempReviewer?: TempReviewerTabInfo
  /** Sandboxed PR review loop session (`startPrReview`); runtime-only and never persisted. */
  reviewer?: true
}

/**
 * Why a saved session was not started: `workspace` is the workspace folder, which a repair changes for every saved
 * session of the workspace; `worktree` is the existing worktree the session was started in; `folder` is the folder the
 * session last ran in (a worktree the desktop made). The last two are repaired for this session only.
 */
export interface SessionFolderMissing {
  kind: 'workspace' | 'worktree' | 'folder'
  path: string
  /** `unusable`: the folder exists but is not a worktree of the project's repository that can be opened. */
  reason: 'missing' | 'unusable'
  /** Why an existing worktree folder was refused, when that is known. */
  issue?: string | null
  /** The saved sessions a repair applies to. */
  sessions: number
}

export interface TempReviewerTabInfo {
  /** Set only by this launch's backend exit or a confirmed failure to spawn. Peek can keep the tab. */
  endedAt?: number
  seatId: string
  groupId: string
  hostTabId: string | null
  cli: ReviewerCli
  repository: string
  prLabel: string
  prNumber: number | null
  prUrl: string | null
  /** Set for a reviewer of a review meeting, which has no pull request: the meeting it was started for. */
  meetingId?: string
}

export type TempReviewerSeatVerdict =
  | 'starting'
  | 'reviewing'
  | 'approved'
  | 'findings'
  | 'incomplete'
  | 'timed-out'
  | 'failed'
  | 'stopped'

export interface TempReviewerSeatView {
  /** An attributed comment on the interrupted revision, separate from a verdict. */
  explained?: true
  verification?: {
    startedAt: number
    endedAt?: number
    report?: import('./pr-verification-session.js').VerificationReport
    warning?: string
  }
  id: string
  label: string
  tag?: string
  cli: ReviewerCli
  tabId: string | null
  verdict: TempReviewerSeatVerdict
  checkedOut: string | null
  needsAttention: boolean
  error: string | null
  keptCheckoutPath: string | null
}

export interface TempReviewerGroupView {
  pause?: import('./pr-review-pause.js').ReviewPauseView
  verificationMode?: import('./pr-verification.js').PrVerificationMode
  hasTestEvidenceSource?: boolean
  id: string
  hostTabId: string | null
  profileId: string
  repository: string
  prLabel: string
  prNumber: number | null
  prUrl: string | null
  round: number
  head: string
  base: string
  stage: 'starting' | 'active' | 'ended'
  outcome: 'approved' | 'merged' | 'closed' | 'stopped' | 'round-limit' | null
  seats: TempReviewerSeatView[]
  notice: string | null
  /** Set for the hidden reviewers of a review meeting: the bar words itself for a meeting, not a pull request. */
  meetingId?: string
  sessionChat?: true
  awaitingConsent?: boolean
  /** When the run ended: the strip keeps the latest ended run of a meeting and hides runs ended over 30 minutes ago. */
  endedAt?: number | null
  /** The host tab closed after the run ended: shown only in the workspace's history, not on any tab. */
  hostTabClosedAt?: number
}

/** A session Copilot stored, as the History list shows it. Everything but the last two fields is data the CLI wrote. */
export interface SessionHistoryEntry {
  sessionId: string
  name: string | null
  userNamed: boolean
  cwd: string | null
  gitRoot: string | null
  repository: string | null
  branch: string | null
  createdAt: number | null
  /** Last write to the session's files: when it was last used. */
  updatedAt: number
  firstPrompt: string | null
  lastPrompt: string | null
  /** The tab it is open in, if any. */
  openTabId: string | null
  /** The open project it belongs to (its folder, or a worktree of its repository); null when opening it adds one. */
  projectName: string | null
}

/** A session's worktree, as the tab and sidebar show it. */
export interface SessionWorktreeInfo {
  /** Canonical worktree folder. */
  path: string
  /** Its folder name. */
  name: string
  /** The checked-out branch, or null when detached. */
  branch: string | null
}

export interface WslFanOutRequest {
  runId: string
  target: import('./wsl-location.js').WslLocation
}

export type WslFanOutPaste = 'waiting' | 'pasted' | 'gone' | 'elsewhere' | 'skipped'

export interface WslFanOutAttempt {
  branch: string
  path: string
  status: 'started' | 'created' | 'not-created' | 'uncertain'
  tabId?: string
  detail?: string
}

/** What a fan-out did: how many sessions it started, and why it stopped early when it did. */
export interface FanOutResult {
  wsl?: { head: string; attempts: WslFanOutAttempt[] }
  tabIds: string[]
  requested: number
  /** Why fewer sessions than requested were started, if so. */
  stopped: string | null
  label: string
}

/** How the sidebar lists sessions; the renderer owns it, the View menu mirrors it. */
export interface SidebarView {
  group: 'workspace' | 'list'
  order: 'manual' | 'last-updated'
}

export type CopilotResolutionKind = 'direct' | 'gh-wrapped'

export interface CopilotResolution {
  kind: CopilotResolutionKind
  command: string
  prefixArgs: string[]
  resolvedPath: string | null
  version: string | null
  error: string | null
  /** Directories that must be prepended to PATH when launching this command. */
  pathAdditions?: string[]
}

export interface DesktopControlTabView {
  queue?: import('./desktop-control.js').GuiQueueView
  virtual?: boolean
  /** Only metadata is broadcast. Each image is fetched from the owning session. */
  preview?: { id: string; at: string }
  enabled: boolean
  promptsBlocked: boolean
  paused: boolean
  approvedApps: Array<{ key: string; name: string }>
  fullScreen: boolean
  log: Array<{ at: string; command: string; app?: string; result: 'ok' | 'refused' | 'failed'; message: string }>
}

/** Reasons the selected session cannot accept each action. Null means it can. */
export interface DesktopSendAvailability {
  start: string | null
  confirmation?: string
  allowMore: string | null
  schedule: string | null
}

export interface DesktopState {
  disabledClis?: SessionCli[]
  /** Keep going loops of open tabs (keep-going.ts). Runtime-only. */
  keepGoing?: import('./keep-going.js').KeepGoingView[]
  desktopSendAvailability?: Record<string, DesktopSendAvailability>
  /** Scheduled prompts and their pending occurrences (workflow-schedules.ts). */
  projectSchedules?: (Omit<import('./project-schedules.js').ProjectSchedule, 'snapshot' | 'text'> & { preview: string })[]
  projectScheduleError?: string | null
  schedules?: import('./workflow-schedules.js').ScheduleView[]
  scheduleLimits?: import('./schedule-limits.js').ScheduleLimits
  scheduleError?: string | null
  workflowDeliveries?: import('./workflow-deliveries.js').WorkflowDelivery[]
  workflowDeliveryError?: string | null
  taskWarnings?: { tabId: string; message: string }[]
  workflowTasks?: import('./workflow-types.js').WorkflowTask[]
  workflowFollowupDefaults?: import('./workflow-followups.js').FollowupDefault[]
  workflowFollowups?: import('./workflow-followups.js').FollowupGrant[]
  /** PR-loop replies that are not settled yet (pr-loop-posts.ts). */
  workflowPrPosts?: PrPostView[]
  workflowPrPostsError?: string | null
  workflowFollowupError?: string | null
  workflowAutomation?: {polling?:import('./workflow-automations.js').AutomationPolling;rules:import('./automation-status.js').AutomationRuleView[];previews:import('./workflow-automations.js').AutomationPreview[]}
  workflowAutomaticPaused?:boolean
  workflowPausedProjects?:string[]
  workflowAutomationError?:string|null
  workflowError?: string | null
  workflowNotice?: string | null
  /** Runtime window placement, never persisted as session configuration. */
  poppedOutTabIds?: string[]
  windowSessionId?: string
  /** Multiple documents: the visible reviewer in this window, including when its page is still loading. */
  windowPeek?: { tabId: string; focused: boolean; request: number } | null
  desktopVersion: string
  resolution: CopilotResolution | null
  profiles: WorkspaceProfile[]
  activeProfileId: string | null
  tabs: DesktopSessionTab[]
  activeTabId: string | null
  sessionNavigation?: { back: boolean; forward: boolean }
  multipleDocuments?: boolean
  maxSessionTabs: number
  recentLogs: string[]
  error: string | null
  /** The new-session dialog's default: new sessions keep their own Local Overrides (Settings → Session browser). */
  newSessionPrivateOverrides?: boolean
  reopenShortcut?: import('./desktop-config.js').ReopenShortcut
  /** Review meetings between sessions, open ones and recently closed ones. Runtime-only. */
  meetings?: MeetingView[]
  sessionChats?: SessionChatView[]
  sessionChatReviewers?: SessionChatReviewer[]
  /** Temporary PR reviewer groups attached to host fix-pr sessions. Runtime-only. */
  tempReviewerGroups?: TempReviewerGroupView[]
  tieredReviews?: TieredReviewView[]
  tieredReviewDefault?: TieredReviewSettings
  /** Where outside agents reach the meeting tools over MCP; null when the port was taken. Runtime-only. */
  meetingToolsUrl?: string | null
  /** The tools listen on a port the OS picked because the usual one was taken; it can change when the desktop restarts. */
  meetingToolsFallback?: boolean
  /** Desktop control is allowed in Settings on this platform. Runtime-only. */
  desktopControlAllowed?: boolean
  /** Sessions that started with desktop control's helper, so the person can turn it on for them. Runtime-only. */
  desktopControlReadyTabIds?: string[]
  /** Per session: whether desktop control is on, its approved apps and its recent actions. Runtime-only. */
  desktopControl?: Record<string, DesktopControlTabView>
}

/** Desktop event surfaced to the renderer/tray/notifications layer. */
export type DesktopEvent =
  | { type: 'approval-needed'; tabId: string }
  | { type: 'session-completed'; tabId: string }
  | { type: 'session-crashed'; tabId: string; message: string }

export interface PrPostView { id: string; grantId: string; state: 'intent' | 'uncertain'; kind: 'reply' | 'comment' | 'review' | 'approval'; target: number | null; createdAt: number }

/** An open pull request the new-PR queue may review. `reason`: why it cannot be reviewed here. */
export interface ReviewCandidate { number: number; title: string; author: string; url: string; reason: string | null
  /** When GitHub says the PR was opened (ms): the new-PR queue reviews only PRs opened after it was turned on. */
  createdAt: number }
