// Shared by Desktop and the Linux worker. Keep model providers and their settings out of this module.
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { antigravityDataRoot, claudeSelectionIn, codexSessionRollouts } from './agent-cli.js'
import { typedSkill } from './conversation-claude.js'
import { redactDiagnosticText } from './desktop-diagnostics.js'
import { normalizeSessionSummary } from './desktop-session-catalog.js'
import { MEETING_MARKER_PREFIX } from './meeting-messages.js'
import { antigravitySteps, transcriptPath } from './session-transcript.js'
import { visitSessionHistoryLines } from './session-history.js'
import { SWITCH_CONTEXT_PREFIX, TRANSFER_END, TRANSFER_GAP, transferPreamble } from './session-transfer-format.js'
import { messageOf, nestedCopilotRecord } from './session-transfer.js'
import { localSessionTitle, requestTitle, type TitleSource, withoutTitleGreeting } from './session-title.js'
import { clearlyStrongerGoal, TitleCandidates } from './session-title-ranker.js'
import { MAX_SESSION_SUMMARY } from './session-name.js'
import type { CloseSummaryResult } from './session-close-summary.js'
import type { SessionCli } from './session-cli.js'
import { explicitModelId as modelId, type HistoryAction } from './wsl-history-model.js'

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
  'add-dir', 'agents', 'artifact', 'branch', 'btw', 'changelog', 'clear', 'compact',
  'config', 'context', 'conversation', 'copy', 'credentials', 'creds', 'credits',
  'detach', 'diff', 'effort', 'exit', 'feedback', 'fork', 'help', 'hooks', 'keybindings',
  'logout', 'mcp', 'migrate-agent-settings', 'new', 'open', 'permissions', 'plugin',
  'plugins', 'projects', 'quit', 'quota', 'record', 'remote-control', 'rename', 'resume',
  'rewind', 'settings', 'skills', 'statusline', 'switch', 'tasks', 'theme', 'thinking',
  'title', 'undo', 'upgrade', 'usage', 'voice',
])

export type Row = Record<string, unknown>
export type Message = { role: 'user' | 'assistant'; text: string }
interface SummaryContext {
  model: string | null
  messages: Message[]
  local: LocalSummaryText
}
interface LocalSummaryText extends TitleSource { reply?: string }
export const row = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}

export function parse(text: string): Row {
  try { return row(JSON.parse(text)) } catch { return {} }
}

function redactText(text: string): string {
  return redactDiagnosticText(text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED]'))
}

