/** Native local project launches requested over the existing loopback MCP server.
 * Nothing here may read shared main-process state at module initialization. */
import {
  realpathSync,
  statSync,
} from 'node:fs'
import { claudeProjectTrusted } from './agent-cli.js'
import {
  limitLeft,
  profileCliModel,
  readingIsFresh,
} from './auto-cli.js'
import { ConversationReader } from './conversation-reader.js'
import { isForkSessionId } from './copilot-rpc.js'
import { isLocalFilesystemPath } from './external-targets.js'
import {
  projectRepository,
  resolveLinkedWorktree,
} from './git-discovery.js'
import { samePath } from './host-path.js'
import { loopbackPeerPid } from './loopback-peer.js'
import { askLaunch } from './mcp-launch-consent.js'
import {
  launchProfile,
  launchSettings,
  type LocalProject,
  requestedProject,
} from './mcp-launch-policy.js'
import {
  type LaunchControl,
  type LaunchRequest,
  LaunchRefusal,
  type LiveLaunch,
  type PreparedLaunch,
} from './mcp-session-launch.js'
import { spawnNodePty } from './node-pty-backend.js'
import { ownedProcessIds } from './process-tree.js'
import { interactivePromptArgs } from './project-schedules.js'
import type { PtySession } from './pty-session.js'
import { worktreeNameFor } from './session-store-discovery.js'
import { regularTabCount } from './session-tab-machine.js'
import { createOtherCliWorktree } from './session-worktree-launch.js'
import type { DesktopSessionTab } from './types.js'
import { checkUnattendedCli } from './main-automation.js'
import { verifyDiscoveredCloseSummary } from './main-close-summary.js'
import { copilotBeingReplaced } from './main-copilot-cli.js'
import { gitTrustStore } from './main-git-runtime.js'
import {
  ambiguousCloseSummarySessions,
  meetingTabTags,
  unverifiedSwitchSources,
} from './main-other-cli.js'
import {
  assertSavedTabCapacity,
  createSessionTab,
  holdStartingWorkspace,
} from './main-session-start.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import {
  cliQuotaService,
  copilotCapabilities,
  desktopConfig,
  mainWindow,
  migrationService,
  tabsState,
} from './main-variables.js'

const externalTasks = new WeakSet<PtySession>()

function restrictedCaller(tab: DesktopSessionTab, session: PtySession): boolean {
  return !!(tab.tempReviewer || tab.reviewer || tab.sideChat || externalTasks.has(session))
}

/** Meeting ownership deliberately excludes hidden reviewers. For launch requests
 * check the restricted processes directly, regardless of the MCP client's name
 * or tag. An unrecognized local client still has to ask the person for consent. */
export async function sessionLaunchPeerAllowed(clientPort: number, serverPort: number): Promise<boolean> {
  const restricted = tabsState.tabs.flatMap(tab => {
    const session = managedTabs.get(tab.id)?.session
    if (!session?.processId || !restrictedCaller(tab, session)) return []
    return [session.processId]
  })
  if (!restricted.length) return true
  // The Windows socket lookup is in-process. Reject a direct caller without
  // starting PowerShell to discover descendants.
  if (process.platform === 'win32' && await loopbackPeerPid(clientPort, serverPort, restricted) !== null) return false
  // A wrapper such as an npm launcher may start the CLI that owns the socket.
  // Keep the known PTY roots even when the OS cannot supply a process snapshot.
  const candidates = await ownedProcessIds(restricted)
  for (const pid of restricted) candidates.add(pid)
  return await loopbackPeerPid(clientPort, serverPort, [...candidates]) === null
}

function checkCaller(tag: string | null): void {
  if (tag === null) return
  const id = meetingTabTags.get(tag)
  const tab = tabsState.tabs.find(item => item.id === id)
  const session = id && managedTabs.get(id)?.session
  if (!tab || !session || restrictedCaller(tab, session))
    throw new LaunchRefusal('This session cannot request another Desktop launch.')
}

/** Recheck both the resolved spelling and directory identity across the consent and spawn awaits. */
function identity(path: string) {
  const folder = realpathSync.native(path)
  const info = statSync(folder, { bigint: true })
  if (!info.isDirectory() || !isLocalFilesystemPath(folder) || /[\p{Cc}\p{Cf}]/u.test(folder)) throw new LaunchRefusal('Invalid project folder.')
  return { folder, key: JSON.stringify([folder, String(info.dev), String(info.ino)]) }
}

