import { useState, type JSX } from 'react'
import type { GitDiffNote, GitNoteClearSelection } from '../../main/git-diff-notes.js'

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
          title={refreshUnavailable ?? 'Explain uncovered added lines. Use Regenerate on a note to update just that explanation.'}
          onClick={onRefresh}>Refresh notes</button>
        {local.length > 0 && <button type="button" disabled={disabled} onClick={() => setConfirm(select(false))}
          title="Remove notes and questions on this side, including the archive">Clear notes and questions</button>}
        {previous.length > 0 && <button type="button" disabled={disabled} onClick={() => setConfirm(select(true))}
          title="Clear only the conversations from the other side">Clear {previousSource} notes ({previous.length})</button>}
      </>}
    </div>
  )
}
