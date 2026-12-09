import { lstat, opendir, realpath } from 'node:fs/promises'
import { hostPath } from './host-path.js'
import { isLocalFilesystemPath } from './external-targets.js'
import { normalizeRelativePath, resolveInRoot, type OpenFileResult } from './file-view.js'

export interface WorkspaceFolderEntry { name: string; kind: 'folder' | 'file' }
export interface WorkspaceFolderListing { entries: WorkspaceFolderEntry[]; truncated: boolean }

export const WORKSPACE_FOLDER_SCAN_LIMIT = 1_000

export function isWorkspaceFolderRoot(root: unknown): root is string {
  return typeof root === 'string' && hostPath.isAbsolute(root) && isLocalFilesystemPath(root)
}

function validRelativePath(value: unknown): value is string {
  return typeof value === 'string' && normalizeRelativePath(value) === value && !hostPath.parse(value).root
    && (process.platform !== 'win32' || !value.includes(':'))
}

type WorkspaceEntry =
  | { ok: true; absolute: string; canonical: string; realRoot: string; dev: bigint; ino: bigint }
  | Extract<OpenFileResult, { ok: false }>

/** Resolve the configured root first, then refuse links anywhere below it. */
export async function workspaceFolderEntry(root: string, relative: unknown, kind: 'folder' | 'file'): Promise<WorkspaceEntry> {
  const path = validRelativePath(relative) || (kind === 'folder' && relative === '') ? relative : null
  if (!isWorkspaceFolderRoot(root) || path === null) {
    return { ok: false, reason: 'outside-workspace' }
  }
  const realRoot = await realpath(root).catch(() => null)
  if (!realRoot) return { ok: false, reason: 'missing' }
  if (!isWorkspaceFolderRoot(realRoot)) return { ok: false, reason: 'outside-workspace' }
  let absolute = realRoot
  let info = await lstat(realRoot, { bigint: true }).catch(() => null)
  for (const name of path === '' ? [] : path.split('/')) {
    if (!info?.isDirectory()) return { ok: false, reason: 'missing' }
    absolute = hostPath.join(absolute, name)
    info = await lstat(absolute, { bigint: true }).catch(() => null)
    if (info?.isSymbolicLink()) return { ok: false, reason: 'outside-workspace' }
  }
  if (!info || !(kind === 'folder' ? info.isDirectory() : info.isFile())) return { ok: false, reason: 'missing' }
  if (path === '') return { ok: true, absolute, canonical: '', realRoot, dev: info.dev, ino: info.ino }
  const resolved = await resolveInRoot(realRoot, path)
  if (!resolved.ok) return { ok: false, reason: resolved.reason === 'outside' ? 'outside-workspace' : 'missing' }
  absolute = hostPath.join(realRoot, resolved.canonical)
  const current = await lstat(absolute, { bigint: true }).catch(() => null)
  if (!current || current.dev !== info.dev || current.ino !== info.ino) return { ok: false, reason: 'missing' }
  return { ok: true, absolute, canonical: resolved.canonical, realRoot, dev: info.dev, ino: info.ino }
}

export async function listWorkspaceFolder(root: string, relative: unknown): Promise<WorkspaceFolderListing> {
  const before = await workspaceFolderEntry(root, relative, 'folder')
  if (!before.ok) throw new Error(before.reason === 'outside-workspace' ? 'This folder is outside the workspace or linked.' : 'This folder is unavailable.')
  const directory = await opendir(before.absolute).catch(() => null)
  if (!directory) throw new Error('This folder could not be read.')
  const entries: WorkspaceFolderEntry[] = []
  let truncated = false
  try {
    for (let count = 0; ; count++) {
      const entry = await directory.read()
      if (!entry) break
      if (count === WORKSPACE_FOLDER_SCAN_LIMIT) { truncated = true; break }
      const path = before.canonical ? `${before.canonical}/${entry.name}` : entry.name
      if (!validRelativePath(path) || entry.isSymbolicLink()) continue
      if (entry.isDirectory()) entries.push({ name: entry.name, kind: 'folder' })
      else if (entry.isFile()) entries.push({ name: entry.name, kind: 'file' })
    }
  } finally { await directory.close() }
  const after = await workspaceFolderEntry(root, relative, 'folder')
  if (!after.ok || before.dev !== after.dev || before.ino !== after.ino || before.realRoot !== after.realRoot) {
    throw new Error('This folder changed while being read. Refresh to try again.')
  }
  entries.sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'folder' ? -1 : 1)
  return { entries, truncated }
}
