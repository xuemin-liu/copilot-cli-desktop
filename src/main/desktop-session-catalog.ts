import { readCollections, resolveMembers, type SessionCollection } from './session-collections.js'
import { readWslLocation, validLinuxRoot, type WslLocation } from './wsl-location.js'
import { isAbsolute } from 'node:path'
import { SESSION_CLIS, type SessionCli } from './session-cli.js'
import { MAX_MAX_SESSION_TABS } from './session-tab-limit.js'
import { MAX_SESSION_SUMMARY } from './session-name.js'
import type { DesktopSessionTab, RestoredTab, SessionLifecycleStatus } from './types.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PAGE_SIZE = 80

export type ClosedDesktopSession = ({ workspacePath: string; wsl?: never } | { workspacePath: null; wsl: WslLocation }) & {
  id: string
  workspaceId: string
  workspaceName: string
  /** Null when Desktop could not establish the folder of an automatically created worktree. */
  cwd: string | null
  tab: RestoredTab
  closedAt: number
}

export interface DesktopSessionArchive {
  version: 1
  closed: ClosedDesktopSession[]
  recentCloses?: RecentClose[]
  summaries: Record<string, string>
  collections: SessionCollection[]
  /** Active is the absence of an entry. Keys are Desktop catalog IDs, never provider IDs. */
  triage?: Record<string, SessionTriage>
}

export type SessionTriage = { state: 'done' } | { state: 'snoozed'; wakeAt: number }
export type SessionTriageAction = 'active' | 'done' | '15m' | '1h' | 'tomorrow'

export function sessionTriageForAction(action: unknown, now: number): SessionTriage | undefined {
  switch (action) {
    case 'active': return undefined
    case 'done': return { state: 'done' }
    case '15m': return { state: 'snoozed', wakeAt: now + 15 * 60_000 }
    case '1h': return { state: 'snoozed', wakeAt: now + 60 * 60_000 }
    case 'tomorrow': {
      const today = new Date(now)
      const morning = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1, 9)
      return { state: 'snoozed', wakeAt: morning.getTime() }
    }
    default: throw new Error('Invalid session triage action.')
  }
}

export function snoozeExpired(entry: SessionTriage, now: number): boolean {
  return entry.state === 'snoozed' && entry.wakeAt <= now
}

export interface CloseIntent {
  sequence: number
  position: number
  /** Stable anchors when siblings are still stopping at close time. */
  following?: string[]
}

export interface RecentClose extends CloseIntent {
  id: string
  binding: string
}

const MAX_RECENT_CLOSES = 20

// Keep a reference, never another copy of the tab, its settings or its contents.
export function closeBinding(row: ClosedDesktopSession): string {
  return JSON.stringify([catalogNativeKey(row.tab, row.wsl), row.workspaceId, row.workspacePath,
    row.wsl?.name, row.wsl?.root, row.cwd, row.tab.launchWorktreePath, row.tab.wslWorktree?.path])
}

function readRecentCloses(value: unknown, closed: ClosedDesktopSession[]): RecentClose[] {
  if (!Array.isArray(value)) return []
  const rows = new Map(closed.map(row => [row.id, row]))
  const recent: RecentClose[] = []
  for (const item of value.slice(0, MAX_RECENT_CLOSES)) {
    const entry = object(item)
    const row = rows.get(normalizeCatalogId(entry?.id) ?? '')
    if (!entry || !row || entry.binding !== closeBinding(row) || !catalogNativeKey(row.tab, row.wsl)
      || typeof entry.position !== 'number' || !Number.isSafeInteger(entry.position) || entry.position < 0
      || typeof entry.sequence !== 'number' || !Number.isSafeInteger(entry.sequence) || entry.sequence < 1
      || entry.sequence >= Number.MAX_SAFE_INTEGER - 1_000_000
      || recent.some(other => other.id === row.id || other.sequence === entry.sequence)) continue
    const following = Array.isArray(entry.following)
      ? entry.following.slice(0, MAX_MAX_SESSION_TABS).filter((id): id is string => typeof id === 'string' && UUID.test(id)) : []
    recent.push({ id: row.id, binding: entry.binding, sequence: entry.sequence, position: entry.position,
      ...(following.length ? { following } : {}) })
  }
  return recent.sort((a, b) => b.sequence - a.sequence)
}

