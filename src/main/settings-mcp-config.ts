import { randomBytes } from 'node:crypto'
import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from './atomic-file.js'
import { windowsSystemDirectory, windowsSystemExecutable } from './resolve-copilot.js'
import { SETTINGS_MCP_SERVER_NAME, SETTINGS_TOOL_NAMES } from './settings-tools.js'

export const SETTINGS_TOKEN_ENV_VAR = 'COPILOT_DESKTOP_SETTINGS_TOKEN'

/**
 * Windows PowerShell stdio MCP shim fallback for Codex CLI when native HTTP MCP overrides are unavailable.
 * Relays JSON-RPC lines to this launch's authenticated `/settings/mcp` loopback route with no shell expansion.
 */
export const SETTINGS_MCP_PS = String.raw`$ErrorActionPreference = 'Stop'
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
  $path = [IO.Path]::Combine($PSScriptRoot, 'settings-control.json')
  while ($null -ne ($line = $reader.ReadLine())) {
    if (-not $line.Trim()) { continue }
    $control = [IO.File]::ReadAllText($path) | ConvertFrom-Json
    if ($control.pid -lt 1 -or $control.port -notmatch '^[0-9]{1,5}$' -or $control.port -lt 1 -or $control.port -gt 65535 -or $control.token -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid endpoint' }
    $client.DefaultRequestHeaders.Authorization = [Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $control.token)
    $content = [Net.Http.StringContent]::new($line, $utf8, 'application/json')
    $response = $client.PostAsync("http://127.0.0.1:$($control.port)/settings/mcp", $content).GetAwaiter().GetResult()
    try {
      if ($response.StatusCode -eq [Net.HttpStatusCode]::Accepted -or $response.StatusCode -eq [Net.HttpStatusCode]::NoContent) { continue }
      $body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
      if (!$response.IsSuccessStatusCode) { throw $(if ($body) { $body } else { 'Disconnected' }) }
      if ($body) { $writer.WriteLine($body) }
    } finally { $response.Dispose(); $content.Dispose() }
  }
} catch {
  [Console]::Error.WriteLine('Desktop settings MCP disconnected. Restart this session to reconnect.')
  exit 1
}
`

/**
 * macOS/Linux POSIX sh + curl stdio MCP shim fallback for Codex CLI (never assumes system Node or Electron runAsNode).
 */
export const SETTINGS_MCP_SH = String.raw`#!/bin/sh
set -eu
dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
state="$dir/settings-control.json"
command -v curl >/dev/null 2>&1 || { printf '%s\n' 'Desktop settings MCP needs curl.' >&2; exit 1; }
work=$(mktemp -d) || exit 1
trap 'rm -rf "$work"' EXIT
while IFS= read -r line; do
  [ -n "$line" ] || continue
  [ -r "$state" ] || { printf '%s\n' 'Desktop settings endpoint closed. Restart this session.' >&2; exit 1; }
  control=$(cat "$state")
  port=$(printf '%s' "$control" | sed -n 's/.*"port":\([0-9][0-9]*\).*/\1/p')
  token=$(printf '%s' "$control" | sed -n 's/.*"token":"\([a-f0-9]\{64\}\)".*/\1/p')
  [ -n "$port" ] && [ -n "$token" ] || { printf '%s\n' 'Invalid Desktop settings endpoint.' >&2; exit 1; }
  printf '%s' "$line" > "$work/body.json"
  {
    printf 'noproxy = "*"\nsilent\nshow-error\nmax-redirs = 0\nmax-time = 30\n'
    printf 'write-out = "\\n%%{http_code}"\n'
    printf 'header = "Authorization: Bearer %s"\n' "$token"
    printf 'header = "Content-Type: application/json"\n'
    printf 'url = "http://127.0.0.1:%s/settings/mcp"\n' "$port"
    printf 'data-binary = "@%s"\n' "$work/body.json"
  } > "$work/curl.cfg"
  chmod 600 "$work/curl.cfg"
  out=$(curl -K - < "$work/curl.cfg") || { printf '%s\n' 'Desktop settings MCP disconnected. Restart this session.' >&2; exit 1; }
  status=$(printf '%s\n' "$out" | tail -n 1)
  body=$(printf '%s\n' "$out" | sed '$d')
  if [ "$status" = 202 ] || [ "$status" = 204 ]; then continue; fi
  if [ "$status" != 200 ]; then
    if [ -n "$body" ]; then printf '%s\n' "$body" >&2; else printf '%s\n' "Desktop settings MCP error ($status)" >&2; fi
    exit 1
  fi
  [ -n "$body" ] && printf '%s\n' "$body"
done
`

