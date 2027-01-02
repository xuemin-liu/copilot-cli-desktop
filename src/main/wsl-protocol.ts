import type { ReviewerOverrides } from './reviewer-settings.js'
import type { HistoryAction, HistoryModelReply, WslHistoryModel } from './wsl-history-model.js'
import type { DeliveryTarget } from './deliver-pr.js'
import { normalizeMeetingRoundTimeoutMinutes } from './meeting-settings.js'
import type { TerminalPullDiscovery, TerminalPullPage, TerminalPullPreview } from './terminal-pr-preview-types.js'
import type { ForgePullEvidenceSnapshot } from './pr-forge-evidence.js'
import type { PrVerificationMode } from './pr-verification.js'
import type { LocalReview } from '../../resources/pr-workflows/local-review-snapshot.mjs'
import { MAX_MAX_SESSION_TABS } from './session-tab-limit.js'
import { validLinuxRoot, type WslDirectory } from './wsl-location.js'
import type { FileEmailBytes, FileViewResult, OpenFileResult } from './file-view.js'
import type { WorkspaceFolderListing } from './workspace-folder.js'
import type { SessionCli, SessionCliChoice } from './session-cli.js'
import type { OtherCliConfig, PerCliConfig } from './agent-cli-settings.js'
import type { SessionLaunchConfig } from './session-launch.js'
import type { PermissionPreset } from './permission-presets.js'
import type { ResumeMode } from './resume-args.js'
import type { GitTrustStore } from './git-trust.js'
import type { PrWorkflowSkillName } from './bundled-skills.js'
import type { PersonalSkill, CopyResult } from './wsl-personal-skills.js'
import type { WslSkillBundle } from './wsl-skills.js'
import type { SkillPackList } from './skill-pack-format.js'
import type { CopilotResourceAction } from './copilot-resources.js'
import type { ReviewProblem, WslRevision } from './wsl-review-repo.js'
import type { PrReviewAndFixRequest } from './pr-temp-reviewers.js'
import type { LinuxWorktree } from './wsl-linux-worktree.js'
import type { WorktreePlan, WorktreeAttempt, WorktreeEvidence, WorktreePreview } from './wsl-worktree-record.js'
import type { RuleCheckout, RuleProblem } from './rule-checkout.js'
import type { SwitchDestination } from './switch-destination.js'
import type { SessionTransfer } from './session-transfer-format.js'
import type { ReviewerEntry } from './reviewer-settings.js'
import type { SideChatOtherCli } from './side-chat.js'

export interface LinuxReviewPin {
  identity: string
  head: string
  index: string
}

export interface CodePin {
  actorId?: number
  identity: string
  head: string
  repository?: string
  base?: string
}

export interface LinuxPull {
  refs?: { head: string; base: string }
  url: string
  head: string
  base: string
  target?: DeliveryTarget
  identity?: string
}

export interface PullCheck {
  pin: CodePin
  snapshot: ForgePullEvidenceSnapshot
  inspection?: Awaited<ReturnType<typeof import('./pr-review-launch.js').inspectReviewCommitAgentConfigs>>
  /** Present when the live target is not the requested base, or the last accepted tip was already past it. */
  advance?: import('./pr-review-retention.js').TargetAdvance
}

export const MAX_LINUX_REVIEW_STEPS = 12

/** One limit across all source reads. The hub times out first so it can report
 * missing replies. Retain the old ten-minute window for short rounds, then
 * allow one minute for a late reply and one more for the worker to respond. */
export function linuxMeetingBudget(request: Extract<WslRequest, { op: 'reviewer-turn' }>) {
  if (request.turn.mode !== undefined && request.turn.mode !== 'meeting') return null
  const roundMinutes = normalizeMeetingRoundTimeoutMinutes(request.roundTimeoutMinutes)
  const workerMs = (Math.max(10, roundMinutes) + 1) * 60_000
  return { workerMs, hostMs: workerMs + 60_000 }
}

export interface LinuxReviewTurn {
  hostHead?: string
  ownReview?: string
  transcript?: string
  changesRound?: number
  earlierPatches?: { round: number; patch: string }[]
  deferral?: boolean
  pendingFollowUps?: string[]
  mode?: 'meeting' | 'chat' | 'pr'
  verification?: PrVerificationMode
  kind: 'post' | 'discussion' | 'vote'
  round: number
  post: string
  replies: string
  changes: string
  snapshot: string
}

