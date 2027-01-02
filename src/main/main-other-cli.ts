/**
 * Sessions of the other CLIs (Codex, Claude Code, Antigravity): model catalogs, reviewer settings, launch
 * arguments and environment, claimed sessions, folder checks and side chats.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { requireEnabledCli } from './main-cli-policy.js'
import {
  randomBytes,
  randomUUID,
} from 'node:crypto'
import type { SwitchProgram } from './switch-history.js'
import { localFolder } from './wsl-location.js'
import { ownsDiscoveredCloseSummary } from './session-close-summary-owner.js'
import { join } from 'node:path'
import { spawnNodePty } from './node-pty-backend.js'
import { PtySession } from './pty-session.js'
import {
  type AgentCliResolution,
  antigravityDataRoot,
  AntigravitySessionDiscovery,
  buildAgentCliArgs,
  claudeSessionCwd,
  codexSessionCwd,
  CodexSessionDiscovery,
  codexSessionsRoot,
} from './agent-cli.js'
import {
  type ReviewerModelCatalogs,
  saveWithReviewerCatalogs,
} from './reviewer-settings.js'
import {
  OTHER_CLIS,
  type OtherCli,
  type ReviewerCli,
  SESSION_CLIS,
  type SessionCliChoice,
  sessionCliLabel,
} from './session-cli.js'
import { withNativeCliUpdatePreference } from './cli-update-preferences.js'
import {
  buildOtherCliLaunchArgs,
  helpListsFlag,
  type IncompatibleField,
  incompatibleOtherCliFields,
  otherCliModelSelection,
  type PerCliConfig,
} from './agent-cli-settings.js'
import {
  codexSideChatRootArgs,
  forkCodexThread,
} from './codex-side-chat.js'
import { copilotSessionRoot } from './session-fork.js'
import { storedSessionCwd } from './session-catalog.js'
import { resolveLinkedWorktree } from './git-discovery.js'
import type {
  DesktopSessionTab,
  SessionFolderMissing,
} from './types.js'
import { sessionFolderProblem } from './folder-recovery.js'
import { loopbackPeerPid } from './loopback-peer.js'
import { samePath } from './host-path.js'
import {
  assertSideChatFlags,
  CLAUDE_SIDE_CHAT_ARGS,
  isSideChatOtherCli,
  type SideChatOtherCli,
} from './side-chat.js'
import { withCopilotPathAdditions } from './resolve-copilot.js'
import type {
  DesktopState,
  WorkspaceProfile,
} from './types.js'
import { guestRoot } from './main-wsl-meetings.js'
import {
  bundledPrWorkflows,
  getModelCatalog,
  meetingTabTag,
  modelCatalogs,
  otherCliHelp,
  otherCliLaunchResolution,
  otherCliResolution,
  persistConfig,
  sessionFolderChecks,
  state,
} from './main.js'
import {
  desktopConfig,
  tabsState,
} from './main-variables.js'
import { startOtherCliTab } from './main-other-cli-spawn.js'
import {
  managedTabs,
  shuttingDown,
  unrestoredProfileTabs,
} from './main-state.js'
import { sameRealPath } from './main-reviewer-tasks.js'
import { isCopilotResolved } from './main-window-tray.js'
import {
  assertProtectionWritable,
  isProtectedSession,
  protectSession,
  switchRecipients,
} from './main-agent-switch.js'

export let copilotModelCatalogRevision = 0

export function invalidateCopilotModelCatalog(): void {
  modelCatalogs.delete('copilot')
  copilotModelCatalogRevision++
}

export function persistReviewerSettings(
  requiredClis: (() => readonly ReviewerCli[]) | null,
  change: (catalogs: ReviewerModelCatalogs) => void,
  onFailure?: () => void,
  onCommitted?: () => void,
): Promise<void> {
  if (!requiredClis) return persistConfig(() => change({}), onFailure, 'reject', onCommitted)
  return saveWithReviewerCatalogs(
    () => {
      const known: ReviewerModelCatalogs = {}
      for (const cli of SESSION_CLIS) {
        const models = modelCatalogs.known(cli, cli === 'copilot' ? JSON.stringify(desktopConfig.provider) : '')
        if (models) known[cli] = models
      }
      return { required: requiredClis(), known, copilotRevision: copilotModelCatalogRevision }
    },
    getModelCatalog,
    (catalogsForWrite) => persistConfig(() => change(catalogsForWrite()), onFailure, 'reject', onCommitted),
  )
}

/** The CLIs a new session tab can run, for the new-session dialog. */
export async function listSessionClis(): Promise<SessionCliChoice[]> {
  const copilot: SessionCliChoice = { cli: 'copilot', label: sessionCliLabel('copilot'), version: state.resolution?.version ?? null,
    error: isCopilotResolved() ? null : state.resolution?.error ?? 'Copilot CLI is not available yet' }
  const others = await Promise.all(OTHER_CLIS.map(async (cli): Promise<SessionCliChoice> => {
    const found = await otherCliResolution(cli).catch((error): Pick<AgentCliResolution, 'version' | 'error'> => ({ version: null, error: String(error) }))
    return { cli, label: sessionCliLabel(cli), version: found.version, error: found.version === null ? found.error ?? 'Not found' : null }
  }))
  return [copilot, ...others]
}

