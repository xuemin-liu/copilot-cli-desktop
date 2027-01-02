import { automationSchedule, DEFAULT_AUTOMATION_SCHEDULE, type AutomationSchedule } from './automation-schedule.js'
import { DEFAULT_REVIEWER_LIMITS, reviewerLimits, type ReviewerLimits } from './reviewer-capacity.js'
import { DEFAULT_SCHEDULE_LIMITS, scheduleLimitsError, type ScheduleLimits } from './schedule-limits.js'
import { isDeepStrictEqual } from 'node:util'
import {
  LEGACY_WORKSPACE_DEFAULTS, assertWorkspaceChanges, changedWorkspaceFields, launchSettings, normalizeWorkspaceDefaults,
  resolveWorkspace, validWorkspaceFields, workspacePins, type WorkspaceDefaults, type WorkspacePins,
} from './workspace-defaults.js'
import { lstat, readFile } from 'node:fs/promises'
import { normalizeBrowserProfileId } from './browser-profile.js'
import { createHash } from 'node:crypto'
import { basename, resolve } from 'node:path'
import { writeFileAtomic, writeFileExclusive } from './atomic-file.js'
import { isPermissionPreset, type PermissionPreset } from './permission-presets.js'
import { isSessionPermissionMode } from './permission-modes.js'
import { isOtherCli, disabledCliList, type SessionCli, DEFAULT_REVIEWER_CLIS, type OtherCli } from './session-cli.js'
import { normalizeReviewerEntries, workspaceReviewerFields, type ReviewerEntry } from './reviewer-settings.js'
import { DEFAULT_TIERED_REVIEW, normalizeTieredReview, type TieredReviewSettings } from './tiered-review-settings.js'
import { normalizePerCliConfig, otherCliModelSelection } from './agent-cli-settings.js'
import { isSideChatOtherCli } from './side-chat.js'
import type { ResumeMode } from './resume-args.js'
import { DEFAULT_PROVIDER_CONFIG, normalizeProviderConfig, type CopilotProviderConfig } from './provider-config.js'
import { DEFAULT_SESSION_LAUNCH_CONFIG } from './session-launch.js'
import type { RestoredTab, WorkspaceProfile } from './types.js'
import { readWslLocation, wslKey, type WslLocation, type WorkspaceLocation } from './wsl-location.js'
import { savedWslWorktree } from './wsl-worktree-workspace.js'
import { checkoutTimeouts, DEFAULT_CHECKOUT_TIMEOUTS } from './checkout-timeouts.js'
import { DEFAULT_WORKTREE_TIMEOUT_MINUTES, normalizeWorktreeTimeoutMinutes } from './worktree-timeout.js'
import { DEFAULT_WORKTREE_CLEANUP, isWorktreeCleanupMode, type WorktreeCleanupMode } from './session-worktree-cleanup.js'
import {
  DEFAULT_MEETING_MAX_ROUNDS, DEFAULT_MEETING_ROUND_TIMEOUT_MINUTES, DEFAULT_MEETING_SEAT_TIMEOUTS,
  isMeetingSeatMinutes, normalizeMeetingMaxRounds, normalizeMeetingRoundTimeoutMinutes,
} from './meeting-settings.js'
import { DEFAULT_MINOR_DEFERRAL_ROUNDS, isMinorDeferralRounds } from './review-deferral.js'
import { DEFAULT_PR_REVIEW_ROUNDS, isPrReviewMaxRounds, DEFAULT_PR_REVIEWER_TIMEOUT_MINUTES, isPrReviewerTimeoutMinutes } from './pr-review-limit.js'
import { DEFAULT_PR_VERIFICATION, isPrVerificationMode, type PrVerificationMode } from './pr-verification.js'
import { readHistoryModel } from './wsl-history-model.js'
import { DEFAULT_MAX_SESSION_TABS, MAX_MAX_SESSION_TABS, normalizeMaxSessionTabs } from './session-tab-limit.js'
import type { CliUpdatePreferences } from './cli-update-preferences.js'
import { normalizeCatalogId } from './desktop-session-catalog.js'

export type ReopenShortcut = 't' | 'j' | 'off'
export function isReopenShortcut(value: unknown): value is ReopenShortcut {
  return value === 't' || value === 'j' || value === 'off'
}

