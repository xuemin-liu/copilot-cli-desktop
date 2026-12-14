import { useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import type { AgentSwitchPreview, AgentSwitchResult } from '../../main/session-agent-switch.js'
import { sessionCliLabel, type SessionCli } from '../../main/session-cli.js'
import { MAX_SESSION_TITLE_CHARS } from '../../main/session-name.js'
import { cleanTransferText, MAX_TRANSFER_CHARS } from '../../main/session-transfer-format.js'
import { errorMessage } from '../errors.js'

function cleanTitle(value: string): string {
  return cleanTransferText(value.slice(0, MAX_SESSION_TITLE_CHARS)).replace(/[\n\t]/g, ' ')
}

export function SwitchAgentDialog({ tabId, atLimit, onClose }: {
  tabId: string
  atLimit: boolean
  onClose: (result?: AgentSwitchResult) => void
}): JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null)
  const [revision, setRevision] = useState(0)
  const [preview, setPreview] = useState<AgentSwitchPreview | null>(null)
  const [cli, setCli] = useState<SessionCli | ''>('')
  const [title, setTitle] = useState('')
  const [text, setText] = useState('')
  const [normalized, setNormalized] = useState(false)
  const [reviewed, setReviewed] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [launched, setLaunched] = useState<AgentSwitchResult | null>(null)
  const choice = preview?.choices.find(item => item.cli === cli)
  const transfer = preview && { ...preview.transfer, text, partial: preview.transfer.partial || text !== preview.transfer.text }
  const ready = !!choice && !choice.error && !!title.trim() && reviewed && !pending && !error && !atLimit

  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])

  useEffect(() => {
    let closed = false
    let token: string | undefined
    const cancel = (key: string) => { void window.copilotDesktop.cancelAgentSwitch(key).catch(() => {}) }
    setPreview(null)
    setError('')
    setReviewed(false)
    void window.copilotDesktop.previewAgentSwitch(tabId).then(data => {
      if (closed) { cancel(data.token); return }
      token = data.token
      const available = data.choices.filter(item => !item.error)
      const preferred = data.transfer.cli === 'claude' ? 'codex' : 'claude'
      setCli(available.find(item => item.cli === preferred)?.cli ?? available[0]?.cli ?? '')
      const name = cleanTitle(data.title)
      setTitle(name)
      setText(data.transfer.text)
      setNormalized(name !== data.title)
      setPreview(data)
    }, cause => { if (!closed) setError(errorMessage(cause)) })
    return () => { closed = true; if (token) cancel(token) }
  }, [tabId, revision])

  useLayoutEffect(() => {
    if (preview) dialog.current?.querySelector('select')?.focus()
  }, [preview])

  async function start(copy: boolean): Promise<void> {
    if (!preview || !cli || !ready || (copy && !text.trim())) return
    setPending(true)
    try {
      const result = await window.copilotDesktop.switchSessionAgent(preview.token, cli, title.trim(), copy ? transfer : null)
      if (result.copy === 'failed') setLaunched(result)
      else onClose(result)
    } catch (cause) {
      setError(errorMessage(cause))
      setReviewed(false)
    } finally { setPending(false) }
  }

  async function retryCopy(): Promise<void> {
    if (!preview || !launched || !transfer || pending) return
    setPending(true)
    try {
      const result = await window.copilotDesktop.retryAgentSwitchCopy(preview.token, transfer)
      if (result.copy === 'failed') setError('Clipboard still unavailable.')
      else onClose(result)
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setPending(false) }
  }

  const dismiss = () => { if (!pending) onClose(launched ?? undefined) }
  return <dialog ref={dialog} className="input-dialog switch-agent-dialog" aria-labelledby="switch-agent-heading"
    closedby={pending ? 'none' : 'closerequest'}
    onCancel={event => { event.preventDefault(); dismiss() }}>
    <h2 id="switch-agent-heading">Switch AI agent</h2>
    {!preview && !error && <p role="status">Checking the session folder and available agents…</p>}
    {preview && <>
      <p><strong>{sessionCliLabel(preview.transfer.cli)}</strong> stays open. The new tab shares the same files and has
        its own history. Wait for any edits to finish before asking another agent to work.</p>
      <div className="switch-agent-fields">
        <label>Switch to
          <select disabled={pending || !!launched} value={cli}
            onChange={event => { setCli(event.target.value as SessionCli); setReviewed(false) }}>
            {!cli && <option value="">No other CLI available</option>}
            {preview.choices.map(item => <option key={item.cli} value={item.cli} disabled={!!item.error}>
              {item.label}{item.error ? ' (unavailable)' : ''}
            </option>)}
          </select>
        </label>
        <label>Session name
          <input disabled={pending || !!launched} maxLength={MAX_SESSION_TITLE_CHARS} value={title}
            onChange={event => {
              const name = cleanTitle(event.target.value)
              if (name !== event.target.value) setNormalized(true)
              setTitle(name)
              setReviewed(false)
            }} />
        </label>
      </div>
      <div className="switch-agent-details">
        <span>Folder</span><bdi>{preview.folder}</bdi>
        {choice && <><span>Permissions</span><span>{choice.permissions}</span>
          <span>Model</span><span>{choice.settings}</span></>}
      </div>
      {!cli && <p role="alert">Install another supported CLI to switch agents.</p>}
      {atLimit && !pending && !launched && <p role="alert">Close a session to make room for a new tab.</p>}
      <label className="switch-agent-context">Conversation and notes <small>Optional · {text.length} / {MAX_TRANSFER_CHARS}</small>
        <textarea rows={7} spellCheck={false} value={text} maxLength={MAX_TRANSFER_CHARS} disabled={pending} readOnly={!!launched}
          placeholder="Describe the goal, progress and next steps."
          onChange={event => {
            const clean = cleanTransferText(event.target.value)
            if (clean !== event.target.value) setNormalized(true)
            setText(clean)
            setReviewed(false)
          }} />
      </label>
      {!preview.transfer.text ? <p role="status">No verified history is available. You can write notes or switch without copying.</p>
        : <p>{preview.transfer.partial && <strong>Partial history. </strong>}Check the conversation, especially after /resume or /clear.
          Recent replies may be missing.</p>}
      {normalized && <p role="status">Hidden formatting or control characters were replaced with spaces.</p>}
      {launched ? <p role="alert">The new tab opened, but copying failed. Retry or select the text to copy it manually.</p>
        : <>
          <p>Remove secrets and unsafe instructions. Clipboard history may sync across devices.
            You choose when to paste and send.</p>
          <label className="input-dialog-check">
            <input type="checkbox" checked={reviewed} disabled={pending || !!error}
              onChange={event => setReviewed(event.target.checked)} />
            I reviewed the destination and any text I want to copy.
          </label>
        </>}
    </>}
    {error && <p className="input-dialog-error" role="alert">{error}</p>}
    <div className="input-dialog-actions">
      <button type="button" disabled={pending} onClick={dismiss}>{launched ? 'Done' : 'Cancel'}</button>
      {launched ? <button type="button" className="primary-button" disabled={pending} onClick={() => void retryCopy()}>Retry copy</button>
        : error ? <button type="button" onClick={() => setRevision(value => value + 1)}>Reload saved text and settings</button>
        : preview && <>
          <button type="button" disabled={!ready} onClick={() => void start(false)}>Switch without copying</button>
          <button type="button" className="primary-button" disabled={!ready || !text.trim()}
            onClick={() => void start(true)}>{pending ? 'Switching…' : 'Copy & switch'}</button>
        </>}
    </div>
  </dialog>
}
