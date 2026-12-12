import { isAbsolute } from 'node:path'
import { SESSION_CLIS, type SessionCli } from './session-cli.js'
import { MAX_SESSION_SUMMARY } from './session-name.js'
import type { DesktopSessionTab, RestoredTab, SessionLifecycleStatus } from './types.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PAGE_SIZE = 80

export interface ClosedDesktopSession {
  id: string
  workspaceId: string
  workspaceName: string
  workspacePath: string
  /** Null when Desktop could not establish the folder of an automatically created worktree. */
  cwd: string | null
  tab: RestoredTab
  closedAt: number
}

export interface DesktopSessionArchive {
  version: 1
  closed: ClosedDesktopSession[]
  summaries: Record<string, string>
}

export interface DesktopSessionRow {
  tabId?: string
  id: string
  title: string
  workspaceId: string
  workspaceName: string
  cli: SessionCli
  status: SessionLifecycleStatus | 'closed'
  lastActivityAt: number | null
  closedAt: number | null
  summary: string
  openBlocked: string | null
}

export interface DesktopSessionQuery {
  text: string
  workspaceId: string | null
  cli: SessionCli | null
  status: 'open' | 'closed' | null
  offset: number
}

export interface DesktopSessionsPage {
  rows: DesktopSessionRow[]
  workspaces: { id: string; name: string }[]
  previousOffset: number | null
  nextOffset: number | null
  archiveError: string | null
}

export function normalizeCatalogId(value: unknown): string | undefined {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : undefined
}

export function catalogNativeKey(tab: Pick<RestoredTab, 'cli' | 'lastSessionId'>): string | null {
  const id = tab.lastSessionId
  return id ? `${tab.cli ?? 'copilot'}:${UUID.test(id) ? id.toLowerCase() : id}` : null
}

type CatalogCandidate = Pick<DesktopSessionTab, 'sideChat' | 'lastSessionId'>
  & Partial<Pick<DesktopSessionTab, 'remote' | 'reviewer' | 'tempReviewer'>>

export function isCatalogTab(tab: CatalogCandidate, knownReviewerIds: ReadonlySet<string>): boolean {
  return !tab.remote && !tab.sideChat && !tab.reviewer && !tab.tempReviewer
    && !(tab.lastSessionId && knownReviewerIds.has(tab.lastSessionId))
}

export function normalizeSessionSummary(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_SESSION_SUMMARY) throw new Error('Invalid session summary')
  return value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim()
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function validPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && isAbsolute(value)
}

/** Refuse to overwrite an archive we cannot interpret. Other Desktop settings can still be written. */
export function readDesktopSessionArchive(value: unknown, readTabs: (input: unknown) => RestoredTab[]): DesktopSessionArchive {
  if (value === undefined) return { version: 1, closed: [], summaries: {} }
  const source = object(value)
  const notes = object(source?.summaries)
  const corrupt = (): never => { throw new Error('Desktop session archive could not be read. Its data has been kept.') }
  if (!source || source.version !== 1 || !Array.isArray(source.closed) || !notes) return corrupt()
  const summaries: Record<string, string> = {}
  for (const [id, note] of Object.entries(notes)) {
    if (normalizeCatalogId(id) !== id || typeof note !== 'string' || note.length > MAX_SESSION_SUMMARY) return corrupt()
    summaries[id] = normalizeSessionSummary(note)
  }
  const closed: ClosedDesktopSession[] = []
  const ids = new Set<string>()
  for (const item of source.closed) {
    const row = object(item)
    const id = normalizeCatalogId(row?.id)
    const input = object(row?.tab)
    if (!row || !id || ids.has(id) || !input || input.sideChat || (input.cli !== undefined && !SESSION_CLIS.includes(input.cli as SessionCli))
      || typeof row.workspaceId !== 'string' || !row.workspaceId || row.workspaceId.length > 128
      || typeof row.workspaceName !== 'string' || row.workspaceName.length > 200
      || !validPath(row.workspacePath) || (row.cwd !== null && !validPath(row.cwd))
      || typeof row.closedAt !== 'number' || !Number.isFinite(new Date(row.closedAt).getTime()) || row.closedAt < 1) return corrupt()
    const tab = readTabs([input])[0]
    if (!tab) return corrupt()
    delete tab.browserProfileId
    ids.add(id)
    closed.push({ id, workspaceId: row.workspaceId, workspaceName: row.workspaceName, workspacePath: row.workspacePath,
      cwd: row.cwd, tab, closedAt: row.closedAt })
  }
  return { version: 1, closed, summaries }
}

export function recordDesktopSessionClose(archive: DesktopSessionArchive, row: ClosedDesktopSession): void {
  const native = catalogNativeKey(row.tab)
  archive.closed = archive.closed.filter(previous => {
    if (previous.id === row.id) return false
    if (native === null || catalogNativeKey(previous.tab) !== native) return true
    if (!Object.hasOwn(archive.summaries, row.id) && Object.hasOwn(archive.summaries, previous.id)) {
      archive.summaries[row.id] = archive.summaries[previous.id]!
    }
    delete archive.summaries[previous.id]
    return false
  })
  archive.closed.push(row)
}

export function readDesktopSessionQuery(value: unknown): DesktopSessionQuery {
  const query = object(value)
  if (!query || typeof query.text !== 'string' || query.text.length > 200
    || (query.workspaceId !== null && (typeof query.workspaceId !== 'string' || query.workspaceId.length > 128))
    || (query.cli !== null && !SESSION_CLIS.includes(query.cli as SessionCli))
    || (query.status !== null && query.status !== 'open' && query.status !== 'closed')
    || typeof query.offset !== 'number' || !Number.isSafeInteger(query.offset) || query.offset < 0) {
    throw new Error('Invalid session list filter')
  }
  return { text: query.text, workspaceId: query.workspaceId, cli: query.cli as SessionCli | null, status: query.status, offset: query.offset }
}

export function pageDesktopSessions(rows: DesktopSessionRow[], query: DesktopSessionQuery, archiveError: string | null): DesktopSessionsPage {
  const workspaces = [...new Map(rows.map(row => [row.workspaceId, { id: row.workspaceId, name: row.workspaceName }])).values()]
    .sort((a, b) => a.name.localeCompare(b.name))
  const terms = query.text.toLowerCase().trim().split(/\s+/).filter(Boolean)
  const matching = rows.filter(row => {
    if (query.workspaceId !== null && row.workspaceId !== query.workspaceId) return false
    if (query.cli !== null && row.cli !== query.cli) return false
    if (query.status !== null && (row.status === 'closed' ? 'closed' : 'open') !== query.status) return false
    const text = `${row.title}\n${row.summary}\n${row.workspaceName}`.toLowerCase()
    return terms.every(term => text.includes(term))
  }).sort((a, b) => Number(a.status === 'closed') - Number(b.status === 'closed')
    || (b.closedAt ?? b.lastActivityAt ?? 0) - (a.closedAt ?? a.lastActivityAt ?? 0)
    || a.id.localeCompare(b.id))
  const end = query.offset + PAGE_SIZE
  return { rows: matching.slice(query.offset, end), workspaces, previousOffset: query.offset > 0 ? Math.max(0, query.offset - PAGE_SIZE) : null,
    nextOffset: end < matching.length ? end : null, archiveError }
}
