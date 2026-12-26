// Shared by Desktop and the Linux worker. Keep model providers and their settings out of this module.
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { antigravityDataRoot, claudeSelectionIn, codexSessionRollouts } from './agent-cli.js'
import { redactDiagnosticText } from './desktop-diagnostics.js'
import { normalizeSessionSummary } from './desktop-session-catalog.js'
import { antigravitySteps, transcriptPath } from './session-transcript.js'
import { visitSessionHistoryLines } from './session-history.js'
import { SWITCH_CONTEXT_PREFIX, TRANSFER_END, TRANSFER_GAP, transferPreamble } from './session-transfer-format.js'
import { messageOf, nestedCopilotRecord } from './session-transfer.js'
import { localSessionTitle } from './session-title.js'
import { MAX_SESSION_SUMMARY } from './session-name.js'
import type { CloseSummaryResult } from './session-close-summary.js'

export type ModelSummaryCli = 'copilot' | 'claude'
const MAX_LOG_TAIL = 2 * 1024 * 1024
const MAX_HEAD = 256 * 1024
export const MAX_CONTEXT = 12_000
const MAX_MESSAGE = 3_000
export const MAX_MESSAGES = 16
const MAX_ANTIGRAVITY_INDEX_BYTES = 64 * 1024 * 1024
const MAX_ANTIGRAVITY_CHUNK_BYTES = 64 * 1024
const ANTIGRAVITY_INDEX_RETRY_BUDGET_MS = 500
const ANTIGRAVITY_INDEX_RETRY_DELAY_MS = 25
const ANTIGRAVITY_CONTROL_COMMANDS = new Set([
  'compact', 'resume', 'help', 'clear', 'exit', 'quit', 'rename', 'mcp', 'settings',
  'effort', 'mode', 'permissions', 'config', 'theme', 'login', 'logout', 'auth',
  'status', 'usage', 'copy', 'export', 'add-dir', 'open', 'cd', 'memory',
  'plugin', 'plugins', 'hooks', 'skills', 'credentials', 'creds', 'doctor',
])

export type Row = Record<string, unknown>
export type Message = { role: 'user' | 'assistant'; text: string }
interface SummaryContext {
  model: string | null
  messages: Message[]
  local: LocalSummaryText
}
interface LocalSummaryText { request?: string; reply?: string }
export const row = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}

export function parse(text: string): Row {
  try { return row(JSON.parse(text)) } catch { return {} }
}

function modelId(value: unknown): string | null {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._:/@-]{0,199}$/i.test(value)
    && !['auto', 'default', 'synthetic'].includes(value.toLowerCase()) ? value : null
}

function safeText(text: string): string {
  return redactDiagnosticText(text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED]'))
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim()
}

function clip(value: string, length: number): string {
  return value.slice(0, length).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
}

