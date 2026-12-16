import { join } from 'node:path'
import { GitTrustStore } from './git-trust.js'
import type { WorkspaceProfile } from './types.js'
import { WslClient, type WslDiscardHost } from './wsl-client.js'
import { validDistribution, validLinuxRoot, wslKey, type WslDirectory, type WslDistribution, type WslLocation } from './wsl-location.js'

export class WslWorkspaces {
  private readonly projects = new Map<string, WslClient>()
  private readonly stores = new Map<string, GitTrustStore>()
  private readonly pickers = new Set<WslClient>()
  private stopped = false

  constructor(private readonly options: {
    discard: WslDiscardHost
    userData(): string
    profile(id: string): WorkspaceProfile | undefined
    notify(sender: number, profileId: string, event: 'changed' | 'progress', value: unknown): void
  }) {}

  async browse(distribution: unknown, path: unknown): Promise<WslDirectory & { target: WslLocation }> {
    if (this.stopped || !validDistribution(distribution) || (path !== null && !validLinuxRoot(path))) {
      throw new Error('Choose a WSL distribution and an absolute Linux folder.')
    }
    const { name, guid } = distribution
    const picker = new WslClient('picker', { name, guid, root: '/' })
    this.pickers.add(picker)
    try {
      const listing = await picker.call({ op: 'browse', path })
      if (!validLinuxRoot(listing.path)) throw new Error('Invalid Linux folder.')
      return { ...listing, target: { name, guid, root: listing.path } }
    } finally {
      this.pickers.delete(picker)
      picker.close()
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

  forProfile(id: string): WslClient {
    const target = this.options.profile(id)?.wsl
    if (!target || this.stopped) throw new Error('The WSL workspace is unavailable.')
    const existing = this.projects.get(id)
    if (existing && existing.target.name === target.name && wslKey(existing.target) === wslKey(target)) return existing
    existing?.close()
    const client = new WslClient(id, target, {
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
    for (const client of [...this.pickers, ...this.projects.values()]) client.close()
  }
}
