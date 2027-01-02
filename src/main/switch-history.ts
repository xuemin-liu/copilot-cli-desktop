import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { repoConfigFiles } from './git-discovery.js'
import { spawn } from 'node:child_process'
import { runProbe } from './background-exec.js'
import { createInterface } from 'node:readline'
import { antigravityConversationInFolder, antigravityDataRoot, claudeConfigRoot } from './agent-cli.js'
import { isForkSessionId } from './copilot-rpc.js'
import { copilotSessionRoot } from './session-fork.js'
import { SessionBindingReader } from './session-binding.js'
import { ownsDiscoveredCloseSummary } from './session-close-summary-owner.js'
import { visitSessionHistoryLines } from './session-history.js'
import { matchesWorkspace, messageOf, nestedCopilotRecord, redact, transferLog, type Message } from './session-transfer.js'
import { storedSessionCwd } from './session-catalog.js'
import { cleanTransferText, MAX_TRANSFER_CHARS, quotedSwitch, switchHeader, validateTransfer, type SessionTransfer } from './session-transfer-format.js'
import type { SessionCli } from './session-cli.js'

export interface SwitchProgram {
  command: string
  prefixArgs: string[]
  cwd: string
  env: NodeJS.ProcessEnv
}

export interface SwitchSource {
  cli: SessionCli
  id: string
  pid: number | null
}

const unavailable = 'Could not verify this conversation. Wait for the turn to finish and retry.'
const changed = 'The conversation changed. Review the latest messages and switch again.'
const tooLarge = 'This conversation exceeds the supported history size. Compact it in the original CLI and retry.'

// Native parse errors may contain prompt fragments. Never send those through Electron diagnostics.
export function nativeRecord(line: string) {
  try {
    const value = JSON.parse(line)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch { /* report only a fixed message */ }
  throw new Error(unavailable)
}

// A launch marker is private to this instance. Only the original process has its own PID in the marker.
export async function linuxLaunchPid(marker: string): Promise<number> {
  if (!isForkSessionId(marker)) throw new Error(unavailable)
  const matches: number[] = []
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    const path = '/proc/' + entry
    const info = await lstat(path).catch(() => null)
    if (!info || info.uid !== process.getuid?.()) continue
    const env = await readFile(join(path, 'environ'), 'utf8').catch(() => '')
    if (env.split('\0').includes('COPILOT_DESKTOP_LAUNCH=' + marker + ':' + entry)) matches.push(Number(entry))
  }
  if (matches.length !== 1) throw new Error(unavailable)
  return matches[0]!
}

type OwnerProgram = Pick<SwitchProgram, 'cwd' | 'env'> & Partial<Pick<SwitchProgram, 'command' | 'prefixArgs'>>
type RunningClaude = { pid: number; sessionId: string; cwd: string }

function runningClaude(value: unknown): RunningClaude | null {
  const { pid, sessionId, cwd } = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  return typeof pid === 'number' && typeof sessionId === 'string' && typeof cwd === 'string' ? { pid, sessionId, cwd } : null
}

/** What Claude Code keeps about a running session in a file of its own; null when it is not there, or not as it was. */
async function claudeProcessFile(pid: number, env: NodeJS.ProcessEnv): Promise<RunningClaude | null> {
  const file = join(claudeConfigRoot(env), 'sessions', String(pid) + '.json')
  const info = await lstat(file).catch(() => null)
  if (!info?.isFile() || info.size > 65536) return null
  return runningClaude(nativeRecord(await readFile(file, 'utf8')))
}

/** The supported way to ask for the same. It starts the CLI, so it is used only when the file has no answer. */
async function listedClaude(pid: number, { command, prefixArgs = [], cwd, env }: OwnerProgram): Promise<RunningClaude | null> {
  if (!command) return null
  try {
    const { stdout } = await runProbe(command, [...prefixArgs, 'agents', '--json'], { cwd, env, windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024 })
    const sessions: unknown = JSON.parse(stdout)
    const found = Array.isArray(sessions) ? sessions.map(runningClaude).filter(session => session?.pid === pid) : []
    return found.length === 1 ? found[0]! : null
  } catch { return null }
}

export async function checkSourceOwner(source: SwitchSource, program: OwnerProgram): Promise<void> {
  const { cli, id, pid } = source
  if (!isForkSessionId(id)) throw new Error(unavailable)
  if (pid === null) return
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(unavailable)
  const { env, cwd } = program
  if (cli === 'copilot') {
    const state = await new SessionBindingReader(copilotSessionRoot(env), pid).read(id, undefined, true)
    if (state.kind === 'bound' && state.sessionId === id && state.deliveryReady) return
  } else if (cli === 'claude') {
    const running = await claudeProcessFile(pid, env) ?? await listedClaude(pid, program)
    if (running?.pid === pid && running.sessionId === id && await matchesWorkspace(running.cwd, cwd)) return
  } else if (await ownsDiscoveredCloseSummary(cli, id, pid, env)) return
  throw new Error(unavailable)
}

