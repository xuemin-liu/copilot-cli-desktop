import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildOtherCliLaunchArgs, type PerCliConfig } from './agent-cli-settings.js'
import { readJsonLines } from './cli-model-catalog.js'
import { codexRequests, CodexRpcError, codexSideChatRootArgs } from './codex-side-chat.js'
import { isForkSessionId } from './copilot-rpc.js'
import type { SessionCli } from './session-cli.js'
import { CODEX_SWITCH_PREFIX, matchesWorkspace, type Message } from './session-transfer.js'
import { conversation, nativeRecord, switchPrompt, switchReceipt, type SwitchProgram, type switchHistory } from './switch-history.js'

type History = Awaited<ReturnType<typeof switchHistory>>
export interface SwitchDestination {
  cli: SessionCli
  title: string
  config?: PerCliConfig | undefined
  operation: string
}

const failed = 'The destination did not confirm the conversation. Check its native history before trying another switch.'

// Do not propagate execFile errors: the CLI may echo the entire input into stderr.
function run(program: SwitchProgram, args: string[], input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(program.command, [...program.prefixArgs, ...args], {
      cwd: program.cwd, env: program.env, windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 65_000,
    }, (error, stdout) => error ? reject(new Error(failed)) : resolve(stdout))
    child.stdin?.on('error', () => reject(new Error(failed)))
    child.stdin?.end(input)
  })
}