/**
 * Windows PowerShell per-session shell helper for Local Antigravity CLI and Local Copilot CLI fallback.
 */
export const SETTINGS_HELPER_PS = String.raw`param(
  [Parameter(Position = 0)][string]$Command = 'get',
  [Parameter(Position = 1)][string]$Arg1 = '',
  [string]$Scope = '',
  [string]$Json = '',
  [switch]$Catalog,
  [switch]$Models,
  [switch]$AllWorkspaces
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8
[Console]::InputEncoding = $utf8
$OutputEncoding = $utf8
function Fail([string]$Message) { [Console]::Error.WriteLine($Message); exit 1 }
$state = $env:COPILOT_DESKTOP_SETTINGS_STATE
if (-not $state -or -not (Test-Path -LiteralPath $state)) {
  Fail 'Desktop settings connection is missing. Open a new interactive session in Copilot CLI Desktop.'
}
$control = Get-Content -LiteralPath $state -Raw | ConvertFrom-Json
if ($control.pid -lt 1 -or $control.port -notmatch '^[0-9]{1,5}$' -or $control.port -lt 1 -or $control.port -gt 65535 -or $control.token -cnotmatch '^[a-f0-9]{64}$') {
  Fail 'Desktop settings state is stale or invalid. Restart this session.'
}
if ($Json) {
  $payloadText = $Json
} else {
  $payload = @{}
  switch ($Command) {
    'get' {
      $payload.action = 'get'
      $effectiveScope = if ($Scope) { $Scope } elseif ($Arg1) { $Arg1 } else { 'all' }
      $payload.scope = $effectiveScope
      if ($Catalog) { $payload.includeCatalog = $true }
      if ($Models) { $payload.includeModels = $true }
      if ($AllWorkspaces) { $payload.includeAllWorkspaces = $true }
    }
    'search' {
      if (-not $Arg1) { Fail 'Usage: settings.ps1 search "<query>" [-Scope <scope>]' }
      $payload.action = 'search'
      $payload.query = $Arg1
      if ($Scope) { $payload.scope = $Scope }
    }
    'open' {
      $payload.action = 'open'
      if ($Arg1) { $payload.query = $Arg1 }
    }
    'json' {
      $payloadText = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8).ReadToEnd()
    }
    default {
      Fail 'Usage: settings.ps1 get [scope] [-Catalog] [-Models] [-AllWorkspaces] | search "<query>" [-Scope <scope>] | open [key-or-query] | -Json "<json>"'
    }
  }
  if (-not $payloadText) { $payloadText = ($payload | ConvertTo-Json -Compress -Depth 8) }
}
Add-Type -AssemblyName System.Net.Http
$handler = [Net.Http.HttpClientHandler]::new()
$handler.UseProxy = $false
$handler.AllowAutoRedirect = $false
$client = [Net.Http.HttpClient]::new($handler)
$client.Timeout = [TimeSpan]::FromSeconds(30)
$client.DefaultRequestHeaders.Authorization = [Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $control.token)
$content = [Net.Http.StringContent]::new($payloadText, $utf8, 'application/json')
try {
  $response = $client.PostAsync("http://127.0.0.1:$($control.port)/settings", $content).GetAwaiter().GetResult()
  try {
    $body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    if (-not $response.IsSuccessStatusCode) {
      try { $err = ($body | ConvertFrom-Json).message } catch { $err = $null }
      Fail $(if ($err) { $err } elseif ($body) { $body } else { "Desktop settings failed with HTTP $([int]$response.StatusCode)." })
    }
    Write-Output $body
  } finally { $response.Dispose() }
} finally { $content.Dispose(); $client.Dispose() }
`

