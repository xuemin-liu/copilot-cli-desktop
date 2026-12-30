import { join } from 'node:path'
import { GIT_SUBSCRIPTION_MISSING } from './git-types.js'
import { checkDistribution, disconnectedWorkspace } from './wsl-process.js'
import { PROFILE_GIT_STATES, validCloneResult, validSessionWorktrees, wslGitWrites, wslTurnReads, type WslClonePhase, type WslCloneRequest, type WslProfileCheck } from './wsl-protocol.js'
import { GitTrustStore } from './git-trust.js'
import type { WorkspaceProfile } from './types.js'
import { WslClient, WslCloneRefusal, type WslGitHost } from './wsl-client.js'
import type { CloneResult } from './workspace-clone.js'
import { WslToolSettings } from './wsl-tool-settings.js'
import { checkWslToolReport } from './wsl-tools.js'
import { trimLinuxPath, validDistribution, validLinuxRoot, wslKey, type WslDirectory, type WslDistribution, type WslLocation } from './wsl-location.js'
import type { WslDiscoverySource } from './wsl-session.js'
import { linuxFoldersOverlap, wslWorktreeChoice } from './wsl-worktree-workspace.js'
import { WorktreeReservations } from './wsl-worktree-access.js'

/** How long a stopped clone may take to say what it left behind. Git gets six seconds to end its processes. */
export const CLONE_CANCEL_MS = 20_000

export type WslCloneOutcome =
  | { status: 'unsent'; error: Error }
  | { status: 'refused'; error: Error }
  | { status: 'answered'; result: CloneResult }
  | { status: 'unknown' }

type ClientFactory = (profileId: string, target: WslLocation, options: ConstructorParameters<typeof WslClient>[2]) => WslClient

export class WslWorkspaces {
  readonly reservations = new WorktreeReservations()
  private readonly projects = new Map<string, WslClient>()
  private readonly reviewers = new Set<WslClient>()
  private readonly checks = new Set<WslClient>()
  /**
   * One connection per worktree a workspace's sessions run in, beside the workspace's own. Each is rooted at its worktree,
   * so the worker keeps everything it does inside that one folder, exactly as it does for a workspace's folder.
   */
  private readonly sessions = new Map<string, { profileId: string; workspace: string; client: WslClient }>()
  private readonly stores = new Map<string, GitTrustStore>()
  /** One folder-picker connection per distribution, reused across listings until it idles out. */
  private readonly pickers = new Map<string, WslClient>()
  private readonly claims = new Map<string, Set<string>>()
  private readonly createClient: ClientFactory
  readonly tools: WslToolSettings
  private stopped = false

  constructor(private readonly options: {
    gitHost: WslGitHost
    readTurns?(client: WslClient, sender: number, channel: string, args: unknown[]): Promise<unknown>
    userData(): string
    profile(id: string): WorkspaceProfile | undefined
    notify(sender: number, profileId: string, event: 'changed' | 'progress' | 'disconnected', value: unknown): void
    /** The worktrees a workspace's sessions run in now, each confirmed as one of its repository's. Its Git panel lists them. */
    sessionWorktrees?(id: string): readonly string[]
    /** Tests replace host listing and worker startup. */
    disconnected?: typeof disconnectedWorkspace
    checkDistribution?: typeof checkDistribution
    createClient?: ClientFactory
  }) {
    this.tools = new WslToolSettings(options.userData)
    const create: ClientFactory = options.createClient ?? ((profileId, target, clientOptions) => new WslClient(profileId, target, clientOptions))
    this.createClient = (id, target, settings) => create(id, target, { ...settings, toolSelection: this.tools.selection(target) })
  }

  /** Only on explicit request. A fresh worker reports the Node that would bootstrap now, even after an upgrade. */
  async inspectTools(distribution: unknown) {
    if (this.stopped || !validDistribution(distribution)) throw new Error('Choose a WSL distribution.')
    const { name, guid } = distribution
    const client = this.createClient('picker', { name, guid, root: '/' }, {})
    this.checks.add(client)
    try {
      const report = checkWslToolReport(await client.call({ op: 'inspect-tools' }))
      await (this.options.checkDistribution ?? checkDistribution)(distribution)
      if (client.closed) throw new Error('Linux tool paths changed or the distribution disconnected. Check again.')
      return report
    } finally {
      this.checks.delete(client)
      client.close()
    }
  }

  private picker(distribution: WslDistribution): WslClient {
    const key = distribution.guid + ':' + distribution.name
    const existing = this.pickers.get(key)
    if (existing && !existing.closed) return existing
    const picker: WslClient = this.createClient('picker', { name: distribution.name, guid: distribution.guid, root: '/' }, {
      disconnected: () => { if (this.pickers.get(key) === picker) this.pickers.delete(key) },
    })
    this.pickers.set(key, picker)
    return picker
  }

