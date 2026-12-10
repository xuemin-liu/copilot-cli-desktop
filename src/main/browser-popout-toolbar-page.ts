import { createHash } from 'node:crypto'

/** The page window toolbar's own document and the messages between it and the main process; no Electron here. */

export const BROWSER_POPOUT_TOOLBAR_HEIGHT = 40
/** The longest address the field sends, as the panel's address IPC allows. */
export const MAX_TOOLBAR_ADDRESS = 8192
const ORIGIN = 'https://browser-popout.invalid'
const COMMANDS = ['return', 'reload', 'back', 'forward', 'devtools', 'navigate', 'record', 'stop-recording'] as const
const commandUrl = (name: typeof COMMANDS[number]): string => `${ORIGIN}/${name}`

export type ToolbarCommand =
  | { type: 'return' } | { type: 'back' } | { type: 'forward' } | { type: 'devtools' }
  | { type: 'record' } | { type: 'stop-recording' }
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
    case 'return': case 'back': case 'forward': case 'devtools': case 'record': case 'stop-recording': return keys.length ? null : { type: name }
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
export const TOOLBAR_RECORDING_STATES = ['unavailable', 'idle', 'busy', 'elsewhere', 'starting', 'recording', 'paused', 'stopping'] as const
export type ToolbarRecording = typeof TOOLBAR_RECORDING_STATES[number]