function safeText(text: string): string {
  return redactText(text).replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim()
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

function withoutCode(raw: string): string {
  return raw
    .replace(/[\x60~]{3}[\s\S]*?(?:[\x60~]{3}|$)/g, ' ')
    .replace(/(?<![\w+/-])[A-Fa-f\d]{40,}(?![\w+/-])|(?<![\w+/-])[A-Za-z\d+/_-]{48,}={0,2}(?![\w+/-])/g, '[REDACTED]')
}

function localExcerpt(raw: string): string {
  return cleanCloseSummary(withoutCode(raw))
}

const transferPrefixes = [transferPreamble(false), transferPreamble(true)]

/** Desktop wraps pasted history and agent switches in instructions.
 * Strip those before whitespace folding or truncation obscures the boundary. */
function* titleRequests(raw: string): Generator<string> {
  const text = raw.trimStart()
  const prefix = transferPrefixes.find(p => text.startsWith(p))
  if (!prefix) { yield text; return }
  // An import can itself contain pasted history. Each end marker returns to the
  // user's own input, even when the last quoted speaker was the assistant.
  const body = text.slice(prefix.length).trimStart().replace(/\r\n?/g, '\n')
    .replaceAll(TRANSFER_GAP, '\n\n').replaceAll(TRANSFER_END, '\n\nUser\n')
  const labeled = /^(?:User|Assistant|System)\n/.test(body) ? body : 'User\n' + body
  for (const block of labeled.split(/\n\n(?=(?:User|Assistant|System)\n)/)) {
    if (!block.startsWith('User\n')) continue
    const task = block.slice(5).trimStart()
    if (!transferPrefixes.some(p => task.startsWith(p))) yield task
  }
}

function titleClauses(task: string): string[] {
  // Split only bounded windows, even for a multi-megabyte paste with a
  // newline after every word. Avoid starting mid-token in the tail window.
  const boundary = /(?<=[.!?;])(?<!^[ \t]*\d{1,4}\.)\s+|(?<=[。！？；])|\r?\n+/mu
  const window = 8192
  const clauses = task.length <= 2 * window ? task.split(boundary)
    : [...task.slice(0, window).split(boundary, 16), ...task.slice(-window).split(boundary).slice(1)]
  return clauses.length <= 32 ? clauses : [...clauses.slice(0, 16), ...clauses.slice(-16)]
}

// A low score on its own does not make a sentence a preamble. Only compare
// clauses when the user signals a new request. Keep lists and logs together.
const heading = /^(?:(?:please )?(?:do )?(?:the following|these things)|tasks?|steps?|instructions?|context|background|(?:here is )?(?:my |the )?request)[:：.。]?$/iu
const acknowledgement = /^(?:(?:thanks|thank you)(?: for [^,，:：;；.!?]+)?|(?:looks|sounds) good(?: to me)?|(?:that |this )?(?:makes sense|helps)|got it|great|okay|ok|谢谢|好的)[.!。！]*$/iu
const requestLead = /^(?:(?:now|next|instead|actually|please|kindly|could you|can you|would you)\b|请|接下来|现在)/iu

function requestExcerpt(clean: string): string {
  const clauses = titleClauses(clean)
  const item = /^\s*(?:[-*+•]|\d+[.)])\s+/u
  let start = -1
  let opening = ''
  for (const [i, clause] of clauses.entries()) {
    const text = cleanCloseSummary(clause.replace(item, ''))
    if (!localSessionTitle(text)) continue
    const previous = withoutTitleGreeting(opening)
    if (previous && !heading.test(previous) && !acknowledgement.test(previous)) {
      if (item.test(clause) || !requestLead.test(text) || !clearlyStrongerGoal(text, opening)) break
    }
    start = i
    opening = text
    if (item.test(clause) || /[?？]$/.test(text) || (/[:：]$/.test(text) && !heading.test(withoutTitleGreeting(text)))) break
  }
  if (!opening) return ''
  // Local extraction uses only the first line. Preserve the surrounding
  // redacted text for the model even when the local choice was mistaken.
  const context = cleanCloseSummary(clauses.filter((_, i) => i !== start).join(' '))
  if (!context) return opening
  const reserved = start > 0 ? Math.min(context.length + 1, MAX_SESSION_SUMMARY / 2) : 0
  // Reserving space for context must not cut off the goal after a long
  // path or other content omitted from the display title.
  const shortened = clip(opening, MAX_SESSION_SUMMARY - reserved)
  const first = shortened === opening || localSessionTitle(shortened) === localSessionTitle(opening) ? shortened : opening
  return clip(first + '\n' + context, MAX_SESSION_SUMMARY)
}

