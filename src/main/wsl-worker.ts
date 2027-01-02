// Bundled as a single ESM module, streamed into Linux Node. Nothing here may import Electron.
import { LinuxCheckpoints } from './wsl-linux-checkpoints.js'
import { checkpointOffset } from './wsl-checkpoint-log.js'
import { linuxForge } from './wsl-forge.js'
import { linuxWorkflowRead } from './wsl-workflow.js'
import { LinuxTerminalPulls } from './wsl-terminal-pr-preview.js'
import { observeConversation } from './wsl-workflow-observer.js'
import { LinuxTieredInput, linuxCatalog } from './wsl-linux-tiered.js'
import { verifyWorkflowCheckout } from './workflow-checkout.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { WslRecovery } from './wsl-recovery.js'
import { checkLinuxProfile } from './wsl-profile-check.js'
import { cloneInLinux, WSL_CLONE_WORDING } from './wsl-clone.js'
import { realpathSync } from 'node:fs'
import { mkdtemp, opendir, realpath, rmdir, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { copilotSessionRoot } from './session-fork.js'
import { readUsagePage } from './wsl-usage.js'
import { linuxLimits, linuxQuota } from './wsl-linux-quota.js'
import { readFileView, WSL_PREVIEW_LIMIT } from './file-view.js'
import { readQuoteSource } from './file-quote.js'
import { readWslAsset } from './wsl-file-view.js'
import { proveWslFile, wslRevealSize } from './wsl-file-copy.js'
import { listWorkspaceFolder, workspaceFolderEntry } from './workspace-folder.js'
import { discoverRepos } from './git-discovery.js'
import { gitCommitNotesReadArgs, gitDiffReadArgs, registerGitIpc, type GitIpcEvent } from './git-ipc.js'
import { GitService, type GitServiceOptions } from './git-service.js'
import type { GitOperationResult } from './git-types.js'
import { CheckoutFailure } from './checkout-failure.js'
import { checkoutRunner, type CheckoutContext } from './checkout-git.js'
import { WslCheckoutRequests } from './wsl-checkout.js'
import { GitRunner } from './git-runner.js'
import { inspectLinuxTools, linuxCliVersion, resolveLinuxGit, verifyLinuxToolDirectories } from './wsl-linux-tools.js'
import { wslToolDirectories, WslToolDirectoryError } from './wsl-tools.js'
import { validLinuxRoot, type WslDirectory } from './wsl-location.js'
import { linuxClis, LinuxDiscoveries, linuxRemoteSession, linuxSession, linuxSessionExport, linuxSessionModel, linuxSessionSummary, linuxSessionTitle, resolveCli } from './wsl-linux-session.js'
import { linuxConversationView, linuxPendingEdit, linuxSessionName, linuxTransferReady } from './wsl-linux-conversation.js'
import { linuxSideFork, linuxSideSession } from './wsl-linux-side-chat.js'
import { LinuxAttachments } from './wsl-linux-attachments.js'
import { CodexImportUnavailable, createContinuation, verifyContinuation } from './switch-destination.js'
import { linuxLaunchPid, switchHistory } from './switch-history.js'
import { SESSION_CLIS, type SessionCli } from './session-cli.js'
import { isForkSessionId } from './copilot-rpc.js'
import { inspectLinuxAttempt, linuxFanOutBase, linuxWorktrees, sessionWorktreeCheck } from './wsl-linux-worktree.js'
import { createPreparedWorktree, inspectAttempt, prepareLinuxWorktree, previewLinuxCleanup, removeLinuxWorktree } from './wsl-linux-cleanup.js'
import { LinuxSessionRelay } from './wsl-linux-meeting.js'
import { rulePreflight } from './wsl-rule-preflight.js'
import { inspectIssueCheckout } from './issue-launch-checkout.js'
import { readRuleWorktree } from './rule-checkout.js'
import { importPersonalSkills, installedGuideHash, installWslSkills } from './wsl-skills.js'
import { linuxPacks, linuxPlugins } from './wsl-extensions.js'
import { readReviewRepo, reviewProblem } from './wsl-review-repo.js'
import { LinuxReviewSeat, linuxReviewPin } from './wsl-linux-review.js'
import { folderChanges } from './meeting-folder-changes.js'
import { MAX_MEETING_PATCH_CHARS, shareablePatch } from './meeting-messages.js'
import { encodeFrame, FrameReader, MAX_WSL_SESSION_WORKTREES, validSessionWorktrees, wslGitCommands, wslGitWrites, type TrustAction, type WslCloneRequest, type WslRelayResponse, type WslRequest } from './wsl-protocol.js'

const profileId = process.argv[2]!
const root = process.argv[3]!
const guid = process.argv[4]!
const directories = wslToolDirectories((process.env.PATH ?? '').split(':').slice(0, Number(process.argv[5] ?? 0)))
const configuredPath = directories.length > 0
// A connected workspace can outlive an nvm installation. Check before resolving a CLI, including
// before operations that mask errors or change state. Git checks at its own resolution point.
const cliRequests: ReadonlySet<WslRequest['op']> = new Set([
  'launch', 'connect', 'side-fork', 'antigravity-fork', 'cli-version', 'clis', 'quota', 'limits', 'tier-catalog',
  'session-model', 'switch-read', 'switch-create', 'packs', 'change-pack', 'plugins', 'change-plugin',
])
const picker = profileId === 'picker'
const migration = profileId === 'migration'
const cloning = profileId === 'clone'
const isRelay = profileId === 'meeting' || profileId === 'tools'
const reviewer = profileId === 'reviewer'
const attachments = profileId === 'attachments' ? new LinuxAttachments() : null
let transferring: Promise<unknown> | undefined
if (process.platform !== 'linux' || (!picker && !migration && !cloning && !isRelay && !reviewer && !attachments && !/^[0-9a-f]{16}$/.test(profileId)) || !validLinuxRoot(root)) {
  throw new Error('Invalid Linux workspace.')
}

function send(message: unknown): void {
  if (!stopping) process.stdout.write(encodeFrame(message))
}

async function browse(path: string | null): Promise<WslDirectory> {
  const requested = path ?? homedir()
  if (!validLinuxRoot(requested)) throw new Error('Enter an absolute Linux folder such as /home/user/project.')
  const folder = await realpath(requested)
  if (!validLinuxRoot(folder)) throw new Error('Invalid Linux folder.')
  const folders: string[] = []
  let count = 0
  for await (const entry of await opendir(folder)) {
    if (++count > 5000 || folders.length === 500) break
    if (entry.isDirectory() && validLinuxRoot(join(folder, entry.name))) folders.push(entry.name)
  }
  // Discard recovery uses the raw home folder and refuses it when it resolves elsewhere. The picker explains both limits.
  const home = homedir()
  const homeInfo = validLinuxRoot(home) ? { home, homeLinked: await realpath(home).then(real => real !== home, () => true) } : {}
  return { path: folder, folders: folders.sort((a, b) => a.localeCompare(b)), truncated: count > 5000 || folders.length === 500, ...homeInfo }
}

async function verifyRoot(): Promise<void> {
  if (await realpath(root).catch(() => null) !== root || !(await stat(root)).isDirectory()) {
    throw new Error('The Linux workspace folder is missing or changed. Restore it or use Settings → Migration → Repair WSL workspace.')
  }
}

// All Git commands, checks and files stay on Linux.
let approvalId = 0
const approvals = new Map<number, (value: boolean | null) => void>()
function approval(action: TrustAction, folder: string, hash: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const id = ++approvalId
    const timer = setTimeout(() => { approvals.delete(id); reject(new Error('WSL Git approval timed out.')) }, 10_000)
    approvals.set(id, value => {
      clearTimeout(timer)
      approvals.delete(id)
      if (value === null) reject(new Error('Could not access WSL Git approvals.'))
      else resolve(value)
    })
    send({ event: 'approval', id, action, folder, hash })
  })
}
const trustStore: GitServiceOptions['trustStore'] = {
  isTrusted: (folder, hash) => approval('isTrusted', folder, hash),
  areIncludesApproved: (folder, hash) => approval('areIncludesApproved', folder, hash),
  areHooksApproved: (folder, hash) => approval('areHooksApproved', folder, hash),
  trust: async (folder, hash) => { await approval('trust', folder, hash) },
  approveIncludes: async (folder, hash) => { await approval('approveIncludes', folder, hash) },
  approveHooks: async (folder, hash) => { await approval('approveHooks', folder, hash) },
}