export interface DesktopConfig extends CliUpdatePreferences, ReviewerLimits, AutomationSchedule {
  workspaceDefaultsVersion: 1
  workspaceDefaults: WorkspaceDefaults
  profiles: WorkspaceProfile[]
  /** Validated by the session catalog when used. Preserve newer or damaged archives on unrelated config writes. */
  sessionArchive?: unknown
  /** Transferred conversations and their forks can outlive the tab and archive. Never log their terminal redraws. */
  protectedSessionIds?: string[]
  /** Saved before Copilot creates a native copy whose ID we cannot know in advance. */
  pendingCopilotImports?: string[]
  activeProfileId: string | null
  lastRunVersion: string | null
  rollbackVersion: string | null
  closeBehavior: CloseBehavior
  trayEnabled: boolean
  notifications: boolean
  automaticUpdateChecks: boolean
  globalShortcutEnabled: boolean
  reopenShortcut: ReopenShortcut
  launchAtLogin: boolean
  browserProfile: BrowserProfileMode
  /** Whether a new session's browser uses the DevTools settings and Local Overrides every session shares, or its own. */
  browserOverrides: BrowserOverridesMode
  scheduleLimits: ScheduleLimits
  gitReadTimeoutSeconds: number
  gitFetchTimeoutSeconds: number
  worktreeTimeoutMinutes: number
  /** What happens to the worktree the desktop made for a session when its tab is closed. */
  worktreeCleanup: WorktreeCleanupMode
  /** A meeting between sessions pauses after this many rounds; the person may allow more. */
  meetingMaxRounds: number
  /** How long a meeting round waits for every reviewer's reply. */
  meetingRoundTimeoutMinutes: number
  meetingSeatJoinMinutes: number
  meetingSeatDeliveryMinutes: number
  /** After a meeting round's reviews are in, each reviewer reads the others' and answers them before the host sees all of it. */
  meetingDiscussion: boolean
  /** How many session tabs may be open at once; lowering it leaves tabs already open alone. */
  multipleDocuments: boolean
  maxSessionTabs: number
  /** Initial view of interactive sessions. Toolbar overrides live only for the open tab. */
  conversationOnly: boolean
  /** Lets a session that starts while this is on use desktop control, which the person still turns on per session (Windows only). */
  desktopControl: boolean
  /** A clicked path outside the session's workspace opens in a File tab too. Off: such paths are refused, as before. */
  openFilesOutsideWorkspace: boolean
  /** Snapshot a session's working folder at each turn, in the app's own data folder. Turning it off deletes the snapshots. */
  turnCheckpoints: boolean
  /** Default CLIs launched as temporary PR reviewers when a workspace has no override of its own. */
  reviewerEntries: ReviewerEntry[]
  /** Launch hidden temporary PR reviewer sessions with allow-all flags so background reviews do not block on prompts. */
  reviewerAllowAll: boolean
  prVerificationMode: PrVerificationMode
  prReviewRoundLimit: boolean
  prReviewMaxRounds: number
  prReviewerTimeoutMinutes: number
  /** Repeat a completed review when only the target branch advanced and the PR still merges cleanly. */
  rereviewOnTargetAdvance: boolean
  tieredReview: TieredReviewSettings
  /** From `minorFindingDeferralRounds` review rounds on, reviewers may record minor findings as follow-ups (off by default). */
  minorFindingDeferral: boolean
  minorFindingDeferralRounds: number
  /** Desktop session and reviewer launches only. Installed CLI metadata stays available. */
  disabledClis: SessionCli[]
  /** Automatically collect live CLI usage/quotas, color close-to-limit session titles, and show details in the session three-dot menu. */
  showCliUsage: boolean
  provider: CopilotProviderConfig
}

function tieredProfileFields(value: unknown): { tieredReview?: TieredReviewSettings } {
  const tieredReview = normalizeTieredReview(value)
  return tieredReview ? { tieredReview } : {}
}

export type DesktopPreferences = CliUpdatePreferences & ReviewerLimits & AutomationSchedule & Pick<
  DesktopConfig,
  'meetingSeatJoinMinutes' | 'meetingSeatDeliveryMinutes' |
  'prVerificationMode' | 'rereviewOnTargetAdvance' |
  'scheduleLimits' |
  'closeBehavior' | 'trayEnabled' | 'notifications' | 'automaticUpdateChecks' | 'globalShortcutEnabled' | 'reopenShortcut' | 'browserProfile' | 'browserOverrides' | 'worktreeTimeoutMinutes' | 'gitReadTimeoutSeconds' | 'gitFetchTimeoutSeconds' | 'worktreeCleanup' | 'meetingMaxRounds' | 'meetingRoundTimeoutMinutes' | 'meetingDiscussion' | 'multipleDocuments' | 'maxSessionTabs' | 'conversationOnly' | 'desktopControl' | 'openFilesOutsideWorkspace' | 'turnCheckpoints' | 'reviewerEntries' | 'reviewerAllowAll' | 'prReviewRoundLimit' | 'prReviewMaxRounds' | 'prReviewerTimeoutMinutes' | 'minorFindingDeferral' | 'minorFindingDeferralRounds' | 'disabledClis' | 'showCliUsage'
>

export function sameReviewerEntries(left: readonly ReviewerEntry[], right: readonly ReviewerEntry[]): boolean {
  return left.length === right.length && left.every((entry, index) => {
    const other = right[index]!
    return entry.id === other.id && entry.cli === other.cli && entry.model === other.model && entry.reasoningEffort === other.reasoningEffort
  })
}

function samePrefValue(a: unknown, b: unknown): boolean {
  return Array.isArray(a) && Array.isArray(b)
    ? a.length === b.length && a.every((item, index) => item === b[index])
    : a === b
}

/**
 * What to put back when saving a preference change fails: each value the change set returns to what it was
 * before, unless another change has replaced it since, so a failed save never undoes a newer one.
 */
export function preferenceRollback(
  before: DesktopPreferences,
  applied: DesktopPreferences,
  current: DesktopPreferences,
): Partial<DesktopPreferences> {
  const rollback: Partial<DesktopPreferences> = {}
  for (const key of Object.keys(before) as Array<keyof DesktopPreferences>) {
    if (key === 'scheduleLimits') {
      if (!isDeepStrictEqual(before[key], applied[key]) && isDeepStrictEqual(current[key], applied[key])) {
        rollback.scheduleLimits = { ...before[key] }
      }
      continue
    }
    if (key === 'reviewerEntries') {
      if (!sameReviewerEntries(before.reviewerEntries, applied.reviewerEntries) && sameReviewerEntries(current.reviewerEntries, applied.reviewerEntries)) {
        rollback.reviewerEntries = before.reviewerEntries.map((entry) => ({ ...entry }))
      }
      continue
    }
    if (!samePrefValue(before[key], applied[key]) && samePrefValue(current[key], applied[key])) {
      Object.assign(rollback, { [key]: Array.isArray(before[key]) ? [...before[key]] : before[key] })
    }
  }
  return rollback
}

/**
 * Chains a config write after the ones already queued. `write` should copy the config when it runs, not
 * when it is queued, and `onFailure` runs before the next write starts: together a failed change is
 * undone before any later write copies the config, so a later successful write cannot save it after all.
 */
