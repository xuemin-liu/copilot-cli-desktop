import type { browserPrivateElements } from './browser-read-script.js'

type BodyScrollportLookup = {
  token: string
  body: HTMLElement
  canvas: Element
  measurement?: { layout: string; clip: [number, number, number, number] }
}

/** A frame-local snapshot shared by the observer and the code that consumes its clip. */
export function bodyScrollportLayout(body: HTMLElement): string {
  const bounds = body.getBoundingClientRect()
  const style = getComputedStyle(body)
  const scrollbar = getComputedStyle(body, '::-webkit-scrollbar')
  return JSON.stringify([
    bounds.left, bounds.top, bounds.right, bounds.bottom, body.currentCSSZoom ?? 1,
    style.borderLeftWidth, style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth,
    style.boxSizing, body.clientLeft, body.clientTop, body.scrollWidth, body.scrollHeight,
    style.overflowX, style.overflowY, style.direction, style.writingMode,
    style.scrollbarGutter, style.scrollbarWidth, scrollbar.display, scrollbar.width, scrollbar.height,
  ])
}

/** Serialized into the same isolated world as the canvas lookup. */
export function measureBodyScrollport(token: string, layoutOf: typeof bodyScrollportLayout): Promise<void> {
  const scope = globalThis as typeof globalThis & { __desktopBodyScrollport?: BodyScrollportLookup }
  const lookup = scope.__desktopBodyScrollport
  if (lookup?.token !== token) return Promise.resolve()
  const { body, canvas } = lookup
  if (document.body !== body || !canvas.isConnected) return Promise.resolve()
  return new Promise(resolve => {
    const before = layoutOf(body)
    const observer = new IntersectionObserver(([entry]) => {
      const clip = entry?.rootBounds
      // The browser samples all entries before callbacks run. Another callback may have changed layout.
      if (scope.__desktopBodyScrollport === lookup && document.body === body && canvas.isConnected
        && clip && before === layoutOf(body)) {
        lookup.measurement = { layout: before, clip: [clip.left, clip.top, clip.right, clip.bottom] }
      }
      finish()
    }, { root: body })
    const finish = (): void => { observer.disconnect(); clearTimeout(timer); resolve() }
    const timer = setTimeout(finish, 500)
    observer.observe(canvas)
  })
}