/** What the window's toolbar shows about its page. */
export interface ToolbarState {
  url: string
  canGoBack: boolean
  canGoForward: boolean
  loading: boolean
  devtools: boolean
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
const $=id=>document.getElementById(id),address=$('address'),error=$('error'),notice=$('notice')
let state={url:'',canGoBack:false,canGoForward:false,loading:false,devtools:false,error:null,addressError:null,recording:'unavailable',notice:null},editing=false,refused=false
$('reload').addEventListener('click',e=>{$('hard').value=e.shiftKey||e.ctrlKey||e.metaKey?'1':'0'})
const show=()=>{
  $('back').disabled=!state.canGoBack;$('forward').disabled=!state.canGoForward
  $('devtools').setAttribute('aria-pressed',state.devtools?'true':'false')
  document.body.classList.toggle('loading',state.loading)
  if(!editing)address.value=state.url
  const invalid=refused&&state.addressError,message=invalid||state.error||''
  error.textContent=message;error.title=message;error.hidden=!message
  address.setAttribute('aria-invalid',invalid?'true':'false');address.title=message
  const r=state.recording,running=r==='recording'||r==='paused'||r==='stopping'
  $('record-form').hidden=r==='unavailable'||running;$('stop-form').hidden=!running
  $('record').disabled=r!=='idle';$('stop').disabled=r==='stopping'
  $('record').title=r==='busy'?"Another session is recording in this project's browser."
    :r==='elsewhere'?"Show this page's workspace to record from its window (Return to panel).":r==='starting'?'Starting…'
    :"Record what you do in this session's browser pages to review in the Browser panel (element labels on, typed text off)"
  const shown=r==='paused'?'Paused':r==='stopping'?'Stopping…':'REC'
  $('rec').hidden=!running;$('rec').textContent=shown;$('stop').title='Stop recording ('+shown+'); review it in the Browser panel'
  notice.textContent=state.notice||'';notice.title=state.notice||'';notice.hidden=!state.notice
}
address.addEventListener('focus',()=>{editing=true;address.select()})
address.addEventListener('input',()=>{editing=true})
address.form.addEventListener('submit',()=>{editing=true;refused=true})
address.addEventListener('blur',()=>{editing=false;refused=false;show()})
address.addEventListener('keydown',e=>{if(e.key==='Escape'){editing=false;refused=false;show();address.blur()}})
globalThis.toolbarUpdate=next=>{state=next;show()}
globalThis.toolbarFocusAddress=()=>{address.focus();address.select()}
globalThis.toolbarEndEdit=()=>{editing=false;refused=false;address.blur();show()}
show()
})()`
const SCRIPT_HASH = createHash('sha256').update(TOOLBAR_SCRIPT).digest('base64')

export const TOOLBAR_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${SCRIPT_HASH}'; form-action ${COMMANDS.map(commandUrl).join(' ')}; base-uri 'none'">
<style>
[hidden]{display:none!important}
html,body{margin:0;height:100%;background:#171b22;color:#c8d3e3;font:13px system-ui,sans-serif;overflow:hidden}
body{display:flex;align-items:center;gap:4px;padding:0 6px;box-sizing:border-box;border-bottom:1px solid #303846}
body.loading{border-bottom-color:#58a6ff}
form{margin:0;display:flex;flex:none}form.address{flex:1 1 auto;min-width:0;gap:6px;align-items:center}
button{font:inherit;color:inherit;background:#252c37;border:1px solid #465166;border-radius:5px;padding:5px 8px;cursor:pointer;white-space:nowrap}
button:hover:not(:disabled){background:#303b4b}button:focus-visible,input:focus-visible{outline:2px solid #58a6ff;outline-offset:1px}
button:disabled{opacity:.4;cursor:default}
.icon{width:28px;height:28px;padding:0;font-size:15px;line-height:1}
#devtools[aria-pressed=true]{background:#2f4f7a;border-color:#58a6ff}
#address{flex:1 1 auto;min-width:0;height:26px;box-sizing:border-box;font:inherit;color:inherit;background:#0f1319;border:1px solid #465166;border-radius:5px;padding:0 8px}
#address[aria-invalid=true]{border-color:#f0883e}
#error{flex:0 1 auto;min-width:0;max-width:40%;color:#f0883e;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#devtools::before{content:"{ }"}#return::before{content:"\\21E4"}
#record::before{content:"\\25CF";color:#f85149}#stop::before{content:"\\25A0";color:#f85149}
#stop-form{gap:6px;align-items:center}#rec{flex:none;color:#f85149;font-weight:600;font-size:12px}
#notice{flex:0 1 auto;min-width:0;max-width:30%;color:#c8d3e3;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.label{margin-left:6px}
@media (max-width:560px){.label{display:none}#devtools,#return,#record,#stop{width:28px;height:28px;padding:0}#error{max-width:45%;font-size:12px}#notice{max-width:25%;font-size:12px}#rec{display:none!important}}
@media (max-width:300px){body{gap:2px;padding:0 3px}.icon,#devtools,#return,#record,#stop{width:24px;height:24px;font-size:13px}form.address{gap:2px}}
</style></head><body>
<form action="${commandUrl('back')}"><button type="submit" id="back" class="icon" title="Back" aria-label="Back" disabled>&#8592;</button></form>
<form action="${commandUrl('forward')}"><button type="submit" id="forward" class="icon" title="Forward" aria-label="Forward" disabled>&#8594;</button></form>
<form action="${commandUrl('reload')}"><input type="hidden" id="hard" name="hard" value="0"><button type="submit" id="reload" class="icon" title="Reload (Shift+click or Ctrl+Shift+R: hard reload that bypasses the cache)" aria-label="Reload page" aria-keyshortcuts="Control+Shift+R">↻</button></form>
<form class="address" action="${commandUrl('navigate')}" autocomplete="off"><input id="address" name="address" type="text" maxlength="${MAX_TOOLBAR_ADDRESS}" spellcheck="false" aria-label="Address" aria-keyshortcuts="Control+L" placeholder="Enter an address"><span id="error" role="status" hidden></span></form>
<span id="notice" role="status" hidden></span>
<form id="record-form" action="${commandUrl('record')}" hidden><button type="submit" id="record" title="Record" aria-label="Record" disabled><span class="label">Record</span></button></form>
<form id="stop-form" action="${commandUrl('stop-recording')}" hidden><span id="rec" aria-live="polite" hidden>REC</span><button type="submit" id="stop" title="Stop recording; review it in the Browser panel" aria-label="Stop recording"><span class="label">Stop</span></button></form>
<form action="${commandUrl('devtools')}"><button type="submit" id="devtools" title="DevTools (F12)" aria-label="DevTools" aria-keyshortcuts="F12" aria-pressed="false"><span class="label">DevTools</span></button></form>
<form action="${commandUrl('return')}"><button type="submit" id="return" title="Return to panel" aria-label="Return to panel"><span class="label">Return to panel</span></button></form>
<script>${TOOLBAR_SCRIPT}</script></body></html>`