export interface LinuxSwitchSource { cli: SessionCli; id: string; launchId: string | null }

export interface WslNameRead {
  value: import('./session-name-sync.js').CopilotSessionName | null
  stamp: number
  /** File age measured in Linux. The host and guest clocks may differ. */
  ageMs: number
  idle: string | null
}

export interface WslSession {
  automatic?: 'schedule' | 'investigation' | 'delivery' | 'review'
  /** Original project of a newly created Claude review worktree, verified again in Linux. */
  reviewRoot?: string
  /** A Sessions action must never create a fresh conversation. */
  requireStored?: true
  imported?: boolean
  cli: SessionCli
  title: string | null
  preset: PermissionPreset
  launch: SessionLaunchConfig
  config?: PerCliConfig | undefined
  resumeMode: ResumeMode
  id: string | null
  /**
   * A side chat: always launched with its CLI's read-only restrictions, whatever the other settings here say.
   * `forkFrom`: the stored Claude Code conversation it copies until it has one of its own.
   */
  side?: { forkFrom?: string }
  /** First launch of an independent, writable Antigravity fork. */
  antigravityFork?: true
}

/** Copies a stored conversation of this folder for a side chat. No conversation text leaves Linux. */
export interface LinuxSideForkRequest {
  op: 'side-fork'
  cli: 'copilot' | SideChatOtherCli
  sourceId: string
  /** The source is the main tab's own conversation, not one the person typed in. */
  own: boolean
  title: string
  /** Claude Code and Codex: the main tab's model and effort. */
  config?: PerCliConfig
}

/** The side chat's conversation. Claude Code forks only at launch: then `forkFrom` names its source, unless it starts empty. */
export interface LinuxSideFork { id: string; forkFrom?: string }

/** Offsets, never event text, cross the launch boundary. Null means attach at the current end. */
export interface WslCheckpointWatch {
  launch: string
  sessionId: string
  folder: string
  boundary: number | null
}

export type WslCheckpointRequest =
  | { action: 'identity' }
  | { action: 'open' | 'clear' | 'prune'; scope: string; owner: string }
  | { action: 'watch'; scope: string; watch: WslCheckpointWatch }
  | { action: 'end'; launch: string }

export interface LinuxCommand {
  checkpointBoundary?: number
  program: string
  args: string[]
  version: string
  sessionId: string | null
  warning: string | null
  /** Copilot only: whether the probed Linux binary lists `--additional-mcp-config`. */
  additionalMcpConfig?: boolean
  /** Copilot only: whether the capability probe failed (fail closed for settings MCP/fallback). */
  probeFailed?: boolean
  workflows?: { tools: string; installed: PrWorkflowSkillName[] }
}

/** Only relay the classification and position of a Linux user prompt, never the session log. */
export interface WslHostPrompt {
  loop?: import('./pr-loop-request.js').PrLoopRequest | import('./pr-loop-request.js').PrQueueRequest
  intent: 'host-meeting' | 'co-work' | 'review-meeting' | 'review-and-fix-local' | 'deliver-pr' | 'review-and-fix-pr' | 'other' | 'confirm'
  offset: number
  asked?: PrReviewAndFixRequest
}

export type WslPrAction =
  | { action: 'before-push'; prompt: WslHostPrompt }
  | { action: 'start'; pr: string; head: string; base: string; prompt: WslHostPrompt; reviewerOverrides?: ReviewerOverrides; retryOf?: string }
  | { action: 'round'; head: string; base: string; text: string }
  | { action: 'status' | 'finish' | 'stop' }
  | { action: 'wait'; seconds: number }
  | { action: 'round-limit'; recordId: string; blockingHead?: string }

// No meeting ID, role, guest token or host-supplied text ever enters the terminal.
// For Copilot the Linux relay reads the correlation ID from the active root message, never argv.
export const WSL_INVITATION_PREFIX = 'Copilot CLI Desktop meeting invitation '
export const wslInvitationPrompt = (id: string) =>
  WSL_INVITATION_PREFIX + id + '. Run sh "$COPILOT_DESKTOP_MEETING_HELPER" accept now. If refused, stop.'
