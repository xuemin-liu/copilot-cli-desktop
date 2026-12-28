import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { Bot } from 'lucide-react'
import { BROWSER_TOOLBAR_DEVTOOLS, BrowserToolbar, MAX_BROWSER_ADDRESS } from '../renderer/components/BrowserToolbar.js'
import { RECORDING_PROMPT_TITLES, RecordingReviewView, recordingOmittedLine } from '../renderer/components/BrowserRecordingReview.js'

/** The page window toolbar's own document and the messages between it and the main process; no Electron here. */

export const BROWSER_POPOUT_TOOLBAR_HEIGHT = 40
/** The longest address the field sends, as the panel's address IPC allows. */
export const MAX_TOOLBAR_ADDRESS = MAX_BROWSER_ADDRESS
const ORIGIN = 'https://browser-popout.invalid'
const REVIEW_ACTIONS = ['review-prompt', 'review-save', 'review-close', 'review-discard'] as const
const COMMANDS = ['return', 'reload', 'back', 'forward', 'devtools', 'navigate', 'more', 'zoom-reset', 'record', 'stop-recording',
  'review-labels', 'review-rename', ...REVIEW_ACTIONS] as const
const commandUrl = (name: typeof COMMANDS[number]): string => `${ORIGIN}/${name}`

export type ToolbarCommand =
  | { type: 'return' } | { type: 'back' } | { type: 'forward' } | { type: 'devtools' }
  | { type: 'more' } | { type: 'zoom-reset' } | { type: 'record' } | { type: 'stop-recording' }
  | { type: 'reload'; hard: boolean }
  | { type: 'navigate'; address: string }
  /** The review's "Include element labels" choice changed. */
  | { type: 'review-labels'; id: string; labels: boolean }
  | { type: 'review-rename'; id: string; name: string }
  /** A review action, with the name field (a rename only when `renamed`: the person typed it) and the labels choice as
   * the person saw them when acting, so an action that overtakes their own rename or toggle still uses them. */
  | { type: typeof REVIEW_ACTIONS[number]; id: string; name: string; renamed: boolean; labels: boolean }

/** A review's id, as the recorder makes them. */
const REVIEW_ID = /^r[1-9]\d{0,5}$/
/** The longest recording name, as the panel's field allows. */
export const MAX_REVIEW_NAME = 120

/**
 * A command from the toolbar's own forms. Only this origin, a known path and its own fields are accepted; anything else
 * (another navigation, extra or repeated fields, an over-long address) is ignored. A GET form with no fields may leave
 * an empty query string.
 */
export function parseToolbarCommand(raw: string): ToolbarCommand | null {
  let url: URL
  try { url = new URL(raw) } catch { return null }
  if (url.origin !== ORIGIN || url.hash || url.username || url.password) return null
  const name = url.pathname.slice(1)
  const keys = [...url.searchParams.keys()]
  const only = (key: string): string | null => keys.length === 1 && keys[0] === key ? url.searchParams.get(key) : null
  // Exactly these fields, each once.
  const fields = <N extends string>(...names: N[]): Record<N, string> | null => {
    if (keys.length !== names.length || new Set(keys).size !== keys.length || !names.every(name => keys.includes(name))) return null
    return Object.fromEntries(names.map(name => [name, url.searchParams.get(name)!])) as Record<N, string>
  }
  const flag = (value: string | undefined): boolean | null => value === '1' ? true : value === '0' ? false : null
  const reviewName = (value: string | undefined): string | null => value !== undefined && value.length <= MAX_REVIEW_NAME ? value : null
  switch (name) {
    case 'return': case 'back': case 'forward': case 'devtools': case 'more': case 'zoom-reset': case 'record': case 'stop-recording':
      return keys.length ? null : { type: name }
    case 'reload': {
      const hard = only('hard')
      return hard === '0' || hard === '1' ? { type: 'reload', hard: hard === '1' } : null
    }
    case 'navigate': {
      // A blank address still goes on, so the shared address rules can say what is missing.
      const address = only('address')?.trim()
      return address !== undefined && address.length <= MAX_TOOLBAR_ADDRESS ? { type: 'navigate', address } : null
    }
    case 'review-labels': {
      const given = fields('id', 'labels'), labels = flag(given?.labels)
      return given && REVIEW_ID.test(given.id) && labels !== null ? { type: name, id: given.id, labels } : null
    }
    case 'review-rename': {
      const given = fields('id', 'name'), value = reviewName(given?.name)
      return given && REVIEW_ID.test(given.id) && value !== null ? { type: name, id: given.id, name: value } : null
    }
    case 'review-prompt': case 'review-save': case 'review-close': case 'review-discard': {
      const given = fields('id', 'name', 'renamed', 'labels'), value = reviewName(given?.name)
      const renamed = flag(given?.renamed), labels = flag(given?.labels)
      return given && REVIEW_ID.test(given.id) && value !== null && renamed !== null && labels !== null
        ? { type: name, id: given.id, name: value, renamed, labels } : null
    }
    default: return null
  }
}

