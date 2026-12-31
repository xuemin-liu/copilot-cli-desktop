// Test conversations must be readable by the interactive CLI as well as by RPC.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import { delimiter, join } from 'node:path'
import { detachedGroup, killProcessTree } from '../src/main/process-tree.js'
import { resolveCopilotBinary, withCopilotPathAdditions } from '../src/main/resolve-copilot.js'
import type { CopilotResolution } from '../src/main/types.js'

export async function listenForCheck(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing model server address')
  return `http://127.0.0.1:${address.port}/v1`
}

export function closeCheckServer(server: Server): Promise<void> {
  return new Promise(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })
}

// Keep the system paths and display connection. Do not inherit accounts, providers,
// proxy settings, CLI hooks or other Desktop sessions, including mixed-case keys.
export async function checkEnvironment(directory: string, baseUrl: string, model: string, source = process.env): Promise<NodeJS.ProcessEnv> {
  const keep = new Set([
    'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'SYSTEMDRIVE', 'PROGRAMDATA',
    'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
    'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'COLORTERM', 'SHELL', 'TZ',
    'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'DBUS_SESSION_BUS_ADDRESS',
    'NO_AT_BRIDGE', 'ELECTRON_DISABLE_SANDBOX', 'CI',
  ])
  const env = Object.fromEntries(Object.entries(source).filter(([key]) => keep.has(key.toUpperCase())))
  // Keep the npm and GitHub CLI executable locations when redirecting both AppData folders.
  if (process.platform === 'win32') {
    const path = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'Path'
    const directories = [
      env[path],
      source.APPDATA && join(source.APPDATA, 'npm'),
      source.LOCALAPPDATA && join(source.LOCALAPPDATA, 'GitHub CLI', 'copilot'),
    ].filter(Boolean)
    if (directories.length) env[path] = directories.join(delimiter)
  }
  const home = join(directory, 'home')
  const paths = {
    HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'),
    GH_CONFIG_DIR: join(home, 'gh'), COPILOT_HOME: join(directory, 'copilot'), COPILOT_DESKTOP_CLI_HOME: join(directory, 'controller'),
  }
  for (const path of new Set(Object.values(paths))) await mkdir(path, { recursive: true })
  return {
    ...env, ...paths, NO_PROXY: '127.0.0.1,localhost', COPILOT_PROVIDER_TYPE: 'openai', COPILOT_PROVIDER_BASE_URL: baseUrl,
    COPILOT_MODEL: model, OPENAI_API_KEY: 'local-check-only', COPILOT_OFFLINE: 'true', COPILOT_DISABLE_KEYTAR: '1',
    COPILOT_AUTO_UPDATE: 'false', COPILOT_TELEMETRY_DISABLED: 'true', COPILOT_PLUGIN_DIR_ONLY: 'true',
  }
}

export async function checkCli(env: NodeJS.ProcessEnv): Promise<CopilotResolution> {
  const resolution = await resolveCopilotBinary(env)
  if (!resolution.version) throw new Error('Install Copilot CLI before running this check')
  return resolution
}

export async function runCheckProcess(file: string, args: string[], env: NodeJS.ProcessEnv, cwd: string,
  label: string, timeoutMs: number, showOutput = false): Promise<void> {
  // npm installations can start the native binary through a Node loader.
  const start = () => spawn(file, args, {
    cwd, env, shell: false, windowsHide: true, detached: detachedGroup(),
    stdio: showOutput ? ['ignore', 'inherit', 'inherit'] : 'ignore',
  })
  let child
  try { child = start() } catch { throw new Error(`${label} could not start`) }
  const deadline = AbortSignal.timeout(timeoutMs)
  let result
  try {
    result = await once(child, 'close', { signal: deadline })
  } catch {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      await killProcessTree(child.pid)
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
        await once(child, 'close', { signal: AbortSignal.timeout(5_000) }).catch(() => {})
      }
    }
    throw new Error(`${label} ${deadline.aborted ? 'timed out' : 'could not start'}`)
  }
  const [code, signal] = result
  if (code !== 0) throw new Error(`${label} ${signal ? 'stopped by ' + signal : 'exited with code ' + code}`)
}

export async function seedConversation(resolution: CopilotResolution, env: NodeJS.ProcessEnv, cwd: string,
  sessionId: string, prompt: string, answer: string, timeoutMs = 60_000): Promise<string> {
  await runCheckProcess(resolution.command, [
    ...resolution.prefixArgs, '--session-id', sessionId, '--no-auto-update', '--available-tools=desktop_no_tools',
    '--no-custom-instructions', '--no-ask-user', '--disable-builtin-mcps', '--silent', '-p', prompt,
  ], withCopilotPathAdditions(env, resolution.pathAdditions), cwd, 'Conversation setup', timeoutMs)

  // Read after exit so the original snapshot includes the final shutdown records.
  let history: string
  let events
  try {
    history = await readFile(join(env.COPILOT_HOME!, 'session-state', sessionId, 'events.jsonl'), 'utf8')
    events = history.trim().split('\n').map(line => JSON.parse(line))
  } catch {
    throw new Error('Conversation setup did not save readable history')
  }
  if (events.find(event => event?.type === 'session.start')?.data?.sessionId !== sessionId) {
    throw new Error('Conversation setup saved a different session')
  }
  if (!events.some(event => event?.type === 'assistant.message' && event.data?.content === answer)) {
    throw new Error('Conversation setup did not save the expected assistant reply')
  }
  return history
}
