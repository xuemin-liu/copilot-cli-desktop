import { useEffect, useRef, useState } from 'react'
import type { FormEvent, JSX } from 'react'
import type { CrewDesktopView, CrewWakePreference } from '../../main/crew.js'
import { sessionCliLabel } from '../../main/session-cli.js'
import { errorMessage } from '../errors.js'
import { CrewTaskPanel } from './CrewTaskPanel.js'

export function CrewDialog({ onClose, onNewSession }: { onClose(): void; onNewSession(): void }): JSX.Element {
  const box = useRef<HTMLDialogElement>(null)
  const [view, setView] = useState<CrewDesktopView | null>(null)
  const [crewId, setCrewId] = useState<string | null>(null)
  const [tabId, setTabId] = useState('')
  const [code, setCode] = useState('')
  const [objective, setObjective] = useState('')
  const [pending, setPending] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [section, setSection] = useState<'messages' | 'tasks'>('messages')
  const selected = crewId === null || view?.selected?.id === crewId ? view?.selected : null
  const selectedTabId = view?.tabs.some(tab => tab.tabId === tabId) ? tabId : ''
  const pairingCode = code.trim().toUpperCase()
  const canPair = selectedTabId !== '' && /^[0-9A-F]{8}$/.test(pairingCode)

  useEffect(() => {
    const dialog = box.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])

  useEffect(() => {
    if (pending) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    async function load(): Promise<void> {
      try {
        const result = await window.copilotDesktop.crew.view(crewId)
        if (!stopped) {
          setView(result)
          setLoadError(null)
        }
      } catch (error) {
        if (!stopped) setLoadError(errorMessage(error))
      } finally {
        if (!stopped) timer = setTimeout(() => void load(), 1500)
      }
    }
    void load()
    return () => { stopped = true; clearTimeout(timer) }
  }, [crewId, pending])

  async function run(action: () => Promise<void>): Promise<void> {
    setPending(true)
    setActionError(null)
    try { await action() }
    catch (error) { setActionError(errorMessage(error)) }
    finally { setPending(false) }
  }

  function create(event: FormEvent): void {
    event.preventDefault()
    void run(async () => {
      const crew = await window.copilotDesktop.crew.create(objective)
      setCrewId(crew.id)
      setObjective('')
    })
  }

  function pair(event: FormEvent): void {
    event.preventDefault()
    if (!selected || !canPair) return
    void run(async () => {
      await window.copilotDesktop.crew.pair(selected.id, selectedTabId, pairingCode)
      setCode('')
      setTabId('')
    })
  }

  function remove(): void {
    if (!selected || !window.confirm('Remove this Crew and its messages, tasks, and artifacts?')) return
    void run(async () => {
      await window.copilotDesktop.crew.remove(selected.id)
      setCrewId(null)
    })
  }

  return (
    <dialog ref={box} className="input-dialog crew-dialog" aria-labelledby="crew-heading"
      onCancel={event => { event.preventDefault(); if (!pending) onClose() }}>
      <div className="crew-heading">
        <h2 id="crew-heading">Crew</h2>
        <div className="crew-heading-actions">
          <button type="button" disabled={pending} onClick={onNewSession}>New session</button>
          <button type="button" disabled={pending} onClick={onClose}>Close</button>
        </div>
      </div>
      <div className="crew-controls">
        {!!view?.crews.length && (
          <label>Active Crew
            <select value={crewId ?? view.selected?.id ?? ''} disabled={pending}
              onChange={event => { setCrewId(event.target.value); setCode(''); setTabId(''); setActionError(null) }}>
              {view.crews.map(crew => <option key={crew.id} value={crew.id}>{crew.objective}</option>)}
            </select>
          </label>
        )}
        <form className="crew-inline-form" onSubmit={create}>
          <label>Crew objective
            <input value={objective} onChange={event => setObjective(event.target.value)} required maxLength={120} disabled={pending} />
          </label>
          <button type="submit" className="primary-button" disabled={pending || objective.trim().length === 0}>Create Crew</button>
        </form>
      </div>
      {view && !view.url && <p role="status">The Crew MCP server is unavailable.</p>}
      {view?.url && (
        <details className="crew-connection-details">
          <summary>Connect a CLI</summary>
          <p>Configure the CLI’s <code>crew</code> MCP server with this HTTP address, then reconnect or resume the session.</p>
          <div className="crew-endpoint">
            <code>{view.url}</code>
            <button type="button" onClick={() => {
              void window.copilotDesktop.copyText(view.url!).then(() => setCopied(true)).catch(error => setActionError(errorMessage(error)))
            }}>{copied ? 'Copied' : 'Copy address'}</button>
          </div>
          {view.fallbackPort && <p>Desktop picked a temporary port. Check the address again after restarting Desktop.</p>}
        </details>
      )}
      {selected && (
        <div className="crew-sections" role="group" aria-label="Crew section">
          <button type="button" aria-pressed={section === 'messages'} disabled={pending} onClick={() => setSection('messages')}>Messages</button>
          <button type="button" aria-pressed={section === 'tasks'} disabled={pending} onClick={() => setSection('tasks')}>Tasks</button>
        </div>
      )}
      {selected && section === 'tasks' && <CrewTaskPanel key={selected.id} crew={selected} pending={pending} run={run} />}
      {selected && section === 'messages' && (
        <div className="crew-grid">
          <section aria-labelledby="crew-members">
            <h3 id="crew-members">Members</h3>
            <ul className="crew-members">
              {selected.members.map(member => {
                const preference = member.idleWake
                const setWake = (value: CrewWakePreference | null): void =>
                  void run(() => window.copilotDesktop.crew.setWake(selected.id, member.id, value))
                return (
                  <li key={member.id}>
                    <div>
                      <strong>{member.title}</strong>
                      <small>{member.workspace} · {sessionCliLabel(member.provider)}{member.model && ` · ${member.model}`}</small>
                      <small>{member.waiting ? 'Waiting for work' : member.connected ? 'Connected' : 'Disconnected'}</small>
                      {(member.provider === 'claude' || member.provider === 'codex') ? (
                        <div className="crew-wake-controls">
                          <label><input type="checkbox" checked={!!preference} disabled={pending}
                            onChange={event => setWake(event.target.checked ? { minutes: 10, inbox: false } : null)} /> Allow idle wake</label>
                          {preference && (
                            <>
                              <label>Maximum lease
                                <select value={preference.minutes} disabled={pending}
                                  onChange={event => setWake({ ...preference, minutes: Number(event.target.value) })}>
                                  {Array.from(new Set([1, 5, 10, 15, 30, preference.minutes])).sort((a, b) => a - b)
                                    .map(minutes => <option key={minutes} value={minutes}>{minutes} min</option>)}
                                </select>
                              </label>
                              <label><input type="checkbox" checked={preference.inbox} disabled={pending}
                                onChange={event => setWake({ ...preference, inbox: event.target.checked })} /> Include unread messages</label>
                            </>
                          )}
                          {member.wake && <small className="crew-wake-status">{member.wake.detail}</small>}
                        </div>
                      ) : <small>Checks Crew during an active turn.</small>}
                    </div>
                    <button type="button" aria-label={`Remove ${member.title} from Crew`} disabled={pending}
                      onClick={() => void run(() => window.copilotDesktop.crew.leave(selected.id, member.id))}>Remove</button>
                  </li>
                )
              })}
            </ul>
            {view?.url && (
              <form className="crew-add" onSubmit={pair}>
                <p>Run <code>crew_join</code> in the session. Enter the code it returns to approve pairing.</p>
                <label>Session
                  <select value={selectedTabId} required disabled={pending} onChange={event => setTabId(event.target.value)}>
                    <option value="">Select an open session</option>
                    {view.tabs.map(tab => <option key={tab.tabId} value={tab.tabId}>{tab.workspace} · {tab.title} ({sessionCliLabel(tab.provider)})</option>)}
                  </select>
                </label>
                {!view.tabs.length && <p>Start a conversation in a local CLI tab to register it here.</p>}
                <div className="crew-inline-form">
                  <label>Pairing code
                    <input value={code} required onChange={event => setCode(event.target.value)}
                      autoComplete="off" spellCheck={false} disabled={pending} />
                  </label>
                  <button type="submit" className="primary-button" disabled={pending || !canPair}>Pair session</button>
                </div>
              </form>
            )}
            {!selected.members.length && <button type="button" className="crew-remove" disabled={pending} onClick={remove}>Remove Crew</button>}
          </section>
          <section aria-labelledby="crew-timeline">
            <h3 id="crew-timeline">Timeline</h3>
            {selected.timeline.length === 0 ? <p>No messages yet.</p> : (
              <ol className="crew-timeline" aria-live="polite">
                {selected.timeline.toReversed().map(message => (
                  <li key={message.sequence}>
                    <div className="crew-message-header">
                      <strong>{message.sender.title} → {message.recipient?.title ?? 'Everyone'}</strong>
                      <time dateTime={new Date(message.sentAt).toISOString()}>{new Date(message.sentAt).toLocaleString()}</time>
                    </div>
                    <p>{message.text}</p>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </div>
      )}
      {(actionError || loadError) && <p className="input-dialog-error" role="alert">{actionError ?? loadError}</p>}
      {!view && !loadError && <p role="status">Loading Crew…</p>}
    </dialog>
  )
}
