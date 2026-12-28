/**
 * window.copilotDesktop, the usage-migration part. Its calls are answered in src/main/main-ipc-usage-migration.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type { SessionCli } from '../main/session-cli.js'
import type {
  DesktopBridgeParts,
  IpcListener,
} from './parts.js'

export interface UsageMigrationBridge {
  getCliQuotas(): Promise<import('../main/cli-quota-types.js').CliQuotasState>
  refreshCliQuotas(cli?: SessionCli | null, guid?: string): Promise<import('../main/cli-quota-types.js').CliQuotasState>
  onCliQuotasChanged(listener: (state: import('../main/cli-quota-types.js').CliQuotasState) => void): () => void
}

export const usageMigrationBridge = ({ ipcRenderer }: DesktopBridgeParts): UsageMigrationBridge => ({
  getCliQuotas: () => ipcRenderer.invoke('desktop:cli-quotas'),
  refreshCliQuotas: (cli, guid) => ipcRenderer.invoke('desktop:refresh-cli-quotas', cli ?? null, guid),
  onCliQuotasChanged: (listener) => {
    const handler: IpcListener = (_event, state) => listener(state)
    ipcRenderer.on('desktop:cli-quotas-changed', handler)
    return () => ipcRenderer.removeListener('desktop:cli-quotas-changed', handler)
  },
})