/**
 * macOS/Linux POSIX sh + curl per-session shell helper for Local Antigravity CLI and Local Copilot CLI fallback.
 */
export const SETTINGS_HELPER_SH = String.raw`#!/bin/sh
set -e
fail() { printf '%s\n' "$1" >&2; exit 1; }
quote() { printf '%s' "$1" | awk 'BEGIN { ORS = "" } { gsub(/\\/, "&&"); gsub(/"/, "\\\""); gsub(/\r/, "\\r"); gsub(/\t/, "\\t"); if (NR > 1) print "\\n"; print }'; }
command -v curl >/dev/null 2>&1 || fail 'Desktop settings helper needs curl.'
state=$COPILOT_DESKTOP_SETTINGS_STATE
[ -n "$state" ] && [ -r "$state" ] || fail 'Desktop settings connection is missing. Open a new interactive session in Copilot CLI Desktop.'
control=$(cat "$state")
port=$(printf '%s' "$control" | sed -n 's/.*"port":\([0-9][0-9]*\).*/\1/p')
token=$(printf '%s' "$control" | sed -n 's/.*"token":"\([a-f0-9]\{64\}\)".*/\1/p')
[ -n "$port" ] && [ -n "$token" ] || fail 'Desktop settings state is stale or invalid. Restart this session.'
cmd=get
if [ $# -gt 0 ]; then cmd=$1; shift; fi
work=$(mktemp -d) || fail 'Could not create temporary folder.'
trap 'rm -rf "$work"' EXIT
case "$cmd" in
  get)
    scope=all
    if [ $# -ge 1 ]; then scope=$1; fi
    printf '{"action":"get","scope":"%s"}' "$(quote "$scope")" > "$work/body.json"
    ;;
  search)
    [ $# -ge 1 ] || fail 'Usage: settings.sh search "<query>" [scope]'
    if [ $# -ge 2 ]; then
      printf '{"action":"search","query":"%s","scope":"%s"}' "$(quote "$1")" "$(quote "$2")" > "$work/body.json"
    else
      printf '{"action":"search","query":"%s"}' "$(quote "$1")" > "$work/body.json"
    fi
    ;;
  open)
    if [ $# -ge 1 ]; then
      printf '{"action":"open","query":"%s"}' "$(quote "$1")" > "$work/body.json"
    else
      printf '{"action":"open"}' > "$work/body.json"
    fi
    ;;
  json)
    cat > "$work/body.json"
    ;;
  *)
    fail 'Usage: settings.sh get [scope] | search "<query>" [scope] | open [key-or-query] | json (stdin)'
    ;;
esac
{
  printf 'noproxy = "*"\nsilent\nshow-error\nmax-redirs = 0\nmax-time = 30\n'
  printf 'write-out = "\\n%%{http_code}"\n'
  printf 'header = "Authorization: Bearer %s"\n' "$token"
  printf 'header = "Content-Type: application/json"\n'
  printf 'url = "http://127.0.0.1:%s/settings"\n' "$port"
  printf 'data-binary = "@%s"\n' "$work/body.json"
} > "$work/curl.cfg"
chmod 600 "$work/curl.cfg"
out=$(curl -K - < "$work/curl.cfg") || fail 'Desktop did not answer. Restart this session to reconnect.'
status=$(printf '%s\n' "$out" | tail -n 1)
body=$(printf '%s\n' "$out" | sed '$d')
if [ "$status" != 200 ]; then
  msg=$(printf '%s' "$body" | sed -n 's/^.*"message":"\(.*\)"}$/\1/p' | sed 's/\\"/"/g')
  [ -n "$msg" ] || msg="Desktop settings failed with HTTP $status."
  fail "$msg"
fi
printf '%s\n' "$body"
`

