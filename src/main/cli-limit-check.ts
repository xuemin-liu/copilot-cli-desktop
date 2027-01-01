// Shared by Desktop and the Linux workspace worker. Nothing here may import Electron.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { antigravityListsSubcommand, claudeProviderInUse, claudeVersionAtLeast } from './agent-cli-settings.js'
import { antigravityDataRoot, claudeConfigRoot, type AgentCliResolution } from './agent-cli.js'
import { readJsonLines } from './cli-model-catalog.js'
import { parseAntigravityUsage, parseClaudeUsage, parseClaudeUsageText } from './cli-quota-parse.js'
import { emptyCliQuotaSnapshot, type CliQuotaSnapshot } from './cli-quota-types.js'
import { withNativeCliUpdatePreference } from './cli-update-preferences.js'
import { startPipedProcess, type PipedCommand } from './piped-process.js'
import { withCopilotPathAdditions } from './resolve-copilot.js'

/**
 * Reads the limits of Claude Code and Antigravity with their own usage commands, without a session.
 *
 * It must never become a paid request. A CLI that does not know the command could take it as a prompt, so each command runs
 * only on a build known to have it.
 */
export type CheckedCli = 'claude' | 'antigravity'
/** `stderr`: with what it writes there, where Antigravity puts its help and its errors. */
export type RunCheck = (args: readonly string[], stderr?: boolean) => Promise<string>
/** Claude Code's own record of the limits, or null when it does not offer one. */
export type AskClaudeUsage = () => Promise<Record<string, unknown> | null>
type Program = Pick<AgentCliResolution, 'command' | 'prefixArgs' | 'pathAdditions' | 'version'>

const MAX_OUTPUT = 1024 * 1024
/** Claude Code may be saving a renewed sign-in when it has answered. */
const EXIT_GRACE_MS = 5_000
/** Leaves time for the `/usage` command when the control requests get no answer. */
const CONTROL_MS = 20_000

/** The oldest version seen answering `/usage` by itself in print mode. */
const CLAUDE_USAGE_VERSION = [2, 1, 356] as const

export const claudeAnswersUsage = (version: string | null): boolean => claudeVersionAtLeast(version, CLAUDE_USAGE_VERSION)

/**
 * - `--setting-sources ""`: a `usage` command of the person's own would replace the built-in one and go to the model.
 * - `--model`: no such model exists, so if the text ever did go out as a prompt, it would fail without using anything.
 */
export const CLAUDE_USAGE_ARGS: readonly string[] = ['-p', '/usage', '--output-format', 'json', '--no-session-persistence',
  '--strict-mcp-config', '--setting-sources', '', '--settings', '{"disableAllHooks":true}', '--model', 'desktop-limit-check']

/** The same isolation, for its control requests. They are answered without a prompt. */
export const CLAUDE_CONTROL_ARGS: readonly string[] = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  ...CLAUDE_USAGE_ARGS.slice(CLAUDE_USAGE_ARGS.indexOf('--no-session-persistence'))]
/** What a Claude Code names among its capabilities when it answers `get_usage` without a session. The request is not documented. */
const CLAUDE_USAGE_CAPABILITY = 'get_usage_detached_v1'

const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {}

/** Asks only for what the CLI says it has, and sends nothing that could be taken as a prompt. */
export async function exchangeClaudeUsage(send: (message: object) => void, receive: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown> | null> {
  const ask = async (subtype: string): Promise<Record<string, unknown> | null> => {
    send({ type: 'control_request', request_id: subtype, request: { subtype } })
    for (;;) {
      const message = await receive()
      const response = object(message.response)
      if (message.type !== 'control_response' || response.request_id !== subtype) continue
      return response.subtype === 'success' ? object(response.response) : null
    }
  }
  const { capabilities } = await ask('initialize') ?? {}
  return Array.isArray(capabilities) && capabilities.includes(CLAUDE_USAGE_CAPABILITY) ? ask('get_usage') : null
}

export function antigravityListsUsage(help: string): boolean {
  return antigravityListsSubcommand(help, 'usage')
}

/** Antigravity CLI's `usage` command is unavailable when configured to send requests via a Gemini API key. */
async function antigravityUsesApiKey(env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    const raw = (await readFile(join(antigravityDataRoot(env), 'settings.json'), 'utf8')).replace(/^\uFEFF/, '')
    const settings = JSON.parse(raw) as { modelProvider?: unknown } | null
    return settings?.modelProvider === 'gemini'
  } catch {
    return false
  }
}

/** Claude Code runs without the person's settings here, so what they say about the account has to be read. */
async function claudeUsesOtherAccount(env: NodeJS.ProcessEnv): Promise<boolean> {
  let settings: { env?: unknown; apiKeyHelper?: unknown } = {}
  try { settings = JSON.parse(await readFile(join(claudeConfigRoot(env), 'settings.json'), 'utf8')) as typeof settings } catch { /* None, or unreadable for Claude Code too. */ }
  if (settings?.apiKeyHelper) return true
  const own = settings?.env && typeof settings.env === 'object' ? settings.env as NodeJS.ProcessEnv : {}
  return [env, own].some((source) => claudeProviderInUse(source) || Object.entries(source).some(([name, value]) => (
    /^ANTHROPIC_(?:API_KEY|AUTH_TOKEN|BASE_URL)$/i.test(name) && typeof value === 'string' && value.trim() !== ''
  )))
}

