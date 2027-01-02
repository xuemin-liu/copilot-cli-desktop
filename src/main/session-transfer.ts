import { lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { stripVTControlCharacters } from 'node:util'
import { antigravityDataRoot, codexSessionRollouts, parseAntigravityWorkspaceUris } from './agent-cli.js'
import { isForkSessionId } from './copilot-rpc.js'
import { redactDiagnosticText } from './desktop-diagnostics.js'
import { isLocalFilesystemPath } from './external-targets.js'
import { sameFolderOnDisk } from './git-discovery.js'
import { samePath } from './host-path.js'
import type { SessionCli } from './session-cli.js'
import { antigravitySteps, transcriptPath } from './session-transcript.js'
import { workspaceField } from './session-name-sync.js'
import { readRegularFile, readSlice } from './session-transfer-file.js'
import { cleanTransferText, MAX_TRANSFER_CHARS, TRANSFER_GAP, type SessionTransfer } from './session-transfer-format.js'

const HEAD_BYTES = 512 * 1024
const TAIL_BYTES = 4 * 1024 * 1024
const MAX_MESSAGES = 200
type Row = Record<string, unknown>
export type Message = { role: 'user' | 'assistant'; text: string }
const row = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}

export function redact(text: string): string {
  const clean = cleanTransferText(stripVTControlCharacters(text))
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED]')
    .replace(/[a-zA-Z0-9.+_-]{1024,}/g, '[REDACTED]')
    .replace(/\b(?:xox[baprs]-[\w-]{10,}|AIza[\w-]{35})\b/g, '[REDACTED]')
  const home = homedir()
  return redactDiagnosticText(home.length > 3 ? clean.replaceAll(home, '~') : clean)
}

// Keep the original request and newest messages, with an explicit gap if the middle was dropped.
function handoff(cli: SessionCli, messages: Message[], partial: boolean): SessionTransfer {
  const firstUser = messages.findIndex(message => message.role === 'user')
  const selected: string[] = []
  let remaining = MAX_TRANSFER_CHARS - TRANSFER_GAP.length
  const add = (message: Message, limit: number): void => {
    // Don't run diagnostic regexes over megabyte-scale single messages (for example embedded images).
    if (message.text.length > MAX_TRANSFER_CHARS) partial = true
    let text = (message.role === 'user' ? 'User' : 'Assistant') + '\n' + redact(message.text.slice(0, MAX_TRANSFER_CHARS))
    if (text.length > limit) {
      text = text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
      partial = true
    }
    selected.push(text)
    remaining -= text.length + 2
  }
  if (firstUser >= 0) add(messages[firstUser]!, messages.length === 1 ? remaining : 12_000)
  if (firstUser !== 0) partial = true
  for (let i = messages.length - 1; i > firstUser; i--) {
    if (selected.length >= MAX_MESSAGES || remaining < 100) { partial = true; break }
    add(messages[i]!, remaining)
  }
  const goal = firstUser >= 0 ? selected.shift() : undefined
  const recent = selected.reverse().join('\n\n')
  const text = goal && recent ? goal + (partial ? TRANSFER_GAP : '\n\n') + recent : goal || recent
  return { version: 1, cli, partial: partial || !text, text }
}

function parts(value: unknown, type = 'text'): string {
  return Array.isArray(value) ? value.map(row).filter(part => part.type === type && typeof part.text === 'string')
    .map(part => part.text).join('\n') : ''
}

export function nestedCopilotRecord(event: Row): boolean {
  const data = row(event.data)
  return !!(event.agentId || event.parentToolCallId || data.agentId || data.parentToolCallId || data.detachedFromSpawningParentSessionId)
}

// Forks retain the original thread's item IDs. Only recognize our entire tag.
export const CODEX_SWITCH_PREFIX = 'desktop-switch-'
const codexSwitchTag = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}-\d+$/i

