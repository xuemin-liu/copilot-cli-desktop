import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from './atomic-file.js'
import { GIT_SUBSCRIPTION_MISSING } from './git-types.js'
import type { WslClient } from './wsl-client.js'
import { readWslLocation, wslKey, type WslLocation } from './wsl-location.js'
import { distributionRunning, listWslDistributions } from './wsl-process.js'
import type { WslCheckpointWatch } from './wsl-protocol.js'
import type { WslWorkspaces } from './wsl-workspaces.js'

interface Scope {
  profile: string
  target: WslLocation
  /** Random per installation and generation. No Linux path received from a worker is used for deletion. */
  scope: string
  owner: string
  pending: boolean
}

interface Launch {
  profile: string
  target: WslLocation
  watch: WslCheckpointWatch
  release?: () => void
  failed?: boolean
}

interface Options {
  userData(): string
  enabled(): boolean
  workspaces: Pick<WslWorkspaces, 'existing' | 'forProfile' | 'forCheckpointMaintenance'>
  error(error: unknown): void
  installed?: typeof listWslDistributions
  running?: typeof distributionRunning
}

const validKey = (key: unknown) => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)
const same = (entry: Scope, client: WslClient) => entry.profile === client.profileId && wslKey(entry.target) === wslKey(client.target)

export class WslCheckpointAccountUnavailable extends Error {}

async function checkpointOwner(client: WslClient): Promise<string> {
  const owner = await client.call({ op: 'checkpoints', action: 'identity' })
  if (!validKey(owner)) throw new Error('Invalid Linux checkpoint account.')
  return owner
}

/** The registry survives a removed profile, a stopped distribution and a failed Settings deletion. */
export class WslCheckpoints {
  private queue = Promise.resolve()
  private readonly launches = new Set<Launch>()
  private readonly opened = new Map<WslClient, Scope>()

