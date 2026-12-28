import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from './atomic-file.js'
import { classifyPrivateKeyLines, diffChangeSignature, diffFingerprintText, MAX_RENDERED_LINES, numberDiffLines, type NumberedDiffLine } from './git-diff-lines.js'
import { composeLineQuestionPrompt, looksSensitivePath, maskSecrets } from './git-prompt.js'
import type { GitDiffView, GitEntryView, GitRepoStatusView } from './git-types.js'

export type DiffNoteSide = 'new' | 'old'
export type DiffNoteDeliveryState = 'prepared' | 'submitted' | 'manual'

export interface GitDiffNoteMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt: string
  replyToId?: string | undefined
  status?: 'pending' | 'answered' | undefined
  targetSessionId?: string | undefined
  deliveryState?: DiffNoteDeliveryState | undefined
  /** Pin a retry to the original conversation and diff. */
  recipientHash?: string | undefined
  diffHash?: string | undefined
  /** View only. An interrupted prepare on disk is always unconfirmed. */
  sending?: boolean | undefined
}

export interface GitDiffNote {
  id: string
  /** User-started line conversations coexist with AI annotations. */
  kind?: 'question'
  side: DiffNoteSide
  startLine: number
  endLine: number
  quote: string
  redacted: boolean
  title?: string | undefined
  body: string
  createdAt: string
  updatedAt: string
  stale?: boolean | undefined
  unanchored?: boolean | undefined
  thread: GitDiffNoteMessage[]
}

export interface GitDiffNotesFileView {
  repoFolder: string
  path: string
  staged: boolean
  notes: GitDiffNote[]
}

export interface GitDiffContextReport {
  profileId: string
  toolTabId: string
  repoId: string
  path: string
  staged: boolean
  wholeFile: boolean
}

export type GitNoteQuestionTarget =
  | { kind: 'line'; side: DiffNoteSide; line: number; text: string }
  | { kind: 'note'; noteId: string; manual?: boolean }
  | { kind: 'retry'; noteId: string; questionId: string }

export interface GitNoteAskRequest extends GitDiffContextReport {
  tabId: string
  diffHash: string
  target: GitNoteQuestionTarget
  question: string
}

export type GitNoteAskOutcome =
  | { result: 'sent'; questionId: string; warning?: string }
  | { result: 'unconfirmed'; questionId: string; typed?: true }
  | { result: 'paste'; questionId: string; prompt: string }
  | { result: 'refused'; message: string }

/** What became of **Add notes**. With `paste` nothing was typed: the panel pastes the prompt for the person to send.
 * `typed` when the person typed meanwhile: that was not passed on, and is shown with the session. */
export type GitNotesRequestOutcome =
  | { result: 'sent' | 'pasted' | 'changed'; typed?: true }
  | { result: 'paste'; prompt: string; reason: 'busy' | 'draft' | 'unverified' | 'detached' }
  | { result: 'refused'; message: string }

/** A direct question never asks the renderer to paste over a busy or unverified prompt. */
export type GitLineAskOutcome = Exclude<GitNotesRequestOutcome, { result: 'paste' }>

export interface GitLineAnchor {
  side: DiffNoteSide
  line: number
  order: number
  quote: string
}

export interface GitDiffNoteDraftInput {
  side: DiffNoteSide
  startLine: number
  endLine: number
  title?: string | undefined
  body: string
}

export type GitDiffNotesRequest =
  | { action: 'current' }
  | { action: 'list'; contextId?: string | undefined }
  | { action: 'add'; contextId: string; notes: GitDiffNoteDraftInput[] }
  | { action: 'reply'; noteId: string; questionId?: string | undefined; text: string }
  | { action: 'delete'; noteId: string; contextId?: string | undefined }

export interface GitDiffNotesChangedEvent {
  /** Only a question or reply changed on this already verified display. */
  threadDiffHash?: string | undefined
  profileId: string
  repoFolder: string
  path: string
  staged: boolean
}

export interface GitDiffNotesDeps {
  userData: string
  resolveTab(profileId: string, toolTabId: string, senderId: number): { ownerId: string | undefined; detached: boolean } | null
  canAccessSharedTab(sessionId: string, profileId: string): boolean
  readRepoStatus(profileId: string, senderId: number, repoId: string): Promise<GitRepoStatusView>
  readRepoDiff(profileId: string, senderId: number, repoId: string, entryId: string, staged: boolean, wholeFile: boolean): Promise<GitDiffView>
  resolveRepoFolder(profileId: string, senderId: number, repoId: string): Promise<{ folder: string; name: string } | null>
  onChanged?(event: GitDiffNotesChangedEvent): void
}

export const MAX_NOTES_PER_FILE = 100
export const MAX_NOTES_PER_WORKSPACE = 500
export const MAX_THREAD_MESSAGES = 20
export const MAX_NOTE_TITLE_CHARS = 120
export const MAX_NOTE_BODY_CHARS = 8_000
export const MAX_NOTE_QUESTION_CHARS = 2_000
export const MAX_NOTE_REPLY_CHARS = 4_000
export const MAX_NOTE_QUOTE_CHARS = 600
export const MAX_ADD_BATCH = 50
export const MAX_CURRENT_DIFF_CHARS = 80_000
const MAX_CONTEXTS_PER_SESSION = 32
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g
const NOTE_ID_RE = /^n-[0-9a-f]{8,16}$/
const QUESTION_ID_RE = /^q-[0-9a-f]{8,16}$/
const CONTEXT_ID_RE = /^ctx-[0-9a-f]{16,32}$/

interface StoredBucket {
  repoFolder: string
  path: string
  staged: boolean
  notes: GitDiffNote[]
}

interface StoredWorkspaceNotes {
  version: 1
  buckets: Record<string, StoredBucket>
}

interface ActiveDiffContext {
  senderId: number
  profileId: string
  toolTabId: string
  repoId: string
  path: string
  staged: boolean
  wholeFile: boolean
  updatedAt: number
}

interface SessionDiffContext {
  id: string
  sessionId: string
  profileId: string
  senderId: number
  toolTabId: string
  repoId: string
  repoFolder: string
  repoName: string
  path: string
  staged: boolean
  wholeFile: boolean
  diffHash: string
  renderedLineLimit: number
}

interface AuthoritativeDiffSnapshot {
  repoFolder: string
  otherSidePresent: boolean
  repoName: string
  entryId: string
  hunkDiff: GitDiffView
  wholeDiff: GitDiffView
  viewDiff: GitDiffView
  diffHash: string
  sensitivePath: boolean
  withholdContent: boolean
  redactedKeys: Set<string>
  numberedLines: NumberedDiffLine[]
}

function cleanText(text: string, maxChars: number): string {
  return text.replace(/\r\n?/g, '\n').replace(CONTROL_CHARS, '').trim().slice(0, maxChars)
}

function maskAndClean(text: string, maxChars: number): string {
  return maskSecrets(cleanText(text, maxChars)).text
}

export function gitDiffNotesStorePath(userData: string, profileId: string): string {
  return join(userData, 'git-diff-notes', `${hashText(profileId)}.json`)
}

/** Unconditional on-disk cleanup when a workspace is removed or evicted before `GitDiffNotesService` is instantiated. */
export async function removeWorkspaceGitDiffNotes(userData: string, profileId: string): Promise<void> {
  await rm(gitDiffNotesStorePath(userData, profileId), { force: true }).catch(() => undefined)
}

function fileBucketKey(repoFolder: string, path: string, staged: boolean): string {
  return `${repoFolder}\0${staged ? 'staged' : 'working'}\0${path}`
}

function hashText(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function findEntryOnSide(status: GitRepoStatusView, path: string, staged: boolean): GitEntryView | undefined {
  const groups = staged ? [status.staged] : [status.unstaged, status.untracked, status.conflicted]
  for (const group of groups) {
    const found = group.find(entry => entry.path === path)
    if (found) return found
  }
  return undefined
}

function isCombinedDiff(text: string): boolean {
  return /^(?:diff --(?:cc|combined) |@{3,} )/m.test(text)
}

function isStaleGitError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const e = error as { name?: unknown; code?: unknown; message?: unknown }
  if (e.name === 'GitStaleError' || e.code === 'GIT_STALE') return true
  const message = typeof e.message === 'string' ? e.message : ''
  return /file list changed|changed since you looked|stale/i.test(message)
}

