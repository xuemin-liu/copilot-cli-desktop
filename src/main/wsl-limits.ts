import type { Asked } from './auto-cli.js'
import type { CliQuotaSnapshot } from './cli-quota-types.js'
import type { SessionCli } from './session-cli.js'
import type { WslDistribution } from './wsl-location.js'

type Client = { call(request: { op: 'limits'; cli: SessionCli }): Promise<CliQuotaSnapshot | null> }
interface Reading { asked?: Asked; snapshot: CliQuotaSnapshot | null; pending?: Promise<void> }

/**
 * What the CLIs of a WSL distribution have left, kept for Auto. The usage card has its own readings: they belong to a live
 * session. All workspaces of a distribution share these, because they share its sign-ins.
 */
export class WslLimits {
  private readonly readings = new Map<string, Reading>()

  /** `tools` are the Linux folders the CLIs are looked up in: others can lead to other CLIs. */
  constructor(private readonly tools: (target: WslDistribution) => readonly string[], private readonly now: () => number = Date.now) {}

  private reading(target: WslDistribution, cli: SessionCli): Reading {
    const key = JSON.stringify([target.guid, target.name, this.tools(target), cli])
    let found = this.readings.get(key)
    if (!found) this.readings.set(key, found = { snapshot: null })
    return found
  }

  snapshot(target: WslDistribution, cli: SessionCli): CliQuotaSnapshot | null { return this.reading(target, cli).snapshot }
  asked(target: WslDistribution, cli: SessionCli): Asked | undefined { return this.reading(target, cli).asked }

  /** Never rejects. An old reading stays when a new one cannot be had: it carries its own age. */
  read(target: WslDistribution, cli: SessionCli, client: () => Client): Promise<void> {
    const reading = this.reading(target, cli)
    return reading.pending ??= (async () => {
      let snapshot: CliQuotaSnapshot | null = null
      try {
        const answer = await client().call({ op: 'limits', cli })
        if (answer?.cli === cli && Array.isArray(answer.windows)) snapshot = answer
      } catch { /* Not connected, or too slow. */ }
      if (snapshot) reading.snapshot = snapshot
      reading.asked = { at: this.now(), answered: snapshot !== null }
      delete reading.pending
    })()
  }

  clear(): void { this.readings.clear() }
}
