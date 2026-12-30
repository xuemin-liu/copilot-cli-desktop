import { createHash, randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { redactDiagnosticText } from './desktop-diagnostics.js'
import { branchListArgs, commitArgs, commitOid, commitDiffTreeArgs, commitRenamesArgs, configGetArgs, headMessageArgs, headParentsArgs, headTreesArgs, publicationBranchesArgs, publishedRefsArgs, createBranchArgs, diffArgs, fastForwardArgs, fetchArgs, fetchRefspecsArgs, headRefArgs, logArgs, pushArgs, refFormatArgs, remoteListArgs, remoteUrlArgs, restoreArgs, stageArgs, stagedRawArgs, statusArgs, switchArgs, trackingArgs, unstageArgs, upstreamConfigArgs, worktreeListArgs, defaultBranchRefArgs, isAncestorArgs, verifyRefArgs, worktreeRemoveArgs, worktreeStatusArgs } from './git-commands.js'
import { branchNameProblem, describeSwitchFailure } from './git-branch.js'
import { DiscardRefused, checkSnapshotable, checkTrashable, pruneSnapshots, saveSnapshot, stampFiles } from './git-discard.js'
import type { Snapshot } from './git-discard.js'
import type { ProjectActivity } from './git-branch.js'
import { inspectCommitHooks, inspectHooks, PUSH_HOOKS } from './git-hooks.js'
import type { HooksInventory } from './git-hooks.js'
import { discoverRepos, inspectGitEntry, inspectRegisteredWorktree, inspectSessionWorktree, readMergeHead, sameFolder } from './git-discovery.js'
import type { DiscoveredRepo, SessionWorktree } from './git-discovery.js'
import { boundText, countStatusEntries, groupStatusEntries, parseBranches, parseLog, parseNumstat, parsePublishedRefs, parseStagedRaw, parseStatusV2, parseWorktrees, splitNul } from './git-parse.js'
import type { GitStatus, GitStatusEntry } from './git-parse.js'
import { isLocalFilesystemPath } from './external-targets.js'
import { checkCacheRoots, inspectStorage, storageCheckout, storageIndex, storageRoot, type CacheProof } from './worktree-storage.js'
import { checkRecoverySite, describeRecovery, recoverCaches, recoveryFolder, type CacheSite, type RecoveryOutcome } from './worktree-cache-recovery.js'
import type { WorktreeStorageReport } from './git-types.js'
import { gitSucceeded } from './git-runner.js'
import type { GitExecutable, GitRunOptions, GitRunResult, GitRunner } from './git-runner.js'
import { commitSelectedIndex } from './git-selected-commit.js'
import { formatReviewText, isReviewable } from './git-review-format.js'
import { GitTrustStore, configItemsHash, repoTrustKey, scanRepoConfig } from './git-trust.js'
import type { RepoConfigScan } from './git-trust.js'
import { readUntrackedFile } from './git-untracked.js'
import { inspectNotesDiff } from './git-notes-inspection.js'
import { GIT_OPEN_CANCELLED, GIT_SUBSCRIPTION_MISSING } from './git-types.js'
import type {
  GitBranchView, GitCommitDetails, GitCommitHead, GitConfirmRequest, GitDiffView, GitNotesDiff, GitHeadCommitView, GitEntryView, GitLogEntry, GitLogPage, GitOperationResult, GitProgressEvent, GitProjectView, GitRepoState, GitRepoStatusView, GitRepoSummary, GitResolverView, GitWorktreeView,
} from './git-types.js'
import { ALLOWED_PROTOCOLS, checkFetchRefspecs, checkRemoteUrl, describeSyncFailure } from './git-sync.js'
import type { SyncOperation } from './git-sync.js'
import { realPathNative } from './real-path.js'
import { isSameOrInside, TRASH_NAME } from './host-path.js'
import { UNVERIFIED_WORKTREE_MERGE, verifyWorktreeMerges, worktreeMergeKey, worktreeMergeOrigin } from './git-worktree-merge.js'
import type { WorktreeMergeCandidate, WorktreeMergeProof, WorktreeMergeResult } from './git-worktree-merge.js'
import type { GithubApi } from './workflow-github.js'

export interface GitRuntime {
  runner: GitRunner
  executable: GitExecutable
}

interface DiffSource {
  entryId: string
  entry: GitStatusEntry
  root: string
  runner: GitRunner
  signal: AbortSignal
  checkOwned(): Promise<void>
}

export interface GitServiceOptions {
  getRuntime(): Promise<GitRuntime | null>
  trustStore: Pick<GitTrustStore, keyof GitTrustStore>
  unavailableMessage?: string
  /** Folder of a workspace profile, or null when the profile is unknown. */
  resolveProject(profileId: string): string | null
  /** One call per subscription whose project view changed. */
  onChanged(subscriberId: number, profileId: string, view: GitProjectView): void
  /** Output from a running write, for example a commit hook's messages. */
  onProgress?(subscriberId: number, profileId: string, event: GitProgressEvent): void
  /** The next refresh waits this many times as long as the last one took. Tests set 0. */
  refreshGapFactor?: number
  /** How long a write waits for another process's `index.lock` before saying so. */
  lockWaitMs?: number
  lockPollMs?: number
  /** How many session folders a refresh examines. A list that is already limited to what the panel can hold sets its own. */
  maxSessionWorktrees?: number
  /** The WSL host coordinates usage and removal separately from local storage and merge checks. */
  listWorktreesOnly?: boolean
  /** The largest hook that can be hashed for approval; a bigger one can never be approved. Tests lower it. */
  maxHookBytes?: number
  /** Whether a Copilot session is working in this project. A branch switch is refused while one is. */
  sessionActivity?(profileId: string): ProjectActivity | Promise<ProjectActivity>
  /** The session asked to resolve a pull in the repository at `folder`, if any. While it is `working`, every write the panel
   * asks for in that repository is refused, so the two never race; it is shown on the repository's summary too. */
  resolverFor?(folder: string): GitResolverView | null
  /** The folders the profile's Copilot sessions report as their cwd. Those that are linked worktrees of a listed
   * repository are shown as repositories of their own, for as long as a session reports them. */
  sessionWorktrees?(profileId: string): readonly string[]
  /**
   * Replaces the check of which session folder is a worktree to list, for a service whose project folder may be a
   * subfolder of its repository or itself a linked worktree (a WSL workspace): the folder as a worktree of the
   * project's repository, or null. Asked when the list is built and again before every command in such a worktree,
   * so it also says whether the folder is still one the sessions run in.
   */
  sessionWorktreeOwner?(folder: string): Promise<SessionWorktree | null>
  /** One entry per live session of the whole app (anything but completed or crashed), whichever profile it belongs to:
   * the folder it reports, or null when it has not said. A worktree removal is refused while any live session runs in
   * it, and while any live session's folder is unknown or cannot be resolved, because it might be that one. The
   * profile id is the one asking; a session in another profile can run in the same folder, so it is not a filter. */
  liveSessionFolders?(profileId: string): ReadonlyArray<string | null>
  /** Other Desktop processes that can be running inside a linked checkout. */
  storageTerminalFolders?(): readonly string[]
  /** Reviewer areas have a separate lifetime and cleanup owner. */
  storageReviewerRoot?: string
  /** Set where caches can never be moved (the Linux worker of a WSL workspace). Every storage report then carries
   * this reason and offers nothing to select, a move is refused outright, and trust is read for the selected
   * repository only: an unused linked checkout is not a folder the host answers for. */
  storageReadOnly?: string
  /** Serialize the confirmed cache operation with a session reopening in the same checkout. */
  withStorageWorktree?<T>(folder: string, operation: () => Promise<T>): Promise<T>
  /** Read-only GitHub API in the app's neutral working directory. */
  worktreeGithubApi?(signal: AbortSignal): Promise<GithubApi>
  /** Ask the person in a native window. Without it, anything that needs a confirmation is refused. */
  confirm?(profileId: string, request: GitConfirmRequest, subscriberId?: number): Promise<boolean>
  /** WSL builds the dialog on the host from the original request and these verified fields. */
  confirmSwitch?(prompt: { repo: string; from: string | null; to: string; changes: number }, signal: AbortSignal): Promise<boolean>
  /** A remote request can be cancelled even before it reaches the write queue. */
  writeSignal?(): AbortSignal | undefined
  /** Closing a WSL view may abandon a pending decision, but must not interrupt an approved write. */
  onWriteStart?(): void
  /** A folder the app owns, where a copy of each tracked file is saved before its changes are discarded. Without it none can be. */
  snapshotDirectory?: string
  /** Move a file or folder to the Recycle Bin. Without it no untracked item can be discarded. */
  trash?(absolutePath: string): Promise<void>
  /** Private Linux storage and a host-owned prompt instead of local trash and retention. */
  recovery?: {
    directory: string
    prepare(repo: string, sources: string[]): Promise<void>
    verifyStorage(path: string): Promise<void>
    /** `stillOwned` runs after the storage work, immediately before the item is moved; it throws to leave it in place. */
    move(repo: string, source: string, signal: AbortSignal, stillOwned?: () => Promise<void>): Promise<void>
    confirm(repo: string, tracked: string[], untracked: string[]): Promise<boolean>
  }
  /** Limits on the saved copies, and the clock; tests lower and fix them. */
  maxSnapshotFileBytes?: number
  maxSnapshotTotalBytes?: number
  now?(): Date
  /** True while refreshing must not start (shutdown, migration, window hidden). Checked before every refresh. */
  shouldPause?(): boolean
  discover?: typeof discoverRepos
  debounceMs?: number
  fallbackMs?: number
  concurrency?: number
}

type WorktreeLocalCheck = { identity: string; storage?: { site: CacheSite; stillIdle(): boolean } }
  | { reason: string; code: GitOperationResult['reason']; unverified?: true }
interface StorageRequest {
  subscriberId: number
  profileId: string
  repoId: string
  request: string
  path: string
  expected: GitCommitHead
  controller: AbortController
}
interface StoragePreview extends StorageRequest {
  repo: RepoRuntime
  identity: string
  expires: number
  choices: Map<string, CacheProof>
  used: boolean
}
type WorktreePreview = { key: string; request: string | undefined; expires: number; result: Promise<Map<string, WorktreeMergeResult>> }
const WORKTREE_PREVIEW_TTL_MS = 20_000

/** A caller used an id or generation that no longer matches the repository's current state. */
export class GitStaleError extends Error {
  constructor(message = 'The file list changed. Refresh and try again.') {
    super(message)
    this.name = 'GitStaleError'
  }
}

/** The caller closed the panel (or its renderer went away) before the request finished. */
export class GitCancelledError extends Error {
  constructor(message = 'Cancelled') {
    super(message)
    this.name = 'GitCancelledError'
  }
}

/** Carries a finished refusal out of the lock-wait loop, so a check that fails on a retry still ends as a normal result. */
class WriteRefused extends Error {
  constructor(readonly result: GitOperationResult) {
    super(result.message)
    this.name = 'WriteRefused'
  }
}

interface RepoRuntime {
  id: string
  discovered: DiscoveredRepo
  state: GitRepoState
  error: string | null
  scan: RepoConfigScan | null
  generation: number
  signature: string
  status: GitStatus | null
  entries: Map<string, GitStatusEntry>
  statusView: GitRepoStatusView | null
  /** Tail of this repository's write queue: writes run one at a time, in order. */
  writeQueue: Promise<unknown>
  /** Writes queued or running on this repository. */
  pendingWrites: number
  /** Cancel handle of the write running now, if any. */
  writeAbort: AbortController | null
  /** For a worktree: the id of the repository it belongs to. */
  worktreeOfId: string | null
  /** Ordered merge parents, including after the last conflict has been resolved. */
  mergeHead: string | null
  /** See `worktreeContentStamp`. */
  contentStamp: string
}

interface ProjectRuntime {
  key: string
  path: string
  repos: Map<string, RepoRuntime>
  /** The last discovery result; session worktrees are added on top of it at every refresh. */
  discoveredRepos: DiscoveredRepo[]
  notes: string[]
  truncated: boolean
  discovered: boolean
  stale: boolean
  view: GitProjectView | null
  viewJson: string
  abort: AbortController
  refreshing: Promise<void> | null
  again: boolean
  rescanNext: boolean
  debounce: NodeJS.Timeout | undefined
  fallback: NodeJS.Timeout | undefined
  lastDuration: number
  lastFinished: number
}

const MAX_DIFF_BYTES = 512 * 1024
/** Session folders examined per refresh, unless `maxSessionWorktrees` says otherwise. */
const MAX_SESSION_WORKTREES = 24
const STATUS_TIMEOUT_MS = 30_000
/** Shown in place of the file list. Nothing is listed, so nothing can be staged or discarded by mistake. */
export const STATUS_TOO_LARGE_MESSAGE = 'This repository has too many changed files to list here (the list is over 4 MB). Use a terminal for it, or commit, stash or ignore some of the changes first.'
/** How many changed files are checked for a newer edit. Past this, the selected diff refreshes as it did before: on focus. */
const CONTENT_STAMP_FILES = 400

/**
 * Changes when a changed file is edited again, but not when it is only staged. The status list cannot show that: the file was "modified"
 * before and is "modified" after, so nothing in the list changes and a diff that is open stays as it was.
 */
export async function worktreeContentStamp(root: string, entries: readonly GitStatusEntry[]): Promise<string> {
  const hash = createHash('sha256')
  const unstaged = (entry: GitStatusEntry): boolean => entry.kind === 'untracked' || entry.kind === 'unmerged' || entry.worktree !== '.'
  const files = entries.filter(entry => !entry.isDirectory && !entry.submodule)
  // Past the limit, unstaged files matter more. In the order of their paths, because staging moves a file in the list.
  const changed = [...files.filter(unstaged), ...files.filter(entry => !unstaged(entry))].slice(0, CONTENT_STAMP_FILES)
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  const facts = await Promise.all(changed.map(entry => lstat(join(root, entry.path)).then(info => `${info.mtimeMs}:${info.size}`, () => 'gone')))
  changed.forEach((entry, index) => hash.update(`${entry.path}\0${facts[index]}\0`))
  return hash.digest('hex').slice(0, 16)
}
const UNAVAILABLE_MESSAGE = 'Git was not found. Install Git for Windows to use the Git panel.'

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/, 1)[0]?.slice(0, 300) ?? ''
}

function describeFailure(result: GitRunResult, what: string, repoRoot: string): string {
  if (result.timedOut) return `${what} timed out`
  const line = redactDiagnosticText(firstLine(result.stderr))
  if (/dubious ownership/i.test(result.stderr)) {
    return `${line || 'git does not trust this folder'}. To allow it, run: git config --global --add safe.directory "${repoRoot.replace(/\\/g, '/')}"`
  }
  return line || `${what} failed (exit ${result.exitCode ?? 'none'})`
}

/** The failure every write shares: another process holds the index lock. Git says so when it cannot create `index.lock`. */
export function isIndexLockFailure(result: GitRunResult): boolean {
  return result.exitCode !== 0 && result.stderr.includes('index.lock') && /File exists|another git process/i.test(result.stderr)
}

/** The branch, commit and upstream shown when a pull or push was requested. */
export interface ExpectedBranch {
  branch: string
  headOid: string
  upstream: string | null
}

/** What a branch change was asked from: the current branch (null while detached) and its commit. */
export interface ExpectedHead {
  branch: string | null
  headOid: string
}

/** Missing remote refs are inconclusive when a narrow clone cannot resolve its configured upstream. */
async function publicationRefs(run: (args: string[]) => Promise<GitRunResult>, oid: string, pushed: ReadonlyMap<string, string>): Promise<string[] | null> {
  const published = await run(publishedRefsArgs(oid))
  if (!gitSucceeded(published)) return null
  const names = parsePublishedRefs(published.stdout.toString('utf8'))
  if (names.length > 0) return names
  const pushedTo = pushed.get(oid)
  if (pushedTo) return [pushedTo]
  // Publishing a branch also publishes its ancestors, even on branches without tracking config of their own.
  // A mapped ref that hasn't been created or was pruned is different from an upstream with no fetch mapping.
  const branches = await run(publicationBranchesArgs(oid))
  if (!gitSucceeded(branches)) return null
  const unmapped = new Set<string>()
  for (const line of branches.stdout.toString('utf8').split(/\r?\n/)) {
    const [ref, tracking, tip] = line.split('\0')
    const destination = tip && pushed.get(tip)
    if (destination) return [destination]
    if (ref?.startsWith('refs/heads/') && !tracking) unmapped.add(`branch.${ref.slice('refs/heads/'.length)}.merge`)
  }
  // Even after a branch has moved, a successful push still covers the history of the old tip.
  // Exclude all known published histories in one walk. An empty result means the candidate was included.
  if (pushed.size) {
    const local = await run(['rev-list', '-1', '--ignore-missing', oid, '--not', ...pushed.keys()])
    if (!gitSucceeded(local) || local.stdout.toString('utf8').trim() !== oid) return null
  }
  if (!unmapped.size) return []
  const merges = await run(['config', '--null', '--name-only', '--get-regexp', '^branch[.].+[.]merge$'])
  if (merges.exitCode === 1 && !merges.timedOut && !merges.cancelled && !merges.stdoutTruncated && !merges.stderr) return []
  if (!gitSucceeded(merges)) return null
  return merges.stdout.toString('utf8').split('\0').some(key => unmapped.has(key)) ? null : []
}

/** What git and its hooks printed, redacted and cut to the last few thousand characters. */
function tailOutput(result: GitRunResult): string {
  const text = redactDiagnosticText(`${result.stdout.toString('utf8')}${result.stderr}`).replace(/\r\n/g, '\n').trim()
  return text.length > 4_000 ? `…${text.slice(-3_999)}` : text
}

async function mapLimit<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) await task(items[next++]!)
  })
  await Promise.all(workers)
}

export class GitService {
  // Successful publishes are evidence even when the fetch mapping omits the branch or saving its config failed.
  private readonly recentPublications = new Map<string, string>()
  private publishedTips(root: string): Map<string, string> {
    const tips = new Map<string, string>()
    for (const [key, destination] of this.recentPublications) {
      if (key.startsWith(root + '\0')) tips.set(key.slice(root.length + 1), destination)
    }
    return tips
  }