/**
 * The recording control for the window's page: none (`unavailable`), Record (`idle`), Record refused because another
 * session records in this browser (`busy`) or because the page's workspace is not in front (`elsewhere`: its review
 * would have no panel to wait in), a start or stop under way, or Stop with the run's state.
 */
export const TOOLBAR_RECORDING_STATES = ['unavailable', 'idle', 'busy', 'elsewhere', 'starting', 'recording', 'paused', 'not-recording-here', 'stopping'] as const
export type ToolbarRecording = typeof TOOLBAR_RECORDING_STATES[number]
const ACTIVE_RECORDING: readonly ToolbarRecording[] = ['recording', 'paused', 'not-recording-here', 'stopping']

/** A page window's review of the recording its Stop ended, and its status row, below the toolbar. */
export const WINDOW_REVIEW_HEIGHT = 240
export const WINDOW_STATUS_HEIGHT = 36

export function toolbarHeight(controlsOpen: boolean, recording: ToolbarRecording, review = false, status = false): number {
  return BROWSER_POPOUT_TOOLBAR_HEIGHT + (controlsOpen ? 36 : 0) + (ACTIVE_RECORDING.includes(recording) ? 36 : 0)
    + (review ? WINDOW_REVIEW_HEIGHT : 0) + (status ? WINDOW_STATUS_HEIGHT : 0)
}

/** The review a page window shows: the recording its own Stop ended, while that review waits. */
export interface ToolbarReview {
  id: string
  name: string
  /** Actions, duration and pages, as the panel says them. */
  meta: string
  /** Whether the recording kept element labels at all; the checkbox is off and fixed when it did not. */
  labelsAvailable: boolean
  labels: boolean
  canShare: boolean
  /** A Save or Add to prompt from this window is under way. */
  busy: boolean
  /** The timeline; page-derived text, shown only as text. */
  lines: readonly string[]
}
/** At most this many timeline lines, of at most this length, reach a window; Save JSON keeps everything. */
export const MAX_WINDOW_REVIEW_LINES = 500
export const MAX_WINDOW_REVIEW_LINE = 300

/** The only review update the main process runs in the toolbar: one fixed function, with the review as JSON. */
export function toolbarReviewScript(review: ToolbarReview | null): string {
  let value: (Omit<ToolbarReview, 'lines'> & { lines: string[]; more: string | null }) | null = null
  if (review && REVIEW_ID.test(String(review.id))) {
    const lines = Array.isArray(review.lines) ? review.lines : []
    const omitted = Math.max(0, lines.length - MAX_WINDOW_REVIEW_LINES)
    value = { id: review.id, name: String(review.name).slice(0, MAX_REVIEW_NAME), meta: String(review.meta).slice(0, 200),
      labelsAvailable: Boolean(review.labelsAvailable), labels: Boolean(review.labels), canShare: Boolean(review.canShare), busy: Boolean(review.busy),
      lines: lines.slice(0, MAX_WINDOW_REVIEW_LINES).map(line => String(line).slice(0, MAX_WINDOW_REVIEW_LINE)),
      more: omitted ? recordingOmittedLine(omitted) : null }
  }
  return `globalThis.toolbarReview(${JSON.stringify(value)})`
}

