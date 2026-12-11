import { useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import type { BrowserRecordingState } from '../../main/browser-debug-types.js'
import { formatDuration, recordingMeta } from '../../main/browser-recording.js'
import { errorMessage } from '../errors.js'
import { insertIntoPrompt } from '../prompt-insert.js'
import { RecordingReviewView } from './BrowserRecordingReview.js'

export interface RecordingOptions { labels: boolean; includeText: boolean }

/** Record, with its two privacy choices, among the browser's prompt tools. */
export function RecordButton({ tabId, recording, options, setOptions, disabled, onStarted, onError }: {
  tabId: string; recording: BrowserRecordingState | undefined; options: RecordingOptions; setOptions: (options: RecordingOptions) => void
  disabled: boolean; onStarted: () => void; onError: (message: string | null) => void
}): JSX.Element {
  const [starting, setStarting] = useState(false)
  const running = Boolean(recording?.active)
  const start = (): void => {
    onError(null); setStarting(true)
    void window.copilotDesktop.browserRecordStart(tabId, options).then(onStarted, error => onError(errorMessage(error))).finally(() => setStarting(false))
  }
  return <span className="browser-record-start">
    <button type="button" className="browser-pick" aria-pressed={running} disabled={disabled || running || starting || recording?.busy === true}
      title={recording?.busy ? 'Another session is recording in this project\'s browser.' : 'Record what you do in this session\'s browser pages (clicks, menus, drags, typing, popups) to review and add to the prompt'}
      onClick={start}><span className="browser-record-dot" aria-hidden="true">●</span> {starting ? 'Starting…' : 'Record'}</button>
    <details className="browser-record-options">
      <summary title="What a recording keeps">Options</summary>
      <label title="Record the labels of app controls (buttons, menu items, checkboxes). Labels inside rows, cells and lists, of tabs and of protected fields are never recorded by default.">
        <input type="checkbox" checked={options.labels} disabled={running} onChange={event => setOptions({ ...options, labels: event.target.checked })} /> Record element labels
      </label>
      <label title="Also record typed text and, with element labels on, the text of any element. Password and credential fields are never recorded.">
        <input type="checkbox" checked={options.includeText} disabled={running} onChange={event => setOptions({ ...options, includeText: event.target.checked })} /> Include page text and typed text
      </label>
    </details>
  </span>
}

/** The REC bar while recording, and the review panel once a recording stops. */
export function BrowserRecordingPanel({ tabId, recording, promptTarget, onError, onNotice, onChanged }: {
  tabId: string; recording: BrowserRecordingState | undefined
  /** The session the prompt box belongs to, read at the moment of adding. */
  promptTarget: () => string | null
  onError: (message: string | null) => void; onNotice: (message: string | null) => void
  /** Reads the recording state again after a change. */
  onChanged: () => void
}): JSX.Element | null {
  const [busy, setBusy] = useState(false)
  const [labels, setLabels] = useState(true)
  const [review, setReview] = useState<{ id: string; lines: string[] } | null>(null)
  const [name, setName] = useState('')
  // A name the person typed and has not renamed to yet: kept while the name changes elsewhere (a page window's review).
  const [nameDirty, setNameDirty] = useState(false)
  const nameNow = useRef(name)
  nameNow.current = name
  const reviewId = recording?.active ? null : recording?.review?.id ?? null
  const reviewName = recording?.review?.name ?? ''
  const lastReview = useRef<string | null>(null)
  useEffect(() => {
    if (!reviewId) { setReview(null); lastReview.current = null; return }
    if (lastReview.current !== reviewId) { setLabels(recording?.review?.labels ?? true); setName(reviewName); setNameDirty(false); lastReview.current = reviewId }
  }, [reviewId]) // eslint-disable-line react-hooks/exhaustive-deps
  // An untouched name follows the recording's, so a rename made in a page window shows here and is not written back.
  useEffect(() => {
    if (!nameDirty) setName(reviewName)
    else if (name === reviewName) setNameDirty(false)
  }, [reviewName]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!reviewId) return
    let current = true
    void window.copilotDesktop.browserRecordReview(tabId, reviewId, labels)
      .then(result => { if (current) setReview({ id: reviewId, lines: result.lines }) }, error => { if (current) onError(errorMessage(error)) })
    return () => { current = false }
  }, [tabId, reviewId, labels]) // eslint-disable-line react-hooks/exhaustive-deps
  // A rename runs without disabling the buttons (a click that blurs the name field must still land) and every action
  // waits for it, so Save and Add to prompt use the new name.
  const renaming = useRef<Promise<void>>(Promise.resolve())
  const act = (work: () => Promise<unknown>): void => {
    onError(null); setBusy(true)
    void renaming.current.then(work).catch(error => onError(errorMessage(error))).finally(() => { setBusy(false); onChanged() })
  }
  if (recording?.busy && !recording.active) return <p className="browser-notice" role="status">Another session is recording in this project's browser.</p>
  const active = recording?.active
  if (active) {
    const paused = active.status === 'paused'
    return <div className={`browser-recording-bar${paused ? ' browser-recording-paused' : ''}`} role="status" aria-label="Recording">
      <span className="browser-record-dot" aria-hidden="true">{paused ? '❚❚' : '●'}</span>
      <strong>{paused ? 'Paused' : 'REC'}</strong>
      <span className="browser-recording-time">{formatDuration(active.elapsedMs)}</span>
      <span>{active.actionCount} action{active.actionCount === 1 ? '' : 's'}{active.gapCount ? ` · ${active.gapCount} ⚠` : ''}{active.truncated ? ' · limit reached' : ''}</span>
      <button type="button" disabled={busy} onClick={() => act(() => window.copilotDesktop.browserRecordPause(tabId, !paused))}>{paused ? 'Resume' : 'Pause'}</button>
      <button type="button" disabled={busy} onClick={() => act(() => window.copilotDesktop.browserRecordStop(tabId))}>Stop</button>
    </div>
  }
  if (!reviewId || !recording?.review) return null
  const summary = recording.review
  const id = reviewId
  const rename = (): void => {
    if (!nameDirty) return
    // A blank name or the recording's own renames nothing: the field follows the recording's name again.
    if (!name.trim() || name === summary.name) { setNameDirty(false); setName(summary.name); return }
    const typed = name
    renaming.current = renaming.current.then(() => window.copilotDesktop.browserRecordRename(tabId, id, typed))
      // Renamed: the field follows the recording's (normalized) name again, unless the person typed on meanwhile.
      .then(() => { if (nameNow.current === typed) setNameDirty(false); onChanged() }, error => onError(errorMessage(error)))
  }
  const addToPrompt = (): void => act(async () => {
    const target = promptTarget()
    if (!target) throw new Error('Open or resume the session this recording belongs to, then add it to the prompt.')
    // The session is checked before anything is put in its prompt box, and the text goes to that same session.
    const text = await window.copilotDesktop.browserRecordPrompt(tabId, id, target, labels)
    if (promptTarget() !== target) throw new Error('The session in front changed. Add the recording again.')
    if (!insertIntoPrompt(target, text)) throw new Error('Open or focus the session terminal in this window to add the recording.')
    try { await window.copilotDesktop.browserRecordShare(tabId, id, target, labels) }
    catch (error) { throw new Error(`The recording was added to the prompt box, but its session cannot read it: ${errorMessage(error)} Delete the pasted block.`) }
    onNotice('Recording added to the prompt box. Review it and press Enter to send.')
  })
  return <RecordingReviewView canShare={recording.canShare} meta={recordingMeta(summary)}
    nameInput={{ value: name, onChange: event => { setName(event.target.value); setNameDirty(true) }, onBlur: rename,
      onKeyDown: event => { if (event.key === 'Enter') { event.preventDefault(); rename() } } }}
    labelsInput={{ checked: labels, disabled: !summary.labels, onChange: event => setLabels(event.target.checked) }}
    lines={review?.id === id ? review.lines : []}
    buttons={{
      prompt: { disabled: busy || !recording.canShare, onClick: addToPrompt },
      save: { disabled: busy, onClick: () => act(async () => { if (await window.copilotDesktop.browserRecordSave(tabId, id, labels)) onNotice('Recording saved.') }) },
      close: { disabled: busy, onClick: () => act(() => window.copilotDesktop.browserRecordClose(tabId, id, false)) },
      discard: { disabled: busy, onClick: () => act(() => window.copilotDesktop.browserRecordClose(tabId, id, true)) },
    }} />
}