  private readonly projects = new Map<string, ProjectRuntime>()
  /** subscriber (a webContents id) -> profile id -> project */
  private readonly subscriptions = new Map<number, Map<string, ProjectRuntime>>()
  /** Opens still in flight, by `subscriber:profile`. Releasing the subscriber removes its entry, which cancels the open. */
  private readonly opening = new Map<string, symbol>()
  /** Writes in flight. They outlive a closed panel (the user asked for them) but not the app. */
  private readonly writeControllers = new Set<AbortController>()
  private readonly inspections = new Set<StorageRequest & { done: Promise<WorktreeStorageReport> }>()
  private readonly storagePreviews = new Map<number, StoragePreview>()
  private readonly recovering = new Set<{ preview: StoragePreview; done: Promise<RecoveryOutcome> }>()
  private readonly removing = new Set<{ path: string }>()
  private readonly worktreePreviews = new Map<string, WorktreePreview>()
  private nextRepoNumber = 1
  private paused = false
  private disposed = false
  private runtime: Promise<GitRuntime | null> | null = null
  private runtimeFailedAt = 0

  constructor(private readonly options: GitServiceOptions) {}

  // ---- subscriptions ----------------------------------------------------------------------------

  async subscribe(subscriberId: number, profileId: string): Promise<GitProjectView> {
    if (this.disposed) throw new Error('The git service has stopped')
    const folder = this.options.resolveProject(profileId)
    if (!folder) throw new Error('Unknown workspace')
    // The open is cancellable until it returns: closing the panel or losing the renderer while the folder is being
    // resolved must not leave a subscription (and its timers) behind.
    const openKey = `${subscriberId}:${profileId}`
    const token = Symbol('open')
    this.opening.set(openKey, token)
    try {
      return await this.openSubscription(subscriberId, profileId, folder, openKey, token)
    } finally {
      if (this.opening.get(openKey) === token) this.opening.delete(openKey)
    }
  }

  private async openSubscription(subscriberId: number, profileId: string, folder: string, openKey: string, token: symbol): Promise<GitProjectView> {
    const cancelled = (): boolean => this.disposed || this.opening.get(openKey) !== token
    let canonical: string
    try { canonical = await realPathNative(folder) } catch { throw new Error('The workspace folder is not available') }
    if (cancelled()) throw new GitCancelledError(GIT_OPEN_CANCELLED)
    const key = repoTrustKey(canonical)
    let project = this.projects.get(key)
    if (!project) {
      project = {
        key, path: canonical, repos: new Map(), discoveredRepos: [], notes: [], truncated: false, discovered: false, stale: false, view: null, viewJson: '',
        abort: new AbortController(), refreshing: null, again: false, rescanNext: false,
        debounce: undefined, fallback: undefined, lastDuration: 0, lastFinished: 0,
      }
      this.projects.set(key, project)
    }
    // The workspace's folder moved (a repaired workspace keeps its id): let go of the old folder's project first. Releasing
    // the subscriber's last project drops its map, so the map is looked up again afterwards.
    const previous = this.subscriptions.get(subscriberId)?.get(profileId)
    if (previous && previous !== project) this.release(subscriberId, profileId)
    let mine = this.subscriptions.get(subscriberId)
    if (!mine) { mine = new Map(); this.subscriptions.set(subscriberId, mine) }
    mine.set(profileId, project)
    await this.refreshProject(project, true)
    if (cancelled()) throw new GitCancelledError(GIT_OPEN_CANCELLED)
    if (this.projects.get(key) === project) this.arm(project)
    // Minimizing can interrupt the first refresh after the subscriber is registered. Let the panel retry this open.
    if (!project.view) throw new GitCancelledError(GIT_OPEN_CANCELLED)
    return project.view
  }

  unsubscribe(subscriberId: number, profileId: string): void {
    this.opening.delete(`${subscriberId}:${profileId}`)
    this.release(subscriberId, profileId)
  }

  /** Called when a renderer reloads, crashes or closes: nothing it started may keep running. */
  unsubscribeAll(subscriberId: number): void {
    for (const key of [...this.opening.keys()]) if (key.startsWith(`${subscriberId}:`)) this.opening.delete(key)
    for (const profileId of [...(this.subscriptions.get(subscriberId)?.keys() ?? [])]) this.release(subscriberId, profileId)
    this.subscriptions.delete(subscriberId)
  }

  hasSubscribers(): boolean {
    return this.projects.size > 0
  }

  private release(subscriberId: number, profileId: string): void {
    this.revokeStorage(scan => scan.subscriberId === subscriberId && scan.profileId === profileId)
    const mine = this.subscriptions.get(subscriberId)
    const project = mine?.get(profileId)
    if (!mine || !project) return
    mine.delete(profileId)
    if (mine.size === 0) this.subscriptions.delete(subscriberId)
    if (![...this.subscriptions.values()].some(entries => [...entries.values()].includes(project))) this.stopProject(project)
  }

  private stopProject(project: ProjectRuntime): void {
    clearTimeout(project.debounce)
    clearTimeout(project.fallback)
    project.abort.abort()
    this.projects.delete(project.key)
  }

  private projectFor(subscriberId: number, profileId: string): ProjectRuntime {
    const project = this.subscriptions.get(subscriberId)?.get(profileId)
    if (!project) throw new Error(GIT_SUBSCRIPTION_MISSING)
    return project
  }

  /**
   * The folder of a repository the panel lists, for data kept outside Git's reach (turn checkpoints). Null for the
   * repository above the project folder, which has none.
   */
  repoRootFor(subscriberId: number, profileId: string, repoId: string): string | null {
    const repo = this.repoFor(this.projectFor(subscriberId, profileId), repoId)
    return repo.discovered.kind === 'parent' ? null : repo.discovered.root
  }

  private repoFor(project: ProjectRuntime, repoId: string): RepoRuntime {
    for (const repo of project.repos.values()) if (repo.id === repoId) return repo
    throw new GitStaleError('That repository is no longer in this project. Rescan and try again.')
  }

  // ---- refresh scheduling -----------------------------------------------------------------------

  private isPaused(): boolean {
    return this.paused || this.disposed || (this.options.shouldPause?.() ?? false)
  }

  /** Window hidden or restored. Pausing also cancels work in flight. */
  setPaused(paused: boolean): void {
    if (this.paused === paused) return
    this.paused = paused
    if (paused) this.revokeStorage(() => true)
    for (const project of this.projects.values()) {
      if (paused) {
        clearTimeout(project.debounce)
        project.debounce = undefined
        project.abort.abort()
        project.abort = new AbortController()
      } else {
        this.schedule(project, 0)
      }
    }
  }

  /** Something that probably changed files happened (a session finished a tool call, the window gained focus). */
  requestRefresh(profileId: string): void {
    for (const mine of this.subscriptions.values()) {
      const project = mine.get(profileId)
      if (project) { this.schedule(project, this.options.debounceMs ?? 400); return }
    }
  }

  private schedule(project: ProjectRuntime, delay: number): void {
    if (this.isPaused() || project.debounce) return
    // Adaptive spacing: never start the next refresh sooner than three times the last one took.
    const minGap = Math.min(10_000, project.lastDuration * (this.options.refreshGapFactor ?? 3)) - (Date.now() - project.lastFinished)
    project.debounce = setTimeout(() => {
      project.debounce = undefined
      void this.refreshProject(project).catch(() => undefined)
    }, Math.max(delay, minGap, 0))
    project.debounce.unref?.()
  }

  private arm(project: ProjectRuntime): void {
    clearTimeout(project.fallback)
    project.fallback = setTimeout(() => {
      const refresh = this.isPaused() ? Promise.resolve() : this.refreshProject(project)
      void refresh.catch(() => undefined).finally(() => { if (this.projects.get(project.key) === project) this.arm(project) })
    }, this.options.fallbackMs ?? 20_000)
    project.fallback.unref?.()
  }

  async rescan(subscriberId: number, profileId: string): Promise<GitProjectView> {
    const project = this.projectFor(subscriberId, profileId)
    this.revokeStorage(scan => this.subscriptions.get(scan.subscriberId)?.get(scan.profileId) === project)
    if (!await this.forceRefresh(project, { subscriberId, profileId, rescan: true })) {
      throw new GitCancelledError()
    }
    return this.viewOf(project)
  }

  /**
   * Wait for any in-flight refresh to finish and then run a fresh forced refresh, so explicit mutations (`rescan`,
   * `trust`, `statusAfterWrite`) never join an older refresh that started before the mutation or discovery flag.
   */
  private async forceRefresh(
    project: ProjectRuntime,
    options?: { subscriberId?: number; profileId?: string; rescan?: boolean },
  ): Promise<boolean> {
    const stillActive = (): boolean => {
      if (this.disposed || this.projects.get(project.key) !== project) return false
      if (options?.subscriberId !== undefined && options.profileId !== undefined) {
        return this.subscriptions.get(options.subscriberId)?.get(options.profileId) === project
      }
      return true
    }
    while (project.refreshing) {
      await project.refreshing.catch(() => undefined)
      if (!stillActive()) return false
    }
    if (!stillActive()) return false
    if (options?.rescan) project.rescanNext = true
    await this.refreshProject(project, true)
    return stillActive()
  }

  /**
   * `force` is for something the user just asked for (open, rescan, trust, read a status): it runs even while background
   * refreshing is paused, because a hidden window must not make an explicit request return nothing. Shutdown still wins.
   */
  private refreshProject(project: ProjectRuntime, force = false): Promise<void> {
    if (this.disposed || (!force && this.isPaused())) return Promise.resolve()
    if (project.refreshing) { project.again = true; return project.refreshing }
    const run = this.doRefresh(project).finally(() => {
      project.refreshing = null
      if (project.again && this.projects.get(project.key) === project) { project.again = false; this.schedule(project, 0) }
    })
    project.refreshing = run
    return run
  }

  private async getRuntime(): Promise<GitRuntime | null> {
    if (this.runtime && (await this.runtime !== null || Date.now() - this.runtimeFailedAt < 10_000)) return this.runtime
    this.runtime = this.options.getRuntime().catch(() => null)
    const value = await this.runtime
    if (!value) this.runtimeFailedAt = Date.now()
    return value
  }

  private async doRefresh(project: ProjectRuntime): Promise<void> {
    const started = Date.now()
    const signal = project.abort.signal
    const runtime = await this.getRuntime()
    if (signal.aborted) return
    if (!runtime) {
      project.view = this.emptyView(null)
      this.publish(project)
      return
    }
    try {
      if (!project.discovered || project.rescanNext) {
        const found = await (this.options.discover ?? discoverRepos)(project.path)
        if (signal.aborted) return
        project.rescanNext = false
        project.discoveredRepos = found.repos
        project.notes = found.notes
        project.truncated = found.truncated
        project.discovered = true
      }
      // Worktrees that Copilot sessions run in are listed beside the discovered repositories, for as long as a session
      // reports one and the folder still is a worktree of a listed repository; a removed worktree drops out here.
      const worktrees = await this.sessionWorktreeRepos(project)
      if (signal.aborted) return
      this.reconcile(project, [...project.discoveredRepos, ...worktrees])
      await mapLimit([...project.repos.values()], this.options.concurrency ?? 3, repo => this.refreshRepo(project, repo, runtime, signal))
      if (signal.aborted) return
      project.stale = false
    } catch (error) {
      if (signal.aborted) return
      project.stale = true
      project.notes = [`Could not inspect this folder: ${redactDiagnosticText(error instanceof Error ? error.message : String(error))}`]
    }
    if (signal.aborted) return
    project.view = this.buildView(project, runtime)
    project.lastDuration = Date.now() - started
    project.lastFinished = Date.now()
    this.publish(project)
  }

  private reconcile(project: ProjectRuntime, discovered: readonly DiscoveredRepo[]): void {
    const seen = new Set<string>()
    for (const found of discovered) {
      const key = repoTrustKey(found.root)
      seen.add(key)
      const existing = project.repos.get(key)
      if (existing) { existing.discovered = found; continue }
      project.repos.set(key, {
        id: `repo-${this.nextRepoNumber++}`, discovered: found, state: 'ready', error: null, scan: null, worktreeOfId: null,
        generation: 0, signature: '', status: null, entries: new Map(), statusView: null,
        writeQueue: Promise.resolve(), pendingWrites: 0, writeAbort: null, mergeHead: null, contentStamp: '',
      })
    }
    for (const key of [...project.repos.keys()]) if (!seen.has(key)) project.repos.delete(key)
    for (const repo of project.repos.values()) {
      const main = repo.discovered.worktreeOf
      repo.worktreeOfId = main ? project.repos.get(repoTrustKey(main))?.id ?? null : null
    }
  }

  private async sessionWorktreeRepos(project: ProjectRuntime): Promise<DiscoveredRepo[]> {
    if (!this.options.sessionWorktrees) return []
    const cwds = new Set<string>()
    for (const mine of this.subscriptions.values()) {
      for (const [profileId, candidate] of mine) if (candidate === project) for (const cwd of this.options.sessionWorktrees(profileId)) cwds.add(cwd)
    }
    // A worktree of the project's own repositories only; the parent repository above the project is not followed.
    const mains = new Set(project.discoveredRepos.filter(repo => repo.kind !== 'parent').map(repo => repoTrustKey(repo.root)))
    const result: DiscoveredRepo[] = []
    const seen = new Set<string>()
    for (const cwd of [...cwds].slice(0, this.options.maxSessionWorktrees ?? MAX_SESSION_WORKTREES)) {
      const found = this.options.sessionWorktreeOwner ? await this.options.sessionWorktreeOwner(cwd)
        : await inspectSessionWorktree(cwd, mainRoot => mains.has(repoTrustKey(mainRoot)))
      if (!found) continue
      const key = repoTrustKey(found.root)
      if (seen.has(key) || mains.has(key)) continue
      seen.add(key)
      result.push({ root: found.root, relativePath: found.root, kind: 'worktree', issue: found.issue, worktreeOf: found.mainRoot })
    }
    return result
  }

  private markError(repo: RepoRuntime, message: string): void {
    repo.state = 'error'
    repo.mergeHead = null
    repo.error = message
    repo.status = null
    repo.statusView = null
    repo.entries = new Map()
    repo.scan = null
  }

  /**
   * A worktree entry is only as safe as its ownership: its pointers can be redirected while it is listed, and a session
   * worktree stops being the project's when its last session closes. Returns false, with the repository marked, when
   * the folder is no longer a worktree of the repository it was accepted for. Other entries have nothing to check.
   */
  private async ownedWorktree(repo: RepoRuntime): Promise<boolean> {
    if (repo.discovered.kind !== 'worktree') return true
    const root = repo.discovered.root
    const main = repo.discovered.worktreeOf
    const owned = this.options.sessionWorktreeOwner ? await this.options.sessionWorktreeOwner(root)
      : main ? await inspectSessionWorktree(root, candidate => repoTrustKey(candidate) === repoTrustKey(main)) : null
    if (!owned) { this.markError(repo, 'This folder is no longer a worktree of its repository'); return false }
    if (owned.issue) { this.markError(repo, owned.issue); return false }
    return true
  }

  /**
   * Everything that must hold before git is pointed at a repository: its `.git` pointers stay on local storage, git is
   * recent enough, and its own config either names no program or the user has accepted exactly that config. It runs before
   * every git command, not only at discovery, because the CLI or another process can change `.git` while the panel is open.
   * Returns false, with the repository's state updated, when git must not be run.
   */
  private async passGate(repo: RepoRuntime, runtime: GitRuntime, signal: AbortSignal): Promise<boolean> {
    const root = repo.discovered.root
    const entry = await inspectGitEntry(root)
    if (!entry) { this.markError(repo, 'The .git entry is gone'); return false }
    if (entry.issue ?? repo.discovered.issue) { this.markError(repo, entry.issue ?? repo.discovered.issue ?? 'Not safe to open'); return false }
    if (!await this.ownedWorktree(repo)) return false
    if (!runtime.executable.supported) { this.markError(repo, `${runtime.executable.version.text} is older than the supported minimum (2.30)`); return false }
    try {
      const scan = await scanRepoConfig(runtime.runner, root, signal, this.options.trustStore)
      if (signal.aborted) return false
      repo.scan = scan
      if (scan.items.length > 0 && !(await this.options.trustStore.isTrusted(root, scan.hash))) {
        repo.state = 'needs-review'
        repo.mergeHead = null
        repo.error = null
        repo.status = null
        repo.statusView = null
        repo.entries = new Map()
        return false
      }
      return true
    } catch (error) {
      if (signal.aborted) return false
      this.markError(repo, redactDiagnosticText(error instanceof Error ? error.message : String(error)).slice(0, 300))
      return false
    }
  }

  private async refreshRepo(project: ProjectRuntime, repo: RepoRuntime, shared: GitRuntime, signal: AbortSignal): Promise<void> {
    const runtime = this.guarded(project, repo, shared)
    const root = repo.discovered.root
    const fail = (message: string): void => this.markError(repo, message)
    try {
      if (!(await this.passGate(repo, runtime, signal))) return
      const result = await runtime.runner.run({
        cwd: root, args: statusArgs(repo.discovered.kind === 'parent' ? 'no' : 'normal'), signal, timeoutMs: STATUS_TIMEOUT_MS,
      })
      if (result.cancelled || signal.aborted) return
      // Checked before success: a list cut off mid-record cannot be parsed, and the runner stops Git when it passes the limit.
      if (result.stdoutTruncated) return fail(STATUS_TOO_LARGE_MESSAGE)
      if (!gitSucceeded(result)) return fail(describeFailure(result, 'git status', root))
      const status = parseStatusV2(result.stdout.toString('utf8'))
      const mergeHead = await readMergeHead(root)
      if (mergeHead && !status.branch.oid) return fail('Cannot finish a merge without a current commit.')
      const contentStamp = await worktreeContentStamp(root, status.entries)
      if (signal.aborted) return
      repo.mergeHead = mergeHead
      repo.contentStamp = contentStamp
      this.applyStatus(repo, status)
    } catch (error) {
      if (signal.aborted) return
      fail(redactDiagnosticText(error instanceof Error ? error.message : String(error)).slice(0, 300))
    }
  }