function titleExcerpt(raw: string): string {
  const choices = new TitleCandidates()
  // A truncated import can end in an open fence. Bound redaction to each
  // speaker block so it cannot swallow or expose the user's appended text.
  for (const task of titleRequests(raw)) {
    if (task.startsWith(SWITCH_CONTEXT_PREFIX) || task.startsWith(MEETING_MARKER_PREFIX)
      || /^\[Request interrupted by user\b/i.test(task)) continue
    const clean = redactText(withoutCode(task)).replace(/\d{7,}/g, '[REDACTED]')
    choices.add(requestExcerpt(clean))
  }
  // Do not keep a slice of a large record alive while following a branch.
  return Buffer.from(choices.request).toString()
}

function injectedCopilotPrompt(data: Row): boolean {
  return Boolean(data.isAutopilotContinuation || data.source)
}

/** messageOf drops a typed skill together with local commands such as /model. For a title its arguments are the request. */
function claudeTitleMessage(event: Row, id: string): Message & { skill?: true } | null {
  const message = messageOf('claude', event, id)
  if (message || event.sessionId !== id) return message
  const skill = typedSkill(event)
  return skill && { role: 'user', text: skill.args.trim(), skill: true }
}

function titleSelection(choices: TitleCandidates): LocalSummaryText {
  const request = choices.request
  return request ? { request, candidates: choices.shortlist() } : {}
}

async function rankActiveTurns(turns: string[], signal: AbortSignal): Promise<LocalSummaryText> {
  const choices = new TitleCandidates()
  for (const [i, text] of turns.entries()) {
    if (i && i % 512 === 0) await setImmediate()
    signal.throwIfAborted()
    choices.add(text)
  }
  return titleSelection(choices)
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
    if (forTitle) {
      value = role === 'user' ? titleExcerpt(value) : withoutCode(value).replace(/\d{7,}/g, '[REDACTED]')
    } else if (cli === 'copilot') {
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
        if (!forTitle || !injectedCopilotPrompt(data)) add('user', data.content)
      } else if (event.type === 'assistant.message') {
        if (data.model) model = modelId(data.model)
        if (typeof data.content === 'string') add('assistant', data.content)
      }
    } else if (forTitle) {
      // Claude also writes command output and compaction summaries as user records.
      const message = claudeTitleMessage(event, sessionId)
      if (message) add(message.role, message.text)
    } else {
      // The offline text takes only what the person asked and what Claude answered: no command records, compaction
      // summaries, or replies Claude Code wrote itself, such as an API error. The model input below stays as it was.
      const spoken = claudeTitleMessage(event, sessionId)
      if (spoken && !(spoken.role === 'assistant' && (row(event.message).model === '<synthetic>' || event.isApiErrorMessage))) {
        const excerpt = localExcerpt(spoken.text)
        if (spoken.role === 'user') local.request ||= excerpt
        else if (excerpt) local.reply = excerpt
      }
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

/** A deep rollback can remove every top choice. Keep one short excerpt per
 * turn (even an empty slot counts) and only shortlist the surviving turns. */
async function codexTitleGoal(path: string, id: string, signal: AbortSignal, summary: boolean): Promise<LocalSummaryText> {
  let reply: string | undefined
  const turns: string[] = []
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
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > turns.length) throw new Error('Invalid Codex rollback')
      turns.length -= count
      reply = undefined
      previous = undefined
      return
    }
    if (event.type === 'event_msg' && payload.type === 'task_started') previous = undefined
    const message = messageOf('codex', event, id)
    if (!message) return
    if (message.role === 'assistant') {
      if (summary && turns.length && (!payload.phase || payload.phase === 'final_answer')) reply = localExcerpt(message.text)
      previous = undefined
      return
    }
    if (message.text === previous) return
    previous = message.text
    turns.push(titleExcerpt(message.text))
  }, { allowPartial: true, allowEmpty: true })
  if (summary) {
    const request = turns.find(hasUsableSummaryText)
    return request ? { request, ...(reply ? { reply } : {}) } : {}
  }
  return rankActiveTurns(turns, signal)
}