/**
 * Claude Code, Codex and Antigravity keep no Linux log that Desktop reads, so their command carries the ID. Only a process
 * of the invited launch can use it. Codex's shell sandbox blocks the helper's socket, so it has to ask to leave it.
 * They load no meeting instructions either, and a real model ends its turn after the one command it was asked for,
 * whatever that command prints. So the prompt itself asks it to stay.
 */
export const wslCliInvitationPrompt = (id: string, cli: SessionCli) =>
  'Copilot CLI Desktop meeting invitation. Run sh "$COPILOT_DESKTOP_MEETING_HELPER" accept ' + id + ' now.'
  + (cli === 'codex' ? ' It needs to run outside the shell sandbox, like every command of this helper: request approval for that.' : '')
  + ' If the helper refuses, stop. Otherwise stay in this turn and follow the helper until the meeting closes.'

/** Only the private relay for a live launch can send these messages. */
export type WslMeetingRequest =
  | { command: 'accept'; invitation: string; offset: number }
  | { command: 'pr-start'; offset: number; loop: NonNullable<WslHostPrompt['loop']> }
  | ({ command: 'pr-reviewers' } & WslPrAction)
  | { command: 'join'; id: string; role: string | null; offset: number }
  | { command: 'status' | 'next' | 'leave' | 'end' }
  | { command: 'reply'; text: string }
  | { command: 'show'; name: string; round: number; offset: number; verifySnapshot?: string }
  | { command: 'start'; topic: string; text: string; changes: boolean; coWork: boolean; reviewers: boolean; reviewerOverrides?: ReviewerOverrides; requireCode?: boolean; localReview?: LocalReview; prompt: WslHostPrompt }
  | { command: 'round' | 'propose-close'; text: string; changes: boolean; localReview?: LocalReview }
  | { command: 'retry-reviewer'; seatId: string }

export interface WslToolBundle {
  program: string
  browserGuide: string
  gitNotesGuide?: string
  /** Only on an eligible Copilot launch. The host still authorizes every request. */
  desktop?: boolean
  /** False when this launch can never use session terminals: no terminal helper is written. */
  terminal?: boolean
  /** Only on positively eligible user-interactive launches. The host still authorizes every request. */
  settings?: boolean
  /** Write a private 0600 settings-only MCP config JSON (Claude Code / Copilot CLI). */
  settingsMcp?: boolean
  settingsGuide?: string
  /** The Codex that this launch runs, asked whether it takes the session's MCP server under this name. */
  codex?: { program: string; server: string }
}
/** `node` runs the Codex MCP server. `settingsMcpConfig` is the private 0600 JSON path for Claude/Copilot. */
export interface WslToolFolder { dir: string; node?: string; settingsMcpConfig?: string }
export const MAX_TOOL_REPLY = 40 * 1024 * 1024
export const WSL_RELAY_BUSY = 'Another Desktop command is still running in this session. Nothing was sent. Run this command again when that one finishes.'
export type WslDesktopProof = 'current' | 'changed' | 'unavailable'
export interface WslMeetingResponse { ok: boolean; message: string }
/** Only an explicit refusal before dispatch allows the CLI to discard reserved evidence. */
export interface WslRelayResponse extends WslMeetingResponse { rejected?: true }

/**
 * What to do when making a session worktree was cut short, on either side: Git stopped by a kill cannot undo what it made,
 * so a folder, its branch and a locked worktree entry can remain.
 */
export const WSL_WORKTREE_PARTIAL = 'It may be partly created. Git may still be running. Check Git → Branches for the folder, locks and branch before retrying. Keep any files you cannot identify.'

/** Summaries only. Event text, paths in the session store and user names stay on Linux. */
export interface WslPromptStatus {
  identity: string
  offset: number
  /** Root user messages observed since this launch. No prompt text or interaction IDs leave Linux. */
  userMessages?: number
  /** Only set when the latest root message matches the manual input in this probe. */
  manualMatch?: true
  idle: boolean
  version: string | null
  mode: import('./permission-modes.js').SessionPermissionMode | null
  recorded: boolean
  interrupted?: boolean
  takeover: boolean
  end: 'final' | 'error' | 'abort' | null
  tool: boolean
  done: boolean
}
export type WslProbe = { op: 'prompt-status'; nonce?: string; recover?: boolean; fresh?: boolean; manualDigest?: string }

export type PackChange = { action: 'install'; source: string } | { action: 'remove' | 'forget'; id: string; token: string }
export interface PluginChange { action: 'install' | CopilotResourceAction; value: string }
export interface PluginList { target: string; output: string }

