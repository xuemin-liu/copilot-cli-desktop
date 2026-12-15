import { useEffect, useRef, useState } from 'react'
import { ArrowUp, Folder, House } from 'lucide-react'
import type { WslDirectory, WslDistribution } from '../../main/wsl-location.js'

export function WslPicker({ disabled, distro, path, change }: {
  disabled: boolean
  distro: WslDistribution | undefined
  path: string
  change(distro: WslDistribution | undefined, path: string): void
}) {
  const [distros, setDistros] = useState<WslDistribution[] | null>(null)
  const [listing, setListing] = useState<WslDirectory | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const request = useRef(0)

  useEffect(() => {
    let stale = false
    window.copilotDesktop.wslDistributions().then(items => {
      if (stale) return
      setDistros(items)
      if (!items.length) setError('No registered WSL distributions were found.')
    }, cause => { if (!stale) setError(String(cause.message ?? cause)) })
    return () => { stale = true; request.current++ }
  }, [])

  async function browse(next: WslDistribution | undefined, folder: string | null) {
    const token = ++request.current
    change(next, '')
    setError(null)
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
        setError(cause instanceof Error ? cause.message : String(cause))
      }
    } finally {
      if (token === request.current) setBusy(false)
    }
  }

  return <div className="wsl-picker">
    <label htmlFor="wsl-distro">Linux distribution</label>
    <select id="wsl-distro" value={distro?.guid ?? ''} disabled={disabled || !distros?.length}
      onChange={event => void browse(distros?.find(d => d.guid === event.target.value), null)}>
      <option value="">{!distros && !error ? 'Looking for distributions…' : 'Choose a distribution'}</option>
      {distros?.map(d => <option key={d.guid} value={d.guid}>{d.name}</option>)}
    </select>
    {distro && <>
      <label htmlFor="wsl-folder">Linux folder</label>
      <div className="wsl-path">
        <button type="button" aria-label="Home folder" title="Home folder" disabled={disabled || busy} onClick={() => void browse(distro, null)}><House size={16} /></button>
        <button type="button" aria-label="Parent folder" title="Parent folder" disabled={disabled || busy || !path || path === '/'}
          onClick={() => void browse(distro, path.slice(0, path.lastIndexOf('/')) || '/')}><ArrowUp size={16} /></button>
        <input id="wsl-folder" disabled={disabled || busy} value={path} maxLength={4096} placeholder="/home/user/project"
          onChange={e => { change(distro, e.target.value); setListing(null); setError(null) }} />
        <button type="button" disabled={disabled || busy || !path} onClick={() => void browse(distro, path)}>Browse</button>
      </div>
      {busy && <p role="status">Reading folders in {distro.name}…</p>}
      {listing && <div className="wsl-folders" aria-label="Linux subfolders" role="group">
        {listing.folders.map(name => <button type="button" key={name} disabled={disabled}
          onClick={() => void browse(distro, (path === '/' ? '' : path) + '/' + name)}>
          <Folder size={15} aria-hidden="true" /><span>{name}</span>
        </button>)}
        {!listing.folders.length && <small>No subfolders</small>}
        {listing.truncated && <small>Some folders are hidden. Enter the full path above.</small>}
      </div>}
    </>}
    {error && <p className="input-dialog-error" role="alert">{error}</p>}
    <p className="fork-hint">Requires Linux Node.js 24 or later. Install and sign in to your CLI inside the distribution.</p>
  </div>
}
