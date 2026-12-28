import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { JSX } from 'react'
import type { GitDiffNote, GitLineAnchor } from '../../main/git-diff-notes.js'
import type { GitDiffView as GitDiff } from '../../main/git-types.js'
import { isMac } from '../platform.js'
import { diffChangeSignature, diffLineKind, MAX_RENDERED_LINES, numberDiffLines } from '../../main/git-diff-lines.js'
import type { DiffLineKind, NumberedDiffLine } from '../../main/git-diff-lines.js'
import { DiffViewport, type ChangeNavigation } from './GitDiffNavigation.js'

export { diffChangeSignature, diffLineKind, MAX_RENDERED_LINES, numberDiffLines }
export type { DiffLineKind, NumberedDiffLine }

export interface DiffCommentAnchor extends GitLineAnchor {
  /** `NumberedDiffLine.position`, so comments can be sent in reading order whichever view they were written in. */
  position: number
}

/** The key a comment is stored under: the side and line it belongs to. Null for lines that cannot take a comment. */
export function diffCommentKey(line: NumberedDiffLine): string | null {
  if (line.newLine !== null) return `new:${line.newLine}`
  if (line.oldLine !== null) return `old:${line.oldLine}`
  return null
}

interface DiffCommentDraft { key: string; text: string; diff: GitDiff; scope: string; pending: 'send' | 'paste' | null }

/** The panel owns one edit, including the interval while the terminal is confirming a paste. */
export function createCommentDraft() {
  const listeners = new Set<() => void>()
  let draft: DiffCommentDraft | null = null
  const update = (next: DiffCommentDraft | null): void => {
    draft = next
    for (const listener of listeners) listener()
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    read: () => draft,
    sending: () => !!draft?.pending,
    matches(scope: string | null, diff: GitDiff | null): boolean {
      return !!draft && draft.scope === scope && !!diff && draft.diff.kind === diff.kind
        && draft.diff.text === diff.text && draft.diff.truncated === diff.truncated
    },
    open(scope: string, diff: GitDiff, key: string, text: string) {
      if (!draft?.pending) update({ scope, diff, key, text, pending: null })
    },
    edit(text: string) {
      if (draft && !draft.pending) update({ ...draft, text })
    },
    cancel() {
      if (!draft?.pending) update(null)
    },
    async submit(send: (text: string) => Promise<boolean>, action: 'send' | 'paste' = 'send') {
      if (!draft?.text.trim() || draft.pending) return
      const pending = { ...draft, pending: action }
      update(pending)
      let sent = false
      try {
        sent = await send(pending.text)
      } finally {
        if (draft === pending) update(sent ? null : { ...pending, pending: null })
      }
    },
  }
}

/** Do not attach a draft to whatever code happens to occupy the same line number after a refresh. */
export function CommentRecovery({ draft, scope, diff }: {
  draft: ReturnType<typeof createCommentDraft>; scope: string | null; diff: GitDiff | null
}): JSX.Element | null {
  const read = () => draft.matches(scope, diff) ? null : draft.read()
  const edit = useSyncExternalStore(draft.subscribe, read, read)
  if (!edit?.text.trim()) return null
  return (
    <div className="git-diff-comment-recovery">
      <span role="status">{edit.pending ? 'Pending draft' : 'Unsent draft'} from {edit.diff.path}. The diff changed. Copy the text before starting another edit.</span>
      <textarea readOnly aria-label="Previous line draft" rows={2} value={edit.text} />
      <button type="button" disabled={!!edit.pending} onClick={draft.cancel}>Dismiss</button>
    </div>
  )
}

export interface DiffCommentsProps {
  draft?: ReturnType<typeof createCommentDraft>
  scope?: string
  /** Comment text by `diffCommentKey`. */
  items: ReadonlyMap<string, string>
  refreshing?: boolean
  /** `text` null removes the comment. Return false to keep an unaccepted draft open. */
  onChange(key: string, anchor: DiffCommentAnchor, text: string | null): boolean | void
  onAddToPrompt?(anchor: DiffCommentAnchor, text: string): Promise<boolean>
  onSend?(anchor: DiffCommentAnchor, text: string): Promise<boolean>
  sendUnavailable?: string | undefined
  promptUnavailable?: string | undefined
}

