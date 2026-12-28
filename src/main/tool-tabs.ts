/** Persistent panel IDs are independent of Chromium page IDs and CLI session IDs. */
export const GLOBAL_TOOLS_KEY = '__global__'
export type TerminalKind = 'local' | 'wsl' | 'ssh'
export type ToolTabKind = 'new' | 'browser' | 'git' | 'file' | 'folder' | 'sessions' | TerminalKind
/** The file a File tab shows. `root` is the workspace folder or one worktree, chosen by the main process; `path` is under it.
 * `line` and `column` are where the last click pointed, and `jump` counts those clicks so the same line can be shown again. */
export interface ToolFile { root: string; path: string; line?: number; column?: number; jump?: number }
export interface TerminalConfig { name?: string; host?: string; username?: string; port?: number; identityFile?: string; distro?: string; connectionId?: string; temporary?: boolean; transport?: 'native' | 'managed' }
/** Main's refusal of a request for a tab that is now shown in another window. */
export const DETACHED_TAB_MESSAGE = 'This tab is open in its own window'
export const GIT_BUSY_MESSAGE = 'Wait for the Git operation to finish'
/** Commit message drafts of a Git tab, by repository: bounded so a supported draft is never cut. */
/** One saved comment on a diff line, as the Git panel keeps it (`DiffComment`). */
export interface GitHandoffComment { side: 'new' | 'old'; line: number | null; quote: string; redacted: boolean; index: number; text: string }
/** The comments on one file and side of a repository, named by the repository's path rather than a panel's repo id. */
export interface GitHandoffBucket {
  repo: string
  path: string
  staged: boolean
  diffText: string | null
  items: Array<[string, GitHandoffComment]>
  pending: GitHandoffComment[]
  unanchored: GitHandoffComment[]
}
/**
 * What a Git tab carries between windows, keyed by repository path (each panel has its own repo ids): commit message
 * drafts, the amend target (the commit it was turned on for), and the saved diff comments.
 */
export interface GitHandoff {
  messages: Record<string, string>
  /** Messages that are still the untouched last-commit text Amend put in the box, so turning Amend off removes them. */
  untouched: Record<string, string>
  /** The commit and branch (null: detached) Amend was turned on for; the destination keeps Amend only while both still match. */
  amend: { repo: string; headOid: string; branch: string | null } | null
  comments: GitHandoffBucket[]
}
/** Return to panel for a session's tab while that session is in its own window: the main window has no panel for it. */
export const TOOL_OWNER_DETACHED_MESSAGE = 'Its session is open in its own window. Return the session to the main window first'
export const GIT_HANDOFF_LIMITS = { repos: 64, keyLength: 4_096, valueLength: 100_000, buckets: 256, comments: 5_000, diffText: 1_000_000, total: 16_000_000 } as const

/** A Git tab's handoff from a renderer, rebuilt from checked parts (records without prototypes), or null if any part is
 * malformed or over its limit. */