/** Session ids already given to a Codex or Antigravity tab, so two new tabs in one folder never take the same one. */
export const claimedOtherCliSessions = new Set<string>()
// Unlike Codex exec, an Antigravity print session looks like an interactive session in the
// index. Only overlapping scans of that store and folder must wait for the CLI's receipt.
const pendingAntigravityImports = new Set<{ root: string; cwd: string; done: Promise<void> }>()
const uncertainAntigravityImports: Array<{ root: string; cwd: string }> = []

export function beginAntigravityImport(program: SwitchProgram) {
  const { cwd } = program
  const root = antigravityDataRoot(program.env)
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  const entry = { root, cwd, done: promise }
  pendingAntigravityImports.add(entry)
  return (known: boolean) => {
    pendingAntigravityImports.delete(entry)
    if (!known) uncertainAntigravityImports.push({ root, cwd })
    resolve()
  }
}

async function canClaimAntigravity(id: string, session: PtySession, cwd: string, env: NodeJS.ProcessEnv) {
  const matches = (entry: { root: string; cwd: string }) =>
    sameRealPath(cwd, entry.cwd) && sameRealPath(antigravityDataRoot(env), entry.root)
  for (const entry of pendingAntigravityImports) if (matches(entry)) await entry.done
  if (claimedOtherCliSessions.has(id)) return false
  return !uncertainAntigravityImports.some(matches) || ownsDiscoveredCloseSummary('antigravity', id, session.processId, env)
}

// Workspace-based discovery can swap IDs when fresh tabs overlap. Withhold summaries for both processes even after
// one closes, since the surviving tab's guessed ID may still belong to the other process.
export const ambiguousCloseSummarySessions = new WeakSet<PtySession>()
export const discoveredCloseSummarySessions = new WeakSet<PtySession>()
export const verifiedCloseSummaryIds = new WeakMap<PtySession, string>()
export const unverifiedSwitchSources = new Map<string, string>()

/**
 * The (lower-case) sessions a Codex side chat is being forked from right now, with how many forks of each. Codex stores
 * the fork before it answers its id, so until the id is claimed a regular tab's search must not take it.
 */
const pendingCodexSideForks = new Map<string, number>()

function codexSideForkPending(forkedFromId: string): boolean {
  return pendingCodexSideForks.has(forkedFromId.toLowerCase())
}

export function claimOtherCliSession(id: string): boolean {
  if (claimedOtherCliSessions.has(id) || tabsState.tabs.some((tab) => tab.lastSessionId === id)) return false
  claimedOtherCliSessions.add(id)
  return true
}

/**
 * The tag in the meeting-tools address of a tab that runs another CLI. An agent there joins a meeting as an outside agent,
 * with a seat id of its own; the tag on its MCP session says which tab that seat belongs to, so the tab shows the meeting.
 */
export const meetingTabTags = new Map<string, string>()

export function newMeetingTabTag(): string { return randomBytes(16).toString('hex') }

export function meetingTabTagsFolder(): string { return join(guestRoot(), 'tabs') }

/** Match Antigravity's shared MCP connection to the tab whose process opened it. */
export async function antigravityMeetingTabTag(clientPort: number, serverPort: number): Promise<string | null> {
  const candidates = tabsState.tabs.flatMap((tab) => {
    if (tab.cli !== 'antigravity' || tab.wslDistro || tab.remote || tab.sideChat || tab.tempReviewer) return []
    const session = managedTabs.get(tab.id)?.session
    const pid = session?.processId
    return session && pid ? [{ id: tab.id, session, pid }] : []
  })
  const pid = await loopbackPeerPid(clientPort, serverPort, candidates.map((candidate) => candidate.pid))
  const owner = candidates.find((candidate) => candidate.pid === pid)
  if (!owner || managedTabs.get(owner.id)?.session !== owner.session || owner.session.processId !== pid) return null
  return meetingTabTag(owner.id)
}

