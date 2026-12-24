import assert from 'node:assert/strict'
import test from 'node:test'
import { browserRecorderSource, canHostClosedShadow, classifyKey, labelRule, type KeyFacts } from './browser-recorder-script.js'
import { COLLECTION_WORDS, IDENTIFIER_TOKEN_SOURCE, SENSITIVE_ELEMENT_SOURCE, selectorValueSafe } from './browser-record-privacy.js'

const key = (overrides: Partial<KeyFacts>): KeyFacts => ({ key: 'a', ctrlKey: false, altKey: false, metaKey: false, isComposing: false, altGraph: false, ...overrides })

test('keys that type a character are text, including AltGr combinations and composition', () => {
  assert.equal(classifyKey(key({ key: 'a' })), 'text')
  assert.equal(classifyKey(key({ key: 'A' })), 'text')
  assert.equal(classifyKey(key({ key: ' ' })), 'text')
  assert.equal(classifyKey(key({ key: 'é' })), 'text')
  // Windows AltGr arrives as Ctrl+Alt with the AltGraph modifier state.
  assert.equal(classifyKey(key({ key: '@', ctrlKey: true, altKey: true, altGraph: true })), 'text')
  assert.equal(classifyKey(key({ key: '€', ctrlKey: true, altKey: true, altGraph: true })), 'text')
  assert.equal(classifyKey(key({ key: 'Process' })), 'text')
  assert.equal(classifyKey(key({ key: 'Dead' })), 'text')
  assert.equal(classifyKey(key({ key: 'k', isComposing: true })), 'text')
})

test('shortcuts and non-printing keys are named; modifiers alone are ignored', () => {
  assert.equal(classifyKey(key({ key: 'a', ctrlKey: true })), 'named')
  assert.equal(classifyKey(key({ key: 'a', altKey: true })), 'named')
  // macOS Option+A types å with Alt set and no AltGraph: a shortcut, recorded by its physical key.
  assert.equal(classifyKey(key({ key: 'å', altKey: true })), 'named')
  assert.equal(classifyKey(key({ key: 'c', metaKey: true })), 'named')
  for (const name of ['Enter', 'Escape', 'Tab', 'ArrowDown', 'F5', 'Delete', 'PageUp']) assert.equal(classifyKey(key({ key: name })), 'named', name)
  for (const name of ['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock']) assert.equal(classifyKey(key({ key: name })), 'modifier', name)
})

test('app controls are labelled by default; data containers, tabs, tree items, links and protected elements are not', () => {
  const rule = (role: string, extra: Partial<Parameters<typeof labelRule>[0]> = {}) => labelRule({ role, inContainer: false, sensitive: false, labels: true, includeText: false, ...extra })
  for (const role of ['button', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'checkbox', 'radio', 'switch']) assert.deepEqual(rule(role), { label: true, ownText: true }, role)
  // A field is named by its label, never by its own text, which is its value.
  for (const role of ['combobox', 'textbox', 'searchbox', 'slider']) assert.deepEqual(rule(role), { label: true, ownText: false }, role)
  for (const role of ['tab', 'treeitem', 'option', 'link', 'cell', 'row', '', 'img']) assert.equal(rule(role).label, false, role)
  assert.equal(rule('checkbox', { inContainer: true }).label, false)
  assert.equal(rule('button', { inContainer: true }).label, false)
  assert.equal(rule('button', { labels: false }).label, false)
  assert.equal(rule('button', { sensitive: true }).label, false)
})

test('the text option labels everything except protected elements', () => {
  const rule = (role: string, extra: Partial<Parameters<typeof labelRule>[0]> = {}) => labelRule({ role, inContainer: false, sensitive: false, labels: true, includeText: true, ...extra })
  assert.deepEqual(rule('cell', { inContainer: true }), { label: true, ownText: true })
  assert.deepEqual(rule('link'), { label: true, ownText: true })
  assert.deepEqual(rule('textbox', { sensitive: true }), { label: false, ownText: false })
  // Labels off wins: typed text may be kept, but no element is named.
  assert.deepEqual(rule('button', { labels: false }), { label: false, ownText: false })
  assert.deepEqual(rule('cell', { labels: false, inContainer: true }), { label: false, ownText: false })
})

test('the injected source is self-contained and carries its configuration', () => {
  const config = { binding: '__cdr_test', guard: '__cdr_guard_test', generation: 7, includeText: false, labels: true,
    credential: 'secret', sensitive: SENSITIVE_ELEMENT_SOURCE, identifier: IDENTIFIER_TOKEN_SOURCE, collection: COLLECTION_WORDS }
  const source = browserRecorderSource(config, selectorValueSafe)
  assert.ok(source.startsWith('(function browserRecorderScript('))
  assert.ok(source.includes('"generation":7'))
  assert.ok(source.includes('function classifyKey(') && source.includes('function labelRule(') && source.includes('function canHostClosedShadow(') && source.includes('function selectorValueSafe('))
  // It parses as one expression, and installs nothing without its binding.
  const run = new Function('globalThis', `return ${source}`)
  const scope: Record<string, unknown> = {}
  assert.doesNotThrow(() => run(scope))
  assert.equal(scope[config.guard], undefined)
})

