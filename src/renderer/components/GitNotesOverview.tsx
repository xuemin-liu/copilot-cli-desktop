import { useCallback, useContext, useEffect, useRef, useState, type JSX } from 'react'
import type { GitNotesFileCoverage, GitNotesFileReason, GitNotesOverview as Overview } from '../../main/git-notes-review.js'
import { gitNotesWithheldMessage } from '../../main/git-prompt.js'
import { errorMessage } from '../errors.js'
import { GitRequestContext } from '../git-request.js'

/** Reading more files than this takes a while, so that waits for the person. */
const AUTOMATIC_FILES = 50

export function gitNotesFileReasonText(reason: GitNotesFileReason): string {
  switch (reason) {
    case 'binary': return 'Binary file. Notes can only explain text.'
    case 'directory': return 'A folder with its own Git repository or too many new files to list.'
    case 'too-large': return 'The file is too large to show.'
    case 'empty': return 'No changed lines, such as a new empty file, a rename or another file mode.'
    case 'too-many-lines': return 'Only the first part of this change can be shown and explained.'
    case 'not-checked': return 'Not looked at, because reading the files took too long.'
    default: return gitNotesWithheldMessage(reason)
  }
}

/** The totals, and only the files that the person may still want to look at. */
export function openFiles(overview: Overview): { changes: number; explained: number; files: GitNotesFileCoverage[] } {
  return {
    changes: overview.files.reduce((sum, file) => sum + file.changes, 0),
    explained: overview.files.reduce((sum, file) => sum + file.explained, 0),
    files: overview.files.filter(file => file.reason || file.missing.length),
  }
}

export function GitNotesOverviewView({ overview, onOpen, onClearSummary }: {
  overview: Overview
  onOpen(path: string, staged: boolean): void
  onClearSummary(): void
}): JSX.Element {
  const { changes, explained, files } = openFiles(overview)
  const { summary, moreFiles } = overview
  const open = changes - explained
  return <>
    {summary && <div className="git-notes-summary">
      {summary.outdated && <p className="git-message" role="status">The files changed after this summary was written.</p>}
      {summary.outdated === null && <p className="git-message" role="status">Not every file could be read, so the files may have changed after this summary was written.</p>}
      <p className="git-notes-summary-text">{summary.text}</p>
      <button type="button" onClick={onClearSummary}>Remove summary</button>
    </div>}
    {changes > 0 && <p className="git-notes-coverage" role="status">{open === 0 ? `Notes explain all ${changes} changes that could be read.`
      : `Notes explain ${explained} of ${changes} changes.`}</p>}
    {(files.length > 0 || moreFiles > 0) && <details className="git-notes-missing">
      <summary>{open > 0 ? `Not explained: ${open} change${open === 1 ? '' : 's'}` : `${files.length + moreFiles} file${files.length + moreFiles === 1 ? '' : 's'} without a full explanation`}</summary>
      <ul>
        {files.map(file => <li key={(file.staged ? 's' : 'w') + file.path}>
          <button type="button" className="git-notes-missing-file" onClick={() => onOpen(file.path, file.staged)}>{file.path}{file.staged ? ' (staged)' : ''}</button>
          {file.missing.length > 0 && ` ${file.missing.length} of ${file.changes} not explained. `}
          {file.reason && ` ${gitNotesFileReasonText(file.reason)}`}
        </li>)}
        {moreFiles > 0 && <li>{moreFiles} more changed file{moreFiles === 1 ? ' was' : 's were'} not looked at.</li>}
      </ul>
    </details>}
  </>
}

