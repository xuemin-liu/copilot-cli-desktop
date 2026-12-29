import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from './atomic-file.js'
import { diffChangeSignature, diffFingerprintText, MAX_RENDERED_LINES, numberDiffLines, type NumberedDiffLine } from './git-diff-lines.js'
import { agreesWithWhole, coversChangesOnly, GitNoteEvidence, GitNoteRows, type GitNoteFingerprint, type NoteLocation } from './git-note-anchors.js'
import {
  MAX_PREVIOUS_EXPLANATIONS, regenerationBlocker, type GitNoteRefresh, type GitNoteRefreshRequest,
  type GitNoteRefreshScope, type PreviousExplanation,
} from './git-note-refresh.js'
import { GitNotesReads, REPOSITORY_GONE, type GitNotesReader, type GitNotesReadsDeps } from './git-notes-reads.js'
import { composeLineQuestionPrompt, maskSecrets } from './git-prompt.js'
import {
  coverChanges, defaultRepo, MAX_REVIEW_FILES, MAX_SUMMARY_CHARS, reviewEntries,
  type GitNotesFileCoverage, type GitNotesFileReason, type GitNotesOverview, type GitNotesTarget,
} from './git-notes-review.js'
import { GIT_SUBSCRIPTION_MISSING, type GitEntryView, type GitNotesDiff, type GitNotesWithheldReason, type GitRepoStatusView } from './git-types.js'

export type DiffNoteSide = 'new' | 'old'
export type DiffNoteDeliveryState = 'prepared' | 'submitted' | 'manual'

export interface GitDiffNoteMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt: string
  replyToId?: string | undefined
  status?: 'pending' | 'answered' | undefined
  /** The person said that the code is wrong and asked the session to fix it. */
  fix?: true
  targetSessionId?: string | undefined
  deliveryState?: DiffNoteDeliveryState | undefined
  anchorRevision?: number | undefined
  /** Pin a retry to the original conversation and diff. */
  recipientHash?: string | undefined
  diffHash?: string | undefined
  /** View only. An interrupted prepare on disk is always unconfirmed. */
  sending?: boolean | undefined
  /** View only. The session tab that got this question no longer exists, so no answer can come. */
  sessionClosed?: true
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
  previous?: PreviousExplanation[] | undefined
  anchor?: GitNoteFingerprint | undefined
  revision?: number | undefined
  anchorRevision?: number | undefined
  /** Renderer only. A hidden range is not a change to the saved anchor. */
  location?: NoteLocation | undefined
  sourceStaged?: boolean | undefined
  thread: GitDiffNoteMessage[]
}

export interface GitDiffNotesFileView {
  repoFolder: string
  path: string
  staged: boolean
  notes: GitDiffNote[]
  withheldReason: GitNotesWithheldReason | null
  /** A reply refresh leaves the panel's verification notice unchanged. */
  threadOnly?: true
  /** No further note fits, in this file or because only conversations are left in the workspace. */
  full?: 'file' | 'workspace'
}

export interface GitNoteConversations {
  repoFolder: string
  path: string
  staged: boolean
  notes: GitDiffNote[]
}

export interface GitNoteRef {
  noteId: string
  revision: number
}

export interface GitNoteReattachment extends GitNoteRef {
  diffHash: string
  sourceStaged: boolean
  side: DiffNoteSide
  startLine: number
  endLine: number
}

