import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { samePath } from './host-path.js'

const MAX_HEADER_BYTES = 256 * 1024
const MAX_OWNED_ROLLOUTS = 8
type Meta = Record<string, unknown> & { cwd: string }

/** Only a complete first record identifies a thread. A later record can be copied from a fork. */
export async function codexRolloutMeta(path: string): Promise<Meta | null | undefined> {
  try {
    if (!(await lstat(path)).isFile()) return null
    const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0))
    try {
      const info = await file.stat()
      if (!info.isFile()) return null
      const bytes = Buffer.alloc(Math.min(info.size, MAX_HEADER_BYTES))
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
      const end = bytes.subarray(0, bytesRead).indexOf(10)
      // Retry a partial write on the next discovery poll. Do not keep polling oversized records.
      if (end < 0) return bytesRead < MAX_HEADER_BYTES ? undefined : null
      const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end)))
      const payload = record?.payload
      return record?.type === 'session_meta' && typeof payload?.cwd === 'string' && payload.cwd ? payload : null
    } finally {
      await file.close()
    }
  } catch (error) {
    return error instanceof SyntaxError || error instanceof TypeError ? null : undefined
  }
}

/** Older interactive rollouts omit some of these fields. Never claim a child for the launching tab. */
export function isCodexUserThread(meta: Meta, id: string): boolean {
  return (meta.source === undefined || (typeof meta.source === 'string' && meta.source !== 'exec'))
    && (meta.thread_source === undefined || meta.thread_source === 'user')
    && meta.parent_thread_id == null
    && (meta.id === undefined || matchesId(meta.id, id))
    && (meta.session_id === undefined || matchesId(meta.session_id, id))
}

function matchesId(value: unknown, id: string): boolean {
  return typeof value === 'string' && value.toLowerCase() === id
}

function absoluteFolder(cwd: string): string | null {
  if (cwd.includes('\0')) return null
  if (process.platform !== 'win32') return isAbsolute(cwd) ? cwd : null
  const path = cwd.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
  return /^(?:[a-z]:[\\/]|\\\\(?![?.]\\)[^\\/]+\\[^\\/]+)/i.test(path) ? path : null
}

function guardianSource(source: unknown): boolean {
  if (!source || typeof source !== 'object' || !('subagent' in source) || Object.keys(source).length !== 1) return false
  const agent = source.subagent
  return !!agent && typeof agent === 'object' && 'other' in agent && agent.other === 'guardian' && Object.keys(agent).length === 1
}

/**
 * Codex may keep a guardian review open alongside the interactive rollout.
 * Collapse only a proven group of writable paths to its one user ID. On any
 * uncertainty return the original list so the caller reports ambiguous ownership.
 */
export async function codexOwnerIds(files: ReadonlyMap<string, string>, signal?: AbortSignal): Promise<string[]> {
  const ids = [...files.values()]
  if (ids.length < 2 || ids.length > MAX_OWNED_ROLLOUTS || new Set(ids).size !== ids.length) return ids
  let root: string | undefined
  let session: string | undefined
  let folder: string | undefined
  for (const [path, id] of files) {
    signal?.throwIfAborted()
    const meta = await codexRolloutMeta(path)
    if (!meta || !matchesId(meta.id, id) || typeof meta.session_id !== 'string' || meta.forked_from_id != null) return ids
    const cwd = absoluteFolder(meta.cwd)
    if (!cwd || (folder && !samePath(folder, cwd))) return ids
    folder ??= cwd
    session ??= meta.session_id.toLowerCase()
    if (!matchesId(meta.session_id, session)) return ids
    if (meta.source === 'cli' && meta.thread_source === 'user') {
      if (root || id !== session || meta.parent_thread_id != null) return ids
      root = id
    } else if (!guardianSource(meta.source) || meta.thread_source !== 'guardian_review'
      || id === session || !matchesId(meta.parent_thread_id, session)) return ids
  }
  return root ? [root] : ids
}