let hooks: string | undefined
async function gitRuntime(signal?: AbortSignal, checkout?: CheckoutContext) {
  if (configuredPath) await verifyLinuxToolDirectories(directories)
  const executable = await resolveLinuxGit(configuredPath, checkout)
  if (!executable) return null
  hooks ??= await mkdtemp(join(tmpdir(), 'copilot-desktop-hooks-'))
  return { executable, runner: new GitRunner({ signal, gitPath: executable.path, gitVersion: executable.version, hooksDirectory: hooks }) }
}
// Preserve the originating request across GitService's per-repository write queue.
interface PendingWrite {
  id: number
  sender: number
  repoId: string
  controller: AbortController
  started: boolean
}
const writeRequest = new AsyncLocalStorage<PendingWrite>()
// A fresh subscription can have new repository IDs while the previous write is still unwinding.
const writes = new Map<string, PendingWrite>()
// Independent additions use exclusive paths and non-overwriting refs. Only removal needs the worker to itself.
const additions = new Set<AbortController>()
let removal: { controller: AbortController; sender: number | undefined } | undefined
const checks = new Map<number, (answer: boolean) => void>()
function checkHost(prompt?: object, signal = writeRequest.getStore()?.controller.signal, id = writeRequest.getStore()?.id,
  event: 'git-check' | 'history-check' = 'git-check'): Promise<boolean> {
  if (stopping || id === undefined || !signal || signal.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    const check = ++approvalId
    const abort = () => finish(false)
    const finish = (answer: boolean) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      checks.delete(check)
      resolve(answer)
    }
    // A person may keep the dialog open. Only activity probes have a short timeout.
    const timer = prompt ? undefined : setTimeout(() => finish(false), 10_000)
    signal.addEventListener('abort', abort, { once: true })
    checks.set(check, finish)
    send({ event, id, check, prompt })
  })
}

