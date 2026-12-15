import { execFile, spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import type { AgentCliResolution } from './agent-cli.js'
import { otherCliReasoningEfforts } from './agent-cli-settings.js'
import { CopilotRpc } from './copilot-rpc.js'
import { detachedGroup, killProcessTree, startProcessWatchdog } from './process-tree.js'
import { withCopilotPathAdditions } from './resolve-copilot.js'
import { REASONING_EFFORTS } from './session-launch.js'
import type { CopilotResolution } from './types.js'

export interface CliModelOption {
  id: string
  label: string
  /** An omitted list means the provider did not advertise its effort levels. */
  efforts?: string[]
}

const TIMEOUT = 15_000
const GRACEFUL_EXIT_MS = 5_000
const MAX_OUTPUT = 8 * 1024 * 1024
const execFileAsync = promisify(execFile)

function waitForExit(exited: Promise<void>, graceMs: number, signal?: AbortSignal): Promise<void> {
  if (graceMs <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, graceMs)
    timer.unref()
    signal?.addEventListener('abort', finish, { once: true })
    void exited.then(finish)
  })
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function modelOption(id: unknown, label: unknown, levels: unknown, allowed: readonly string[]): CliModelOption[] {
  if (typeof id !== 'string' || !id || id !== id.trim() || id.length > 200 || /^-|[\x00-\x1f\x7f]/.test(id)) return []
  const reported = list(levels)
  return [{
    id,
    label: typeof label === 'string' && label.trim() ? label.trim().slice(0, 200) : id,
    ...(Array.isArray(levels) ? { efforts: allowed.filter((effort) => reported.includes(effort)) } : {}),
  }]
}

async function inCatalogDirectory<T>(read: (cwd: string) => Promise<T>): Promise<T> {
  // Catalog queries use installed CLI/account settings without opening a workspace or PR checkout.
  const cwd = await mkdtemp(join(tmpdir(), 'copilot-desktop-models-'))
  try {
    return await read(cwd)
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {})
  }
}

export async function readCopilotModelCatalog(resolution: CopilotResolution, env: NodeJS.ProcessEnv): Promise<CliModelOption[]> {
  if (resolution.version === null) return []
  if (env.COPILOT_PROVIDER_TYPE && env.COPILOT_PROVIDER_TYPE !== 'github' && env.COPILOT_MODEL) {
    return modelOption(env.COPILOT_MODEL, env.COPILOT_MODEL, undefined, [])
  }
  return inCatalogDirectory(async (cwd) => {
    const rpc = new CopilotRpc(resolution, cwd, env)
    try {
      const result = record(await rpc.request('models.list', {}, TIMEOUT))
      const efforts = REASONING_EFFORTS.filter((effort) => effort !== 'default')
      const models = list(result.models).flatMap((value) => {
        const model = record(value)
        const policy = record(model.policy)
        if (policy.state === 'disabled') return []
        return modelOption(model.id, model.name, model.supportedReasoningEfforts, efforts)
      })
      const auto = list(record(result.auto).tiers).map(record).some((tier) => (
        tier.type === 'auto' && record(tier.status).enabled === true && record(tier.status).pickerVisible !== false
      ))
      if (auto && !models.some((model) => model.id === 'auto')) models.unshift({ id: 'auto', label: 'Auto', efforts: [] })
      return models
    } finally {
      await rpc.stop()
    }
  })
}

