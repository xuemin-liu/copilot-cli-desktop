import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { MAX_TOOLBAR_ADDRESS, TOOLBAR_HTML, TOOLBAR_SCRIPT, parseToolbarCommand, toolbarHeight, toolbarUpdateScript, type ToolbarState } from './browser-popout-toolbar-page.js'

const base = 'https://browser-popout.invalid'
const defaultState: ToolbarState = { url: '', canGoBack: false, canGoForward: false, loading: false, devtools: false,
  controlsOpen: false, certificateBypass: false, zoomFactor: 1, error: null, addressError: null, recording: 'unavailable', notice: null }

test('toolbar commands are parsed from its own forms only', () => {
  for (const name of ['return', 'back', 'forward', 'devtools', 'more', 'zoom-reset', 'record', 'stop-recording'] as const) {
    assert.deepEqual(parseToolbarCommand(`${base}/${name}`), { type: name })
    assert.deepEqual(parseToolbarCommand(`${base}/${name}?`), { type: name }, 'a GET form with no fields')
    assert.equal(parseToolbarCommand(`${base}/${name}?x=1`), null)
  }
  assert.deepEqual(parseToolbarCommand(`${base}/reload?hard=0`), { type: 'reload', hard: false })
  assert.deepEqual(parseToolbarCommand(`${base}/reload?hard=1`), { type: 'reload', hard: true })
  assert.deepEqual(parseToolbarCommand(`${base}/navigate?address=+localhost%3A3000%2Flogin+`), { type: 'navigate', address: 'localhost:3000/login' })
  for (const url of [
    `${base}/reload`, `${base}/reload?hard=2`, `${base}/reload?hard=1&hard=0`, `${base}/navigate`,
    `${base}/navigate?address=a&other=b`, `${base}/navigate?url=example.com`, `${base}/unknown`, `${base}/back#x`,
    'https://example.com/back', 'http://browser-popout.invalid/back', 'https://user@browser-popout.invalid/back', 'not a url',
  ]) assert.equal(parseToolbarCommand(url), null, url)
  // A blank address goes on to the address rules, which say what is missing.
  assert.deepEqual(parseToolbarCommand(`${base}/navigate?address=`), { type: 'navigate', address: '' })
  assert.deepEqual(parseToolbarCommand(`${base}/navigate?address=+++`), { type: 'navigate', address: '' })
  const long = 'a'.repeat(MAX_TOOLBAR_ADDRESS + 1)
  assert.equal(parseToolbarCommand(`${base}/navigate?address=${long}`), null, 'an over-long address is ignored')
  assert.deepEqual(parseToolbarCommand(`${base}/navigate?address=${long.slice(1)}`), { type: 'navigate', address: long.slice(1) })
})

test('toolbar update runs one fixed function with the state as JSON', () => {
  const state: ToolbarState = { ...defaultState, url: 'https://example.com/"</script><img src=x onerror=alert(1)>', canGoBack: true, canGoForward: false,
    loading: true, devtools: false, error: '<b>boom</b>', addressError: '<i>refused</i>', recording: 'unavailable', notice: null }
  const script = toolbarUpdateScript(state)
  assert.match(script, /^globalThis\.toolbarUpdate\(\{.*\}\)$/s)
  assert.deepEqual(JSON.parse(script.slice('globalThis.toolbarUpdate('.length, -1)), state)
  const capped = toolbarUpdateScript({ ...state, url: 'x'.repeat(MAX_TOOLBAR_ADDRESS * 2), error: 'e'.repeat(2000) })
  const parsed = JSON.parse(capped.slice('globalThis.toolbarUpdate('.length, -1)) as ToolbarState
  assert.equal(parsed.url.length, MAX_TOOLBAR_ADDRESS)
  assert.equal(parsed.error?.length, 500)
  assert.equal(toolbarUpdateScript({ ...state, addressError: null, recording: 'unavailable', notice: null }).includes('"addressError":null'), true)
})

