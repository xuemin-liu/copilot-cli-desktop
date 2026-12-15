import { useEffect, useState } from 'react'
import type { FormEvent, JSX } from 'react'
import type { DesktopSendAvailability, DesktopSessionTab } from '../../main/types.js'
import type { KeepGoingView } from '../../main/keep-going.js'
import type { ScheduleEnd, ScheduleView } from '../../main/workflow-schedules.js'
import { keepGoingSignals, keepGoingStatus, nextTimeOfDay, scheduleLabel } from '../keep-going-format.js'
import { sendHeldPrompt } from '../held-prompt.js'

const message = (error: unknown): string => error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : String(error)

/** Keep going and scheduled prompts for one Copilot session (docs/keep-going.md, docs/scheduled-prompts.md). */
export function KeepGoingBar({ tab, loop, schedules, availability, storeError = null, now: fixedNow }: {
  tab: DesktopSessionTab
  /** Scheduled prompts are unavailable (their history could not be opened or saved). */
  storeError?: string | null
  loop: KeepGoingView | undefined
  schedules: readonly ScheduleView[]
  availability: DesktopSendAvailability | undefined
  now?: number
}): JSX.Element {
  const [clock, setClock] = useState(() => Date.now())
  const [error, setError] = useState<string | null>(null)
  const [delay, setDelay] = useState(60)
  const [budget, setBudget] = useState(10)
  const [extra, setExtra] = useState('')
  const [scheduling, setScheduling] = useState(false)
  const ticking = fixedNow === undefined && loop?.state === 'waiting' && loop.dueAt !== null
  useEffect(() => {
    if (!ticking) return undefined
    const timer = setInterval(() => setClock(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [ticking])
  const now = fixedNow ?? clock
  const run = (work: Promise<unknown>): void => { setError(null); void work.catch((reason: unknown) => setError(message(reason))) }
  const active = loop !== undefined && loop.state !== 'stopped'
  const mine = schedules.filter(schedule => schedule.sessionId === tab.lastSessionId)
  const startReason = availability ? availability.start : 'Checking this session’s compatibility…'
  const scheduleReason = availability ? availability.schedule : startReason
  const moreReason = availability ? availability.allowMore : startReason
  const reasons = [...new Set([active ? null : startReason, loop?.canAllowMore ? moreReason : null, scheduleReason])]
  return <section className="keep-going-bar" aria-label={`Keep going: ${tab.title}`}>
    <div className="keep-going-row">
      <span className="keep-going-title">Keep going</span>
      {loop && <span className="keep-going-status" role="status" title={keepGoingSignals(loop)}>{keepGoingStatus(loop, now)}</span>}
      {active ? <button type="button" className="meeting-bar-button meeting-bar-stop" onClick={() => run(window.copilotDesktop.setKeepGoing(tab.id, false))}>Stop</button> : <>
        {!loop && <span className="keep-going-note">After each turn, nudge the agent to continue its task list until it says it is done.</span>}
        <label className="keep-going-field">Wait
          <select value={delay} onChange={event => setDelay(Number(event.target.value))} aria-label="Wait after each turn">
            {[20, 60, 120, 300, 900].map(seconds => <option key={seconds} value={seconds}>{seconds < 120 ? `${seconds} s` : `${seconds / 60} min`}</option>)}
          </select>
        </label>
        <label className="keep-going-field">Nudges
          <select value={budget} onChange={event => setBudget(Number(event.target.value))} aria-label="Most nudges">
            {[5, 10, 20, 30, 50].map(count => <option key={count} value={count}>{count}</option>)}
          </select>
        </label>
        <input className="keep-going-message" type="text" maxLength={500} placeholder="Extra words for each nudge (optional)" aria-label="Extra words for each nudge"
          value={extra} onChange={event => setExtra(event.target.value)} />
        <button type="button" className="meeting-bar-button" disabled={startReason !== null} title={startReason ?? undefined}
          onClick={() => run(window.copilotDesktop.setKeepGoing(tab.id, true, { delaySeconds: delay, budget, message: extra.trim() }))}>Start</button>
        {loop?.canAllowMore
          && <button type="button" className="meeting-bar-button" disabled={moreReason !== null} title={moreReason ?? undefined}
            onClick={() => run(window.copilotDesktop.keepGoingAction(tab.id, 'more'))}>Allow {Math.min(10, loop.ceiling - loop.budget)} more</button>}
        {loop && <button type="button" className="meeting-bar-button" onClick={() => run(window.copilotDesktop.keepGoingAction(tab.id, 'dismiss'))}>Dismiss</button>}
      </>}
      <button type="button" className="meeting-bar-button" aria-expanded={scheduling} disabled={!scheduling && scheduleReason !== null}
        title={scheduleReason ?? undefined} onClick={() => setScheduling(open => !open)}>Schedule a prompt…</button>
    </div>
    {reasons.map(reason => reason && reason !== storeError && <p className="keep-going-error" role="status" key={reason}>{reason}</p>)}
    {mine.length > 0 && <ul className="keep-going-schedules" aria-label="Scheduled prompts">
      {mine.map(schedule => <li key={schedule.id}>
        <span className="keep-going-preview" title={schedule.preview}>{schedule.preview}</span>
        <span>{scheduleLabel(schedule)}</span>
        {schedule.pending?.hold && <>
          <button type="button" className="meeting-bar-button" disabled={Boolean(schedule.pending.sendBlocked)} title={schedule.pending.sendBlocked}
            onClick={() => run(sendHeldPrompt(schedule.pending!.id))}>Send now</button>
          {schedule.pending.sendBlocked && <span>{schedule.pending.sendBlocked}</span>}
          <button type="button" className="meeting-bar-button" onClick={() => run(window.copilotDesktop.scheduleOccurrenceAction(schedule.pending!.id, 'discard'))}>Discard</button>
        </>}
        <button type="button" className="meeting-bar-button" onClick={() => run(window.copilotDesktop.deleteSchedule(schedule.id))}>{schedule.state === 'active' ? 'Delete' : 'Remove'}</button>
      </li>)}
    </ul>}
    {scheduling && <ScheduleForm tabId={tab.id} now={now} blocked={scheduleReason} onDone={() => setScheduling(false)} onError={setError} />}
    {storeError && <p className="keep-going-error" role="status">{storeError}</p>}
    {error && <p className="keep-going-error" role="alert">{error}</p>}
  </section>
}

type When = 'in' | 'at' | 'every'
type EndChoice = 'none' | 'count' | 'until' | 'marker'

export function ScheduleForm({ tabId, now, blocked = null, onDone, onError }: {
  tabId: string; now: number; blocked?: string | null; onDone(): void; onError(message: string | null): void
}): JSX.Element {
  const [text, setText] = useState('')
  const [when, setWhen] = useState<When>('in')
  const [minutes, setMinutes] = useState(30)
  const [time, setTime] = useState('09:00')
  const [end, setEnd] = useState<EndChoice>('marker')
  const [count, setCount] = useState(5)
  const [until, setUntil] = useState('18:00')
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (blocked) return
    onError(null)
    const current = Date.now()
    let at: number
    if (when === 'at') {
      const next = nextTimeOfDay(time, current)
      if (next === null) { onError('Write the time as HH:MM.'); return }
      at = next
    } else at = when === 'in' ? current + minutes * 60_000 : current
    let ending: ScheduleEnd = { kind: 'none' }
    if (when === 'every') {
      if (end === 'count') ending = { kind: 'count', count }
      else if (end === 'marker') ending = { kind: 'marker' }
      else if (end === 'until') {
        const next = nextTimeOfDay(until, current)
        if (next === null) { onError('Write the end time as HH:MM.'); return }
        ending = { kind: 'until', at: next }
      }
    }
    void window.copilotDesktop.createSchedule(tabId, { text, kind: when === 'every' ? 'every' : 'once', at, ...(when === 'every' ? { everyMinutes: minutes, end: ending } : {}) })
      .then(() => { setText(''); onDone() }, (reason: unknown) => onError(message(reason)))
  }
  return <form className="keep-going-form" onSubmit={submit} aria-label="Schedule a prompt" data-now={now}>
    <textarea value={text} maxLength={4_000} rows={3} required placeholder="What to send to the session" aria-label="Prompt to send" onChange={event => setText(event.target.value)} />
    <div className="keep-going-row">
      <select value={when} onChange={event => setWhen(event.target.value as When)} aria-label="When">
        <option value="in">In</option>
        <option value="at">At</option>
        <option value="every">Every</option>
      </select>
      {when === 'at'
        ? <input type="time" value={time} onChange={event => setTime(event.target.value)} aria-label="Time of day" required />
        : <label className="keep-going-field"><input type="number" min={when === 'every' ? 5 : 1} max={10_080} value={minutes} aria-label="Minutes"
            onChange={event => setMinutes(Math.max(1, Math.round(Number(event.target.value) || 0)))} /> min</label>}
      {when === 'every' && <>
        <select value={end} onChange={event => setEnd(event.target.value as EndChoice)} aria-label="Until">
          <option value="marker">until the agent says done</option>
          <option value="count">a number of times</option>
          <option value="until">until a time</option>
          <option value="none">with no end</option>
        </select>
        {end === 'count' && <input type="number" min={1} max={1_000} value={count} aria-label="Times" onChange={event => setCount(Math.max(1, Math.round(Number(event.target.value) || 1)))} />}
        {end === 'until' && <input type="time" value={until} aria-label="End time" onChange={event => setUntil(event.target.value)} />}
      </>}
      <button type="submit" className="meeting-bar-button" disabled={blocked !== null} title={blocked ?? undefined}>Schedule</button>
      <button type="button" className="meeting-bar-button" onClick={onDone}>Cancel</button>
    </div>
    <p className="keep-going-note">Sent only while this session is idle and Desktop is running. A one-time prompt more than two minutes late waits in Needs you. Repeating prompts skip missed times.</p>
  </form>
}
