import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { antigravityDataRoot, parseAntigravityWorkspaceUris } from './agent-cli.js'
import { finish, humanPrompt, progress, turn } from './conversation-records.js'
import { conversationView, MAX_TEXT, type ConversationTurn, type ConversationView } from './conversation-view.js'
import { antigravitySteps } from './session-transcript.js'
import { matchesWorkspace } from './session-transfer.js'

const invalid = 'Unsupported Antigravity history'

/** Watch both SQLite stores, including uncheckpointed writes. Neither the
 * search index nor a planner step on its own proves an answer. */
export async function antigravityFiles(id: string, env: NodeJS.ProcessEnv) {
  const root = antigravityDataRoot(env)
  const folder = join(root, 'conversations')
  if (!(await lstat(root)).isDirectory() || !(await lstat(folder)).isDirectory()) throw new Error(invalid)
  const index = join(root, 'conversation_summaries.db')
  const trajectory = join(folder, id + '.db')
  const stamp = []
  let bytes = 0
  for (const path of [index, trajectory]) {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const info = await lstat(path + suffix).catch(error => {
        if (error.code === 'ENOENT' && suffix) return null
        throw error
      })
      if (info) {
        if (!info.isFile()) throw new Error(invalid)
        bytes += info.size
        if (bytes > 256 * 1024 * 1024) throw new RangeError()
      }
      // A read-only connection can create an empty WAL and update its
      // shared-memory index. Validate both files above, but only a nonempty
      // WAL can carry new page data. Keep watching checkpoints in the DB.
      if (suffix === '-shm') continue
      stamp.push(!info || (suffix === '-wal' && !info.size) ? null
        : [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs])
    }
  }
  return { index, trajectory, stamp: JSON.stringify(stamp) }
}

function query<T>(file: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { readOnly: true, timeout: 50 })
  try {
    db.exec('PRAGMA trusted_schema = OFF; BEGIN')
    return read(db)
  } finally { db.close() }
}

function trajectorySteps(db: DatabaseSync, id: string) {
  const rows = db.prepare('SELECT cascade_id FROM trajectory_meta LIMIT 2').all()
  if (rows.length !== 1 || rows[0]!.cascade_id !== id || db.prepare('SELECT 1 FROM parent_references LIMIT 1').get()) throw new Error(invalid)
  const steps = db.prepare('SELECT idx, step_type, status FROM steps ORDER BY idx LIMIT 50001').all()
  if (steps.length > 50000) throw new RangeError()
  if (steps.some((s, i) => s.idx !== i || !Number.isSafeInteger(s.step_type) || !Number.isSafeInteger(s.status))) throw new Error(invalid)
  return steps
}

function indexedSteps(db: DatabaseSync, id: string, steps: ReturnType<typeof trajectorySteps>) {
  const rows = db.prepare('SELECT workspace_uris, parent_conversation_id, nesting_depth, non_top_level, status, not_fully_idle, '
    + 'has_waiting_steps FROM conversation_summaries WHERE conversation_id = ? AND length(workspace_uris) <= 65536 LIMIT 2').all(id)
  const summary = rows[0]
  if (rows.length !== 1 || !summary || summary.parent_conversation_id !== '' || summary.nesting_depth !== 0
    || summary.non_top_level !== 0 || typeof summary.workspace_uris !== 'string') throw new Error(invalid)
  const folders = parseAntigravityWorkspaceUris(summary.workspace_uris)
  if (!folders.length || folders.length > 64 || folders.length !== JSON.parse(summary.workspace_uris).length) throw new Error(invalid)
  const idle = summary.status === 'CASCADE_RUN_STATUS_IDLE' && summary.not_fully_idle === 0 && summary.has_waiting_steps === 0
  const text = new Map<number, string>()
  // Bound the values before they cross from SQLite into the main process.
  // Some FTS indices store chunk numbers as text. -1 holds summary metadata.
  const chunks = db.prepare(`
    SELECT chunk_index, user_body, agent_body, user_step_byte_offsets, agent_step_byte_offsets
    FROM conversations_fts WHERE conversation_id = ? AND CAST(chunk_index AS INTEGER) >= 0
      AND coalesce(length(CAST(user_body AS BLOB)), 0) + coalesce(length(CAST(agent_body AS BLOB)), 0)
        + coalesce(length(user_step_byte_offsets), 0) + coalesce(length(agent_step_byte_offsets), 0) <= 1048576
    ORDER BY CAST(chunk_index AS INTEGER) LIMIT 257`).iterate(id)
  let count = 0
  let remaining = MAX_TEXT * 2
  for (const chunk of chunks) {
    if (count >= 256) throw new RangeError()
    if (chunk.chunk_index !== count && chunk.chunk_index !== String(count)) throw new Error(invalid)
    count++
    for (const role of ['user', 'agent'] as const) {
      const body = chunk[role + '_body']
      const offsets = chunk[role + '_step_byte_offsets']
      if ((body === '' || body == null) && (offsets == null || (offsets instanceof Uint8Array && !offsets.length))) continue
      if (typeof body !== 'string' || !(offsets instanceof Uint8Array)) throw new Error(invalid)
      if ((remaining -= body.length + offsets.length) < 0) throw new RangeError()
      if (!body && Buffer.from(offsets).toString() === '[]') continue
      const values = antigravitySteps(body, offsets, value => value)
      if (!values.length || values.map(v => v.text).join('') !== body) throw new Error(invalid)
      for (const value of values) {
        if (steps[value.step]?.step_type !== (role === 'user' ? 14 : 15) || text.has(value.step)) throw new Error(invalid)
        text.set(value.step, value.text)
      }
    }
  }
  return { text, idle, folders }
}

export async function antigravityConversation(id: string, cwd: string, files: Awaited<ReturnType<typeof antigravityFiles>>): Promise<ConversationView> {
  const steps = query(files.trajectory, db => trajectorySteps(db, id))
  const { text, idle, folders } = query(files.index, db => indexedSteps(db, id, steps))
  for (const folder of folders) if (!await matchesWorkspace(folder, cwd)) throw new Error(invalid)
  const turns: ConversationTurn[] = []
  for (let i = 0; i < steps.length; i++) {
    if (steps[i]!.step_type !== 14) continue
    const prompt = text.get(i)
    if (!prompt) {
      if (i === steps.length - 1 && turns.length) break
      return { kind: 'waiting' }
    }
    if (!humanPrompt(prompt)) continue
    const request = turn([prompt])
    turns.push(request)
    let end = i
    let completed = steps[i]!.status === 3
    while (end + 1 < steps.length && steps[end + 1]!.step_type !== 14) {
      if (steps[++end]!.status !== 3) completed = false
    }
    // A trailing unknown step (including 132), missing final index entry or
    // pending tool must not turn earlier planner commentary into an answer.
    // Earlier planner text is an update instead.
    const settled = end !== steps.length - 1 || idle
    const answer = settled && completed && steps[end]!.step_type === 15 ? text.get(end) ?? null : null
    for (let step = i + 1; step <= end; step++) {
      if (steps[step]!.status === 3 && (step !== end || !answer)) progress(request, text.get(step) ?? null)
    }
    if (!settled) break
    finish(request, answer)
  }
  return conversationView(turns)
}
