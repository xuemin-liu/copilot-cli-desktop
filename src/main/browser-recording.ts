// The recording model: what a workflow recording holds, the rules that order and merge its actions, and its JSON and
// timeline forms. No imports beyond the privacy rules: it is pure and unit-tested.
import { recordingUrl } from './browser-record-privacy.js'

export const RECORDING_FORMAT = 'copilot-desktop-browser-recording'
export const MAX_RECORDED_ACTIONS = 5000
const MAX_PATH_POINTS = 200
const MAX_TEXT = 200
const MAX_LABEL = 60
/** How long after an input a page opening or navigation it caused may be stamped earlier and still be ordered after it. */
const CAUSAL_MS = 250
/** How long after a page opening the input that opened it may be stamped. */
const CAUSE_SKEW_MS = 50
/** How far a key is moved to place an action after the one it must follow (keys are epoch ms, exact to about 0.0002). */
const ORDER_STEP = 0.01
/** A right-button drag that ends in a context menu within this time is one action. */
const CONTEXT_FOLD_MS = 100
/** How long a native context menu from the main process and the page's contextmenu event are matched across. */
const NATIVE_MENU_MS = 1000

export type RecordedActionType =
  | 'click' | 'dblclick' | 'contextmenu' | 'drag' | 'drop' | 'wheel' | 'type' | 'key' | 'keys' | 'change' | 'focus' | 'paste' | 'submit'
  | 'navigate' | 'page-open' | 'page-close' | 'page-select' | 'window' | 'native-menu' | 'gap' | 'unsupported'

/** Actions that come from the page's isolated world. Everything else is written by the main process. */
const PAGE_ACTIONS = new Set<RecordedActionType>(['click', 'dblclick', 'contextmenu', 'drag', 'drop', 'wheel', 'type', 'key', 'keys', 'change', 'focus', 'paste', 'submit', 'unsupported'])
const INPUT_ACTIONS = new Set<RecordedActionType>(['click', 'dblclick', 'contextmenu', 'drag', 'drop', 'wheel', 'type', 'key', 'keys', 'change', 'submit'])

/** What the user acted on. Element identity first; coordinates are kept separately on the action. */
export interface RecordedTarget {
  tag: string
  role?: string
  selector?: string
  unique?: boolean
  /** A control's own label, recorded by default for app controls only (never inside a row, cell or list item). */
  label?: string
  /** Visible text, only with "Include page text and typed text". */
  text?: string
  /** Position inside a data container: "row 3 of 120", "column 2". */
  row?: number
  rows?: number
  column?: number
  /** Position of a tab or tree item among its siblings: "tab 2 of 4". */
  index?: number
  count?: number
  canvas?: boolean
  editable?: boolean
  sensitive?: boolean
  checked?: boolean
  /** A selector for the open shadow root's host, when the element is inside one. */
  shadowHost?: string
}

export interface RecordedPoint {
  /** CSS pixels in the frame's viewport. */
  x: number; y: number
  /** 0..1 across the target element's box, for canvas viewers. */
  rx?: number; ry?: number
  /** 0..1 across the frame's viewport. */
  vx: number; vy: number
}

export interface RecordedAction {
  seq: number
  type: RecordedActionType
  /** Epoch milliseconds of the first event the action is made of. */
  time: number
  /** Active recording time (pauses excluded) at that moment. */
  offsetMs: number
  pageId: number
  /** `main`, or `frame N` for an embedded frame. */
  frame?: string
  frameUrl?: string
  target?: RecordedTarget
  /** A more precise surface under the pointer when it differs from the dispatched click target. */
  hitSelector?: string
  button?: 'left' | 'middle' | 'right' | 'back' | 'forward'
  modifiers?: string[]
  /** The click count Chromium reported (1, 2, 3...). */
  detail?: number
  point?: RecordedPoint
  /** A drag's path, in box (rx, ry) or else viewport (vx, vy) fractions. */
  path?: [number, number][]
  pathSpace?: 'element' | 'viewport'
  /** How long a drag lasted, from press to release. */
  durationMs?: number
  endedWithContextMenu?: boolean
  menu?: 'app' | 'native' | 'unknown'
  /** A drop's source element. */
  source?: RecordedTarget
  deltaX?: number; deltaY?: number; events?: number
  code?: string
  key?: string
  repeat?: number
  chars?: number
  text?: string
  pasted?: boolean
  /** A <select>'s chosen index. */
  selectedIndex?: number
  url?: string
  opener?: number
  kind?: 'tab' | 'window'
  /** A window action: `popped-out` or `returned`. */
  change?: string
  /** A native menu item's label (the desktop's own menu). */
  item?: string
  reason?: string
}

