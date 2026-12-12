import { useEffect, useState, type JSX } from 'react'
import { SESSION_CLIS, sessionCliLabel } from '../../main/session-cli.js'
import { MAX_SESSION_SUMMARY } from '../../main/session-name.js'
import type { DesktopSessionQuery, DesktopSessionRow, DesktopSessionsPage } from '../../main/desktop-session-catalog.js'
import type { DesktopState } from '../../main/types.js'
import { errorMessage } from '../errors.js'
import { SessionTransferPanel, type TransferPreview } from './SessionTransferPanel.js'
import { formatLastUsed } from '../session-history.js'

const initialQuery: DesktopSessionQuery = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
const statuses: Record<DesktopSessionRow['status'], string> = {
  closed: 'Closed', dormant: 'Open · Not running', starting: 'Open · Starting', running: 'Open',
  'approval-needed': 'Open · Needs approval', stopping: 'Open · Stopping',
  completed: 'Open · Completed', crashed: 'Open · Stopped unexpectedly',
}

export function DesktopSessionsPanel({ tabId, desktop, active }: { tabId: string; desktop: DesktopState; active: boolean }): JSX.Element {
  const [query, setQuery] = useState(initialQuery)
  const [page, setPage] = useState<DesktopSessionsPage | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  const [preview, setPreview] = useState<TransferPreview | null>(null)
  const [notice, setNotice] = useState('')
  const [refresh, setRefresh] = useState(0)
  // Terminal output updates desktop state frequently. Refresh for changes to the session list, not each output chunk.
  const revision = JSON.stringify([
    desktop.tabs.map(tab => [tab.id, tab.title, tab.status, tab.workspaceProfileId, tab.lastSessionId]),
    desktop.profiles.map(profile => [profile.id, profile.name, profile.path, profile.tabs.length]),
  ])
  useEffect(() => {
    if (!active) return
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    void window.copilotDesktop.listDesktopSessions(query).then(
      next => { if (!cancelled) setPage(next) },
      error => { if (!cancelled) setLoadError(errorMessage(error)) },
    ).finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [active, query, refresh, revision])

  const filter = (change: Partial<DesktopSessionQuery>): void => {
    setQuery(previous => ({ ...previous, ...change, offset: 0 }))
    setActionError(null)
  }

  const open = async (id: string): Promise<void> => {
    setPending(id)
    setActionError(null)
    try { await window.copilotDesktop.openDesktopSession(id) }
    catch (error) { setActionError(errorMessage(error)) }
    finally { setPending(null) }
  }

  const save = async (id: string, text: string): Promise<void> => {
    setPending(id)
    setActionError(null)
    try {
      await window.copilotDesktop.saveSessionSummary(id, text)
      setEditing(null)
      setRefresh(value => value + 1)
    } catch (error) { setActionError(errorMessage(error)) }
    finally { setPending(null) }
  }

  const transfer = async (id?: string): Promise<void> => {
    setPending(id ?? 'import')
    setActionError(null)
    setNotice('')
    try {
      const data = id ? await window.copilotDesktop.previewSessionTransfer(id) : await window.copilotDesktop.importSessionTransfer()
      if (data) setPreview({ mode: id ? 'export' : 'import', data })
    } catch (error) { setActionError(errorMessage(error)) }
    finally { setPending(null) }
  }

  const now = Date.now()
  return <section id={`tool-content-${tabId}`} className="desktop-sessions-panel" role="tabpanel" aria-label="Sessions" hidden={!active}>
    {preview ? <SessionTransferPanel preview={preview} desktop={desktop}
      close={message => { setPreview(null); setNotice(message ?? '') }} /> : <>
    <div className="desktop-sessions-filters">
      <button type="button" disabled={pending !== null || !!editing} onClick={() => void transfer()}>Import session…</button>
      <input type="search" aria-label="Search sessions" placeholder="Search sessions" maxLength={200} value={query.text}
        onChange={event => filter({ text: event.target.value })} />
      <select aria-label="Filter by workspace" value={query.workspaceId ?? ''} onChange={event => filter({ workspaceId: event.target.value || null })}>
        <option value="">All workspaces</option>
        {page?.workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
      </select>
      <select aria-label="Filter by CLI" value={query.cli ?? ''} onChange={event => filter({ cli: (event.target.value || null) as DesktopSessionQuery['cli'] })}>
        <option value="">All CLIs</option>
        {SESSION_CLIS.map(cli => <option key={cli} value={cli}>{sessionCliLabel(cli)}</option>)}
      </select>
      <select aria-label="Filter by status" value={query.status ?? ''} onChange={event => filter({ status: (event.target.value || null) as DesktopSessionQuery['status'] })}>
        <option value="">All statuses</option>
        <option value="open">Open</option>
        <option value="closed">Closed</option>
      </select>
    </div>
    {notice && <p className="transfer-notice" role="status">{notice}</p>}
    {(loadError || page?.archiveError || actionError) && <div className="desktop-sessions-errors">
      {loadError && <p role="alert">{loadError} <button type="button" onClick={() => setRefresh(value => value + 1)}>Retry</button></p>}
      {page?.archiveError && <p role="alert">{page.archiveError}</p>}
      {actionError && <p role="alert">{actionError}</p>}
    </div>}
    <div className="desktop-sessions-results" aria-busy={loading}>
      {!page && loading && <p role="status">Loading sessions…</p>}
      {page && page.rows.length === 0 && !loading && <p role="status">No matching sessions.</p>}
      {page && page.rows.length > 0 && <ul aria-label="Session list">
        {page.rows.map(row => {
          const timestamp = row.closedAt ?? row.lastActivityAt
          const action = row.status === 'closed' ? 'Resume' : 'Open'
          return <li key={row.id}>
            <div className="desktop-session-row-heading">
              <strong title={row.title}>{row.title}</strong>
              <button type="button" aria-label={`${action} ${row.title}`} disabled={pending !== null || Boolean(row.openBlocked)}
                title={row.openBlocked ?? undefined} onClick={() => void open(row.id)}>{action}</button>
            </div>
            <p className="desktop-session-details">{row.workspaceName} · {sessionCliLabel(row.cli)} · {statuses[row.status]}
              {timestamp !== null && <> · <time dateTime={new Date(timestamp).toISOString()} title={new Date(timestamp).toLocaleString()}>{formatLastUsed(timestamp, now)}</time></>}
            </p>
            {row.openBlocked && <p className="desktop-session-details">{row.openBlocked}</p>}
            {editing?.id === row.id ? <form className="desktop-session-note" onSubmit={event => { event.preventDefault(); void save(row.id, editing.text) }}>
              <label>Summary<textarea rows={2} maxLength={MAX_SESSION_SUMMARY} value={editing.text} autoFocus
                onChange={event => setEditing({ id: row.id, text: event.target.value })} /></label>
              <button type="submit" disabled={pending !== null}>Save summary</button>
              <button type="button" disabled={pending !== null} onClick={() => setEditing(null)}>Cancel</button>
            </form> : <>
              {row.summary && <p className="desktop-session-summary">{row.summary}</p>}
              <button type="button" className="desktop-session-edit" disabled={pending !== null || Boolean(page.archiveError)}
                aria-label={`${row.summary ? 'Edit' : 'Add'} summary for ${row.title}`}
                onClick={() => { setEditing({ id: row.id, text: row.summary }); setActionError(null) }}>{row.summary ? 'Edit summary' : 'Add summary'}</button>
              <button type="button" className="desktop-session-edit" disabled={pending !== null || !!editing}
                aria-label={`Export session ${row.title}`} onClick={() => void transfer(row.id)}>Export…</button>
            </>}
          </li>
        })}
      </ul>}
      {page && (page.previousOffset !== null || page.nextOffset !== null) && <nav className="desktop-sessions-pages" aria-label="Session list pages">
        <button type="button" disabled={page.previousOffset === null || loading}
          onClick={() => setQuery(previous => ({ ...previous, offset: page.previousOffset ?? previous.offset }))}>Previous</button>
        <button type="button" disabled={page.nextOffset === null || loading}
          onClick={() => setQuery(previous => ({ ...previous, offset: page.nextOffset ?? previous.offset }))}>Next</button>
      </nav>}
    </div>
    </>}
  </section>
}