export function queueConfigWrite(
  queue: Promise<void>,
  write: () => Promise<void>,
  onFailure?: () => void,
): { operation: Promise<void>; queue: Promise<void> } {
  const operation = queue.then(write)
  // The second catch keeps the queue usable if undoing the change throws.
  return { operation, queue: operation.catch(() => onFailure?.()).catch(() => {}) }
}

export const CLOSE_BEHAVIORS = ['ask', 'tray', 'quit'] as const
export type CloseBehavior = (typeof CLOSE_BEHAVIORS)[number]

export function isCloseBehavior(value: unknown): value is CloseBehavior {
  return CLOSE_BEHAVIORS.includes(value as CloseBehavior)
}

/** Whether each session's browser has its own cookies and storage, or every session shares one profile like Chrome. */
export const BROWSER_PROFILE_MODES = ['separate', 'shared'] as const
export type BrowserProfileMode = (typeof BROWSER_PROFILE_MODES)[number]

export function isBrowserProfileMode(value: unknown): value is BrowserProfileMode {
  return BROWSER_PROFILE_MODES.includes(value as BrowserProfileMode)
}

export const BROWSER_OVERRIDES_MODES = ['shared', 'private'] as const
export type BrowserOverridesMode = (typeof BROWSER_OVERRIDES_MODES)[number]

export function isBrowserOverridesMode(value: unknown): value is BrowserOverridesMode {
  return BROWSER_OVERRIDES_MODES.includes(value as BrowserOverridesMode)
}

export const DEFAULT_DESKTOP_CONFIG: DesktopConfig = {
  workspaceDefaultsVersion: 1,
  workspaceDefaults: structuredClone(LEGACY_WORKSPACE_DEFAULTS),
  profiles: [],
  activeProfileId: null,
  lastRunVersion: null,
  rollbackVersion: null,
  closeBehavior: 'ask',
  trayEnabled: true,
  notifications: true,
  automaticUpdateChecks: true,
  allowClaudeAutoUpdate: true,
  allowAntigravityAutoUpdate: true,
  autoUpdateCodex: false,
  globalShortcutEnabled: false,
  reopenShortcut: 't',
  launchAtLogin: false,
  browserProfile: 'separate',
  browserOverrides: 'shared',
  ...DEFAULT_AUTOMATION_SCHEDULE,
  ...DEFAULT_CHECKOUT_TIMEOUTS,
  scheduleLimits: { ...DEFAULT_SCHEDULE_LIMITS },
  worktreeTimeoutMinutes: DEFAULT_WORKTREE_TIMEOUT_MINUTES,
  worktreeCleanup: DEFAULT_WORKTREE_CLEANUP,
  meetingMaxRounds: DEFAULT_MEETING_MAX_ROUNDS,
  meetingRoundTimeoutMinutes: DEFAULT_MEETING_ROUND_TIMEOUT_MINUTES,
  ...DEFAULT_MEETING_SEAT_TIMEOUTS,
  meetingDiscussion: false,
  multipleDocuments: false,
  maxSessionTabs: DEFAULT_MAX_SESSION_TABS,
  desktopControl: false,
  openFilesOutsideWorkspace: false,
  conversationOnly: false,
  turnCheckpoints: true,
  ...DEFAULT_REVIEWER_LIMITS,
  reviewerEntries: normalizeReviewerEntries(undefined, undefined, DEFAULT_REVIEWER_CLIS),
  reviewerAllowAll: true,
  prReviewRoundLimit: true,
  prVerificationMode: DEFAULT_PR_VERIFICATION,
  prReviewMaxRounds: DEFAULT_PR_REVIEW_ROUNDS,
  prReviewerTimeoutMinutes: DEFAULT_PR_REVIEWER_TIMEOUT_MINUTES,
  rereviewOnTargetAdvance: false,
  tieredReview: DEFAULT_TIERED_REVIEW,
  minorFindingDeferral: false,
  minorFindingDeferralRounds: DEFAULT_MINOR_DEFERRAL_ROUNDS,
  disabledClis: [],
  showCliUsage: true,
  provider: { ...DEFAULT_PROVIDER_CONFIG },
}

export const MAX_PROFILES = 20
// A workspace may hold every tab the highest session limit allows.
const MAX_RESTORED_TABS = MAX_MAX_SESSION_TABS

export function workspaceProfileId(path: string | WslLocation): string {
  return createHash('sha256').update(profilePathKey(path)).digest('hex').slice(0, 16)
}

/** One spelling of a workspace folder for telling profiles apart, the way profile ids have always compared folders. */
export function profilePathKey(path: string | WslLocation): string {
  return typeof path === 'string' ? resolve(path).toLowerCase() : wslKey(path)
}

const STORED_PROFILE_ID = /^[0-9a-f]{16}$/

/**
 * A profile's id is made from its folder when the profile is created, and kept when the folder is later repaired, so
 * everything keyed by the id (its tabs, browser partitions, tools) stays with it. A folder whose own id is already
 * taken (by a profile repaired away from that folder) gets the next free id derived from it.
 */
export function newWorkspaceProfileId(path: string | WslLocation, taken: ReadonlySet<string>): string {
  let id = workspaceProfileId(path)
  for (let n = 1; taken.has(id); n += 1) {
    id = createHash('sha256').update(`${profilePathKey(path)}\n${n}`).digest('hex').slice(0, 16)
  }
  return id
}

function profileLocation(folder: string | WslLocation): WorkspaceLocation {
  return typeof folder === 'string' ? { path: resolve(folder) } : { path: null, wsl: folder }
}

