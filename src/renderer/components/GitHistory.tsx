import { useContext, useEffect, useLayoutEffect, useState } from 'react'
import type { JSX } from 'react'
import type { GitLogEntry } from '../../main/git-types.js'
import { CommitDetails } from './GitCommitDetails.js'
import type { CommitNotesHost } from './GitCommitNotes.js'
import { errorMessage } from '../errors.js'
import { GitRequestContext } from '../git-request.js'

const PAGE_SIZE = 50

/** Only navigation survives a WSL unsubscribe. Read log pages and patches again on return. */
export interface HistoryNavigation {
  scope: string
  count: number
  selected: string | null
  path: string | null
}

/** The parent remounts History when the repository or its observed tip changes. */
export function GitHistory({ profileId, repoId, headOid, history, scope, notes }: {
  profileId: string; repoId: string; headOid: string | null
  history?: { current: HistoryNavigation | null }; scope?: string; notes?: CommitNotesHost
}): JSX.Element {
  const { isCurrent, readSucceeded, reportError } = useContext(GitRequestContext)
  const [navigation] = useState<HistoryNavigation>(() => history?.current && history.current.scope === scope
    ? history.current : { scope: scope ?? '', count: 0, selected: null, path: null })
  useLayoutEffect(() => { if (history) history.current = navigation }, [history, navigation])
  const [selected, setSelected] = useState(navigation.selected)
  const select = (hash: string | null): void => {
    navigation.selected = hash
    navigation.path = null
    setSelected(hash)
  }
  const [entries, setEntries] = useState<GitLogEntry[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [request, setRequest] = useState<{ skip: number; cursor: string | null }>({ skip: 0, cursor: null })
  const [done, setDone] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    if (!headOid) return
    let stale = false, continuing = false
    window.copilotDesktop.gitLogPage(profileId, repoId, headOid, PAGE_SIZE, request.skip, request.cursor)
      .then(page => {
        if (stale || !readSucceeded()) return
        if (page.headOid !== headOid) throw new Error('History changed. Reload this page.')
        setEntries(current => page.restart ? page.entries : [...current, ...page.entries])
        const count = (page.restart ? 0 : request.skip) + page.entries.length
        const done = page.entries.length < PAGE_SIZE
        if (page.restart) select(null)
        setCursor(page.cursor)
        setDone(done)
        if (!page.restart && !done && count < navigation.count) {
          continuing = true
          setRequest({ skip: count, cursor: page.cursor })
        } else {
          navigation.count = count
        }
      })
      .catch((cause: unknown) => { if (!stale && !reportError(cause)) setError(errorMessage(cause)) })
      .finally(() => { if (!stale && !continuing && isCurrent()) setLoading(false) })
    return () => { stale = true }
  }, [profileId, repoId, headOid, request, navigation, isCurrent, readSucceeded, reportError])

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
              onClick={() => select(selected === entry.hash ? null : entry.hash)}>{entry.subject || '(no subject)'}</button>
            {entry.refs.length > 0 && <span className="git-log-refs">{entry.refs.join(', ')}</span>}
            <span className="git-log-meta"><code>{entry.hash.slice(0, 7)}</code> · {entry.author} · {new Date(entry.date).toLocaleDateString()}</span>
            {selected === entry.hash && <CommitDetails profileId={profileId} repoId={repoId} entry={entry} navigation={navigation} notes={notes} />}
          </li>
        ))}
      </ol>}
      {headOid && !done && <button type="button" disabled={loading} onClick={nextPage}>{loading ? 'Loading…' : error ? 'Retry' : 'Load more'}</button>}
    </div>
  )
}
