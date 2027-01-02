// Pure settings catalog, validation, simulation, projected reads, and search.
// Zero electron or main-*.ts runtime imports so this module is unit-testable directly and cycle-free.

import {
  AGENT_CLI_SETTINGS,
  otherCliReasoningEfforts,
} from './agent-cli-settings.js'
import {
  AUTOMATION_FIELDS,
  type AutomationSchedule,
  validAutomationValue,
} from './automation-schedule.js'
import {
  isGitFetchSeconds,
  isGitReadSeconds,
  MAX_GIT_FETCH_SECONDS,
  MAX_GIT_READ_SECONDS,
} from './checkout-timeouts.js'
import {
  BROWSER_OVERRIDES_MODES,
  BROWSER_PROFILE_MODES,
  CLOSE_BEHAVIORS,
  type DesktopPreferences,
  isBrowserOverridesMode,
  isBrowserProfileMode,
  isCloseBehavior,
  isReopenShortcut,
  sameReviewerEntries,
} from './desktop-config.js'
import {
  isMeetingMaxRounds,
  isMeetingRoundTimeoutMinutes,
  isMeetingSeatMinutes,
  MAX_MEETING_MAX_ROUNDS,
  MAX_MEETING_ROUND_TIMEOUT_MINUTES,
  MAX_MEETING_SEAT_MINUTES,
} from './meeting-settings.js'
import { PERMISSION_PRESETS } from './permission-presets.js'
import {
  isPrReviewerTimeoutMinutes,
  isPrReviewMaxRounds,
  MAX_PR_REVIEW_ROUNDS,
  MAX_PR_REVIEWER_TIMEOUT_MINUTES,
} from './pr-review-limit.js'
import {
  isPrVerificationMode,
  PR_VERIFICATION_LABELS,
  type PrVerificationMode,
} from './pr-verification.js'
import { isMinorDeferralRounds, MAX_MINOR_DEFERRAL_ROUNDS } from './review-deferral.js'
import {
  MAX_HIDDEN_REVIEWER_SLOTS,
  MAX_MEETING_PARTICIPANTS,
  MAX_REVIEWER_ENTRIES,
  REVIEWER_LIMIT_FIELDS,
  reviewerLimits,
} from './reviewer-capacity.js'
import {
  type ReviewerEntry,
  validateReviewerEntries,
} from './reviewer-settings.js'
import { RESUME_MODES } from './resume-args.js'
import {
  SCHEDULE_LIMIT_FIELDS,
  scheduleLimitsError,
  type ScheduleLimits,
} from './schedule-limits.js'
import {
  type SessionCli,
  validateDisabledClis,
} from './session-cli.js'
import { REASONING_EFFORTS } from './session-launch.js'
import {
  isMaxSessionTabs,
  MAX_MAX_SESSION_TABS,
} from './session-tab-limit.js'
import {
  isWorktreeCleanupMode,
  WORKTREE_CLEANUP_MODES,
} from './session-worktree-cleanup.js'
import {
  REVIEW_TIERS,
  type TieredReviewSettings,
} from './tiered-review-settings.js'
import type { WorkspaceProfile } from './types.js'
import {
  ACCESS_FIELDS,
  changedWorkspaceFields,
  type LaunchSettings,
  WORKSPACE_FIELD_LABELS,
  type WorkspaceChanges,
  type WorkspaceDefaults,
  type WorkspaceField,
  workspaceDraft,
  workspaceValue,
} from './workspace-defaults.js'
import type { WslHistoryModel } from './wsl-history-model.js'
import {
  isWorktreeTimeoutMinutes,
  MAX_WORKTREE_TIMEOUT_MINUTES,
} from './worktree-timeout.js'

const PR_VERIFICATION_MODES = Object.keys(PR_VERIFICATION_LABELS) as PrVerificationMode[]

export type SettingsSection =
  | 'Window and startup'
  | 'Worktrees'
  | 'Review meetings'
  | 'Reviewers'
  | 'Automation'
  | 'Desktop control'
  | 'File links'
  | 'Turn checkpoints'
  | 'Project browsers'
  | 'Workspace defaults'
  | 'Workspace profiles'
  | 'Model provider'
  | 'CLI updates'

export type CliReadPolicy = 'allowed' | 'redacted' | 'excluded'
export type CliWritePolicy = 'confirmed' | 'enable-only' | 'ui-only'
export type SettingRisk = 'low' | 'access' | 'destructive'

export type SettingSchema =
  | { kind: 'boolean' }
  | { kind: 'enum'; values: readonly string[] }
  | { kind: 'integer'; min: number; max: number; nullable?: boolean }
  | { kind: 'string'; maxLength?: number }
  | { kind: 'reviewer-entries' }
  | { kind: 'schedule-limits' }
  | { kind: 'tiered-review' }
  | { kind: 'cli-list' }
  | { kind: 'wsl-history-model' }

export interface PreferenceCatalogEntry {
  key: keyof DesktopPreferences
  canonicalKey: string
  section: SettingsSection
  title: string
  description: string
  keywords: readonly string[]
  schema: SettingSchema
  risk: SettingRisk
  cliRead: CliReadPolicy
  cliWrite: CliWritePolicy
  effectNote: string
  /** Up-front shape validator run before queuing (null = validated inside the write queue or via dedicated validator). */
  validateUpfront: ((value: unknown) => boolean) | null
}

export interface WorkspaceFieldCatalogEntry {
  field: WorkspaceField
  canonicalKey: string
  section: 'Workspace defaults' | 'Workspace profiles'
  title: string
  description: string
  keywords: readonly string[]
  schema: SettingSchema
  risk: SettingRisk
  cliRead: CliReadPolicy
  cliWrite: CliWritePolicy
  effectNote: string
}

export interface ExtraCatalogEntry {
  canonicalKey: string
  scope: 'global' | 'workspace'
  section: SettingsSection
  title: string
  description: string
  keywords: readonly string[]
  schema: SettingSchema
  risk: SettingRisk
  cliRead: CliReadPolicy
  cliWrite: CliWritePolicy
  effectNote: string
}

const isBoolean = (value: unknown): boolean => typeof value === 'boolean'

function automationEntry(field: typeof AUTOMATION_FIELDS[number], description: string, keywords: readonly string[]): PreferenceCatalogEntry {
  return {
    key: field.key,
    canonicalKey: `app.${field.key}`,
    section: 'Automation',
    title: field.label,
    description,
    keywords,
    schema: { kind: 'integer', min: field.min, max: field.max },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Takes effect immediately for automation scheduling.',
    validateUpfront: (value) => validAutomationValue(field, value),
  }
}

function reviewerLimitEntry(field: typeof REVIEWER_LIMIT_FIELDS[number], description: string, keywords: readonly string[]): PreferenceCatalogEntry {
  return {
    key: field.key,
    canonicalKey: `app.${field.key}`,
    section: 'Reviewers',
    title: field.label,
    description,
    keywords,
    schema: { kind: 'integer', min: 1, max: field.max },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to new reservations and reviewer lists.',
    validateUpfront: null,
  }
}

const [AUTO_RULE_LIMIT, AUTO_DISCOVERY, AUTO_RETRY] = AUTOMATION_FIELDS
const [HIDDEN_SLOTS, REVIEWER_LIST_LIMIT, MEETING_PARTICIPANT_LIMIT] = REVIEWER_LIMIT_FIELDS