/** What the page's world sends, before the main process checks it. */
export type PageAction = Omit<RecordedAction, 'seq' | 'offsetMs' | 'pageId' | 'frame' | 'frameUrl' | 'menu'> & { menu?: 'cancelled' | 'pending' }

/** A recorded page. `url` is its redacted address when the recording reached it already loaded. */
export interface RecordingPage { id: number; opener: number | null; kind: 'tab' | 'window'; url?: string }

export interface RecordingSummary {
  id: string
  name: string
  status: 'recording' | 'paused' | 'stopped'
  elapsedMs: number
  actionCount: number
  pageCount: number
  gapCount: number
  includeText: boolean
  labels: boolean
  truncated: boolean
  shared: boolean
}

export interface RecordingOptions { includeText: boolean; labels: boolean }

/** Entries kept in arrival order; the timeline order, merges and numbering are worked out when read. */
interface Entry { action: Omit<RecordedAction, 'seq' | 'offsetMs'>; arrival: number; contextMenu?: 'cancelled' | 'pending' }

const BUTTONS = new Set(['left', 'middle', 'right', 'back', 'forward'])
const MODIFIERS = new Set(['Alt', 'Control', 'Meta', 'Shift', 'AltGraph'])
const ROLE = /^[a-z][a-z-]{0,30}$/
const TAG = /^[a-z][a-z0-9-]{0,40}$/
const CODE = /^[A-Za-z0-9]{1,32}$/

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return clean ? clean.slice(0, max) : undefined
}
function count(value: unknown, max = 1_000_000): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max ? value : undefined
}
function boundedFraction(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(-1, Math.min(2, value)) : undefined
}
function fraction(value: unknown): number | undefined {
  const bounded = boundedFraction(value)
  return bounded === undefined ? undefined : Math.round(bounded * 1000) / 1000
}
function pixels(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(Math.max(-100_000, Math.min(100_000, value))) : undefined
}
function signed(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(Math.max(-1e7, Math.min(1e7, value))) : undefined
}
type Loose<T> = { [K in keyof T]?: T[K] | undefined }
/** The object without its undefined fields, as `exactOptionalPropertyTypes` requires. */
function defined<T extends object>(value: Loose<T>): T {
  for (const key of Object.keys(value) as (keyof T)[]) if (value[key] === undefined) delete value[key]
  return value as T
}

/** Keeps the known fields of a target, bounded; `redact` filters every page-authored string once more in main. */
function checkTarget(value: unknown, redact: (text: string) => string): RecordedTarget | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  const tag = typeof raw.tag === 'string' && TAG.test(raw.tag) ? raw.tag : undefined
  if (!tag) return undefined
  const string = (input: unknown, max: number): string | undefined => { const clean = text(input, max * 4); return clean === undefined ? undefined : redact(clean).slice(0, max) }
  return defined<RecordedTarget>({
    tag,
    role: typeof raw.role === 'string' && ROLE.test(raw.role) ? raw.role : undefined,
    selector: string(raw.selector, 300),
    unique: typeof raw.unique === 'boolean' ? raw.unique : undefined,
    label: string(raw.label, MAX_LABEL),
    text: string(raw.text, MAX_TEXT),
    row: count(raw.row), rows: count(raw.rows), column: count(raw.column, 10_000), index: count(raw.index, 10_000), count: count(raw.count, 10_000),
    canvas: raw.canvas === true ? true : undefined,
    editable: raw.editable === true ? true : undefined,
    sensitive: raw.sensitive === true ? true : undefined,
    checked: typeof raw.checked === 'boolean' ? raw.checked : undefined,
    shadowHost: string(raw.shadowHost, 200),
  })
}

