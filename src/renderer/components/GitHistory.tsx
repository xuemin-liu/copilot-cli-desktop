import { useContext, useEffect, useState } from 'react'
import type { JSX } from 'react'
import type { GitLogEntry } from '../../main/git-types.js'
import { CommitDetails } from './GitCommitDetails.js'
import { errorMessage } from '../errors.js'
import { GitRequestContext } from '../git-request.js'

const PAGE_SIZE = 50

/** The parent remounts History when the repository or its observed tip changes. */
export function GitHistory({ profileId, repoId, headOid }: { profileId: string; repoId: string; headOid: string | null }): JSX.Element {
  const { isCurrent, readSucceeded, reportError } = useContext(GitRequestContext)
  const [selected, setSelected] = useState<string | null>(null)
  const [entries, setEntries] = useState<GitLogEntry[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [request, setRequest] = useState<{ skip: number; cursor: string | null }>({ skip: 0, cursor: null })
  const [done, setDone] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    if (!headOid) return
    let stale = false
    window.copilotDesktop.gitLogPage(profileId, repoId, headOid, PAGE_SIZE, request.skip, request.cursor)
      .then(page => {
        if (stale || !readSucceeded()) return
        if (page.headOid !== headOid) throw new Error('History changed. Reload this page.')
        setEntries(current => page.restart ? page.entries : [...current, ...page.entries])
        if (page.restart) setSelected(null)
        setCursor(page.cursor)
        setDone(page.entries.length < PAGE_SIZE)
      })
      .catch((cause: unknown) => { if (!stale && !reportError(cause)) setError(errorMessage(cause)) })
      .finally(() => { if (!stale && isCurrent()) setLoading(false) })
    return () => { stale = true }
  }, [profileId, repoId, headOid, request, isCurrent, readSucceeded, reportError])

  const nextPage = (): void => {
    setError(null)
    setLoading(true)
    setRequest({ skip: entries.length, cursor })
  }
  return (
    <div className="git-history">
      {error && <p className="git-message git-message-error" role="alert">{error}</p>}
      {!headOid && <p className="git-message" role="status">No commits yet.</p>}
      {entries.length > 0 && <ol className="git-log">
        {entries.map(entry => (
          <li key={entry.hash}>
            <button type="button" className="git-log-subject" aria-expanded={selected === entry.hash} title={entry.subject}
              onClick={() => setSelected(selected === entry.hash ? null : entry.hash)}>{entry.subject || '(no subject)'}</button>
            {entry.refs.length > 0 && <span className="git-log-refs">{entry.refs.join(', ')}</span>}
            <span className="git-log-meta"><code>{entry.hash.slice(0, 7)}</code> · {entry.author} · {new Date(entry.date).toLocaleDateString()}</span>
            {selected === entry.hash && <CommitDetails profileId={profileId} repoId={repoId} entry={entry} />}
          </li>
        ))}
      </ol>}
      {headOid && !done && <button type="button" disabled={loading} onClick={nextPage}>{loading ? 'Loading…' : error ? 'Retry' : 'Load more'}</button>}
    </div>
  )
}
