import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { MAX_TOOLBAR_ADDRESS, MAX_WINDOW_REVIEW_LINE, MAX_WINDOW_REVIEW_LINES, TOOLBAR_HTML, TOOLBAR_SCRIPT, WINDOW_REVIEW_HEIGHT, WINDOW_STATUS_HEIGHT, parseToolbarCommand, toolbarHeight, toolbarReviewScript, toolbarUpdateScript, type ToolbarReview, type ToolbarState } from './browser-popout-toolbar-page.js'

const base = 'https://browser-popout.invalid'
const defaultState: ToolbarState = { testLabel: null, url: '', canGoBack: false, canGoForward: false, loading: false, devtools: false,
  controlsOpen: false, certificateBypass: false, zoomFactor: 1, error: null, addressError: null, recording: 'unavailable', notice: null, moveBusy: false }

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
  const submitted: string[] = []
  const element = (id: string) => {
    const attributes = new Map<string, string>()
    const classes = new Set<string>()
    const children: { textContent: string; className: string }[] = []
    const node = {
      id, value: '', disabled: false, hidden: false, title: '', textContent: '', checked: false, className: '', children,
      get firstChild() { return children[0] ?? null },
      appendChild: (child: { textContent: string; className: string }) => { children.push(child); return child },
      removeChild: (child: unknown) => { children.splice(children.indexOf(child as never), 1); return child },
      // A form's submission: its submit listeners run first, as in a browser, then the command it would navigate to.
      requestSubmit: () => {
        let prevented = false
        listeners.get(`${id}:submit`)?.({ preventDefault: () => { prevented = true } })
        if (!prevented) submitted.push(id)
      },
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
  const elements: Record<string, ReturnType<typeof element>> = Object.fromEntries(['toolbar', 'return', 'back', 'forward', 'reload', 'hard', 'address', 'go', 'error', 'devtools', 'notice', 'record-form', 'record',
    'stop-form', 'stop', 'rec-dot', 'rec', 'more', 'window-controls', 'warning', 'test-activity', 'zoom'].map(id => [id, element(id)]))
  // The review's elements: every id the toolbar markup has.
  for (const [, id] of TOOLBAR_HTML.matchAll(/ id="(review[^"]*)"/g)) elements[id!] ??= element(id!)
  const document = { getElementById: (id: string) => elements[id], hasFocus: () => false,
    createElement: () => ({ textContent: '', className: '', set innerHTML(_value: string) { throw new Error('markup written to a timeline line') } }) }
  const context: Record<string, unknown> = { document }
  context.globalThis = context
  runInNewContext(TOOLBAR_SCRIPT, context)
  const update = (state: ToolbarState): void => { runInNewContext(toolbarUpdateScript(state), context) }
  const review = (value: ToolbarReview | null): void => { runInNewContext(toolbarReviewScript(value), context) }
  return { elements, update, review, submitted, fire: (key: string, event: unknown = {}) => listeners.get(key)?.(event), context }
}

test('the window toolbar announces only live activity, independently of recording, errors and address editing', () => {
  const toolbar = fakeToolbar()
  const badge = toolbar.elements['test-activity']!
  const address = toolbar.elements.address!
  assert.equal(badge.hidden, true)
  address.focus()
  address.value = 'my edit'
  const testLabel = 'Agent test running · <b>session</b>'
  toolbar.update({ ...defaultState, testLabel, certificateBypass: true, error: 'Page error' })
  assert.equal(badge.hidden, false)
  assert.equal(badge.getAttribute('aria-label'), testLabel)
  assert.equal(badge.title, testLabel)
  assert.equal(toolbar.elements.warning!.hidden, false)
  assert.equal(toolbar.elements.error!.textContent, 'Page error')
  assert.equal(toolbar.elements['stop-form']!.hidden, true)
  toolbar.update({ ...defaultState, testLabel: testLabel.repeat(10) })
  assert.equal(badge.title.length, 120)
  toolbar.update(defaultState)
  assert.equal(badge.hidden, true)
  assert.equal(badge.getAttribute('aria-label'), '')
  assert.equal(badge.title, '')
  assert.equal(address.value, 'my edit')
})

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
  // While the review saves or adds to a prompt, the page stays in this window.
  const returnButton = toolbar.elements.return as Node
  assert.equal(returnButton.disabled, false)
  toolbar.update({ ...base, recording: 'idle', moveBusy: true })
  assert.equal(returnButton.disabled, true)
  toolbar.update({ ...base, recording: 'idle' })
  assert.equal(returnButton.disabled, false)
})