function profileName(folder: string | WslLocation): string {
  return typeof folder === 'string' ? basename(folder) || folder : folder.root.split('/').at(-1) || folder.name
}

export function createWorkspaceProfile(path: string, permissionPreset?: PermissionPreset,
  defaultResumeMode?: ResumeMode, takenIds?: ReadonlySet<string>): WorkspaceProfile & { path: string }
export function createWorkspaceProfile(path: string | WslLocation, permissionPreset?: PermissionPreset,
  defaultResumeMode?: ResumeMode, takenIds?: ReadonlySet<string>): WorkspaceProfile
export function createWorkspaceProfile(
  path: string | WslLocation,
  permissionPreset: PermissionPreset = 'default',
  defaultResumeMode: ResumeMode = 'auto-resume',
  takenIds: ReadonlySet<string> = new Set(),
): WorkspaceProfile {
  const normalized = typeof path === 'string' ? resolve(path) : path
  return {
    id: newWorkspaceProfileId(normalized, takenIds),
    name: profileName(normalized),
    ...profileLocation(normalized),
    permissionPreset,
    defaultResumeMode,
    overriddenFields: changedWorkspaceFields({ permissionPreset, defaultResumeMode, launch: DEFAULT_SESSION_LAUNCH_CONFIG }, LEGACY_WORKSPACE_DEFAULTS),
    launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG },
    tabs: [],
  }
}

const WORKSPACES_IN_USE = `All ${MAX_PROFILES} workspaces are in use: each has a session, a saved session or open tools. Remove one you no longer need before adding another.`

/**
 * Why one more project workspace cannot be added, or null when it can: there is room, or a workspace nothing uses can
 * make room. For asking before work that ends by adding one, with the same rule as `activateWorkspaceProfile`.
 */
export function workspaceRoomProblem(config: Pick<DesktopConfig, 'profiles'>, protectedProfileIds: ReadonlySet<string>): string | null {
  return config.profiles.length < MAX_PROFILES || config.profiles.some((profile) => !protectedProfileIds.has(profile.id)) ? null : WORKSPACES_IN_USE
}

export function activateWorkspaceProfile(
  config: DesktopConfig,
  path: string | WslLocation,
  protectedProfileIds: ReadonlySet<string> = new Set(),
  options: { general?: boolean; manualSessionStart?: boolean; onEvicted?: ((profile: WorkspaceProfile) => void) | undefined } = {},
): WorkspaceProfile {
  const normalized = typeof path === 'string' ? resolve(path) : path
  // The folder finds the profile: a repaired profile keeps the id of the folder it was created for.
  const existing = config.profiles.find((profile) => profilePathKey(profile.wsl ?? profile.path) === profilePathKey(normalized))
  // An explicitly opened distribution may have a new name but the same registration.
  if (existing?.wsl && typeof normalized !== 'string') existing.wsl = normalized
  const profile: WorkspaceProfile = existing ?? {
    ...createWorkspaceProfile(normalized, 'default', 'auto-resume', new Set(config.profiles.map((candidate) => candidate.id))),
    ...structuredClone(config.workspaceDefaults),
    useDesktopDefaults: true,
    ...(options.general ? { general: true } : {}),
    ...(options.manualSessionStart ? { manualSessionStart: true } : {}),
  }
  const ordered = [profile, ...config.profiles.filter((candidate) => candidate.id !== profile.id)]
  if (ordered.length > MAX_PROFILES) {
    const evictable = (candidate: WorkspaceProfile, index: number): boolean => index > 0 && !protectedProfileIds.has(candidate.id)
    // Quick investigations must not push a project out: general workspaces go first, and a new one can only replace another.
    let evictionIndex = ordered.findLastIndex((candidate, index) => candidate.general === true && evictable(candidate, index))
    if (evictionIndex < 0 && !profile.general) evictionIndex = ordered.findLastIndex(evictable)
    if (evictionIndex < 0) {
      throw new Error(profile.general
        ? `All ${MAX_PROFILES} workspaces are projects or are in use. Remove one before adding a general workspace.`
        : WORKSPACES_IN_USE)
    }
    const [evicted] = ordered.splice(evictionIndex, 1)
    if (evicted) options.onEvicted?.(evicted)
  }
  config.profiles = ordered
  config.activeProfileId = profile.id
  return profile
}

export interface RemovedWorkspaceProfile {
  profile: WorkspaceProfile
  index: number
  previousActiveId: string | null
  activeIdAfterRemoval: string | null
}

/**
 * Forgets a workspace; its folder and Copilot's own session history are left alone. When it was the
 * active workspace, `nextActiveId` (or else the first remaining one) becomes active.
 */
export function removeWorkspaceProfile(
  config: DesktopConfig,
  profileId: string,
  nextActiveId: string | null = null,
): RemovedWorkspaceProfile {
  const index = config.profiles.findIndex((profile) => profile.id === profileId)
  const profile = config.profiles[index]
  if (!profile) throw new Error('The selected workspace profile no longer exists')
  const previousActiveId = config.activeProfileId
  config.profiles = config.profiles.filter((candidate) => candidate.id !== profileId)
  if (previousActiveId === profileId) {
    config.activeProfileId = config.profiles.some((candidate) => candidate.id === nextActiveId)
      ? nextActiveId
      : config.profiles[0]?.id ?? null
  }
  return { profile, index, previousActiveId, activeIdAfterRemoval: config.activeProfileId }
}

/** Undoes removeWorkspaceProfile after its save failed, unless the workspace was added back since. */
export function restoreWorkspaceProfile(config: DesktopConfig, removed: RemovedWorkspaceProfile): void {
  if (config.profiles.some((candidate) => candidate.id === removed.profile.id)) return
  const profiles = [...config.profiles]
  profiles.splice(Math.min(removed.index, profiles.length), 0, removed.profile)
  config.profiles = profiles
  // Make it active again only if nothing has changed the active workspace since.
  if (removed.previousActiveId === removed.profile.id && config.activeProfileId === removed.activeIdAfterRemoval) {
    config.activeProfileId = removed.profile.id
  }
}

