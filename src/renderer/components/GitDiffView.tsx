import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { JSX } from 'react'
import type { GitDiffNote } from '../../main/git-diff-notes.js'
import type { GitDiffView as GitDiff } from '../../main/git-types.js'
import { diffChangeSignature, diffLineKind, MAX_RENDERED_LINES, numberDiffLines } from '../../main/git-diff-lines.js'
import type { DiffLineKind, NumberedDiffLine } from '../../main/git-diff-lines.js'

export { diffChangeSignature, diffLineKind, MAX_RENDERED_LINES, numberDiffLines }
export type { DiffLineKind, NumberedDiffLine }

export interface DiffCommentAnchor {
  side: 'new' | 'old'
  line: number
  /** The diff line as shown. */
  quote: string
  /** Index of the line in the diff as shown, to place it relative to private-key blocks. */
  order: number
  /** `NumberedDiffLine.position`, so comments can be sent in reading order whichever view they were written in. */
  position: number
}

/** The key a comment is stored under: the side and line it belongs to. Null for lines that cannot take a comment. */
export function diffCommentKey(line: NumberedDiffLine): string | null {
  if (line.newLine !== null) return `new:${line.newLine}`
  if (line.oldLine !== null) return `old:${line.oldLine}`
  return null
}

export interface DiffCommentDraft { key: string; text: string; diff: GitDiff }

export interface DiffCommentsProps {
  /** Optional, panel-owned scratch space for one unsaved edit of this file and side. */
  draft?: { current: DiffCommentDraft | null }
  /** Comment text by `diffCommentKey`. */
  items: ReadonlyMap<string, string>
  refreshing?: boolean
  /** `text` null removes the comment. Return false to keep an unaccepted draft open. */
  onChange(key: string, anchor: DiffCommentAnchor, text: string | null): boolean | void
  onAddToPrompt?(anchor: DiffCommentAnchor, text: string): Promise<boolean>
  promptUnavailable?: string | undefined
}

/** A WSL note card can unmount and remount before its original IPC call settles.
 * Keep a single submission per note and notify whichever editor is mounted now. */
export function createNoteDrafts() {
  const listeners = new Set<() => void>()
  const notify = (): void => { for (const listener of listeners) listener() }
  let asking: string | null = null
  const questions = new Map<string, { text: string; sending: boolean }>()
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    asking: () => asking,
    question: (id: string) => questions.get(id),
    toggle(id: string) {
      asking = asking === id ? null : id
      notify()
    },
    edit(id: string, text: string) {
      questions.set(id, { text, sending: questions.get(id)?.sending ?? false })
      notify()
    },
    async submit(id: string, send: DiffNotesProps['onAsk']) {
      const draft = questions.get(id)
      if (!draft?.text.trim() || draft.sending) return
      const pending = { text: draft.text, sending: true }
      questions.set(id, pending)
      notify()
      let sent = false
      try {
        sent = await send(id, pending.text.trim())
      } finally {
        const current = questions.get(id)
        if (sent && current === pending) {
          questions.delete(id)
          if (asking === id) asking = null
        } else if (current) {
          questions.set(id, { text: current.text, sending: false })
        }
        notify()
      }
    },
  }
}

export interface DiffNotesProps {
  drafts?: ReturnType<typeof createNoteDrafts>
  items: readonly GitDiffNote[]
  refreshing?: boolean
  canAsk: boolean
  askUnavailable?: string | undefined
  onAsk(noteId: string, question: string): Promise<boolean>
  onDeleteNote(noteId: string): void
  onDeleteQuestion(noteId: string, questionId: string): void
}

const NOTICE: Record<string, string> = {
  binary: 'Binary file: no text diff.',
  directory: 'Untracked folder. Its files are listed once Git sees them individually.',
  'too-large': 'This file is too large to show.',
  empty: 'No textual change.',
}

const MAX_COMMENT_INPUT = 2_000

function noteRangeLabel(note: GitDiffNote): string {
  if (note.unanchored) return 'Unanchored'
  const prefix = note.side === 'old' ? 'Old line' : 'Line'
  return note.startLine === note.endLine ? `${prefix} ${note.startLine}` : `${prefix}s ${note.startLine}–${note.endLine}`
}