/** What the window's toolbar shows about its page. */
export interface ToolbarState {
  testLabel: string | null
  url: string
  canGoBack: boolean
  canGoForward: boolean
  loading: boolean
  devtools: boolean
  controlsOpen: boolean
  certificateBypass: boolean
  zoomFactor: number
  /** Why the page failed to load, or something else about the page. */
  error: string | null
  /** Why the address last submitted was refused; shown only until the person leaves the field. */
  addressError: string | null
  recording: ToolbarRecording
  /** What the last Record or Stop came to (stopped, or why it failed); shown apart from the page's error. */
  notice: string | null
  /** A Save JSON or Add to prompt from the window's review is under way: the page stays in this window until it settles. */
  moveBusy: boolean
}

/**
 * The only update the main process runs in the toolbar: one fixed function, with the state as JSON. The page-controlled
 * address and error reach the document only as an input's value and as text, never as markup.
 */
export function toolbarUpdateScript(state: ToolbarState): string {
  const value: ToolbarState = { url: String(state.url).slice(0, MAX_TOOLBAR_ADDRESS), canGoBack: Boolean(state.canGoBack),
    testLabel: typeof state.testLabel === 'string' ? state.testLabel.slice(0, 120) : null,
    canGoForward: Boolean(state.canGoForward), loading: Boolean(state.loading), devtools: Boolean(state.devtools),
    controlsOpen: Boolean(state.controlsOpen), certificateBypass: Boolean(state.certificateBypass),
    zoomFactor: Number.isFinite(state.zoomFactor) ? state.zoomFactor : 1,
    error: state.error === null ? null : String(state.error).slice(0, 500),
    addressError: state.addressError === null ? null : String(state.addressError).slice(0, 500),
    recording: (TOOLBAR_RECORDING_STATES as readonly string[]).includes(state.recording) ? state.recording : 'unavailable',
    notice: state.notice === null || state.notice === undefined ? null : String(state.notice).slice(0, 500), moveBusy: Boolean(state.moveBusy) }
  return `globalThis.toolbarUpdate(${JSON.stringify(value)})`
}

export const TOOLBAR_FOCUS_ADDRESS_SCRIPT = 'globalThis.toolbarFocusAddress()'
export const TOOLBAR_END_EDIT_SCRIPT = 'globalThis.toolbarEndEdit()'

/**
 * The toolbar's own script. Shift/Ctrl/Cmd+click on reload asks for a hard reload, as in the panel. While the person edits
 * the address, updates leave the field alone; Escape and leaving the field show the page's address again, and drop the
 * reason a submitted address was refused (the page's own error stays).
 */