function available(request: LaunchRequest, registered: boolean): LocalProject {
  const { cli } = request
  if (shuttingDown() || migrationService?.exclusive || (cli === 'copilot' && copilotBeingReplaced))
    throw new LaunchRefusal('Desktop is busy or closing.')
  if (desktopConfig.disabledClis.includes(cli)) throw new LaunchRefusal('This CLI is disabled.')
  if (regularTabCount(tabsState) + (registered ? 0 : 1) > desktopConfig.maxSessionTabs)
    throw new LaunchRefusal('Close a Desktop session to make room.')
  const project = requestedProject(desktopConfig.profiles, request.workspace)
  assertSavedTabCapacity(project.id, registered ? 0 : 1)
  if (desktopConfig.showCliUsage && cliQuotaService) {
    const candidate = { cli, model: profileCliModel(project, cli), snapshot: cliQuotaService.reading(cli) }
    const now = Date.now()
    if (readingIsFresh(candidate, now) && limitLeft(candidate, now) === 0) throw new LaunchRefusal('The selected CLI has no quota left.')
  }
  return launchProfile(project, cli, copilotCapabilities)
}

/** Capture the first identity even if the tab changes conversation before the first poll. */
function watchLaunch(tabId: string, session: PtySession, profile: LocalProject, request: LaunchRequest, cwd: string, directory: ReturnType<typeof identity>): LiveLaunch {
  const { cli } = request
  let pinned = session.lastSessionId
  let pid: number | null = null
  let revoked = false
  let reader: ConversationReader | undefined
  let attached = false
  const dispose = () => {
    revoked = true
    reader = undefined
    session.off('session-id', observe)
    session.off('session-record-reset', reset)
    session.off('exit', dispose)
  }
  const observe = (id: string) => {
    if (!isForkSessionId(id) || (pinned !== null && pinned !== id)) dispose()
    else pinned = id
  }
  const reset = (reason: string) => {
    // The initial Copilot monitor binds after session creation.
    if (reason === 'monitor-attached' && !attached) attached = true
    else if (attached || reader) dispose()
  }
  session.on('session-id', observe)
  session.on('session-record-reset', reset)
  session.once('exit', dispose)
  // An OS process can report the resolved directory even if the registered
  // project uses a symlink. Never resolve a new, arbitrary path from a log.
  const sameFolder = (path: string) => samePath(path, cwd) || samePath(path, directory.folder)
  const current = () => {
    const tab = tabsState.tabs.find(item => item.id === tabId)
    const project = desktopConfig.profiles.find(item => item.id === profile.id)
    if (revoked || shuttingDown() || !tab || !project || project.wsl || project.path !== profile.path ||
      tab.workspaceProfileId !== profile.id || (tab.cli ?? 'copilot') !== cli || tab.remote || tab.sideChat || tab.wslDistro ||
      tab.reviewer || tab.tempReviewer || tab.invalidWslWorktree || managedTabs.get(tabId)?.session !== session ||
      !session.acceptsInput || !session.processId || (pid !== null && session.processId !== pid) ||
      (pinned !== null && session.lastSessionId !== pinned) || ambiguousCloseSummarySessions.has(session)) return false
    pid = session.processId
    const folder = tab.launchWorktreePath ?? project.path
    return sameFolder(folder) && (!tab.worktree || sameFolder(tab.worktree.path)) &&
      (!session.sessionCwd || sameFolder(session.sessionCwd)) && !!session.closeSummaryLaunch && sameFolder(session.closeSummaryLaunch.cwd)
  }
  const status = () => {
    if (!current()) {
      dispose()
      return { state: 'unavailable' }
    }
    const activity = session.screenActivity === 'approval-needed' ? session.screenActivity : session.activity ?? session.screenActivity
    if (session.status === 'approval-needed' || activity === 'approval-needed') return { state: 'approval-needed' }
    return { state: 'running', activity: activity ?? 'unknown' }
  }
  return {
    status, dispose,
    async read() {
      if (status().state !== 'running') return null
      const id = session.lastSessionId
      const program = session.closeSummaryLaunch
      if (!program || !pid || !isForkSessionId(id)) return null
      // Discovery may report the ID before the first handle probe succeeds. Require
      // fresh proof, without treating a pending probe as permanent revocation.
      if ((cli === 'codex' || cli === 'antigravity') && unverifiedSwitchSources.get(tabId) === id &&
        !await verifyDiscoveredCloseSummary(session, cli, id)) return { sessionId: id, view: { kind: 'unverified' } }
      const bound = () => {
        const tab = tabsState.tabs.find(item => item.id === tabId)
        if (!current() || tab?.lastSessionId !== id || session.lastSessionId !== id || unverifiedSwitchSources.get(tabId) === id) return false
        try {
          if (identity(cwd).key !== directory.key) { dispose(); return false }
        } catch { dispose(); return false }
        if (cli !== 'copilot') return true
        const proof = session.bindingDiagnostic
        return !session.sessionBindingPending && proof.kind === 'bound' && proof.sessionId === id && proof.deliveryReady && !proof.retained
      }
      if (!bound()) return null
      pinned = id
      reader ??= new ConversationReader({ cli, id, pid, cwd, env: program.env, verifyEveryRead: true })
      const view = await reader.read()
      return bound() ? { sessionId: id, view } : null
    },
  }
}