function NoteCard({ note, notes, drafts }: {
  note: GitDiffNote
  notes: DiffNotesProps
  drafts: ReturnType<typeof createNoteDrafts>
}): JSX.Element {
  const read = () => drafts.question(note.id)
  const draft = useSyncExternalStore(drafts.subscribe, read, read)
  const asking = useSyncExternalStore(drafts.subscribe, drafts.asking, drafts.asking) === note.id
  const question = draft?.text ?? ''
  const sending = draft?.sending ?? false
  const onToggleAsk = (): void => drafts.toggle(note.id)
  const submit = (): void => {
    if (!notes.refreshing && notes.canAsk) void drafts.submit(note.id, notes.onAsk)
  }
  return (
    <span className={`git-diff-note${note.stale ? ' git-diff-note-stale' : ''}`} role="note" aria-label={`AI Note on ${noteRangeLabel(note)}`}
      onMouseDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
      <span className="git-diff-note-head">
        <span className="git-diff-note-badge">AI Note</span>
        <span className="git-diff-note-range">{noteRangeLabel(note)}</span>
        {note.title && <span className="git-diff-note-title">{note.title}</span>}
        {note.stale && <span className="git-diff-note-stale-tag">Diff changed</span>}
        <span className="git-diff-note-actions">
          <button type="button" disabled={notes.refreshing || !notes.canAsk}
            title={notes.canAsk ? 'Ask a follow-up question about this note' : notes.askUnavailable ?? 'Open an eligible CLI session first'}
            onClick={onToggleAsk}>{asking ? 'Close' : 'Ask'}</button>
          <button type="button" disabled={notes.refreshing} title="Remove this AI note"
            onClick={() => notes.onDeleteNote(note.id)}>Remove</button>
        </span>
      </span>
      <span className="git-diff-note-body">{note.body}</span>
      {note.thread.length > 0 && (
        <span className="git-diff-note-thread">
          {note.thread.map(msg => (
            <span key={msg.id} className={`git-diff-note-msg git-diff-note-msg-${msg.role}`}>
              <span className="git-diff-note-msg-head">
                <span className="git-diff-note-msg-role">{msg.role === 'user' ? 'You' : 'AI Reply'}</span>
                {msg.role === 'user' && msg.status === 'pending' && (
                  <>
                    <span className="git-diff-note-pending">
                      {msg.deliveryState === 'submitted' ? 'Sent — waiting for CLI reply…' : 'Pasted — press Enter in CLI to send'}
                    </span>
                    <button type="button" className="git-diff-note-remove-q" disabled={notes.refreshing}
                      title="Remove this pending question"
                      onClick={() => notes.onDeleteQuestion(note.id, msg.id)}>Remove</button>
                  </>
                )}
              </span>
              <span className="git-diff-note-msg-text">{msg.text}</span>
            </span>
          ))}
        </span>
      )}
      {asking && (
        <span className="git-diff-note-ask-form" onMouseDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
          <textarea className="git-diff-comment-input" value={question} maxLength={MAX_COMMENT_INPUT} rows={2} autoFocus
            aria-label={`Ask a question about ${noteRangeLabel(note)}`}
            placeholder="Ask why this is coded this way…"
            onChange={event => drafts.edit(note.id, event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Escape') { event.preventDefault(); onToggleAsk() }
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void submit() }
            }} />
          <span className="git-diff-comment-actions">
            <button type="button" disabled={sending || notes.refreshing || !question.trim() || !notes.canAsk}
              title={notes.canAsk ? 'Confirm and send this question to the CLI (Ctrl+Enter)' : notes.askUnavailable ?? 'Open an eligible CLI session first'}
              onClick={() => void submit()}>{sending ? 'Sending…' : 'Confirm & Send'}</button>
            <button type="button" disabled={sending} onClick={onToggleAsk}>Cancel</button>
          </span>
        </span>
      )}
    </span>
  )
}

