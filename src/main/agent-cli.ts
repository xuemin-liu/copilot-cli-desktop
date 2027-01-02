import { constants, existsSync } from 'node:fs'
import { access, open, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, isAbsolute, join, win32 } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { OTHER_CLI_CACHE_MS } from './agent-cli-cache.js'
import {
  claudeFamilyOverride, claudeProviderInUse, claudeSeparatesUltracode, NO_CLAUDE_SELECTION, otherCliReasoningEfforts, resumeOtherCliConfig,
  type ClaudeSessionSelection, type PerCliConfig,
} from './agent-cli-settings.js'
import { codexRolloutMeta, isCodexUserThread } from './codex-rollout.js'
import { samePath } from './host-path.js'
import { findPosixExecutable } from './posix-executables.js'
import {
  defaultExecFile, resolveWindowsCommand, tryVersion, unwrapNpmShim, withCopilotPathAdditions,
  windowsSystemDirectory, windowsSystemExecutable,
  type ExecFileFn, type NpmCliPackage, type ReadTextFileFn,
} from './resolve-copilot.js'
import { sessionCliLabel, type OtherCli } from './session-cli.js'

/**
 * Session tabs for CLIs other than Copilot run the CLI's own terminal UI in the project folder.
 * Each CLI keeps its own sign-in, settings and approvals.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const CLI_INSTALLATIONS: Record<OtherCli, { bin: string; npmPackage?: string }> = {
  claude: { bin: 'claude', npmPackage: '@anthropic-ai/claude-code' },
  codex: { bin: 'codex', npmPackage: '@openai/codex' },
  antigravity: { bin: 'agy' },
}

export interface AgentCliResolution {
  cli: OtherCli
  command: string
  prefixArgs: string[]
  resolvedPath: string | null
  version: string | null
  error: string | null
  /** The executable lookup or verification could not be completed. */
  probeFailed?: true
  pathAdditions?: string[]
}

export interface AgentCliResolveDeps {
  env?: NodeJS.ProcessEnv
  execFile?: ExecFileFn
  platform?: NodeJS.Platform
  pathExists?: (path: string) => boolean
  readTextFile?: ReadTextFileFn
  findExecutable?: (name: string, env: NodeJS.ProcessEnv) => Promise<string | null>
  /** Skip the short-lived memo of the Windows Store package lookup (used on fresh launch checks). */
  fresh?: boolean
  /** Clock for the Windows Store package lookup memo. */
  now?: () => number
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message.split(/\r?\n/, 1)[0]! : String(error)
}

/** How to get the CLI, for the message shown when it was not found. */
export function agentCliInstallHint(cli: OtherCli): string {
  const { bin, npmPackage } = CLI_INSTALLATIONS[cli]
  if (!npmPackage) return 'Install agy from https://antigravity.google/docs/getting-started?tab=cli, then try again.'
  return `Install it with \`npm install -g ${npmPackage}\`, make sure a terminal finds \`${bin}\`, then try again.`
}

const WINDOWS_APP_LOOKUP_TIMEOUT_MS = 8_000
const windowsCodexAppCache = new WeakMap<ExecFileFn, { at: number; systemDir: string; promise: Promise<string[]> }>()

/**
 * The OpenAI Codex Windows Store app bundles `codex.exe` inside its package without putting it on PATH.
 * Query its install location via System32 PowerShell from a trusted CWD so the workspace is never searched.
 * Keep the lookup (including an empty result) for `OTHER_CLI_CACHE_MS` across routine checks so a machine
 * without Codex does not spawn PowerShell on every window focus; fresh launch lookups bypass and replace it.
 */
function findWindowsCodexAppExecutables(
  env: NodeJS.ProcessEnv,
  execFileFn: ExecFileFn,
  fresh: boolean,
  now: () => number,
): Promise<string[]> {
  const systemDir = windowsSystemDirectory(env)
  const systemDirKey = systemDir.toLowerCase()
  const kept = windowsCodexAppCache.get(execFileFn)
  if (!fresh && kept && kept.systemDir === systemDirKey && now() - kept.at < OTHER_CLI_CACHE_MS) {
    return kept.promise
  }
  const promise = execFileFn(
    windowsSystemExecutable('WindowsPowerShell\\v1.0\\powershell.exe', env),
    ['-NoProfile', '-NonInteractive', '-Command', '(Get-AppxPackage OpenAI.Codex).InstallLocation'],
    { env, cwd: systemDir, timeout: WINDOWS_APP_LOOKUP_TIMEOUT_MS, windowsHide: true },
  )
    .then(({ stdout }) => stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => win32.isAbsolute(line))
      .map((location) => win32.join(location, 'app', 'resources', 'codex.exe')))
    .catch(() => [])
  windowsCodexAppCache.set(execFileFn, { at: now(), systemDir: systemDirKey, promise })
  return promise
}

