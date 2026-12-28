import type { GitOperationResult, GitWorktreeView } from './git-types.js'
import { GIT_SUBSCRIPTION_MISSING } from './git-types.js'
import type { WorktreeCleanupMode } from './session-worktree-cleanup.js'
import type { DesktopSessionTab, WorkspaceProfile } from './types.js'
import { callCheckout } from './wsl-checkout.js'
import { CheckoutFailure } from './checkout-failure.js'
import type { CheckoutContext } from './checkout-git.js'
import type { WslClient } from './wsl-client.js'
import { wslKey, type WslLocation } from './wsl-location.js'
import { checkDistribution } from './wsl-process.js'
import type { WslWorkspaces } from './wsl-workspaces.js'
import { worktreeInUse, type WorktreeHolders } from './wsl-worktree-access.js'
import {
  displayableLinuxPath, validEvidence, validProof, validWorktreePlan, worktreeOid, type WorktreeEvidence, type WorktreePreview,
} from './wsl-worktree-record.js'
import { closeEligible, type WorktreePurpose, type WslWorktreeRecord, type WslWorktreeStore } from './wsl-worktree-store.js'

interface Options {
  wsl: WslWorkspaces
  store(): WslWorktreeStore
  profile(id: string): WorkspaceProfile | undefined
  hold(id: string): () => void
  holders(location: WslLocation, path: string): WorktreeHolders
  mode(): WorktreeCleanupMode
  stopped(): boolean
  confirm(sender: number | undefined, detail: string, signal: AbortSignal): Promise<boolean>
  notify(message: string): void
  distribution?: typeof checkDistribution
}

const stale = 'The workspace or worktree changed. Refresh Git → Branches and check again.'
const unverified = 'This checkout was not verified as a Desktop creation. Manage it in a Linux terminal.'
const sameLocation = (a: WslLocation | undefined, b: WslLocation) => a && a.name === b.name && wslKey(a) === wslKey(b)
const reason = (error: unknown) => error instanceof Error ? error.message : 'Could not verify the Linux worktree.'

export function cleanupDetail(record: WslWorktreeRecord, preview: WorktreePreview, deleteBranch: boolean): string {
  return [
    'Distribution  ' + record.location.name, 'Folder  ' + record.plan.path, 'Branch  ' + record.plan.name, 'HEAD  ' + preview.head,
    '', 'Git will permanently remove this clean checkout. Linux files do not go to the Recycle Bin.',
    deleteBranch ? 'Desktop will also delete the unchanged generated branch if another branch still contains this commit.' : 'The branch will be kept.',
  ].join('\n')
}

function recoveryText(record: WslWorktreeRecord, evidence: WorktreeEvidence): string {
  return [
    record.proof ? 'The recorded checkout changed or disappeared.' : 'Check the interrupted creation. Git may still be running.',
    'Folder ' + (evidence.directory ? 'present' : 'missing') + ',', 'registration ' + (evidence.registration ? 'present' : 'missing') + ',',
    'lock ' + (evidence.locked ? 'present' : 'absent') + ',', 'branch ' + record.plan.name + (evidence.branch ? ' present.' : ' missing.'),
    evidence.linked && !evidence.locked ? 'Once Git finishes, choose this folder under New session → Start in to inspect the checkout.'
      : 'When Git stops, check git worktree list --porcelain and the folder in a Linux terminal. Back up files before repairs.',
  ].join(' ')
}

/** Renderer data only selects a row. Ownership, the native question and authorization to remove all belong to main. */
export class WslWorktreeLifecycle {
  private readonly prompts = new Map<number, AbortController>()
  private closeQueue: Promise<void> = Promise.resolve()

  constructor(private readonly options: Options) {}

  private current(id: string, location: WslLocation): void {
    if (this.options.stopped() || !sameLocation(this.options.profile(id)?.wsl, location)) throw new Error(stale)
  }