export const PROFILE_GIT_STATES = ['none', 'parent', 'unavailable', 'clean', 'approved', 'includes', 'review'] as const
export interface WslProfileCheck {
  identity: string
  git: typeof PROFILE_GIT_STATES[number]
  configHash: string | null
  linked: string[]
}

/** What Linux reports while it clones. Choosing and adding the workspace happen on the host. */
export const WSL_CLONE_PHASES = ['checking', 'cloning', 'resolving', 'checkout', 'verifying'] as const
export type WslClonePhase = typeof WSL_CLONE_PHASES[number]

export interface WslCloneRequest {
  /** What the person typed. Linux parses it again and compares the result with what they confirmed. */
  input: string
  folder: string
  /** The address and new folder that the person confirmed on the host. */
  address: string
  target: string
}

export function validCloneResult(value: unknown): value is import('./workspace-clone.js').CloneResult {
  if (!value || typeof value !== 'object') return false
  const { status, notice, message } = value as Record<string, unknown>
  if (status === 'cancelled') return true
  if (status === 'added') return notice === null || typeof notice === 'string'
  return status === 'failed' && typeof message === 'string'
}

export type WslRequest =
  | WslProbe
  | { op: 'terminal-pr-origin'; key: string }
  | { op: 'terminal-pr-list'; key: string; page: TerminalPullPage | null }
  | { op: 'terminal-pr-detail'; key: string; url: string; expectedOrigin?: string | null }
  | { op: 'terminal-pr-cancel'; key: string }
  | { op: 'packs'; cli: SessionCli; explicitOnly: boolean }
  | { op: 'change-pack'; cli: SessionCli; explicitOnly: boolean; target: string; change: PackChange }
  | { op: 'plugins'; explicitOnly: boolean }
  | { op: 'change-plugin'; explicitOnly: boolean; target: string; change: PluginChange }
  | { op: 'attachment-stage'; id: string; files: import('./wsl-attachment-file.js').AttachmentSource[] }
  | { op: 'attachment-check' }
  | { op: 'attachment-remove'; key: string }
  | { op: 'browse'; path: string | null }
  | { op: 'profile-check'; worktrees: string[] }
  /** Only on a `clone` connection, whose root is the parent folder of the new clone. */
  | ({ op: 'clone' } & WslCloneRequest)
  /** Stops that connection's clone. The clone request itself answers what is left on disk. */
  | { op: 'clone-cancel' }
  | { op: 'tools'; cli: SessionCli; sessionId: string | null; bundle: WslToolBundle; launchId?: string }
  | { op: 'desktop-current' }
  /** One explicit inline Ask. No prompt, watcher, nonce or delivery recovery. */
  | { op: 'git-question-readiness' }
  | { op: 'meeting'; launchId?: string; sessionId: string | null; cli: SessionCli }
  | { op: 'meeting-changes'; localReview?: LocalReview }
  | { op: 'local-pin'; local: LocalReview }
  | { op: 'tier-catalog'; cli: 'claude' | 'codex' }
  | { op: 'tier-prepare'; revision: import('./tiered-review.js').ReviewRevision }
  | { op: 'tier-run'; entry: ReviewerEntry; instruction: string; packet: object }
  | { op: 'tier-context'; findings: import('./tiered-review.js').ReviewFindingGroup[] }
  | { op: 'reviewer-open'; pin: LinuxReviewPin; local: LocalReview; reviewer: ReviewerEntry }
  | { op: 'reviewer-open'; code: CodePin | null; reviewer: ReviewerEntry; hostHead?: string }
  | { op: 'code-pin'; target?: DeliveryTarget; beforePush?: CodePin }
  | { op: 'pull-check'; pull: LinuxPull; inspect?: boolean; metadata?: boolean; handoff?: boolean; advancedFrom?: string; checkMerge?: boolean }
  | { op: 'workflow-pull-check'; pull: LinuxPull }
  | { op: 'pull-publish'; pull: LinuxPull; actor: string; body: string }
  | { op: 'reviewer-turn'; turn: LinuxReviewTurn; roundTimeoutMinutes?: number }
  | { op: 'reviewer-close' }
  | { op: 'review-revision'; deliveryBranch?: string; meeting?: boolean }
  /** `unattended`: also check that each can start by itself with a prompt in this folder, with these settings. */
  | { op: 'clis'; unattended?: OtherCliConfig }
  | { op: 'inspect-tools' }
  | { op: 'cli-version'; cli: SessionCli }
  | { op: 'usage'; cursor: import('./wsl-usage.js').UsageCursor | null }
  | { op: 'quota'; cli: 'copilot' | 'codex'; check?: string }
  /** What one CLI has left of its limits. Asked per CLI, so a slow one never holds back the others. */
  | { op: 'limits'; cli: SessionCli }
  | { op: 'session-title'; source: LinuxSwitchSource; automaticProject?: string }
  /** The offline close summary of a live launch. `project`: the workspace root, to check a linked worktree against. */
  | { op: 'session-summary'; source: LinuxSwitchSource; project: string }
  | { op: 'session-model'; source: LinuxSwitchSource; project: string; action: HistoryAction; selection: WslHistoryModel; timeoutMs: number }
  | { op: 'conversation-view'; source: LinuxSwitchSource; project: string }
  | { op: 'pending-edit'; id: string; launchId: string; project: string; maxAgeMs: number }
  | { op: 'antigravity-fork'; sourceId: string; launchId: string }
  | { op: 'session-folder' }
  | { op: 'session-export'; source: LinuxSwitchSource }
  | { op: 'transfer-ready'; cli: SessionCli; id: string | null; launchId: string; linked?: { project: string; branch: string | null } }
  | { op: 'session-name'; id: string; launchId: string; project: string; checkIdle: boolean; known?: number }
  | { op: 'connect'; id: string }
  | { op: 'switch-read'; source: LinuxSwitchSource }
  | { op: 'switch-create'; source: LinuxSwitchSource; revision: string; destination: SwitchDestination; existingId?: string }
  | { op: 'import-skills'; skills: PersonalSkill[]; explicitOnly: boolean }
  | ({ op: 'checkpoints' } & WslCheckpointRequest)
  | { op: 'launch'; session: WslSession; skills?: WslSkillBundle }
  | LinuxSideForkRequest
  /** Makes `<main checkout>.worktrees/<name>` on a new branch `<name>` from `start`, or from HEAD. A session of the workspace then starts there. */
  | { op: 'worktree-prepare'; gitReadTimeoutSeconds?: number; name: string; start?: string }
  | { op: 'worktree'; gitReadTimeoutSeconds?: number; name: string; timeoutMinutes: number; start?: string; plan: WorktreePlan }
  | { op: 'worktree-evidence'; attempt: WorktreeAttempt }
  | { op: 'worktree-preview'; attempt: WorktreeAttempt }
  /** Only sent by the host for the exact checkout it has reserved. Never forwarded from renderer arguments. */
  | { op: 'worktree-cleanup'; attempt: WorktreeAttempt; expected: WorktreePreview; deleteBranch: boolean; sender?: number }
  | { op: 'fan-out-base'; session: WslSession }
  | { op: 'fan-out-inspect'; name: string }
  /** `rule-worktree`: what this folder is on, and the hash of the CLI's review guide, read just before a rule's session starts in it.
   * `rule-preflight`: whether a rule can review a pull request here, before anything is made. It installs the skill, so it is no read. */
  | { op: 'rule-worktree'; gitReadTimeoutSeconds?: number; cli: SessionCli; skill?: "deliver-pr" | "review-pr" }
  | { op: 'workflow-observe'; sessionId: string; launch: string }
  | { op: 'workflow-checkout'; gitReadTimeoutSeconds?: number; repository: string; branch: string; head: string }
  | { op: 'issue-checkout'; repository: string; number: number }
  | { op: 'workflow-read'; repository: string; path: string; paged: boolean; owner?: string }
  | { op: 'rule-preflight'; gitReadTimeoutSeconds?: number; session: WslSession; head: string; branch: string; skills: WslSkillBundle }
  /** The repository's existing linked worktrees, or with `path` only that folder if it is one. Changes nothing. */
  | { op: 'worktrees'; path?: string }
  /** `taken` is merged on every action. A `check` for a scan the worker lacks restores it from `snapshot`, never a new read. */
  | { op: 'discovery'; key: string; cli: 'codex' | 'antigravity'; action: 'start' | 'check' | 'cancel'; taken?: string[]; reject?: string; snapshot?: string[]; launchId?: string }
  | { op: 'list' | 'open'; path: unknown }
  | { op: 'read'; path: string; known: string | null; poll?: boolean }
  | { op: 'file-worktree'; workspace: string }
  | { op: 'file-asset'; path: string; href: string }
  | { op: 'quote-source'; path: string; revision: string }
  | { op: 'file-proof'; path: string; revision: string; forOpen?: boolean }
  | { op: 'reveal-size'; path: string; revision: string }
  | { op: 'git'; channel: string; sender: number; args: unknown[] }
  | { op: 'pause'; paused: boolean }
  /**
   * The worktrees this workspace's sessions run in, each confirmed by the host as a worktree of the workspace's
   * repository. The Git panel lists those that Linux confirms again, and only these may lie outside the workspace root.
   * Each message replaces the list.
   */
  | { op: 'session-worktrees'; paths: string[] }

