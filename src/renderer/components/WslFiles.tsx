import { useEffect, useRef, useState, type JSX } from 'react'
import { createPortal } from 'react-dom'
import { Paperclip } from 'lucide-react'
import type { DesktopSessionTab } from '../../main/types.js'
import type { FileAction, FileChoice, FilePicker, FileTarget } from '../../main/wsl-attachments.js'
import type { WorkspaceFolderListing } from '../../main/workspace-folder.js'
import { sessionCliLabel } from '../../main/session-cli.js'

export function AttachFiles({ tab }: { tab: DesktopSessionTab }): JSX.Element | null {
  const [target, setTarget] = useState<FileTarget | null>(null)
  if (!tab.wslDistro || tab.remote || tab.tempReviewer || tab.reviewer || tab.sideChat) return null
  const count = tab.wslAttachmentCount ?? 0
  const label = count ? 'Insert ' + count + ' pending files' : tab.wslAttachmentError ? 'Check disconnected files' : 'Attach files'
  return <>
    <button type="button" title={label} aria-label={label} disabled={tab.status !== 'running'}
      className="wsl-attach" onClick={() => setTarget({ tabId: tab.id, processId: tab.processId, sessionId: tab.lastSessionId })}>
      <Paperclip size={15} />{count || (tab.wslAttachmentError ? '!' : '')}
    </button>
    {target && <WslFiles target={target} close={() => setTarget(null)} />}
  </>
}

export function WslFiles({ target, close }: { target: FileTarget; close(): void }): JSX.Element {
  const modal = useRef<HTMLDialogElement>(null)
  const [picker, setPicker] = useState<FilePicker>()
  const [files, setFiles] = useState<FileChoice[]>([])
  const [folder, setFolder] = useState('')
  const [listing, setListing] = useState<WorkspaceFolderListing>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const fresh = 'profileId' in target
  const pending = picker?.pending ?? []
  const api = window.copilotDesktop
  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try { await work() } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy(false) }
  }
  useEffect(() => {
    const dialog = modal.current!
    dialog.showModal()
    let gone = false
    let token: string | undefined
    const cancel = () => {
      if (token) void api.wslFileAction(token, { kind: 'cancel' }).catch(() => {})
    }
    void run(async () => {
      const result = await api.wslFiles(target)
      token = result.token
      if (gone) cancel()
      else setPicker(result)
    })
    return () => { gone = true; cancel(); dialog.close() }
  }, [target])

  const action = (request: FileAction) => api.wslFileAction(picker!.token, request)
  const browse = (path: string) => run(async () => {
    const result = await action({ kind: 'list', path }) as WorkspaceFolderListing
    setListing(result)
    setFolder(path)
  })
  const add = (choices: FileChoice[]) => {
    if (files.length + choices.length > 10) setError('Choose up to 10 files at a time.')
    else setFiles([...files, ...choices])
  }
  const submit = () => run(async () => {
    // Leave the terminal visible behind the native prompt confirmation.
    const dialog = modal.current!
    if (pending.length) dialog.style.visibility = 'hidden'
    try {
      const result = await action(pending.length ? { kind: 'insert' } : { kind: 'stage', files }) as FilePicker
      if (fresh || !result.pending.length) close()
      else { setFiles([]); setPicker(result) }
    } finally { dialog.style.visibility = '' }
  })
  return createPortal(<dialog ref={modal} className="wsl-files" aria-label="Attach files"
    onCancel={event => { event.preventDefault(); if (!busy) close() }} onKeyDown={event => event.stopPropagation()}>
    <div className="input-dialog">
      <h2>{fresh ? 'Start ' + sessionCliLabel(target.options.cli ?? 'copilot') + ' with files' : 'Attach files'}</h2>
      {picker && <p><bdi>{picker.folder}</bdi>{fresh && target.options.worktree && ' → new worktree'}</p>}
      {pending.length ? <>
        <p>Check the prompt, then insert these paths. You decide when to send. The CLI may ask permission to read them.</p>
        {pending.map(file => <div className="wsl-choice" key={file.path}>
          <span><bdi>{file.label}</bdi><br /><code>{file.path}</code></span>
          <button disabled={busy} onClick={() => void run(async () => {
            setPicker(await action({ kind: 'remove', path: file.path }) as FilePicker)
          })}>Remove</button>
        </div>)}
      </> : <>
        <p>Choose up to 10 files (8 MiB total). UTF-8 text, PNG, JPEG, GIF and WebP.
          {fresh ? ' After launch, select the paperclip at the prompt to insert the paths.' : ' Review the Linux copies before inserting.'}</p>
        <div className="wsl-choice">
          <button disabled={busy || !picker} onClick={() => void browse('')}>Browse Linux folder</button>
          <button disabled={busy || !picker} onClick={() => void run(async () => add(await action({ kind: 'windows' }) as FileChoice[]))}>Choose Windows files…</button>
        </div>
        {listing && <div className="wsl-list">
          {folder && <button disabled={busy} onClick={() => void browse(folder.split('/').slice(0, -1).join('/'))}>↑ Up from <bdi>{folder}</bdi></button>}
          {listing.entries.map(entry => {
            const path = (folder ? folder + '/' : '') + entry.name
            const directory = entry.kind === 'folder'
            return <button key={path} disabled={busy || files.some(file => 'linux' in file && file.linux === path)}
              onClick={() => directory ? void browse(path) : add([{ linux: path }])}>
              {directory ? '▸ ' : '+ '}<bdi>{entry.name}</bdi>
            </button>
          })}
          {!listing.entries.length && <p>No files here.</p>}
          {listing.truncated && <p>Only part of this folder is shown.</p>}
        </div>}
        {files.map((file, i) => <div className="wsl-choice" key={i}>
          <bdi>{'linux' in file ? file.linux : file.label}</bdi>
          <button disabled={busy} onClick={() => setFiles(files.filter((_, index) => i !== index))}>Remove</button>
        </div>)}
      </>}
      {(error || picker?.error) && <p className="input-dialog-error" role="alert">{error || picker?.error}</p>}
      <div className="input-dialog-actions">
        <button disabled={busy} onClick={close}>{pending.length ? 'Later' : 'Cancel'}</button>
        <button className="primary-button" disabled={busy || (!pending.length && !files.length)} onClick={submit}>
          {busy ? 'Working…' : pending.length ? 'Insert paths…' : fresh ? 'Start session' : 'Copy to session'}
        </button>
      </div>
    </div>
  </dialog>, document.body)
}