function CommentEditor({ initial, onEdit, refreshing, onSave, onCancel, onRemove, promptUnavailable }: {
  onEdit(text: string): void
  initial: string; refreshing: boolean; onSave(text: string, addToPrompt?: boolean): void; onCancel(): void; onRemove: (() => void) | null
  promptUnavailable: string | undefined
}): JSX.Element {
  const [draft, setDraft] = useState(initial)
  return (
    <span className="git-diff-comment-editor">
      <textarea className="git-diff-comment-input" value={draft} maxLength={MAX_COMMENT_INPUT} rows={2} autoFocus
        aria-label="Comment on this line" placeholder="Ask a question or suggest a change"
        onChange={event => { setDraft(event.target.value); onEdit(event.target.value) }}
        onKeyDown={event => {
          if (event.key === 'Escape') { event.preventDefault(); onCancel() }
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); if (!refreshing) onSave(draft) }
        }} />
      <span className="git-diff-comment-actions">
        <button type="button" disabled={refreshing} onClick={() => onSave(draft)} title="Save this comment (Ctrl+Enter)">Save</button>
        <button type="button" disabled={refreshing || !draft.trim() || !!promptUnavailable} onClick={() => onSave(draft, true)}
          title={promptUnavailable ?? 'Save this comment and put it with the selected code in the CLI prompt'}>Add to prompt</button>
        <button type="button" onClick={onCancel} title="Discard the edit (Esc)">Cancel</button>
        {onRemove && <button type="button" disabled={refreshing} onClick={onRemove} title="Remove this comment">Remove</button>}
      </span>
    </span>
  )
}

/** A unified diff as plain text lines. Every line is a text node: nothing from the repository is ever parsed as markup.
 * With `comments`, each numbered line can take a comment, kept by the caller and shown under the line. */
export interface DiffCursor {
  order: number
  line: number
  side: 'old' | 'new'
  block?: { end: number; label: string }
}

export function selectedDiffRows(rows: NumberedDiffLine[], start: number, end: number): DiffCursor | null {
  if (start < 0 || end >= rows.length || start > end) return null
  while (start <= end && diffCommentKey(rows[start]!) === null) start++
  if (start > end) return null
  while (diffCommentKey(rows[end]!) === null) end--
  const first = rows[start]!
  const labels: string[] = []
  const selected = rows.slice(start, end + 1)
  for (const side of ['old', 'new'] as const) {
    const numbers = selected.map(row => row[side === 'old' ? 'oldLine' : 'newLine']).filter(n => n !== null)
    if (numbers.length) labels.push(numbers.length === 1 ? `${side} line ${numbers[0]}` : `${side} lines ${numbers[0]}–${numbers.at(-1)}`)
  }
  return { order: start, line: first.newLine ?? first.oldLine!, side: first.newLine === null ? 'old' : 'new',
    block: { end, label: labels.join(', ') } }
}

// Range endpoints are ordered even for backward drags. Compare only code text,
// excluding the gutter, comments and a next row touched at offset zero.
function selectedCursor(root: HTMLElement, range: Range, rows: NumberedDiffLine[]): DiffCursor | null {
  for (const node of [range.startContainer, range.endContainer]) {
    const element = node instanceof Element ? node : node.parentElement
    // Chromium may represent column zero as the end of the gutter button.
    // Only code spans contribute rows, so this boundary excludes the untouched row.
    if (root.contains(node) && element?.closest('.git-diff-comment, .git-diff-comment-editor, .git-diff-note, .git-diff-note-ask-form')) return null
  }
  // A drag can end beyond the panel. Only intersect code in the originating diff.
  const code = document.createRange()
  let start = -1
  let end = -1
  root.querySelectorAll('.git-diff-code').forEach((span, index) => {
    if (!range.intersectsNode(span)) return
    const text = span.firstChild!
    code.selectNodeContents(text)
    if (range.compareBoundaryPoints(Range.END_TO_START, code) >= 0 ||
        range.compareBoundaryPoints(Range.START_TO_END, code) <= 0) return
    if (start === -1) start = index
    end = index
  })
  return selectedDiffRows(rows, start, end)
}

