import type { AgentCliResolution } from './agent-cli.js'
import { readJsonLines } from './cli-model-catalog.js'
import { defaultExecFile, type ExecFileFn } from './resolve-copilot.js'
import {
  assertCodexMcpOff, CODEX_BUILT_IN_MCP_SERVERS, codexBuiltInMcpOffArgs, codexMcpOffArgs, CODEX_SIDE_CHAT_ARGS, parseCodexMcpList,
} from './side-chat.js'

/**
 * A Codex side chat runs three Codex processes: `mcp list` to check what it would load, `app-server` to fork the
 * conversation, and the terminal that resumes the fork. All three get the same root flags, environment and folder, so
 * the one that is checked is the one that runs.
 */

const MCP_LIST_TIMEOUT_MS = 20_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** JSON-RPC "method not found" and "invalid params": what an older or newer app-server answers to a request it does not know. */
const UNSUPPORTED_RPC = new Set([-32601, -32602])

type CodexLaunch = Pick<AgentCliResolution, 'command' | 'prefixArgs'>

function describe(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0]!.slice(0, 300)
}

async function listMcpServers(resolution: CodexLaunch, rootArgs: readonly string[], cwd: string, env: NodeJS.ProcessEnv, execFile: ExecFileFn) {
  let stdout: string
  try {
    ({ stdout } = await execFile(resolution.command, [...resolution.prefixArgs, ...rootArgs, 'mcp', 'list', '--json'], {
      cwd, env, timeout: MCP_LIST_TIMEOUT_MS, windowsHide: true,
    }))
  } catch (error) {
    throw new Error(`Codex could not list its MCP servers for a side chat: ${describe(error)}`)
  }
  try {
    return parseCodexMcpList(stdout)
  } catch (error) {
    throw new Error(`Codex could not list its MCP servers for a side chat: ${describe(error)}`)
  }
}

/**
 * The root flags of every process of a Codex side chat: `configArgs` (the parent's model and effort), the read-only
 * restrictions, and every MCP server Codex would load turned off. Codex is asked again with all of them, and anything
 * still on refuses, since an override that did not apply would otherwise go unnoticed.
 */
export async function codexSideChatRootArgs(
  resolution: CodexLaunch,
  configArgs: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  execFile: ExecFileFn = defaultExecFile,
): Promise<string[]> {
  return codexWithoutMcp(resolution, [...configArgs, ...CODEX_SIDE_CHAT_ARGS], cwd, env, execFile)
}

/** Preserve the caller's explicit approval policy while disabling and verifying MCP for this exact launch. */
export async function codexWithoutMcp(
  resolution: CodexLaunch, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, execFile: ExecFileFn = defaultExecFile,
): Promise<string[]> {
  const base = [...args, ...codexBuiltInMcpOffArgs()]
  const listed = await listMcpServers(resolution, base, cwd, env, execFile)
  const others = listed.map((server) => server.name).filter((name) => !CODEX_BUILT_IN_MCP_SERVERS.includes(name))
  const rootArgs = [...base, ...codexMcpOffArgs(others)]
  assertCodexMcpOff(await listMcpServers(resolution, rootArgs, cwd, env, execFile))
  return rootArgs
}

export class CodexRpcError extends Error {
  constructor(readonly code: unknown, message: string) { super(message) }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

export type ReadJsonLines = typeof readJsonLines

export async function codexRequests(
  send: (message: object) => void, receive: () => Promise<Record<string, unknown>>, experimentalApi = false,
) {
  let next = 0
  const request = async (method: string, params: object): Promise<Record<string, unknown>> => {
    const id = ++next
    send({ id, method, params })
    for (;;) {
      const message = await receive()
      if (message.id !== id) continue
      if (message.error) {
        const error = record(message.error)
        throw new CodexRpcError(error.code, typeof error.message === 'string' ? error.message : 'request failed')
      }
      return record(message.result)
    }
  }
  await request('initialize', {
    clientInfo: { name: 'copilot_cli_desktop', title: 'Copilot CLI Desktop', version: '1.0.0' },
    ...(experimentalApi ? { capabilities: { experimentalApi } } : {}),
  })
  send({ method: 'initialized' })
  return request
}

/**
 * Forks the stored Codex conversation `sourceId` through a short-lived `codex app-server` started with the side chat's
 * root flags, and answers the fork's id, which Codex stores before it answers. The id comes from Codex itself, so no
 * other session in the same folder can be mistaken for the fork. `model` goes in the request: the app-server ignores a
 * root `--model`, and later resumes use the model the fork records.
 */
export async function forkCodexThread(
  resolution: AgentCliResolution,
  rootArgs: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  sourceId: string,
  model: string | undefined,
  exchange: ReadJsonLines = readJsonLines,
): Promise<string> {
  if (!UUID.test(sourceId)) throw new Error('Enter a full source session UUID')
  let childId: unknown
  try {
    childId = await exchange(resolution, [...rootArgs, 'app-server'], cwd, env, async (send, receive) => {
      const request = await codexRequests(send, receive)
      const result = await request('thread/fork', {
        threadId: sourceId, cwd, sandbox: 'read-only', approvalPolicy: 'never', excludeTurns: true, ...(model ? { model } : {}),
      })
      return record(result.thread).id
    })
  } catch (error) {
    if (error instanceof CodexRpcError && typeof error.code === 'number' && UNSUPPORTED_RPC.has(error.code)) {
      throw new Error('Update Codex CLI to use side chats: it cannot fork a session for one.')
    }
    throw new Error(`Codex could not fork the session: ${describe(error)}`)
  }
  if (typeof childId !== 'string' || !UUID.test(childId)) throw new Error('Update Codex CLI to use side chats: it did not say which session the fork is.')
  return childId
}