export const TOOLBAR_SCRIPT = `(()=>{
const $=id=>document.getElementById(id),address=$('address'),go=$('go'),toolbar=$('toolbar'),error=$('error'),notice=$('notice')
const more=$('more'),controls=$('window-controls'),tools=$('devtools'),warning=toolbar.querySelector('.browser-not-secure')
const test=$('test-activity')
const toolLabels=${JSON.stringify(BROWSER_TOOLBAR_DEVTOOLS)}
let state={url:'',canGoBack:false,canGoForward:false,loading:false,devtools:false,controlsOpen:false,certificateBypass:false,zoomFactor:1,error:null,addressError:null,recording:'unavailable',notice:null,moveBusy:false}
let editing=false,refused=false
$('reload').addEventListener('click',e=>{$('hard').value=e.shiftKey||e.ctrlKey||e.metaKey?'1':'0'})
const show=()=>{
  $('back').disabled=!state.canGoBack;$('forward').disabled=!state.canGoForward
  $('reload').disabled=!state.url
  const tool=state.devtools?toolLabels.close:toolLabels.open
  tools.setAttribute('aria-pressed',String(state.devtools))
  tools.setAttribute('aria-label',tool.label);tools.title=tool.title;tools.textContent=tool.glyph
  toolbar.setAttribute('data-loading',String(state.loading));warning.hidden=!state.certificateBypass
  test.hidden=!state.testLabel;test.title=state.testLabel||'';test.setAttribute('aria-label',test.title)
  more.setAttribute('aria-expanded',String(state.controlsOpen))
  if(!state.controlsOpen&&document.hasFocus()&&controls.contains(document.activeElement))more.focus()
  controls.hidden=!state.controlsOpen
  const zoom='Zoom '+Math.round(state.zoomFactor*100)+'%';$('zoom').textContent=zoom
  $('zoom').setAttribute('aria-label','Browser '+zoom.toLowerCase()+', select to reset')
  if(!editing)address.value=state.url
  const invalid=refused&&state.addressError,message=invalid||state.error||''
  error.textContent=message;error.title=message;error.hidden=!message
  address.setAttribute('aria-invalid',invalid?'true':'false');address.title=message
  const r=state.recording,running=${JSON.stringify(ACTIVE_RECORDING)}.includes(r)
  $('record-form').hidden=r==='unavailable'||running;$('stop-form').hidden=!running
  $('record').disabled=r!=='idle';$('stop').disabled=r==='stopping'
  $('record').title=r==='busy'?"Another session is recording in this project's browser."
    :r==='elsewhere'?"Show this page's workspace to record from its window (Return to panel).":r==='starting'?'Starting…'
    :"Record what you do in this session's browser pages to review here (element labels on, typed text off)"
  const shown=r==='paused'?'Paused':r==='stopping'?'Stopping…':r==='not-recording-here'?'Not recording here':'REC'
  const excluded=r==='not-recording-here'
  $('rec-dot').hidden=!running||excluded
  $('rec').hidden=!running;$('rec').textContent=shown
  $('rec').title=excluded?'This page is not part of the active recording':''
  $('stop').title=excluded?"Stop this session's recording (this page is not recorded) and review it here":'Stop recording ('+shown+') and review it here'
  $('stop-form').classList.toggle('browser-recording-paused',r==='paused')
  $('stop-form').classList.toggle('browser-recording-not-here',excluded)
  notice.textContent=state.notice||'';notice.title=state.notice||'';notice.hidden=!state.notice
  $('return').disabled=Boolean(state.moveBusy)
}
address.addEventListener('focus',()=>{editing=true;address.select()})
address.addEventListener('input',()=>{editing=true})
address.form.addEventListener('submit',()=>{editing=true;refused=true})
const resetDraft=()=>{editing=false;refused=false;show()}
const leaveAddress=e=>{if(e.relatedTarget!==address&&e.relatedTarget!==go)resetDraft()}
const endEdit=()=>{resetDraft();address.blur();go.blur()}
const escape=e=>{if(e.key==='Escape')endEdit()}
address.addEventListener('blur',leaveAddress);go.addEventListener('blur',leaveAddress)
address.addEventListener('keydown',escape);go.addEventListener('keydown',escape)
globalThis.toolbarUpdate=next=>{state=next;show()}
globalThis.toolbarFocusAddress=()=>{address.focus();address.select()}
globalThis.toolbarEndEdit=endEdit
show()
// The review of the recording this window's Stop ended. Its name is kept while the person has typed one not yet renamed
// to; the timeline is rebuilt, as text, only when it changes.
const review=$('review'),reviewName=$('review-name'),reviewLabels=$('review-labels'),timeline=$('review-timeline')
const promptTitles=${JSON.stringify(RECORDING_PROMPT_TITLES)},warningMark=${JSON.stringify(' · ⚠')}
// nameDirty: typed and not yet the recording's name; renameFrom: the name a rename from here replaces, until it lands.
let current=null,nameDirty=false,renameFrom=null,timelineKey=''
const fill=name=>{
  if(!current)return
  $(name+'-id').value=current.id
  const named=$(name+'-name');if(named)named.value=reviewName.value
  const renamed=$(name+'-renamed');if(renamed)renamed.value=nameDirty?'1':'0'
  const labels=$(name+'-labels');if(labels)labels.value=reviewLabels.checked?'1':'0'
}
const submit=name=>{if(current)$(name+'-form').requestSubmit()}
for(const name of ['review-labels',...${JSON.stringify(REVIEW_ACTIONS)}])$(name+'-form').addEventListener('submit',()=>fill(name))
// The name as the recording keeps it: control characters as spaces, trimmed, at most ${MAX_REVIEW_NAME} characters.
const normalName=value=>value.replace(/[\\u0000-\\u001f\\u007f]+/g,' ').trim().slice(0,${MAX_REVIEW_NAME})
// Leaving the field and Enter (which submits this form without a change event) both rename here. A blank name or one the
// recording already has renames nothing, and the field shows the recording's name again.
$('review-rename-form').addEventListener('submit',event=>{
  if(!current||!nameDirty){event.preventDefault();return}
  const typed=normalName(reviewName.value)
  if(!typed||typed===current.name){event.preventDefault();nameDirty=false;renameFrom=null;reviewName.value=current.name;return}
  renameFrom=current.name;fill('review-rename')
})
reviewName.addEventListener('input',()=>{nameDirty=true;renameFrom=null})
reviewName.addEventListener('change',()=>submit('review-rename'))
reviewLabels.addEventListener('change',()=>submit('review-labels'))
globalThis.toolbarReview=next=>{
  if(!next||!current||next.id!==current.id){nameDirty=false;renameFrom=null}
  current=next;review.hidden=!next
  if(!next){timelineKey='';return}
  // A rename from here has landed (or the name changed elsewhere meanwhile): the field follows the recording's name again.
  if(nameDirty&&(reviewName.value===next.name||(renameFrom!==null&&next.name!==renameFrom))){nameDirty=false;renameFrom=null}
  if(!nameDirty)reviewName.value=next.name
  $('review-meta').textContent=next.meta
  reviewLabels.checked=next.labels;reviewLabels.disabled=next.busy||!next.labelsAvailable
  $('review-prompt').disabled=next.busy||!next.canShare
  $('review-prompt').title=next.canShare?promptTitles.enabled:promptTitles.disabled
  for(const name of ['review-save','review-close','review-discard'])$(name).disabled=next.busy
  const key=next.id+'|'+next.labels+'|'+next.lines.length+'|'+(next.more||'')
  if(key===timelineKey)return
  timelineKey=key
  while(timeline.firstChild)timeline.removeChild(timeline.firstChild)
  const add=(text,className)=>{const item=document.createElement('li');item.textContent=text;if(className)item.className=className;timeline.appendChild(item)}
  for(const line of next.lines)add(line,line.includes(warningMark)?'browser-recording-warning':'')
  if(next.more)add(next.more,'browser-recording-omitted')
}
})()`
const SCRIPT_HASH = createHash('sha256').update(TOOLBAR_SCRIPT).digest('base64')