export function GitDiffView({ diff, comments, notes, cursor, onCursor }: {
  diff: GitDiff; comments?: DiffCommentsProps; notes?: DiffNotesProps; cursor?: DiffCursor | null; onCursor?: (anchor: DiffCursor) => void
}): JSX.Element {
  const draft = comments?.draft
  const [editing, setEditing] = useState<string | null>(null)
  const editLine = (key: string | null): void => {
    if (draft) draft.current = null
    setEditing(key)
  }
  const [localDrafts] = useState(createNoteDrafts)
  const noteDrafts = notes?.drafts ?? localDrafts
  // Context lines can take comments too. Invalidate the editor on any content change,
  // leaving the scroll container mounted for the same file, side and view.
  useLayoutEffect(() => {
    const saved = draft?.current
    if (saved && saved.diff.kind === diff.kind && saved.diff.text === diff.text && saved.diff.truncated === diff.truncated) {
      setEditing(saved.key)
    } else {
      if (draft) draft.current = null
      setEditing(null)
    }
  }, [draft, diff.kind, diff.text, diff.truncated])
  const root = useRef<HTMLPreElement>(null)
  const dragging = useRef<{ diff: GitDiff; x: number; y: number } | null>(null)
  const captured = useRef(false)
  useEffect(() => {
    if (!onCursor || !root.current) return
    const release = (event: MouseEvent): void => {
      const source = dragging.current
      dragging.current = null
      if (source?.diff !== diff) return
      if (event.detail < 2 && event.clientX === source.x && event.clientY === source.y && !event.shiftKey) return
      const selection = document.getSelection()
      if (event.button !== 0 || !selection || selection.isCollapsed || !selection.rangeCount || !root.current) return
      captured.current = true
      const next = selectedCursor(root.current, selection.getRangeAt(0), shown)
      if (next) onCursor(next)
    }
    // Native text drags and focus loss can swallow mouseup. Never let a
    // later, unrelated release restore a cleared or consumed reference.
    const cancel = (): void => { dragging.current = null }
    document.addEventListener('mousedown', cancel, true)
    document.addEventListener('dragstart', cancel)
    window.addEventListener('blur', cancel)
    document.addEventListener('mouseup', release)
    return () => {
      document.removeEventListener('mousedown', cancel, true)
      document.removeEventListener('dragstart', cancel)
      window.removeEventListener('blur', cancel)
      document.removeEventListener('mouseup', release)
    }
  })
  if (diff.kind !== 'text') return <p className="git-diff-notice" role="status">{NOTICE[diff.kind] ?? 'Nothing to show.'}</p>
  const lines = diff.text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
  const shown = numberDiffLines(lines.slice(0, MAX_RENDERED_LINES))
  const cutOff = lines.length > shown.length || diff.truncated
  const shownKeys = new Set<string>()
  for (const line of shown) {
    const k = diffCommentKey(line)
    if (k !== null) shownKeys.add(k)
  }
  const anchoredNotes = new Map<string, GitDiffNote[]>()
  const unanchoredNotes: GitDiffNote[] = []
  for (const note of notes?.items ?? []) {
    const anchorKey = `${note.side}:${note.endLine}`
    if (!note.unanchored && shownKeys.has(anchorKey)) {
      const list = anchoredNotes.get(anchorKey) ?? []
      list.push(note)
      anchoredNotes.set(anchorKey, list)
    } else {
      unanchoredNotes.push(note)
    }
  }
  return (
    <div className="git-diff" role="region" aria-label={`Diff of ${diff.path}`}>
      <div className="git-diff-stats" aria-hidden={diff.added === null}>
        {diff.added !== null && <span className="git-diff-added">+{diff.added}</span>}
        {diff.deleted !== null && <span className="git-diff-deleted">−{diff.deleted}</span>}
      </div>
      <pre ref={root} className="git-diff-lines" style={{ userSelect: 'text' }}>
        {shown.map((line, index) => {
          const key = diffCommentKey(line)
          const existing = key !== null ? comments?.items.get(key) : undefined
          const lineNotes = key !== null ? anchoredNotes.get(key) : undefined
          const where = line.newLine !== null ? `line ${line.newLine}` : `old line ${line.oldLine}`
          const anchor = (): DiffCommentAnchor => ({ side: line.newLine !== null ? 'new' : 'old', line: line.newLine ?? line.oldLine ?? 0, quote: line.text, order: index, position: line.position ?? 0 })
          return (
            <span key={index} className={`git-diff-row${existing !== undefined ? ' git-diff-row-commented' : ''}${lineNotes?.length ? ' git-diff-row-noted' : ''}`}>
              <span className={`git-diff-line git-diff-${line.kind}${cursor && index >= cursor.order && index <= (cursor.block?.end ?? cursor.order) ? ' git-diff-cursor' : ''}`}
                onMouseDown={event => {
                  captured.current = false
                  if (onCursor && event.button === 0 && !(event.target as Element).closest('button, .git-diff-note, .git-diff-note-ask-form')) {
                    dragging.current = { diff, x: event.clientX, y: event.clientY }
                  }
                }}
                onClick={() => { if (key !== null && !captured.current) onCursor?.(anchor()) }}>
                {key !== null && comments && (
                  <button type="button" className="git-diff-gutter" disabled={comments.refreshing} aria-label={`Comment on ${where}`} title={existing !== undefined ? 'Edit the comment on this line' : 'Comment on this line'}
                    onClick={event => { event.stopPropagation(); editLine(editing === key ? null : key) }}>{existing !== undefined ? '✎' : '+'}</button>
                )}
                <span className="git-diff-code">{line.text === '' ? ' ' : line.text}</span>{'\n'}
              </span>
              {key !== null && comments && editing === key && (
                <CommentEditor initial={draft?.current?.key === key ? draft.current.text : existing ?? ''}
                  onEdit={text => { if (draft) draft.current = { key, text, diff } }}
                  refreshing={!!comments.refreshing} promptUnavailable={comments.onAddToPrompt ? undefined : comments.promptUnavailable ?? 'Open a session first'}
                  onSave={async (text, addToPrompt) => {
                    const location = anchor()
                    if (comments.refreshing || comments.onChange(key, location, text.trim() === '' ? null : text) === false) return
                    if (addToPrompt && !await comments.onAddToPrompt?.(location, text.trim())) return
                    if (draft?.current?.key === key && draft.current.text === text) draft.current = null
                    setEditing(current => current === key ? null : current)
                  }}
                  onCancel={() => editLine(null)}
                  onRemove={existing !== undefined ? () => { if (!comments.refreshing && comments.onChange(key, anchor(), null) !== false) editLine(null) } : null} />
              )}
              {key !== null && comments && editing !== key && existing !== undefined && (
                <span className="git-diff-comment" role="note" aria-label={`Comment on ${where}`}>
                  <span className="git-diff-comment-text">{existing}</span>
                  <button type="button" className="git-diff-comment-edit" disabled={comments.refreshing} onClick={() => editLine(key)} title="Edit this comment">Edit</button>
                </span>
              )}
              {notes && lineNotes?.map(note => (
                <NoteCard key={note.id} note={note} notes={notes} drafts={noteDrafts} />
              ))}
            </span>
          )
        })}
      </pre>
      {notes && unanchoredNotes.length > 0 && (
        <div className="git-diff-notes-unanchored" role="region" aria-label="Unanchored AI notes">
          <p className="git-diff-comments-stale" role="status">AI notes whose code lines moved or are outside the current diff view:</p>
          {unanchoredNotes.map(note => (
            <NoteCard key={note.id} note={note} notes={notes} drafts={noteDrafts} />
          ))}
        </div>
      )}
      {cutOff && (
        <p className="git-diff-notice" role="status">
          {lines.length > shown.length ? `Showing the first ${shown.length.toLocaleString()} of ${lines.length.toLocaleString()} lines.` : 'The diff is larger than the panel reads, so it ends early.'}
          {comments ? ' Lines past this point cannot be commented on.' : ''}
        </p>
      )}
    </div>
  )
}
