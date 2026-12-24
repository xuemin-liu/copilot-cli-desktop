import type { AgentCliResolution } from './agent-cli.js'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { CopilotRpc, CopilotRpcError } from './copilot-rpc.js'
import { detachedGroup, killProcessTree, startProcessWatchdog } from './process-tree.js'
import { withCopilotPathAdditions } from './resolve-copilot.js'
import type { CopilotResolution } from './types.js'
const RPC_TIMEOUT_MS = 15_000
const MAX_RPC_STDOUT_BYTES = 4 * 1024 * 1024

async function inQuotaTempDir<T>(run: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), 'copilot-desktop-quota-'))
  try {
    return await run(cwd)
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {})
  }
}

export async function defaultFetchCopilotQuota(
  resolution: CopilotResolution,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<unknown> {
  return inQuotaTempDir(async (cwd) => {
    const rpc = new CopilotRpc(resolution, cwd, env)
    const onAbort = (): void => { void rpc.stop().catch(() => {}) }
    if (signal.aborted) {
      await rpc.stop()
      throw new Error('Quota request aborted')
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      return await rpc.request('account.getQuota', {}, RPC_TIMEOUT_MS)
    } finally {
      signal.removeEventListener('abort', onAbort)
      await rpc.stop()
    }
  })
}

export async function defaultFetchCodexRateLimits(
  resolution: AgentCliResolution,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<unknown> {
  return inQuotaTempDir(async (cwd) => {
    if (signal.aborted) throw new Error('Quota request aborted')
    const child = spawn(resolution.command, [...resolution.prefixArgs, 'app-server'], {
      cwd,
      env: withCopilotPathAdditions(env, resolution.pathAdditions),
      windowsHide: true,
      detached: detachedGroup(),
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const watchdog = child.pid ? startProcessWatchdog(child.pid) : null
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    const iterator = lines[Symbol.asyncIterator]()
    const timer = setTimeout(() => lines.close(), RPC_TIMEOUT_MS)
    const onAbort = (): void => { lines.close() }
    signal.addEventListener('abort', onAbort, { once: true })
    let bytes = 0
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > MAX_RPC_STDOUT_BYTES) lines.close()
    })
    child.on('error', () => lines.close())
    child.stdin.on('error', () => lines.close())
    child.once('exit', () => watchdog?.release())
    try {
      let id = 0
      const send = (msg: object): void => { child.stdin.write(JSON.stringify(msg) + '\n') }
      const receive = async (): Promise<Record<string, unknown>> => {
        const next = await iterator.next()
        if (next.done || bytes > MAX_RPC_STDOUT_BYTES) throw new Error('Codex app-server response ended')
        const parsed: unknown = JSON.parse(next.value)
        return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
      }
      const request = async (method: string, params: object): Promise<Record<string, unknown>> => {
        const reqId = ++id
        send({ id: reqId, method, params })
        for (;;) {
          const message = await receive()
          if (message.id !== reqId) continue
          if (message.error) {
            const err = message.error as { code?: unknown; message?: unknown }
            const code = typeof err.code === 'number' ? err.code : undefined
            throw new CopilotRpcError(
              typeof err.message === 'string' && err.message.trim() ? err.message.trim() : `Codex ${method} failed`,
              code,
              method,
            )
          }
          return message.result && typeof message.result === 'object' ? message.result as Record<string, unknown> : {}
        }
      }
      await request('initialize', { clientInfo: { name: 'copilot_cli_desktop', title: 'Copilot CLI Desktop', version: '1.0.0' } })
      send({ method: 'initialized' })
      return await request('account/rateLimits/read', {})
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      lines.close()
      child.stdin.destroy()
      if (child.pid && child.exitCode === null && child.signalCode === null) await killProcessTree(child.pid)
      watchdog?.release()
    }
  })
}
