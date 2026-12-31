import { stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { codexSessionsRoot } from './agent-cli.js'
import { CliSignedOutError, defaultFetchCodexRateLimits, defaultFetchCopilotQuota } from './cli-quota-rpc.js'
import { LIMIT_CHECK_MS } from './auto-cli.js'
import { checkCliLimits } from './cli-limit-check.js'
import { parseCodexRateLimitsResult, parseCopilotQuotaResult } from './cli-quota-parse.js'
import { emptyCliQuotaSnapshot, type CliQuotaSnapshot } from './cli-quota-types.js'
import type { SessionCli } from './session-cli.js'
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

async function probe(cli: SessionCli, timeout = 15_000): Promise<CliQuotaSnapshot> {
  const resolution = await resolveCli(cli)
  if (!resolution.version) throw new Error('Linux CLI unavailable')
  const signal = AbortSignal.timeout(timeout)
  if ((cli === 'claude' || cli === 'antigravity') && 'cli' in resolution) return checkCliLimits(cli, resolution, process.env, signal)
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
  if (context !== await stamp(cli) || !sendable(snapshot)) return null
  return { context, snapshot }
}

const sendable = (snapshot: CliQuotaSnapshot): boolean => snapshot.windows.length <= 32 && JSON.stringify(snapshot).length <= 16384

/** The CLI's own answer about its limits. Auto asks without a live session; a live Claude Code or Antigravity session asks for its usage card. */
export async function linuxLimits(cli: SessionCli, fetch = probe): Promise<CliQuotaSnapshot | null> {
  const snapshot = await fetch(cli, LIMIT_CHECK_MS).catch((error): CliQuotaSnapshot => {
    if (!(error instanceof CliSignedOutError)) throw error
    return { ...emptyCliQuotaSnapshot(cli, true), source: 'rpc', updatedAt: new Date().toISOString(), staleReason: 'signed-out' }
  })
  return sendable(snapshot) ? snapshot : null
}