/** What all uncommitted changes, or those of one commit, do, for someone who reads this before (or instead of) the files. */
export function GitNotesOverview({ profileId, repoId, folder, commit, changeCount, refreshKey, active, busy, unavailable, targetTitle, onExplain, onOpen }: {
  profileId: string
  repoId: string
  folder: string
  commit?: string
  changeCount: number
  /** Changes whenever the files do. */
  refreshKey: string
  active: boolean
  busy: boolean
  unavailable: string | undefined
  targetTitle: string | undefined
  onExplain(): void
  onOpen(path: string, staged: boolean): void
}): JSX.Element {
  const [overview, setOverview] = useState<Overview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reading, setReading] = useState(false)
  const [asked, setAsked] = useState(false)
  const [reload, setReload] = useState({})
  const inFlight = useRef(false)
  const again = useRef<'soon' | 'now' | null>(null)
  const took = useRef(0)
  const { readSucceeded, reportError } = useContext(GitRequestContext)
  /** `now` is for a click. Changes can wait, see below. */
  const read = useCallback(async (now = false): Promise<void> => {
    // One read at a time. A change meanwhile asks for one more, however many there were.
    if (inFlight.current) { again.current = now ? 'now' : again.current ?? 'soon'; return }
    inFlight.current = true
    setReading(true)
    const started = Date.now()
    try {
      const next = await window.copilotDesktop.gitNotesOverview(profileId, repoId)
      if (again.current !== 'now' && readSucceeded()) { setOverview(next); setError(null) }
    } catch (cause) { if (!reportError(cause)) setError(errorMessage(cause)) }
    finally {
      inFlight.current = false
      took.current = Date.now() - started
      setReading(false)
      const next = again.current
      again.current = null
      if (next === 'now') void latest.current(true)
      else if (next) setReload({})
    }
  }, [profileId, repoId, readSucceeded, reportError])
  // After a reconnect, a click that waited needs the connection of that moment.
  const latest = useRef(read)
  useEffect(() => { latest.current = read }, [read])
  const automatic = active && (asked || changeCount <= AUTOMATIC_FILES)
  useEffect(() => {
    if (!automatic) return
    // Files often change in bursts, and so do notes. While a session works, most of the time stays free for other Git reads.
    const timer = setTimeout(() => void read(), Math.min(30_000, Math.max(800, took.current * 4)))
    return () => clearTimeout(timer)
  }, [automatic, read, refreshKey, reload])
  useEffect(() => window.copilotDesktop.onGitNotesChanged?.(payload => {
    // All worktrees share the notes of a commit. The event names the folder that saved them first.
    if (payload.profileId === profileId && payload.commit === commit && (commit || payload.repoFolder === folder)) setReload({})
  }), [profileId, folder, commit])
  const clearSummary = (): void => {
    void window.copilotDesktop.gitNotesClearSummary(profileId, repoId).then(() => {
      setOverview(current => current && { ...current, summary: null })
      // A read that is under way may still bring the old one.
      if (inFlight.current) again.current = 'now'
    }, cause => { if (!reportError(cause)) setError(errorMessage(cause)) })
  }
  return (
    <section className="git-notes-overview" aria-label="What changed">
      <div className="git-notes-overview-head">
        <strong>What changed</strong>
        <button type="button" className="git-notes-explain-all" disabled={!!unavailable || busy} onClick={onExplain}
          title={unavailable ?? `Ask “${targetTitle}” for a summary and for notes on every ${commit ? 'change in this commit' : 'uncommitted change'}`}>
          {busy ? 'Asking…' : commit ? 'Explain this commit' : 'Explain all changes'}
        </button>
        {!automatic && active && <button type="button" onClick={() => setAsked(true)}>Check {changeCount} files</button>}
        {overview?.files.some(file => file.reason === 'not-checked') && !reading && <button type="button" onClick={() => void read(true)}>Check again</button>}
        {reading && !overview && <span role="status">Reading the changes…</span>}
      </div>
      {error && <p className="git-message git-message-error" role="alert">What the notes explain could not be checked: {error}{' '}
        <button type="button" disabled={reading} onClick={() => void read(true)}>Try again</button></p>}
      {overview && <GitNotesOverviewView overview={overview} onOpen={onOpen} onClearSummary={clearSummary} />}
    </section>
  )
}