/** Find the CLI without ever invoking a command shell: an executable on PATH, or a verified npm shim's target. */
export async function resolveAgentCli(cli: OtherCli, deps: AgentCliResolveDeps = {}): Promise<AgentCliResolution> {
  const env = deps.env ?? process.env
  const platform = deps.platform ?? process.platform
  const pathExists = deps.pathExists ?? existsSync
  const readTextFile = deps.readTextFile ?? ((path: string) => readFile(path, 'utf8'))
  const findExecutable = deps.findExecutable ?? findPosixExecutable
  const execFileFn = deps.execFile ?? defaultExecFile
  const fresh = deps.fresh ?? false
  const now = deps.now ?? Date.now
  const { bin, npmPackage } = CLI_INSTALLATIONS[cli]
  const cliPackage: NpmCliPackage | null = npmPackage ? { name: npmPackage, bin } : null
  const attempts: string[] = []

  const probe = async (launch: Pick<AgentCliResolution, 'command' | 'prefixArgs' | 'resolvedPath' | 'pathAdditions'>): Promise<AgentCliResolution | null> => {
    const result = await tryVersion(launch.command, [...launch.prefixArgs, '--version'], withCopilotPathAdditions(env, launch.pathAdditions), execFileFn)
    if (result.ok) return { cli, ...launch, version: result.version ?? 'unknown', error: null }
    attempts.push(`${launch.resolvedPath ?? launch.command}: ${describe(result.error)}`)
    return null
  }

  if (platform === 'win32') {
    const located = await resolveWindowsCommand(bin, env, execFileFn)
    if (located.lookupFailed) attempts.push(`PATH lookup failed: ${describe(located.error)}`)
    const candidates = [
      ...located.paths.filter((path) => cliPackage || /\.exe$/i.test(path)),
      // The native installers' default folders may be absent from the desktop's PATH.
      ...(cli === 'claude' && env.USERPROFILE ? [win32.join(env.USERPROFILE, '.local', 'bin', 'claude.exe')] : []),
      ...(cli === 'antigravity' && env.LOCALAPPDATA && win32.isAbsolute(env.LOCALAPPDATA)
        ? [win32.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe')] : []),
      ...(cliPackage && env.APPDATA ? [win32.join(env.APPDATA, 'npm', `${bin}.cmd`)] : []),
    ]
    const seen = new Set<string>()
    const tryCandidate = async (path: string, fromWhere: boolean): Promise<AgentCliResolution | null> => {
      const key = path.toLowerCase()
      if (seen.has(key) || (!fromWhere && !pathExists(path))) return null
      seen.add(key)
      const launch = key.endsWith('.exe')
        ? { command: path, prefixArgs: [], resolvedPath: path, pathAdditions: [] }
        : cliPackage && await unwrapNpmShim(path, cliPackage, env, execFileFn, pathExists, readTextFile)
      if (!launch) { attempts.push(`${path}: package-manager shim target could not be verified`); return null }
      return probe(launch)
    }
    for (const path of candidates) {
      const found = await tryCandidate(path, located.paths.includes(path))
      if (found) return found
    }
    if (cli === 'codex') {
      for (const path of await findWindowsCodexAppExecutables(env, execFileFn, fresh, now)) {
        const found = await tryCandidate(path, false)
        if (found) return found
      }
    }
  } else {
    const searchEnv = cli === 'antigravity'
      ? { ...env, PATH: [env.PATH, join(env.HOME || homedir(), '.local', 'bin')].filter(Boolean).join(delimiter) }
      : env
    const located = await findExecutable(bin, searchEnv)
    if (located) {
      const found = await probe({ command: located, prefixArgs: [], resolvedPath: located })
      if (found) return found
    }
  }

  return {
    cli, command: bin, prefixArgs: [], resolvedPath: null, version: null,
    error: [`${sessionCliLabel(cli)} was not found. ${agentCliInstallHint(cli)}`, ...attempts].join('\n'),
    ...(attempts.length > 0 ? { probeFailed: true } : {}),
  }
}

const HELP_TIMEOUT_MS = 15_000

/**
 * The resolved CLI's `--help` text, used to check that the launch flags a workspace configured are ones this installed
 * build lists before a running tab is stopped for them. Null when nothing could be read. Some CLIs print help with a
 * non-zero exit; their output still counts.
 */
export async function agentCliHelp(
  resolution: Pick<AgentCliResolution, 'command' | 'prefixArgs' | 'pathAdditions'>,
  deps: { env?: NodeJS.ProcessEnv; execFile?: ExecFileFn } = {},
): Promise<string | null> {
  const env = withCopilotPathAdditions(deps.env ?? process.env, resolution.pathAdditions)
  const read = (output: { stdout?: unknown; stderr?: unknown }): string | null => {
    const text = [output.stdout, output.stderr].filter((part): part is string => typeof part === 'string').join('\n').trim()
    return text.length > 0 ? text : null
  }
  try {
    return read(await (deps.execFile ?? defaultExecFile)(resolution.command, [...resolution.prefixArgs, '--help'], { env, timeout: HELP_TIMEOUT_MS, windowsHide: true }))
  } catch (error) {
    return error && typeof error === 'object' ? read(error as { stdout?: unknown; stderr?: unknown }) : null
  }
}

/**
 * Whether Codex, started in `cwd` with these `-c` overrides, still loads its configuration and the MCP server `server`.
 * An override only merges into an entry the person configured (a stdio entry plus a `url` fails to load), and Codex
 * reads more than one config file, so asking it is the only sure check.
 */
export interface CodexRequiredSettingsServer {
  url: string
  bearerTokenEnvVar: string
  tools: readonly string[]
}

export async function codexAcceptsMcpOverride(
  resolution: Pick<AgentCliResolution, 'command' | 'prefixArgs' | 'pathAdditions'>,
  overrides: string[],
  server: string,
  cwd: string,
  deps: {
    env?: NodeJS.ProcessEnv
    execFile?: ExecFileFn
    requiredMeetingUrl?: string
    requiredSettingsServer?: CodexRequiredSettingsServer
  } = {},
): Promise<boolean> {
  const env = withCopilotPathAdditions(deps.env ?? process.env, resolution.pathAdditions)
  try {
    const args = [...resolution.prefixArgs, ...overrides, 'mcp', 'get', server]
    if (deps.requiredMeetingUrl || deps.requiredSettingsServer) args.push('--json')
    const { stdout } = await (deps.execFile ?? defaultExecFile)(resolution.command, args, { env, timeout: HELP_TIMEOUT_MS, windowsHide: true, cwd })
    if (!deps.requiredMeetingUrl && !deps.requiredSettingsServer) return true
    // A disabled MCP server also exits successfully. Verify effective transport and allowed tools.
    const config = JSON.parse(stdout)
    if (config.name !== server || config.enabled !== true || Boolean(config.disabled_reason)) return false
    if (deps.requiredSettingsServer) {
      const { url, bearerTokenEnvVar, tools } = deps.requiredSettingsServer
      return config.transport?.type === 'streamable_http'
        && config.transport.url === url
        && config.transport.bearer_token_env_var === bearerTokenEnvVar
        && tools.every(name => (config.enabled_tools == null || config.enabled_tools.includes(name))
          && !config.disabled_tools?.includes(name))
    }
    const tools = ['meeting_start', 'meeting_next', 'meeting_round', 'meeting_propose_close', 'meeting_end',
      'pr_reviewers_start', 'pr_reviewers_wait', 'pr_reviewers_round', 'pr_reviewers_finish']
    return config.transport?.type === 'streamable_http' && config.transport.url === deps.requiredMeetingUrl &&
      tools.every(name => (config.enabled_tools == null || config.enabled_tools.includes(name)) &&
        !config.disabled_tools?.includes(name))
  } catch {
    return false
  }
}

/**
 * The CLI's arguments for a tab. Claude Code takes the id of a new session and resumes by it; Codex and Antigravity
 * name their own sessions, so a new one gets no id (it is read from the CLI's session store later) and a stored one is
 * resumed by id.
 */
export function buildAgentCliArgs(cli: OtherCli, session: { id: string | null; stored: boolean; forkFrom?: string; inlineCodex?: boolean }): string[] {
  if (session.id !== null && !UUID.test(session.id)) throw new Error('Invalid session id')
  if (session.forkFrom !== undefined) {
    // Only Claude Code forks at launch, into the new id it is given. A Codex side chat is forked before it starts.
    if (cli !== 'claude' || session.id === null || session.stored || !UUID.test(session.forkFrom)) throw new Error('Invalid session fork')
    return ['--resume', session.forkFrom, '--fork-session', '--session-id', session.id]
  }
  if (cli === 'claude') {
    if (session.id === null) return []
    return session.stored ? ['--resume', session.id] : ['--session-id', session.id]
  }
  if (cli === 'codex') {
    // Older Codex versions only carry the root option through to the resumed TUI.
    const args = session.inlineCodex ? ['--no-alt-screen'] : []
    if (session.id !== null && session.stored) args.push('resume', session.id)
    return args
  }
  if (session.id === null || !session.stored) return []
  return ['--conversation', session.id]
}

export function claudeConfigRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
}

export function codexSessionsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CODEX_HOME || join(homedir(), '.codex'), 'sessions')
}

