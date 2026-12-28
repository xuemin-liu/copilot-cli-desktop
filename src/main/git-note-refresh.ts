import type { DiffNoteSide, GitDiffNote, GitNoteRef } from './git-diff-notes.js'

export const MAX_PREVIOUS_EXPLANATIONS = 5

/** What every explanation says. Its reader decides from the notes whether the change is right, without reading the code. */
export const NOTE_CONTENT = 'Write for a person who does not read the code. In plain words and short sentences, say what behaves differently now, '
  + 'what could break or who is affected, and how it was checked: name the test or command that was run in this session and its result, or write "Not tested". '
  + 'Never claim a check that was not run, and do not run any just for the note. Start the title with the effect, not with a function or variable name.'

export type GitNoteRefresh = { mode: 'uncovered' } | ({ mode: 'regenerate' } & GitNoteRef)
export type GitNoteRefreshRequest = GitNoteRefresh & { diffHash: string }
export type GitNoteRefreshScope = { contextId: string } & ({ mode: 'uncovered' } |
  { mode: 'regenerate'; noteId: string; side: DiffNoteSide; startLine: number; endLine: number })

export interface PreviousExplanation {
  title?: string | undefined
  body: string
  savedAt: string
}

/** Main enforces the same limits that the panel explains. */
export function regenerationBlocker(note: GitDiffNote): string | undefined {
  if (note.kind === 'question') return 'This thread has no AI explanation to regenerate.'
  if (note.stale || note.unanchored || note.location || note.sourceStaged !== undefined) return 'Reattach this note to the current code first.'
  if (note.redacted) return 'The code for this note is withheld.'
  if (note.thread.some(m => m.sending || m.status === 'pending')) return 'Wait for the pending question to be answered or remove it first.'
  if ((note.previous?.length ?? 0) >= MAX_PREVIOUS_EXPLANATIONS) return 'This note already has five previous explanations. They will be kept.'
  return undefined
}
