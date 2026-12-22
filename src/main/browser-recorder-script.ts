// The action recorder that runs in a page's isolated world. No imports and no references outside each function: the
// main process sends `browserRecorderScript`'s source together with the sources of the four helpers below, and the
// helpers are unit-tested on their own. Only the CDP binding named in the configuration carries actions out; the page's
// own scripts can neither see that binding nor this world's listeners.

export interface RecorderScriptConfig {
  binding: string
  /** The world-global key holding this recording's controller; it also keeps the listeners from being installed twice. */
  guard: string
  generation: number
  includeText: boolean
  labels: boolean
  credential: string
  sensitive: string
  identifier: string
  collection: string[]
}

export interface KeyFacts { key: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean; isComposing: boolean; altGraph: boolean }

/** `text` for a key that types a character (AltGr and IME composition included), `named` for a shortcut or a
 * non-printing key, `modifier` for a modifier pressed on its own. */
export function classifyKey(facts: KeyFacts): 'modifier' | 'text' | 'named' {
  if (['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn', 'FnLock', 'OS', 'Hyper', 'Super'].includes(facts.key)) return 'modifier'
  if (facts.isComposing || facts.key === 'Process' || facts.key === 'Dead' || facts.key === 'Unidentified') return 'text'
  if ([...facts.key].length === 1 && !facts.metaKey && ((!facts.ctrlKey && !facts.altKey) || facts.altGraph)) return 'text'
  return 'named'
}

export interface LabelFacts { role: string; inContainer: boolean; sensitive: boolean; labels: boolean; includeText: boolean }

/** Whether an element's label is recorded, and whether its own text may be that label. By default only app controls are
 * labelled, never inside a row, cell or list item, never tabs, tree items, options or links (their names are often
 * record data), and never a protected element. "Include page text and typed text" labels everything not protected. */