function checkPoint(value: unknown): RecordedPoint | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  const x = pixels(raw.x), y = pixels(raw.y), vx = boundedFraction(raw.vx), vy = boundedFraction(raw.vy)
  if (x === undefined || y === undefined || vx === undefined || vy === undefined) return undefined
  return defined<RecordedPoint>({ x, y, rx: boundedFraction(raw.rx), ry: boundedFraction(raw.ry), vx, vy })
}

/** Checks one action a page's world sent: known type, bounded fields, page strings filtered again. Anything else is null. */
export function checkPageAction(value: unknown, redact: (text: string) => string): PageAction | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const type = raw.type as RecordedActionType
  if (typeof type !== 'string' || !PAGE_ACTIONS.has(type)) return null
  if (typeof raw.time !== 'number' || !Number.isFinite(raw.time)) return null
  const path = Array.isArray(raw.path)
    ? raw.path.slice(0, MAX_PATH_POINTS).map(point => Array.isArray(point) ? [fraction(point[0]), fraction(point[1])] : [])
      .filter((point): point is [number, number] => point.length === 2 && point.every(item => item !== undefined))
    : undefined
  const modifiers = Array.isArray(raw.modifiers) ? [...new Set(raw.modifiers.filter((item): item is string => typeof item === 'string' && MODIFIERS.has(item)))] : undefined
  const hitSelector = type === 'click' || type === 'dblclick' ? text(raw.hitSelector, 1200) : undefined
  return defined<PageAction>({
    type, time: Math.round(raw.time),
    target: checkTarget(raw.target, redact),
    hitSelector: hitSelector === undefined ? undefined : redact(hitSelector).slice(0, 300),
    source: checkTarget(raw.source, redact),
    button: typeof raw.button === 'string' && BUTTONS.has(raw.button) ? raw.button as RecordedAction['button'] : undefined,
    modifiers: modifiers?.length ? modifiers : undefined,
    detail: count(raw.detail, 100),
    point: checkPoint(raw.point),
    path: path?.length ? path : undefined,
    pathSpace: raw.pathSpace === 'element' || raw.pathSpace === 'viewport' ? raw.pathSpace : undefined,
    durationMs: count(raw.durationMs, 3_600_000),
    menu: raw.menu === 'cancelled' || raw.menu === 'pending' ? raw.menu : undefined,
    deltaX: signed(raw.deltaX), deltaY: signed(raw.deltaY), events: count(raw.events),
    code: typeof raw.code === 'string' && CODE.test(raw.code) ? raw.code : undefined,
    key: text(raw.key, 32),
    repeat: count(raw.repeat),
    chars: count(raw.chars),
    text: (() => { const clean = text(raw.text, MAX_TEXT * 4); return clean === undefined ? undefined : redact(clean).slice(0, MAX_TEXT) })(),
    pasted: raw.pasted === true ? true : undefined,
    selectedIndex: count(raw.selectedIndex, 100_000),
    reason: text(raw.reason, 200),
  })
}

export class RecordingLog {
  readonly id: string
  name: string
  readonly options: RecordingOptions
  readonly startedAt: number
  private stoppedAt: number | null = null
  private pausedSince: number | null = null
  private readonly pauses: [number, number][] = []
  private readonly entries: Entry[] = []
  private readonly pages = new Map<number, RecordingPage>()
  private readonly frames = new Map<string, string>()
  private arrivals = 0
  private cached: RecordedAction[] | null = null
  truncated = false
  shared = false

  constructor(id: string, options: RecordingOptions, now: number, name?: string) {
    this.id = id
    this.options = options
    this.startedAt = now
    this.name = name ?? `Recording ${new Date(now).toISOString().slice(0, 19).replace('T', ' ')}`
  }

  get status(): RecordingSummary['status'] { return this.stoppedAt !== null ? 'stopped' : this.pausedSince !== null ? 'paused' : 'recording' }
  get stopped(): boolean { return this.stoppedAt !== null }
  get paused(): boolean { return this.pausedSince !== null }

