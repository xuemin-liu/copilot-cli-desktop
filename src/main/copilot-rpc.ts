import { createConnection, type Socket } from 'node:net'
import type { CopilotResolution } from './types.js'
import { withCopilotPathAdditions } from './resolve-copilot.js'
import { secretEnvArgs } from './secure-credentials.js'
import { startPipedProcess, type PipedProcess } from './piped-process.js'

const MAX_FRAME_BYTES = 8 * 1024 * 1024

interface PendingRequest {
  method: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer?: NodeJS.Timeout
}

export class CopilotRpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly method?: string,
  ) {
    super(message)
    this.name = 'CopilotRpcError'
  }
}

/** The same Content-Length framed JSON-RPC transport used by Copilot SDK.
 * The adapter sends explicit requests and rejects all runtime callbacks.
 * This avoids bundling another CLI binary and SDK runtime into the desktop app.
 * Protocol reference: github/copilot-sdk nodejs/src/generated/rpc.ts.
 */
export class CopilotRpc {
  private readonly child: PipedProcess | null
  private readonly socket: Socket | null
  private buffer = Buffer.alloc(0)
  private sequence = 0
  private closed = false
  private started = false
  /** Time limits of requests made before the helper runs. The time Windows takes to start it is not part of them. */
  private readonly waiting: (() => void)[] = []
  private readonly pending = new Map<number, PendingRequest>()