const toolbarCss = readFileSync(new URL('../renderer/browser-toolbar.css', import.meta.url), 'utf8')
const WINDOW_CONTROLS_ID = 'window-controls'
const submitter = (command: typeof COMMANDS[number]) => ({ id: command, form: `${command}-form`, type: 'submit' as const })
const toolbarMarkup = renderToStaticMarkup(<BrowserToolbar id="toolbar" formAction={commandUrl('navigate')}
  address={{ id: 'address', name: 'address', 'aria-describedby': 'error', 'aria-keyshortcuts': 'Control+L' }}
  canGoBack={false} canGoForward={false} canReload={false} toolsOpen={false} placement="window" controlsId={WINDOW_CONTROLS_ID} controlsOpen={false}
  buttons={{ back: submitter('back'), forward: submitter('forward'), reload: submitter('reload'), go: { id: 'go' },
    devtools: submitter('devtools'), move: submitter('return'), more: submitter('more') }}
  status={<>
    <span id="test-activity" role="img" hidden><Bot className="browser-test-badge" size={16} aria-hidden="true" /></span>
    <span id="error" className="browser-toolbar-message browser-toolbar-error" role="status" hidden />
  </>}
/>)
const reviewSubmitter = (command: typeof COMMANDS[number]) => ({ id: command, form: `${command}-form`, type: 'submit' as const, disabled: true })
const reviewMarkup = renderToStaticMarkup(<RecordingReviewView id="review-view" timelineId="review-timeline" lines={[]} canShare={false}
  meta="" metaId="review-meta"
  nameInput={{ id: 'review-name', form: 'review-rename-form' }}
  labelsInput={{ id: 'review-labels', disabled: true }}
  buttons={{ prompt: reviewSubmitter('review-prompt'), save: reviewSubmitter('review-save'), close: reviewSubmitter('review-close'),
    discard: reviewSubmitter('review-discard') }} />)