test('the install guard keeps a second run from adding listeners', () => {
  const config = { binding: '__cdr_test', guard: '__cdr_guard_test', generation: 1, includeText: false, labels: true,
    credential: 'secret', sensitive: SENSITIVE_ELEMENT_SOURCE, identifier: IDENTIFIER_TOKEN_SOURCE, collection: COLLECTION_WORDS }
  const source = browserRecorderSource(config, selectorValueSafe)
  const added: string[] = []
  const fakeWindow = { addEventListener: (type: string) => added.push(type), removeEventListener: () => {}, top: null as unknown, location: { href: 'https://example.test/' } }
  fakeWindow.top = fakeWindow
  const scope: Record<string, unknown> = { [config.binding]: () => {} }
  const run = new Function('globalThis', 'window', 'location', `return ${source}`)
  run(scope, fakeWindow, fakeWindow.location)
  const first = added.length
  assert.ok(first > 10)
  assert.ok(scope[config.guard])
  run(scope, fakeWindow, fakeWindow.location)
  assert.equal(added.length, first)
  ;(scope[config.guard] as { stop(discard: boolean): void }).stop(true)
})

test('canHostClosedShadow classifies HTML custom elements and the 18 built-in shadow hosts', () => {
  const html = 'http://www.w3.org/1999/xhtml'
  const svg = 'http://www.w3.org/2000/svg'
  const builtins = ['article', 'aside', 'blockquote', 'body', 'div', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'main', 'nav', 'p', 'section', 'span']
  for (const tag of builtins) {
    assert.equal(canHostClosedShadow({ localName: tag, namespaceURI: html, hasOpenShadowRoot: false }), true, tag)
    assert.equal(canHostClosedShadow({ localName: tag.toUpperCase(), namespaceURI: html, hasOpenShadowRoot: false }), true, tag.toUpperCase())
    assert.equal(canHostClosedShadow({ localName: tag, namespaceURI: html, hasOpenShadowRoot: true }), false, `${tag} open shadow`)
  }
  assert.equal(canHostClosedShadow({ localName: 'closed-login', namespaceURI: html, hasOpenShadowRoot: false }), true)
  assert.equal(canHostClosedShadow({ localName: 'closed-login', namespaceURI: html, hasOpenShadowRoot: true }), false)
  assert.equal(canHostClosedShadow({ localName: 'div', namespaceURI: null, hasOpenShadowRoot: false }), true)
  for (const tag of ['canvas', 'input', 'textarea', 'button', 'select', 'a', 'table', 'img', 'iframe', 'form']) {
    assert.equal(canHostClosedShadow({ localName: tag, namespaceURI: html, hasOpenShadowRoot: false }), false, tag)
  }
  assert.equal(canHostClosedShadow({ localName: 'svg', namespaceURI: svg, hasOpenShadowRoot: false }), false)
  assert.equal(canHostClosedShadow({ localName: 'div', namespaceURI: svg, hasOpenShadowRoot: false }), false)
  assert.equal(canHostClosedShadow({ localName: 'custom-svg', namespaceURI: svg, hasOpenShadowRoot: false }), false)
})

interface FakeElementInit {
  tagName: string
  localName?: string
  namespaceURI?: string | null
  attrs?: Record<string, string>
  shadowRoot?: unknown
  isContentEditable?: boolean
  parentElement?: FakeElement | null
  root?: FakeDocument | FakeShadowRoot
  textContent?: string
  value?: string
  type?: string
}

class FakeShadowRoot {
  host: FakeElement
  constructor(host: FakeElement) { this.host = host }
  querySelectorAll(): FakeElement[] { return [] }
  getElementById(): null { return null }
}