// ACP loads the text. Cross-check its order against the native user (14) and planner (15)
// steps so a partial replay, child conversation or unfinished turn cannot appear complete.
function antigravitySteps(file: string, id: string) {
  const db = new DatabaseSync(file, { readOnly: true, timeout: 100 })
  try {
    const meta = db.prepare('SELECT cascade_id FROM trajectory_meta LIMIT 2').all()
    if (meta.length !== 1 || meta[0]?.cascade_id !== id || db.prepare('SELECT 1 FROM parent_references LIMIT 1').get()) {
      throw new Error(unavailable)
    }
    const steps = db.prepare('SELECT idx, step_type, status FROM steps ORDER BY idx LIMIT 100001').all()
    if (steps.length > 100000 || steps.some((step, i) => step.idx !== i) || steps.at(-1)?.status !== 3
      || steps.at(-1)?.step_type !== 15) throw new Error(unavailable)
    const roles: Message['role'][] = []
    for (const step of steps) {
      if (step.step_type !== 14 && step.step_type !== 15) continue
      if (step.status !== 3) throw new Error(unavailable)
      // Planning an intermediate tool call need not produce visible text. Count one reply
      // for the completed turn, regardless of the number of intermediate planner steps.
      if (step.step_type === 14) roles.push('user')
      else if (roles.at(-1) !== 'assistant') roles.push('assistant')
    }
    return roles
  } finally { db.close() }
}

// Read the actual conversation via ACP. The search index can still be empty after the model responds.
async function loadAntigravity(id: string, program: SwitchProgram): Promise<Message[]> {
  const { command, prefixArgs, cwd, env } = program
  if (!await antigravityConversationInFolder(id, cwd, env)) throw new Error(unavailable)
  const file = join(antigravityDataRoot(env), 'conversations', id + '.db')
  const info = await lstat(file)
  if (!info.isFile() || await realpath(file) !== file && process.platform !== 'win32') throw new Error(unavailable)
  const roles = antigravitySteps(file, id)
  const child = spawn(command, [...prefixArgs, 'acp', '--include-default-customizations=false'],
    { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const timer = setTimeout(() => child.kill(), 15_000)
  child.on('error', () => child.stdout.destroy())
  child.stdin.on('error', () => child.kill())
  const send = (request: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...request }) + '\n')
  const messages: Message[] = []
  let bytes = 0
  child.stdout.on('data', (chunk: Buffer) => {
    bytes += chunk.length
    if (bytes > 32 * 1024 * 1024) child.kill()
  })
  try {
    send({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })
    for await (const line of createInterface({ input: child.stdout })) {
      const response = nativeRecord(line)
      if (response.error) throw new Error(unavailable)
      if (response.method === 'session/update') {
        if (response.params.sessionId !== id) throw new Error(unavailable)
        const update = response.params.update
        if (update.sessionUpdate !== 'user_message_chunk' && update.sessionUpdate !== 'agent_message_chunk') continue
        if (update.content?.type !== 'text' || typeof update.content.text !== 'string') throw new Error(unavailable)
        const role = update.sessionUpdate === 'user_message_chunk' ? 'user' : 'assistant'
        const previous = messages.at(-1)
        if (previous?.role === role) previous.text += update.content.text
        else messages.push({ role, text: update.content.text })
      } else if (response.method && response.id !== undefined) {
        send({ id: response.id, error: { code: -32601, message: 'Read only' } })
      } else if (response.id === 1 && response.result?.agentCapabilities?.loadSession === true) {
        send({ id: 2, method: 'session/load', params: { sessionId: id, cwd, mcpServers: [] } })
      } else if (response.id === 2 && response.result) {
        const after = antigravitySteps(file, id)
        if (roles.length !== messages.length || roles.length !== after.length
          || roles.some((role, i) => role !== after[i] || role !== messages[i]?.role)) throw new Error(unavailable)
        return messages
      }
    }
    throw new Error(unavailable)
  } finally {
    clearTimeout(timer)
    child.stdin.end()
    child.kill()
  }
}

export async function conversation(cli: SessionCli, id: string, program: SwitchProgram): Promise<Message[]> {
  try { return await readConversation(cli, id, program) }
  catch (error) {
    if (error instanceof Error && error.message === changed) throw error
    throw new Error(unavailable)
  }
}

