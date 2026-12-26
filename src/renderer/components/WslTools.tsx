import { useState } from 'react'
import { sessionCliLabel } from '../../main/session-cli.js'
import type { WslDistribution } from '../../main/wsl-location.js'
import { WSL_DEFAULT_PATH, WSL_UPDATE_HELP, type WslToolInfo, type WslToolPreferences } from '../../main/wsl-tools.js'
import { errorMessage } from '../errors.js'

export function WslToolReport({ tools }: { tools: WslToolInfo[] }) {
  return <dl className="wsl-tool-report">{tools.map(({ tool, path, version, notes }) =>
    <div key={tool}>
      <dt>{tool === 'node' ? 'Node.js' : tool === 'git' ? 'Git' : sessionCliLabel(tool)}
        <span>{version ?? (path ? 'Unverified' : 'Unavailable')}</span></dt>
      <dd>
        {path && <code><bdi>{path}</bdi></code>}
        {notes.map(note => <p className="wsl-tool-note" key={note}>{note}</p>)}
        {tool !== 'node' && tool !== 'git' && <details><summary>How to update in Linux</summary>
          <p>{WSL_UPDATE_HELP[tool]}</p></details>}
      </dd>
    </div>)}</dl>
}

/** Mounted with the registration as its key. A late result belongs only to the old distribution. */
export function WslTools({ distro, disabled }: { distro: WslDistribution; disabled: boolean }) {
  const [settings, setSettings] = useState<WslToolPreferences>()
  const [draft, setDraft] = useState('')
  const [tools, setTools] = useState<WslToolInfo[]>()
  const [status, setStatus] = useState<string>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const locked = disabled || busy
  const pending = settings && settings.active.join(':') !== settings.saved.join(':')
  const changed = draft !== settings?.saved.join('\n')

  function update(next: WslToolPreferences) {
    setSettings(next)
    setDraft(next.saved.join('\n'))
    setTools(undefined)
  }

  async function run(action: 'load' | 'save' | 'reset' | 'inspect') {
    if (busy) return
    setBusy(true)
    setError(undefined)
    setStatus(action === 'inspect' ? 'Checking the active tools…' : action === 'load' ? 'Reading tool paths…' : 'Saving tool paths…')
    try {
      if (action === 'inspect') {
        setTools(undefined)
        setTools(await window.copilotDesktop.inspectWslTools(distro))
      } else if (action === 'load') {
        update(await window.copilotDesktop.wslToolPreferences(distro))
      } else {
        const paths = action === 'reset' ? [] : draft.replace(/\n$/, '').split('\n')
        const next = await window.copilotDesktop.saveWslToolPaths(distro, paths)
        update(next)
        if (next.active.join(':') === next.saved.join(':')) {
          setStatus('Saved. Recheck the tools or retry browsing with this search path.')
          return
        }
      }
      setStatus(undefined)
    } catch (cause) {
      setStatus(undefined)
      setError(errorMessage(cause))
    } finally { setBusy(false) }
  }

  return <details className="wsl-tools" onToggle={event => {
    if (event.currentTarget.open && !settings) void run('load')
  }}>
    <summary>Linux tools and search path</summary>
    {settings && <>
      <p>All Desktop workspaces in <strong>{distro.name}</strong> use this path. Add trusted Linux bin directories in search order,
        one per line. Use a version’s actual bin directory. A shim can choose a different version in a project.</p>
      <label htmlFor="wsl-tool-dirs">Search before the defaults</label>
      <textarea id="wsl-tool-dirs" rows={2} spellCheck={false} disabled={locked} value={draft}
        placeholder="/home/sam/.nvm/versions/node/v24.0.0/bin" onChange={e => { setDraft(e.target.value); setStatus(undefined) }} />
      {settings.problem && <p role="alert">{settings.problem}</p>}
      {pending && <p role="status" className="wsl-tool-note">Saved for the next Desktop restart because {distro.name} is in use.
        Finish your work and restart Desktop, or save again after closing sessions, terminals and other tools in this distribution.</p>}
      {!settings.problem && <p>Active search path<br /><code><bdi>{[...settings.active, WSL_DEFAULT_PATH].join(':')}</bdi></code></p>}
      <div className="wsl-tool-actions">
        <button type="button" disabled={locked || !draft || (!changed && !pending)} onClick={() => void run('save')}>Save paths</button>
        <button type="button" disabled={locked || (!settings.problem && !settings.saved.length && !pending && !draft)}
          onClick={() => void run('reset')}>Reset to defaults</button>
        <button type="button" disabled={locked || !!settings.problem} onClick={() => void run('inspect')}>Recheck active tools</button>
      </div>
      <p>Saving or checking can start {distro.name}. Recheck runs version and help commands outside the project.
        After an update, recheck and restart the affected tabs. For a new nvm version, change the bin directory too.</p>
    </>}
    {status && <p role="status">{status}</p>}
    {error && <p role="alert" className="input-dialog-error">{error}</p>}
    {tools && <WslToolReport tools={tools} />}
  </details>
}
