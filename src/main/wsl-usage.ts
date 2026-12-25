import { statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { REQUIRED, counts, hash, number, requestDigest, timestamp } from './usage-request.js'
import type { UsageCounts } from './usage-types.js'

export interface UsageCursor {
  generation: string
  id: number
  last: string
  skipped: number
}

interface RequestSample extends UsageCounts {
  at: string
  session: string
  model: string
  digest: string
}

export interface UsagePage {
  reset: boolean
  next: UsageCursor
  rows: RequestSample[]
  more: boolean
}

const PAGE_SIZE = 500
const digest = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const label = (value: unknown) => typeof value === 'string' && /^[^\x00-\x1f\x7f]{1,256}$/.test(value)
const counter = (value: number) => Number.isSafeInteger(value) && value >= 0

/** Check a guest reply before admitting a page to the usage worker. */
export function validUsagePage(page: UsagePage, previous: UsageCursor | null): boolean {
  const next = page?.next
  return !!next && digest(next.generation) && digest(next.last) && counter(next.id) && counter(next.skipped)
    && typeof page.reset === 'boolean' && typeof page.more === 'boolean'
    && (page.reset || (previous?.generation === next.generation && next.id >= previous.id && next.skipped >= previous.skipped))
    && Array.isArray(page.rows) && page.rows.length <= PAGE_SIZE
    && (next.id > (page.reset ? 0 : previous!.id) || (!page.more && !page.rows.length))
    && page.rows.every(row => row && digest(row.digest) && label(row.session) && label(row.model)
      && typeof row.at === 'string' && Number.isFinite(Date.parse(row.at)) && new Date(row.at).toISOString() === row.at
      && [row.input, row.output, row.cacheRead, row.cacheWrite, row.reasoning].every(counter))
}

/** Only direct requests travel to Desktop. Copied shutdown histories carry inherited counters. */
export function readUsagePage(path: string, previous: UsageCursor | null): UsagePage {
  const info = statSync(path)
  if (!info.isFile()) throw new Error('Usage store unavailable')
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=500; PRAGMA trusted_schema=OFF; BEGIN')
    const columns = new Set(db.prepare('PRAGMA table_info(assistant_usage_events)').all().map(row => row.name))
    if (!REQUIRED.every(name => columns.has(name))) throw new Error('Unsupported usage store')
    const optional = ['turn_index', 'agent_id', 'parent_tool_call_id', 'reasoning_tokens'].filter(name => columns.has(name))
    const fields = [...REQUIRED, ...optional].join(',')
    const select = 'SELECT ' + fields + ' FROM assistant_usage_events'
    const first = db.prepare(select + ' ORDER BY id LIMIT 1').get()
    const generation = hash([info.dev, info.ino, info.birthtimeMs, fields, first])
    const resume = previous && generation === previous.generation
      && hash(db.prepare(select + ' WHERE id=?').get(previous.id) ?? null) === previous.last
    const next = resume ? { ...previous } : { generation, id: 0, last: hash(null), skipped: 0 }
    const rows: RequestSample[] = []
    const batch = db.prepare(select + ' WHERE id>? ORDER BY id LIMIT ?').all(next.id, PAGE_SIZE + 1)
    for (const row of batch.slice(0, PAGE_SIZE)) {
      next.id = number(row.id)
      next.last = hash(row)
      if (!label(row.session_id) || !label(row.model)) { next.skipped++; continue }
      try {
        rows.push({ session: String(row.session_id), model: String(row.model), at: timestamp(row.created_at),
          ...counts(row), digest: requestDigest(row) })
      } catch { next.skipped++ }
    }
    return { reset: !resume, next, rows, more: batch.length > PAGE_SIZE }
  } finally { db.close() }
}