export function settingsHelperGuide(platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    const cmd = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:COPILOT_DESKTOP_SETTINGS_HELPER"'
    return `# Copilot CLI Desktop Settings Helper (Windows)

Read and open Copilot CLI Desktop settings for this interactive session:
- Search settings: \`${cmd} search "<query>"\` (optional \`-Scope global|workspaceDefaults|workspace|tieredReview|provider|all\`)
- Read current settings: \`${cmd} get [scope]\` (optional \`-Catalog\`, \`-Models\`, \`-AllWorkspaces\`)
- Read with JSON request on stdin: \`'{"action":"get","scope":"global","keys":["app.notifications"],"includeCatalog":true}' | ${cmd} json\`
- Open Settings window filtered to a key or query: \`${cmd} open "<key-or-query>"\`

Never read or edit \`desktop.json\` directly. If the helper reports that the conversation changed, ask the user to restart this session.
`
  }
  return `# Copilot CLI Desktop Settings Helper (POSIX / WSL)

Read and open Copilot CLI Desktop settings for this interactive session:
- Search settings: \`sh "$COPILOT_DESKTOP_SETTINGS_HELPER" search "<query>" [scope]\`
- Read current settings: \`sh "$COPILOT_DESKTOP_SETTINGS_HELPER" get [scope]\`
- Read with JSON request on stdin: \`printf '%s' '{"action":"get","scope":"global","includeCatalog":true,"includeModels":false}' | sh "$COPILOT_DESKTOP_SETTINGS_HELPER" json\`
- Open Settings window filtered to a key or query: \`sh "$COPILOT_DESKTOP_SETTINGS_HELPER" open "<key-or-query>"\`

Scopes: \`all\`, \`global\`, \`workspaceDefaults\`, \`workspace\`, \`tieredReview\`, \`provider\`.
Never read or edit \`desktop.json\` directly. If the helper reports that the conversation changed, ask the user to restart this session.
`
}

export function settingsCopilotFallbackInstructions(platform: NodeJS.Platform): string {
  const cmd = platform === 'win32'
    ? 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:COPILOT_DESKTOP_SETTINGS_HELPER"'
    : 'sh "$COPILOT_DESKTOP_SETTINGS_HELPER"'
  return `---
applyTo: "**"
---
When the user asks to find, read, or open Copilot CLI Desktop settings, use the Desktop settings helper (\`${cmd} search "<query>"\`, \`${cmd} get [scope]\`, \`${cmd} open "<key-or-query>"\`; see \`$COPILOT_DESKTOP_SETTINGS_GUIDE\`). Never read \`desktop.json\` directly.
`
}

async function writePrivateFile(filePath: string, content: string, mode = 0o600): Promise<void> {
  await writeFileAtomic(filePath, content)
  if (process.platform !== 'win32') await chmod(filePath, mode).catch(() => {})
}

/**
 * Writes a private 0600 Claude Code `--mcp-config` file with fixed server name `copilot-desktop-settings`.
 */