/** Both print their JSON on one line. */
function jsonLine(output: string): Record<string, unknown> | null {
  for (const line of output.split(/\r?\n/).reverse()) {
    if (!line.trimStart().startsWith('{')) continue
    try { return JSON.parse(line) as Record<string, unknown> } catch { /* Another line can be the answer. */ }
  }
  return null
}

const unavailable = (cli: CheckedCli, staleReason: 'unsupported' | 'signed-out', nowIso: string): CliQuotaSnapshot => ({
  ...emptyCliQuotaSnapshot(cli, true), source: 'check', updatedAt: nowIso, staleReason,
})

async function readClaude(version: string | null, env: NodeJS.ProcessEnv, run: RunCheck, now: () => string, askUsage?: AskClaudeUsage): Promise<CliQuotaSnapshot> {
  if (!claudeAnswersUsage(version) || await claudeUsesOtherAccount(env)) return unavailable('claude', 'unsupported', now())
  // Anything unexpected here leaves it to the text below.
  const reported = await askUsage?.().catch(() => null)
  const structured = reported ? parseClaudeUsage(reported, now()) : null
  if (structured) return structured
  const answer = jsonLine(await run(CLAUDE_USAGE_ARGS))
  if (!answer) throw new Error('Claude Code did not report its limits')
  if (answer.local_command !== 'usage' || typeof answer.result !== 'string') return unavailable('claude', 'unsupported', now())
  const snapshot = parseClaudeUsageText(answer.result, now())
  if (snapshot) return snapshot
  // It answers without limits both when signed out and for an account that has none.
  const status = await run(['auth', 'status', '--json']).then(statusOutput, () => null)
  return unavailable('claude', status?.loggedIn === false ? 'signed-out' : 'unsupported', now())
}

/** Unlike an answer, a status is printed over several lines. */
function statusOutput(output: string): Record<string, unknown> | null {
  try { return JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1)) as Record<string, unknown> } catch { return null }
}

async function readAntigravity(env: NodeJS.ProcessEnv, run: RunCheck, now: () => string): Promise<CliQuotaSnapshot> {
  if (await antigravityUsesApiKey(env)) return unavailable('antigravity', 'unsupported', now())
  const help = await run(['--help'], true)
  if (!antigravityListsUsage(help) || !/(?:^|\s)--json(?![\w-])/m.test(await run(['usage', '--help'], true)))
    return unavailable('antigravity', 'unsupported', now())
  const answer = jsonLine(await run(['usage', '--json']))
  if (!answer) {
    if (antigravityListsSubcommand(help, 'login')) {
      const loginStatus = await run(['login', '--status'], true).catch(() => '')
      if (!/^\s*signed in\b/im.test(loginStatus) && /\b(?:not (?:signed|logged) in|not authenticated|sign in)\b/i.test(loginStatus)) {
        return unavailable('antigravity', 'signed-out', now())
      }
      throw new Error('Antigravity CLI did not report its limits')
    }
    if (/\bsign in\b/i.test(await run(['usage', '--json'], true))) return unavailable('antigravity', 'signed-out', now())
    throw new Error('Antigravity CLI did not report its limits')
  }
  return parseAntigravityUsage(answer, now()) ?? unavailable('antigravity', 'unsupported', now())
}

/** Throws when the CLI gave no answer. A snapshot without windows means that it answered and has no limits to compare. */
export function readCliLimits(cli: CheckedCli, version: string | null, env: NodeJS.ProcessEnv, run: RunCheck,
  now: () => string = () => new Date().toISOString(), askUsage?: AskClaudeUsage): Promise<CliQuotaSnapshot> {
  return cli === 'claude' ? readClaude(version, env, run, now, askUsage) : readAntigravity(env, run, now)
}

/** `signal` bounds the whole check. */
export async function checkCliLimits(cli: CheckedCli, program: Program, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<CliQuotaSnapshot> {
  // An empty folder has no project settings, instructions or MCP servers.
  const cwd = await mkdtemp(join(tmpdir(), 'copilot-desktop-limits-'))
  const quiet = withNativeCliUpdatePreference(cli, { allowClaudeAutoUpdate: false, allowAntigravityAutoUpdate: false, autoUpdateCodex: false },
    withCopilotPathAdditions(env, program.pathAdditions))
  try {
    return await readCliLimits(cli, program.version, env, (args, stderr) => printed({
      file: program.command, args: [...program.prefixArgs, ...args], cwd, env: quiet, ...(stderr ? { printsOnly: true } : { noInput: true }),
    }, signal), undefined, () => readJsonLines(program, [...CLAUDE_CONTROL_ARGS], cwd, quiet, exchangeClaudeUsage,
      AbortSignal.any([signal, AbortSignal.timeout(CONTROL_MS)]), EXIT_GRACE_MS))
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {})
  }
}

async function printed(command: PipedCommand, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const child = startPipedProcess(command)
  const chunks: Buffer[] = []
  let bytes = 0
  let complete = false
  try {
    await new Promise<void>((resolve, reject) => {
      const abort = (): void => reject(new Error('The limit check took too long'))
      signal.addEventListener('abort', abort, { once: true })
      child.started.catch(reject)
      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > MAX_OUTPUT) reject(new Error('The limit check printed too much'))
        else chunks.push(chunk)
      })
      child.stdout.once('end', resolve)
      child.stdout.once('error', reject)
    })
    complete = true
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    await (complete ? child.finish(EXIT_GRACE_MS) : child.stop())
  }
}
