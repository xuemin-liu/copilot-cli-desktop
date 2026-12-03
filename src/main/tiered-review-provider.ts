import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { CliModelOption } from './cli-model-catalog.js'
import { detachedGroup, killProcessTree, startProcessWatchdog } from './process-tree.js'
import { withCopilotPathAdditions } from './resolve-copilot.js'
import type { ReviewerEntry } from './reviewer-settings.js'
import { ReviewSeatError, type ProviderUsage } from './tiered-review.js'

interface Executable {
  command: string
  prefixArgs: readonly string[]
  version: string | null
  pathAdditions?: string[] | undefined
}

interface Result { code: number | null; out: string; err: string }
const MAX_OUTPUT = 1_000_000

function runCli(executable: Executable, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal, input: string): Promise<Result> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(executable.command, [...executable.prefixArgs, ...args], {
      cwd, env: withCopilotPathAdditions(env, executable.pathAdditions), stdio: 'pipe', windowsHide: true, detached: detachedGroup(),
    })
    const pid = child.pid
    const watchdog = pid ? startProcessWatchdog(pid) : null
    const output: Buffer[] = [], errors: Buffer[] = []
    let size = 0, excess = false, failed = false
    let stopping: Promise<void> | undefined
    const stop = (): void => {
      if (pid && !stopping) stopping = killProcessTree(pid).catch(() => {})
      child.stdin.destroy()
    }
    const collect = (parts: Buffer[]) => (chunk: Buffer): void => {
      size += chunk.length
      if (size <= MAX_OUTPUT) parts.push(chunk)
      else { excess = true; stop() }
    }
    child.stdout.on('data', collect(output))
    child.stderr.on('data', collect(errors))
    child.stdin.on('error', () => {})
    child.once('error', () => { failed = true })
    signal.addEventListener('abort', stop, { once: true })
    child.once('close', code => {
      signal.removeEventListener('abort', stop)
      void Promise.resolve(stopping).then(() => {
        watchdog?.release()
        if (signal.aborted) reject(signal.reason)
        else if (failed) reject(new ReviewSeatError('unavailable', 'Could not launch the selected provider'))
        else if (excess) reject(new ReviewSeatError('invalid', 'Provider output exceeds the review size limit'))
        else resolve({ code, out: Buffer.concat(output).toString('utf8'), err: Buffer.concat(errors).toString('utf8') })
      })
    })
    child.stdin.end(input)
    if (signal.aborted) stop()
  })
}

type JsonRow = Record<string, unknown>
const object = (value: unknown): JsonRow => value && typeof value === 'object' ? value as JsonRow : {}
const parsed = (json: string): JsonRow => object(JSON.parse(json) as unknown)
const metric = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined

function usage(input: unknown, output: unknown, cost?: unknown): ProviderUsage | undefined {
  const inputTokens = metric(input), outputTokens = metric(output), costUsd = metric(cost)
  const values = {
    ...(inputTokens === undefined ? {} : { inputTokens }), ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(costUsd === undefined ? {} : { costUsd }),
  }
  return Object.keys(values).length ? values : undefined
}

export function readTieredProviderResult(cli: ReviewerEntry['cli'], stdout: string): { message: string; usage?: ProviderUsage } {
  let message: unknown
  let reported: ProviderUsage | undefined
  if (cli === 'claude') {
    const value = parsed(stdout)
    if (value.type !== 'result' || value.is_error !== false || value.subtype !== 'success') throw new Error('Claude did not complete the review')
    const counts = object(value.usage)
    const input = metric(counts.input_tokens)
    const totalInput = input === undefined ? undefined : input + (metric(counts.cache_read_input_tokens) ?? 0) + (metric(counts.cache_creation_input_tokens) ?? 0)
    reported = usage(totalInput, counts.output_tokens, value.total_cost_usd)
    message = value.result
  } else {
    const events = stdout.trim().split(/\r?\n/).map(parsed)
    if (cli === 'codex') {
      const completion = events.findLast(event => event.type === 'turn.completed')
      if (!completion || events.some(event => event.type === 'turn.failed')) throw new Error('Codex did not complete the review')
      const counts = object(completion.usage)
      reported = usage(counts.input_tokens, counts.output_tokens)
      message = object(events.findLast(event => event.type === 'item.completed' && object(event.item).type === 'agent_message')?.item).text
    } else {
      const reply = events.findLast(event => event.type === 'assistant.message')
      const idle = events.findLastIndex(event => event.type === 'session.idle' || event.type === 'session.shutdown')
      if (!reply || idle <= events.lastIndexOf(reply)) throw new Error('Copilot did not complete the review')
      message = object(reply.data).content
      const metrics = object(events.findLast(event => event.type === 'assistant.usage')?.data)
      reported = usage(metrics.inputTokens, metrics.outputTokens)
    }
  }
  if (typeof message !== 'string' || !message.trim()) throw new Error('Provider returned no structured review')
  return { message, ...(reported ? { usage: reported } : {}) }
}