/** Each resolved CLI's `--help`, read once per executable and version; a failed read is not kept, so the next launch tries again. */
export const otherCliHelps = new Map<string, Promise<string | null>>()

export async function supportsCodexInline(resolution: AgentCliResolution): Promise<boolean> {
  if (resolution.cli !== 'codex') return false
  const help = await otherCliHelp(resolution)
  return help !== null && helpListsFlag(help, '--no-alt-screen')
}

/** Saved settings a launch could not apply; `fields` names each one so the user can clear just those. */
export class OtherCliSettingsError extends Error {
  constructor(message: string, readonly fields: IncompatibleField[]) { super(message) }
}

/**
 * The permission/model flags for a launch, checked against the resolved binary first: every configured field must be a
 * level this build knows whose flags the installed CLI's help lists. Nothing configured means no flags and no check.
 */
export async function otherCliLaunchArgs(cli: OtherCli, resolution: AgentCliResolution, config: PerCliConfig | undefined, codexExec = false): Promise<string[]> {
  if (!config || Object.keys(config).length === 0) return []
  // Interactive Codex and exec expose different flags. Cache each help page separately.
  const execHelp = cli === 'codex' && codexExec && config.reasoningEffort
    ? await otherCliHelp({ ...resolution, prefixArgs: [...resolution.prefixArgs, 'exec'] })
    : null
  return checkedOtherCliArgs(cli, config, execHelp ?? await otherCliHelp(resolution), !!execHelp)
}

/** The same for help text already read, so a restart that has stopped its process starts nothing more to build them. */
export function checkedOtherCliArgs(cli: OtherCli, config: PerCliConfig | undefined, help: string | null, codexExec = false): string[] {
  const fields = incompatibleOtherCliFields(cli, config, help, codexExec)
  if (fields.length > 0) {
    throw new OtherCliSettingsError(`${sessionCliLabel(cli)} cannot use ${fields.map((field) => `${field.label} "${field.value}" (${field.reason})`).join('; ')}.`, fields)
  }
  return buildOtherCliLaunchArgs(cli, config, codexExec && help ? help : '')
}

/** A saved session was not started because the folder it would start in is missing: it is never started elsewhere. */
export class SessionFolderMissingError extends Error {
  constructor(readonly problem: SessionFolderMissing) { super(sessionFolderMissingMessage(problem)) }
}

function sessionFolderMissingMessage(problem: SessionFolderMissing): string {
  const next = 'Restore it and use Check again, or choose a replacement folder.'
  if (problem.kind === 'workspace') return `The workspace folder ${problem.path} no longer exists. ${next}`
  if (problem.kind === 'folder') return `The folder this session last ran in, ${problem.path}, no longer exists. ${next}`
  if (problem.reason === 'unusable') {
    return `${problem.path} cannot be used as a worktree of this project${problem.issue ? ` (${problem.issue})` : ''}. If the project or the worktree moved, run "git worktree repair" in the project folder, then use Check again.`
  }
  return `This session's worktree folder ${problem.path} no longer exists. ${next}`
}

/** A new session starts only in a workspace folder that exists; it is never started somewhere else instead. */
export async function requireWorkspaceFolder(profile: WorkspaceProfile): Promise<void> {
  if (await sessionFolderChecks.isDirectory(localFolder(profile))) return
  throw new Error(`The workspace folder ${profile.path} no longer exists. Restore it, or open one of this workspace's saved sessions to choose a replacement folder.`)
}

/** The saved sessions of a workspace, shown or not yet restored: a repair of its folder applies to all of them. */
function savedSessionsIn(profileId: string): number {
  return tabsState.tabs.filter((tab) => tab.workspaceProfileId === profileId && !tab.tempReviewer && !tab.reviewer && !tab.remote).length
    + (unrestoredProfileTabs.get(profileId)?.length ?? 0)
}

