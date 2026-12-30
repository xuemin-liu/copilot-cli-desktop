import { emptyCliQuotaSnapshot, type CliQuotaSnapshot, type WslQuotaEntry } from './cli-quota-types.js'
import type { SessionCli } from './session-cli.js'
import type { UsageService } from './usage-service.js'
import { WslReadTimeout, type WslClient } from './wsl-client.js'
import type { WslDistribution } from './wsl-location.js'
import { validUsagePage, type UsagePage } from './wsl-usage.js'
import { withShutdownDeadline } from './shutdown-deadline.js'

type Channel = Pick<WslClient, 'target' | 'started' | 'call' | 'retainSession'>
type Ledger = Pick<UsageService, 'wslCursor' | 'importWsl' | 'associate'>
interface LiveSession { tabId: string; client: Channel; cli: SessionCli }
interface Observation {
  owner: LiveSession
  snapshot: CliQuotaSnapshot
  context?: string
  /** When the last full probe started, successful or not. */
  attempted?: number
  refreshing: boolean
  /** The running check of a checked CLI. Everything that would start another one waits for this one. */
  work?: Promise<void>
}
/** Why a checked CLI is looked at: a session started, the 30 second timer, the person asked, or the owner tab closed. */
type Trigger = 'attach' | 'timer' | 'manual' | 'handoff'
type CheckedCli = 'claude' | 'antigravity'

const REFRESH_MS = 300_000
/**
 * Claude Code and Antigravity have no quota RPC. Their own usage command runs in the distribution instead, as several
 * short processes, so it runs less often than the RPCs and never twice at once.
 */
const CHECK_MS = 900_000
const CHECK_REUSE_MS = 60_000
const CONTEXT = /^[0-9a-f]{64}$/
const checked = (cli: SessionCli): cli is CheckedCli => cli === 'claude' || cli === 'antigravity'

function unavailable(cli: SessionCli): CliQuotaSnapshot {
  return { ...emptyCliQuotaSnapshot(cli, true), staleReason: 'unsupported', error: 'Live limits unavailable in this Linux session.' }
}

function validSnapshot(value: CliQuotaSnapshot, cli: SessionCli): boolean {
  const percent = (v: number | null) => v === null || (Number.isFinite(v) && v >= 0 && v <= 100)
  // A usage command answers with windows, or says why it has none. Nothing it says may pass as a cached reading.
  const answered = (): boolean => value.provisional === false
    && (value.staleReason === null ? value.windows.length > 0
      : (value.staleReason === 'signed-out' || value.staleReason === 'unsupported') && value.windows.length === 0)
  return value?.cli === cli && value.source === (checked(cli) ? 'check' : 'rpc') && value.error === null
    && typeof value.updatedAt === 'string' && Number.isFinite(Date.parse(value.updatedAt))
    && (value.planLabel === null || typeof value.planLabel === 'string')
    && Array.isArray(value.windows) && value.windows.length <= 32 && JSON.stringify(value).length <= 16384
    && (!checked(cli) || answered())
    && value.windows.every(w => w && typeof w.id === 'string' && typeof w.label === 'string'
      && percent(w.usedPercent) && percent(w.remainingPercent)
      && (w.resetsAt === null || (typeof w.resetsAt === 'string' && Number.isFinite(Date.parse(w.resetsAt))))
      && [w.usedCount, w.limitCount, w.windowMinutes].every(v => v == null || Number.isFinite(v)))
}

/** All sources come from successful PTYs. There is deliberately no connection factory here. */
export class WslTelemetry {
  private readonly live = new Set<LiveSession>()
  private readonly pending = new Map<string, { next: Set<Channel>; work: Promise<void> }>()
  private readonly coverage = new Map<string, string>()
  private readonly quotas = new Map<string, Observation>()
  private timer?: NodeJS.Timeout
  private enabled = false
  private visible = true

  constructor(private readonly ledger: () => Ledger | null, private readonly changed: () => void) {}

