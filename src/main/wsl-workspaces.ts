import { join } from 'node:path'
import { GitTrustStore } from './git-trust.js'
import type { WorkspaceProfile } from './types.js'
import { WslClient, type WslDiscardHost } from './wsl-client.js'
import { validDistribution, validLinuxRoot, wslKey, type WslDirectory, type WslDistribution, type WslLocation } from './wsl-location.js'
import type { WslDiscoverySource } from './wsl-session.js'

type ClientFactory = (profileId: string, target: WslLocation, options: ConstructorParameters<typeof WslClient>[2]) => WslClient

export class WslWorkspaces {
  private readonly projects = new Map<string, WslClient>()
  private readonly stores = new Map<string, GitTrustStore>()
  /** One folder-picker connection per distribution, reused across listings until it idles out. */
  private readonly pickers = new Map<string, WslClient>()
  private readonly claims = new Map<string, Set<string>>()
  private readonly createClient: ClientFactory
  private stopped = false

  constructor(private readonly options: {
    discard: WslDiscardHost
    userData(): string
    profile(id: string): WorkspaceProfile | undefined
    notify(sender: number, profileId: string, event: 'changed' | 'progress', value: unknown): void
    /** Tests replace the worker connection. */
    createClient?: ClientFactory
  }) {
    this.createClient = options.createClient ?? ((profileId, target, clientOptions) => new WslClient(profileId, target, clientOptions))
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

  async browse(distribution: unknown, path: unknown): Promise<WslDirectory & { target: WslLocation }> {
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

  private trust(distribution: WslDistribution): GitTrustStore {
    let store = this.stores.get(distribution.guid)
    if (!store) {
      store = new GitTrustStore(join(this.options.userData(), 'wsl-git-' + distribution.guid + '.json'),
        root => wslKey({ ...distribution, root }))
      this.stores.set(distribution.guid, store)
    }
    return store
  }

  forProfile(id: string): WslClient {
    const target = this.options.profile(id)?.wsl
    if (!target || this.stopped) throw new Error('The WSL workspace is unavailable.')
    const existing = this.projects.get(id)
    if (existing && existing.target.name === target.name && wslKey(existing.target) === wslKey(target)) return existing
    existing?.close()
    const client: WslClient = this.createClient(id, target, {
      trust: this.trust(target),
      discard: this.options.discard,
      notify: (sender, event, value) => {
        if (this.projects.get(id) === client) this.options.notify(sender, id, event, value)
      },
      disconnected: () => { if (this.projects.get(id) === client) this.projects.delete(id) },
    })
    this.projects.set(id, client)
    return client
  }

  /** The workspace's open connection for its current folder, if any. Never creates or starts one. */
  existing(id: string): WslClient | undefined {
    const target = this.options.profile(id)?.wsl
    const client = this.projects.get(id)
    return !this.stopped && target && client && !client.closed && client.target.name === target.name
      && wslKey(client.target) === wslKey(target) ? client : undefined
  }

  /** How a Linux session-ID discovery in this workspace reaches the worker, wherever the connection is now. */
  discoverySource(id: string, taken: () => string[]): WslDiscoverySource {
    let claims = this.claims.get(id)
    if (!claims) this.claims.set(id, claims = new Set())
    return { current: () => this.forProfile(id), existing: () => this.existing(id), taken, claims }
  }

  git(id: string, sender: number, channel: string, args: unknown[]): Promise<unknown> | undefined {
    if (!this.options.profile(id)?.wsl) return undefined
    if (channel === 'close' && !this.projects.has(id)) return Promise.resolve()
    return this.forProfile(id).git(sender, channel, args)
  }

  busy(id: string): boolean { return this.projects.get(id)?.busy ?? false }
  unsubscribe(sender: number): void { for (const client of this.projects.values()) client.unsubscribe(sender) }
  pause(paused: boolean): void {
    for (const client of this.projects.values()) void client.call({ op: 'pause', paused }).catch(() => {})
  }
  remove(id: string): void { this.projects.get(id)?.close() }
  dispose(): void {
    this.stopped = true
    for (const client of [...this.pickers.values(), ...this.projects.values()]) client.close()
  }
}