class FakeElement {
  tagName: string
  localName: string
  namespaceURI: string | null
  shadowRoot: unknown
  isContentEditable: boolean
  parentElement: FakeElement | null
  children: FakeElement[] = []
  classList: string[] = []
  textContent: string
  value: string
  type: string
  private attrs: Map<string, string>
  private root: FakeDocument | FakeShadowRoot
  constructor(init: FakeElementInit, fallbackRoot: FakeDocument) {
    this.tagName = init.tagName
    this.localName = init.localName ?? init.tagName.toLowerCase()
    this.namespaceURI = init.namespaceURI === undefined ? 'http://www.w3.org/1999/xhtml' : init.namespaceURI
    this.shadowRoot = init.shadowRoot
    this.isContentEditable = init.isContentEditable ?? false
    this.parentElement = init.parentElement ?? null
    this.root = init.root ?? fallbackRoot
    this.textContent = init.textContent ?? ''
    this.value = init.value ?? ''
    this.type = init.type ?? ''
    this.attrs = new Map(Object.entries(init.attrs ?? {}))
    if (this.parentElement) this.parentElement.children.push(this)
  }
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null }
  hasAttribute(name: string): boolean { return this.attrs.has(name) }
  getRootNode(): FakeDocument | FakeShadowRoot { return this.root }
  contains(node: unknown): boolean {
    if (node === this) return true
    if (node && typeof node === 'object' && 'parentNode' in node && (node as { parentNode: unknown }).parentNode === this) return true
    return this.children.some(child => child.contains(node))
  }
}

class FakeDocument {
  body: FakeElement
  activeElement: FakeElement | null = null
  private ranges: { startContainer: unknown; endContainer: unknown }[] = []
  constructor() { this.body = new FakeElement({ tagName: 'BODY' }, this) }
  setComposedRanges(ranges: { startContainer: unknown; endContainer: unknown }[]): void { this.ranges = ranges }
  getSelection(): { getComposedRanges: () => { startContainer: unknown; endContainer: unknown }[] } {
    return { getComposedRanges: () => this.ranges }
  }
  querySelectorAll(): FakeElement[] { return [this.body] }
  getElementById(): null { return null }
  createTreeWalker(): { nextNode: () => null } { return { nextNode: () => null } }
}

function createHarness(includeText: boolean) {
  const config = {
    binding: '__cdr_test', guard: '__cdr_guard_test', generation: 1, includeText, labels: true,
    credential: 'secret', sensitive: SENSITIVE_ELEMENT_SOURCE, identifier: IDENTIFIER_TOKEN_SOURCE, collection: COLLECTION_WORDS,
  }
  const source = browserRecorderSource(config, selectorValueSafe)
  const doc = new FakeDocument()
  const listeners = new Map<string, ((event: unknown) => void)[]>()
  const actions: Record<string, unknown>[] = []
  const fakeWindow = {
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
    removeEventListener: () => {},
    top: null as unknown,
    location: { href: 'https://example.test/' },
  }
  fakeWindow.top = fakeWindow
  const scope: Record<string, unknown> = {
    [config.binding]: (payload: string) => { actions.push((JSON.parse(payload) as { a: Record<string, unknown> }).a) },
  }
  const run = new Function('globalThis', 'window', 'document', 'location', 'Element', 'ShadowRoot', 'NodeFilter', `return ${source}`)
  run(scope, fakeWindow, doc, fakeWindow.location, FakeElement, FakeShadowRoot, { SHOW_TEXT: 4 })
  const controller = scope[config.guard] as { pause(): void; resume(): void; stop(discard: boolean): void }
  const dispatch = (type: string, event: Record<string, unknown>) => {
    for (const fn of listeners.get(type) ?? []) fn({ isTrusted: true, ...event })
  }
  const keydown = (target: FakeElement, overrides: Record<string, unknown>) => dispatch('keydown', {
    target, composedPath: () => [target], repeat: false, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false,
    isComposing: false, getModifierState: () => false, code: '', key: 'a', ...overrides,
  })
  const input = (target: FakeElement, overrides: Record<string, unknown> = {}) => dispatch('input', {
    target, composedPath: () => [target], inputType: 'insertText', data: 'a', ...overrides,
  })
  return { doc, actions, controller, keydown, input }
}

test('potential closed shadow hosts suppress typed keys and non-navigation keys under both text modes', () => {
  for (const includeText of [false, true]) {
    const { doc, actions, controller, keydown } = createHarness(includeText)
    const customHost = new FakeElement({ tagName: 'MY-LOGIN', shadowRoot: null }, doc)
    const divHost = new FakeElement({ tagName: 'DIV', shadowRoot: null }, doc)
    const prefixedDiv = new FakeElement({ tagName: 'X:DIV', localName: 'div', shadowRoot: null }, doc)
    const missingShadowProp = new FakeElement({ tagName: 'SPAN', shadowRoot: undefined }, doc)

    for (const target of [customHost, divHost, prefixedDiv, missingShadowProp]) {
      for (const ch of ['h', 'u', 'n', 't', 'e', 'r', '2']) keydown(target, { key: ch, code: `Key${ch.toUpperCase()}` })
      keydown(target, { key: '@', code: 'Digit2', ctrlKey: true, altKey: true, getModifierState: (m: string) => m === 'AltGraph' })
      keydown(target, { key: '2', code: 'Digit2', altKey: true })
      keydown(target, { key: 'Backspace', code: 'Backspace' })
      keydown(target, { key: 'ArrowLeft', code: 'ArrowLeft' })
      keydown(target, { key: 'Enter', code: 'Enter' })
      keydown(target, { key: 'a', code: 'KeyA', ctrlKey: true })
    }
    controller.stop(false)

    assert.equal(actions.some(a => a.type === 'keys'), false, `includeText=${includeText}: no keys action`)
    assert.equal(actions.some(a => a.code === 'Backspace' || a.code === 'ArrowLeft' || a.code === 'Digit2'), false)
    assert.equal(actions.filter(a => a.type === 'key' && a.code === 'Enter').length, 4)
    assert.equal(actions.filter(a => a.type === 'key' && a.code === 'KeyA').length, 4)
    assert.equal(actions.every(a => a.key === undefined && a.chars === undefined && a.text === undefined), true)
  }
})

