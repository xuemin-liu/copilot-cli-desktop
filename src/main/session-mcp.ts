// The small part of MCP that a session's stdio tool server speaks. Shared by the Windows relay and the Linux helper.

export type McpContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

export interface McpTool {
  name: string
  description: string
  inputSchema: object
  /** A client such as Codex takes a missing `destructiveHint` or `openWorldHint` for true, and then asks the person or refuses. */
  annotations?: { readOnlyHint: boolean; destructiveHint?: boolean; openWorldHint?: boolean }
}

export interface McpServer {
  name: string
  tools: readonly McpTool[]
  /** Undefined means that the arguments do not fit the tool: nothing ran. */
  call(name: string, args: Record<string, unknown>): Promise<McpContent[]> | undefined
}

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Discovery must work before consent. Only tools/call can reach the live session's authorization check. */
export async function mcpResponse(message: unknown, server: McpServer) {
  if (!record(message) || message.jsonrpc !== '2.0' || !('id' in message)) return
  const { id, method, params } = message
  const result = (result: unknown) => ({ jsonrpc: '2.0', id, result })
  const error = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })
  if (method === 'initialize') {
    const version = record(params) ? params.protocolVersion : null
    return result({
      protocolVersion: version === '2025-11-25' || version === '2025-03-26' || version === '2024-11-05' ? version : '2025-06-18',
      capabilities: { tools: {} }, serverInfo: { name: server.name, version: '1' },
    })
  }
  if (method === 'ping') return result({})
  if (method === 'tools/list') return result({ tools: server.tools })
  if (method !== 'tools/call') return error(-32601, 'Method not found')
  const tool = record(params) && server.tools.find(entry => entry.name === params.name)
  if (!tool || !record(params)) return error(-32602, 'Unknown tool')
  const work = record(params.arguments) ? server.call(tool.name, params.arguments) : undefined
  if (!work) return error(-32602, `Invalid ${tool.name} arguments`)
  try { return result({ content: await work }) }
  catch (cause) {
    return result({ isError: true, content: [{ type: 'text', text: cause instanceof Error ? cause.message : 'Request failed' }] })
  }
}

const TERMINAL_ACTIONS = ['list', 'read', 'write', 'interrupt']
const terminalProperties = {
  action: { type: 'string', enum: TERMINAL_ACTIONS },
  id: { type: 'string', description: 'Pane ID from list, required except for list.' },
  text: { type: 'string', description: 'Exact input for write.' },
  cursor: { type: 'integer', minimum: 0, description: 'Previous read cursor.' },
  generation: { type: 'string', description: 'Previous read generation.' },
}

export function terminalTool(description: string): McpTool {
  return {
    name: 'session_terminal', description,
    inputSchema: { type: 'object', required: ['action'], additionalProperties: false, properties: terminalProperties },
  }
}

export function validTerminalArguments(args: Record<string, unknown>): boolean {
  const { action, id, text, cursor, generation } = args
  return typeof action === 'string' && TERMINAL_ACTIONS.includes(action)
    && Object.keys(args).every(key => Object.hasOwn(terminalProperties, key))
    && (action === 'list' ? id === undefined : typeof id === 'string' && id.length > 0)
    && (action === 'write' ? typeof text === 'string' : text === undefined)
    && (cursor === undefined || (action === 'read' && typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor >= 0))
    && (generation === undefined || (action === 'read' && typeof generation === 'string'))
}