export async function writeClaudeSettingsMcpConfig(directory: string, port: number, token: string): Promise<string[]> {
  const filePath = join(directory, 'settings-mcp.json')
  const config = {
    mcpServers: {
      [SETTINGS_MCP_SERVER_NAME]: {
        type: 'http',
        url: `http://127.0.0.1:${port}/settings/mcp`,
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    },
  }
  await writePrivateFile(filePath, JSON.stringify(config, null, 2) + '\n', 0o600)
  return ['--mcp-config', filePath]
}

/**
 * Writes a private 0600 Copilot CLI `--additional-mcp-config=@<path>` file with fixed server name `copilot-desktop-settings`.
 */
export async function writeCopilotSettingsMcpConfig(directory: string, port: number, token: string): Promise<string[]> {
  const filePath = join(directory, 'copilot-settings-mcp.json')
  const config = {
    mcpServers: {
      [SETTINGS_MCP_SERVER_NAME]: {
        type: 'http',
        url: `http://127.0.0.1:${port}/settings/mcp`,
        headers: {
          Authorization: `Bearer ${token}`,
        },
        tools: ['*'],
      },
    },
  }
  await writePrivateFile(filePath, JSON.stringify(config, null, 2) + '\n', 0o600)
  return [`--additional-mcp-config=@${filePath}`]
}

export interface PreparedCodexSettingsMcp {
  args: string[]
  env: NodeJS.ProcessEnv
  transport: 'http' | 'stdio' | 'none'
}

/**
 * Configures Codex CLI Local settings MCP via `-c` overrides (randomized server name so it never collides with user config).
 * Prefers native Streamable HTTP with `bearer_token_env_var`; falls back to a dedicated stdio shim if refused.
 */
export async function prepareCodexSettingsMcp(
  directory: string,
  port: number,
  token: string,
  acceptsHttp: (args: string[], server: string, url: string, bearerTokenEnvVar: string, tools: readonly string[]) => Promise<boolean>,
  acceptsStdio: (args: string[], server: string) => Promise<boolean>,
  platform: NodeJS.Platform = process.platform,
): Promise<PreparedCodexSettingsMcp> {
  const httpServer = 'desktop-settings-' + randomBytes(10).toString('hex')
  const url = `http://127.0.0.1:${port}/settings/mcp`
  const httpArgs = [
    '-c', `mcp_servers.${httpServer}.url=${JSON.stringify(url)}`,
    '-c', `mcp_servers.${httpServer}.bearer_token_env_var=${JSON.stringify(SETTINGS_TOKEN_ENV_VAR)}`,
  ]
  if (await acceptsHttp(httpArgs, httpServer, url, SETTINGS_TOKEN_ENV_VAR, SETTINGS_TOOL_NAMES)) {
    return {
      args: httpArgs,
      env: { [SETTINGS_TOKEN_ENV_VAR]: token },
      transport: 'http',
    }
  }

  const stdioServer = 'desktop-settings-' + randomBytes(10).toString('hex')
  let stdioArgs: string[]
  if (platform === 'win32') {
    const script = join(directory, 'settings-mcp.ps1')
    await writePrivateFile(script, SETTINGS_MCP_PS, 0o600)
    const config = {
      command: windowsSystemExecutable('WindowsPowerShell\\v1.0\\powershell.exe'),
      cwd: windowsSystemDirectory(),
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
    }
    stdioArgs = Object.entries(config).flatMap(([key, value]) => ['-c', `mcp_servers.${stdioServer}.${key}=${JSON.stringify(value)}`])
  } else {
    const script = join(directory, 'settings-mcp.sh')
    await writePrivateFile(script, SETTINGS_MCP_SH, 0o700)
    const config = {
      command: '/bin/sh',
      args: [script],
    }
    stdioArgs = Object.entries(config).flatMap(([key, value]) => ['-c', `mcp_servers.${stdioServer}.${key}=${JSON.stringify(value)}`])
  }
  if (await acceptsStdio(stdioArgs, stdioServer)) {
    return { args: stdioArgs, env: {}, transport: 'stdio' }
  }
  return { args: [], env: {}, transport: 'none' }
}

export interface PreparedSettingsShellHelper {
  helper: string
  state: string
  guide: string
  env: NodeJS.ProcessEnv
}

/**
 * Writes the private per-session shell helper and guide for Local Antigravity CLI and Local Copilot fallback.
 */
export async function prepareSettingsShellHelper(
  directory: string,
  statePath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<PreparedSettingsShellHelper> {
  const helper = join(directory, platform === 'win32' ? 'settings.ps1' : 'settings.sh')
  const guide = join(directory, 'settings.md')
  await writePrivateFile(
    helper,
    platform === 'win32' ? SETTINGS_HELPER_PS : SETTINGS_HELPER_SH,
    platform === 'win32' ? 0o600 : 0o700,
  )
  await writePrivateFile(guide, settingsHelperGuide(platform), 0o600)
  return {
    helper,
    state: statePath,
    guide,
    env: {
      COPILOT_DESKTOP_SETTINGS_HELPER: helper,
      COPILOT_DESKTOP_SETTINGS_STATE: statePath,
      COPILOT_DESKTOP_SETTINGS_GUIDE: guide,
    },
  }
}