  pause(now: number): void { if (this.stoppedAt === null && this.pausedSince === null) this.pausedSince = now }
  resume(now: number): void {
    if (this.pausedSince === null || this.stoppedAt !== null) return
    this.pauses.push([this.pausedSince, now]); this.pausedSince = null
  }
  stop(now: number): void {
    if (this.stoppedAt !== null) return
    this.resume(now)
    this.stoppedAt = now
  }

  /** Whether an event at this time was captured while recording: after the start, before the stop, outside every pause. */
  active(time: number): boolean {
    if (time < this.startedAt || (this.stoppedAt !== null && time > this.stoppedAt)) return false
    if (this.pausedSince !== null && time >= this.pausedSince) return false
    return !this.pauses.some(([from, to]) => time >= from && time < to)
  }

  /** Recording time up to `time`, pauses excluded. */
  offset(time: number): number {
    const end = Math.min(time, this.stoppedAt ?? time)
    let paused = 0
    for (const [from, to] of this.pauses) if (from < end) paused += Math.min(to, end) - from
    if (this.pausedSince !== null && this.pausedSince < end) paused += end - this.pausedSince
    return Math.max(0, end - this.startedAt - paused)
  }

  elapsed(now: number): number { return this.offset(this.stoppedAt ?? now) }

  addPage(page: RecordingPage): void { if (!this.pages.has(page.id)) this.pages.set(page.id, page) }
  hasPage(id: number): boolean { return this.pages.has(id) }

  /** A short, stable name for an embedded frame: `frame 1`, `frame 2`, in the order they were first seen. */
  frameName(key: string): string {
    let name = this.frames.get(key)
    if (!name) this.frames.set(key, name = `frame ${this.frames.size + 1}`)
    return name
  }

  /** Adds an action from a page's world or from the main process. Gaps and unsupported notes are kept even while paused,
   * so a recording never hides that something was not captured. Returns whether it was kept. */
  add(action: Omit<RecordedAction, 'seq' | 'offsetMs'>, contextMenu?: 'cancelled' | 'pending'): boolean {
    const note = action.type === 'gap' || action.type === 'unsupported'
    // What the pages flush when the recording stops arrives after the stop, stamped before it.
    if (this.stoppedAt !== null && action.time > this.stoppedAt) return false
    if (!note && !this.active(action.time)) return false
    if (this.entries.length >= MAX_RECORDED_ACTIONS) {
      if (!this.truncated) {
        this.truncated = true
        this.entries.push({ action: { type: 'unsupported', time: action.time, pageId: action.pageId, reason: `Recording stopped keeping actions after ${MAX_RECORDED_ACTIONS}.` }, arrival: this.arrivals++ })
        this.cached = null
      }
      return false
    }
    if (action.url) action.url = recordingUrl(action.url)
    this.entries.push({ action, arrival: this.arrivals++, ...(contextMenu ? { contextMenu } : {}) })
    this.cached = null
    return true
  }

  /** The main process saw Chromium's own context menu open on a page (the page did not cancel the event). */
  nativeMenuOpened(pageId: number, time: number): void {
    this.nativeMenus.push({ pageId, time }); this.cached = null
  }
  private readonly nativeMenus: { pageId: number; time: number }[] = []

  /** The actions in timeline order, merged and numbered. */
  actions(): RecordedAction[] {
    if (this.cached) return this.cached
    this.cached = normalizeActions(this.entries, this.nativeMenus).map((action, index) => ({ ...action, seq: index + 1, offsetMs: this.offset(action.time) }))
    return this.cached
  }

  summary(now: number): RecordingSummary {
    const actions = this.actions()
    return { id: this.id, name: this.name, status: this.status, elapsedMs: this.elapsed(now), actionCount: actions.filter(action => action.type !== 'gap' && action.type !== 'unsupported').length,
      pageCount: this.pages.size, gapCount: actions.filter(action => action.type === 'gap' || action.type === 'unsupported').length,
      includeText: this.options.includeText, labels: this.options.labels, truncated: this.truncated, shared: this.shared }
  }