  async create<T>(id: string, location: WslLocation, name: string, start: string | undefined, timeoutMinutes: number,
    purpose: WorktreePurpose, check: () => void, launch: (path: string, owner?: string) => Promise<T>,
    made?: (path: string) => void, checkout?: CheckoutContext): Promise<T> {
    const { wsl } = this.options
    const client = wsl.forProfile(id)
    const request = { name, ...(start === undefined ? {} : { start }) }
    const plan = await callCheckout(client, checkout, { op: 'worktree-prepare', ...request })
    if (!validWorktreePlan(plan, location.root) || plan.name !== name || (start !== undefined && start !== plan.start)) throw new Error(stale)
    const release = wsl.reservations.reserve(location.guid, plan.path)
    try {
      const ready = () => { this.current(id, location); check() }
      ready()
      const store = this.options.store()
      const attempt = await store.begin(location, plan, purpose)
      const result = await callCheckout(client, checkout, { op: 'worktree', ...request, plan, timeoutMinutes }, ready)
      if (result?.path !== plan.path) {
        throw new Error(`Could not verify creation of ${name} at ${plan.path}. Check Git → Branches before trying again.`)
      }
      let owner: string | undefined
      try {
        if (!validProof(result.proof)) throw new Error('The filesystem could not verify the new checkout.')
        const record = await store.promote(attempt, result.proof)
        if (closeEligible(record, record.id)) owner = record.id
      } catch (error) {
        this.options.notify(checkout ? 'Automatic cleanup is unavailable for the new rule worktree.'
          : 'Automatic cleanup is unavailable for ' + plan.path + '. ' + reason(error))
      }
      try {
        // Report a confirmed checkout even when Stop arrived during Git or the session cannot start.
        made?.(plan.path)
        ready()
        return await launch(plan.path, owner)
      } catch (error) {
        if (error instanceof CheckoutFailure) throw error
        throw new Error(`The worktree ${name} was created at ${plan.path}, but its session did not start: ${reason(error).replace(/[.\s]+$/, '')}. Choose Start in or check Git → Branches.`)
      }
    } finally { release() }
  }

  /** Unlike the Branches view this check never forgets an interrupted creation record. */
  async inspectRecorded(id: string, location: WslLocation, matches: (name: string) => boolean): Promise<boolean> {
    this.current(id, location)
    const { wsl } = this.options
    for (const attempt of await this.options.store().list(location)) {
      if (!matches(attempt.plan.name)) continue
      this.current(id, location)
      const found = await wsl.forProfile(id).call({ op:'worktree-evidence', attempt })
      if (!validEvidence(found) || !attempt.proof || found.directory || found.registration || found.locked || found.branch ||
          wsl.reservations.busy(location.guid, attempt.plan.path)) return true
    }
    this.current(id, location)
    return false
  }