export function messageOf(cli: SessionCli, event: Row, id: string): Message | null {
  if (event.agentId || event.parentToolCallId || event.isMeta || event.isSidechain) return null
  if (cli === 'copilot') {
    const data = row(event.data)
    if (nestedCopilotRecord(event) || typeof data.content !== 'string') return null
    if (event.type === 'user.message') return { role: 'user', text: data.content }
    if (event.type === 'assistant.message') return { role: 'assistant', text: data.content }
  } else if (cli === 'claude') {
    const message = row(event.message)
    if (event.sessionId !== id || event.type !== message.role || event.isCompactSummary
      || (event.type !== 'user' && event.type !== 'assistant')) return null
    const text = typeof message.content === 'string' ? message.content : parts(message.content)
    if (/^\s*<(?:bash-|command-|local-command-|system-reminder|task-notification)/i.test(text)) return null
    return { role: event.type, text }
  } else {
    // Codex also stores harness instructions as user messages. The only response items
    // we accept as user input are Desktop's tagged imports, which have no input events.
    const payload = row(event.payload)
    const item = row(payload.item)
    if (event.type === 'response_item' && payload.type === 'message' && payload.role === 'user' && typeof payload.id === 'string') {
      if (payload.id.startsWith(CODEX_SWITCH_PREFIX) && codexSwitchTag.test(payload.id.slice(CODEX_SWITCH_PREFIX.length))) {
        return { role: 'user', text: parts(payload.content, 'input_text') }
      }
    }
    if (event.type === 'event_msg') {
      if (payload.type === 'user_message' && typeof payload.message === 'string') return { role: 'user', text: payload.message }
      if (payload.type === 'item_completed' && item.type === 'UserMessage') return { role: 'user', text: parts(item.content) }
    }
    if (event.type === 'response_item' && payload.type === 'message' && payload.role === 'assistant'
      && (payload.phase === 'final_answer' || payload.phase === undefined)) {
      return { role: 'assistant', text: parts(payload.content, 'output_text') }
    }
  }
  return null
}

async function optionalFile(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
}

// Archived projects may have been removed. Resolve aliases only if the saved names differ.
export async function matchesWorkspace(recorded: unknown, cwd: string): Promise<boolean> {
  if (typeof recorded !== 'string' || !isAbsolute(recorded)) return false
  return samePath(recorded, cwd) || (isLocalFilesystemPath(recorded) && isLocalFilesystemPath(cwd)
    && await sameFolderOnDisk(recorded, cwd))
}

export async function transferLog(cli: Exclude<SessionCli, 'antigravity'>, id: string, env: NodeJS.ProcessEnv) {
  let path: string | undefined
  if (cli === 'codex') {
    for await (const match of codexSessionRollouts(id, env)) {
      if (path) return null
      path = match
    }
  } else path = await transcriptPath(cli, id, env)
  if (!path) return null
  let folder = dirname(path)
  for (let i = 0; i < (cli === 'codex' ? 4 : 2); i++) {
    if (!(await lstat(folder)).isDirectory()) return null
    folder = dirname(folder)
  }
  return path
}

async function readLog(cli: Exclude<SessionCli, 'antigravity'>, id: string, cwd: string, env: NodeJS.ProcessEnv) {
  const path = await transferLog(cli, id, env)
  if (!path) return null
  let latest: string | null = null
  if (cli === 'copilot') {
    const workspace = join(dirname(path), 'workspace.yaml')
    if (await optionalFile(workspace)) {
      latest = await readRegularFile(workspace, async (file, size) => {
        if (size > 64 * 1024) throw new Error('Unsupported workspace metadata')
        return workspaceField((await readSlice(file, 0, size)).toString(), 'cwd')
      })
    }
  }
  return readRegularFile(path, async (file, size) => {
    let partial = size > TAIL_BYTES + HEAD_BYTES
    const head = (await readSlice(file, 0, partial ? HEAD_BYTES : size)).toString()
    let records = head
    if (partial) {
      const tail = (await readSlice(file, size - TAIL_BYTES, TAIL_BYTES)).toString()
      records = head.slice(0, head.lastIndexOf('\n') + 1) + (tail.includes('\n') ? tail.slice(tail.indexOf('\n') + 1) : '')
    }
    const messages: Message[] = []
    let recorded: unknown
    let first = true
    for (const line of records.split('\n')) {
      if (!line.trim()) continue
      let event: Row
      try { event = row(JSON.parse(line)) } catch { partial = true; continue }
      if (!first && cli === 'copilot' && event.type === 'session.start') {
        if (nestedCopilotRecord(event)) continue
        return null
      }
      if (first && cli === 'copilot') {
        const data = row(event.data)
        if (event.type !== 'session.start' || nestedCopilotRecord(event) || data.sessionId !== id) return null
        recorded = latest ?? row(data.context).cwd
      } else if (first && cli === 'codex') {
        const meta = row(event.payload)
        if (event.type !== 'session_meta' || meta.id !== id) return null
        recorded = meta.cwd
      } else if (cli === 'claude' && event.sessionId === id && typeof event.cwd === 'string') {
        recorded ??= event.cwd
      }
      first = false
      const message = messageOf(cli, event, id)
      if (!message?.text.trim()) continue
      const previous = messages.at(-1)
      if (cli === 'codex' && message.role === 'user' && previous?.role === 'user' && previous.text === message.text) continue
      messages.push(message)
    }
    if (!await matchesWorkspace(recorded, cwd)) return null
    return handoff(cli, messages, partial)
  })
}