export interface GitNoteClearSelection {
  leftovers: boolean
  notes: GitNoteRef[]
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
  /** Ask for a fix instead of an answer. The question says what is wrong. */
  fix?: boolean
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
  | { action: 'list'; contextId?: string | undefined; page?: number | undefined }
  | { action: 'add'; contextId: string; notes: GitDiffNoteDraftInput[] }
  | { action: 'reply'; noteId: string; questionId?: string | undefined; text: string; fixed?: GitNoteFixed }
  | { action: 'delete'; noteId: string; contextId?: string | undefined }
  | { action: 'targets' }
  | { action: 'open'; targetId: string }
  | { action: 'summary'; contextId: string; text: string }

/** Where the code of a note is after a fix, by the line numbers of the file, and what it does now. */
export interface GitNoteFixed { startLine: number; endLine: number; title?: string | undefined; body?: string | undefined }

export interface GitDiffNotesChangedEvent {
  /** The commit that the note belongs to. Absent for uncommitted changes. */
  commit?: string
  /** Only a question or reply changed on this already verified display. */
  threadDiffHash?: string | undefined
  profileId: string
  repoFolder: string
  /** Absent when only the summary of the repository changed. */
  path?: string
  staged?: boolean
}

export interface GitDiffNotesDeps extends GitNotesReadsDeps {
  userData: string
  /** Set for the notes of one commit, which have a file of their own. The commit is the same in every worktree that shows it. */
  commit?: { oid: string; reads: GitNotesReads }
  /** The latest commits of a repository, newest first, for `targets`. */
  readCommits?(profileId: string, senderId: number, repoId: string, limit: number): Promise<{ oid: string; subject: string }[]>
  resolveTab(profileId: string, toolTabId: string, senderId: number): { ownerId: string | undefined; detached: boolean } | null
  /** Who owns a Git tab, whichever window shows it and whether it is hidden. Null once it is closed. */
  tabOwner(profileId: string, toolTabId: string): { ownerId: string | undefined } | null
  canAccessSharedTab(sessionId: string, profileId: string): boolean
  /** Whether this session tab still exists, running or not. */
  sessionExists(sessionId: string): boolean
  /** The folder that this session was started in, or null when it is not known. */
  sessionFolder(sessionId: string): string | null
  readRepoStatus(profileId: string, senderId: number, repoId: string): Promise<GitRepoStatusView>
  readRepoDiff(profileId: string, senderId: number, repoId: string, entryId: string, staged: boolean, wholeFile: boolean): Promise<GitNotesDiff>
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
export { MAX_NOTE_QUOTE_CHARS } from './git-note-anchors.js'
export const MAX_ADD_BATCH = 50
export const MAX_CURRENT_DIFF_CHARS = 80_000
const MAX_CONTEXTS_PER_SESSION = 32
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g
const NOTE_ID_RE = /^n-[0-9a-f]{8,16}$/
const QUESTION_ID_RE = /^q-[0-9a-f]{8,16}$/
const CONTEXT_ID_RE = /^ctx-[0-9a-f]{16,32}$/
/** Issued by main for **Add notes** and **Refresh notes**. Each names one file, side and view for one session. */
const REQUEST_ID_RE = /^(?:notes|refresh)-[0-9a-f]{32}$/
/** Issued for all changes of a repository. `.3` is its third file, which then works like a request of its own. */
const REVIEW_ID_RE = /^review-[0-9a-f]{32}$/
const REVIEW_FILE_ID_RE = /^(review-[0-9a-f]{32})\.([1-9]\d{0,3})$/
const TARGET_ID_RE = /^target-[0-9a-f]{32}$/
const MAX_TARGETS = 20
const MAX_RECENT_COMMITS = 10
/** The helpers give up after 30 seconds. What was not looked at by then is reported as such. */
const REVIEW_READ_MS = 18_000
const PANEL_READ_MS = 120_000
const MAX_REQUESTS = 32
const REQUEST_TTL = 30 * 60_000
const REFRESH_EXPIRED = 'The refresh request expired or the diff changed. Ask the person to refresh again.'
const NOTES_EXPIRED = 'The notes request expired or ended. Ask the person to choose Add notes again.'
const REVIEW_EXPIRED = 'This request expired or ended. Run targets and open again, or ask the person to choose Explain all changes again.'

interface StoredBucket {
  repoFolder: string
  path: string
  staged: boolean
  notes: GitDiffNote[]
}

interface ReconciledNotes {
  target: StoredBucket
  locations: Map<string, NoteLocation>
  leftovers: GitDiffNote[]
  dirty: boolean
  uncertain: boolean
}

/** What the person asked for with one click. It stays bound to that file when they open another one or hide the panel. */
interface NotesRequest {
  id: string
  sessionId: string
  ownerId: string
  profileId: string
  toolTabId: string
  repoFolder: string
  repoName: string
  path: string
  staged: boolean
  wholeFile: boolean
  /** Refresh keeps the diff shown at the click. Add notes takes the one that the session read last. */
  diffHash: string | null
  /** The pages of that diff that the session has read, counted from 1. */
  pagesRead: Set<number>
  request: GitNoteRefresh | { mode: 'add' } | { mode: 'review'; files: ReviewFile[] }
  reader: GitNotesReader
  expires: number
  timer: NodeJS.Timeout
}

/** One file of a request for all changes. Its number never changes, so new files go to the end. */
interface ReviewFile {
  path: string
  staged: boolean
  diffHash: string | null
  pagesRead: Set<number>
}

interface StoredSummary {
  text: string
  savedAt: string
  /** Stands for all changes that it was written about. */
  changes: string
  /** Not every file could be read then, so a difference proves nothing. */
  partial?: true
  /** Size and time of the changed files, for those whose content nobody could compare. */
  stamp?: string
}

interface StoredWorkspaceNotes {
  version: 1
  buckets: Record<string, StoredBucket>
  /** What all uncommitted changes of a repository do together, by its folder. */
  summaries: Record<string, StoredSummary>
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
  ownerId: string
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
  /** The pages of this diff that the session has read, counted from 1. */
  pagesRead: Set<number>
}

interface AuthoritativeDiffSnapshot {
  profileId: string
  senderId: number
  repoId: string
  staged: boolean
  wholeFile: boolean
  rows: GitNoteRows
  repoFolder: string
  status: GitRepoStatusView
  repoName: string
  viewDiff: GitNotesDiff
  diffHash: string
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

/** The notes on commits of a workspace, one file for each commit. */
export function gitCommitNotesFolder(userData: string, profileId: string): string {
  return join(userData, 'git-diff-notes', `${hashText(profileId)}-commits`)
}

/** Unconditional on-disk cleanup when a workspace is removed or evicted before `GitDiffNotesService` is instantiated. */
export async function removeWorkspaceGitDiffNotes(userData: string, profileId: string): Promise<void> {
  await rm(gitDiffNotesStorePath(userData, profileId), { force: true }).catch(() => undefined)
  await rm(gitCommitNotesFolder(userData, profileId), { recursive: true, force: true }).catch(() => undefined)
}

export function fileBucketKey(repoFolder: string, path: string, staged: boolean): string {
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

function advanceRevision(note: GitDiffNote, moved = false): void {
  note.revision = (note.revision ?? 0) + 1
  if (moved) note.anchorRevision = (note.anchorRevision ?? 0) + 1
}

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart <= bEnd && bStart <= aEnd
}

/** The rows of a diff as a session reads them, one for each line. A row never fills more than a page. `cut` collects the rows that are not complete. */
function annotateRows(lines: readonly NumberedDiffLine[], redactedKeys: ReadonlySet<string>, cut: Set<number>, maxLineChars = MAX_CURRENT_DIFF_CHARS / 2): string[] {
  return lines.map((entry, index) => {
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
    if (content.length <= maxLineChars) return prefix + content
    cut.add(index)
    return prefix + content.slice(0, maxLineChars) + '…'
  })
}

interface DiffPage { from: number; to: number; text: string; cut: boolean }

/** Split a long diff between rows, so that every page fits in one answer. The same diff always gives the same pages. */
function diffPages(snapshot: AuthoritativeDiffSnapshot): DiffPage[] {
  const cut = new Set<number>()
  const rows = annotateRows(snapshot.numberedLines.slice(0, MAX_RENDERED_LINES), snapshot.redactedKeys, cut)
  const pages: DiffPage[] = []
  const add = (from: number, to: number): void => {
    pages.push({ from, to, text: rows.slice(from, to).join('\n'), cut: [...cut].some(row => row >= from && row < to) })
  }
  let from = 0
  let chars = 0
  rows.forEach((row, index) => {
    if (chars && chars + row.length + 1 > MAX_CURRENT_DIFF_CHARS) {
      add(from, index)
      from = index
      chars = 0
    }
    chars += row.length + 1
  })
  add(from, rows.length)
  return pages
}

function knownContextId(id: string, review = false): boolean {
  return CONTEXT_ID_RE.test(id) || REQUEST_ID_RE.test(id) || (review && (REVIEW_ID_RE.test(id) || REVIEW_FILE_ID_RE.test(id)))
}

/** Validate untrusted request JSON from Host HTTP or WSL socket before dispatching. */
function parseFixed(value: unknown): GitNoteFixed {
  const { startLine, endLine, title, body, ...rest } = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, unknown>
  if (Object.keys(rest).length || !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) ||
    (startLine as number) < 1 || (endLine as number) < (startLine as number) || (endLine as number) > 1_000_000 ||
    (title !== undefined && (typeof title !== 'string' || title.length > MAX_NOTE_TITLE_CHARS * 2)) ||
    (body !== undefined && (typeof body !== 'string' || body.length > MAX_NOTE_BODY_CHARS * 2))) {
    throw new Error('Invalid fixed. Use {"startLine":LINE,"endLine":LINE,"title":"...","body":"..."} with the line numbers of the file after the fix.')
  }
  return { startLine: startLine as number, endLine: endLine as number, title: title as string | undefined, body: body as string | undefined }
}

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
    allow(['action', 'contextId', 'page'])
    if (obj.contextId !== undefined && (typeof obj.contextId !== 'string' || !knownContextId(obj.contextId, true))) {
      throw new Error('Invalid contextId.')
    }
    const { page } = obj
    if (page !== undefined && (obj.contextId === undefined || typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || page > MAX_RENDERED_LINES)) {
      throw new Error('A page is a number from 1 and needs the ID of its diff.')
    }
    return { action: 'list', ...(obj.contextId !== undefined ? { contextId: obj.contextId } : {}), ...(page !== undefined ? { page: page as number } : {}) }
  }
  if (action === 'add') {
    allow(['action', 'contextId', 'notes'])
    if (typeof obj.contextId !== 'string' || !knownContextId(obj.contextId, true)) {
      throw new Error('add requires a valid contextId. Use the ID supplied with the request, or the one from current.')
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
    allow(['action', 'noteId', 'questionId', 'text', 'fixed'])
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
      ...(obj.fixed !== undefined && { fixed: parseFixed(obj.fixed) }),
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
  if (action === 'targets') {
    allow(['action'])
    return { action }
  }
  if (action === 'open') {
    allow(['action', 'targetId'])
    if (typeof obj.targetId !== 'string' || !TARGET_ID_RE.test(obj.targetId)) throw new Error('open requires a targetId from targets.')
    return { action, targetId: obj.targetId }
  }
  if (action === 'summary') {
    allow(['action', 'contextId', 'text'])
    if (typeof obj.contextId !== 'string' || !REVIEW_ID_RE.test(obj.contextId)) throw new Error('summary requires the review ID of the request.')
    if (typeof obj.text !== 'string' || !obj.text.trim() || obj.text.length > MAX_SUMMARY_CHARS * 2) throw new Error('Invalid summary text.')
    return { action, contextId: obj.contextId, text: obj.text }
  }
  throw new Error('Unknown git-notes action. Use current, list, add, reply, delete, targets, open or summary.')
}

export class GitDiffNotesService {
  private readonly cache = new Map<string, StoredWorkspaceNotes>()
  private readonly queues = new Map<string, Promise<unknown>>()
  private readonly activeContexts = new Map<string, ActiveDiffContext>()
  private readonly sessionContexts = new Map<string, Map<string, SessionDiffContext>>()
  private readonly requests = new Map<string, NotesRequest>()
  readonly reads: GitNotesReads
  // These guards live only for the duration of an IPC send, including the wait for a paste echo.
  private readonly sending = new Set<string>()
  /** What `targets` offered to a session. It picks one of these and never names a folder itself. */
  private readonly targets = new Map<string, { profileId: string; offered: Map<string, GitNotesTarget> }>()
  private contextSeq = 0

  constructor(private readonly deps: GitDiffNotesDeps) {
    this.reads = deps.commit?.reads ?? new GitNotesReads(deps)
  }

  private storePath(profileId: string): string {
    const { userData, commit } = this.deps
    return commit ? join(gitCommitNotesFolder(userData, profileId), `${commit.oid}.json`) : gitDiffNotesStorePath(userData, profileId)
  }

  get commitId(): string | undefined { return this.deps.commit?.oid }

  /** What a repository is called in the store. The file of a commit serves every folder that has the commit. */
  private home(repoFolder: string): string {
    return this.deps.commit ? 'commit' : repoFolder
  }

  private bucketKey(repoFolder: string, path: string, staged: boolean): string {
    return fileBucketKey(this.home(repoFolder), path, staged)
  }

  private changed(event: GitDiffNotesChangedEvent): void {
    this.deps.onChanged?.(this.deps.commit ? { ...event, commit: this.deps.commit.oid } : event)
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
    return { version: 1, buckets, summaries: Object.assign(Object.create(null) as Record<string, StoredSummary>, data.summaries) }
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
            const notes = b.notes as GitDiffNote[]
            for (const note of notes) {
              if (note.previous === undefined) continue
              if (!Array.isArray(note.previous) || note.previous.length > MAX_PREVIOUS_EXPLANATIONS) {
                throw new Error('Invalid Git note history.')
              }
              note.previous = note.previous.map(entry => {
                if (!entry || typeof entry.body !== 'string' || typeof entry.savedAt !== 'string') throw new Error('Invalid Git note history.')
                return {
                  body: maskAndClean(entry.body, MAX_NOTE_BODY_CHARS), savedAt: entry.savedAt.slice(0, 32),
                  title: typeof entry.title === 'string' ? maskAndClean(entry.title, MAX_NOTE_TITLE_CHARS) : undefined,
                }
              })
            }
            buckets[k] = { repoFolder: b.repoFolder, path: b.path, staged: b.staged, notes }
          }
        }
      }
      const summaries = Object.create(null) as Record<string, StoredSummary>
      for (const [folder, entry] of Object.entries((raw as { summaries?: unknown }).summaries ?? {})) {
        const { text, savedAt, changes, partial, stamp } = (entry ?? {}) as Partial<StoredSummary>
        if (typeof text === 'string' && typeof savedAt === 'string' && typeof changes === 'string') {
          summaries[folder] = { text: maskAndClean(text, MAX_SUMMARY_CHARS), savedAt: savedAt.slice(0, 32), changes, ...(partial === true && { partial }), ...(typeof stamp === 'string' && { stamp: stamp.slice(0, 64) }) }
        }
      }
      const loaded: StoredWorkspaceNotes = { version: 1, buckets, summaries }
      this.cache.set(profileId, loaded)
      return this.cloneWorkspace(loaded)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const empty: StoredWorkspaceNotes = { version: 1, buckets: Object.create(null) as Record<string, StoredBucket>, summaries: Object.create(null) as Record<string, StoredSummary> }
        this.cache.set(profileId, empty)
        return this.cloneWorkspace(empty)
      }
      throw error
    }
  }

  private async saveWorkspace(profileId: string, data: StoredWorkspaceNotes): Promise<void> {
    const path = this.storePath(profileId)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFileAtomic(path, JSON.stringify(data, null, 2))
    this.cache.set(profileId, this.cloneWorkspace(data))
  }

  private totalNotes(data: StoredWorkspaceNotes): number {
    let total = 0
    for (const bucket of Object.values(data.buckets)) total += bucket.notes.length
    return total
  }

  private cloneNote(note: GitDiffNote): GitDiffNote {
    return { ...note, anchor: note.anchor && { ...note.anchor }, previous: note.previous?.map(p => ({ ...p })), thread: note.thread.map(m => ({ ...m })) }
  }

  private cliNote(note: GitDiffNote): GitDiffNote {
    const copy = this.cloneNote(note)
    delete copy.previous
    delete copy.anchor
    return copy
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

  /** Whether this session may be asked about the diff shown in this tab. Requests and questions name their own
   * target, so another tab's precedence for "current" is irrelevant. */
  tabShows(sessionId: string, ownerId: string, senderId: number, asked: GitDiffContextReport, detached: boolean): boolean {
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

  /** The process that was asked is gone. One started in its place must not use the IDs that this one got. */
  endSession(sessionId: string): void {
    this.sessionContexts.delete(sessionId)
    this.targets.delete(sessionId)
    for (const ctx of [...this.requests.values()]) if (ctx.sessionId === sessionId) this.endRequest(ctx)
  }

  async flushWorkspace(profileId: string): Promise<void> {
    await this.queues.get(profileId)
  }

  /** Migration owns the files during a repair or rollback. Forget only the in-memory copy. */
  invalidateWorkspace(profileId: string): void {
    for (const ctx of [...this.requests.values()]) if (ctx.profileId === profileId) this.endRequest(ctx)
    this.cache.delete(profileId)
    for (const [key, entry] of this.activeContexts) {
      if (entry.profileId === profileId) this.activeContexts.delete(key)
    }
    for (const contexts of this.sessionContexts.values()) {
      for (const [id, ctx] of contexts) {
        if (ctx.profileId === profileId) contexts.delete(id)
      }
    }
    for (const [sessionId, asked] of this.targets) if (asked.profileId === profileId) this.targets.delete(sessionId)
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
    return ctx?.profileId === profileId && this.stillOwned(ctx, ownerId) ? ctx : null
  }

  /**
   * Access to the tab was checked when the ID was issued. After that the person can hide the panel, open another file or
   * switch session while this one works. The bridge has already checked that the session is live and eligible.
   */
  private stillOwned(ctx: Pick<SessionDiffContext, 'ownerId' | 'profileId' | 'toolTabId'>, ownerId: string): boolean {
    const owner = this.deps.tabOwner(ctx.profileId, ctx.toolTabId)?.ownerId
    return ctx.ownerId === ownerId && (owner === undefined || owner === ownerId)
  }

  private canReadContext(ctx: Pick<SessionDiffContext, 'sessionId' | 'profileId' | 'toolTabId' | 'senderId'>, ownerId: string): boolean {
    const tab = this.deps.resolveTab(ctx.profileId, ctx.toolTabId, ctx.senderId)
    return !!tab && (tab.ownerId === ownerId ||
      (tab.ownerId === undefined && this.deps.canAccessSharedTab(ctx.sessionId, ctx.profileId)))
  }

  private async loadAuthoritativeDiff(
    profileId: string,
    senderId: number,
    repoId: string,
    path: string,
    staged: boolean,
    wholeFile: boolean,
    initialStatus?: GitRepoStatusView,
  ): Promise<AuthoritativeDiffSnapshot> {
    const repo = await this.deps.resolveRepoFolder(profileId, senderId, repoId)
    if (!repo) throw new Error(REPOSITORY_GONE)
    const readOnce = async (known?: GitRepoStatusView) => {
      const status = known ?? await this.deps.readRepoStatus(profileId, senderId, repoId)
      if (status.summary.folder !== repo.folder) throw new Error('The selected repository changed.')
      if (status.summary.state === 'needs-review') throw new Error('The settings of this repository need a review in the Git panel first.')
      const entry = findEntryOnSide(status, path, staged)
      if (!entry) throw new Error('The selected file is no longer in this Git view.')
      const diff = await this.deps.readRepoDiff(profileId, senderId, repoId, entry.id, staged, wholeFile)
      if (diff.entryId !== entry.id || diff.path !== path) throw new Error('The file list changed since you looked.')
      // A plain display diff from an incompatible worker has no proof that the selected lines were inspected.
      if (diff.withheldReason === undefined || !Array.isArray(diff.redactedKeys)) {
        return { status, viewDiff: { ...diff, withheldReason: 'unavailable' as const, redactedKeys: [] } }
      }
      return { status, viewDiff: diff }
    }
    let result: Awaited<ReturnType<typeof readOnce>>
    try {
      result = await readOnce(initialStatus)
    } catch (error) {
      if (!isStaleGitError(error)) throw error
      result = await readOnce()
    }
    const { status, viewDiff } = result
    // A key may begin outside the displayed hunk. Bind add to the verified classification as well as the visible text.
    const { kind, truncated, text, withheldReason, redactedKeys } = viewDiff
    const diffHash = hashText(JSON.stringify([kind, truncated, text, withheldReason, redactedKeys]))
    const numberedLines = kind === 'text'
      ? numberDiffLines(text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n', MAX_RENDERED_LINES + 1))
      : []
    const redactions = new Set(redactedKeys)
    return {
      profileId, senderId, repoId, staged, wholeFile, repoFolder: repo.folder, repoName: repo.name, status, viewDiff, diffHash,
      redactedKeys: redactions, numberedLines, rows: new GitNoteRows(numberedLines, redactions, !!withheldReason),
    }
  }

  /** Read extra context only for an unresolved range. Never infer that a line is gone
   * from a clipped Whole file view, or reuse a hidden row across Git snapshots. */
  private async evidence(snapshot: AuthoritativeDiffSnapshot, notes: GitDiffNote[], incoming: GitDiffNote[] = []): Promise<GitNoteEvidence> {
    const { profileId, senderId, repoId, staged, wholeFile, viewDiff, status, numberedLines, rows } = snapshot
    const complete = viewDiff.kind === 'text' && !viewDiff.truncated && !viewDiff.withheldReason && numberedLines.length <= MAX_RENDERED_LINES
    const whole = wholeFile || findEntryOnSide(status, viewDiff.path, staged)?.kind === 'untracked'
    if (!complete || whole) return new GitNoteEvidence(rows, complete, complete ? rows : undefined)
    const needWhole = incoming.some(note => !note.redacted && !coversChangesOnly(note)) ||
      notes.some(note => !note.redacted && (note.stale || note.unanchored || !rows.matches(note)) &&
        (!coversChangesOnly(note) || rows.find(note) === null))
    if (needWhole) {
      const full = await this.loadAuthoritativeDiff(profileId, senderId, repoId, viewDiff.path, staged, true, status).catch(() => null)
      if (full && full.repoFolder === snapshot.repoFolder && full.viewDiff.entryId === viewDiff.entryId &&
        full.viewDiff.kind === 'text' && !full.viewDiff.withheldReason && !full.viewDiff.truncated &&
        full.numberedLines.length <= MAX_RENDERED_LINES && agreesWithWhole(snapshot, full)) {
        return new GitNoteEvidence(rows, true, full.rows)
      }
    }
    return new GitNoteEvidence(rows, true)
  }

  /** The panel, CLI and question composer can each win the first read after staging.
   * Check the other bucket before making any coverage or overlap decisions. */
  private async reconcile(data: StoredWorkspaceNotes, snapshot: AuthoritativeDiffSnapshot): Promise<ReconciledNotes> {
    const { profileId, senderId, repoId, repoFolder, staged, status, viewDiff } = snapshot
    const { path } = viewDiff
    const key = this.bucketKey(repoFolder, path, staged)
    const otherKey = this.bucketKey(repoFolder, path, !staged)
    const target = data.buckets[key] ?? { repoFolder, path, staged, notes: [] }
    const other = data.buckets[otherKey]
    const present = !!findEntryOnSide(status, path, !staged)
    const absent = !status.truncated && !present
    const locations = new Map<string, NoteLocation>()
    const leftovers = absent ? other?.notes ?? [] : []
    let dirty = false
    let uncertain = status.truncated
    if (viewDiff.withheldReason || viewDiff.kind !== 'text' || viewDiff.truncated) {
      // A sensitive file can still accept questions without excerpts. Keep those
      // conversations at their original visible coordinates, without enabling moves.
      const sensitive = viewDiff.withheldReason === 'sensitive-path' && viewDiff.kind === 'text' && !viewDiff.truncated
      for (const note of target.notes) {
        if (sensitive && note.redacted && !note.stale && !note.unanchored && snapshot.rows.matches(note)) continue
        locations.set(note.id, 'unavailable')
      }
      return { target, locations, leftovers, dirty, uncertain: true }
    }

    const evidence = await this.evidence(snapshot, target.notes, other?.notes)
    const opposite = present && (other?.notes.length || target.notes.some(note => !snapshot.rows.matches(note)))
      ? await this.loadAuthoritativeDiff(profileId, senderId, repoId, path, !staged, false, status).catch(() => null)
      : null
    const source = opposite?.repoFolder === repoFolder && findEntryOnSide(status, path, !staged)?.id === opposite.viewDiff.entryId
      ? await this.evidence(opposite, other?.notes ?? []) : null
    const sourceUnknown = present && !source?.allChanges
    const overlaps = (notes: GitDiffNote[], note: GitDiffNote, start: number, end: number): boolean =>
      notes.some(other => occupiesRange(other, note.kind, note.side, start, end))
    const accepted: GitDiffNote[] = []
    const place = (note: GitDiffNote, start: number): void => {
      const end = start + note.endLine - note.startLine
      if (start !== note.startLine || note.stale || note.unanchored) {
        note.startLine = start
        note.endLine = end
        note.stale = false
        note.unanchored = false
        advanceRevision(note, true)
        dirty = true
      }
      if (!snapshot.rows.range(note.side, start, end)) locations.set(note.id, 'outside')
      accepted.push(note)
    }

    // Reserve stable positions first, so a restored or displaced note cannot take them.
    const unresolved: GitDiffNote[] = []
    for (const note of target.notes) {
      if (!note.stale && !note.unanchored && snapshot.rows.matches(note)) place(note, note.startLine)
      else if (!note.stale && !note.unanchored && evidence.whole?.matches(note)) place(note, note.startLine)
      else unresolved.push(note)
    }
    for (const note of unresolved) {
      const match = evidence.findInSameBucket(note)
      if (typeof match === 'number' && !this.isSending(note) &&
        !overlaps(accepted, note, match, match + note.endLine - note.startLine)) {
        place(note, match)
        continue
      }
      let location = evidence.unresolved(note, match)
      if (location === 'missing' && (status.truncated || sourceUnknown)) location = 'unavailable'
      locations.set(note.id, location)
      if (location === 'unavailable') uncertain = true
      if (match === 'unavailable' || this.isSending(note)) continue
      const unanchored = !(evidence.whole ?? snapshot.rows).range(note.side, note.startLine, note.endLine)
        || overlaps(accepted, note, note.startLine, note.endLine)
      if (!note.stale || !!note.unanchored !== unanchored) {
        note.stale = true
        note.unanchored = unanchored
        advanceRevision(note)
        dirty = true
      }
    }

    if (other?.notes.length) {
      if (sourceUnknown) uncertain = true
      for (const note of [...other.notes]) {
        if (this.isSending(note) || status.truncated) continue
        if (!absent) {
          if (source?.shown.matches(note)) continue
          const remaining = source?.find(note)
          if (remaining === 'unavailable') uncertain = true
          if (remaining !== null) continue
        }
        const match = evidence.find(note)
        if (match === 'unavailable') uncertain = true
        if (typeof match !== 'number' || target.notes.length >= MAX_NOTES_PER_FILE ||
          overlaps(target.notes, note, match, match + note.endLine - note.startLine)) continue
        other.notes.splice(other.notes.indexOf(note), 1)
        if (!other.notes.length) delete data.buckets[otherKey]
        if (match === note.startLine && !note.stale && !note.unanchored) advanceRevision(note, true)
        place(note, match)
        target.notes.push(note)
        data.buckets[key] = target
        dirty = true
      }
    }
    return { target, locations, leftovers, dirty, uncertain }
  }

  private async readReconciled(data: StoredWorkspaceNotes, snapshot: AuthoritativeDiffSnapshot) {
    const result = await this.reconcile(data, snapshot)
    if (result.dirty) await this.saveWorkspace(snapshot.profileId, data)
    return result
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
    displayedHash?: string,
  ): Promise<GitDiffNotesFileView> {
    return this.enqueue(profileId, async () => {
      const repo = await this.deps.resolveRepoFolder(profileId, senderId, repoId)
      if (!repo) return { repoFolder: '', path, staged, notes: [], withheldReason: null }
      const data = await this.loadWorkspace(profileId)
      const other = data.buckets[this.bucketKey(repo.folder, path, !staged)]
      const key = this.bucketKey(repo.folder, path, staged)
      const current = data.buckets[key]?.notes
      // A question just verified this diff. Re-reading Git here would put another scan
      // ahead of the helper reply in this queue. Never use this shortcut to prepare a send.
      const threadUpdate = threadDiffHash && current?.some(n => n.thread.some(m => m.diffHash === threadDiffHash))
      const snapshot = threadUpdate ? null
        : await this.loadAuthoritativeDiff(profileId, senderId, repoId, path, staged, wholeFile).catch(() => null)
      // A status refresh can race the renderer's separate diff read. Never present or
      // move a conversation against a different snapshot at the same file coordinates.
      const mismatch = snapshot && (snapshot.repoFolder !== repo.folder ||
        (displayedHash !== undefined && displayedHash !== hashText(diffFingerprintText(snapshot.viewDiff))))
      let locations = new Map<string, NoteLocation>()
      let leftovers: GitDiffNote[] = []
      if (snapshot && !mismatch) {
        const result = await this.readReconciled(data, snapshot)
        locations = result.locations
        leftovers = result.leftovers
      } else if (!threadUpdate) {
        for (const note of current ?? []) locations.set(note.id, 'unavailable')
        // Even a failed or non-text diff must not hide a conversation from the now absent side.
        const status = other && (snapshot?.status ?? await this.deps.readRepoStatus(profileId, senderId, repoId).catch(() => null))
        if (status && status.summary.folder === repo.folder && !status.truncated &&
          findEntryOnSide(status, path, staged) && !findEntryOnSide(status, path, !staged)) leftovers = other!.notes
      }
      const notes = (data.buckets[key]?.notes ?? []).map(n => ({ ...this.cloneNote(n), location: locations.get(n.id) }))
      for (const note of leftovers) notes.push({ ...this.cloneNote(note), sourceStaged: !staged, location: 'unavailable' })
      for (const note of notes) {
        for (const message of note.thread) {
          if (this.sending.has(message.id)) message.sending = true
          if (message.role === 'user' && message.status === 'pending' && message.targetSessionId && !this.deps.sessionExists(message.targetSessionId)) {
            message.sessionClosed = true
          }
        }
      }
      // Reading the notes can have moved them here from the other side.
      const full = (data.buckets[key]?.notes.length ?? 0) >= MAX_NOTES_PER_FILE ? 'file' as const
        : this.totalNotes(data) >= MAX_NOTES_PER_WORKSPACE && !this.removable(data, repo.folder, path) ? 'workspace' as const : undefined
      return {
        ...(full && { full }),
        repoFolder: repo.folder,
        path,
        staged,
        ...(threadUpdate ? { threadOnly: true as const } : {}),
        withheldReason: threadUpdate ? null : mismatch ? 'snapshot-mismatch' : snapshot ? snapshot.viewDiff.withheldReason : 'unavailable',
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

  /** Every file of the workspace with a conversation, for the person to review when the limit is reached. */
  async listConversations(profileId: string): Promise<GitNoteConversations[]> {
    return this.enqueue(profileId, async () => Object.values((await this.loadWorkspace(profileId)).buckets)
      .map(({ repoFolder, path, staged, notes }) => ({ repoFolder, path, staged,
        notes: notes.filter(n => n.kind || n.thread.length).map(n => this.cliNote(n)) }))
      .filter(file => file.notes.length > 0))
  }

  /** Remove exactly the conversations that the person saw. The file or its repository may be gone by now. */
  async clearConversations(profileId: string, repoFolder: string, path: string, staged: boolean, seen: { noteId: string; revision: number }[]): Promise<void> {
    if (!Array.isArray(seen) || !seen.length) throw new Error('Invalid conversations.')
    return this.enqueue(profileId, async () => {
      const data = await this.loadWorkspace(profileId)
      const key = this.bucketKey(repoFolder, path, staged)
      const bucket = data.buckets[key]
      const shown = bucket?.notes.filter(n => n.kind || n.thread.length) ?? []
      if (!bucket || shown.length !== seen.length || shown.some((n, i) => seen[i]?.noteId !== n.id || seen[i]?.revision !== (n.revision ?? 0))) {
        throw new Error('The conversations changed. Review them again before clearing them.')
      }
      this.assertRemovable(shown)
      bucket.notes = bucket.notes.filter(n => !shown.includes(n))
      if (!bucket.notes.length) delete data.buckets[key]
      await this.saveWorkspace(profileId, data)
      this.changed({ profileId, repoFolder, path, staged })
    })
  }

  /** Renderer UI: delete one note. */
  async deleteNoteFromUi(profileId: string, senderId: number, repoId: string, path: string, staged: boolean, noteId: string): Promise<boolean> {
    if (!NOTE_ID_RE.test(noteId)) throw new Error('Invalid note ID.')
    return this.enqueue(profileId, async () => {
      const repo = await this.deps.resolveRepoFolder(profileId, senderId, repoId)
      if (!repo) return false
      const data = await this.loadWorkspace(profileId)
      const key = this.bucketKey(repo.folder, path, staged)
      const bucket = data.buckets[key]
      if (!bucket) return false
      this.assertRemovable(bucket.notes, noteId)
      const before = bucket.notes.length
      bucket.notes = bucket.notes.filter(n => n.id !== noteId)
      if (bucket.notes.length === before) return false
      if (bucket.notes.length === 0) delete data.buckets[key]
      await this.saveWorkspace(profileId, data)
      this.changed({ profileId, repoFolder: repo.folder, path, staged })
      return true
    })
  }

  private checkPanel(senderId: number, report: GitDiffContextReport): void {
    const { profileId, toolTabId, repoId, path, staged, wholeFile } = report
    const shown = this.activeContexts.get(this.contextKey(profileId, toolTabId))
    if (!shown || shown.senderId !== senderId || shown.repoId !== repoId || shown.path !== path
      || shown.staged !== staged || shown.wholeFile !== wholeFile || !this.deps.resolveTab(profileId, toolTabId, senderId)) {
      throw new Error('The open diff changed. Review the selected line and try again.')
    }
  }

  private async verifiedDisplay(senderId: number, report: GitDiffContextReport, diffHash: string) {
    const { profileId, repoId, path, staged, wholeFile } = report
    this.checkPanel(senderId, report)
    const snapshot = await this.loadAuthoritativeDiff(profileId, senderId, repoId, path, staged, wholeFile)
    this.checkPanel(senderId, report)
    if (snapshot.viewDiff.withheldReason || snapshot.viewDiff.truncated || snapshot.viewDiff.kind !== 'text' ||
      hashText(diffFingerprintText(snapshot.viewDiff)) !== diffHash) {
      throw new Error('The displayed diff changed or could not be verified. Check the file and try again.')
    }
    return snapshot
  }

  /** Move the conversation itself. The renderer can select coordinates but cannot supply a quote. */
  async reattachFromUi(senderId: number, report: GitDiffContextReport, request: unknown): Promise<void> {
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('Invalid note selection.')
    const { noteId, revision, diffHash, sourceStaged, side, startLine, endLine } = request as GitNoteReattachment
    if (typeof noteId !== 'string' || !NOTE_ID_RE.test(noteId) || !Number.isSafeInteger(revision) || revision < 0 ||
      typeof sourceStaged !== 'boolean' || typeof diffHash !== 'string' || (side !== 'new' && side !== 'old') ||
      !Number.isSafeInteger(startLine) || startLine < 1 || !Number.isSafeInteger(endLine) || endLine < startLine || endLine > 1_000_000) {
      throw new Error('Invalid note selection.')
    }
    const { profileId, path, staged } = report
    return this.enqueue(profileId, async () => {
      const snapshot = await this.verifiedDisplay(senderId, report, diffHash)
      const { repoFolder, rows } = snapshot
      const range = rows.range(side, startLine, endLine)
      if (!range?.anchor) throw new Error('Choose a continuous, visible range without hidden or redacted lines.')
      const data = await this.loadWorkspace(profileId)
      const { target, leftovers } = await this.reconcile(data, snapshot)
      this.checkPanel(senderId, report)
      const moving = staged !== sourceStaged
      const source = moving ? leftovers : target.notes
      const note = source.find(n => n.id === noteId)
      if (!note || (note.revision ?? 0) !== revision) throw new Error('The conversation changed. Review the note and try again.')
      if (this.isSending(note)) throw new Error('Wait for the question to finish sending before reattaching it.')
      if (target.notes.some(n => n !== note && occupiesRange(n, note.kind, side, startLine, endLine))) {
        throw new Error('Another note or question is already attached to this range.')
      }
      if (moving) {
        if (target.notes.length >= MAX_NOTES_PER_FILE) throw new Error('The notes limit for this file has been reached.')
        source.splice(source.indexOf(note), 1)
        if (!source.length) delete data.buckets[this.bucketKey(repoFolder, path, sourceStaged)]
        data.buckets[this.bucketKey(repoFolder, path, staged)] = target
        target.notes.push(note)
      }
      Object.assign(note, range, { side, startLine, endLine, stale: false, unanchored: false, updatedAt: new Date().toISOString() })
      advanceRevision(note, true)
      await this.saveWorkspace(profileId, data)
      this.changed({ profileId, repoFolder, path, staged })
    })
  }

  /**
   * After a fix, attach the thread to the lines that the session names. Desktop reads the diff itself and takes only lines that
   * it shows, so the thread cannot end up on code that has not changed. Nothing is saved here.
   */
  private async moveToFix(data: StoredWorkspaceNotes, at: { profileId: string; senderId: number; repoId: string; repoFolder: string; path: string; staged: boolean },
    noteId: string, fixed: GitNoteFixed, now: string): Promise<StoredBucket> {
    const { profileId, senderId, repoId, repoFolder, path } = at
    const again = ' Or send the reply without fixed.'
    const status = await this.deps.readRepoStatus(profileId, senderId, repoId)
    // A fix is in the working tree, unless the session staged it.
    const staged = !findEntryOnSide(status, path, false)
    if (staged && !findEntryOnSide(status, path, true)) throw new Error('This file has no uncommitted changes. Send the reply without fixed.')
    const snapshot = await this.loadAuthoritativeDiff(profileId, senderId, repoId, path, staged, false, status)
    const { startLine, endLine } = fixed
    const range = snapshot.rows.range('new', startLine, endLine)
    if (!range?.anchor) {
      throw new Error(`Lines ${startLine}-${endLine} are not in the ${staged ? 'staged' : 'working tree'} diff of this file. Use line numbers of the file after the fix, at or next to the changed lines.` + again)
    }
    const { target } = await this.reconcile(data, snapshot)
    const key = this.bucketKey(repoFolder, path, staged)
    const otherKey = this.bucketKey(repoFolder, path, !staged)
    const moving = !target.notes.some(n => n.id === noteId)
    const source = moving ? data.buckets[otherKey]?.notes ?? [] : target.notes
    const own = source.find(n => n.id === noteId)
    if (!own) throw new Error('The conversation changed. Try the same reply again.')
    if (target.notes.some(n => n !== own && occupiesRange(n, own.kind, 'new', startLine, endLine))) {
      throw new Error('Another note is attached to these lines. Name only the lines of this fix.' + again)
    }
    if (!own.kind) {
      const body = fixed.body ? maskAndClean(fixed.body, MAX_NOTE_BODY_CHARS) : ''
      if (!body) throw new Error('fixed needs a body that explains what the code does after the fix.')
      own.previous = [...own.previous ?? [], { title: own.title, body: own.body, savedAt: now }].slice(-MAX_PREVIOUS_EXPLANATIONS)
      own.title = fixed.title ? maskAndClean(fixed.title, MAX_NOTE_TITLE_CHARS) : undefined
      own.body = body
    }
    if (moving) {
      if (target.notes.length >= MAX_NOTES_PER_FILE) throw new Error('The notes limit for this file has been reached. Send the reply without fixed.')
      source.splice(source.indexOf(own), 1)
      if (!source.length) delete data.buckets[otherKey]
      target.notes.push(own)
    }
    data.buckets[key] = target
    Object.assign(own, range, { side: 'new', startLine, endLine, stale: false, unanchored: false })
    advanceRevision(own, true)
    return target
  }

  /** A confirmation only covers the exact bucket contents that the person saw. */
  async clearFileNotesFromUi(profileId: string, senderId: number, repoId: string, path: string, staged: boolean, selection?: GitNoteClearSelection): Promise<boolean> {
    return this.enqueue(profileId, async () => {
      const repo = await this.deps.resolveRepoFolder(profileId, senderId, repoId)
      if (!repo) return false
      const data = await this.loadWorkspace(profileId)
      const sourceStaged = selection?.leftovers ? !staged : staged
      const key = this.bucketKey(repo.folder, path, sourceStaged)
      const bucket = data.buckets[key]
      if (!bucket) return false
      this.assertRemovable(bucket.notes)
      if (selection !== undefined) {
        if (!selection || typeof selection.leftovers !== 'boolean' || !Array.isArray(selection.notes) ||
          selection.notes.length !== bucket.notes.length || bucket.notes.some((note, index) =>
            selection.notes[index]?.noteId !== note.id || selection.notes[index]?.revision !== (note.revision ?? 0))) {
          throw new Error('The conversations changed. Check the count before clearing them.')
        }
        if (selection.leftovers) {
          const status = await this.deps.readRepoStatus(profileId, senderId, repoId)
          if (status.truncated || status.summary.folder !== repo.folder || !findEntryOnSide(status, path, staged) ||
            findEntryOnSide(status, path, sourceStaged)) throw new Error('The staged files changed. Review the conversations again.')
        }
      }
      delete data.buckets[key]
      await this.saveWorkspace(profileId, data)
      this.changed({ profileId, repoFolder: repo.folder, path, staged: sourceStaged })
      return true
    })
  }

  /** A line question uses this panel's selection, even when another Git tab would win a CLI 'current' lookup. */
  async prepareLineQuestion(senderId: number, report: GitDiffContextReport, anchor: unknown, question: unknown): Promise<string> {
    const { profileId, repoId, path, staged, wholeFile } = report
    if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) throw new Error('Invalid diff line.')
    const { side, line, order, quote } = anchor as Partial<GitLineAnchor>
    if ((side !== 'old' && side !== 'new') || typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1
      || typeof order !== 'number' || !Number.isInteger(order) || order < 0 || order >= MAX_RENDERED_LINES
      || typeof quote !== 'string' || quote.length > 512 * 1024 || typeof question !== 'string'
      || !question.trim() || question.length > MAX_NOTE_QUESTION_CHARS) throw new Error('Invalid line question.')
    this.checkPanel(senderId, report)
    const snapshot = await this.loadAuthoritativeDiff(profileId, senderId, repoId, path, staged, wholeFile)
    this.checkPanel(senderId, report)
    const selected = snapshot.numberedLines[order]
    if (!selected || selected.text !== quote || (selected.newLine === null ? 'old' : 'new') !== side
      || (selected.newLine ?? selected.oldLine) !== line) {
      throw new Error('The selected line changed. Refresh the diff and review the line before sending.')
    }
    // Classify on the whole file before clipping. A private key may start outside the displayed hunk.
    const nearby = snapshot.numberedLines.slice(Math.max(0, order - 3), Math.min(order + 4, MAX_RENDERED_LINES))
      .filter(row => row.newLine !== null || row.oldLine !== null)
    const { withheldReason } = snapshot.viewDiff
    const excerpt = withheldReason ? null : annotateRows(nearby, snapshot.redactedKeys, new Set(), 320).join('\n')
    return composeLineQuestionPrompt({ folder: snapshot.repoFolder, path, staged, side, line, excerpt, withheldReason, question })
  }

  /** Prepare one bound question. Only main holds the returned guard, never the renderer. */
  /** Questions to a process that had no conversation ID yet. Its first ID does not make it another recipient. */
  private readonly beforeFirstId = new WeakMap<object, Set<string>>()

  async createQuestionFromUi(input: GitNoteAskRequest & { senderId: number; recipientId: string | null; process?: object | undefined }) {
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
    const sameRecipient = (message: GitDiffNoteMessage): boolean => message.recipientHash === recipientHash
      || (message.recipientHash === undefined && !!input.process && !!this.beforeFirstId.get(input.process)?.has(message.id))
    const cleaned = maskAndClean(input.question, MAX_NOTE_QUESTION_CHARS)
    if (input.fix && target.kind === 'line') throw new Error('Ask for a fix on a note.')
    if (!cleaned && target.kind !== 'retry') throw new Error('Enter a question first.')
    const read = async () => {
      const snapshot = await this.loadAuthoritativeDiff(profileId, senderId, repoId, path, staged, wholeFile)
      if (snapshot.viewDiff.kind !== 'text' || snapshot.viewDiff.path !== path || hashText(diffFingerprintText(snapshot.viewDiff)) !== input.diffHash) {
        throw new Error('The diff changed. Check the line and try again.')
      }
      return snapshot
    }
    return this.enqueue(profileId, async () => {
      const snapshot = await read()
      const { repoFolder, repoName } = snapshot
      const data = await this.loadWorkspace(profileId)
      const key = this.bucketKey(repoFolder, path, staged)
      const { target: bucket } = await this.readReconciled(data, snapshot)
      data.buckets[key] = bucket
      const range = (side: DiffNoteSide, start: number, end: number) => snapshot.rows.range(side, start, end)
      const now = new Date().toISOString()
      let note: GitDiffNote | undefined
      let madeRoom: StoredBucket | null = null
      if (target.kind === 'line') {
        const { withheldReason } = snapshot.viewDiff
        if (withheldReason && withheldReason !== 'sensitive-path') {
          throw new Error(`Cannot ask about this line because the diff could not be verified (${withheldReason}).`)
        }
        const { side, line } = target
        if (snapshot.rows.line(side, line)?.text !== target.text) {
          throw new Error('This line is no longer in the displayed diff. Check the selection and try again.')
        }
        const matches = bucket.notes.filter(n => !n.stale && !n.unanchored && n.side === side &&
          n.startLine === line && n.endLine === line && snapshot.rows.matches(n))
        note = matches.find(n => n.kind === 'question') ?? matches[0]
        if (!note) {
          if (bucket.notes.length >= MAX_NOTES_PER_FILE) {
            throw new Error('The notes limit for this file has been reached. Remove a note or question and try again.')
          }
          if (this.totalNotes(data) >= MAX_NOTES_PER_WORKSPACE) {
            madeRoom = this.makeRoom(data, repoFolder, path)
            if (!madeRoom) throw new Error('The notes limit has been reached. Remove a note or question and try again.')
          }
          const { quote, redacted, anchor } = range(side, line, line)!
          note = {
            id: `n-${randomBytes(8).toString('hex')}`, kind: 'question', side, startLine: line, endLine: line,
            quote, redacted, anchor, body: '', createdAt: now, updatedAt: now, thread: [],
          }
          bucket.notes.push(note)
        }
      } else {
        note = bucket.notes.find(n => n.id === target.noteId)
        if (!note) throw new Error('This note is no longer present.')
        if (target.kind === 'note' && target.manual && note.kind === 'question') throw new Error('Line questions need a docked Git panel.')
      }
      const anchor = range(note.side, note.startLine, note.endLine)
      if (note.stale || note.unanchored || !anchor || (!anchor.redacted && !snapshot.rows.matches(note))) {
        throw new Error('The code for this thread changed. Select a current line to ask a question.')
      }
      if (this.isSending(note)) throw new Error('A question is already being sent on this line.')
      let message: GitDiffNoteMessage
      if (target.kind === 'retry') {
        const previous = note.thread.find(m => m.id === target.questionId && m.role === 'user')
        if (!previous || previous.status !== 'pending' || previous.deliveryState !== 'prepared' ||
          (previous.anchorRevision ?? 0) !== (note.anchorRevision ?? 0) ||
          previous.targetSessionId !== tabId || !sameRecipient(previous) || previous.diffHash !== input.diffHash) {
          throw new Error('Only an unconfirmed question on its original diff and session can be retried.')
        }
        message = previous
      } else {
        const pending = note.thread.filter(m => m.role === 'user' && m.status === 'pending')
        if (pending.some(m => m.text === cleaned && !!m.fix === !!input.fix && m.targetSessionId === tabId)) {
          throw new Error('This question is already pending. Check the thread before sending it again.')
        }
        if (note.thread.length + pending.length + 2 > MAX_THREAD_MESSAGES) {
          throw new Error(`This note has reached the ${MAX_THREAD_MESSAGES}-message thread limit. Remove the thread to start over.`)
        }
        message = {
          id: `q-${randomBytes(8).toString('hex')}`, role: 'user', text: cleaned, createdAt: now, status: 'pending', ...(input.fix && { fix: true as const }),
          targetSessionId: tabId, recipientHash, diffHash: input.diffHash, anchorRevision: note.anchorRevision ?? 0,
          deliveryState: target.kind === 'note' && target.manual ? 'manual' : 'prepared',
        }
        note.thread.push(message)
        advanceRevision(note)
        note.updatedAt = now
        await this.saveWorkspace(profileId, data)
        if (input.process && !recipientHash) this.beforeFirstId.set(input.process, (this.beforeFirstId.get(input.process) ?? new Set()).add(message.id))
        if (madeRoom) this.notifyRoomMade(profileId, [madeRoom])
      }
      const noteId = note.id
      const questionId = message.id
      const change = { profileId, repoFolder, path, staged, threadDiffHash: input.diffHash }
      this.sending.add(questionId)
      const pending = (): boolean => this.sending.has(questionId) && !!this.cache.get(profileId)?.buckets[key]?.notes
        .find(n => n.id === noteId)?.thread.some(m => m.id === questionId && m.status === 'pending' && m.deliveryState !== 'submitted')
      return {
        questionId, repoFolder, repoName, note: this.cloneNote(note), question: message.text, fix: message.fix === true,
        excerpt: anchor.redacted || note.redacted ? null : anchor.quote,
        sensitive: snapshot.viewDiff.withheldReason === 'sensitive-path',
        withheldReason: snapshot.viewDiff.withheldReason,
        pending,
        revalidate: async () => {
          const latest = await read()
          if (latest.repoFolder !== repoFolder || !pending() || latest.diffHash !== snapshot.diffHash) {
            throw new Error('The diff or question changed. Check the selection and try again.')
          }
        },
        release: () => {
          // Notify once with the final delivery state and the in-flight flag cleared.
          if (this.sending.delete(questionId)) this.changed(change)
        },
      }
    })
  }

  async markQuestionSubmitted(profileId: string, repoFolder: string, path: string, staged: boolean, noteId: string, questionId: string): Promise<void> {
    await this.enqueue(profileId, async () => {
      const data = await this.loadWorkspace(profileId)
      const bucket = data.buckets[this.bucketKey(repoFolder, path, staged)]
      const note = bucket?.notes.find(n => n.id === noteId)
      const msg = note?.thread.find(m => m.id === questionId && m.role === 'user')
      if (!note || !msg || msg.deliveryState === 'submitted') return
      advanceRevision(note)
      msg.deliveryState = 'submitted'
      // Enter was already written. Even if the disk write fails, this session must never offer another send.
      this.cache.set(profileId, this.cloneWorkspace(data))
      await this.saveWorkspace(profileId, data)
      if (!this.sending.has(questionId)) this.changed({ profileId, repoFolder, path, staged })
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
    const bucket = data.buckets[this.bucketKey(repoFolder, path, staged)]
    const note = bucket?.notes.find(n => n.id === noteId)
    if (!note) return false
    const before = note.thread.length
    note.thread = note.thread.filter(m => !(m.id === questionId && m.role === 'user' && m.status === 'pending'))
    if (note.thread.length === before) return false
    advanceRevision(note)
    if (note.kind === 'question' && note.thread.length === 0 && bucket) {
      bucket.notes = bucket.notes.filter(n => n.id !== noteId)
      if (!bucket.notes.length) delete data.buckets[this.bucketKey(repoFolder, path, staged)]
    } else note.updatedAt = new Date().toISOString()
    await this.saveWorkspace(profileId, data)
    if (!this.sending.has(questionId)) this.changed({ profileId, repoFolder, path, staged })
    return true
  }

  private refreshScope(contextId: string, request: GitNoteRefresh, view: ReconciledNotes, snapshot: AuthoritativeDiffSnapshot): GitNoteRefreshScope {
    if (request.mode === 'uncovered') {
      if (view.uncertain || snapshot.numberedLines.length > MAX_RENDERED_LINES) {
        throw new Error('Some note locations could not be verified. Check both staging views before refreshing notes.')
      }
      return { contextId, mode: 'uncovered' }
    }
    const note = view.target.notes.find(n => n.id === request.noteId)
    if (!note || request.revision !== (note.revision ?? 0)) throw new Error('The note changed. Ask the person to refresh again.')
    const reason = regenerationBlocker(note)
    if (reason) throw new Error(reason)
    if (this.isSending(note) || view.locations.has(note.id) || !snapshot.rows.matches(note)) {
      throw new Error('This range cannot be verified. Reattach the note before regenerating it.')
    }
    return { contextId, mode: 'regenerate', noteId: note.id, side: note.side, startLine: note.startLine, endLine: note.endLine }
  }

  private issueRequest(target: Omit<NotesRequest, 'reader' | 'expires' | 'timer' | 'pagesRead'>): NotesRequest {
    const ctx: NotesRequest = {
      ...target, pagesRead: new Set(), reader: this.reads.hold(target.profileId), expires: Date.now() + REQUEST_TTL,
      timer: setTimeout(() => this.expireRequest(ctx), REQUEST_TTL),
    }
    ctx.timer.unref()
    this.requests.set(ctx.id, ctx)
    while (this.requests.size > MAX_REQUESTS) this.endRequest(this.requests.values().next().value!)
    return ctx
  }

  private expireRequest(ctx: NotesRequest): void {
    const left = ctx.expires - Date.now()
    if (left <= 0) { this.endRequest(ctx); return }
    ctx.timer = setTimeout(() => this.expireRequest(ctx), left)
    ctx.timer.unref()
  }

  private endRequest(ctx: NotesRequest): void {
    if (this.requests.get(ctx.id) !== ctx) return
    this.requests.delete(ctx.id)
    clearTimeout(ctx.timer)
    ctx.reader.release()
  }

  /** What the sender of a request holds: whether it still stands, and how to withdraw one that was never delivered. */
  private issued(ctx: NotesRequest) {
    return { pending: () => this.requests.get(ctx.id) === ctx, revoke: () => this.endRequest(ctx) }
  }

  /** Bind **Add notes** to the diff that the person clicked, before anything is typed into the session. */
  prepareAdd(senderId: number, report: GitDiffContextReport, sessionId: string, ownerId: string, repo: { folder: string; name: string }) {
    this.checkPanel(senderId, report)
    if (!this.canReadContext({ ...report, senderId, sessionId }, ownerId)) throw new Error('The open diff changed.')
    const { profileId, toolTabId, path, staged, wholeFile } = report
    const ctx = this.issueRequest({
      id: 'notes-' + randomBytes(16).toString('hex'), sessionId, ownerId, profileId, toolTabId, path, staged, wholeFile,
      repoFolder: repo.folder, repoName: repo.name, diffHash: null, request: { mode: 'add' },
    })
    return { contextId: ctx.id, ...this.issued(ctx) }
  }

  /** The CLI receives an opaque ID, not permission to choose which explanation to replace. */
  async prepareRefresh(senderId: number, report: GitDiffContextReport, sessionId: string, ownerId: string, raw: unknown) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid refresh request.')
    const input = raw as GitNoteRefreshRequest
    if (typeof input.diffHash !== 'string' || !/^[0-9a-f]{64}$/.test(input.diffHash) ||
      (input.mode !== 'uncovered' && (input.mode !== 'regenerate' || typeof input.noteId !== 'string' || !NOTE_ID_RE.test(input.noteId)
        || !Number.isSafeInteger(input.revision) || input.revision < 0))) throw new Error('Invalid refresh request.')
    const request: GitNoteRefresh = input.mode === 'uncovered' ? { mode: input.mode }
      : { mode: input.mode, noteId: input.noteId, revision: input.revision }
    const { profileId, toolTabId, path, staged, wholeFile } = report
    return this.enqueue(profileId, async () => {
      const snapshot = await this.verifiedDisplay(senderId, report, input.diffHash)
      const view = await this.readReconciled(await this.loadWorkspace(profileId), snapshot)
      const id = 'refresh-' + randomBytes(16).toString('hex')
      const scope = this.refreshScope(id, request, view, snapshot)
      this.checkPanel(senderId, report)
      if (!this.canReadContext({ ...report, senderId, sessionId }, ownerId)) throw new Error('The open diff changed.')
      const { repoFolder, repoName, diffHash } = snapshot
      const ctx = this.issueRequest({
        id, sessionId, ownerId, profileId, toolTabId, path, staged, wholeFile, repoFolder, repoName, diffHash, request,
      })
      return { scope, contextId: id, ...this.issued(ctx) }
    })
  }

  private checkRequest(ctx: NotesRequest, ownerId: string): void {
    if (this.requests.get(ctx.id) === ctx && Date.now() < ctx.expires && this.stillOwned(ctx, ownerId)) return
    this.endRequest(ctx)
    throw new Error(ctx.request.mode === 'review' ? REVIEW_EXPIRED : ctx.request.mode === 'add' ? NOTES_EXPIRED : REFRESH_EXPIRED)
  }

  private async useRequest(sessionId: string, profileId: string, ownerId: string, id: string, items?: GitDiffNoteDraftInput[], page?: number) {
    const ctx = this.requests.get(id)
    if (!ctx || ctx.sessionId !== sessionId || ctx.profileId !== profileId) {
      throw new Error(id.startsWith('notes-') ? NOTES_EXPIRED : REFRESH_EXPIRED)
    }
    const { request } = ctx
    if (request.mode === 'review') throw new Error(REVIEW_EXPIRED)
    this.checkRequest(ctx, ownerId)
    const { repoFolder, path, staged, wholeFile } = ctx
    const snapshot = await ctx.reader.read(repoFolder, (reader, repoId) =>
      this.loadAuthoritativeDiff(profileId, reader, repoId, path, staged, wholeFile))
    this.checkRequest(ctx, ownerId)
    if (request.mode !== 'add') return this.useRefresh(ctx, request, ownerId, snapshot, items, page)
    // Several batches can take longer than one period. A request nobody uses still ends on time.
    ctx.expires = Date.now() + REQUEST_TTL
    return this.useDiff(ctx, id, snapshot, () => this.checkRequest(ctx, ownerId), items, page)
  }

  /** Read a page of a requested diff, or add notes to what was read of it. */
  private async useDiff(ctx: { id: string; repoFolder: string; path: string; staged: boolean; wholeFile: boolean; diffHash: string | null; pagesRead: Set<number> },
    id: string, snapshot: AuthoritativeDiffSnapshot, check: () => void, items?: GitDiffNoteDraftInput[], page?: number) {
    if (!items) {
      if (ctx.diffHash !== snapshot.diffHash) {
        // What the session read of the earlier diff says nothing about this one.
        if (page !== undefined && page > 1 && ctx.diffHash !== null) throw new Error(`The diff changed. Read it again from the start with list ${id}.`)
        ctx.diffHash = snapshot.diffHash
        ctx.pagesRead.clear()
      }
      return this.openDiff(ctx, snapshot, page)
    }
    if (ctx.diffHash === null) throw new Error(`Read the diff with list ${id} before adding notes.`)
    return this.addToDiff(ctx, snapshot, items, `Run list ${id} again before adding notes.`, check)
  }

  private async useRefresh(ctx: NotesRequest, request: GitNoteRefresh, ownerId: string, snapshot: AuthoritativeDiffSnapshot,
    items?: GitDiffNoteDraftInput[], page?: number) {
    const { id, profileId, path, staged, wholeFile, repoFolder } = ctx
    if (snapshot.repoFolder !== repoFolder || snapshot.diffHash !== ctx.diffHash || snapshot.viewDiff.withheldReason ||
      snapshot.viewDiff.kind !== 'text' || snapshot.viewDiff.truncated) {
      this.endRequest(ctx)
      throw new Error(REFRESH_EXPIRED)
    }
    const data = await this.loadWorkspace(profileId)
    const view = await this.readReconciled(data, snapshot)
    this.checkRequest(ctx, ownerId)
    const scope = this.refreshScope(id, request, view, snapshot)
    if (!items) {
      // Regenerate starts at the page with its range.
      const first = scope.mode === 'regenerate' ? this.unreadPage(ctx, snapshot, scope) ?? undefined : undefined
      return {
        open: true, contextId: id, repoFolder, path, staged, wholeFile, refresh: scope, ...this.readPage(ctx, snapshot, page ?? first),
        notes: view.target.notes.map(note => this.cliNote(note)),
      }
    }
    if (scope.mode === 'uncovered') return this.addNotes(ctx, data, snapshot, view, items, true)

    const item = items[0]!
    if (items.length !== 1 || item.side !== scope.side || item.startLine !== scope.startLine || item.endLine !== scope.endLine) {
      throw new Error('Regenerate requires exactly the selected range. Do not add other notes.')
    }
    const unread = this.unreadPage(ctx, snapshot, item)
    if (unread) throw new Error(`Read the whole range before explaining it. Run list ${id} ${unread} first.`)
    const note = view.target.notes.find(n => n.id === scope.noteId)!
    const body = maskAndClean(item.body, MAX_NOTE_BODY_CHARS)
    if (!body) throw new Error('An explanation cannot be empty.')
    const now = new Date().toISOString()
    const previous = { title: note.title, body: note.body, savedAt: now }
    note.previous = [...note.previous ?? [], previous]
    note.title = item.title ? maskAndClean(item.title, MAX_NOTE_TITLE_CHARS) : undefined
    note.body = body
    note.updatedAt = now
    Object.assign(note, snapshot.rows.range(note.side, note.startLine, note.endLine))
    advanceRevision(note)
    await this.saveWorkspace(profileId, data)
    this.endRequest(ctx)
    this.changed({ profileId, repoFolder, path, staged })
    return { repoFolder, path, staged, regenerated: this.cliNote(note) }
  }

  /** Offer the repositories of the workspace, the one that the session works in first. */
  private async listTargets(sessionId: string, profileId: string) {
    if (!this.deps.canAccessSharedTab(sessionId, profileId)) throw new Error('This session cannot read the Git panel of this workspace now. Ask the person to open its tab.')
    // In place before the reads, so a session or workspace that ends meanwhile takes it away.
    const offered = new Map<string, GitNotesTarget>()
    this.targets.set(sessionId, { profileId, offered })
    const reader = this.reads.hold(profileId)
    try {
      const { subscriberId, repos } = await reader.repos()
      const first = defaultRepo(repos, this.deps.sessionFolder(sessionId))
      const listed = [...first ? [first] : [], ...repos.filter(repo => repo !== first)].slice(0, MAX_TARGETS)
      const targets = []
      for (const repo of listed) {
        const about = { repoName: repo.name, repoFolder: repo.folder, branch: repo.branch, default: repo === first }
        const status = await this.deps.readRepoStatus(profileId, subscriberId, repo.id).catch(() => null)
        if (!status || status.summary.state !== 'ready') {
          targets.push({ ...about, unavailable: status?.summary.state === 'needs-review'
            ? 'The person must review the settings of this repository in the Git panel first.' : 'Git could not read this repository.' })
          continue
        }
        const targetId = 'target-' + randomBytes(16).toString('hex')
        offered.set(targetId, { kind: 'uncommitted', repoFolder: repo.folder, repoName: repo.name })
        targets.push({ targetId, kind: 'uncommitted', ...about, changedFiles: reviewEntries(status).length + (status.truncated ? '+' : '') })
        const commits = await this.deps.readCommits?.(profileId, subscriberId, repo.id, repo === first ? MAX_RECENT_COMMITS : 1).catch(() => []) ?? []
        for (const { oid, subject } of commits) {
          const commitId = 'target-' + randomBytes(16).toString('hex')
          offered.set(commitId, { kind: 'commit', oid, subject, repoFolder: repo.folder, repoName: repo.name })
          targets.push({ targetId: commitId, kind: 'commit', repoName: repo.name, repoFolder: repo.folder, commit: oid.slice(0, 12), subject: maskAndClean(subject, 200) })
        }
      }
      return { targets, ...(repos.length > listed.length && { moreRepositories: repos.length - listed.length }) }
    } finally { reader.release() }
  }

  /** What `targets` offered to this session under an ID. */
  offered(sessionId: string, profileId: string, targetId: string): GitNotesTarget | undefined {
    const asked = this.targets.get(sessionId)
    return asked?.profileId === profileId ? asked.offered.get(targetId) : undefined
  }

  /** Whether an ID, also one of a single file, belongs to a request that was made here. */
  issuedHere(contextId: string): boolean {
    return this.requests.has(contextId.replace(/\.\d+$/, ''))
  }

  async holdsNote(profileId: string, noteId: string): Promise<boolean> {
    return this.enqueue(profileId, async () => Object.values((await this.loadWorkspace(profileId)).buckets)
      .some(bucket => bucket.notes.some(note => note.id === noteId)))
  }

  /**
   * Give up notes whose code was committed. `take` stores them with the commit before they go here, so a failure in between
   * leaves them in both places and never in none.
   */
  async handOver(profileId: string, senderId: number, repoId: string, repoFolder: string, path: string, staged: boolean,
    take: (notes: GitDiffNote[]) => Promise<ReadonlySet<string>>): Promise<void> {
    await this.enqueue(profileId, async () => {
      const data = await this.loadWorkspace(profileId)
      const key = this.bucketKey(repoFolder, path, staged)
      const saved = data.buckets[key]
      if (!saved?.notes.length) return
      let done = saved.notes.filter(note => !this.isSending(note))
      const status = await this.deps.readRepoStatus(profileId, senderId, repoId)
      // The file can have more changes, and staging may have moved the code to the other side. Only a note whose lines
      // are proven to be a change on neither side can go.
      for (const side of [staged, !staged]) {
        if (!done.length) return
        if (!findEntryOnSide(status, path, side)) {
          if (status.truncated) return
          continue
        }
        const evidence = await this.evidence(await this.loadAuthoritativeDiff(profileId, senderId, repoId, path, side, false, status), [], done)
        done = done.filter(note => evidence.find(note) === null)
      }
      if (!done.length) return
      const taken = await take(done.map(note => this.cloneNote(note)))
      if (!taken.size) return
      saved.notes = saved.notes.filter(note => !taken.has(note.id))
      if (!saved.notes.length) delete data.buckets[key]
      await this.saveWorkspace(profileId, data)
      this.changed({ profileId, repoFolder, path, staged })
    })
  }

  /** The files of a repository with saved notes, on either side. */
  async filesWithNotes(profileId: string, repoFolder: string): Promise<{ path: string; staged: boolean }[]> {
    return this.enqueue(profileId, async () => Object.values((await this.loadWorkspace(profileId)).buckets)
      .filter(bucket => bucket.repoFolder === repoFolder && bucket.notes.length).map(({ path, staged }) => ({ path, staged })))
  }

  /** For the notes of a commit: keep those whose code is in exactly one place of the change. Returns the IDs that are stored here now. */
  async adopt(profileId: string, senderId: number, repoId: string, path: string, notes: GitDiffNote[]): Promise<ReadonlySet<string>> {
    const snapshot = await this.loadAuthoritativeDiff(profileId, senderId, repoId, path, false, false)
    const taken = new Set<string>()
    if (snapshot.viewDiff.kind !== 'text' || snapshot.viewDiff.withheldReason) return taken
    const { repoFolder } = snapshot
    // A note on unchanged lines needs the whole file: the same lines can be there again, out of sight.
    const evidence = await this.evidence(snapshot, [], notes)
    return this.enqueue(profileId, async () => {
      const data = await this.loadWorkspace(profileId)
      const known = new Set(Object.values(data.buckets).flatMap(bucket => bucket.notes.map(note => note.id)))
      const key = this.bucketKey(repoFolder, path, false)
      const bucket = data.buckets[key] ??= { repoFolder, path, staged: false, notes: [] }
      let added = false
      for (const note of notes) {
        if (known.has(note.id)) { taken.add(note.id); continue }
        const startLine = evidence.find(note)
        if (typeof startLine !== 'number') continue
        const endLine = startLine + note.endLine - note.startLine
        const range = snapshot.rows.range(note.side, startLine, endLine)
        if (!range || bucket.notes.length >= MAX_NOTES_PER_FILE || this.totalNotes(data) >= MAX_NOTES_PER_WORKSPACE ||
          bucket.notes.some(other => occupiesRange(other, note.kind, note.side, startLine, endLine))) continue
        const { stale: _stale, unanchored: _unanchored, location: _location, sourceStaged: _side, ...kept } = note
        bucket.notes.push({ ...kept, ...range, startLine, endLine })
        taken.add(note.id)
        added = true
      }
      if (added) {
        await this.saveWorkspace(profileId, data)
        this.changed({ profileId, repoFolder, path, staged: false })
      }
      return taken
    })
  }

  /** Start a request that the session chose itself, and answer with its files. */
  async openReview(input: { sessionId: string; ownerId: string; profileId: string; target: GitNotesTarget }) {
    const { contextId, revoke } = this.prepareReview({ ...input, toolTabId: '' })
    try { return await this.listReview(input.sessionId, input.profileId, input.ownerId, contextId) }
    catch (error) {
      // The session never got the ID.
      revoke()
      throw error
    }
  }

  /** Bind a request to all changes of one repository. The files are listed when the session reads it. */
  prepareReview(input: { sessionId: string; ownerId: string; profileId: string; toolTabId: string; target: GitNotesTarget }) {
    const { target: { repoFolder, repoName }, ...asked } = input
    const ctx = this.issueRequest({
      ...asked, id: 'review-' + randomBytes(16).toString('hex'), path: '', staged: false, wholeFile: false,
      repoFolder, repoName, diffHash: null, request: { mode: 'review', files: [] },
    })
    return { contextId: ctx.id, ...this.issued(ctx) }
  }

  private review(sessionId: string, profileId: string, ownerId: string, id: string) {
    const ctx = this.requests.get(id)
    if (!ctx || ctx.sessionId !== sessionId || ctx.profileId !== profileId || ctx.request.mode !== 'review') throw new Error(REVIEW_EXPIRED)
    this.checkRequest(ctx, ownerId)
    ctx.expires = Date.now() + REQUEST_TTL
    return { ctx, files: ctx.request.files, check: () => this.checkRequest(ctx, ownerId) }
  }

  /** The files of a review with what is still unexplained. Files keep their number while others come and go. */
  private async listReview(sessionId: string, profileId: string, ownerId: string, id: string) {
    const { ctx, files, check } = this.review(sessionId, profileId, ownerId, id)
    const { overview } = await ctx.reader.read(ctx.repoFolder, (reader, repoId) => this.measure(profileId, reader, repoId))
    check()
    return { reviewId: id, repoFolder: ctx.repoFolder, repoName: ctx.repoName, ...this.reviewFiles(id, files, overview),
      summary: overview.summary }
  }

  private reviewFiles(id: string, files: ReviewFile[], overview: GitNotesOverview) {
    const listed = overview.files.map(({ path, staged, changes, explained, missing, reason }) => {
      let index = files.findIndex(file => file.path === path && file.staged === staged)
      if (index < 0) index = files.push({ path, staged, diffHash: null, pagesRead: new Set() }) - 1
      const readable = !reason || reason === 'not-checked' || reason === 'too-many-lines'
      return { ...(readable && { contextId: `${id}.${index + 1}` }), path, staged, changes, explained,
        ...(missing.length && { unexplained: missing.slice(0, 50) }), ...(reason && { reason }) }
    })
    const left = overview.files.reduce((sum, file) => sum + file.missing.length, 0)
    return { files: listed, unexplainedChanges: left, ...(overview.moreFiles && { moreFiles: overview.moreFiles }) }
  }

  private async useReviewFile(sessionId: string, profileId: string, ownerId: string, id: string, items?: GitDiffNoteDraftInput[], page?: number) {
    const [, reviewId, number] = REVIEW_FILE_ID_RE.exec(id)!
    const { ctx, files, check } = this.review(sessionId, profileId, ownerId, reviewId!)
    const file = files[Number(number) - 1]
    if (!file) throw new Error(`This request has no such file. Run list ${reviewId}.`)
    const { repoFolder } = ctx
    const snapshot = await ctx.reader.read(repoFolder, (reader, repoId) =>
      this.loadAuthoritativeDiff(profileId, reader, repoId, file.path, file.staged, false))
    check()
    const view = { id, repoFolder, wholeFile: false, ...file }
    try { return await this.useDiff(view, id, snapshot, check, items, page) }
    finally { file.diffHash = view.diffHash }
  }

  /** Keep what the changes do together, and tell the session what its notes still leave out. */
  private async saveSummary(sessionId: string, profileId: string, ownerId: string, id: string, raw: string) {
    const { ctx, files, check } = this.review(sessionId, profileId, ownerId, id)
    const text = maskAndClean(raw, MAX_SUMMARY_CHARS)
    if (!text) throw new Error('The summary is empty.')
    const { repoFolder } = ctx
    const { overview, ...measured } = await ctx.reader.read(repoFolder, (reader, repoId) => this.measure(profileId, reader, repoId))
    await this.enqueue(profileId, async () => {
      check()
      const data = await this.loadWorkspace(profileId)
      data.summaries[this.home(repoFolder)] = { text, savedAt: new Date().toISOString(), ...measured }
      await this.saveWorkspace(profileId, data)
    })
    this.changed({ profileId, repoFolder })
    return { saved: true, ...this.reviewFiles(id, files, overview) }
  }

  /** What the panel shows about all changes of a repository. */
  async overview(profileId: string, senderId: number, repoId: string): Promise<GitNotesOverview> {
    // The panel shows progress and has no request that times out, so it can read a large change to the end.
    return (await this.measure(profileId, senderId, repoId, PANEL_READ_MS)).overview
  }

  async clearSummary(profileId: string, senderId: number, repoId: string): Promise<void> {
    const repo = await this.deps.resolveRepoFolder(profileId, senderId, repoId)
    if (!repo) throw new Error(REPOSITORY_GONE)
    await this.enqueue(profileId, async () => {
      const data = await this.loadWorkspace(profileId)
      if (!data.summaries[this.home(repo.folder)]) return
      delete data.summaries[this.home(repo.folder)]
      await this.saveWorkspace(profileId, data)
    })
    this.changed({ profileId, repoFolder: repo.folder })
  }

  /**
   * Read every changed file and count which changes a current explanation covers. This takes a while, so it works on a copy
   * outside the queue: replies and other notes go on meanwhile, and nothing is saved here.
   */
  private async measure(profileId: string, senderId: number, repoId: string, budget = REVIEW_READ_MS): Promise<Pick<StoredSummary, 'changes' | 'partial' | 'stamp'> & { overview: GitNotesOverview }> {
    const until = Date.now() + budget
    const status = await this.deps.readRepoStatus(profileId, senderId, repoId)
    if (status.summary.state !== 'ready') throw new Error('Git could not read this repository, or its settings need a review in the Git panel first.')
    const repoFolder = status.summary.folder
    const data = await this.enqueue(profileId, () => this.loadWorkspace(profileId))
    const entries = reviewEntries(status)
    const files: GitNotesFileCoverage[] = []
    // Staging moves a change to the other side without changing it, so the side does not count.
    const parts: [path: string, content: string][] = []
    let unread = false
    for (const { entry, staged } of entries.slice(0, MAX_REVIEW_FILES)) {
      const { path } = entry
      const none = (reason: GitNotesFileReason): void => {
        files.push({ path, staged, changes: 0, explained: 0, missing: [], reason })
        parts.push([path, reason])
        unread = true
      }
      if (entry.isDirectory) { none('directory'); continue }
      if (Date.now() > until) { none('not-checked'); continue }
      let snapshot: AuthoritativeDiffSnapshot
      try { snapshot = await this.loadAuthoritativeDiff(profileId, senderId, repoId, path, staged, false, status) }
      catch (error) {
        if (error instanceof Error && error.message.includes(GIT_SUBSCRIPTION_MISSING)) throw error
        none('unavailable')
        continue
      }
      const { kind, truncated, withheldReason } = snapshot.viewDiff
      // Git and Desktop read a new file in different ways before and after it is staged. An empty one can be a diff with headers
      // only, and a large one is cut elsewhere, so nothing here may depend on that. `numberedLines` counts headers to its limit.
      const code = kind === 'empty' || (kind === 'text' && !truncated)
      parts.push([path, code ? hashText(diffChangeSignature(snapshot.viewDiff.text)) : 'no code'])
      if (!code || withheldReason) unread = true
      if (kind !== 'text' || withheldReason) {
        files.push({ path, staged, changes: 0, explained: 0, missing: [], reason: withheldReason ?? (kind as Exclude<typeof kind, 'text'>) })
        continue
      }
      const view = await this.reconcile(data, snapshot)
      const current = view.target.notes.filter(note => !note.kind && !note.stale && !note.unanchored && !view.locations.has(note.id))
      files.push({ path, staged, ...coverChanges(snapshot.numberedLines, current),
        ...((truncated || snapshot.numberedLines.length > MAX_RENDERED_LINES) && { reason: 'too-many-lines' as const }) })
    }
    const changes = hashText(JSON.stringify(parts.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)))
    const partial = files.some(file => file.reason === 'not-checked' || file.reason === 'unavailable')
    const moreFiles = Math.max(entries.length, status.truncated ? status.totalEntries : 0) - files.length
    // Binary files and the like always look the same here. Their size and time tell when they may have changed.
    const stamp = moreFiles > 0 || unread ? status.summary.contentStamp : undefined
    const saved = data.summaries[this.home(repoFolder)]
    const same = saved?.changes === changes
    const unsure = same ? saved.stamp !== stamp : partial || saved?.partial
    return { changes, ...(partial && { partial }), ...(stamp && { stamp }), overview: {
      repoFolder, files, moreFiles,
      summary: saved ? { text: saved.text, savedAt: saved.savedAt, outdated: unsure ? null : !same } : null,
    } }
  }

  /** One page of the diff, which then counts as read. A short diff is a single page and says nothing about pages. */
  private readPage(ctx: { id: string; pagesRead: Set<number> }, snapshot: AuthoritativeDiffSnapshot, page = 1) {
    if (snapshot.viewDiff.kind !== 'text' || snapshot.viewDiff.withheldReason) return { diff: null, truncated: false }
    const pages = diffPages(snapshot)
    const shown = pages[page - 1]
    if (!shown) throw new Error(`This diff has ${pages.length} page${pages.length === 1 ? '' : 's'}.`)
    ctx.pagesRead.add(page)
    return {
      diff: shown.text, truncated: shown.cut || snapshot.numberedLines.length > MAX_RENDERED_LINES,
      ...(pages.length > 1 && { page, pages: pages.length }),
      ...(page < pages.length && { more: `Read the next page with list ${ctx.id} ${page + 1}. Notes can only be added to pages that you have read.` }),
    }
  }

  /** The first page of a long diff that this range needs and the session has not read, or null. */
  private unreadPage(ctx: { pagesRead: Set<number> }, snapshot: AuthoritativeDiffSnapshot, { side, startLine, endLine }: Pick<GitDiffNoteDraftInput, 'side' | 'startLine' | 'endLine'>): number | null {
    // A sensitive file shows no content on any page.
    if (snapshot.viewDiff.withheldReason) return null
    const pages = diffPages(snapshot)
    if (pages.length === 1) return null
    const index = pages.findIndex((page, i) => !ctx.pagesRead.has(i + 1) &&
      snapshot.numberedLines.slice(page.from, page.to).some(row => {
        const line = side === 'new' ? row.newLine : row.oldLine
        return line !== null && line >= startLine && line <= endLine
      }))
    return index < 0 ? null : index + 1
  }

  /** The diff and its notes, as the session reads them before it adds any. */
  private async openDiff(ctx: { id: string; path: string; staged: boolean; wholeFile: boolean; pagesRead: Set<number> },
    snapshot: AuthoritativeDiffSnapshot, page?: number) {
    const { path, staged, wholeFile } = ctx
    const data = await this.loadWorkspace(snapshot.profileId)
    await this.readReconciled(data, snapshot)
    const bucket = data.buckets[this.bucketKey(snapshot.repoFolder, path, staged)]
    const { withheldReason } = snapshot.viewDiff
    const shown = this.readPage(ctx, snapshot, page)
    return {
      open: true,
      contextId: ctx.id,
      repoFolder: snapshot.repoFolder,
      repoName: snapshot.repoName,
      path,
      staged,
      wholeFile,
      diffKind: snapshot.viewDiff.kind,
      sensitive: withheldReason === 'sensitive-path',
      withheldReason,
      ...shown,
      truncated: shown.truncated || snapshot.viewDiff.truncated || withheldReason === 'whole-file-truncated',
      notes: (bucket?.notes ?? []).map(n => this.cliNote(n)),
    }
  }

  /** `again` tells the session how to read the diff once more when it changed since it was read. */
  private async addToDiff(ctx: { id: string; repoFolder: string; diffHash: string | null; pagesRead: Set<number> }, snapshot: AuthoritativeDiffSnapshot,
    items: GitDiffNoteDraftInput[], again: string, check?: () => void) {
    const { withheldReason } = snapshot.viewDiff
    if (withheldReason && withheldReason !== 'sensitive-path') {
      throw new Error(`Cannot add notes because the diff could not be verified (${withheldReason}).`)
    }
    if (snapshot.repoFolder !== ctx.repoFolder || snapshot.diffHash !== ctx.diffHash) {
      throw new Error('The diff content changed since it was read. ' + again)
    }
    if (snapshot.viewDiff.kind !== 'text') throw new Error('Notes can only be attached to text diffs.')
    const data = await this.loadWorkspace(snapshot.profileId)
    const view = await this.readReconciled(data, snapshot)
    check?.()
    return this.addNotes(ctx, data, snapshot, view, items)
  }

  /** The oldest explanation of another file, which can go when the workspace is full. A conversation never can. */
  private removable(data: StoredWorkspaceNotes, repoFolder: string, path: string): { bucket: StoredBucket; note: GitDiffNote } | undefined {
    let oldest: { bucket: StoredBucket; note: GitDiffNote } | undefined
    for (const bucket of Object.values(data.buckets)) {
      if (this.home(bucket.repoFolder) === this.home(repoFolder) && bucket.path === path) continue
      for (const note of bucket.notes) {
        if (!note.kind && !note.thread.length && !this.isSending(note) && (!oldest || note.updatedAt < oldest.note.updatedAt)) oldest = { bucket, note }
      }
    }
    return oldest
  }

  private makeRoom(data: StoredWorkspaceNotes, repoFolder: string, path: string): StoredBucket | null {
    const oldest = this.removable(data, repoFolder, path)
    if (!oldest) return null
    const { bucket, note } = oldest
    bucket.notes = bucket.notes.filter(n => n !== note)
    if (!bucket.notes.length) delete data.buckets[this.bucketKey(bucket.repoFolder, bucket.path, bucket.staged)]
    return bucket
  }

  /** Files that lost an explanation show that at once. */
  private notifyRoomMade(profileId: string, buckets: Iterable<StoredBucket>): void {
    for (const { repoFolder, path, staged } of new Set(buckets)) this.changed({ profileId, repoFolder, path, staged })
  }

  private async addNotes(ctx: { pagesRead: Set<number> }, data: StoredWorkspaceNotes, snapshot: AuthoritativeDiffSnapshot, view: ReconciledNotes,
    items: GitDiffNoteDraftInput[], uncovered = false) {
    const { profileId, repoFolder, staged, viewDiff: { path } } = snapshot
    const bucket = view.target
    const added: GitDiffNote[] = []
    const replaced: string[] = []
    const skipped: Array<{ side: DiffNoteSide; startLine: number; endLine: number; reason: string; existingNoteId?: string; page?: number }> = []
    const madeRoom: StoredBucket[] = []
    let workspaceTotal = this.totalNotes(data)
    const unresolved = [...bucket.notes.filter(n => n.stale || n.unanchored || view.locations.has(n.id)), ...view.leftovers]
      .filter(n => !n.kind)

    for (const item of items) {
      const { side, startLine, endLine } = item
      const skip = (reason: string, note?: GitDiffNote): void => {
        skipped.push({ side, startLine, endLine, reason, ...(note && { existingNoteId: note.id }) })
      }
      const range = snapshot.rows.range(side, startLine, endLine)
      if (!range) { skip('invalid-line-range'); continue }
      const unread = this.unreadPage(ctx, snapshot, item)
      if (unread) { skipped.push({ side, startLine, endLine, reason: 'page-not-read', page: unread }); continue }
      if (uncovered && !range.anchor?.changesOnly) { skip('not-an-uncovered-change'); continue }
      const overlap = bucket.notes.find(n => occupiesRange(n, undefined, side, startLine, endLine))
      if (overlap) { skip('already-noted', overlap); continue }
      // An explanation whose own code was edited gives way to the new one. One with a conversation stays with the person, and
      // so does one whose code still exists elsewhere, since other code only took its old lines.
      const outdated = bucket.notes.filter(n => !n.kind && n.stale && !n.unanchored && n.side === side &&
        rangesOverlap(n.startLine, n.endLine, startLine, endLine))
      const kept = outdated.find(n => n.thread.length > 0 || view.locations.get(n.id) !== 'changed')
      if (kept) { skip('changed-note-reattach-first', kept); continue }
      if (uncovered) {
        const possible = unresolved.find(n => n.side === side && !outdated.includes(n) && !replaced.includes(n.id) && snapshot.rows.possibleOverlap(n, startLine, endLine))
        if (possible) { skip('possible-match-reattach-first', possible); continue }
      }
      const body = maskAndClean(item.body, MAX_NOTE_BODY_CHARS)
      if (!body) { skip('empty-body'); continue }
      if (bucket.notes.length - outdated.length >= MAX_NOTES_PER_FILE) { skip('limit-reached'); continue }
      if (workspaceTotal - outdated.length >= MAX_NOTES_PER_WORKSPACE) {
        const room = this.makeRoom(data, repoFolder, path)
        if (!room) { skip('limit-reached'); continue }
        madeRoom.push(room)
        workspaceTotal--
      }
      const title = item.title ? maskAndClean(item.title, MAX_NOTE_TITLE_CHARS) : undefined
      const now = new Date().toISOString()
      // Keep what the replaced explanations said, newest last. The oldest make room.
      const previous = outdated.flatMap(n => [...n.previous ?? [], { title: n.title, body: n.body, savedAt: now }]).slice(-MAX_PREVIOUS_EXPLANATIONS)
      const created: GitDiffNote = {
        id: 'n-' + randomBytes(8).toString('hex'), side, startLine, endLine, ...range, ...(title ? { title } : {}),
        body, createdAt: now, updatedAt: now, stale: false, unanchored: false, ...(previous.length ? { previous } : {}), thread: [],
      }
      if (outdated.length) {
        bucket.notes = bucket.notes.filter(n => !outdated.includes(n))
        replaced.push(...outdated.map(n => n.id))
      }
      bucket.notes.push(created)
      added.push(this.cliNote(created))
      workspaceTotal += 1 - outdated.length
    }
    if (added.length > 0) {
      data.buckets[this.bucketKey(repoFolder, path, staged)] = bucket
      await this.saveWorkspace(profileId, data)
      this.changed({ profileId, repoFolder, path, staged })
      this.notifyRoomMade(profileId, madeRoom)
    }
    return { repoFolder, path, staged, added, skipped, ...(replaced.length ? { replaced } : {}) }
  }

  /** Read the diff of an ID from `current` once more. The panel may show another file or be hidden by now, so this does without it. */
  private async readChatDiff<T>(sessionId: string, profileId: string, ownerId: string, contextId: string,
    use: (ctx: SessionDiffContext, snapshot: AuthoritativeDiffSnapshot, check: () => void) => Promise<T>): Promise<T> {
    const ctx = this.getSessionContext(sessionId, profileId, ownerId, contextId)
    if (!ctx) throw new Error('Stale or invalid contextId. Call current again to inspect the open diff.')
    // The workspace can go or the tab pass to another owner while this waits or reads.
    const check = (): void => {
      if (this.getSessionContext(sessionId, profileId, ownerId, ctx.id) !== ctx) throw new Error('Stale or invalid contextId. Call current again.')
    }
    return this.enqueue(profileId, async () => {
      check()
      const reader = this.reads.hold(profileId)
      try {
        const snapshot = await reader.read(ctx.repoFolder, (id, repoId) =>
          this.loadAuthoritativeDiff(profileId, id, repoId, ctx.path, ctx.staged, ctx.wholeFile))
        check()
        return await use(ctx, snapshot, check)
      } finally { reader.release() }
    })
  }

  /** CLI bridge entry point (shared by Host HTTP `/git-notes` and WSL socket relay). */
  async handleCliRequest(sessionId: string, profileId: string, ownerId: string, rawRequest: unknown): Promise<unknown> {
    const request = parseGitNotesRequest(rawRequest)
    if ((request.action === 'list' || request.action === 'add') && request.contextId && REQUEST_ID_RE.test(request.contextId)) {
      const id = request.contextId
      return this.enqueue(profileId, () => request.action === 'add' ? this.useRequest(sessionId, profileId, ownerId, id, request.notes)
        : this.useRequest(sessionId, profileId, ownerId, id, undefined, request.page))
    }

    if (request.action === 'targets') return this.listTargets(sessionId, profileId)
    if (request.action === 'open') {
      const target = this.offered(sessionId, profileId, request.targetId)
      if (!target) throw new Error('This target is no longer valid. Run targets again.')
      return this.openReview({ sessionId, ownerId, profileId, target })
    }
    if (request.action === 'summary') return this.saveSummary(sessionId, profileId, ownerId, request.contextId, request.text)
    if ((request.action === 'list' || request.action === 'add') && request.contextId?.startsWith('review-')) {
      const id = request.contextId
      if (REVIEW_ID_RE.test(id)) {
        if (request.action === 'add') throw new Error(`Add notes to one file at a time. Run list ${id} and use the contextId of the file.`)
        return this.listReview(sessionId, profileId, ownerId, id)
      }
      return this.enqueue(profileId, () => request.action === 'add' ? this.useReviewFile(sessionId, profileId, ownerId, id, request.notes)
        : this.useReviewFile(sessionId, profileId, ownerId, id, undefined, request.page))
    }

    if (request.action === 'current') {
      const active = this.resolveSessionActiveContext(sessionId, profileId, ownerId)
      if (!active) {
        return { open: false, message: 'No file diff is currently open in an accessible Git panel tab for this workspace.' }
      }
      return this.enqueue(profileId, async () => {
        const snapshot = await this.loadAuthoritativeDiff(
          profileId, active.senderId, active.repoId, active.path, active.staged, active.wholeFile,
        )
        const ctx: SessionDiffContext = {
          id: `ctx-${randomBytes(12).toString('hex')}`,
          sessionId,
          ownerId,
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
          pagesRead: new Set(),
        }
        const result = await this.openDiff(ctx, snapshot)
        this.rememberSessionContext(ctx)
        return result
      })
    }

    if (request.action === 'list' && request.contextId && request.page !== undefined) {
      const { page } = request
      return this.readChatDiff(sessionId, profileId, ownerId, request.contextId, (ctx, snapshot) => {
        if (snapshot.repoFolder !== ctx.repoFolder || snapshot.diffHash !== ctx.diffHash) throw new Error('The diff changed. Call current again.')
        return this.openDiff(ctx, snapshot, page)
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
        const bucket = data.buckets[this.bucketKey(target.repoFolder, target.path, target.staged)]
        return {
          open: true,
          repoFolder: target.repoFolder,
          path: target.path,
          staged: target.staged,
          notes: (bucket?.notes ?? []).map(n => this.cliNote(n)),
        }
      })
    }

    if (request.action === 'add') {
      return this.readChatDiff(sessionId, profileId, ownerId, request.contextId, (ctx, snapshot, check) =>
        this.addToDiff(ctx, snapshot, request.notes, 'Call current again before adding notes.', check))
    }

    if (request.action === 'reply') {
      const replyText = maskAndClean(request.text, MAX_NOTE_REPLY_CHARS)
      if (!replyText) throw new Error('Reply text cannot be empty.')
      const { fixed } = request
      const reader = fixed && !this.deps.commit ? this.reads.hold(profileId) : undefined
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
        const from = { repoFolder: matchedBucket.repoFolder, path: matchedBucket.path, staged: matchedBucket.staged }
        if (fixed) {
          if (!targetQuestion.fix) throw new Error('Only the answer to a fix request can use fixed. Send the reply without it.')
          if (!reader) throw new Error('A note on a commit stays there. Send the reply without fixed.')
          // Another question was written for the code and the place that the note has now. A quick answer can arrive while its own request still counts as being sent.
          if (matchedNote.thread.some(m => m !== targetQuestion && this.sending.has(m.id))) {
            throw new Error('Another question on this note is still being sent. Send the same reply again in a few seconds.')
          }
          matchedBucket = await reader.read(from.repoFolder, (senderId, repoId) =>
            this.moveToFix(data, { profileId, senderId, repoId, ...from }, request.noteId, fixed, now))
          // Reading Git can find the note under another copy of it.
          matchedNote = matchedBucket.notes.find(n => n.id === request.noteId)!
          targetQuestion = matchedNote.thread.find(m => m.id === targetQuestion!.id)!
        }
        targetQuestion.status = 'answered'
        const replyMsg: GitDiffNoteMessage = {
          id: `r-${randomBytes(4).toString('hex')}`,
          role: 'assistant',
          text: replyText,
          createdAt: now,
          replyToId: targetQuestion.id,
        }
        matchedNote.thread.push(replyMsg)
        advanceRevision(matchedNote)
        matchedNote.updatedAt = now
        await this.saveWorkspace(profileId, data)
        this.changed({
          profileId,
          repoFolder: matchedBucket.repoFolder,
          path: matchedBucket.path,
          staged: matchedBucket.staged,
          ...(!fixed && { threadDiffHash: targetQuestion.diffHash }),
        })
        if (matchedBucket.staged !== from.staged) this.changed({ profileId, ...from })
        return {
          noteId: matchedNote.id,
          questionId: targetQuestion.id,
          reply: { ...replyMsg },
          ...(fixed && { attachedTo: { startLine: matchedNote.startLine, endLine: matchedNote.endLine, quote: matchedNote.quote } }),
        }
      }).finally(() => reader?.release())
    }

    // action === 'delete'
    return this.enqueue(profileId, async () => {
      let target: { repoFolder: string; path: string; staged: boolean } | null = null
      if (request.contextId) {
        const ctx = this.getSessionContext(sessionId, profileId, ownerId, request.contextId)
        // Deleting still needs the tab that the ID came from.
        if (!ctx || !this.canReadContext(ctx, ownerId)) throw new Error('Stale or invalid contextId. Call current again.')
        target = { repoFolder: ctx.repoFolder, path: ctx.path, staged: ctx.staged }
      } else {
        const active = this.resolveSessionActiveContext(sessionId, profileId, ownerId)
        if (!active) throw new Error('No accessible Git diff tab is open. Call current first.')
        const repo = await this.deps.resolveRepoFolder(profileId, active.senderId, active.repoId)
        if (!repo) throw new Error('The Git repository is no longer available.')
        target = { repoFolder: repo.folder, path: active.path, staged: active.staged }
      }
      const data = await this.loadWorkspace(profileId)
      const key = this.bucketKey(target.repoFolder, target.path, target.staged)
      const bucket = data.buckets[key]
      if (!bucket) throw new Error('Note not found on the current diff.')
      const before = bucket.notes.length
      this.assertRemovable(bucket.notes, request.noteId)
      if (bucket.notes.some(n => n.id === request.noteId && (n.kind || n.thread.length))) {
        throw new Error('This note has a conversation. Only the person can remove it, in the Git panel.')
      }
      bucket.notes = bucket.notes.filter(n => n.id !== request.noteId)
      if (bucket.notes.length === before) throw new Error('Note not found on the current diff.')
      if (bucket.notes.length === 0) delete data.buckets[key]
      await this.saveWorkspace(profileId, data)
      this.changed({ profileId, repoFolder: target.repoFolder, path: target.path, staged: target.staged })
      return { deleted: true, noteId: request.noteId }
    })
  }
}
