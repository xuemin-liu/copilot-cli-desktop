import type { DatabaseSync } from 'node:sqlite'
import type { PtySession } from './pty-session.js'
import type { DesktopSessionTab } from './types.js'
import type { AutomationEvent } from './workflow-automation-source.js'
import type { AutomationHost, AutomationRule } from './workflow-automations.js'
import { validGithubRepository } from './workflow-github.js'

export type DeliveryOutcome = 'completed' | 'not_planned' | 'duplicate' | 'closed'
export function deliveryOutcome(value: unknown): DeliveryOutcome | undefined {
  if (value === 'completed' || value === 'not_planned' || value === 'duplicate' || value === 'closed') return value
}
type Process = Pick<PtySession, 'status' | 'activity' | 'screenActivity' | 'lastSessionId'>
export interface LiveDelivery { tab: DesktopSessionTab; session: Process }
interface Worker {
  id: string
  project: string
  path: string
  repository: string
  issue: number
  viewer: number
  owner: string | null
  worked: string | null
  outcome: DeliveryOutcome | null
}
interface Observation {
  worker: Worker
  conversation: string | null
  worked: boolean
  eligible: boolean
  next: number
  sawOpen: boolean
  releaseFailed?: boolean
}
/** The set of live sessions could not be read. No launch authority comes from this snapshot. */
export class DeliveryCheckUnavailable extends Error {}
export interface DeliveryPull { repository: string; number: number }
export interface CompletedDelivery {
  closedAt: number
  sawOpen: boolean
  verify(current: () => boolean, pull: DeliveryPull): Promise<boolean>
}
const POLL_INTERVAL = 120_000
const READ_TIMEOUT = 12_000
const MAX_READS_PER_TICK = 4
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0
const key = (project: string, path: string) => JSON.stringify([project, path])

function closedDeliveryPull(value: unknown, worker: Worker, number: number): boolean {
  type Ref = { repo?: { full_name?: unknown } }
  const pull = value as { number?: unknown; url?: unknown; base?: Ref; head?: Ref; user?: { id?: unknown }
    state?: unknown; closed_at?: unknown } | null
  const matches = (name: unknown) => typeof name === 'string' && name.toLowerCase() === worker.repository
  return pull?.number === number && typeof pull.url === 'string'
    && pull.url.toLowerCase() === `https://api.github.com/repos/${worker.repository}/pulls/${number}`
    && matches(pull.base?.repo?.full_name) && matches(pull.head?.repo?.full_name)
    && pull.user?.id === worker.viewer && pull.state === 'closed'
    && typeof pull.closed_at === 'string' && Number.isFinite(Date.parse(pull.closed_at))
}

/** Only the final tab-close check requires a PR. Issue closure alone still releases the worker. */
async function closure(host: AutomationHost, worker: Worker, current: () => boolean, pullNumber?: number) {
  const { project, repository, issue, owner, viewer } = worker
  const source = await host.source?.(project, repository, owner ?? undefined, false)
  if (!current() || source?.owner !== (owner ?? undefined)) return
  const api = source?.api ?? host.api
  // wslSource checks its pin on every read. On the host each gh invocation can see a different account.
  const sameViewer = async () => (await api('user') as {id?: unknown} | null)?.id === viewer
  if (!owner && (!await sameViewer() || !current())) return
  const result = await api(`repos/${repository}/issues/${issue}`) as Record<string, unknown> | null
  if (!current() || !result || result.number !== issue || 'pull_request' in result
    || typeof result.repository_url !== 'string' || result.repository_url.toLowerCase() !== 'https://api.github.com/repos/' + repository) return
  if (result.state === 'open') return 'open'
  if (result.state !== 'closed' || typeof result.closed_at !== 'string' || !Number.isFinite(Date.parse(result.closed_at))) return
  const reason = result.state_reason
  if (pullNumber !== undefined) {
    if (reason !== 'completed') return
    const pull = await api(`repos/${repository}/pulls/${pullNumber}`)
    if (!current() || !closedDeliveryPull(pull, worker, pullNumber)) return
  }
  if ((!owner && !await sameViewer()) || !current()) return
  if (reason === 'completed' || reason === 'not_planned' || reason === 'duplicate' || reason === null)
    return { outcome: (reason ?? 'closed') as DeliveryOutcome, closedAt: Date.parse(result.closed_at) }
}