export function antigravityDataRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.ANTIGRAVITY_GEMINI_DIR || join(homedir(), '.gemini'), 'antigravity-cli')
}

/**
 * Whether Claude Code has one of these folders recorded as trusted (`projects[<folder>].hasTrustDialogAccepted` in its
 * `.claude.json`). An interactive session in a folder it does not trust stops at "Do you trust this folder?", and a
 * worktree takes its trust from its main repository's folder. Anything that cannot be read counts as not trusted.
 *
 * Claude Code looks a folder up under one exact key: its path with forward slashes, letter case as the folder is
 * spelled. A record under another spelling (backslashes, or a drive letter in the other case) is one it does not find,
 * so it does not count here either; a folder given with backslashes is asked about under its forward-slash key.
 */
export async function claudeProjectTrusted(folders: readonly (string | null | undefined)[], env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const key = (folder: string): string => folder.replace(/\\/g, '/').replace(/\/+$/, '')
  const wanted = new Set(folders.filter((folder): folder is string => typeof folder === 'string' && folder.trim() !== '').map(key))
  if (!wanted.size) return false
  const file = env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, '.claude.json') : join(homedir(), '.claude.json')
  try {
    const projects = (JSON.parse(await readFile(file, 'utf8')) as { projects?: unknown }).projects
    if (!projects || typeof projects !== 'object') return false
    return Object.entries(projects as Record<string, unknown>).some(([folder, value]) => (
      wanted.has(folder) && (value as { hasTrustDialogAccepted?: unknown } | null)?.hasTrustDialogAccepted === true
    ))
  } catch { return false }
}

/**
 * Whether Claude Code has stored the session: it writes `<id>.jsonl` under the project's folder only with the first
 * prompt, and resuming an id it never stored fails. A tab opened and never used starts fresh under the same id instead.
 */
export async function claudeSessionStored(sessionId: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!UUID.test(sessionId)) return false
  const projects = join(claudeConfigRoot(env), 'projects')
  let folders: string[]
  try { folders = await readdir(projects) } catch { return false }
  for (const folder of folders) {
    try { await access(join(projects, folder, `${sessionId}.jsonl`)); return true } catch { /* not in this project */ }
  }
  return false
}

const SESSION_HEAD_BYTES = 1024 * 1024

/**
 * The folder a stored Claude Code session ran in: the `cwd` of the first record of `<id>.jsonl` that has one (records
 * such as `summary` have none). Undefined when the session is not stored; null when it is, but no folder could be read
 * from its first megabyte. A store, project or file that exists but cannot be read also gives null when no readable
 * project has the session: only a missing one counts as not stored. Everything read is data Claude Code wrote.
 */
export async function claudeSessionCwd(sessionId: string, env: NodeJS.ProcessEnv = process.env, strict = false): Promise<string | null | undefined> {
  if (!UUID.test(sessionId)) return undefined
  const projects = join(claudeConfigRoot(env), 'projects')
  let folders: string[]
  try { folders = await readdir(projects) } catch (error) { return isMissingPathError(error) ? undefined : null }
  let unreadable = false
  let found: string | undefined
  for (const folder of folders) {
    let head: string
    try {
      head = await readHeadOrThrow(join(projects, folder, `${sessionId}.jsonl`), SESSION_HEAD_BYTES)
    } catch (error) {
      // An unreadable project may hide the session, but a readable one later may still have it.
      if (!isMissingPathError(error)) unreadable = true
      continue
    }
    if (strict && found) return null
    for (const line of head.split('\n')) {
      let record: unknown
      try { record = JSON.parse(line) } catch { continue }
      const cwd = (record as { cwd?: unknown } | null)?.cwd
      if (typeof cwd !== 'string' || !cwd) continue
      if (!strict) return cwd
      const entry = record as Record<string, unknown>
      if (entry.sessionId !== sessionId || entry.isSidechain || entry.agentId || entry.parentToolCallId) return null
      found = cwd
      break
    }
    if (!found) return null
  }
  return unreadable ? null : found
}

/** Whether a file system error says the path, or a folder on it, does not exist. */
function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** The first `bytes` of a file as text; throws the file system error when it cannot be read. */
async function readHeadOrThrow(path: string, bytes: number): Promise<string> {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(bytes)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close().catch(() => {})
  }
}