/** Why this tab cannot start where it would start, or null when it can. Checked before a start stops anything. */
export async function tabFolderProblem(tab: DesktopSessionTab, profile: WorkspaceProfile): Promise<SessionFolderMissing | null> {
  if (tab.remote) return null
  // A Copilot worktree without an explicit path is known only from where Copilot last ran the session.
  const sessionId = managedTabs.get(tab.id)?.session.lastSessionId ?? tab.lastSessionId
  const recordedCwd = !tab.cli && !tab.sideChat && tab.launchWorktree && !tab.launchWorktreePath && sessionId
    ? await storedSessionCwd(copilotSessionRoot(process.env), sessionId).catch(() => null)
    : null
  return sessionFolderProblem({
    profilePath: localFolder(profile), launchWorktreePath: tab.launchWorktreePath, sideChat: Boolean(tab.sideChat), recordedCwd,
    sessions: savedSessionsIn(profile.id),
  }, sessionFolderChecks)
}

/**
 * The environment of another CLI's processes. A side chat gets no PR workflow helpers: like a Copilot side chat, it only
 * reads and discusses.
 */
export function otherCliEnvironment(cli: OtherCli, resolution: AgentCliResolution, sideChat: boolean, extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const prWorkflows = bundledPrWorkflows()
  const agyOscEnv = cli === 'antigravity' ? {
    ...(process.env.AGY_CLI_OSC7501 === undefined ? { AGY_CLI_OSC7501: 'on' } : {}),
    ...(process.env.AGY_CLI_OSC7501_MESSAGES === undefined ? { AGY_CLI_OSC7501_MESSAGES: 'brief' } : {}),
  } : {}
  const env = withNativeCliUpdatePreference(cli, desktopConfig, {
    ...withCopilotPathAdditions(process.env, resolution.pathAdditions),
    ...agyOscEnv,
    ...(extraEnv ?? {}),
    ...(sideChat ? {} : { COPILOT_DESKTOP_PR_TOOLS: prWorkflows.tools, COPILOT_DESKTOP_PR_STATE: prWorkflows.state }),
  })
  if (sideChat) {
    // Not even ones the desktop itself inherited: emptied rather than left out, since a session's environment is laid
    // over the desktop's own.
    env.COPILOT_DESKTOP_PR_TOOLS = ''
    env.COPILOT_DESKTOP_PR_STATE = ''
  }
  return env
}

/** Whether a main tab of this CLI offers to fork a side chat. */
export function otherCliCanFork(cli: OtherCli): boolean {
  return isSideChatOtherCli(cli)
}

/**
 * The root flags of a side chat of another CLI, built the same way for its fork, its first launch, a restart and a
 * restore: `config`'s model and effort (the parent's until the side chat has a conversation of its own), never its
 * approval or sandbox settings, then the CLI's read-only restrictions. No meeting-tools address: a side chat only reads
 * and discusses.
 */
export async function otherCliSideChatArgs(cli: SideChatOtherCli, resolution: AgentCliResolution, config: PerCliConfig | undefined, cwd: string): Promise<string[]> {
  assertSideChatFlags(cli, await otherCliHelp(resolution))
  const configArgs = await otherCliLaunchArgs(cli, resolution, otherCliModelSelection(config))
  if (cli === 'claude') return [...configArgs, ...CLAUDE_SIDE_CHAT_ARGS]
  return codexSideChatRootArgs(resolution, configArgs, cwd, otherCliEnvironment(cli, resolution, true))
}

/**
 * The folder a side chat of another CLI runs in: its parent's (or its own saved) worktree while that is still one of the
 * project's, else the project folder. A worktree that is gone refuses: the CLI files the session under the folder it ran
 * in, so another folder would not find it.
 */
export async function otherCliSideChatFolder(profile: WorkspaceProfile, worktreePath: string | undefined): Promise<{ cwd: string; worktree: string | null }> {
  if (profile.wsl) throw new Error('A WSL side chat runs in Linux.')
  if (!worktreePath) return { cwd: profile.path, worktree: null }
  const linked = await resolveLinkedWorktree(profile.path, worktreePath)
  if (!linked) throw new Error(`This side chat's worktree no longer exists: ${worktreePath}`)
  return { cwd: linked.root, worktree: linked.root }
}

/**
 * Checks that `sessionId` is stored by the CLI and ran in `cwd`. `role` names it in the refusal. Answers whether it is
 * stored; a session that ran elsewhere, or whose folder cannot be read, throws.
 */
export async function otherCliSessionInFolder(cli: SideChatOtherCli, sessionId: string, cwd: string, role: string): Promise<boolean> {
  const folder = cli === 'claude' ? await claudeSessionCwd(sessionId) : await codexSessionCwd(sessionId)
  if (folder === undefined) return false
  if (folder === null) throw new Error(`Could not read which folder ${role} ${sessionId} ran in.`)
  if (!samePath(folder, cwd)) throw new Error(`${role[0]!.toUpperCase()}${role.slice(1)} ${sessionId} ran in ${folder}, not in ${cwd}.`)
  return true
}

