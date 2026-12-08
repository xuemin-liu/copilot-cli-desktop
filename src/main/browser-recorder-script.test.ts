import assert from 'node:assert/strict'
import test from 'node:test'
import { browserRecorderSource, classifyKey, labelRule, type KeyFacts } from './browser-recorder-script.js'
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
  assert.ok(source.includes('function classifyKey(') && source.includes('function labelRule(') && source.includes('function selectorValueSafe('))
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
