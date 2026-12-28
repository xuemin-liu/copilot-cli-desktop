import type { DiffNoteSide, GitDiffNote, GitNoteRef } from './git-diff-notes.js'

export const MAX_PREVIOUS_EXPLANATIONS = 5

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