  attach(tabId: string, client: Channel, cli: SessionCli, id: string | null, sideChat = false): () => void {
    const session = { tabId, client, cli }
    const { guid } = client.target
    if (cli === 'copilot' && id) this.associate(guid, id, sideChat)
    if (!client.started) return () => {}
    const finish = () => {
      if (!this.live.delete(session)) return
      release()
      if (client.started) void this.collect(client)
      this.invalidate(session)
      if (!this.live.size) { clearInterval(this.timer); delete this.timer }
    }
    const release = client.retainSession(finish)
    this.live.add(session)
    this.timer ??= setInterval(() => {
      void this.collectAll()
      void this.refresh(undefined, false)
    }, 30_000).unref()
    void this.collect(client)
    void (checked(cli) ? this.check(session, 'attach') : this.probe(session, true))
    return finish
  }

  associate(guid: string, id: string, sideChat = false): void { this.ledger()?.associate('wsl:' + guid + ':' + id, sideChat) }

  async collectAll(): Promise<void> {
    const clients = new Map([...this.live].map(({ client }) => [client.target.guid, client]))
    await Promise.all([...clients.values()].map(client => this.collect(client)))
  }

  // A missing root rejects the request without disconnecting the client. Several tabs can share a client.
  private *alternatives(guid: string, tried: Set<Channel>, cli?: SessionCli) {
    for (const session of [...this.live].reverse()) {
      const { client } = session
      if (client.target.guid !== guid || (cli && session.cli !== cli) || tried.has(client)) continue
      if (!this.live.has(session) || !client.started) continue
      tried.add(client)
      yield session
    }
  }

  private collect(client: Channel): Promise<void> {
    const { guid } = client.target
    const active = this.pending.get(guid)
    if (active) {
      // Keep one follow-up scan, including each closing client even if all tabs exit together.
      active.next.delete(client)
      active.next.add(client)
      return active.work
    }
    const job = { next: new Set([client]), work: Promise.resolve() }
    const current = () => this.pending.get(guid) === job
    this.pending.set(guid, job)
    job.work = Promise.resolve().then(async () => {
      while (current() && job.next.size) {
        const queued = job.next
        job.next = new Set()
        try { await this.scan(guid, queued, current) }
        catch {
          if (current()) this.coverage.set(guid, 'Request data unavailable or unsupported. Saved usage retained.')
        }
      }
      if (current()) this.pending.delete(guid)
    })
    return job.work
  }

  private *usageClients(guid: string, queued: Set<Channel>) {
    yield* [...queued].reverse()
    for (const { client } of this.alternatives(guid, queued)) yield client
  }

  private async scan(guid: string, queued: Set<Channel>, current: () => boolean): Promise<void> {
    const ledger = this.ledger()
    if (!ledger) return
    let cursor = await ledger.wslCursor(guid)
    const clients = this.usageClients(guid, queued)
    let client = clients.next().value
    for (let pages = 0; pages < 8;) {
      if (!current()) return
      while (client && !client.started) client = clients.next().value
      if (!client) throw new Error()
      let page: UsagePage | null
      try { page = await client.call({ op: 'usage', cursor }) }
      catch (error) {
        if (!current()) return
        if (error instanceof WslReadTimeout) throw error
        client = clients.next().value
        continue
      }
      if (!current() || !page || !validUsagePage(page, cursor)) throw new Error()
      await ledger.importWsl({ guid, name: client.target.name }, cursor, page)
      if (!current()) return
      pages++
      cursor = page.next
      if (!page.more) {
        this.coverage.set(guid, cursor.skipped ? cursor.skipped + ' invalid request records skipped.'
          : cursor.id ? 'Direct Copilot requests only. Shutdown history excluded.' : 'No Copilot requests reported yet.')
        return
      }
    }
    this.coverage.set(guid, 'Import incomplete. More requests remain.')
  }

  async drain(): Promise<void> {
    // Leave the rest of the shutdown budget for reviewer cleanup and the ledger flush.
    // Already submitted transactions stay ordered before flush. Drop late Linux replies.
    try { await withShutdownDeadline(Promise.all([...this.pending.values()].map(job => job.work)), 4000) }
    catch {
      for (const guid of this.pending.keys()) this.coverage.set(guid, 'Final scan timed out. Saved usage may be incomplete.')
      this.pending.clear()
    }
  }