  async browse(distribution: unknown, requested: unknown): Promise<WslDirectory & { target: WslLocation }> {
    const path = typeof requested === 'string' ? trimLinuxPath(requested) : requested
    if (this.stopped || !validDistribution(distribution) || (path !== null && !validLinuxRoot(path))) {
      throw new Error('Choose a WSL distribution and an absolute Linux folder.')
    }
    const { name, guid } = distribution
    const picker = this.picker(distribution)
    const listing = await picker.call({ op: 'browse', path })
    if (!listing || typeof listing !== 'object' || !validLinuxRoot(listing.path)) {
      // Never keep a connection warm after it returned something unexpected.
      picker.close()
      throw new Error('Invalid Linux folder.')
    }
    const { path: folder, folders, truncated } = listing
    // The home folder only drives hints. A bad value hides them instead of failing the listing.
    const home = validLinuxRoot(listing.home) && typeof listing.homeLinked === 'boolean' ? { home: listing.home, homeLinked: listing.homeLinked } : {}
    return { path: folder, folders, truncated, ...home, target: { name, guid, root: folder } }
  }

  /**
   * Clone in Linux on a connection of its own, started in the parent folder, so no workspace's Git waits for it.
   * - `unsent`: Linux never got the request, so nothing changed there.
   * - `refused`: Linux answered with an error, which it only does before it creates the folder.
   * - `answered`: Linux's own account of the clone, including what a cancelled or failed one left on disk.
   * - `unknown`: the request was sent and no valid answer came back. Only Linux knows what is in the folder.
   */
  async clone(distribution: unknown, parent: string, request: WslCloneRequest, signal: AbortSignal,
    progress: (phase: WslClonePhase, percent?: number) => void): Promise<WslCloneOutcome> {
    if (this.stopped || !validDistribution(distribution) || !validLinuxRoot(parent) || !validLinuxRoot(request.target)) {
      throw new Error('Choose a WSL distribution and an absolute Linux folder.')
    }
    if (signal.aborted) return { status: 'unsent', error: new Error('Clone cancelled.') }
    // No trust store: a clone approves nothing, so every approval request from this connection is refused.
    const client = this.createClient('clone', { name: distribution.name, guid: distribution.guid, root: parent },
      { cloneProgress: (phase, percent) => { if (!signal.aborted) progress(phase, percent) } })
    this.checks.add(client)
    let sent = false
    let deadline: NodeJS.Timeout | undefined
    const cancel = () => {
      if (!sent) return client.close()
      // The clone request answers what the stop left on disk. This one only has to arrive.
      void client.call({ op: 'clone-cancel' }).catch(() => {})
      // Ours, not the cancel request's: its quick answer must not end the wait for a clone that never settles.
      deadline = setTimeout(() => client.close(), CLONE_CANCEL_MS)
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const result = await client.call({ op: 'clone', ...request }, () => {
        signal.throwIfAborted()
        sent = true
      })
      return validCloneResult(result) ? { status: 'answered', result } : { status: 'unknown' }
    } catch (error) {
      if (!sent) return { status: 'unsent', error: error instanceof Error ? error : new Error('WSL did not start.') }
      return error instanceof WslCloneRefusal ? { status: 'refused', error } : { status: 'unknown' }
    } finally {
      clearTimeout(deadline)
      signal.removeEventListener('abort', cancel)
      this.checks.delete(client)
      client.close()
    }
  }

  private trust(distribution: WslDistribution): GitTrustStore {
    let store = this.stores.get(distribution.guid)
    if (!store) {
      store = new GitTrustStore(join(this.options.userData(), 'wsl-git-' + distribution.guid + '.json'),
        root => wslKey({ ...distribution, root }))
      this.stores.set(distribution.guid, store)
    }
    return store
  }