/**
 * A delivery can outlive both the rule that launched it and its preview history. The original owned
 * worktree path is saved with the tab on both platforms, even if the CLI later switches branches.
 * A legacy marker alone still takes a slot, but cannot authorize a GitHub read or an automatic release.
 */
export class IssueDeliveryWorkers {
  private readonly workers = new Map<string, Worker | null>()
  private readonly observations = new WeakMap<Process, Observation>()
  releaseRetryAt: number | undefined

  constructor(private db: DatabaseSync, private host: AutomationHost) {
    db.exec(`CREATE TABLE IF NOT EXISTS issue_workers(
      id TEXT PRIMARY KEY, project TEXT NOT NULL, path TEXT NOT NULL, repository TEXT NOT NULL,
      issue INTEGER NOT NULL, viewer INTEGER NOT NULL, owner TEXT, worked TEXT, outcome TEXT,
      UNIQUE(project,path))`)
  }

  /** After worktree creation, before the CLI can receive its prompt. */
  register(id: string, rule: AutomationRule, event: AutomationEvent, path: string): void {
    const { projectId: project, repository, owner } = rule
    const issue = Number(event.key.split('/').at(-1))
    if (!rule.delivery || !validGithubRepository(repository) || !positive(issue) || !positive(event.viewer)
      || (owner !== undefined && !/^[a-f0-9]{64}$/.test(owner))
      || event.key !== `github/${repository}/issue/${issue}` || !path) throw new Error('Invalid delivery worker')
    const row = { id, project, path, repository, issue, viewer: event.viewer, owner: owner ?? null, worked: null, outcome: null }
    this.db.prepare('INSERT INTO issue_workers(id,project,path,repository,issue,viewer,owner) VALUES(?,?,?,?,?,?,?)')
      .run(id, project, path, repository, issue, row.viewer, row.owner)
    this.workers.set(key(project, path), row)
  }

  private lookup(tab: DesktopSessionTab): Worker | undefined {
    if (!tab.issueDelivery || tab.sideChat || tab.remote || tab.invalidWslWorktree) return
    const path = tab.wslDistro ? tab.wslWorktree?.path : tab.ownsLaunchWorktree && tab.launchWorktreePath
    if (!path) return
    // Load only records for open tabs. The ownership ledger can contain years of old launches.
    const project = tab.workspaceProfileId, identity = key(project, path)
    let worker = this.workers.get(identity)
    if (worker === undefined) {
      let row
      try { row = this.db.prepare('SELECT * FROM issue_workers WHERE project=? AND path=?').get(project, path) }
      catch { return } // A temporarily unavailable record still holds capacity.
      worker = null
      if (row && typeof row.id === 'string' && typeof row.repository === 'string' && validGithubRepository(row.repository)
        && positive(row.issue) && positive(row.viewer) && (row.worked === null || typeof row.worked === 'string')
        && (row.owner === null || typeof row.owner === 'string' && /^[a-f0-9]{64}$/.test(row.owner))
        && (row.outcome === null || deliveryOutcome(row.outcome))) {
        worker = { id:row.id, repository:row.repository, project, path, issue:row.issue, viewer:row.viewer,
          owner:row.owner, worked:row.worked, outcome:deliveryOutcome(row.outcome) ?? null }
      }
      this.workers.set(identity, worker)
    }
    if (worker && Boolean(tab.wslDistro) === (worker.owner !== null)) return worker
  }

  released(tab: DesktopSessionTab): boolean {
    return !!this.lookup(tab)?.outcome
  }

