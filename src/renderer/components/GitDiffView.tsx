import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { JSX, KeyboardEvent, RefObject } from 'react'
import type { DiffNoteSide, GitDiffNote, GitLineAnchor } from '../../main/git-diff-notes.js'
import { regenerationBlocker } from '../../main/git-note-refresh.js'
import { coverChanges, type GitNotesRange } from '../../main/git-notes-review.js'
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

interface DiffCommentDraft { key: string; text: string; diff: GitDiff; scope: string; pending: 'send' | 'ask' | 'paste' | null; retry?: boolean }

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
      if (draft && !draft.pending) update({ ...draft, text, retry: false })
    },
    cancel() {
      if (!draft?.pending) update(null)
    },
    async submit(send: (text: string) => Promise<boolean>, action: 'send' | 'ask' | 'paste' = 'send') {
      if (!draft?.text.trim() || draft.pending) return
      const pending = { ...draft, pending: action }
      update(pending)
      let sent = false
      try {
        sent = await send(action === 'ask' ? pending.text.trim() : pending.text)
      } finally {
        if (draft === pending) update(sent ? null : { ...pending, pending: null, retry: action === 'ask' })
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
  onAskLine?(anchor: DiffCommentAnchor, question: string): Promise<boolean>
  askUnavailable?: string | undefined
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
  let asking: { id: string; fix: boolean } | null = null
  const questions = new Map<string, { text: string; sending: boolean; retry?: boolean }>()
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    asking: () => asking,
    question: (id: string) => questions.get(id),
    /** Open the editor of a note, to ask or to say what is wrong. The text stays when the person changes between the two. */
    toggle(id: string, fix = false) {
      asking = asking?.id === id && asking.fix === fix ? null : { id, fix }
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
          if (asking?.id === id) asking = null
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
  /** The items were read for this diff before, and stay in view while they are read again. */
  held?: boolean
  canAsk: boolean
  /** Questions can only go to the prompt box, for the person to send. */
  manual?: boolean
  /** The prompt box is offered beside sending, for a CLI whose prompt Desktop may not recognize. */
  canPaste?: boolean
  busy?: boolean
  onRetry?(noteId: string, questionId: string): void
  onReveal?(note: GitDiffNote): void
  onReattach?(note: GitDiffNote, side: DiffNoteSide, start: number, end: number): Promise<boolean>
  onRegenerate?(note: GitDiffNote): void
  verifyUnavailable?: string | undefined
  refreshUnavailable?: string | undefined
  askUnavailable?: string | undefined
  /** `fix` asks to change the code because of what `question` says. */
  onAsk(noteId: string, question: string, fix?: boolean, paste?: boolean): Promise<boolean>
  fixUnavailable?: string | undefined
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
  const shortcuts = pending === 'send' || pending === 'ask' ? 'Sending…' : pending === 'paste' ? 'Adding to prompt…'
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

function noteRangeLabel(note: GitNotesRange): string {
  const prefix = note.side === 'old' ? 'Old line' : 'Line'
  return note.startLine === note.endLine ? `${prefix} ${note.startLine}` : `${prefix}s ${note.startLine}–${note.endLine}`
}

function keepDiffFocus(element: HTMLElement | null): void {
  // The browser may drop focus to the body when the send button becomes disabled.
  if (element && (document.activeElement === document.body || element.contains(document.activeElement))) {
    element.focus({ preventScroll: true })
  }
}

type VisibleLines = ReadonlyMap<string, NumberedDiffLine>

function rangeLines(lines: VisibleLines, side: DiffNoteSide, start: number, end: number): string[] | null {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end - start >= MAX_RENDERED_LINES) return null
  const result: string[] = []
  for (let i = start; i <= end; i++) {
    const row = lines.get(side + ':' + i)
    if (!row) return null
    result.push(row.text)
  }
  return result
}

function ReattachEditor({ note, notes, lines, busy, close }: {
  note: GitDiffNote; notes: DiffNotesProps; lines: VisibleLines; busy: boolean; close(): void
}): JSX.Element {
  const [side, setSide] = useState(note.side)
  const [from, setFrom] = useState(String(note.startLine))
  const [to, setTo] = useState(String(note.endLine))
  const start = Number(from)
  const end = Number(to)
  const range = rangeLines(lines, side, start, end)
  const preview = range?.slice(0, 5).map(text => text.length > 200 ? text.slice(0, 200) + '…' : text).join('\n')
  const disabled = busy || notes.refreshing || !!notes.verifyUnavailable
  return (
    <span className="git-reattach" role="group" aria-label="Reattach conversation">
      <span className="git-reattach-range">
        <select aria-label="Target side" value={side} disabled={disabled} onChange={e => setSide(e.target.value as DiffNoteSide)}>
          <option value="new">New lines</option>
          <option value="old">Deleted lines</option>
        </select>
        <label>From <input type="number" min={1} max={1_000_000} value={from} disabled={disabled}
          onChange={e => { if (from === to) setTo(e.target.value); setFrom(e.target.value) }} /></label>
        <label>To <input type="number" min={1} max={1_000_000} value={to} disabled={disabled} onChange={e => setTo(e.target.value)} /></label>
      </span>
      <span className="git-reattach-preview" role="status">{notes.verifyUnavailable ?? (!range
        ? 'Choose consecutive lines shown in this diff.'
        : preview + (range.length > 5 ? '\n…' : ''))}</span>
      <span className="git-diff-comment-actions">
        <button type="button" disabled={disabled || !range}
          onClick={() => void notes.onReattach?.(note, side, start, end).then(ok => { if (ok) close() })}>Confirm reattachment</button>
        <button type="button" onClick={close} disabled={busy}>Cancel</button>
      </span>
    </span>
  )
}

const locationLabel = {
  outside: 'Outside this view',
  changed: 'Diff changed',
  ambiguous: 'Check location',
  unavailable: 'Location unverified',
  context: 'Code still present · staging or context changed',
  missing: 'Original range missing',
}

function PreviousExplanations({ note }: { note: GitDiffNote }): JSX.Element | null {
  const [expanded, setExpanded] = useState(false)
  if (!note.previous?.length) return null
  return (
    <span className="git-note-history">
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        Previous explanations ({note.previous.length})
      </button>
      {expanded && note.previous.map((version, i) => (
        <span key={i} className="git-diff-note-msg">
          {version.title && <strong>{version.title}</strong>}
          <span className="git-diff-note-body">{version.body}</span>
        </span>
      ))}
    </span>
  )
}

function OtherNotes({ notes, items, drafts, lines }: {
  notes: DiffNotesProps
  items: GitDiffNote[]
  drafts: ReturnType<typeof createNoteDrafts>
  lines: VisibleLines
}): JSX.Element | null {
  if (!items.length) return null
  const groups = [
    { title: 'Outside this view', items: items.filter(n => n.sourceStaged === undefined && n.location === 'outside') },
    { title: 'Check location', items: items.filter(n => n.sourceStaged === undefined && n.location !== 'outside' && n.location !== 'missing') },
    { title: 'Archive · missing code', items: items.filter(n => n.sourceStaged === undefined && n.location === 'missing') },
    { title: 'From the working tree', items: items.filter(n => n.sourceStaged === false) },
    { title: 'From staged changes', items: items.filter(n => n.sourceStaged === true) },
  ]
  return (
    <div className="git-diff-notes-unanchored" role="region" aria-label="Unanchored notes and questions">
      {groups.map(group => group.items.length > 0 && (
        <details key={group.title}>
          <summary>{group.title} ({group.items.length})</summary>
          {group.items.map(note => (
            <NoteCard key={note.id} note={note} notes={notes} drafts={drafts} lines={lines} />
          ))}
        </details>
      ))}
    </div>
  )
}

function NoteCard({ note, notes, drafts, lines }: {
  note: GitDiffNote
  notes: DiffNotesProps
  drafts: ReturnType<typeof createNoteDrafts>
  lines?: VisibleLines
}): JSX.Element {
  const card = useRef<HTMLSpanElement>(null)
  const [reattaching, setReattaching] = useState(false)
  const read = () => drafts.question(note.id)
  const draft = useSyncExternalStore(drafts.subscribe, read, read)
  const editor = useSyncExternalStore(drafts.subscribe, drafts.asking, drafts.asking)
  const asking = editor?.id === note.id
  const fixing = asking && editor.fix
  const question = draft?.text ?? ''
  const sending = draft?.sending ?? false
  const busy = sending || notes.busy || note.thread.some(message => message.sending)
  const label = note.kind === 'question' ? 'Question' : 'AI Note'
  const manual = !!notes.manual && note.kind !== 'question'
  const status = note.location ? locationLabel[note.location] : note.stale ? 'Diff changed' : undefined
  const regenerateReason = notes.verifyUnavailable ?? regenerationBlocker(note) ?? notes.refreshUnavailable
  const unavailable = lines || note.stale || note.unanchored ? 'Select a current line to ask about this code.'
    : notes.canAsk || manual ? undefined : notes.askUnavailable ?? 'Open a docked session first.'
  const fixUnavailable = unavailable ?? notes.fixUnavailable
  const blocked = fixing ? fixUnavailable : unavailable
  const hint = notes.refreshing ? 'Refreshing diff…' : blocked ??
    `Enter or ${confirmKey} to ${manual ? 'add to prompt for review in the CLI' : 'confirm and send'}`
  const onToggleAsk = (): void => drafts.toggle(note.id)
  const onToggleFix = (): void => drafts.toggle(note.id, true)
  const onClose = fixing ? onToggleFix : onToggleAsk
  const submit = (paste = false): void => {
    if (busy || notes.refreshing || blocked) return
    void drafts.submit(note.id, async (id, text) => {
      const accepted = await notes.onAsk(id, text, fixing, paste)
      if (accepted && !manual) keepDiffFocus(card.current)
      return accepted
    })
  }
  return (
    <span ref={card} data-note-id={note.id} tabIndex={-1} className={`git-diff-note${note.stale ? ' git-diff-note-stale' : ''}`} role="note" aria-label={`${label} on ${noteRangeLabel(note)}`}
      onMouseDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
      <span className="git-diff-note-head">
        <span className="git-diff-note-badge">{label}</span>
        <span className="git-diff-note-range">{noteRangeLabel(note)}</span>
        {note.title && <span className="git-diff-note-title">{note.title}</span>}
        {status && <span className="git-diff-note-stale-tag">{status}</span>}
        <span className="git-diff-note-actions">
          {note.location === 'outside' && notes.onReveal && (
            <button type="button" disabled={busy || notes.refreshing} onClick={() => notes.onReveal?.(note)}>Show in Whole file</button>
          )}
          {lines && note.location !== 'outside' && notes.onReattach && (
            <button type="button" disabled={busy || notes.refreshing || !!notes.verifyUnavailable}
              title={notes.verifyUnavailable ?? 'Attach this conversation to the lines you choose'}
              aria-expanded={reattaching} onClick={() => setReattaching(!reattaching)}>Reattach</button>
          )}
          {!lines && !note.kind && notes.onRegenerate && (
            <button type="button" disabled={busy || notes.refreshing || !!regenerateReason}
              title={regenerateReason ?? 'Ask for a new explanation and keep the previous one and all questions'}
              onClick={() => notes.onRegenerate?.(note)}>Regenerate</button>
          )}
          <button type="button" disabled={busy || notes.refreshing || !!unavailable}
            title={unavailable ?? 'Ask a follow-up question about this line'}
            onClick={onToggleAsk}>{asking && !fixing ? 'Close' : note.thread.length ? 'Ask follow-up' : 'Ask'}</button>
          <button type="button" className="git-diff-note-wrong" disabled={busy || notes.refreshing || !!fixUnavailable}
            title={fixUnavailable ?? 'Say what is wrong and ask the session to fix the code'}
            onClick={onToggleFix}>{fixing ? 'Close' : 'This is wrong'}</button>
          <button type="button" disabled={busy || notes.refreshing} title={note.kind === 'question' ? 'Remove this question and its conversation' : 'Remove this AI note and its conversation'}
            onClick={() => notes.onDeleteNote(note.id)}>Remove</button>
        </span>
      </span>
      {lines && note.quote && !note.redacted && !notes.verifyUnavailable &&
        <span className="git-note-quote" aria-label="Original code">{note.quote}</span>}
      {lines && reattaching &&
        <ReattachEditor note={note} notes={notes} lines={lines} busy={busy} close={() => setReattaching(false)} />}
      {note.body && <span className="git-diff-note-body">{note.body}</span>}
      <PreviousExplanations note={note} />
      {note.thread.length > 0 && (
        <span className="git-diff-note-thread" aria-live="polite">
          {note.thread.map(msg => (
            <span key={msg.id} className={`git-diff-note-msg git-diff-note-msg-${msg.role}`}>
              <span className="git-diff-note-msg-head">
                <span className="git-diff-note-msg-role">{msg.role === 'user' ? msg.fix ? 'You asked for a fix' : 'You' : 'AI Reply'}</span>
                {msg.role === 'user' && msg.status === 'pending' && (
                  <>
                    <span className="git-diff-note-pending">
                      {msg.sending ? 'Sending…' : msg.sessionClosed ? 'The session that got this question is closed. Remove the question and ask again.'
                        : msg.deliveryState === 'submitted' ? 'Sent — waiting for CLI reply…'
                        : msg.deliveryState === 'manual' ? 'Manual submission. Waiting for a CLI reply.'
                        : msg.diffHash ? 'Submission unconfirmed. Check the CLI prompt before retrying.' : 'Submission unconfirmed. Check the CLI prompt.'}
                    </span>
                    {!msg.sending && !msg.sessionClosed && msg.deliveryState === 'prepared' && msg.diffHash && (msg.anchorRevision ?? 0) === (note.anchorRevision ?? 0) && notes.onRetry && (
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
          <DiffEditorInput label={`${fixing ? 'Say what is wrong with' : 'Ask a question about'} ${noteRangeLabel(note)}`}
            placeholder={fixing ? 'What is wrong, and what should happen instead?' : 'Ask why this is coded this way…'}
            text={question} pending={sending ? manual ? 'paste' : 'send' : null} onEdit={text => drafts.edit(note.id, text)}
            hint={hint}
            onCancel={() => { if (!busy) onClose() }} onEnter={() => submit()} onConfirm={() => submit()} />
          <span className="git-diff-comment-actions">
            <button type="button" disabled={busy || notes.refreshing || !question.trim() || !!blocked}
              title={hint}
              onClick={() => submit()}>{sending ? 'Sending…' : manual ? 'Add to prompt' : draft?.retry ? 'Retry' : fixing ? 'Ask for a fix' : 'Confirm & Send'}</button>
            {notes.canPaste && !manual && note.kind !== 'question' && <button type="button" disabled={busy || notes.refreshing || !question.trim() || !!blocked}
              title="Put this in the CLI prompt without sending" onClick={() => submit(true)}>Add to prompt</button>}
            <button type="button" disabled={busy} onClick={onClose}>Cancel</button>
          </span>
        </span>
      )}
    </span>
  )
}

function CommentEditor({ draft, comments, anchor, existing, onSent }: {
  onSent(): void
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
  const inline = comments.onAskLine
  const reason = comments.askUnavailable ?? (!inline ? 'Open a docked session first.'
    : comments.refreshing ? 'Wait for the diff to refresh.' : !text.trim() ? 'Enter a question first.' : undefined)
  const ask = (): void => {
    if (blocked || !inline || reason) return
    void draft.submit(async question => {
      const accepted = await inline(anchor, question)
      if (accepted) onSent()
      return accepted
    }, 'ask')
  }
  // The panel offers the original CLI-only shortcut only when there is no reply helper.
  const direct = comments.onSend
  const enter = (): void => {
    if (blocked) return
    if (direct) void draft.submit(value => direct(anchor, value.trim()))
    else ask()
  }
  const hint = comments.refreshing ? 'Refreshing diff…'
    : direct ? 'Enter to send it and read the reply in the CLI'
      : inline && !comments.askUnavailable ? 'Enter to ask inline'
        : comments.sendUnavailable ?? reason ?? 'Open a session to send'
  return (
    <span className="git-diff-comment-editor">
      <DiffEditorInput label="Comment on this line" placeholder="Ask a question or suggest a change"
        text={text} pending={pending} onEdit={draft.edit} hint={`${hint} · ${confirmKey} to save`}
        onEnter={enter} onConfirm={save} onCancel={draft.cancel} />
      <span className="git-diff-comment-actions">
        <button type="button" disabled={blocked} onClick={save} title={`Save this comment (${confirmKey})`}>Save</button>
        <button type="button" className="git-diff-ask" disabled={blocked || !!reason} onClick={ask}
          title={reason ?? 'Ask the session and read the answer on this line (Enter)'}>{pending === 'ask' ? 'Sending…' : edit.retry ? 'Retry' : 'Ask'}</button>
        <button type="button" disabled={blocked || !comments.onAddToPrompt} onClick={addToPrompt}
          title={comments.promptUnavailable ?? 'Save this comment and put it in the CLI prompt without sending'}>Add to prompt</button>
        <button type="button" disabled={sending} onClick={draft.cancel} title="Discard the edit (Esc)">Cancel</button>
        {existing && <button type="button" disabled={comments.refreshing || sending} title="Remove this comment"
          onClick={() => { if (comments.onChange(key, anchor, null) !== false) draft.cancel() }}>Remove</button>}
      </span>
      {reason && !sending && reason !== hint && <span className="git-diff-ask-hint" role="status">{reason}</span>}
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

/** The rows that a note explains. The deleted lines that its new lines replace belong to it, and the other way around. */
export function noteRows(rows: readonly NumberedDiffLine[], { side, startLine, endLine }: Pick<GitDiffNote, 'side' | 'startLine' | 'endLine'>): NumberedDiffLine[] {
  const numbered = (line: number) => (row: NumberedDiffLine): boolean => (side === 'new' ? row.newLine : row.oldLine) === line
  let start = rows.findIndex(numbered(startLine))
  let end = rows.findIndex(numbered(endLine))
  if (start < 0 || end < start) return []
  // "\\ No newline at end of file" sits between the two halves of one change.
  const other = (row: NumberedDiffLine | undefined): boolean => !!row && (row.kind === (side === 'new' ? 'del' : 'add') || row.text.startsWith('\\'))
  if (side === 'new' && rows[start]!.kind === 'add') while (other(rows[start - 1])) start--
  if (side === 'old') while (other(rows[end + 1])) end++
  return rows.slice(start, end + 1)
}

function FoldedCode({ label, rows }: { label: string; rows: NumberedDiffLine[] }): JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <details className="git-reading-code" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>{label}</summary>
      {open && <pre className="git-diff-lines">
        {rows.map((row, index) => <span key={index} className={`git-diff-line git-diff-${row.kind}`}>{row.text === '' ? ' ' : row.text}{'\n'}</span>)}
      </pre>}
    </details>
  )
}

/** The notes in the order of the code, each with its code folded away. A change without an explanation keeps its place. */
function NotesReading({ root, rows, items, notes, drafts }: {
  root: RefObject<HTMLElement | null>
  rows: NumberedDiffLine[]
  items: GitDiffNote[]
  notes: DiffNotesProps
  drafts: ReturnType<typeof createNoteDrafts>
}): JSX.Element {
  const { changes, missing } = coverChanges(rows, items.filter(note => !note.kind))
  const at = ({ side, startLine }: Pick<GitDiffNote, 'side' | 'startLine'>): number =>
    rows.findIndex(row => (side === 'new' ? row.newLine : row.oldLine) === startLine)
  const blocks = [
    ...items.map(note => ({ order: at(note), id: note.id, note, range: note })),
    ...(notes.refreshing && !notes.held ? [] : missing.map(range => ({ order: at(range), id: `${range.side}:${range.startLine}`, note: null, range }))),
  ].sort((a, b) => a.order - b.order)
  return (
    <div ref={root as RefObject<HTMLDivElement | null>} className="git-reading" role="region" aria-label="Notes without the code">
      {!items.length && (!notes.refreshing || notes.held) && <p className="git-diff-notice" role="status">{changes > 0 ? 'No note explains this file yet.'
        : 'No changed lines to explain, such as for a renamed file. Turn off Notes only for the details.'}</p>}
      {blocks.map(({ id, note, range }) => note
        ? <div key={id} className="git-reading-block">
          <NoteCard note={note} notes={notes} drafts={drafts} />
          <FoldedCode label="Code" rows={noteRows(rows, range)} />
        </div>
        : <div key={id} className="git-reading-block git-reading-missing">
          <FoldedCode label={`Not explained: ${noteRangeLabel(range)}`} rows={noteRows(rows, range)} />
        </div>)}
    </div>
  )
}

export interface DiffScroll {
  position: { display: string; top: number; left: number; row: { index: number; offset: number } | null } | null
}

interface ScrollRestore {
  memory: DiffScroll
  display: string
  active: boolean
  noteLayout: 'pending' | 'ready' | 'unavailable'
}

function diffRows(pre: HTMLPreElement) {
  // Whole file wraps the same rows in a content span for change navigation.
  const first = pre.firstElementChild
  return first?.classList.contains('git-diff-content') ? first.children : pre.children
}

function firstVisibleRow(pre: HTMLPreElement) {
  if (!pre.scrollTop) return null
  const rows = diffRows(pre)
  const top = pre.getBoundingClientRect().top
  // Each row includes its notes. Find the one crossing the top without measuring the entire diff.
  let low = 0, high = rows.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (rows[mid]!.getBoundingClientRect().bottom <= top) low = mid + 1
    else high = mid
  }
  const row = rows[low]
  return row ? { index: low, offset: top - row.getBoundingClientRect().top } : null
}

function readViewport(pre: HTMLPreElement) {
  const { scrollTop, scrollLeft, scrollHeight, scrollWidth, clientHeight, clientWidth } = pre
  return { scrollTop, scrollLeft, scrollHeight, scrollWidth, clientHeight, clientWidth }
}

function useDiffScroll(root: RefObject<HTMLPreElement | null>, scroll: ScrollRestore | undefined) {
  const { memory, display, active, noteLayout } = scroll ?? {}
  const pending = useRef<{ applied?: ReturnType<typeof readViewport> } | null>(null)
  const cancel = (): void => { pending.current = null }

  useLayoutEffect(() => {
    if (!memory || !display) return
    const pre = root.current
    if (!pre || memory.position?.display !== display) memory.position = null
    if (!pre) return
    pending.current = memory.position ? {} : null
    const save = (): void => {
      if (pending.current || !pre.clientHeight || !pre.clientWidth) return
      memory.position = { display, top: pre.scrollTop, left: pre.scrollLeft, row: firstVisibleRow(pre) }
    }
    const moved = (): void => {
      // A scroll at unchanged dimensions can also come from a scrollbar drag or a programmatic jump.
      // Compare with the browser's actual (possibly clamped or rounded) offset.
      const applied = pending.current?.applied
      if (applied && pre.clientHeight === applied.clientHeight && pre.clientWidth === applied.clientWidth &&
        pre.scrollHeight === applied.scrollHeight && pre.scrollWidth === applied.scrollWidth &&
        (pre.scrollTop !== applied.scrollTop || pre.scrollLeft !== applied.scrollLeft)) cancel()
      save()
    }
    // Hiding during a pending action can remove the scroller long after it lost its layout.
    pre.addEventListener('scroll', moved)
    return () => {
      pre.removeEventListener('scroll', moved)
      save() // A same-task switch can unmount the scroller before the scroll event fires.
      cancel()
    }
  }, [root, memory, display])

  useLayoutEffect(() => {
    const pre = root.current
    const target = memory?.position
    if (!pending.current || !active || !target || !pre?.clientHeight || !pre.clientWidth) return
    // Use the pixel offset until notes load. The same diff has the same rows, but notes may have
    // appeared or disappeared above the reader while hidden. A restored editor can also take focus.
    let top = target.top
    if (noteLayout === 'ready' && target.row) {
      const rect = diffRows(pre)[target.row.index]?.getBoundingClientRect()
      if (rect) {
        // If the reader was inside a note that disappeared, keep its code line in view.
        const offset = target.row.offset < rect.height ? target.row.offset : 0
        top = pre.scrollTop + rect.top - pre.getBoundingClientRect().top + offset
      }
    }
    pre.scrollTo(target.left, top)
    pending.current = noteLayout === 'pending' ? { applied: readViewport(pre) } : null
  }, [root, memory, display, active, noteLayout])

  // React capture includes the change toolbar rendered through a portal outside the scroller.
  if (!memory) return
  return {
    onPointerDownCapture: cancel, onWheelCapture: cancel, onClickCapture: cancel,
    onKeyDownCapture: ({ key }: KeyboardEvent) => {
      if (key.startsWith('Arrow') || ['Home', 'End', 'PageUp', 'PageDown', ' ', 'Enter'].includes(key)) cancel()
    },
  }
}

export function GitDiffView({ diff, comments, notes, cursor, onCursor, navigation, scroll, notesOnly }: {
  diff: GitDiff; comments?: DiffCommentsProps; notes?: DiffNotesProps; cursor?: DiffCursor | null; onCursor?: (anchor: DiffCursor) => void
  navigation?: ChangeNavigation
  scroll?: ScrollRestore
  /** Show the notes and fold the code away. */
  notesOnly?: boolean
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
  const scrollHandlers = useDiffScroll(root, scroll)
  const { lineCount, shown } = useMemo(() => {
    const lines = diff.kind === 'text' ? diff.text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n') : []
    return { lineCount: lines.length, shown: numberDiffLines(lines.slice(0, MAX_RENDERED_LINES)) }
  }, [diff.kind, diff.text])
  const dragging = useRef<{ diff: GitDiff; x: number; y: number } | null>(null)
  const captured = useRef(false)
  useEffect(() => {
    if (!onCursor || notesOnly || !root.current) return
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
  const shownKeys = new Map<string, NumberedDiffLine>()
  if (diff.kind !== 'text') {
    const notice = <p className="git-diff-notice" role="status">{NOTICE[diff.kind] ?? 'Nothing to show.'}</p>
    if (!notes?.items.length) return notice
    return <div className="git-diff">{notice}<OtherNotes notes={notes} items={[...notes.items]} drafts={noteDrafts} lines={shownKeys} /></div>
  }
  const cutOff = lineCount > shown.length || diff.truncated
  for (const line of shown) {
    const key = diffCommentKey(line)
    if (key !== null) shownKeys.set(key, line)
  }
  const anchoredNotes = new Map<string, GitDiffNote[]>()
  const unanchoredNotes: GitDiffNote[] = []
  for (const note of notes?.items ?? []) {
    const anchorKey = `${note.side}:${note.endLine}`
    if (!note.location && !note.unanchored && !note.stale && note.sourceStaged === undefined &&
      rangeLines(shownKeys, note.side, note.startLine, note.endLine)) {
      const list = anchoredNotes.get(anchorKey) ?? []
      list.push(note)
      anchoredNotes.set(anchorKey, list)
    } else {
      unanchoredNotes.push(note)
    }
  }
  return (
    <div className="git-diff" role="region" aria-label={`Diff of ${diff.path}`} {...scrollHandlers}>
      <div className="git-diff-stats" aria-hidden={diff.added === null}>
        {diff.added !== null && <span className="git-diff-added">+{diff.added}</span>}
        {diff.deleted !== null && <span className="git-diff-deleted">−{diff.deleted}</span>}
      </div>
      {notes && notesOnly ? <NotesReading root={root} rows={shown} items={[...anchoredNotes.values()].flat()} notes={notes} drafts={noteDrafts} />
      : <DiffViewport root={root} rows={shown} navigation={navigation} truncated={cutOff}>
        {shown.map((line, index) => {
          const key = diffCommentKey(line)
          const existing = key !== null ? comments?.items.get(key) : undefined
          const lineNotes = key !== null ? anchoredNotes.get(key) : undefined
          const where = line.newLine !== null ? `line ${line.newLine}` : `old line ${line.oldLine}`
          const anchor = (): DiffCommentAnchor => ({ side: line.newLine !== null ? 'new' : 'old', line: line.newLine ?? line.oldLine ?? 0, quote: line.text, order: index, position: line.position ?? 0 })
          return (
            <span key={index} className={`git-diff-row${existing !== undefined ? ' git-diff-row-commented' : ''}${lineNotes?.length ? ' git-diff-row-noted' : ''}`}>
              <span className={`git-diff-line git-diff-${line.kind}${cursor && index >= cursor.order && index <= (cursor.block?.end ?? cursor.order) ? ' git-diff-cursor' : ''}`}
                data-line-number={line.newLine ?? line.oldLine ?? undefined}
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
                <CommentEditor draft={draft} comments={comments} anchor={anchor()} existing={existing !== undefined}
                  onSent={() => keepDiffFocus(root.current)} />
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
      </DiffViewport>}
      {notes && <OtherNotes notes={notes} items={unanchoredNotes} drafts={noteDrafts} lines={shownKeys} />}
      {cutOff && (
        <p className="git-diff-notice" role="status">
          {lineCount > shown.length ? `Showing the first ${shown.length.toLocaleString()} of ${lineCount.toLocaleString()} lines.` : 'The diff is larger than the panel reads, so it ends early.'}
          {comments ? ' Lines past this point cannot be commented on.' : ''}
        </p>
      )}
    </div>
  )
}