  /** The structured export. Unchecking "Include element labels" at review removes every page-authored label. */
  export(now: number, options: { labels: boolean } = { labels: true }): RecordingExport {
    const strip = (target: RecordedTarget | undefined): RecordedTarget | undefined => {
      if (!target || options.labels) return target
      const { label: _label, ...rest } = target
      return rest
    }
    const actions = this.actions().map(action => defined<RecordedAction>({ ...action, target: strip(action.target), source: strip(action.source) }))
    return {
      format: RECORDING_FORMAT, version: 1, id: this.id, name: this.name,
      startedAt: new Date(this.startedAt).toISOString(), durationMs: this.elapsed(now),
      pages: [...this.pages.values()],
      actions,
      gaps: actions.filter(action => action.type === 'gap').map(action => ({ seq: action.seq, pageId: action.pageId, time: new Date(action.time).toISOString(), reason: action.reason ?? '' })),
      unsupported: actions.filter(action => action.type === 'unsupported').map(action => ({ seq: action.seq, pageId: action.pageId, time: new Date(action.time).toISOString(), reason: action.reason ?? '' })),
      truncated: this.truncated,
      privacy: { includeText: this.options.includeText, labels: this.options.labels && options.labels },
      notes: RECORDING_NOTES,
    }
  }
}

export interface RecordingExport {
  format: typeof RECORDING_FORMAT
  version: 1
  id: string
  name: string
  startedAt: string
  durationMs: number
  pages: RecordingPage[]
  actions: RecordedAction[]
  gaps: { seq: number; pageId: number; time: string; reason: string }[]
  unsupported: { seq: number; pageId: number; time: string; reason: string }[]
  truncated: boolean
  privacy: { includeText: boolean; labels: boolean }
  notes: string[]
}

export const RECORDING_NOTES = [
  'Actions are in the order they happened, across pages and frames. time is epoch milliseconds; offsetMs is recording time with pauses excluded.',
  'Elements are identified by selector, role, label and row/column position. Where present, hitSelector identifies a different surface under the pointer, while target identifies the action. Keep the point for position-dependent actions on a canvas or shared element. rx/ry are fractions of the element box, and vx/vy are fractions of the frame viewport. Coordinates inside an embedded frame are relative to that frame.',
  'Page addresses keep origin and path only; record identifiers and name slugs after a collection word are replaced. A name in a path with no such word, or in a standalone attribute value that matches no identifier pattern, is not detected.',
  'Without "Include page text and typed text", typed text and page text are not recorded: typing is a character count and printable keys outside fields a count when the target cannot hide a closed shadow root. Password fields, credential fields, and typing inside closed shadow roots record neither value nor length; ordinary contenteditable edits in the light DOM or open shadow roots can still record character counts and optional text.',
  'Control labels (buttons, menu items, checkboxes...) are recorded unless switched off; labels of controls inside rows, cells and list items, and of tabs and tree items, are never recorded by default.',
  'Not captured: file choosers, JavaScript dialogs, scrollbar dragging, input outside this session\'s browser pages. Those that are noticed appear as unsupported entries.',
]

const sameTarget = (a: RecordedTarget | undefined, b: RecordedTarget | undefined): boolean =>
  Boolean(a && b && a.tag === b.tag && a.selector === b.selector && a.row === b.row && a.column === b.column)

/** Orders entries in time, puts page openings and navigations after the input that caused them, merges the clicks of a
 * double click into it, folds a right-button drag's context menu into the drag, and resolves context menu kinds. */