/** Exchanges JSON lines with a CLI until the caller's deadline, defaulting to 15 seconds for catalog queries. */
export async function readJsonLines<T>(
  resolution: { command: string; prefixArgs: readonly string[] },
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  exchange: (send: (message: object) => void, receive: () => Promise<Record<string, unknown>>) => Promise<T>,
  signal?: AbortSignal,
  gracefulExitMs = GRACEFUL_EXIT_MS,
): Promise<T> {
  signal?.throwIfAborted()
  const child = spawn(resolution.command, [...resolution.prefixArgs, ...args], {
    cwd, env, windowsHide: true, detached: detachedGroup(),
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const watchdog = child.pid ? startProcessWatchdog(child.pid) : null
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let interrupted = false
  const abort = (): void => { interrupted = true; lines.close() }
  signal?.addEventListener('abort', abort, { once: true })
  const iterator = lines[Symbol.asyncIterator]()
  const timer = signal ? undefined : setTimeout(abort, TIMEOUT)
  let bytes = 0
  const countOutput = (chunk: Buffer): void => {
    bytes += chunk.length
    if (bytes > MAX_OUTPUT) abort()
  }
  child.stdout.on('data', countOutput)
  child.on('error', abort)
  child.stdin.on('error', abort)
  child.stdout.on('error', abort)
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => {
      watchdog?.release()
      resolve()
    })
  })
  let completed = false
  try {
    const result = await exchange(
      (message) => { child.stdin.write(JSON.stringify(message) + '\n') },
      async () => {
        const next = await iterator.next()
        if (next.done || bytes > MAX_OUTPUT) throw new Error('Model catalog response ended')
        return record(JSON.parse(next.value) as unknown)
      },
    )
    completed = true
    return result
  } finally {
    signal?.removeEventListener('abort', abort)
    clearTimeout(timer)
    lines.close()
    child.stdout.off('data', countOutput)
    if (completed && !interrupted && child.pid && child.exitCode === null && child.signalCode === null && !signal?.aborted) {
      // Close stdin cleanly and give the CLI a brief grace window to finish background work
      // (such as Claude Code persisting a rotated OAuth refresh token) before forcing a kill.
      child.stdout.resume()
      if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end()
      await waitForExit(exited, gracefulExitMs, signal)
    }
    child.stdin.destroy()
    child.stdout.destroy()
    if (child.pid && child.exitCode === null && child.signalCode === null) await killProcessTree(child.pid)
    watchdog?.release()
  }
}

export async function readOtherCliModelCatalog(resolution: AgentCliResolution, env = process.env): Promise<CliModelOption[]> {
  if (resolution.version === null) return []
  const { cli } = resolution
  const efforts = otherCliReasoningEfforts(cli)
  const cliEnv = withCopilotPathAdditions(env, resolution.pathAdditions)
  return inCatalogDirectory(async (cwd) => {
    if (cli === 'claude') {
      // A throwaway probe should not run user hooks such as SessionEnd on graceful shutdown.
      const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
        '--strict-mcp-config', '--setting-sources', 'user', '--settings', JSON.stringify({ disableAllHooks: true })]
      return readJsonLines(resolution, args, cwd, cliEnv, async (send, receive) => {
        // The Claude Agent SDK's initialize response includes supportedModels() before any user message.
        send({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })
        for (;;) {
          const message = await receive()
          const response = record(message.response)
          if (message.type !== 'control_response' || response.request_id !== 'models') continue
          if (response.subtype !== 'success') return []
          return list(record(response.response).models).flatMap((value) => {
            const model = record(value)
            if (model.value === 'default') return []
            return modelOption(model.value, model.displayName, model.supportedEffortLevels, efforts)
          })
        }
      })
    }
    if (cli === 'codex') {
      return readJsonLines(resolution, ['app-server'], cwd, cliEnv, async (send, receive) => {
        let id = 0
        const request = async (method: string, params: object): Promise<Record<string, unknown>> => {
          const requestId = ++id
          send({ id: requestId, method, params })
          for (;;) {
            const message = await receive()
            if (message.id !== requestId) continue
            if (message.error) throw new Error('Codex app-server model request failed')
            return record(message.result)
          }
        }
        await request('initialize', { clientInfo: { name: 'copilot_cli_desktop', title: 'Copilot CLI Desktop', version: '1.0.0' } })
        send({ method: 'initialized' })
        const models: CliModelOption[] = []
        const seen = new Set<string>()
        let cursor: string | undefined
        do {
          const page = await request('model/list', { limit: 100, includeHidden: false, cursor })
          for (const value of list(page.data)) {
            const model = record(value)
            if (model.hidden === true) continue
            const levels = Array.isArray(model.supportedReasoningEfforts)
              ? model.supportedReasoningEfforts.map((level) => record(level).reasoningEffort)
              : undefined
            models.push(...modelOption(model.model ?? model.id, model.displayName, levels, efforts))
          }
          cursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined
          if (cursor && seen.has(cursor)) break
          if (cursor) seen.add(cursor)
        } while (cursor)
        return models
      })
    }
    const { stdout } = await execFileAsync(resolution.command, [...resolution.prefixArgs, 'models'], {
      cwd, env: cliEnv, windowsHide: true,
      timeout: TIMEOUT, maxBuffer: MAX_OUTPUT,
    })
    // agy emits one slug and label per line. The slug already identifies the thinking variant.
    return stdout.split(/\r?\n/).flatMap((line) => {
      const match = /^([a-z0-9][a-z0-9._-]*)(?:\t+| {2,})(\S.*)$/i.exec(line.trim())
      return match ? modelOption(match[1], match[2], [], []) : []
    })
  })
}
