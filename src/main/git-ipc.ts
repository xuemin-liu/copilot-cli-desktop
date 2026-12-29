import { commitOid } from './git-commands.js'
import type { GitService } from './git-service.js'
import type { GitCommitHead } from './git-types.js'
import type { CheckpointStore, TurnFiles, TurnSummary } from './checkpoint-store.js'
import { isValidSessionId } from './session-id.js'

/** The few `webContents` members the Git IPC needs, so the handlers can be tested without Electron. */
export interface GitIpcSender {
  id: number
  on(event: 'render-process-gone' | 'did-navigate' | 'destroyed', listener: () => void): unknown
}

export interface GitIpcEvent {
  sender: GitIpcSender
}

export interface GitIpcDeps {
  ipcMain: { handle(channel: string, listener: (event: never, ...args: unknown[]) => unknown): void }
  /** The service, or null once shutdown has begun. */
  service(): GitService | null
  /** WSL runs this same handler table on Linux after the trusted window and profile checks here. */
  workspaceGit?(profileId: string, sender: number, channel: string, args: unknown[]): Promise<unknown> | undefined
  releaseWorkspaceGit?(sender: number): void
  /** Throws unless the frame is the app shell and no exclusive operation (migration) is running. */
  assertTrustedSender(event: GitIpcEvent): void
  /** Keep a new write out of a panel that is changing windows. */
  assertCanWrite?(event: GitIpcEvent): void
  isMainWindowSender(event: GitIpcEvent): boolean
  /** A window other than the main one that shows a Git tab of this workspace, and only of this one. */
  isGitWindowSender?(event: GitIpcEvent, profileId: string): boolean
  /** The turn checkpoint store, or null when the feature is off or Git is unavailable. */
  checkpoints?(): Promise<CheckpointStore | null>
}

/** What the Turns tab shows for a repository. */
export interface GitTurnsView {
  /** False when turn checkpoints are off, Git is unavailable, or the repository is the one above the project folder. */
  available: boolean
  warning?: string
  turns: TurnSummary[]
}

const PROFILE_ID = /^[0-9a-f]{16}$/
const REPO_ID = /^repo-[1-9]\d{0,8}$/
const ENTRY_ID = /^e\d{1,9}-\d{1,6}$/
const CONFIG_HASH = /^[0-9a-f]{64}$/

/** A worktree folder as the service listed it: printable, bounded. The service only acts on one it lists itself. */
function worktreePathArg(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 4_096 || [...value].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) throw new Error('Invalid worktree')
  return value
}

function expectedBranchArg(value: unknown): { branch: string; headOid: string; upstream: string | null } {
  const entry = value as { branch?: unknown; headOid?: unknown; upstream?: unknown } | null
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw new Error('Invalid branch')
  const { branch, headOid, upstream } = entry
  if (typeof branch !== 'string' || branch.length < 1 || branch.length > 255 || [...branch].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) throw new Error('Invalid branch')
  if (typeof headOid !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(headOid)) throw new Error('Invalid commit')
  if (upstream !== null && (typeof upstream !== 'string' || upstream.length < 1 || upstream.length > 4_096 || [...upstream].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127))) throw new Error('Invalid upstream')
  return { branch, headOid, upstream }
}

/** The current branch (null while detached) and its commit, as the person saw them when they asked for a branch change. */
function expectedHeadArg(value: unknown): { branch: string | null; headOid: string }
function expectedHeadArg(value: unknown, allowUnborn: true): GitCommitHead
function expectedHeadArg(value: unknown, allowUnborn = false): GitCommitHead {
  const entry = value as { branch?: unknown; headOid?: unknown } | null
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw new Error('Invalid branch')
  const { branch, headOid } = entry
  if (branch !== null && (typeof branch !== 'string' || branch.length < 1 || branch.length > 255 || [...branch].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127))) throw new Error('Invalid branch')
  if (allowUnborn && branch !== null && headOid === null) return { branch, headOid }
  if (typeof headOid !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(headOid)) throw new Error('Invalid commit')
  return { branch: branch as string | null, headOid }
}