interface Responses {
  packs: SkillPackList
  'change-pack': null
  plugins: PluginList
  /** What Copilot warned about, or empty. It exits 0 with only a warning when no plugin has the name. */
  'change-plugin': string
  'attachment-stage': string[]
  'attachment-check': string[]
  'attachment-remove': null
  browse: WslDirectory
  'profile-check': WslProfileCheck
  clone: import('./workspace-clone.js').CloneResult
  'clone-cancel': null
  tools: WslToolFolder
  'desktop-current': WslDesktopProof
  'git-question-readiness': Pick<WslPromptStatus, 'identity' | 'idle'> | 'partial' | 'more' | null
  meeting: string
  'prompt-status': WslPromptStatus | 'partial' | 'more' | null
  'meeting-changes': string
  'local-pin': LinuxReviewPin
  'code-pin': CodePin
  'pull-check': PullCheck
  'workflow-pull-check': { calls:number; rateLimited:boolean; check:PullCheck|null }
  'pull-publish': number
  'tier-catalog': import('./cli-model-catalog.js').CliModelOption[]
  'tier-prepare': string
  'tier-run': { message:string; usage?:import('./tiered-review.js').ProviderUsage }
  'tier-context': { context: Record<string,string>; warning?: string }
  'reviewer-open': string
  'reviewer-turn': string
  'reviewer-close': null
  'review-revision': WslRevision | { problem: ReviewProblem }
  'terminal-pr-origin': string | null
  'terminal-pr-list': TerminalPullDiscovery
  'terminal-pr-detail': TerminalPullPreview
  'terminal-pr-cancel': null
  clis: SessionCliChoice[]
  'inspect-tools': import('./wsl-tools.js').WslToolInfo[]
  'cli-version': string | null
  usage: import('./wsl-usage.js').UsagePage | null
  quota: import('./wsl-linux-quota.js').LinuxQuota | null
  limits: import('./cli-quota-types.js').CliQuotaSnapshot | null
  'session-title': string | null
  'session-summary': string | null
  'session-model': HistoryModelReply
  'conversation-view': import('./conversation-view.js').ConversationView
  'pending-edit': import('./pending-edit.js').PendingEdit | null
  'antigravity-fork': string
  'session-export': SessionTransfer | null
  'transfer-ready': boolean
  'session-folder': string
  'session-name': WslNameRead | null
  connect: LinuxCommand
  'switch-read': { revision: string; transfer: SessionTransfer; turns: import('./session-transfer.js').Message[] }
  'switch-create': { id: string; verified: boolean }
  'import-skills': CopyResult[]
  checkpoints: string
  launch: LinuxCommand
  'side-fork': LinuxSideFork
  'worktree-prepare': WorktreePlan
  worktree: { path: string; proof?: string }
  'worktree-evidence': WorktreeEvidence
  'worktree-preview': WorktreePreview
  'worktree-cleanup': { branchDeleted: boolean }
  'fan-out-base': { main: string; head: string }
  'fan-out-inspect': { path: string; branch: boolean; folder: boolean; registered: boolean }
  'rule-worktree': { repository: string; head: string; branch: string; guide: string | null }
  'rule-preflight': RuleCheckout | { problem: RuleProblem }
  'workflow-observe': import('./wsl-workflow-observer.js').ConversationProof | null
  'workflow-checkout': boolean
  'issue-checkout': import('./issue-launch-checkout.js').CheckoutEvidence
  'workflow-read': import('./wsl-workflow.js').WorkflowRead
  worktrees: LinuxWorktree[]
  /** `start` answers with the pre-launch snapshot (null when too large to keep on the host); `check` with an ID or null. */
  discovery: string | null | DiscoveryStart
  list: WorkspaceFolderListing
  open: { ok: true; path: string } | Extract<OpenFileResult, { ok: false }>
  read: FileViewResult | FileEmailBytes
  'file-worktree': LinuxWorktree[]
  'file-asset': string | null
  'quote-source': { path: string; text: string }
  'reveal-size': number
  'file-proof': import('./wsl-file-copy.js').WslFileProof
  git: unknown
  pause: void
  'session-worktrees': null
}
export type WslResponse<T extends WslRequest> = Responses[T['op']]
export type TrustAction = keyof GitTrustStore
export const trustActions: readonly TrustAction[] = ['isTrusted', 'trust', 'areIncludesApproved', 'approveIncludes', 'areHooksApproved', 'approveHooks']
export const wslGitWrites = new Set(['stage', 'unstage', 'commit', 'commit-selected', 'discard', 'sync', 'branch', 'amend'])
export const wslTurnReads = new Set(['turns', 'turn-files', 'turn-diff'])
export const wslGitCommands = new Set([...wslGitWrites, ...wslTurnReads, 'open', 'close', 'rescan', 'trust', 'status', 'diff', 'notes-diff', 'branches', 'worktrees',
  'head-commit', 'log', 'log-page', 'commit-details', 'commit-diff', 'commit-notes-diff', 'cancel',
  // The storage report only reads. Moving caches (`worktree-storage-recover`) is not offered in WSL.
  'worktree-storage', 'worktree-storage-cancel'])