export function activeWorkspaceProfile(config: DesktopConfig): WorkspaceProfile | null {
  return config.profiles.find((profile) => profile.id === config.activeProfileId) ?? null
}

export function recordDesktopVersion(config: DesktopConfig, currentVersion: string): boolean {
  if (config.lastRunVersion === currentVersion) return false
  if (config.lastRunVersion) config.rollbackVersion = config.lastRunVersion
  config.lastRunVersion = currentVersion
  return true
}

function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** A restored non-Copilot tab keeps its CLI and, when it had a saved permission/model snapshot, that snapshot. */
function otherCliTabFields(cli: OtherCli, config: unknown): Pick<RestoredTab, 'cli' | 'otherCliConfig'> {
  const otherCliConfig = normalizePerCliConfig(cli, config)
  return { cli, ...(Object.keys(otherCliConfig).length > 0 ? { otherCliConfig } : {}) }
}

/** `wslRoot`: the Linux folder of the WSL workspace the tabs belong to. Only such a tab can name a Linux worktree. */
export function readRestoredTabs(value: unknown, wslRoot?: string): RestoredTab[] {
  if (!Array.isArray(value)) return []
  const tabs: RestoredTab[] = []
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue
    const tab = candidate as Record<string, unknown>
    if (typeof tab.title !== 'string' || tab.title.length === 0 || tab.title.length > 200) continue
    const lastSessionId = typeof tab.lastSessionId === 'string' && tab.lastSessionId.length > 0
      ? tab.lastSessionId
      : null
    const browserProfileId = normalizeBrowserProfileId(tab.browserProfileId)
    const sideParentBrowserProfileId = normalizeBrowserProfileId(tab.sideParentBrowserProfileId)
    const catalogId = normalizeCatalogId(tab.catalogId)
    const sideChat = tab.sideChat === true
    // A side chat of a CLI that cannot run one restricted is left out: restored as a regular tab it would get that
    // CLI's full permissions. One that can keeps only its model and effort, never approval or sandbox settings.
    if (sideChat && isOtherCli(tab.cli) && !isSideChatOtherCli(tab.cli)) continue
    const cliFields: Pick<RestoredTab, 'cli' | 'otherCliConfig'> = isOtherCli(tab.cli) ? otherCliTabFields(tab.cli, tab.otherCliConfig) : {}
    const wslWorktree = wslRoot === undefined ? null : savedWslWorktree(tab.wslWorktree, wslRoot)
    if (sideChat && cliFields.otherCliConfig) {
      const selection = otherCliModelSelection(cliFields.otherCliConfig)
      if (selection) cliFields.otherCliConfig = selection
      else delete cliFields.otherCliConfig
    }
    tabs.push({
      title: tab.title,
      lastSessionId,
      ...(tab.switched === true ? { switched: true as const } : {}),
      ...(tab.unverifiedDiscovery === true ? { unverifiedDiscovery: true as const } : {}),
      ...(catalogId ? { catalogId } : {}),
      ...(typeof tab.lastActivityAt === 'number' && Number.isFinite(new Date(tab.lastActivityAt).getTime()) && tab.lastActivityAt > 0
        ? { lastActivityAt: tab.lastActivityAt } : {}),
      ...cliFields,
      ...(browserProfileId ? { browserProfileId } : {}),
      ...(isPermissionPreset(tab.sessionPermissionPreset)
        ? { sessionPermissionPreset: tab.sessionPermissionPreset }
        : {}),
      ...(lastSessionId && tab.sideChat !== true && isSessionPermissionMode(tab.sessionPermissionMode)
        ? { sessionPermissionMode: tab.sessionPermissionMode }
        : {}),
      ...(typeof tab.autoTitle === 'boolean' ? { autoTitle: tab.autoTitle } : {}),
      ...(tab.renamePending === true ? { renamePending: true as const } : {}),
      ...((!isOtherCli(tab.cli) || sideChat) && tab.withholdAutoStart === true ? { withholdAutoStart: true as const } : {}),
      ...(!isOtherCli(tab.cli) && tab.moveOnResume === true ? { moveOnResume: true as const } : {}),
      ...(typeof tab.launchWorktree === 'boolean' ? { launchWorktree: tab.launchWorktree } : {}),
      ...(typeof tab.launchWorktreePath === 'string' && tab.launchWorktreePath.length > 0 && tab.launchWorktreePath.length <= 4_096
        ? {
          launchWorktreePath: tab.launchWorktreePath,
          ...((cliFields.cli || (tab.cli === undefined && tab.launchWorktree === false)) && !sideChat && tab.ownsLaunchWorktree === true ? { ownsLaunchWorktree: true as const, ...(typeof tab.issueDelivery==='boolean' ? { issueDelivery: tab.issueDelivery } : {}) } : {}),
        } : {}),
      ...(wslWorktree ? { wslWorktree, ...(tab.issueDelivery === true && !sideChat ? { issueDelivery: true } : {}) } : {}),
      ...(wslWorktree && !sideChat && !tab.invalidWslWorktree && typeof tab.wslWorktreeOwner === 'string'
        && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(tab.wslWorktreeOwner) ? { wslWorktreeOwner: tab.wslWorktreeOwner } : {}),
      ...(wslRoot !== undefined && tab.requireStoredWslSession === true ? { requireStoredWslSession: true as const } : {}),
      // Keep invalid metadata distinct from a session started in the workspace itself.
      ...(wslRoot !== undefined && (tab.invalidWslWorktree || (tab.wslWorktree !== undefined && !wslWorktree))
        ? { invalidWslWorktree: true as const } : {}),
      ...(tab.privateOverrides === true ? { privateOverrides: true as const } : {}),
      ...(tab.userInteractive === true && !sideChat && tab.issueDelivery !== true ? { userInteractive: true as const } : {}),
      ...(tab.active === true ? { active: true as const } : {}),
      ...(sideChat ? {
        sideChat: true as const,
        ...(typeof tab.sideParentSessionId === 'string' && tab.sideParentSessionId.length <= 128
          ? { sideParentSessionId: tab.sideParentSessionId } : {}),
        ...(sideParentBrowserProfileId ? { sideParentBrowserProfileId } : {}),
        ...(typeof tab.sideForkSourceId === 'string' && tab.sideForkSourceId.length <= 128
          ? { sideForkSourceId: tab.sideForkSourceId } : {}),
      } : {}),
    })
    if (tabs.length >= MAX_RESTORED_TABS) break
  }
  return tabs
}

