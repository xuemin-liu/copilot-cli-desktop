import { clockTime } from '../keep-going-format.js'
import { heldPromptError, sendHeldPrompt } from '../held-prompt.js'
import { useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import type { AttentionItem } from '../../main/workflow-attention.js'

export function NeedsYou({ items, compact, onExpand, onActivate, onOpenSession }: {
  items: readonly AttentionItem[]; compact: boolean; onExpand(): void; onActivate(tabId: string): void;onOpenSession?:(sessionId:string)=>Promise<unknown>
}): JSX.Element | null {
  const [open, setOpen] = useState(true)
  const [failure,setFailure]=useState<string|null>(null)
  const [seen, setSeen] = useState<Set<string>>(() => {
    try {
      const value: unknown = JSON.parse(localStorage.getItem('workflow-attention-seen') ?? '[]')
      return new Set(Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string').slice(-200) : [])
    } catch { return new Set() }
  })
  const previous = useRef(new Set<string>())
  useEffect(() => {
    const current = new Set(items.map(item => item.key))
    const removed = [...previous.current].filter(key => !current.has(key))
    previous.current = current
    if (!removed.length) return
    setSeen(value => {
      const next = new Set(value)
      for (const key of removed) next.delete(key)
      try { localStorage.setItem('workflow-attention-seen', JSON.stringify([...next])) } catch { /* memory-only */ }
      return next
    })
  }, [items])
  if (!items.length) return null
  const unread = items.filter(item => !seen.has(item.key)).length
  const activate = (item: AttentionItem): void => {
    const next = new Set([...seen, item.key].slice(-200))
    setSeen(next)
    try { localStorage.setItem('workflow-attention-seen', JSON.stringify([...next])) } catch { /* keep the in-memory acknowledgment */ }
    setFailure(null)
    if(item.recovery)setFailure(item.recovery)
    else if(item.reviewUrl)void window.copilotDesktop.openExternalUrl(item.reviewUrl).catch(()=>setFailure('The PR could not be opened. Check Tasks.'))
    else if(item.sessionId)void (onOpenSession?onOpenSession(item.sessionId):window.copilotDesktop.openSessionHistory(item.sessionId)).catch(()=>setFailure('The session is unavailable. Its task remains in Tasks; no replacement session was created.'))
    else onActivate(item.tabId)
  }
  if (compact) return <button type="button" className="icon-button" title={`Needs you: ${items.length}`} aria-label={`Needs you: ${items.length}`} onClick={() => { setOpen(true); onExpand() }}>!</button>
  return <section className="needs-you" aria-label="Needs you">
    <button type="button" className="needs-you-heading" aria-expanded={open} onClick={() => setOpen(!open)}>Needs you · {items.length}{unread ? ` · ${unread} new` : ''}</button>
    {failure&&<p role="status">{failure}</p>}
    {open && <ul className="needs-you-list">{items.map(item => <li key={item.key}><button type="button" onClick={() => activate(item)}><strong title={item.title}>{item.title}</strong><span>{item.reasons.join(' · ')}</span></button>
      {item.held?.map(prompt => <span key={prompt.id} className="needs-you-actions">
        <span className="needs-you-held" title={prompt.preview}>{prompt.preview} · {prompt.hold === 'missed' ? 'missed' : 'due'} {clockTime(prompt.dueAt)}</span>
        {prompt.hold === 'receipt' && <span>Check the last input in Copilot before sending.</span>}
        <button type="button" className="meeting-bar-button" aria-label={`Send now: ${prompt.preview}`} disabled={Boolean(prompt.sendBlocked)} title={prompt.sendBlocked}
          onClick={() => { setFailure(null); void sendHeldPrompt(prompt.id).catch((error: unknown) => setFailure(heldPromptError(error))) }}>Send now</button>
        <button type="button" className="meeting-bar-button" aria-label={`Discard: ${prompt.preview}`}
          onClick={() => { setFailure(null); void window.copilotDesktop.scheduleOccurrenceAction(prompt.id, 'discard').catch((error: unknown) => setFailure(heldPromptError(error))) }}>Discard</button>
        {prompt.repeatId && <button type="button" className="meeting-bar-button" aria-label={`Delete schedule: ${prompt.preview}`}
          onClick={() => { setFailure(null); void window.copilotDesktop.deleteSchedule(prompt.repeatId!).catch((error: unknown) => setFailure(heldPromptError(error))) }}>Delete schedule</button>}
        {prompt.sendBlocked && <span>{prompt.sendBlocked}</span>}
      </span>)}</li>)}</ul>}
  </section>
}