export function validGitHandoff(value: unknown): GitHandoff | null {
  const L = GIT_HANDOFF_LIMITS
  let total = 0
  const text = (item: unknown, limit: number = L.valueLength): item is string => {
    if (typeof item !== 'string' || item.length > limit) return false
    total += item.length
    return true
  }
  const record = (item: unknown): Record<string, string> | null => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const entries = Object.entries(item as Record<string, unknown>)
    if (entries.length > L.repos) return null
    // No prototype: a repository key can never reach Object's own properties.
    const out: Record<string, string> = Object.create(null) as Record<string, string>
    for (const [key, entry] of entries) {
      if (!text(key, L.keyLength) || !text(entry)) return null
      out[key] = entry
    }
    return out
  }
  let comments = 0
  const comment = (item: unknown): GitHandoffComment | null => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || ++comments > L.comments) return null
    const c = item as Record<string, unknown>
    if ((c.side !== 'new' && c.side !== 'old') || !(c.line === null || Number.isSafeInteger(c.line)) || typeof c.redacted !== 'boolean'
      // The quote is the whole diff line (it re-anchors the comment), so it is bounded like the diff, not like a message.
      || typeof c.index !== 'number' || !Number.isFinite(c.index) || !text(c.quote, L.diffText) || !text(c.text)) return null
    return { side: c.side, line: c.line as number | null, quote: c.quote, redacted: c.redacted, index: c.index as number, text: c.text }
  }
  const list = (item: unknown): GitHandoffComment[] | null => {
    if (!Array.isArray(item)) return null
    const out: GitHandoffComment[] = []
    for (const entry of item) { const parsed = comment(entry); if (!parsed) return null; out.push(parsed) }
    return out
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const messages = record(v.messages), untouched = record(v.untouched)
  if (!messages || !untouched) return null
  let amend: GitHandoff['amend'] = null
  if (v.amend !== null) {
    const a = v.amend as Record<string, unknown> | undefined
    if (!a || typeof a !== 'object' || Array.isArray(a) || !text(a.repo, L.keyLength) || typeof a.headOid !== 'string' || !/^[0-9a-f]{40,64}$/.test(a.headOid)
      || (a.branch !== null && !text(a.branch, L.keyLength))) return null
    amend = { repo: a.repo, headOid: a.headOid, branch: a.branch }
  }
  if (!Array.isArray(v.comments) || v.comments.length > L.buckets) return null
  const buckets: GitHandoffBucket[] = []
  for (const entry of v.comments) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
    const b = entry as Record<string, unknown>
    if (!text(b.repo, L.keyLength) || !text(b.path, L.keyLength) || typeof b.staged !== 'boolean' || !(b.diffText === null || text(b.diffText, L.diffText))) return null
    if (!Array.isArray(b.items)) return null
    const items: Array<[string, GitHandoffComment]> = []
    for (const pair of b.items as unknown[]) {
      if (!Array.isArray(pair) || pair.length !== 2 || !text(pair[0], L.keyLength)) return null
      const parsed = comment(pair[1]); if (!parsed) return null
      items.push([pair[0], parsed])
    }
    const pending = list(b.pending), unanchored = list(b.unanchored)
    if (!pending || !unanchored) return null
    buckets.push({ repo: b.repo, path: b.path, staged: b.staged, diffText: b.diffText as string | null, items, pending, unanchored })
  }
  if (total > L.total) return null
  return { messages, untouched, amend, comments: buckets }
}
export const isTerminalKind = (kind: string): kind is TerminalKind => ['local', 'wsl', 'ssh'].includes(kind)
export const TERMINAL_HANDOFF_LIMIT = 4 * 1024 * 1024

export interface ToolTab {
  windowBounds?: import('./tool-window-placement.js').ToolWindowBounds
  id: string
  kind: ToolTabKind
  title: string
  label?: string
  color?: string
  url?: string
  pageId?: number
  /** Live activity on this page, added only to snapshots for the desktop. */
  browserTest?: { sessionId: string | null }
  resource?: string
  /** The page is in its own window: the strip hides this record and the panel never selects it. */
  detached?: boolean
  loading?: boolean
  error?: string
  /** Persistent desktop session identity. Absent on shared workspace and global tabs. */
  ownerId?: string | undefined
  /** Available across all workspaces in the main window. */
  global?: true
  gitSelectionKey?: string
  localCwd?: string
  /** Explicit Windows host shell in a WSL project. Its cwd is always chosen by main. */
  windowsShell?: true
  /** The worktree a WSL shell of a WSL workspace started in. Kept when the tab moves to the workspace; confirmed before each launch. */
  wslCwd?: string
  terminal?: TerminalConfig
  file?: ToolFile
  /** The current File tab's live folder opener. This is never saved to the workspace manifest. */
  originFolderId?: string
}
export interface PanelLayout { activeId: string | null; visible: boolean; width?: number }
/** Key of the shared workspace layout, used when no session owns the panel. */
export const WORKSPACE_LAYOUT_KEY = 'workspace'
/** Save the outgoing panel owner's selection stamp and return the incoming owner's (0 when it has none), so a dock
 * selection made in one session does not change the selection another session sees when it comes back. */
export function swapSelectionRevision(revisions: Record<string, number>, current: number | undefined, from: string, to: string): number {
  revisions[from] = current ?? 0
  return revisions[to] ?? 0
}
export interface ProjectTools extends PanelLayout {
  /** A session document has its own strip. Shared tabs live in the launcher. */
  documentPanel?: boolean
  /** In-memory stamp of the panel owner's last explicit dock selection, including reselecting the current tab. Stamps are
   * unique across owners and are kept per owner, so selecting a tool in one session leaves the others' stamps alone. */
  selectionRevision?: number
  ownerId?: string | undefined
  profileId: string
  browserProfileId: string
  overrides: 'shared' | 'private'
  tabs: ToolTab[]
  width: number
  broadcast?: boolean
}
export interface GlobalTools {
  browserProfileId: string
  overrides: 'shared' | 'private'
  tabs: ToolTab[]
}
export interface BrowserConnection { sessionId: string; profileId: string; pageId: number | null }
export interface ToolsState { sequence: number; global: GlobalTools; projects: ProjectTools[]; connections: BrowserConnection[]; recent?: string[]; windowsHome?: string }