export interface DesktopSessionRow {
  tabId?: string
  id: string
  title: string
  workspaceId: string
  workspaceName: string
  cli: SessionCli
  status: SessionLifecycleStatus | 'closed'
  triage?: SessionTriage
  lastActivityAt: number | null
  closedAt: number | null
  summary: string
  wsl?: { distro: string; cwd: string }
  openBlocked: string | null
}

export interface DesktopSessionQuery {
  collectionId?: string | null
  triage?: 'active' | SessionTriage['state'] | null
  text: string
  workspaceId: string | null
  cli: SessionCli | null
  status: 'open' | 'closed' | null
  offset: number
}

export interface DesktopSessionsPage {
  collections: SessionCollection[]
  /** Includes rows outside the selected filters and page. */
  nextWakeAt: number | null
  unavailable: string[]
  collectionId: string | null
  offset: number
  rows: DesktopSessionRow[]
  workspaces: { id: string; name: string }[]
  previousOffset: number | null
  nextOffset: number | null
  archiveError: string | null
  latestWslId: string | null
}

export function normalizeCatalogId(value: unknown): string | undefined {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : undefined
}

export function catalogNativeKey(tab: Pick<RestoredTab, 'cli' | 'lastSessionId'>, wsl?: WslLocation): string | null {
  const id = tab.lastSessionId
  return id ? `${wsl ? `wsl:${wsl.guid}:` : ''}${tab.cli ?? 'copilot'}:${UUID.test(id) ? id.toLowerCase() : id}` : null
}

type CatalogCandidate = Pick<DesktopSessionTab, 'sideChat' | 'lastSessionId'>
  & Partial<Pick<DesktopSessionTab, 'wslDistro' | 'remote' | 'reviewer' | 'tempReviewer'>>

export function isCatalogTab(tab: CatalogCandidate, knownReviewerIds: ReadonlySet<string>): boolean {
  return !tab.remote && !tab.sideChat && !tab.reviewer && !tab.tempReviewer
    && (!!tab.wslDistro || !(tab.lastSessionId && knownReviewerIds.has(tab.lastSessionId)))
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
export function readDesktopSessionArchive(value: unknown, readTabs: (input: unknown, wslRoot?: string) => RestoredTab[]): DesktopSessionArchive {
  if (value === undefined) return { version: 1, closed: [], summaries: {}, collections: [] }
  const source = object(value)
  const notes = object(source?.summaries)
  const corrupt = (): never => { throw new Error('Desktop session archive could not be read. Its data has been kept.') }
  if (!source || source.version !== 1 || !Array.isArray(source.closed) || !notes) return corrupt()
  const summaries: Record<string, string> = {}
  for (const [id, note] of Object.entries(notes)) {
    if (normalizeCatalogId(id) !== id || typeof note !== 'string' || note.length > MAX_SESSION_SUMMARY) return corrupt()
    summaries[id] = normalizeSessionSummary(note)
  }
  const triage: Record<string, SessionTriage> = {}
  if (source.triage !== undefined) {
    const entries = object(source.triage)
    if (!entries) return corrupt()
    for (const [id, value] of Object.entries(entries)) {
      const entry = object(value)
      if (normalizeCatalogId(id) !== id || !entry) return corrupt()
      const { state, wakeAt } = entry
      if (state === 'done' && Object.keys(entry).length === 1) triage[id] = { state }
      else if (state === 'snoozed' && Object.keys(entry).length === 2 && typeof wakeAt === 'number'
        && Number.isSafeInteger(wakeAt) && wakeAt > 0 && Number.isFinite(new Date(wakeAt).getTime())) {
        triage[id] = { state, wakeAt }
      } else return corrupt()
    }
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
      || typeof row.closedAt !== 'number' || !Number.isFinite(new Date(row.closedAt).getTime()) || row.closedAt < 1) return corrupt()
    const wsl = readWslLocation(row.wsl)
    const tab = readTabs([input], wsl?.root)[0]
    if (!tab) return corrupt()
    delete tab.browserProfileId
    // Reopening a closed session uses an existing checkout, never the original creator's close policy.
    delete tab.wslWorktreeOwner
    ids.add(id)
    const common = { id, workspaceId: row.workspaceId, workspaceName: row.workspaceName, tab, closedAt: row.closedAt }
    if (row.workspacePath === null) {
      if (!wsl || !validLinuxRoot(row.cwd) || row.cwd !== (tab.wslWorktree?.path ?? wsl.root)
        || tab.invalidWslWorktree || (input.wslWorktree !== undefined && !tab.wslWorktree)
        || input.launchWorktree || input.launchWorktreePath !== undefined || input.ownsLaunchWorktree || input.issueDelivery !== undefined) return corrupt()
      closed.push({ ...common, workspacePath: null, wsl, cwd: row.cwd })
    } else {
      if (row.wsl !== undefined || input.wslWorktree !== undefined || input.invalidWslWorktree
        || !validPath(row.workspacePath) || (row.cwd !== null && !validPath(row.cwd))) return corrupt()
      closed.push({ ...common, workspacePath: row.workspacePath, cwd: row.cwd })
    }
  }
  const recentCloses = readRecentCloses(source.recentCloses, closed)
  try { return { version: 1, closed, summaries, collections: readCollections(source.collections),
    ...(source.triage !== undefined ? { triage } : {}),
    ...(recentCloses.length ? { recentCloses } : {}) } }
  catch { return corrupt() }
}