/** A line conversation and an explanation can cover the same code. Only current anchors claim a range. */
function occupiesRange(note: GitDiffNote, kind: GitDiffNote['kind'], side: DiffNoteSide, start: number, end: number): boolean {
  return note.kind === kind && !note.unanchored && !note.stale &&
    note.side === side && rangesOverlap(note.startLine, note.endLine, start, end)
}

function buildLineMap(lines: readonly NumberedDiffLine[], limit: number): {
  bySideLine: Map<string, { order: number; line: NumberedDiffLine }>
  uniqueQuotes: Map<string, { side: DiffNoteSide; startLine: number; endLine: number } | null>
} {
  const bySideLine = new Map<string, { order: number; line: NumberedDiffLine }>()
  const uniqueQuotes = new Map<string, { side: DiffNoteSide; startLine: number; endLine: number } | null>()
  const bounded = Math.min(lines.length, limit)
  for (let order = 0; order < bounded; order++) {
    const line = lines[order]!
    if (line.newLine !== null) {
      bySideLine.set(`new:${line.newLine}`, { order, line })
    } else if (line.oldLine !== null) {
      bySideLine.set(`old:${line.oldLine}`, { order, line })
    }
  }
  // Build single-line unique quote index for re-anchoring.
  for (const [key, item] of bySideLine) {
    const [sideStr, lineNumStr] = key.split(':')
    const side = sideStr as DiffNoteSide
    const lineNum = Number(lineNumStr)
    const masked = maskSecrets(item.line.text.replace(CONTROL_CHARS, '')).text
    const quoteKey = `${side}:${masked.slice(0, MAX_NOTE_QUOTE_CHARS)}`
    uniqueQuotes.set(quoteKey, uniqueQuotes.has(quoteKey) ? null : { side, startLine: lineNum, endLine: lineNum })
  }
  return { bySideLine, uniqueQuotes }
}

function extractRangeQuote(
  lines: readonly NumberedDiffLine[],
  bySideLine: ReadonlyMap<string, { order: number; line: NumberedDiffLine }>,
  side: DiffNoteSide,
  startLine: number,
  endLine: number,
  redactedKeys: ReadonlySet<string>,
  withholdContent: boolean,
): { valid: boolean; quote: string; redacted: boolean } {
  const start = bySideLine.get(`${side}:${startLine}`)
  const end = bySideLine.get(`${side}:${endLine}`)
  if (!start || !end || start.order > end.order) return { valid: false, quote: '', redacted: false }
  const collected: string[] = []
  let redacted = withholdContent
  for (let i = start.order; i <= end.order; i++) {
    const entry = lines[i]!
    const num = side === 'new' ? entry.newLine : (entry.newLine === null ? entry.oldLine : null)
    if (num === null) continue
    if (num < startLine || num > endLine) continue
    if (redactedKeys.has(`${side}:${num}`)) redacted = true
    collected.push(entry.text.replace(CONTROL_CHARS, ''))
  }
  if (collected.length === 0) return { valid: false, quote: '', redacted: false }
  if (redacted) return { valid: true, quote: '', redacted: true }
  const joined = maskSecrets(collected.join('\n')).text
  return { valid: true, quote: joined.slice(0, MAX_NOTE_QUOTE_CHARS), redacted: false }
}

function findUniqueRangeQuote(
  lines: readonly NumberedDiffLine[],
  limit: number,
  side: DiffNoteSide,
  quote: string,
  redactedKeys: ReadonlySet<string>,
): { startLine: number; endLine: number } | null {
  if (!quote) return null
  const wantLines = quote.split('\n')
  const stream: Array<{ lineNum: number; text: string }> = []
  const bounded = Math.min(lines.length, limit)
  for (let i = 0; i < bounded; i++) {
    const entry = lines[i]!
    const num = side === 'new' ? entry.newLine : (entry.newLine === null ? entry.oldLine : null)
    if (num === null) continue
    if (redactedKeys.has(`${side}:${num}`)) {
      stream.push({ lineNum: num, text: '\0REDACTED\0' })
    } else {
      stream.push({ lineNum: num, text: maskSecrets(entry.text.replace(CONTROL_CHARS, '')).text })
    }
  }
  let match: { startLine: number; endLine: number } | null = null
  for (let i = 0; i + wantLines.length <= stream.length; i++) {
    let ok = true
    for (let j = 0; j < wantLines.length; j++) {
      if (stream[i + j]!.text !== wantLines[j]) { ok = false; break }
    }
    if (!ok) continue
    const candidate = { startLine: stream[i]!.lineNum, endLine: stream[i + wantLines.length - 1]!.lineNum }
    if (match) return null // Ambiguous match
    match = candidate
  }
  return match
}

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart <= bEnd && bStart <= aEnd
}

function annotateDiffForCli(
  lines: readonly NumberedDiffLine[],
  limit: number,
  redactedKeys: ReadonlySet<string>,
  withholdContent: boolean,
  maxLineChars = Infinity,
): { text: string | null; truncated: boolean } {
  if (withholdContent) return { text: null, truncated: false }
  const bounded = Math.min(lines.length, limit)
  const out: string[] = []
  let chars = 0
  let truncated = lines.length > limit
  for (let i = 0; i < bounded; i++) {
    const entry = lines[i]!
    let prefix = '        '
    let content = entry.text.replace(CONTROL_CHARS, '')
    if (entry.newLine !== null && entry.oldLine !== null) {
      prefix = `new:${entry.newLine} `
      if (redactedKeys.has(`new:${entry.newLine}`) || redactedKeys.has(`old:${entry.oldLine}`)) {
        content = ' [REDACTED PRIVATE KEY]'
      } else {
        content = maskSecrets(content).text
      }
    } else if (entry.newLine !== null) {
      prefix = `new:${entry.newLine} `
      content = redactedKeys.has(`new:${entry.newLine}`) ? '+[REDACTED PRIVATE KEY]' : maskSecrets(content).text
    } else if (entry.oldLine !== null) {
      prefix = `old:${entry.oldLine} `
      content = redactedKeys.has(`old:${entry.oldLine}`) ? '-[REDACTED PRIVATE KEY]' : maskSecrets(content).text
    } else if (entry.kind === 'hunk') {
      // Discard Git's optional hunk-header source suffix (which may copy lines from inside a private-key block).
      const header = /^(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/.exec(content)
      content = header ? header[1]! : '@@'
    } else {
      content = maskSecrets(content).text
    }
    const row = prefix + (content.length > maxLineChars ? content.slice(0, maxLineChars) + '…' : content)
    if (chars + row.length + 1 > MAX_CURRENT_DIFF_CHARS) {
      truncated = true
      break
    }
    out.push(row)
    chars += row.length + 1
  }
  return { text: out.join('\n'), truncated }
}

/** Validate untrusted request JSON from Host HTTP or WSL socket before dispatching. */
export function parseGitNotesRequest(value: unknown): GitDiffNotesRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid git-notes request.')
  }
  const obj = value as Record<string, unknown>
  const action = obj.action
  const keys = Object.keys(obj)
  const allow = (allowed: readonly string[]): void => {
    if (keys.some(k => !allowed.includes(k))) throw new Error('Unexpected field in git-notes request.')
  }
  if (action === 'current') {
    allow(['action'])
    return { action: 'current' }
  }
  if (action === 'list') {
    allow(['action', 'contextId'])
    if (obj.contextId !== undefined && (typeof obj.contextId !== 'string' || !CONTEXT_ID_RE.test(obj.contextId))) {
      throw new Error('Invalid contextId.')
    }
    return { action: 'list', ...(obj.contextId !== undefined ? { contextId: obj.contextId } : {}) }
  }
  if (action === 'add') {
    allow(['action', 'contextId', 'notes'])
    if (typeof obj.contextId !== 'string' || !CONTEXT_ID_RE.test(obj.contextId)) {
      throw new Error('add requires a valid contextId from current.')
    }
    if (!Array.isArray(obj.notes) || obj.notes.length < 1 || obj.notes.length > MAX_ADD_BATCH) {
      throw new Error(`notes must be a non-empty array of at most ${MAX_ADD_BATCH} items.`)
    }
    const notes: GitDiffNoteDraftInput[] = obj.notes.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid note entry.')
      const rec = item as Record<string, unknown>
      if (Object.keys(rec).some(k => !['side', 'startLine', 'endLine', 'title', 'body'].includes(k))) {
        throw new Error('Unexpected field in note entry.')
      }
      const side = rec.side
      if (side !== 'new' && side !== 'old') throw new Error('Note side must be "new" or "old".')
      const startLine = rec.startLine
      const endLine = rec.endLine ?? startLine
      if (typeof startLine !== 'number' || !Number.isSafeInteger(startLine) || startLine < 1 || startLine > 1_000_000) {
        throw new Error('Invalid note startLine.')
      }
      if (typeof endLine !== 'number' || !Number.isSafeInteger(endLine) || endLine < startLine || endLine > 1_000_000) {
        throw new Error('Invalid note endLine.')
      }
      if (rec.title !== undefined && (typeof rec.title !== 'string' || rec.title.length > MAX_NOTE_TITLE_CHARS * 2)) {
        throw new Error('Invalid note title.')
      }
      if (typeof rec.body !== 'string' || rec.body.trim().length === 0 || rec.body.length > MAX_NOTE_BODY_CHARS * 2) {
        throw new Error('Invalid note body.')
      }
      return {
        side,
        startLine,
        endLine,
        ...(typeof rec.title === 'string' && rec.title.trim() ? { title: rec.title } : {}),
        body: rec.body,
      }
    })
    return { action: 'add', contextId: obj.contextId, notes }
  }
  if (action === 'reply') {
    allow(['action', 'noteId', 'questionId', 'text'])
    if (typeof obj.noteId !== 'string' || !NOTE_ID_RE.test(obj.noteId)) throw new Error('Invalid noteId.')
    if (obj.questionId !== undefined && (typeof obj.questionId !== 'string' || !QUESTION_ID_RE.test(obj.questionId))) {
      throw new Error('Invalid questionId.')
    }
    if (typeof obj.text !== 'string' || obj.text.trim().length === 0 || obj.text.length > MAX_NOTE_REPLY_CHARS * 2) {
      throw new Error('Invalid reply text.')
    }
    return {
      action: 'reply',
      noteId: obj.noteId,
      ...(typeof obj.questionId === 'string' ? { questionId: obj.questionId } : {}),
      text: obj.text,
    }
  }
  if (action === 'delete') {
    allow(['action', 'noteId', 'contextId'])
    if (typeof obj.noteId !== 'string' || !NOTE_ID_RE.test(obj.noteId)) throw new Error('Invalid noteId.')
    if (obj.contextId !== undefined && (typeof obj.contextId !== 'string' || !CONTEXT_ID_RE.test(obj.contextId))) {
      throw new Error('Invalid contextId.')
    }
    return {
      action: 'delete',
      noteId: obj.noteId,
      ...(typeof obj.contextId === 'string' ? { contextId: obj.contextId } : {}),
    }
  }
  throw new Error('Unknown git-notes action. Use current, list, add, reply, or delete.')
}