/** The whole lines in the last `bytes` of a file; undefined when it cannot be read. */
async function readTail(path: string, bytes: number): Promise<string | undefined> {
  try {
    const handle = await open(path, 'r')
    try {
      const { size } = await handle.stat()
      const start = Math.max(0, size - bytes)
      const buffer = Buffer.alloc(size - start)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start)
      const text = buffer.subarray(0, bytesRead).toString('utf8')
      return start === 0 ? text : text.slice(text.indexOf('\n') + 1)
    } finally {
      await handle.close().catch(() => {})
    }
  } catch {
    return undefined
  }
}

/** The first `bytes` of a file as text; undefined when it cannot be opened. */
/**
 * How much of the end of a transcript is read for the session's last effort: more than most turns write, then, when
 * that does not settle it, as much as a very long session has.
 */
const SESSION_TAIL_BYTES = [4 * 1024 * 1024, 64 * 1024 * 1024]
const COMMAND_OUTPUT = /^<local-command-stdout>([\s\S]*)<\/local-command-stdout>$/

/**
 * What a `/model` or `/effort` command printed, or null for any other record. Claude Code stores that output as a
 * `local_command` system record, or as a user record that, unlike a prompt, has no `promptSource` or `permissionMode`:
 * text someone pasted into a prompt never counts.
 */