export function normalizeActions(entries: readonly Entry[], nativeMenus: readonly { pageId: number; time: number }[] = []): Omit<RecordedAction, 'seq' | 'offsetMs'>[] {
  // Sort keys. A page opening follows the input on its opener that caused it, and that opener's own opening. The page
  // script stamps the input while the event is dispatched and window.open runs in the same dispatch, so the cause can be
  // stamped up to CAUSE_SKEW_MS after the opening; later input on the opener never moves it. Nothing on a page comes
  // before it opened. Openings are placed in time order, so a nested popup sees its parent's opening placed already.
  const opened = new Map<number, number>()
  const key = (entry: Entry): number => {
    const { action } = entry
    const open = opened.get(action.pageId)
    if (open === undefined) return action.time
    if (action.type === 'page-open') return open
    return action.time <= open ? open + ORDER_STEP : action.time
  }
  const openings = entries.filter(entry => entry.action.type === 'page-open').sort((a, b) => a.action.time - b.action.time || a.arrival - b.arrival)
  for (const opening of openings) {
    const { action } = opening
    let at = action.time
    const opener = action.opener
    if (opener !== undefined && opener !== null) {
      const parent = opened.get(opener)
      if (parent !== undefined) at = Math.max(at, parent + ORDER_STEP)
      for (const entry of entries) {
        const input = entry.action
        if (input.pageId === opener && INPUT_ACTIONS.has(input.type) && input.time <= action.time + CAUSE_SKEW_MS && action.time - input.time <= CAUSAL_MS) {
          at = Math.max(at, key(entry) + ORDER_STEP)
        }
      }
    }
    opened.set(action.pageId, at)
  }
  const sorted = entries.map(entry => ({ entry, key: key(entry) }))
    .sort((a, b) => a.key - b.key || a.entry.action.time - b.entry.action.time || a.entry.arrival - b.entry.arrival)
  const result: (Omit<RecordedAction, 'seq' | 'offsetMs'> & { contextMenu?: 'cancelled' | 'pending' })[] = []
  for (const { entry } of sorted) {
    const action = { ...entry.action, ...(entry.contextMenu ? { contextMenu: entry.contextMenu } : {}) }
    const sameFrame = (other: { pageId: number; frame?: string }): boolean => other.pageId === action.pageId && other.frame === action.frame
    if (action.type === 'dblclick') {
      // The clicks Chromium reported as the first and second of this double click (detail 1 and 2), nearest first.
      for (const detail of [2, 1]) {
        for (let index = result.length - 1; index >= 0; index--) {
          const previous = result[index]!
          if (!sameFrame(previous)) continue
          if (previous.type === 'click' && previous.detail === detail && sameTarget(previous.target, action.target)) result.splice(index, 1)
          break
        }
      }
    }
    if (action.type === 'contextmenu') {
      const index = result.findLastIndex(previous => sameFrame(previous))
      const previous = index >= 0 ? result[index]! : undefined
      const ended = previous ? previous.time + (previous.durationMs ?? 0) : 0
      if (previous?.type === 'drag' && previous.button === 'right' && action.time >= ended - CONTEXT_FOLD_MS && action.time - ended <= CONTEXT_FOLD_MS) {
        previous.endedWithContextMenu = true
        previous.menu = menuKind(action.contextMenu, nativeMenus, action)
        continue
      }
      action.menu = menuKind(action.contextMenu, nativeMenus, action)
    }
    result.push(action)
  }
  return result.map(({ contextMenu: _contextMenu, ...action }) => action)
}

function menuKind(seen: 'cancelled' | 'pending' | undefined, nativeMenus: readonly { pageId: number; time: number }[], action: { pageId: number; time: number }): 'app' | 'native' | 'unknown' {
  if (seen === 'cancelled') return 'app'
  if (nativeMenus.some(menu => menu.pageId === action.pageId && Math.abs(menu.time - action.time) <= NATIVE_MENU_MS)) return 'native'
  return 'unknown'
}

const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
export function formatOffset(ms: number): string {
  const tenths = Math.floor(ms / 100)
  const seconds = Math.floor(tenths / 10)
  return `${pad(Math.floor(seconds / 60))}:${pad(seconds % 60)}.${tenths % 10}`
}
export function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  return `${Math.floor(seconds / 60)}:${pad(seconds % 60)}`
}

/** What a review says about its recording beside the name, in the Browser panel and in a page window. */
export const recordingMeta = (summary: { actionCount: number; elapsedMs: number; pageCount: number }): string =>
  `${summary.actionCount} action${summary.actionCount === 1 ? '' : 's'} · ${formatDuration(summary.elapsedMs)} · ${summary.pageCount} page${summary.pageCount === 1 ? '' : 's'}`

const percent = (value: number | undefined): string => value === undefined ? '?' : `${Math.round(value * 100)}%`