  /** Replacing the observation invalidates even a read spanning idle -> busy -> idle in the same PTY. */
  note(tab: DesktopSessionTab, session: Process, event: 'activity' | 'status' | 'binding' | 'reset' | 'poll'): Observation | undefined {
    const worker = this.lookup(tab)
    if (!worker || worker.outcome) return
    const last = this.observations.get(session)
    const previous = last?.worker === worker ? last : undefined
    const conversation = session.lastSessionId ? JSON.stringify([tab.cli ?? 'copilot', session.lastSessionId]) : null
    const reset = event === 'reset' || (previous?.conversation && previous.conversation !== conversation)
    const working = session.activity === 'working' || session.screenActivity === 'working'
    const idle = tab.status === 'running' && session.status === 'running' && !working
      && session.screenActivity !== 'approval-needed' && (session.activity ?? session.screenActivity) === 'idle'
      && tab.lastSessionId === session.lastSessionId
    // A resumed CLI can identify its conversation after the first status or screen event.
    const resumed = !previous?.conversation && !!conversation && worker.worked === conversation
    const worked = !reset && (event === 'activity' && working || previous?.worked === true || resumed)
    const eligible = worked && idle
    const saved = worked ? conversation : null
    if (worker.worked !== saved && (conversation || reset)) {
      try {
        this.db.prepare('UPDATE issue_workers SET worked=? WHERE id=?').run(saved, worker.id)
        worker.worked = saved
      } catch { /* Keep live evidence and retry persistence at the next observation. */ }
    }
    if (event === 'poll' && previous && previous.conversation === conversation && previous.eligible === eligible) return previous
    const next = eligible && !previous?.eligible ? 0 : previous?.next ?? 0
    const observation = { worker, conversation, worked, eligible, next, sawOpen: eligible && !!previous?.eligible && previous.sawOpen }
    this.observations.set(session, observation)
    return observation
  }

  /** Runs before dispatch even when every slot is taken. Never carry an earlier closure into a later idle interval. */
  async poll(now: number, allowed: (project: string) => boolean): Promise<void> {
    const deliveries = this.host.deliveries
    if (!deliveries) return
    let unavailable = false
    const live = () => {
      try { return deliveries() }
      catch { unavailable = true; return [] }
    }
    const active: Observation[] = []
    const due: { delivery: LiveDelivery; observation: Observation }[] = []
    for (const delivery of live()) {
      const { tab, session } = delivery
      if (!allowed(tab.workspaceProfileId)) continue
      const observation = this.note(tab, session, 'poll')
      if (observation?.eligible) active.push(observation)
      // An ineligible observation can never use a reply. Becoming eligible makes a fresh read due immediately.
      if (observation?.eligible && observation.next <= now) due.push({ delivery, observation })
    }
    // Limit both fan-out and total delay to unrelated rules. Oldest due first, including after a failed read.
    due.sort((a,b) => a.observation.next - b.observation.next)
    await Promise.all(due.slice(0, MAX_READS_PER_TICK).map(async ({ delivery: { tab, session }, observation }) => {
      const { worker } = observation
      observation.next = now + POLL_INTERVAL
      let timer: NodeJS.Timeout | undefined
      let expired = false
      const valid = () => !expired && allowed(worker.project) && !worker.outcome && this.observations.get(session) === observation
      try {
        const result = await Promise.race([closure(this.host, worker, valid), new Promise<undefined>(resolve => {
          timer = setTimeout(() => { expired = true; resolve(undefined) }, READ_TIMEOUT)
        })])
        if (!result || !valid()) return
        if (result === 'open') { observation.sawOpen = true; observation.releaseFailed = false; return }
        const { outcome, closedAt } = result
        const current = live().find(item => item.tab.id === tab.id && item.session === session)
        if (!current || this.note(current.tab, session, 'poll') !== observation) return
        // No await between the final checks and publication. A failed write must leave the slot occupied.
        observation.releaseFailed = true
        if (this.db.prepare('UPDATE issue_workers SET outcome=? WHERE id=? AND outcome IS NULL').run(outcome, worker.id).changes !== 1) return
        observation.releaseFailed = false
        worker.outcome = outcome
        this.host.changed()
        if (outcome === 'completed') this.host.deliveryCompleted?.(current, {
          closedAt, sawOpen: !!observation.sawOpen,
          verify: async (stillCurrent, pull) => {
            if (!stillCurrent() || !pull || pull.repository !== worker.repository || !positive(pull.number)) return false
            const fresh = await closure(this.host, worker, stillCurrent, pull.number)
            return !!fresh && fresh !== 'open' && fresh.outcome === 'completed' && fresh.closedAt === closedAt
          },
        })
      } catch { /* Missing access, a sleeping distribution or a failed save affects this delivery alone. */ }
      finally { clearTimeout(timer) }
    }))
    // A second live read can fail while other workers are still checking. Wait for all of them.
    if (unavailable) throw new DeliveryCheckUnavailable()
    // A failed release holds only that slot. Keep the normal per-worker polling deadline.
    const retry = active.filter(o => o.releaseFailed).map(o => o.next)
    this.releaseRetryAt = retry.length ? Math.min(...retry) : undefined
  }
}