  constructor(resolution: CopilotResolution | { port: number }, cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env) {
    if ('port' in resolution) {
      this.child = null
      this.started = true
      this.socket = createConnection({ host: '127.0.0.1', port: resolution.port })
      this.socket.on('data', (chunk: Buffer) => this.read(chunk))
      this.socket.on('error', () => this.fail(new CopilotRpcError('The session control connection is not ready. Wait for Copilot to finish starting, or restart this tab.')))
      this.socket.on('close', () => this.fail(new CopilotRpcError('The session control connection closed')))
      return
    }
    this.socket = null
    this.child = startPipedProcess({
      file: resolution.command,
      args: [...resolution.prefixArgs, ...secretEnvArgs(env), '--headless', '--stdio', '--no-auto-update'],
      cwd,
      env: withCopilotPathAdditions({ ...env, NODE_DEBUG: '' }, resolution.pathAdditions),
      // Drain logs without exposing credentials or session contents to the UI.
      drainStderr: true,
    })
    this.child.stdout.on('data', (chunk: Buffer) => this.read(chunk))
    this.child.started.then(() => {
      this.started = true
      for (const start of this.waiting.splice(0)) start()
    }, () => this.fail(new CopilotRpcError('Could not start the Copilot RPC helper')))
    // A helper that could not start also counts as exited, but has its own message above.
    const ended = (): void => {
      this.child!.started.then(() => this.fail(new CopilotRpcError('Copilot RPC helper exited. Update Copilot CLI if background RPC is unavailable.')), () => {})
    }
    void this.child.exited.then(ended)
    this.child.stdout.once('end', ended)
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<unknown> {
    if (this.closed) return Promise.reject(new CopilotRpcError('Copilot RPC connection is closed', undefined, method))
    return new Promise((resolve, reject) => {
      const id = ++this.sequence
      const request: PendingRequest = { method, resolve, reject }
      const start = (): void => {
        if (!this.pending.has(id)) return
        request.timer = setTimeout(() => {
          this.pending.delete(id)
          reject(new CopilotRpcError(`Copilot ${method} timed out`, undefined, method))
        }, timeoutMs)
      }
      this.pending.set(id, request)
      if (this.started) start()
      else this.waiting.push(start)
      this.send({ jsonrpc: '2.0', id, method, params })
    })
  }

  private send(message: object): void {
    const body = JSON.stringify(message)
    const stream = this.socket ?? this.child
    stream?.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  }

  private read(chunk: Buffer): void {
    if (this.closed) return
    this.buffer = Buffer.concat([this.buffer, chunk])
    try {
      while (this.buffer.length > 0) {
        const headerEnd = this.buffer.indexOf('\r\n\r\n')
        if (headerEnd < 0) {
          if (this.buffer.length > 8192) throw new Error('Invalid Copilot RPC header')
          return
        }
        const lengthMatch = /^Content-Length:\s*(\d+)\s*$/im.exec(this.buffer.subarray(0, headerEnd).toString('ascii'))
        const length = Number(lengthMatch?.[1])
        if (!Number.isSafeInteger(length) || length < 1 || length > MAX_FRAME_BYTES) throw new Error('Invalid Copilot RPC frame size')
        const end = headerEnd + 4 + length
        if (this.buffer.length < end) return
        const message = JSON.parse(this.buffer.subarray(headerEnd + 4, end).toString('utf8')) as Record<string, unknown>
        this.buffer = this.buffer.subarray(end)
        if (!message || message.jsonrpc !== '2.0') throw new Error('Invalid Copilot RPC message')
        if (typeof message.method === 'string') {
          if (message.id !== undefined) this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Desktop RPC helper does not execute callbacks' } })
          continue
        }
        const pending = typeof message.id === 'number' ? this.pending.get(message.id) : undefined
        if (!pending) continue
        this.pending.delete(message.id as number)
        clearTimeout(pending.timer)
        if (message.error) {
          const errorObj = message.error as { code?: unknown; message?: unknown }
          const code = typeof errorObj.code === 'number' && Number.isFinite(errorObj.code) ? errorObj.code : undefined
          const rpcMsg = code === -32601
            ? `This Copilot CLI does not support ${pending.method} through RPC. Update Copilot CLI from Settings.`
            : `Copilot ${pending.method} request failed (${String(code ?? 'unknown')}).`
          pending.reject(new CopilotRpcError(rpcMsg, code, pending.method))
        } else pending.resolve(message.result)
      }
    } catch {
      this.fail(new CopilotRpcError('Invalid response from the Copilot RPC helper'))
    }
  }

  private fail(error: Error): void {
    this.closed = true
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    this.buffer = Buffer.alloc(0)
  }

  async stop(): Promise<void> {
    this.fail(new CopilotRpcError('Copilot RPC helper stopped'))
    this.socket?.destroy()
    // Stop the whole helper tree, never any of the independent interactive PTYs.
    await this.child?.stop()
  }
}

export function isForkSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

export function supportsSessionFork(version: string | null): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(version ?? '')
  if (!match) return false
  const [major, minor, patch] = match.slice(1).map(Number)
  return major! > 1 || (major === 1 && (minor! > 0 || patch! >= 82))
}

/** Use ONLY on an isolated staged copy; CLI 1.0.82 overwrites its source
 * JSONL when writing the fork-info event in a separate headless process. */
export async function forkStagedCopilotSession(
  resolution: CopilotResolution,
  cwd: string,
  env: NodeJS.ProcessEnv,
  sourceSessionId: string,
  name: string,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted()
  const rpc = new CopilotRpc(resolution, cwd, env)
  // Ends the helper at once, so whoever staged the copy can remove it.
  const abort = (): void => { void rpc.stop() }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    await rpc.request('ping')
    const result = await rpc.request('sessions.fork', { sessionId: sourceSessionId, name }) as { sessionId?: unknown } | null
    if (!isForkSessionId(result?.sessionId) || result.sessionId === sourceSessionId) throw new Error('Copilot did not return an independent fork session ID')
    return result.sessionId
  } catch (error) {
    if (error instanceof CopilotRpcError) {
      if (error.code === -32601) {
        throw new Error('This Copilot CLI does not support session forking through RPC. Update Copilot CLI from Settings.')
      }
      if (error.code !== undefined) {
        throw new Error(`Copilot fork request failed (${String(error.code)}). Check the source session has saved history and update Copilot CLI if needed.`)
      }
    }
    throw error
  } finally {
    signal?.removeEventListener('abort', abort)
    await rpc.stop()
  }
}