  private applyStatus(repo: RepoRuntime, status: GitStatus): void {
    repo.state = 'ready'
    repo.error = null
    repo.status = status
    const merge = repo.mergeHead && [status.branch.head, status.branch.oid, repo.mergeHead]
    const signature = JSON.stringify([status.entries, status.totalEntries, status.truncated, merge])
    if (signature !== repo.signature || !repo.statusView) {
      if (signature !== repo.signature) repo.generation++
      repo.signature = signature
      repo.entries = new Map()
      const views = new Map<GitStatusEntry, GitEntryView>()
      status.entries.forEach((entry, index) => {
        const id = `e${repo.generation}-${index}`
        repo.entries.set(id, entry)
        views.set(entry, {
          id, path: entry.path, originalPath: entry.originalPath, kind: entry.kind, index: entry.index, worktree: entry.worktree,
          isDirectory: entry.isDirectory, submodule: entry.submodule,
        })
      })
      const grouped = groupStatusEntries(status.entries)
      const toViews = (entries: GitStatusEntry[]): GitEntryView[] => entries.map(entry => views.get(entry)!)
      repo.statusView = {
        repoId: repo.id, generation: repo.generation, summary: this.summarize(repo),
        staged: toViews(grouped.staged), unstaged: toViews(grouped.unstaged), untracked: toViews(grouped.untracked), conflicted: toViews(grouped.conflicted),
        totalEntries: status.totalEntries, truncated: status.truncated,
      }
    }
    // Branch, upstream and ahead/behind can change while the file list does not, so the summary is rebuilt on every read.
    // The entry ids and generation above stay put.
    if (repo.statusView) repo.statusView = { ...repo.statusView, summary: this.summarize(repo) }
  }

  // ---- views --------------------------------------------------------------------------------------

  private summarize(repo: RepoRuntime): GitRepoSummary {
    const branch = repo.status?.branch
    const relative = repo.discovered.relativePath
    const counts = repo.status ? countStatusEntries(repo.status.entries) : null
    const mainRoot = repo.discovered.worktreeOf ?? null
    const worktreeGroup = mainRoot ? {
      id: createHash('sha256').update(repoTrustKey(mainRoot)).digest('hex').slice(0, 16),
      name: mainRoot.split(/[\\/]/).filter(Boolean).at(-1) ?? mainRoot,
    } : null
    return {
      id: repo.id,
      name: repo.discovered.root.split(/[\\/]/).filter(Boolean).at(-1) ?? repo.discovered.root,
      relativePath: relative,
      folder: repo.discovered.root,
      merging: repo.mergeHead !== null,
      resolver: this.options.resolverFor?.(repo.discovered.root) ?? null,
      kind: repo.discovered.kind,
      worktreeOf: repo.worktreeOfId,
      linkedWorktree: repo.discovered.kind === 'worktree' || mainRoot !== null,
      worktreeGroup,
      state: repo.state,
      statusLoaded: repo.status !== null,
      branch: branch?.head ?? null,
      detached: branch?.detached ?? false,
      upstream: branch?.upstream ?? null,
      ahead: branch?.ahead ?? null,
      behind: branch?.behind ?? null,
      generation: repo.generation,
      contentStamp: repo.contentStamp,
      headOid: branch?.oid ?? null,
      changeCount: repo.status ? repo.status.entries.filter(entry => entry.kind !== 'ignored').length + Math.max(0, repo.status.totalEntries - repo.status.entries.length) : 0,
      stagedCount: counts?.staged ?? 0,
      unstagedCount: counts?.unstaged ?? 0,
      untrackedCount: counts?.untracked ?? 0,
      conflictCount: counts?.conflicted ?? 0,
      statusTruncated: repo.status?.truncated ?? false,
      error: repo.error,
      reviewItems: repo.state === 'needs-review' ? repo.scan?.items ?? [] : [],
      configHash: repo.state === 'needs-review' ? repo.scan?.hash ?? null : null,
    }
  }

  private viewOf(project: ProjectRuntime): GitProjectView {
    if (!project.view) throw new Error('The refresh was cancelled. Try again.')
    return project.view
  }

  private emptyView(runtime: GitRuntime | null): GitProjectView {
    return {
      git: runtime
        ? { available: true, version: runtime.executable.version.text, supported: runtime.executable.supported, error: runtime.executable.supported ? null : `${runtime.executable.version.text} is older than the supported minimum (2.30)` }
        : { available: false, version: null, supported: false, error: this.options.unavailableMessage ?? UNAVAILABLE_MESSAGE },
      repos: [], truncated: false, notes: [], stale: false,
    }
  }

  private buildView(project: ProjectRuntime, runtime: GitRuntime): GitProjectView {
    const base = this.emptyView(runtime)
    return { ...base, repos: [...project.repos.values()].map(repo => this.summarize(repo)), truncated: project.truncated, notes: project.notes, stale: project.stale }
  }

  private publish(project: ProjectRuntime): void {
    const view = project.view
    if (!view) return
    const json = JSON.stringify(view)
    if (json === project.viewJson) return
    project.viewJson = json
    for (const [subscriberId, mine] of this.subscriptions) {
      for (const [profileId, candidate] of mine) if (candidate === project) this.options.onChanged(subscriberId, profileId, view)
    }
  }

  // ---- reads --------------------------------------------------------------------------------------

  async getStatus(subscriberId: number, profileId: string, repoId: string): Promise<GitRepoStatusView> {
    const project = this.projectFor(subscriberId, profileId)
    this.repoFor(project, repoId)
    await this.refreshProject(project, true)
    const current = this.repoFor(project, repoId)
    if (current.statusView) return current.statusView
    return {
      repoId, generation: current.generation, summary: this.summarize(current), staged: [], unstaged: [], untracked: [], conflicted: [],
      totalEntries: 0, truncated: false,
    }
  }

  /** With `wholeFile`, the diff carries every unchanged line as context (an untracked file is always shown whole). */
  async getDiff(subscriberId: number, profileId: string, repoId: string, entryId: string, staged: boolean, wholeFile = false): Promise<GitDiffView> {
    return this.readDiff(await this.diffSource(subscriberId, profileId, repoId, entryId), staged, wholeFile)
  }

  async getNotesDiff(subscriberId: number, profileId: string, repoId: string, entryId: string, staged: boolean, wholeFile: boolean): Promise<GitNotesDiff> {
    const source = await this.diffSource(subscriberId, profileId, repoId, entryId)
    const view = await this.readDiff(source, staged, wholeFile)
    return inspectNotesDiff(view, source, staged, wholeFile)
  }

  private async diffSource(subscriberId: number, profileId: string, repoId: string, entryId: string): Promise<DiffSource> {
    const project = this.projectFor(subscriberId, profileId)
    const repo = this.repoFor(project, repoId)
    const runtime = await this.runtimeFor(project, repo)
    if (!runtime || repo.state !== 'ready') throw new Error('This repository is not available')
    await this.requireGate(project, repo, runtime)
    const entry = repo.entries.get(entryId)
    if (!entry) throw new GitStaleError()
    return {
      entryId, entry, root: repo.discovered.root, runner: runtime.runner, signal: project.abort.signal,
      checkOwned: () => this.requireOwned(project, repo, runtime),
    }
  }

  private async readDiff({ entryId, entry, root, runner, signal, checkOwned }: DiffSource, staged: boolean, wholeFile: boolean): Promise<GitDiffView> {
    const base = { entryId, path: entry.path }

    if (entry.kind === 'untracked') {
      // The gate above read the repository's settings after it asked about ownership, and finding the file takes time too.
      const read = await readUntrackedFile(root, entry.path, undefined, checkOwned)
      if (read.kind === 'directory') return { ...base, kind: 'directory', text: '', truncated: false, added: null, deleted: null }
      if (read.kind === 'binary') return { ...base, kind: 'binary', text: '', truncated: false, added: null, deleted: null }
      if (read.kind === 'too-large') return { ...base, kind: 'too-large', text: '', truncated: true, added: null, deleted: null }
      if (read.kind === 'unsafe') throw new Error(read.reason)
      const lines = read.text.length === 0 ? [] : read.text.replace(/\n$/, '').split('\n')
      const body = lines.map(line => `+${line.replace(/\r$/, '')}`).join('\n')
      const text = lines.length === 0 ? '' : `--- /dev/null\n+++ b/${entry.path}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`
      return { ...base, kind: text ? 'text' : 'empty', text, truncated: read.truncated, added: lines.length, deleted: 0 }
    }

    const paths = { path: entry.path, alsoPath: entry.originalPath, staged: entry.kind === 'unmerged' ? false : staged }
    const stats = await runner.run({ cwd: root, args: diffArgs({ ...paths, numstat: true }), signal })
    if (!gitSucceeded(stats)) throw new Error(describeFailure(stats, 'git diff', root))
    const counts = parseNumstat(stats.stdout.toString('utf8'))
    const binary = counts.length > 0 && counts.every(count => count.binary)
    if (binary) return { ...base, kind: 'binary', text: '', truncated: false, added: null, deleted: null }
    const added = counts.reduce((sum, count) => sum + (count.added ?? 0), 0)
    const deleted = counts.reduce((sum, count) => sum + (count.deleted ?? 0), 0)
    const diff = await runner.run({ cwd: root, args: diffArgs({ ...paths, wholeFile }), signal, maxStdoutBytes: MAX_DIFF_BYTES + 64 * 1024 })
    if (diff.cancelled) throw new Error('Cancelled')
    if (!gitSucceeded(diff) && !diff.stdoutTruncated) throw new Error(describeFailure(diff, 'git diff', root))
    const bounded = boundText(diff.stdout, MAX_DIFF_BYTES)
    if (!bounded.text.trim()) return { ...base, kind: 'empty', text: '', truncated: false, added, deleted }
    return { ...base, kind: 'text', text: bounded.text, truncated: bounded.truncated || diff.stdoutTruncated, added, deleted }
  }

  /** Explicit reads re-run the gate: the settings may have changed since the last refresh. */
  private async requireGate(project: ProjectRuntime, repo: RepoRuntime, runtime: GitRuntime, signal: AbortSignal = project.abort.signal): Promise<void> {
    if (await this.passGate(repo, runtime, signal)) return
    // Tell the panel straight away that this repository needs attention, then refuse the read.
    project.view = this.buildView(project, runtime)
    this.publish(project)
    throw new Error(repo.state === 'needs-review' ? 'This repository\'s settings changed and need review before it can be read' : repo.error ?? 'This repository is not available')
  }

  async getLog(subscriberId: number, profileId: string, repoId: string, limit: number, skip: number): Promise<GitLogEntry[]> {
    const project = this.projectFor(subscriberId, profileId)
    const repo = this.repoFor(project, repoId)
    const runtime = await this.runtimeFor(project, repo)
    if (!runtime || repo.state !== 'ready') throw new Error('This repository is not available')
    await this.requireGate(project, repo, runtime)
    const result = await runtime.runner.run({ cwd: repo.discovered.root, args: logArgs({ limit, skip }), signal: project.abort.signal })
    // A repository with no commits yet exits 128 with "does not have any commits".
    if (result.exitCode === 128 && /does not have any commits/i.test(result.stderr)) return []
    if (!gitSucceeded(result)) throw new Error(describeFailure(result, 'git log', repo.discovered.root))
    return parseLog(result.stdout.toString('utf8'))
  }

  async getLogPage(subscriberId: number, profileId: string, repoId: string, limit: number, skip: number, headOid: string, cursor: string | null): Promise<GitLogPage> {
    const project = this.projectFor(subscriberId, profileId)
    const repo = this.repoFor(project, repoId)
    const runtime = await this.runtimeFor(project, repo)
    if (!runtime || repo.state !== 'ready') throw new Error('This repository is not available')
    await this.requireGate(project, repo, runtime)
    const root = repo.discovered.root
    const run = (args: string[], maxStdoutBytes?: number) => runtime.runner.run({ cwd: root, args, signal: project.abort.signal,
      ...(maxStdoutBytes === undefined ? {} : { maxStdoutBytes }) })
    // Walk once for this page. A shallow fetch may reorder ancestors with the very same tip.
    // Compare the entire displayed prefix, then read metadata for the IDs from that exact walk.
    const count = skip + limit
    const walk = await run(['rev-list', '--max-count=' + count, commitOid(headOid), '--'], count * 66 + 1)
    if (!gitSucceeded(walk)) throw new Error(describeFailure(walk, 'git rev-list', root))
    const ids = walk.stdout.toString('ascii').trim().split(/\s+/).filter(Boolean)
    const digest = (length: number) => createHash('sha256').update(ids.slice(0, length).join('\n')).digest('hex')
    const restart = skip > 0 && (ids.length < skip || digest(skip) !== cursor)
    const offset = restart ? 0 : skip
    const pageIds = ids.slice(offset, offset + limit)
    let entries: GitLogEntry[] = []
    if (pageIds.length) {
      const page = await run([...logArgs({ limit }), '--no-walk=unsorted', ...pageIds.map(commitOid), '--'])
      if (!gitSucceeded(page)) throw new Error(describeFailure(page, 'git log', root))
      entries = parseLog(page.stdout.toString('utf8'))
      if (entries.length !== pageIds.length || entries.some((entry, i) => entry.hash !== pageIds[i])) throw new Error('Git could not read the selected history page.')
    }
    return { headOid, entries, restart, cursor: digest(offset + pageIds.length) }
  }

  private async readCommit(subscriberId: number, profileId: string, repoId: string, oid: string, path?: string, wholeFile = false): Promise<{
    body: string; committedAt: number | null; parent: string | null; missingParent: string | null; changes: GitRunResult | null
    root: string; runner: GitRunner; signal: AbortSignal
  }> {
    const project = this.projectFor(subscriberId, profileId)
    const repo = this.repoFor(project, repoId)
    const runtime = await this.runtimeFor(project, repo)
    if (!runtime || repo.state !== 'ready') throw new Error('This repository is not available')
    await this.requireGate(project, repo, runtime)
    const root = repo.discovered.root
    const run = (args: string[]) => runtime.runner.run({ cwd: root, args, signal: project.abort.signal, maxStdoutBytes: MAX_DIFF_BYTES + 64 * 1024 })
    const revision = commitOid(oid) + '^{commit}'
    const metadata = await run(['show', '-s', '--no-notes', '--no-show-signature', path === undefined ? '--format=%ct%x00%P%x00%b' : '--format=%ct%x00%P%x00', revision, '--'])
    if (!gitSucceeded(metadata)) throw new Error(describeFailure(metadata, 'git show', root))
    const dated = metadata.stdout.indexOf(0)
    const separator = metadata.stdout.indexOf(0, dated + 1)
    if (dated < 0 || separator < 0) throw new Error('Git could not read this commit.')
    const seconds = metadata.stdout.subarray(0, dated).toString('ascii')
    const source = { committedAt: /^\d{1,12}$/.test(seconds) ? Number(seconds) : null, root, runner: runtime.runner, signal: project.abort.signal }
    const body = metadata.stdout.subarray(separator + 1).toString('utf8').trimEnd()
    let parent = metadata.stdout.subarray(dated + 1, separator).toString('ascii').split(' ')[0] || null
    if (!parent) {
      // The revision walker hides parents at shallow boundaries. The commit object's header retains them.
      const raw = await run(['cat-file', 'commit', revision])
      if (raw.cancelled || raw.timedOut || (!gitSucceeded(raw) && !raw.stdoutTruncated)) throw new Error(describeFailure(raw, 'git cat-file', root))
      const header = raw.stdout.subarray(0, 180).toString('ascii')
      parent = /^tree [0-9a-f]+\nparent ([0-9a-f]+)\n/.exec(header)?.[1] ?? null
      if (parent) {
        const available = await run(['rev-parse', '--verify', '--quiet', commitOid(parent) + '^{tree}'])
        if (available.exitCode === 1 && !available.cancelled && !available.timedOut) return { ...source, body, parent, missingParent: parent, changes: null }
        if (!gitSucceeded(available)) throw new Error(describeFailure(available, 'git rev-parse', root))
      }
    }
    const changes = await run(commitDiffTreeArgs(oid, parent, path, wholeFile))
    if (changes.cancelled || changes.timedOut || (!gitSucceeded(changes) && !changes.stdoutTruncated)) throw new Error(describeFailure(changes, 'git diff-tree', root))
    return { ...source, body, parent, missingParent: null, changes }
  }

  async getCommitDetails(subscriberId: number, profileId: string, repoId: string, oid: string): Promise<GitCommitDetails> {
    const { body, committedAt, missingParent, changes } = await this.readCommit(subscriberId, profileId, repoId, oid)
    if (!changes) return { body, committedAt, missingParent, files: [], truncated: false }
    // Only complete NUL-terminated records can name a selectable file.
    const stats = changes.stdout.subarray(0, changes.stdout.lastIndexOf(0) + 1).toString('utf8')
    const files = parseNumstat(stats)
    return { body, committedAt, missingParent, files: files.slice(0, 5_000), truncated: changes.stdoutTruncated || files.length > 5_000 }
  }

  async getCommitDiff(subscriberId: number, profileId: string, repoId: string, oid: string, path: string): Promise<{ text: string; truncated: boolean }> {
    const { changes: result } = await this.readCommit(subscriberId, profileId, repoId, oid, path)
    if (!result) throw new Error('Fetch the parent commit to view its changes.')
    const bounded = boundText(result.stdout, MAX_DIFF_BYTES)
    return { text: bounded.text, truncated: result.stdoutTruncated || bounded.truncated }
  }

  /** The change of one file in a commit, checked line by line for secrets in the same way as uncommitted ones. */
  async getCommitNotesDiff(subscriberId: number, profileId: string, repoId: string, oid: string, path: string, wholeFile: boolean): Promise<GitNotesDiff> {
    const { changes, parent, root, runner, signal } = await this.readCommit(subscriberId, profileId, repoId, oid, path, wholeFile)
    if (!changes) throw new Error('Fetch the parent commit to view its changes.')
    const { text, truncated } = boundText(changes.stdout, MAX_DIFF_BYTES)
    const binary = !/^@@/m.test(text) && /^(?:Binary files .+ differ|GIT binary patch)$/m.test(text)
    const kind = !text.trim() ? 'empty' as const : binary ? 'binary' as const : 'text' as const
    let originalPath: string | null = null
    if (parent && /^new file mode /m.test(text.split('\n@@', 1)[0]!)) {
      // A file with secrets stays withheld under its new name, as it was while the rename was staged.
      const renames = await runner.run({ cwd: root, args: commitRenamesArgs(oid, parent), signal, maxStdoutBytes: MAX_DIFF_BYTES * 4 })
      if (!gitSucceeded(renames) || renames.stdoutTruncated) throw new Error(describeFailure(renames, 'git diff-tree', root))
      const fields = renames.stdout.toString('utf8').split('\0')
      for (let i = 0; i + 2 < fields.length; i += 3) if (fields[i + 2] === path) originalPath = fields[i + 1]!
    }
    return inspectNotesDiff({ entryId: oid, path, kind, text: kind === 'text' ? text : '', truncated: changes.stdoutTruncated || truncated, added: null, deleted: null },
      { entry: { kind: 'changed', originalPath }, runner, root, signal, wholeArgs: commitDiffTreeArgs(oid, parent, path, true) }, false, wholeFile)
  }

  // ---- trust --------------------------------------------------------------------------------------