/**
 * The worktrees the workspace's sessions run in, as the host last listed them. They lie outside the workspace root, so
 * each is confirmed here, when it is listed and before every command there: see `sessionWorktreeCheck`.
 */
let sessionFolders: readonly string[] = []
const sessionWorktree = sessionWorktreeCheck(root, () => sessionFolders)

const checkpoints = new LinuxCheckpoints({
  root, profile: profileId, guid, worktrees: () => sessionFolders, runtime: gitRuntime, trust: trustStore,
})

const git = new GitService({
  writeSignal: () => writeRequest.getStore()?.controller.signal,
  onWriteStart: () => {
    const write = writeRequest.getStore()
    if (write) write.started = true
  },
  confirmSwitch: (prompt, signal) => checkHost(prompt, signal),
  recovery: Object.assign(new WslRecovery(root, undefined, repo => sessionFolders.includes(repo)), {
    confirm: (repo: string, tracked: string[], untracked: string[]) => checkHost({ repo, tracked, untracked }),
  }),
  sessionActivity: async () => ({
    busy: !await checkHost(), detail: 'A WSL session may be working or Desktop could not verify its activity',
  }),
  trustStore,
  unavailableMessage: 'Install Git in this WSL distribution to use the Git panel.',
  resolveProject: id => id === profileId && !picker ? root : null,
  sessionWorktrees: id => id === profileId && !picker ? sessionFolders : [],
  // The storage report refuses a worktree that a session of this workspace runs in. Nothing here can move a cache:
  // there is no confirmation, no worktree lock and no terminal list, and the report says so.
  liveSessionFolders: id => id === profileId && !picker ? sessionFolders : [],
  storageReadOnly: 'Moving caches is unavailable in WSL. This report is read-only.',
  sessionWorktreeOwner: sessionWorktree,
  maxSessionWorktrees: MAX_WSL_SESSION_WORKTREES,
  listWorktreesOnly: true,
  getRuntime: gitRuntime,
  discover: async (folder, options) => {
    const result = await discoverRepos(folder, options)
    result.repos = result.repos.filter(repo => repo.root === root || repo.root.startsWith(root === '/' ? '/' : root + '/'))
    return result
  },
  onChanged: (sender, _profileId, view) => send({ event: 'changed', sender, view }),
  onProgress: (sender, _profileId, progress) => send({ event: 'progress', sender, progress }),
})

// Reuse the exact same argument validators, subscription ownership and stale-write checks as local Git.
const handlers = new Map<string, (event: never, ...args: unknown[]) => unknown>()
registerGitIpc({
  ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
  checkpoints: async () => checkpoints.store(),
  service: () => git, assertTrustedSender() {}, isMainWindowSender: () => true,
})
// Internal notes read from main. The renderer still has only the ordinary display diff.
handlers.set('desktop:git-notes-diff', (event: GitIpcEvent, ...args) => git.getNotesDiff(event.sender.id, ...gitDiffReadArgs(args)))
handlers.set('desktop:git-commit-notes-diff', (event: GitIpcEvent, ...args) => git.getCommitNotesDiff(event.sender.id, ...gitCommitNotesReadArgs(args)))

/** Storage reports that have not started yet, by sender and request. */
const storageStarts = new Map<string, Promise<void>>()

const discoveries = new LinuxDiscoveries()
const terminalPulls = new LinuxTerminalPulls()

async function switchProgram(cli: SessionCli) {
  if (!SESSION_CLIS.includes(cli)) throw new Error('Unknown Linux agent.')
  const resolved = await resolveCli(cli)
  if (!resolved.version) throw new Error('Install the selected Linux CLI to switch agents.')
  return { command: resolved.command, prefixArgs: resolved.prefixArgs, cwd: root, env: process.env }
}

async function linuxSwitch(request: Extract<WslRequest, { op: 'switch-read' | 'switch-create' }>) {
  const { cli, id, launchId } = request.source
  const program = await switchProgram(cli)
  const read = async () => {
    await verifyRoot()
    const pid = launchId === null ? null : await linuxLaunchPid(launchId)
    return switchHistory({ cli, id, pid }, program)
  }
  const history = await read()
  if (request.op === 'switch-read') return history
  const { destination, revision } = request
  if (!isForkSessionId(destination.operation) || destination.cli === cli || revision !== history.revision) {
    throw new Error('The Linux conversation changed. Review the switch again.')
  }
  const target = await switchProgram(destination.cli)
  const check = async () => {
    if ((await read()).revision !== revision) throw new Error('The Linux conversation changed. Review the switch again.')
  }
  let saved = request.existingId
  try {
    saved ??= await createContinuation(target, history, destination, check, id => { saved = id })
    await verifyContinuation(target, history, destination, saved)
    return { id: saved, verified: true }
  } catch (error) {
    // Even an unconfirmed save must be reconciled by ID on the next attempt.
    if (saved) return { id: saved, verified: false }
    throw error
  }
}
let relay: LinuxSessionRelay | undefined
const publications = new Map<number, (ok: boolean) => void>()
function authorizePublish(id: number): Promise<boolean> {
  if (stopping) return Promise.resolve(false)
  return new Promise(resolve => {
    const timeout = setTimeout(() => finish(false), 10_000)
    const finish = (ok: boolean) => {
      clearTimeout(timeout)
      publications.delete(id)
      resolve(ok && !stopping)
    }
    publications.set(id, finish)
    send({ event: 'publish', id })
  })
}
let seat: LinuxReviewSeat | undefined
let tier: LinuxTieredInput | undefined
let closingSeat = false
let opening: Promise<string> | undefined