/** A review command's form: its hidden fields, which the script fills from the review as the person sees it. */
const reviewForm = (command: typeof COMMANDS[number], names: readonly string[]): string =>
  `<form id="${command}-form" action="${commandUrl(command)}" hidden>${names.map(name => `<input type="hidden" id="${command}-${name}" name="${name}">`).join('')}</form>`

export const TOOLBAR_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${SCRIPT_HASH}'; form-action ${COMMANDS.map(commandUrl).join(' ')}; base-uri 'none'">
<style>
${toolbarCss}
[hidden]{display:none!important}*{box-sizing:border-box}
html{color-scheme:dark;background:#171b22;color:#f0f3f8;font:13px Inter,ui-sans-serif,system-ui,sans-serif}
body{margin:0;overflow-x:hidden}form{margin:0}
</style></head><body>
${toolbarMarkup}
${(['back', 'forward', 'reload', 'devtools', 'return', 'more'] as const).map(name => `<form id="${name}-form" action="${commandUrl(name)}" hidden>${name === 'reload' ? '<input type="hidden" id="hard" name="hard" value="0">' : ''}</form>`).join('')}
<form id="stop-form" class="browser-recording-bar browser-window-recording" action="${commandUrl('stop-recording')}" hidden>
  <span id="rec-dot" class="browser-record-dot" aria-hidden="true">●</span><strong id="rec" aria-live="polite" hidden>REC</strong>
  <button type="submit" id="stop" title="Stop recording and review it here" aria-label="Stop recording">Stop</button>
</form>
<div id="${WINDOW_CONTROLS_ID}" class="browser-window-controls" hidden>
  <form id="record-form" action="${commandUrl('record')}" hidden><button type="submit" id="record" disabled><span class="browser-record-dot" aria-hidden="true">●</span> Record</button></form>
  <form action="${commandUrl('zoom-reset')}"><button type="submit" id="zoom" title="Page zoom: Ctrl+= zooms in, Ctrl+- zooms out, Ctrl+0 or this button resets">Zoom 100%</button></form>
</div>
<div id="review" class="browser-window-review" hidden>${reviewMarkup}</div>
${reviewForm('review-labels', ['id', 'labels'])}${reviewForm('review-rename', ['id', 'name'])}${REVIEW_ACTIONS.map(command => reviewForm(command, ['id', 'name', 'renamed', 'labels'])).join('')}
<p id="notice" class="browser-window-status" role="status" hidden></p>
<script>${TOOLBAR_SCRIPT}</script></body></html>`
