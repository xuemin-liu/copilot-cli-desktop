import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { diffFingerprintText } from '../../main/git-diff-lines.js'
import type { GitDiffNotesFileView, GitNoteQuestionTarget } from '../../main/git-diff-notes.js'
import { gitNotesWithheldMessage } from '../../main/git-prompt.js'
import type { GitDiffView as GitDiff } from '../../main/git-types.js'
import { errorMessage } from '../errors.js'
import type { createNoteDrafts, DiffNotesProps } from './GitDiffView.js'

/** Where a question belongs. The panel sends it and shows what became of it. */
export interface AskPlace {
  repoId: string
  path: string
  staged: boolean
  wholeFile: boolean
  diff: GitDiff
  isSame(): boolean
}

/** What the Git panel offers to the notes on a commit. */
export interface CommitNotesHost {
  folder: string
  toolTabId: string | undefined
  active: boolean
  busy: boolean
  manual: boolean
  canPaste: boolean
  drafts: ReturnType<typeof createNoteDrafts>
  targetTitle: string | undefined
  unavailable: string | undefined
  askUnavailable: string | undefined
  fixUnavailable: string | undefined
  feedback: JSX.Element | null
  onExplain(oid: string, subject: string): void
  onAsk(target: GitNoteQuestionTarget, question: string, place: AskPlace, fix?: boolean): Promise<boolean>
  onError(cause: unknown): void
  keepSubscribed<T>(action: Promise<T>): Promise<T>
}

/** How the bridge names a commit where it takes a repository. */
export const commitNotesRepo = (repoId: string, oid: string): string => `${repoId}@${oid}`

export async function displayedDiffHash(diff: GitDiff): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(diffFingerprintText(diff)))
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')
}

const NOTES_ONLY_KEY = 'git-diff-notes-only'

const notesOnlyListeners = new Set<() => void>()
/** The choice while the browser storage cannot hold it. */
let unsavedNotesOnly: boolean | null = null
const listenNotesOnly = (listener: () => void): (() => void) => {
  notesOnlyListeners.add(listener)
  // Another window changed it.
  window.addEventListener('storage', listener)
  return () => {
    notesOnlyListeners.delete(listener)
    window.removeEventListener('storage', listener)
  }
}
const readNotesOnly = (): boolean => {
  if (unsavedNotesOnly !== null) return unsavedNotesOnly
  try { return localStorage.getItem(NOTES_ONLY_KEY) === '1' } catch { return false }
}

/** Whether diffs show only their notes, with the code folded away: one choice for uncommitted changes and commits. */
export function useNotesOnly(): [boolean, (next: boolean) => void] {
  return [useSyncExternalStore(listenNotesOnly, readNotesOnly, readNotesOnly), next => {
    unsavedNotesOnly = null
    try { localStorage.setItem(NOTES_ONLY_KEY, next ? '1' : '0') } catch { unsavedNotesOnly = next }
    for (const listener of notesOnlyListeners) listener()
  }]
}

export function NotesOnlyButton({ notesOnly, onChange }: { notesOnly: boolean; onChange(next: boolean): void }): JSX.Element {
  return <button type="button" className="git-diff-notes-only" aria-pressed={notesOnly} onClick={() => onChange(!notesOnly)}
    title={notesOnly ? 'Show the code with the notes between the lines' : 'Read the notes, with the code folded under each'}>
    Notes only
  </button>
}

/** The notes on one file of a commit. A commit cannot change, so its notes never need a refresh or another place. */
export function useCommitNotes({ profileId, repoId, oid, path, diff, host }: {
  profileId: string; repoId: string; oid: string; path: string; diff: GitDiff | null; host: CommitNotesHost | undefined
}): { notes: DiffNotesProps | undefined; message: JSX.Element | null } {
  const [view, setView] = useState<GitDiffNotesFileView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState({})
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const repo = commitNotesRepo(repoId, oid)
  const enabled = !!host
  const active = !!host?.active
  const toolTabId = host?.toolTabId
  const readable = diff?.kind === 'text'
  useEffect(() => {
    if (!enabled || !diff || !readable) return
    let stale = false
    void displayedDiffHash(diff)
      .then(hash => window.copilotDesktop.gitNotesGet(profileId, repo, path, false, false, undefined, hash))
      .then(value => { if (!stale) { setView(value); setError(null) } }, (cause: unknown) => { if (!stale) setError(errorMessage(cause)) })
    return () => { stale = true }
  }, [enabled, profileId, repo, path, diff, readable, reload])
  useEffect(() => enabled ? window.copilotDesktop.onGitNotesChanged?.(event => {
    // All worktrees share the notes of a commit. The event names the folder that saved them first.
    if (event.profileId === profileId && event.commit === oid && event.path === path) setReload({})
  }) : undefined, [enabled, profileId, oid, path])
  // A question is only accepted for the diff that its Git tab shows.
  useEffect(() => {
    if (!toolTabId || !active || !readable) return
    void window.copilotDesktop.gitDiffContext?.({ profileId, toolTabId, repoId: repo, path, staged: false, wholeFile: false }).catch(() => undefined)
    return () => { void window.copilotDesktop.gitDiffContext?.(null, { profileId, toolTabId }).catch(() => undefined) }
  }, [active, readable, profileId, toolTabId, repo, path])
  const ask = useCallback((target: GitNoteQuestionTarget, question: string, fix?: boolean): Promise<boolean> => host && diff
    ? host.onAsk(target, question, { repoId: repo, path, staged: false, wholeFile: false, diff, isSame: () => mounted.current }, fix)
    : Promise.resolve(false), [host, repo, path, diff])
  if (!host || !readable) return { notes: undefined, message: null }
  const remove = (action: Promise<boolean>): void => {
    void host.keepSubscribed(action).then(changed => { if (!changed) setReload({}) }, host.onError)
  }
  const askUnavailable = host.askUnavailable ?? (view ? undefined : 'Wait for the notes to load.')
  return {
    notes: {
      drafts: host.drafts, items: view?.notes ?? [], refreshing: !view, busy: host.busy,
      canAsk: !askUnavailable, manual: host.manual, canPaste: host.canPaste, askUnavailable, fixUnavailable: host.fixUnavailable,
      onAsk: (noteId, question, fix, paste) => ask({ kind: 'note', noteId, manual: host.manual || !!paste }, question, fix),
      onRetry: (noteId, questionId) => { void ask({ kind: 'retry', noteId, questionId }, '') },
      onDeleteNote: noteId => remove(window.copilotDesktop.gitNotesDelete(profileId, repo, path, false, noteId)),
      onDeleteQuestion: (noteId, questionId) => remove(window.copilotDesktop.gitNotesDeleteQuestion(profileId, repo, path, false, noteId, questionId)),
    },
    message: <>
      {error && <p className="git-message git-message-error" role="alert">The notes could not be loaded: {error}{' '}
        <button type="button" onClick={() => { setError(null); setReload({}) }}>Try again</button></p>}
      {view?.withheldReason && <p className="git-message" role="status">{gitNotesWithheldMessage(view.withheldReason)}</p>}
      {view?.full && <p className="git-message" role="status">{view.full === 'file' ? 'This file' : 'This commit'} has reached its notes limit. Remove notes here to add more.</p>}
    </>,
  }
}
