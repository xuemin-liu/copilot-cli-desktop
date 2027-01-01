import { useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { createPortal } from 'react-dom'
import { FileDiff, X } from 'lucide-react'
import type { DesktopSessionTab } from '../../main/types.js'
import type { PendingEdit } from '../../main/pending-edit.js'
import { changedLines } from '../pending-edit-lines.js'

export const editActionSlot = (id: string) => 'edit-action-' + id

export function previewKey(tab: DesktopSessionTab): string | null {
  if (tab.cli || tab.sideChat || tab.remote || tab.reviewer || tab.tempReviewer || tab.invalidWslWorktree
    || !tab.processId || !tab.lastSessionId || (tab.status !== 'running' && tab.status !== 'approval-needed')) return null
  return JSON.stringify([tab.id, tab.processId, tab.lastSessionId, tab.catalogId, tab.workspaceProfileId,
    tab.sessionCwd, tab.worktree?.path, tab.launchWorktreePath, tab.wslDistro, tab.wslWorktree?.path])
}

function Proposal({ edit }: { edit: PendingEdit }): JSX.Element {
  const changes = useMemo(() => changedLines(edit.before, edit.after), [edit])
  return <>
    <dl>
      <dt>Workspace</dt><dd><bdi>{edit.root}</bdi></dd>
      <dt>File</dt><dd><bdi>{edit.file}</bdi></dd>
      <dt>Request</dt><dd>{edit.requestId}</dd>
    </dl>
    <ol className="edit-changes" aria-label="Proposed line changes">
      {changes.map(({ kind, number, text, ending }) => <li key={kind + number} className={kind === 'Added' ? 'edit-added' : 'edit-removed'}>
        <span>{kind} {number}</span><code><bdi>{text}</bdi></code><small>{ending}</small>
      </li>)}
    </ol>
    <details>
      <summary>Complete proposal</summary>
      <h4>Before</h4><pre>{edit.before || <em>Empty file</em>}</pre>
      <h4>After</h4><pre>{edit.after || <em>Empty file</em>}</pre>
    </details>
  </>
}

/** Mounted only for the active terminal. A new native request needs a new click. */
export function PendingEditPreview({ tab, onVisibilityChange }: {
  tab: DesktopSessionTab
  onVisibilityChange: (open: boolean) => void
}): JSX.Element | null {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  const [edit, setEdit] = useState<PendingEdit | null | undefined>()
  const button = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  useLayoutEffect(() => { setSlot(document.getElementById(editActionSlot(tab.id))) }, [tab.id])
  const close = () => {
    setOpen(false)
    setEdit(undefined)
    button.current?.focus()
  }
  useLayoutEffect(() => {
    if (!open) return
    onVisibilityChange(true)
    panel.current?.focus()
    let stopped = false
    let first: PendingEdit | undefined
    let timer: number
    const stop = () => {
      stopped = true
      window.clearTimeout(timer)
      first = undefined
    }
    const invalidate = () => {
      stop()
      setEdit(null)
    }
    const refresh = async () => {
      // Expire even when a worker stalls or the terminal changes mid-read.
      timer = window.setTimeout(invalidate, first ? 1000 : 3000)
      const value = await window.copilotDesktop.readPendingEdit(tab.id).catch(() => null)
      if (stopped) return
      window.clearTimeout(timer)
      if (!value || value.sessionId !== tab.lastSessionId || (first && (first.requestId !== value.requestId
        || first.revision !== value.revision || first.root !== value.root || first.file !== value.file
        || first.before !== value.before || first.after !== value.after))) return invalidate()
      if (!first) {
        first = value
        setEdit(value)
      }
      timer = window.setTimeout(refresh, 400)
    }
    const input = (event: Event) => {
      if (event.target instanceof Element && event.target.closest('.xterm')) invalidate()
    }
    window.addEventListener('blur', invalidate)
    document.addEventListener('visibilitychange', invalidate)
    document.addEventListener('keydown', input, true)
    document.addEventListener('pointerdown', input, true)
    document.addEventListener('paste', input, true)
    void refresh()
    return () => {
      stop()
      onVisibilityChange(false)
      window.removeEventListener('blur', invalidate)
      document.removeEventListener('visibilitychange', invalidate)
      document.removeEventListener('keydown', input, true)
      document.removeEventListener('pointerdown', input, true)
      document.removeEventListener('paste', input, true)
    }
  }, [open, tab.id, tab.lastSessionId, onVisibilityChange])

  if (!slot) return null
  const panelId = 'pending-edit-' + tab.id
  return <>
    {createPortal(<button ref={button} type="button" className="icon-button edit-toggle"
      aria-expanded={open} aria-controls={open ? panelId : undefined}
      onMouseDown={event => event.preventDefault()}
      title="Preview proposed edit" aria-label="Preview proposed edit" onClick={() => open ? close() : setOpen(true)}>
      <FileDiff size={16} aria-hidden="true" />
    </button>, slot)}
    {open && <section ref={panel} tabIndex={0} id={panelId} className="pending-edit" aria-label="Proposed edit"
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() }
      }}>
      <header>
        <strong>Proposed edit</strong>
        <span>Copilot CLI{tab.wslDistro && ' · WSL ' + tab.wslDistro}</span>
        <button type="button" className="icon-button" aria-label="Close proposed edit" title="Close proposed edit (Esc)" onClick={close}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      {edit ? <>
        <p>Pending approval. Review and respond in the terminal below.</p>
        <Proposal edit={edit} />
      </> : <p role="status">{edit === undefined ? 'Checking the pending request…'
        : 'Preview unavailable. Check the native terminal for the current request.'}</p>}
    </section>}
  </>
}