/** "menuitem "Open in MPR" [data-testid=menu-mpr]", "checkbox in row 3 of 120", "canvas". */
export function describeTarget(target: RecordedTarget | undefined, labels = true): string {
  if (!target) return 'the page'
  const kind = target.role ?? target.tag
  const parts = [kind]
  if (labels && target.label) parts.push(`"${target.label}"`)
  if (target.text && target.text !== target.label) parts.push(`text "${target.text}"`)
  if (target.index !== undefined) parts.push(`${target.index}${target.count ? ` of ${target.count}` : ''}`)
  if (target.row !== undefined) parts.push(`in row ${target.row}${target.rows ? ` of ${target.rows}` : ''}${target.column !== undefined ? `, column ${target.column}` : ''}`)
  if (target.sensitive) parts.push('(protected field)')
  if (target.checked !== undefined) parts.push(target.checked ? '(checked)' : '(unchecked)')
  if (target.selector) parts.push(`[${target.selector}${target.unique === false ? ', not unique' : ''}]`)
  return parts.join(' ')
}

const at = (action: RecordedAction): string => {
  const point = action.point
  if (!point) return ''
  if (point.rx !== undefined && (action.target?.canvas || !action.target?.selector)) return ` at ${percent(point.rx)}, ${percent(point.ry)} of it`
  const pointerClick = (action.type === 'click' || action.type === 'dblclick') && action.detail !== 0
  return pointerClick && !action.target?.role && !action.target?.label ? ` at ${percent(point.vx)}, ${percent(point.vy)} of the view` : ''
}
const withModifiers = (action: RecordedAction, name: string): string => action.modifiers?.length ? `${action.modifiers.join('+')}+${name}` : name

/** One human-readable line for an action: element first, then where on it. */
export function describeAction(action: RecordedAction, labels = true): string {
  const target = describeTarget(action.target, labels)
  switch (action.type) {
    case 'click': return `${withModifiers(action, action.button === 'middle' ? 'middle-click' : 'click')} ${target}${at(action)}`
    case 'dblclick': return `${withModifiers(action, 'double-click')} ${target}${at(action)}`
    case 'contextmenu': return `${withModifiers(action, 'right-click')} ${target}${at(action)} → ${action.menu === 'app' ? 'app menu' : action.menu === 'native' ? 'browser menu' : 'menu (kind unknown)'}`
    case 'drag': {
      const path = action.path ?? []
      const from = path[0], to = path[path.length - 1]
      const span = from && to ? ` from ${percent(from[0])}, ${percent(from[1])} to ${percent(to[0])}, ${percent(to[1])}${action.pathSpace === 'viewport' ? ' of the view' : ''} (${path.length} points)` : ''
      return `${withModifiers(action, `${action.button ?? 'left'}-drag`)} on ${target}${span}${action.endedWithContextMenu ? ` → ${action.menu === 'app' ? 'app menu' : action.menu === 'native' ? 'browser menu' : 'menu'}` : ''}`
    }
    case 'drop': return `drag ${describeTarget(action.source, labels)} and drop on ${target}`
    case 'wheel': return `${withModifiers(action, 'wheel')} on ${target}${at(action)} (Δx ${action.deltaX ?? 0}, Δy ${action.deltaY ?? 0}, ${action.events ?? 1} notches)`
    case 'type': return `type into ${target}: ${action.text !== undefined ? `"${action.text}"` : action.chars !== undefined ? `${action.chars} characters` : 'value not recorded'}${action.pasted ? ' (pasted content not recorded)' : ''}`
    case 'key': return `press ${withModifiers(action, action.key ?? action.code ?? 'key')}${action.repeat ? ` ×${action.repeat + 1}` : ''} on ${target}`
    case 'keys': return `${action.text !== undefined ? `type "${action.text}"` : `${action.chars ?? 0} printable keys`} on ${target}`
    case 'change': return `choose ${action.selectedIndex !== undefined ? `option ${action.selectedIndex + 1}` : 'a value'}${action.text ? ` "${action.text}"` : ''} in ${target}`
    case 'focus': return `focus ${target} (keyboard)`
    case 'paste': return `paste into ${target} (content not recorded)`
    case 'submit': return `submit ${target}`
    case 'navigate': return `navigate to ${action.url || 'a page'}`
    case 'page-open': return `open page ${action.pageId}${action.opener !== undefined && action.opener !== null ? ` from page ${action.opener}` : ''}${action.kind === 'window' ? ' in its own window' : ' as a tab'}`
    case 'page-close': return `close page ${action.pageId}`
    case 'page-select': return `switch to page ${action.pageId}`
    case 'window': return action.change === 'returned' ? `return page ${action.pageId} to the panel` : `open page ${action.pageId} in its own window`
    case 'native-menu': return `choose "${action.item ?? 'menu item'}" in the browser menu`
    case 'gap': return `⚠ ${action.reason ?? 'capture interrupted'}`
    case 'unsupported': return `⚠ not captured: ${action.reason ?? 'unsupported action'}`
  }
}