  /** No cached connection or picker can attest to a new registration. Worker startup checks it, then we check again. */
  async verifyProfile(target: WslLocation, worktrees: string[], signal: AbortSignal): Promise<WslProfileCheck> {
    signal.throwIfAborted()
    if (this.stopped || !validDistribution(target) || !validLinuxRoot(target.root) || !validSessionWorktrees(worktrees)) {
      throw new Error('Choose a WSL distribution and an absolute Linux folder.')
    }
    const client = this.createClient('migration', target, { trust: this.trust(target), signal })
    this.checks.add(client)
    const cancel = () => client.close()
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const check = await client.call({ op: 'profile-check', worktrees })
      if (!check || typeof check.identity !== 'string' || !/^\d{1,24}:\d{1,24}:-?\d{1,24}$/.test(check.identity)
        || !PROFILE_GIT_STATES.includes(check.git) || !validSessionWorktrees(check.linked)
        || check.linked.some(path => path === target.root || !worktrees.includes(path))
        || (['none', 'parent', 'unavailable'].includes(check.git) ? check.configHash !== null
          : typeof check.configHash !== 'string' || !/^[0-9a-f]{64}$/.test(check.configHash))) throw new Error('Invalid WSL verification result.')
      await (this.options.checkDistribution ?? checkDistribution)(target, signal)
      if (this.stopped || client.closed) throw new Error('WSL disconnected during verification.')
      return { identity: check.identity, git: check.git, configHash: check.configHash, linked: check.linked }
    } finally {
      signal.removeEventListener('abort', cancel)
      this.checks.delete(client)
      client.close()
      signal.throwIfAborted()
    }
  }

  /** A workspace that moved to another distribution or folder leaves its sessions' worktrees behind too. */
  private closeSessions(id: string, keep?: string): void {
    for (const entry of [...this.sessions.values()]) if (entry.profileId === id && entry.workspace !== keep) entry.client.close()
  }

  /** One private channel per local reviewer. A slow turn must never disconnect the workspace. */
  reviewer(target: WslLocation, disconnected: () => void): WslClient {
    if (this.stopped) throw new Error('Desktop is closing.')
    const client = this.createClient('reviewer', target, {
      trust: this.trust(target),
      disconnected: () => { this.reviewers.delete(client); disconnected() },
    })
    this.reviewers.add(client)
    return client
  }

  /** A removed workspace still needs its distribution's tools to prune or clear snapshots. */
  forCheckpointMaintenance(id: string, target: WslLocation): WslClient {
    if (this.stopped) throw new Error('Desktop is closing.')
    const client: WslClient = this.createClient(id, target, { disconnected: () => this.checks.delete(client) })
    this.checks.add(client)
    return client
  }

  forProfile(id: string): WslClient {
    const target = this.options.profile(id)?.wsl
    if (!target || this.stopped) throw new Error('The WSL workspace is unavailable.')
    if (this.reservations.busy(target.guid, target.root, true)) throw new Error('This Linux checkout is being removed.')
    const existing = this.projects.get(id)
    if (existing && existing.target.name === target.name && wslKey(existing.target) === wslKey(target)) return existing
    existing?.close()
    this.closeSessions(id, target.name + '\0' + wslKey(target))
    const client: WslClient = this.createClient(id, target, {
      trust: this.trust(target),
      gitHost: this.options.gitHost,
      notify: (sender, event, value) => {
        if (this.projects.get(id) === client) this.options.notify(sender, id, event, value)
      },
      disconnected: () => { if (this.projects.get(id) === client) this.projects.delete(id) },
      sessionWorktrees: () => this.options.sessionWorktrees?.(id) ?? [],
    })
    this.projects.set(id, client)
    return client
  }

  /** The workspace's open connection for its current folder, if any. Never creates or starts one. */
  existing(id: string): WslClient | undefined {
    const target = this.options.profile(id)?.wsl
    const client = this.projects.get(id)
    return !this.stopped && target && client?.started && client.target.name === target.name
      && wslKey(client.target) === wslKey(target) ? client : undefined
  }

  private sessionKey(id: string, root: string): string { return id + '\0' + root }

  /**
   * The connection for a session of this workspace: the workspace's own, or with `root` one rooted at the worktree the
   * session runs in. The caller has confirmed that folder as a worktree of the workspace's repository. Such a connection
   * carries the session's launch, its conversation discovery, its files and its review reads. It gets no Git panel
   * requests, no discard and no notifications, so the only Git approvals it can be asked about are read checks of its
   * own folder. It idles out like any other and is opened again by the next call.
   */
  forSession(id: string, root?: string | null): WslClient {
    const target = this.options.profile(id)?.wsl
    if (!target || this.stopped) throw new Error('The WSL workspace is unavailable.')
    if (root === undefined || root === null || root === target.root) return this.forProfile(id)
    if (!wslWorktreeChoice(root, target.root)) throw new Error('Invalid Linux worktree.')
    if (this.reservations.busy(target.guid, root, true)) throw new Error('This Linux checkout is being removed.')
    const key = this.sessionKey(id, root)
    const workspace = target.name + '\0' + wslKey(target)
    const existing = this.sessions.get(key)
    if (existing && !existing.client.closed && existing.workspace === workspace) return existing.client
    existing?.client.close()
    const client: WslClient = this.createClient(id, { name: target.name, guid: target.guid, root }, {
      trust: this.trust(target),
      disconnected: () => { if (this.sessions.get(key)?.client === client) this.sessions.delete(key) },
    })
    this.sessions.set(key, { profileId: id, workspace, client })
    return client
  }

  /** As `existing`, for a session's connection. Never creates or starts one. */
  existingSession(id: string, root?: string | null): WslClient | undefined {
    const target = this.options.profile(id)?.wsl
    if (!target || this.stopped) return undefined
    if (root === undefined || root === null || root === target.root) return this.existing(id)
    const entry = this.sessions.get(this.sessionKey(id, root))
    return entry?.client.started && entry.workspace === target.name + '\0' + wslKey(target) ? entry.client : undefined
  }

  /** Neither lookup nor diagnostics can create a connection. Keep the checked client across awaits. */
  async passive(id: string, root?: string): Promise<WslClient> {
    const client = this.existingSession(id, root)
    if (client) return client
    const target = this.options.profile(id)?.wsl
    if (!target || this.stopped) throw new Error('The WSL workspace is unavailable.')
    return (this.options.disconnected ?? disconnectedWorkspace)(target)
  }

  /**
   * How a Linux session-ID discovery reaches the worker of the folder its session runs in, wherever the connection is
   * now. Conversation IDs are claimed for the whole workspace, whichever folder a session runs in.
   */
  discoverySource(id: string, taken: () => string[], root?: string | null): WslDiscoverySource {
    let claims = this.claims.get(id)
    if (!claims) this.claims.set(id, claims = new Set())
    return { current: () => this.forSession(id, root), existing: () => this.existingSession(id, root), taken, claims }
  }

  git(id: string, sender: number, channel: string, args: unknown[]): Promise<unknown> | undefined {
    const target = this.options.profile(id)?.wsl
    if (!target) return undefined
    // The storage report only reads, so Linux answers it like any other read. Nothing is moved there.
    if (channel === 'worktree-storage-recover') return Promise.reject(new Error('Moving caches is unavailable in WSL.'))
    if (channel === 'open') {
      // Only the explicit Rescan button passes true. Keep host intent out of the Linux protocol.
      const client = args[1] === true ? this.forProfile(id) : this.existing(id)
      return client ? client.git(sender, channel, [id]) : (this.options.disconnected ?? disconnectedWorkspace)(target)
    }
    const client = this.existing(id)
    if (client) {
      if (wslTurnReads.has(channel) && this.options.readTurns) return this.options.readTurns(client, sender, channel, args)
      if (!wslGitWrites.has(channel)) return client.git(sender, channel, args)
      // A branch write in a different workspace may still mutate this repository's shared refs.
      const release = this.reservations.reserve(target.guid, '/')
      return client.git(sender, channel, args).finally(release)
    }
    if (channel === 'close' || channel === 'cancel' || channel === 'worktree-storage-cancel') return Promise.resolve()
    return Promise.reject(new Error(GIT_SUBSCRIPTION_MISSING))
  }

  /** The worktrees a workspace's sessions run in changed. Told to a connection that is open; none is started for it. */
  sessionWorktreesChanged(id: string): void {
    void this.existing(id)?.syncSessionWorktrees().catch(() => {})
  }

  busy(id: string): boolean {
    return !!this.projects.get(id)?.busy || [...this.sessions.values()].some(entry => entry.profileId === id && entry.client.busy)
  }
  /** A final turn reads the linked checkout through the workspace connection, even after the tab goes away. */
  pendingCheckpoints(guid: string, path: string): Promise<void>[] {
    return [...this.projects.values()].flatMap(client => client.target.guid === guid ? client.pendingCheckpoints(path) : [])
  }
  /** Once reserved no new use can start. Drop idle per-checkout clients without disturbing active sessions. */
  releaseWorktree(guid: string, path: string): void {
    if (this.pendingCheckpoints(guid, path).length) throw new Error('A Linux turn checkpoint is using the worktree.')
    for (const { client } of [...this.sessions.values()]) {
      if (client.target.guid !== guid || !linuxFoldersOverlap(client.target.root, path)) continue
      if (client.inUse) throw new Error('A Linux session is still using the worktree.')
      client.close()
    }
  }
  repoFolder(id: string, repoId: string): string | null { return this.existing(id)?.repoFolder(repoId) ?? null }
  /** Whether a Git panel still shows the same repository through the same open connection. Never opens one. */
  gitSelection(id: string, sender: number, repoId: string): (() => boolean) | null {
    return this.existing(id)?.gitSelection(sender, repoId) ?? null
  }
  unsubscribe(sender: number): void { for (const client of this.projects.values()) client.unsubscribe(sender) }
  pause(paused: boolean): void {
    for (const client of this.projects.values()) if (client.started) void client.call({ op: 'pause', paused }).catch(() => {})
  }
  remove(id: string): void {
    this.projects.get(id)?.close()
    this.closeSessions(id)
    this.claims.delete(id)
  }
  dispose(): void {
    this.stopped = true
    for (const client of this.checks) client.close()
    for (const client of this.reviewers) client.close()
    for (const client of [...this.pickers.values(), ...this.projects.values(), ...[...this.sessions.values()].map(entry => entry.client)]) client.close()
  }
}