const sampleReview: ToolbarReview = { id: 'r100001', name: 'Checkout', meta: '3 actions · 0:05 · 1 page', labelsAvailable: true, labels: true,
  canShare: true, busy: false, lines: ['00:00 click "Buy"', '00:01 gap · ⚠ page left the recording'] }

test('review commands carry exactly their own fields', () => {
  assert.deepEqual(parseToolbarCommand(`${base}/review-labels?id=r100001&labels=0`), { type: 'review-labels', id: 'r100001', labels: false })
  assert.deepEqual(parseToolbarCommand(`${base}/review-rename?id=r100001&name=+New+name+`), { type: 'review-rename', id: 'r100001', name: ' New name ' })
  assert.deepEqual(parseToolbarCommand(`${base}/review-rename?name=&id=r1`), { type: 'review-rename', id: 'r1', name: '' }, 'a blank name reaches the rename rules')
  for (const action of ['review-prompt', 'review-save', 'review-close', 'review-discard'] as const) {
    assert.deepEqual(parseToolbarCommand(`${base}/${action}?id=r999999&name=x&renamed=1&labels=1`), { type: action, id: 'r999999', name: 'x', renamed: true, labels: true })
    assert.equal(parseToolbarCommand(`${base}/${action}?id=r1&name=x&renamed=1`), null, `${action} without labels`)
    assert.equal(parseToolbarCommand(`${base}/${action}?id=r1&name=x&renamed=1&labels=1&extra=1`), null, `${action} with an extra field`)
    assert.equal(parseToolbarCommand(`${base}/${action}?id=r1&name=x&renamed=1&labels=1&labels=0`), null, `${action} with a repeated field`)
    assert.equal(parseToolbarCommand(`${base}/${action}?id=r1&name=x&renamed=yes&labels=1`), null, `${action} with a bad flag`)
    assert.equal(parseToolbarCommand(`${base}/${action}`), null)
  }
  for (const id of ['', 'r0', 'r01', 'r1234567', 'x100001', 'r1x', 'R1']) {
    assert.equal(parseToolbarCommand(`${base}/review-labels?id=${id}&labels=1`), null, `id ${id}`)
  }
  assert.equal(parseToolbarCommand(`${base}/review-labels?id=r1&labels=true`), null)
  assert.equal(parseToolbarCommand(`${base}/review-rename?id=r1&name=${'n'.repeat(121)}`), null, 'an over-long name is ignored')
  assert.equal(parseToolbarCommand(`${base}/review-rename?id=r1`), null)
})