  async trust(subscriberId: number, profileId: string, repoId: string, configHash: string): Promise<GitProjectView> {
    const project = this.projectFor(subscriberId, profileId)
    const repo = this.repoFor(project, repoId)
    if (repo.state !== 'needs-review' || !repo.scan || repo.scan.hash !== configHash) {
      throw new GitStaleError('The repository settings changed. Review them again.')
    }
    // What is trusted is the hash of the complete values, so every value must be short enough to have been shown in full.
    if (!isReviewable(repo.scan.items)) throw new Error('A setting in this repository is too long to review, so it cannot be trusted from the panel')
    const root = repo.discovered.root
    if (repo.scan.includes === 'held') {
      // Accepting the include lines lets Git read the files they name. If those files bring in nothing more to
      // review, this was the whole question; otherwise the refresh below asks again, with their settings listed.
      await this.options.trustStore.approveIncludes(root, repo.scan.ownHash)
      const fresh = await this.options.getRuntime()
      const followed = fresh ? await scanRepoConfig(this.guarded(project, repo, fresh).runner, root, undefined, this.options.trustStore) : null
      const same = followed?.includes === 'followed' && configItemsHash(followed.items) === configItemsHash(repo.scan.items)
      if (same) await this.options.trustStore.trust(root, followed.hash)
    } else {
      await this.options.trustStore.trust(root, configHash)
    }
    if (!await this.forceRefresh(project, { subscriberId, profileId })) {
      throw new GitCancelledError()
    }
    return this.viewOf(project)
  }

  // ---- writes -------------------------------------------------------------------------------------

  /** Run `task` after any write already running on this repository, with a cancel handle of its own. Refused, with nothing run,
   * while a session asked to resolve a pull here is working on it: whatever the panel shows (it may have been closed and
   * reopened), the two must not write to the same repository at once. */
  private enqueueWrite(repo: RepoRuntime, task: (signal: AbortSignal) => Promise<GitOperationResult>): Promise<GitOperationResult> {
    if (this.disposed) return Promise.reject(new Error('The git service has stopped'))
    const request = this.options.writeSignal?.()
    const run = async (): Promise<GitOperationResult> => {
      if (this.disposed || request?.aborted) return this.outcome({ ok: false, reason: 'cancelled', message: 'Cancelled.' })
      if ([...this.recovering].some(({ preview }) => this.conflictsWithRecovery(repo, preview))) {
        return this.outcome({ ok: false, reason: 'busy', message: 'Wait for worktree cache recovery to finish.' })
      }
      const resolver = this.options.resolverFor?.(repo.discovered.root)
      if (resolver?.working) {
        return this.outcome({ ok: false, reason: 'agent-working', message: `Copilot is working on this repository in "${resolver.title}". Wait for it to finish.`, status: repo.statusView })
      }
      const controller = new AbortController()
      repo.writeAbort = controller
      this.writeControllers.add(controller)
      const signal = request ? AbortSignal.any([controller.signal, request]) : controller.signal
      try { return await task(signal) } finally {
        this.writeControllers.delete(controller)
        if (repo.writeAbort === controller) repo.writeAbort = null
      }
    }
    repo.pendingWrites++
    const result = repo.writeQueue.then(run, run)
    repo.writeQueue = result.catch(() => undefined).finally(() => { repo.pendingWrites-- })
    return result
  }

  /** Whether a write is queued or running in any repository of the workspace, for any panel showing it. */
  hasPendingWrites(profileId: string): boolean {
    for (const mine of this.subscriptions.values()) {
      for (const repo of mine.get(profileId)?.repos.values() ?? []) if (repo.pendingWrites > 0) return true
    }
    return false
  }

  /** The repository's folder, for a caller that hands it to a session (Resolve with Copilot). Throws for an unknown id. */
  repoFolder(subscriberId: number, profileId: string, repoId: string): string {
    return this.repoFor(this.projectFor(subscriberId, profileId), repoId).discovered.root
  }

  promptRepo(subscriberId: number, profileId: string, repoId: string): { folder: string; generation: number } {
    const repo = this.repoFor(this.projectFor(subscriberId, profileId), repoId)
    return { folder: repo.discovered.root, generation: repo.generation }
  }

  /** Stop the write running on this repository (a commit waiting on a slow hook, say). Writes still queued are not affected. */
  cancel(subscriberId: number, profileId: string, repoId: string): void {
    this.repoFor(this.projectFor(subscriberId, profileId), repoId).writeAbort?.abort()
  }

  /**
   * The last thing before a command that changes something starts. A session worktree stops being the project's when its
   * last session closes, and that can happen during any check that comes before a write, however late. So ownership is
   * asked once more after all of them, with nothing awaited between the answer and the command.
   */
  private async requireOwned(project: ProjectRuntime, repo: RepoRuntime, runtime: GitRuntime): Promise<void> {
    if (await this.ownedWorktree(repo)) return
    project.view = this.buildView(project, runtime)
    this.publish(project)
    throw new Error(repo.error ?? 'This repository is not available')
  }

  /**
   * The runtime for one repository's commands. In a worktree, each command asks about ownership before it starts, reads
   * as well as writes: an operation is often several commands, and the folder can be withdrawn while an earlier one
   * runs. What the next one would read or change is then no longer the project's. Other repositories get the runtime
   * as it is.
   */
  private guarded(project: ProjectRuntime, repo: RepoRuntime, runtime: GitRuntime): GitRuntime {
    if (repo.discovered.kind !== 'worktree') return runtime
    const run = async (options: GitRunOptions): Promise<GitRunResult> => {
      await this.requireOwned(project, repo, runtime)
      return runtime.runner.run(options)
    }
    return { ...runtime, runner: { run } as unknown as GitRunner }
  }

  private async runtimeFor(project: ProjectRuntime, repo: RepoRuntime): Promise<GitRuntime | null> {
    const runtime = await this.getRuntime()
    return runtime && this.guarded(project, repo, runtime)
  }

  /** Every command of the panel that writes, to the folder, its repository or a remote, starts here. */
  private async runChange(project: ProjectRuntime, repo: RepoRuntime, runtime: GitRuntime, options: GitRunOptions): Promise<GitRunResult> {
    await this.requireOwned(project, repo, runtime)
    this.options.onWriteStart?.()
    return runtime.runner.run(options)
  }

  /** git takes `index.lock` for the duration of a write; another process (Copilot, a hook) may hold it for a moment. */
  private async runWithLockWait(project: ProjectRuntime, repo: RepoRuntime, runtime: GitRuntime, options: GitRunOptions, before?: () => Promise<void>): Promise<GitRunResult> {
    let deadline: number | undefined
    for (;;) {
      // Whatever the caller checked must still hold at the moment of each attempt, not only before the first wait.
      if (before) await before()
      const result = await this.runChange(project, repo, runtime, options)
      if (!isIndexLockFailure(result) || options.signal?.aborted) return result
      // Start the wait at the first lock failure. Initial validation can itself take several seconds.
      deadline ??= Date.now() + (this.options.lockWaitMs ?? 10_000)
      if (Date.now() >= deadline) return result
      await new Promise(resolve => setTimeout(resolve, this.options.lockPollMs ?? 400))
    }
  }

  private emitter(subscriberId: number, profileId: string, repoId: string, operation: GitProgressEvent['operation']): (stream: 'stdout' | 'stderr', text: string) => void {
    // What git prints can include the address it is talking to, with credentials in it.
    return (stream, text) => this.options.onProgress?.(subscriberId, profileId, { repoId, operation, stream, text: redactDiagnosticText(text).slice(0, 4_000) })
  }

  /** A refresh that is certain to start after a write finished, then the repository's fresh status. */
  private async statusAfterWrite(project: ProjectRuntime, repo: RepoRuntime): Promise<GitRepoStatusView | null> {
    if (!await this.forceRefresh(project).catch(() => false)) return null
    return repo.statusView
  }

  /** Read the repository again inside the write queue, so a request is judged against the index as it is now, not as it was cached. */
  private async freshenBeforeWrite(project: ProjectRuntime, repo: RepoRuntime): Promise<void> {
    await this.statusAfterWrite(project, repo)
    if (repo.state !== 'ready') throw new Error('This repository is not available')
  }

  private outcome(overrides: Partial<GitOperationResult> & Pick<GitOperationResult, 'ok' | 'message'>): GitOperationResult {
    return { reason: null, output: '', hooks: [], hooksHash: null, remotes: [], commit: null, status: null, ...overrides }
  }

  /** A failed command as a result: busy, cancelled, timed out or failed, with what git said. */
  private failure(result: GitRunResult, root: string, what: string): Omit<GitOperationResult, 'status'> {
    const output = tailOutput(result)
    const base = { ok: false, hooks: [], hooksHash: null, remotes: [], commit: null, output }
    if (result.cancelled) return { ...base, reason: 'cancelled', message: 'Cancelled. If Git left a lock file behind, delete .git/index.lock in this repository before trying again.' }
    if (result.timedOut) return { ...base, reason: 'failed', message: `${what} timed out. If Git left a lock file behind, delete .git/index.lock in this repository before trying again.` }
    if (isIndexLockFailure(result)) return { ...base, reason: 'busy', message: 'Another Git process is using this repository (it holds .git/index.lock). Wait for it to finish; if none is running, delete that file yourself.' }
    return { ...base, reason: 'failed', message: describeFailure(result, what, root) }
  }

  // ---- network ------------------------------------------------------------------------------------------------------

  fetch(subscriberId: number, profileId: string, repoId: string): Promise<GitOperationResult> {
    return this.sync('fetch', subscriberId, profileId, repoId, null, null)
  }

  /** Pull into the branch the person was looking at (`expected`); if the current branch or its commit is different now, nothing happens. */
  pull(subscriberId: number, profileId: string, repoId: string, expected: ExpectedBranch): Promise<GitOperationResult> {
    return this.sync('pull', subscriberId, profileId, repoId, null, expected)
  }

  /**
   * Push the branch the person was looking at (`expected`) to its upstream. A branch with none is refused with the remotes it could
   * be published to; sending one of them publishes it. A confirmation made for one branch or commit never pushes another.
   */
  push(subscriberId: number, profileId: string, repoId: string, publishTo: string | null, expected: ExpectedBranch): Promise<GitOperationResult> {
    return this.sync('push', subscriberId, profileId, repoId, publishTo, expected)
  }

  private async sync(operation: SyncOperation, subscriberId: number, profileId: string, repoId: string, publishTo: string | null, expected: ExpectedBranch | null): Promise<GitOperationResult> {
    const project = this.projectFor(subscriberId, profileId)
    const repo = this.repoFor(project, repoId)
    const runtime = await this.runtimeFor(project, repo)
    if (!runtime || repo.state !== 'ready') throw new Error('This repository is not available')
    return this.enqueueWrite(repo, async signal => {
      await this.requireGate(project, repo, runtime, signal)
      await this.freshenBeforeWrite(project, repo)
      const root = repo.discovered.root
      const branch = repo.status?.branch
      if (!branch) throw new Error('This repository is not available')
      const refused = (reason: GitOperationResult['reason'], text: string, extra: Partial<GitOperationResult> = {}): GitOperationResult =>
        this.outcome({ ok: false, reason, message: text, status: repo.statusView, ...extra })
      const read = async (args: string[]): Promise<string | null> => {
        const result = await runtime.runner.run({ cwd: root, args, signal, timeoutMs: 15_000 })
        return gitSucceeded(result) ? result.stdout.toString('utf8').trim() : null
      }

      const remotes = ((await read(remoteListArgs())) ?? '').split(/\r?\n/).map(name => name.trim()).filter(name => name !== '' && !name.startsWith('-'))
      const onBranch = !branch.detached && branch.head !== null
      if (operation !== 'fetch') {
        if (!onBranch) return refused('detached', `There is no current branch to ${operation}. Switch to a branch in a terminal first.`)
        if (branch.oid === null) return refused('failed', `There are no commits on this branch yet, so there is nothing to ${operation}.`)
        // What the person confirmed was a branch at a commit. Another terminal or Copilot may have switched or committed since.
        if (!expected || expected.branch !== branch.head || expected.headOid !== branch.oid) {
          throw new GitStaleError('The branch changed since you last looked. Check it, then try again.')
        }
        // Publish starts with a read-only request for remotes. A new upstream must never turn that click into a push.
        // Single-branch clones can have remote/merge settings with no tracking ref, so compare the displayed upstream.
        if (expected.upstream !== branch.upstream || (publishTo !== null && branch.upstream !== null)) {
          throw new GitStaleError('The upstream changed since you last looked. Check it, then try again.')
        }
      }
      const head = branch.head ?? ''

      let remote: string | null
      let remoteBranch = head
      let setUpstream = false
      let upstreamRef: string | null = null
      if (operation === 'fetch') {
        const upstreamRemote = onBranch ? await read(configGetArgs(`branch.${head}.remote`)) : null
        remote = upstreamRemote && remotes.includes(upstreamRemote) ? upstreamRemote
          : remotes.includes('origin') ? 'origin'
          : remotes.length === 1 ? remotes[0] ?? null : null
        if (!remote) return refused('no-remote', remotes.length === 0 ? 'This repository has no remote to fetch from.' : 'This repository has several remotes and none is this branch\'s upstream. Fetch from a terminal.')
      } else if (branch.upstream !== null) {
        // Git may disambiguate a short name or map it through a custom fetch refspec.
        // Pin the ref and its remote together so a config edit cannot redirect the fetch, merge or push.
        const [local, ref, shown, upstreamRemote, upstreamMerge] = (await read(trackingArgs(head)))?.split('\0') ?? []
        if (local !== `refs/heads/${head}` || shown !== branch.upstream) {
          throw new GitStaleError('The upstream destination changed. Check it, then try again.')
        }
        if (!upstreamRemote || !remotes.includes(upstreamRemote) || !ref?.startsWith(`refs/remotes/${upstreamRemote}/`) || !upstreamMerge?.startsWith('refs/heads/')) {
          return refused('no-remote', 'The upstream is not a tracking branch of a configured remote. Check the tracking settings in a terminal.')
        }
        upstreamRef = ref
        remote = upstreamRemote
        remoteBranch = upstreamMerge.slice('refs/heads/'.length)
        if (operation === 'push' && remoteBranch !== head) {
          return refused('failed', `This branch tracks "${remoteBranch}" on ${remote}, a differently named branch. Push from a terminal, where you can see exactly what goes where.`)
        }
        if (operation === 'push') {
          // `git push` sends a branch to its push remote, which these two settings can make a different remote from the one
          // it pulls from (a fork). Pushing to the upstream here would send the commit somewhere a terminal would not.
          const branchPushRemote = await read(configGetArgs(`branch.${head}.pushRemote`))
          const pushRemote = branchPushRemote || await read(configGetArgs('remote.pushDefault'))
          if (pushRemote && pushRemote !== remote) {
            return refused('failed', `This branch pulls from "${remote}" but is set to push to "${pushRemote}" (${branchPushRemote ? `branch.${head}.pushRemote` : 'remote.pushDefault'}). Push from a terminal, which sends it to "${pushRemote}".`)
          }
        }
      } else if (operation === 'pull') {
        return refused('no-remote', 'This branch has no upstream to pull from.')
      } else if (publishTo === null) {
        return refused(remotes.length === 0 ? 'no-remote' : 'needs-upstream',
          remotes.length === 0 ? 'This repository has no remote to publish to.' : `Git cannot determine the upstream for "${head}". Choose where to publish it.`, { remotes })
      } else {
        if (!remotes.includes(publishTo)) throw new Error('That is not a remote of this repository')
        remote = publishTo
        setUpstream = true
      }

      // The address comes from the repository's own config, so it is checked each time, after `insteadOf` rewriting.
      const addresses = await read(remoteUrlArgs(remote, operation === 'push'))
      if (addresses === null || addresses === '') return refused('no-remote', `The remote "${remote}" has no address.`)
      for (const address of addresses.split(/\r?\n/)) {
        const verdict = checkRemoteUrl(address)
        if (!verdict.ok) return refused('no-remote', `The remote "${remote}" ${verdict.reason}, so the panel will not contact it. Use a terminal if you trust it.`)
      }
      if (operation !== 'push') {
        // A fetch writes wherever the repository's refspecs say, so they must say "only my own remote-tracking branches".
        const specs = (await read(fetchRefspecsArgs(remote))) ?? ''
        const scope = checkFetchRefspecs(remote, specs.split(/\r?\n/))
        if (!scope.ok) return refused('no-remote', `The remote "${remote}" ${scope.reason}, so the panel will not fetch it. Fetch from a terminal if you trust it.`)
      }
      if (operation === 'push') {
        const hooks = await inspectHooks(runtime.runner, root, PUSH_HOOKS, signal, this.options.maxHookBytes)
        if (hooks.hooks.length > 0) return refused('hooks-unsupported', 'This repository has a pre-push hook, which the panel does not run, so it will not push around it. Push from a terminal.', { hooks: hooks.hooks })
      }

      // Fail instead of waiting for a host-key or passphrase prompt nobody can answer. `GIT_SSH_COMMAND` outranks `core.sshCommand`, so only when that is unset.
      const sshCommand = await runtime.runner.run({ cwd: root, args: configGetArgs('core.sshcommand'), signal, timeoutMs: 15_000 })
      const environment = { sshBatchMode: sshCommand.exitCode === 1, extra: { GIT_ALLOW_PROTOCOL: ALLOWED_PROTOCOLS } }
      const emit = this.emitter(subscriberId, profileId, repoId, operation)
      const network = (args: string[]): Promise<GitRunResult> =>
        this.runChange(project, repo, runtime, { cwd: root, kind: 'network', disableHooks: true, args, signal, environment, timeoutMs: 120_000, onOutput: emit })

      const syncFailure = async (result: GitRunResult): Promise<GitOperationResult> => {
        const status = await this.statusAfterWrite(project, repo)
        const output = tailOutput(result)
        if (result.cancelled) return this.outcome({ ok: false, reason: 'cancelled', message: 'Cancelled.', output, status })
        if (result.timedOut) return this.outcome({ ok: false, reason: 'failed', message: `${operation} timed out after two minutes. Check the connection and try again.`, output, status })
        if (isIndexLockFailure(result)) return { ...this.failure(result, root, `git ${operation}`), status }
        const failed = describeSyncFailure(result, operation)
        return this.outcome({ ok: false, reason: failed.reason, message: failed.message, output, status })
      }

      if (operation === 'fetch') {
        const result = await network(fetchArgs(remote))
        if (!gitSucceeded(result)) return syncFailure(result)
        const status = await this.statusAfterWrite(project, repo)
        return this.outcome({ ok: true, message: `Fetched ${remote}.`, output: tailOutput(result), status })
      }
      if (operation === 'pull') {
        const fetched = await network(fetchArgs(remote))
        if (!gitSucceeded(fetched)) return syncFailure(fetched)
        const merged = await this.runWithLockWait(project, repo, runtime, {
          cwd: root, kind: 'write', disableHooks: true, args: fastForwardArgs(upstreamRef ?? ''), signal, timeoutMs: 120_000, onOutput: emit,
        }, async () => {
          await this.requireGate(project, repo, runtime, signal)
          // The fetch may have taken a while, and a merge changes whichever branch is current. Before every attempt it must still be
          // the branch, at the commit, that the person asked to pull into.
          if ((await read(headRefArgs())) !== `refs/heads/${head}` || (await read(['rev-parse', 'HEAD'])) !== branch.oid) {
            throw new GitStaleError('The branch changed while the pull was running. Nothing was merged. Check it, then try again.')
          }
        })
        if (!gitSucceeded(merged)) return syncFailure(merged)
        const status = await this.statusAfterWrite(project, repo)
        const output = tailOutput(merged)
        return this.outcome({ ok: true, message: /already up to date/i.test(output) ? 'Already up to date.' : `Fast-forwarded ${head} to ${branch.upstream ?? remote}.`, output, status })
      }
      // The commit that was confirmed, by id: a commit added to the branch after the click is not sent.
      const pushed = await network(pushArgs(remote, branch.oid ?? '', remoteBranch))
      if (!gitSucceeded(pushed)) return syncFailure(pushed)
      let upstreamNote = ''
      if (setUpstream) {
        this.recentPublications.set(`${root}\0${branch.oid}`, `${remote}/${remoteBranch}`)
        if (this.recentPublications.size > 128) this.recentPublications.delete(this.recentPublications.keys().next().value!)
        // `push --set-upstream` needs a branch name as its source, so the upstream is written by name once the push has succeeded.
        for (const args of upstreamConfigArgs(head, remote, remoteBranch)) {
          // The push is done either way: a folder that stopped being the project's meanwhile only loses the saved upstream.
          const written = await this.runChange(project, repo, runtime, { cwd: root, kind: 'write', disableHooks: true, args, signal, timeoutMs: 15_000 }).catch(() => null)
          if (!written || !gitSucceeded(written)) { upstreamNote = ' The branch was pushed, but its upstream could not be saved; set it in a terminal.'; break }
        }
      }
      const status = await this.statusAfterWrite(project, repo)
      const output = tailOutput(pushed)
      const message = (/everything up-to-date/i.test(output) ? 'Everything is already up to date.'
        : setUpstream ? `Published ${head} to ${remote} and set it as the upstream.` : `Pushed ${head} to ${remote}/${remoteBranch}.`) + upstreamNote
      return this.outcome({ ok: true, message, output, status })
    })
  }