export async function readCodexSummary(sessionId: string, env: NodeJS.ProcessEnv, signal: AbortSignal, forTitle: boolean | 'model' = false): Promise<LocalSummaryText> {
  let path: string | undefined
  for await (const candidate of codexSessionRollouts(sessionId, env, signal)) {
    if (path) return {}
    path = candidate
  }
  if (forTitle) return path ? codexTitleGoal(path, sessionId, signal, forTitle === 'model') : {}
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
  const isTierWord = /^(?:none|low|medium|med|high|xhigh|max|min|auto|default|fast|thinking|pro|flash|lite|neon|carbon|helium|hydrogen|argon)$/i.test(tier)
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

async function readAntigravityIndex(root: string, id: string, signal: AbortSignal, forTitle: boolean, linux: boolean) {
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
      const indexedRequests = new Map<number, string>()
      // Linux Antigravity 1.6.6 can store a user's first prompt in the preview without creating
      // a search table or history.jsonl. Stream mode marks even a root session non_top_level.
      // Use the same parent and depth check as native session discovery.
      if (linux && !connection.prepare("SELECT 1 FROM sqlite_master WHERE name = 'conversations_fts'").get()) {
        const entries = connection.prepare(`
          SELECT CASE WHEN length(CAST(preview AS BLOB)) <= ? THEN preview END AS preview
          FROM conversation_summaries WHERE conversation_id = ? AND step_count > 0
            AND parent_conversation_id = '' AND nesting_depth = 0 LIMIT 2
        `).all(MAX_ANTIGRAVITY_CHUNK_BYTES, id)
        const raw = entries.length === 1 ? entries[0]?.preview : null
        const preview = typeof raw === 'string' && classifyAntigravityHistoryDisplay(raw) ? titleExcerpt(raw) : ''
        return { preview, indexedRequests, lastInput: Number.NaN, verifiesLatestPrompt: false }
      }
      const indexedStep = (role: 'user' | 'agent', latest: boolean, requireUsable = false) => {
        const body = role + '_body'
        const offsets = role + '_step_byte_offsets'
        const chunks = connection.prepare(`
          SELECT ${body} AS body, ${offsets} AS offsets FROM conversations_fts
          WHERE conversation_id = ? AND chunk_index >= 0 AND length(CAST(${body} AS BLOB)) <= ?
            AND length(${offsets}) <= ? AND length(trim(${body}, char(9, 10, 13, 32))) > 0
          ORDER BY chunk_index ${latest ? 'DESC' : 'ASC'} LIMIT 8
        `).all(id, MAX_ANTIGRAVITY_CHUNK_BYTES, MAX_ANTIGRAVITY_CHUNK_BYTES)
        let selected: { step: number; text: string } | undefined
        for (const chunk of chunks) {
          const steps = antigravitySteps(chunk.body, chunk.offsets, forTitle ? value => value.trim() : localExcerpt)
          // Acknowledgements and controls still prove how far indexing got.
          // Only the title candidates need to pass the stricter text filter.
          if (forTitle) {
            for (const { step, text } of steps) {
              if (indexedRequests.has(step) || !classifyAntigravityHistoryDisplay(text)) continue
              const excerpt = titleExcerpt(text)
              if (excerpt) indexedRequests.set(step, excerpt)
            }
          }
          const filtered = requireUsable ? steps.filter(step => forTitle ? indexedRequests.has(step.step) : hasUsableSummaryText(step.text)) : steps
          selected ??= filtered.at(latest ? -1 : 0)
          if (selected && !forTitle) break
        }
        if (!forTitle || !selected) return selected
        return { step: selected.step, text: indexedRequests.get(selected.step) ?? '' }
      }
      const request = indexedStep('user', false, true)?.text
      const latestUser = indexedStep('user', true)
      const latestReply = forTitle ? undefined : indexedStep('agent', true)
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
      return { request, reply, lastInput, initialPrompt, indexedRequests, verifiesLatestPrompt: latestUser !== undefined && latestUser.step === lastInputStep }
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

export async function readAntigravitySummary(sessionId: string, env: NodeJS.ProcessEnv, signal: AbortSignal, forTitle = false, linux = false): Promise<LocalSummaryText> {
  const root = antigravityDataRoot(env)
  const id = sessionId.toLowerCase()
  const index = await readAntigravityIndex(root, id, signal, forTitle, linux)
  const history = await readTranscript(join(root, 'history.jsonl')).catch(() => null)
  let firstGoal = ''
  let sawConversation = false
  const historyRequests: { text: string; timestamp: unknown }[] = []
  let latestTask: { kind: 'plain' | 'slash'; text: string; timestamp?: number } | undefined
  let taskCount = 0
  const scanHistory = (records: string): void => {
    for (const line of records.split('\n')) {
      const entry = parse(line)
      if (typeof entry.conversationId !== 'string' || entry.conversationId.toLowerCase() !== id) continue
      sawConversation = true
      if (typeof entry.display !== 'string') continue
      const kind = classifyAntigravityHistoryDisplay(entry.display)
      if (!kind) continue
      const text = forTitle ? titleExcerpt(entry.display) : localExcerpt(entry.display)
      if (forTitle && text) historyRequests.push({ text, timestamp: entry.timestamp })
      if (!firstGoal && hasUsableSummaryText(text)) firstGoal = text
      latestTask = { kind, text, ...(typeof entry.timestamp === 'number' ? { timestamp: entry.timestamp } : {}) }
      taskCount++
    }
  }
  if (history?.truncated) {
    const headEnd = history.head.lastIndexOf('\n')
    if (headEnd >= 0) scanHistory(history.head.slice(0, headEnd))
  }
  if (history) scanHistory(history.tail)
  // history.jsonl is shared. Other conversations cannot disqualify this launch's native preview.
  if (!sawConversation && index?.preview) return { request: index.preview }
  const indexRequest = hasUsableSummaryText(index?.request) ? index.request : ''
  const request = indexRequest || firstGoal
  const singleTurnMatches = taskCount === 1 && index?.initialPrompt !== undefined
    && (latestTask?.kind === 'slash' ? Boolean(index.initialPrompt) : index.initialPrompt === latestTask?.text)
  const coversHistory = Boolean(index && latestTask
    && (index.verifiesLatestPrompt || singleTurnMatches)
    && Number.isFinite(index.lastInput) && typeof latestTask.timestamp === 'number' && latestTask.timestamp <= index.lastInput)
  if (forTitle) {
    const choices = new TitleCandidates()
    // Index step numbers and history timestamps have no common order unless
    // the last indexed prompt and its timestamp can be verified together.
    const timed = index?.verifiesLatestPrompt && Number.isFinite(index.lastInput)
      && historyRequests.every(entry => typeof entry.timestamp === 'number')
    if (index && (coversHistory || timed || !historyRequests.length)) {
      for (const [, text] of [...index.indexedRequests].sort(([a], [b]) => a - b)) choices.add(text)
      if (timed) for (const entry of historyRequests) {
        if (typeof entry.timestamp === 'number' && entry.timestamp > index.lastInput) choices.add(entry.text)
      }
    } else {
      for (const entry of historyRequests) choices.add(entry.text)
    }
    return titleSelection(choices)
  }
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
  const choices = new TitleCandidates()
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
    if (event.type !== 'user.message' || injectedCopilotPrompt(row(event.data))) return
    const message = messageOf('copilot', event, id)
    if (message?.role === 'user') choices.add(titleExcerpt(message.text))
  })
  const context = extractCloseSummaryContext('copilot', head, [...recent.values()].join('\n'), id, true)
  if (context) context.local = titleSelection(choices)
  return context
}

