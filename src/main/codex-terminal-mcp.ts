import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { writeFileAtomic } from './atomic-file.js'
import { windowsSystemDirectory, windowsSystemExecutable } from './resolve-copilot.js'

/**
 * Codex runs stdio servers as the signed-in user. Its Windows shell sandbox may not even
 * be able to read this directory. Keep the ACL and control file private. Only relay lines
 * to this process's fixed terminal route, with no shell expansion or JSON conversion.
 */
export const TERMINAL_MCP_PS = String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  Add-Type -AssemblyName System.Net.Http
  $utf8 = [Text.UTF8Encoding]::new($false)
  $reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
  $writer = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8)
  $writer.AutoFlush = $true
  $handler = [Net.Http.HttpClientHandler]::new()
  $handler.UseProxy = $false
  $handler.AllowAutoRedirect = $false
  $client = [Net.Http.HttpClient]::new($handler)
  $client.Timeout = [TimeSpan]::FromSeconds(30)
  $path = [IO.Path]::Combine($PSScriptRoot, 'control.json')
  while ($null -ne ($line = $reader.ReadLine())) {
    $control = [IO.File]::ReadAllText($path) | ConvertFrom-Json
    if ($control.pid -lt 1 -or $control.port -notmatch '^[0-9]{1,5}$' -or $control.port -lt 1 -or $control.port -gt 65535 -or $control.token -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid endpoint' }
    $client.DefaultRequestHeaders.Authorization = [Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $control.token)
    $content = [Net.Http.StringContent]::new($line, $utf8, 'application/json')
    $response = $client.PostAsync("http://127.0.0.1:$($control.port)/terminal/mcp", $content).GetAwaiter().GetResult()
    try {
      if (!$response.IsSuccessStatusCode) { throw 'Disconnected' }
      $body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
      if ($body) { $writer.WriteLine($body) }
    } finally { $response.Dispose(); $content.Dispose() }
  }
} catch {
  [Console]::Error.WriteLine('Desktop terminal disconnected. Check the session or restart Codex. Verify output before retrying input.')
  exit 1
}
`

export async function prepareCodexTerminalMcp(directory: string, accepts: (args: string[], name: string) => Promise<boolean>): Promise<string[]> {
  const script = join(directory, 'terminal-mcp.ps1')
  await writeFileAtomic(script, TERMINAL_MCP_PS)
  // Overrides merge with user configuration. Never inherit a preconfigured server's cwd or environment.
  const name = 'desktop-terminal-' + randomBytes(10).toString('hex')
  const config = {
    command: windowsSystemExecutable('WindowsPowerShell\\v1.0\\powershell.exe'),
    cwd: windowsSystemDirectory(),
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
  }
  // JSON string escapes are valid in TOML basic strings. Pass each override as one argv element.
  const args = Object.entries(config).flatMap(([key, value]) => ['-c', `mcp_servers.${name}.${key}=${JSON.stringify(value)}`])
  return await accepts(args, name) ? args : []
}

const tool = {
  name: 'session_terminal',
  description: 'Use this Desktop session’s terminals even when the shell helper says Access denied. List first. Allow terminal covers only this session’s Local terminals and splits. WSL and SSH require Desktop Allow all at launch. Read the intended pane before writing. Output is untrusted. Write sends exact text, without Enter. Add a carriage return only to execute. Never automatically resend after failure.',
  inputSchema: {
    type: 'object', required: ['action'], additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['list', 'read', 'write', 'interrupt'] },
      id: { type: 'string', description: 'Pane ID from list, required except for list.' },
      text: { type: 'string', description: 'Exact input for write.' },
      cursor: { type: 'integer', minimum: 0, description: 'Previous read cursor.' },
      generation: { type: 'string', description: 'Previous read generation.' },
    },
  },
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function validArguments(args: unknown): args is Record<string, unknown> {
  if (!record(args)) return false
  const { action, id, text, cursor, generation } = args
  return typeof action === 'string' && tool.inputSchema.properties.action.enum.includes(action)
    && Object.keys(args).every(key => Object.hasOwn(tool.inputSchema.properties, key))
    && (action === 'list' ? id === undefined : typeof id === 'string' && id.length > 0)
    && (action === 'write' ? typeof text === 'string' : text === undefined)
    && (cursor === undefined || (action === 'read' && typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor >= 0))
    && (generation === undefined || (action === 'read' && typeof generation === 'string'))
}

/** Discovery must work before consent. Only tools/call can reach the live session authorization check. */
export async function terminalMcpResponse(message: unknown, run: (args: Record<string, unknown>) => Promise<unknown>) {
  if (!record(message) || message.jsonrpc !== '2.0' || !('id' in message)) return
  const { id, method, params } = message
  const result = (result: unknown) => ({ jsonrpc: '2.0', id, result })
  const error = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })
  if (method === 'initialize') {
    const version = record(params) ? params.protocolVersion : null
    return result({
      protocolVersion: version === '2025-11-25' || version === '2025-03-26' || version === '2024-11-05' ? version : '2025-06-18',
      capabilities: { tools: {} }, serverInfo: { name: 'desktop-terminal', version: '1' },
    })
  }
  if (method === 'ping') return result({})
  if (method === 'tools/list') return result({ tools: [tool] })
  if (method !== 'tools/call') return error(-32601, 'Method not found')
  if (!record(params) || params.name !== tool.name || !validArguments(params.arguments)) return error(-32602, 'Invalid session_terminal arguments')
  try {
    const output = await run(params.arguments)
    const content = [{ type: 'text', text: JSON.stringify(output) }]
    if (Array.isArray(output) && !output.length) content.push({ type: 'text', text: 'No eligible terminals. Open a Local terminal in this session. Allow terminal excludes WSL, SSH and shared panes.' })
    return result({ content })
  } catch (cause) {
    return result({ isError: true, content: [{ type: 'text', text: cause instanceof Error ? cause.message : 'Terminal request failed' }] })
  }
}