  warnings(distributions: WslDistribution[]): string[] {
    return [...new Map(distributions.map(({ guid, name }) => {
      const active = [...this.live].some(s => s.client.started && s.client.target.guid === guid)
      const status = active ? this.coverage.get(guid) ?? 'Checking request coverage.'
        : 'Disconnected. Saved requests may be incomplete. Start a Linux session to collect usage.'
      return [guid, 'WSL · ' + name + ' — ' + status]
    })).values()]
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return
    this.enabled = enabled
    this.quotas.clear()
    if (enabled) void this.refresh()
    this.changed()
  }

  private key(s: LiveSession): string { return s.client.target.guid + ':' + s.cli }

  /**
   * The timer does not check Claude Code or Antigravity while no window shows their limits. Copilot and Codex keep
   * their timer. A check that came due while hidden runs when a window shows again.
   */
  noteWindowVisibility(visible: boolean): void {
    if (this.visible === visible) return
    this.visible = visible
    if (visible) for (const cli of ['claude', 'antigravity'] as const) void this.refresh(cli, false)
  }

  private invalidate(s: LiveSession): void {
    const key = this.key(s)
    const observed = this.quotas.get(key)
    if (observed?.owner === s) {
      const survivors = [...this.live].filter(other => this.key(other) === key && other.client.started)
      // A tab on the closed tab's own connection comes first: only that one can keep a running check.
      const replacement = (checked(s.cli) ? survivors.find(other => other.client === s.client) : undefined) ?? survivors[0]
      if (checked(s.cli) && replacement && s.client.started) {
        if (replacement.client === s.client) {
          // The same connection goes on: a running check stays the one check, and its answer goes to the survivor.
          observed.owner = replacement
        } else {
          // A check through the closed tab's connection is dropped. The survivor asks again through its own.
          this.quotas.set(key, { owner: replacement, snapshot: observed.snapshot, refreshing: false,
            ...(observed.attempted === undefined ? {} : { attempted: observed.attempted }) })
          if (observed.refreshing) void this.check(replacement, 'handoff')
        }
        this.changed()
        return
      }
      this.quotas.delete(key)
      if (replacement && s.client.started) {
        // Closing one tab says nothing about the account. Hand the reading over as a new observation, so a reply
        // still on its way to the closed tab is dropped, and confirm the account through the surviving tab.
        this.quotas.set(key, { ...observed, owner: replacement, refreshing: false })
        void this.probe(replacement, observed.refreshing)
      } else if (replacement) void (checked(s.cli) ? this.check(replacement, 'handoff') : this.probe(replacement, true))
    }
    this.changed()
  }

  entries(): WslQuotaEntry[] {
    return [...this.quotas.values()].filter(q => q.owner.client.started).map(({ owner, snapshot, refreshing }) => ({
      guid: owner.client.target.guid, name: owner.client.target.name, snapshot, refreshing,
      tabIds: [...this.live].filter(s => this.key(s) === this.key(owner)).map(s => s.tabId),
    }))
  }

  async refresh(target?: SessionCli, force = true, guid?: string): Promise<void> {
    const groups = new Map([...this.live].filter(s => (!target || target === s.cli) && (!guid || guid === s.client.target.guid))
      .map(s => [this.key(s), s]))
    await Promise.all([...groups.values()].map(s => this.probe(s, force)))
  }

