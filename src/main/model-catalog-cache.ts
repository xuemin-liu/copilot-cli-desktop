import type { CliModelOption } from './cli-model-catalog.js'
import type { SessionCli } from './session-cli.js'

const TTL = 5 * 60_000

interface Entry {
  provider: string
  promise: Promise<CliModelOption[]>
  pending: boolean
  resolved?: { models: CliModelOption[]; expires: number } | undefined
}

export class ModelCatalogCache {
  private entries = new Map<SessionCli, Entry>()

  constructor(private now = () => Date.now()) {}

  delete(cli: SessionCli): void {
    this.entries.delete(cli)
  }

  private fresh(cli: SessionCli, provider: string) {
    const entry = this.entries.get(cli)
    if (entry?.provider === provider && entry.resolved && entry.resolved.expires > this.now()) return entry.resolved
    return undefined
  }

  known(cli: SessionCli, provider: string): CliModelOption[] | undefined {
    return this.fresh(cli, provider)?.models
  }

  get(cli: SessionCli, provider: string, reload: boolean, load: () => Promise<CliModelOption[]>): Promise<CliModelOption[]> {
    const cached = this.entries.get(cli)
    const resolved = this.fresh(cli, provider)
    if (!reload && cached?.provider === provider && (cached.pending || resolved)) return cached.promise
    const entry: Entry = {
      provider, pending: true, resolved,
      promise: Promise.resolve().then(load).catch(() => []).then(models => {
        entry.pending = false
        if (models.length) entry.resolved = { models, expires: this.now() + TTL }
        else if (this.entries.get(cli) === entry) this.entries.delete(cli)
        return models
      }),
    }
    this.entries.set(cli, entry)
    return entry.promise
  }
}