/** Serialized fixed browser operations. Selectors and values are data, never source code. */
export function browserTestScript(operation: string, args: Record<string, any>, privacy: ReturnType<typeof browserPrivateElements>,
  modal: Element | null = null, topLayer: Element[] = [], layoutOf?: typeof bodyScrollportLayout): Record<string, any> | Promise<Record<string, any>> {
  const canvasScope = globalThis as typeof globalThis & {
    __desktopRegionCanvas?: { token: string; canvas: HTMLCanvasElement }
    __desktopBodyScrollport?: BodyScrollportLookup
  }
  if (operation === 'canvasRegion') delete canvasScope.__desktopRegionCanvas
  const scrollportLookup = args.useBodyScrollport && canvasScope.__desktopBodyScrollport?.token === args.bodyScrollportToken
    ? canvasScope.__desktopBodyScrollport : undefined
  if (operation === 'canvasRegion' || operation === 'target' && args.canvasPoint) delete canvasScope.__desktopBodyScrollport
  if (Date.now() > args.deadline) return { error: 'Test operation expired.' }
  if (args.allowedOrigin && location.origin !== args.allowedOrigin) return { error: 'Test input frame is outside the enabled origin.' }
  const parent = (element: Element): Element | null => element.parentElement
    ?? (element.getRootNode() instanceof ShadowRoot ? (element.getRootNode() as ShadowRoot).host : null)
  const contains = (ancestor: Element, element: Element | null): boolean => {
    for (let node = element; node; node = parent(node)) if (node === ancestor) return true
    return false
  }
  const styles = new WeakMap<Element, CSSStyleDeclaration>()
  const styleOf = (element: Element): CSSStyleDeclaration => {
    let style = styles.get(element)
    if (!style) { style = getComputedStyle(element); styles.set(element, style) }
    return style
  }
  const privateRegion = (element: Element): boolean => {
    for (let node: Element | null = element; node; node = parent(node)) if (node.hasAttribute('data-private')) return true
    return false
  }
  const sensitiveField = (element: Element): boolean => element instanceof HTMLInputElement && element.type === 'password'
    || (element.getAttribute('autocomplete') ?? '').split(/\s+/).some(token => /^(one-time-code|cc-.*|current-password|new-password)$/i.test(token))
  const privateContent = (element: Element): boolean => privateRegion(element) || sensitiveField(element)
    || element.querySelector('[data-private]') !== null
  const visible = (element: Element): boolean => {
    for (let node: Element | null = element; node; node = node.parentElement ?? (node.getRootNode() instanceof ShadowRoot ? (node.getRootNode() as ShadowRoot).host : null)) {
      const style = styleOf(node)
      // Opacity-zero inputs are commonly the actual interaction surface for
      // styled checkboxes/radios. Keep rendered visibility separate from opacity.
      if (style.display === 'none' || style.visibility === 'hidden' || node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true') return false
    }
    return element.getClientRects().length > 0
  }
  const name = (element: Element, depth = 0): string => {
    if (privateRegion(element)) return '[private]'
    const label = element.getAttribute('aria-label')
    if (label) return label.slice(0, 200)
    if (!depth && element.hasAttribute('aria-labelledby')) {
      const root = element.getRootNode() as Document | ShadowRoot
      const labels = (element.getAttribute('aria-labelledby') ?? '').split(/\s+/).slice(0, 10)
        .map(id => root.getElementById(id)).filter((label): label is HTMLElement => label instanceof HTMLElement && visible(label))
      if (labels.length) return labels.map(label => name(label, 1)).join(' ').slice(0, 200)
    }
    const labels = (element as HTMLInputElement).labels
    if (labels?.length) return [...labels].map(label => name(label, 1)).join(' ').slice(0, 200)
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    let text = ''; let visited = 0
    while (walker.nextNode() && text.length < 200 && ++visited < 1000) {
      let protectedText = false
      for (let parent: Element | null = walker.currentNode.parentElement; parent; parent = parent.parentElement ?? (parent.getRootNode() instanceof ShadowRoot ? (parent.getRootNode() as ShadowRoot).host : null)) {
        if (parent.matches('input,textarea,select,[contenteditable],[data-private]') || !visible(parent)) { protectedText = true; break }
      }
      if (!protectedText) text += walker.currentNode.textContent ?? ''
    }
    return text.trim().slice(0, 200)
  }
  const find = (selector: string, filterText = true): Element[] => {
    const matches: Element[] = []; let visited = 0
    const walk = (root: Document | ShadowRoot): void => {
      matches.push(...root.querySelectorAll(selector))
      if (matches.length > 10000) throw new Error('Too many matches.')
      for (const element of root.querySelectorAll('*')) {
        if (++visited > 30000 || Date.now() > args.deadline) throw new Error('Page inspection limit exceeded.')
        if (element.shadowRoot) walk(element.shadowRoot)
      }
    }
    walk(document)
    // A text target filter is a content query too: even visible/hidden/count
    // would otherwise expose private text one matching guess at a time.
    return matches.filter(element => !filterText || !args.text
      || !privateContent(element) && (element as HTMLElement).innerText?.includes(args.text))
  }
  const scope = globalThis as typeof globalThis & {
    __desktopTestDiscovery?: { generation: string; nodes: Map<string, Element> }
    __desktopTestCanvas?: { key: string; element: Element; hosts: Element[] }
    __desktopTestImageTarget?: { key: string; element: Element }
    __desktopTestSettle?: string
  }
  const fromRef = (ref: string): Element => {
    const element = scope.__desktopTestDiscovery?.nodes.get(ref)
    if (!element || !element.isConnected || element.ownerDocument !== document) throw new Error('Target reference is stale, replaced, or belongs to another page, frame, document or discovery generation. Discover targets again.')
    return element
  }
  const metadata = (element: Element | null): Record<string, any> | null => element ? {
    tag: element.localName, id: element.id.slice(0, 120),
    classes: [...element.classList].slice(0, 8).map(value => value.slice(0, 80)), role: element.getAttribute('role')?.slice(0, 80) ?? null,
  } : null
  const hitAt = (x: number, y: number): Element | null => {
    let hit = document.elementFromPoint(x, y)
    while (hit?.shadowRoot) { const deep = hit.shadowRoot.elementFromPoint(x, y); if (!deep || deep === hit) break; hit = deep }
    return hit
  }
  const disabled = (element: Element): boolean => {
    for (let node: Element | null = element; node; node = parent(node)) if (node.matches(':disabled,[inert]') || node.getAttribute('aria-disabled') === 'true') return true
    return false
  }
  try {
    if (operation === 'invalidate') { delete scope.__desktopTestDiscovery; delete scope.__desktopTestSettle; delete scope.__desktopTestImageTarget; return { passed: true } }
    if (operation === 'clearImageTarget') { delete scope.__desktopTestImageTarget; return { passed: true } }
    if (operation === 'verifyDiscovery') return scope.__desktopTestDiscovery?.generation === String(args.generation)
      ? { passed: true } : { error: 'Target document changed during follow-up discovery. Read the frame again.' }
    const scalarScope = globalThis as typeof globalThis & { __desktopTestScalars?: { run: string; values: Map<string, { value: string; element: Element; attribute: string; step: number }>; filled: WeakSet<Element> } }
    if (operation === 'clearCaptures') {
      delete scalarScope.__desktopTestScalars
      delete scope.__desktopTestCanvas
      delete scope.__desktopTestImageTarget
      delete scope.__desktopTestSettle
      delete canvasScope.__desktopRegionCanvas
      delete canvasScope.__desktopBodyScrollport
      return { passed: true }
    }
    const scalarState = (): NonNullable<typeof scalarScope.__desktopTestScalars> => {
      if (!scalarScope.__desktopTestScalars || scalarScope.__desktopTestScalars.run !== args.runScope) scalarScope.__desktopTestScalars = { run: args.runScope, values: new Map(), filled: new WeakSet() }
      return scalarScope.__desktopTestScalars
    }
    // What a person typed into a field is theirs, whatever the field is called: a name or an autocomplete hint cannot
    // prove a plain text box holds nothing private. So the live value of a field a person can type in is compared only
    // when this run filled it, or when the application itself marks the field `data-public` (its author's statement
    // that the field holds nothing private, as `data-private` is the opposite one). A read-only or disabled field
    // shows the application's own state, like text does, and a list offers the page's own options.
    // An editor made with contenteditable is such a field too. The run fills the editor itself, and what is asserted may
    // be an element inside it, so the editor and every editable element around the target are looked at.
    const editorCleared = (element: Element): boolean => {
      for (let node: Element | null = element; node; node = parent(node)) {
        if (node instanceof HTMLElement && node.isContentEditable && (node.hasAttribute('data-public') || scalarState().filled.has(node))) return true
      }
      return false
    }
    const typedByPerson = (element: Element): boolean =>
      (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement && !/^(checkbox|radio|button|submit|reset|image|file|hidden|range|color)$/.test(element.type))
        ? !element.readOnly && !element.disabled && !element.hasAttribute('data-public') && !scalarState().filled.has(element)
        : element instanceof HTMLElement && element.isContentEditable && !editorCleared(element)
    const publicScalar = (element: Element, attribute: string): string => {
      if (!element.isConnected || element.ownerDocument !== document || !visible(element)) throw new Error('Scalar source is hidden, removed, replaced or in another document.')
      if (privateContent(element)) throw new Error('Scalar values are unavailable for private regions or sensitive fields.')
      const value = element.getAttribute(attribute)
      if (value === null) throw new Error('Scalar attribute is missing.')
      if (value.length > 256) throw new Error('Scalar attribute exceeds 256 characters.')
      return value
    }
    if (operation === 'settle') return new Promise(resolve => {
      let done = false; let frame = 0
      const finish = (painted: boolean): void => {
        if (done) return; done = true; clearTimeout(timer); cancelAnimationFrame(frame)
        if (args.settleToken !== undefined) {
          if (painted) scope.__desktopTestSettle = String(args.settleToken)
          else delete scope.__desktopTestSettle
        }
        resolve({ painted })
      }
      // A hidden tab may get a frame only once per second. Fill needs both frames before it can trust focus.
      const timer = setTimeout(() => finish(false), args.action === 'fill' ? 3000 : 500)
      frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => finish(true)) })
    })
    if (operation === 'viewport') return { width: innerWidth, height: innerHeight, dpr: devicePixelRatio }
    if (operation === 'inspect') {
      if (args.requireSettleToken !== undefined) {
        const expected = String(args.requireSettleToken)
        const matched = scope.__desktopTestSettle === expected
        delete scope.__desktopTestSettle
        if (!matched) return { error: 'Target document changed during follow-up discovery. Read the frame again.' }
      }
      const primaryTargets: Element[] = [], fallbackTargets: Element[] = [], unavailable: Element[] = []
      const counts = new Map<string, number>()
      let visited = 0, capped = false
      const primary = (element: Element): boolean => element.matches('input,textarea,select,button,a,summary,[role],[tabindex],[title],[aria-label],[aria-labelledby],[aria-haspopup],[aria-controls],[onclick],[contenteditable="true"],tr,img,canvas,svg,[data-testid]')
        || typeof (element as HTMLElement).onclick === 'function' || styleOf(element).cursor === 'pointer'
      const addCount = (key: string): void => { counts.set(key, (counts.get(key) ?? 0) + 1) }
      // Walk each element exactly once, including open shadow roots. Candidate
      // storage is capped independently of the traversal: inert leaf divs must
      // not crowd out a real control near the end of a large page. Four scalar
      // counters per node establish uniqueness without another selector traversal.
      const walkers = [document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT)]
      while (walkers.length && visited < 30000 && Date.now() < args.deadline - 250) {
        const element = walkers.at(-1)!.nextNode() as Element | null
        if (!element) { walkers.pop(); continue }
        visited++
        const tag = element.localName
        addCount(`tag\0${tag}`)
        if (element.id) addCount(`id\0${element.id}`)
        if (element.hasAttribute('data-testid')) addCount(`testid\0${element.getAttribute('data-testid')}`)
        if (element.hasAttribute('name')) addCount(`name\0${tag}\0${element.getAttribute('name')}`)
        if (element.shadowRoot) walkers.push(document.createTreeWalker(element.shadowRoot, NodeFilter.SHOW_ELEMENT))
        const explicit = primary(element)
        if (!explicit && !(element.matches('div,span') && !element.children.length)) continue
        const candidates = explicit ? primaryTargets : fallbackTargets
        if (candidates.length >= 200) { capped = true; continue }
        if (!visible(element)) {
          if (unavailable.length < 50) unavailable.push(element)
          else capped = true
          continue
        }
        if (element.localName === 'svg') {
          let decorative = false
          for (let node = parent(element); node; node = parent(node)) if (node.matches('button,a,summary,[role="button"],[role="tab"],svg')) { decorative = true; break }
          if (decorative) continue
        }
        candidates.push(element)
      }
      const complete = walkers.length === 0
      const matches = [...primaryTargets, ...fallbackTargets]
      const generation = String(args.generation)
      const nodes = new Map<string, Element>()
      const targets = matches.slice(0, 200).map((element, index) => {
        const ref = `${generation}-t${index + 1}`; nodes.set(ref, element)
        const rect = element.getBoundingClientRect()
        const x = Math.max(0, rect.left) + Math.min(rect.width, innerWidth - Math.max(0, rect.left)) / 2
        const y = Math.max(0, rect.top) + Math.min(rect.height, innerHeight - Math.max(0, rect.top)) / 2
        const hit = hitAt(x, y)
        let transparent = false
        for (let node: Element | null = element; node; node = parent(node)) if (Number(styleOf(node).opacity) === 0) { transparent = true; break }
        const reason = disabled(element) ? 'disabled' : rect.right <= 0 || rect.bottom <= 0 || rect.left >= innerWidth || rect.top >= innerHeight ? 'offscreen'
          : !contains(element, hit) ? 'covered at inspected point' : transparent ? 'transparent; may still receive input' : null
        const id = element.id, testid = element.getAttribute('data-testid'), fieldName = element.getAttribute('name'), tag = element.localName
        const selector = id ? `#${CSS.escape(id)}` : testid !== null ? `[data-testid="${CSS.escape(testid)}"]`
          : fieldName !== null ? `${tag}[name="${CSS.escape(fieldName)}"]` : tag
        const key = id ? `id\0${id}` : testid !== null ? `testid\0${testid}` : fieldName !== null ? `name\0${tag}\0${fieldName}` : `tag\0${tag}`
        const protectedContent = privateRegion(element)
        return {
        ref, selectorUnique: complete && counts.get(key) === 1, reason, hit: metadata(hit), selector,
        tag: element.tagName.toLowerCase(), type: element.getAttribute('type'),
        name: name(element),
        title: protectedContent ? '[private]' : element.getAttribute('title')?.slice(0, 200) ?? null, role: protectedContent ? null : element.getAttribute('role')
          ?? ({ button: 'button', a: 'link', select: 'combobox', textarea: 'textbox', summary: 'button' } as Record<string, string>)[element.localName] ?? null,
        expanded: protectedContent ? null : element.getAttribute('aria-expanded'), selected: protectedContent ? null : element.getAttribute('aria-selected'),
        bounds: (() => { const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height } })(),
        disabled: disabled(element),
      } })
      scope.__desktopTestDiscovery = { generation, nodes }
      return { generation, targets, unavailable: unavailable.map(element => ({ ...metadata(element), reason: 'hidden by styles, an ancestor, aria-hidden, or no rendered box' })),
        inspection: { visited, complete },
        viewport: { width: innerWidth, height: innerHeight, devicePixelRatio }, timestamp: new Date().toISOString(), truncated: !complete || capped || matches.length > 200,
        limitations: ['References are valid only in this page/frame/document and latest discovery generation. Coverage is sampled at the visible center; every input point is hit-tested again.'] }
    }
    if (operation === 'probe' && args.condition === 'url') return { passed: location.href.includes(args.expected) }
    if (operation === 'pageFocus') {
      // Keys go to the focused element. Inside a frame they would reach another document, perhaps another origin.
      let active: Element | null = document.activeElement
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement
      return { focus: active && active !== document.body && active !== document.documentElement ? metadata(active) : null,
        inFrame: active instanceof HTMLIFrameElement || active instanceof HTMLFrameElement || active instanceof HTMLObjectElement || active instanceof HTMLEmbedElement }
    }
    // Records drag-and-drop events in this isolated world while dragTo runs. The page's own listeners and
    // data are untouched; only event types, whether handlers accepted, and the final drop effect are kept.
    const drags = globalThis as typeof globalThis & { __desktopTestDrag?: { token: string; stop: () => void; report: () => Record<string, any> } }
    if (operation === 'dragWatch') {
      drags.__desktopTestDrag?.stop()
      const targets = (globalThis as typeof globalThis & { __desktopTestTargets?: Map<string, { element: Element; input: Element }> }).__desktopTestTargets
      const source = targets?.get(String(args.reference))?.element, dropTarget = targets?.get(String(args.dropReference))?.element
      if (!source || !dropTarget) return { error: 'Drag source or drop target was replaced. Inspect the page again.' }
      const counts: Record<string, number> = { dragstart: 0, dragenter: 0, dragover: 0, dragleave: 0, drop: 0, dragend: 0 }
      let lastOver: Event | null = null, drop: Event | null = null, dropOnTarget: boolean | null = null, dropEffect: string | null = null, sourceStarted = false
      const record = (event: Event): void => {
        counts[event.type] = (counts[event.type] ?? 0) + 1
        const node = event.composedPath()[0]
        const element = node instanceof Element ? node : null
        if (event.type === 'dragstart') sourceStarted = contains(source, element)
        if (event.type === 'dragover') lastOver = event
        if (event.type === 'drop') { drop = event; dropOnTarget = contains(dropTarget, element) }
        if (event.type === 'dragend') dropEffect = (event as DragEvent).dataTransfer?.dropEffect ?? null
      }
      for (const type of Object.keys(counts)) addEventListener(type, record, true)
      drags.__desktopTestDrag = { token: String(args.reference),
        stop: () => { for (const type of Object.keys(counts)) removeEventListener(type, record, true); delete drags.__desktopTestDrag },
        // defaultPrevented is read after dispatch, so it reflects the page's handlers, not this capture listener.
        report: () => ({ dragstartFired: counts.dragstart! > 0, dragstartOnSource: sourceStarted, dragoverAccepted: (lastOver as Event | null)?.defaultPrevented ?? false,
          dropFired: drop !== null, dropAccepted: (drop as Event | null)?.defaultPrevented ?? false, dropOnTarget, dragendFired: counts.dragend! > 0, dropEffect, events: { ...counts } }) }
      return { passed: true }
    }
    if (operation === 'dragReport') {
      const watch = drags.__desktopTestDrag
      if (!watch || watch.token !== args.reference) return { error: 'Drag events were not recorded: the document changed during the drag.' }
      const report = watch.report()
      if (args.stop) watch.stop()
      return report
    }
    // A canvas-region step pinned its canvas before any input. If that canvas is gone (removed, replaced, or the document
    // navigated) the step reports canvas-replaced, before a stale targetRef or an empty match could hide why.
    if ((operation === 'canvasRegion' || args.canvasPoint) && args.requireReference && args.reference) {
      const pinned = (globalThis as typeof globalThis & { __desktopTestTargets?: Map<string, { element: Element; input: Element }> })
        .__desktopTestTargets?.get(String(args.reference))?.element
      if (!pinned || !pinned.isConnected || pinned.ownerDocument !== document) {
        // The wording matches the target errors the runner classifies, so a press already sent is still reported as delivered.
        return { code: 'canvas-replaced', ...(operation === 'canvasRegion' ? {} : { error: pinned
          ? 'Target was replaced during the action: the pinned canvas was removed or replaced. Inspect the canvas region again.'
          : 'Target document changed during the action. Inspect the canvas region again.' }) }
      }
    }
    if (operation === 'verifyFill') {
      // An input handler can remove the field synchronously. Check the original, even when a selector
      // would now find a different field or its discovery reference has expired.
      const target = (globalThis as typeof globalThis & { __desktopTestTargets?: Map<string, { element: Element }> })
        .__desktopTestTargets?.get(args.reference)?.element
      if (!(target instanceof HTMLElement) || target.ownerDocument !== document) return { passed: false }
      if (args.clearing && (!target.isConnected || (target.getRootNode() as Document | ShadowRoot).activeElement !== target)) {
        return { error: 'Input focus changed during the action.' }
      }
      const expected: string = args.clearing ? '' : target instanceof HTMLInputElement ? args.value : args.value.replace(/\r\n?/g, '\n')
      let matches: boolean
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        matches = !target.validity.badInput && target.value === expected
      } else {
        // innerText applies text-transform and collapses spaces. Read the stored text instead, preserving the
        // line boundaries Chromium creates with block siblings. A trailing BR holds the caret on an empty line.
        if (target.querySelector('img,hr,svg,canvas,iframe,object,embed,video,audio,input,select,textarea,button')) return { passed: false }
        const editorText = (parent: Element): string => {
          let text = '', indentation = '', previous: 'block' | 'br' | 'inline' | undefined
          const visit = (container: Element): void => {
            const collapses = getComputedStyle(container).whiteSpaceCollapse === 'collapse'
            for (const child of container.childNodes) {
              if (child instanceof Text) {
                if (!child.data) continue
                // Ignore source indentation next to blocks, but keep whitespace between inline runs.
                if (collapses && /^[\t\n\r\f ]+$/.test(child.data)) { indentation += child.data; continue }
              } else if (!(child instanceof Element)) continue
              const block = child instanceof Element && /^(block|list-item|flow-root|flex|grid|table)/.test(getComputedStyle(child).display)
              // Inline formatting does not end the line. Carry pending breaks across wrapper boundaries.
              if (!block && child instanceof Element && !(child instanceof HTMLBRElement)) { visit(child); continue }
              // A BR only separates lines when followed by more inline content. A following block
              // already provides that boundary, and a final BR is the editor's caret placeholder.
              if (previous && (block || previous === 'block' || previous === 'br')) text += '\n'
              if (!block && previous !== 'block') text += indentation
              indentation = ''
              if (child instanceof Text) text += child.data
              else if (!(child instanceof HTMLBRElement)) text += editorText(child)
              previous = block ? 'block' : child instanceof HTMLBRElement ? 'br' : 'inline'
            }
          }
          visit(parent)
          return previous === 'block' ? text : text + indentation
        }
        matches = editorText(target).replace(/\u00a0/g, ' ') === expected.replace(/\u00a0/g, ' ')
      }
      if (matches && !args.clearing) scalarState().filled.add(target)
      return { passed: matches }
    }
    const found = args.targetRef ? [fromRef(String(args.targetRef))] : find(String(args.selector))
    if (operation === 'inspectElement') {
      // Read-only: no scrolling, focus or input. Visibility is exactly what visible and click use; the other observations
      // (viewport, opacity, the element at the centre) are reported beside it, since they do not make an element hidden.
      // assignedSlot hides closed roots. Follow the modal's enclosing roots to recover actual assignments, including
      // a slot that is itself assigned to a slot in a nested shadow root.
      const closedSlots = new WeakMap<Element, HTMLSlotElement>()
      for (let root = modal?.getRootNode(); root && 'host' in root;) {
        const shadow = root as ShadowRoot
        if (shadow.mode === 'closed') {
          for (const slot of shadow.querySelectorAll('slot')) {
            for (const element of slot.assignedElements()) closedSlots.set(element, slot)
          }
        }
        root = shadow.host.getRootNode()
      }
      // Content the page does not render although it keeps boxes: inside a closed details, apart from that details' first summary
      // and what it contains, or under an ancestor with content-visibility: hidden (the ancestor's own box stays shown).
      // Rendering ancestors follow slot assignment (the flat tree): slotted content is rendered where its slot is, so a closed
      // details inside a component's shadow tree skips the light-DOM content assigned to its body slot.
      const rendered = (node: Element): Element | null => node.assignedSlot ?? closedSlots.get(node) ?? parent(node)
      const renderedWithin = (ancestor: Element, node: Element): boolean => {
        for (let current: Element | null = node; current; current = rendered(current)) if (current === ancestor) return true
        return false
      }
      // Chromium's own rendered visibility decides whether content is skipped (it sees closed shadow roots and CSS that opens a closed
      // details' body); the ancestor walk names the reason when it can.
      const skipped = (element: Element): string | null => {
        const reason = skippedBy(element)
        const check = (element as Element & { checkVisibility?: () => boolean }).checkVisibility
        if (typeof check !== 'function') return reason
        // checkVisibility() is also false for an element with no box (display: contents, an option in a closed select): that is no-box.
        return check.call(element) ? null : reason ?? (element.getClientRects().length ? 'content-visibility' : null)
      }
      const skippedBy = (element: Element): string | null => {
        for (let node = rendered(element); node; node = rendered(node)) {
          if (node.localName === 'details' && !node.hasAttribute('open')) {
            const summary = [...node.children].find(child => child.localName === 'summary')
            if (!summary || !renderedWithin(summary, element)) return 'closed-details'
          }
          if (styleOf(node).contentVisibility === 'hidden') return 'content-visibility'
        }
        return null
      }
      const seen = (element: Element): boolean => visible(element) && !skipped(element)
      const hiddenReason = (element: Element): string | null => {
        if (element.getAttribute('aria-hidden') === 'true') return 'aria-hidden'
        for (let node: Element | null = element; node; node = parent(node)) {
          const style = styleOf(node)
          if (style.display === 'none') return 'display-none'
          if (node.hasAttribute('hidden')) return 'hidden-attribute'
          if (style.visibility === 'hidden') return 'visibility-hidden'
          if (node.getAttribute('aria-hidden') === 'true') return 'aria-hidden'
        }
        return skipped(element) ?? (element.getClientRects().length ? null : 'no-box')
      }
      const describe = (element: Element): Record<string, any> => {
        const rect = element.getBoundingClientRect(), shown = seen(element), protectedContent = privateRegion(element)
        let transparent = false
        for (let node: Element | null = element; node; node = rendered(node)) if (Number(styleOf(node).opacity) === 0) { transparent = true; break }
        // Chromium's opacity-aware check also sees ancestors a closed shadow root hides from the walk.
        const checkVisibility = (element as Element & { checkVisibility?: (options?: Record<string, boolean>) => boolean }).checkVisibility
        if (!transparent && shown && typeof checkVisibility === 'function' && checkVisibility.call(element) && !checkVisibility.call(element, { opacityProperty: true })) transparent = true
        const left = Math.max(0, rect.left), top = Math.max(0, rect.top), right = Math.min(innerWidth, rect.right), bottom = Math.min(innerHeight, rect.bottom)
        const inViewport = shown && right > left && bottom > top
        // The clamped visible centre, as a click without a point would use it.
        const hit = inViewport ? hitAt((left + right) / 2, (top + bottom) / 2) : null
        const covered = inViewport && !contains(element, hit)
        const disabledReason = (() => {
          // Native :disabled already follows fieldsets, exempting controls in a disabled fieldset's first legend.
          if (element.matches(':disabled')) return 'disabled'
          // Computed interactivity also sees inherited inertness through closed shadow roots.
          if (styleOf(element).getPropertyValue('interactivity') === 'inert') return 'inert'
          // An open modal dialog makes everything outside it inert, and inertness from outside does not pass into it.
          if (modal && !renderedWithin(modal, element)) return 'inert'
          let inheritsInert = true
          for (let node: Element | null = element; node; node = rendered(node)) {
            if (inheritsInert && node.matches('[inert]')) return 'inert'
            if (node.getAttribute('aria-disabled') === 'true') return 'aria-disabled'
            if (node === modal) inheritsInert = false
          }
          return null
        })()
        return {
          visible: shown, ...(shown ? {} : { hiddenReason: hiddenReason(element) ?? 'no-box' }),
          enabled: disabledReason === null, ...(disabledReason ? { disabledReason } : {}),
          bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, zeroSize: rect.width === 0 || rect.height === 0,
          inViewport, transparent, hit: !inViewport ? 'not-tested' : covered ? 'covered' : 'self',
          ...(covered ? { coveredBy: hit && privateRegion(hit) ? { protected: true } : metadata(hit) } : {}),
          tag: element.localName, role: protectedContent ? null : element.getAttribute('role'), name: name(element),
        }
      }
      const shown = found.filter(seen)
      return { count: found.length, visibleCount: shown.length, unique: found.length === 1, matches: found.slice(0, 5).map(describe), truncated: found.length > 5 }
    }
    const matches = found.filter(visible)
    if (operation === 'sampleMetrics' || operation === 'assertMeasurement') {
      if (matches.length !== 1) return { error: 'Sampling needs exactly one visible public target.' }
      const element = matches[0]!
      if (operation === 'assertMeasurement') {
        const value = publicScalar(element, 'data-measurement-value'), unit = publicScalar(element, 'data-measurement-unit')
        if (!value.trim() || !Number.isFinite(Number(value))) return { error: 'Measurement value is not a finite number.' }
        return { passed: unit === args.unit && Math.abs(Number(value) - args.expected) <= (args.tolerance ?? 0),
          reason: unit !== args.unit ? 'Measurement unit does not match.' : 'Measurement differs from the expected fixture value.',
          data: { measurement: { unit: args.unit, expected: args.expected, tolerance: args.tolerance ?? 0, source: 'viewer public attributes; actual value withheld' } } }
      }
      const samples: Record<string, number> = Object.create(null) as Record<string, number>
      for (const sample of args.samples) {
        const raw = publicScalar(element, sample.attribute), value = Number(raw)
        if (!raw.trim() || !Number.isFinite(value) || value < 0 || value > 1e12) return { error: 'Metric values must be nonnegative finite numbers within 0–1e12.' }
        samples[sample.name] = value
      }
      return { passed: true, samples }
    }
    if (operation === 'capture') {
      if (matches.length !== 1) return { error: 'Capture requires exactly one visible target.' }
      const state = scalarState()
      if (state.values.size >= 20 || state.values.has(args.name)) return { error: 'Capture limit or duplicate capture name.' }
      const value = publicScalar(matches[0]!, args.attribute)
      state.values.set(args.name, { value, element: matches[0]!, attribute: args.attribute, step: args.stepNumber })
      return { passed: true, value }
    }
    // A canvas's content box in viewport CSS pixels: its border box less borders and padding, which CSS zoom scales.
    /** The rendering (flat-tree) parent: an element assigned to an open shadow root's slot renders under that slot. */
    const renderedParent = (node: Element): Element | null => node.assignedSlot ?? parent(node)
    const canvasContent = (canvas: Element): DOMRect => {
      const box = canvas.getBoundingClientRect()
      const canvasStyle = styleOf(canvas)
      const zoom = canvas.currentCSSZoom ?? 1
      const inset = (border: string, padding: string): number => (parseFloat(border) + parseFloat(padding)) * zoom
      const left = inset(canvasStyle.borderLeftWidth, canvasStyle.paddingLeft)
      const right = inset(canvasStyle.borderRightWidth, canvasStyle.paddingRight)
      const top = inset(canvasStyle.borderTopWidth, canvasStyle.paddingTop)
      const bottom = inset(canvasStyle.borderBottomWidth, canvasStyle.paddingBottom)
      return new DOMRect(box.x + left, box.y + top, box.width - left - right, box.height - top - bottom)
    }
    // Private content, or anything the screenshot mask hides, is never described, targeted or named.
    const protectedElement = (element: Element): boolean => {
      if (privateContent(element)) return true
      for (let node: Element | null = element; node; node = parent(node)) if (privacy.masked(node)) return true
      // Slotted content is also private or masked when a rendered (slot) ancestor is.
      for (let node: Element | null = element; node; node = renderedParent(node)) if (node.hasAttribute('data-private') || privacy.masked(node)) return true
      return false
    }
    /**
     * Whether content-box fractions map linearly onto this canvas's bitmap and its input: a visible, untransformed canvas whose
     * bitmap fills its content box without cropping, letterboxing or an offset. Checked whenever region input is placed.
     */
    const canvasMapping = (canvas: HTMLCanvasElement): 'unsupported-canvas' | 'unsupported-canvas-fit' | null => {
      const content = canvasContent(canvas)
      if (!canvas.width || !canvas.height || content.width < 1 || content.height < 1) return 'unsupported-canvas'
      const style = styleOf(canvas)
      let gapX = 0, gapY = 0
      if (style.objectFit !== 'fill') {
        // contain and cover map like fill only when the fitted bitmap is the content box: no letterbox, no crop.
        if (style.objectFit !== 'contain' && style.objectFit !== 'cover') return 'unsupported-canvas-fit'
        const scale = (style.objectFit === 'contain' ? Math.min : Math.max)(content.width / canvas.width, content.height / canvas.height)
        gapX = content.width - canvas.width * scale; gapY = content.height - canvas.height * scale
        if (Math.abs(gapX) > 0.05 || Math.abs(gapY) > 0.05) return 'unsupported-canvas-fit'
      }
      // The resolved object-position offsets the bitmap: a length directly, a percentage by its share of the (tiny) gap.
      const [positionX = '', positionY = positionX] = style.objectPosition.split(' ')
      const shift = (value: string, gap: number): number => /^-?\d+(?:\.\d+)?%$/.test(value) ? gap * parseFloat(value) / 100
        : /^-?\d+(?:\.\d+)?px$/.test(value) ? parseFloat(value) : NaN
      if (![shift(positionX, gapX), shift(positionY, gapY)].every(value => Math.abs(value) <= 0.05)) return 'unsupported-canvas-fit'
      // Rendered ancestors: slotted content is painted under its slot, so transforms there apply too.
      for (let node: Element | null = canvas; node; node = renderedParent(node)) {
        const ancestor = styleOf(node)
        if (Number(ancestor.opacity) === 0 || ancestor.transform !== 'none' || ancestor.scale !== 'none' || ancestor.rotate !== 'none'
          || ancestor.clipPath !== 'none' || ancestor.maskImage !== 'none' || (ancestor.offsetPath ?? 'none') !== 'none'
          || (ancestor.clip ?? 'auto') !== 'auto') return 'unsupported-canvas'
        if (topLayer.includes(node)) break
      }
      return null
    }
    /** Split the two resolved radius components at whitespace outside any CSS math functions. */
    const splitRadius = (value: string): [string, string] => {
      let depth = 0
      for (let index = 0; index < value.length; index++) {
        const char = value[index]
        if (char === '(') depth++
        if (char === ')') depth--
        if (char === ' ' && depth === 0) return [value.slice(0, index), value.slice(index + 1)]
      }
      return [value, value]
    }
    /** Treat any intersection with a rounded corner's box as clipped. */
    const roundedCornerClips = (style: CSSStyleDeclaration, bounds: DOMRect, zoom: number, r: DOMRect, resolveUsedRadii = false,
      clip?: Pick<DOMRectReadOnly, 'left' | 'top' | 'right' | 'bottom'>): boolean => {
      const resolve = (value: string, size: number): number => {
        if (/^-?\d+(?:\.\d+)?%$/.test(value)) return parseFloat(value) / 100 * size
        if (/^-?\d+(?:\.\d+)?px$/.test(value)) return parseFloat(value) * zoom
        if (!resolveUsedRadii) return NaN
        // The browser can evaluate the computed math once its percentages have a border-box basis in unzoomed CSS pixels.
        const lengths = value.replace(/[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?%/gi, percent => `${parseFloat(percent) / 100 * size / zoom}px`)
        // Typed OM accepts functions such as round() inside calc(), even when it rejects them at the top level.
        try { return CSSNumericValue.parse(`calc(${lengths})`).to('px').value * zoom }
        catch { return NaN }
      }
      const radius = (value: string, corner: string): [number, number] => {
        if (resolveUsedRadii) {
          const shape = style.getPropertyValue(`corner-${corner}-shape`)
          if (shape === 'square' || shape === 'superellipse(infinity)') return [0, 0]
        }
        const [horizontal = '0px', vertical = horizontal] = resolveUsedRadii ? splitRadius(value) : value.split(' ')
        const x = resolve(horizontal, bounds.width), y = resolve(vertical, bounds.height)
        if (!Number.isFinite(x) || !Number.isFinite(y)) return [NaN, NaN]
        return x <= 0 || y <= 0 ? [0, 0] : [x, y]
      }
      const topLeft = radius(style.borderTopLeftRadius, 'top-left'), topRight = radius(style.borderTopRightRadius, 'top-right')
      const bottomRight = radius(style.borderBottomRightRadius, 'bottom-right'), bottomLeft = radius(style.borderBottomLeftRadius, 'bottom-left')
      if (![topLeft, topRight, bottomRight, bottomLeft].every(([x]) => Number.isFinite(x))) return true
      // Reduce all used radii together when adjacent curves would overlap.
      const scale = resolveUsedRadii ? Math.min(1, bounds.width / (topLeft[0] + topRight[0]), bounds.width / (bottomLeft[0] + bottomRight[0]),
        bounds.height / (topLeft[1] + bottomLeft[1]), bounds.height / (topRight[1] + bottomRight[1])) : 1
      const corners = [
        [bounds.left, bounds.top, topLeft],
        [bounds.right, bounds.top, topRight],
        [bounds.right, bounds.bottom, bottomRight],
        [bounds.left, bounds.bottom, bottomLeft],
      ] as const
      for (const [x, y, [rx, ry]] of corners) {
        if (rx === 0 || ry === 0) continue
        // Extend the outer side of the conservative corner box to an expanded overflow clip edge.
        const [left, right] = x === bounds.left ? [Math.min(x, clip?.left ?? x), x + rx * scale] : [x - rx * scale, Math.max(x, clip?.right ?? x)]
        const [top, bottom] = y === bounds.top ? [Math.min(y, clip?.top ?? y), y + ry * scale] : [y - ry * scale, Math.max(y, clip?.bottom ?? y)]
        if (r.left < right && r.right > left && r.top < bottom && r.bottom > top) return true
      }
      return false
    }
    /**
     * Whether the viewport, the canvas's rounded content edge, or a clipping ancestor cuts off any of the region.
     * Ancestor clipping follows the canvas's containing-block chain, and paint containment clips like overflow.
     */
    const regionClipCode = (canvas: Element, r: DOMRect): 'clipped-region' | 'body-scrollport-needed' | null => {
      if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) return 'clipped-region'
      const canvasStyle = styleOf(canvas)
      // The canvas's rendered content is clipped by its own rounded edge even in the top layer.
      if (roundedCornerClips(canvasStyle, canvas.getBoundingClientRect(), canvas.currentCSSZoom ?? 1, r, true)) return 'clipped-region'
      const flow = (position: string): string => position === 'absolute' || position === 'fixed' ? position : 'static'
      let position = flow(canvasStyle.position)
      // A canvas in the top layer escapes every ancestor's clip.
      if (topLayer.includes(canvas)) return null
      const root = document.documentElement, body = document.body
      const rootStyle = styleOf(root)
      const nonClippingDisplays = [
        'inline', 'inline list-item', 'ruby', 'ruby-text',
        'table-row', 'table-row-group', 'table-header-group', 'table-footer-group', 'table-column', 'table-column-group',
      ]
      const hasContainment = (style: CSSStyleDeclaration): boolean =>
        /\b(?:size|inline-size|layout|style|paint|strict|content)\b/.test(style.contain)
        || /(?:^|\s)(?:inline-size|size)(?:\s|$)/.test(style.containerType)
        || (style.contentVisibility ?? 'visible') !== 'visible'
      // Body overflow propagates to the viewport only with visible root overflow and no containment on either box.
      const bodyOverflowClips = rootStyle.overflowX !== 'visible' || rootStyle.overflowY !== 'visible'
        || hasContainment(rootStyle) || (body !== null && hasContainment(styleOf(body)))
      for (let node = renderedParent(canvas); node; node = renderedParent(node)) {
        const style = styleOf(node)
        // content-visibility other than visible applies layout and paint containment without changing computed contain.
        const contentVisibility = (style.contentVisibility ?? 'visible') !== 'visible'
        const containsAll = [style.transform, style.scale, style.rotate, style.translate, style.perspective, style.filter, style.backdropFilter].some(value => value !== 'none')
          || contentVisibility || /\b(?:layout|paint|strict|content)\b/.test(style.contain) || /\b(?:transform|perspective|filter|contain)\b/.test(style.willChange)
        const containing = style.display !== 'contents' && (position === 'fixed' ? containsAll : position === 'absolute' ? style.position !== 'static' || containsAll : true)
        if (containing) {
          // Non-atomic inlines and internal table boxes can position a canvas without applying local overflow.
          const rootOrBody = node === root || node === body
          const clipsOverflow = !rootOrBody || !nonClippingDisplays.includes(style.display)
          // Paint containment clips the box independently of any overflow propagated to the viewport.
          const paint = clipsOverflow && (contentVisibility || /\b(?:paint|strict|content)\b/.test(style.contain))
          const overflow = clipsOverflow && node !== root && (node !== body || bodyOverflowClips)
          const clipX = paint || overflow && style.overflowX !== 'visible', clipY = paint || overflow && style.overflowY !== 'visible'
          if (clipX || clipY) {
            const bounds = node.getBoundingClientRect()
            const zoom = node.currentCSSZoom ?? 1
            let clipLeft = bounds.left + parseFloat(style.borderLeftWidth) * zoom
            let clipTop = bounds.top + parseFloat(style.borderTopWidth) * zoom
            let clipRight = bounds.right - parseFloat(style.borderRightWidth) * zoom
            let clipBottom = bounds.bottom - parseFloat(style.borderBottomWidth) * zoom
            const overflowValues = [style.overflowX, style.overflowY]
            const scrollContainer = overflowValues.some(value => value !== 'visible' && value !== 'clip')
            // Chromium clips the root at its padding edge regardless of the computed overflow clip margin.
            const clipMargin = node === body && !scrollContainer && (paint || overflow && overflowValues.every(value => value === 'clip'))
              ? style.getPropertyValue('overflow-clip-margin') : ''
            if (clipMargin && clipMargin !== '0px') {
              const components = clipMargin.split(' ')
              if (components.includes('border-box')) {
                clipLeft = bounds.left; clipTop = bounds.top; clipRight = bounds.right; clipBottom = bounds.bottom
              } else if (components.includes('content-box')) {
                clipLeft += parseFloat(style.paddingLeft) * zoom; clipTop += parseFloat(style.paddingTop) * zoom
                clipRight -= parseFloat(style.paddingRight) * zoom; clipBottom -= parseFloat(style.paddingBottom) * zoom
              }
              const margin = (parseFloat(components.find(component => component.endsWith('px')) ?? '0') || 0) * zoom
              clipLeft -= margin; clipTop -= margin; clipRight += margin; clipBottom += margin
            } else if (node === body && (document.compatMode === 'BackCompat' || style.scrollbarGutter !== 'auto')) {
              // Quirks-mode client dimensions describe the viewport. A reserved gutter can include space that still paints.
              if (overflowValues.some(value => value === 'scroll' || value === 'auto')
                || style.scrollbarGutter !== 'auto' && overflowValues.includes('hidden')) {
                if (!args.useBodyScrollport && typeof args.bodyScrollportToken === 'string') {
                  canvasScope.__desktopBodyScrollport = { token: args.bodyScrollportToken, body, canvas }
                  return 'body-scrollport-needed'
                }
                const measured = scrollportLookup?.measurement
                if (!measured || scrollportLookup?.body !== body || scrollportLookup.canvas !== canvas
                  || measured.layout !== layoutOf?.(body)) return 'clipped-region'
                const [left, top, right, bottom] = measured.clip
                clipLeft = Math.max(clipLeft, left); clipTop = Math.max(clipTop, top)
                clipRight = Math.min(clipRight, right); clipBottom = Math.min(clipBottom, bottom)
              }
            } else if (node !== root) {
              clipLeft = Math.max(clipLeft, bounds.left + (node.clientLeft - 0.5) * zoom)
              clipTop = Math.max(clipTop, bounds.top + (node.clientTop - 0.5) * zoom)
              clipRight = Math.min(clipRight, bounds.left + (node.clientLeft + node.clientWidth + 1) * zoom)
              clipBottom = Math.min(clipBottom, bounds.top + (node.clientTop + node.clientHeight + 1) * zoom)
            }
            if ((clipX && (r.left < clipLeft || r.right > clipRight)) || (clipY && (r.top < clipTop || r.bottom > clipBottom))) return 'clipped-region'
            const clip = clipMargin ? { left: clipLeft, top: clipTop, right: clipRight, bottom: clipBottom } : undefined
            // A one-axis body overflow clip is rectangular.
            if ((!rootOrBody || clipX && clipY) && roundedCornerClips(style, bounds, zoom, r, rootOrBody, clip)) return 'clipped-region'
          }
          position = flow(style.position)
        }
        // A top-layer element escapes its ancestors' clipping.
        if (topLayer.includes(node)) break
      }
      return null
    }
    /** The canvas's declared regions, 'no-regions' when it declares none, or why the declaration is invalid. */
    const parseRegions = (canvas: Element): { name: string; x: number; y: number; width: number; height: number }[] | string => {
      const raw = canvas.getAttribute('data-test-regions')
      if (raw === null) return 'no-regions'
      if (new TextEncoder().encode(raw).length > 8192) return 'data-test-regions exceeds 8 KiB.'
      let declared: unknown
      try { declared = JSON.parse(raw) } catch { return 'data-test-regions is not JSON.' }
      if (!Array.isArray(declared) || declared.length < 1 || declared.length > 32) return 'data-test-regions must be an array of 1–32 regions.'
      const regions: { name: string; x: number; y: number; width: number; height: number }[] = []
      for (const entry of declared as unknown[]) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'Each region must be an object.'
        const keys = Object.keys(entry)
        if (keys.length !== 5 || !['name', 'x', 'y', 'width', 'height'].every(key => keys.includes(key))) return 'Each region has exactly name, x, y, width and height.'
        const { name: regionName, x, y, width, height } = entry as Record<string, unknown>
        if (typeof regionName !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(regionName)) return 'Region names are 1–64 letters, digits, underscores or hyphens.'
        if (regions.some(other => other.name === regionName)) return 'Region names must be unique.'
        if (![x, y, width, height].every(value => typeof value === 'number' && Number.isFinite(value))) return 'Region coordinates must be finite numbers.'
        const [rx, ry, rw, rh] = [x, y, width, height] as number[]
        if (rx! < 0 || ry! < 0 || rw! <= 0 || rh! <= 0 || rx! + rw! > 1 || ry! + rh! > 1) return 'Regions must be positive rectangles within the content-box fractions 0–1.'
        regions.push({ name: regionName, x: rx!, y: ry!, width: rw!, height: rh! })
      }
      return regions
    }
    const plainRect = ({ x, y, width, height }: DOMRect): { x: number; y: number; width: number; height: number } => ({ x, y, width, height })
    if (operation === 'canvasRegion') {
      // Semantic canvas regions: the page opts in by publishing named rectangles on the canvas in data-test-regions, as
      // fractions of the canvas content box. Only that attribute is read: no page code runs and no pixels are read.
      const unavailable = (code: string, extra: Record<string, any> = {}): Record<string, any> => ({ code, ...extra })
      if (document.visibilityState !== 'visible') return unavailable('page-not-painting')
      if (matches.length !== 1) return unavailable(matches.length > 1 ? 'ambiguous-canvas' : 'hidden-canvas')
      const canvas = matches[0]!
      if (!(canvas instanceof HTMLCanvasElement) || !canvas.width || !canvas.height) return unavailable('unsupported-canvas')
      if (protectedElement(canvas)) return unavailable('unsupported-canvas', { protected: true })
      if (args.reference) {
        // The canvas this step resolved is the one every later input point must hit: a replacement fails, never retargets.
        const targets = globalThis as typeof globalThis & { __desktopTestTargets?: Map<string, { element: Element; input: Element }> }
        const records = targets.__desktopTestTargets ??= new Map()
        const previous = records.get(String(args.reference))
        if (args.requireReference ? !previous || previous.element !== canvas || previous.input !== canvas : previous && previous.element !== canvas) return unavailable('canvas-replaced')
        if (!previous) { if (records.size >= 4) records.delete(records.keys().next().value!); records.set(String(args.reference), { element: canvas, input: canvas }) }
      }
      // Bind the reader's Chromium verification to the same canvas even when resolution returns a failure.
      const regionToken = String(args.regionToken)
      canvasScope.__desktopRegionCanvas = { token: regionToken, canvas }
      const failure = (code: string, details: Record<string, any> = {}): Record<string, any> =>
        unavailable(code, { ...details, regionToken })
      const unsupported = canvasMapping(canvas)
      if (unsupported) return failure(unsupported)
      const content = canvasContent(canvas)
      const parsed = parseRegions(canvas)
      if (typeof parsed === 'string') return parsed === 'no-regions' ? failure('no-regions') : failure('invalid-regions', { reason: parsed })
      const regions = parsed
      const geometry = { regionToken, content: plainRect(content), viewportWidth: innerWidth, viewportHeight: innerHeight, devicePixelRatio }
      const place = (region: { x: number; y: number; width: number; height: number }): DOMRect => new DOMRect(content.x + content.width * region.x,
        content.y + content.height * region.y, content.width * region.width, content.height * region.height)
      if (args.list) return { ...geometry, regions: regions.map(region => ({ name: region.name, bounds: plainRect(place(region)) })) }
      const region = regions.find(candidate => candidate.name === args.canvasRegion)
      if (!region) return failure('missing-region', { names: regions.map(candidate => candidate.name) })
      const r = place(region)
      const bounds = plainRect(r)
      if (r.width < 1 || r.height < 1) return failure('region-too-small', { bounds, ...geometry })
      const clipCode = regionClipCode(canvas, r)
      if (clipCode === 'body-scrollport-needed') return unavailable(clipCode)
      if (clipCode) return failure(clipCode, { bounds, ...geometry })
      const center = hitAt(r.left + r.width / 2, r.top + r.height / 2)
      const hit = center === canvas ? 'self' : 'covered'
      return { name: region.name, bounds, ...geometry, hit, ...(hit === 'covered' ? { coveredBy: center && protectedElement(center) ? { protected: true } : metadata(center) } : {}) }
    }
    if (operation === 'canvasBounds') {
      const unavailable = (code: string): Record<string, string> => ({ code })
      if (matches.length !== 1) return unavailable(matches.length > 1 ? 'ambiguous-canvas' : 'hidden-canvas')
      const canvas = matches[0]!
      if (!(canvas instanceof HTMLCanvasElement) || !canvas.width || !canvas.height || privateContent(canvas)) return unavailable('unsupported-canvas')
      if (args.requireReference && (scope.__desktopTestCanvas?.key !== args.reference || scope.__desktopTestCanvas?.element !== canvas)) return unavailable('canvas-replaced')
      const protectedCover = protectedElement
      const canvasStyle = styleOf(canvas)
      const content = canvasContent(canvas)
      if (content.width < 1 || content.height < 1 || content.left < 0 || content.top < 0 || content.right > innerWidth || content.bottom > innerHeight) return unavailable('clipped-canvas')
      const objectFit = canvasStyle.objectFit
      const position = canvasStyle.objectPosition.split(' ')
      const insidePosition = position.length === 2 && position.every(value => value === '0px'
        || /^\d+(?:\.\d+)?%$/.test(value) && parseFloat(value) <= 100)
      const exhaustsBox = objectFit === 'fill' || objectFit === 'cover'
        || (objectFit === 'contain' && Math.abs(content.width * canvas.height - content.height * canvas.width) / Math.max(canvas.width, canvas.height) <= 0.01)
      if (!exhaustsBox || !insidePosition) return unavailable('unsupported-canvas-fit')
      const topLayerRank = new Map<Element, number>()
      for (let index = 0; index < topLayer.length; index++) topLayerRank.set(topLayer[index]!, index)
      const isTopLayer = (node: Element): boolean => topLayerRank.has(node)
      const closedSlots = new WeakMap<Element, HTMLSlotElement>()
      const closedShadows = new WeakMap<Element, ShadowRoot>()
      for (const element of topLayer) {
        for (let root = element.getRootNode(); root && 'host' in root;) {
          const shadow = root as ShadowRoot
          if (shadow.mode === 'closed') {
            closedShadows.set(shadow.host, shadow)
            for (const slot of shadow.querySelectorAll('slot')) {
              for (const assigned of slot.assignedElements()) closedSlots.set(assigned, slot)
            }
          }
          root = shadow.host.getRootNode()
        }
      }
      const flatParent = (node: Element): Element | null => node.assignedSlot ?? closedSlots.get(node) ?? parent(node)
      const flatContains = (ancestor: Element, element: Element | null): boolean => {
        for (let node = element; node; node = flatParent(node)) if (node === ancestor) return true
        return false
      }
      const topLayerAncestor = (element: Element): Element | null => {
        for (let node: Element | null = element; node; node = flatParent(node)) if (isTopLayer(node)) return node
        return null
      }
      const layerRankOf = (element: Element): number => {
        const root = topLayerAncestor(element)
        return root ? topLayerRank.get(root)! : -1
      }
      let canvasTopLayer: Element | null = null
      let canvasTopLayerRank = -1
      for (let node: Element | null = canvas; node; node = flatParent(node)) {
        const style = styleOf(node)
        if (Number(style.opacity) === 0 || style.transform !== 'none' || style.scale !== 'none' || style.rotate !== 'none'
          || style.clipPath !== 'none' || style.maskImage !== 'none') return unavailable('unsupported-canvas')
        if (node !== canvas && node !== document.documentElement && node !== document.body && style.display !== 'contents') {
          const bounds = node.getBoundingClientRect()
          const zoom = node.currentCSSZoom ?? 1
          // Allow rounding in client metrics without extending past the fractional inner border edge.
          const clipLeft = bounds.left + Math.max(parseFloat(style.borderLeftWidth), node.clientLeft - 0.5) * zoom
          const clipTop = bounds.top + Math.max(parseFloat(style.borderTopWidth), node.clientTop - 0.5) * zoom
          const clipRight = Math.min(bounds.right - parseFloat(style.borderRightWidth) * zoom, bounds.left + (node.clientLeft + node.clientWidth + 1) * zoom)
          const clipBottom = Math.min(bounds.bottom - parseFloat(style.borderBottomWidth) * zoom, bounds.top + (node.clientTop + node.clientHeight + 1) * zoom)
          if ((style.overflowX !== 'visible' && (content.left < clipLeft || content.right > clipRight))
            || (style.overflowY !== 'visible' && (content.top < clipTop || content.bottom > clipBottom))) return unavailable('clipped-canvas')
        }
        if (isTopLayer(node)) { canvasTopLayer = node; canvasTopLayerRank = topLayerRank.get(node)!; break }
      }
      const region = args.relativeRegion as { x: number; y: number; width: number; height: number } | undefined
      const r = region ? new DOMRect(content.x + content.width * region.x, content.y + content.height * region.y,
        content.width * region.width, content.height * region.height) : content
      if (r.width < 1 || r.height < 1) return unavailable('invalid-canvas-region')
      const rect = ({ x, y, width, height }: DOMRect) => ({ x, y, width, height })
      const geometry = { area: rect(r), content: rect(content), viewportWidth: innerWidth, viewportHeight: innerHeight, devicePixelRatio }
      if (args.geometryOnly) {
        const host = scope.__desktopTestCanvas?.hosts[args.hostIndex]
        return { ...geometry, hostProtected: !host?.isConnected || protectedCover(host) }
      }
      const hosts: Element[] = []
      scope.__desktopTestCanvas = { key: String(args.reference), element: canvas, hosts }
      const covered = (element: Element, source: 'hit-stack' | 'pointer-transparent', point?: { x: number; y: number }) => {
        if (protectedCover(element)) return { ...geometry, code: 'covered-canvas', cover: { source, protected: true } }
        const tags = ['canvas', 'div', 'dialog', 'iframe', 'img', 'section', 'span', 'svg', 'video', 'object', 'embed']
        const tag = tags.includes(element.localName) ? element.localName : 'other'
        return { ...geometry, code: 'covered-canvas', cover: { source, tag, bounds: rect(element.getBoundingClientRect()), point } }
      }
      const paintedSurface = (style: CSSStyleDeclaration): boolean => style.backgroundImage !== 'none' || style.backdropFilter !== 'none'
        || /\binset\b/.test(style.boxShadow)
        || !/^(?:transparent|rgba\([^,]+,[^,]+,[^,]+,\s*0(?:\.0+)?\))$/i.test(style.backgroundColor)
      const paintedCover = (element: Element, style: CSSStyleDeclaration): boolean => Number(style.opacity) > 0
        && (paintedSurface(style) || element.matches('canvas, img, video, iframe, object, embed'))
      const layoutContainer = (node: Element): Element | null => {
        for (let current = flatParent(node); current; current = flatParent(current)) {
          if (styleOf(current).display !== 'contents') return current
        }
        return null
      }
      const stackingLevel = (node: Element): number | null => {
        const style = styleOf(node)
        const container = layoutContainer(node)
        if (style.zIndex !== 'auto' && (style.position !== 'static' || container && /\b(?:flex|grid)\b/.test(styleOf(container).display))) return Number(style.zIndex)
        if (style.position === 'fixed' || style.position === 'sticky' || Number(style.opacity) < 1 || style.isolation === 'isolate'
          || style.mixBlendMode !== 'normal' || /\b(?:layout|paint|strict|content)\b/.test(style.contain)
          || style.transformStyle === 'preserve-3d' || [style.transform, style.rotate, style.scale, style.translate, style.filter,
            style.backdropFilter, style.perspective, style.clipPath, style.maskImage].some(value => value !== 'none')
          || /\b(?:opacity|transform|rotate|scale|translate|filter|backdrop-filter|perspective|clip-path|mask|mask-image|mix-blend-mode|contain|z-index)\b/.test(style.willChange)) return 0
        return null
      }
      const paintOrder = (element: Element, stopAt: Element | null): { node: Element; level: number }[] => {
        const order: { node: Element; level: number }[] = []
        for (let node: Element | null = element; node && node !== stopAt; node = flatParent(node)) {
          const level = stackingLevel(node)
          if (level !== null) order.push({ node, level })
        }
        return order.reverse()
      }
      const canvasOrder = paintOrder(canvas, canvasTopLayer)
      const behind = (cover: Element, pseudo?: CSSStyleDeclaration): boolean => {
        const coverTopLayer = topLayerAncestor(cover)
        const coverRank = coverTopLayer ? topLayerRank.get(coverTopLayer)! : -1
        if (coverRank !== canvasTopLayerRank) return coverRank < canvasTopLayerRank
        const coverOrder = paintOrder(cover, coverTopLayer)
        const divergence = coverOrder.findIndex(({ node }, index) => canvasOrder[index]?.node !== node)
        if (divergence >= 0) return canvasOrder[divergence] !== undefined && coverOrder[divergence]!.level < canvasOrder[divergence]!.level
        if (!pseudo || !flatContains(cover, canvas)) return false
        const explicitLevel = pseudo.position !== 'static' || /\b(?:flex|grid)\b/.test(styleOf(cover).display)
        return explicitLevel && Number(pseudo.zIndex) < (canvasOrder[coverOrder.length]?.level ?? 0)
      }
      const overlaps = (box: DOMRect): boolean => {
        return box.width > 0 && box.height > 0 && box.left < r.right && box.right > r.left && box.top < r.bottom && box.bottom > r.top
      }
      const clippedOutsideCrop = (host: Element, pseudo: CSSStyleDeclaration): boolean => {
        // A fixed box can escape overflow. An absolute box can escape until its containing block.
        if (pseudo.position === 'fixed' || pseudo.position === 'absolute'
          && (styleOf(host).position === 'static' || styleOf(host).display === 'contents')) return false
        const blocksOverflow = (value: string): boolean => /^(?:hidden|scroll|auto)$/.test(value)
        const clipDisplays = ['block', 'flow-root', 'flex', 'grid', 'inline-block', 'inline-flex', 'inline-grid']
        for (let node: Element | null = host; node; node = flatParent(node)) {
          const style = styleOf(node)
          if (node !== document.body && node !== document.documentElement && clipDisplays.includes(style.display)
            && blocksOverflow(style.overflowX) && blocksOverflow(style.overflowY)) {
            const box = node.getBoundingClientRect()
            if (box.right <= r.left || box.left >= r.right || box.bottom <= r.top || box.top >= r.bottom) return true
          }
          // This node can clip its own subtree and still escape clipping further out.
          if (style.position === 'absolute' || style.position === 'fixed' || isTopLayer(node)) break
        }
        return false
      }
      const paintVisible = (element: Element): boolean => {
        for (let node: Element | null = element; node; node = flatParent(node)) {
          const style = styleOf(node)
          if (style.display === 'none' || Number(style.opacity) === 0 || node !== element && style.contentVisibility === 'hidden') return false
          if (isTopLayer(node)) break
        }
        return true
      }
      // Hit tests retarget at a shadow host. Check the painted stack across every root along the flat tree.
      const layers: { root: Document | ShadowRoot; target: Element }[] = []
      const layerRoots = new Set<Document | ShadowRoot>()
      for (let node: Element | null = canvas; node; node = flatParent(node)) {
        const root = node.getRootNode() as Document | ShadowRoot
        if (!layerRoots.has(root)) {
          layerRoots.add(root)
          layers.push({ root, target: canvas })
        }
      }
      const paintedAt = (root: Document | ShadowRoot, x: number, y: number, target?: Element, visited = new Set<Document | ShadowRoot>()): Element | null => {
        visited.add(root)
        for (const element of root.elementsFromPoint(x, y)) {
          const elementRank = layerRankOf(element)
          const containsTarget = Boolean(target && flatContains(element, target))
          const inRoot = element.getRootNode() === root
          const shadowRoot = inRoot ? element.shadowRoot ?? closedShadows.get(element) : null
          if (shadowRoot && !layerRoots.has(shadowRoot) && !visited.has(shadowRoot)) {
            const shadow = paintedAt(shadowRoot, x, y, target, visited)
            if (shadow) return shadow
          }
          // Check the target boundary before filtering out other roots: shadowRoot.elementsFromPoint returns
          // a slotted light-DOM canvas ahead of shadow siblings painted behind its <slot>.
          if (containsTarget && elementRank <= canvasTopLayerRank) break
          if (!inRoot) continue
          if (elementRank >= canvasTopLayerRank && paintedCover(element, styleOf(element))) return element
        }
        return null
      }
      const fractions = [0.1, 0.3, 0.5, 0.7, 0.9]
      // Keep the original full-box samples inside a regional crop as well as the crop's own grid.
      for (const box of region ? [r, content] : [r]) for (const fy of fractions) for (const fx of fractions) {
        const x = box.left + box.width * fx, y = box.top + box.height * fy
        if (x < r.left || x >= r.right || y < r.top || y >= r.bottom) continue
        for (const { root, target } of layers) {
          const cover = paintedAt(root, x, y, target)
          if (cover) return covered(cover, 'hit-stack', { x, y })
        }
      }
      // Pointer-transparent curtains are absent from the hit stack. Include shadow trees of neighboring components
      // and any closed shadow roots that hold top-layer elements.
      const seenRoots = new Set<Document | ShadowRoot>([document])
      const roots: (Document | ShadowRoot)[] = [document]
      const addRoot = (root: Node): void => {
        if ((root instanceof Document || root instanceof ShadowRoot) && !seenRoots.has(root)) {
          seenRoots.add(root); roots.push(root)
        }
      }
      for (const element of topLayer) addRoot(element.getRootNode())
      const generated: { kinds: string[]; protected: boolean }[] = []
      let inspected = 0
      for (const root of roots) for (const node of root.querySelectorAll('*')) {
        if (++inspected > 30000) return unavailable('inspection-limit')
        if (node.shadowRoot) addRoot(node.shadowRoot)
        if (node === canvas) continue
        const style = styleOf(node)
        const nodeRank = topLayerRank.get(node)
        const kinds = nodeRank !== undefined && nodeRank > canvasTopLayerRank ? ['before', 'after', 'backdrop'] : ['before', 'after']
        const pseudos = kinds.filter(kind => {
          const pseudo = getComputedStyle(node, `::${kind}`)
          if (pseudo.display === 'none' || pseudo.visibility !== 'visible' || Number(pseudo.opacity) === 0
            || !(paintedSurface(pseudo) || pseudo.content.includes('url('))) return false
          // A top-layer backdrop has its own opacity and renders separately from its originating element.
          if (kind === 'backdrop') return true
          return pseudo.content !== 'none' && pseudo.content !== 'normal' && style.contentVisibility !== 'hidden'
            && paintVisible(node) && !behind(node, pseudo) && !clippedOutsideCrop(node, pseudo)
        })
        if (pseudos.length) {
          if (generated.length >= 256) return unavailable('inspection-limit')
          hosts.push(node)
          generated.push({ kinds: pseudos, protected: protectedCover(node) })
        }
        const nodeLayerRank = layerRankOf(node)
        if (nodeLayerRank < canvasTopLayerRank) continue
        const ancestor = flatContains(node, canvas)
        if ((ancestor && nodeLayerRank <= canvasTopLayerRank) || style.pointerEvents !== 'none' || style.visibility !== 'visible' || !paintedCover(node, style)
          || !overlaps(node.getBoundingClientRect()) || !paintVisible(node)) continue
        if (nodeLayerRank > canvasTopLayerRank) return covered(node, 'pointer-transparent')
        let layer: Element | null = node
        while (layer && !isTopLayer(layer) && styleOf(layer).position === 'static' && stackingLevel(layer) === null && !flatContains(layer, canvas)) layer = flatParent(layer)
        if (!layer || flatContains(layer, canvas)) continue
        if (!behind(node)) return covered(node, 'pointer-transparent')
      }
      return { ...geometry, generated }
    }
    if (operation === 'bounds') {
      if (matches.length !== 1) {
        if (args.clearReference) delete scope.__desktopTestImageTarget
        return { error: `Screenshot target needs exactly one visible element; ${matches.length > 1 ? 'selector is ambiguous' : 'no visible match'}.` }
      }
      const match = matches[0]!
      if (args.reference !== undefined) {
        const key = String(args.reference)
        const previous = scope.__desktopTestImageTarget
        if (args.clearReference) delete scope.__desktopTestImageTarget
        if (args.requireReference) {
          if (!previous || previous.key !== key) return { error: 'Target document changed during the action. Inspect the page again.' }
          if (previous.element !== match || !match.isConnected || match.ownerDocument !== document) return { error: 'Target was replaced during the action. Inspect the page again.' }
        } else {
          scope.__desktopTestImageTarget = { key, element: match }
        }
      }
      const r = match.getBoundingClientRect()
      return { x: r.x, y: r.y, width: r.width, height: r.height }
    }
    if (operation === 'probe') {
      if (args.condition === 'visualStable') {
        // The desktop compares the pixels; the page only says where the element is and whether it is still the same one.
        const scope = globalThis as typeof globalThis & { __desktopTestVisual?: { scope: string; elements: Map<string, Element> } }
        let state = scope.__desktopTestVisual
        if (!state || state.scope !== args.stableScope) state = scope.__desktopTestVisual = { scope: String(args.stableScope), elements: new Map() }
        const key = String(args.stableKey)
        if (matches.length !== 1) { state.elements.delete(key); return { count: matches.length } }
        const replaced = state.elements.has(key) && state.elements.get(key) !== matches[0]
        state.elements.set(key, matches[0]!)
        const r = matches[0]!.getBoundingClientRect()
        return { count: 1, replaced, bounds: { x: r.x, y: r.y, width: r.width, height: r.height } }
      }
      if (args.condition === 'hidden') return { passed: matches.length === 0 }
      if (args.condition === 'count') return { passed: matches.length === args.expected }
      if (args.condition === 'stable') {
        // Samples live in this frame's isolated world, so a new document or frame starts
        // over. One record per condition of the current step; another step clears them.
        const scope = globalThis as typeof globalThis & { __desktopTestStable?: { scope: string; samples: Map<string, { element: Element; bounds: number[]; since: number }> } }
        let state = scope.__desktopTestStable
        if (!state || state.scope !== args.stableScope) state = scope.__desktopTestStable = { scope: String(args.stableScope), samples: new Map() }
        const samples = state.samples; const key = String(args.stableKey)
        if (matches.length !== 1) { samples.delete(key); return { passed: false, reason: matches.length ? 'Selector matches multiple visible elements.' : 'Expected element is not visible.' } }
        const r = matches[0]!.getBoundingClientRect(); const bounds = [r.x, r.y, r.width, r.height]; const now = Date.now()
        const previous = samples.get(key); const tolerance = args.tolerance ?? 0.5; const windowMs = args.stableMs ?? 500
        if (!previous || previous.element !== matches[0] || previous.bounds.some((value, index) => Math.abs(value - bounds[index]!) > tolerance)) {
          samples.set(key, { element: matches[0]!, bounds, since: now })
          return { passed: false, reason: previous ? previous.element !== matches[0] ? 'Target was replaced; waiting for the new element to stay still.'
            : `Target bounds changed; waiting for ${windowMs} ms without movement.` : `Waiting for ${windowMs} ms without movement.` }
        }
        return now - previous.since >= windowMs ? { passed: true } : { passed: false, reason: `Target has been still for ${now - previous.since} of ${windowMs} ms.` }
      }
      if (matches.length !== 1) return { passed: false, reason: matches.length ? 'Selector matches multiple visible elements.' : 'Expected element is not visible.' }
      const target = matches[0]!
      if (['text', 'value', 'numericValue', 'attribute'].includes(args.condition)
        && privateContent(target)) {
        return { passed: false, reason: 'Content assertions are unavailable for private regions or sensitive password, one-time-code and payment fields. Select a public application-state indicator instead.' }
      }
      // For an editor, its text is its value.
      if ((args.condition === 'value' || args.condition === 'numericValue' || args.condition === 'text' && target instanceof HTMLElement && target.isContentEditable) && typedByPerson(target)) {
        return { passed: false, reason: 'The value of a field this test did not fill is private, so it is not compared. Fill the field in this test first, assert a read-only field or text that shows the application state, or have the application mark the field data-public.' }
      }
      switch (args.condition) {
        case 'visible': return { passed: true }
        case 'enabled': return { passed: !disabled(target), reason: disabled(target) ? 'Control is disabled or inert.' : undefined }
        case 'attribute':
        case 'numericValue': {
          const value = args.condition === 'attribute' ? target.getAttribute(args.attribute)
            : target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement ? target.value : (target as HTMLElement).innerText
          let expected = args.expected
          const ref = expected && typeof expected === 'object' ? expected : null
          if (ref?.captured) {
            const saved = scalarState().values.get(ref.captured)
            if (!saved) return { error: 'Captured value is unavailable in this run/document. Capture again after navigation.' }
            // Recheck the original source: a retained value must not bypass newly applied privacy.
            publicScalar(saved.element, saved.attribute)
            expected = saved.value
          } else if (ref) {
            const sources = (ref.targetRef ? [fromRef(ref.targetRef)] : find(ref.selector, false)).filter(visible)
            if (sources.length !== 1) return { error: 'Live scalar reference requires exactly one visible target.' }
            expected = publicScalar(sources[0]!, ref.attribute)
          }
          const op = ref?.op ?? 'equal'
          if (ref && value === null) return { passed: false, reason: 'Compared attribute is missing.' }
          const numeric = args.condition === 'numericValue' || typeof expected === 'number' || ref?.numeric === true || op === 'greater' || op === 'less' || op === 'within'
          if (numeric && (value === null || !String(value).trim() || !String(expected).trim() || !Number.isFinite(Number(value)) || !Number.isFinite(Number(expected)))) return { passed: false, reason: 'Numeric comparison needs nonblank finite values.' }
          const same = numeric ? Math.abs(Number(value) - Number(expected)) <= (args.tolerance ?? 0) : value === expected
          const passed = op === 'greater' ? Number(value) > Number(expected) : op === 'less' ? Number(value) < Number(expected) : op === 'changed' ? !same : same
          return { passed, ...(!passed ? { reason: `Scalar ${numeric ? 'numeric' : 'string'} ${op} comparison did not match${ref?.captured ? ` capture ${ref.captured}` : ''}.` } : {}) }
        }
        case 'text': return { passed: (target as HTMLElement).innerText?.includes(args.expected) === true }
        case 'value': return { passed: target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement ? target.value === args.expected : false }
        case 'checked': return { passed: target instanceof HTMLInputElement && /^(checkbox|radio)$/.test(target.type) && target.checked === args.expected }
        case 'imageLoaded': return { passed: target instanceof HTMLImageElement && target.complete && target.naturalWidth > 0 && target.naturalHeight > 0 }
        case 'canvasPainted': {
          if (!(target instanceof HTMLCanvasElement) || !target.width || !target.height) return { passed: false }
          if (target.width * target.height > 4000000) return { passed: false, reason: 'Canvas exceeds the pixel inspection limit.' }
          // Read through a copy: getContext on the page's own canvas would give it a 2D context before the page asks
          // for WebGL, and then the page's WebGL request returns null. The copy is in the canvas's own document.
          try {
            const scratch = target.ownerDocument.createElement('canvas')
            scratch.width = target.width
            scratch.height = target.height
            const context = scratch.getContext('2d', { willReadFrequently: true })
            if (!context) return { passed: false, reason: 'Canvas pixels are unavailable. Assert the application ready state instead.' }
            context.drawImage(target, 0, 0)
            if (context.getImageData(0, 0, scratch.width, scratch.height).data.some(value => value !== 0)) return { passed: true }
            return { passed: false, reason: 'Nothing is painted on the canvas yet. For WebGL, which may read as empty, assert the application ready state and inspect a test screenshot.' }
          } catch { return { passed: false, reason: 'Canvas pixels are unavailable. Assert the application ready state instead.' } }
        }
      }
      return { passed: false }
    }
    const dragging = args.action === 'drag' || args.action === 'dragTo'
    const pointer = ['drag', 'dragTo', 'click', 'doubleClick', 'hover', 'wheel'].includes(args.action)
    const viewportPoint = args.viewportPoint as { x: number; y: number } | undefined
    const relativeOffset = args.relativeOffset as { x: number; y: number } | null | undefined
    const coordinate = dragging || Boolean(args.offset || relativeOffset || viewportPoint)
    if (operation === 'guardClick' && matches.length === 0) return { skip: 'The optional click target did not appear.' }
    if (args.canvasPoint && matches.length !== 1) return { code: matches.length > 1 ? 'ambiguous-canvas' : 'hidden-canvas', error: 'Canvas region input needs exactly one visible canvas.' }
    if (matches.length !== 1 || (!pointer && !(matches[0] instanceof HTMLElement))) return { error: `${args.action === 'dragTo' ? `Drag ${args.dragPoint}: ` : ''}Action needs exactly one visible element; ${matches.length > 1 ? 'selector is ambiguous' : found.length ? 'target is hidden' : 'no matching target exists'}. Refine the selector or discover a reference.` }
    const target = matches[0]!
    const inputs = coordinate && args.inputRef ? [fromRef(String(args.inputRef))].filter(visible) : coordinate && args.inputSelector ? find(String(args.inputSelector), false).filter(visible) : [target]
    if (inputs.length !== 1) return { error: 'Drag inputSelector needs exactly one visible element; refine the selector.' }
    const input = inputs[0]!
    if (coordinate && input !== target && contains(input, target)) return { error: 'Drag/pointer input surface must not be an ancestor of the target. Select the actual input surface.' }
    if (args.reference) {
      // One record per action target. dragTo holds two at once: its source and its drop target.
      const scope = globalThis as typeof globalThis & { __desktopTestTargets?: Map<string, { element: Element; input: Element }> }
      const records = scope.__desktopTestTargets ??= new Map()
      const previous = records.get(String(args.reference))
      // A canvas region step pinned its canvas before any input; losing it is that step's canvas-replaced failure.
      const replaced = args.canvasPoint ? { code: 'canvas-replaced' } : {}
      if (args.requireReference && !previous) return { ...replaced, error: 'Target document changed during the action. Inspect the page again.' }
      if (previous && previous.element !== target) return { ...replaced, error: 'Target was replaced during the action. Inspect the page again.' }
      if (previous && previous.input !== input) return { ...replaced, error: 'Drag input surface was replaced during the action. Inspect the page again.' }
      if (!previous) { if (records.size >= 4) records.delete(records.keys().next().value!); records.set(String(args.reference), { element: target, input }) }
    }
    if (args.onlyIf === 'unchecked') {
      if (!(target instanceof HTMLInputElement) || target.type !== 'checkbox' || privateContent(target)) return { error: 'An unchecked guard needs a public checkbox.' }
      if (target.checked) return operation === 'guardClick' ? { skip: 'The optional checkbox is already checked.' } : { error: 'The optional checkbox changed before the click completed.' }
    }
    if ([target, input].some(disabled)) return { error: 'Target is disabled or inert.' }
    if (operation === 'guardClick') return { passed: true }
    if (operation === 'focused') return (target.getRootNode() as Document | ShadowRoot).activeElement === target
      ? { passed: true } : { error: 'Input focus changed during the action.' }
    const canvasPoint = args.canvasPoint as { x: number; y: number } | undefined
    if (canvasPoint) {
      // A canvas-region point is an offset from the canvas content box, fixed when the step resolved the region. Each sample
      // is placed on the live canvas again: it must stay inside the canvas and the viewport and hit the canvas. No scrolling.
      if (operation !== 'target' || !(target instanceof HTMLCanvasElement) || target !== input || protectedElement(target)) return { error: 'Canvas region input needs the public canvas itself.', code: 'unsupported-canvas' }
      // The mapping is checked at every input point, so a canvas that starts transforming or refitting mid-gesture fails.
      const unsupported = canvasMapping(target)
      if (unsupported) return { code: unsupported, error: `${dragging ? 'Drag' : 'Pointer'} ${args.dragPoint ?? 'point'}: the canvas no longer maps region offsets onto its bitmap (transformed, refitted or hidden).` }
      const content = canvasContent(target)
      const px = content.left + canvasPoint.x, py = content.top + canvasPoint.y
      const dispatch = args.dispatch as { x: number; y: number; acknowledgedHover?: boolean } | undefined
      const hoverPoint = dispatch?.acknowledgedHover ? dispatch : undefined
      const at = (code: string, message: string, extra: Record<string, any> = {}): Record<string, any> => ({ code, ...extra,
        error: hoverPoint ? `Dispatched hover point at viewport (${hoverPoint.x}, ${hoverPoint.y}): ${message}`
          : `${dragging ? 'Drag' : 'Pointer'} ${args.dragPoint ?? 'point'} at viewport (${px}, ${py}): ${message}` })
      if (!hoverPoint && !(canvasPoint.x >= 0 && canvasPoint.y >= 0 && canvasPoint.x < content.width && canvasPoint.y < content.height)) return at('region-path-outside', 'The point is outside the canvas content box.')
      if (!hoverPoint && (px < 0 || py < 0 || px >= innerWidth || py >= innerHeight)) return at('clipped-region', 'The point is outside the viewport. Scroll first, then inspect the canvas region again.')
      // A release goes to coordinates frozen at the press: that exact point must still be in the live content box and hit the canvas.
      const releaseAt = args.releaseAt as { x: number; y: number } | undefined
      if (releaseAt) {
        const inside = releaseAt.x >= content.left && releaseAt.x < content.right && releaseAt.y >= content.top && releaseAt.y < content.bottom
          && releaseAt.x >= 0 && releaseAt.y >= 0 && releaseAt.x < innerWidth && releaseAt.y < innerHeight
        const releaseHit = inside ? hitAt(releaseAt.x, releaseAt.y) : null
        if (releaseHit !== target) {
          const coveredBy = releaseHit && protectedElement(releaseHit) ? { protected: true } : releaseHit ? metadata(releaseHit) : null
          return at(inside ? 'covered-region' : 'region-path-outside', `The release point (${releaseAt.x}, ${releaseAt.y}) no longer hits the canvas; the release is sent away from it.`, { coveredBy })
        }
      }
      // Before a press (or another press or wheel event) the named region is checked in this same lookup: it must not have
      // moved, and the point that will be dispatched must lie inside the live region.
      const expected = args.region as { name: string; bounds: { x: number; y: number; width: number; height: number } } | undefined
      if (expected) {
        const parsed = parseRegions(target)
        if (typeof parsed === 'string') return at(parsed === 'no-regions' ? 'no-regions' : 'invalid-regions', `The canvas no longer declares valid regions${parsed === 'no-regions' ? '' : `: ${parsed}`}`)
        const live = parsed.find(candidate => candidate.name === expected.name)
        if (!live) return at('missing-region', `The canvas no longer declares the region "${expected.name}".`)
        const r = new DOMRect(content.x + content.width * live.x, content.y + content.height * live.y, content.width * live.width, content.height * live.height)
        const before = expected.bounds, after = plainRect(r)
        if (['x', 'y', 'width', 'height'].some(key => Math.abs(after[key as 'x'] - before[key as 'x']) > 0.5)) {
          return at('stale-geometry', hoverPoint ? 'The live region bounds differ from the resolved bounds.'
            : 'The named region moved before the input.', { before, after })
        }
        // The exact event coordinates, including an acknowledged hover, must lie in the live region and hit the canvas.
        const [dx, dy] = dispatch ? [dispatch.x, dispatch.y] : [px, py]
        const epsilon = 1e-6
        if (!Number.isFinite(dx) || !Number.isFinite(dy) || dx < r.left - epsilon || dx > r.right + epsilon || dy < r.top - epsilon || dy > r.bottom + epsilon) {
          return at('stale-geometry', hoverPoint ? 'The point is no longer inside the named region.'
            : 'The point to be dispatched is no longer inside the named region.', { before, after })
        }
        const clipCode = regionClipCode(target, r)
        if (clipCode === 'body-scrollport-needed') return { code: clipCode }
        if (clipCode) return at(clipCode, 'Part of the named region is now clipped by the viewport, an ancestor or the canvas\'s rounded edge. Bring the region into view or choose an inset region, then inspect it again.', { bounds: after })
        if (dispatch && hitAt(dx, dy) !== target) {
          const hit = hitAt(dx, dy)
          const coveredBy = hit && protectedElement(hit) ? { protected: true } : metadata(hit)
          return at('covered-region', `The canvas is covered at the dispatch point; covers are never bypassed. Hit element: ${JSON.stringify(coveredBy)}.`, { coveredBy })
        }
      }
      // For a completed hover, the strict lookup already hit-tested the acknowledged event coordinates.
      const pointHit = hoverPoint && expected ? target : hitAt(px, py)
      if (pointHit !== target) {
        const coveredBy = pointHit && protectedElement(pointHit) ? { protected: true } : metadata(pointHit)
        return at('covered-region', `The canvas is covered at this point; covers are never bypassed. Hit element: ${JSON.stringify(coveredBy)}.`, { coveredBy })
      }
      const box = target.getBoundingClientRect()
      return { x: px, y: py, width: innerWidth, height: innerHeight, hit: metadata(pointHit), devicePixelRatio,
        targetLeft: box.left, targetTop: box.top, targetWidth: box.width, targetHeight: box.height,
        inputLeft: box.left, inputTop: box.top, inputWidth: box.width, inputHeight: box.height,
        contentLeft: content.left, contentTop: content.top, contentWidth: content.width, contentHeight: content.height }
    }
    const pointAt = (rect: DOMRect): { x: number; y: number } => {
      if (viewportPoint) return { x: viewportPoint.x * innerWidth, y: viewportPoint.y * innerHeight }
      if (relativeOffset) return { x: rect.left + relativeOffset.x * rect.width, y: rect.top + relativeOffset.y * rect.height }
      if (args.offset) return { x: rect.left + args.offset.x, y: rect.top + args.offset.y }
      return { x: Math.max(0, rect.left) + Math.min(rect.width, innerWidth - Math.max(0, rect.left)) / 2,
        y: Math.max(0, rect.top) + Math.min(rect.height, innerHeight - Math.max(0, rect.top)) / 2 }
    }
    let rect = target.getBoundingClientRect()
    let { x, y } = pointAt(rect)
    let hit: Element | null = null
    const failPoint = (error: string): Record<string, any> => ({ error:
      `${dragging ? 'Drag' : 'Pointer'} ${args.dragPoint ?? 'point'} at viewport (${x}, ${y}): ${error} Hit element: ${JSON.stringify(metadata(hit))}.` })
    // Fractional arithmetic can round a point onto the excluded right or bottom edge.
    const relativeOutside = (): boolean => Boolean(relativeOffset)
      && !(Number.isFinite(x) && Number.isFinite(y) && x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom)
    if (relativeOutside()) return failPoint('Relative point is outside the target bounds.')
    hit = hitAt(x, y)
    const pointVisible = (args.offset || relativeOffset) && x >= 0 && x < innerWidth && y >= 0 && y < innerHeight && contains(input, hit)
    // A target-relative point can be exposed by nearest scrolling. Scrolling
    // would change the hit under a fixed viewport fraction.
    if (!viewportPoint && args.scroll !== false && !pointVisible) {
      target.scrollIntoView({ block: coordinate ? 'nearest' : 'center', inline: coordinate ? 'nearest' : 'center', behavior: 'instant' })
      rect = target.getBoundingClientRect(); ({ x, y } = pointAt(rect)); hit = null
      if (relativeOutside()) return failPoint('Relative point is outside the target bounds.')
      hit = hitAt(x, y)
    }
    if (args.offset && (![args.offset.x, args.offset.y].every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0)
      || args.offset.x >= rect.width || args.offset.y >= rect.height)) return failPoint('Drag point is outside the target bounds.')
    if (viewportPoint && (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom)) {
      return failPoint('Viewport point is outside the target bounds.')
    }
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return failPoint('Target is outside the viewport.')
    if (!contains(input, hit)) return failPoint('Target is covered or outside the viewport.')
    const inputRect = input.getBoundingClientRect()
    if (operation === 'target') return { x, y, width: innerWidth, height: innerHeight, hit: metadata(hit), devicePixelRatio,
      targetLeft: rect.left, targetTop: rect.top, targetWidth: rect.width, targetHeight: rect.height,
      inputLeft: inputRect.left, inputTop: inputRect.top, inputWidth: inputRect.width, inputHeight: inputRect.height }
    if (operation === 'scroll') { target.scrollBy({ top: args.pixels, behavior: 'instant' }); return { passed: true } }
    if (operation === 'select') {
      if (!(target instanceof HTMLSelectElement) || target.multiple || ![...target.options].some(option => option.value === args.value && !option.disabled && !(option.parentElement instanceof HTMLOptGroupElement && option.parentElement.disabled))) return { error: 'Select option is unavailable.' }
      scalarState().filled.add(target)
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(target, args.value)
      target.dispatchEvent(new Event('input', { bubbles: true })); target.dispatchEvent(new Event('change', { bubbles: true }))
      return { passed: true }
    }
    if (!(target instanceof HTMLElement)) return { error: 'Target is not an HTML control.' }
    if (operation === 'fill' || operation === 'selectFill' || operation === 'checkSelection') {
      if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement && /^(text|search|email|url|tel|password|number)$/.test(target.type)) {
        if (target.readOnly) return { error: 'Field is read-only.' }
      } else if (!target.isContentEditable) return { error: 'Target is not an editable text field.' }
    }
    if (operation === 'selectFill' || operation === 'checkSelection') {
      const root = target.getRootNode() as Document | ShadowRoot
      if (root.activeElement !== target) return { error: 'Input focus changed during the action.' }
      const failed = { error: 'Could not select the entire field for replacement.' }
      if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
        if (operation === 'selectFill') target.select()
        // Email and number support select() but do not expose selection offsets.
        if (target.selectionStart !== null && (target.selectionStart !== 0 || target.selectionEnd !== target.value.length)) return failed
      } else {
        const selection = getSelection()
        if (!selection) return failed
        if (operation === 'selectFill') {
          const range = document.createRange()
          range.selectNodeContents(target)
          selection.removeAllRanges()
          selection.addRange(range)
        }
        const [selected] = selection.getComposedRanges({ shadowRoots: root instanceof ShadowRoot ? [root] : [] })
        if (!selected || selected.startContainer !== target || selected.startOffset !== 0 ||
          selected.endContainer !== target || selected.endOffset !== target.childNodes.length) return failed
      }
      return root.activeElement === target ? { passed: true } : failed
    }
    target.focus()
    return { passed: true }
  } catch (error) { return { error: error instanceof Error && /^(Target reference|Too many matches|Page inspection|Scalar (source|values|attribute))/.test(error.message) ? error.message : 'Invalid selector or page content unavailable within the inspection limit.' } }
}