/** Initial reads and action replies can arrive after a newer push cleared a page's test activity. */
export function latestToolsState(current: ToolsState, next: ToolsState): ToolsState {
  return next.sequence > current.sequence ? next : current
}

export type ToolsAction = { expectedOwnerId?: string | null } & (
  | { type: 'add'; kind: ToolTabKind; scope?: 'global'; replaceId?: string; url?: string; terminal?: TerminalConfig; windowsShell?: true }
  | { type: 'select' | 'close' | 'promote' | 'promote-global' | 'return'; id: string }
  | { type: 'cancel-folder-open'; id: string }
  | { type: 'pop-out'; id: string; atCursor?: boolean }
  | { type: 'visible'; visible: boolean }
  | { type: 'width'; width: number }
  | { type: 'metadata'; id: string; label?: string; color?: string | null }
  | { type: 'reorder'; id: string; beforeId: string }
  | { type: 'broadcast'; enabled: boolean }
  | { type: 'save-connection'; id: string }
  | { type: 'overrides'; mode: 'shared' | 'private' }
  | { type: 'global-overrides'; mode: 'shared' | 'private' }
)

/** Keep the environment separate from the editable name, even on renamed or shared tabs. */
export function terminalEnvironmentLabel(tab: ToolTab, windows: boolean, distro?: string): string {
  if (tab.kind === 'wsl') return 'WSL · ' + (distro || tab.terminal?.distro || 'Default distribution')
  if (tab.kind === 'ssh') return 'SSH · ' + (tab.terminal?.host || tab.title)
  return windows ? 'Windows PowerShell' : 'Local shell'
}

export function toolWindowTabTitle(tab: ToolTab, windows: boolean): string {
  const title = tab.label || tab.title
  return tab.label && isTerminalKind(tab.kind) ? `${title} — ${terminalEnvironmentLabel(tab, windows)}` : title
}

/** Global tabs precede workspace tabs, which precede the selected main session's tabs in the strip. */
export function panelTabs(project: ProjectTools, globalTabs: readonly ToolTab[] = []): ToolTab[] {
  if (project.documentPanel) return project.tabs.filter(tab => tab.ownerId === project.ownerId)
  const shared = project.tabs.filter(tab => !tab.ownerId)
  const local = project.ownerId ? shared.concat(project.tabs.filter(tab => tab.ownerId === project.ownerId)) : shared
  return globalTabs.length ? [...globalTabs, ...local] : local
}

/** The tab the panel shows in place of tabs[index]: the nearest docked tab to the right, then to the left.
 * A tab whose page is in its own window is never shown in the panel, so it is skipped, as is `skipId`. */
export function dockedNeighbor(tabs: readonly ToolTab[], index: number, skipId?: string): string | null {
  const shown = (tab: ToolTab | undefined): tab is ToolTab => tab !== undefined && !tab.detached && tab.id !== skipId
  for (let i = Math.max(0, index); i < tabs.length; i++) if (shown(tabs[i])) return tabs[i]!.id
  for (let i = Math.min(index, tabs.length) - 1; i >= 0; i--) if (shown(tabs[i])) return tabs[i]!.id
  return null
}

/** The strip lists docked tabs only; its indexes are positions in that list, not in project.tabs. */
export function dockedReorder(tabs: readonly ToolTab[], from: number, to: number): { id: string; beforeId: string } | null {
  const docked = tabs.filter(tab => !tab.detached)
  const first = docked[from], last = docked[to]
  return first && last ? { id: first.id, beforeId: last.id } : null
}

export function removeToolTab(project: ProjectTools, id: string, globalTabs: readonly ToolTab[] = []): void {
  const index = project.tabs.findIndex(tab => tab.id === id)
  if (index < 0) return
  const visibleIndex = panelTabs(project, globalTabs).findIndex(tab => tab.id === id)
  const [removed] = project.tabs.splice(index, 1)
  const nextTabs = panelTabs(project, globalTabs)
  if (project.activeId === id) project.activeId = dockedNeighbor(nextTabs, visibleIndex)
  // Closing the last docked tab hides the panel; a page closing in its own window leaves the panel as it is.
  if (visibleIndex >= 0 && !removed!.detached && !nextTabs.some(tab => !tab.detached)) project.visible = false
}

export function panelButtonLabel(project: Pick<ProjectTools, 'tabs' | 'visible'> | undefined): string {
  return !project?.tabs.length ? 'New tab' : project.visible ? 'Hide tabs' : 'Show tabs'
}
