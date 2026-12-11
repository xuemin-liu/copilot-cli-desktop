import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { BROWSER_TOOLBAR_DEVTOOLS, BrowserToolbar, MAX_BROWSER_ADDRESS } from '../renderer/components/BrowserToolbar.js'

/** The page window toolbar's own document and the messages between it and the main process; no Electron here. */

export const BROWSER_POPOUT_TOOLBAR_HEIGHT = 40
/** The longest address the field sends, as the panel's address IPC allows. */
export const MAX_TOOLBAR_ADDRESS = MAX_BROWSER_ADDRESS
const ORIGIN = 'https://browser-popout.invalid'
const COMMANDS = ['return', 'reload', 'back', 'forward', 'devtools', 'navigate', 'more', 'zoom-reset', 'record', 'stop-recording'] as const
const commandUrl = (name: typeof COMMANDS[number]): string => `${ORIGIN}/${name}`

export type ToolbarCommand =
  | { type: 'return' } | { type: 'back' } | { type: 'forward' } | { type: 'devtools' }
  | { type: 'more' } | { type: 'zoom-reset' } | { type: 'record' } | { type: 'stop-recording' }
  | { type: 'reload'; hard: boolean }
  | { type: 'navigate'; address: string }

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

export function toolbarHeight(controlsOpen: boolean, recording: ToolbarRecording): number {
  return BROWSER_POPOUT_TOOLBAR_HEIGHT + (controlsOpen ? 36 : 0) + (ACTIVE_RECORDING.includes(recording) ? 36 : 0)
}

/** What the window's toolbar shows about its page. */
export interface ToolbarState {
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
}

/**
 * The only update the main process runs in the toolbar: one fixed function, with the state as JSON. The page-controlled
 * address and error reach the document only as an input's value and as text, never as markup.
 */
export function toolbarUpdateScript(state: ToolbarState): string {
  const value: ToolbarState = { url: String(state.url).slice(0, MAX_TOOLBAR_ADDRESS), canGoBack: Boolean(state.canGoBack),
    canGoForward: Boolean(state.canGoForward), loading: Boolean(state.loading), devtools: Boolean(state.devtools),
    controlsOpen: Boolean(state.controlsOpen), certificateBypass: Boolean(state.certificateBypass),
    zoomFactor: Number.isFinite(state.zoomFactor) ? state.zoomFactor : 1,
    error: state.error === null ? null : String(state.error).slice(0, 500),
    addressError: state.addressError === null ? null : String(state.addressError).slice(0, 500),
    recording: (TOOLBAR_RECORDING_STATES as readonly string[]).includes(state.recording) ? state.recording : 'unavailable',
    notice: state.notice === null || state.notice === undefined ? null : String(state.notice).slice(0, 500) }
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
const toolLabels=${JSON.stringify(BROWSER_TOOLBAR_DEVTOOLS)}
let state={url:'',canGoBack:false,canGoForward:false,loading:false,devtools:false,controlsOpen:false,certificateBypass:false,zoomFactor:1,error:null,addressError:null,recording:'unavailable',notice:null}
let editing=false,refused=false
$('reload').addEventListener('click',e=>{$('hard').value=e.shiftKey||e.ctrlKey||e.metaKey?'1':'0'})
const show=()=>{
  $('back').disabled=!state.canGoBack;$('forward').disabled=!state.canGoForward
  $('reload').disabled=!state.url
  const tool=state.devtools?toolLabels.close:toolLabels.open
  tools.setAttribute('aria-pressed',String(state.devtools))
  tools.setAttribute('aria-label',tool.label);tools.title=tool.title;tools.textContent=tool.glyph
  toolbar.setAttribute('data-loading',String(state.loading));warning.hidden=!state.certificateBypass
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
    :"Record what you do in this session's browser pages to review in the Browser panel (element labels on, typed text off)"
  const shown=r==='paused'?'Paused':r==='stopping'?'Stopping…':r==='not-recording-here'?'Not recording here':'REC'
  const excluded=r==='not-recording-here'
  $('rec-dot').hidden=!running||excluded
  $('rec').hidden=!running;$('rec').textContent=shown
  $('rec').title=excluded?'This page is not part of the active recording':''
  $('stop').title=excluded?"Stop this session's recording (this page is not recorded); review it in the Browser panel":'Stop recording ('+shown+'); review it in the Browser panel'
  $('stop-form').classList.toggle('browser-recording-paused',r==='paused')
  $('stop-form').classList.toggle('browser-recording-not-here',excluded)
  notice.textContent=state.notice||'';notice.title=state.notice||'';notice.hidden=!state.notice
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
  status={<><span id="error" className="browser-toolbar-message browser-toolbar-error" role="status" hidden />
    <span id="notice" className="browser-toolbar-message" role="status" hidden /></>}
/>)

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
  <button type="submit" id="stop" title="Stop recording; review it in the Browser panel" aria-label="Stop recording">Stop</button>
</form>
<div id="${WINDOW_CONTROLS_ID}" class="browser-window-controls" hidden>
  <form id="record-form" action="${commandUrl('record')}" hidden><button type="submit" id="record" disabled><span class="browser-record-dot" aria-hidden="true">●</span> Record</button></form>
  <form action="${commandUrl('zoom-reset')}"><button type="submit" id="zoom" title="Page zoom: Ctrl+= zooms in, Ctrl+- zooms out, Ctrl+0 or this button resets">Zoom 100%</button></form>
</div>
<script>${TOOLBAR_SCRIPT}</script></body></html>`