export function cleanCloseSummary(value: string): string {
  const text = safeText(value).replace(/^[#>*`-]+\s*|`+$/g, '').replace(/\*\*|__/g, '')
  return normalizeSessionSummary(clip(text, MAX_SESSION_SUMMARY))
}

function messageText(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value.map(row).filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n')
}

function localExcerpt(raw: string): string {
  return cleanCloseSummary(raw
    .replace(/[\x60~]{3}[\s\S]*?(?:[\x60~]{3}|$)/g, ' ')
    .replace(/(?<![\w+/-])[A-Fa-f\d]{40,}(?![\w+/-])|(?<![\w+/-])[A-Za-z\d+/_-]{48,}={0,2}(?![\w+/-])/g, '[REDACTED]'))
}

const transferPrefixes = [transferPreamble(false), transferPreamble(true)]

/** Desktop wraps pasted history and agent switches in instructions.
 * Strip those before whitespace folding or truncation obscures the boundary. */
function titleRequest(raw: string): string {
  const text = raw.trimStart()
  if (text.startsWith(SWITCH_CONTEXT_PREFIX)) return ''
  const prefix = transferPrefixes.find(p => text.startsWith(p))
  if (!prefix) return text
  // An import can itself contain pasted history. Each end marker returns to the
  // user's own input, even when the last quoted speaker was the assistant.
  const body = text.slice(prefix.length).trimStart().replace(/\r\n?/g, '\n')
    .replaceAll(TRANSFER_GAP, '\n\n').replaceAll(TRANSFER_END, '\n\nUser\n')
  const labeled = /^(?:User|Assistant|System)\n/.test(body) ? body : 'User\n' + body
  for (const block of labeled.split(/\n\n(?=(?:User|Assistant|System)\n)/)) {
    if (!block.startsWith('User\n')) continue
    const task = block.slice(5).trimStart()
    if (task.startsWith(SWITCH_CONTEXT_PREFIX) || transferPrefixes.some(p => task.startsWith(p))) continue
    if (localSessionTitle(localExcerpt(task))) return task
  }
  return ''
}

function titleExcerpt(raw: string): string {
  return localExcerpt(titleRequest(raw))
}

function hasUsableSummaryText(value: string | undefined): value is string {
  return Boolean(value?.replaceAll('[REDACTED]', '').match(/[\p{L}\p{N}]/u))
}

export function formatLocalSummary({ request, reply }: LocalSummaryText): CloseSummaryResult | null {
  if (!hasUsableSummaryText(request)) return null
  if (!hasUsableSummaryText(reply) || request === reply) return { text: request, source: 'local' }
  const shorten = (value: string, max: number): string => value.length <= max ? value : clip(value, max - 1) + '…'
  const goal = shorten(request, 120)
  const separator = ' · Latest reply — '
  return { text: goal + separator + shorten(reply, MAX_SESSION_SUMMARY - goal.length - separator.length), source: 'local' }
}

function firstRecord(log: string): Row {
  const end = log.indexOf('\n')
  return parse(end < 0 ? log : log.slice(0, end))
}

export function extractCloseSummaryContext(cli: ModelSummaryCli, head: string, tail: string, sessionId: string, forTitle = false): SummaryContext | null {
  const first = firstRecord(head)
  const start = row(first.data)
  if (cli === 'copilot' && (first.type !== 'session.start' || start.sessionId !== sessionId)) return null
  let model: string | null = null
  // Keep the most recent messages within both a count and a character budget.
  const messages: Message[] = []
  const local: LocalSummaryText = {}
  let length = 0
  const add = (role: Message['role'], value: string): void => {
    if (forTitle && role === 'user') value = titleRequest(value)
    if (forTitle && role === 'user' && !local.request) {
      const excerpt = localExcerpt(value)
      if (localSessionTitle(excerpt)) local.request = excerpt
    } else if (!forTitle && cli === 'copilot') {
      const excerpt = localExcerpt(value)
      if (role === 'user') local.request ||= excerpt
      else if (excerpt) local.reply = excerpt
    }
    const text = clip(safeText(value), MAX_MESSAGE)
    if (!text) return
    messages.push({ role, text })
    length += text.length
    while (messages.length > MAX_MESSAGES || length > MAX_CONTEXT) length -= messages.shift()!.text.length
  }
  for (const line of tail.split('\n')) {
    const event = parse(line)
    if (cli === 'copilot') {
      const data = row(event.data)
      if (forTitle ? nestedCopilotRecord(event) || event.isMeta || event.isSidechain
        : data.parentToolCallId || event.parentToolCallId || event.agentId) continue
      if (event.type === 'session.start' || event.type === 'session.resume') {
        if (typeof data.selectedModel === 'string') model = modelId(data.selectedModel)
      } else if (event.type === 'session.model_change' || event.type === 'session.model_changed') {
        model = modelId(data.newModel ?? data.selectedModel ?? data.model)
      } else if (event.type === 'user.message' && typeof data.content === 'string') {
        add('user', data.content)
      } else if (event.type === 'assistant.message') {
        if (data.model) model = modelId(data.model)
        if (typeof data.content === 'string') add('assistant', data.content)
      }
    } else if (forTitle) {
      // Claude also writes command output and compaction summaries as user records.
      const message = messageOf(cli, event, sessionId)
      if (message) add(message.role, message.text)
    } else {
      if (event.isSidechain || event.isMeta || event.sessionId !== sessionId) continue
      const message = row(event.message)
      if (event.type === 'user' && message.role === 'user') add('user', messageText(message.content))
      if (event.type === 'assistant' && message.role === 'assistant') {
        if (message.model && message.model !== '<synthetic>') model = modelId(message.model)
        add('assistant', messageText(message.content))
      }
    }
  }
  return { model, messages, local }
}

async function readTranscript(path: string) {
  if (!(await lstat(path).catch(() => null))?.isFile()) return null
  const file = await open(path, 'r')
  try {
    const info = await file.stat()
    if (!info.isFile() || !info.size) return null
    const start = Math.max(0, info.size - MAX_LOG_TAIL)
    const tail = Buffer.alloc(info.size - start)
    const tailRead = await file.read(tail, 0, tail.length, start)
    const text = tail.toString('utf8', 0, tailRead.bytesRead)
    const end = text.lastIndexOf('\n')
    if (end < 0) return null
    const records = text.slice(start ? text.indexOf('\n') + 1 : 0, end)
    if (!start) return { head: text, tail: records }
    const firstNl = tail.subarray(0, tailRead.bytesRead).indexOf(0x0a)
    const headBytes = Math.min(start + (firstNl >= 0 ? firstNl + 1 : 0), MAX_HEAD)
    const head = Buffer.alloc(headBytes)
    const headRead = await file.read(head, 0, head.length, 0)
    return { head: head.toString('utf8', 0, headRead.bytesRead), tail: records, truncated: true }
  } finally {
    await file.close()
  }
}

/** A rollback can occur between the head and tail. Stream the bounded log,
 * retaining just the first usable goal, its turn number and one deduplication key. */
async function codexTitleGoal(path: string, id: string, signal: AbortSignal): Promise<LocalSummaryText> {
  let turns = 0
  let goal: { turn: number; request: string } | undefined
  let previous: string | undefined
  await visitSessionHistoryLines(path, (line, offset) => {
    signal.throwIfAborted()
    const event = parse(line)
    const payload = row(event.payload)
    if (offset === 0) {
      if (event.type !== 'session_meta' || typeof payload.id !== 'string' || payload.id.toLowerCase() !== id.toLowerCase()
        || row(payload.source).subagent) throw new Error('Invalid Codex session')
      return
    }
    if (event.type === 'event_msg' && payload.type === 'thread_rolled_back') {
      const count = payload.num_turns
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > turns) throw new Error('Invalid Codex rollback')
      turns -= count
      if (goal && goal.turn > turns) goal = undefined
      previous = undefined
      return
    }
    if (event.type === 'event_msg' && payload.type === 'task_started') previous = undefined
    const message = messageOf('codex', event, id)
    if (!message) return
    if (message.role === 'assistant') { previous = undefined; return }
    if (message.text === previous) return
    previous = message.text
    turns++
    if (!goal) {
      const request = titleExcerpt(message.text)
      if (localSessionTitle(request)) goal = { turn: turns, request }
    }
  }, { allowPartial: true, allowEmpty: true })
  return goal ? { request: goal.request } : {}
}

export async function readCodexSummary(sessionId: string, env: NodeJS.ProcessEnv, signal: AbortSignal, forTitle = false): Promise<LocalSummaryText> {
  let path: string | undefined
  for await (const candidate of codexSessionRollouts(sessionId, env, signal)) {
    if (path) return {}
    path = candidate
  }
  if (forTitle) return path ? codexTitleGoal(path, sessionId, signal) : {}
  const log = path && await readTranscript(path)
  if (!log) return {}
  const first = firstRecord(log.head)
  const recordedId = row(first.payload).id
  if (first.type !== 'session_meta' || typeof recordedId !== 'string' || recordedId.toLowerCase() !== sessionId.toLowerCase()) return {}
  const content = (value: unknown, type: string): string => Array.isArray(value)
    ? value.map(row).filter(part => part.type === type && typeof part.text === 'string').map(part => part.text).join('\n')
    : ''
  const local: LocalSummaryText = {}
  // Do not use response_item user text: that stream also contains context supplied by the harness.
  const scan = (records: string, includeReplies: boolean): void => {
    for (const line of records.split('\n')) {
      const event = parse(line)
      const payload = row(event.payload)
      const item = row(payload.item)
      if (event.type === 'event_msg') {
        if (payload.type === 'user_message' && typeof payload.message === 'string') {
          local.request ||= localExcerpt(payload.message)
        } else if (payload.type === 'item_completed' && item.type === 'UserMessage') {
          local.request ||= localExcerpt(content(item.content, 'text'))
        }
      } else if (includeReplies && event.type === 'response_item' && payload.type === 'message'
        && payload.role === 'assistant' && (payload.phase === 'final_answer' || payload.phase === undefined)) {
        const reply = localExcerpt(content(payload.content, 'output_text'))
        if (reply) local.reply = reply
      }
    }
  }
  if (log.truncated) {
    const headEnd = log.head.lastIndexOf('\n')
    if (headEnd >= 0) scan(log.head.slice(0, headEnd), false)
  }
  scan(log.tail, true)
  return local
}

function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { errcode?: unknown; errstr?: unknown; message?: unknown }
  if (typeof err.errcode === 'number') {
    const primary = err.errcode & 0xff
    if (primary === 5 || primary === 6) return true
  }
  const text = `${typeof err.errstr === 'string' ? err.errstr : ''} ${typeof err.message === 'string' ? err.message : ''}`
  return /\bdatabase (?:is|table is) locked\b|SQLITE_BUSY|SQLITE_LOCKED/i.test(text)
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function isModelSelectionOnly(args: string): boolean {
  const trimmed = args.trim()
  if (!trimmed || !/\s/.test(trimmed)) return true
  const match = /^([a-z0-9][a-z0-9 ._+:/-]*?)\s*\(([a-z0-9 ._+:/-]+)\)$/i.exec(trimmed)
  if (!match) return false
  const words = match[1]!.trim().split(/\s+/)
  const tier = match[2]!.trim()
  if (words.length > 5 || /\s/.test(tier)) return false
  const isTierWord = /^(?:low|medium|med|high|xhigh|max|min|auto|default|fast|thinking|pro|flash|lite|neon|carbon|helium|hydrogen)$/i.test(tier)
  const looksLikeDisplayName = words.every(word => /^[A-Z0-9][A-Za-z0-9._+-]*$/.test(word))
  return looksLikeDisplayName || (words.length === 1 && isTierWord)
}

function classifyAntigravityHistoryDisplay(display: string): 'plain' | 'slash' | null {
  const trimmed = display.trim()
  if (!trimmed) return null
  if (!trimmed.startsWith('/')) return 'plain'
  const match = /^\/([^\s]+)\s+([\s\S]+)$/.exec(trimmed)
  if (!match) return null
  const command = match[1]!.toLowerCase()
  const args = match[2]!
  if (command === 'model') return isModelSelectionOnly(args) ? null : 'slash'
  return ANTIGRAVITY_CONTROL_COMMANDS.has(command) ? null : 'slash'
}

async function readAntigravityIndex(root: string, id: string, signal: AbortSignal, forTitle: boolean) {
  const path = join(root, 'conversation_summaries.db')
  const [info, wal] = await Promise.all([path, path + '-wal'].map(file => lstat(file).catch(() => null)))
  if (!info?.isFile() || (wal && !wal.isFile()) || info.size + (wal?.size ?? 0) > MAX_ANTIGRAVITY_INDEX_BYTES) return null
  const deadline = Date.now() + ANTIGRAVITY_INDEX_RETRY_BUDGET_MS
  for (;;) {
    signal.throwIfAborted()
    let db: DatabaseSync | undefined
    let busy = false
    try {
      const connection = new DatabaseSync(path, { readOnly: true, timeout: 50 })
      db = connection
      // The CLI can publish a new chunk while the dialog is reading. Use one read snapshot for both roles and activity metadata.
      connection.exec('PRAGMA trusted_schema = OFF; BEGIN')
      const indexedStep = (role: 'user' | 'agent', latest: boolean, requireUsable = false) => {
        const body = role + '_body'
        const offsets = role + '_step_byte_offsets'
        const chunks = connection.prepare(`
          SELECT ${body} AS body, ${offsets} AS offsets FROM conversations_fts
          WHERE conversation_id = ? AND chunk_index >= 0 AND length(CAST(${body} AS BLOB)) <= ?
            AND length(${offsets}) <= ? AND length(trim(${body}, char(9, 10, 13, 32))) > 0
          ORDER BY chunk_index ${latest ? 'DESC' : 'ASC'} LIMIT 8
        `).all(id, MAX_ANTIGRAVITY_CHUNK_BYTES, MAX_ANTIGRAVITY_CHUNK_BYTES)
        for (const chunk of chunks) {
          const steps = antigravitySteps(chunk.body, chunk.offsets, forTitle && requireUsable ? titleExcerpt : localExcerpt)
          const filtered = requireUsable ? steps.filter(step => forTitle ? localSessionTitle(step.text) : hasUsableSummaryText(step.text)) : steps
          const step = filtered.at(latest ? -1 : 0)
          if (step) return step
        }
        return undefined
      }
      const request = indexedStep('user', false, true)?.text
      const latestUser = indexedStep('user', true)
      const latestReply = indexedStep('agent', true)
      let lastInput = Number.NaN
      let lastInputStep: unknown
      try {
        const summary = connection.prepare('SELECT last_user_input_time, last_user_input_step_index FROM conversation_summaries WHERE conversation_id = ?').get(id)
        if (typeof summary?.last_user_input_time === 'string') lastInput = Date.parse(summary.last_user_input_time)
        lastInputStep = summary?.last_user_input_step_index
      } catch (error) {
        if (isSqliteBusyError(error)) throw error
        /* Older indexes can have text without activity metadata. */
      }
      const indexHasLastPrompt = latestUser && (typeof lastInputStep !== 'number' || latestUser.step >= lastInputStep)
      const reply = indexHasLastPrompt && latestReply && latestReply.step > latestUser.step ? latestReply.text : undefined
      // The native activity row can still use the -1 sentinel after indexing the only user step of a finished turn.
      const initialPrompt = lastInputStep === -1 && latestUser?.step === 0 ? latestUser.text : undefined
      return { request, reply, lastInput, initialPrompt, verifiesLatestPrompt: latestUser !== undefined && latestUser.step === lastInputStep }
    } catch (error) {
      if (signal.aborted) throw signal.reason
      if (!isSqliteBusyError(error)) return null
      busy = true
    } finally {
      db?.close()
    }
    const remaining = deadline - Date.now()
    if (!busy || remaining <= 0) return null
    await waitAbortable(Math.min(ANTIGRAVITY_INDEX_RETRY_DELAY_MS, remaining), signal)
  }
}

export async function readAntigravitySummary(sessionId: string, env: NodeJS.ProcessEnv, signal: AbortSignal, forTitle = false): Promise<LocalSummaryText> {
  const root = antigravityDataRoot(env)
  const id = sessionId.toLowerCase()
  const index = await readAntigravityIndex(root, id, signal, forTitle)
  const history = await readTranscript(join(root, 'history.jsonl')).catch(() => null)
  let firstGoal = ''
  let latestTask: { kind: 'plain' | 'slash'; text: string; timestamp?: number } | undefined
  let taskCount = 0
  const scanHistory = (records: string): void => {
    for (const line of records.split('\n')) {
      const entry = parse(line)
      if (typeof entry.conversationId !== 'string' || entry.conversationId.toLowerCase() !== id
        || typeof entry.display !== 'string') continue
      const kind = classifyAntigravityHistoryDisplay(entry.display)
      if (!kind) continue
      const text = forTitle ? titleExcerpt(entry.display) : localExcerpt(entry.display)
      if (!firstGoal && (forTitle ? localSessionTitle(text) : hasUsableSummaryText(text))) firstGoal = text
      latestTask = { kind, text, ...(typeof entry.timestamp === 'number' ? { timestamp: entry.timestamp } : {}) }
      taskCount++
    }
  }
  if (history?.truncated) {
    const headEnd = history.head.lastIndexOf('\n')
    if (headEnd >= 0) scanHistory(history.head.slice(0, headEnd))
  }
  if (history) scanHistory(history.tail)
  const indexRequest = hasUsableSummaryText(index?.request) ? index.request : ''
  const request = indexRequest || firstGoal
  const singleTurnMatches = taskCount === 1 && index?.initialPrompt !== undefined
    && (latestTask?.kind === 'slash' ? Boolean(index.initialPrompt) : index.initialPrompt === latestTask?.text)
  const coversHistory = Boolean(index && latestTask
    && (index.verifiesLatestPrompt || singleTurnMatches)
    && Number.isFinite(index.lastInput) && typeof latestTask.timestamp === 'number' && latestTask.timestamp <= index.lastInput)
  if (latestTask && !coversHistory) {
    const fallback = firstGoal || indexRequest
    return fallback ? { request: fallback } : {}
  }
  return { ...(request ? { request } : {}), ...(index?.reply ? { reply: index.reply } : {}) }
}

/** Keep a bounded tail for the model while following complete user records
 * across the log. The goal and model come from the same read boundary. */
async function visitTitleHistory(path: string, signal: AbortSignal, visit: (line: string, offset: number) => void) {
  const recent = new Map<number, string>()
  const { size } = await visitSessionHistoryLines(path, (line, offset) => {
    signal.throwIfAborted()
    visit(line, offset)
    recent.set(offset, line)
  }, {
    allowPartial: true, allowEmpty: true,
    checkpoint(end) {
      for (const offset of recent.keys()) {
        if (offset >= end - MAX_LOG_TAIL) break
        recent.delete(offset)
      }
    },
  })
  return { recent, size }
}

async function readCopilotTitle(path: string, id: string, signal: AbortSignal) {
  let head = ''
  let request = ''
  const { recent } = await visitTitleHistory(path, signal, (line, offset) => {
    // Check every root, even after finding the goal. A second independent
    // session could otherwise supply the model or recent messages.
    const event = row(JSON.parse(line))
    if (offset === 0) {
      if (event.type !== 'session.start' || row(event.data).sessionId !== id || nestedCopilotRecord(event)) {
        throw new Error('Invalid Copilot session')
      }
      head = line
      return
    }
    if (nestedCopilotRecord(event)) return
    if (!head || event.type === 'session.start') throw new Error('Ambiguous Copilot session')
    if (request) return
    const message = messageOf('copilot', event, id)
    if (message?.role !== 'user') return
    const excerpt = titleExcerpt(message.text)
    if (localSessionTitle(excerpt)) request = excerpt
  })
  const context = extractCloseSummaryContext('copilot', head, [...recent.values()].join('\n'), id, true)
  if (context && request) context.local.request = request
  return context
}

/** After a rewind, Claude appends siblings. Carry the earliest goal down each
 * parent chain, retaining raw records only for the bounded model context. */
async function readClaudeTitle(path: string, id: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  interface Turn { offset: number; parent: Turn | undefined; goal: string | undefined }
  const nodes = new Map<string, Turn>()
  let first: string | undefined
  let tip = ''
  let linked = false
  const { recent, size } = await visitTitleHistory(path, signal, (line, offset) => {
    const event = parse(line)
    if (event.sessionId !== id || event.isSidechain) return
    if ('parentUuid' in event || 'logicalParentUuid' in event) linked = true
    const message = messageOf('claude', event, id)
    const boundary = event.subtype === 'compact_boundary'
    const parentId = event.parentUuid ?? (boundary ? event.logicalParentUuid : null)
    const parent = typeof parentId === 'string' ? nodes.get(parentId) : undefined
    let goal = parent?.goal
    if (!goal && message?.role === 'user') {
      const excerpt = titleExcerpt(message.text)
      if (localSessionTitle(excerpt)) {
        goal = Buffer.from(excerpt).toString() // Do not retain a slice of a large input.
        first ||= goal
      }
    }
    if (typeof event.uuid !== 'string') return
    nodes.set(event.uuid, { offset, parent, goal })
    if (message || event.isCompactSummary || boundary) tip = event.uuid
  })
  // Older logs without parent metadata are chronological.
  const leaf = nodes.get(tip)
  const active = new Set<number>()
  for (let node = leaf; node; node = node.parent) active.add(node.offset)
  const lines: string[] = []
  for (const [offset, line] of recent) {
    // A trailing /model command invalidates the model until another reply.
    if (!linked || active.has(offset) || (leaf && offset > leaf.offset && !messageOf('claude', parse(line), id))) lines.push(line)
  }
  const tail = lines.join('\n')
  const context = extractCloseSummaryContext('claude', '', tail, id, true)!
  const request = linked ? leaf?.goal : first
  context.local = request ? { request } : {}
  // A standalone /model change has no parent link. Check the chronological
  // selection too, without including any discarded messages in the prompt.
  const selected = (log: string) => modelId(claudeSelectionIn(log, size <= MAX_LOG_TAIL, id, env).selection.askedModel)
  const model = selected(tail)
  context.model = model && linked && model !== selected([...recent.values()].join('\n')) ? null : model
  return context
}

export async function readModelContext(cli: ModelSummaryCli, sessionId: string, env: NodeJS.ProcessEnv) {
  const path = await transcriptPath(cli, sessionId, env)
  const log = path && await readTranscript(path)
  if (!log) return null
  const context = extractCloseSummaryContext(cli, log.head, log.tail, sessionId)
  if (!context) return null
  if (cli === 'copilot' && log.truncated) {
    const headEnd = log.head.lastIndexOf('\n')
    const complete = headEnd >= 0 ? log.head.slice(0, headEnd) : ''
    const request = complete ? extractCloseSummaryContext(cli, log.head, complete, sessionId)?.local.request : undefined
    if (request) context.local.request = request
  }
  return context
}

export async function readTitleContext(cli: 'codex' | 'antigravity' | ModelSummaryCli, id: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  signal.throwIfAborted()
  if (cli === 'codex' || cli === 'antigravity') {
    const read = cli === 'codex' ? readCodexSummary : readAntigravitySummary
    const local = await read(id, env, signal, true)
    return { local, model: null, messages: [] }
  }
  const path = await transcriptPath(cli, id, env)
  if (!path) return null
  if (cli === 'claude') return readClaudeTitle(path, id, env, signal)
  try {
    return await readCopilotTitle(path, id, signal)
  } catch (error) {
    // Copilot may create events.jsonl only after the first request.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}