  private async list(client: WslClient, sender: number, repoId: string): Promise<GitWorktreeView[]> {
    const rows = await client.git(sender, 'worktrees', [client.profileId, repoId])
    if (!Array.isArray(rows) || !rows.length || rows[0]?.main !== true) throw new Error('Could not read Linux worktrees.')
    const location = client.target
    const result = new Map<string, GitWorktreeView>()
    for (const row of rows) {
      if (!row || !displayableLinuxPath(row.path) || result.has(row.path)
        || !(row.branch === null || typeof row.branch === 'string') || !(row.head === null || worktreeOid(row.head))) continue
      const { path, head, branch, detached, bare, locked, prunable, main, current } = row
      const holders = this.options.holders(location, path)
      result.set(path, { path, head, branch, detached, bare, locked, prunable, main, current, merged: null,
        linux: { origin: 'existing', distribution: location.name, sessions: holders.sessions, blocked: unverified } })
    }
    const store = this.options.store()
    for (const record of await store.list(location)) {
      const { plan } = record
      if (plan.main !== rows[0].path) continue
      let row = result.get(plan.path)
      const evidence = await client.call({ op: 'worktree-evidence', attempt: record }).catch(() => null)
      const known = validEvidence(evidence)
      if (known && !row && !evidence.directory && !evidence.registration && !evidence.locked && !evidence.branch
        && !this.options.wsl.reservations.busy(location.guid, plan.path)) {
        await store.forget(record)
        continue
      }
      if (!row) {
        row = { path: plan.path, branch: plan.name, head: null, detached: false, bare: false, main: false,
          current: false, merged: null, locked: known && evidence.locked ? 'locked' : null, prunable: null }
        result.set(plan.path, row)
      }
      const holders = this.options.holders(location, plan.path)
      const owned = known && evidence.owned && !!record.proof
      const blocked = !owned ? unverified
        : row.branch !== plan.name || !row.head || row.detached ? 'The checkout branch changed.'
        : evidence.locked ? 'Git has a lock or an operation in progress.'
        : worktreeInUse(holders)
      row.linux = {
        distribution: location.name, sessions: holders.sessions, blocked,
        origin: owned ? 'desktop' : !record.proof ? 'interrupted' : 'unverified',
        ...(!known ? { recovery: 'Could not check the recorded folder, locks and branch. Reconnect and check again.' }
          : !owned ? { recovery: recoveryText(record, evidence) } : {}),
      }
    }
    this.current(client.profileId, location)
    return [...result.values()]
  }

  /** Handle just these two Git IPC operations. Keep desktop:git-worktree-remove out of the worker's generic Git allowlist. */
  git(id: string, sender: number, channel: string, args: unknown[]): Promise<unknown> | undefined {
    if (['close', 'open', 'cancel'].includes(channel)) this.cancel(sender)
    if (channel !== 'worktrees' && channel !== 'worktree-remove') return undefined
    if (!this.options.profile(id)?.wsl) return undefined
    const client = this.options.wsl.existing(id)
    const [, repoId, path, expected] = args
    if (!client) return Promise.reject(new Error(GIT_SUBSCRIPTION_MISSING))
    if (typeof repoId !== 'string' || args[0] !== id) return Promise.reject(new Error(stale))
    if (channel === 'worktrees') return this.list(client, sender, repoId)
    if (!displayableLinuxPath(path) || !expected || typeof expected !== 'object' || !('headOid' in expected)
      || !worktreeOid(expected.headOid) || !('branch' in expected) || typeof expected.branch !== 'string') {
      return Promise.reject(new Error(stale))
    }
    return this.manual(client, sender, repoId, path, expected.branch, expected.headOid)
  }

  cancel(sender: number): void {
    this.prompts.get(sender)?.abort()
  }

  private async manual(client: WslClient, sender: number, repoId: string, path: string, branch: string, head: string): Promise<GitOperationResult> {
    if (this.prompts.has(sender)) throw new Error('A cleanup is already being checked.')
    const selected = client.gitSelection(sender, repoId)
    const controller = new AbortController()
    this.prompts.set(sender, controller)
    try {
      const current = () => {
        if (!selected() || controller.signal.aborted) throw new Error(stale)
      }
      current()
      const row = (await this.list(client, sender, repoId)).find(item => item.path === path)
      if (!row || row.current || row.main || row.locked !== null || row.prunable !== null || row.bare || row.linux?.origin !== 'desktop'
        || row.linux.blocked || row.head !== head || row.branch !== branch) throw new Error(row?.linux?.blocked || stale)
      const record = (await this.options.store().list(client.target)).find(item => item.plan.path === path)
      if (!record || record.plan.name !== branch || !record.proof) throw new Error(stale)
      const removed = await this.cleanup(client, record, current, controller, { sender, head })
      return { ok: removed, reason: removed ? null : 'cancelled', message: removed
        ? 'Removed the Linux checkout and kept its branch.' : 'Worktree kept.',
      output: '', hooks: [], hooksHash: null, remotes: [], commit: null, status: null }
    } finally { this.prompts.delete(sender) }
  }