export function labelRule(facts: LabelFacts): { label: boolean; ownText: boolean } {
  // Without labels no element is named, whatever else is recorded: the export says labels: false and means it.
  if (facts.sensitive || !facts.labels) return { label: false, ownText: false }
  if (facts.includeText) return { label: true, ownText: true }
  if (facts.inContainer) return { label: false, ownText: false }
  if (['button', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'checkbox', 'radio', 'switch'].includes(facts.role)) return { label: true, ownText: true }
  // A field's label names the field; its own text is its value.
  if (['combobox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'listbox'].includes(facts.role)) return { label: true, ownText: false }
  return { label: false, ownText: false }
}

export interface ShadowHostFacts { localName: string; namespaceURI: string | null; hasOpenShadowRoot: boolean }

/** Whether an element could be hiding a closed shadow root that this isolated-world script cannot inspect. Per WHATWG
 * DOM `attachShadow`, only HTML-namespace custom element names (containing `-`) and 18 built-in HTML tags can host a
 * shadow root; an open `shadowRoot` rules out a closed one because an element can host at most one shadow root. */
export function canHostClosedShadow(facts: ShadowHostFacts): boolean {
  if (facts.hasOpenShadowRoot) return false
  if (facts.namespaceURI !== null && facts.namespaceURI !== 'http://www.w3.org/1999/xhtml') return false
  const name = facts.localName.toLowerCase()
  if (name.includes('-')) return true
  return ['article', 'aside', 'blockquote', 'body', 'div', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'main', 'nav', 'p', 'section', 'span'].includes(name)
}

type ClassifyKey = typeof classifyKey
type LabelRule = typeof labelRule
type CanHostClosedShadow = typeof canHostClosedShadow
type SelectorValueSafe = (value: string, identifierSource: string, collectionWords: readonly string[]) => boolean

export function browserRecorderScript(config: RecorderScriptConfig, classify: ClassifyKey, labelFor: LabelRule, mayHostClosedShadow: CanHostClosedShadow, safeValue: SelectorValueSafe): void {
  const scope = globalThis as unknown as Record<string, unknown>
  if (scope[config.guard]) return
  const binding = scope[config.binding]
  if (typeof binding !== 'function') return
  const credentials = new RegExp(config.credential, 'gi')
  const sensitivePattern = new RegExp(config.sensitive, 'i')
  const identifierToken = new RegExp(config.identifier, 'i')
  const BUTTONS = ['left', 'middle', 'right', 'back', 'forward']
  const CONTROL = new Set(['button', 'link', 'checkbox', 'radio', 'switch', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'treeitem', 'option',
    'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'listbox', 'gridcell'])
  const ROW_ROLES = new Set(['row', 'listitem', 'option', 'treeitem'])
  const CELL_ROLES = new Set(['gridcell', 'cell', 'columnheader', 'rowheader'])
  const GROUP_ROLES = new Set(['grid', 'table', 'treegrid', 'list', 'listbox', 'tree', 'menu', 'rowgroup'])
  const POSITIONED = new Set(['tab', 'treeitem', 'menuitem', 'menuitemcheckbox', 'menuitemradio'])
  const DATE_INPUTS = new Set(['date', 'time', 'datetime-local', 'month', 'week'])
  const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color', 'hidden', ...DATE_INPUTS])
  const cssIdentifier = /^[A-Za-z_][\w-]{0,60}$/
  const className = /^[A-Za-z][A-Za-z-]{1,30}$/

  let paused = false
  let stopped = false
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const listeners: [EventTarget, string, EventListener][] = []
  /** Fields whose value can no longer be read back: they took pasted, dropped or replaced text, or input while paused. */
  const tainted = new WeakSet<Element>()

  // An embedded frame says where it is; the main process reduces the address to origin and path.
  const frameUrl = window === window.top ? null : location.href
  const send = (action: Record<string, unknown>): void => {
    if (stopped) return
    try { (binding as (payload: string) => void)(JSON.stringify({ g: config.generation, a: action, ...(frameUrl ? { f: frameUrl } : {}) })) } catch { /* The binding was removed. */ }
  }
  const later = (callback: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = setTimeout(() => { timers.delete(id); if (!stopped) callback() }, ms)
    timers.add(id)
    return id
  }
  const cancel = (id: ReturnType<typeof setTimeout> | null): void => { if (id !== null) { clearTimeout(id); timers.delete(id) } }
  const clean = (value: string, max: number): string => {
    const text = value.replace(/\s+/g, ' ').trim()
    if (!text || text.length > 8192) return ''
    return text.replace(credentials, '[redacted]').split(' ').map(word => identifierToken.test(word.replace(/^[^\w]+|[^\w]+$/g, '')) ? '[id]' : word).join(' ').slice(0, max)
  }

  // --- Elements ---------------------------------------------------------------------------------------------------
  const parentOf = (element: Element): Element | null => {
    if (element.parentElement) return element.parentElement
    const root = element.getRootNode()
    return root instanceof ShadowRoot ? root.host : null
  }
  const elementOf = (event: Event): Element | null => {
    for (const node of event.composedPath()) if (node instanceof Element) return node
    return event.target instanceof Element ? event.target : null
  }
  const roleOf = (element: Element): string => {
    const explicit = (element.getAttribute('role') ?? '').trim().split(/\s+/)[0]?.toLowerCase()
    if (explicit) return explicit
    switch (element.tagName) {
      case 'BUTTON': case 'SUMMARY': return 'button'
      case 'A': return element.hasAttribute('href') ? 'link' : ''
      case 'INPUT': {
        const type = (element as HTMLInputElement).type
        const roles: Record<string, string> = { checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', image: 'button',
          file: 'button', range: 'slider', number: 'spinbutton', search: 'searchbox' }
        return roles[type] ?? 'textbox'
      }
      case 'TEXTAREA': return 'textbox'
      case 'SELECT': return (element as HTMLSelectElement).multiple || (element as HTMLSelectElement).size > 1 ? 'listbox' : 'combobox'
      case 'OPTION': return 'option'
      case 'TR': return 'row'
      case 'TD': return 'cell'
      case 'TH': return 'columnheader'
      case 'LI': return 'listitem'
      case 'UL': case 'OL': return 'list'
      case 'TABLE': return 'table'
      case 'TBODY': case 'THEAD': case 'TFOOT': return 'rowgroup'
      case 'IMG': return 'img'
      default: return ''
    }
  }
  const sensitiveOwn = (element: Element): boolean => element.hasAttribute('data-private')
    || (element.tagName === 'INPUT' && (element as HTMLInputElement).type === 'password')
    || sensitivePattern.test(['id', 'name', 'autocomplete', 'type'].map(name => element.getAttribute(name) ?? '').join(' '))
  const isSensitive = (element: Element): boolean => {
    if (sensitiveOwn(element)) return true
    for (let parent = parentOf(element); parent; parent = parentOf(parent)) if (parent.hasAttribute('data-private')) return true
    return false
  }
  const couldHideClosedShadow = (element: Element): boolean => mayHostClosedShadow({
    localName: element.localName ?? element.tagName,
    namespaceURI: element.namespaceURI ?? null,
    hasOpenShadowRoot: Boolean(element.shadowRoot),
  })
  /** Whether the active composed selection lies inside `element` rather than inside a closed shadow root it hosts. */
  const selectionInElement = (element: Element): boolean => {
    const selection = document.getSelection?.() as (Selection & { getComposedRanges?: (options?: { shadowRoots?: ShadowRoot[] }) => readonly StaticRange[] }) | null | undefined
    if (!selection || typeof selection.getComposedRanges !== 'function') return false
    const openRoots: ShadowRoot[] = []
    for (let root: Node | null = element.getRootNode(); typeof ShadowRoot === 'function' && root instanceof ShadowRoot; root = root.host?.getRootNode() ?? null) openRoots.push(root)
    const ranges = selection.getComposedRanges({ shadowRoots: openRoots })
    return ranges.length > 0 && ranges.some(range => element.contains(range.startContainer) && element.contains(range.endContainer))
  }
  /** A field whose typing arrives as input events, so its keys are not recorded one by one. */
  const textField = (element: Element): boolean => (element.tagName === 'INPUT' && !NON_TEXT_INPUTS.has((element as HTMLInputElement).type))
    || element.tagName === 'TEXTAREA' || (element as HTMLElement).isContentEditable === true
  const editable = (element: Element): boolean => textField(element) || element.tagName === 'SELECT' || ['textbox', 'searchbox', 'combobox'].includes(roleOf(element))
  /** The control the user meant: a click on a button's icon is a click on the button. */
  const actedElement = (element: Element): Element => {
    let current: Element | null = element
    for (let depth = 0; current && depth < 6; depth++, current = parentOf(current)) {
      if (current.tagName === 'CANVAS') return current
      if (current.tagName === 'BODY' || current.tagName === 'HTML') break
      // A click on a label acts on its control, as the browser forwards it.
      if (current.tagName === 'LABEL') return (current as HTMLLabelElement).control ?? current
      if (CONTROL.has(roleOf(current))) return current
    }
    return element
  }
  /** The row-like element (row, list item, option, tree item) the element is in, and its cell, if any. */
  const containerOf = (element: Element): { row: Element | null; cell: Element | null } => {
    let row: Element | null = null, cell: Element | null = null
    for (let current: Element | null = element; current; current = parentOf(current)) {
      const role = roleOf(current)
      if (!cell && CELL_ROLES.has(role)) cell = current
      if (ROW_ROLES.has(role)) { row = current; break }
    }
    return { row, cell }
  }
  const siblingsLike = (element: Element, test: (other: Element) => boolean): Element[] => element.parentElement ? Array.from(element.parentElement.children).filter(test) : [element]
  const position = (element: Element, attribute: string, test: (other: Element) => boolean): { index: number; count: number } => {
    const explicit = Number(element.getAttribute(attribute))
    const siblings = siblingsLike(element, test)
    return { index: Number.isInteger(explicit) && explicit > 0 ? explicit : siblings.indexOf(element) + 1, count: siblings.length }
  }

  // --- Text ---------------------------------------------------------------------------------------------------------
  const hidden = (element: Element): boolean => {
    if (element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true') return true
    const style = getComputedStyle(element)
    return style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0
  }
  /** Whether an element is, or is inside, a field whose text was typed while paused, pasted or replaced: none of that
   * text is ever read back, as a value or as a label. */
  const taintedWithin = (element: Element): boolean => {
    for (let current: Element | null = element; current; current = parentOf(current)) if (tainted.has(current)) return true
    return false
  }
  const visibleText = (element: Element, max: number): string => {
    if (taintedWithin(element)) return ''
    let text = ''
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    let inspected = 0
    for (let node = walker.nextNode(); node && text.length < max * 2 && ++inspected < 500; node = walker.nextNode()) {
      let skip = false
      for (let parent = node.parentElement; parent; parent = parent === element ? null : parent.parentElement) {
        if (['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'SELECT', 'TEXTAREA', 'OPTION'].includes(parent.tagName) || parent.hasAttribute('data-private') || tainted.has(parent) || hidden(parent)) { skip = true; break }
      }
      if (!skip) text += ` ${node.textContent ?? ''}`
    }
    return text
  }
  const labelOf = (element: Element, ownText: boolean): string => {
    const root = element.getRootNode() as Document | ShadowRoot
    const aria = element.getAttribute('aria-label')
    if (aria?.trim()) return aria
    const labelledBy = element.getAttribute('aria-labelledby')
    if (labelledBy) {
      const text = labelledBy.split(/\s+/).map(id => {
        const reference = root.getElementById(id) ?? document.getElementById(id)
        return reference && !isSensitive(reference) ? visibleText(reference, 60) : ''
      }).join(' ')
      if (text.trim()) return text
    }
    const labels = (element as HTMLInputElement).labels
    if (labels?.length) {
      const text = Array.from(labels).map(label => visibleText(label, 60)).join(' ')
      if (text.trim()) return text
    }
    if (ownText) {
      if (element.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes((element as HTMLInputElement).type)) return (element as HTMLInputElement).value
      const text = visibleText(element, 60)
      if (text.trim()) return text
    }
    return element.getAttribute('title') ?? ''
  }

  // --- Selectors ----------------------------------------------------------------------------------------------------
  const rootOf = (element: Element): Document | ShadowRoot => element.getRootNode() as Document | ShadowRoot
  const unique = (root: Document | ShadowRoot, selector: string): boolean => {
    try { return root.querySelectorAll(selector).length === 1 } catch { return false }
  }
  const escape = (value: string): string => value.replace(/["\\]/g, '\\$&')
  /** A selector from the element's own stable attributes, or null: test ids, then id, then name. */
  const anchor = (element: Element): string | null => {
    if (isSensitive(element)) return null
    for (const name of ['data-testid', 'data-test', 'data-cy', 'id', 'name']) {
      const value = element.getAttribute(name)
      if (!value || !safeValue(value, config.identifier, config.collection)) continue
      if (name === 'id') return cssIdentifier.test(value) ? `#${value}` : `[id="${escape(value)}"]`
      return `${name === 'name' ? element.tagName.toLowerCase() : ''}[${name}="${escape(value)}"]`
    }
    return null
  }
  const step = (element: Element, classes: boolean): string => {
    const tag = element.tagName.toLowerCase()
    const names = classes && !isSensitive(element)
      ? Array.from(element.classList).filter(name => className.test(name) && safeValue(name, config.identifier, config.collection)).slice(0, 2) : []
    const same = element.parentElement ? Array.from(element.parentElement.children).filter(other => other.tagName === element.tagName) : []
    return `${tag}${names.map(name => `.${name}`).join('')}${same.length > 1 ? `:nth-of-type(${same.indexOf(element) + 1})` : ''}`
  }
  /** Up to six steps from the element upwards, stopping at the first stable anchor that makes the selector unique. */
  const pathSelector = (element: Element, attributes: boolean, stop: Element | null = null): { selector: string; unique: boolean } => {
    const root = rootOf(element)
    const parts: string[] = []
    for (let current: Element | null = element, depth = 0; current && current !== stop && depth < 6; current = current.parentElement, depth++) {
      const fixed = attributes ? anchor(current) : null
      parts.unshift(fixed ?? step(current, attributes))
      const selector = parts.join(' > ')
      if ((fixed || depth >= 2) && unique(root, selector)) return { selector, unique: true }
    }
    const selector = parts.join(' > ')
    return { selector, unique: unique(root, selector) }
  }
  /** Inside a data container no attribute value is used: the container's group gets a normal selector, and the element
   * is reached from it by position only ("table#worklist > tbody > tr:nth-of-type(3) > td:nth-of-type(1) > input"). */
  const selectorFor = (element: Element, row: Element | null): { selector: string; unique: boolean } => {
    if (!row) return pathSelector(element, true)
    let group: Element | null = parentOf(row)
    while (group && !GROUP_ROLES.has(roleOf(group)) && group.tagName !== 'BODY') group = parentOf(group)
    const outer = group && group.tagName !== 'BODY' ? pathSelector(group, true) : null
    const inner: string[] = []
    for (let current: Element | null = element; current && current !== group && inner.length < 8; current = current.parentElement) inner.unshift(step(current, false))
    const selector = outer ? `${outer.selector} > ${inner.join(' > ')}` : inner.join(' > ')
    return { selector, unique: unique(rootOf(element), selector) }
  }

  // --- Description --------------------------------------------------------------------------------------------------
  const describe = (raw: Element): { element: Element; target: Record<string, unknown> } => {
    const element = actedElement(raw)
    const role = roleOf(element)
    const { row, cell } = containerOf(element)
    const sensitive = isSensitive(element)
    const target: Record<string, unknown> = { tag: element.tagName.toLowerCase() }
    if (role) target.role = role
    const { selector, unique: isUnique } = selectorFor(element, row)
    if (selector) { target.selector = selector; target.unique = isUnique }
    const root = rootOf(element)
    if (root instanceof ShadowRoot) target.shadowHost = pathSelector(root.host, true).selector
    const rule = labelFor({ role, inContainer: Boolean(row), sensitive, labels: config.labels, includeText: config.includeText })
    const label = rule.label ? clean(labelOf(element, rule.ownText), 60) : ''
    if (label) target.label = label
    if (row) {
      const rowRole = roleOf(row)
      const place = position(row, rowRole === 'row' ? 'aria-rowindex' : 'aria-posinset', other => roleOf(other) === rowRole)
      target.row = place.index; target.rows = Number(row.getAttribute('aria-setsize')) > 0 ? Number(row.getAttribute('aria-setsize')) : place.count
      if (cell) target.column = position(cell, 'aria-colindex', other => CELL_ROLES.has(roleOf(other))).index
    }
    if (!label && POSITIONED.has(role) && !row) {
      const place = position(element, 'aria-posinset', other => roleOf(other) === role)
      target.index = place.index; target.count = place.count
    }
    if (element.tagName === 'CANVAS') target.canvas = true
    if (editable(element)) target.editable = true
    if (sensitive) target.sensitive = true
    // A protected control's checked state is its value: never recorded.
    if (sensitive) { /* nothing */ }
    else if (element.tagName === 'INPUT' && ['checkbox', 'radio'].includes((element as HTMLInputElement).type)) target.checked = (element as HTMLInputElement).checked
    else if (element.getAttribute('aria-checked') === 'true' || element.getAttribute('aria-checked') === 'false') target.checked = element.getAttribute('aria-checked') === 'true'
    return { element, target }
  }
  const clickHitSelector = (event: MouseEvent, raw: Element, element: Element): string | undefined => {
    if (event.detail <= 0 || !raw.isConnected || element !== raw || CONTROL.has(roleOf(raw))
      || ['BODY', 'HTML', 'LABEL', 'CANVAS'].includes(raw.tagName) || isSensitive(raw)) return undefined
    // Chromium can report the common ancestor when press and release hit different
    // children. The surface under the pointer is evidence, independent of the dispatched target.
    const root = rootOf(raw)
    const hit = root.elementFromPoint(event.clientX, event.clientY)
    if (!hit || hit === raw || !raw.contains(hit) || rootOf(hit) !== root || isSensitive(hit)
      || (hit.tagName !== 'CANVAS' && (!anchor(hit) || actedElement(hit) !== hit || CONTROL.has(roleOf(hit))
        || hit.tagName === 'LABEL'))) return undefined
    const { selector, unique: isUnique } = selectorFor(hit, containerOf(hit).row)
    return isUnique && selector.length <= 300 ? selector : undefined
  }
  const pointOf = (event: MouseEvent, element: Element): Record<string, number> => {
    const point: Record<string, number> = { x: event.clientX, y: event.clientY, vx: event.clientX / Math.max(1, innerWidth), vy: event.clientY / Math.max(1, innerHeight) }
    const box = element.getBoundingClientRect()
    if (box.width > 0 && box.height > 0) { point.rx = (event.clientX - box.left) / box.width; point.ry = (event.clientY - box.top) / box.height }
    return point
  }
  const modifiers = (event: MouseEvent | KeyboardEvent): string[] => {
    const list: string[] = []
    if (event.altKey && !event.getModifierState('AltGraph')) list.push('Alt')
    if (event.ctrlKey && !event.getModifierState('AltGraph')) list.push('Control')
    if (event.metaKey) list.push('Meta')
    if (event.shiftKey) list.push('Shift')
    return list
  }

  // --- Coalesced input ----------------------------------------------------------------------------------------------
  let edit: { element: Element; time: number; chars: number; target: Record<string, unknown>; sensitive: boolean; timer: ReturnType<typeof setTimeout> | null } | null = null
  let keyRun: { element: Element; time: number; chars: number; keys: string; target: Record<string, unknown>; sensitive: boolean; timer: ReturnType<typeof setTimeout> | null } | null = null
  let wheel: { element: Element; time: number; deltaX: number; deltaY: number; events: number; target: Record<string, unknown>; point: Record<string, number>; modifiers: string[]; timer: ReturnType<typeof setTimeout> | null } | null = null
  let drag: { pointerId: number; button: number; element: Element; target: Record<string, unknown>; time: number; x: number; y: number; points: [number, number][]; last: number; moved: boolean; box: DOMRect; modifiers: string[]; point: Record<string, number> } | null = null
  let dropSource: Record<string, unknown> | null = null
  let skipClick = false
  /** The control a label click was forwarded to: the browser's own click on that control is the same action. */
  let labelClick: { element: Element; time: number } | null = null
  let lastKeyAt = 0
  let lastPointerAt = 0

  const valueOf = (element: Element): string => element.tagName === 'INPUT' || element.tagName === 'TEXTAREA'
    ? (element as HTMLInputElement).value : element.textContent ?? ''
  const flushEdit = (): void => {
    if (!edit) return
    const current = edit; edit = null; cancel(current.timer)
    const action: Record<string, unknown> = { type: 'type', time: current.time, target: current.target }
    if (!current.sensitive) {
      action.chars = current.chars
      if (config.includeText && !tainted.has(current.element)) { const text = clean(valueOf(current.element), 200); if (text) action.text = text }
    }
    if (tainted.has(current.element)) action.pasted = true
    send(action)
  }
  const flushKeys = (): void => {
    if (!keyRun) return
    const current = keyRun; keyRun = null; cancel(current.timer)
    const action: Record<string, unknown> = { type: 'keys', time: current.time, target: current.target }
    if (!current.sensitive) {
      action.chars = current.chars
      if (config.includeText && current.keys) action.text = clean(current.keys, 200)
    }
    send(action)
  }
  const flushWheel = (): void => {
    if (!wheel) return
    const current = wheel; wheel = null; cancel(current.timer)
    send({ type: 'wheel', time: current.time, target: current.target, point: current.point, deltaX: current.deltaX, deltaY: current.deltaY, events: current.events, modifiers: current.modifiers })
  }
  const flushPending = (): void => { flushEdit(); flushKeys(); flushWheel() }
  const emit = (action: Record<string, unknown>): void => { flushPending(); send(action) }
  const endDrag = (record: boolean, event?: PointerEvent): void => {
    const current = drag; drag = null
    if (!current || !record || paused) return
    if (event) current.points.push([event.clientX, event.clientY])
    if (!current.moved) return
    // The click Chromium fires after a drag that ended on the element it started on is part of the drag.
    skipClick = true; later(() => { skipClick = false }, 0)
    const box = current.box
    const space = box.width > 0 && box.height > 0 ? 'element' : 'viewport'
    let points = current.points
    while (points.length > 200) points = points.filter((_point, index) => index % 2 === 0 || index === points.length - 1)
    const round = (value: number): number => Math.round(value * 1000) / 1000
    const path = points.map(([x, y]) => space === 'element' ? [round((x - box.left) / box.width), round((y - box.top) / box.height)] : [round(x / Math.max(1, innerWidth)), round(y / Math.max(1, innerHeight))])
    emit({ type: 'drag', time: current.time, durationMs: Date.now() - current.time, target: current.target, button: BUTTONS[current.button] ?? 'left',
      modifiers: current.modifiers, point: current.point, path, pathSpace: space })
  }

  // --- Listeners ----------------------------------------------------------------------------------------------------
  const on = <E extends Event>(target: EventTarget, type: string, handler: (event: E) => void): void => {
    const listener = (event: Event): void => {
      // Only what a person did: a page script's synthetic events, and the assistant's activate/scroll, are not trusted.
      if (stopped || !event.isTrusted) return
      try { handler(event as E) } catch { /* A recorder fault must never break the page. */ }
    }
    target.addEventListener(type, listener, { capture: true, passive: true })
    listeners.push([target, type, listener])
  }

  on<PointerEvent>(window, 'pointerdown', event => {
    lastPointerAt = Date.now()
    if (paused) return
    endDrag(false)
    const raw = elementOf(event); if (!raw) return
    const { element, target } = describe(raw)
    drag = { pointerId: event.pointerId, button: event.button, element, target, time: Date.now(), x: event.clientX, y: event.clientY, points: [[event.clientX, event.clientY]],
      last: Date.now(), moved: false, box: element.getBoundingClientRect(), modifiers: modifiers(event), point: pointOf(event, element) }
  })
  on<PointerEvent>(window, 'pointermove', event => {
    if (!drag || event.pointerId !== drag.pointerId) return
    if (event.buttons === 0) { endDrag(true, event); return }
    if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) >= 5) drag.moved = true
    const [lastX, lastY] = drag.points[drag.points.length - 1]!
    const now = Date.now()
    if (now - drag.last >= 16 && Math.hypot(event.clientX - lastX, event.clientY - lastY) >= 4) { drag.points.push([event.clientX, event.clientY]); drag.last = now }
  })
  on<PointerEvent>(window, 'pointerup', event => { if (drag && event.pointerId === drag.pointerId) endDrag(true, event) })
  on<PointerEvent>(window, 'pointercancel', event => { if (drag && event.pointerId === drag.pointerId) endDrag(true) })
  on<FocusEvent>(window, 'blur', event => { if (event.target === window) { endDrag(true); flushPending() } })

  on<MouseEvent>(window, 'click', event => {
    if (paused) return
    if (skipClick) { skipClick = false; return }
    const raw = elementOf(event); if (!raw) return
    const { element, target } = describe(raw)
    const now = Date.now()
    if (labelClick && labelClick.element === element && now - labelClick.time < 100 && raw === element) { labelClick = null; return }
    labelClick = raw !== element && raw.closest('label') ? { element, time: now } : null
    if (element.tagName === 'INPUT' && (element as HTMLInputElement).type === 'file') {
      emit({ type: 'unsupported', time: Date.now(), target, reason: 'A file chooser opened; chosen files are not recorded.' }); return
    }
    emit({ type: 'click', time: Date.now(), target, hitSelector: clickHitSelector(event, raw, element),
      button: BUTTONS[event.button] ?? 'left', detail: event.detail, modifiers: modifiers(event), point: pointOf(event, element) })
  })
  on<MouseEvent>(window, 'auxclick', event => {
    if (paused || event.button !== 1) return
    const raw = elementOf(event); if (!raw) return
    const { element, target } = describe(raw)
    emit({ type: 'click', time: Date.now(), target, hitSelector: clickHitSelector(event, raw, element),
      button: 'middle', detail: event.detail, modifiers: modifiers(event), point: pointOf(event, element) })
  })
  on<MouseEvent>(window, 'dblclick', event => {
    if (paused) return
    const raw = elementOf(event); if (!raw) return
    const { element, target } = describe(raw)
    emit({ type: 'dblclick', time: Date.now(), target, hitSelector: clickHitSelector(event, raw, element),
      button: BUTTONS[event.button] ?? 'left', detail: event.detail, modifiers: modifiers(event), point: pointOf(event, element) })
  })
  on<MouseEvent>(window, 'contextmenu', event => {
    if (paused) return
    const raw = elementOf(event); if (!raw) return
    const { element, target } = describe(raw)
    const action = { type: 'contextmenu', time: Date.now(), target, button: 'right', modifiers: modifiers(event), point: pointOf(event, element) }
    flushPending()
    // Whether the app cancelled the browser's menu is known only after every listener ran: a task later, not a microtask.
    later(() => send({ ...action, menu: event.defaultPrevented ? 'cancelled' : 'pending' }), 0)
  })
  on<WheelEvent>(window, 'wheel', event => {
    if (paused) return
    const raw = elementOf(event); if (!raw) return
    const element = actedElement(raw)
    if (wheel && wheel.element !== element) flushWheel()
    if (!wheel) wheel = { element, time: Date.now(), deltaX: 0, deltaY: 0, events: 0, target: describe(raw).target, point: pointOf(event, element), modifiers: modifiers(event), timer: null }
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? innerHeight : 1
    wheel.deltaX += event.deltaX * scale; wheel.deltaY += event.deltaY * scale; wheel.events++
    cancel(wheel.timer); wheel.timer = later(flushWheel, 250)
  })
  on<KeyboardEvent>(window, 'keydown', event => {
    lastKeyAt = Date.now()
    if (paused || event.repeat) return
    const element = elementOf(event) ?? document.activeElement ?? document.body
    if (!element) return
    const kind = classify({ key: event.key, ctrlKey: event.ctrlKey, altKey: event.altKey, metaKey: event.metaKey, isComposing: event.isComposing, altGraph: event.getModifierState('AltGraph') })
    if (kind === 'modifier') return
    const opaqueShadow = couldHideClosedShadow(element)
    if (kind === 'text') {
      // A text field's typing arrives as input events and a date field's as its change; anything else (a canvas, a custom
      // editor) is counted here, unless the target could be hiding a closed shadow root (such as a password input).
      if (textField(element) || (element.tagName === 'INPUT' && DATE_INPUTS.has((element as HTMLInputElement).type))) return
      if (opaqueShadow) { flushPending(); return }
      const acted = actedElement(element)
      if (keyRun && keyRun.element !== acted) flushKeys()
      if (!keyRun) { flushEdit(); flushWheel(); keyRun = { element: acted, time: Date.now(), chars: 0, keys: '', target: describe(element).target, sensitive: isSensitive(acted), timer: null } }
      keyRun.chars++
      if (config.includeText && !keyRun.sensitive && keyRun.keys.length < 200) keyRun.keys += event.key
      cancel(keyRun.timer); keyRun.timer = later(flushKeys, 800)
      return
    }
    // A character typed with Alt or Option (macOS) is still typing in a text field, and any character key is in a protected
    // element or potential closed shadow host: its input event or nothing records it, never its physical key.
    const protectedElement = isSensitive(actedElement(element)) || opaqueShadow
    if ([...event.key].length === 1 && !event.ctrlKey && !event.metaKey && (protectedElement || textField(element))) return
    // In a protected element or potential closed shadow host even arrows and deletions tell something about its value:
    // only leaving, submitting or a shortcut is recorded.
    if (protectedElement && !event.ctrlKey && !event.metaKey && !/^(Enter|Tab|Escape)$/.test(event.key)) return
    // Moving and deleting inside a text field are part of the edit.
    if (textField(element) && !event.ctrlKey && !event.altKey && !event.metaKey && /^(Backspace|Delete|Arrow(Left|Right|Up|Down)|Home|End)$/.test(event.key)) return
    const action: Record<string, unknown> = { type: 'key', time: Date.now(), target: describe(element).target, modifiers: modifiers(event) }
    if (event.code) action.code = event.code
    // The physical key names a shortcut; the character it produced is text, kept only with the text option.
    if (!protectedElement && (config.includeText || (!event.code && [...event.key].length > 1))) action.key = event.key
    emit(action)
  })
  on<InputEvent>(window, 'input', event => {
    const element = elementOf(event)
    if (!element || !textField(element)) return
    const kind = event.inputType ?? ''
    // Pasted and dropped text is its own action; a replacement (spelling, autofill) is not typing. None is read back.
    if (/^insertFrom(Paste|Drop)$|^insertReplacementText$/.test(kind)) { tainted.add(element); return }
    // Text typed while paused is still in the field afterwards; that field's value is never read back.
    if (paused) { tainted.add(element); return }
    // Undo, redo and formatting come from a key or menu that is recorded itself.
    if (/^(history|format)/.test(kind)) return
    // A contenteditable element that can host a closed shadow root receives retargeted input events from controls inside
    // that closed shadow root; record only when the composed selection is actually inside this element.
    if ((element as HTMLElement).isContentEditable === true && couldHideClosedShadow(element) && !selectionInElement(element)) {
      flushPending(); return
    }
    if (edit && edit.element !== element) flushEdit()
    if (!edit) { flushKeys(); flushWheel(); edit = { element, time: Date.now(), chars: 0, target: describe(element).target, sensitive: isSensitive(element), timer: null } }
    edit.chars += typeof event.data === 'string' ? event.data.length : (event.inputType ?? '').startsWith('delete') ? 0 : 1
    cancel(edit.timer); edit.timer = later(flushEdit, 800)
  })
  on<Event>(window, 'change', event => {
    if (paused) return
    const element = elementOf(event)
    if (!element || textField(element)) return
    if (element.tagName === 'SELECT') {
      const select = element as HTMLSelectElement
      const action: Record<string, unknown> = { type: 'change', time: Date.now(), target: describe(element).target }
      // A protected select (an expiry month, say) records that it changed, not to what.
      if (!isSensitive(element)) action.selectedIndex = select.selectedIndex
      if (config.includeText && !isSensitive(element)) { const text = clean(select.selectedOptions[0]?.label ?? '', 80); if (text) action.text = text }
      emit(action)
    } else if (element.tagName === 'INPUT' && ['range', 'color', 'date', 'time', 'datetime-local', 'month', 'week'].includes((element as HTMLInputElement).type)) {
      const action: Record<string, unknown> = { type: 'change', time: Date.now(), target: describe(element).target }
      if (config.includeText && !isSensitive(element)) action.text = clean((element as HTMLInputElement).value, 80)
      emit(action)
    }
  })
  on<FocusEvent>(window, 'focusin', event => {
    if (paused) return
    // Only focus moved by the keyboard: a click already says where focus went, and a page script's focus is not the user's.
    const now = Date.now()
    if (now - lastKeyAt > 300 || now - lastPointerAt < 300) return
    const element = elementOf(event); if (!element) return
    emit({ type: 'focus', time: now, target: describe(element).target })
  })
  on<ClipboardEvent>(window, 'paste', event => {
    if (paused) return
    const element = elementOf(event); if (!element) return
    emit({ type: 'paste', time: Date.now(), target: describe(element).target })
  })
  on<SubmitEvent>(window, 'submit', event => {
    if (paused) return
    const element = elementOf(event); if (!element) return
    emit({ type: 'submit', time: Date.now(), target: describe(element).target })
  })
  on<DragEvent>(window, 'dragstart', event => {
    drag = null
    const element = elementOf(event)
    dropSource = element && !paused ? describe(element).target : null
  })
  on<DragEvent>(window, 'drop', event => {
    if (paused) return
    const raw = elementOf(event); if (!raw) return
    const { element, target } = describe(raw)
    const action: Record<string, unknown> = { type: 'drop', time: Date.now(), target, point: pointOf(event, element) }
    if (dropSource) action.source = dropSource
    dropSource = null
    emit(action)
  })
  on<Event>(window, 'dragend', () => { dropSource = null })
  on<PageTransitionEvent>(window, 'pagehide', () => { endDrag(false); flushPending() })

  const reset = (): void => {
    for (const pending of [edit, keyRun, wheel]) if (pending) cancel(pending.timer)
    edit = null; keyRun = null; wheel = null; drag = null; dropSource = null
  }
  scope[config.guard] = {
    /** Sends what was typed or scrolled before the pause, then records nothing until resumed. */
    pause(): void { if (stopped) return; endDrag(false); flushPending(); reset(); paused = true },
    resume(): void { if (!stopped) paused = false },
    /** Ends this world's recording. `discard` drops anything still buffered (the page left the recording). */
    stop(discard: boolean): void {
      if (stopped) return
      if (!discard && !paused) { endDrag(false); flushPending() }
      reset()
      stopped = true
      for (const [target, type, listener] of listeners) target.removeEventListener(type, listener, { capture: true })
      listeners.length = 0
      for (const id of timers) clearTimeout(id)
      timers.clear()
    },
  }
}

/** The source evaluated in each isolated world: the recorder with its configuration and its four helpers. */
export function browserRecorderSource(config: RecorderScriptConfig, selectorValueSafe: SelectorValueSafe): string {
  return `(${browserRecorderScript.toString()})(${JSON.stringify(config)}, ${classifyKey.toString()}, ${labelRule.toString()}, ${canHostClosedShadow.toString()}, ${selectorValueSafe.toString()})`
}