test('non-hostable elements, svg inside div[role=button], and open shadow hosts keep recording keys', () => {
  const { doc, actions, controller, keydown } = createHarness(true)
  const canvas = new FakeElement({ tagName: 'CANVAS', shadowRoot: null }, doc)
  const divButton = new FakeElement({ tagName: 'DIV', attrs: { role: 'button' }, shadowRoot: null }, doc)
  const svgIcon = new FakeElement({ tagName: 'SVG', localName: 'svg', namespaceURI: 'http://www.w3.org/2000/svg', parentElement: divButton, shadowRoot: null }, doc)
  const openHost = new FakeElement({ tagName: 'OPEN-WIDGET', shadowRoot: {} }, doc)

  keydown(canvas, { key: 'x', code: 'KeyX' })
  keydown(svgIcon, { key: 'y', code: 'KeyY' })
  keydown(openHost, { key: 'z', code: 'KeyZ' })
  controller.stop(false)

  assert.equal(actions.length, 3)
  assert.deepEqual(actions.map(a => [a.type, a.chars, a.text]), [
    ['keys', 1, 'x'],
    ['keys', 1, 'y'],
    ['keys', 1, 'z'],
  ])
})

test('contenteditable shadow hosts record input only when composed selection is inside the element and still taint on paste/pause', () => {
  const { doc, actions, controller, input } = createHarness(true)
  const ce = new FakeElement({ tagName: 'DIV', isContentEditable: true, shadowRoot: null, textContent: 'secretpw' }, doc)
  const innerText = { parentNode: ce }

  // Selection outside `ce` (closed shadow input focused): input is suppressed.
  doc.setComposedRanges([{ startContainer: doc.body, endContainer: doc.body }])
  input(ce, { data: 's' })
  input(ce, { data: 'e' })
  controller.pause()
  assert.equal(actions.length, 0)

  // Paused input still taints the element even when selection is outside `ce`.
  input(ce, { data: 'p' })
  controller.resume()

  // Later light-DOM editing inside `ce` records chars, is marked pasted (tainted), and does not read back textContent.
  doc.setComposedRanges([{ startContainer: innerText, endContainer: innerText }])
  input(ce, { data: 'a' })
  input(ce, { data: 'b' })

  // A clean contenteditable div with selection inside records chars and text.
  const cleanCe = new FakeElement({ tagName: 'DIV', isContentEditable: true, shadowRoot: null, textContent: 'hello' }, doc)
  const cleanText = { parentNode: cleanCe }
  doc.setComposedRanges([{ startContainer: cleanText, endContainer: cleanText }])
  input(cleanCe, { data: 'h' })
  input(cleanCe, { data: 'i' })

  // Paste while selection is outside pastedCe still taints pastedCe before returning.
  const pastedCe = new FakeElement({ tagName: 'DIV', isContentEditable: true, shadowRoot: null, textContent: 'pastedsecret' }, doc)
  const pastedText = { parentNode: pastedCe }
  doc.setComposedRanges([{ startContainer: doc.body, endContainer: doc.body }])
  input(pastedCe, { inputType: 'insertFromPaste', data: null })
  doc.setComposedRanges([{ startContainer: pastedText, endContainer: pastedText }])
  input(pastedCe, { data: '!' })

  controller.stop(false)
  assert.equal(actions.length, 3)
  assert.equal(actions[0]!.type, 'type')
  assert.equal(actions[0]!.chars, 2)
  assert.equal(actions[0]!.pasted, true)
  assert.equal(actions[0]!.text, undefined)
  assert.equal(actions[1]!.type, 'type')
  assert.equal(actions[1]!.chars, 2)
  assert.equal(actions[1]!.pasted, undefined)
  assert.equal(actions[1]!.text, 'hello')
  assert.equal(actions[2]!.type, 'type')
  assert.equal(actions[2]!.chars, 1)
  assert.equal(actions[2]!.pasted, true)
  assert.equal(actions[2]!.text, undefined)
})
