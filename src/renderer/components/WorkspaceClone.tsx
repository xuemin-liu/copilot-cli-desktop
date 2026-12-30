import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { CloneProblem, parseCloneSource, type ClonePhase, type CloneProgress } from '../../main/workspace-clone-source.js'
import type { WslDistribution } from '../../main/wsl-location.js'
import { WslPicker } from './WslPicker.js'

const steps: Record<ClonePhase, string> = {
  choosing: 'Choose a parent folder and confirm the clone…',
  checking: 'Checking the destination and Git settings…',
  cloning: 'Downloading the repository…',
  resolving: 'Resolving changes…',
  checkout: 'Checking out files…',
  verifying: 'Verifying the repository…',
  adding: 'Adding the workspace…',
}

/**
 * Keep the request alive until Git settles, including after Escape. The main process owns both native dialogs.
 * `wslAvailable` adds the choice to clone inside a WSL distribution, where the form itself picks the parent folder.
 */
export function useWorkspaceClone(open: boolean, close: () => void, wslAvailable = false) {
  const active = useRef<string | null>(null)
  const [source, setSource] = useState('')
  const [folder, setFolder] = useState('')
  const [intoWsl, setIntoWsl] = useState(false)
  const [distro, setDistro] = useState<WslDistribution | undefined>()
  const [parent, setParent] = useState('')
  const [progress, setProgress] = useState<CloneProgress | null>(null)
  const phase = progress?.phase
  const [cancelling, setCancelling] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  useLayoutEffect(() => {
    if (!open) return
    return () => {
      const id = active.current
      active.current = null
      if (id) void window.copilotDesktop.cancelWorkspaceClone(id).catch(() => {})
      setSource('')
      setFolder('')
      setIntoWsl(false)
      setDistro(undefined)
      setParent('')
      setProgress(null)
      setCancelling(false)
      setError(null)
    }
  }, [open])

  const wsl = wslAvailable && intoWsl
  const submit = async () => {
    if (!open || active.current) return
    try { parseCloneSource(source, folder) }
    catch (problem) {
      setError(problem instanceof CloneProblem ? problem.message : 'Check the clone URL and new folder name.')
      return
    }
    const linux = wsl && distro && parent.startsWith('/') ? { distro, parent } : undefined
    if (wsl && !linux) {
      setError('Choose a distribution and a Linux parent folder.')
      return
    }
    const id = crypto.randomUUID()
    active.current = id
    setError(null)
    setProgress({ phase: 'choosing' })
    let off: (() => void) | undefined
    try {
      off = window.copilotDesktop.onWorkspaceCloneProgress(event => {
        if (event.id === id && active.current === id) setProgress(event)
      })
      const result = await window.copilotDesktop.cloneWorkspace(id, source, folder, linux)
      if (active.current !== id) return
      if (result.status === 'added') {
        setNotice(result.notice)
        close()
      } else if (result.status === 'failed') setError(result.message)
    } catch {
      if (active.current === id) setError('Could not confirm the clone result. Check the destination before trying again.')
    } finally {
      off?.()
      if (active.current === id) {
        active.current = null
        setProgress(null)
        setCancelling(false)
      }
    }
  }
  const cancel = useCallback(() => {
    const id = active.current
    if (!id || cancelling || phase === 'adding') return
    setCancelling(true)
    void window.copilotDesktop.cancelWorkspaceClone(id).catch(() => {
      if (active.current !== id) return
      setCancelling(false)
      setError('Could not cancel the clone. Wait for Git to finish or try cancelling again.')
    })
  }, [cancelling, phase])

  let suggested = 'Use the repository name'
  // The folder that a clone into WSL would create. Until the address names one, any name inside the parent will do.
  let created = 'repo'
  if (open && source) {
    try { suggested = parseCloneSource(source).folder } catch { /* Explain incomplete input on submit. */ }
    try { created = parseCloneSource(source, folder).folder } catch { /* As above. */ }
  }
  return {
    submit, cancel, pending: !!phase,
    notice: notice && <div className="agent-switch-notice" role="status">
      <span>{notice}</span>
      <button type="button" className="icon-button" aria-label="Dismiss clone notice" onClick={() => setNotice(null)}>×</button>
    </div>,
    fields: open && <div className="workspace-clone">
      <label htmlFor="clone-source">Repository URL</label>
      {/* A single-line input silently joins multiple pasted lines. Keep them for validation. */}
      <textarea id="clone-source" rows={2} disabled={!!phase} spellCheck={false} autoComplete="off"
        placeholder="https://github.com/owner/repo.git" value={source} aria-describedby="clone-hint"
        onChange={event => { setSource(event.target.value); setError(null) }} />
      <p id="clone-hint">Use HTTPS or SSH without credentials. You can also paste <code>git clone URL</code> or <code>gh repo clone owner/repo</code>.</p>
      <label htmlFor="clone-folder">New folder name (optional)</label>
      <input id="clone-folder" disabled={!!phase} spellCheck={false} autoComplete="off" placeholder={suggested} value={folder}
        onChange={event => { setFolder(event.target.value); setError(null) }} />
      {wslAvailable && <>
        <label htmlFor="clone-where">Clone into</label>
        <select id="clone-where" disabled={!!phase} value={intoWsl ? 'wsl' : 'host'}
          onChange={event => { setIntoWsl(event.target.value === 'wsl'); setError(null) }}>
          <option value="host">This computer</option>
          <option value="wsl">WSL</option>
        </select>
        {/* A listing that arrives after the clone started must not change what is shown as its destination. */}
        {intoWsl && <WslPicker cloneName={created} disabled={!!phase} distro={distro} path={parent}
          change={(next, value) => { if (!active.current) { setDistro(next); setParent(value); setError(null) } }} />}
      </>}
      <p role="status">{phase ? cancelling ? 'Cancelling…' : phase === 'choosing' && wsl ? 'Confirm the clone…' : steps[phase]
        : wsl ? 'A confirmation with the source and the new Linux folder comes next. Git in the distribution uses its own sign-in.'
          : 'Choose a local parent folder next. Review the source and destination before cloning.'}
        {!cancelling && progress?.percent !== undefined && ' ' + progress.percent + '%'}
      </p>
      {error && <p className="input-dialog-error" role="alert">{error}</p>}
    </div>,
    actions: open && <div className="input-dialog-actions">
      <button type="button" disabled={cancelling || phase === 'adding'} onClick={phase ? cancel : close}>{phase ? 'Cancel clone' : 'Cancel'}</button>
      <button type="submit" className="primary-button" disabled={!!phase || !source.trim() || (wsl && (!distro || !parent.startsWith('/')))}>
        {wsl ? 'Clone into this Linux folder…' : 'Choose parent folder…'}</button>
    </div>,
  }
}
