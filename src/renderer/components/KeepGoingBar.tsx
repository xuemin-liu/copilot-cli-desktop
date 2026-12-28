import { useEffect, useState } from 'react'
import type { FormEvent, JSX } from 'react'
import type { DesktopSendAvailability, DesktopSessionTab } from '../../main/types.js'
import type { KeepGoingView } from '../../main/keep-going.js'
import type { ScheduleEdit, ScheduleEnd, ScheduleView } from '../../main/workflow-schedules.js'
import { DEFAULT_SCHEDULE_LIMITS, scheduleQuotaReason, type ScheduleLimits } from '../../main/schedule-limits.js'
import { scheduleRecipient, keepGoingSignals, keepGoingStatus, nextTimeOfDay, scheduleLabel } from '../keep-going-format.js'
import { sendHeldPrompt } from '../held-prompt.js'

const message = (error: unknown): string => error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : String(error)

const graphemes = new Intl.Segmenter()
function WslPasteNotice({ text }: { text: string }): JSX.Element | null {
  // A single display cell can include multiple letters, not just marks.
  const combined = Array.from(graphemes.segment(text)).some(({ segment }) =>
    segment !== '\r\n' && segment.length > 1 && [...segment].length > 1)
  if (!combined && !/[\p{Grapheme_Extend}\p{M}\p{Emoji_Modifier}\p{Regional_Indicator}\u200d]/u.test(text)) return null
  return <p className="keep-going-note" role="status">If this text wraps, WSL may display some characters at a different width. Desktop leaves the prompt unsent if it can’t verify the paste. Check the terminal before sending it manually.</p>
}

/** Keep going and scheduled prompts for one Copilot session (docs/keep-going.md, docs/scheduled-prompts.md). */
export function KeepGoingBar({ tab, loop, schedules, scheduleLimits = DEFAULT_SCHEDULE_LIMITS, availability, storeError = null, now: fixedNow }: {
  tab: DesktopSessionTab
  /** Scheduled prompts are unavailable (their history could not be opened or saved). */
  storeError?: string | null
  loop: KeepGoingView | undefined
  schedules: readonly ScheduleView[]
  scheduleLimits?: ScheduleLimits | undefined
  availability: DesktopSendAvailability | undefined
  now?: number
}): JSX.Element {
  const [clock, setClock] = useState(() => Date.now())
  const [error, setError] = useState<string | null>(null)
  const [delay, setDelay] = useState(60)
  const [budget, setBudget] = useState(10)
  const [extra, setExtra] = useState('')
  const [scheduling, setScheduling] = useState<false | 'new' | ScheduleEdit>(false)
  const ticking = fixedNow === undefined && loop?.state === 'waiting' && loop.dueAt !== null
  useEffect(() => {
    if (!ticking) return undefined
    const timer = setInterval(() => setClock(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [ticking])
  const now = fixedNow ?? clock
  const run = (work: Promise<unknown>): void => { setError(null); void work.catch((reason: unknown) => setError(message(reason))) }
  const active = loop !== undefined && loop.state !== 'stopped'
  const mine = schedules.filter(schedule => schedule.sessionId === scheduleRecipient(tab))
  const startReason = availability ? availability.start : 'Checking this session’s compatibility…'
  const scheduleReason = availability ? availability.schedule : startReason
  const createReason = scheduleReason ?? scheduleQuotaReason(schedules, scheduleRecipient(tab), scheduleLimits)
  const moreReason = availability ? availability.allowMore : startReason
  const reasons = [...new Set([active ? null : startReason, loop?.canAllowMore ? moreReason : null, createReason])]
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
          onClick={() => {
            const confirmation = availability?.confirmation
            if (confirmation && !window.confirm('Desktop could not verify your last input in Copilot. Check that no questions are queued and the prompt is empty. Resume automatic sends and start Keep going?')) return
            run(window.copilotDesktop.setKeepGoing(tab.id, true, { recipient: scheduleRecipient(tab), delaySeconds: delay, budget, message: extra.trim(), ...(confirmation ? { confirmation } : {}) }))
          }}>Start</button>
        {loop?.canAllowMore
          && <button type="button" className="meeting-bar-button" disabled={moreReason !== null} title={moreReason ?? undefined}
            onClick={() => run(window.copilotDesktop.keepGoingAction(tab.id, 'more'))}>Allow {Math.min(10, loop.ceiling - loop.budget)} more</button>}
        {loop && <button type="button" className="meeting-bar-button" onClick={() => run(window.copilotDesktop.keepGoingAction(tab.id, 'dismiss'))}>Dismiss</button>}
      </>}
      <button type="button" className="meeting-bar-button" aria-expanded={!!scheduling} disabled={!scheduling && createReason !== null}
        title={createReason ?? undefined} onClick={() => setScheduling(open => open ? false : 'new')}>Schedule a prompt…</button>
    </div>
    {tab.wslDistro && !active && <WslPasteNotice text={extra} />}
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
        {schedule.state === 'active' && !schedule.pending && <button type="button" className="meeting-bar-button"
          disabled={!!scheduleReason} onClick={() => run(window.copilotDesktop.scheduleEdit(tab.id, schedule.id).then(setScheduling))}>Edit</button>}
        <button type="button" className="meeting-bar-button" onClick={() => run(window.copilotDesktop.deleteSchedule(schedule.id))}>{schedule.state === 'active' ? 'Delete' : 'Remove'}</button>
      </li>)}
    </ul>}
    {scheduling && <ScheduleForm key={scheduling === 'new' ? 'new' : scheduling.revision}
      edit={scheduling === 'new' ? null : scheduling} recipient={scheduleRecipient(tab)} tabId={tab.id} now={now}
      limits={scheduleLimits} blocked={scheduling === 'new' ? createReason : scheduleReason} onDone={() => setScheduling(false)} onError={setError} />}
    {storeError && <p className="keep-going-error" role="status">{storeError}</p>}
    {error && <p className="keep-going-error" role="alert">{error}</p>}
  </section>
}