test('review update runs one fixed function with a bounded review as JSON', () => {
  const read = (review: ToolbarReview | null) => JSON.parse(toolbarReviewScript(review).slice('globalThis.toolbarReview('.length, -1)) as (ToolbarReview & { more: string | null }) | null
  assert.match(toolbarReviewScript(sampleReview), /^globalThis\.toolbarReview\(\{.*\}\)$/s)
  assert.equal(toolbarReviewScript(null), 'globalThis.toolbarReview(null)')
  assert.equal(read({ ...sampleReview, id: 'bad' }), null, 'a review with a malformed id hides the review')
  const shown = read({ ...sampleReview, name: 'n'.repeat(500), lines: Array.from({ length: MAX_WINDOW_REVIEW_LINES + 7 }, (_, index) => `${index} ${'x'.repeat(400)}`) })!
  assert.equal(shown.name.length, 120)
  assert.equal(shown.lines.length, MAX_WINDOW_REVIEW_LINES)
  assert.ok(shown.lines.every(line => line.length <= MAX_WINDOW_REVIEW_LINE))
  assert.equal(shown.more, '… 7 more actions — Save JSON for all of them')
  assert.equal(read(sampleReview)!.more, null)
  assert.equal(toolbarHeight(false, 'idle', true), 40 + WINDOW_REVIEW_HEIGHT)
  assert.equal(toolbarHeight(false, 'idle', true, true), 40 + WINDOW_REVIEW_HEIGHT + WINDOW_STATUS_HEIGHT)
  assert.equal(toolbarHeight(true, 'recording', false, true), 112 + WINDOW_STATUS_HEIGHT)
})

test('the window review is the shared review markup, with its own command forms allowed', () => {
  const formAction = /form-action ([^;]+);/.exec(TOOLBAR_HTML)?.[1]?.split(' ')
  for (const name of ['review-labels', 'review-rename', 'review-prompt', 'review-save', 'review-close', 'review-discard']) {
    assert.ok(formAction?.includes(`${base}/${name}`), `CSP allows the ${name} form`)
    assert.ok(TOOLBAR_HTML.includes(`<form id="${name}-form" action="${base}/${name}" hidden>`), `form for ${name}`)
  }
  assert.ok(TOOLBAR_HTML.includes('<div id="review" class="browser-window-review" hidden><section id="review-view" class="browser-recording-review" aria-label="Review recording">'))
  for (const label of ['Include element labels', 'Add to prompt', 'Save JSON…', 'Close', 'Discard']) assert.ok(TOOLBAR_HTML.includes(label), label)
  for (const name of ['review-prompt', 'review-save', 'review-close', 'review-discard']) {
    assert.match(TOOLBAR_HTML, new RegExp(`<button type="submit"[^>]* id="${name}" form="${name}-form" disabled="">`), `${name} submits its own form`)
  }
  assert.ok(TOOLBAR_HTML.includes('<span id="review-meta"></span>'))
  // The visible name field is not itself submitted: its hidden copies are, so every field is one the parser expects.
  assert.equal(/id="review-name"[^>]* name=/.test(TOOLBAR_HTML), false)
  assert.ok(!TOOLBAR_HTML.includes('review it in the Browser panel'))
})