  constructor(private readonly options: Options) {}

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work)
    this.queue = result.then(() => {}, () => {})
    return result
  }

  private get file() { return join(this.options.userData(), 'wsl-checkpoints.json') }

  private async records(): Promise<Scope[]> {
    const entries = JSON.parse(await readFile(this.file, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '[]'
      throw error
    }))
    if (!Array.isArray(entries) || !entries.every(e => e && typeof e.profile === 'string' && /^[a-f0-9]{16}$/.test(e.profile)
      && readWslLocation(e.target) && validKey(e.scope) && validKey(e.owner) && typeof e.pending === 'boolean')) {
      throw new Error('The WSL checkpoint registry could not be read.')
    }
    return entries
  }

  private save(entries: Scope[]): Promise<void> {
    return writeFileAtomic(this.file, JSON.stringify(entries))
  }

  private async open(client: WslClient): Promise<Scope> {
    const known = this.opened.get(client)
    if (known && !known.pending) return known
    const entries = await this.records()
    // A connection has a fixed account. A new one for this same workspace can have a different UID or home.
    const owner = await checkpointOwner(client)
    let entry = entries.find(e => same(e, client) && e.owner === owner)
    if (entry?.pending) {
      await this.control(client, entry, 'clear')
      entries.splice(entries.indexOf(entry), 1)
      entry = undefined
    }
    if (!entry) {
      entry = { profile: client.profileId, target: client.target, scope: randomBytes(32).toString('hex'), owner, pending: false }
      entries.push(entry)
      await this.save(entries)
    }
    await this.control(client, entry, 'open')
    for (const old of this.opened.keys()) if (old.closed) this.opened.delete(old)
    this.opened.set(client, entry)
    return entry
  }

  private async control(client: WslClient, entry: Scope, action: 'open' | 'clear' | 'prune'): Promise<void> {
    if (!same(entry, client) || await client.call({ op: 'checkpoints', action, scope: entry.scope, owner: entry.owner }) !== 'ok') {
      throw new Error('The Linux checkpoint operation was not confirmed.')
    }
    if (action === 'clear') this.opened.delete(client)
  }

  /** Only the subscribed workspace connection may service a renderer read. */
  async read(client: WslClient, sender: number, channel: string, args: unknown[]): Promise<unknown> {
    const token = client.gitSubscription(sender)
    const check = () => {
      if (client.gitSubscription(sender) !== token) throw new Error(GIT_SUBSCRIPTION_MISSING)
    }
    const entry = await this.serial(async () => {
      check()
      return this.options.enabled() ? this.open(client) : null
    })
    const off = () => {
      if (channel === 'turns') return { available: false, turns: [] }
      throw new Error('Turn checkpoints are turned off.')
    }
    check()
    if (!entry || entry.pending || !this.options.enabled()) return off()
    const result = await client.git(sender, channel, args)
    check()
    if (entry.pending || !this.options.enabled()) return off()
    const folder = typeof args[1] === 'string' ? client.repoFolder(args[1]) : null
    if (channel === 'turns' && result && typeof result === 'object'
      && [...this.launches].some(item => item.failed && item.profile === client.profileId
        && wslKey(item.target) === wslKey(client.target) && item.watch.folder === folder)) {
      return { ...result, warning: 'Linux turn capture was interrupted. Restart the affected session to resume capture.' }
    }
    return result
  }

  observe(profile: string, target: WslLocation, watch: WslCheckpointWatch): () => void {
    const item: Launch = { profile, target, watch }
    this.launches.add(item)
    if (this.options.enabled()) this.start(item)
    return () => {
      this.launches.delete(item)
      item.release?.()
    }
  }

  private start(item: Launch): void {
    void this.serial(async () => {
      if (!this.options.enabled() || !this.launches.has(item) || item.release) return
      const client = this.options.workspaces.forProfile(item.profile)
      if (wslKey(client.target) !== wslKey(item.target)) return
      await client.open()
      const release = client.retainSession(() => { item.failed = true })
      const { watch } = item
      const releaseFolder = client.retainCheckpointFolder(watch.folder)
      const done = () => { releaseFolder(); release() }
      try {
        await client.syncSessionWorktrees()
        const entry = await this.open(client)
        if (!this.launches.has(item) || !this.options.enabled()) { done(); return }
        if (await client.call({ op: 'checkpoints', action: 'watch', scope: entry.scope, watch }) !== 'ok') {
          throw new Error('Linux turn capture could not start.')
        }
        item.failed = false
        item.release = () => {
          delete item.release
          if (client.closed) { done(); return }
          void client.call({ op: 'checkpoints', action: 'end', launch: watch.launch }).catch(this.options.error).finally(done)
        }
        if (!this.launches.has(item)) item.release()
      } catch (error) { done(); throw error }
    }).catch(error => { item.failed = true; this.options.error(error) })
  }

  enable(): void {
    for (const item of this.launches) {
      item.watch = { ...item.watch, boundary: null }
      this.start(item)
    }
  }

  clear(): Promise<void> {
    return this.serial(async () => {
      for (const item of this.launches) item.release?.()
      const entries = await this.records()
      if (!entries.length) return
      for (const entry of entries) entry.pending = true
      for (const entry of this.opened.values()) entry.pending = true
      await this.save(entries)
      await this.maintain(entries, true)
    })
  }

  prune(): Promise<void> {
    return this.serial(async () => {
      const entries = await this.records()
      if (entries.length) await this.maintain(entries, false)
    })
  }

  private async maintain(entries: Scope[], explicit: boolean): Promise<void> {
    const installed = await (this.options.installed ?? listWslDistributions)()
    const keep = new Set(entries)
    const failures: unknown[] = []
    for (const entry of entries) {
      const distro = installed.find(d => d.guid === entry.target.guid)
      if (!distro) { keep.delete(entry); continue }
      const target = { ...entry.target, name: distro.name }
      let temporary: WslClient | undefined
      try {
        if (!explicit && !await (this.options.running ?? distributionRunning)(target)) continue
        const current = this.options.workspaces.existing(entry.profile)
        let client = current && same(entry, current) ? current : undefined
        if (client && await checkpointOwner(client) !== entry.owner) {
          if (!explicit) continue
          // The default user may have changed while the workspace connection was still open.
          client = undefined
        }
        if (!client) {
          client = temporary = this.options.workspaces.forCheckpointMaintenance(entry.profile, target)
          if (await checkpointOwner(client) !== entry.owner) {
            if (explicit) failures.push(new WslCheckpointAccountUnavailable('The original Linux checkpoint account is unavailable.'))
            continue
          }
        }
        await this.control(client, entry, entry.pending ? 'clear' : 'prune')
        if (entry.pending) keep.delete(entry)
      } catch (error) { failures.push(error) }
      finally { temporary?.close() }
    }
    if (keep.size !== entries.length) await this.save([...keep])
    if (failures.length) throw new AggregateError(failures, 'Some Linux turn checkpoints could not be maintained.')
  }
}