/** The one clone of a `clone` connection. It stays set afterwards, so the connection is not used twice. */
let clone: { controller: AbortController; done: Promise<unknown> } | undefined

async function handle(request: WslRequest, id: number, checkout?: CheckoutContext): Promise<unknown> {
  if (migration || request.op === 'profile-check') {
    if (!migration || request.op !== 'profile-check') throw new Error('Invalid WSL profile check.')
    return checkLinuxProfile(root, request.worktrees, gitRuntime, trustStore)
  }
  if (cloning || request.op === 'clone' || request.op === 'clone-cancel') {
    if (!cloning) throw new Error('Invalid WSL clone request.')
    if (request.op === 'clone-cancel') {
      // The clone request answers what is left on disk.
      clone?.controller.abort()
      return null
    }
    const { input, folder, address, target } = request as Partial<WslCloneRequest> & { op: string }
    // One clone for each connection: the host starts a new one for the next.
    if (request.op !== 'clone' || clone || typeof input !== 'string' || typeof folder !== 'string' || typeof address !== 'string'
      || !validLinuxRoot(target)) throw new Error('Invalid WSL clone request.')
    const controller = new AbortController()
    const { signal } = controller
    const done = (async () => {
      // Nothing exists yet. Say it in the clone's own terms, not as a missing workspace.
      if (await verifyRoot().then(() => false, () => true)) return { status: 'failed' as const, message: WSL_CLONE_WORDING.changed }
      return cloneInLinux(root, { input, folder, address, target }, async () => {
        const runtime = await gitRuntime(signal)
        return runtime?.executable.supported ? runtime.runner : null
      }, (phase, percent) => send({ id, event: 'clone-progress', phase, ...(percent === undefined ? {} : { percent }) }), signal,
      // The host asks the person to fix a missing tools folder, as for every other request.
      error => error instanceof WslToolDirectoryError)
    })()
    clone = { controller, done }
    return done
  }
  if (attachments) {
    if (transferring || stopping) throw new Error('The attachment transfer is busy.')
    transferring = (async () => {
      if (request.op === 'attachment-stage') {
        await verifyRoot()
        return attachments.stage(root, request.id, request.files)
      }
      if (request.op === 'attachment-check') return attachments.verify()
      if (request.op === 'attachment-remove') {
        await attachments.remove(request.key)
        return null
      }
      throw new Error('Invalid attachment operation.')
    })()
    try { return await transferring } finally { transferring = undefined }
  }
  if (reviewer) {
    if (request.op === 'reviewer-close') {
      closingSeat = true
      await seat?.close()
      await tier?.close()
      return null
    }
    if (request.op === 'tier-prepare' || request.op === 'tier-context' || request.op === 'tier-run') {
      await verifyRoot()
      const runtime = await gitRuntime()
      if (!runtime || stopping || closingSeat || seat) throw new Error('Check Linux Git and project trust.')
      tier ??= new LinuxTieredInput()
      return tier.request(root,{runner:runtime.runner,trust:trustStore},request)
    }
    if (tier) throw new Error('Invalid tiered review request.')
    if (request.op === 'reviewer-open' && !seat) {
      await verifyRoot()
      const runtime = await gitRuntime()
      if (!runtime || closingSeat || stopping || seat) throw new Error('Cannot start Linux Git for the review.')
      seat = new LinuxReviewSeat(root, { runner: runtime.runner, trust: trustStore })
    }
    if (!seat || (request.op !== 'reviewer-open' && request.op !== 'reviewer-turn')) throw new Error('Invalid reviewer request.')
    return seat.request(request, step => send({ event: 'review-step', id, step }))
  }
  if (isRelay) {
    if (request.op === 'desktop-current' && profileId === 'tools' && relay) {
      return relay.desktopProof().catch(() => 'unavailable')
    }
    if (request.op === 'git-question-readiness' && profileId === 'tools' && relay) {
      return Object.keys(request).length === 1 ? relay.gitQuestionReadiness().catch(() => null) : null
    }
    if (request.op === 'prompt-status' && relay) {
      // Never forward an exception containing Linux event data or filesystem paths.
      try { return await relay.probe(request) } catch { return null }
    }
    if ((request.op !== 'meeting' && request.op !== 'tools') || request.op !== profileId || relay) {
      throw new Error('Only one matching helper can run on this connection.')
    }
    const helper = request.op === 'tools'
      ? new LinuxSessionRelay(root, request.sessionId, send, request.cli, request.bundle, request.launchId)
      : new LinuxSessionRelay(root, request.sessionId, send, request.cli, undefined, request.launchId)
    relay = helper
    opening = verifyRoot().then(() => helper.open())
    const dir = await opening
    return request.op === 'meeting'
      ? dir
      : {
          dir,
          ...(helper.codexNode ? { node: helper.codexNode } : {}),
          ...(helper.settingsMcpConfig ? { settingsMcpConfig: helper.settingsMcpConfig } : {}),
        }
  }
  if (picker && request.op === 'browse') return browse(request.path)
  if (picker && request.op === 'inspect-tools') return inspectLinuxTools(configuredPath)
  if (picker || request.op === 'browse') throw new Error('The WSL folder picker cannot access project tools.')
  if (request.op === 'terminal-pr-cancel') return terminalPulls.cancel(request.key)
  if (request.op === 'terminal-pr-origin' || request.op === 'terminal-pr-list' || request.op === 'terminal-pr-detail') {
    return terminalPulls.read(root, request, async signal => {
      await verifyRoot()
      const runtime = await gitRuntime(signal)
      return runtime && { runner: runtime.runner, trust: trustStore }
    })
  }
  if (request.op === 'checkpoints') return checkpoints.request(request)
  if (request.op === 'pause') return git.setPaused(request.paused)
  if (request.op === 'session-worktrees') {
    // Set before anything is awaited: a Git request sent after this one must already see the list.
    if (!validSessionWorktrees(request.paths)) throw new Error('Invalid session worktrees.')
    const changed = request.paths.length !== sessionFolders.length || request.paths.some(path => !sessionFolders.includes(path))
    sessionFolders = [...request.paths]
    if (changed) git.requestRefresh(profileId)
    return null
  }
  if (request.op === 'git') {
    const { channel, sender, args } = request
    if (!wslGitCommands.has(channel) || args[0] !== profileId) throw new Error('Unsupported WSL Git operation.')
    const handler = handlers.get('desktop:git-' + channel)
    if (!handler) throw new Error('Unknown Git action.')
    const invoke = () => handler({ sender: { id: sender, on() {} } } as never, ...args)
    if (wslGitWrites.has(channel)) {
      const repoId = args[1]
      if (typeof repoId !== 'string') throw new Error('Invalid repository')
      const folder = git.repoFolder(sender, profileId, repoId)
      if (removal || writes.has(folder)) throw new Error('Git is still working in this repository. Wait for it to finish and try again.')
      const controller = new AbortController()
      const write = { id, sender, repoId, controller, started: false }
      const branchPreflightCancelled = () => channel === 'branch' && controller.signal.aborted && !write.started
      writes.set(folder, write)
      try {
        await verifyRoot()
        if (controller.signal.aborted || stopping) throw new Error('Cancelled.')
        const result = await writeRequest.run(write, invoke)
        // Branch preflight can reject (config scan) or resolve a refusal (name or activity
        // check). Preserve confirmation results and let a started Git command speak for itself.
        if (branchPreflightCancelled()) {
          const branch = result as GitOperationResult
          if (!branch.ok && args[2] === 'create') throw new Error('Cancelled.')
          if (!branch.ok && branch.reason !== 'cancelled') return { ...branch, reason: 'cancelled', message: 'Cancelled.' }
        }
        return result
      } catch (error) {
        if (branchPreflightCancelled()) throw new Error('Cancelled.')
        throw error
      } finally {
        writes.delete(folder)
      }
    }
    if (channel === 'open' || channel === 'close' || channel === 'cancel') {
      // A manual cleanup may still be verifying the files after the host's last check.
      if (removal && removal.sender === sender) removal.controller.abort()
      for (const write of writes.values()) {
        // Replacing a subscription invalidates pending decisions. Let an approved command
        // finish under the folder lock unless the person explicitly cancels it.
        if (write.sender === sender && (channel === 'cancel' ? write.repoId === args[1] : !write.started)) write.controller.abort()
      }
    }
    // Register open synchronously so a close arriving during resolution cancels that exact subscription.
    if (channel === 'open') {
      if (realpathSync.native(root) !== root) throw new Error('The Linux workspace folder has changed.')
    } else if (channel === 'worktree-storage-cancel') {
      // The report may still be checking the folder below: wait until it has started, so this cancel finds it. The
      // folder itself is not checked, since a report must be stoppable after the workspace folder changed.
      await storageStarts.get(JSON.stringify([sender, args[2]]))
    } else if (channel === 'worktree-storage') {
      const key = JSON.stringify([sender, args[2]])
      const checked = verifyRoot()
      // Registered before the await below, yet it lets a waiting cancel go on only after the report was invoked.
      const started = checked.then(() => {}, () => {})
      storageStarts.set(key, started)
      void started.then(() => { if (storageStarts.get(key) === started) storageStarts.delete(key) })
      await checked
    } else if (channel !== 'close' && channel !== 'cancel') await verifyRoot()
    const result = await invoke()
    if (channel === 'turns' && typeof args[1] === 'string' && checkpoints.problem(git.repoRootFor(sender, profileId, args[1]))) {
      return { ...result as object, warning: 'Linux turn capture was interrupted. Restart the affected session to resume capture.' }
    }
    return result
  }
  if (request.op === 'read' || request.op === 'file-worktree') {
    try { await verifyRoot() } catch { return request.op === 'read' ? { status: 'root-missing' } : [] }
  } else await verifyRoot()
  if (configuredPath && cliRequests.has(request.op)) await verifyLinuxToolDirectories(directories)
  switch (request.op) {
    case 'session-folder': return root
    case 'session-name': return linuxSessionName(root, request).catch(() => null)
    case 'pending-edit': {
      const edit = await linuxPendingEdit(root, request).catch(() => null)
      await verifyRoot()
      return edit
    }
    case 'conversation-view': {
      const view = await linuxConversationView(root, request).catch(() => ({ kind: 'unverified' }))
      await verifyRoot()
      return view
    }
    case 'transfer-ready': return linuxTransferReady(root, request).catch(() => false)
    case 'connect': return linuxRemoteSession(request.id)
    case 'session-export': {
      const data = await linuxSessionExport(root, request.source).catch(() => { throw new Error('Could not verify the Linux conversation.') })
      await verifyRoot()
      return data
    }
    case 'session-model': {
      const controller = historyModels.get(id)
      if (!controller) throw new Error('Invalid history request.')
      return linuxSessionModel(root, guid, request, controller.signal, async () => {
        await verifyRoot()
        if (configuredPath) await verifyLinuxToolDirectories(directories)
      }, signal => checkHost(undefined, signal, id, 'history-check'))
    }
    case 'session-summary': {
      const summary = await linuxSessionSummary(root, request.source, request.project)
        .catch(() => { throw new Error('Could not verify Linux session history.') })
      await verifyRoot()
      return summary
    }
    case 'session-title': {
      const title = await linuxSessionTitle(root, request.source, request.automaticProject)
        .catch(() => { throw new Error('Could not verify Linux session history.') })
      await verifyRoot()
      return title
    }
    case 'switch-read':
    case 'switch-create':
      return linuxSwitch(request).catch(error => {
        if (error instanceof CodexImportUnavailable) throw error
        throw new Error('Could not verify the Linux conversation. Check the session and its history before retrying.')
      })
    case 'clis': return linuxClis(request.unattended && { cwd: root, config: request.unattended })
    case 'cli-version': return linuxCliVersion(request.cli)
    case 'tier-catalog': return linuxCatalog(request.cli)
    case 'workflow-observe': return observeConversation(root,request.sessionId,request.launch).catch(()=>null)
    case 'workflow-checkout': {
      const runtime = await gitRuntime(checkout?.signal, checkout)
      if (!runtime) return false
      const runner = checkout ? checkoutRunner(runtime.runner, checkout) : runtime.runner
      const repo = await readReviewRepo(root,runner,trustStore)
      if (repo.revision.repository !== 'https://github.com/' + request.repository.toLowerCase()) return false
      await verifyWorkflowCheckout(root, {
        repository:request.repository,headRepository:request.repository,branch:request.branch,head:request.head,
        base:request.head,open:true,checks:'absent',feedback:[],
      },runtime.runner,trustStore,checkout)
      return true
    }
    case 'issue-checkout': {
      const runtime = await gitRuntime()
      if (!runtime) throw new Error('Git is unavailable')
      return inspectIssueCheckout(root, runtime.runner, trustStore, request.repository, request.number)
    }
    case 'workflow-read': {
      const runtime = await gitRuntime()
      if (!runtime) return { problem: 'repository' }
      return linuxWorkflowRead(root, { runner: runtime.runner, trust: trustStore }, request)
    }
    case 'workflow-pull-check': {
      const runtime = await gitRuntime()
      const meter = { calls: 0, rateLimited: false }
      if (!runtime) return { ...meter, check: null }
      const check = await linuxForge(root, { runner:runtime.runner, trust:trustStore },
        {op:'pull-check',pull:request.pull,inspect:true}, async()=>false, meter).catch(()=>null)
      return { ...meter, check }
    }
    case 'usage':
      try { return readUsagePage(join(dirname(copilotSessionRoot(process.env)), 'session-store.db'), request.cursor) }
      catch { return null }
    case 'quota': return linuxQuota(request.cli, request.check).catch(() => null)
    case 'limits': return linuxLimits(request.cli).catch(() => null)
    case 'code-pin':
    case 'pull-check':
    case 'pull-publish': {
      const runtime = await gitRuntime()
      if (!runtime) throw new Error('Install Git in this Linux distribution.')
      return linuxForge(root, { runner: runtime.runner, trust: trustStore }, request, () => authorizePublish(id))
    }
    case 'local-pin': {
      const runtime = await gitRuntime()
      if (!runtime) throw new Error('Install Git in this WSL distribution and Retry.')
      return linuxReviewPin(root, { runner: runtime.runner, trust: trustStore }, request.local)
    }
    case 'import-skills': return importPersonalSkills(request.skills, request.explicitOnly)
    case 'packs':
    case 'change-pack': return linuxPacks(request)
    case 'plugins':
    case 'change-plugin': return linuxPlugins(root, request)
    case 'review-revision': {
      const runtime = await gitRuntime()
      if (!runtime) return { problem: 'git' }
      try {
        const repo = await readReviewRepo(root, runtime.runner, trustStore, request.deliveryBranch ?? (request.meeting ? { meeting: true } : undefined))
        return repo.revision
      } catch (error) {
        return { problem: reviewProblem(error) }
      }
    }
    case 'meeting-changes': {
      const runtime = await gitRuntime()
      if (!runtime) throw new Error('Install Git in this WSL distribution to attach changes.')
      const patch = await folderChanges(root, { runner: runtime.runner, trust: trustStore, exactRoot: true }, request.localReview)
      // Verified patches already passed the filter. Never rewrite a signed layer.
      const shared = request.localReview ? patch : shareablePatch(patch)
      if (shared.length > MAX_MEETING_PATCH_CHARS || Buffer.byteLength(JSON.stringify(shared)) > 12 * 1024 * 1024) {
        if (request.localReview) throw new Error('The verified local review is too large to transfer. No partial patch was shared.')
        throw new Error('The WSL patch is too large to attach. Describe it in the post.')
      }
      return shared
    }
    case 'antigravity-fork': return discoveries.forkAntigravity(root, request.sourceId, request.launchId, sideForks.signal)
    case 'side-fork': return linuxSideFork(root, request, sideForks.signal)
    case 'launch': {
      if (request.session.side) return linuxSideSession(root, request.session)
      const command = await linuxSession(root, request.session)
      const { cli, preset } = request.session
      if (request.skills && (cli !== 'copilot' || preset !== 'read-only')) {
        const workflows = await installWslSkills(cli, request.skills).catch(() => undefined)
        if (workflows) command.workflows = workflows
      }
      if (cli === 'copilot' && command.sessionId) {
        try { command.checkpointBoundary = await checkpointOffset(copilotSessionRoot(process.env), command.sessionId) }
        catch { /* A missing boundary must not block launching Copilot. */ }
      }
      return command
    }
    case 'fan-out-base':
    case 'fan-out-inspect': {
      const runtime = await gitRuntime()
      const git = runtime && { supported: runtime.executable.supported, runner: runtime.runner }
      if (request.op === 'fan-out-inspect') return inspectLinuxAttempt(root, request.name, git, trustStore)
      const base = await linuxFanOutBase(root, git, trustStore)
      // The selected CLI directory may have disappeared while Git checked the repository.
      if (configuredPath) await verifyLinuxToolDirectories(directories)
      await linuxSession(root, request.session)
      return base
    }
    case 'worktree-prepare':
    case 'worktree-evidence':
    case 'worktree-preview':
    case 'worktree-cleanup':
    case 'worktree': {
      const runtime = await gitRuntime(checkout?.signal, checkout)
      if (!runtime?.executable.supported) throw new Error('Install or update Git in this WSL distribution.')
      const { runner } = runtime
      const linuxGit = { supported: true, runner: checkout ? checkoutRunner(runner, checkout) : runner }
      if (request.op === 'worktree-prepare') return prepareLinuxWorktree(root, request, linuxGit, trustStore, checkout?.signal)
      if (request.op === 'worktree-evidence') return inspectAttempt(root, request.attempt, runner, trustStore)
      if (request.op === 'worktree-preview') return previewLinuxCleanup(root, request.attempt, runner, trustStore)
      if (stopping || removal || (request.op === 'worktree-cleanup' && (writes.size || additions.size))) {
        throw new Error('Git is busy. Check the worktrees again when it finishes.')
      }
      const controller = new AbortController()
      try {
        if (request.op === 'worktree') {
          additions.add(controller)
          return await createPreparedWorktree(root, request, linuxGit, trustStore,
            checkout?.signal ? AbortSignal.any([controller.signal, checkout.signal]) : controller.signal)
        }
        removal = { controller, sender: request.sender }
        // A storage report of this checkout is stopped and drained first, and none starts until the cleanup ends.
        return await git.withWorktreeRemoval(request.attempt.plan.path, () => removeLinuxWorktree(root, request.attempt,
          request.expected, request.deleteBranch, runner, trustStore,
          controller.signal, () => checkHost(undefined, controller.signal, id), () => {
            // Once removal has started, let Git finish even if the panel goes away.
            if (removal) removal.sender = undefined
          }))
      } finally {
        if (request.op === 'worktree') additions.delete(controller)
        else removal = undefined
        git.requestRefresh(profileId)
      }
    }
    case 'rule-worktree': {
      const runtime = await gitRuntime(checkout?.signal, checkout)
      if (!runtime) throw new Error('Install Git in this WSL distribution.')
      const found = await readRuleWorktree(root, runtime.runner, trustStore, true, checkout)
      return { ...found, guide: await installedGuideHash(request.cli, request.skill ?? 'review-pr') }
    }
    case 'rule-preflight': return rulePreflight(root, request, { directories, trust: trustStore, git: async signal => {
      const runtime = await gitRuntime(signal, checkout && { ...checkout, signal })
      return runtime && { supported: runtime.executable.supported, runner: runtime.runner }
    } }, undefined, checkout?.signal)
    case 'worktrees': return linuxWorktrees(root, request.path)
    case 'discovery': return discoveries.run(root, request)
    case 'list': return listWorkspaceFolder(root, request.path)
    case 'file-worktree': {
      // This worker belongs to the checkout. Its parent workspace worker may have gone idle.
      const project = request.workspace
      if (!validLinuxRoot(project) || await realpath(project).catch(() => null) !== project) return []
      return linuxWorktrees(project, root)
    }
    case 'file-asset': return readWslAsset(root, request.path, request.href)
    case 'quote-source': return readQuoteSource(root, request.path, request.revision)
    case 'file-proof': return proveWslFile(root, request.path, request.revision, request.forOpen)
    case 'reveal-size': return wslRevealSize(root, request.path, request.revision)
    case 'open': {
      const file = await workspaceFolderEntry(root, request.path, 'file')
      return file.ok ? { ok: true, path: file.canonical } : file
    }
    case 'read': {
      const entry = await workspaceFolderEntry(root, request.path, 'file')
      if (!entry.ok) return { status: entry.reason === 'outside-workspace' ? 'outside' : 'missing' }
      const result = await readFileView(root, entry.canonical, request.known, undefined, WSL_PREVIEW_LIMIT)
      if (result.status !== 'ok' && result.status !== 'email-bytes') return result
      // Preserve the file's launch restrictions. Desktop also checks the Windows path, type and size.
      return 'bytes' in result ? { ...result, bytes: Buffer.from(result.bytes).toString('base64') } : result
    }
    default: throw new Error('Unknown WSL operation.')
  }
}