  // ---- branches -----------------------------------------------------------------------------------------------------

  /** The local branches, newest commit first. A read: it runs no hook and changes nothing. */
  async getBranches(subscriberId: number, profileId: string, repoId: string): Promise<GitBranchView[]> {
    const project = this.projectFor(subscriberId, profileId)
    const repo = this.repoFor(project, repoId)
    const runtime = await this.runtimeFor(project, repo)
    if (!runtime || repo.state !== 'ready') throw new Error('This repository is not available')
    await this.requireGate(project, repo, runtime)
    return this.readBranches(runtime, repo.discovered.root, project.abort.signal)
  }

  /** Every worktree of the repository, read-only, with the one this repository entry is marked `current`. */
  async getWorktrees(subscriberId: number, profileId: string, repoId: string, priorityPath?: string, priorityRequest?: string): Promise<GitWorktreeView[]> {
    const project = this.projectFor(subscriberId, profileId)
    const repo = this.repoFor(project, repoId)
    const runtime = await this.runtimeFor(project, repo)
    if (!runtime || repo.state !== 'ready') throw new Error('This repository is not available')
    await this.requireGate(project, repo, runtime)
    const root = repo.discovered.root
    const signal = project.abort.signal
    const views = await this.readWorktreeViews(runtime, root, signal)
    if (this.options.listWorktreesOnly) return views
    const candidates: WorktreeMergeCandidate[] = []
    for (const view of views) {
      const local = await this.worktreeLocalCheck(profileId, runtime, repo, view, 'ancestry', signal)
      if ('reason' in local) view.eligibility = { kind: local.unverified ? 'unverified' : 'blocked', reason: local.reason }
      else if (view.merged === true) view.eligibility = { kind: 'ancestry', reason: 'Eligible. The checkout is merged into the default branch.' }
      else if (view.branch && view.head) {
        const candidate = { branch: view.branch, head: view.head }
        if (priorityPath && sameFolder(priorityPath, view.path)) candidates.unshift(candidate)
        else candidates.push(candidate)
      }
      else view.eligibility = { kind: 'blocked', reason: 'Its commit is not merged into the default branch.' }
    }
    const request = priorityPath === undefined ? undefined : priorityRequest ?? randomUUID()
    const proofs = await this.worktreeMergeResults(runtime, root, candidates, signal, true, request)
    for (const view of views) {
      if (view.eligibility || !view.branch || !view.head) continue
      const result = proofs?.get(worktreeMergeKey({ branch: view.branch, head: view.head }))
      if (result && 'proof' in result) {
        const local = await this.worktreeLocalCheck(profileId, runtime, repo, view, 'github', signal)
        if ('reason' in local) view.eligibility = local.unverified ? { kind: 'unverified', reason: local.reason }
          : { kind: 'blocked', reason: local.reason, pull: result.proof.pull }
        else view.eligibility = { kind: 'github', reason: 'Eligible. The exact checkout is verified by a merged PR.', pull: result.proof.pull }
      } else if (proofs) view.eligibility = { kind: 'unverified', reason: result?.reason ?? UNVERIFIED_WORKTREE_MERGE, canCheckGithub: true }
      else view.eligibility = { kind: 'blocked', reason: 'Its branch is not merged into the default branch.' }
    }
    return views
  }

  private async readWorktreeViews(runtime: GitRuntime, root: string, signal: AbortSignal, path?: string): Promise<GitWorktreeView[]> {
    const result = await runtime.runner.run({ cwd: root, args: worktreeListArgs(), signal, timeoutMs: 15_000 })
    if (!gitSucceeded(result)) throw new Error(describeFailure(result, 'git worktree list', root))
    const entries = parseWorktrees(result.stdout.toString('utf8'))
    const base = this.options.listWorktreesOnly ? null : await this.defaultBranchRef(runtime, root, signal)
    const views: GitWorktreeView[] = []
    for (const [index, entry] of entries.entries()) {
      if (path !== undefined && !sameFolder(entry.path, path)) continue
      let merged: boolean | null = null
      if (index > 0 && base && entry.head) {
        const check = await runtime.runner.run({ cwd: root, args: isAncestorArgs(entry.head, base), signal, timeoutMs: 15_000 })
        merged = check.exitCode === 0 ? true : check.exitCode === 1 ? false : null
      }
      views.push({ ...entry, main: index === 0, current: sameFolder(entry.path, root), merged })
    }
    return views
  }

  private async worktreeMergeResults(
    runtime: GitRuntime, root: string, candidates: readonly WorktreeMergeCandidate[], signal: AbortSignal, preview: boolean, request?: string,
  ): Promise<Map<string, WorktreeMergeResult> | null> {
    if (candidates.length === 0) return null
    const rootKey = repoTrustKey(root)
    // A refusal based on fresh evidence must not leave an eligible cached preview.
    if (!preview) this.worktreePreviews.delete(rootKey)
    const origin = await worktreeMergeOrigin(runtime.runner, root, signal)
    if (!origin) return null
    if (origin === 'unverified') return new Map()
    const api = this.options.worktreeGithubApi
    if (!api) return new Map()
    const verify = () => verifyWorktreeMerges(runtime.runner, root, origin, candidates, api, signal)
    if (!preview) return verify()
    const key = JSON.stringify([origin.repository, origin.symbolicBase, [...origin.tracking], candidates])
    let previous = this.worktreePreviews.get(rootKey)
    while (request && previous?.key !== key && previous?.expires === Infinity) {
      await previous.result
      if (signal.aborted) return new Map()
      previous = this.worktreePreviews.get(rootKey)
    }
    if (previous?.key === key && previous.expires === Infinity) {
      if (request) previous.request = request
      return previous.result
    }
    if (previous?.key === key && previous.request === request && previous.expires > Date.now()) return previous.result
    // A change in the row set must not start overlapping subprocesses for the same repository.
    if (previous?.expires === Infinity) return new Map()
    if (!previous && this.worktreePreviews.size >= 32) {
      const expired = [...this.worktreePreviews].find(([, entry]) => entry.expires !== Infinity)
      if (!expired) return new Map()
      this.worktreePreviews.delete(expired[0])
    }
    const entry: WorktreePreview = { key, request, expires: Infinity, result: verify().finally(() => {
      if (signal.aborted && this.worktreePreviews.get(rootKey) === entry) this.worktreePreviews.delete(rootKey)
      else entry.expires = Date.now() + WORKTREE_PREVIEW_TTL_MS
    }) }
    this.worktreePreviews.set(rootKey, entry)
    return entry.result
  }

  private conflictsWithRecovery(repo: RepoRuntime, preview: StoragePreview): boolean {
    return sameFolder(repo.discovered.root, preview.repo.discovered.root) || isSameOrInside(repo.discovered.root, preview.path)
  }

  private revokeStorage(matches: (request: StorageRequest) => boolean): void {
    for (const scan of this.inspections) if (matches(scan)) scan.controller.abort()
    for (const [id, preview] of this.storagePreviews) {
      if (matches(preview)) {
        preview.controller.abort()
        this.storagePreviews.delete(id)
      }
    }
  }

  cancelStorage(subscriberId: number, profileId: string, repoId: string, request: string): void {
    this.revokeStorage(scan => scan.subscriberId === subscriberId && scan.profileId === profileId && scan.repoId === repoId && scan.request === request)
  }

  /** Drain open directory handles before the final removal checks, including session-close cleanup. */
  async withWorktreeRemoval<T>(path: string, run: () => Promise<T>): Promise<T> {
    const guard = { path }
    this.removing.add(guard)
    try {
      this.revokeStorage(scan => sameFolder(scan.path, path))
      const pending = [
        ...[...this.inspections].filter(scan => sameFolder(scan.path, path)).map(scan => scan.done),
        ...[...this.recovering].filter(move => sameFolder(move.preview.path, path)).map(move => move.done),
      ]
      if (pending.length) await Promise.allSettled(pending)
      return await run()
    } finally {
      this.removing.delete(guard)
    }
  }

  private async checkStorage(request: StorageRequest, repo: RepoRuntime, signal: AbortSignal) {
    signal.throwIfAborted()
    const { subscriberId, profileId, repoId, path, expected } = request
    const project = this.projectFor(subscriberId, profileId)
    const runtime = await this.runtimeFor(project, repo)
    if (!runtime || repo.state !== 'ready') throw new Error('This repository is not available')
    await this.requireGate(project, repo, runtime, signal)
    const { view, overlap, legacy } = await storageCheckout(runtime.runner, repo.discovered.root, path, signal)
    if (!view || view.path !== path || view.head !== expected.headOid || view.branch !== expected.branch
      || view.main || view.current || view.bare || view.locked !== null || view.prunable !== null || !view.head) {
      throw new Error('Choose an available, unlocked linked worktree. Refresh if the checkout changed.')
    }
    if (this.options.storageReviewerRoot && isSameOrInside(view.path, this.options.storageReviewerRoot)) {
      throw new Error('Storage inspection is unavailable in Desktop reviewer checkouts.')
    }
    const root = await storageRoot(view.path)
    const local = await this.worktreeLocalCheck(profileId, runtime, repo, view, 'storage', signal)
    if ('reason' in local) throw new Error(local.reason)
    const storage = local.storage
    const current = this.options.resolveProject(profileId)
    if (!storage || !current || !sameFolder(await realPathNative(current), project.path)) throw new GitStaleError()
    // Repeat this synchronously in the last step before each rename.
    const stillIdle = () => {
      signal.throwIfAborted()
      if (this.isPaused() || this.options.resolveProject(profileId) !== current
        || this.repoFor(this.projectFor(subscriberId, profileId), repoId) !== repo || !storage.stillIdle()
        || [...this.removing].some(item => sameFolder(item.path, path))) {
        throw new GitStaleError('The checkout or its sessions changed. Inspect storage again.')
      }
    }
    stillIdle()
    // A newer Git would not make a move possible where none is offered at all, so that reason comes first.
    const readOnlyReason = this.options.storageReadOnly
      ?? (legacy ? 'Inspection is read-only with this Git version. Moving caches requires Git 2.36 or newer.'
        : overlap ? 'This checkout overlaps another registered worktree. This report is read-only.' : null)
    return { runner: runtime.runner, identity: JSON.stringify([root, local.identity, readOnlyReason]), site: storage.site, readOnlyReason, stillIdle }
  }

  async inspectWorktreeStorage(subscriberId: number, profileId: string, repoId: string, request: string,
    path: string, expected: GitCommitHead): Promise<WorktreeStorageReport> {
    const project = this.projectFor(subscriberId, profileId)
    const repo = this.repoFor(project, repoId)
    if (!this.options.liveSessionFolders || this.isPaused() || [...this.removing].some(item => sameFolder(item.path, path))
      || [...this.recovering].some(move => sameFolder(move.preview.path, path))) {
      throw new Error('Storage inspection is unavailable for this worktree.')
    }
    const now = () => this.options.now?.().getTime() ?? Date.now()
    this.revokeStorage(scan => scan.subscriberId === subscriberId)
    for (const [id, entry] of this.storagePreviews) if (!entry.used && entry.expires <= now()) this.storagePreviews.delete(id)
    if (this.inspections.size >= 4) throw new Error('Other storage inspections are still running. Try again shortly.')
    const controller = new AbortController()
    const context = { subscriberId, profileId, repoId, request, path, expected, controller }
    const timeout = AbortSignal.timeout(60_000)
    const signal = AbortSignal.any([controller.signal, timeout, project.abort.signal])
    const inspect = async (): Promise<WorktreeStorageReport> => {
      const { identity, runner, site, readOnlyReason } = await this.checkStorage(context, repo, signal)
      const proofs = new Map<string, CacheProof>()
      // Proofs exist only to move a cache later: without them no file is hashed and no folder gets a move-only note.
      const report = await inspectStorage(runner, path, signal, undefined, this.options.storageReadOnly ? undefined : proofs)
      if (readOnlyReason) report.readOnlyReason = readOnlyReason
      else await describeRecovery(site, report, signal)
      if ((await this.checkStorage(context, repo, signal)).identity !== identity) {
        throw new Error('The checkout changed. Refresh and inspect again.')
      }
      signal.throwIfAborted()
      if (!this.options.confirm || !this.options.withStorageWorktree || !this.options.storageTerminalFolders
        || this.storagePreviews.size >= 16) report.readOnlyReason ??= 'Cache recovery is unavailable. Inspect again later.'
      if (!report.readOnlyReason && !report.incomplete) {
        const choices = new Map<string, CacheProof>()
        for (const item of report.candidates) {
          const proof = proofs.get(item.path)
          if (!proof || item.readOnlyReason) continue
          item.selectionId = randomUUID()
          choices.set(item.selectionId, proof)
        }
        if (choices.size) this.storagePreviews.set(subscriberId, { ...context, repo, identity, choices, used: false, expires: now() + 300_000 })
      }
      return report
    }
    const scan = { ...context, done: inspect() }
    this.inspections.add(scan)
    try {
      return await scan.done
    } catch (error) {
      if (timeout.aborted) throw new Error('Storage inspection incomplete. The 60 second limit was reached.')
      if (signal.aborted) throw new GitCancelledError()
      throw error
    } finally {
      this.inspections.delete(scan)
    }
  }

  /** The renderer selects opaque entries. Only the main process knows what can be moved and where. */
  async recoverWorktreeCaches(subscriberId: number, profileId: string, repoId: string, request: string,
    ids: string[]): Promise<GitOperationResult> {
    if (this.options.storageReadOnly) throw new Error(this.options.storageReadOnly)
    const preview = this.storagePreviews.get(subscriberId)
    const stale = () => new GitStaleError('This selection is no longer valid. Inspect storage again.')
    if (!preview || preview.used || preview.profileId !== profileId || preview.repoId !== repoId || preview.request !== request) throw stale()
    preview.used = true
    const { repo, path, controller } = preview
    const confirm = this.options.confirm
    const lock = this.options.withStorageWorktree
    const current = () => {
      if (controller.signal.aborted || (this.options.now?.().getTime() ?? Date.now()) >= preview.expires
        || this.storagePreviews.get(subscriberId) !== preview || this.repoFor(this.projectFor(subscriberId, profileId), repoId) !== repo) throw stale()
    }
    try {
      current()
      if (!confirm || !lock || !ids.length || ids.length > 8 || new Set(ids).size !== ids.length) throw stale()
      const items = ids.map(id => {
        const item = preview.choices.get(id)
        if (!item) throw stale()
        return item
      })
      return await this.enqueueWrite(repo, async write => {
        const signal = AbortSignal.any([write, controller.signal])
        const check = async (abort: AbortSignal) => {
          current()
          const state = await this.checkStorage(preview, repo, abort)
          if (state.identity !== preview.identity) throw stale()
          return state
        }
        try {
          const before = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
          const { site, runner, stillIdle } = await check(before)
          const batch = { site, items, folder: recoveryFolder(path) }
          await checkCacheRoots(runner, path, items, before)
          await checkRecoverySite(batch)
          current()
          stillIdle()
          const detail = [
            'Linked worktree: ' + formatReviewText(path), '',
            ...items.map(item => item.path + '/ (' + item.bytes.toLocaleString() + ' bytes)'),
            '', 'Confirm that you can rebuild these folders or reinstall dependencies and have stopped all external tools. Desktop cannot detect every process or loaded module.',
            '', 'Recovery folder: ' + formatReviewText(batch.folder),
            'Move folders back to restore them. Disk space is freed only when you dispose of recovery files. No automatic deletion or reinstall.',
          ].join('\n')
          if (detail.length > 2_500) throw new Error('The selection is too long to confirm. Select fewer folders.')
          if (!await confirm(profileId, { title: 'Move selected caches to recovery?', detail, danger: true, confirmLabel: 'Move to recovery' }, subscriberId)) {
            return this.outcome({ ok: false, reason: 'cancelled', message: 'No caches moved. Inspect again to make a new selection.' })
          }
          // Do not wait for a user decision under the path/session guard. Cleanup must be able to
          // invalidate an unanswered dialog without blocking on it.
          current()
          signal.throwIfAborted()
          if ([...this.removing].some(item => sameFolder(item.path, path))
            || [...this.recovering].some(item => sameFolder(item.preview.path, path))
            || [...this.projects.values()].some(project => [...project.repos.values()].some(other =>
              other !== repo && other.pendingWrites && this.conflictsWithRecovery(other, preview)))) throw stale()
          this.revokeStorage(scan => scan !== preview && sameFolder(scan.path, path))
          const scans = [...this.inspections].filter(scan => sameFolder(scan.path, path))
          const abort = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
          const run = async () => {
            await Promise.allSettled(scans.map(scan => scan.done))
            return lock(path, async () => {
              const state = await check(abort)
              return recoverCaches(batch, abort, async () => {
                const proofs = new Map<string, CacheProof>()
                const report = await inspectStorage(state.runner, path, abort, undefined, proofs)
                if (report.incomplete || items.some(item => {
                  const next = proofs.get(item.path)
                  return !next || next.root !== item.root || next.evidence !== item.evidence || next.tree !== item.tree || next.bytes !== item.bytes
                })) throw stale()
                const last = await check(abort)
                await checkCacheRoots(last.runner, path, items, abort)
                return () => { current(); last.stillIdle() }
              })
            })
          }
          const active = { preview, done: run() }
          this.recovering.add(active)
          try {
            const { recovery, failure } = await active.done
            return this.outcome({
              ok: !failure, reason: failure ? 'failed' : null,
              message: failure ? (recovery.moved.length ? failure : 'No folders moved. ' + failure) : 'Selected caches moved to recovery.',
              ...(recovery.moved.length ? { cacheRecovery: recovery } : {}),
            })
          } finally { this.recovering.delete(active) }
        } catch (error) {
          if (signal.aborted) return this.outcome({ ok: false, reason: 'cancelled', message: 'Cache recovery cancelled. No folders moved.' })
          throw error
        }
      })
    } finally {
      if (this.storagePreviews.get(subscriberId) === preview) this.storagePreviews.delete(subscriberId)
    }
  }