/** What `startOtherCliTab` needs to open a side chat of another CLI, prepared by `forkOtherCliSideChat`. */
export interface OtherCliSideChatStart {
  parentTabId: string
  resolution: AgentCliResolution
  /** From `otherCliSideChatArgs`, for this resolution and folder. */
  launchArgs: string[]
  /** The side chat's own session: the new id a Claude Code fork takes, or the id of the Codex fork already made. */
  sessionId: string
  /** Claude Code only: the stored session it forks from at launch. Left out, the side chat starts empty. */
  forkFrom?: string
  /** The parent's model and effort. */
  config?: PerCliConfig
}

/** Refuses a side chat whose parent tab was closed, or already has one, while the fork was being prepared. */
export function assertSideChatParent(parentTabId: string): void {
  if (!tabsState.tabs.some((tab) => tab.id === parentTabId)) throw new Error('The main session was closed before its side chat opened')
  if (tabsState.tabs.some((tab) => tab.sideParentTabId === parentTabId)) throw new Error('This session already has a side chat. Close it before creating another fork.')
}

/**
 * Forks a Claude Code or Codex main tab's stored session into a side chat beside it. The source must be stored and have
 * run in the folder the side chat runs in (its parent's worktree, when it has one). A Codex fork is made first, through
 * its app server, so the side chat knows its session id before it starts; Claude Code forks at launch into an id the
 * desktop gives it. Claude Code stores a session only with its first prompt, so a Claude Code main tab's own session
 * that has none yet has no history to copy: its side chat starts empty in that folder instead.
 */
export async function forkOtherCliSideChat(parent: DesktopSessionTab, cli: SideChatOtherCli, sourceSessionId: string, title: string): Promise<DesktopState> {
  const profile = desktopConfig.profiles.find((candidate) => candidate.id === parent.workspaceProfileId)
  if (!profile) throw new Error('This session workspace is no longer available')
  const label = sessionCliLabel(cli)
  const { cwd, worktree } = await otherCliSideChatFolder(profile, parent.launchWorktreePath)
  // The parent's own Claude Code session is looked up as the desktop spelled it at launch: Claude Code names its file by
  // that spelling, which a case-sensitive file system would not find in another case.
  const parentSession = cli === 'claude' && parent.lastSessionId?.toLowerCase() === sourceSessionId.toLowerCase()
  const source = parentSession ? parent.lastSessionId! : sourceSessionId
  const stored = await otherCliSessionInFolder(cli, source, cwd, 'session')
  // Only the parent's own unstored session starts an empty side chat. Any other unstored id is refused: it may be mistyped.
  const startEmpty = !stored && parentSession
  if (!stored && !startEmpty) {
    throw new Error(`${label} has not stored session ${sourceSessionId} yet. Send a prompt in it first.`)
  }
  const resolution = await otherCliLaunchResolution(cli)
  if (resolution.version === null) throw new Error(resolution.error ?? `${label} is not available`)
  const config = otherCliModelSelection(parent.otherCliConfig)
  const launchArgs = await otherCliSideChatArgs(cli, resolution, config, cwd)
  if (shuttingDown()) throw new Error('The app is shutting down or updating')
  requireEnabledCli(cli)
  assertSideChatParent(parent.id)
  const protectFork = switchRecipients.has(parent.id) || isProtectedSession(source)
  if (protectFork) assertProtectionWritable()
  let sessionId: string
  if (cli === 'codex') {
    const source = sourceSessionId.toLowerCase()
    pendingCodexSideForks.set(source, (pendingCodexSideForks.get(source) ?? 0) + 1)
    try {
      sessionId = await forkCodexThread(resolution, launchArgs, cwd, otherCliEnvironment(cli, resolution, true), sourceSessionId, config?.model)
      claimOtherCliSession(sessionId.toLowerCase())
    } finally {
      const left = (pendingCodexSideForks.get(source) ?? 1) - 1
      if (left > 0) pendingCodexSideForks.set(source, left)
      else pendingCodexSideForks.delete(source)
    }
  } else {
    sessionId = randomUUID()
  }
  const sessionTitle = title.trim().slice(0, 120) || `Side: ${parent.title}`.slice(0, 120)
  try {
    if (protectFork) await protectSession(sessionId)
    return await startOtherCliTab(profile, cli, sessionTitle, worktree, {
      privateOverrides: parent.privateOverrides === true,
      side: { parentTabId: parent.id, resolution, launchArgs, sessionId, ...(cli === 'claude' && !startEmpty ? { forkFrom: source } : {}), ...(config ? { config } : {}) },
    }, null)
  } catch (error) {
    if (cli !== 'codex') throw error
    // Like a Copilot fork: the copied conversation is kept, and named so it can be resumed by hand.
    throw new Error(`Fork ${sessionId} was saved, but its side terminal could not open: ${error instanceof Error ? error.message : String(error)}. Resume that ID to recover it.`)
  }
}

