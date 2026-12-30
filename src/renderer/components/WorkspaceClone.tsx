import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { CloneProblem, parseCloneSource, type ClonePhase, type CloneProgress } from '../../main/workspace-clone-source.js'

const steps: Record<ClonePhase, string> = {
  choosing: 'Choose a parent folder and confirm the clone…',
  checking: 'Checking the destination and Git settings…',
  cloning: 'Downloading the repository…',
  resolving: 'Resolving changes…',
  checkout: 'Checking out files…',
  verifying: 'Verifying the repository…',
  adding: 'Adding the workspace…',
}

/** Keep the request alive until Git settles, including after Escape. The main process owns both native dialogs. */
export function useWorkspaceClone(open: boolean, close: () => void) {
  const active = useRef<string | null>(null)
  const [source, setSource] = useState('')
  const [folder, setFolder] = useState('')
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
      setProgress(null)
      setCancelling(false)
      setError(null)
    }
  }, [open])

  const submit = async () => {
    if (!open || active.current) return
    try { parseCloneSource(source, folder) }
    catch (problem) {
      setError(problem instanceof CloneProblem ? problem.message : 'Check the clone URL and new folder name.')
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
      const result = await window.copilotDesktop.cloneWorkspace(id, source, folder)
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
  if (open && source) {
    try { suggested = parseCloneSource(source).folder } catch { /* Explain incomplete input on submit. */ }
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
      <p role="status">{phase ? cancelling ? 'Cancelling…' : steps[phase] : 'Choose a local parent folder next. Review the source and destination before cloning.'}
        {!cancelling && progress?.percent !== undefined && ' ' + progress.percent + '%'}
      </p>
      {error && <p className="input-dialog-error" role="alert">{error}</p>}
    </div>,
    actions: open && <div className="input-dialog-actions">
      <button type="button" disabled={cancelling || phase === 'adding'} onClick={phase ? cancel : close}>{phase ? 'Cancel clone' : 'Cancel'}</button>
      <button type="submit" className="primary-button" disabled={!!phase || !source.trim()}>Choose parent folder…</button>
    </div>,
  }
}