async function readIndex(id: string, cwd: string, env: NodeJS.ProcessEnv) {
  const root = antigravityDataRoot(env)
  if (!(await lstat(root)).isDirectory()) return null
  const path = join(root, 'conversation_summaries.db')
  let bytes = 0
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const info = await optionalFile(path + suffix)
    if (!info && suffix) continue
    if (!info?.isFile()) return null
    bytes += info.size
  }
  if (bytes > 64 * 1024 * 1024) return null
  const db = new DatabaseSync(path, { readOnly: true, timeout: 50 })
  try {
    db.exec('PRAGMA trusted_schema = OFF; BEGIN')
    const summaries = db.prepare(`SELECT workspace_uris, parent_conversation_id, nesting_depth FROM conversation_summaries
      WHERE conversation_id = ? LIMIT 2`).all(id)
    const summary = summaries[0]
    if (summaries.length !== 1 || summary?.parent_conversation_id !== '' || summary.nesting_depth !== 0) return null
    const folders = parseAntigravityWorkspaceUris(summary.workspace_uris)
    if (!folders.length || folders.length > 64) return null
    let matched = false
    for (const folder of folders) {
      if (await matchesWorkspace(folder, cwd)) { matched = true; break }
    }
    if (!matched) return null
    // A chunk may contain just one role. Include the beginning even if the newest chunks fill the budget.
    const readChunks = (order: 'ASC' | 'DESC', limit: number) => db.prepare(`
      SELECT chunk_index, user_body, agent_body, user_step_byte_offsets, agent_step_byte_offsets
      FROM conversations_fts WHERE conversation_id = ? AND chunk_index >= 0
        AND coalesce(length(CAST(user_body AS BLOB)), 0) + coalesce(length(CAST(agent_body AS BLOB)), 0)
          + coalesce(length(user_step_byte_offsets), 0) + coalesce(length(agent_step_byte_offsets), 0) <= 131072
      ORDER BY chunk_index ${order} LIMIT ?`).all(id, limit)
    const chunks = [...readChunks('ASC', 4), ...readChunks('DESC', 28)]
    const seen = new Set<number>()
    const steps: (Message & { step: number })[] = []
    for (const chunk of chunks) {
      const index = Number(chunk.chunk_index)
      if (!Number.isSafeInteger(index) || seen.has(index)) continue
      seen.add(index)
      for (const role of ['user', 'agent'] as const) {
        const items = antigravitySteps(chunk[role + '_body'], chunk[role + '_step_byte_offsets'], text => text.trimEnd())
        for (const item of items) steps.push({ ...item, role: role === 'agent' ? 'assistant' : 'user' })
      }
    }
    // An index can lag behind the conversation, even when all of its chunks fit.
    return handoff('antigravity', steps.sort((a, b) => a.step - b.step), true)
  } finally {
    db.close()
  }
}

export async function readTransfer(cli: SessionCli, id: string, cwd: string, env: NodeJS.ProcessEnv): Promise<SessionTransfer | null> {
  if (!isForkSessionId(id) || !isAbsolute(cwd)) return null
  return cli === 'antigravity' ? readIndex(id.toLowerCase(), cwd, env) : readLog(cli, id, cwd, env)
}
