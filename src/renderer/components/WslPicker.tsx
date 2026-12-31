import { useEffect, useRef, useState } from 'react'
import { ArrowUp, Folder, House } from 'lucide-react'
import { trimLinuxPath, type WslDirectory, type WslDistribution } from '../../main/wsl-location.js'
import { errorMessage } from '../errors.js'
import { WslTools } from './WslTools.js'

/** The home folder the last listing reported for a distribution. Discard recovery depends on it. */
export interface PickerHome { guid: string; path: string; linked: boolean }

/** Explains where Git panel discard cannot work, before the person opens the folder. Null when nothing applies. */
export function wslDiscardHint(path: string, home: Omit<PickerHome, 'guid'> | null): string | null {
  if (!path.startsWith('/')) return null
  path = trimLinuxPath(path)
  if (home?.linked) return 'Discard is unavailable in this distribution: your home folder path goes through a link. '
    + 'Make the home folder a real directory to use it.'
  if (home && (path === home.path || home.path.startsWith(path === '/' ? '/' : path + '/'))) {
    return 'Discard is unavailable in your home folder or a folder that contains it, because Desktop keeps recovery copies there. '
      + 'Open a project folder inside it instead.'
  }
  if (/^\/mnt\/[a-z](\/|$)/i.test(path)) {
    return 'Untracked files on a Windows drive cannot be discarded here, because Desktop moves them to recovery storage in Linux. '
      + 'Discarding tracked changes still works.'
  }
  return null
}

/**
 * The folder that becomes the workspace: the picked folder itself, or for a clone the new folder inside it.
 * Discard depends on that folder, not on the parent a clone is made in.
 */
export function pickedWorkspace(path: string, cloneName?: string): string {
  if (cloneName === undefined || !path.startsWith('/')) return path
  const parent = trimLinuxPath(path)
  return (parent === '/' ? '' : parent) + '/' + cloneName
}

interface PickerFailure {
  message: string
  // No target means distribution discovery failed. A null folder means the Linux home directory.
  target?: { distro: WslDistribution; folder: string | null }
}

export function WslPicker({ disabled, distro, path, change, cloneName }: {
  disabled: boolean
  distro: WslDistribution | undefined
  path: string
  change(distro: WslDistribution | undefined, path: string): void
  /** Set when the folder is the parent of a new clone: the name of the folder that the clone creates in it. */
  cloneName?: string
}) {
  const [distros, setDistros] = useState<WslDistribution[] | null>(null)
  const [listing, setListing] = useState<WslDirectory | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<PickerFailure | null>(null)
  const [home, setHome] = useState<PickerHome | null>(null)
  const request = useRef(0)

  async function discover() {
    const token = ++request.current
    setDistros(null)
    setFailure(null)
    try {
      const items = await window.copilotDesktop.wslDistributions()
      if (token !== request.current) return
      setDistros(items)
      if (!items.length) setFailure({ message: 'No registered WSL distributions were found.' })
    } catch (cause) {
      if (token === request.current) setFailure({ message: errorMessage(cause) })
    }
  }

  useEffect(() => {
    void discover()
    return () => { request.current++ }
  }, [])

  // Opening a typed path performs a fresh check. Only show the result of the latest operation.
  useEffect(() => { if (disabled) setFailure(null) }, [disabled])

  async function browse(next: WslDistribution | undefined, folder: string | null) {
    const token = ++request.current
    change(next, '')
    setFailure(null)
    setListing(null)
    setBusy(!!next)
    if (!next) return
    try {
      const directory = await window.copilotDesktop.browseWsl(next, folder)
      if (token !== request.current) return
      change(next, directory.path)
      setListing(directory)
      if (directory.home) setHome({ guid: next.guid, path: directory.home, linked: directory.homeLinked === true })
    } catch (cause) {
      if (token === request.current) {
        change(next, folder ?? '')
        setFailure({ message: errorMessage(cause), target: { distro: next, folder } })
      }
    } finally {
      if (token === request.current) setBusy(false)
    }
  }

  function retry() {
    if (disabled || busy || !failure) return
    const { target } = failure
    if (!target) void discover()
    else if (target.distro.guid === distro?.guid && (target.folder ?? '') === path) void browse(target.distro, target.folder)
  }

  const folder = trimLinuxPath(path)
  const hint = distro && path ? wslDiscardHint(pickedWorkspace(path, cloneName), home?.guid === distro.guid ? home : null) : null

  return <div className="wsl-picker">
    <label htmlFor="wsl-distro">Linux distribution</label>
    <select id="wsl-distro" value={distro?.guid ?? ''} disabled={disabled || !distros?.length}
      onChange={event => void browse(distros?.find(d => d.guid === event.target.value), null)}>
      <option value="">{!distros && !failure ? 'Looking for distributions…' : 'Choose a distribution'}</option>
      {distros?.map(d => <option key={d.guid} value={d.guid}>{d.name}</option>)}
    </select>
    {distro && <>
      <WslTools key={distro.guid + ':' + distro.name} distro={distro} disabled={disabled || busy} />
      <label htmlFor="wsl-folder">{cloneName === undefined ? 'Linux folder' : 'Linux parent folder'}</label>
      <div className="wsl-path">
        <button type="button" aria-label="Home folder" title="Home folder" disabled={disabled || busy} onClick={() => void browse(distro, null)}><House size={16} /></button>
        <button type="button" aria-label="Parent folder" title="Parent folder" disabled={disabled || busy || !folder || folder === '/'}
          onClick={() => void browse(distro, folder.slice(0, folder.lastIndexOf('/')) || '/')}><ArrowUp size={16} /></button>
        <input id="wsl-folder" disabled={disabled || busy} value={path} maxLength={4096} placeholder="/home/user/project"
          onChange={e => { change(distro, e.target.value); setListing(null); setFailure(null) }} />
        <button type="button" disabled={disabled || busy || !path} onClick={() => void browse(distro, path)}>Browse</button>
      </div>
      {busy && <p role="status">Reading folders in {distro.name}…</p>}
      {listing && <div className="wsl-folders" aria-label="Linux subfolders" role="group">
        {listing.folders.map(name => <button type="button" key={name} disabled={disabled || busy}
          onClick={() => void browse(distro, (path === '/' ? '' : path) + '/' + name)}>
          <Folder size={15} aria-hidden="true" /><span>{name}</span>
        </button>)}
        {!listing.folders.length && <small>No subfolders</small>}
        {listing.truncated && <small>Some folders are hidden. Enter the full path above.</small>}
      </div>}
      {hint && <p className="fork-hint wsl-discard-hint" role="note">{hint}</p>}
    </>}
    {failure ? <div className="wsl-failure">
      <p className="input-dialog-error" role="alert" id="wsl-error">{failure.message}</p>
      <button type="button" aria-describedby="wsl-error" disabled={disabled || busy} onClick={retry}>Retry</button>
    </div> : <p className="fork-hint">Browsing requires Linux Node.js 24 or later. Use Linux tools and search path to locate an nvm installation.
      To start a session, install and sign in to your agent CLI inside WSL.</p>}
  </div>
}