export function recordDesktopSessionClose(archive: DesktopSessionArchive, row: ClosedDesktopSession, intent?: CloseIntent,
  otherOpenOnConversation: ReadonlySet<string> = new Set()): void {
  const native = catalogNativeKey(row.tab, row.wsl)
  // A history resume may have assigned a new Desktop ID to the same native conversation.
  const matches = native ? archive.closed.filter(previous => catalogNativeKey(previous.tab, previous.wsl) === native) : []
  const oldId = matches.length === 1 ? matches[0]!.id : null
  if (archive.triage) {
    const triage = archive.triage
    const entry = triage[row.id] ?? (oldId ? triage[oldId] : undefined)
    for (const previous of matches) {
      if (!otherOpenOnConversation.has(previous.id)) delete triage[previous.id]
    }
    // The remaining tab could otherwise inherit this newly closed row through a now-unique alias.
    if (entry && !otherOpenOnConversation.size && !snoozeExpired(entry, Date.now())) triage[row.id] = entry
    else delete triage[row.id]
  }
  if (oldId && oldId !== row.id) {
    archive.collections = archive.collections.map(item => !item.sessionIds.includes(oldId) ? item
      : { ...item, sessionIds: [...new Set(item.sessionIds.map(id => id === oldId ? row.id : id))] })
  }
  archive.closed = archive.closed.filter(previous => {
    if (previous.id === row.id) return false
    if (native === null || catalogNativeKey(previous.tab, previous.wsl) !== native) return true
    if (!Object.hasOwn(archive.summaries, row.id) && Object.hasOwn(archive.summaries, previous.id)) {
      archive.summaries[row.id] = archive.summaries[previous.id]!
    }
    delete archive.summaries[previous.id]
    return false
  })
  archive.closed.push(row)
  const recent = (archive.recentCloses ?? []).filter(entry => entry.id !== row.id && !matches.some(old => old.id === entry.id))
  if (intent && native && UUID.test(row.tab.lastSessionId!)) {
    recent.push({ ...intent, id: row.id, binding: closeBinding(row) })
  }
  if (recent.length || archive.recentCloses) {
    archive.recentCloses = recent.sort((a, b) => b.sequence - a.sequence).slice(0, MAX_RECENT_CLOSES)
  }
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
  const collectionId = query.collectionId ?? null
  if (collectionId !== null && (!normalizeCatalogId(collectionId) || typeof collectionId !== 'string')) throw new Error('Invalid collection filter')
  const triage = query.triage ?? null
  if (triage !== null && triage !== 'active' && triage !== 'snoozed' && triage !== 'done') throw new Error('Invalid session triage filter')
  return { collectionId: collectionId?.toLowerCase() ?? null, triage, text: query.text, workspaceId: query.workspaceId, cli: query.cli as SessionCli | null, status: query.status, offset: query.offset }
}