  /**
   * Asks Claude Code or Antigravity in Linux what it has left, through a live session's own connection. Nothing here
   * opens a connection: `started` is read in the same turn as each request.
   */
  private check(owner: LiveSession, trigger: Trigger): Promise<void> {
    const { cli, client } = owner
    if (!this.enabled || !checked(cli) || !client.started || !this.live.has(owner)) return Promise.resolve()
    const key = this.key(owner)
    const previous = this.quotas.get(key)
    const joined = (work = Promise.resolve()): Promise<void> => {
      // A tab that joins is listed with the reading at once.
      if (trigger === 'attach') this.changed()
      return work
    }
    if (previous?.refreshing && previous.work && trigger !== 'handoff') return joined(previous.work)
    const age = previous?.attempted === undefined ? Infinity : Date.now() - previous.attempted
    // A failed check left no reading, so it is tried again as soon as a failed quota probe is.
    const interval = previous?.snapshot.source === 'check' ? CHECK_MS : REFRESH_MS
    const due = trigger === 'manual' || trigger === 'handoff' || (trigger === 'attach' ? age >= CHECK_REUSE_MS : this.visible && age >= interval)
    if (!due) return joined()
    const current: Observation = { owner, snapshot: previous?.snapshot ?? unavailable(cli), refreshing: true, attempted: Date.now() }
    this.quotas.set(key, current)
    this.changed()
    const valid = () => this.quotas.get(key) === current && current.owner.client.started && this.live.has(current.owner)
    const alternatives = this.alternatives(client.target.guid, new Set([client]), cli)
    return current.work = (async () => {
      try {
        while (valid()) {
          try {
            const answer = await current.owner.client.call({ op: 'limits', cli })
            if (!valid()) return
            // No answer is final for this attempt: Linux already waited as long as a check may take.
            current.snapshot = answer && validSnapshot(answer, cli) ? answer : unavailable(cli)
            return
          } catch (error) {
            if (!valid()) return
            // Only a request this root refused goes on to another root, never to another CLI.
            const next = error instanceof WslReadTimeout ? undefined : alternatives.next().value
            if (next) {
              current.owner = next
              continue
            }
            current.snapshot = unavailable(cli)
            return
          }
        }
      } finally {
        current.refreshing = false
        delete current.work
        if (valid()) this.changed()
      }
    })()
  }

  private async probe(owner: LiveSession, force: boolean): Promise<void> {
    const { cli, client } = owner
    if (checked(cli)) return this.check(owner, force ? 'manual' : 'timer')
    if (!this.enabled || !client.started || !this.live.has(owner)) return
    const key = this.key(owner)
    const previous = this.quotas.get(key)
    const supported = cli === 'copilot' || cli === 'codex'
    if (!force && previous?.refreshing) return
    let due = force || !previous?.attempted || Date.now() - previous.attempted >= REFRESH_MS
    // Each new observation supersedes all older replies for this distribution, across roots.
    const current: Observation = { owner, snapshot: previous?.snapshot ?? unavailable(cli), refreshing: supported,
      ...(previous?.context ? { context: previous.context } : {}), ...(previous?.attempted ? { attempted: previous.attempted } : {}) }
    this.quotas.set(key, current)
    if (due) this.changed()
    if (!supported) return
    const valid = () => this.quotas.get(key) === current && current.owner.client.started && this.live.has(current.owner)
    const alternatives = this.alternatives(client.target.guid, new Set([client]), cli)
    let probing = false
    const read = async (client: Channel) => {
      probing = false
      // The stamp reads file metadata only. A saved reading survives a refresh while the account is unchanged.
      const stamp = (await client.call({ op: 'quota', cli, check: current.context ?? '' }))?.context
      if (!valid()) return
      const known = typeof stamp === 'string' && CONTEXT.test(stamp)
      if (!known || stamp !== current.context) {
        // A new account still needs a full read if this root disappears between the two calls.
        due = true
        current.snapshot = unavailable(cli)
        if (known) current.context = stamp
        else delete current.context
        this.changed()
      }
      // Without an account file there is nothing to probe. A failed probe waits for the interval or an account change.
      if (!known || !due || !valid()) return
      probing = true
      current.attempted = Date.now()
      const result = await client.call({ op: 'quota', cli })
      if (!valid()) return
      if (result?.snapshot && typeof result.context === 'string' && CONTEXT.test(result.context)
        && validSnapshot(result.snapshot, cli)) {
        current.snapshot = result.snapshot
        current.context = result.context
      } else current.snapshot = unavailable(cli)
    }
    try {
      while (valid()) {
        try { return await read(current.owner.client) }
        catch (error) {
          if (!valid()) return
          const next = error instanceof WslReadTimeout ? undefined : alternatives.next().value
          if (next) {
            // Closing the tab doing the read must hand off the observation and invalidate its late reply.
            current.owner = next
            continue
          }
          current.snapshot = unavailable(cli)
          // An unanswered stamp proves nothing about the account, so the next check starts over.
          if (!probing) delete current.context
          return
        }
      }
    } finally {
      current.refreshing = false
      if (valid()) this.changed()
    }
  }
}