async function importCopilot(program: SwitchProgram, turns: Message[], destination: SwitchDestination, check: () => Promise<void>) {
  const createdAt = new Date().toISOString()
  const records = [
    { type: 'session', version: 1, externalId: destination.operation, createdAt },
    ...turns.map(({ role, text }, index) => ({
      type: 'message', id: String(index + 1), role, timestamp: createdAt, content: [{ type: 'text', text }],
    })),
  ]
  const dir = await mkdtemp(join(tmpdir(), 'desktop-switch-'))
  const file = join(dir, 'conversation.jsonl')
  try {
    await writeFile(file, records.map(record => JSON.stringify(record)).join('\n') + '\n', { mode: 0o600, flag: 'wx' })
    const name = destination.title.length > 100 || /["\x00-\x1f\x7f]/.test(destination.title) ? [] : ['--name=' + destination.title]
    const args = ['sessions', 'import', file, '--output', 'json', ...name, '--working-directory', program.cwd]
    const preview = nativeRecord(await run(program, [...args, '--dry-run'], ''))
    if (!preview.ok || !preview.dryRun || preview.externalId !== destination.operation || preview.imported?.messages !== turns.length) {
      throw new Error('Copilot could not validate the selected messages. Update Copilot CLI and retry.')
    }
    await check()
    const result = nativeRecord(await run(program, args, ''))
    if (!result.ok || result.code !== 'session_imported' || result.externalId !== destination.operation
      || result.imported?.messages !== turns.length || !isForkSessionId(result.sessionId)) throw new Error(failed)
    return result.sessionId
  } finally {
    await unlink(file).catch(() => {})
    await rmdir(dir).catch(() => {})
  }
}

export class CodexImportUnavailable extends Error {
  constructor() { super('Could not verify native history import. Update Codex CLI or choose another agent.') }
}

// An unknown method and a missing thread can both return -32600. Require the
// response to identify our nonexistent thread before creating or reserving one.
async function checkCodexImport(request: Awaited<ReturnType<typeof codexRequests>>): Promise<void> {
  const threadId = randomUUID()
  try {
    await request('thread/inject_items', { threadId, items: [] })
  } catch (error) {
    if (error instanceof CodexRpcError && error.message === 'thread not found: ' + threadId) return
  }
  throw new CodexImportUnavailable()
}

async function importCodex(program: SwitchProgram, turns: Message[], modelArgs: string[], model: string | undefined,
  check: () => Promise<void>, remember: (id: string) => void): Promise<string> {
  const { cwd, env } = program
  const args = await codexSideChatRootArgs(program, modelArgs, cwd, env,
    async (_file, commandArgs) => ({ stdout: await run({ ...program, prefixArgs: [] }, commandArgs, ''), stderr: '' }))
  let checkingSource = false
  try {
    return await readJsonLines(program, [...args, 'app-server'], cwd, env, async (send, receive) => {
      const request = await codexRequests(send, receive, true)
      await checkCodexImport(request)
      // Keep restrictions on the import process only. Codex persists thread-level
      // permission overrides across resume, even though this import runs no turn.
      const result = await request('thread/start', { cwd, ...(model ? { model } : {}) })
      const id = (result.thread as { id?: unknown } | undefined)?.id
      if (!isForkSessionId(id) || !await matchesWorkspace(result.cwd, cwd)) throw new Error(failed)
      checkingSource = true
      await check()
      // Claim the new thread before sending history. Even a lost response must
      // retry by verifying this ID, never append the same messages a second time.
      remember(id)
      checkingSource = false
      const items = turns.map(({ role, text }, index) => ({
        type: 'message', role, id: CODEX_SWITCH_PREFIX + id + '-' + index,
        content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
        ...(role === 'assistant' ? { phase: 'final_answer' } : {}),
      }))
      await request('thread/inject_items', { threadId: id, items })
      return id
    }, AbortSignal.timeout(65_000))
  } catch (error) {
    if (checkingSource || error instanceof CodexImportUnavailable) throw error
    // RPC diagnostics may echo the content. Never silently fall back to a paid prompt.
    throw new Error('Could not open a Codex thread in this folder. Check your Codex CLI version and workspace settings.')
  }
}

export async function createContinuation(program: SwitchProgram, history: History, destination: SwitchDestination,
  check: () => Promise<void>, remember: (id: string) => void): Promise<string> {
  const { cli, config } = destination
  if (cli === 'copilot') {
    const id = await importCopilot(program, history.turns, destination, check)
    remember(id)
    return id
  }
  const modelArgs = buildOtherCliLaunchArgs(cli, config && { model: config.model ?? '', reasoningEffort: config.reasoningEffort ?? '' })
  if (cli === 'codex') return importCodex(program, history.turns, modelArgs, config?.model, check, remember)
  const prompt = switchPrompt(history.transfer.cli, history.turns, history.transfer.partial)
  let id: unknown
  let answer: unknown
  if (cli === 'claude') {
    id = randomUUID()
    const args = [...modelArgs, '--print', '--restricted', '--tools', '', '--strict-mcp-config', '--disable-slash-commands',
      '--settings', '{"disableAllHooks":true}', '--session-id', id as string, '--output-format', 'json']
    await check()
    remember(id as string)
    const result = nativeRecord(await run(program, args, prompt))
    if (result.is_error || result.session_id !== id || result.num_turns !== 1) throw new Error(failed)
    answer = result.result
  } else {
    const settings = { toolPermission: 'strict', agentMode: '', permissions: {
      deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'execute_url(*)', 'read_url(*)', 'download_url(*)', 'mcp(*)'],
    } }
    const args = [...modelArgs, '--no-server', '--settings', JSON.stringify(settings), '--disable-slash-commands',
      '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '60s']
    await check()
    const output = await run(program, args, JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n')
    const events = output.trim().split(/\r?\n/).map(nativeRecord)
    const result = events.at(-1)?.result
    if (isForkSessionId(result?.conversation_id)) remember(result.conversation_id)
    if (events[0]?.init?.permission_mode !== 'strict' || result?.status !== 'SUCCESS' || result.num_turns !== 1) throw new Error(failed)
    id = result.conversation_id
    answer = result.response
  }
  if (!isForkSessionId(id)) throw new Error(failed)
  remember(id)
  if (typeof answer !== 'string' || answer.trim() !== switchReceipt) throw new Error(failed)
  return id
}

export async function verifyContinuation(program: SwitchProgram, history: History, destination: SwitchDestination, id: string) {
  const turns = await conversation(destination.cli, id, program)
  if (destination.cli === 'copilot' || destination.cli === 'codex') {
    if (turns.length !== history.turns.length || turns.some((turn, i) =>
      turn.role !== history.turns[i]?.role || turn.text !== history.turns[i]?.text)) throw new Error(failed)
  } else {
    if (turns.length !== 2 || turns[0]?.role !== 'user' || turns[1]?.role !== 'assistant'
      || turns[0].text.trimEnd() !== switchPrompt(history.transfer.cli, history.turns, history.transfer.partial)
      || turns[1].text.trim() !== switchReceipt) throw new Error(failed)
  }
}