function branchNameArg(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 255 || value.startsWith('-') || [...value].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) throw new Error('Invalid branch name')
  return value
}

function remoteNameArg(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 200 || value.startsWith('-') || [...value].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) throw new Error('Invalid remote')
  return value
}

function profileIdArg(value: unknown): string {
  if (typeof value !== 'string' || !PROFILE_ID.test(value)) throw new Error('Invalid workspace')
  return value
}

function repoIdArg(value: unknown): string {
  if (typeof value !== 'string' || !REPO_ID.test(value)) throw new Error('Invalid repository')
  return value
}

function boundedInteger(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${label}`)
  return value
}

export function gitDiffReadArgs([profileId, repoId, entryId, staged, wholeFile]: unknown[]) {
  if (typeof entryId !== 'string' || !ENTRY_ID.test(entryId)) throw new Error('Invalid file')
  if (typeof staged !== 'boolean') throw new Error('Invalid diff side')
  if (wholeFile !== undefined && wholeFile !== null && typeof wholeFile !== 'boolean') throw new Error('Invalid diff view')
  return [profileIdArg(profileId), repoIdArg(repoId), entryId, staged, wholeFile === true] as const
}

export function gitCommitNotesReadArgs([profileId, repoId, oid, path, wholeFile]: unknown[]) {
  if (typeof path !== 'string' || !path || path.includes('\0') || path.length > 32_767) throw new Error('Invalid file path')
  if (typeof wholeFile !== 'boolean') throw new Error('Invalid diff view')
  return [profileIdArg(profileId), repoIdArg(repoId), commitOid(oid), path, wholeFile] as const
}

export function registerGitIpc(deps: GitIpcDeps): void {
  const watched = new Set<number>()
  const guard = (event: GitIpcEvent, profileId: unknown): GitService => {
    deps.assertTrustedSender(event)
    // Every request names its workspace: a Git tab's own window reaches that workspace only.
    if (!deps.isMainWindowSender(event) && !(typeof profileId === 'string' && PROFILE_ID.test(profileId) && deps.isGitWindowSender?.(event, profileId))) {
      throw new Error('The Git panel is only available in the main window')
    }
    const service = deps.service()
    if (!service) throw new Error('The Git panel is not available while the app is closing')
    return service
  }
  // A renderer that reloads, crashes or closes never calls `git-close`, so main tears its subscriptions down.
  const watch = (event: GitIpcEvent): void => {
    const id = event.sender.id
    if (watched.has(id)) return
    watched.add(id)
    const release = (): void => { deps.service()?.unsubscribeAll(id); deps.releaseWorkspaceGit?.(id) }
    event.sender.on('render-process-gone', release)
    // Child-frame loads and vetoed navigations also start the loading spinner. Only a committed main navigation replaces the shell.
    event.sender.on('did-navigate', release)
    event.sender.on('destroyed', () => { release(); watched.delete(id) })
  }
  const writes = new Set(['stage', 'unstage', 'commit', 'commit-selected', 'sync', 'amend', 'discard', 'worktree-remove', 'worktree-storage-recover', 'branch'])
  const handle = (channel: string, run: (service: GitService, event: GitIpcEvent, ...args: unknown[]) => unknown): void => {
    deps.ipcMain.handle(channel, (event: GitIpcEvent, ...args: unknown[]) => {
      const service = guard(event, args[0])
      const operation = channel.slice('desktop:git-'.length)
      if (writes.has(operation)) deps.assertCanWrite?.(event)
      if (deps.workspaceGit) {
        const id = profileIdArg(args[0])
        if (channel === 'desktop:git-open') watch(event)
        const remote = deps.workspaceGit(id, event.sender.id, operation, args)
        if (remote) return remote
      }
      return run(service, event, ...args)
    })
  }

  handle('desktop:git-open', (service, event, profileId: unknown) => {
    const id = profileIdArg(profileId)
    watch(event)
    return service.subscribe(event.sender.id, id)
  })
  handle('desktop:git-close', (service, event, profileId: unknown) => { service.unsubscribe(event.sender.id, profileIdArg(profileId)) })
  handle('desktop:git-rescan', (service, event, profileId: unknown) => service.rescan(event.sender.id, profileIdArg(profileId)))
  handle('desktop:git-trust', (service, event, profileId: unknown, repoId: unknown, configHash: unknown) => {
    if (typeof configHash !== 'string' || !CONFIG_HASH.test(configHash)) throw new Error('Invalid repository settings')
    return service.trust(event.sender.id, profileIdArg(profileId), repoIdArg(repoId), configHash)
  })
  handle('desktop:git-status', (service, event, profileId: unknown, repoId: unknown) =>
    service.getStatus(event.sender.id, profileIdArg(profileId), repoIdArg(repoId)))
  handle('desktop:git-diff', (service, event, ...args) => service.getDiff(event.sender.id, ...gitDiffReadArgs(args)))
  const entryIdsArg = (value: unknown): string[] => {
    if (!Array.isArray(value) || value.length < 1 || value.length > 5_000) throw new Error('Invalid file selection')
    for (const id of value) if (typeof id !== 'string' || !ENTRY_ID.test(id)) throw new Error('Invalid file')
    return value as string[]
  }
  // Every channel is registered under its name written out in quotes, so that a search finds it.
  const stageOrUnstage = (operation: 'stage' | 'unstage') => (service: GitService, event: GitIpcEvent, profileId: unknown, repoId: unknown, entryIds: unknown, generation: unknown) => {
    const ids = entryIdsArg(entryIds)
    const seen = boundedInteger(generation, 'file list version', 0, 1_000_000_000)
    return service[operation](event.sender.id, profileIdArg(profileId), repoIdArg(repoId), ids, seen)
  }
  handle('desktop:git-stage', stageOrUnstage('stage'))
  handle('desktop:git-unstage', stageOrUnstage('unstage'))
  handle('desktop:git-commit', (service, event, profileId: unknown, repoId: unknown, message: unknown, generation: unknown, approvedHooksHash: unknown, expected: unknown) => {
    if (typeof message !== 'string' || message.trim() === '' || message.length > 100_000 || message.includes('\0')) throw new Error('Invalid commit message')
    if (approvedHooksHash !== null && (typeof approvedHooksHash !== 'string' || !CONFIG_HASH.test(approvedHooksHash))) throw new Error('Invalid hooks approval')
    const args = [event.sender.id, profileIdArg(profileId), repoIdArg(repoId), message, boundedInteger(generation, 'file list version', 0, 1_000_000_000), approvedHooksHash] as const
    if (expected === undefined) return service.commit(...args)
    return service.commit(...args, null, expectedHeadArg(expected, true))
  })
  handle('desktop:git-commit-selected', (service, event, profileId: unknown, repoId: unknown, entryIds: unknown, message: unknown, generation: unknown, approvedHooksHash: unknown, expected: unknown) => {
    if (typeof message !== 'string' || message.trim() === '' || message.length > 100_000 || message.includes('\0')) throw new Error('Invalid commit message')
    if (approvedHooksHash !== null && (typeof approvedHooksHash !== 'string' || !CONFIG_HASH.test(approvedHooksHash))) throw new Error('Invalid hooks approval')
    return service.commitSelected(event.sender.id, profileIdArg(profileId), repoIdArg(repoId), entryIdsArg(entryIds), message,
      boundedInteger(generation, 'file list version', 0, 1_000_000_000), approvedHooksHash, expectedHeadArg(expected, true))
  })
  handle('desktop:git-sync', (service, event, profileId: unknown, repoId: unknown, operation: unknown, remote: unknown, expected: unknown) => {
    if (operation !== 'fetch' && operation !== 'pull' && operation !== 'push') throw new Error('Invalid operation')
    const remoteName = remote === null ? null : remoteNameArg(remote)
    if (remoteName !== null && operation !== 'push') throw new Error('Only a push takes a remote')
    const args = [event.sender.id, profileIdArg(profileId), repoIdArg(repoId)] as const
    if (operation === 'fetch') {
      if (expected !== null) throw new Error('A fetch is not tied to a branch')
      return service.fetch(...args)
    }
    // A pull or push belongs to the branch, at the commit, that the person was looking at when they asked.
    const seen = expectedBranchArg(expected)
    return operation === 'push' ? service.push(...args, remoteName, seen) : service.pull(...args, seen)
  })
  handle('desktop:git-head-commit', (service, event, profileId: unknown, repoId: unknown) =>
    service.getHeadCommit(event.sender.id, profileIdArg(profileId), repoIdArg(repoId)))
  handle('desktop:git-amend', (service, event, profileId: unknown, repoId: unknown, message: unknown, generation: unknown, approvedHooksHash: unknown, expected: unknown) => {
    if (typeof message !== 'string' || message.trim() === '' || message.length > 100_000 || message.includes('\0')) throw new Error('Invalid commit message')
    if (approvedHooksHash !== null && (typeof approvedHooksHash !== 'string' || !CONFIG_HASH.test(approvedHooksHash))) throw new Error('Invalid hooks approval')
    return service.amend(event.sender.id, profileIdArg(profileId), repoIdArg(repoId), message, boundedInteger(generation, 'file list version', 0, 1_000_000_000), approvedHooksHash, expectedHeadArg(expected))
  })
  handle('desktop:git-discard', (service, event, profileId: unknown, repoId: unknown, entryIds: unknown, generation: unknown) => {
    if (!Array.isArray(entryIds) || entryIds.length < 1 || entryIds.length > 500) throw new Error('Invalid file selection')
    for (const id of entryIds) if (typeof id !== 'string' || !ENTRY_ID.test(id)) throw new Error('Invalid file')
    return service.discard(event.sender.id, profileIdArg(profileId), repoIdArg(repoId), entryIds as string[], boundedInteger(generation, 'file list version', 0, 1_000_000_000))
  })
  handle('desktop:git-branches', (service, event, profileId: unknown, repoId: unknown) =>
    service.getBranches(event.sender.id, profileIdArg(profileId), repoIdArg(repoId)))
  handle('desktop:git-worktrees', (service, event, profileId: unknown, repoId: unknown, priorityPath: unknown, request: unknown) => {
    if (request !== undefined && (typeof request !== 'string' || !/^[0-9a-f-]{36}$/.test(request))) throw new Error('Invalid worktree check request')
    return service.getWorktrees(event.sender.id, profileIdArg(profileId), repoIdArg(repoId), priorityPath === undefined ? undefined : worktreePathArg(priorityPath), request)
  })
  const storageRequest = (value: unknown): string => {
    if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/.test(value)) throw new Error('Invalid storage request')
    return value
  }
  handle('desktop:git-worktree-storage', (service, event, profileId, repoId, request, path, expected) =>
    service.inspectWorktreeStorage(event.sender.id, profileIdArg(profileId), repoIdArg(repoId), storageRequest(request), worktreePathArg(path), expectedHeadArg(expected)))
  handle('desktop:git-worktree-storage-cancel', (service, event, profileId, repoId, request) =>
    service.cancelStorage(event.sender.id, profileIdArg(profileId), repoIdArg(repoId), storageRequest(request)))
  handle('desktop:git-worktree-storage-recover', (service, event, profileId, repoId, request, ids) => {
    if (!Array.isArray(ids) || !ids.length || ids.length > 8 || new Set(ids).size !== ids.length) throw new Error('Invalid cache selection')
    return service.recoverWorktreeCaches(event.sender.id, profileIdArg(profileId), repoIdArg(repoId), storageRequest(request),
      Array.from(ids, storageRequest))
  })
  handle('desktop:git-worktree-remove', (service, event, profileId: unknown, repoId: unknown, path: unknown, expected: unknown) =>
    service.removeWorktree(event.sender.id, profileIdArg(profileId), repoIdArg(repoId), worktreePathArg(path), expectedHeadArg(expected)))
  handle('desktop:git-branch', (service, event, profileId: unknown, repoId: unknown, action: unknown, name: unknown, expected: unknown) => {
    if (action !== 'create' && action !== 'switch') throw new Error('Invalid operation')
    const args = [event.sender.id, profileIdArg(profileId), repoIdArg(repoId), branchNameArg(name), expectedHeadArg(expected)] as const
    return action === 'create' ? service.createBranch(...args) : service.switchBranch(...args)
  })
  handle('desktop:git-cancel', (service, event, profileId: unknown, repoId: unknown) => { service.cancel(event.sender.id, profileIdArg(profileId), repoIdArg(repoId)) })
  handle('desktop:git-commit-details', (service, event, profileId: unknown, repoId: unknown, oid: unknown) =>
    service.getCommitDetails(event.sender.id, profileIdArg(profileId), repoIdArg(repoId), commitOid(oid)))
  handle('desktop:git-commit-diff', (service, event, profileId: unknown, repoId: unknown, oid: unknown, path: unknown) => {
    if (typeof path !== 'string' || !path || path.includes('\0') || path.length > 32_767) throw new Error('Invalid file path')
    return service.getCommitDiff(event.sender.id, profileIdArg(profileId), repoIdArg(repoId), commitOid(oid), path)
  })
  handle('desktop:git-log-page', async (service, event, profileId: unknown, repoId: unknown, revision: unknown, limit: unknown, skip: unknown, cursor: unknown) => {
    const headOid = commitOid(revision)
    if (cursor !== null && (typeof cursor !== 'string' || !/^[0-9a-f]{64}$/.test(cursor))) throw new Error('Invalid history cursor')
    return service.getLogPage(event.sender.id, profileIdArg(profileId), repoIdArg(repoId), boundedInteger(limit, 'limit', 1, 200), boundedInteger(skip, 'offset', 0, 100_000), headOid, cursor)
  })
  // Turn checkpoints live in the app's own store: these read that store and never run Git in the project.
  const turnArgs = (sessionId: unknown, turn: unknown): [string, number] => {
    if (typeof sessionId !== 'string' || !isValidSessionId(sessionId)) throw new Error('Invalid session')
    return [sessionId, boundedInteger(turn, 'turn', 1, 1_000_000_000)]
  }
  const turnStore = async (service: GitService, event: GitIpcEvent, profileId: unknown, repoId: unknown): Promise<{ store: CheckpointStore; root: string } | null> => {
    const root = service.repoRootFor(event.sender.id, profileIdArg(profileId), repoIdArg(repoId))
    const store = root ? await deps.checkpoints?.() ?? null : null
    return store && root ? { store, root } : null
  }
  handle('desktop:git-turns', async (service, event, profileId: unknown, repoId: unknown): Promise<GitTurnsView> => {
    const found = await turnStore(service, event, profileId, repoId)
    return found ? { available: true, turns: await found.store.listTurns(found.root) } : { available: false, turns: [] }
  })
  handle('desktop:git-turn-files', async (service, event, profileId: unknown, repoId: unknown, sessionId: unknown, turn: unknown): Promise<TurnFiles> => {
    const args = turnArgs(sessionId, turn)
    const found = await turnStore(service, event, profileId, repoId)
    if (!found) throw new Error('Turn checkpoints are not available for this repository')
    return found.store.turnFiles(found.root, ...args)
  })
  handle('desktop:git-turn-diff', async (service, event, profileId: unknown, repoId: unknown, sessionId: unknown, turn: unknown, path: unknown) => {
    const args = turnArgs(sessionId, turn)
    if (typeof path !== 'string' || !path || path.includes('\0') || path.length > 32_767) throw new Error('Invalid file path')
    const found = await turnStore(service, event, profileId, repoId)
    if (!found) throw new Error('Turn checkpoints are not available for this repository')
    return found.store.turnDiff(found.root, ...args, path)
  })
  handle('desktop:git-log', (service, event, profileId: unknown, repoId: unknown, limit: unknown, skip: unknown) =>
    service.getLog(event.sender.id, profileIdArg(profileId), repoIdArg(repoId), boundedInteger(limit, 'limit', 1, 200), boundedInteger(skip, 'offset', 0, 100_000)))
}
