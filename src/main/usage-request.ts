import { createHash } from 'node:crypto'
import type { UsageCounts } from './usage-types.js'

type Row = Record<string, unknown>
export const REQUIRED = ['id', 'session_id', 'model', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'created_at']
export const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const number = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Missing or invalid token counter')
  return value
}
export function timestamp(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Missing usage timestamp')
  // SQLite datetime() strings have no suffix but are UTC.
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? value.replace(' ', 'T') + 'Z' : value
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(normalized) || !Number.isFinite(Date.parse(normalized))) throw new Error('Invalid usage timestamp')
  return new Date(normalized).toISOString()
}
export function counts(row: Row): UsageCounts {
  const gross = number(row.input_tokens)
  const cacheRead = number(row.cache_read_tokens)
  const cacheWrite = number(row.cache_write_tokens)
  if (cacheRead + cacheWrite > gross) throw new Error('Cache counters exceed gross input; unsupported counter semantics')
  return { input: gross - cacheRead - cacheWrite, output: number(row.output_tokens), cacheRead, cacheWrite,
    reasoning: row.reasoning_tokens == null ? 0 : number(row.reasoning_tokens) }
}

export function requestDigest(row: Row): string {
  const identity = Object.fromEntries([...REQUIRED, 'turn_index', 'agent_id', 'parent_tool_call_id']
    .filter(key => key !== 'id').map(key => [key, row[key] ?? null]))
  return hash(identity)
}
