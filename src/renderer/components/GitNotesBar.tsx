import { useEffect, useState, type JSX } from 'react'
import type { GitDiffNote, GitNoteClearSelection, GitNoteConversations } from '../../main/git-diff-notes.js'

/** A reply changes the conversation, not the view used to classify its location. */
export function mergeNoteThreads(previous: GitDiffNote[], updated: GitDiffNote[]): GitDiffNote[] {
  const byId = new Map(previous.map(note => [note.id, note]))
  const current = updated.map(note => {
    const old = byId.get(note.id)
    byId.delete(note.id)
    if (!old || old.sourceStaged !== undefined || old.anchorRevision !== note.anchorRevision ||
      old.startLine !== note.startLine || old.endLine !== note.endLine || old.side !== note.side ||
      old.stale !== note.stale || old.unanchored !== note.unanchored) return note
    return { ...note, location: old.location }
  })
  return [...current, ...[...byId.values()].filter(note => note.sourceStaged !== undefined)]
}

/** At the limit only the person can make room. Show each conversation before it goes, also of files that are gone. */
export function GitNotesLimit({ profileId, full, onCleared, onError }: { profileId: string; full: 'file' | 'workspace'; onCleared(): void; onError(cause: unknown): void }): JSX.Element {
  const [files, setFiles] = useState<GitNoteConversations[] | null>(null)
  const [confirm, setConfirm] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const read = async (): Promise<void> => setFiles(await window.copilotDesktop.gitNotesConversations(profileId))
  // Another workspace has other conversations.
  useEffect(() => { setFiles(null); setConfirm(null) }, [profileId])
  const run = (work: () => Promise<void>): void => {
    setBusy(true)
    void work().catch(onError).finally(() => setBusy(false))
  }
  if (full === 'file') return <p className="git-message" role="status">This file has reached its notes limit. Remove notes here to add more.</p>
  return (
    <div className="git-notes-limit">
      <p className="git-message" role="status">No more notes fit: only notes with a conversation are left in the other files, and those are never removed for you.{' '}
        <button type="button" disabled={busy} onClick={() => files ? setFiles(null) : run(read)}>{files ? 'Hide conversations' : 'Review conversations'}</button>
      </p>
      {files?.map(file => {
        const key = JSON.stringify([file.repoFolder, file.path, file.staged])
        const clear = async (): Promise<void> => {
          setConfirm(null)
          try {
            await window.copilotDesktop.gitNotesClearConversations(profileId, file.repoFolder, file.path, file.staged,
              file.notes.map(note => ({ noteId: note.id, revision: note.revision ?? 0 })))
            // There is room again, so this message may have to go.
            onCleared()
          } finally { await read() }
        }
        return (
          <details key={key}>
            <summary title={file.repoFolder}>{file.path} ({file.notes.length}{file.staged ? ', staged' : ''})</summary>
            {file.notes.map(note => <div key={note.id} className="git-notes-limit-note">
              {note.title && <strong>{note.title}</strong>}
              {note.thread.map(message => <p key={message.id}>{message.role === 'user' ? 'You' : 'AI reply'}: {message.text}</p>)}
            </div>)}
            {confirm === key ? <>
              <button type="button" disabled={busy} onClick={() => run(clear)}>Confirm clear</button>
              <button type="button" onClick={() => setConfirm(null)}>Cancel</button>
            </> : <button type="button" disabled={busy} onClick={() => setConfirm(key)}>Clear these conversations</button>}
          </details>
        )
      })}
    </div>
  )
}

export function GitNotesBar({ items, disabled, refreshUnavailable, onRefresh, onClear }: {
  items: GitDiffNote[]
  disabled: boolean
  refreshUnavailable?: string | undefined
  onRefresh(): void
  onClear(selection: GitNoteClearSelection): void
}): JSX.Element {
  const [confirm, setConfirm] = useState<GitNoteClearSelection | null>(null)
  const local = items.filter(note => note.sourceStaged === undefined)
  const previous = items.filter(note => note.sourceStaged !== undefined)
  const previousSource = previous[0]?.sourceStaged ? 'staged' : 'working tree'
  const select = (leftovers: boolean): GitNoteClearSelection => ({
    leftovers, notes: (leftovers ? previous : local).map(n => ({ noteId: n.id, revision: n.revision ?? 0 })),
  })
  const confirming = confirm && JSON.stringify(confirm) === JSON.stringify(select(confirm.leftovers))
  return (
    <div className="git-diff-notes-bar">
      {confirming && confirm ? <>
        <span role="status">Clear {confirm.notes.length} {confirm.leftovers ? previousSource : 'current'} {confirm.notes.length === 1 ? 'thread' : 'threads'}, including hidden notes and history?</span>
        <button type="button" disabled={disabled} onClick={() => { setConfirm(null); onClear(confirm) }}>Confirm clear</button>
        <button type="button" onClick={() => setConfirm(null)}>Cancel</button>
      </> : <>
        <span className="git-diff-notes-count">{items.length} {items.some(n => n.kind === 'question') ? 'thread' : 'AI note'}{items.length === 1 ? '' : 's'}</span>
        <button type="button" disabled={disabled || !!refreshUnavailable} className="git-refresh-notes"
          title={refreshUnavailable ?? 'Explain uncovered added or deleted lines. Use Regenerate on a note to update just that explanation.'}
          onClick={onRefresh}>Refresh notes</button>
        {local.length > 0 && <button type="button" disabled={disabled} onClick={() => setConfirm(select(false))}
          title="Remove notes and questions on this side, including the archive">Clear notes and questions</button>}
        {previous.length > 0 && <button type="button" disabled={disabled} onClick={() => setConfirm(select(true))}
          title="Clear only the conversations from the other side">Clear {previousSource} notes ({previous.length})</button>}
      </>}
    </div>
  )
}