/** The timeline: `#7 00:03.2 page 2 · right-click canvas at 42%, 17% of it → app menu`. */
export function timelineLines(recording: RecordingExport, labels = true): string[] {
  const pages = new Map(recording.pages.map(page => [page.id, page]))
  return recording.actions.map(action => {
    const page = pages.get(action.pageId)
    const where = `page ${action.pageId}${page?.opener !== null && page?.opener !== undefined ? ` (opened from ${page.opener})` : ''}${action.frame && action.frame !== 'main' ? `, ${action.frame}` : ''}`
    return `#${action.seq} ${formatOffset(action.offsetMs)} ${where} · ${describeAction(action, labels)}`
  })
}

/** The block pasted into the prompt box: a header, up to 60 timeline lines, and how to read the whole recording. */
/** The longest text a prompt insert keeps (the renderer cuts anything longer), with room to spare. */
export const RECORDING_PROMPT_MAX_CHARS = 11_500
const PROMPT_LINE_MAX = 300
const PROMPT_START_PAGES_MAX = 8

/**
 * The block Add to prompt pastes: whole lines only, within maxChars, always ending with how to read the full JSON.
 * `mcp`: for a session whose browser tools are an MCP server, as its shell cannot reach the helper.
 */
export function recordingPrompt(recording: RecordingExport, labels: boolean, maxLines = 60, maxChars = RECORDING_PROMPT_MAX_CHARS, mcp = false): string {
  const clip = (line: string): string => line.length > PROMPT_LINE_MAX ? `${line.slice(0, PROMPT_LINE_MAX - 1)}…` : line
  const actions = recording.actions.filter(action => action.type !== 'gap' && action.type !== 'unsupported').length
  const header = clip(`[Browser recording] "${recording.name.replace(/"/g, "'")}" ${recording.id}: ${actions} actions over ${formatDuration(recording.durationMs)} across ${recording.pages.length} page${recording.pages.length === 1 ? '' : 's'}${recording.truncated ? ' (truncated)' : ''}`)
  const footer = mcp ? `Full JSON: call session_browser_inspect with command recording and args ["${recording.id}"]. Read its guide command before replay.`
    : `Full JSON: run COPILOT_DESKTOP_BROWSER_HELPER with recording ${recording.id}. Read COPILOT_DESKTOP_BROWSER_GUIDE before replay.`
  const starts = recording.pages.filter(page => page.url).map(page => clip(`page ${page.id} was at ${page.url} when the recording reached it`))
  const lines = timelineLines(recording, labels).map(clip)
  // Room for the header, the footer and one "… N more" line, each with its line break.
  let room = maxChars - header.length - footer.length - 2 - 40
  const take = (from: string[], limit: number): string[] => {
    const taken: string[] = []
    for (const line of from.slice(0, limit)) { if (line.length + 1 > room) break; taken.push(line); room -= line.length + 1 }
    return taken
  }
  const shownStarts = take(starts, PROMPT_START_PAGES_MAX)
  const shown = take(lines, maxLines)
  const omitted = [
    ...(starts.length > shownStarts.length ? [`${starts.length - shownStarts.length} more starting page${starts.length - shownStarts.length === 1 ? '' : 's'}`] : []),
    ...(lines.length > shown.length ? [`${lines.length - shown.length} more action${lines.length - shown.length === 1 ? '' : 's'}`] : []),
  ]
  return [header, ...shownStarts, ...shown, ...(omitted.length ? [`… ${omitted.join(', ')}`] : []), footer].join('\n')
}
