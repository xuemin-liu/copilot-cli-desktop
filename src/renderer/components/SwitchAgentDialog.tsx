import { useDisabledClis } from '../disabled-clis.js'
import { useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import type { AgentSwitchPreview, AgentSwitchResult } from '../../main/session-agent-switch.js'
import { sessionCliLabel, type SessionCli } from '../../main/session-cli.js'
import { MAX_SESSION_TITLE_CHARS } from '../../main/session-name.js'
import { cleanTransferText } from '../../main/session-transfer-format.js'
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
  const blocked = useDisabledClis()
  const [cli, setCli] = useState<SessionCli | ''>('')
  const [title, setTitle] = useState('')
  const [normalized, setNormalized] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(false)
  const choice = preview?.choices.find(item => item.cli === cli)
  const ready = !!choice && !blocked.includes(choice.cli) && !choice.error && !!title.trim() && !!preview?.transfer.text.trim() && !pending && !atLimit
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
    setRetry(false)
    void window.copilotDesktop.previewAgentSwitch(tabId).then(data => {
      if (closed) { cancel(data.token); return }
      token = data.token
      const available = data.choices.filter(item => !blocked.includes(item.cli) && !item.error)
      const preferred = data.transfer.cli === 'claude' ? 'codex' : 'claude'
      setCli(available.find(item => item.cli === preferred)?.cli ?? available[0]?.cli ?? '')
      const name = cleanTitle(data.title)
      setTitle(name)
      setNormalized(name !== data.title)
      setPreview(data)
    }, cause => { if (!closed) setError(errorMessage(cause)) })
    return () => { closed = true; if (token) cancel(token) }
  }, [tabId, revision])

  useLayoutEffect(() => {
    if (preview) dialog.current?.querySelector('select')?.focus()
  }, [preview])

  async function start(): Promise<void> {
    if (!preview || !cli || !ready) return
    setPending(true)
    try {
      const result = await window.copilotDesktop.switchSessionAgent(preview.token, cli, title.trim())
      if (result.retry) setRetry(true)
      else onClose(result)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally { setPending(false) }
  }

  const dismiss = () => { if (!pending) onClose() }
  return <dialog ref={dialog} className="input-dialog switch-agent-dialog" aria-labelledby="switch-agent-heading"
    closedby={pending ? 'none' : 'closerequest'}
    onCancel={event => { event.preventDefault(); dismiss() }}>
    <h2 id="switch-agent-heading">Switch AI agent</h2>
    {!preview && !error && <p role="status">Checking the session folder and available agents…</p>}
    {preview && <>
      <p><strong>{sessionCliLabel(preview.transfer.cli)}</strong> stays open. The new agent continues in the same folder with the conversation below.</p>
      <div className="switch-agent-fields">
        <label>Switch to
          <select disabled={pending || retry} value={cli} onChange={event => setCli(event.target.value as SessionCli)}>
            {!cli && <option value="">No other CLI available</option>}
            {preview.choices.map(item => <option key={item.cli} value={item.cli} disabled={blocked.includes(item.cli) || !!item.error}>
              {item.label}{blocked.includes(item.cli) ? ' (disabled)' : item.error ? ' (unavailable)' : ''}
            </option>)}
          </select>
        </label>
        <label>Session name
          <input disabled={pending || retry} maxLength={MAX_SESSION_TITLE_CHARS} value={title}
            onChange={event => {
              const name = cleanTitle(event.target.value)
              if (name !== event.target.value) setNormalized(true)
              setTitle(name)
            }} />
        </label>
      </div>
      <div className="switch-agent-details">
        <span>Folder</span><bdi>{preview.folder}</bdi>
        {choice && <><span>Permissions</span><span>{choice.permissions}</span>
          <span>Model</span><span>{choice.settings}</span></>}
      </div>
      {!cli && <p role="alert">Enable or install another supported CLI to switch agents.</p>}
      {atLimit && !pending && <p role="alert">Close a session to make room for a new tab.</p>}
      <label className="switch-agent-context">Conversation
        <small>{preview.transfer.partial ? 'Condensed history' : 'Saved messages'}</small>
        <textarea rows={7} readOnly value={preview.transfer.text} />
      </label>
      {normalized && <p role="status">Hidden formatting in the session name was removed.</p>}
      {preview.transfer.partial && <p>Long messages were shortened. Review the excerpts before switching.</p>}
      <p>Switch shares this text with {choice?.label ?? 'the selected agent'} and saves it in its native history.
        {cli !== 'copilot' && ' The agent will acknowledge it in a model turn that may use quota.'}</p>
      {pending && <p role="status">Checking the conversation and preparing {choice?.label}…</p>}
      {retry && !pending && <p role="alert">The destination session could not be verified or opened. Retry checks the same session.</p>}
    </>}
    {error && <p className="input-dialog-error" role="alert">{error}</p>}
    <div className="input-dialog-actions">
      <button type="button" disabled={pending} onClick={dismiss}>Cancel</button>
      {error ? <button type="button" onClick={() => setRevision(value => value + 1)}>Reload conversation</button>
        : preview && <button type="button" className="primary-button" disabled={!ready}
          onClick={() => void start()}>{pending ? 'Switching…' : retry ? 'Retry' : 'Switch'}</button>}
    </div>
  </dialog>
}