/** A minimal document for the toolbar's script: enough elements to see what it writes, and markup writes refused. */
function fakeToolbar() {
  const listeners = new Map<string, (event: unknown) => void>()
  const element = (id: string) => {
    const attributes = new Map<string, string>()
    const classes = new Set<string>()
    const node = {
      id, value: '', disabled: false, hidden: false, title: '', textContent: '',
      setAttribute: (name: string, value: string) => { attributes.set(name, value) },
      getAttribute: (name: string) => attributes.get(name) ?? null,
      contains: () => false,
      classList: {
        toggle: (name: string, force?: boolean) => {
          const on = force === undefined ? !classes.has(name) : Boolean(force)
          if (on) classes.add(name); else classes.delete(name)
          return on
        },
        contains: (name: string) => classes.has(name),
      },
      querySelector: () => elements.warning,
      addEventListener: (type: string, listener: (event: unknown) => void) => { listeners.set(`${id}:${type}`, listener) },
      focus: () => { listeners.get(`${id}:focus`)?.({}) },
      blur: () => { listeners.get(`${id}:blur`)?.({}) },
      select: () => {},
      form: { addEventListener: (type: string, listener: (event: unknown) => void) => { listeners.set(`${id}:form-${type}`, listener) } },
    }
    Object.defineProperty(node, 'innerHTML', { set: () => { throw new Error(`markup written to #${id}`) } })
    return node
  }
  const elements: Record<string, ReturnType<typeof element>> = Object.fromEntries(['toolbar', 'back', 'forward', 'reload', 'hard', 'address', 'go', 'error', 'devtools', 'notice', 'record-form', 'record',
    'stop-form', 'stop', 'rec-dot', 'rec', 'more', 'window-controls', 'warning', 'zoom'].map(id => [id, element(id)]))
  const document = { getElementById: (id: string) => elements[id], hasFocus: () => false }
  const context: Record<string, unknown> = { document }
  context.globalThis = context
  runInNewContext(TOOLBAR_SCRIPT, context)
  const update = (state: ToolbarState): void => { runInNewContext(toolbarUpdateScript(state), context) }
  return { elements, update, fire: (key: string, event: unknown = {}) => listeners.get(key)?.(event), context }
}

test('toolbar shows page state as text and keeps an address being edited', () => {
  const toolbar = fakeToolbar()
  const { address, error, back, forward, devtools } = toolbar.elements as Record<string, { value: string; textContent: string; hidden: boolean; disabled: boolean; getAttribute(name: string): string | null }>
  assert.equal(back!.disabled, true)
  const hostile = 'https://example.com/<img src=x onerror=alert(1)>'
  toolbar.update({ ...defaultState, url: hostile, canGoBack: true, loading: true, devtools: true, error: '<b>failed</b>' })
  assert.equal(address!.value, hostile)
  assert.equal(error!.textContent, '<b>failed</b>')
  assert.equal(error!.hidden, false)
  assert.equal(address!.getAttribute('aria-invalid'), 'false', 'a page error does not mark the address invalid')
  assert.equal(back!.disabled, false)
  assert.equal(forward!.disabled, true)
  assert.equal(devtools!.getAttribute('aria-pressed'), 'true')
  assert.equal(toolbar.elements.toolbar!.getAttribute('data-loading'), 'true')
  // Editing: updates leave the typed text alone until the person leaves the field or it is accepted.
  toolbar.fire('address:focus')
  address!.value = 'typed'
  toolbar.fire('address:input')
  toolbar.update({ ...defaultState, url: 'https://example.com/next', canGoBack: true })
  assert.equal(address!.value, 'typed')
  assert.equal(error!.hidden, true)
  toolbar.fire('address:keydown', { key: 'Escape' })
  assert.equal(address!.value, 'https://example.com/next', 'Escape restores the page address')
  // A submitted address is the person's even without input events; a refusal keeps it for correcting.
  const refusedState: ToolbarState = { ...defaultState, url: 'https://example.com/next', canGoBack: true,
    error: 'Load failed', addressError: 'URL must use HTTP or HTTPS' }
  address!.value = 'file:///refused'
  toolbar.fire('address:form-submit')
  toolbar.update(refusedState)
  assert.equal(address!.value, 'file:///refused')
  assert.equal(error!.textContent, 'URL must use HTTP or HTTPS', 'the refusal shows over the page error while it is being corrected')
  assert.equal(address!.getAttribute('aria-invalid'), 'true')
  // Leaving the field, even to another toolbar control, gives up the typed address and its refusal; the page error stays.
  toolbar.fire('address:blur')
  assert.equal(address!.value, 'https://example.com/next')
  assert.equal(error!.textContent, 'Load failed')
  assert.equal(address!.getAttribute('aria-invalid'), 'false')
  toolbar.update(refusedState)
  assert.equal(error!.textContent, 'Load failed', 'a refusal given up stays hidden')
  address!.value = 'file:///again'
  toolbar.fire('address:form-submit')
  toolbar.update({ ...refusedState })
  assert.equal(error!.textContent, 'URL must use HTTP or HTTPS', 'the same refusal shows again for a new submit')
  runInNewContext('globalThis.toolbarEndEdit()', toolbar.context)
  assert.equal(address!.value, 'https://example.com/next', 'an accepted address ends editing')
})