/** A note card can unmount and remount before its original IPC call settles.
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
  manualOnly?: boolean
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
const confirmKey = isMac ? 'Cmd+Enter' : 'Ctrl+Enter'

function DiffEditorInput({ label, placeholder, text, hint, pending, onEdit, onEnter, onConfirm, onCancel }: {
  label: string; placeholder: string; text: string; hint: string; pending: DiffCommentDraft['pending']
  onEdit(text: string): void; onEnter(): void; onConfirm(): void; onCancel(): void
}): JSX.Element {
  const id = useId()
  const shortcuts = pending === 'send' ? 'Sending…' : pending === 'paste' ? 'Adding to prompt…'
    : `${hint} · Shift+Enter or Alt+Enter for a new line · Esc to cancel`
  return (
    <>
      <textarea className="git-diff-comment-input" value={text} maxLength={MAX_COMMENT_INPUT} rows={2} autoFocus
        aria-label={label} aria-describedby={id} title={shortcuts} placeholder={placeholder} readOnly={!!pending}
        onChange={event => onEdit(event.target.value)}
        onKeyDown={event => {
          if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
          if (event.key !== 'Enter' && event.key !== 'Escape') return
          event.stopPropagation()
          const confirm = event.ctrlKey || event.metaKey
          // Native Shift+Enter preserves Chromium's selection, length limit and undo history.
          if (event.key === 'Enter' && event.shiftKey && !event.altKey && !confirm && !event.repeat && !pending) return
          event.preventDefault()
          if (pending || event.repeat) return
          if (event.key === 'Escape') { onCancel(); return }
          if (event.altKey || event.shiftKey) {
            if (confirm) return
            const input = event.currentTarget
            if (input.value.length - (input.selectionEnd - input.selectionStart) >= MAX_COMMENT_INPUT) return
            // Chromium's editing command preserves undo and fires the same input event as typing.
            if (!document.execCommand('insertText', false, '\n')) {
              input.setRangeText('\n', input.selectionStart, input.selectionEnd, 'end')
              onEdit(input.value)
            }
            return
          }
          if (!text.trim()) return
          if (confirm) onConfirm()
          else onEnter()
        }} />
      <span className="git-diff-shortcuts" id={id}>{shortcuts}</span>
    </>
  )
}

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
  const hint = notes.refreshing ? 'Refreshing diff…' : !notes.canAsk ? notes.askUnavailable ?? 'Open an eligible CLI session first'
    : `Enter or ${confirmKey} to ${notes.manualOnly ? 'paste for review in the CLI' : 'confirm and send'}`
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
          <button type="button" disabled={sending || notes.refreshing || !notes.canAsk}
            title={notes.canAsk ? 'Ask a follow-up question about this note' : notes.askUnavailable ?? 'Open an eligible CLI session first'}
            onClick={onToggleAsk}>{asking ? 'Close' : 'Ask'}</button>
          <button type="button" disabled={sending || notes.refreshing} title="Remove this AI note"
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
                      {msg.deliveryState === 'submitted' ? 'Sent — waiting for CLI reply…'
                        : sending && msg === note.thread.at(-1) ? 'Preparing question…' : 'Pasted — press Enter in CLI to send'}
                    </span>
                    <button type="button" className="git-diff-note-remove-q" disabled={sending || notes.refreshing}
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
          <DiffEditorInput label={`Ask a question about ${noteRangeLabel(note)}`} placeholder="Ask why this is coded this way…"
            text={question} pending={sending ? notes.manualOnly ? 'paste' : 'send' : null} onEdit={text => drafts.edit(note.id, text)}
            hint={hint}
            onCancel={onToggleAsk} onEnter={submit} onConfirm={submit} />
          <span className="git-diff-comment-actions">
            <button type="button" disabled={sending || notes.refreshing || !question.trim() || !notes.canAsk}
              title={hint}
              onClick={() => void submit()}>{sending ? 'Sending…' : 'Confirm & Send'}</button>
            <button type="button" disabled={sending} onClick={onToggleAsk}>Cancel</button>
          </span>
        </span>
      )}
    </span>
  )
}

function CommentEditor({ draft, comments, anchor, existing }: {
  draft: ReturnType<typeof createCommentDraft>; comments: DiffCommentsProps; anchor: DiffCommentAnchor; existing: boolean
}): JSX.Element | null {
  const edit = useSyncExternalStore(draft.subscribe, draft.read, draft.read)
  if (!edit) return null
  const { text, key, pending } = edit
  const sending = !!pending
  const blocked = comments.refreshing || sending || !text.trim()
  const save = (): void => {
    if (!blocked && comments.onChange(key, anchor, text) !== false) draft.cancel()
  }
  const addToPrompt = (): void => {
    const add = comments.onAddToPrompt
    if (!blocked && add) void draft.submit(async value => comments.onChange(key, anchor, value) !== false && add(anchor, value.trim()), 'paste')
  }
  const send = (): void => {
    const ask = comments.onSend
    if (!blocked && ask) void draft.submit(value => ask(anchor, value.trim()))
  }
  const hint = comments.refreshing ? 'Refreshing diff…' : comments.onSend ? 'Enter to send to Copilot' : comments.sendUnavailable ?? 'Open a Copilot session to send'
  return (
    <span className="git-diff-comment-editor">
      <DiffEditorInput label="Comment on this line" placeholder="Ask a question or suggest a change"
        text={text} pending={pending} onEdit={draft.edit} hint={`${hint} · ${confirmKey} to save`}
        onEnter={send} onConfirm={save} onCancel={draft.cancel} />
      <span className="git-diff-comment-actions">
        <button type="button" disabled={blocked} onClick={save} title={`Save this comment (${confirmKey})`}>Save</button>
        <button type="button" disabled={blocked || !comments.onAddToPrompt} onClick={addToPrompt}
          title={comments.promptUnavailable ?? 'Save this comment and put it in the CLI prompt without sending'}>Add to prompt</button>
        <button type="button" disabled={sending} onClick={draft.cancel} title="Discard the edit (Esc)">Cancel</button>
        {existing && <button type="button" disabled={comments.refreshing || sending} title="Remove this comment"
          onClick={() => { if (comments.onChange(key, anchor, null) !== false) draft.cancel() }}>Remove</button>}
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

export function GitDiffView({ diff, comments, notes, cursor, onCursor, navigation }: {
  diff: GitDiff; comments?: DiffCommentsProps; notes?: DiffNotesProps; cursor?: DiffCursor | null; onCursor?: (anchor: DiffCursor) => void
  navigation?: ChangeNavigation
}): JSX.Element {
  const [localDraft] = useState(createCommentDraft)
  const draft = comments?.draft ?? localDraft
  const scope = comments?.scope ?? diff.path
  const readKey = () => draft.matches(scope, diff) ? draft.read()?.key : null
  const editing = useSyncExternalStore(draft.subscribe, readKey, readKey)
  const sending = useSyncExternalStore(draft.subscribe, draft.sending, draft.sending)
  const editLine = (key: string): void => {
    if (editing === key) draft.cancel()
    else draft.open(scope, diff, key, comments?.items.get(key) ?? '')
  }
  const [localDrafts] = useState(createNoteDrafts)
  const noteDrafts = notes?.drafts ?? localDrafts
  const root = useRef<HTMLPreElement>(null)
  const { lineCount, shown } = useMemo(() => {
    const lines = diff.kind === 'text' ? diff.text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n') : []
    return { lineCount: lines.length, shown: numberDiffLines(lines.slice(0, MAX_RENDERED_LINES)) }
  }, [diff.kind, diff.text])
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
  const cutOff = lineCount > shown.length || diff.truncated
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
      <DiffViewport root={root} rows={shown} navigation={navigation} truncated={cutOff}>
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
                  <button type="button" className="git-diff-gutter" disabled={comments.refreshing || sending} aria-label={`Comment on ${where}`} title={existing !== undefined ? 'Edit the comment on this line' : 'Comment on this line'}
                    onClick={event => { event.stopPropagation(); editLine(key) }}>{existing !== undefined ? '✎' : '+'}</button>
                )}
                <span className="git-diff-code">{line.text === '' ? ' ' : line.text}</span>{'\n'}
              </span>
              {key !== null && comments && editing === key && (
                <CommentEditor draft={draft} comments={comments} anchor={anchor()} existing={existing !== undefined} />
              )}
              {key !== null && comments && editing !== key && existing !== undefined && (
                <span className="git-diff-comment" role="note" aria-label={`Comment on ${where}`}>
                  <span className="git-diff-comment-text">{existing}</span>
                  <button type="button" className="git-diff-comment-edit" disabled={comments.refreshing || sending} onClick={() => editLine(key)} title="Edit this comment">Edit</button>
                </span>
              )}
              {notes && lineNotes?.map(note => (
                <NoteCard key={note.id} note={note} notes={notes} drafts={noteDrafts} />
              ))}
            </span>
          )
        })}
      </DiffViewport>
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
          {lineCount > shown.length ? `Showing the first ${shown.length.toLocaleString()} of ${lineCount.toLocaleString()} lines.` : 'The diff is larger than the panel reads, so it ends early.'}
          {comments ? ' Lines past this point cannot be commented on.' : ''}
        </p>
      )}
    </div>
  )
}
