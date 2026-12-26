import { useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import type { WorkspaceFolderListing } from '../../main/workspace-folder.js'
import { errorMessage } from '../errors.js'

interface Props { profileId: string; tabId: string; workspaceName: string; ownerId: string | undefined; expectedRoot?: string | undefined; active: boolean }
interface View { directory: string }
type DirectoryResult = { view: View; ownerId: Props['ownerId'] } & ({ listing: WorkspaceFolderListing } | { error: string })

export function WorkspaceFolderPanel({ profileId, tabId, workspaceName, ownerId, expectedRoot, active }: Props): JSX.Element {
  const [view, setView] = useState<View>({ directory: '' })
  const requested = useRef<View | null>(null)
  const [result, setResult] = useState<DirectoryResult | null>(null)
  const [opening, setOpening] = useState(false)
  const [openError, setOpenError] = useState<string | null>(null)
  const pathDisplay = useRef<HTMLElement>(null)
  const pendingOpen = useRef<symbol | null>(null)
  const { directory } = view
  useEffect(() => {
    pendingOpen.current = null
    setOpening(false)
    setOpenError(null)
  }, [active, ownerId])
  useEffect(() => {
    const refresh = requested.current === view
    requested.current = null
    if (!active) return
    let canceled = false
    void window.copilotDesktop.listWorkspaceFolder(profileId, tabId, directory, refresh, expectedRoot).then(
      listing => { if (!canceled && listing) setResult({ view, ownerId, listing }) },
      error => { if (!canceled) setResult({ view, ownerId, error: errorMessage(error) }) },
    )
    return () => { canceled = true }
  }, [active, directory, ownerId, profileId, tabId, view, expectedRoot])

  const current = result?.view === view && result.ownerId === ownerId ? result : null
  const browse = (path: string): void => {
    pathDisplay.current?.focus({ preventScroll: true })
    setOpenError(null)
    requested.current = { directory: path }
    setView(requested.current)
  }
  const openFile = async (path: string): Promise<void> => {
    if (pendingOpen.current) return
    const request = Symbol()
    pendingOpen.current = request
    setOpening(true)
    setOpenError(null)
    try {
      const opened = await window.copilotDesktop.openWorkspaceFolderFile(profileId, tabId, path, expectedRoot)
      if (pendingOpen.current === request && !opened.ok && opened.reason !== 'canceled') setOpenError(opened.message ?? (opened.reason === 'outside-workspace'
        ? 'This file is outside the workspace or linked.' : 'This file is unavailable.'))
    } catch (error) { if (pendingOpen.current === request) setOpenError(errorMessage(error)) }
    finally {
      if (pendingOpen.current === request) {
        pendingOpen.current = null
        setOpening(false)
      }
    }
  }

  const parts = directory ? directory.split('/') : []
  const folderName = parts.at(-1) ?? workspaceName
  const pathLabel = [workspaceName, ...parts].join(' / ')
  return <div id={`tool-content-${tabId}`} className="workspace-folder-panel" hidden={!active} role="tabpanel" aria-label="Workspace Folder">
    <div className="workspace-folder-toolbar">
      <button type="button" disabled={!directory || opening} onClick={() => browse(parts.slice(0, -1).join('/'))}>Up</button>
      <button type="button" disabled={opening} onClick={() => browse(directory)}>Refresh</button>
    </div>
    <nav className="workspace-folder-path" ref={pathDisplay} tabIndex={-1} aria-label="Folder path" title={pathLabel}>
      {directory && <>
        <button type="button" title={workspaceName} disabled={opening} onClick={() => browse('')}>{workspaceName}</button>
        <span aria-hidden="true">›</span>
        {parts.length > 1 && <div className="workspace-folder-ancestors">
          {parts.slice(0, -1).map((part, index) => {
            const ancestor = parts.slice(0, index + 1).join('/')
            return <span key={ancestor}>
              <button type="button" title={part} disabled={opening} onClick={() => browse(ancestor)}>{part}</button>
              <span aria-hidden="true">›</span>
            </span>
          })}
        </div>}
      </>}
      <span className="workspace-folder-current" aria-current="location" title={folderName}>{folderName}</span>
    </nav>
    {openError && <p className="workspace-folder-message" role="alert">{openError}</p>}
    {!current && <p className="workspace-folder-message" role="status">Loading folder…</p>}
    {current && 'error' in current && <p className="workspace-folder-message" role="alert">{current.error}</p>}
    {current && 'listing' in current && <>
      {current.listing.truncated && <p className="workspace-folder-message" role="status">Only the first part of this large folder is shown.</p>}
      {current.listing.entries.length > 0 ? <div className="workspace-folder-list">
        <div className="workspace-folder-columns" aria-hidden="true"><span>Name</span><span>Type</span></div>
        <ul className="workspace-folder-entries" aria-label="Folder contents">
          {current.listing.entries.map(entry => {
            const path = directory ? `${directory}/${entry.name}` : entry.name
            return <li key={entry.name}><button type="button" disabled={opening} title={entry.name} data-kind={entry.kind}
              onClick={() => { if (entry.kind === 'folder') browse(path); else void openFile(path) }}>
              <span className="workspace-folder-entry-name">
                <span className="workspace-folder-icon" aria-hidden="true" />
                <span className="workspace-folder-name">{entry.name}</span>
              </span>
              <span className="workspace-folder-kind">{entry.kind === 'folder' ? 'Folder' : 'File'}</span>
            </button></li>
          })}
        </ul>
      </div> : <p className="workspace-folder-message" role="status">
        {current.listing.truncated ? 'No browsable items were found in the portion shown.' : 'No files or folders to browse.'}
      </p>}
    </>}
  </div>
}