/** Claude appends siblings after a rewind. Only the final leaf determines
 * which user excerpts can compete for the title. */
async function readClaudeTitle(path: string, id: string, env: NodeJS.ProcessEnv, signal: AbortSignal, crossProvider: boolean) {
  interface Turn { offset: number; parent: Turn | undefined; goal: string | undefined; task: boolean }
  const nodes = new Map<string, Turn>()
  const chronological = new TitleCandidates()
  const saved: Pick<TitleSource, 'customTitle' | 'aiTitle'> = {}
  let madeUp: { title: string; offset: number } | undefined
  let firstPrompt: number | undefined
  let firstTask: number | undefined
  let tip = ''
  let linked = false
  const { recent, size } = await visitTitleHistory(path, signal, (line, offset) => {
    const event = parse(line)
    if (event.sessionId !== id || event.isSidechain) return
    // These records have no uuid. A later one replaces the earlier name even if it was cleared or can't be shown.
    if (!event.agentId && !event.parentToolCallId) {
      if (event.type === 'custom-title') saved.customTitle = typeof event.customTitle === 'string' ? event.customTitle : ''
      if (event.type === 'ai-title') {
        const title = typeof event.aiTitle === 'string' ? event.aiTitle : ''
        // Claude writes the same title again as the chat goes on. Keep the place where it first appeared.
        if (title !== madeUp?.title) madeUp = { title, offset }
      }
    }
    if ('parentUuid' in event || 'logicalParentUuid' in event) linked = true
    const message = claudeTitleMessage(event, id)
    const boundary = event.subtype === 'compact_boundary'
    const parentId = event.parentUuid ?? (boundary ? event.logicalParentUuid : null)
    const parent = typeof parentId === 'string' ? nodes.get(parentId) : undefined
    const goal = message?.role === 'user' ? titleExcerpt(message.text) : undefined
    if (!linked && goal) chronological.add(goal)
    if (message?.role === 'user') firstPrompt ??= offset
    // A typed skill is a task even if its arguments hold no words for a name, such as a URL.
    const task = !!message?.skill || !!(goal && requestTitle({ request: goal }))
    if (!linked && task) firstTask ??= offset
    if (typeof event.uuid !== 'string') return
    nodes.set(event.uuid, { offset, parent, goal, task })
    if (message || event.isCompactSummary || boundary) tip = event.uuid
  })
  // Older logs without parent metadata are chronological.
  const leaf = nodes.get(tip)
  const active = new Set<number>()
  const requests: string[] = []
  if (linked) firstTask = undefined
  for (let node = leaf; node; node = node.parent) {
    active.add(node.offset)
    if (node.goal) requests.push(node.goal)
    if (node.task) firstTask = node.offset
  }
  // A title made up for a greeting, or for a request that was rewound, doesn't describe the task that followed.
  // Claude names the first prompt while saving it, so that title can land just before the prompt itself.
  if (madeUp && firstTask !== undefined && firstPrompt !== undefined
    && (firstTask < madeUp.offset || (firstTask === firstPrompt && madeUp.offset < firstPrompt))) saved.aiTitle = madeUp.title
  const lines: string[] = []
  for (const [offset, line] of recent) {
    if (crossProvider) {
      const event = parse(line)
      if (event.isApiErrorMessage || row(event.message).model === '<synthetic>') continue
    }
    // A trailing /model command invalidates the model until another reply.
    if (!linked || active.has(offset) || (leaf && offset > leaf.offset && !claudeTitleMessage(parse(line), id))) lines.push(line)
  }
  const tail = lines.join('\n')
  const context = extractCloseSummaryContext('claude', '', tail, id, true)!
  context.local = { ...linked ? await rankActiveTurns(requests.reverse(), signal) : titleSelection(chronological), ...saved }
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
  if (log.truncated) {
    const headEnd = log.head.lastIndexOf('\n')
    const complete = headEnd >= 0 ? log.head.slice(0, headEnd) : ''
    const request = complete ? extractCloseSummaryContext(cli, log.head, complete, sessionId)?.local.request : undefined
    if (request) context.local.request = request
  }
  return context
}