test('Go keeps an edited address until focus leaves the two address controls', () => {
  const toolbar = fakeToolbar()
  const { address, go } = toolbar.elements
  const state = { ...defaultState, url: 'https://example.com/' }
  toolbar.update(state)
  toolbar.fire('address:focus')
  address!.value = 'localhost:3000'
  toolbar.fire('address:blur', { relatedTarget: go })
  toolbar.update({ ...state, loading: true })
  assert.equal(address!.value, 'localhost:3000')
  toolbar.fire('go:blur', { relatedTarget: toolbar.elements.more })
  assert.equal(address!.value, state.url)
})

test('window controls disclose the page zoom and reserve rows only when needed', () => {
  const toolbar = fakeToolbar()
  const { more, warning, zoom, reload } = toolbar.elements
  assert.equal(reload!.disabled, true)
  toolbar.update({ ...defaultState, url: 'https://example.com/', controlsOpen: true, certificateBypass: true, zoomFactor: 1.25 })
  assert.equal(reload!.disabled, false)
  assert.equal(more!.getAttribute('aria-expanded'), 'true')
  assert.equal(toolbar.elements['window-controls']!.hidden, false)
  assert.equal(warning!.hidden, false)
  assert.equal(zoom!.textContent, 'Zoom 125%')
  assert.equal(toolbarHeight(false, 'idle'), 40)
  assert.equal(toolbarHeight(true, 'idle'), 76)
  assert.equal(toolbarHeight(false, 'paused'), 76)
  assert.equal(toolbarHeight(false, 'not-recording-here'), 76)
  assert.equal(toolbarHeight(true, 'not-recording-here'), 112)
  assert.equal(toolbarHeight(true, 'stopping'), 112)
})

test('toolbar document allows only its own script and command forms', () => {
  const hash = createHash('sha256').update(TOOLBAR_SCRIPT).digest('base64')
  assert.ok(TOOLBAR_HTML.includes(`script-src 'sha256-${hash}'`))
  const formAction = /form-action ([^;]+);/.exec(TOOLBAR_HTML)?.[1]?.split(' ')
  for (const name of ['return', 'reload', 'back', 'forward', 'devtools', 'navigate', 'more', 'zoom-reset', 'record', 'stop-recording']) {
    assert.ok(formAction?.includes(`${base}/${name}`), `CSP allows the ${name} form`)
    assert.ok(TOOLBAR_HTML.includes(`action="${base}/${name}"`), `form for ${name}`)
  }
  assert.ok(TOOLBAR_HTML.includes('id="return"') && TOOLBAR_HTML.includes('aria-label="Return to panel"'))
  assert.ok(TOOLBAR_HTML.includes('aria-label="Reload browser"'))
  // Author display rules on forms must not override hiding the Record or Stop control.
  assert.ok(TOOLBAR_HTML.includes('[hidden]{display:none!important}'))
  assert.ok(TOOLBAR_HTML.includes('id="record-form"') && TOOLBAR_HTML.includes('id="stop-form"') && TOOLBAR_HTML.includes('id="rec-dot"') && TOOLBAR_HTML.includes('id="notice"'))
})

test('toolbar update clamps the recording state and notice', () => {
  const state: ToolbarState = { ...defaultState, url: 'https://example.com/',
    error: null, addressError: null, recording: 'recording', notice: '<b>stopped</b>' }
  const read = (next: ToolbarState): ToolbarState => {
    const script = toolbarUpdateScript(next)
    return JSON.parse(script.slice('globalThis.toolbarUpdate('.length, -1)) as ToolbarState
  }
  for (const recording of ['unavailable', 'idle', 'busy', 'elsewhere', 'starting', 'recording', 'paused', 'not-recording-here', 'stopping'] as const) {
    assert.equal(read({ ...state, recording }).recording, recording)
  }
  assert.equal(read({ ...state, recording: 'stopped' as never }).recording, 'unavailable', 'an unknown state offers no control')
  assert.equal(read({ ...state, recording: undefined as never }).recording, 'unavailable')
  assert.equal(read(state).notice, '<b>stopped</b>')
  assert.equal(read({ ...state, notice: 'n'.repeat(2000) }).notice?.length, 500)
  assert.equal(read({ ...state, notice: undefined as never }).notice, null)
})

