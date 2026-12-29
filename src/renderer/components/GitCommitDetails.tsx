import { useContext, useEffect, useMemo, useState } from 'react'
import type { JSX } from 'react'
import type { GitCommitDetails, GitDiffView as GitDiff, GitLogEntry } from '../../main/git-types.js'
import { errorMessage } from '../errors.js'
import { GitRequestContext } from '../git-request.js'
import { commitNotesRepo, NotesOnlyButton, useCommitNotes, useNotesOnly, type CommitNotesHost } from './GitCommitNotes.js'
import { GitDiffView } from './GitDiffView.js'
import { GitNotesOverview } from './GitNotesOverview.js'

type ChangedFile = GitCommitDetails['files'][number]
interface CommitProps { profileId: string; repoId: string; entry: GitLogEntry; notes?: CommitNotesHost | undefined }

function CommitPatch({ profileId, repoId, entry, file, notes: host }: CommitProps & { file: ChangedFile }): JSX.Element {
  const { readSucceeded, reportError } = useContext(GitRequestContext)
  const [patch, setPatch] = useState<{ text: string; truncated: boolean } | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let stale = false
    if (!file.binary) window.copilotDesktop.gitCommitDiff(profileId, repoId, entry.hash, file.path)
      .then(value => { if (!stale && readSucceeded()) setPatch(value) })
      .catch((cause: unknown) => { if (!stale && !reportError(cause)) setError(errorMessage(cause)) })
    return () => { stale = true }
  }, [profileId, repoId, entry.hash, file, readSucceeded, reportError])
  const diff = useMemo((): GitDiff | null => !patch && !file.binary ? null : {
    entryId: entry.hash, path: file.path, kind: file.binary ? 'binary' : patch?.text ? 'text' : 'empty',
    text: patch?.text ?? '', truncated: patch?.truncated ?? false, added: file.added, deleted: file.deleted,
  }, [patch, file, entry.hash])
  const { notes, message } = useCommitNotes({ profileId, repoId, oid: entry.hash, path: file.path, diff, host })
  const [notesOnly, setNotesOnly] = useNotesOnly()
  if (error) return <p role="alert" className="git-message git-message-error">{error}</p>
  if (!diff) return <p role="status">Loading diff…</p>
  return <>
    {notes && <div className="git-commit-diff-mode"><NotesOnlyButton notesOnly={notesOnly} onChange={setNotesOnly} /></div>}
    {message}
    <GitDiffView diff={diff} notesOnly={notesOnly} {...(notes ? { notes } : {})} />
  </>
}

export function CommitDetails({ profileId, repoId, entry, navigation, notes }: CommitProps & { navigation?: { path: string | null } }): JSX.Element {
  const { readSucceeded, reportError } = useContext(GitRequestContext)
  const [details, setDetails] = useState<GitCommitDetails | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [path, setPath] = useState<string | null>(navigation?.path ?? null)
  useEffect(() => {
    let stale = false
    window.copilotDesktop.gitCommitDetails(profileId, repoId, entry.hash)
      .then(value => { if (!stale && readSucceeded()) setDetails(value) })
      .catch((cause: unknown) => { if (!stale && !reportError(cause)) setError(errorMessage(cause)) })
    return () => { stale = true }
  }, [profileId, repoId, entry.hash, readSucceeded, reportError])
  const show = (next: string | null): void => {
    if (navigation) navigation.path = next
    setPath(next)
  }
  return <section className="git-commit-details" aria-label="Commit details">
    <code>{entry.hash}</code>
    {entry.parents.length > 1 && <p>Changes against first parent {entry.parents[0]?.slice(0, 7)}</p>}
    {error && <p role="alert" className="git-message git-message-error">{error}</p>}
    {!error && !details && <p role="status">Loading commit…</p>}
    {details?.body && <pre className="git-commit-body">{details.body}</pre>}
    {details?.missingParent && <p role="status">Fetch parent commit {details.missingParent.slice(0, 7)} to view the changed files.</p>}
    {details && !details.missingParent && details.files.length === 0 && !details.truncated && <p>No files changed.</p>}
    {notes?.feedback}
    {notes && details && !details.missingParent && details.files.length > 0 && (
      <GitNotesOverview profileId={profileId} repoId={commitNotesRepo(repoId, entry.hash)} folder={notes.folder} commit={entry.hash} active={notes.active}
        changeCount={details.files.length} refreshKey={entry.hash} busy={notes.busy} unavailable={notes.unavailable} targetTitle={notes.targetTitle}
        onExplain={() => notes.onExplain(entry.hash, entry.subject)} onOpen={show} />
    )}
    {details && details.files.map(file => <div key={file.path}>
      <button type="button" className="git-commit-file" aria-expanded={path === file.path}
        onClick={() => show(path === file.path ? null : file.path)}>{file.path}</button>
      {path === file.path && <CommitPatch profileId={profileId} repoId={repoId} entry={entry} file={file} notes={notes} />}
    </div>)}
    {details?.truncated && <p role="status">The changed file list was cut short.</p>}
  </section>
}
