import type { ComponentPropsWithRef, JSX, ReactNode } from 'react'

/** The review of a stopped recording, as the Browser panel and a page's own window both show it. The panel fills it with
 * React state and handlers; a page window renders it once as static markup that its toolbar script fills as text. */

type ReviewButton = 'prompt' | 'save' | 'close' | 'discard'
type ButtonProps = Pick<ComponentPropsWithRef<'button'>, 'id' | 'form' | 'type' | 'disabled' | 'title' | 'onClick'>

export const RECORDING_PROMPT_TITLES = {
  enabled: 'Paste the timeline into this session\'s prompt box (not sent) and let its CLI read the full recording',
  disabled: 'The recording owner needs an active browser helper. You can save the recording as JSON.',
}
export const RECORDING_CLOSE_TITLE = 'Close the review; a recording added to the prompt stays readable by its session'
export const RECORDING_LABELS_TITLE = 'Unchecking removes every element label from the timeline, the prompt and the saved or shared JSON.'
/** A timeline line about something the recording missed. */
export const isRecordingWarning = (line: string): boolean => line.includes(' · ⚠')

export function RecordingReviewView({ id, nameInput, meta, metaId, labelsInput, timelineId, lines, omitted, buttons, canShare }: {
  id?: string
  nameInput: ComponentPropsWithRef<'input'>
  meta: ReactNode
  metaId?: string
  labelsInput: ComponentPropsWithRef<'input'>
  timelineId?: string
  lines: readonly string[]
  /** Lines beyond those shown; Save JSON keeps them all. */
  omitted?: number
  buttons: Record<ReviewButton, ButtonProps>
  canShare: boolean
}): JSX.Element {
  return <section id={id} className="browser-recording-review" aria-label="Review recording">
    <div className="browser-recording-head">
      <input type="text" aria-label="Recording name" maxLength={120} {...nameInput} />
      <span id={metaId}>{meta}</span>
    </div>
    <label title={RECORDING_LABELS_TITLE}>
      <input type="checkbox" {...labelsInput} /> Include element labels
    </label>
    <ol id={timelineId} className="browser-recording-timeline">
      {lines.map((line, index) => <li key={index} className={isRecordingWarning(line) ? 'browser-recording-warning' : undefined}>{line}</li>)}
      {omitted ? <li className="browser-recording-omitted">{recordingOmittedLine(omitted)}</li> : null}
    </ol>
    <div className="browser-recording-actions">
      <button type="button" title={canShare ? RECORDING_PROMPT_TITLES.enabled : RECORDING_PROMPT_TITLES.disabled} {...buttons.prompt}>Add to prompt</button>
      <button type="button" {...buttons.save}>Save JSON…</button>
      <button type="button" title={RECORDING_CLOSE_TITLE} {...buttons.close}>Close</button>
      <button type="button" {...buttons.discard}>Discard</button>
    </div>
  </section>
}

export const recordingOmittedLine = (omitted: number): string =>
  `… ${omitted} more action${omitted === 1 ? '' : 's'} — Save JSON for all of them`