  private async worktreeLocalCheck(profileId: string, runtime: GitRuntime, repo: RepoRuntime, view: GitWorktreeView,
    mode: 'ancestry' | 'github' | 'storage', signal: AbortSignal): Promise<WorktreeLocalCheck> {
    const storage = mode === 'storage'
    // The Linux worker's reports: see `storageReadOnly`.
    const readOnly = storage && !!this.options.storageReadOnly
    const protectIgnored = mode === 'github'
    const blocked = (reason: string, code: GitOperationResult['reason'] = 'failed'): WorktreeLocalCheck => ({ reason, code })
    const unknown = (reason: string): WorktreeLocalCheck => ({ reason: `Could not verify this worktree. ${reason}`, code: 'failed', unverified: true })
    if (view.main) return blocked('The main worktree is the repository itself and cannot be removed here.')
    if (view.current) return blocked('This worktree is the one shown in the panel. Choose its repository first, then remove it.')
    if (view.bare) return blocked('This worktree is bare.')
    if (view.locked !== null) return blocked(`This worktree is locked${view.locked === 'locked' ? '' : `: ${view.locked}`}. Unlock it from a terminal if you mean to remove it.`)
    if (view.prunable !== null) return blocked(`Git already considers this worktree prunable (${view.prunable}). Run git worktree prune from a terminal.`)
    if (!view.head) return unknown('The checkout has no verified tip.')
    try {
      const selectedRoot = repo.discovered.root
      const listed = await inspectRegisteredWorktree(view.path, selectedRoot)
      if (!listed || listed.issue || listed.branch !== view.branch) return unknown('Its linked checkout identity changed.')
      const liveSet = (): Array<string | null> => [
        ...(this.options.liveSessionFolders?.(profileId) ?? []),
        ...(storage ? this.options.storageTerminalFolders?.() ?? [] : []),
      ]
      const sameSet = (left: Array<string | null>, right: Array<string | null>): boolean =>
        left.length === right.length && left.every((folder, index) => folder === right[index])
      let folders = liveSet()
      for (let round = 0; ; round += 1) {
        for (const folder of folders) {
          if (storage && (!folder || !isLocalFilesystemPath(folder) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(folder)))) {
            return blocked(`A session folder is unknown${readOnly ? '' : ', possibly in WSL'}. Wait for it or close that session.`)
          }
          if (folder === null) return blocked('A session has not reported where it runs yet; it might be this worktree. Wait for it, or close it, then try again.', 'agent-working')
          const real = await realPathNative(folder).catch(() => null)
          if (storage && !real) {
            return blocked(readOnly ? 'A session folder cannot be verified. Wait for it or close that session.'
              : 'A session or terminal folder cannot be verified on this host, possibly because it is in WSL.')
          }
          if (real === null) return blocked('A session’s folder cannot be checked, so the worktree is not removed. Close that session, then try again.', 'agent-working')
          if (isSameOrInside(real, listed.root)) return blocked(storage
            ? 'A Desktop session or terminal uses this worktree.' : 'A session is running in this worktree. Close it first.', 'agent-working')
        }
        const again = liveSet()
        if (sameSet(folders, again)) break
        if (round >= 4) return blocked('Sessions kept starting or moving while the worktree was being checked. Try again when they settle.', 'agent-working')
        folders = again
      }
      const entry = await inspectRegisteredWorktree(view.path, selectedRoot)
      if (!entry || entry.issue || entry.branch !== view.branch
        || !sameFolder(entry.root, listed.root) || !sameFolder(entry.gitDir, listed.gitDir)) {
        return unknown('Its linked checkout identity changed.')
      }
      const trust = this.options.trustStore
      // Never ask the host about an unused linked checkout for a read-only report: it answers only for the workspace
      // and its session worktrees. The effective configuration must then match the reviewed repository.
      const scan = await scanRepoConfig(runtime.runner, entry.root, signal, {
        areIncludesApproved: async (path, ownHash) => (!readOnly && await trust.areIncludesApproved(path, ownHash))
          || (repo.scan?.ownHash === ownHash && await trust.areIncludesApproved(selectedRoot, ownHash)),
      })
      // Trust can be shared only for the same effective config of the same registered repository.
      if (scan.items.length > 0 && !(!readOnly && await trust.isTrusted(entry.root, scan.hash))
        && !(repo.scan?.hash === scan.hash && await trust.isTrusted(selectedRoot, scan.hash))) {
        return unknown('Its Git settings need review.')
      }
      const where = { cwd: entry.root, signal }
      const args = ['rev-parse', '--show-toplevel', '--absolute-git-dir']
      if (storage) args.push('--verify', 'HEAD')
      const actual = await runtime.runner.run({ ...where, args })
      const [actualRoot, actualGitDir, tip] = actual.stdout.toString('utf8').trimEnd().split(/\r?\n/)
      if (!gitSucceeded(actual) || !actualRoot || !actualGitDir
        || !sameFolder(await realPathNative(actualRoot), entry.root) || !sameFolder(await realPathNative(actualGitDir), entry.gitDir)) {
        return unknown('Git does not resolve to the selected linked checkout.')
      }
      let indexStamp = ''
      if (storage) {
        if (tip !== view.head) return unknown('The checkout tip changed.')
        indexStamp = await storageIndex(entry.gitDir)
      } else {
        if (protectIgnored) {
          const index = await runtime.runner.run({ ...where, args: ['ls-files', '-v', '--stage', '-z'] })
          if (!gitSucceeded(index) || splitNul(index.stdout.toString('utf8')).some(line =>
            !/^[A-Z] [0-7]{6} [0-9a-f]{40,64} [0-3]\t/.test(line) || line.startsWith('S ') || line.slice(2, 8) === '160000')) {
            return unknown('The index contains unchecked paths or could not be read completely.')
          }
        }
        // Keep the strict file scan after the asynchronous session-folder checks.
        // Git worktree remove itself would allow ignored files.
        const result = await runtime.runner.run({ ...where, args: worktreeStatusArgs(protectIgnored) })
        if (!gitSucceeded(result)) return unknown('Local files could not be checked completely.')
        const status = parseStatusV2(result.stdout.toString('utf8'))
        if (status.malformed || status.truncated || status.lossyPaths || status.branch.oid !== view.head || status.branch.head !== view.branch) {
          return unknown('Local files or the current checkout tip could not be checked completely.')
        }
        if (status.totalEntries > 0) {
          const paths = status.entries.slice(0, 3).map(item => redactDiagnosticText(item.path).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 80)).join(', ')
          const ignored = status.entries.some(item => item.kind === 'ignored')
          return blocked(`The worktree has ${ignored ? 'ignored files or local changes' : 'uncommitted changes'}${paths ? ` (${paths})` : ''}.`, 'local-changes')
        }
      }
      if (!sameSet(folders, liveSet())) {
        return blocked('Sessions changed while local files were being checked. Try again when they settle.', 'agent-working')
      }
      const stamps = [entry.root, entry.gitDir, join(entry.root, '.git')].map(path => lstatSync(path, { bigint: true }))
      if (!stamps[0]?.isDirectory() || !stamps[1]?.isDirectory() || !stamps[2]?.isFile()) {
        return unknown('Its linked checkout identity changed.')
      }
      const identity = JSON.stringify([entry.root, entry.gitDir, ...stamps.map(stat => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`)])
      if (!storage) return { identity }
      return {
        identity: JSON.stringify([identity, indexStamp, scan.hash, repo.scan?.hash]),
        storage: {
          site: { root: view.path, gitDir: entry.gitDir, branch: view.branch, checkout: createHash('sha256').update(identity).digest('hex') },
          stillIdle: () => sameSet(folders, liveSet()),
        },
      }
    } catch {
      return unknown('Its checkout identity or local state could not be read.')
    }
  }

  /** The ref a worktree's branch must be merged into before the worktree can be removed: `origin/HEAD` when known, else a
   * local `main` or `master`. Null when none exists; then nothing is called merged. */
  private async defaultBranchRef(runtime: GitRuntime, root: string, signal: AbortSignal): Promise<string | null> {
    const origin = await runtime.runner.run({ cwd: root, args: defaultBranchRefArgs(), signal, timeoutMs: 15_000 })
    const pointed = gitSucceeded(origin) ? origin.stdout.toString('utf8').trim() : ''
    if (/^refs\/remotes\/[^\s]+$/.test(pointed)) return pointed
    for (const candidate of ['refs/heads/main', 'refs/heads/master']) {
      if (gitSucceeded(await runtime.runner.run({ cwd: root, args: verifyRefArgs(candidate), signal, timeoutMs: 15_000 }))) return candidate
    }
    return null
  }

  /**
   * Remove a linked worktree of the repository. Fail closed: refused unless the worktree is listed, is not the main worktree
   * or the one shown, and has local ancestry or verified GitHub evidence. A clean checkout and explicit native confirmation
   * are required. Check the target again after confirmation before invoking non-forced Git removal.
   */
  removeWorktree(subscriberId: number, profileId: string, repoId: string, path: string, expected?: GitCommitHead): Promise<GitOperationResult> {
    const project = this.projectFor(subscriberId, profileId)
    const repo = this.repoFor(project, repoId)
    if (typeof path !== 'string' || path.length === 0 || path.length > 4_096 || path.includes('\0')) throw new Error('Invalid worktree')
    return this.enqueueWrite(repo, async signal => {
      const runtime = await this.runtimeFor(project, repo)
      if (!runtime || repo.state !== 'ready') throw new Error('This repository is not available')
      await this.requireGate(project, repo, runtime, signal)
      await this.freshenBeforeWrite(project, repo)
      const root = repo.discovered.root
      const refused = (reason: GitOperationResult['reason'], text: string): GitOperationResult =>
        this.outcome({ ok: false, reason, message: text, status: repo.statusView })
      interface CheckedWorktree { view: GitWorktreeView; identity: string; proof: WorktreeMergeProof | null }
      const changed = (): never => { throw new WriteRefused(refused('failed', 'The worktree changed after it was checked. Refresh and try again.')) }
      const checkLocal = async (previous?: CheckedWorktree, protectIgnored = false): Promise<CheckedWorktree> => {
        const matches = await this.readWorktreeViews(runtime, root, signal, path)
        const [view] = matches
        if (!view) throw new WriteRefused(refused('failed', 'That worktree is no longer listed. Refresh and try again.'))
        if (matches.length !== 1) changed()
        if (expected && (view.head !== expected.headOid || view.branch !== expected.branch)) changed()
        if (previous && (view.head !== previous.view.head || view.branch !== previous.view.branch || view.merged !== previous.view.merged)) changed()
        const local = await this.worktreeLocalCheck(profileId, runtime, repo, view, protectIgnored ? 'github' : 'ancestry', signal)
        if ('reason' in local) throw new WriteRefused(refused(local.code, local.reason))
        if (previous && local.identity !== previous.identity) changed()
        return { view, identity: local.identity, proof: null }
      }
      const checkProof = async (checked: CheckedWorktree): Promise<CheckedWorktree> => {
        const { view } = checked
        if (view.merged === true) return checked
        if (!view.branch || !view.head) throw new WriteRefused(refused('failed', 'Its commit is not merged into the default branch.'))
        const candidate = { branch: view.branch, head: view.head }
        const proofs = await this.worktreeMergeResults(runtime, root, [candidate], signal, false)
        const match = proofs?.get(worktreeMergeKey(candidate))
        if (!proofs) throw new WriteRefused(refused('failed', 'Its branch is not merged into the default branch.'))
        if (!match || 'reason' in match) throw new WriteRefused(refused('failed', match?.reason ?? UNVERIFIED_WORKTREE_MERGE))
        const { proof } = match
        if (checked.proof && (checked.proof.pull.number !== proof.pull.number
          || checked.proof.pull.mergeOid !== proof.pull.mergeOid || checked.proof.repository !== proof.repository
          || checked.proof.trackingRef !== proof.trackingRef)) changed()
        await this.requireGate(project, repo, runtime, signal)
        const currentOrigin = await worktreeMergeOrigin(runtime.runner, root, signal)
        if (!currentOrigin || currentOrigin === 'unverified' || currentOrigin.repository !== proof.repository
          || (currentOrigin.symbolicBase !== null && currentOrigin.symbolicBase !== proof.trackingRef)
          || currentOrigin.tracking.get(proof.trackingRef) !== proof.baseOid) changed()
        // The forge check can take seconds. Check the checkout, use, and files again after it completes.
        return { ...await checkLocal(checked, true), proof }
      }
      let checked: CheckedWorktree
      try { checked = await checkProof(await checkLocal()) } catch (error) { if (error instanceof WriteRefused) return error.result; throw error }
      const target = checked.view
      if (!this.options.confirm) return refused('failed', 'Removing a worktree needs a confirmation window, which is not available.')
      const label = target.branch ?? target.path.split(/[\\/]/).filter(Boolean).at(-1) ?? target.path
      const confirmed = await this.options.confirm(profileId, {
        title: `Remove worktree "${label}"?`,
        detail: checked.proof
          ? `${target.path} will be deleted. GitHub PR #${checked.proof.pull.number} into ${checked.proof.pull.baseBranch} verifies this exact checkout.\n\n`
            + 'Removal requires a clean worktree with no untracked or ignored files. The branch and saved session history are kept.'
          : `${target.path} will be deleted, including files Git ignores there (build output, node_modules, local .env files).\n\n`
            + `Its branch${target.branch ? ` "${target.branch}"` : ''} is merged and is kept. If the worktree has uncommitted changes, Git refuses and nothing is deleted.`,
        confirmLabel: 'Remove worktree', danger: true,
      }, subscriberId)
      if (!confirmed) return this.outcome({ ok: false, reason: 'cancelled', message: 'Not removed.', status: repo.statusView })
      return this.withWorktreeRemoval(target.path, async () => {
        const emit = this.emitter(subscriberId, profileId, repoId, 'worktree-remove')
        let result: GitRunResult
        try {
          const command: GitRunOptions = {
            cwd: root, kind: 'write', disableHooks: true, args: worktreeRemoveArgs(target.path), signal, timeoutMs: 120_000, onOutput: emit,
          }
          if (checked.proof) {
            await this.requireGate(project, repo, runtime, signal)
            await checkProof(checked)
            // A lock wait would age the live GitHub proof. Leave the checkout for a fresh manual attempt.
            result = await this.runChange(project, repo, runtime, command)
          } else {
            result = await this.runWithLockWait(project, repo, runtime, command, async () => {
              await this.requireGate(project, repo, runtime, signal)
              await checkLocal(checked)
            })
          }
        } catch (error) {
          if (error instanceof WriteRefused) return error.result
          throw error
        }
        const status = await this.statusAfterWrite(project, repo)
        if (!gitSucceeded(result)) {
          if (result.cancelled) return this.outcome({ ok: false, reason: 'cancelled', message: 'Cancelled.', output: tailOutput(result), status })
          if (isIndexLockFailure(result)) return { ...this.failure(result, root, 'git worktree remove'), status }
          const text = String(result.stderr)
          if (/modified or untracked|contains .*changes|use --force/i.test(text)) return this.outcome({ ok: false, reason: 'local-changes', message: 'The worktree has uncommitted changes, so Git refused and nothing was deleted. Commit or discard them in that worktree first.', output: tailOutput(result), status })
          return { ...this.failure(result, root, 'git worktree remove'), status }
        }
        // The entry for this worktree (if it was listed as a repository) drops out at the next refresh.
        this.schedule(project, 0)
        return this.outcome({ ok: true, message: `Removed worktree ${label}.`, output: tailOutput(result), status })
      })
    })
  }

  private async readBranches(runtime: GitRuntime, root: string, signal: AbortSignal): Promise<GitBranchView[]> {
    const result = await runtime.runner.run({ cwd: root, args: branchListArgs(), signal, timeoutMs: 15_000 })
    if (!gitSucceeded(result)) throw new Error(describeFailure(result, 'git for-each-ref', root))
    return parseBranches(result.stdout.toString('utf8'))
  }

  /** Create a branch at the current commit and switch to it. No file changes, so no confirmation; a branch name is all it needs. */
  createBranch(subscriberId: number, profileId: string, repoId: string, name: string, expected: ExpectedHead): Promise<GitOperationResult> {
    return this.changeBranch('create', subscriberId, profileId, repoId, name, expected)
  }

  /**
   * Switch to another local branch. This rewrites files under any Copilot session working in the project, so it is refused while
   * one is working and otherwise needs the person's confirmation in a native window. Git itself refuses, and changes nothing, when
   * uncommitted changes would be overwritten: the panel never passes `--force` or `--merge`.
   */
  switchBranch(subscriberId: number, profileId: string, repoId: string, name: string, expected: ExpectedHead): Promise<GitOperationResult> {
    return this.changeBranch('switch', subscriberId, profileId, repoId, name, expected)
  }

  private async changeBranch(kind: 'create' | 'switch', subscriberId: number, profileId: string, repoId: string, name: string, expected: ExpectedHead): Promise<GitOperationResult> {
    const project = this.projectFor(subscriberId, profileId)
    const repo = this.repoFor(project, repoId)
    const runtime = await this.runtimeFor(project, repo)
    if (!runtime || repo.state !== 'ready') throw new Error('This repository is not available')
    if (typeof name !== 'string' || name.includes('\0')) throw new Error('Invalid branch name')
    return this.enqueueWrite(repo, async signal => {
      await this.requireGate(project, repo, runtime, signal)
      await this.freshenBeforeWrite(project, repo)
      const root = repo.discovered.root
      const branch = repo.status?.branch
      if (!branch) throw new Error('This repository is not available')
      const refused = (reason: GitOperationResult['reason'], text: string): GitOperationResult =>
        this.outcome({ ok: false, reason, message: text, status: repo.statusView })
      const read = async (args: string[]): Promise<string | null> => {
        const result = await runtime.runner.run({ cwd: root, args, signal, timeoutMs: 15_000 })
        return gitSucceeded(result) ? result.stdout.toString('utf8').trim() : null
      }
      // The person chose this from a branch at a commit. If another tool has moved on, nothing happens.
      const moved = (head: string | null, oid: string | null): boolean => expected.branch !== head || expected.headOid !== oid
      if (branch.oid === null) return refused('failed', 'There are no commits yet. Make the first commit before creating or switching branches.')
      if (moved(branch.head, branch.oid)) throw new GitStaleError('The branch changed since you last looked. Check it, then try again.')

      const verb = kind === 'create' ? 'create' : 'switch'
      if (kind === 'create') {
        const problem = branchNameProblem(name)
        if (problem) return refused('failed', problem)
        if (!gitSucceeded(await runtime.runner.run({ cwd: root, args: refFormatArgs(name), signal, timeoutMs: 15_000 }))) return refused('failed', 'That is not a valid branch name.')
      }
      const branches = await this.readBranches(runtime, root, signal)
      if (kind === 'create' && branches.some(item => item.name === name)) return refused('failed', 'A branch with that name already exists.')
      if (kind === 'switch') {
        const target = branches.find(item => item.name === name)
        if (!target) return refused('failed', `There is no local branch "${name}".`)
        if (target.current) return refused('failed', `You are already on "${name}".`)
        const working = await this.options.sessionActivity?.(profileId)
        if (working?.busy) return refused('agent-working', `${working.detail}. Switching branches rewrites files under it. Wait for it to finish, then switch.`)
        if (!this.options.confirmSwitch && !this.options.confirm) return refused('failed', 'Switching branches needs a confirmation window, which is not available.')
        const changes = repo.statusView?.totalEntries ?? 0
        const confirmed = this.options.confirmSwitch
          ? await this.options.confirmSwitch({ repo: root, from: branch.detached ? null : branch.head, to: name, changes }, signal)
          : await this.options.confirm!(profileId, {
            title: `Switch to "${name}"?`,
            detail: `${repo.discovered.relativePath === '.' ? 'This repository' : repo.discovered.relativePath} will move from "${branch.head ?? 'a detached commit'}" to "${name}", and the files in your folder will change to match it.\n\n`
              + (changes > 0 ? `${changes} uncommitted change${changes === 1 ? '' : 's'} stay in your folder. If any of them would be overwritten, Git refuses and nothing is changed.` : 'There are no uncommitted changes.'),
            confirmLabel: 'Switch branch',
          }, subscriberId)
        if (!confirmed || signal.aborted) return this.outcome({ ok: false, reason: 'cancelled', message: 'Not switched.', status: repo.statusView })
      }

      const emit = this.emitter(subscriberId, profileId, repoId, 'switch')
      let result: GitRunResult
      try {
        result = await this.runWithLockWait(project, repo, runtime, {
          cwd: root, kind: 'write', disableHooks: true, args: kind === 'create' ? createBranchArgs(name) : switchArgs(name), signal, timeoutMs: 120_000, onOutput: emit,
        }, async () => {
          // A confirmation window can stay open for a long time, and a lock wait for seconds: before every attempt it must still be the
          // branch, at the commit, that was confirmed, and (for a switch) no session may have started working meanwhile.
          // A lock retry re-enters preflight after the first Git command has already started.
          // An aborted check says nothing about availability, HEAD or session activity.
          if (signal.aborted) throw new GitCancelledError()
          try {
            await this.requireGate(project, repo, runtime, signal)
            const headRef = await read(headRefArgs())
            const head = headRef === null ? null : headRef.startsWith('refs/heads/') ? headRef.slice('refs/heads/'.length) : headRef
            if (moved(head, await read(['rev-parse', 'HEAD']))) throw new GitStaleError('The branch changed while you were deciding. Nothing was switched. Check it, then try again.')
            const working = kind === 'switch' ? await this.options.sessionActivity?.(profileId) : undefined
            if (working?.busy) throw new WriteRefused(refused('agent-working', `${working.detail}. Switching branches rewrites files under it. Wait for it to finish, then switch.`))
          } catch (error) {
            if (signal.aborted) throw new GitCancelledError()
            throw error
          }
        })
      } catch (error) {
        if (error instanceof WriteRefused) return error.result
        throw error
      }
      const status = await this.statusAfterWrite(project, repo)
      if (!gitSucceeded(result)) {
        if (result.cancelled) return this.outcome({ ok: false, reason: 'cancelled', message: 'Cancelled.', output: tailOutput(result), status })
        if (isIndexLockFailure(result)) return { ...this.failure(result, root, `git ${verb}`), status }
        const failed = describeSwitchFailure(result, kind)
        return this.outcome({ ok: false, reason: failed.reason, message: failed.message, output: tailOutput(result), status })
      }
      return this.outcome({ ok: true, message: kind === 'create' ? `Created and switched to ${name}.` : `Switched to ${name}.`, output: tailOutput(result), status })
    })
  }

  // ---- discard ------------------------------------------------------------------------------------------------------

  /** Which entries a discard request means, checked against the exact list the person was looking at. */
  private discardableEntries(repo: RepoRuntime, entryIds: readonly string[], generation: number): GitStatusEntry[] {
    if (repo.generation !== generation) throw new GitStaleError()
    if (entryIds.length === 0 || entryIds.length > 500) throw new Error('Choose between 1 and 500 files')
    const chosen: GitStatusEntry[] = []
    for (const id of new Set(entryIds)) {
      const entry = repo.entries.get(id)
      if (!entry) throw new GitStaleError()
      // Working-tree changes of tracked files, and untracked files and folders. Not conflicts, submodules, or an added-but-empty file.
      const tracked = !entry.submodule && ((entry.kind === 'changed' && ['M', 'T', 'D'].includes(entry.worktree)) || (entry.kind === 'renamed' && ['M', 'T'].includes(entry.worktree)))
      if (tracked || entry.kind === 'untracked') chosen.push(entry)
    }
    if (chosen.length === 0) throw new Error('There is nothing to discard in that selection')
    return chosen
  }

  /**
   * Throw away working-tree changes. Irreversible by nature, so: a copy of each tracked file is saved to a folder the app owns before
   * it is restored; untracked files go to recoverable storage, never deleted outright, and a folder that holds a git repository is never
   * touched. The person confirms in a native window that lists the files, and it is refused while a Copilot session is working.
   * Everything is checked before the window opens (so nothing is offered that cannot be done safely) and again after it closes.
   */
  async discard(subscriberId: number, profileId: string, repoId: string, entryIds: readonly string[], generation: number): Promise<GitOperationResult> {
    const project = this.projectFor(subscriberId, profileId)
    const repo = this.repoFor(project, repoId)
    const runtime = await this.runtimeFor(project, repo)
    if (!runtime || repo.state !== 'ready') throw new Error('This repository is not available')
    return this.enqueueWrite(repo, async signal => {
      await this.requireGate(project, repo, runtime, signal)
      await this.freshenBeforeWrite(project, repo)
      const entries = this.discardableEntries(repo, entryIds, generation)
      const root = repo.discovered.root
      const refused = (reason: GitOperationResult['reason'], text: string): GitOperationResult => this.outcome({ ok: false, reason, message: text, status: repo.statusView })
      const tracked = entries.filter(entry => entry.kind !== 'untracked').map(entry => entry.path)
      const untracked = entries.filter(entry => entry.kind === 'untracked').map(entry => entry.path)
      const recovery = this.options.recovery
      const snapshotDirectory = recovery?.directory ?? this.options.snapshotDirectory
      const trashName = recovery ? `Linux recovery folder (${recovery.directory})` : TRASH_NAME
      const limits = {
        ...(recovery ? { verifyStorage: (path: string) => recovery.verifyStorage(path) } : {}),
        ...(this.options.maxSnapshotFileBytes !== undefined ? { maxFileBytes: this.options.maxSnapshotFileBytes } : {}),
        ...(this.options.maxSnapshotTotalBytes !== undefined ? { maxTotalBytes: this.options.maxSnapshotTotalBytes } : {}),
      }

      // Everything the discard needs, checked now and again once the person has answered.
      const prepare = async (): Promise<{ problems: string[]; trash: string[] }> => {
        const problems = await checkSnapshotable(root, tracked, limits)
        const trash: string[] = []
        for (const path of untracked) {
          const verdict = await checkTrashable(root, path)
          if (verdict.ok) trash.push(verdict.absolute); else problems.push(verdict.reason)
        }
        if (recovery && !problems.length) {
          try { await recovery.prepare(root, trash) }
          catch (error) { problems.push(error instanceof Error ? error.message : 'Cannot prepare Linux recovery storage') }
        }
        return { problems, trash }
      }
      const blocked = (problems: string[]): GitOperationResult =>
        refused('failed', `${problems.slice(0, 3).join('. ')}${problems.length > 3 ? ` (and ${problems.length - 3} more problems)` : ''}. Nothing was discarded.`)
      const dropped = (saved: Snapshot | null): GitOperationResult => {
        // The panel shows the repository as it now is: no longer this project's.
        project.view = this.buildView(project, runtime)
        this.publish(project)
        return refused('failed', `${repo.error ?? 'This repository is not available'}. Nothing was discarded.${saved && saved.files > 0 ? ` A copy of the files is in ${saved.directory}.` : ''}`)
      }
      const working = async (): Promise<GitOperationResult | null> => {
        if (signal.aborted) return refused('cancelled', 'Discard cancelled.')
        const activity = await this.options.sessionActivity?.(profileId)
        return activity?.busy ? refused('agent-working', `${activity.detail}. Discarding changes files under it. Wait for it to finish, then discard.`) : null
      }

      if (!recovery && !this.options.confirm) return refused('failed', 'Discarding needs a confirmation window, which is not available.')
      if (tracked.length > 0 && !snapshotDirectory) return refused('failed', 'Discarding tracked changes saves a copy first, and there is no place to keep it.')
      if (untracked.length > 0 && !recovery && !this.options.trash) return refused('failed', `Discarding untracked files moves them to the ${TRASH_NAME}, which is not available.`)
      const busy = await working()
      if (busy) return busy
      const first = await prepare()
      if (first.problems.length > 0) return blocked(first.problems)

      const shown = [...tracked.map(path => `  ${path}`), ...untracked.map(path => `  ${path}  (untracked)`)]
      const confirmed = recovery ? await recovery.confirm(root, tracked, untracked) : await this.options.confirm!(profileId, {
        title: `Discard ${entries.length} change${entries.length === 1 ? '' : 's'}?`,
        detail: `${shown.slice(0, 12).join('\n')}${shown.length > 12 ? `\n  …and ${shown.length - 12} more` : ''}\n\n`
          + (tracked.length > 0 ? `Tracked files go back to their last committed or staged version. A copy of what is on disk now is saved first.\n` : '')
          + (untracked.length > 0 ? `Untracked items are moved to the ${TRASH_NAME}.` : ''),
        confirmLabel: 'Discard', danger: true,
      }, subscriberId)
      if (!confirmed || signal.aborted) return this.outcome({ ok: false, reason: 'cancelled', message: 'Nothing was discarded.', status: repo.statusView })

      // The window may have been open for a while: the list, the session and the files can all have moved.
      await this.requireGate(project, repo, runtime, signal)
      await this.freshenBeforeWrite(project, repo)
      if (repo.generation !== generation) throw new GitStaleError('The file list changed while you were deciding. Nothing was discarded. Check it, then try again.')
      const later = await working()
      if (later) return later
      const second = await prepare()
      if (second.problems.length > 0) return blocked(second.problems)

      let note = ''
      if (tracked.length > 0) {
        // Restoring can wait for `index.lock` for seconds, so nothing decided earlier is trusted at the moment of an attempt. Before
        // every attempt: the trust gate, the session, and the paths (a link may have appeared) are checked again, and the saved copy
        // is of the files as they are now. A copy made for an earlier attempt is reused only if the files still look the same,
        // otherwise a new one is made, so work added during the wait is in a copy and never overwritten by an older one.
        let kept: Snapshot | null = null
        let result: GitRunResult
        try {
          result = await this.runWithLockWait(project, repo, runtime, {
            cwd: root, kind: 'write', disableHooks: true, args: restoreArgs(), stdin: `${tracked.join('\0')}\0`, signal, timeoutMs: 120_000,
            onOutput: this.emitter(subscriberId, profileId, repoId, 'discard'),
          }, async () => {
            await this.requireGate(project, repo, runtime, signal)
            const stillBusy = await working() // Includes the host activity check on WSL.
            if (stillBusy) throw new WriteRefused(stillBusy)
            const problems = await checkSnapshotable(root, tracked, limits)
            if (problems.length > 0) throw new WriteRefused(blocked(problems))
            const stamps = await stampFiles(root, tracked)
            const current = kept as Snapshot | null
            if (current === null || tracked.some(path => current.stamps.get(path) !== stamps.get(path))) {
              try {
                await recovery?.prepare(root, second.trash)
                signal.throwIfAborted()
                // The copy reads every chosen file, so it is not started for a folder that has been withdrawn.
                if (!await this.ownedWorktree(repo)) throw new WriteRefused(dropped(null))
                kept = await saveSnapshot(snapshotDirectory!, root, tracked, this.options.now?.() ?? new Date(), limits)
              } catch (error) {
                if (error instanceof DiscardRefused) throw new WriteRefused(refused('failed', error.message))
                throw error
              }
            }
            if (recovery) {
              // A large copy or a lock retry can outlive the sender or the files it backed up.
              const saved = kept as Snapshot
              await recovery.verifyStorage(saved.directory)
              const latest = await stampFiles(root, tracked)
              if (tracked.some(path => saved.stamps.get(path) !== latest.get(path))) throw new GitStaleError()
              const busy = await working()
              if (busy) throw new WriteRefused(busy)
            }
            // Saving the copy can take long, and the last session of a worktree can close meanwhile. Its sessions are then
            // no longer among those just asked about, so the folder itself is checked once more, last of all.
            if (!await this.ownedWorktree(repo)) throw new WriteRefused(dropped(kept as Snapshot | null))
          })
        } catch (error) {
          if (error instanceof WriteRefused) return error.result
          throw error
        }
        if (!recovery) await pruneSnapshots(snapshotDirectory!)
        const snapshot = kept as Snapshot | null
        if (!gitSucceeded(result)) {
          const status = await this.statusAfterWrite(project, repo)
          const failed = this.failure(result, root, 'git restore')
          return { ...failed, message: `${failed.message}${snapshot ? ` A copy of the files is in ${snapshot.directory}.` : ''}`, status }
        }
        if (snapshot && snapshot.files > 0) note = snapshot.files === 1 ? ` A copy of the changed file is saved in ${snapshot.directory}.` : ` Copies of the ${snapshot.files} changed files are saved in ${snapshot.directory}.`
      }
      // Each untracked item is checked once more right before it is moved: the restore above may have waited, and a folder can have
      // been replaced by a link, or a session may have started, since the checks before the window.
      const problems: string[] = []
      let moved = 0
      for (const path of untracked) {
        const busyNow = await working()
        if (busyNow) { problems.push(`${busyNow.message.split('.')[0]}`); break }
        const verdict = await checkTrashable(root, path)
        if (!verdict.ok) { problems.push(verdict.reason); continue }
        // Last of all, as before every write: the worktree's last session can have closed during the checks above.
        if (!await this.ownedWorktree(repo)) { problems.push(repo.error ?? 'This repository is not available'); break }
        try {
          signal.throwIfAborted()
          // Preparing recovery storage for the item takes time too, so the move asks once more itself, right before it renames.
          if (recovery) await recovery.move(root, verdict.absolute, signal, async () => {
            if (!await this.ownedWorktree(repo)) throw new Error(repo.error ?? 'This repository is not available')
            this.options.onWriteStart?.()
          })
          else await this.options.trash!(verdict.absolute)
          moved++
        } catch (error) { problems.push(`${path}: ${redactDiagnosticText(error instanceof Error ? error.message : String(error)).slice(0, 200)}`) }
      }
      if (recovery && moved) note += ` Moved ${moved} untracked ${moved === 1 ? 'item' : 'items'} to the ${trashName}. Recovery copies stay there until you remove them.`
      const status = await this.statusAfterWrite(project, repo)
      if (problems.length > 0) {
        return this.outcome({ ok: false, reason: 'failed', message: `${untracked.length - moved} of ${untracked.length} untracked item${untracked.length === 1 ? '' : 's'} ${untracked.length - moved === 1 ? 'was' : 'were'} not moved to the ${trashName}: ${problems[0]}.${note}`, status })
      }
      return this.outcome({ ok: true, message: `Discarded ${entries.length} change${entries.length === 1 ? '' : 's'}.${note}`, status })
    })
  }

  /** Which entries a stage or unstage request means, checked against the exact list the person was looking at. */
  private writableEntries(repo: RepoRuntime, entryIds: readonly string[], generation: number, operation: 'stage' | 'unstage'): GitStatusEntry[] {
    if (repo.generation !== generation) throw new GitStaleError()
    if (entryIds.length === 0 || entryIds.length > 5_000) throw new Error('Choose between 1 and 5,000 files')
    const chosen: GitStatusEntry[] = []
    for (const id of new Set(entryIds)) {
      const entry = repo.entries.get(id)
      if (!entry) throw new GitStaleError()
      const eligible = operation === 'stage'
        ? entry.kind === 'untracked' || entry.kind === 'unmerged' || ((entry.kind === 'changed' || entry.kind === 'renamed') && entry.worktree !== '.')
        : (entry.kind === 'changed' || entry.kind === 'renamed') && entry.index !== '.'
      if (eligible) chosen.push(entry)
    }
    if (chosen.length === 0) throw new Error(`There is nothing to ${operation} in that selection`)
    return chosen
  }

  stage(subscriberId: number, profileId: string, repoId: string, entryIds: readonly string[], generation: number): Promise<GitOperationResult> {
    return this.changeIndex('stage', subscriberId, profileId, repoId, entryIds, generation)
  }

  unstage(subscriberId: number, profileId: string, repoId: string, entryIds: readonly string[], generation: number): Promise<GitOperationResult> {
    return this.changeIndex('unstage', subscriberId, profileId, repoId, entryIds, generation)
  }

  private async changeIndex(operation: 'stage' | 'unstage', subscriberId: number, profileId: string, repoId: string, entryIds: readonly string[], generation: number): Promise<GitOperationResult> {
    const project = this.projectFor(subscriberId, profileId)
    const repo = this.repoFor(project, repoId)
    const runtime = await this.runtimeFor(project, repo)
    if (!runtime || repo.state !== 'ready') throw new Error('This repository is not available')
    return this.enqueueWrite(repo, async signal => {
      // Everything is checked again now that this write has its turn: the list or the settings may have changed while it waited.
      await this.requireGate(project, repo, runtime, signal)
      await this.freshenBeforeWrite(project, repo)
      const entries = this.writableEntries(repo, entryIds, generation, operation)
      const paths = [...new Set(entries.flatMap(entry => operation === 'unstage' && entry.originalPath ? [entry.path, entry.originalPath] : [entry.path]))]
      const root = repo.discovered.root
      const result = await this.runWithLockWait(project, repo, runtime, {
        cwd: root, kind: 'write', disableHooks: true, signal, timeoutMs: 120_000,
        args: operation === 'stage' ? stageArgs() : unstageArgs(repo.status?.branch.oid != null),
        stdin: `${paths.join('\0')}\0`,
        onOutput: this.emitter(subscriberId, profileId, repoId, operation),
        // A lock wait takes seconds: a worktree whose last session closed meanwhile, or settings that changed, stop the retry.
      }, () => this.requireGate(project, repo, runtime, signal))
      const status = await this.statusAfterWrite(project, repo)
      if (!gitSucceeded(result)) return { ...this.failure(result, root, `git ${operation === 'stage' ? 'add' : 'restore'}`), status }
      const count = entries.length
      return this.outcome({ ok: true, message: `${operation === 'stage' ? 'Staged' : 'Unstaged'} ${count} file${count === 1 ? '' : 's'}.`, status })
    })
  }

  /**
   * Commit what is staged. Refused, with a result that says why, when git does not know who the author is, when a hook
   * the person has not approved would run, or when conflicts are unresolved. The message goes in on stdin, hooks run only
   * after approval, and the exit code decides success.
   */
  /** Amend the last commit with what is staged and the given message. See `commit`; the commit must be the one on screen, and not published. */
  amend(subscriberId: number, profileId: string, repoId: string, message: string, generation: number, approvedHooksHash: string | null, expected: ExpectedHead): Promise<GitOperationResult> {
    return this.commit(subscriberId, profileId, repoId, message, generation, approvedHooksHash, expected)
  }

  /** The last commit as the Amend control needs it. A read: it runs no hook and changes nothing. */
  async getHeadCommit(subscriberId: number, profileId: string, repoId: string): Promise<GitHeadCommitView> {
    const project = this.projectFor(subscriberId, profileId)
    const repo = this.repoFor(project, repoId)
    const runtime = await this.runtimeFor(project, repo)
    if (!runtime || repo.state !== 'ready') throw new Error('This repository is not available')
    await this.requireGate(project, repo, runtime)
    const signal = project.abort.signal
    const root = repo.discovered.root
    const run = (args: string[]): Promise<GitRunResult> => runtime.runner.run({ cwd: root, args, signal, timeoutMs: 15_000 })
    const parents = await run(headParentsArgs())
    if (!gitSucceeded(parents)) throw new Error('There is no commit yet')
    const [oid = '', ...parentIds] = parents.stdout.toString('utf8').trim().split(' ')
    const message = await run(headMessageArgs(oid))
    // A read that failed, timed out or was cut short is an error, never "nothing": an empty list would mean "not published".
    if (!gitSucceeded(message)) throw new Error('Could not read the message of the last commit')
    const publishedTo = await publicationRefs(run, oid, this.publishedTips(root))
    if (!publishedTo) throw new Error('Could not tell where the last commit is published. Check the upstream and fetch settings or make a new commit.')
    // The message becomes the editable text of the amend, so it is loaded whole or not at all: a shortened copy would silently replace it.
    const full = message.stdout.toString('utf8').replace(/\r\n/g, '\n').trimEnd()
    if (full.length > 100_000) throw new Error('The last commit message is too long to edit here. Amend it from a terminal.')
    return { oid, isMerge: parentIds.length > 1, message: full, publishedTo }
  }

  commitSelected(subscriberId: number, profileId: string, repoId: string, entryIds: readonly string[], message: string, generation: number, approvedHooksHash: string | null, expected: GitCommitHead): Promise<GitOperationResult> {
    return this.commit(subscriberId, profileId, repoId, message, generation, approvedHooksHash, null, expected, entryIds)
  }

  async commit(subscriberId: number, profileId: string, repoId: string, message: string, generation: number, approvedHooksHash: string | null, amend: ExpectedHead | null = null, approvalHead: GitCommitHead | null = null, selectedIds: readonly string[] | null = null): Promise<GitOperationResult> {
    if (typeof message !== 'string' || message.trim() === '') throw new Error('Write a commit message first')
    if (message.length > 100_000 || message.includes('\0')) throw new Error('That commit message is not valid')
    const project = this.projectFor(subscriberId, profileId)
    const repo = this.repoFor(project, repoId)
    const runtime = await this.runtimeFor(project, repo)
    if (!runtime || repo.state !== 'ready') throw new Error('This repository is not available')
    return this.enqueueWrite(repo, async signal => {
      await this.requireGate(project, repo, runtime, signal)
      // The cached list may be older than the index (another terminal, an editor, Copilot): read it again before comparing.
      await this.freshenBeforeWrite(project, repo)
      if (repo.generation !== generation) throw new GitStaleError('The staged files changed since you last looked. Review them and commit again.')
      const root = repo.discovered.root
      const mergeHead = repo.mergeHead
      const stagedNow = async (): Promise<string> => {
        const raw = await runtime.runner.run({ cwd: root, args: stagedRawArgs(), signal })
        if (!gitSucceeded(raw)) throw new Error('Could not read what is staged')
        return raw.stdout.toString('utf8')
      }
      const staged = await stagedNow()
      const refused = (reason: GitOperationResult['reason'], text: string, extra: Partial<GitOperationResult> = {}): GitOperationResult =>
        this.outcome({ ok: false, reason, message: text, status: repo.statusView, ...extra })
      const status = repo.status
      if (!status || status.entries.some(entry => entry.kind === 'unmerged')) return refused('conflicts', 'Resolve the conflicts and stage the result before committing.')
      if (mergeHead && (amend || selectedIds)) throw new Error('Finish the Git operation in progress before amending or committing selected files.')
      const mergeTarget = mergeHead ? { branch: status.branch.head, headOid: status.branch.oid } : null
      const approvalStale = (): GitStaleError => new GitStaleError('The branch or commit changed after Git asked for hook approval. Review the staged files and commit again.')
      const branchStale = (): GitStaleError => selectedIds
        ? new GitStaleError('The branch or commit changed. Review the selected staged files and try again.')
        : approvalStale()
      if (approvalHead && (approvalHead.branch !== status.branch.head || approvalHead.headOid !== status.branch.oid)) throw branchStale()
      const selected = selectedIds ? this.writableEntries(repo, selectedIds, generation, 'unstage') : null
      if (selected && selected.length !== new Set(selectedIds).size) throw new GitStaleError('The selected staged files changed. Review them and try again.')

      // Amending rewrites the last commit, so it must be the one the person was looking at, it must be local, and it must be an
      // ordinary commit. Each of these is checked again before every attempt below.
      const run = (args: string[]): Promise<GitRunResult> => runtime.runner.run({ cwd: root, args, signal, timeoutMs: 15_000 })
      // Null when Git could not answer: an unknown publication status is never treated as "not published".
      const publishedRefs = (oid: string) => publicationRefs(run, oid, this.publishedTips(root))
      const publicationUnknown = (): GitOperationResult =>
        refused('failed', 'Git could not say whether the last commit has been published, so it will not be amended. Check the upstream and fetch settings or make a new commit.')
      const publishedRefusal = (names: string[]): GitOperationResult =>
        refused('published', `This commit is already on ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}. Amending it would rewrite history others may have, and a push of it would need a force push, which the panel never does. Make a new commit instead.`)
      let headIsEmpty = false
      if (amend) {
        if (status.branch.oid === null) return refused('failed', 'There is no commit to amend.')
        if (amend.branch !== status.branch.head || amend.headOid !== status.branch.oid) throw new GitStaleError('The last commit changed since you looked. Check it, then try again.')
        const parents = await run(headParentsArgs())
        if (!gitSucceeded(parents)) return refused('failed', 'Git could not read the last commit, so it will not be amended. Try again.')
        if (parents.stdout.toString('utf8').trim().split(' ').length > 2) return refused('failed', 'The last commit is a merge. Amend it from a terminal.')
        const names = await publishedRefs(amend.headOid)
        if (names === null) return publicationUnknown()
        if (names.length > 0) return publishedRefusal(names)
        const trees = await run(headTreesArgs())
        const [headTree, parentTree] = trees.stdout.toString('utf8').trim().split(String.fromCharCode(10)).map(line => line.trim())
        headIsEmpty = gitSucceeded(trees) && headTree !== undefined && headTree === parentTree
        const current = await run(headMessageArgs())
        const unchanged = gitSucceeded(current) && current.stdout.toString('utf8').replace(/\r\n/g, '\n').trimEnd() === message.replace(/\r\n/g, '\n').trimEnd()
        if (unchanged && !status.entries.some(entry => (entry.kind === 'changed' || entry.kind === 'renamed') && entry.index !== '.') && parseStagedRaw(staged).length === 0) {
          return refused('nothing-staged', 'There is nothing to amend: stage files, or change the message.')
        }
      }

      // The status view leaves submodules out (reading them would run git inside another repository), so a staged submodule
      // update is in the index but not in the list. A commit must not include what the person was never shown.
      const shown = new Set(status.entries.flatMap(entry => entry.index === '.' ? [] : [entry.path, ...(entry.originalPath ? [entry.originalPath] : [])]))
      const unseen = parseStagedRaw(staged).filter(entry => !shown.has(entry.path))
      if (!selected && unseen.length > 0) {
        const named = unseen.slice(0, 5).map(entry => entry.path).join(', ') + (unseen.length > 5 ? ` and ${unseen.length - 5} more` : '')
        const kind = unseen.every(entry => entry.oldMode === '160000' || entry.newMode === '160000') ? 'Staged submodule changes' : 'Staged changes'
        return refused('hidden-staged', `${kind} that this panel does not list would be included in the commit: ${named}. Unstage them, or commit from a terminal.`)
      }

      if (!amend && !mergeHead && !status.entries.some(entry => (entry.kind === 'changed' || entry.kind === 'renamed') && entry.index !== '.')) return refused('nothing-staged', 'There is nothing staged to commit.')

      for (const key of ['user.name', 'user.email']) {
        const configured = await runtime.runner.run({ cwd: root, args: configGetArgs(key), signal })
        if (!gitSucceeded(configured) || configured.stdout.toString('utf8').trim() === '') {
          return refused('identity-missing', 'Git does not know who you are. In a terminal, run: git config --global user.name "Your Name" and git config --global user.email "you@example.com", then commit again.')
        }
      }

      /** Whether the hooks a commit would run now are ones the person has approved. Null means yes; otherwise the refusal. */
      const hooksProblem = async (found: HooksInventory, approvedHash: string | null): Promise<GitOperationResult | null> => {
        if (found.unverifiable.length > 0) {
          const named = found.unverifiable.map(hook => `${hook.name} (${hook.reason})`).join('; ')
          return refused('hooks-unverifiable', `This repository has a hook that cannot be checked, so it cannot be approved: ${named}. Commit from a terminal if you trust it.`, { hooks: found.hooks })
        }
        if (found.hooks.length === 0 || await this.options.trustStore.areHooksApproved(root, found.hash)) return null
        if (approvedHash !== found.hash) {
          return refused('hooks-need-approval', `This repository has hooks that a commit would run: ${found.hooks.join(', ')}.`, { hooks: found.hooks, hooksHash: found.hash })
        }
        await this.options.trustStore.approveHooks(root, found.hash)
        return null
      }
      const inventory = await inspectCommitHooks(runtime.runner, root, signal, this.options.maxHookBytes)
      const unapproved = await hooksProblem(inventory, approvedHooksHash)
      if (unapproved) return unapproved

      const validate = async (): Promise<void> => {
        // Before every attempt, recheck the staged contents, trusted settings and pointers, and approved hooks.
        await this.requireGate(project, repo, runtime, signal)
        const expected = amend ?? mergeTarget ?? approvalHead
        if (expected) {
          const headRef = await run(headRefArgs())
          const sameBranch = expected.branch === null ? headRef.exitCode === 1 && !headRef.cancelled && !headRef.timedOut
            : gitSucceeded(headRef) && headRef.stdout.toString('utf8').trim() === `refs/heads/${expected.branch}`
          const oid = await run(expected.headOid === null ? verifyRefArgs('HEAD') : ['rev-parse', 'HEAD'])
          const sameCommit = expected.headOid === null ? oid.exitCode === 1 && !oid.cancelled && !oid.timedOut
            : gitSucceeded(oid) && oid.stdout.toString('utf8').trim() === expected.headOid
          if (!sameBranch || !sameCommit) throw amend
            ? new GitStaleError('The last commit changed while the amend was waiting. Nothing was amended. Check it, then try again.')
            : mergeTarget ? new GitStaleError('The first parent or branch of the merge changed. Review the merge again.') : branchStale()
        }
        if (amend) {
          const names = await publishedRefs(amend.headOid)
          if (names === null) throw new WriteRefused(publicationUnknown())
          if (names.length > 0) throw new WriteRefused(publishedRefusal(names))
        }
        const refusal = await hooksProblem(await inspectCommitHooks(runtime.runner, root, signal, this.options.maxHookBytes), null)
        if (refusal) throw new WriteRefused(refusal)
        // The slower checks above can leave time for another client to stage different contents.
        if (await stagedNow() !== staged) throw new GitStaleError('The staged files changed while the commit was waiting. Review them and commit again.')
        if (await readMergeHead(root) !== mergeHead) throw new GitStaleError('The merge changed while the commit was waiting. Review the repository again.')
      }
      const onOutput = this.emitter(subscriberId, profileId, repoId, 'commit')
      let result: GitRunResult
      try {
        if (selected && approvalHead) {
          const done = await commitSelectedIndex({
            runner: runtime.runner, root, expected: approvalHead, entries: selected, message, signal, onOutput, validate,
            beforeCommit: async () => {
              await this.requireOwned(project, repo, runtime)
              this.options.onWriteStart?.()
            },
            validateRepository: recoverySignal => this.requireGate(project, repo, runtime, recoverySignal),
          })
          const fresh = await this.statusAfterWrite(project, repo).catch(() => null)
          if (done.result.exitCode !== 0 && !done.commit) {
            const failure = this.failure(done.result, root, 'git commit')
            if (done.result.exitCode === null || done.result.cancelled || done.result.timedOut || done.result.stdoutTruncated) {
              failure.message = 'Git stopped before Desktop could verify the selected commit. Check the Git log and staged files before trying again.'
            } else if (isIndexLockFailure(done.result)) {
              failure.message = 'Git or a hook could not acquire an index lock. Check the staged files before trying again.'
            }
            return { ...failure, status: fresh }
          }
          return this.outcome({
            ok: true, commit: done.commit, status: fresh, output: tailOutput(done.result),
            message: done.commit ? `Committed ${done.commit.hash.slice(0, 7)}: ${done.commit.subject}` : 'Git created the selected commit.',
            warning: done.warning ?? (!gitSucceeded(done.result)
              ? 'Git created the commit before the command was interrupted. Review the staged files before your next commit.'
              : fresh ? undefined : 'Git status could not be refreshed. Review the staged files before your next commit.'),
          })
        }
        result = await this.runWithLockWait(project, repo, runtime, {
          cwd: root, kind: 'write', args: commitArgs(amend !== null, headIsEmpty), stdin: message, signal, timeoutMs: 600_000, onOutput,
        }, validate)
      } catch (error) {
        if (error instanceof WriteRefused) return error.result
        throw error
      }
      const fresh = await this.statusAfterWrite(project, repo)
      if (!gitSucceeded(result)) return { ...this.failure(result, root, amend ? 'git commit --amend' : 'git commit'), status: fresh }
      const latest = await runtime.runner.run({ cwd: root, args: logArgs({ limit: 1 }), signal: new AbortController().signal }).then(run => gitSucceeded(run) ? parseLog(run.stdout.toString('utf8'))[0] : undefined, () => undefined)
      return this.outcome({
        ok: true, message: latest ? `${amend ? 'Amended' : 'Committed'} ${latest.hash.slice(0, 7)}: ${latest.subject}` : amend ? 'Amended.' : 'Committed.', output: tailOutput(result),
        commit: latest ? { hash: latest.hash, subject: latest.subject } : null, status: fresh,
      })
    })
  }

  // ---- shutdown -----------------------------------------------------------------------------------

  async dispose(): Promise<void> {
    this.disposed = true
    this.revokeStorage(() => true)
    for (const controller of this.writeControllers) controller.abort()
    const pending: Promise<void>[] = []
    for (const project of [...this.projects.values()]) {
      if (project.refreshing) pending.push(project.refreshing.catch(() => undefined))
      this.stopProject(project)
    }
    this.subscriptions.clear()
    this.opening.clear()
    this.worktreePreviews.clear()
    await Promise.allSettled([...this.inspections].map(scan => scan.done))
    await Promise.allSettled([...this.recovering].map(move => move.done))
    await Promise.allSettled(pending)
  }
}