  async closed(tab: DesktopSessionTab): Promise<void> {
    const { workspaceProfileId: id, wslWorktree, wslWorktreeOwner } = tab
    const mode = this.options.mode()
    if (!id || !wslWorktree || !wslWorktreeOwner || tab.invalidWslWorktree || tab.sideChat || tab.remote
      || mode === 'keep' || this.options.stopped()) return
    const location = this.options.profile(id)?.wsl
    if (!location || location.name !== tab.wslDistro) return
    // A group can close in one event. Queue the whole check and prompt, without holding a workspace or path.
    const work = this.closeQueue.then(async () => {
      if (this.options.stopped() || mode !== this.options.mode()) return
      this.current(id, location)
      const record = (await this.options.store().list(location)).find(item => item.plan.path === wslWorktree.path)
      if (!record || !closeEligible(record, wslWorktreeOwner) || mode !== this.options.mode()) return
      this.current(id, location)
      await this.cleanup(this.options.wsl.forProfile(id), record, () => {}, new AbortController())
    })
    // Report a refusal to this caller and let the next checkout run its own checks.
    this.closeQueue = work.catch(() => {})
    return work
  }

  private async cleanup(client: WslClient, record: WslWorktreeRecord, current: () => void, controller: AbortController,
    manual?: { sender: number; head: string }): Promise<boolean> {
    const { location, plan } = record
    const { wsl } = this.options
    const id = client.profileId
    const mode = this.options.mode()
    const check = () => {
      current()
      this.current(id, location)
      if (client.closed || !sameLocation(client.target, location) || (!manual && (mode === 'keep' || mode !== this.options.mode()))) throw new Error(stale)
      const used = worktreeInUse(this.options.holders(location, plan.path))
      if (used) throw new Error(used)
    }
    check()
    // The PTY can exit before Linux finishes reading the last turn. Never reserve a folder while waiting for it.
    const pending = wsl.pendingCheckpoints(location.guid, plan.path)
    if (pending.length) {
      await Promise.all(pending)
      check()
    }
    if (wsl.reservations.busy(location.guid, plan.path)) throw new Error('A WSL session or Git operation is starting.')
    const distribution = this.options.distribution ?? checkDistribution
    await distribution(location)
    const preview = await client.call({ op: 'worktree-preview', attempt: record }, check)
    if (!worktreeOid(preview?.head) || !validProof(preview.stamp) || (manual && preview.head !== manual.head)) throw new Error(stale)
    check()
    const deleteBranch = !manual && preview.head === plan.start
    if (manual || mode === 'ask') {
      // Keep the connection alive while the person reads the preview. A prompt never reserves the path.
      const release = client.retainSession(() => controller.abort())
      try {
        if (!await this.options.confirm(manual?.sender, cleanupDetail(record, preview, deleteBranch), controller.signal)) return false
      } finally { release() }
    }
    check()
    const release = wsl.reservations.reserve(location.guid, plan.path, true)
    let unhold: (() => void) | undefined
    try {
      unhold = this.options.hold(id)
      await distribution(location)
      const saved = (await this.options.store().list(location)).find(item => item.id === record.id)
      if (!saved || JSON.stringify(record) !== JSON.stringify(saved) || wsl.existing(id) !== client) throw new Error(stale)
      check()
      wsl.releaseWorktree(location.guid, plan.path)
      const result = await client.call({ op: 'worktree-cleanup', attempt: record, expected: preview, deleteBranch,
        ...(manual ? { sender: manual.sender } : {}) }, check)
      if (typeof result?.branchDeleted !== 'boolean' || (!deleteBranch && result.branchDeleted)) throw new Error('Check the removal result in Git → Branches.')
      await this.options.store().forget(record)
      return true
    } finally { unhold?.(); release() }
  }
}