export interface DesktopConfigReadSnapshot {
  rawBytes: Buffer | null
  raw: string | null
  config: DesktopConfig
  migrations: string[]
  unparseable: boolean
  upgradeWorkspaceDefaults?: true
  readOnlyReason?: string
}

export async function readDesktopConfigSnapshot(filename: string): Promise<DesktopConfigReadSnapshot> {
  const migrations: string[] = []
  let rawBytes: Buffer | null = null
  try {
    rawBytes = await readFile(filename)
  } catch (error) {
    if (!isMissingPath(error)) throw error
    return { rawBytes: null, raw: null, config: normalizeDesktopConfig(null), migrations, unparseable: false }
  }
  const raw = rawBytes.toString('utf8')
  let parsed: unknown
  try {
    // Editors such as Notepad prepend a UTF-8 BOM, which JSON.parse rejects.
    parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as unknown
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return { rawBytes, raw, config: normalizeDesktopConfig(null), migrations, unparseable: true }
  }
  const config = normalizeDesktopConfig(parsed, (message) => { migrations.push(message) })
  const readOnlyReason = workspaceConfigProblem(parsed, config)
  const upgrade = !readOnlyReason && !Object.hasOwn(parsed as object, 'workspaceDefaultsVersion')
  if (upgrade) migrations.push('Migrating workspace launch settings to Desktop defaults.')
  return {
    rawBytes,
    raw,
    config,
    ...(upgrade ? { upgradeWorkspaceDefaults: true } : {}),
    ...(readOnlyReason ? { readOnlyReason } : {}),
    migrations,
    unparseable: false,
  }
}

export async function readDesktopConfig(
  filename: string,
  reportMigration?: (message: string) => void,
  reportUnparseable?: () => void,
): Promise<DesktopConfig> {
  const snapshot = await readDesktopConfigSnapshot(filename)
  if (snapshot.unparseable) reportUnparseable?.()
  for (const message of snapshot.migrations) reportMigration?.(message)
  return snapshot.config
}

function readInactivePins(raw: unknown): WorkspacePins | undefined {
  if (raw === undefined) return undefined
  try { assertWorkspaceChanges(raw, false) }
  catch { return undefined }
  const saved = resolveWorkspace(LEGACY_WORKSPACE_DEFAULTS, LEGACY_WORKSPACE_DEFAULTS, raw)
  const canonical = workspacePins({ ...normalizeWorkspaceDefaults(saved), overriddenFields: saved.overriddenFields })
  return isDeepStrictEqual(raw, canonical) ? canonical : undefined
}

