import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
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

interface DiffCommentDraft { key: string; text: string; diff: GitDiff; sending?: boolean; retry?: boolean }

export interface DiffCommentsProps {
  /** Comment text by `diffCommentKey`. */
  items: ReadonlyMap<string, string>
  refreshing?: boolean
  /** `text` null removes the comment. Return false to keep an unaccepted draft open. */
  onChange(key: string, anchor: DiffCommentAnchor, text: string | null): boolean | void
  onAskLine?(anchor: DiffCommentAnchor, question: string): Promise<boolean>
  askUnavailable?: string | undefined
  onAddToPrompt?(anchor: DiffCommentAnchor, text: string): Promise<boolean>
  promptUnavailable?: string | undefined
}

/** A line editor or note card can unmount before its original IPC call settles.
 * Keep a single submission per note and notify whichever editor is mounted now. */
export function createNoteDrafts() {
  const listeners = new Set<() => void>()
  const notify = (): void => { for (const listener of listeners) listener() }
  let comment: DiffCommentDraft | null = null
  let asking: string | null = null
  const questions = new Map<string, { text: string; sending: boolean; retry?: boolean }>()
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    comment: () => comment,
    editing: () => comment?.key ?? null,
    editLine(value: DiffCommentDraft | null) {
      if (comment?.sending) return
      comment = value
      notify()
    },
    async askLine(send: (question: string) => Promise<boolean>) {
      if (!comment?.text.trim() || comment.sending) return
      const pending = { ...comment, sending: true }
      comment = pending
      notify()
      let accepted = false
      try {
        accepted = await send(pending.text.trim())
      } finally {
        if (comment === pending) comment = accepted ? null : { ...pending, sending: false, retry: true }
        notify()
      }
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
          questions.set(id, { text: current.text, sending: false, ...(!sent && current === pending && { retry: true }) })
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
  manual?: boolean
  busy?: boolean
  onRetry?(noteId: string, questionId: string): void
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

function keepDiffFocus(element: HTMLElement | null): void {
  // The browser may drop focus to the body when the send button becomes disabled.
  if (element && (document.activeElement === document.body || element.contains(document.activeElement))) {
    element.focus({ preventScroll: true })
  }
}

function NoteCard({ note, notes, drafts }: {
  note: GitDiffNote
  notes: DiffNotesProps
  drafts: ReturnType<typeof createNoteDrafts>
}): JSX.Element {
  const card = useRef<HTMLSpanElement>(null)
  const read = () => drafts.question(note.id)
  const draft = useSyncExternalStore(drafts.subscribe, read, read)
  const asking = useSyncExternalStore(drafts.subscribe, drafts.asking, drafts.asking) === note.id
  const question = draft?.text ?? ''
  const sending = draft?.sending ?? false
  const busy = sending || notes.busy || note.thread.some(message => message.sending)
  const label = note.kind === 'question' ? 'Question' : 'AI Note'
  const manual = !!notes.manual && note.kind !== 'question'
  const unavailable = note.stale || note.unanchored ? 'Select a current line to ask about this code.'
    : notes.canAsk || manual ? undefined : notes.askUnavailable ?? 'Open a docked Copilot session first.'
  const onToggleAsk = (): void => drafts.toggle(note.id)
  const submit = (): void => {
    if (busy || notes.refreshing || unavailable) return
    void drafts.submit(note.id, async (id, text) => {
      const accepted = await notes.onAsk(id, text)
      if (accepted && !manual) keepDiffFocus(card.current)
      return accepted
    })
  }
  return (
    <span ref={card} tabIndex={-1} className={`git-diff-note${note.stale ? ' git-diff-note-stale' : ''}`} role="note" aria-label={`${label} on ${noteRangeLabel(note)}`}
      onMouseDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
      <span className="git-diff-note-head">
        <span className="git-diff-note-badge">{label}</span>
        <span className="git-diff-note-range">{noteRangeLabel(note)}</span>
        {note.title && <span className="git-diff-note-title">{note.title}</span>}
        {note.stale && <span className="git-diff-note-stale-tag">Diff changed</span>}
        <span className="git-diff-note-actions">
          <button type="button" disabled={busy || notes.refreshing || !!unavailable}
            title={unavailable ?? 'Ask a follow-up question about this line'}
            onClick={onToggleAsk}>{asking ? 'Close' : note.thread.length ? 'Ask follow-up' : 'Ask'}</button>
          <button type="button" disabled={busy || notes.refreshing} title={note.kind === 'question' ? 'Remove this question and its conversation' : 'Remove this AI note and its conversation'}
            onClick={() => notes.onDeleteNote(note.id)}>Remove</button>
        </span>
      </span>
      {note.body && <span className="git-diff-note-body">{note.body}</span>}
      {note.thread.length > 0 && (
        <span className="git-diff-note-thread" aria-live="polite">
          {note.thread.map(msg => (
            <span key={msg.id} className={`git-diff-note-msg git-diff-note-msg-${msg.role}`}>
              <span className="git-diff-note-msg-head">
                <span className="git-diff-note-msg-role">{msg.role === 'user' ? 'You' : 'AI Reply'}</span>
                {msg.role === 'user' && msg.status === 'pending' && (
                  <>
                    <span className="git-diff-note-pending">
                      {msg.sending ? 'Sending…' : msg.deliveryState === 'submitted' ? 'Sent — waiting for CLI reply…'
                        : msg.deliveryState === 'manual' ? 'Manual submission. Waiting for a CLI reply.'
                        : msg.diffHash ? 'Submission unconfirmed. Check the CLI prompt before retrying.' : 'Submission unconfirmed. Check the CLI prompt.'}
                    </span>
                    {!msg.sending && msg.deliveryState === 'prepared' && msg.diffHash && notes.onRetry && (
                      <button type="button" className="git-diff-note-retry" disabled={busy || notes.refreshing || !notes.canAsk || !!unavailable}
                        title={unavailable ?? notes.askUnavailable ?? 'Retry this question once the original prompt is empty'}
                        onClick={() => notes.onRetry?.(note.id, msg.id)}>Retry</button>
                    )}
                    <button type="button" className="git-diff-note-remove-q" disabled={busy || notes.refreshing}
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
          <textarea className="git-diff-comment-input" value={question} readOnly={sending} maxLength={MAX_COMMENT_INPUT} rows={2} autoFocus
            aria-label={`Ask a question about ${noteRangeLabel(note)}`}
            placeholder="Ask why this is coded this way…"
            onChange={event => drafts.edit(note.id, event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Escape' && !busy) { event.preventDefault(); onToggleAsk() }
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void submit() }
            }} />
          <span className="git-diff-comment-actions">
            <button type="button" disabled={busy || notes.refreshing || !question.trim() || !!unavailable}
              title={unavailable ?? (manual ? 'Add this question to the CLI prompt' : 'Confirm and send this question to Copilot (Ctrl+Enter)')}
              onClick={submit}>{sending ? 'Sending…' : manual ? 'Add to prompt' : draft?.retry ? 'Retry' : 'Confirm & Send'}</button>
            <button type="button" disabled={busy} onClick={onToggleAsk}>Cancel</button>
          </span>
        </span>
      )}
    </span>
  )
}

function CommentEditor({ drafts, onAsk, askUnavailable, refreshing, onSave, onCancel, onRemove, promptUnavailable }: {
  drafts: ReturnType<typeof createNoteDrafts>
  onAsk: (question: string) => Promise<boolean>
  askUnavailable: string | undefined
  refreshing: boolean
  onSave(text: string, addToPrompt?: boolean): void
  onCancel(): void
  onRemove: (() => void) | null
  promptUnavailable: string | undefined
}): JSX.Element | null {
  const draft = useSyncExternalStore(drafts.subscribe, drafts.comment, drafts.comment)
  if (!draft) return null
  const disabled = refreshing || draft.sending
  const reason = askUnavailable ?? (refreshing ? 'Wait for the diff to refresh.' : !draft.text.trim() ? 'Enter a question first.' : undefined)
  return (
    <span className="git-diff-comment-editor">
      <textarea className="git-diff-comment-input" value={draft.text} maxLength={MAX_COMMENT_INPUT} rows={2} autoFocus readOnly={draft.sending}
        aria-label="Comment on this line" placeholder="Ask a question or suggest a change"
        onChange={event => drafts.editLine({ ...draft, text: event.target.value, retry: false })}
        onKeyDown={event => {
          if (event.key === 'Escape' && !draft.sending) { event.preventDefault(); onCancel() }
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); if (!disabled) onSave(draft.text) }
        }} />
      <span className="git-diff-comment-actions">
        <button type="button" disabled={disabled} onClick={() => onSave(draft.text)} title="Save this comment (Ctrl+Enter)">Save</button>
        <button type="button" className="git-diff-ask" disabled={disabled || !!reason} onClick={() => void drafts.askLine(onAsk)}
          title={reason ?? 'Ask Copilot and read the answer on this line'}>{draft.sending ? 'Sending…' : draft.retry ? 'Retry' : 'Ask'}</button>
        <button type="button" disabled={disabled || !draft.text.trim() || !!promptUnavailable} onClick={() => onSave(draft.text, true)}
          title={promptUnavailable ?? 'Save this comment and put it with the selected code in the CLI prompt'}>Add to prompt</button>
        <button type="button" disabled={draft.sending} onClick={onCancel} title="Discard the edit (Esc)">Cancel</button>
        {onRemove && <button type="button" disabled={disabled} onClick={onRemove} title="Remove this comment">Remove</button>}
      </span>
      {reason && !draft.sending && <span className="git-diff-ask-hint" role="status">{reason}</span>}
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
  const [localDrafts] = useState(createNoteDrafts)
  const noteDrafts = notes?.drafts ?? localDrafts
  const editingKey = useSyncExternalStore(noteDrafts.subscribe, noteDrafts.editing, noteDrafts.editing)
  const draft = noteDrafts.comment()
  const changed = draft && (draft.diff.kind !== diff.kind || draft.diff.text !== diff.text || draft.diff.truncated !== diff.truncated)
  const editing = changed ? null : editingKey
  const recovered = changed && draft.text && (
    <div className="git-diff-recovered" role="status">
      The diff changed. Copy your draft before selecting a new line.
      <textarea readOnly aria-label="Draft from the previous diff" value={draft.text} />
      <button type="button" disabled={draft.sending} onClick={() => noteDrafts.editLine(null)}>Discard draft</button>
    </div>
  )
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
  if (diff.kind !== 'text') return <>{recovered}<p className="git-diff-notice" role="status">{NOTICE[diff.kind] ?? 'Nothing to show.'}</p></>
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
      {recovered}
      <pre ref={root} tabIndex={-1} className="git-diff-lines" style={{ userSelect: 'text' }}>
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
                  <button type="button" className="git-diff-gutter" disabled={comments.refreshing || draft?.sending} aria-label={`Comment on ${where}`} title={existing !== undefined ? 'Edit the comment on this line' : 'Comment on this line'}
                    onClick={event => { event.stopPropagation(); noteDrafts.editLine(editing === key ? null : { key, text: existing ?? '', diff }) }}>{existing !== undefined ? '✎' : '+'}</button>
                )}
                <span className="git-diff-code">{line.text === '' ? ' ' : line.text}</span>{'\n'}
              </span>
              {key !== null && comments && editing === key && (
                <CommentEditor drafts={noteDrafts}
                  askUnavailable={comments.onAskLine ? comments.askUnavailable : comments.askUnavailable ?? 'Open a docked Copilot session first.'}
                  onAsk={async question => {
                    const accepted = await comments.onAskLine?.(anchor(), question)
                    if (accepted) keepDiffFocus(root.current)
                    return !!accepted
                  }}
                  refreshing={!!comments.refreshing} promptUnavailable={comments.onAddToPrompt ? undefined : comments.promptUnavailable ?? 'Open a session first'}
                  onSave={async (text, addToPrompt) => {
                    const location = anchor()
                    if (comments.refreshing || comments.onChange(key, location, text.trim() === '' ? null : text) === false) return
                    if (addToPrompt && !await comments.onAddToPrompt?.(location, text.trim())) return
                    const current = noteDrafts.comment()
                    if (current?.key === key && current.text === text) noteDrafts.editLine(null)
                  }}
                  onCancel={() => noteDrafts.editLine(null)}
                  onRemove={existing !== undefined ? () => { if (!comments.refreshing && comments.onChange(key, anchor(), null) !== false) noteDrafts.editLine(null) } : null} />
              )}
              {key !== null && comments && editing !== key && existing !== undefined && (
                <span className="git-diff-comment" role="note" aria-label={`Comment on ${where}`}>
                  <span className="git-diff-comment-text">{existing}</span>
                  <button type="button" className="git-diff-comment-edit" disabled={comments.refreshing || draft?.sending} onClick={() => noteDrafts.editLine({ key, text: existing, diff })} title="Edit this comment">Edit</button>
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
        <div className="git-diff-notes-unanchored" role="region" aria-label="Unanchored notes and questions">
          <p className="git-diff-comments-stale" role="status">These notes and questions refer to lines that moved or are outside the current diff.</p>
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