export class GitDiffNotesService {
  private readonly dir: string
  private readonly cache = new Map<string, StoredWorkspaceNotes>()
  private readonly queues = new Map<string, Promise<unknown>>()
  private readonly activeContexts = new Map<string, ActiveDiffContext>()
  private readonly sessionContexts = new Map<string, Map<string, SessionDiffContext>>()
  // These guards live only for the duration of an IPC send, including the wait for a paste echo.
  private readonly sending = new Set<string>()
  private contextSeq = 0

  constructor(private readonly deps: GitDiffNotesDeps) {
    this.dir = join(deps.userData, 'git-diff-notes')
  }

  private storePath(profileId: string): string {
    return gitDiffNotesStorePath(this.deps.userData, profileId)
  }

  private enqueue<T>(profileId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(profileId) ?? Promise.resolve()
    const next = previous.then(work, work)
    const tracked = next.then(() => undefined, () => undefined).finally(() => {
      if (this.queues.get(profileId) === tracked) this.queues.delete(profileId)
    })
    this.queues.set(profileId, tracked)
    return next
  }

  private cloneWorkspace(data: StoredWorkspaceNotes): StoredWorkspaceNotes {
    const buckets: Record<string, StoredBucket> = Object.create(null) as Record<string, StoredBucket>
    for (const [k, b] of Object.entries(data.buckets)) {
      buckets[k] = { repoFolder: b.repoFolder, path: b.path, staged: b.staged, notes: b.notes.map(n => this.cloneNote(n)) }
    }
    return { version: 1, buckets }
  }

