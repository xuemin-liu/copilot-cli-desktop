import { lstat, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { antigravityDataRoot, parseAntigravityWorkspaceUris, type AgentCliResolution } from './agent-cli.js'
import { readJsonLines } from './cli-model-catalog.js'
import { isForkSessionId } from './copilot-rpc.js'
import { compareCopilotVersions } from './copilot-version.js'
import { samePath } from './host-path.js'

// Earlier ACP builds could resume unrelated conversations at startup. 1.6.4 also fixes inherited swarm state.
export function assertAntigravityForkVersion(version: string | null): void {
  if (!version || (compareCopilotVersions(version, '1.6.4') ?? -1) < 0) {
    throw new Error('Update Antigravity CLI to 1.6.4 or newer to fork a conversation.')
  }
}

const unavailable = 'Could not verify a saved, idle Antigravity conversation in this folder. Wait for the turn to finish and check the session ID.'

/** Unlike ordinary resume, a fork must never rely on a history entry, a partial URI list or a stale summary alone. */
export async function checkAntigravityForkStore(id: string, cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (!isForkSessionId(id)) throw new Error(unavailable)
  const root = antigravityDataRoot(env)
  const file = join(root, 'conversations', id + '.db')
  try {
    const info = await lstat(file)
    if (!info.isFile() || !info.size) throw new Error()
    const db = new DatabaseSync(join(root, 'conversation_summaries.db'), { readOnly: true, timeout: 500 })
    let uris
    try {
      const rows = db.prepare(`SELECT workspace_uris, parent_conversation_id, nesting_depth, non_top_level,
        status, not_fully_idle, has_waiting_steps FROM conversation_summaries WHERE conversation_id = ? LIMIT 2`).all(id)
      const row = rows[0]
      if (rows.length !== 1 || !row || row.parent_conversation_id !== '' || row.nesting_depth !== 0 || row.non_top_level !== 0
        || row.status !== 'CASCADE_RUN_STATUS_IDLE' || row.not_fully_idle !== 0 || row.has_waiting_steps !== 0) throw new Error()
      uris = row.workspace_uris
    } finally { db.close() }
    const paths = parseAntigravityWorkspaceUris(uris)
    if (!paths.length || typeof uris !== 'string' || paths.length !== JSON.parse(uris).length) throw new Error()
    for (const path of paths) {
      if (path === cwd) continue
      if (process.platform !== 'win32' || !samePath(await realpath(path), await realpath(cwd))) throw new Error()
    }
    const conversation = new DatabaseSync(file, { readOnly: true, timeout: 500 })
    try {
      const rows = conversation.prepare('SELECT cascade_id FROM trajectory_meta LIMIT 2').all()
      if (rows.length !== 1 || rows[0]?.cascade_id !== id) throw new Error()
    } finally { conversation.close() }
  } catch { throw new Error(unavailable) }
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

const update = 'Update Antigravity CLI. Its ACP server does not support session forking.'
const invalid = 'Antigravity did not return an independent conversation ID.'

/**
 * A short-lived ACP server copies the saved conversation. The fork appears in the index before the reply:
 * reserve discovery before dispatch and release it only after the caller has claimed the returned ID.
 */
export async function forkAntigravitySession(
  resolution: AgentCliResolution, cwd: string, env: NodeJS.ProcessEnv, source: string,
  beforeCopy: () => Promise<void>, signal?: AbortSignal, exchange = readJsonLines,
): Promise<string> {
  assertAntigravityForkVersion(resolution.version)
  await checkAntigravityForkStore(source, cwd, env)
  const deadline = AbortSignal.timeout(60_000)
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline
  let sent = false
  let id: string
  try {
    id = await exchange(resolution, ['acp', '--stdio', '--include-default-customizations=false'], cwd, env, async (send, receive) => {
      async function request(id: number, method: string, params: object) {
        stop.throwIfAborted()
        send({ jsonrpc: '2.0', id, method, params })
        for (;;) {
          const reply = await receive()
          if (reply.jsonrpc !== '2.0') throw new Error(invalid)
          if (typeof reply.method === 'string') {
            if (reply.id !== undefined) send({ jsonrpc: '2.0', id: reply.id, error: { code: -32601, message: 'Unsupported request' } })
            continue
          }
          if (reply.id !== id) throw new Error(invalid)
          if (object(reply.error)) {
            if (reply.error.code === -32601) throw new Error(update)
            if (reply.error.code === -32000) throw new Error('Sign in to Antigravity CLI before forking.')
            if (reply.error.code === -32002) throw new Error('Antigravity could not find this CLI conversation.')
          }
          if (reply.error !== undefined || !object(reply.result)) throw new Error(invalid)
          return reply.result
        }
      }
      const init = await request(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} })
      const caps = init.agentCapabilities
      if (init.protocolVersion !== 1 || !object(caps) || !object(caps.sessionCapabilities) || !object(caps.sessionCapabilities.fork)) {
        throw new Error(update)
      }
      const previous = new Set((await readdir(join(antigravityDataRoot(env), 'conversations'))).map(name => name.toLowerCase()))
      await checkAntigravityForkStore(source, cwd, env)
      await beforeCopy()
      sent = true
      const fork = await request(2, 'session/fork', { sessionId: source, cwd, mcpServers: [] })
      if (!isForkSessionId(fork.sessionId) || fork.sessionId.toLowerCase() === source.toLowerCase()) throw new Error(invalid)
      const child = fork.sessionId.toLowerCase()
      if (previous.has(child + '.db') || previous.has(child + '.pb')) throw new Error(invalid)
      return child
    }, stop, 2_000)
  } catch (error) {
    const reason = deadline.aborted ? 'Antigravity timed out.' : error instanceof Error && /^(Update Antigravity|Sign in to Antigravity|Antigravity |Could not verify)/.test(error.message)
      ? error.message : 'Antigravity could not complete the fork.'
    throw new Error(reason + (sent ? ' Check Antigravity history for a copy before retrying.' : ''))
  }
  try { await checkAntigravityForkStore(id, cwd, env) } catch {
    throw new Error(`Antigravity reported fork ${id}, but its saved conversation could not be verified in this folder.`)
  }
  return id
}