test('the window review shows page text as text and keeps a name being typed', () => {
  const toolbar = fakeToolbar()
  const el = toolbar.elements
  const timeline = el['review-timeline']!
  const hostile = '<img src=x onerror=alert(1)>'
  toolbar.review({ ...sampleReview, name: hostile, meta: `<b>${hostile}</b>`, lines: [hostile, `${hostile} · ⚠ missed`] })
  assert.equal(el.review!.hidden, false)
  assert.equal(el['review-name']!.value, hostile)
  assert.equal(el['review-meta']!.textContent, `<b>${hostile}</b>`)
  assert.deepEqual(timeline.children.map(child => [child.textContent, child.className]), [[hostile, ''], [`${hostile} · ⚠ missed`, 'browser-recording-warning']])
  assert.equal(el['review-prompt']!.disabled, false)
  toolbar.review({ ...sampleReview, lines: Array.from({ length: MAX_WINDOW_REVIEW_LINES + 1 }, () => 'line') })
  assert.equal(timeline.children.length, MAX_WINDOW_REVIEW_LINES + 1)
  assert.deepEqual([timeline.children.at(-1)!.textContent, timeline.children.at(-1)!.className], ['… 1 more action — Save JSON for all of them', 'browser-recording-omitted'])
  toolbar.review({ ...sampleReview, busy: true, canShare: false })
  assert.equal(timeline.children.length, 2, 'the timeline is replaced, not appended to')
  for (const id of ['review-prompt', 'review-save', 'review-close', 'review-discard', 'review-labels']) assert.equal(el[id]!.disabled, true, `${id} waits while busy`)
  toolbar.review({ ...sampleReview, canShare: false })
  assert.equal(el['review-prompt']!.disabled, true)
  assert.match(el['review-prompt']!.title, /needs an active browser helper/)
  assert.equal(el['review-save']!.disabled, false)
  toolbar.review({ ...sampleReview, labelsAvailable: false, labels: false })
  assert.equal(el['review-labels']!.disabled, true, 'a recording without labels cannot turn them on')
  // Typing: updates keep the typed name; leaving the field renames, and the field follows the new name once it lands.
  toolbar.review(sampleReview)
  el['review-name']!.value = 'Typed'
  toolbar.fire('review-name:input')
  toolbar.review({ ...sampleReview, meta: 'changed' })
  assert.equal(el['review-name']!.value, 'Typed')
  toolbar.fire('review-name:change')
  assert.deepEqual(toolbar.submitted, ['review-rename-form'])
  assert.deepEqual([el['review-rename-id']!.value, el['review-rename-name']!.value], ['r100001', 'Typed'])
  toolbar.review(sampleReview)
  assert.equal(el['review-name']!.value, 'Typed', 'an update from before the rename landed keeps the typed name')
  toolbar.review({ ...sampleReview, name: 'Typed (normalized)' })
  assert.equal(el['review-name']!.value, 'Typed (normalized)', 'the landed rename shows')
  toolbar.review({ ...sampleReview, name: 'Renamed in the panel' })
  assert.equal(el['review-name']!.value, 'Renamed in the panel', 'an untouched field follows a rename made elsewhere')
  // A blank name renames nothing, nor one the recording already has once normalized, nor Enter (a submit with no change).
  for (const typed of ['  ', '  Renamed in the panel  ']) {
    el['review-name']!.value = typed
    toolbar.fire('review-name:input')
    el['review-rename-form']!.requestSubmit()
    assert.deepEqual(toolbar.submitted, ['review-rename-form'], `nothing renamed for ${JSON.stringify(typed)}`)
    assert.equal(el['review-name']!.value, 'Renamed in the panel')
  }
  // Enter with a name that normalizes differently renames, and the field shows the recording's name once it lands.
  el['review-name']!.value = '  Padded  '
  toolbar.fire('review-name:input')
  el['review-rename-form']!.requestSubmit()
  assert.deepEqual(toolbar.submitted, ['review-rename-form', 'review-rename-form'])
  toolbar.review({ ...sampleReview, name: 'Padded' })
  assert.equal(el['review-name']!.value, 'Padded', 'the normalized name shows')
  toolbar.review({ ...sampleReview, name: 'Renamed in the panel' })
  assert.equal(el['review-name']!.value, 'Renamed in the panel', 'and the field follows later renames')
  // An action carries the name as typed (renamed only when typed) and the labels choice, so it cannot overtake them.
  el['review-name']!.value = 'Before saving'
  toolbar.fire('review-name:input')
  el['review-labels']!.checked = false
  toolbar.fire('review-labels:change')
  assert.deepEqual([el['review-labels-id']!.value, el['review-labels-labels']!.value], ['r100001', '0'])
  el['review-save-form']!.requestSubmit()
  assert.deepEqual(['id', 'name', 'renamed', 'labels'].map(field => el[`review-save-${field}`]!.value), ['r100001', 'Before saving', '1', '0'])
  toolbar.review({ ...sampleReview, id: 'r100002', name: 'Next' })
  assert.equal(el['review-name']!.value, 'Next', 'another review starts from its own name')
  el['review-close-form']!.requestSubmit()
  assert.deepEqual(['id', 'name', 'renamed', 'labels'].map(field => el[`review-close-${field}`]!.value), ['r100002', 'Next', '0', '1'])
  toolbar.review(null)
  assert.equal(el.review!.hidden, true)
})