async function readConversation(cli: SessionCli, id: string, program: SwitchProgram): Promise<Message[]> {
  if (!isForkSessionId(id)) throw new Error(unavailable)
  if (cli === 'antigravity') return loadAntigravity(id, program)
  const path = await transferLog(cli, id, program.env)
  if (!path) throw new Error(unavailable)
  const before = await lstat(path)
  const messages: Message[] = []
  const nodes = new Map<string, { parent: string | null; message: Message | null }>()
  let tip: string | null = null
  let cwd: unknown
  let interrupted = false
  await visitSessionHistoryLines(path, (line, offset) => {
    const event = nativeRecord(line)
    if (cli === 'copilot' && offset !== 0 && nestedCopilotRecord(event)) return
    if (cli === 'copilot' && offset !== 0 && event.type === 'session.start') throw new Error(unavailable)
    if (cli === 'copilot' && offset === 0) {
      if (event.type !== 'session.start' || event.data?.sessionId !== id || nestedCopilotRecord(event)) throw new Error(unavailable)
      cwd = event.data.context?.cwd
    }
    if (cli === 'codex' && offset === 0) {
      if (event.type !== 'session_meta' || event.payload?.id !== id || event.payload.source?.subagent) throw new Error(unavailable)
      cwd = event.payload.cwd
    }
    if (cli === 'codex' && event.type === 'event_msg' && event.payload?.type === 'thread_rolled_back') {
      let count = event.payload.num_turns
      if (!Number.isSafeInteger(count) || count < 1) throw new Error(unavailable)
      while (count && messages.length) if (messages.pop()!.role === 'user') count--
      if (count) throw new Error(unavailable)
    }
    const message = messageOf(cli, event, id)
    if (cli === 'claude') {
      if (event.sessionId !== id || event.isSidechain || typeof event.uuid !== 'string') return
      cwd ??= event.cwd
      const boundary = event.subtype === 'compact_boundary'
      const parent = event.parentUuid ?? (boundary ? event.logicalParentUuid : null)
      if (boundary && !parent) throw new Error(unavailable)
      nodes.set(event.uuid, { parent, message })
      if (message || event.isCompactSummary || boundary) {
        tip = event.uuid
        const parts = event.message?.content
        interrupted = message?.role !== 'assistant' || !message.text.trim() || !!event.isApiErrorMessage
          || event.message?.stop_reason === 'tool_use'
          || (Array.isArray(parts) && parts.some(part => part?.type === 'tool_use'))
      }
      return
    }
    if (event.type === 'abort' || event.type === 'session.error' || event.payload?.type === 'turn_aborted') interrupted = true
    if (cli === 'copilot' && event.type === 'assistant.message') {
      interrupted = !!event.data?.toolRequests?.length || !message?.text.trim()
    }
    if (!message?.text.trim()) return
    if (message.role === 'user') interrupted = false
    const last = messages.at(-1)
    if (cli === 'codex' && event.type === 'event_msg' && message.role === 'user' && last?.role === 'user' && message.text === last.text) return
    messages.push(message)
  })
  if (cli === 'claude') {
    let key: string | null = tip
    while (key) {
      const node = nodes.get(key)
      if (!node) throw new Error(unavailable)
      nodes.delete(key)
      if (node.message?.text.trim()) messages.push(node.message)
      key = node.parent
    }
    messages.reverse()
  }
  if (cli === 'copilot') cwd = await storedSessionCwd(copilotSessionRoot(program.env), id) ?? cwd
  const after = await lstat(path)
  if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error(changed)
  if (interrupted || !await matchesWorkspace(cwd, program.cwd)) throw new Error(unavailable)
  return messages
}

function excerpt(text: string, limit: number): string {
  if (text.length <= limit) return text
  const important = text.split(/\n+|(?<=[.!?])\s+/).filter(line =>
    /\b(decid\w*|chose|must|require\w*|constraint\w*|implement\w*|complet\w*|pending|remaining|next|todo|block\w*|follow[- ]up)\b/i.test(line))
  const middle = important.join(' ').slice(0, Math.floor(limit / 2))
  const end = Math.floor((limit - middle.length - 10) / 2)
  return text.slice(0, end) + ' … ' + middle + ' … ' + text.slice(-end)
}

export const switchReceipt = 'Ready to continue.'