test('toolbar shows Record or Stop for the recording state, and its notice apart from the page error', () => {
  const toolbar = fakeToolbar()
  type Node = { hidden: boolean; disabled: boolean; textContent: string; title: string; classList: { contains(name: string): boolean } }
  const { error, notice, record, stop, rec } = toolbar.elements as Record<string, Node>
  const recDot = toolbar.elements['rec-dot'] as Node
  const recordForm = toolbar.elements['record-form'] as Node
  const stopForm = toolbar.elements['stop-form'] as Node
  const base: ToolbarState = { ...defaultState, url: 'https://example.com/' }
  assert.equal(recordForm.hidden, true, 'no recording control before the first update')
  assert.equal(stopForm.hidden, true)
  toolbar.update(base)
  assert.equal(recordForm.hidden, true, 'a browser without recording shows no control')
  assert.equal(stopForm.hidden, true)
  toolbar.update({ ...base, recording: 'idle' })
  assert.equal(recordForm.hidden, false)
  assert.equal(record!.disabled, false)
  assert.equal(stopForm.hidden, true)
  assert.match(record!.title, /typed text off/)
  toolbar.update({ ...base, recording: 'busy' })
  assert.equal(recordForm.hidden, false)
  assert.equal(record!.disabled, true)
  assert.match(record!.title, /Another session is recording/)
  toolbar.update({ ...base, recording: 'elsewhere' })
  assert.equal(recordForm.hidden, false)
  assert.equal(record!.disabled, true)
  assert.match(record!.title, /Show this page's workspace/)
  toolbar.update({ ...base, recording: 'starting' })
  assert.equal(record!.disabled, true, 'a start under way cannot be clicked again')
  assert.equal(stopForm.hidden, true)
  toolbar.update({ ...base, recording: 'not-recording-here' })
  assert.equal(recordForm.hidden, true)
  assert.equal(stopForm.hidden, false)
  assert.equal(stopForm.classList.contains('browser-recording-not-here'), true)
  assert.equal(stopForm.classList.contains('browser-recording-paused'), false)
  assert.equal(recDot.hidden, true)
  assert.equal(rec!.hidden, false)
  assert.equal(rec!.textContent, 'Not recording here')
  assert.match(rec!.title, /not part of the active recording/)
  assert.equal(stop!.disabled, false)
  assert.match(stop!.title, /not recorded/)
  for (const [recording, label] of [['recording', 'REC'], ['paused', 'Paused'], ['stopping', 'Stopping…']] as const) {
    toolbar.update({ ...base, recording })
    assert.equal(recordForm.hidden, true, recording)
    assert.equal(stopForm.hidden, false, recording)
    assert.equal(stopForm.classList.contains('browser-recording-not-here'), false, recording)
    assert.equal(stopForm.classList.contains('browser-recording-paused'), recording === 'paused', recording)
    assert.equal(recDot.hidden, false, recording)
    assert.equal(rec!.hidden, false)
    assert.equal(rec!.textContent, label)
    assert.equal(rec!.title, '', `${recording} clears the excluded tooltip`)
    assert.equal(stop!.disabled, recording === 'stopping', 'a stop under way cannot be clicked again')
    assert.ok(stop!.title.includes(label), 'narrow windows hide the label, so Stop names the state')
  }
  // A failed Record shows even while the page has its own error, which stays.
  toolbar.update({ ...base, recording: 'idle', error: 'Load failed', notice: 'Wait for the browser test to finish before recording.' })
  assert.equal(error!.textContent, 'Load failed')
  assert.equal(error!.hidden, false)
  assert.equal(notice!.textContent, 'Wait for the browser test to finish before recording.')
  assert.equal(notice!.hidden, false)
  toolbar.update({ ...base, recording: 'idle' })
  assert.equal(notice!.hidden, true)
  assert.equal(notice!.textContent, '')
})