export const PREFERENCE_CATALOG = {
  closeBehavior: {
    key: 'closeBehavior',
    canonicalKey: 'app.closeBehavior',
    section: 'Window and startup',
    title: 'When the main window closes',
    description: 'Choose whether closing the main window asks, minimizes to the system tray, or quits Desktop.',
    keywords: ['close', 'tray', 'quit', 'minimize', 'exit', 'window'],
    schema: { kind: 'enum', values: CLOSE_BEHAVIORS },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Takes effect immediately. Resets to "ask" if tray icon is disabled.',
    validateUpfront: isCloseBehavior,
  },
  trayEnabled: {
    key: 'trayEnabled',
    canonicalKey: 'app.trayEnabled',
    section: 'Window and startup',
    title: 'System tray icon',
    description: 'Keep Copilot CLI Desktop in the system tray.',
    keywords: ['tray', 'notification area', 'background', 'close'],
    schema: { kind: 'boolean' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Takes effect immediately. Turning off resets closeBehavior from "tray" to "ask".',
    validateUpfront: isBoolean,
  },
  notifications: {
    key: 'notifications',
    canonicalKey: 'app.notifications',
    section: 'Window and startup',
    title: 'Desktop notifications',
    description: 'Show desktop notifications for session events and approvals.',
    keywords: ['alerts', 'notifications', 'toast', 'banner'],
    schema: { kind: 'boolean' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Takes effect immediately.',
    validateUpfront: isBoolean,
  },
  automaticUpdateChecks: {
    key: 'automaticUpdateChecks',
    canonicalKey: 'app.automaticUpdateChecks',
    section: 'Window and startup',
    title: 'Check for Desktop updates automatically',
    description: 'Periodically check GitHub releases for new Desktop versions.',
    keywords: ['updates', 'auto-update', 'releases', 'desktop version'],
    schema: { kind: 'boolean' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Takes effect immediately.',
    validateUpfront: isBoolean,
  },
  allowClaudeAutoUpdate: {
    key: 'allowClaudeAutoUpdate',
    canonicalKey: 'app.allowClaudeAutoUpdate',
    section: 'CLI updates',
    title: 'Allow Claude Code auto-updates',
    description: 'Allow Claude Code sessions to run their built-in auto-updater.',
    keywords: ['claude', 'update', 'auto-update', 'cli'],
    schema: { kind: 'boolean' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to new Claude Code sessions.',
    validateUpfront: isBoolean,
  },
  allowAntigravityAutoUpdate: {
    key: 'allowAntigravityAutoUpdate',
    canonicalKey: 'app.allowAntigravityAutoUpdate',
    section: 'CLI updates',
    title: 'Allow Antigravity CLI auto-updates',
    description: 'Allow Antigravity CLI sessions to run their built-in auto-updater.',
    keywords: ['antigravity', 'agy', 'update', 'auto-update', 'cli'],
    schema: { kind: 'boolean' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to new Antigravity CLI sessions.',
    validateUpfront: isBoolean,
  },
  autoUpdateCodex: {
    key: 'autoUpdateCodex',
    canonicalKey: 'app.autoUpdateCodex',
    section: 'CLI updates',
    title: 'Auto-update Codex CLI',
    description: 'Automatically update global npm Codex CLI installations.',
    keywords: ['codex', 'update', 'auto-update', 'npm', 'cli'],
    schema: { kind: 'boolean' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to future update checks.',
    validateUpfront: isBoolean,
  },
  globalShortcutEnabled: {
    key: 'globalShortcutEnabled',
    canonicalKey: 'app.globalShortcutEnabled',
    section: 'Window and startup',
    title: 'Global toggle shortcut',
    description: 'Register a system-wide keyboard shortcut to show or hide Desktop.',
    keywords: ['hotkey', 'shortcut', 'global', 'keyboard', 'toggle'],
    schema: { kind: 'boolean' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Takes effect immediately.',
    validateUpfront: isBoolean,
  },
  reopenShortcut: {
    key: 'reopenShortcut',
    canonicalKey: 'app.reopenShortcut',
    section: 'Window and startup',
    title: 'Reopen closed session shortcut',
    description: 'Keyboard shortcut to reopen the last closed session tab (Ctrl/Cmd+Shift+T, J, or off).',
    keywords: ['reopen', 'shortcut', 'closed tab', 'keyboard'],
    schema: { kind: 'enum', values: ['t', 'j', 'off'] as const },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Takes effect immediately.',
    validateUpfront: isReopenShortcut,
  },
  browserProfile: {
    key: 'browserProfile',
    canonicalKey: 'app.browserProfile',
    section: 'Project browsers',
    title: 'Project browser storage mode',
    description: 'Separate browser cookies/storage per session or share one profile across all sessions.',
    keywords: ['browser', 'cookies', 'shared', 'separate', 'storage', 'profile', 'login'],
    schema: { kind: 'enum', values: BROWSER_PROFILE_MODES },
    risk: 'access',
    cliRead: 'allowed',
    cliWrite: 'ui-only',
    effectNote: 'UI-only in v1 because shared storage widens session login access. Applies to new browsers.',
    validateUpfront: isBrowserProfileMode,
  },
  browserOverrides: {
    key: 'browserOverrides',
    canonicalKey: 'app.browserOverrides',
    section: 'Project browsers',
    title: 'DevTools settings and Local Overrides sharing',
    description: 'Share DevTools settings and Local Overrides across sessions or keep them private per session.',
    keywords: ['browser', 'devtools', 'overrides', 'shared', 'private'],
    schema: { kind: 'enum', values: BROWSER_OVERRIDES_MODES },
    risk: 'access',
    cliRead: 'allowed',
    cliWrite: 'ui-only',
    effectNote: 'UI-only in v1 because shared overrides span projects. Applies to new sessions.',
    validateUpfront: isBrowserOverridesMode,
  },
  scheduleLimits: {
    key: 'scheduleLimits',
    canonicalKey: 'app.scheduleLimits',
    section: 'Automation',
    title: 'Copilot session prompt schedule limits',
    description: 'Global quotas, intervals, horizon, and grace period for scheduled session prompts.',
    keywords: ['schedule', 'prompts', 'cron', 'limits', 'interval', 'grace', 'horizon'],
    schema: { kind: 'schedule-limits' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies immediately to new scheduled prompts.',
    validateUpfront: null,
  },
  gitReadTimeoutSeconds: {
    key: 'gitReadTimeoutSeconds',
    canonicalKey: 'app.gitReadTimeoutSeconds',
    section: 'Worktrees',
    title: 'Git read timeout (seconds)',
    description: 'Timeout for local Git read commands during checkout and rule evaluation.',
    keywords: ['git', 'timeout', 'read', 'seconds'],
    schema: { kind: 'integer', min: 1, max: MAX_GIT_READ_SECONDS },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to subsequent Git reads.',
    validateUpfront: isGitReadSeconds,
  },
  gitFetchTimeoutSeconds: {
    key: 'gitFetchTimeoutSeconds',
    canonicalKey: 'app.gitFetchTimeoutSeconds',
    section: 'Worktrees',
    title: 'Git fetch timeout (seconds)',
    description: 'Timeout for remote Git fetch commands during checkout and rule evaluation.',
    keywords: ['git', 'timeout', 'fetch', 'seconds'],
    schema: { kind: 'integer', min: 1, max: MAX_GIT_FETCH_SECONDS },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to subsequent Git fetches.',
    validateUpfront: isGitFetchSeconds,
  },
  automationRuleLimit: automationEntry(AUTO_RULE_LIMIT, 'Maximum active automation rules across all projects.', ['automation', 'rules', 'limit']),
  automationDiscoverySeconds: automationEntry(AUTO_DISCOVERY, 'Interval between GitHub automation discovery checks.', ['automation', 'discovery', 'polling', 'interval']),
  automationRetrySeconds: automationEntry(AUTO_RETRY, 'Delay before retrying transient automation launch failures.', ['automation', 'retry', 'delay']),
  worktreeTimeoutMinutes: {
    key: 'worktreeTimeoutMinutes',
    canonicalKey: 'app.worktreeTimeoutMinutes',
    section: 'Worktrees',
    title: 'Git worktree creation timeout (minutes)',
    description: 'Maximum time allowed when creating a session Git worktree.',
    keywords: ['worktree', 'git', 'timeout', 'minutes'],
    schema: { kind: 'integer', min: 1, max: MAX_WORKTREE_TIMEOUT_MINUTES },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to future worktree launches.',
    validateUpfront: isWorktreeTimeoutMinutes,
  },
  worktreeCleanup: {
    key: 'worktreeCleanup',
    canonicalKey: 'app.worktreeCleanup',
    section: 'Worktrees',
    title: 'Worktree cleanup on session close',
    description: 'Whether closing a worktree session asks, removes clean worktrees automatically, or keeps them.',
    keywords: ['worktree', 'cleanup', 'close', 'remove', 'keep', 'ask'],
    schema: { kind: 'enum', values: WORKTREE_CLEANUP_MODES },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies when future worktree sessions are closed.',
    validateUpfront: isWorktreeCleanupMode,
  },
  meetingMaxRounds: {
    key: 'meetingMaxRounds',
    canonicalKey: 'app.meetingMaxRounds',
    section: 'Review meetings',
    title: 'Meeting round limit',
    description: 'Number of rounds before a review meeting pauses and asks to continue.',
    keywords: ['meeting', 'rounds', 'limit', 'pause'],
    schema: { kind: 'integer', min: 1, max: MAX_MEETING_MAX_ROUNDS },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to new meetings.',
    validateUpfront: isMeetingMaxRounds,
  },
  meetingRoundTimeoutMinutes: {
    key: 'meetingRoundTimeoutMinutes',
    canonicalKey: 'app.meetingRoundTimeoutMinutes',
    section: 'Review meetings',
    title: 'Meeting round timeout (minutes)',
    description: 'How long a meeting round waits for reviewer replies.',
    keywords: ['meeting', 'round', 'timeout', 'minutes'],
    schema: { kind: 'integer', min: 1, max: MAX_MEETING_ROUND_TIMEOUT_MINUTES },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies from the next round.',
    validateUpfront: isMeetingRoundTimeoutMinutes,
  },
  meetingSeatJoinMinutes: {
    key: 'meetingSeatJoinMinutes',
    canonicalKey: 'app.meetingSeatJoinMinutes',
    section: 'Review meetings',
    title: 'Hidden reviewer join timeout (minutes)',
    description: 'Maximum wait for a local hidden reviewer or chat seat to join after launch.',
    keywords: ['meeting', 'reviewer', 'join', 'timeout', 'seat'],
    schema: { kind: 'integer', min: 1, max: MAX_MEETING_SEAT_MINUTES },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to new hidden reviewer launches.',
    validateUpfront: isMeetingSeatMinutes,
  },
  meetingSeatDeliveryMinutes: {
    key: 'meetingSeatDeliveryMinutes',
    canonicalKey: 'app.meetingSeatDeliveryMinutes',
    section: 'Review meetings',
    title: 'Reviewer message delivery timeout (minutes)',
    description: 'Maximum wait for a stalled message delivery to an interactive Copilot reviewer.',
    keywords: ['meeting', 'reviewer', 'delivery', 'timeout', 'seat'],
    schema: { kind: 'integer', min: 1, max: MAX_MEETING_SEAT_MINUTES },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to future deliveries.',
    validateUpfront: isMeetingSeatMinutes,
  },
  meetingDiscussion: {
    key: 'meetingDiscussion',
    canonicalKey: 'app.meetingDiscussion',
    section: 'Review meetings',
    title: 'Reviewer cross-discussion between rounds',
    description: 'Let meeting reviewers read and answer each other before the host sees the round.',
    keywords: ['meeting', 'discussion', 'reviewers', 'cross-talk', 'debate'],
    schema: { kind: 'boolean' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to open meetings from the next round.',
    validateUpfront: isBoolean,
  },
  multipleDocuments: {
    key: 'multipleDocuments',
    canonicalKey: 'app.multipleDocuments',
    section: 'Window and startup',
    title: 'Multiple documents mode',
    description: 'Open each session in its own dedicated window instead of tabs inside one main window.',
    keywords: ['window', 'documents', 'pop-out', 'tabs', 'multi-window'],
    schema: { kind: 'boolean' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Takes effect immediately (refused while a Git write is busy).',
    validateUpfront: isBoolean,
  },
  maxSessionTabs: {
    key: 'maxSessionTabs',
    canonicalKey: 'app.maxSessionTabs',
    section: 'Window and startup',
    title: 'Most session tabs open at once',
    description: 'Maximum number of regular session tabs open across all workspaces.',
    keywords: ['tabs', 'limit', 'sessions', 'max', 'open'],
    schema: { kind: 'integer', min: 1, max: MAX_MAX_SESSION_TABS },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Takes effect immediately; lowering leaves already-open tabs open.',
    validateUpfront: isMaxSessionTabs,
  },
  conversationOnly: {
    key: 'conversationOnly',
    canonicalKey: 'app.conversationOnly',
    section: 'Window and startup',
    title: 'Start sessions in Conversation view',
    description: 'Open interactive sessions in Conversation view by default instead of raw terminal view.',
    keywords: ['conversation', 'terminal', 'view', 'chat', 'mode'],
    schema: { kind: 'boolean' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to new interactive sessions.',
    validateUpfront: isBoolean,
  },
  hiddenReviewerSlots: reviewerLimitEntry(HIDDEN_SLOTS, 'Maximum concurrent hidden reviewer sessions across Desktop.', ['reviewers', 'slots', 'concurrency', 'capacity']),
  reviewerListLimit: reviewerLimitEntry(REVIEWER_LIST_LIMIT, 'Maximum reviewer entries allowed per reviewer list.', ['reviewers', 'list', 'limit', 'capacity']),
  meetingParticipantLimit: reviewerLimitEntry(MEETING_PARTICIPANT_LIMIT, 'Maximum participants allowed in a single meeting.', ['meeting', 'participants', 'limit', 'capacity']),
  desktopControl: {
    key: 'desktopControl',
    canonicalKey: 'app.desktopControl',
    section: 'Desktop control',
    title: 'Allow Desktop Control helper',
    description: 'Allow new sessions to receive Desktop Control helpers (still enabled per session).',
    keywords: ['desktop control', 'gui', 'automation', 'mouse', 'keyboard', 'screen'],
    schema: { kind: 'boolean' },
    risk: 'access',
    cliRead: 'allowed',
    cliWrite: 'ui-only',
    effectNote: 'UI-only in v1 because it widens host GUI control.',
    validateUpfront: isBoolean,
  },
  openFilesOutsideWorkspace: {
    key: 'openFilesOutsideWorkspace',
    canonicalKey: 'app.openFilesOutsideWorkspace',
    section: 'File links',
    title: 'Open clicked file links outside workspace',
    description: 'Allow terminal file links pointing outside the session workspace to open in a File tab.',
    keywords: ['files', 'links', 'outside', 'workspace', 'path'],
    schema: { kind: 'boolean' },
    risk: 'access',
    cliRead: 'allowed',
    cliWrite: 'ui-only',
    effectNote: 'UI-only in v1 because it widens filesystem access.',
    validateUpfront: isBoolean,
  },
  turnCheckpoints: {
    key: 'turnCheckpoints',
    canonicalKey: 'app.turnCheckpoints',
    section: 'Turn checkpoints',
    title: 'Turn checkpoints',
    description: 'Snapshot a session working folder at each turn so turns can be undone.',
    keywords: ['checkpoints', 'snapshots', 'undo', 'rollback', 'restore', 'turns'],
    schema: { kind: 'boolean' },
    risk: 'destructive',
    cliRead: 'allowed',
    cliWrite: 'enable-only',
    effectNote: 'Turning on takes effect immediately. Turning off deletes all saved snapshots and is UI-only in v1.',
    validateUpfront: isBoolean,
  },
  reviewerEntries: {
    key: 'reviewerEntries',
    canonicalKey: 'app.reviewerEntries',
    section: 'Reviewers',
    title: 'Default reviewer list',
    description: 'Default hidden reviewer CLIs, models, and reasoning efforts for meetings and PR reviews.',
    keywords: ['reviewers', 'default', 'pr', 'meeting', 'models', 'cli'],
    schema: { kind: 'reviewer-entries' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to future meetings and PR reviews.',
    validateUpfront: null,
  },
  reviewerAllowAll: {
    key: 'reviewerAllowAll',
    canonicalKey: 'app.reviewerAllowAll',
    section: 'Reviewers',
    title: 'Allow all permissions in hidden reviewer sessions',
    description: 'Launch hidden temporary reviewers with allow-all flags so background reviews do not stall on prompts.',
    keywords: ['reviewers', 'allow-all', 'permissions', 'yolo', 'unattended'],
    schema: { kind: 'boolean' },
    risk: 'access',
    cliRead: 'allowed',
    cliWrite: 'ui-only',
    effectNote: 'UI-only in v1 because it controls reviewer sandbox/approval bypass.',
    validateUpfront: isBoolean,
  },
  prReviewRoundLimit: {
    key: 'prReviewRoundLimit',
    canonicalKey: 'app.prReviewRoundLimit',
    section: 'Reviewers',
    title: 'Enforce PR review round limit',
    description: 'Stop hidden PR reviewers after a configured number of review rounds.',
    keywords: ['pr', 'review', 'round', 'limit'],
    schema: { kind: 'boolean' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to new PR review runs.',
    validateUpfront: isBoolean,
  },
  prVerificationMode: {
    key: 'prVerificationMode',
    canonicalKey: 'app.prVerificationMode',
    section: 'Reviewers',
    title: 'Default PR verification depth',
    description: 'How thoroughly hidden PR reviewers verify changes (quick, verified, deep).',
    keywords: ['pr', 'verification', 'depth', 'review', 'deep', 'quick', 'verified'],
    schema: { kind: 'enum', values: PR_VERIFICATION_MODES },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to future PR reviews.',
    validateUpfront: isPrVerificationMode,
  },
  prReviewMaxRounds: {
    key: 'prReviewMaxRounds',
    canonicalKey: 'app.prReviewMaxRounds',
    section: 'Reviewers',
    title: 'Maximum PR review rounds',
    description: 'Maximum rounds per hidden PR review run when round limit is enabled.',
    keywords: ['pr', 'review', 'rounds', 'max', 'limit'],
    schema: { kind: 'integer', min: 1, max: MAX_PR_REVIEW_ROUNDS },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to new PR review runs.',
    validateUpfront: isPrReviewMaxRounds,
  },
  prReviewerTimeoutMinutes: {
    key: 'prReviewerTimeoutMinutes',
    canonicalKey: 'app.prReviewerTimeoutMinutes',
    section: 'Reviewers',
    title: 'PR reviewer round timeout (minutes)',
    description: 'Maximum time a hidden PR reviewer seat may spend on a single round.',
    keywords: ['pr', 'reviewer', 'timeout', 'minutes'],
    schema: { kind: 'integer', min: 1, max: MAX_PR_REVIEWER_TIMEOUT_MINUTES },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to future PR review rounds.',
    validateUpfront: isPrReviewerTimeoutMinutes,
  },
  rereviewOnTargetAdvance: {
    key: 'rereviewOnTargetAdvance',
    canonicalKey: 'app.rereviewOnTargetAdvance',
    section: 'Reviewers',
    title: 'Require re-review when target branch advances without conflicts',
    description: 'Require fresh PR approvals if the target branch moves even when the merge stays clean.',
    keywords: ['pr', 'target', 'base', 'advance', 'rereview', 're-review'],
    schema: { kind: 'boolean' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies immediately at finish and pre-merge checks.',
    validateUpfront: isBoolean,
  },
  minorFindingDeferral: {
    key: 'minorFindingDeferral',
    canonicalKey: 'app.minorFindingDeferral',
    section: 'Reviewers',
    title: 'Allow minor finding deferral',
    description: 'Let reviewers record minor findings as Follow-up items after a threshold round.',
    keywords: ['minor', 'deferral', 'follow-up', 'review', 'nit'],
    schema: { kind: 'boolean' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies from the next review round.',
    validateUpfront: isBoolean,
  },
  minorFindingDeferralRounds: {
    key: 'minorFindingDeferralRounds',
    canonicalKey: 'app.minorFindingDeferralRounds',
    section: 'Reviewers',
    title: 'Minor finding deferral start round',
    description: 'First review round at which reviewers may defer minor findings as follow-ups.',
    keywords: ['minor', 'deferral', 'round', 'threshold'],
    schema: { kind: 'integer', min: 1, max: MAX_MINOR_DEFERRAL_ROUNDS },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies from the next review round.',
    validateUpfront: isMinorDeferralRounds,
  },
  disabledClis: {
    key: 'disabledClis',
    canonicalKey: 'app.disabledClis',
    section: 'CLI updates',
    title: 'Disabled CLIs',
    description: 'CLIs disabled from session and reviewer launches in Desktop.',
    keywords: ['disabled', 'cli', 'copilot', 'claude', 'codex', 'antigravity'],
    schema: { kind: 'cli-list' },
    risk: 'access',
    cliRead: 'allowed',
    cliWrite: 'ui-only',
    effectNote: 'UI-only in v1 because disabling/enabling CLIs alters launch policy.',
    validateUpfront: null,
  },
  showCliUsage: {
    key: 'showCliUsage',
    canonicalKey: 'app.showCliUsage',
    section: 'Window and startup',
    title: 'Show live CLI usage and quotas',
    description: 'Collect live CLI usage/quotas and highlight sessions approaching limits.',
    keywords: ['usage', 'quota', 'limits', 'rate limit', 'telemetry'],
    schema: { kind: 'boolean' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Takes effect immediately.',
    validateUpfront: isBoolean,
  },
} as const satisfies Record<keyof DesktopPreferences, PreferenceCatalogEntry>

export const PREFERENCE_ALLOWED_KEYS: ReadonlySet<keyof DesktopPreferences> = new Set(
  Object.keys(PREFERENCE_CATALOG) as Array<keyof DesktopPreferences>,
)

export interface ValidatedPreferenceValues {
  disabledClis: SessionCli[] | undefined
  reviewerEntries: ReviewerEntry[] | null
}

/**
 * Validates preference payload keys and up-front values with exact legacy error-message and order parity.
 * `scheduleLimits` and `REVIEWER_LIMIT_FIELDS` remain validated inside the write-queue callback where live config is read.
 */
export function validatePreferenceValues(values: Record<string, unknown>): ValidatedPreferenceValues {
  const keys = Object.keys(values)
  if (keys.length === 0 || keys.some((key) => !PREFERENCE_ALLOWED_KEYS.has(key as keyof DesktopPreferences))) {
    throw new Error('Invalid desktop preferences')
  }
  const disabledClis = 'disabledClis' in values ? validateDisabledClis(values.disabledClis) : undefined
  const reviewerEntries = 'reviewerEntries' in values ? validateReviewerEntries(values.reviewerEntries) : null
  for (const key of keys as Array<keyof DesktopPreferences>) {
    const validator = PREFERENCE_CATALOG[key].validateUpfront
    if (validator && !validator(values[key])) {
      throw new Error('Invalid desktop preferences')
    }
  }
  return { disabledClis, reviewerEntries }
}

/**
 * Shared preference cascade rule applied in both pure simulation (`simulatePreferencePatch`)
 * and live commit (`updateDesktopPreferences`) so preview and saved state never drift.
 */
export function applyPreferenceCascades<T extends Pick<DesktopPreferences, 'trayEnabled' | 'closeBehavior'>>(target: T): T {
  if (!target.trayEnabled && target.closeBehavior === 'tray') {
    target.closeBehavior = 'ask'
  }
  return target
}

export interface SimulatedPreferencePatch {
  next: DesktopPreferences
  changedKeys: Array<keyof DesktopPreferences>
  cascadedKeys: Array<keyof DesktopPreferences>
}

/**
 * Pure simulation of normalized preference values + cascades (does not run live runtime checks
 * such as active reviewer list capacity across workspaces, model catalogs, or `documentGitBusy()`).
 */
export function simulatePreferencePatch(
  current: DesktopPreferences,
  values: Record<string, unknown>,
): SimulatedPreferencePatch {
  const { disabledClis, reviewerEntries } = validatePreferenceValues(values)
  if ('scheduleLimits' in values) {
    const error = scheduleLimitsError(values.scheduleLimits)
    if (error) throw new Error(error)
  }
  const limits = reviewerLimits(values, current)
  const next: DesktopPreferences = {
    ...current,
    scheduleLimits: 'scheduleLimits' in values ? { ...(values.scheduleLimits as ScheduleLimits) } : { ...current.scheduleLimits },
    reviewerEntries: (reviewerEntries ?? current.reviewerEntries).map((entry) => ({ ...entry })),
    disabledClis: disabledClis ? [...disabledClis] : [...current.disabledClis],
    ...limits,
  }
  for (const key of Object.keys(values) as Array<keyof DesktopPreferences>) {
    if (key === 'scheduleLimits' || key === 'reviewerEntries' || key === 'disabledClis') continue
    if (REVIEWER_LIMIT_FIELDS.some((field) => field.key === key)) continue
    Object.assign(next, { [key]: values[key] })
  }
  const beforeCascadeClose = next.closeBehavior
  applyPreferenceCascades(next)
  const cascadedKeys: Array<keyof DesktopPreferences> = []
  if (next.closeBehavior !== beforeCascadeClose && !('closeBehavior' in values && values.closeBehavior === next.closeBehavior)) {
    cascadedKeys.push('closeBehavior')
  }
  const changedKeys = (Object.keys(PREFERENCE_CATALOG) as Array<keyof DesktopPreferences>).filter((key) => {
    if (key === 'reviewerEntries') return !sameReviewerEntries(current.reviewerEntries, next.reviewerEntries)
    if (key === 'scheduleLimits') {
      return SCHEDULE_LIMIT_FIELDS.some((field) => current.scheduleLimits[field.key] !== next.scheduleLimits[field.key])
    }
    if (key === 'disabledClis') {
      return current.disabledClis.length !== next.disabledClis.length
        || current.disabledClis.some((cli, index) => cli !== next.disabledClis[index])
    }
    return current[key] !== next[key]
  })
  return { next, changedKeys, cascadedKeys }
}

const ACCESS_FIELD_SET: ReadonlySet<WorkspaceField> = new Set(ACCESS_FIELDS)

function workspaceFieldEntry(
  field: WorkspaceField,
  description: string,
  keywords: readonly string[],
  schema: SettingSchema,
  effectNote = 'Applies to new sessions (and workspaces inheriting Desktop defaults).',
): WorkspaceFieldCatalogEntry {
  const access = ACCESS_FIELD_SET.has(field)
  return {
    field,
    canonicalKey: `workspace.${field}`,
    section: 'Workspace defaults',
    title: WORKSPACE_FIELD_LABELS[field],
    description,
    keywords,
    schema,
    risk: access ? 'access' : 'low',
    cliRead: 'allowed',
    cliWrite: access ? 'ui-only' : 'confirmed',
    effectNote: access ? 'UI-only in v1 because it changes session permissions or remote access.' : effectNote,
  }
}

export const WORKSPACE_FIELD_CATALOG = {
  permissionPreset: workspaceFieldEntry(
    'permissionPreset',
    'Startup permission bundle for Copilot sessions.',
    ['permission', 'preset', 'read-only', 'full-access', 'allow-all', 'yolo'],
    { kind: 'enum', values: PERMISSION_PRESETS },
  ),
  defaultResumeMode: workspaceFieldEntry(
    'defaultResumeMode',
    'How sessions restore when reopening a workspace.',
    ['resume', 'restore', 'session', 'auto-resume', 'fresh'],
    { kind: 'enum', values: RESUME_MODES },
  ),
  'launch.model': workspaceFieldEntry(
    'launch.model',
    'Default model ID for new Copilot CLI sessions.',
    ['copilot', 'model', 'llm'],
    { kind: 'string', maxLength: 200 },
  ),
  'launch.reasoningEffort': workspaceFieldEntry(
    'launch.reasoningEffort',
    'Default reasoning effort for new Copilot CLI sessions.',
    ['copilot', 'reasoning', 'effort', 'thinking'],
    { kind: 'enum', values: REASONING_EFFORTS },
  ),
  'launch.contextTier': workspaceFieldEntry(
    'launch.contextTier',
    'Context window tier for Copilot CLI sessions.',
    ['copilot', 'context', 'window', 'long_context'],
    { kind: 'enum', values: ['default', 'long_context'] as const },
  ),
  'launch.mode': workspaceFieldEntry(
    'launch.mode',
    'Initial Copilot session mode (interactive, plan, autopilot, plan-autopilot).',
    ['copilot', 'mode', 'plan', 'autopilot', 'interactive'],
    { kind: 'enum', values: ['interactive', 'plan', 'autopilot', 'plan-autopilot'] as const },
  ),
  'launch.maxAutopilotContinues': workspaceFieldEntry(
    'launch.maxAutopilotContinues',
    'Maximum automatic continuation turns in Copilot autopilot mode.',
    ['copilot', 'autopilot', 'continues', 'limit'],
    { kind: 'integer', min: 0, max: 10_000, nullable: true },
  ),
  'launch.maxAiCredits': workspaceFieldEntry(
    'launch.maxAiCredits',
    'Maximum AI credits per Copilot session.',
    ['copilot', 'credits', 'budget', 'limit'],
    { kind: 'integer', min: 1, max: 100_000, nullable: true },
  ),
  'launch.agent': workspaceFieldEntry(
    'launch.agent',
    'Custom Copilot agent name passed at session launch.',
    ['copilot', 'agent', 'custom'],
    { kind: 'string', maxLength: 200 },
  ),
  'launch.worktree': workspaceFieldEntry(
    'launch.worktree',
    'Start new Copilot sessions in their own Git worktree by default.',
    ['copilot', 'worktree', 'git'],
    { kind: 'boolean' },
  ),
  'launch.screenReader': workspaceFieldEntry(
    'launch.screenReader',
    'Enable Copilot CLI screen-reader output mode.',
    ['copilot', 'accessibility', 'screen reader'],
    { kind: 'boolean' },
  ),
  'launch.remoteControl': workspaceFieldEntry(
    'launch.remoteControl',
    'Enable or disable Copilot CLI remote control at launch.',
    ['copilot', 'remote', 'control'],
    { kind: 'enum', values: ['inherit', 'enable', 'disable'] as const },
  ),
  'launch.remoteExport': workspaceFieldEntry(
    'launch.remoteExport',
    'Enable or disable Copilot CLI remote session export/sync.',
    ['copilot', 'remote', 'export', 'sync'],
    { kind: 'enum', values: ['inherit', 'enable', 'disable'] as const },
  ),
  'otherCli.claude.model': workspaceFieldEntry(
    'otherCli.claude.model',
    'Default model ID for new Claude Code sessions.',
    ['claude', 'model', 'opus', 'sonnet', 'haiku'],
    { kind: 'string', maxLength: 200 },
  ),
  'otherCli.claude.reasoningEffort': workspaceFieldEntry(
    'otherCli.claude.reasoningEffort',
    'Default reasoning effort for new Claude Code sessions.',
    ['claude', 'effort', 'reasoning', 'thinking', 'ultracode'],
    { kind: 'enum', values: otherCliReasoningEfforts('claude') },
  ),
  'otherCli.claude.approval': workspaceFieldEntry(
    'otherCli.claude.approval',
    'Startup approval mode for Claude Code sessions.',
    ['claude', 'approval', 'permissions', 'plan', 'allow-all'],
    { kind: 'enum', values: AGENT_CLI_SETTINGS.claude.selectors[0]!.levels.map((level) => level.value) },
  ),
  'otherCli.codex.model': workspaceFieldEntry(
    'otherCli.codex.model',
    'Default model ID for new Codex CLI sessions.',
    ['codex', 'gpt', 'model'],
    { kind: 'string', maxLength: 200 },
  ),
  'otherCli.codex.reasoningEffort': workspaceFieldEntry(
    'otherCli.codex.reasoningEffort',
    'Default reasoning effort for new Codex CLI sessions.',
    ['codex', 'effort', 'reasoning'],
    { kind: 'enum', values: otherCliReasoningEfforts('codex') },
  ),
  'otherCli.codex.approval': workspaceFieldEntry(
    'otherCli.codex.approval',
    'Startup approval policy for Codex CLI sessions.',
    ['codex', 'approval', 'permissions', 'allow-all'],
    { kind: 'enum', values: AGENT_CLI_SETTINGS.codex.selectors[0]!.levels.map((level) => level.value) },
  ),
  'otherCli.codex.sandbox': workspaceFieldEntry(
    'otherCli.codex.sandbox',
    'Sandbox mode for Codex CLI sessions.',
    ['codex', 'sandbox', 'read-only', 'workspace-write', 'full-access'],
    { kind: 'enum', values: AGENT_CLI_SETTINGS.codex.selectors[1]!.levels.map((level) => level.value) },
  ),
  'otherCli.antigravity.model': workspaceFieldEntry(
    'otherCli.antigravity.model',
    'Default model ID for new Antigravity CLI sessions.',
    ['antigravity', 'agy', 'gemini', 'model'],
    { kind: 'string', maxLength: 200 },
  ),
  'otherCli.antigravity.approval': workspaceFieldEntry(
    'otherCli.antigravity.approval',
    'Startup approval mode for Antigravity CLI sessions.',
    ['antigravity', 'agy', 'approval', 'permissions', 'plan', 'allow-all'],
    { kind: 'enum', values: AGENT_CLI_SETTINGS.antigravity.selectors[0]!.levels.map((level) => level.value) },
  ),
} as const satisfies Record<WorkspaceField, WorkspaceFieldCatalogEntry>

export const EXTRA_SETTINGS_CATALOG: readonly ExtraCatalogEntry[] = [
  {
    canonicalKey: 'app.launchAtLogin',
    scope: 'global',
    section: 'Window and startup',
    title: 'Launch at login',
    description: 'Start Copilot CLI Desktop automatically when signing in to your OS (installed builds only).',
    keywords: ['startup', 'login', 'autostart', 'boot'],
    schema: { kind: 'boolean' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Updates OS login item settings immediately.',
  },
  {
    canonicalKey: 'app.tieredReview',
    scope: 'global',
    section: 'Reviewers',
    title: 'Desktop manual PR review (tiered review)',
    description: 'Default tier, concurrency, quorum, timeout, reviewers, and checker for manual PR reviews.',
    keywords: ['tiered', 'manual', 'pr', 'review', 'checker', 'quorum', 'lite', 'full'],
    schema: { kind: 'tiered-review' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to future manual PR reviews.',
  },
  {
    canonicalKey: 'provider.type',
    scope: 'global',
    section: 'Model provider',
    title: 'Copilot model provider type',
    description: 'Use GitHub-hosted Copilot models or a custom BYOK provider (OpenAI, Azure, Anthropic).',
    keywords: ['provider', 'byok', 'openai', 'azure', 'anthropic', 'github'],
    schema: { kind: 'enum', values: ['github', 'openai', 'azure', 'anthropic'] as const },
    risk: 'access',
    cliRead: 'allowed',
    cliWrite: 'ui-only',
    effectNote: 'UI-only in v1. Open Settings to change model provider.',
  },
  {
    canonicalKey: 'provider.model',
    scope: 'global',
    section: 'Model provider',
    title: 'Custom provider model',
    description: 'Model or deployment identifier for a custom BYOK provider.',
    keywords: ['provider', 'byok', 'model', 'deployment'],
    schema: { kind: 'string', maxLength: 200 },
    risk: 'access',
    cliRead: 'allowed',
    cliWrite: 'ui-only',
    effectNote: 'UI-only in v1. Open Settings to change model provider.',
  },
  {
    canonicalKey: 'provider.offline',
    scope: 'global',
    section: 'Model provider',
    title: 'Custom provider offline mode',
    description: 'Prevent GitHub network access when using a custom provider.',
    keywords: ['provider', 'byok', 'offline', 'airgapped'],
    schema: { kind: 'boolean' },
    risk: 'access',
    cliRead: 'allowed',
    cliWrite: 'ui-only',
    effectNote: 'UI-only in v1. Open Settings to change model provider.',
  },
  {
    canonicalKey: 'provider.baseUrl',
    scope: 'global',
    section: 'Model provider',
    title: 'Custom provider base URL',
    description: 'Endpoint URL for a custom BYOK provider (withheld from CLI reads and UI-only for writes).',
    keywords: ['provider', 'byok', 'url', 'endpoint', 'base url'],
    schema: { kind: 'string', maxLength: 2_048 },
    risk: 'access',
    cliRead: 'excluded',
    cliWrite: 'ui-only',
    effectNote: 'Excluded from CLI reads and UI-only for writes in v1.',
  },
  {
    canonicalKey: 'workspace.prVerificationMode',
    scope: 'workspace',
    section: 'Workspace profiles',
    title: 'Workspace PR verification depth',
    description: 'Override Desktop PR verification depth for one project workspace.',
    keywords: ['workspace', 'pr', 'verification', 'depth'],
    schema: { kind: 'enum', values: PR_VERIFICATION_MODES },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to future PR reviews in this workspace.',
  },
  {
    canonicalKey: 'workspace.reviewerOverride',
    scope: 'workspace',
    section: 'Workspace profiles',
    title: 'Override global reviewer list for workspace',
    description: 'Use a workspace-specific reviewer list instead of Desktop defaults.',
    keywords: ['workspace', 'reviewers', 'override'],
    schema: { kind: 'boolean' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to future meetings and PR reviews in this workspace.',
  },
  {
    canonicalKey: 'workspace.reviewerEntries',
    scope: 'workspace',
    section: 'Workspace profiles',
    title: 'Workspace reviewer list',
    description: 'Workspace-specific hidden reviewers used when reviewerOverride is enabled.',
    keywords: ['workspace', 'reviewers', 'list', 'models'],
    schema: { kind: 'reviewer-entries' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to future meetings and PR reviews in this workspace.',
  },
  {
    canonicalKey: 'workspace.tieredReview',
    scope: 'workspace',
    section: 'Workspace profiles',
    title: 'Workspace manual PR review (tiered review)',
    description: 'Override Desktop tiered review settings for one project workspace.',
    keywords: ['workspace', 'tiered', 'manual', 'pr', 'review'],
    schema: { kind: 'tiered-review' },
    risk: 'low',
    cliRead: 'allowed',
    cliWrite: 'confirmed',
    effectNote: 'Applies to future manual PR reviews in this workspace.',
  },
  {
    canonicalKey: 'workspace.wslHistoryModel',
    scope: 'workspace',
    section: 'Workspace profiles',
    title: 'WSL session history summary model',
    description: 'Model used for automatic titles and close summaries in a WSL workspace.',
    keywords: ['wsl', 'history', 'title', 'summary', 'model'],
    schema: { kind: 'wsl-history-model' },
    risk: 'low',
    cliRead: 'redacted',
    cliWrite: 'ui-only',
    effectNote: 'UI-only in v1; sensitive account/host/path subfields are omitted from CLI reads.',
  },
] as const

export interface WorkspaceAccessCheckResult {
  allowed: boolean
  reason?: string
  resolved?: ReturnType<typeof workspaceDraft>
  losesDesktopDefaultsFlag?: boolean
}

/**
 * Enforces TBP2 + M6JG rules on CLI workspace launch edits:
 * - Only the individual-field path (`useDefaults === undefined`) is permitted.
 * - Empty `changes` (`{}`) is allowed even when `inactiveLaunchPins` exists (e.g. non-launch edits).
 * - Non-empty `changes` on a workspace with `inactiveLaunchPins` (including `{}`) is rejected ("use Settings").
 * - Rejects any proposal whose resolved final state changes any `ACCESS_FIELDS` value OR pin.
 */
export function checkWorkspaceAccessExclusion(
  defaults: WorkspaceDefaults,
  profile: LaunchSettings,
  changes: WorkspaceChanges,
  useDefaults?: boolean,
): WorkspaceAccessCheckResult {
  if (useDefaults !== undefined) {
    return {
      allowed: false,
      reason: 'Changing whether a workspace follows Desktop defaults is only available in the Settings window.',
    }
  }
  const keys = Object.keys(changes) as WorkspaceField[]
  if (keys.length === 0) {
    return { allowed: true }
  }
  if (profile.inactiveLaunchPins !== undefined) {
    return {
      allowed: false,
      reason: 'This workspace has saved inactive launch overrides. Use the Settings window to restore or edit its launch settings.',
    }
  }
  for (const key of keys) {
    if (!Object.hasOwn(WORKSPACE_FIELD_CATALOG, key)) {
      return {
        allowed: false,
        reason: `Unknown workspace setting "${key}".`,
      }
    }
    if (ACCESS_FIELD_SET.has(key)) {
      return {
        allowed: false,
        reason: `${WORKSPACE_FIELD_LABELS[key]} can only be changed in the Settings window.`,
      }
    }
  }
  const resolved = workspaceDraft(defaults, profile, changes, undefined)
  for (const field of ACCESS_FIELDS) {
    if (workspaceValue(profile, field) !== workspaceValue(resolved, field)) {
      return {
        allowed: false,
        reason: `This change would alter ${WORKSPACE_FIELD_LABELS[field]}, which can only be changed in the Settings window.`,
      }
    }
    const wasPinned = Boolean(profile.overriddenFields?.includes(field))
    const isPinned = Boolean(resolved.overriddenFields?.includes(field))
    if (wasPinned !== isPinned) {
      return {
        allowed: false,
        reason: `This change would alter inheritance for ${WORKSPACE_FIELD_LABELS[field]}, which can only be changed in the Settings window.`,
      }
    }
  }
  const losesDesktopDefaultsFlag = (profile.useDesktopDefaults ?? !profile.overriddenFields?.length) && resolved.useDesktopDefaults === false
  return { allowed: true, resolved, losesDesktopDefaultsFlag }
}

/**
 * Checks whether editing `workspaceDefaults` would alter any `ACCESS_FIELDS` value on defaults or any workspace.
 */
export function checkDefaultsAccessExclusion(
  defaults: WorkspaceDefaults,
  changes: WorkspaceChanges,
): { allowed: boolean; reason?: string } {
  for (const key of Object.keys(changes) as WorkspaceField[]) {
    if (!Object.hasOwn(WORKSPACE_FIELD_CATALOG, key)) {
      return {
        allowed: false,
        reason: `Unknown workspace setting "${key}".`,
      }
    }
    if (ACCESS_FIELD_SET.has(key)) {
      return {
        allowed: false,
        reason: `${WORKSPACE_FIELD_LABELS[key]} can only be changed in the Settings window.`,
      }
    }
    if (changes[key] === 'reset') {
      return {
        allowed: false,
        reason: 'Desktop defaults cannot be reset with "reset"; provide an explicit value instead.',
      }
    }
  }
  const next = structuredClone(defaults)
  for (const key of Object.keys(changes) as WorkspaceField[]) {
    const edit = changes[key]
    if (!edit || edit === 'reset') continue
    if (key === 'permissionPreset' || key === 'defaultResumeMode') Object.assign(next, { [key]: edit.value })
    else if (key.startsWith('launch.')) Object.assign(next.launch, { [key.slice('launch.'.length)]: edit.value })
  }
  for (const field of changedWorkspaceFields(defaults, next)) {
    if (ACCESS_FIELD_SET.has(field)) {
      return {
        allowed: false,
        reason: `This change would alter ${WORKSPACE_FIELD_LABELS[field]}, which can only be changed in the Settings window.`,
      }
    }
  }
  return { allowed: true }
}

/** Check whether a preference write is permitted from a CLI under v1 rules. */
export function checkPreferenceCliWritable(values: Record<string, unknown>): { allowed: boolean; reason?: string } {
  for (const key of Object.keys(values)) {
    if (!Object.hasOwn(PREFERENCE_CATALOG, key)) {
      return { allowed: false, reason: `Unknown setting "${key}".` }
    }
    const entry = PREFERENCE_CATALOG[key as keyof DesktopPreferences]
    if (entry.cliWrite === 'ui-only') {
      return { allowed: false, reason: `${entry.title} can only be changed in the Settings window.` }
    }
    if (entry.cliWrite === 'enable-only' && values[key] !== true) {
      return {
        allowed: false,
        reason: `Turning off ${entry.title} deletes saved snapshots and can only be done in the Settings window.`,
      }
    }
  }
  return { allowed: true }
}

export interface ProjectedWslHistoryModel {
  title: boolean
  summary: boolean
  auth: WslHistoryModel['auth']
  model: string
}

export interface ProjectedWorkspaceProfile {
  id: string
  name: string
  isCurrentWorkspace: boolean
  general: boolean
  isWsl: boolean
  wslDistroName?: string
  useDesktopDefaults: boolean
  hasInactiveLaunchPins: boolean
  overriddenFields: WorkspaceField[]
  launchSettings: WorkspaceDefaults
  reviewerOverride: boolean
  reviewerEntries?: ReviewerEntry[]
  prVerificationMode?: WorkspaceProfile['prVerificationMode']
  tieredReview?: TieredReviewSettings
  wslHistoryModel?: ProjectedWslHistoryModel
}

export interface ProjectedSettingsSnapshot {
  settingsRevision: number
  settingsReadOnly: boolean
  settingsWarning?: string
  launchAtLogin: boolean
  launchAtLoginAvailable: boolean
  preferences: DesktopPreferences
  workspaceDefaults: WorkspaceDefaults
  tieredReview: TieredReviewSettings
  provider: {
    type: string
    model: string
    offline: boolean
    baseUrlConfigured: boolean
  }
  currentWorkspaceId: string | null
  workspaces: ProjectedWorkspaceProfile[]
}

export interface ProjectSettingsInput {
  settingsRevision: number
  settingsReadOnly: boolean
  settingsWarning?: string
  launchAtLogin: boolean
  launchAtLoginAvailable: boolean
  preferences: DesktopPreferences
  workspaceDefaults: WorkspaceDefaults
  tieredReview: TieredReviewSettings
  provider: { type: string; baseUrl: string; model: string; offline: boolean }
  profiles: readonly WorkspaceProfile[]
}

export interface ProjectSettingsOptions {
  callerWorkspaceId: string | null
  includeAllWorkspaces?: boolean
  workspaceId?: string
}

function projectProfile(profile: WorkspaceProfile, callerWorkspaceId: string | null): ProjectedWorkspaceProfile {
  const projected: ProjectedWorkspaceProfile = {
    id: profile.id,
    name: profile.name,
    isCurrentWorkspace: profile.id === callerWorkspaceId,
    general: profile.general === true,
    isWsl: Boolean(profile.wsl),
    ...(profile.wsl ? { wslDistroName: profile.wsl.name } : {}),
    useDesktopDefaults: profile.useDesktopDefaults ?? !profile.overriddenFields?.length,
    hasInactiveLaunchPins: profile.inactiveLaunchPins !== undefined,
    overriddenFields: [...(profile.overriddenFields ?? [])],
    launchSettings: {
      permissionPreset: profile.permissionPreset,
      defaultResumeMode: profile.defaultResumeMode,
      launch: { ...profile.launch },
      ...(profile.otherCli ? { otherCli: structuredClone(profile.otherCli) } : {}),
    },
    reviewerOverride: profile.reviewerOverride === true,
  }
  if (profile.reviewerOverride && profile.reviewerEntries) {
    projected.reviewerEntries = profile.reviewerEntries.map((entry) => ({ ...entry }))
  }
  if (profile.prVerificationMode !== undefined) {
    projected.prVerificationMode = profile.prVerificationMode
  }
  if (profile.tieredReview !== undefined) {
    projected.tieredReview = structuredClone(profile.tieredReview)
  }
  if (profile.wslHistoryModel) {
    // Strictly allowlist non-identifying subfields: omit location, login, and host.
    projected.wslHistoryModel = {
      title: profile.wslHistoryModel.title,
      summary: profile.wslHistoryModel.summary,
      auth: profile.wslHistoryModel.auth,
      model: profile.wslHistoryModel.model,
    }
  }
  return projected
}

/**
 * Strictly allowlisted settings projection for CLI reads:
 * - Never includes `tabs`, raw `profile.path`, `profile.wsl.root`, `wslHistoryModel.location/login/host`,
 *   `provider.baseUrl`, credential secrets, or `resources.output`.
 * - Defaults to the calling tab's workspace unless `includeAllWorkspaces` or an explicit `workspaceId` is given.
 */
export function projectSettingsForCli(
  input: ProjectSettingsInput,
  options: ProjectSettingsOptions,
): ProjectedSettingsSnapshot {
  const selectedProfiles = options.workspaceId
    ? input.profiles.filter((profile) => profile.id === options.workspaceId)
    : options.includeAllWorkspaces
      ? input.profiles
      : options.callerWorkspaceId
        ? input.profiles.filter((profile) => profile.id === options.callerWorkspaceId)
        : []
  return {
    settingsRevision: input.settingsRevision,
    settingsReadOnly: input.settingsReadOnly,
    ...(input.settingsWarning ? { settingsWarning: input.settingsWarning } : {}),
    launchAtLogin: input.launchAtLogin,
    launchAtLoginAvailable: input.launchAtLoginAvailable,
    preferences: structuredClone(input.preferences),
    workspaceDefaults: structuredClone(input.workspaceDefaults),
    tieredReview: structuredClone(input.tieredReview),
    provider: {
      type: input.provider.type,
      model: input.provider.model,
      offline: input.provider.offline,
      baseUrlConfigured: input.provider.baseUrl.trim().length > 0,
    },
    currentWorkspaceId: options.callerWorkspaceId,
    workspaces: selectedProfiles.map((profile) => projectProfile(profile, options.callerWorkspaceId)),
  }
}

export type SettingsCatalogScope = 'all' | 'global' | 'workspaceDefaults' | 'workspace' | 'tieredReview' | 'provider'

export const SETTINGS_CATALOG_SCOPES: readonly SettingsCatalogScope[] = [
  'all',
  'global',
  'workspaceDefaults',
  'workspace',
  'tieredReview',
  'provider',
] as const

export function isSettingsCatalogScope(value: unknown): value is SettingsCatalogScope {
  return typeof value === 'string' && (SETTINGS_CATALOG_SCOPES as readonly string[]).includes(value)
}

/**
 * Verified search text present in rendered `SettingsApp.tsx` for every catalog entry,
 * so `settings_open({ key })` (or passing a canonical key in `query`) always reveals the target section.
 */
const CANONICAL_UI_SEARCH_OVERRIDES: Partial<Record<string, string>> = {
  'app.automaticUpdateChecks': 'Desktop updates',
  'app.disabledClis': 'Enabled CLIs',
  'app.scheduleLimits': 'Advanced schedule limits',
  'app.tieredReview': 'Manual PR review',
  'workspace.tieredReview': 'Manual PR review',
}

function uiSearchQueryForEntry(entry: { canonicalKey: string; section: string }): string {
  const override = CANONICAL_UI_SEARCH_OVERRIDES[entry.canonicalKey]
  if (override) return override
  if (entry.section === 'Workspace defaults') return 'Desktop defaults'
  return entry.section
}

export interface SearchableCatalogEntry {
  canonicalKey: string
  scope: 'global' | 'workspaceDefaults' | 'workspace'
  section: SettingsSection
  title: string
  description: string
  keywords: readonly string[]
  schema: SettingSchema
  risk: SettingRisk
  cliRead: CliReadPolicy
  cliWrite: CliWritePolicy
  effectNote: string
  uiSearchQuery: string
}

export const ALL_CATALOG_ENTRIES: readonly SearchableCatalogEntry[] = [
  ...(Object.values(PREFERENCE_CATALOG) as PreferenceCatalogEntry[]).map((entry): SearchableCatalogEntry => ({
    canonicalKey: entry.canonicalKey,
    scope: 'global',
    section: entry.section,
    title: entry.title,
    description: entry.description,
    keywords: entry.keywords,
    schema: entry.schema,
    risk: entry.risk,
    cliRead: entry.cliRead,
    cliWrite: entry.cliWrite,
    effectNote: entry.effectNote,
    uiSearchQuery: uiSearchQueryForEntry(entry),
  })),
  ...(Object.values(WORKSPACE_FIELD_CATALOG) as WorkspaceFieldCatalogEntry[]).map((entry): SearchableCatalogEntry => ({
    canonicalKey: entry.canonicalKey,
    scope: 'workspaceDefaults',
    section: entry.section,
    title: entry.title,
    description: entry.description,
    keywords: entry.keywords,
    schema: entry.schema,
    risk: entry.risk,
    cliRead: entry.cliRead,
    cliWrite: entry.cliWrite,
    effectNote: entry.effectNote,
    uiSearchQuery: uiSearchQueryForEntry(entry),
  })),
  ...EXTRA_SETTINGS_CATALOG.map((entry): SearchableCatalogEntry => ({
    ...entry,
    uiSearchQuery: uiSearchQueryForEntry(entry),
  })),
]

const CATALOG_BY_CANONICAL_KEY = new Map<string, SearchableCatalogEntry>(
  ALL_CATALOG_ENTRIES.map((entry) => [entry.canonicalKey, entry]),
)

export function findCatalogEntry(canonicalKey: string): SearchableCatalogEntry | undefined {
  return CATALOG_BY_CANONICAL_KEY.get(canonicalKey)
}

export interface CatalogSearchOptions {
  section?: string
  scope?: SettingsCatalogScope
  limit?: number
}

export interface CatalogSearchMatch {
  entry: SearchableCatalogEntry
  score: number
}

const STOP_WORDS = new Set(['a', 'an', 'and', 'for', 'in', 'of', 'on', 'or', 'the', 'to', 'with'])

function tokenizeQuery(query: string): string[] {
  const raw = query.toLocaleLowerCase().split(/[^a-z0-9._-]+/).filter(Boolean)
  const filtered = raw.filter((token) => !STOP_WORDS.has(token))
  return filtered.length > 0 ? filtered : raw
}

export function catalogEntryMatchesScope(entry: SearchableCatalogEntry, scope: SettingsCatalogScope): boolean {
  if (scope === 'all') return true
  if (scope === 'workspace') return entry.scope === 'workspace' || entry.scope === 'workspaceDefaults'
  if (scope === 'tieredReview') return entry.canonicalKey === 'app.tieredReview' || entry.canonicalKey === 'workspace.tieredReview'
  if (scope === 'provider') return entry.canonicalKey.startsWith('provider.')
  return entry.scope === scope
}

/**
 * Ranked partial/synonym search across all catalog entries.
 * Ignores connector stop words ("close to tray" -> ["close", "tray"]) and scores exact/prefix/substring hits.
 */
export function searchSettingsCatalog(
  query: string,
  options: CatalogSearchOptions = {},
): CatalogSearchMatch[] {
  const scope = options.scope ?? 'all'
  const sectionFilter = options.section?.trim().toLocaleLowerCase()
  const candidates = ALL_CATALOG_ENTRIES.filter((entry) => {
    if (!catalogEntryMatchesScope(entry, scope)) return false
    if (sectionFilter && !entry.section.toLocaleLowerCase().includes(sectionFilter)) return false
    return true
  })

  const tokens = tokenizeQuery(query)
  if (tokens.length === 0) {
    const sliced = options.limit !== undefined ? candidates.slice(0, options.limit) : candidates
    return sliced.map((entry) => ({ entry, score: 1 }))
  }

  const scored: CatalogSearchMatch[] = []
  for (const entry of candidates) {
    const keyLower = entry.canonicalKey.toLocaleLowerCase()
    const titleLower = entry.title.toLocaleLowerCase()
    const sectionLower = entry.section.toLocaleLowerCase()
    const descLower = entry.description.toLocaleLowerCase()
    const keywordLowers = entry.keywords.map((keyword) => keyword.toLocaleLowerCase())
    const enumLowers = entry.schema.kind === 'enum' ? entry.schema.values.map((value) => value.toLocaleLowerCase()) : []

    let score = 0
    let matchedTokens = 0
    for (const token of tokens) {
      let best = 0
      if (keyLower === token || keyLower.endsWith(`.${token}`)) best = Math.max(best, 10)
      else if (keyLower.includes(token)) best = Math.max(best, 7)
      if (keywordLowers.some((keyword) => keyword === token)) best = Math.max(best, 8)
      else if (keywordLowers.some((keyword) => keyword.includes(token))) best = Math.max(best, 5)
      if (titleLower.includes(token)) best = Math.max(best, 6)
      if (enumLowers.some((value) => value === token || value.includes(token))) best = Math.max(best, 5)
      if (sectionLower.includes(token)) best = Math.max(best, 4)
      if (descLower.includes(token)) best = Math.max(best, 3)
      if (best > 0) {
        matchedTokens++
        score += best
      }
    }
    if (matchedTokens === 0) continue
    // Bonus when all meaningful query terms match so full matches outrank partial ones.
    if (matchedTokens === tokens.length) score += 10
    scored.push({ entry, score })
  }

  scored.sort((left, right) => right.score - left.score || left.entry.canonicalKey.localeCompare(right.entry.canonicalKey))
  return options.limit !== undefined ? scored.slice(0, options.limit) : scored
}

export type { AutomationSchedule }