const checkouts = new WslCheckoutRequests()
let stopping = false
const historyModels = new Map<number, AbortController>()
const draining = new Set<Promise<unknown>>()
/** Aborted at the end, so a fork under way publishes nothing more and removes its private copy. */
const sideForks = new AbortController()
async function stop(): Promise<void> {
  if (stopping) return
  stopping = true
  checkouts.stop()
  for (const controller of historyModels.values()) controller.abort()
  terminalPulls.close()
  removal?.controller.abort()
  for (const controller of additions) controller.abort()
  for (const write of writes.values()) write.controller.abort()
  sideForks.abort(new Error('The WSL connection closed during the fork.'))
  clone?.controller.abort()
  // Give receipt and file changes time to finish before the host's eight-second shutdown deadline. A stopped clone
  // gets the same time to end Git and remove its folder if that is still empty.
  const closing = [...draining, ...(clone ? [clone.done] : [])]
  if (closing.length) await Promise.race([Promise.allSettled(closing), new Promise(resolve => setTimeout(resolve, 6000))])
  await transferring?.catch(() => {})
  await attachments?.close().catch(() => {})
  await opening?.catch(() => {})
  await relay?.close().catch(() => {})
  for (const done of approvals.values()) done(null)
  for (const done of publications.values()) done(false)
  for (const done of checks.values()) done(false)
  await seat?.close().catch(() => {})
  await tier?.close().catch(()=>{})
  await checkpoints.stop().catch(() => {})
  await git.dispose().catch(() => {})
  if (hooks) await rmdir(hooks).catch(() => {})
  process.exit()
}