  private async loadWorkspace(profileId: string): Promise<StoredWorkspaceNotes> {
    const cached = this.cache.get(profileId)
    if (cached) return this.cloneWorkspace(cached)
    try {
      const raw = JSON.parse(await readFile(this.storePath(profileId), 'utf8')) as unknown
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw as { version?: unknown }).version !== 1) {
        throw new Error('Stored Git diff notes file is invalid.')
      }
      const buckets: Record<string, StoredBucket> = Object.create(null) as Record<string, StoredBucket>
      const src = (raw as { buckets?: unknown }).buckets
      if (src && typeof src === 'object' && !Array.isArray(src)) {
        for (const [k, entry] of Object.entries(src as Record<string, unknown>)) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
          const b = entry as Partial<StoredBucket>
          if (typeof b.repoFolder === 'string' && typeof b.path === 'string' && typeof b.staged === 'boolean' && Array.isArray(b.notes)) {
            buckets[k] = { repoFolder: b.repoFolder, path: b.path, staged: b.staged, notes: b.notes as GitDiffNote[] }
          }
        }
      }
      const loaded: StoredWorkspaceNotes = { version: 1, buckets }
      this.cache.set(profileId, loaded)
      return this.cloneWorkspace(loaded)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const empty: StoredWorkspaceNotes = { version: 1, buckets: Object.create(null) as Record<string, StoredBucket> }
        this.cache.set(profileId, empty)
        return this.cloneWorkspace(empty)
      }
      throw error
    }
  }

  private async saveWorkspace(profileId: string, data: StoredWorkspaceNotes): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    await writeFileAtomic(this.storePath(profileId), JSON.stringify(data, null, 2))
    this.cache.set(profileId, this.cloneWorkspace(data))
  }

  private totalNotes(data: StoredWorkspaceNotes): number {
    let total = 0
    for (const bucket of Object.values(data.buckets)) total += bucket.notes.length
    return total
  }

  private cloneNote(note: GitDiffNote): GitDiffNote {
    return { ...note, thread: note.thread.map(m => ({ ...m })) }
  }

  private contextKey(profileId: string, toolTabId: string): string {
    return `${profileId}:${toolTabId}`
  }

  /** Called by trusted renderer GitPanel whenever its visible diff selection changes or clears. */
  reportDiffContext(senderId: number, report: GitDiffContextReport | null, clearTarget?: { profileId: string; toolTabId: string }): void {
    if (report === null) {
      if (!clearTarget) return
      const key = this.contextKey(clearTarget.profileId, clearTarget.toolTabId)
      const existing = this.activeContexts.get(key)
      // Ignore late clears from an old sender after pop-out / return / promote.
      if (existing && existing.senderId === senderId) this.activeContexts.delete(key)
      return
    }
    const resolved = this.deps.resolveTab(report.profileId, report.toolTabId, senderId)
    if (!resolved) return
    const key = this.contextKey(report.profileId, report.toolTabId)
    this.activeContexts.set(key, {
      senderId,
      profileId: report.profileId,
      toolTabId: report.toolTabId,
      repoId: report.repoId,
      path: report.path,
      staged: report.staged,
      wholeFile: report.wholeFile,
      updatedAt: ++this.contextSeq,
    })
  }

  /**
   * Whether the diff a session would read with `current` is the one shown in this Git tab. Read-only: the panel reports what it
   * shows, and a tab the session owns comes before a shared one. `missing` while either is not reported, as during a reload.
   */
  openDiffMatches(sessionId: string, ownerId: string, senderId: number, asked: GitDiffContextReport): 'same' | 'missing' | 'different' {
    const same = (entry: ActiveDiffContext): boolean => entry.senderId === senderId && entry.repoId === asked.repoId
      && entry.path === asked.path && entry.staged === asked.staged && entry.wholeFile === asked.wholeFile
    const shown = this.activeContexts.get(this.contextKey(asked.profileId, asked.toolTabId))
    if (!shown) return 'missing'
    if (!same(shown)) return 'different'
    const read = this.resolveSessionActiveContext(sessionId, asked.profileId, ownerId)
    return !read ? 'missing' : same(read) ? 'same' : 'different'
  }

  /** Questions carry their own excerpt and reply IDs, so another tab's precedence for "current" is irrelevant. */
  questionTabMatches(sessionId: string, ownerId: string, senderId: number, asked: GitDiffContextReport, detached: boolean): boolean {
    const tab = this.deps.resolveTab(asked.profileId, asked.toolTabId, senderId)
    const shown = this.activeContexts.get(this.contextKey(asked.profileId, asked.toolTabId))
    return !!tab && tab.detached === detached && (tab.ownerId === ownerId ||
      (tab.ownerId === undefined && this.deps.canAccessSharedTab(sessionId, asked.profileId))) &&
      shown?.senderId === senderId && shown.repoId === asked.repoId && shown.path === asked.path &&
      shown.staged === asked.staged && shown.wholeFile === asked.wholeFile
  }

  /** Clear contexts owned by a closed/reloaded renderer webContents. */
  releaseSender(senderId: number): void {
    for (const [key, entry] of this.activeContexts) {
      if (entry.senderId === senderId) this.activeContexts.delete(key)
    }
  }

  async flushWorkspace(profileId: string): Promise<void> {
    await this.queues.get(profileId)
  }

  /** Migration owns the files during a repair or rollback. Forget only the in-memory copy. */
  invalidateWorkspace(profileId: string): void {
    this.cache.delete(profileId)
    for (const [key, entry] of this.activeContexts) {
      if (entry.profileId === profileId) this.activeContexts.delete(key)
    }
    for (const contexts of this.sessionContexts.values()) {
      for (const [id, ctx] of contexts) {
        if (ctx.profileId === profileId) contexts.delete(id)
      }
    }
  }

  /** Remove all cached contexts and persisted notes when a workspace is removed. */
  async removeWorkspace(profileId: string): Promise<void> {
    this.invalidateWorkspace(profileId)
    await this.enqueue(profileId, async () => {
      this.cache.delete(profileId)
      await rm(this.storePath(profileId), { force: true }).catch(() => undefined)
    })
  }

  private resolveSessionActiveContext(sessionId: string, profileId: string, ownerId: string): ActiveDiffContext | null {
    const owned: ActiveDiffContext[] = []
    const shared: ActiveDiffContext[] = []
    for (const entry of this.activeContexts.values()) {
      if (entry.profileId !== profileId) continue
      const tab = this.deps.resolveTab(profileId, entry.toolTabId, entry.senderId)
      if (!tab) continue
      if (tab.ownerId === ownerId) owned.push(entry)
      else if (tab.ownerId === undefined) shared.push(entry)
    }
    if (owned.length > 0) {
      owned.sort((a, b) => b.updatedAt - a.updatedAt)
      return owned[0]!
    }
    if (shared.length > 0 && this.deps.canAccessSharedTab(sessionId, profileId)) {
      shared.sort((a, b) => b.updatedAt - a.updatedAt)
      return shared[0]!
    }
    return null
  }

  private rememberSessionContext(ctx: SessionDiffContext): void {
    let map = this.sessionContexts.get(ctx.sessionId)
    if (!map) {
      map = new Map()
      this.sessionContexts.set(ctx.sessionId, map)
    }
    map.delete(ctx.id)
    map.set(ctx.id, ctx)
    while (map.size > MAX_CONTEXTS_PER_SESSION) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) map.delete(oldest)
      else break
    }
  }

  private getSessionContext(sessionId: string, profileId: string, ownerId: string, contextId: string): SessionDiffContext | null {
    const ctx = this.sessionContexts.get(sessionId)?.get(contextId)
    if (!ctx || ctx.profileId !== profileId) return null
    const tab = this.deps.resolveTab(profileId, ctx.toolTabId, ctx.senderId)
    if (!tab) return null
    if (tab.ownerId === ownerId) return ctx
    if (tab.ownerId === undefined && this.deps.canAccessSharedTab(sessionId, profileId)) return ctx
    return null
  }

  private async loadAuthoritativeDiff(
    profileId: string,
    senderId: number,
    repoId: string,
    path: string,
    staged: boolean,
    wholeFile: boolean,
  ): Promise<AuthoritativeDiffSnapshot> {
    const repo = await this.deps.resolveRepoFolder(profileId, senderId, repoId)
    if (!repo) throw new Error('The Git repository is no longer available.')
    const readOnce = async () => {
      const status = await this.deps.readRepoStatus(profileId, senderId, repoId)
      const entry = findEntryOnSide(status, path, staged)
      if (!entry) throw new Error('The selected file is no longer in this Git view.')
      const [hunkDiff, wholeDiff] = await Promise.all([
        this.deps.readRepoDiff(profileId, senderId, repoId, entry.id, staged, false),
        this.deps.readRepoDiff(profileId, senderId, repoId, entry.id, staged, true),
      ])
      return { entryId: entry.id, entryKind: entry.kind, originalPath: entry.originalPath, hunkDiff, wholeDiff,
        otherSidePresent: !!findEntryOnSide(status, path, !staged) }
    }
    let result: Awaited<ReturnType<typeof readOnce>>
    try {
      result = await readOnce()
    } catch (error) {
      if (!isStaleGitError(error)) throw error
      result = await readOnce()
    }
    const { entryId, entryKind, originalPath, hunkDiff, wholeDiff } = result
    const viewDiff = wholeFile ? wholeDiff : hunkDiff
    const diffHash = hashText(diffFingerprintText(viewDiff))
    const sensitivePath = looksSensitivePath(path) || (originalPath !== null && looksSensitivePath(originalPath))
    const combinedDiff = entryKind === 'unmerged'
      || (hunkDiff.kind === 'text' && isCombinedDiff(hunkDiff.text))
      || (wholeDiff.kind === 'text' && isCombinedDiff(wholeDiff.text))
    let withholdContent = sensitivePath || combinedDiff
    let redactedKeys = new Set<string>()
    if (!withholdContent && viewDiff.kind === 'text') {
      const signaturesMatch = wholeDiff.kind === 'text' && !wholeDiff.truncated && hunkDiff.kind === 'text'
        && diffChangeSignature(wholeDiff.text) === diffChangeSignature(hunkDiff.text)
      if (signaturesMatch) {
        redactedKeys = classifyPrivateKeyLines(wholeDiff.text)
      } else {
        // Whole-file classification unavailable, truncated, or disagreed with hunk read: withhold content safely.
        withholdContent = true
      }
    }
    const numberedLines = viewDiff.kind === 'text'
      ? numberDiffLines(viewDiff.text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n'))
      : []
    return {
      repoFolder: repo.folder,
      repoName: repo.name,
      entryId,
      otherSidePresent: result.otherSidePresent,
      hunkDiff,
      wholeDiff,
      viewDiff,
      diffHash,
      sensitivePath,
      withholdContent,
      redactedKeys,
      numberedLines,
    }
  }

  /** Reconcile notes for one file against its current diff and migrate only disappeared anchors on partial staging. */
  private reconcileBucketInPlace(
    data: StoredWorkspaceNotes,
    snapshot: AuthoritativeDiffSnapshot,
    path: string,
    staged: boolean,
    otherSidePresent: boolean | null,
    otherSideSnapshot: AuthoritativeDiffSnapshot | null,
  ): boolean {
    let dirty = false
    const key = fileBucketKey(snapshot.repoFolder, path, staged)
    const otherKey = fileBucketKey(snapshot.repoFolder, path, !staged)
    const { bySideLine } = buildLineMap(snapshot.numberedLines, MAX_RENDERED_LINES)

    // 1. Reconcile existing notes on the target side.
    const targetBucket = data.buckets[key]
    if (targetBucket && snapshot.viewDiff.kind === 'text' && !snapshot.viewDiff.truncated) {
      const overlapsAnchored = (note: GitDiffNote, startLine: number, endLine: number): boolean =>
        targetBucket.notes.some(other => other.id !== note.id && occupiesRange(other, note.kind, note.side, startLine, endLine))
      // Reconcile currently anchored notes before attempting to re-anchor previously unanchored notes.
      const orderedNotes = [
        ...targetBucket.notes.filter(n => !n.unanchored),
        ...targetBucket.notes.filter(n => n.unanchored),
      ]
      for (const note of orderedNotes) {
        const current = extractRangeQuote(
          snapshot.numberedLines, bySideLine, note.side, note.startLine, note.endLine,
          snapshot.redactedKeys, snapshot.withholdContent,
        )
        const canAnchorAtCurrent = current.valid && ((!note.unanchored && !note.stale) ||
          !overlapsAnchored(note, note.startLine, note.endLine))
        if (canAnchorAtCurrent && (note.redacted || snapshot.withholdContent || current.quote === note.quote)) {
          if (note.stale || note.unanchored) {
            note.stale = false
            note.unanchored = false
            dirty = true
          }
          continue
        }
        if (!note.redacted && !snapshot.withholdContent && note.quote) {
          const moved = findUniqueRangeQuote(snapshot.numberedLines, MAX_RENDERED_LINES, note.side, note.quote, snapshot.redactedKeys)
          if (moved && !overlapsAnchored(note, moved.startLine, moved.endLine)) {
            note.startLine = moved.startLine
            note.endLine = moved.endLine
            note.stale = false
            note.unanchored = false
            dirty = true
            continue
          }
        }
        if (canAnchorAtCurrent) {
          if (!note.stale || note.unanchored) {
            note.stale = true
            note.unanchored = false
            dirty = true
          }
        } else if (!note.unanchored || !note.stale) {
          note.stale = true
          note.unanchored = true
          dirty = true
        }
      }
    }

    // 2. Partial-staging migration: only migrate notes from the opposite side whose anchor disappeared there
    //    AND uniquely match a non-redacted quote here without overlapping any existing anchored note here.
    const otherBucket = data.buckets[otherKey]
    if (otherBucket && otherBucket.notes.length > 0 && snapshot.viewDiff.kind === 'text' && !snapshot.viewDiff.truncated && !snapshot.withholdContent) {
      const otherMap = otherSideSnapshot && otherSideSnapshot.viewDiff.kind === 'text' && !otherSideSnapshot.viewDiff.truncated
        ? buildLineMap(otherSideSnapshot.numberedLines, MAX_RENDERED_LINES).bySideLine
        : null
      const remainingOther: GitDiffNote[] = []
      const targetNotes = data.buckets[key]?.notes ?? []
      for (const note of otherBucket.notes) {
        if (this.isSending(note)) { remainingOther.push(note); continue }
        let disappeared = false
        if (otherSidePresent === false) {
          disappeared = true
        } else if (otherSideSnapshot && otherMap) {
          const check = extractRangeQuote(
            otherSideSnapshot.numberedLines, otherMap, note.side, note.startLine, note.endLine,
            otherSideSnapshot.redactedKeys, otherSideSnapshot.withholdContent,
          )
          const stillOnOther = check.valid && (note.redacted || otherSideSnapshot.withholdContent || check.quote === note.quote)
          if (!stillOnOther) {
            const movedOther = !note.redacted && !otherSideSnapshot.withholdContent && note.quote
              ? findUniqueRangeQuote(otherSideSnapshot.numberedLines, MAX_RENDERED_LINES, note.side, note.quote, otherSideSnapshot.redactedKeys)
              : null
            if (!movedOther) disappeared = true
          }
        }
        if (disappeared && !note.redacted && note.quote) {
          const matched = findUniqueRangeQuote(snapshot.numberedLines, MAX_RENDERED_LINES, note.side, note.quote, snapshot.redactedKeys)
          const overlaps = matched
            ? targetNotes.some(existing => occupiesRange(existing, note.kind, note.side, matched.startLine, matched.endLine))
            : true
          if (matched && !overlaps && targetNotes.length < MAX_NOTES_PER_FILE) {
            if (!data.buckets[key]) {
              data.buckets[key] = { repoFolder: snapshot.repoFolder, path, staged, notes: targetNotes }
            }
            targetNotes.push({
              ...note,
              startLine: matched.startLine,
              endLine: matched.endLine,
              stale: false,
              unanchored: false,
            })
            dirty = true
            continue
          }
        }
        remainingOther.push(note)
      }
      if (remainingOther.length !== otherBucket.notes.length) {
        if (remainingOther.length === 0) delete data.buckets[otherKey]
        else otherBucket.notes = remainingOther
        dirty = true
      }
    }
    return dirty
  }

  /** Renderer read: get reconciled notes for a file currently open in a Git panel. */
  async getFileNotes(
    profileId: string,
    senderId: number,
    repoId: string,
    path: string,
    staged: boolean,
    wholeFile = false,
    threadDiffHash?: string,
  ): Promise<GitDiffNotesFileView> {
    return this.enqueue(profileId, async () => {
      const repo = await this.deps.resolveRepoFolder(profileId, senderId, repoId)
      if (!repo) return { repoFolder: '', path, staged, notes: [] }
      const data = await this.loadWorkspace(profileId)
      // UI refreshes share the queue with CLI replies. Skip unnecessary Git reads and use the status that supplied the diff.
      const other = data.buckets[fileBucketKey(repo.folder, path, !staged)]
      const key = fileBucketKey(repo.folder, path, staged)
      const current = data.buckets[key]?.notes
      if (!other?.notes.length && !current?.length) {
        return { repoFolder: repo.folder, path, staged, notes: [] }
      }
      // A question just verified this diff. Re-reading Git here would put two more diff reads
      // ahead of the helper reply in this queue. Never use this shortcut to prepare a send.
      const threadUpdate = threadDiffHash && current?.some(n => n.thread.some(m => m.diffHash === threadDiffHash))
      const snapshot = threadUpdate ? null
        : await this.loadAuthoritativeDiff(profileId, senderId, repoId, path, staged, wholeFile).catch(() => null)
      if (snapshot && snapshot.repoFolder === repo.folder) {
        const opposite = snapshot.otherSidePresent && other?.notes.length
          ? await this.loadAuthoritativeDiff(profileId, senderId, repoId, path, !staged, wholeFile).catch(() => null)
          : null
        const dirty = this.reconcileBucketInPlace(data, snapshot, path, staged, snapshot.otherSidePresent, opposite)
        if (dirty) await this.saveWorkspace(profileId, data)
      }
      const notes = (data.buckets[key]?.notes ?? []).map(n => this.cloneNote(n))
      for (const note of notes) {
        for (const message of note.thread) if (this.sending.has(message.id)) message.sending = true
      }
      return {
        repoFolder: repo.folder,
        path,
        staged,
        notes,
      }
    })
  }

  private isSending(note: GitDiffNote): boolean {
    return note.thread.some(message => this.sending.has(message.id))
  }

  private assertRemovable(notes: GitDiffNote[], noteId?: string): void {
    if (notes.some(note => (!noteId || note.id === noteId) && this.isSending(note))) {
      throw new Error('Wait for the question to finish sending before removing it.')
    }
  }

  /** Renderer UI: delete one note. */
  async deleteNoteFromUi(profileId: string, senderId: number, repoId: string, path: string, staged: boolean, noteId: string): Promise<boolean> {
    if (!NOTE_ID_RE.test(noteId)) throw new Error('Invalid note ID.')
    return this.enqueue(profileId, async () => {
      const repo = await this.deps.resolveRepoFolder(profileId, senderId, repoId)
      if (!repo) return false
      const data = await this.loadWorkspace(profileId)
      const key = fileBucketKey(repo.folder, path, staged)
      const bucket = data.buckets[key]
      if (!bucket) return false
      this.assertRemovable(bucket.notes, noteId)
      const before = bucket.notes.length
      bucket.notes = bucket.notes.filter(n => n.id !== noteId)
      if (bucket.notes.length === before) return false
      if (bucket.notes.length === 0) delete data.buckets[key]
      await this.saveWorkspace(profileId, data)
      this.deps.onChanged?.({ profileId, repoFolder: repo.folder, path, staged })
      return true
    })
  }

  /** Renderer UI: clear all notes on one file/side. */
  async clearFileNotesFromUi(profileId: string, senderId: number, repoId: string, path: string, staged: boolean): Promise<boolean> {
    return this.enqueue(profileId, async () => {
      const repo = await this.deps.resolveRepoFolder(profileId, senderId, repoId)
      if (!repo) return false
      const data = await this.loadWorkspace(profileId)
      const key = fileBucketKey(repo.folder, path, staged)
      if (!data.buckets[key]) return false
      this.assertRemovable(data.buckets[key].notes)
      delete data.buckets[key]
      await this.saveWorkspace(profileId, data)
      this.deps.onChanged?.({ profileId, repoFolder: repo.folder, path, staged })
      return true
    })
  }

  /** A line question uses this panel's selection, even when another Git tab would win a CLI 'current' lookup. */
  async prepareLineQuestion(senderId: number, report: GitDiffContextReport, anchor: unknown, question: unknown): Promise<string> {
    const { profileId, toolTabId, repoId, path, staged, wholeFile } = report
    if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) throw new Error('Invalid diff line.')
    const { side, line, order, quote } = anchor as Partial<GitLineAnchor>
    if ((side !== 'old' && side !== 'new') || typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1
      || typeof order !== 'number' || !Number.isInteger(order) || order < 0 || order >= MAX_RENDERED_LINES
      || typeof quote !== 'string' || quote.length > 512 * 1024 || typeof question !== 'string'
      || !question.trim() || question.length > MAX_NOTE_QUESTION_CHARS) throw new Error('Invalid line question.')
    const checkPanel = (): void => {
      const shown = this.activeContexts.get(this.contextKey(profileId, toolTabId))
      if (!shown || shown.senderId !== senderId || shown.repoId !== repoId || shown.path !== path
        || shown.staged !== staged || shown.wholeFile !== wholeFile || !this.deps.resolveTab(profileId, toolTabId, senderId)) {
        throw new Error('The open diff changed. Review the selected line and try again.')
      }
    }
    checkPanel()
    const snapshot = await this.loadAuthoritativeDiff(profileId, senderId, repoId, path, staged, wholeFile)
    checkPanel()
    const selected = snapshot.numberedLines[order]
    if (!selected || selected.text !== quote || (selected.newLine === null ? 'old' : 'new') !== side
      || (selected.newLine ?? selected.oldLine) !== line) {
      throw new Error('The selected line changed. Refresh the diff and review the line before sending.')
    }
    // Classify on the whole file before clipping. A private key may start outside the displayed hunk.
    const nearby = snapshot.numberedLines.slice(Math.max(0, order - 3), Math.min(order + 4, MAX_RENDERED_LINES))
      .filter(row => row.newLine !== null || row.oldLine !== null)
    const excerpt = annotateDiffForCli(nearby, nearby.length, snapshot.redactedKeys, snapshot.withholdContent, 320).text
    return composeLineQuestionPrompt({ folder: snapshot.repoFolder, path, staged, side, line, excerpt, question })
  }

  /** Prepare one bound question. Only main holds the returned guard, never the renderer. */
  async createQuestionFromUi(input: GitNoteAskRequest & { senderId: number; recipientId: string | null }) {
    const { profileId, senderId, repoId, path, staged, wholeFile, target, tabId, recipientId } = input
    if (!target || typeof target !== 'object' || Array.isArray(target)) throw new Error('Invalid question target.')
    if (target.kind === 'line') {
      if ((target.side !== 'new' && target.side !== 'old') || !Number.isSafeInteger(target.line) || target.line < 1 ||
        typeof target.text !== 'string') throw new Error('Invalid line selection.')
    } else if ((target.kind !== 'note' && target.kind !== 'retry') ||
      (target.kind === 'note' && target.manual !== undefined && typeof target.manual !== 'boolean') ||
      typeof target.noteId !== 'string' || !NOTE_ID_RE.test(target.noteId) ||
      (target.kind === 'retry' && (typeof target.questionId !== 'string' || !QUESTION_ID_RE.test(target.questionId)))) {
      throw new Error('Invalid question target.')
    }
    if (typeof input.question !== 'string' || input.question.length > MAX_NOTE_QUESTION_CHARS) throw new Error('Invalid question.')
    const recipientHash = recipientId ? hashText(recipientId) : undefined
    const cleaned = maskAndClean(input.question, MAX_NOTE_QUESTION_CHARS)
    if (!cleaned && target.kind !== 'retry') throw new Error('Enter a question first.')
    const read = async () => {
      const snapshot = await this.loadAuthoritativeDiff(profileId, senderId, repoId, path, staged, wholeFile)
      if (snapshot.viewDiff.kind !== 'text' || snapshot.viewDiff.path !== path || snapshot.diffHash !== input.diffHash) {
        throw new Error('The diff changed. Check the line and try again.')
      }
      return snapshot
    }
    return this.enqueue(profileId, async () => {
      const snapshot = await read()
      const { repoFolder, repoName } = snapshot
      const data = await this.loadWorkspace(profileId)
      const key = fileBucketKey(repoFolder, path, staged)
      const other = snapshot.otherSidePresent && data.buckets[fileBucketKey(repoFolder, path, !staged)]?.notes.length
        ? await this.loadAuthoritativeDiff(profileId, senderId, repoId, path, !staged, wholeFile) : null
      this.reconcileBucketInPlace(data, snapshot, path, staged, snapshot.otherSidePresent, other)
      const bucket = data.buckets[key] ??= { repoFolder, path, staged, notes: [] }
      const { bySideLine } = buildLineMap(snapshot.numberedLines, MAX_RENDERED_LINES)
      const range = (side: DiffNoteSide, start: number, end: number) =>
        extractRangeQuote(snapshot.numberedLines, bySideLine, side, start, end, snapshot.redactedKeys, snapshot.withholdContent)
      const now = new Date().toISOString()
      let note: GitDiffNote | undefined
      if (target.kind === 'line') {
        const { side, line } = target
        if (bySideLine.get(`${side}:${line}`)?.line.text !== target.text) {
          throw new Error('This line is no longer in the displayed diff. Check the selection and try again.')
        }
        const matches = bucket.notes.filter(n => !n.stale && !n.unanchored && n.side === side &&
          n.startLine === line && n.endLine === line)
        note = matches.find(n => n.kind === 'question') ?? matches[0]
        if (!note) {
          if (bucket.notes.length >= MAX_NOTES_PER_FILE || this.totalNotes(data) >= MAX_NOTES_PER_WORKSPACE) {
            throw new Error('The notes limit has been reached. Remove a note or question and try again.')
          }
          const { quote, redacted } = range(side, line, line)
          note = {
            id: `n-${randomBytes(8).toString('hex')}`, kind: 'question', side, startLine: line, endLine: line,
            quote, redacted, body: '', createdAt: now, updatedAt: now, thread: [],
          }
          bucket.notes.push(note)
        }
      } else {
        note = bucket.notes.find(n => n.id === target.noteId)
        if (!note) throw new Error('This note is no longer present.')
        if (target.kind === 'note' && target.manual && note.kind === 'question') throw new Error('Line questions require docked Copilot.')
      }
      const anchor = range(note.side, note.startLine, note.endLine)
      if (note.stale || note.unanchored || !anchor.valid || (!anchor.redacted && !note.redacted && anchor.quote !== note.quote)) {
        throw new Error('The code for this thread changed. Select a current line to ask a question.')
      }
      if (this.isSending(note)) throw new Error('A question is already being sent on this line.')
      let message: GitDiffNoteMessage
      if (target.kind === 'retry') {
        const previous = note.thread.find(m => m.id === target.questionId && m.role === 'user')
        if (!previous || previous.status !== 'pending' || previous.deliveryState !== 'prepared' ||
          previous.targetSessionId !== tabId || previous.recipientHash !== recipientHash || previous.diffHash !== input.diffHash) {
          throw new Error('Only an unconfirmed question on its original diff and session can be retried.')
        }
        message = previous
      } else {
        const pending = note.thread.filter(m => m.role === 'user' && m.status === 'pending')
        if (pending.some(m => m.text === cleaned && m.targetSessionId === tabId)) {
          throw new Error('This question is already pending. Check the thread before sending it again.')
        }
        if (note.thread.length + pending.length + 2 > MAX_THREAD_MESSAGES) {
          throw new Error(`This note has reached the ${MAX_THREAD_MESSAGES}-message thread limit. Remove the thread to start over.`)
        }
        message = {
          id: `q-${randomBytes(8).toString('hex')}`, role: 'user', text: cleaned, createdAt: now, status: 'pending',
          targetSessionId: tabId, recipientHash, diffHash: input.diffHash,
          deliveryState: target.kind === 'note' && target.manual ? 'manual' : 'prepared',
        }
        note.thread.push(message)
        note.updatedAt = now
        await this.saveWorkspace(profileId, data)
      }
      const noteId = note.id
      const questionId = message.id
      const change = { profileId, repoFolder, path, staged, threadDiffHash: input.diffHash }
      this.sending.add(questionId)
      const pending = (): boolean => this.sending.has(questionId) && !!this.cache.get(profileId)?.buckets[key]?.notes
        .find(n => n.id === noteId)?.thread.some(m => m.id === questionId && m.status === 'pending' && m.deliveryState !== 'submitted')
      return {
        questionId, repoFolder, repoName, note: this.cloneNote(note), question: message.text,
        excerpt: anchor.redacted || note.redacted ? null : anchor.quote,
        sensitive: anchor.redacted || note.redacted,
        pending,
        revalidate: async () => {
          const latest = await read()
          if (latest.repoFolder !== repoFolder || !pending() || (!anchor.redacted && (latest.withholdContent ||
            [...latest.redactedKeys].some(k => !snapshot.redactedKeys.has(k))))) {
            throw new Error('The diff or question changed. Check the selection and try again.')
          }
        },
        release: () => {
          // Notify once with the final delivery state and the in-flight flag cleared.
          if (this.sending.delete(questionId)) this.deps.onChanged?.(change)
        },
      }
    })
  }

  async markQuestionSubmitted(profileId: string, repoFolder: string, path: string, staged: boolean, noteId: string, questionId: string): Promise<void> {
    await this.enqueue(profileId, async () => {
      const data = await this.loadWorkspace(profileId)
      const bucket = data.buckets[fileBucketKey(repoFolder, path, staged)]
      const note = bucket?.notes.find(n => n.id === noteId)
      const msg = note?.thread.find(m => m.id === questionId && m.role === 'user')
      if (!msg || msg.deliveryState === 'submitted') return
      msg.deliveryState = 'submitted'
      // Enter was already written. Even if the disk write fails, this session must never offer another send.
      this.cache.set(profileId, this.cloneWorkspace(data))
      await this.saveWorkspace(profileId, data)
      if (!this.sending.has(questionId)) this.deps.onChanged?.({ profileId, repoFolder, path, staged })
    })
  }

  async deleteQuestionFromUi(profileId: string, senderId: number, repoId: string, path: string, staged: boolean, noteId: string, questionId: string): Promise<boolean> {
    if (!NOTE_ID_RE.test(noteId) || !QUESTION_ID_RE.test(questionId)) throw new Error('Invalid note or question ID.')
    return this.enqueue(profileId, async () => {
      const repo = await this.deps.resolveRepoFolder(profileId, senderId, repoId)
      if (!repo) return false
      if (this.sending.has(questionId)) throw new Error('Wait for the question to finish sending before removing it.')
      return this.deleteQuestionByFolderLocked(profileId, repo.folder, path, staged, noteId, questionId)
    })
  }

  async deleteQuestionByFolder(profileId: string, repoFolder: string, path: string, staged: boolean, noteId: string, questionId: string): Promise<boolean> {
    return this.enqueue(profileId, () => this.deleteQuestionByFolderLocked(profileId, repoFolder, path, staged, noteId, questionId))
  }

  private async deleteQuestionByFolderLocked(profileId: string, repoFolder: string, path: string, staged: boolean, noteId: string, questionId: string): Promise<boolean> {
    const data = await this.loadWorkspace(profileId)
    const bucket = data.buckets[fileBucketKey(repoFolder, path, staged)]
    const note = bucket?.notes.find(n => n.id === noteId)
    if (!note) return false
    const before = note.thread.length
    note.thread = note.thread.filter(m => !(m.id === questionId && m.role === 'user' && m.status === 'pending'))
    if (note.thread.length === before) return false
    if (note.kind === 'question' && note.thread.length === 0 && bucket) {
      bucket.notes = bucket.notes.filter(n => n.id !== noteId)
      if (!bucket.notes.length) delete data.buckets[fileBucketKey(repoFolder, path, staged)]
    } else note.updatedAt = new Date().toISOString()
    await this.saveWorkspace(profileId, data)
    if (!this.sending.has(questionId)) this.deps.onChanged?.({ profileId, repoFolder, path, staged })
    return true
  }

  /** CLI bridge entry point (shared by Host HTTP `/git-notes` and WSL socket relay). */
  async handleCliRequest(sessionId: string, profileId: string, ownerId: string, rawRequest: unknown): Promise<unknown> {
    const request = parseGitNotesRequest(rawRequest)

    if (request.action === 'current') {
      const active = this.resolveSessionActiveContext(sessionId, profileId, ownerId)
      if (!active) {
        return { open: false, message: 'No file diff is currently open in an accessible Git panel tab for this workspace.' }
      }
      return this.enqueue(profileId, async () => {
        const snapshot = await this.loadAuthoritativeDiff(
          profileId, active.senderId, active.repoId, active.path, active.staged, active.wholeFile,
        )
        const data = await this.loadWorkspace(profileId)
        const dirty = this.reconcileBucketInPlace(data, snapshot, active.path, active.staged, null, null)
        if (dirty) await this.saveWorkspace(profileId, data)
        const contextId = `ctx-${randomBytes(12).toString('hex')}`
        this.rememberSessionContext({
          id: contextId,
          sessionId,
          profileId,
          senderId: active.senderId,
          toolTabId: active.toolTabId,
          repoId: active.repoId,
          repoFolder: snapshot.repoFolder,
          repoName: snapshot.repoName,
          path: active.path,
          staged: active.staged,
          wholeFile: active.wholeFile,
          diffHash: snapshot.diffHash,
          renderedLineLimit: MAX_RENDERED_LINES,
        })
        const bucket = data.buckets[fileBucketKey(snapshot.repoFolder, active.path, active.staged)]
        const annotated = snapshot.viewDiff.kind === 'text'
          ? annotateDiffForCli(snapshot.numberedLines, MAX_RENDERED_LINES, snapshot.redactedKeys, snapshot.withholdContent)
          : { text: null, truncated: false }
        return {
          open: true,
          contextId,
          repoFolder: snapshot.repoFolder,
          repoName: snapshot.repoName,
          path: active.path,
          staged: active.staged,
          wholeFile: active.wholeFile,
          diffKind: snapshot.viewDiff.kind,
          sensitive: snapshot.withholdContent,
          truncated: annotated.truncated || snapshot.viewDiff.truncated,
          diff: annotated.text,
          notes: (bucket?.notes ?? []).map(n => this.cloneNote(n)),
        }
      })
    }

    if (request.action === 'list') {
      return this.enqueue(profileId, async () => {
        let target: { repoFolder: string; path: string; staged: boolean } | null = null
        if (request.contextId) {
          const ctx = this.getSessionContext(sessionId, profileId, ownerId, request.contextId)
          if (!ctx) throw new Error('Context expired or unavailable. Call current again.')
          target = { repoFolder: ctx.repoFolder, path: ctx.path, staged: ctx.staged }
        } else {
          const active = this.resolveSessionActiveContext(sessionId, profileId, ownerId)
          if (!active) return { open: false, notes: [] }
          const repo = await this.deps.resolveRepoFolder(profileId, active.senderId, active.repoId)
          if (!repo) return { open: false, notes: [] }
          target = { repoFolder: repo.folder, path: active.path, staged: active.staged }
        }
        const data = await this.loadWorkspace(profileId)
        const bucket = data.buckets[fileBucketKey(target.repoFolder, target.path, target.staged)]
        return {
          open: true,
          repoFolder: target.repoFolder,
          path: target.path,
          staged: target.staged,
          notes: (bucket?.notes ?? []).map(n => this.cloneNote(n)),
        }
      })
    }

    if (request.action === 'add') {
      const ctx = this.getSessionContext(sessionId, profileId, ownerId, request.contextId)
      if (!ctx) {
        throw new Error('Stale or invalid contextId. Call current again to inspect the open diff.')
      }
      return this.enqueue(profileId, async () => {
        // Re-check that the Git tab is still open on the exact same file, side, view mode, and diff content.
        const live = this.activeContexts.get(this.contextKey(profileId, ctx.toolTabId))
        if (!live || live.senderId !== ctx.senderId || live.repoId !== ctx.repoId
          || live.path !== ctx.path || live.staged !== ctx.staged || live.wholeFile !== ctx.wholeFile) {
          throw new Error('The open diff selection changed. Call current again before adding notes.')
        }
        const snapshot = await this.loadAuthoritativeDiff(
          profileId, ctx.senderId, ctx.repoId, ctx.path, ctx.staged, ctx.wholeFile,
        )
        if (snapshot.diffHash !== ctx.diffHash) {
          throw new Error('The diff content changed since current was read. Call current again before adding notes.')
        }
        if (snapshot.viewDiff.kind !== 'text') {
          throw new Error('Notes can only be attached to text diffs.')
        }
        const data = await this.loadWorkspace(profileId)
        this.reconcileBucketInPlace(data, snapshot, ctx.path, ctx.staged, null, null)
        const key = fileBucketKey(snapshot.repoFolder, ctx.path, ctx.staged)
        const bucket = data.buckets[key] ?? { repoFolder: snapshot.repoFolder, path: ctx.path, staged: ctx.staged, notes: [] }
        const { bySideLine } = buildLineMap(snapshot.numberedLines, ctx.renderedLineLimit)
        const added: GitDiffNote[] = []
        const skipped: Array<{ side: DiffNoteSide; startLine: number; endLine: number; reason: string; existingNoteId?: string }> = []
        let workspaceTotal = this.totalNotes(data)

        for (const item of request.notes) {
          const range = extractRangeQuote(
            snapshot.numberedLines, bySideLine, item.side, item.startLine, item.endLine,
            snapshot.redactedKeys, snapshot.withholdContent,
          )
          if (!range.valid) {
            skipped.push({ side: item.side, startLine: item.startLine, endLine: item.endLine, reason: 'invalid-line-range' })
            continue
          }
          const existingOverlap = bucket.notes.find(
            n => occupiesRange(n, undefined, item.side, item.startLine, item.endLine),
          )
          if (existingOverlap) {
            skipped.push({
              side: item.side, startLine: item.startLine, endLine: item.endLine,
              reason: 'already-noted', existingNoteId: existingOverlap.id,
            })
            continue
          }
          if (bucket.notes.length >= MAX_NOTES_PER_FILE || workspaceTotal >= MAX_NOTES_PER_WORKSPACE) {
            skipped.push({ side: item.side, startLine: item.startLine, endLine: item.endLine, reason: 'limit-reached' })
            continue
          }
          const body = maskAndClean(item.body, MAX_NOTE_BODY_CHARS)
          if (!body) {
            skipped.push({ side: item.side, startLine: item.startLine, endLine: item.endLine, reason: 'empty-body' })
            continue
          }
          const title = item.title ? maskAndClean(item.title, MAX_NOTE_TITLE_CHARS) : undefined
          const now = new Date().toISOString()
          const created: GitDiffNote = {
            id: `n-${randomBytes(4).toString('hex')}`,
            side: item.side,
            startLine: item.startLine,
            endLine: item.endLine,
            quote: range.quote,
            redacted: range.redacted,
            ...(title ? { title } : {}),
            body,
            createdAt: now,
            updatedAt: now,
            stale: false,
            unanchored: false,
            thread: [],
          }
          bucket.notes.push(created)
          added.push(this.cloneNote(created))
          workspaceTotal++
        }
        if (added.length > 0) {
          data.buckets[key] = bucket
          await this.saveWorkspace(profileId, data)
          this.deps.onChanged?.({ profileId, repoFolder: snapshot.repoFolder, path: ctx.path, staged: ctx.staged })
        }
        return {
          repoFolder: snapshot.repoFolder,
          path: ctx.path,
          staged: ctx.staged,
          added,
          skipped,
        }
      })
    }

    if (request.action === 'reply') {
      const replyText = maskAndClean(request.text, MAX_NOTE_REPLY_CHARS)
      if (!replyText) throw new Error('Reply text cannot be empty.')
      return this.enqueue(profileId, async () => {
        const data = await this.loadWorkspace(profileId)
        let matchedBucket: StoredBucket | null = null
        let matchedNote: GitDiffNote | null = null
        for (const bucket of Object.values(data.buckets)) {
          const found = bucket.notes.find(n => n.id === request.noteId)
          if (found) {
            matchedBucket = bucket
            matchedNote = found
            break
          }
        }
        if (!matchedBucket || !matchedNote) throw new Error('Note not found in this workspace.')
        const pendingForSession = matchedNote.thread.filter(
          m => m.role === 'user' && m.status === 'pending' && m.targetSessionId === sessionId,
        )
        let targetQuestion: GitDiffNoteMessage | undefined
        if (request.questionId) {
          const exact = matchedNote.thread.find(m => m.id === request.questionId && m.role === 'user')
          if (!exact) throw new Error('Question not found on this note.')
          if (exact.targetSessionId !== sessionId) throw new Error('This question belongs to a different session.')
          if (exact.status !== 'pending') throw new Error('This question has already been answered.')
          targetQuestion = exact
        } else {
          if (pendingForSession.length === 0) {
            throw new Error('No pending question on this note is assigned to this session.')
          }
          if (pendingForSession.length > 1) {
            throw new Error('Multiple pending questions exist on this note. Specify questionId.')
          }
          targetQuestion = pendingForSession[0]!
        }
        if (matchedNote.thread.length >= MAX_THREAD_MESSAGES) {
          throw new Error(`This note has reached the ${MAX_THREAD_MESSAGES}-message thread limit.`)
        }
        const now = new Date().toISOString()
        targetQuestion.status = 'answered'
        const replyMsg: GitDiffNoteMessage = {
          id: `r-${randomBytes(4).toString('hex')}`,
          role: 'assistant',
          text: replyText,
          createdAt: now,
          replyToId: targetQuestion.id,
        }
        matchedNote.thread.push(replyMsg)
        matchedNote.updatedAt = now
        await this.saveWorkspace(profileId, data)
        this.deps.onChanged?.({
          profileId,
          repoFolder: matchedBucket.repoFolder,
          path: matchedBucket.path,
          staged: matchedBucket.staged,
          threadDiffHash: targetQuestion.diffHash,
        })
        return {
          noteId: matchedNote.id,
          questionId: targetQuestion.id,
          reply: { ...replyMsg },
        }
      })
    }

    // action === 'delete'
    return this.enqueue(profileId, async () => {
      let target: { repoFolder: string; path: string; staged: boolean } | null = null
      if (request.contextId) {
        const ctx = this.getSessionContext(sessionId, profileId, ownerId, request.contextId)
        if (!ctx) throw new Error('Stale or invalid contextId. Call current again.')
        target = { repoFolder: ctx.repoFolder, path: ctx.path, staged: ctx.staged }
      } else {
        const active = this.resolveSessionActiveContext(sessionId, profileId, ownerId)
        if (!active) throw new Error('No accessible Git diff tab is open. Call current first.')
        const repo = await this.deps.resolveRepoFolder(profileId, active.senderId, active.repoId)
        if (!repo) throw new Error('The Git repository is no longer available.')
        target = { repoFolder: repo.folder, path: active.path, staged: active.staged }
      }
      const data = await this.loadWorkspace(profileId)
      const key = fileBucketKey(target.repoFolder, target.path, target.staged)
      const bucket = data.buckets[key]
      if (!bucket) throw new Error('Note not found on the current diff.')
      const before = bucket.notes.length
      this.assertRemovable(bucket.notes, request.noteId)
      bucket.notes = bucket.notes.filter(n => n.id !== request.noteId)
      if (bucket.notes.length === before) throw new Error('Note not found on the current diff.')
      if (bucket.notes.length === 0) delete data.buckets[key]
      await this.saveWorkspace(profileId, data)
      this.deps.onChanged?.({ profileId, repoFolder: target.repoFolder, path: target.path, staged: target.staged })
      return { deleted: true, noteId: request.noteId }
    })
  }
}
