import { useEffect, useRef, useState } from 'react'
import { ArrowUp, Folder, House } from 'lucide-react'
import type { WslDirectory, WslDistribution } from '../../main/wsl-location.js'
import { errorMessage } from '../errors.js'

interface PickerFailure {
  message: string
  // No target means distribution discovery failed. A null folder means the Linux home directory.
  target?: { distro: WslDistribution; folder: string | null }
}

export function WslPicker({ disabled, distro, path, change }: {
  disabled: boolean
  distro: WslDistribution | undefined
  path: string
  change(distro: WslDistribution | undefined, path: string): void
}) {
  const [distros, setDistros] = useState<WslDistribution[] | null>(null)
  const [listing, setListing] = useState<WslDirectory | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<PickerFailure | null>(null)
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

  return <div className="wsl-picker">
    <label htmlFor="wsl-distro">Linux distribution</label>
    <select id="wsl-distro" value={distro?.guid ?? ''} disabled={disabled || !distros?.length}
      onChange={event => void browse(distros?.find(d => d.guid === event.target.value), null)}>
      <option value="">{!distros && !failure ? 'Looking for distributions…' : 'Choose a distribution'}</option>
      {distros?.map(d => <option key={d.guid} value={d.guid}>{d.name}</option>)}
    </select>
    {distro && <>
      <label htmlFor="wsl-folder">Linux folder</label>
      <div className="wsl-path">
        <button type="button" aria-label="Home folder" title="Home folder" disabled={disabled || busy} onClick={() => void browse(distro, null)}><House size={16} /></button>
        <button type="button" aria-label="Parent folder" title="Parent folder" disabled={disabled || busy || !path || path === '/'}
          onClick={() => void browse(distro, path.slice(0, path.lastIndexOf('/')) || '/')}><ArrowUp size={16} /></button>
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
    </>}
    {failure ? <div className="wsl-failure">
      <p className="input-dialog-error" role="alert" id="wsl-error">{failure.message}</p>
      <button type="button" aria-describedby="wsl-error" disabled={disabled || busy} onClick={retry}>Retry</button>
    </div> : <p className="fork-hint">Browsing requires Linux Node.js 24 or later. To start a session, install and sign in to your agent CLI inside WSL.</p>}
  </div>
}