/**
 * The process for a tab that runs another CLI: its own terminal UI in `cwd`, with the desktop's own environment and none
 * of Copilot's credentials, helpers or flags. `sessionId` is the CLI's session id when the tab has one; `stored` says
 * whether the CLI can resume it.
 */
export function createOtherCliSession(cli: OtherCli, resolution: AgentCliResolution, cwd: string, sessionId: string | null, stored: boolean,
  configArgs: string[], terminal: {
    inlineCodex: boolean
    scheduledSpawn?: typeof spawnNodePty | undefined
    mcpTask?: boolean | undefined
    dimensions?: { cols: number; rows: number } | undefined
    extraEnv?: Record<string, string> | undefined
    toolEnv?: NodeJS.ProcessEnv | undefined
    side?: { forkFrom?: string } | undefined
  }): PtySession {
  const { inlineCodex, dimensions, extraEnv, toolEnv, side } = terminal
  const env = otherCliEnvironment(cli, resolution, side !== undefined || !!terminal.mcpTask, extraEnv)
  const resuming = sessionId !== null && stored
  const knownId = cli === 'claude' || resuming ? sessionId : null
  // The session may become ambiguous while the provider is scanning. Reserve the ID only
  // if it can still be used, so a surviving tab can discover its own conversation.
  const claim = (id: string): boolean => session.canClaimDiscovery && claimOtherCliSession(id)
  const session: PtySession = new PtySession({
    discoverOnExit: () => !ambiguousCloseSummarySessions.has(session),
    file: resolution.command,
    // Inline mode gives the embedded terminal scrollback. Keep it on the PTY's argv, outside shared Codex config args.
    args: [...resolution.prefixArgs, ...configArgs, ...buildAgentCliArgs(cli, {
      id: knownId, stored: resuming, inlineCodex, ...(side?.forkFrom !== undefined ? { forkFrom: side.forkFrom } : {}),
    })],
    cwd,
    env,
    closeSummaryLaunch: { command: resolution.command, prefixArgs: resolution.prefixArgs, version: resolution.version, cwd, env },
    ...(toolEnv ? { toolEnv } : {}),
    spawnPty: terminal.scheduledSpawn ?? spawnNodePty,
    sessionId: knownId,
    discoverSessionIdFromOutput: false,
    monitorSessionPermissions: false,
    detectApprovals: false,
    screenCli: cli,
    reportsStatus: cli === 'claude',
    processLabel: sessionCliLabel(cli),
    ...(cli === 'codex' && knownId === null ? { sessionIdDiscovery: new CodexSessionDiscovery({
      root: codexSessionsRoot(env), cwd,
      claim,
      skipFork: codexSideForkPending,
    }) } : {}),
    ...(cli === 'antigravity' && knownId === null ? { sessionIdDiscovery: new AntigravitySessionDiscovery({
      root: antigravityDataRoot(env), cwd,
      claim,
      mayClaim: id => canClaimAntigravity(id, session, cwd, env),
    }) } : {}),
    ...(dimensions ? { cols: dimensions.cols, rows: dimensions.rows } : {}),
  })
  if (knownId === null && (cli === 'codex' || cli === 'antigravity')) {
    discoveredCloseSummarySessions.add(session)
    const dataRoot = cli === 'codex' ? codexSessionsRoot : antigravityDataRoot
    for (const tab of tabsState.tabs) {
      if (tab.cli !== cli) continue
      const other = managedTabs.get(tab.id)?.session
      const launch = other?.closeSummaryLaunch
      if (!other || !launch || other.lastSessionId !== null || other.status === 'completed' || other.status === 'crashed') continue
      if (sameRealPath(cwd, launch.cwd) && sameRealPath(dataRoot(env), dataRoot(launch.env))) {
        ambiguousCloseSummarySessions.add(other)
        ambiguousCloseSummarySessions.add(session)
      }
    }
  }
  return session
}