/** Shared, side-effect-free normalization for startup and migration previews. */
export function normalizeDesktopConfig(parsed: unknown, reportMigration?: (message: string) => void): DesktopConfig {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return structuredClone(DEFAULT_DESKTOP_CONFIG)
  }
  const value = parsed as Record<string, unknown>
  const workspaceDefaults = value.workspaceDefaultsVersion === 1
    ? normalizeWorkspaceDefaults(value.workspaceDefaults) : structuredClone(LEGACY_WORKSPACE_DEFAULTS)
  const profiles: WorkspaceProfile[] = []
  const catalogIds = new Set<string>()
  if (Array.isArray(value.profiles)) {
    for (const candidate of value.profiles) {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue
      const profile = candidate as Record<string, unknown>
      // A profile can legitimately point at a temporarily disconnected drive
      // or network share. Keep syntactically valid paths and let the launcher
      // surface availability when the user next activates the profile.
      // An older version skips a null path and refuses to overwrite the inconsistent file. Never let it
      // reinterpret a Linux root as a Windows directory, even when a profile is malformed.
      const normalized = profile.path === null ? readWslLocation(profile.wsl)
        : profile.wsl === undefined && typeof profile.path === 'string' && profile.path.trim() ? resolve(profile.path) : null
      if (!normalized || (typeof normalized !== 'string' && profile.general === true)) continue
      if (profiles.some((entry) => profilePathKey(entry.wsl ?? entry.path) === profilePathKey(normalized))) continue
      // A repaired profile keeps the id it was created with; older files and malformed or repeated ids get one from the folder.
      const taken = new Set(profiles.map((entry) => entry.id))
      const id = typeof profile.id === 'string' && STORED_PROFILE_ID.test(profile.id) && !taken.has(profile.id)
        ? profile.id
        : newWorkspaceProfileId(normalized, taken)
      const tabs = readRestoredTabs(profile.tabs, typeof normalized === 'string' ? undefined : normalized.root)
      for (const tab of tabs) {
        if (!tab.catalogId) continue
        if (catalogIds.has(tab.catalogId)) delete tab.catalogId
        else catalogIds.add(tab.catalogId)
      }
      const concrete = normalizeWorkspaceDefaults(profile)
      const inactive = readInactivePins(profile.inactiveLaunchPins)
      const history = readHistoryModel(profile.wslHistoryModel, typeof normalized === 'string' ? undefined : normalized)
      profiles.push({
        ...concrete,
        ...(typeof profile.useDesktopDefaults === 'boolean' ? { useDesktopDefaults: profile.useDesktopDefaults } : {}),
        ...(inactive ? { inactiveLaunchPins: inactive } : {}),
        overriddenFields: value.workspaceDefaultsVersion === undefined
          ? changedWorkspaceFields(concrete, LEGACY_WORKSPACE_DEFAULTS)
          : validWorkspaceFields(profile.overriddenFields) ? [...profile.overriddenFields] : [],
        id,
        name: typeof profile.name === 'string' && profile.name.trim().length > 0
          ? profile.name.trim().slice(0, 100)
          : profileName(normalized),
        ...profileLocation(normalized),
        ...(history ? { wslHistoryModel: history } : {}),
        ...workspaceReviewerFields(profile),
        ...(profile.general !== true && isPrVerificationMode(profile.prVerificationMode) ? { prVerificationMode: profile.prVerificationMode } : {}),
        ...tieredProfileFields(profile.tieredReview),
        tabs,
        ...(profile.manualSessionStart === true ? { manualSessionStart: true } : {}),
        ...(profile.general === true ? { general: true as const } : {}),
      })
      if (profiles.length >= MAX_PROFILES) break
    }
  }
  const requestedActiveId = typeof value.activeProfileId === 'string' ? value.activeProfileId : null
  const activeProfile = profiles.find((profile) => profile.id === requestedActiveId) ?? profiles[0] ?? null
  return {
    workspaceDefaultsVersion: 1,
    workspaceDefaults,
    profiles,
    ...(Object.hasOwn(value, 'sessionArchive') ? { sessionArchive: value.sessionArchive } : {}),
    ...(Array.isArray(value.protectedSessionIds) ? { protectedSessionIds: value.protectedSessionIds.filter(
      (id): id is string => typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id)) } : {}),
    ...(Array.isArray(value.pendingCopilotImports) ? { pendingCopilotImports: value.pendingCopilotImports.filter(
      (id): id is string => typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id)) } : {}),
    activeProfileId: activeProfile?.id ?? null,
    lastRunVersion: typeof value.lastRunVersion === 'string' && /^[0-9A-Za-z.+-]{1,50}$/.test(value.lastRunVersion)
      ? value.lastRunVersion
      : null,
    rollbackVersion: typeof value.rollbackVersion === 'string' && /^[0-9A-Za-z.+-]{1,50}$/.test(value.rollbackVersion)
      ? value.rollbackVersion
      : null,
    closeBehavior: isCloseBehavior(value.closeBehavior)
      ? value.closeBehavior
      // Older releases stored only closeToTray. Preserve an explicit exit
      // preference, but migrate background closing to the new prompt so an
      // overflow-hidden Windows tray icon cannot make the app appear lost.
      : value.closeToTray === false ? 'quit' : 'ask',
    trayEnabled: typeof value.trayEnabled === 'boolean' ? value.trayEnabled : true,
    notifications: typeof value.notifications === 'boolean' ? value.notifications : true,
    automaticUpdateChecks: typeof value.automaticUpdateChecks === 'boolean' ? value.automaticUpdateChecks : true,
    allowClaudeAutoUpdate: value.allowClaudeAutoUpdate !== false,
    allowAntigravityAutoUpdate: value.allowAntigravityAutoUpdate !== false,
    autoUpdateCodex: value.autoUpdateCodex === true,
    reopenShortcut: isReopenShortcut(value.reopenShortcut) ? value.reopenShortcut : 't',
    globalShortcutEnabled: typeof value.globalShortcutEnabled === 'boolean' ? value.globalShortcutEnabled : false,
    launchAtLogin: typeof value.launchAtLogin === 'boolean' ? value.launchAtLogin : false,
    browserProfile: isBrowserProfileMode(value.browserProfile) ? value.browserProfile : 'separate',
    browserOverrides: isBrowserOverridesMode(value.browserOverrides) ? value.browserOverrides : 'shared',
    ...automationSchedule(value),
    ...checkoutTimeouts(value),
    scheduleLimits: { ...(scheduleLimitsError(value.scheduleLimits) ? DEFAULT_SCHEDULE_LIMITS : value.scheduleLimits as ScheduleLimits) },
    worktreeTimeoutMinutes: normalizeWorktreeTimeoutMinutes(value.worktreeTimeoutMinutes),
    worktreeCleanup: isWorktreeCleanupMode(value.worktreeCleanup) ? value.worktreeCleanup : DEFAULT_WORKTREE_CLEANUP,
    meetingMaxRounds: normalizeMeetingMaxRounds(value.meetingMaxRounds),
    meetingRoundTimeoutMinutes: normalizeMeetingRoundTimeoutMinutes(value.meetingRoundTimeoutMinutes),
    meetingSeatJoinMinutes: isMeetingSeatMinutes(value.meetingSeatJoinMinutes)
      ? value.meetingSeatJoinMinutes : DEFAULT_MEETING_SEAT_TIMEOUTS.meetingSeatJoinMinutes,
    meetingSeatDeliveryMinutes: isMeetingSeatMinutes(value.meetingSeatDeliveryMinutes)
      ? value.meetingSeatDeliveryMinutes : DEFAULT_MEETING_SEAT_TIMEOUTS.meetingSeatDeliveryMinutes,
    meetingDiscussion: value.meetingDiscussion === true,
    multipleDocuments: value.multipleDocuments === true,
    maxSessionTabs: normalizeMaxSessionTabs(value.maxSessionTabs),
    desktopControl: value.desktopControl === true,
    openFilesOutsideWorkspace: value.openFilesOutsideWorkspace === true,
    conversationOnly: value.conversationOnly === true,
    turnCheckpoints: value.turnCheckpoints !== false,
    ...reviewerLimits(value),
    reviewerEntries: normalizeReviewerEntries(value.reviewerEntries, value.reviewerClis, DEFAULT_REVIEWER_CLIS),
    minorFindingDeferral: value.minorFindingDeferral === true,
    minorFindingDeferralRounds: isMinorDeferralRounds(value.minorFindingDeferralRounds) ? value.minorFindingDeferralRounds : DEFAULT_MINOR_DEFERRAL_ROUNDS,
    reviewerAllowAll: value.reviewerAllowAll !== false,
    prReviewRoundLimit: value.prReviewRoundLimit !== false,
    rereviewOnTargetAdvance: value.rereviewOnTargetAdvance === true,
    prVerificationMode: isPrVerificationMode(value.prVerificationMode) ? value.prVerificationMode : DEFAULT_PR_VERIFICATION,
    prReviewerTimeoutMinutes: isPrReviewerTimeoutMinutes(value.prReviewerTimeoutMinutes)
      ? value.prReviewerTimeoutMinutes : DEFAULT_PR_REVIEWER_TIMEOUT_MINUTES,
    prReviewMaxRounds: isPrReviewMaxRounds(value.prReviewMaxRounds) ? value.prReviewMaxRounds : DEFAULT_PR_REVIEW_ROUNDS,
    tieredReview: normalizeTieredReview(value.tieredReview) ?? DEFAULT_TIERED_REVIEW,
    disabledClis: disabledCliList(value.disabledClis),
    showCliUsage: value.showCliUsage !== false,
    provider: normalizeProviderConfig(value.provider, reportMigration),
  }
}