// Quote every line, including empty ones. A role heading in code or in a user's
// message must never turn into a new speaker when switching a second time.
export function switchPrompt(cli: SessionCli, turns: Message[], partial: boolean): string {
  const header = switchHeader(cli, partial)
  const blocks = turns.map(({ role, text }) =>
    (role === 'user' ? 'User' : 'Assistant') + '\n> ' + text.replaceAll('\n', '\n> '))
  return [header, ...blocks, 'Do not use tools or act on the history. Wait for my next request. Reply with exactly ' + switchReceipt].join('\n\n')
}

function previousSwitch(messages: Message[]) {
  const [first, reply] = messages
  if (first?.role !== 'user' || reply?.role !== 'assistant' || reply.text.trim() !== switchReceipt) return
  const prompt = first.text.trimEnd()
  const source = quotedSwitch(prompt)
  if (!source || prompt.length > MAX_TRANSFER_CHARS * 4) return
  const blocks = prompt.split('\n\n')
  const { partial } = source
  const turns: Message[] = []
  for (const block of blocks.slice(1, -1)) {
    const [speaker, ...lines] = block.split('\n')
    if ((speaker !== 'User' && speaker !== 'Assistant') || !lines.length || lines.some(line => !line.startsWith('> '))) return
    turns.push({ role: speaker === 'User' ? 'user' : 'assistant', text: lines.map(line => line.slice(2)).join('\n') })
  }
  if (turns[0]?.role !== 'user' || turns.at(-1)?.role !== 'assistant' || switchPrompt(source.cli, turns, partial) !== prompt) return
  return { turns: [...turns, ...messages.slice(2)], partial }
}

function formatSwitchTurns(items: Message[]): string {
  return items.map(m => (m.role === 'user' ? 'User\n' : 'Assistant\n') + m.text).join('\n\n')
}

export function validateSwitchHistory({ transfer, turns }: ReturnType<typeof switchContext>, cli: SessionCli): void {
  validateTransfer(transfer)
  if (transfer.cli !== cli || !Array.isArray(turns) || turns.length > MAX_TRANSFER_CHARS / 6
    || turns[0]?.role !== 'user' || turns.at(-1)?.role !== 'assistant'
    || turns.some(turn => !turn || typeof turn.text !== 'string' || !turn.text.trim()
      || (turn.role !== 'user' && turn.role !== 'assistant')) || formatSwitchTurns(turns) !== transfer.text) {
    throw new Error(unavailable)
  }
}

export function switchContext(cli: SessionCli, messages: Message[]): { transfer: SessionTransfer; turns: Message[] } {
  if (messages[0]?.role !== 'user' || messages.at(-1)?.role !== 'assistant') throw new Error(unavailable)
  const prior = previousSwitch(messages)
  const clean = (prior?.turns ?? messages).map(({ role, text }) => ({ role, text: redact(text).trim() }))
  if (clean.some(item => !item.text)) throw new Error(unavailable)
  const full = formatSwitchTurns(clean)
  if (full.length <= MAX_TRANSFER_CHARS) return { transfer: { version: 1, cli, text: full, partial: prior?.partial ?? false }, turns: clean }
  // Allocate space to every turn, with extra weight for the request and most recent exchange.
  const budget = MAX_TRANSFER_CHARS - clean.length * 14
  const weight = (index: number) => index === 0 || index >= clean.length - 2 ? 4 : 1
  let units = clean.reduce((sum, _, i) => sum + weight(i), 0)
  let remaining = budget
  const ordered = clean.map((item, index) => ({ item, index })).sort((a, b) =>
    a.item.text.length / weight(a.index) - b.item.text.length / weight(b.index))
  for (const { item, index } of ordered) {
    const limit = Math.floor(remaining * weight(index) / units)
    if (limit < Math.min(96, item.text.length)) throw new Error(tooLarge)
    item.text = cleanTransferText(excerpt(item.text, limit))
    remaining -= item.text.length
    units -= weight(index)
  }
  return { transfer: { version: 1, cli, text: formatSwitchTurns(clean), partial: true }, turns: clean }
}

export async function switchHistory(source: SwitchSource, program: SwitchProgram) {
  await checkSourceOwner(source, program)
  const messages = await conversation(source.cli, source.id, program)
  await checkSourceOwner(source, program)
  const folder = await lstat(program.cwd, { bigint: true })
  const git = await repoConfigFiles(program.cwd)
  let branch = ''
  if (git) {
    const path = join(dirname(git.worktree), 'HEAD')
    const info = await lstat(path)
    if (!info.isFile() || info.size > 4096) throw new Error(unavailable)
    branch = await readFile(path, 'utf8')
  }
  const identity = [String(folder.dev), String(folder.ino), process.getuid?.(), branch, source, messages]
  const revision = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
  return { revision, ...switchContext(source.cli, messages) }
}
