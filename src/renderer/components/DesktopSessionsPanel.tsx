import { SessionCollections, SessionMembership } from './SessionCollections.js'
import { SessionAlerts, SessionTriageControls } from './SessionTriage.js'
import type { CollectionAction } from '../../main/session-collections.js'
import { CatalogStatus } from './SessionStatus.js'
import { useEffect, useState, type JSX } from 'react'
import { SESSION_CLIS, sessionCliLabel } from '../../main/session-cli.js'
import { MAX_SESSION_SUMMARY } from '../../main/session-name.js'
import type { DesktopSessionQuery, DesktopSessionRow, DesktopSessionsPage, SessionTriageAction } from '../../main/desktop-session-catalog.js'
import type { DesktopState } from '../../main/types.js'
import { errorMessage } from '../errors.js'
import { SessionTransferPanel, type TransferPreview } from './SessionTransferPanel.js'
import { formatLastUsed } from '../session-history.js'

const initialQuery: DesktopSessionQuery = { collectionId: null, text: '', workspaceId: null, cli: null, status: null, triage: null, offset: 0 }
export function DesktopSessionsPanel({ tabId, desktop, active }: { tabId: string; desktop: DesktopState; active: boolean }): JSX.Element {
  const [query, setQuery] = useState(initialQuery)
  const [page, setPage] = useState<DesktopSessionsPage | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ row: DesktopSessionRow; text: string } | null>(null)
  const [preview, setPreview] = useState<TransferPreview | null>(null)
  const [notice, setNotice] = useState('')
  const [refresh, setRefresh] = useState(0)
  // Terminal output updates desktop state frequently. Refresh for changes to the session list, not each output chunk.
  const revision = JSON.stringify([
    desktop.tabs.map(tab => [tab.id, tab.title, tab.status, tab.workspaceProfileId, tab.lastSessionId, tab.catalogId, tab.wslWorktree?.path]),
    desktop.profiles.map(profile => [profile.id, profile.name, profile.path, profile.wsl, profile.tabs.length]),
  ])
  useEffect(() => {
    if (!active) return
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    void window.copilotDesktop.listDesktopSessions(query).then(
      next => {
        if (cancelled) return
        setPage(next)
        if (next.collectionId !== query.collectionId || next.offset !== query.offset) {
          if (query.collectionId && !next.collectionId) setNotice('Collection unavailable. Showing all sessions.')
          setQuery({ ...query, collectionId: next.collectionId, offset: next.offset })
        }
      },
      error => { if (!cancelled) setLoadError(errorMessage(error)) },
    ).finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [active, query, refresh, revision])

  useEffect(() => {
    if (!active) return
    const reload = () => setRefresh(value => value + 1)
    const unsubscribe = window.copilotDesktop.onSessionClockResumed(reload)
    const deadline = page?.nextWakeAt
    const checkDeadline = () => {
      if (deadline != null && deadline <= Date.now()) reload()
    }
    window.addEventListener('focus', checkDeadline)
    document.addEventListener('visibilitychange', checkDeadline)
    // Re-arm on every response, including an early timeout that returned the same instant.
    const timer = deadline == null ? undefined : window.setTimeout(reload, Math.max(50, Math.min(deadline - Date.now(), 2_147_483_647)))
    return () => {
      unsubscribe()
      window.clearTimeout(timer)
      window.removeEventListener('focus', checkDeadline)
      document.removeEventListener('visibilitychange', checkDeadline)
    }
  }, [active, page])

  const filter = (change: Partial<DesktopSessionQuery>): void => {
    setLoading(true)
    setNotice('')
    setQuery(previous => ({ ...previous, ...change, offset: 0 }))
    setActionError(null)
  }

  const editCollection = async (action: CollectionAction): Promise<boolean> => {
    setPending('collection')
    setActionError(null)
    setNotice('')
    try {
      await window.copilotDesktop.editSessionCollection(action)
      if (action.type === 'delete' || action.type === 'create') filter({ collectionId: null })
      if (action.type === 'create') setNotice('Use Collections… on each session to add it.')
      setLoading(true)
      setRefresh(value => value + 1)
      return true
    } catch (error) { setActionError(errorMessage(error)); return false }
    finally { setPending(null) }
  }

  const open = async (id?: string): Promise<void> => {
    setPending(id ?? 'latest')
    setActionError(null)
    try {
      if (id) await window.copilotDesktop.openDesktopSession(id, query.collectionId)
      else await window.copilotDesktop.continueWslSession(query)
    }
    catch (error) { setActionError(errorMessage(error)) }
    finally { setPending(null) }
  }

  const triage = async (id: string, action: SessionTriageAction): Promise<void> => {
    setPending(id)
    setActionError(null)
    setNotice('')
    try {
      await window.copilotDesktop.setSessionTriage(id, action)
    } catch (error) { setActionError(errorMessage(error)) }
    finally {
      setPending(null)
      setLoading(true)
      setRefresh(value => value + 1)
    }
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

  const tabs = new Map(desktop.tabs.map(tab => [tab.id, tab]))
  const now = Date.now()
  const selected = page?.collections.find(item => item.id === query.collectionId)
  // Keep an in-progress summary and its focus if a wake moves this row off the page.
  const outside = editing && page && !page.rows.some(row => row.id === editing.row.id) ? editing.row : null
  const rows = page && outside ? [outside, ...page.rows] : page?.rows ?? []
  const busy = loading || pending !== null || !!loadError
  const collectionProps = { collections: page?.collections ?? [], selected, edit: editCollection,
    disabled: busy || !!page?.archiveError || !!editing || !page }
  return <section id={`tool-content-${tabId}`} className="desktop-sessions-panel" role="tabpanel" aria-label="Sessions" hidden={!active}>
    {active && <SessionAlerts desktop={desktop} activate={id => {
      setActionError(null)
      void window.copilotDesktop.activateTab(id).catch((error: unknown) => setActionError(errorMessage(error)))
    }} />}
    {preview ? <SessionTransferPanel preview={preview} desktop={desktop}
      close={message => { setPreview(null); setNotice(message ?? '') }} /> : <>
    <SessionCollections key={selected?.id ?? 'all'} {...collectionProps} select={collectionId => filter({ collectionId })} />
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
      <select aria-label="Filter by triage" value={query.triage ?? ''} onChange={event => filter({ triage: event.target.value as NonNullable<DesktopSessionQuery['triage']> || null })}>
        <option value="">All triage states</option>
        <option value="active">Active</option>
        <option value="snoozed">Snoozed</option>
        <option value="done">Done</option>
      </select>
    </div>
    {page?.rows.some(row => row.wsl) && <div className="desktop-session-details">
      {page.latestWslId && <button type="button" disabled={busy || !!editing}
        onClick={() => void open()}>Continue most recent WSL session</button>}
      {' '}{!query.workspaceId && 'Filter by WSL workspace to continue its most recent session. '}
      Resume and Export connect to the original distribution. If unavailable, open the WSL workspace to reconnect and retry.
    </div>}
    {notice && <p className="transfer-notice" role="status">{notice}</p>}
    {(loadError || page?.archiveError || actionError) && <div className="desktop-sessions-errors">
      {loadError && <p role="alert">{loadError} <button type="button" onClick={() => setRefresh(value => value + 1)}>Retry</button></p>}
      {page?.archiveError && <p role="alert">{page.archiveError}</p>}
      {actionError && <p role="alert">{actionError}</p>}
    </div>}
    <div className="desktop-sessions-results" aria-busy={loading}>
      {selected && page?.unavailable.map(id => <div key={id} className="unavailable-member">
        <span>Unavailable session · {id.slice(0, 8)}</span>
        <SessionMembership {...collectionProps} id={id} title={'unavailable session ' + id.slice(0, 8)} />
      </div>)}
      {!page && loading && <p role="status">Loading sessions…</p>}
      {page && rows.length === 0 && !loading && <p role="status">{selected && !selected.sessionIds.length
        ? 'This collection is empty. Choose All sessions to add members.' : 'No matching sessions.'}</p>}
      {page && rows.length > 0 && <ul aria-label="Session list">
        {rows.map(row => {
          const live = row.tabId && tabs.get(row.tabId)
          const timestamp = row.wsl ? (live && live.lastActivityAt) || row.lastActivityAt || row.closedAt : row.closedAt ?? row.lastActivityAt
          const action = row.status === 'closed' || (row.wsl && ['dormant', 'completed', 'crashed'].includes(row.status)) ? 'Resume' : 'Open'
          return <li key={row.id}>
            <div className="desktop-session-row-heading">
              <strong title={row.title}>{row.title}</strong>
              {row !== outside && <button type="button" aria-label={`${action} ${row.title}`} disabled={busy || Boolean(row.openBlocked)}
                title={row.openBlocked ?? undefined} onClick={() => void open(row.id)}>{action}</button>}
            </div>
            <p className="desktop-session-details">{row.workspaceName}{row.wsl && ` · WSL · ${row.wsl.distro} · ${row.wsl.cwd}`} · {sessionCliLabel(row.cli)} · <CatalogStatus row={row} tabs={tabs} />
              {timestamp !== null && <> · <time dateTime={new Date(timestamp).toISOString()} title={new Date(timestamp).toLocaleString()}>{formatLastUsed(timestamp, now)}</time></>}
            </p>
            {row.openBlocked && <p className="desktop-session-details">{row.openBlocked}</p>}
            {row === outside && <p className="desktop-session-details">Editing a session outside the current results.</p>}
            {editing?.row.id === row.id ? <form className="desktop-session-note" onSubmit={event => { event.preventDefault(); if (!busy && !page.archiveError) void save(row.id, editing.text) }}>
              <label>Summary<textarea rows={2} maxLength={MAX_SESSION_SUMMARY} value={editing.text} autoFocus
                onChange={event => setEditing({ row, text: event.target.value })} /></label>
              <button type="submit" disabled={busy || !!page.archiveError}>Save summary</button>
              <button type="button" disabled={pending !== null} onClick={() => setEditing(null)}>Cancel</button>
            </form> : <>
              <SessionTriageControls row={row} disabled={busy || !!page.archiveError || !!editing}
                change={action => void triage(row.id, action)} />
              {row.summary && <p className="desktop-session-summary">{row.summary}</p>}
              <button type="button" className="desktop-session-edit" disabled={busy || !!page.archiveError}
                aria-label={`${row.summary ? 'Edit' : 'Add'} summary for ${row.title}`}
                onClick={() => { setEditing({ row, text: row.summary }); setActionError(null) }}>{row.summary ? 'Edit summary' : 'Add summary'}</button>
              <button type="button" className="desktop-session-edit" disabled={busy || !!editing}
                aria-label={`Export session ${row.title}`} onClick={() => void transfer(row.id)}>Export…</button>
              <SessionMembership {...collectionProps} id={row.id} title={row.title} />
            </>}
          </li>
        })}
      </ul>}
      {page && (page.previousOffset !== null || page.nextOffset !== null) && <nav className="desktop-sessions-pages" aria-label="Session list pages">
        <button type="button" disabled={page.previousOffset === null || busy}
          onClick={() => setQuery(previous => ({ ...previous, offset: page.previousOffset ?? previous.offset }))}>Previous</button>
        <button type="button" disabled={page.nextOffset === null || busy}
          onClick={() => setQuery(previous => ({ ...previous, offset: page.nextOffset ?? previous.offset }))}>Next</button>
      </nav>}
    </div>
    </>}
  </section>
}