/** Never let damaged metadata replace a concrete permission with a more permissive default. */
export function workspaceConfigProblem(raw: unknown, config: DesktopConfig): string | undefined {
  const invalid = 'Desktop settings are inconsistent. Restore desktop.json or open it with a compatible version.'
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid
  const data = raw as Record<string, unknown>
  const legacy = !Object.hasOwn(data, 'workspaceDefaultsVersion')
  if (!legacy && data.workspaceDefaultsVersion !== 1) return 'These settings require a newer version of Desktop.'
  if (data.profiles !== undefined && !Array.isArray(data.profiles)) return invalid
  const originals = data.profiles ?? []
  if (legacy) {
    // Old versions ignored blank, duplicate and excess profiles. Preserve those repairs and
    // check only the retained, normalized settings below. A partial versioned file is unsafe.
    if (Object.hasOwn(data, 'workspaceDefaults') || originals.some(entry =>
      entry && typeof entry === 'object' && ['overriddenFields', 'useDesktopDefaults', 'inactiveLaunchPins'].some(key => Object.hasOwn(entry, key)))) return invalid
  } else {
    if (!isDeepStrictEqual(data.workspaceDefaults, config.workspaceDefaults) || originals.length !== config.profiles.length) return invalid
    for (const [index, profile] of config.profiles.entries()) {
      // Equal lengths mean normalization kept every entry in order.
      const original = originals[index] as WorkspaceProfile
      if (original.useDesktopDefaults !== profile.useDesktopDefaults
        || (profile.useDesktopDefaults && profile.overriddenFields?.length)
        || (original.inactiveLaunchPins !== undefined && (!profile.useDesktopDefaults || !profile.inactiveLaunchPins))) return invalid
      if (!validWorkspaceFields(original.overriddenFields) || !isDeepStrictEqual(launchSettings(original), launchSettings(profile))) return invalid
    }
  }
  for (const profile of config.profiles) {
    const effective = resolveWorkspace(config.workspaceDefaults, profile)
    if (changedWorkspaceFields(profile, effective).length) return invalid
  }
  return undefined
}

export class WorkspaceSourceChangedError extends Error {}

/** Keep previous upgrades for manual recovery. A partial copy or a downgrade never consumes the only name. */
export async function backupWorkspaceSettings(filename: string, bytes: Buffer): Promise<string> {
  const prefix = filename + '.pre-defaults-' + createHash('sha256').update(bytes).digest('hex').slice(0, 16)
  for (let suffix = 0; suffix < 100; suffix++) {
    const backup = suffix ? prefix + '-' + suffix : prefix
    try {
      await writeFileExclusive(backup, bytes)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    // Never rely on a link back to the file we're about to replace.
    const metadata = await lstat(backup)
    if (metadata.isFile() && metadata.size === bytes.length && (await readFile(backup)).equals(bytes)) return backup
  }
  throw new Error('Could not verify the workspace settings backup')
}

export async function writeDesktopConfig(filename: string, config: DesktopConfig, upgradeSource?: Buffer): Promise<void> {
  if (upgradeSource) await backupWorkspaceSettings(filename, upgradeSource)
  await writeFileAtomic(filename, `${JSON.stringify(config, null, 2)}\n`, 0o600, upgradeSource && (async () => {
    const current = await readFile(filename).catch(error => {
      if (isMissingPath(error)) return null
      throw error
    })
    if (!current?.equals(upgradeSource)) throw new WorkspaceSourceChangedError('Settings changed while upgrading. Reload the latest settings.')
  }))
}

export async function writeDesktopConfigExclusive(filename: string, config: DesktopConfig): Promise<void> {
  await writeFileExclusive(filename, `${JSON.stringify(config, null, 2)}\n`)
}