/**
 * As many session worktrees as one workspace's Git panel follows: one for every session tab that can be open, so none
 * is left out. The host sends no more, and the Linux Git panel examines as many.
 */
export const MAX_WSL_SESSION_WORKTREES = MAX_MAX_SESSION_TABS

/** The list of a `session-worktrees` request, checked on both sides: absolute Linux folders, each once, never the file system root. */
export function validSessionWorktrees(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_WSL_SESSION_WORKTREES && new Set(value).size === value.length
    && value.every(path => validLinuxRoot(path) && path !== '/')
}

export interface DiscoveryStart { snapshot: string[] | null }

// A discovery snapshot travels to the host and back after a dropped channel. Far below the frame limit.
export const MAX_SNAPSHOT_ENTRIES = 20_000
export const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024

/** Checked on both sides: the host copy and a restore must stay small and well-formed. */
export function validSnapshot(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_SNAPSHOT_ENTRIES
    && value.every(entry => typeof entry === 'string' && entry.length > 0 && entry.length <= 4096 && !entry.includes('\0'))
    && Buffer.byteLength(JSON.stringify(value)) <= MAX_SNAPSHOT_BYTES
}

export const MAX_FRAME_BYTES = 16 * 1024 * 1024

/** One stream in each direction. No terminal data, shell prompts, console output or unrestricted function calls. */
export function encodeFrame(message: unknown): Buffer {
  const json = JSON.stringify(message)
  const length = Buffer.byteLength(json)
  if (length > MAX_FRAME_BYTES) throw new Error('WSL result is too large to transfer.')
  const frame = Buffer.allocUnsafe(length + 4)
  frame.writeUInt32BE(length)
  frame.write(json, 4)
  return frame
}

export class FrameReader {
  private buffer = Buffer.alloc(4)
  private offset = 0
  private header = true

  constructor(private readonly receive: (message: Record<string, unknown>) => void) {}

  push(chunk: Buffer): void {
    while (chunk.length) {
      const count = chunk.copy(this.buffer, this.offset)
      this.offset += count
      chunk = chunk.subarray(count)
      if (this.offset < this.buffer.length) return
      this.offset = 0
      if (this.header) {
        const length = this.buffer.readUInt32BE()
        if (length < 2 || length > MAX_FRAME_BYTES) throw new Error('Invalid WSL frame length.')
        this.buffer = Buffer.allocUnsafe(length)
        this.header = false
      } else {
        const message = JSON.parse(this.buffer.toString('utf8'))
        if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Invalid WSL message.')
        this.buffer = Buffer.alloc(4)
        this.header = true
        this.receive(message)
      }
    }
  }
}