function claudeCommandOutput(record: Record<string, unknown>): string | null {
  let content: unknown
  if (record.type === 'system' && record.subtype === 'local_command') {
    const command = (record.commandRun as { command?: unknown } | null | undefined)?.command
    if (command !== undefined && command !== 'effort' && command !== 'model') return null
    content = record.content
  } else if (record.type === 'user' && record.promptSource === undefined && record.permissionMode === undefined) {
    content = (record.message as { content?: unknown } | null | undefined)?.content
  }
  if (typeof content !== 'string') return null
  return COMMAND_OUTPUT.exec(content.trim())?.[1]?.replace(/\u001b\[[0-9;]*m/g, '').trim() ?? null
}

/** What was typed after `/model`, from the record of the command itself: empty for the picker, null for other records. */
function claudeModelArgument(record: Record<string, unknown>): string | null {
  if (record.type !== 'user' || record.promptSource !== undefined || record.permissionMode !== undefined) return null
  const content = (record.message as { content?: unknown } | null | undefined)?.content
  if (typeof content !== 'string' || !content.startsWith('<command-name>/model</command-name>')) return null
  return /<command-args>([^<]*)<\/command-args>/.exec(content)?.[1]?.trim() ?? ''
}

/** A model name or ID, as `--model` takes it: a gateway's can start with a digit, but never like another flag. */
const MODEL_ID = /^(?!-)[^\s"'`<>|&^%!;$()]+$/
const modelId = (value: unknown): string | null => typeof value === 'string' && MODEL_ID.test(value) ? value : null

/**
 * The `--model` value for a `/model` choice: what was typed, or else the name Claude Code printed for a menu entry. The
 * menu can list an older model too, so the version is kept, except where the family has a deployment name of its own.
 * `inherit` when the name is not one of these.
 */
function claudeModelChoice(typed: string, name: string, env: NodeJS.ProcessEnv): string {
  if (MODEL_ID.test(typed)) return typed
  if (name.endsWith('(default)')) return 'default'
  const entry = /^(Fable|Opus|Sonnet|Haiku) (\d+)(?:\.(\d+))?( \(1M context\))?$/.exec(name)
  if (entry) {
    const [, family, major, minor, long] = entry
    const alias = family!.toLowerCase()
    const deployed = claudeProviderInUse(env) || !/^claude-/i.test(claudeFamilyOverride(env, alias) ?? 'claude-')
    return (deployed ? alias : ['claude', alias, major, ...(minor ? [minor] : [])].join('-')) + (long ? '[1m]' : '')
  }
  return MODEL_ID.test(name) ? name : 'inherit'
}

/**
 * Whether a user record starts another turn: not a tool's result, text Claude Code adds, a command it runs itself, or
 * the summary it continues from when it compacts the conversation within a turn.
 */
function startsClaudeTurn(record: Record<string, unknown>): boolean {
  if (record.type !== 'user' || record.isMeta || record.isCompactSummary) return false
  const content = (record.message as { content?: unknown } | null | undefined)?.content
  if (typeof content === 'string') return !/^<(?:local-command-|command-name>)/.test(content)
  return Array.isArray(content) && !content.some((part: { type?: unknown } | null) => part?.type === 'tool_result')
}

/**
 * The effort, ultracode state and model choice a stored Claude Code session last recorded, from the end of its
 * transcript: the model and `effort` of its own turns, and the `/effort` and `/model` commands around them. A level or
 * model that a skill or `ultrathink` used for one turn is not the session's. Nothing recorded, or a transcript that
 * cannot be read, gives the empty answer.
 */
export async function claudeSessionSelection(sessionId: string, env: NodeJS.ProcessEnv = process.env): Promise<ClaudeSessionSelection> {
  if (!UUID.test(sessionId)) return { ...NO_CLAUDE_SELECTION }
  const projects = join(claudeConfigRoot(env), 'projects')
  for (const folder of await readdir(projects).catch(() => [])) {
    const path = join(projects, folder, `${sessionId}.jsonl`)
    const size = await stat(path).then((found) => found.size, () => null)
    if (size === null) continue
    let found = { selection: { ...NO_CLAUDE_SELECTION }, settled: false }
    for (const bytes of SESSION_TAIL_BYTES) {
      const whole = size <= bytes
      found = claudeSelectionIn(await readTail(path, bytes) ?? '', whole, sessionId, env)
      if (found.settled || whole) break
    }
    return found.selection
  }
  return { ...NO_CLAUDE_SELECTION }
}

/**
 * The selection in a transcript, or in its end when it is not `whole`. It is `settled` when an earlier part could not
 * change it: the last turn is there from its start, and the effort and model are known.
 */
export function claudeSelectionIn(
  transcript: string, whole: boolean, sessionId: string, env: NodeJS.ProcessEnv,
): { selection: ClaudeSessionSelection; settled: boolean } {
  const selection: ClaudeSessionSelection = { ...NO_CLAUDE_SELECTION }
  const levels = otherCliReasoningEfforts('claude')
  const known = (level: string): string => levels.includes(level) ? level : 'inherit'
  /** Whether the version that recorded the effort has a separate Ultracode switch. */
  let separate: boolean | null = null
  // Choosing an effort also decided ultracode until that became a switch of its own.
  const choose = (level: string, version: unknown): void => {
    separate = claudeSeparatesUltracode(version)
    selection.effort = level === 'ultracode' ? 'xhigh' : known(level)
    if (level === 'ultracode') selection.ultracode = 'on'
    else if (!separate) selection.ultracode = 'off'
  }
  let typedModel = ''
  /** Whether the session's model is known: it was chosen, or an ordinary turn used it. */
  let modelKnown = false
  /** What the current turn uses instead of the session's own settings. That is recorded where the turn starts. */
  let ultrathink = false
  let skillModel: unknown
  let started = whole
  for (const line of transcript.split('\n')) {
    if (!line.includes('"type":"assistant"') && !line.includes('<local-command-stdout>') && !line.includes('<command-name>/model')
      && !line.includes('"ultrathink_effort"') && !line.includes('"ultra_effort_') && !line.includes('"command_permissions"') && !line.includes('"type":"model"')
      && !((!started || ultrathink || skillModel) && line.includes('"type":"user"'))) continue
    let record: Record<string, unknown> | null
    try { record = JSON.parse(line) as Record<string, unknown> | null } catch { continue }
    if (!record || record.sessionId !== sessionId || record.isSidechain || record.agentId || record.parentToolCallId) continue
    if (record.type === 'attachment') {
      const attachment = record.attachment as { type?: unknown; model?: unknown; identity?: { modelId?: unknown } | null } | null | undefined
      if (attachment?.type === 'ultrathink_effort') ultrathink = true
      // Written with the first turn after ultracode was turned on or off, by a flag too; not for one turn's effort.
      if (attachment?.type === 'ultra_effort_enter') selection.ultracode = 'on'
      if (attachment?.type === 'ultra_effort_exit') selection.ultracode = 'off'
      if (attachment?.type === 'command_permissions') skillModel = attachment.model
      // Written with the first turn on another model. It names the session's own, even when a skill answers that turn.
      if (attachment?.type === 'model') {
        selection.askedModel = modelId(attachment.identity?.modelId)
        selection.modelRestored = false
        modelKnown = true
      }
      continue
    }
    if (record.type === 'assistant') {
      const model = (record.message as { model?: unknown } | null | undefined)?.model
      if (!started || model === '<synthetic>') continue
      if (typeof model === 'string') {
        const requested = typeof record.requestedModel === 'string' ? record.requestedModel : null
        // Without the name that was asked for, one that a gateway reports need not be one that it accepts.
        const asked = requested === null && !/^claude-/i.test(model) ? null : modelId(requested ?? model)
        // A choice waiting for its first turn is not used up by a skill, even one on the model from before it.
        if ((requested ?? model) === skillModel && skillModel !== selection.askedModel) selection.modelRestored = false
        else {
          selection.askedModel = asked
          selection.modelRestored = requested === null || requested.replace(/-\d{8}$/, '') === model.replace(/-\d{8}$/, '')
          modelKnown = true
        }
      }
      if (typeof record.effort === 'string' && !ultrathink && !record.attributionSkill) {
        selection.effort = known(record.effort)
        separate = typeof record.version === 'string' ? claudeSeparatesUltracode(record.version) : null
      }
      continue
    }
    if (startsClaudeTurn(record)) { started = true; ultrathink = false; skillModel = undefined }
    const typed = claudeModelArgument(record)
    if (typed !== null) { typedModel = typed; continue }
    // Only output known to mean a change counts, by how it starts: a refused command prints something else.
    const output = claudeCommandOutput(record)
    if (output === null) continue
    const effort = /^(?:Set effort level to|Effort level set to) ([\w-]+)/.exec(output)?.[1]
    const ultracode = /^Ultracode (on|off)\b(?:.*\bEffort stays (\w+))?/.exec(output)
    const model = /^Set model to (?:`([^`]+)`|(.+?)(?= and saved | for this session | with |$))(.*)/m.exec(output)
    if (effort) choose(effort, record.version)
    else if (ultracode) {
      selection.ultracode = ultracode[1] as 'on' | 'off'
      if (ultracode[2]) selection.effort = known(ultracode[2])
    } else if (model) {
      // The effort and ultracode carry over to the new model, unless one was picked with it.
      const argument = (record.commandRun as { args?: unknown } | null | undefined)?.args
      selection.model = claudeModelChoice(typeof argument === 'string' ? argument.trim() : typedModel, (model[1] ?? model[2]!).trim(), env)
      selection.askedModel = null
      modelKnown = true
      typedModel = ''
      const picked = /\bwith `?([\w-]+)`? effort\b/.exec(model[3]!)?.[1]
      if (picked) choose(picked, record.version)
    }
  }
  // A provider's deployment IDs need not be the model names that a transcript has.
  if (claudeProviderInUse(env)) selection.askedModel = null
  // There, a turn at another level had it off.
  if (separate === false && selection.ultracode === null && levels.includes(selection.effort ?? '') && selection.effort !== 'xhigh') selection.ultracode = 'off'
  // A turn records only its level. Ultracode can be on at `xhigh`, and at any level where it is a switch of its own.
  const effortKnown = selection.effort !== null && ((selection.effort !== 'xhigh' && separate === false) || selection.ultracode !== null)
  return { selection, settled: started && modelKnown && effortKnown }
}

/** The settings to resume a stored conversation with: the tab's saved ones, with the model and effort it last used. `version`
 * is the installed Claude Code's. */
export async function storedOtherCliConfig(
  cli: OtherCli, config: PerCliConfig | undefined, sessionId: string, env: NodeJS.ProcessEnv = process.env, version: string | null = null,
): Promise<PerCliConfig> {
  if (cli !== 'claude') return resumeOtherCliConfig(cli, config)
  return resumeOtherCliConfig(cli, config, await claudeSessionSelection(sessionId, env), env, claudeSeparatesUltracode(version))
}

/**
 * The folder a stored Codex session ran in, from the `session_meta` record that heads its rollout, which Codex files as
 * `<root>/YYYY/MM/DD/rollout-<time>-<id>.jsonl`. Undefined when no rollout has the id; null when one does, but its
 * folder could not be read.
 */
export async function codexSessionCwd(sessionId: string, env: NodeJS.ProcessEnv = process.env, strict = false): Promise<string | null | undefined> {
  let found: string | undefined
  for await (const path of codexSessionRollouts(sessionId, env, undefined, strict)) {
    if (strict) {
      if (found) return null
      try {
        const first = JSON.parse((await readHeadOrThrow(path, SESSION_HEAD_BYTES)).split('\n', 1)[0]!)
        const meta = first?.payload
        if (first?.type !== 'session_meta' || meta?.id !== sessionId || !meta.cwd || typeof meta.cwd !== 'string'
          || meta.source?.subagent || meta.source === 'subagent' || meta.agent_role) return null
        found = meta.cwd
        continue
      } catch { return null }
    }
    // A saved ID only needs its folder. Codex can append very large instructions
    // after cwd, beyond the complete-record limit used for fresh ownership.
    try {
      const first = (await readHeadOrThrow(path, 8_192)).split('\n', 1)[0]!
      if (!first.includes('"session_meta"')) return null
      const match = /"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(first)
      const cwd: unknown = match && JSON.parse(match[1]!)
      return typeof cwd === 'string' ? cwd : null
    } catch {
      return null
    }
  }
  return found
}

/** Matching rollout paths in newest calendar-folder order. Callers must validate the stored identity. */
export async function* codexSessionRollouts(sessionId: string, env: NodeJS.ProcessEnv, signal?: AbortSignal, strict = false): AsyncGenerator<string> {
  if (!UUID.test(sessionId)) return
  const id = sessionId.toLowerCase()
  const root = codexSessionsRoot(env)
  const children = async (folder: string): Promise<string[]> => {
    signal?.throwIfAborted()
    try { return (await readdir(folder)).sort().reverse() } catch (error) {
      if (strict && !isMissingPathError(error)) throw error
      return []
    }
  }
  for (const year of await children(root)) {
    if (!/^\d{4}$/.test(year)) continue
    for (const month of await children(join(root, year))) {
      if (!/^\d{2}$/.test(month)) continue
      for (const day of await children(join(root, year, month))) {
        if (!/^\d{2}$/.test(day)) continue
        const folder = join(root, year, month, day)
        for (const name of await children(folder)) {
          if (ROLLOUT.exec(name)?.[1]?.toLowerCase() === id) yield join(folder, name)
        }
      }
    }
  }
}

interface AntigravitySummaryRow {
  id: string
  workspacePaths: string[]
  isSubagent: boolean
}

export function parseAntigravityWorkspaceUris(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return [] }
  if (!Array.isArray(parsed)) return []
  const paths: string[] = []
  for (const item of parsed) {
    if (typeof item !== 'string' || !item.startsWith('file://')) continue
    try { paths.push(fileURLToPath(item)) } catch { /* ignore malformed or non-local URI */ }
  }
  return paths
}

function readAntigravitySummaries(root: string): AntigravitySummaryRow[] | null {
  const dbPath = join(root, 'conversation_summaries.db')
  if (!existsSync(dbPath)) return null
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1_000 })
    let rows: Array<Record<string, unknown>>
    try {
      rows = db.prepare(
        'SELECT conversation_id, workspace_uris, parent_conversation_id, nesting_depth FROM conversation_summaries',
      ).all() as Array<Record<string, unknown>>
    } catch {
      rows = db.prepare(
        'SELECT conversation_id, workspace_uris FROM conversation_summaries',
      ).all() as Array<Record<string, unknown>>
    }
    const result: AntigravitySummaryRow[] = []
    for (const row of rows) {
      if (typeof row.conversation_id !== 'string' || !UUID.test(row.conversation_id)) continue
      const parent = typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id.trim() : ''
      const depth = typeof row.nesting_depth === 'number' ? row.nesting_depth : 0
      result.push({
        id: row.conversation_id.toLowerCase(),
        workspacePaths: parseAntigravityWorkspaceUris(row.workspace_uris),
        isSubagent: parent.length > 0 || depth > 0,
      })
    }
    return result
  } catch {
    return null
  } finally {
    try { db?.close() } catch { /* ignore close errors */ }
  }
}

async function readAntigravityHistory(root: string): Promise<Array<{ id: string; workspace: string }>> {
  let content: string
  try { content = await readFile(join(root, 'history.jsonl'), 'utf8') } catch { return [] }
  const entries: Array<{ id: string; workspace: string }> = []
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line) as { conversationId?: unknown; workspace?: unknown }
      if (typeof parsed.conversationId === 'string' && UUID.test(parsed.conversationId) && typeof parsed.workspace === 'string') {
        entries.push({ id: parsed.conversationId.toLowerCase(), workspace: parsed.workspace })
      }
    } catch { /* ignore malformed or partial line */ }
  }
  return entries
}

/**
 * Whether Antigravity CLI has stored the conversation: it writes `conversations/<id>.db` (or `.pb`) and indexes it in
 * `conversation_summaries.db`. Checking avoids passing `--conversation` for a conversation that was deleted.
 */
export async function antigravitySessionStored(sessionId: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!UUID.test(sessionId)) return false
  const root = antigravityDataRoot(env)
  const id = sessionId.toLowerCase()
  for (const ext of ['.db', '.pb']) {
    try { await access(join(root, 'conversations', `${id}${ext}`)); return true } catch { /* try next */ }
  }
  const summaries = readAntigravitySummaries(root)
  return summaries?.some((row) => row.id === id) ?? false
}

/** A summary or history entry by itself does not make a deleted conversation resumable. */
export async function antigravityConversationInFolder(sessionId: string, cwd: string, env: NodeJS.ProcessEnv = process.env, strict = false): Promise<boolean> {
  if (!UUID.test(sessionId)) return false
  const root = antigravityDataRoot(env)
  const id = sessionId.toLowerCase()
  const files = await Promise.all(['.db', '.pb'].map(async ext => {
    const file = join(root, 'conversations', id + ext)
    const info = await stat(file).catch(() => null)
    if (!info?.isFile() || info.size === 0) return false
    return access(file, constants.R_OK).then(() => true, () => false)
  }))
  if (!files.some(Boolean)) return false
  const matches = readAntigravitySummaries(root)?.filter(entry => entry.id === id)
  if (strict && matches && matches.length > 1) return false
  const row = matches?.[0]
  if (row?.isSubagent) return false
  const paths = row?.workspacePaths.length ? row.workspacePaths
    : (await readAntigravityHistory(root)).filter(entry => entry.id === id).map(entry => entry.workspace)
  if (strict) return paths.length > 0 && paths.every(path => path === cwd)
  const realCwd = await realpath(cwd).catch(() => null)
  for (const path of paths) {
    if (!isAbsolute(path)) continue
    if (samePath(path, cwd)) return true
    const resolved = await realpath(path).catch(() => null)
    if (resolved && realCwd && samePath(resolved, realCwd)) return true
  }
  return false
}

/** What a PtySession needs from something that finds its session id after the process has started. */
export interface SessionIdDiscovery {
  /** Resolves once everything that existed before the spawn has been recorded. */
  ready(): Promise<void>
  find(): Promise<string | null>
  /** A final check for fast restarts. After exit, repeat a joined poll if it missed the last write. */
  check?(afterExit?: boolean): Promise<string | null>
  cancel(): void
}

export interface CodexDiscoveryOptions {
  mayClaim?(id: string): Promise<boolean>
  /** `codexSessionsRoot`. */
  root: string
  /** The folder the process was started in: the session's own cwd must be it. */
  cwd: string
  /** Called with a matching session's id; false when another tab already has it, and the search goes on. */
  claim(sessionId: string): boolean
  /** True for a fork of this (lower-case) session that the desktop is making for a side chat right now: never taken. */
  skipFork?(forkedFromId: string): boolean
  /** A snapshot recorded by an earlier instance (`snapshotEntries`) of the same launch, instead of reading the folder again. */
  before?: readonly string[]
  now?(): number
  sleep?(ms: number): Promise<void>
  pollMs?: number
  slowAfterMs?: number
  slowPollMs?: number
}

const ROLLOUT = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i

/** The folders Codex files sessions under for the days around `time`: `<root>/YYYY/MM/DD`, by local date. */
function dayFolders(root: string, time: number): string[] {
  const base = new Date(time)
  return [0, -1, 1].map((offset) => {
    const day = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset)
    return join(root, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'))
  })
}

async function rolloutFiles(folders: readonly string[]): Promise<string[]> {
  const files: string[] = []
  for (const folder of new Set(folders)) {
    let names: string[]
    try { names = await readdir(folder) } catch { continue }
    for (const name of names) if (ROLLOUT.test(name)) files.push(join(folder, name))
  }
  return files
}

/**
 * Finds the id of a Codex session the desktop started. Codex names its own sessions and stores one, as
 * `rollout-<time>-<id>.jsonl`, once it has something to store, which can be long after the tab opened. This watches
 * for a file that was not there before the spawn and whose first record says it runs in the tab's folder.
 *
 * Only interactive records are eligible. Ownership checks still guard overlapping tabs in the same folder.
 */
export class CodexSessionDiscovery implements SessionIdDiscovery {
  private readonly before = new Set<string>()
  private readonly rejected = new Set<string>()
  private cancelled = false
  private foundId: string | null = null
  private foundFile: string | null = null
  private inFlight: Promise<string | null> | null = null
  private readonly started: number
  private readonly launchFolders: string[]
  private readonly snapshot: Promise<void>

  constructor(private readonly options: CodexDiscoveryOptions) {
    this.started = this.now()
    this.launchFolders = dayFolders(options.root, this.started)
    const { before } = options
    this.snapshot = before
      ? Promise.resolve().then(() => { for (const file of before) this.before.add(file) })
      : rolloutFiles(this.launchFolders).then((files) => { for (const file of files) this.before.add(file) })
  }

  private now(): number { return this.options.now?.() ?? Date.now() }

  ready(): Promise<void> { return this.snapshot }

  /** What existed before the spawn, for a later instance of this launch. Call after `ready()`. */
  snapshotEntries(): string[] { return [...this.before] }

  /** Another claimant already holds the found ID: forget it, never offer that file again, and keep searching. */
  reject(id: string): void {
    if (this.foundId !== id) return
    if (this.foundFile) this.rejected.add(this.foundFile)
    this.foundId = null
    this.foundFile = null
  }

  cancel(): void { this.cancelled = true }

  private async scanOnce(): Promise<string | null> {
    await this.snapshot
    // Codex can create the rollout on the first prompt, days after the date used for its folder.
    const folders = [...this.launchFolders, ...dayFolders(this.options.root, this.now())]
    for (const file of await rolloutFiles(folders)) {
      if (this.before.has(file) || this.rejected.has(file)) continue
      const meta = await codexRolloutMeta(file)
      if (meta === undefined) continue
      const id = ROLLOUT.exec(basename(file))?.[1]?.toLowerCase()
      if (!meta || !id || !isCodexUserThread(meta, id) || !samePath(meta.cwd, this.options.cwd)) {
        this.rejected.add(file)
        continue
      }
      // A pending side chat gets its own fork before this tab can claim a rollout created by a manual fork.
      if (typeof meta.forked_from_id === 'string' && this.options.skipFork?.(meta.forked_from_id.toLowerCase())) continue
      if (this.options.mayClaim && !await this.options.mayClaim(id)) continue
      if (!this.options.claim(id)) { this.rejected.add(file); continue }
      this.foundId = id
      this.foundFile = file
      return id
    }
    return null
  }

  check(afterExit = false): Promise<string | null> {
    if (this.foundId !== null) return Promise.resolve(this.foundId)
    // A poll that listed files before the process flushed its last record can miss it.
    if (this.inFlight) return afterExit ? this.inFlight.then(id => id ?? this.check()) : this.inFlight
    const scan = this.scanOnce().finally(() => { if (this.inFlight === scan) this.inFlight = null })
    this.inFlight = scan
    return scan
  }

  async find(): Promise<string | null> {
    await this.snapshot
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref() }))
    while (!this.cancelled) {
      const slow = this.now() - this.started > (this.options.slowAfterMs ?? 120_000)
      await sleep(slow ? this.options.slowPollMs ?? 10_000 : this.options.pollMs ?? 2_000)
      if (this.cancelled) break
      const id = await this.check()
      if (id) return this.cancelled ? null : id
    }
    return null
  }
}

export interface AntigravityDiscoveryOptions {
  mayClaim?(id: string): Promise<boolean>
  /** `antigravityDataRoot`. */
  root: string
  /** The folder the process was started in: the conversation's workspace must match it. */
  cwd: string
  /** Called with a matching conversation's id; false when another tab already has it, and the search goes on. */
  claim(sessionId: string): boolean
  /** A snapshot recorded by an earlier instance (`snapshotEntries`) of the same launch, instead of reading the store again. */
  before?: readonly string[]
  now?(): number
  sleep?(ms: number): Promise<void>
  pollMs?: number
  slowAfterMs?: number
  slowPollMs?: number
}

const ANTIGRAVITY_CONVERSATION_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:db|pb)$/i

async function existingAntigravityIds(root: string): Promise<Set<string>> {
  const ids = new Set<string>()
  for (const row of readAntigravitySummaries(root) ?? []) ids.add(row.id)
  try {
    for (const name of await readdir(join(root, 'conversations'))) {
      const match = ANTIGRAVITY_CONVERSATION_FILE.exec(name)
      if (match) ids.add(match[1]!.toLowerCase())
    }
  } catch { /* conversations folder may not exist yet */ }
  try {
    for (const name of await readdir(join(root, 'brain'))) {
      if (UUID.test(name)) ids.add(name.toLowerCase())
    }
  } catch { /* brain folder may not exist yet */ }
  for (const entry of await readAntigravityHistory(root)) ids.add(entry.id)
  return ids
}

/**
 * Finds the id of an Antigravity CLI conversation the desktop started. Like Codex, `agy` names its own conversations
 * once the user sends a prompt, indexing them in `conversation_summaries.db` (and later `history.jsonl`). This watches
 * for a new top-level conversation whose workspace matches the tab's folder and claims it for the tab.
 */
export class AntigravitySessionDiscovery implements SessionIdDiscovery {
  private readonly before = new Set<string>()
  private readonly rejected = new Set<string>()
  private cancelled = false
  private foundId: string | null = null
  private inFlight: Promise<string | null> | null = null
  private realCwd: string | null = null
  private readonly started: number
  private readonly snapshot: Promise<void>

  constructor(private readonly options: AntigravityDiscoveryOptions) {
    this.started = this.now()
    const { before } = options
    // A restored snapshot still resolves the folder, so a linked workspace keeps matching.
    this.snapshot = Promise.all([
      before ? Promise.resolve(before) : existingAntigravityIds(options.root),
      realpath(options.cwd).catch(() => null),
    ]).then(([ids, resolved]) => {
      for (const id of ids) this.before.add(id)
      this.realCwd = resolved
    })
  }

  private now(): number { return this.options.now?.() ?? Date.now() }

  ready(): Promise<void> { return this.snapshot }

  /** What existed before the spawn, for a later instance of this launch. Call after `ready()`. */
  snapshotEntries(): string[] { return [...this.before] }

  /** Another claimant already holds the found ID: forget it, never offer it again, and keep searching. */
  reject(id: string): void {
    if (this.foundId !== id) return
    this.rejected.add(id)
    this.foundId = null
  }

  cancel(): void { this.cancelled = true }

  private async matchesCwd(candidate: string): Promise<boolean> {
    if (samePath(candidate, this.options.cwd)) return true
    if (this.realCwd && samePath(candidate, this.realCwd)) return true
    const resolved = await realpath(candidate).catch(() => null)
    if (!resolved) return false
    return samePath(resolved, this.options.cwd) || (this.realCwd !== null && samePath(resolved, this.realCwd))
  }

  private async scanOnce(): Promise<string | null> {
    await this.snapshot
    if (this.foundId !== null) return this.foundId
    const summaries = readAntigravitySummaries(this.options.root)
    if (summaries) {
      for (const row of summaries) {
        if (this.before.has(row.id) || this.rejected.has(row.id)) continue
        if (row.isSubagent) { this.rejected.add(row.id); continue }
        if (row.workspacePaths.length === 0) continue
        let matched = false
        for (const workspace of row.workspacePaths) {
          if (await this.matchesCwd(workspace)) { matched = true; break }
        }
        if (matched && this.options.mayClaim && !await this.options.mayClaim(row.id)) continue
        if (!matched || !this.options.claim(row.id)) { this.rejected.add(row.id); continue }
        this.foundId = row.id
        return row.id
      }
    }
    for (const entry of await readAntigravityHistory(this.options.root)) {
      if (this.before.has(entry.id) || this.rejected.has(entry.id)) continue
      if (!entry.workspace.trim()) continue
      const matched = await this.matchesCwd(entry.workspace)
      if (matched && this.options.mayClaim && !await this.options.mayClaim(entry.id)) continue
      if (!matched || !this.options.claim(entry.id)) { this.rejected.add(entry.id); continue }
      this.foundId = entry.id
      return entry.id
    }
    return null
  }

  check(afterExit = false): Promise<string | null> {
    if (this.foundId !== null) return Promise.resolve(this.foundId)
    // A poll that listed files before the process flushed its last record can miss it.
    if (this.inFlight) return afterExit ? this.inFlight.then(id => id ?? this.check()) : this.inFlight
    const scan = this.scanOnce().finally(() => { if (this.inFlight === scan) this.inFlight = null })
    this.inFlight = scan
    return scan
  }

  async find(): Promise<string | null> {
    await this.snapshot
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref() }))
    while (!this.cancelled) {
      const slow = this.now() - this.started > (this.options.slowAfterMs ?? 120_000)
      await sleep(slow ? this.options.slowPollMs ?? 10_000 : this.options.pollMs ?? 2_000)
      if (this.cancelled) break
      const id = await this.check()
      if (id !== null) return this.cancelled ? null : id
    }
    return null
  }
}