/** The WSL cross-provider route uses the title reader's active turns, code and command filters.
 * A short list of actual requests and the latest reply is sufficient for either action. */
export async function historyModelMessages(cli: SessionCli, id: string, env: NodeJS.ProcessEnv, action: HistoryAction, signal: AbortSignal): Promise<Message[]> {
  const context = action === 'summary' && (cli === 'codex' || cli === 'antigravity')
    ? { local: cli === 'codex' ? await readCodexSummary(id, env, signal, 'model') : await readAntigravitySummary(id, env, signal, false, true), messages: [] }
    : await readTitleContext(cli, id, env, signal, true)
  const request = context?.local.request
  if (!context || !hasUsableSummaryText(request)) return []
  const clean = (text: string) => localExcerpt(text).replace(/\d{7,}/g, '[REDACTED]')
  const requests = (context.local.candidates ?? [request]).map(clean).filter(hasUsableSummaryText)
  const messages: Message[] = requests.slice(0, MAX_MESSAGES - 1).map(text => ({ role: 'user', text }))
  const reply = context.local.reply ?? context.messages.findLast(message => message.role === 'assistant')?.text
  if (messages.length && reply && hasUsableSummaryText(clean(reply))) messages.push({ role: 'assistant', text: clean(reply) })
  return messages
}

export async function readTitleContext(cli: 'codex' | 'antigravity' | ModelSummaryCli, id: string, env: NodeJS.ProcessEnv, signal: AbortSignal, linux = false) {
  signal.throwIfAborted()
  if (cli === 'codex' || cli === 'antigravity') {
    const local = cli === 'codex' ? await readCodexSummary(id, env, signal, true) : await readAntigravitySummary(id, env, signal, true, linux)
    return { local, model: null, messages: [] }
  }
  const path = await transcriptPath(cli, id, env)
  if (!path) return null
  if (cli === 'claude') return readClaudeTitle(path, id, env, signal, linux)
  try {
    return await readCopilotTitle(path, id, signal)
  } catch (error) {
    // Copilot may create events.jsonl only after the first request.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}