const FLAGS: Partial<Record<ReviewerEntry['cli'], readonly string[]>> = {
  claude: ['--print', '--tools', '--restricted', '--strict-mcp-config', '--mcp-config', '--no-session-persistence', '--disable-slash-commands', '--output-format', '--model'],
  codex: ['--sandbox', '--ignore-user-config', '--skip-git-repo-check', '--ephemeral', '--disable', '--json', '--model'],
  copilot: ['--prompt', '--available-tools', '--disable-builtin-mcps', '--no-custom-instructions', '--trust-folder', '--no-auto-update', '--stream', '--output-format', '--model'],
}

function launchOptions(entry: ReviewerEntry, instruction: string): string[] {
  const model = entry.model!
  const effort = entry.reasoningEffort !== 'default' ? entry.reasoningEffort : undefined
  if (entry.cli === 'claude') {
    return ['--print', '--tools', '', '--restricted', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--no-session-persistence', '--disable-slash-commands', '--output-format', 'json',
      '--model', model, ...(effort ? ['--effort', effort] : [])]
  }
  if (entry.cli === 'codex') {
    return ['exec', '--ignore-user-config', '--sandbox', 'read-only', '-c', 'approval_policy="never"',
      '-c', 'web_search="disabled"', '-c', 'mcp_servers={}', '--disable', 'shell_tool', '--disable', 'plugins',
      '--disable', 'multi_agent', '--skip-git-repo-check', '--ephemeral', '--json', '--model', model,
      ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []), '-']
  }
  return ['--prompt', instruction, '--available-tools=tiered_review_no_tools', '--disable-builtin-mcps',
    '--no-custom-instructions', '--trust-folder', '--no-auto-update', '--stream', 'off', '--output-format', 'json',
    '--model', model, ...(effort ? ['--reasoning-effort', effort] : [])]
}

export function tieredProvider(options: {
  root: string
  resolve(cli: ReviewerEntry['cli']): Promise<Executable>
  catalog(cli: ReviewerEntry['cli']): Promise<readonly CliModelOption[]>
  copilotEnvironment?: () => Promise<NodeJS.ProcessEnv>
}) {
  return async (entry: ReviewerEntry, instruction: string, packet: object, signal: AbortSignal) => {
    const flags = FLAGS[entry.cli]
    if (!flags) throw new ReviewSeatError('unavailable', 'This provider has no verified read-only tiered review mode')
    const [executable, models] = await Promise.all([options.resolve(entry.cli), options.catalog(entry.cli)]).catch(() => {
      throw new ReviewSeatError('unavailable', 'Could not verify the provider and its model catalog')
    })
    signal.throwIfAborted()
    if (!executable.version) throw new ReviewSeatError('unavailable', 'The selected CLI is unavailable')
    const model = models.find(model => model.id === entry.model && model.id !== 'auto')
    if (!model) throw new ReviewSeatError('unavailable', 'The selected model is unavailable for this CLI')
    if (entry.reasoningEffort && entry.reasoningEffort !== 'default' && model.efforts && !model.efforts.includes(entry.reasoningEffort)) {
      throw new ReviewSeatError('unavailable', 'This model does not support the selected effort')
    }
    const inherited = entry.cli === 'copilot' ? await options.copilotEnvironment?.() : undefined
    signal.throwIfAborted()
    const cwd = await mkdtemp(join(options.root, 'tiered-review-seat-'))
    const env: NodeJS.ProcessEnv = { ...process.env, ...inherited, NO_COLOR: '1' }
    for (const key of Object.keys(env)) {
      if (/^(?:GH_|GITHUB_|COPILOT_DESKTOP_|MCP_|NODE_OPTIONS$|COPILOT_CLI_ENABLED_FEATURE_FLAGS$)/i.test(key)) delete env[key]
    }
    if (entry.cli === 'copilot') env.COPILOT_HOME = cwd
    try {
      const help = await runCli(executable, entry.cli === 'codex' ? ['exec', '--help'] : ['--help'], cwd, env, signal, '')
      if (help.code !== 0 || flags.some(flag => !help.out.includes(flag))) {
        throw new ReviewSeatError('unavailable', 'This CLI version does not support the required read-only structured mode')
      }
      const input = `${instruction}\n\nMaterial:\n${JSON.stringify(packet)}`
      const result = await runCli(executable, launchOptions(entry, instruction), cwd, env, signal, input)
      if (result.code !== 0) {
        const unavailable = /(?:not supported|unknown (?:option|feature|model)|unrecognized (?:argument|option)|not (?:logged|signed) in|model.*(?:not found|unavailable|does not exist))/i.test(result.out + result.err)
        throw new ReviewSeatError(unavailable ? 'unavailable' : 'failed',
          unavailable ? 'The provider declined the selected model or read-only mode' : `The provider exited with status ${result.code ?? 'unknown'}`)
      }
      try { return readTieredProviderResult(entry.cli, result.out) } catch (error) {
        throw new ReviewSeatError('invalid', error instanceof SyntaxError ? 'Provider output is not valid JSON' : 'Provider returned no completed structured review')
      }
    } finally {
      await rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    }
  }
}