export function pageDesktopSessions(rows: DesktopSessionRow[], query: DesktopSessionQuery, archiveError: string | null,
  archive: Pick<DesktopSessionArchive, 'collections' | 'triage'> = { collections: [] },
  aliases = new Map<string, string>(), now = Date.now()): DesktopSessionsPage {
  let nextWakeAt: number | null = null
  const triage = archive.triage
  if (triage) {
    const previous = new Map([...aliases].map(([oldId, id]) => [id, oldId]))
    rows = rows.map(row => {
      const entry = triage[row.id] ?? triage[previous.get(row.id) ?? '']
      if (!entry || snoozeExpired(entry, now)) return row
      if (entry.state === 'snoozed' && (nextWakeAt === null || entry.wakeAt < nextWakeAt)) nextWakeAt = entry.wakeAt
      return { ...row, triage: entry }
    })
  }
  const collections = archive.collections.map(item => ({ ...item, sessionIds: [...resolveMembers(item, aliases)] }))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  const collection = collections.find(item => item.id === query.collectionId)
  const members = collection && new Set(collection.sessionIds)
  const visible = new Set(rows.map(row => row.id))
  const unavailable = collection?.sessionIds.filter(id => !visible.has(id)) ?? []
  const workspaces = [...new Map(rows.map(row => [row.workspaceId, { id: row.workspaceId, name: row.wsl ? `${row.workspaceName} (WSL · ${row.wsl.distro})` : row.workspaceName }])).values()]
    .sort((a, b) => a.name.localeCompare(b.name))
  const terms = query.text.toLowerCase().trim().split(/\s+/).filter(Boolean)
  const matching = rows.filter(row => {
    if (members && !members.has(row.id)) return false
    if (query.workspaceId !== null && row.workspaceId !== query.workspaceId) return false
    if (query.cli !== null && row.cli !== query.cli) return false
    if (query.status !== null && (row.status === 'closed' ? 'closed' : 'open') !== query.status) return false
    if (query.triage && query.triage !== (row.triage?.state ?? 'active')) return false
    const text = `${row.title}\n${row.summary}\n${row.workspaceName}\n${row.wsl?.distro ?? ''}\n${row.wsl?.cwd ?? ''}`.toLowerCase()
    return terms.every(term => text.includes(term))
  }).sort((a, b) => Number(a.status === 'closed') - Number(b.status === 'closed')
    || (b.closedAt ?? b.lastActivityAt ?? 0) - (a.closedAt ?? a.lastActivityAt ?? 0)
    || a.id.localeCompare(b.id))
  const lastPage = Math.floor(Math.max(0, matching.length - 1) / PAGE_SIZE) * PAGE_SIZE
  const offset = query.collectionId && !collection ? 0 : query.offset >= matching.length ? lastPage : query.offset
  const end = offset + PAGE_SIZE
  // The panel orders open tabs first. Continue uses activity across every matching page.
  const activity = (row: DesktopSessionRow) => row.lastActivityAt ?? row.closedAt ?? 0
  const latest = query.workspaceId && (!query.collectionId || collection) ? matching.reduce<DesktopSessionRow | undefined>(
    (best, row) => row.wsl && !row.openBlocked && (!best || activity(row) > activity(best)) ? row : best, undefined) : undefined
  return { latestWslId: latest?.id ?? null, nextWakeAt, collections, collectionId: collection?.id ?? null, unavailable, offset,
    rows: matching.slice(offset, end), workspaces, previousOffset: offset > 0 ? Math.max(0, offset - PAGE_SIZE) : null,
    nextOffset: end < matching.length ? end : null, archiveError }
}