type When = 'in' | 'at' | 'every'
type EndChoice = 'none' | 'count' | 'until' | 'marker'

function localTime(at: number): string {
  const date = new Date(at)
  return [date.getHours(), date.getMinutes()].map(value => String(value).padStart(2, '0')).join(':')
}

export function ScheduleForm({ tabId, edit = null, recipient, now, limits = DEFAULT_SCHEDULE_LIMITS, blocked = null, onDone, onError }: {
  limits?: ScheduleLimits
  edit?: ScheduleEdit | null; recipient?: string | null; tabId: string; now: number; blocked?: string | null; onDone(): void; onError(message: string | null): void
}): JSX.Element {
  const initialWhen = edit?.kind === 'once' ? 'at' : edit ? 'every' : 'in'
  const initialTime = edit ? localTime(edit.nextAt) : '09:00'
  const [text, setText] = useState(edit?.text ?? '')
  const [when, setWhen] = useState<When>(initialWhen)
  const [delay, setDelay] = useState('30')
  const [interval, setIntervalMinutes] = useState(edit?.everyMs ? String(edit.everyMs / 60_000) : null)
  const repeat = interval ?? String(Math.max(limits.minEveryMinutes, Math.min(30, limits.maxEveryMinutes)))
  const minutes = Number(when === 'every' ? repeat : delay)
  const [time, setTime] = useState(initialTime)
  const [end, setEnd] = useState<EndChoice>(edit?.end.kind ?? 'marker')
  const [count, setCount] = useState(edit?.end.kind === 'count' ? edit.end.count : 5)
  const [until, setUntil] = useState(edit?.end.kind === 'until' ? localTime(edit.end.at) : '18:00')
  const [saving, setSaving] = useState(false)
  const keepTiming = edit && when === initialWhen && (when === 'every' ? minutes * 60_000 === edit.everyMs : time === initialTime)
  const grace = keepTiming ? edit.lateGraceMinutes : limits.lateGraceMinutes
  // Let the browser submit an unchanged interval even when it is now outside the allowed range.
  const min = when === 'every' ? (keepTiming ? Math.min(minutes, limits.minEveryMinutes) : limits.minEveryMinutes) : 1
  const max = when === 'every' ? (keepTiming ? Math.max(minutes, limits.maxEveryMinutes) : limits.maxEveryMinutes) : limits.horizonDays * 1_440
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (blocked || saving) return
    onError(null)
    const current = Date.now()
    let at: number
    if (keepTiming) {
      at = edit.nextAt
    } else if (when === 'at') {
      const next = nextTimeOfDay(time, current)
      if (next === null) { onError('Write the time as HH:MM.'); return }
      at = next
    } else at = when === 'in' ? current + minutes * 60_000 : current
    if (edit && when === 'every' && !keepTiming) at += minutes * 60_000
    if (!keepTiming && at - current > limits.horizonDays * 1_440 * 60_000) {
      onError(`Choose a time within ${limits.horizonDays * 24} hours.`)
      return
    }
    let ending: ScheduleEnd = { kind: 'none' }
    if (when === 'every') {
      if (end === 'count') ending = { kind: 'count', count }
      else if (end === 'marker') ending = { kind: 'marker' }
      else if (end === 'until') {
        const next = edit?.end.kind === 'until' && until === localTime(edit.end.at) ? edit.end.at : nextTimeOfDay(until, current)
        if (next === null) { onError('Write the end time as HH:MM.'); return }
        ending = { kind: 'until', at: next }
      }
    }
    setSaving(true)
    void window.copilotDesktop.createSchedule(tabId, { recipient, ...(edit ? { editId: edit.id, revision: edit.revision } : {}), text, kind: when === 'every' ? 'every' : 'once', at, ...(when === 'every' ? { everyMinutes: minutes, end: ending } : {}) })
      .then(() => { setText(''); onDone() }, (reason: unknown) => { setSaving(false); onError(message(reason)) })
  }
  return <form className="keep-going-form" onSubmit={submit} aria-label="Schedule a prompt" data-now={now}>
    {edit && <p className="keep-going-note">Editing schedule · {edit.sent} sent · Next run {new Date(edit.nextAt).toLocaleString()}</p>}
    <textarea value={text} maxLength={4_000} rows={3} required placeholder="What to send to the session" aria-label="Prompt to send" onChange={event => setText(event.target.value)} />
    {recipient?.startsWith('wsl:') && <WslPasteNotice text={text} />}
    <div className="keep-going-row">
      <select value={when} onChange={event => setWhen(event.target.value as When)} aria-label="When">
        <option value="in">In</option>
        <option value="at">At</option>
        <option value="every">Every</option>
      </select>
      {when === 'at'
        ? <input type="time" value={time} onChange={event => setTime(event.target.value)} aria-label="Time of day" required />
        : <label className="keep-going-field"><input type="number" required min={min} max={max} step={1} value={when === 'every' ? repeat : delay} aria-label="Minutes"
            onChange={event => when === 'every' ? setIntervalMinutes(event.target.value) : setDelay(event.target.value)} /> min</label>}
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
      <button type="submit" className="meeting-bar-button" disabled={blocked !== null || saving} title={blocked ?? undefined}>{edit ? 'Save changes' : 'Schedule'}</button>
      <button type="button" className="meeting-bar-button" onClick={onDone}>Cancel</button>
    </div>
    <p className="keep-going-note">Sent only while this session is idle and Desktop is running. A one-time prompt more than {grace} {grace === 1 ? 'minute' : 'minutes'} late waits in Needs you. Repeating prompts skip missed times.</p>
    {when === 'every' && <p className="keep-going-note">New intervals must be {limits.minEveryMinutes}–{limits.maxEveryMinutes} minutes.</p>}
  </form>
}
