import type { SessionCli } from './session-cli.js'
import type { WslClient } from './wsl-client.js'
import type { WslDistribution } from './wsl-location.js'
import { wslToolVersion, type WslCliCheck } from './wsl-tools.js'

type Channel = Pick<WslClient, 'target' | 'toolSelection' | 'started' | 'call' | 'retainSession'>
interface Observation {
  version: string | null
  pending?: { owner: Live; work: Promise<void> }
}
interface Live {
  client: Channel
  cli: SessionCli
  observation: Observation
  detach(): void
}

/** Only PTYs hand us workers, including workers rooted at a worktree. No connection factory or distro launch. */
export class WslCliVersions {
  private readonly tabs = new Map<string, Live>()
  private timer?: NodeJS.Timeout

  constructor(private readonly changed: () => void) {}

  attach(tabId: string, client: Channel, cli: SessionCli, launched: string | null): () => void {
    this.tabs.get(tabId)?.detach()
    if (!client.started) return () => {}
    const { name, guid } = client.target
    const peer = [...this.tabs.values()].find(t => t.cli === cli && t.client.target.guid === guid
      && t.client.target.name === name && t.client.toolSelection === client.toolSelection)
    const observation: Observation = peer?.observation ?? { version: null }
    // The new launch just resolved this CLI. A read started before it must not undo that observation.
    delete observation.pending
    observation.version = wslToolVersion(launched)
    const detach = () => {
      if (this.tabs.get(tabId) !== tab) return
      this.tabs.delete(tabId)
      release()
      if (!this.tabs.size) { clearInterval(this.timer); delete this.timer }
      if (observation.pending?.owner === tab) {
        delete observation.pending
        observation.version = null
      }
      this.changed()
    }
    const tab = { client, cli, observation, detach }
    const release = client.retainSession(detach)
    this.tabs.set(tabId, tab)
    this.timer ??= setInterval(() => {
      for (const live of this.tabs.values()) void this.probe(live)
    }, 120_000).unref()
    this.changed()
    return detach
  }

  view(tabId: string, distro: WslDistribution | undefined, cli: SessionCli): WslCliCheck | undefined {
    const live = this.tabs.get(tabId)
    if (!distro || !live?.client.started || live.cli !== cli || live.client.target.name !== distro.name
      || live.client.target.guid !== distro.guid) return undefined
    return { version: live.observation.version, checking: !!live.observation.pending }
  }

  recheck(tabId: string): Promise<void> {
    const live = this.tabs.get(tabId)
    if (!live?.client.started) throw new Error('Restart this WSL tab to reconnect.')
    return this.probe(live)
  }

  private probe(owner: Live): Promise<void> {
    const { client, cli, observation } = owner
    if (observation.pending) return observation.pending.work
    const work = client.call({ op: 'cli-version', cli }).catch(() => null).then(value => {
      if (observation.pending?.work !== work) return
      delete observation.pending
      observation.version = client.started ? wslToolVersion(value) : null
      this.changed()
    })
    observation.pending = { owner, work }
    this.changed()
    return work
  }
}