export async function prepareMcpSession(request: LaunchRequest, tag: string | null): Promise<PreparedLaunch> {
  checkCaller(tag)
  const { cli } = request
  const source = available(request, false)
  const owner = mainWindow
  const project = identity(source.path)
  const settings = launchSettings(source, request)
  const provider = JSON.stringify(desktopConfig.provider)
  if (request.newWorktree) {
    const repo = await projectRepository(source.path)
    if (!repo || !samePath(repo.root, project.folder))
      throw new LaunchRefusal('A new worktree needs a registered local Git repository root or worktree. No fallback to the project folder.')
  }
  const check = (registered = false) => {
    checkCaller(tag)
    const live = available(request, registered)
    if (!owner || mainWindow !== owner || owner.isDestroyed() || identity(source.path).key !== project.key ||
      launchSettings(live, request) !== settings || JSON.stringify(desktopConfig.provider) !== provider)
      throw new LaunchRefusal('Desktop or the selected project changed. Request a new launch.')
  }
  return {
    projectId: source.id,
    approve(signal) {
      check()
      return askLaunch(owner!, request, project.folder, signal)
    },
    async launch(control) {
      const release = holdStartingWorkspace(source.id)
      try {
        return await startTask(request, source, control, check)
      } finally {
        release()
      }
    },
  }
}

async function startTask(request: LaunchRequest, profile: LocalProject, control: LaunchControl,
  check: (registered: boolean) => void): Promise<LiveLaunch> {
  const { cli, title, prompt } = request
  let tabId: string | undefined
  let watched: LiveLaunch | undefined
  let launched: PtySession | undefined
  const authorized = () => {
    control.signal.throwIfAborted()
    check(tabId !== undefined)
    if (tabId && managedTabs.get(tabId)?.session !== launched) throw new LaunchRefusal('The launching tab changed.')
    return true
  }
  authorized()
  // Probe executable, flags and Claude trust only after the person consents, before creating a worktree.
  await checkUnattendedCli(profile, cli, false)
  authorized()
  const branch = request.newWorktree ? worktreeNameFor(title) : null
  const cwd = branch ? await createOtherCliWorktree(branch, {
    cwd: profile.path, env: process.env, signal: control.signal, worktreeTimeoutMinutes: desktopConfig.worktreeTimeoutMinutes,
  }, gitTrustStore()) : profile.path
  control.location({ cwd, ...(branch ? { branch } : {}) })
  const directory = identity(cwd)
  const verify = async (path: string) => {
    authorized()
    if (branch && (await resolveLinkedWorktree(profile.path, path))?.branch !== branch)
      throw new LaunchRefusal('The requested worktree could not be verified.')
    if (cli === 'claude' && !await claudeProjectTrusted([cwd, profile.path]))
      throw new LaunchRefusal('Check folder trust in Claude Code.')
    if (identity(path).key !== directory.key) throw new LaunchRefusal('The launch folder changed.')
    authorized()
  }
  await verify(cwd)
  const scheduledSpawn: typeof spawnNodePty = (file, args, options) => {
    // The PTY already filters browser, terminal and desktop-control variables.
    // Also drop meeting and PR helpers inherited from a parent Desktop session.
    const env = { ...options.env }
    for (const key of Object.keys(env)) if (/^COPILOT_DESKTOP_(?:MEETING_|PR_|TASK_REPORT_DIR)/i.test(key)) delete env[key]
    return spawnNodePty(file, args, { ...options, env }, () => {
      authorized()
      if (!launched || identity(options.cwd).key !== directory.key) throw new LaunchRefusal('The launch folder changed.')
      const initial = interactivePromptArgs(cli, prompt, file)
      control.handoff()
      return initial
    })
  }
  try {
    await createSessionTab(profile, 'new', null, [], null, title, {
      ...(cli === 'copilot' ? {} : { cli }), ...(branch ? { worktreePath: cwd } : {}),
      mcpTask: true, scheduledSpawn, authorizeAutomatic: authorized, checkSwitch: verify,
    }, null, null, (id, session) => {
      tabId = id
      launched = session
      externalTasks.add(session)
      watched = watchLaunch(id, session, profile, request, cwd, directory)
    })
    if (!watched) throw new LaunchRefusal('No Desktop tab was created.')
    return watched
  } catch (error) {
    watched?.dispose()
    throw error
  }
}