const reader = new FrameReader(({ id, request, cancelCheckout, cancelHistoryModel, publishResult, approvalResult, checkResult, relayResult, toolChunk }) => {
  if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new Error('Invalid request.')
  if (profileId === 'tools' && typeof toolChunk === 'string') {
    relay?.chunk(id, toolChunk)
    return
  }
  if (isRelay && relayResult !== undefined) {
    relay?.answer(id, relayResult as WslRelayResponse)
    return
  }
  if (publishResult !== undefined) {
    publications.get(id)?.(publishResult === true)
    return
  }
  if (checkResult !== undefined) {
    checks.get(id)?.(checkResult === true)
    return
  }
  if (approvalResult !== undefined) {
    approvals.get(id)?.(typeof approvalResult === 'boolean' ? approvalResult : null)
    return
  }
  if (stopping) return
  if (cancelCheckout === true) return checkouts.cancel(id)
  if (cancelHistoryModel === true) return historyModels.get(id)?.abort()
  const model = (request as WslRequest).op === 'session-model'
  // Register before even the first async root check. Cancel may be in the same pipe read.
  if (model) historyModels.set(id, new AbortController())
  const work = checkouts.run(id, request as WslRequest, checkout => handle(request as WslRequest, id, checkout))
  if (model || ['change-pack', 'side-fork', 'antigravity-fork', 'worktree', 'worktree-cleanup'].includes((request as WslRequest).op)) draining.add(work)
  void work.then(result => send({ id, result })).catch(error => {
    // Even a cancelled model answers its ID. Neither native errors nor file paths belong in this response.
    if (model) return send({ id, result: { reason: 'unavailable' } })
    if (error instanceof CheckoutFailure) return send({ id, checkoutFailure: error.diagnostic })
    // Use the bootstrap signal so a long path cannot crowd the recovery steps out of the error frame.
    if (error instanceof WslToolDirectoryError) {
      return send({ id, event: 'invalid-directory', index: directories.indexOf(error.directory) })
    }
    send({ id, error: (error instanceof Error ? error.message : 'WSL request failed.').slice(0, 2048) })
  }).finally(() => {
    if (model) historyModels.delete(id)
    draining.delete(work)
  })
})
process.stdin.on('data', (chunk: Buffer) => { try { reader.push(chunk) } catch { void stop() } })
process.stdin.on('end', stop).on('error', stop)
process.stdout.on('error', stop)
process.on('SIGHUP', stop).on('SIGTERM', stop)
send({ event: 'ready' })
