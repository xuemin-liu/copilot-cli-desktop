import { stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { codexSessionsRoot } from './agent-cli.js'
import { defaultFetchCodexRateLimits, defaultFetchCopilotQuota } from './cli-quota-rpc.js'
import { parseCodexRateLimitsResult, parseCopilotQuotaResult } from './cli-quota-parse.js'
import type { CliQuotaSnapshot } from './cli-quota-types.js'
import { copilotSessionRoot } from './session-fork.js'
import { hash } from './usage-request.js'
import { resolveCli } from './wsl-linux-session.js'

type RpcCli = 'copilot' | 'codex'
export interface LinuxQuota { context: string; snapshot?: CliQuotaSnapshot }

// Detect replacement, deletion and in-place changes in the same home without reading credentials.
// The stamp is only compared for this live connection. Never send account identifiers or RPC errors.
async function accountStamp(cli: RpcCli): Promise<string> {
  const file = cli === 'copilot' ? join(dirname(copilotSessionRoot(process.env)), 'config.json')
    : join(dirname(codexSessionsRoot()), 'auth.json')
  const info = await stat(file, { bigint: true })
  if (!info.isFile() || !info.size) throw new Error('No Linux account context')
  return hash([cli, ...[info.dev, info.ino, info.ctimeNs, info.mtimeNs, info.size].map(String)])
}

async function probe(cli: RpcCli): Promise<CliQuotaSnapshot> {
  const resolution = await resolveCli(cli)
  if (!resolution.version) throw new Error('Linux CLI unavailable')
  const signal = AbortSignal.timeout(15_000)
  if (cli === 'copilot' && !('cli' in resolution) && process.env.COPILOT_OFFLINE !== 'true') {
    const result = await defaultFetchCopilotQuota(resolution, process.env, signal)
    return parseCopilotQuotaResult(result, new Date().toISOString())
  }
  if (cli === 'codex' && 'cli' in resolution) {
    const result = await defaultFetchCodexRateLimits(resolution, process.env, signal)
    return parseCodexRateLimitsResult(result, new Date().toISOString())
  }
  throw new Error('Unsupported Linux quota')
}

export async function linuxQuota(cli: RpcCli, check?: string, stamp = accountStamp, fetch = probe): Promise<LinuxQuota | null> {
  const context = await stamp(cli)
  if (check !== undefined) return { context }
  const snapshot = await fetch(cli)
  if (context !== await stamp(cli) || snapshot.windows.length > 32 || JSON.stringify(snapshot).length > 16384) return null
  return { context, snapshot }
}
