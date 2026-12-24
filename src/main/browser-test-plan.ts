import { parseSafeHttpUrl } from './external-targets.js'
import { frameAlias, type FrameCommitSpec, type FrameSequenceSpec } from './browser-frame-sequence.js'
import type { ImageCheck } from './browser-image-measure.js'
import type { TestViewport } from './browser-test-viewport.js'

export const MAX_TEST_BYTES = 128 * 1024
/** A reference PNG for compareScreenshot, read by the helper's shell and sent with the plan. */
export const MAX_BASELINE_BYTES = 2 * 1024 * 1024
export const MAX_BASELINE_BASE64 = Math.ceil(MAX_BASELINE_BYTES / 3) * 4
/** Screenshots and comparisons together. Each comparison can keep two images: the capture and a diff. */
export const MAX_TEST_IMAGES = 5
export const MAX_CANVAS_CAPTURES = 4
export const MAX_IMAGE_ASSERTIONS = 8
/** The largest test request: the plan plus one reference image per allowed comparison. */
export const MAX_TEST_REQUEST_BYTES = MAX_TEST_BYTES + MAX_TEST_IMAGES * (MAX_BASELINE_BASE64 + 64)
/** How many image files a helper reserves for a plan: one per screenshot, two per comparison. */
export function reservedTestImages(steps: readonly { action?: unknown }[]): number {
  return steps.reduce((count, step) => count + (step.action === 'screenshot' ? 1 : step.action === 'compareScreenshot' ? 2 : 0), 0)
}
/** A reference image path names a local absolute .png file. The desktop never opens it: the helper's shell reads it. Paths
 * with a quote or backslash are refused off Windows, so the sh helper can find them in the plan text without a JSON parser. */
export function validateBaselinePath(path: unknown, platform: NodeJS.Platform = process.platform): void {
  const windows = platform === 'win32'
  if (typeof path !== 'string' || path.length > 4096 || !/\.png$/i.test(path) || /[\u0000-\u001f]/.test(path) || /^[\\/]{2}/.test(path)
    || (windows ? !/^[A-Za-z]:[\\/]/.test(path) || /[<>:"|?*]/.test(path.slice(2)) || /(^|[\\/])(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|[\\/]|$)/i.test(path)
      : !path.startsWith('/') || /["\\]/.test(path))) {
    throw new Error('Invalid browser test: baseline must be a local absolute .png path; network and device paths are not allowed.')
  }
}
export const TEST_KEYS = ['Enter', 'Tab', 'Escape', 'Space', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'] as const
/** Single letters and digits, for application shortcuts. */
export const TEST_CHARACTER_KEY = /^[a-z0-9]$/
/** Chords the browser handles itself (close, new tab, find, reload, DevTools, zoom): a test must not trigger them. */
export const RESERVED_CHORDS = ['w', 't', 'f', 'g', 'r', 'i', '0'] as const
export interface TestRequestMatch { urlPattern: string; method: string }
export interface TestNetworkFailure extends TestRequestMatch {
  /** transport and http fail the request; delay holds it for delayMs, then lets it continue unchanged. */
  failure: 'transport' | 'http' | 'delay'; status?: number; delayMs?: number; maxRequests: number; durationMs: number
}
/** A slow or offline network for the selected page, for the whole run. Throughputs are in kilobits per second. */
export interface TestNetworkConditions { latencyMs?: number; downloadKbps?: number; uploadKbps?: number; offline?: boolean }
/** One bounded scalar from this run, or a public attribute in the same document. */
export interface TestValueReference {
  captured?: string; selector?: string; targetRef?: string; attribute?: string
  op?: 'equal' | 'changed' | 'greater' | 'less' | 'within'
  numeric?: boolean
}
export interface BrowserTestCondition {
  selector?: string
  targetRef?: string
  text?: string
  frame?: string
  condition?: 'visible' | 'hidden' | 'enabled' | 'text' | 'count' | 'checked' | 'value' | 'numericValue' | 'attribute' | 'imageLoaded' | 'canvasPainted' | 'url' | 'requestComplete' | 'stable' | 'consoleMessage' | 'visualStable' | 'frameCommitted' | 'popupOpened'
  /** popupOpened: popups created since this earlier step started (1-based). Default: the nearest earlier input step that ran. */
  since?: number
  /** frameCommitted: the viewport, epoch and frame that must be the viewport's latest committed request. */
  commit?: FrameCommitSpec
  /** consoleMessage: only messages of this level. */
  level?: ConsoleLevel
  attribute?: string
  expected?: string | number | boolean | TestValueReference
  /** numericValue: allowed difference. stable: allowed bounds change in CSS pixels (default 0.5). */
  tolerance?: number
  /** stable: how long the bounds must stay unchanged, in milliseconds (default 500). visualStable: how long the pixels must (default 750). */
  stableMs?: number
  /** requestComplete: minCount is how many matching requests from this run must have reached the state (default 1). */
  request?: TestRequestMatch & { state: 'finished' | 'failed'; status?: number; minCount?: number }
  /** screenshot, compareScreenshot and visualStable: a CSS-pixel viewport region instead of a target. */
  region?: { x: number; y: number; width: number; height: number }
  /** compareScreenshot and visualStable: rectangles to leave out, in CSS pixels relative to the compared area. */
  ignore?: { x: number; y: number; width: number; height: number }[]
  /** compareScreenshot and visualStable: how much a pixel may change, and the share of pixels that may change. */
  imageTolerance?: TestImageTolerance
}
/** compareScreenshot: per-channel difference allowed for a pixel to match, and the share of pixels allowed to differ. */
export interface TestImageTolerance { channel?: number; maxDiffRatio?: number }
export interface BrowserTestStep extends BrowserTestCondition {
  action: 'navigate' | 'reload' | 'discover' | 'inspect' | 'capture' | 'click' | 'doubleClick' | 'hover' | 'drag' | 'dragTo' | 'fill' | 'select' | 'press' | 'scroll' | 'wheel' | 'waitFor' | 'assert' | 'screenshot' | 'compareScreenshot' | 'captureCanvas' | 'compareCanvas' | 'assertImage' | 'measure' | 'metrics' | 'frameSequence' | 'resizeViewport' | 'networkSummary' | 'sampleMetrics' | 'assertMeasurement'
  label: string
  /** Mutating actions: wait for two animation frames after delivery and attach fresh target discovery. */
  discoverAfter?: boolean
  /** assertImage: local colour and line geometry checks on the captured bitmap. */
  checks?: ImageCheck[]
  onlyIf?: 'visible' | 'unchecked'
  /** Fractional rectangle in the canvas content box. A comparison inherits the reference region. */
  relativeRegion?: { x: number; y: number; width: number; height: number }
  onUnavailable?: 'continue'
  normalizeSize?: boolean
  sequence?: FrameSequenceSpec
  viewport?: TestViewport
  networkMatch?: TestRequestMatch
  minRequests?: number; maxRequests?: number; maxBytes?: number; minCacheHits?: number; maxFailures?: number
  samples?: { name: string; attribute: string; unit: string; max?: number; maxGrowth?: number }[]
  unit?: 'mm' | 'mm2' | 'deg' | 'HU'
  inputSelector?: string
  inputRef?: string
  point?: { x: number; y: number }
  /** Fractions of the selected element's current CSS bounding box. */
  relativePoint?: { x: number; y: number }
  /** A named region the page publishes on the target canvas in data-test-regions. Pointer points become region-relative. */
  canvasRegion?: string
  /** The region's top-viewport CSS-pixel bounds as an earlier inspect reported them; a different live region fails before any input. */
  regionBounds?: { x: number; y: number; width: number; height: number; tolerance?: number }
  /** Fractions of the selected frame's current CSS viewport. */
  viewportPoint?: { x: number; y: number }
  modifiers?: ('Alt' | 'Control' | 'Meta' | 'Shift')[]
  button?: 'left' | 'middle' | 'right'
  url?: string
  value?: string
  key?: string
  pixels?: number
  /** wheel: CSS-pixel delta per event, and how many events (default 1). */
  deltaX?: number
  deltaY?: number
  repeat?: number
  /** Optional minimum intentional spacing; actual dispatch intervals are reported. */
  intervalMs?: number
  /** measure: what is measured, as reports name it. */
  name?: string
  /** measure: the start, an earlier step (1-based, its start or end) or the first console message matching a glob. */
  from?: { step?: number; at?: 'start' | 'end'; consoleMessage?: string; level?: ConsoleLevel }
  /** measure: the end, a wait condition; a consoleMessage condition is timed by the message's arrival. */
  to?: BrowserTestCondition
  /** measure: the longest the interval may take. */
  maxMs?: number
  /** measure: a rate instead of an interval, of console messages matching a glob, over windowMs. */
  rateOf?: { consoleMessage: string; level?: ConsoleLevel }
  windowMs?: number
  minPerSecond?: number
  maxPerSecond?: number
  /** metrics: collect garbage before reading (default true), and limits on growth since an earlier metrics step. */
  collectGarbage?: boolean
  since?: number
  maxHeapGrowthMb?: number
  maxNodeGrowth?: number
  /** compareScreenshot: the reference PNG's local path, as named in the plan. */
  baseline?: string
  /** Earlier successful screenshot/comparison's actual capture in this run. */
  baselineStep?: number
  /** compareScreenshot: the reference PNG as base64, attached by the helper that read the file. */
  baselineImage?: string
  /** press: "page" sends the key to whatever has focus, with no target element. */
  scope?: 'page'
  path?: { x: number; y: number }[]
  /** dragTo: the element that receives the drop, and an optional CSS-pixel point inside it (default: its visible center). */
  dropSelector?: string
  dropRef?: string
  dropText?: string
  dropPoint?: { x: number; y: number }
  /** Fractions of the drop target's current CSS bounding box. */
  dropRelativePoint?: { x: number; y: number }
  durationMs?: number
  timeoutMs?: number
  /** All conditions must hold in the same polling pass. No user code is evaluated. */
  all?: BrowserTestCondition[]
  /** The first condition to hold ends the wait; data.matched says which. */
  any?: BrowserTestCondition[]
  dialog?: { accept: boolean; message?: string }
}
export interface BrowserTestPlan {
  description: string; expected: string; steps: BrowserTestStep[]; timeoutMs?: number
  viewport?: TestViewport
  allowNetworkFailures?: boolean; networkFailures?: TestNetworkFailure[]; networkConditions?: TestNetworkConditions
  /** Fail the step during which the test page logs a console error, unless it matches an ignore pattern. */
  failOnConsoleError?: boolean
  consoleErrorIgnore?: string[]
}
/** Check the entire validated plan before any action can change the application. */
export function canRunInBackground(plan: BrowserTestPlan): boolean {
  const functional = ({ condition }: BrowserTestCondition): boolean => condition === undefined || [
    'visible', 'hidden', 'enabled', 'text', 'count', 'checked', 'value', 'numericValue', 'attribute',
    'imageLoaded', 'url', 'requestComplete', 'stable', 'consoleMessage',
  ].includes(condition)
  return !plan.viewport && plan.steps.every(step =>
    ['navigate', 'reload', 'discover', 'capture', 'click', 'doubleClick', 'hover', 'fill', 'select',
      'press', 'scroll', 'waitFor', 'assert', 'networkSummary'].includes(step.action)
    && !step.discoverAfter && !step.dialog && !step.modifiers?.length && !step.scope
    && !step.canvasRegion && !step.regionBounds && !step.point && !step.relativePoint && !step.viewportPoint
    && !step.inputSelector && !step.inputRef && (!step.button || step.button === 'left')
    && functional(step) && (step.all ?? []).every(functional) && (step.any ?? []).every(functional))
}

export const CONSOLE_LEVELS = ['debug', 'info', 'warning', 'error'] as const
export type ConsoleLevel = typeof CONSOLE_LEVELS[number]
/** Console messages logged by the test page during one step. */
export interface TestStepConsole {
  entries: { level: string; message: string; source: string; line: number; count?: number }[]
  total: number; truncated: boolean; complete: boolean
}
export type TestDelivery = 'not-attempted' | 'partial' | 'delivered' | 'uncertain'
export interface BrowserTestStepResult {
  id?: string; action: string; label: string; status: 'passed' | 'failed' | 'skipped'; durationMs: number
  outcome?: 'delivered' | 'assertion-passed' | 'assertion-failed' | 'observed' | 'skipped' | 'cancelled' | 'uncertain' | 'failed'
  delivery?: TestDelivery; reason?: string; detail?: string; data?: Record<string, unknown>
  continued?: true
  console?: TestStepConsole
}
/** Why a run stopped before its last step: recorded where the stop happened, never guessed from a message. */
export interface TestStop {
  reason: 'user-stopped' | 'page-selected' | 'popup-selected' | 'left-origin' | 'navigation-blocked' | 'page-closed' | 'page-hidden'
    | 'disposed' | 'client-disconnected' | 'timed-out' | 'unknown'
  /** The page selected instead (page-selected, popup-selected). */
  pageId?: number
  /** The page that opened the popup (popup-selected). */
  openerId?: number
  /** left-origin: the HTTP(S) origin the test page went to; nonHttp when it was not an HTTP(S) address (never reported). */
  origin?: string
  nonHttp?: true
}
/** The text a step reports for a stop. */
export function testStopMessage(stop: TestStop): string {
  switch (stop.reason) {
    case 'user-stopped': return 'Stopped: the test was stopped in the browser.'
    case 'page-selected': return stop.pageId === undefined ? 'Stopped: another page was selected.' : `Stopped: page ${stop.pageId} was selected instead of the test page.`
    case 'popup-selected': return `Stopped: the test page opened popup page ${stop.pageId}, which was selected.`
    case 'left-origin': return stop.origin ? `Stopped: the test page navigated to ${stop.origin}, outside the origin the run is bound to.` : 'Stopped: the test page navigated to a non-HTTP(S) address.'
    case 'navigation-blocked': return 'Test navigation outside the enabled origin was blocked.'
    case 'page-closed': return 'Stopped: the test page was closed.'
    case 'page-hidden': return 'Stopped: the test page was hidden.'
    case 'disposed': return 'Stopped: the browser closed.'
    case 'client-disconnected': return 'Stopped: the helper that started the test disconnected.'
    case 'timed-out': return 'Test timed out.'
    default: return 'Stopped: the run ended for a reason that could not be determined.'
  }
}
export interface BrowserTestReport {
  runId?: string; completed?: boolean; origin?: string; testingEnabled?: boolean
  /** Set when the run stopped before its last step. */
  stop?: TestStop
  /** A popup branch matched: the test continues in pageId, opened by openerId; matchedStep is 1-based. */
  continuation?: { pageId: number; openerId: number; matchedStep: number }
  description: string; expected: string; pageId: number; status: 'passed' | 'failed' | 'cancelled'; startedAt: string; durationMs: number
  steps: BrowserTestStepResult[]
  screenshots: { step: number; imageBase64?: string; redacted: boolean; path?: string; region?: { x: number; y: number; width: number; height: number }
    /** compareScreenshot evidence: the capture that was compared, or the image marking the pixels that differ. */
    kind?: 'capture' | 'diff' }[]
  evidence?: Record<string, unknown>
  /** Every measure and metrics result of the run, with its step number. */
  measurements?: Record<string, unknown>[]
}
export interface BrowserTestState {
  backgroundReady?: boolean
  visibilityRequired?: boolean
  /** Compatibility field: the current HTTP(S) page is visible and ready for a new test; no opt-in is required. */
  enabled: boolean; running: boolean; step: number; total: number; label: string; report: Omit<BrowserTestReport, 'screenshots'> | null
  runId?: string
  currentAction?: { id: string; action: string; delivery: TestDelivery } | null
  lastCompletedAction?: BrowserTestStepResult | null
  /** Live journal is separate so progress cannot resize the UI's last-test panel. */
  journal?: Omit<BrowserTestReport, 'screenshots'>
}

/** Anchored literal glob, not a regular expression. Only * has special meaning: it matches any run of characters. */
export function globMatches(pattern: string, text: string): boolean {
  const parts = pattern.split('*')
  if (parts.length === 1) return text === pattern
  const first = parts.shift()!, last = parts.pop()!
  if (!text.startsWith(first) || !text.endsWith(last)) return false
  let offset = first.length
  const end = text.length - last.length
  for (const part of parts) { const next = text.indexOf(part, offset); if (next < 0 || next + part.length > end) return false; offset = next + part.length }
  return offset <= end
}

/** Literal URL glob, not a regular expression. Only * has special meaning. */
export function testRequestMatches(rule: TestRequestMatch, url: string, method: string): boolean {
  return rule.method === method && globMatches(rule.urlPattern, url)
}

/** Closed shapes and bounded fixed actions, never arbitrary scripts, headers, bodies or replay. */
export function validateBrowserTestPlan(value: unknown, baselinePlatform: NodeJS.Platform = process.platform): BrowserTestPlan {
  const fail = (message: string): never => { throw new Error(`Invalid browser test: ${message}`) }
  const object = (v: unknown): Record<string, unknown> => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) fail('expected an object.')
    return v as Record<string, unknown>
  }
  const fields = (v: Record<string, unknown>, allowed: string[]): void => {
    if (Object.keys(v).some(key => !allowed.includes(key))) fail('unsupported field.')
  }
  const string = (v: unknown, max: number, empty = false): void => {
    if (typeof v !== 'string' || (!empty && !v.trim()) || v.length > max || v.includes('\0')) fail('missing or oversized text.')
  }
  const timeout = (v: unknown, max: number): void => {
    if (v !== undefined && (typeof v !== 'number' || !Number.isInteger(v) || v < 100 || v > max)) fail('timeout is out of range.')
  }
  const target = (v: Record<string, unknown>, required: boolean): void => {
    if (v.selector !== undefined) string(v.selector, 512)
    if (v.targetRef !== undefined && (typeof v.targetRef !== 'string' || !/^[a-f0-9]{32}-t\d{1,3}$/.test(v.targetRef))) fail('invalid target reference.')
    if (v.selector !== undefined && v.targetRef !== undefined || required && v.selector === undefined && v.targetRef === undefined) fail('use exactly one selector or targetRef.')
    if (v.frame !== undefined && (typeof v.frame !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(v.frame))) fail('invalid frame ID.')
    if (v.text !== undefined) string(v.text, 2000)
  }
  const requestMatch = (v: Record<string, unknown>): void => {
    string(v.urlPattern, 2048)
    const url = new URL(parseSafeHttpUrl(String(v.urlPattern).replaceAll('*', 'wildcard')))
    if (url.search || url.hash || String(v.urlPattern).split('://')[1]?.split('/')[0]?.includes('*')) fail('request patterns need a literal origin and no query or fragment.')
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(String(v.method))) fail('unsupported request method.')
  }
  const region = (raw: unknown): void => {
    const area = object(raw); fields(area, ['x', 'y', 'width', 'height'])
    if (![area.x, area.y].every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 20000)
      || ![area.width, area.height].every(value => typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= 20000)) fail('region needs x and y within 0–19999 and width and height within 1–20000 CSS pixels.')
  }
  const imageOptions = (v: Record<string, unknown>): void => {
    if (v.ignore !== undefined) {
      if (!Array.isArray(v.ignore) || v.ignore.length < 1 || v.ignore.length > 20) fail('use 1–20 ignore rectangles.')
      for (const raw of v.ignore as unknown[]) {
        const rect = object(raw); fields(rect, ['x', 'y', 'width', 'height'])
        if (![rect.x, rect.y].every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 20000)
          || ![rect.width, rect.height].every(value => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 20000)) fail('ignore rectangles need x and y within 0–19999 and width and height within 0–20000 CSS pixels.')
      }
    }
    if (v.imageTolerance !== undefined) {
      const tolerance = object(v.imageTolerance); fields(tolerance, ['channel', 'maxDiffRatio'])
      if (tolerance.channel !== undefined && (typeof tolerance.channel !== 'number' || !Number.isInteger(tolerance.channel) || tolerance.channel < 0 || tolerance.channel > 255)) fail('imageTolerance.channel must be an integer within 0–255.')
      if (tolerance.maxDiffRatio !== undefined && (typeof tolerance.maxDiffRatio !== 'number' || !Number.isFinite(tolerance.maxDiffRatio) || tolerance.maxDiffRatio < 0 || tolerance.maxDiffRatio > 1)) fail('imageTolerance.maxDiffRatio must be within 0–1.')
    }
  }
  const captures = new Set<string>()
  const viewport = (raw: unknown): void => {
    const v = object(raw); fields(v, ['width', 'height', 'dpr'])
    const { width, height, dpr } = v
    if (typeof width !== 'number' || typeof height !== 'number' || typeof dpr !== 'number'
      || !Number.isInteger(width) || !Number.isInteger(height) || width < 64 || height < 64 || width > 1600 || height > 1600
      || !Number.isFinite(dpr) || dpr < 0.5 || dpr > 3) return fail('viewport needs integer CSS dimensions 64–1600 and DPR 0.5–3.')
    const pixelWidth = Math.round(width * dpr), pixelHeight = Math.round(height * dpr)
    // Recover the DPR from whole pixels. Multiplication alone can round 400 × 1.1 just above 440.
    if (pixelWidth / width !== dpr || pixelHeight / height !== dpr
      || pixelWidth > 1600 || pixelHeight > 3200 || pixelWidth * pixelHeight > 4_000_000) fail('viewport needs integral bitmap dimensions at most 1600×3200 and four million pixels.')
  }
  const attribute = (v: unknown): void => {
    if (typeof v !== 'string' || !/^(data-[a-z0-9][a-z0-9-]{0,63}|aria-[a-z-]{1,64}|role|title|class)$/.test(v)) fail('use a public data-*, aria-*, role, title or class attribute.')
  }
  const conditionFields = ['selector', 'targetRef', 'text', 'frame', 'condition', 'attribute', 'expected', 'tolerance', 'stableMs', 'level', 'request', 'region', 'ignore', 'imageTolerance', 'commit', 'since']
  /** `index` is the step's 0-based position: a frameCommitted or popupOpened `since` must name an earlier step. `place` is
   * where the condition stands: alone on a waitFor/assert, in `any`, in `all` (or reload readiness), or as a measure end. */
  const condition = (v: Record<string, unknown>, index: number, place: 'single' | 'any' | 'all' | 'measure' = 'single'): void => {
    if (!['visible', 'hidden', 'enabled', 'text', 'count', 'checked', 'value', 'numericValue', 'attribute', 'imageLoaded', 'canvasPainted', 'url', 'requestComplete', 'stable', 'consoleMessage', 'visualStable', 'frameCommitted', 'popupOpened'].includes(String(v.condition))) fail('unsupported condition.')
    const pageWide = ['url', 'requestComplete', 'consoleMessage', 'frameCommitted', 'popupOpened'].includes(String(v.condition))
    if (v.condition === 'popupOpened') {
      // A popup can end the run by being selected, so it is a branch of its own: alone or one of `any`.
      if (place !== 'single' && place !== 'any') fail('popupOpened is a waitFor or assert condition, alone or in any; not in all, reload readiness or a measure end.')
      if (conditionFields.some(key => !['condition', 'expected', 'since'].includes(key) && v[key] !== undefined)) fail('popupOpened takes only expected and since.')
      if (v.expected !== undefined) {
        string(v.expected, 2048)
        const glob = String(v.expected)
        if (!/^https?:\/\/[^/?#\s]+(\/[^?#\s]*)?$/.test(glob)) fail('popupOpened expected is an http(s) origin and path glob with no query, fragment or spaces.')
      }
      if (v.since !== undefined && (typeof v.since !== 'number' || !Number.isInteger(v.since) || v.since < 1 || v.since > index)) fail('popupOpened since must name an earlier step.')
      return
    }
    if (v.since !== undefined) fail('since requires the popupOpened condition.')
    if (v.condition === 'visualStable') {
      if (place === 'any') fail('visualStable cannot be one of any: its captures cannot run beside other probes.')
      // The pixels of one top-frame element or of a viewport region, captured the way test screenshots are.
      if (v.frame !== undefined) fail('visualStable reads the top frame; it takes no frame.')
      if (v.region !== undefined) { region(v.region); if (v.selector !== undefined || v.targetRef !== undefined || v.text !== undefined) fail('use a region or a target, not both.') }
      else target(v, true)
      imageOptions(v)
      if (v.stableMs !== undefined && (typeof v.stableMs !== 'number' || !Number.isInteger(v.stableMs) || v.stableMs < 100 || v.stableMs > 10000)) fail('visualStable stableMs must be within 100–10000 milliseconds.')
      if (v.expected !== undefined || v.tolerance !== undefined) fail('visualStable takes imageTolerance, not expected or tolerance.')
      return
    }
    if (v.region !== undefined || v.ignore !== undefined || v.imageTolerance !== undefined) fail('region, ignore and imageTolerance are for visualStable.')
    target(v, !pageWide)
    if (pageWide && [v.selector, v.targetRef, v.text, v.frame].some(x => x !== undefined)) fail('this condition takes no target.')
    if (v.level !== undefined && (v.condition !== 'consoleMessage' || !CONSOLE_LEVELS.includes(v.level as ConsoleLevel))) fail('level requires the consoleMessage condition and one of debug, info, warning, error.')
    if (v.condition === 'requestComplete') {
      const request = object(v.request); fields(request, ['urlPattern', 'method', 'state', 'status', 'minCount']); requestMatch(request)
      if (request.minCount !== undefined && (typeof request.minCount !== 'number' || !Number.isInteger(request.minCount) || request.minCount < 1 || request.minCount > 1000)) fail('request minCount must be an integer within 1–1000.')
      if (!['finished', 'failed'].includes(String(request.state))) fail('request state must be finished or failed.')
      if (request.status !== undefined && (typeof request.status !== 'number' || !Number.isInteger(request.status) || request.status < 100 || request.status > 599)) fail('invalid request status.')
    } else if (v.request !== undefined) fail('request requires requestComplete.')
    if (v.condition === 'frameCommitted') {
      // Timing a commit needs its arrival relative to the start, which a polled wait does not have.
      if (place === 'measure') fail('frameCommitted is a waitFor or assert condition, not a measure end.')
      const commit = object(v.commit); fields(commit, ['viewport', 'epoch', 'frame', 'since'])
      if (!frameAlias(commit.viewport) || !frameAlias(commit.epoch)) fail('commit viewport and epoch must be 1–64 letters, digits, underscores or hyphens; use fixture aliases.')
      if (typeof commit.frame !== 'number' || !Number.isInteger(commit.frame) || commit.frame < 0 || commit.frame > 10_000_000) fail('commit frame must be an integer within 0–10,000,000.')
      if (commit.since !== undefined && (typeof commit.since !== 'number' || !Number.isInteger(commit.since) || commit.since < 1 || commit.since > index)) fail('commit since must name an earlier step.')
    } else if (v.commit !== undefined) fail('commit requires the frameCommitted condition.')
    if (v.condition === 'attribute') attribute(v.attribute)
    else if (v.attribute !== undefined) fail('attribute requires the attribute condition.')
    let reference: Record<string, unknown> | undefined
    if (v.expected !== null && typeof v.expected === 'object') {
      if (!['attribute', 'numericValue'].includes(String(v.condition))) fail('value references require attribute or numericValue.')
      reference = object(v.expected); fields(reference, ['captured', 'selector', 'targetRef', 'attribute', 'op', 'numeric'])
      if (reference.captured !== undefined) {
        if (typeof reference.captured !== 'string' || !captures.has(reference.captured)) fail('captured must name an earlier capture.')
        if ([reference.selector, reference.targetRef, reference.attribute].some(x => x !== undefined)) fail('use a captured value or a live attribute, not both.')
      } else { target(reference, true); attribute(reference.attribute) }
      if (reference.op !== undefined && !['equal', 'changed', 'greater', 'less', 'within'].includes(String(reference.op))) fail('unsupported comparison operator.')
      if (reference.numeric !== undefined && typeof reference.numeric !== 'boolean') fail('numeric must be boolean.')
      if (reference.numeric === false && (v.condition === 'numericValue' || ['greater', 'less', 'within'].includes(String(reference.op)))) fail('this comparison requires numeric mode.')
    }
    const numeric = v.condition === 'numericValue' || v.condition === 'attribute' && (typeof v.expected === 'number' || reference?.numeric === true || ['greater', 'less', 'within'].includes(String(reference?.op)))
    if (v.tolerance !== undefined && (!(numeric || v.condition === 'stable') || reference?.op === 'greater' || reference?.op === 'less' || typeof v.tolerance !== 'number' || !Number.isFinite(v.tolerance) || v.tolerance < 0
      || v.tolerance > (v.condition === 'stable' ? 50 : 1e12))) fail(v.condition === 'stable' ? 'stable tolerance must be within 0–50 CSS pixels.' : 'invalid numeric tolerance.')
    if (v.stableMs !== undefined && (v.condition !== 'stable' || typeof v.stableMs !== 'number' || !Number.isInteger(v.stableMs) || v.stableMs < 100 || v.stableMs > 5000)) fail('stableMs requires the stable condition and must be within 100–5000 milliseconds.')
    if (reference) { /* Validated above; the document resolves the operand. */ }
    else if (numeric) {
      if (typeof v.expected !== 'number' || !Number.isFinite(v.expected) || Math.abs(v.expected) > 1e12) fail('invalid expected number.')
    } else if (['text', 'url', 'value', 'attribute', 'consoleMessage'].includes(String(v.condition))) string(v.expected, 2000, ['value', 'attribute'].includes(String(v.condition)))
    else if (v.condition === 'count') {
      if (typeof v.expected !== 'number' || !Number.isInteger(v.expected) || v.expected < 0 || v.expected > 10000) fail('invalid expected count.')
    } else if (v.condition === 'checked') { if (typeof v.expected !== 'boolean') fail('expected must be boolean.') }
    else if (v.expected !== undefined) fail('this condition takes no expected value.')
  }
  const plan = object(structuredClone(value))
  fields(plan, ['description', 'expected', 'steps', 'timeoutMs', 'allowNetworkFailures', 'networkFailures', 'networkConditions', 'failOnConsoleError', 'consoleErrorIgnore', 'viewport'])
  if (plan.viewport !== undefined) viewport(plan.viewport)
  if (plan.failOnConsoleError !== undefined && typeof plan.failOnConsoleError !== 'boolean') fail('failOnConsoleError must be boolean.')
  if (plan.consoleErrorIgnore !== undefined) {
    if (plan.failOnConsoleError !== true) fail('consoleErrorIgnore requires failOnConsoleError: true.')
    if (!Array.isArray(plan.consoleErrorIgnore) || plan.consoleErrorIgnore.length < 1 || plan.consoleErrorIgnore.length > 20) fail('use 1–20 console error ignore patterns.')
    for (const pattern of plan.consoleErrorIgnore as unknown[]) string(pattern, 500)
  }
  string(plan.description, 4000); string(plan.expected, 4000); timeout(plan.timeoutMs, 300000)
  if (plan.allowNetworkFailures !== undefined && typeof plan.allowNetworkFailures !== 'boolean') fail('allowNetworkFailures must be boolean.')
  if (plan.networkFailures !== undefined) {
    if (plan.allowNetworkFailures !== true) fail('network failure simulation requires explicit allowNetworkFailures: true.')
    if (!Array.isArray(plan.networkFailures) || plan.networkFailures.length < 1 || plan.networkFailures.length > 8) fail('use 1–8 failure rules.')
    for (const raw of plan.networkFailures as unknown[]) {
      const rule = object(raw); fields(rule, ['urlPattern', 'method', 'failure', 'status', 'delayMs', 'maxRequests', 'durationMs']); requestMatch(rule)
      if (!['transport', 'http', 'delay'].includes(String(rule.failure))) fail('unsupported network failure.')
      if (rule.failure === 'http' ? typeof rule.status !== 'number' || !Number.isInteger(rule.status) || rule.status < 400 || rule.status > 599 : rule.status !== undefined) fail('HTTP failures require status 400–599; transport failures and delays take no status.')
      if (rule.failure === 'delay' ? typeof rule.delayMs !== 'number' || !Number.isInteger(rule.delayMs) || rule.delayMs < 100 || rule.delayMs > 30000 : rule.delayMs !== undefined) fail('delay rules require delayMs within 100–30000; other failures take no delayMs.')
      // A series of frames can be hundreds of requests; failing that many is never needed.
      const most = rule.failure === 'delay' ? 200 : 20
      if (typeof rule.maxRequests !== 'number' || !Number.isInteger(rule.maxRequests) || rule.maxRequests < 1 || rule.maxRequests > most) fail(`${rule.failure === 'delay' ? 'delay' : 'failure'} rules require maxRequests within 1–${most}.`)
      if (rule.durationMs === undefined) fail('failure rules require durationMs.')
      timeout(rule.durationMs, 60000)
    }
  }
  if (plan.networkConditions !== undefined) {
    const conditions = object(plan.networkConditions); fields(conditions, ['latencyMs', 'downloadKbps', 'uploadKbps', 'offline'])
    if (!Object.keys(conditions).length) fail('networkConditions needs latencyMs, downloadKbps, uploadKbps or offline.')
    if (conditions.latencyMs !== undefined && (typeof conditions.latencyMs !== 'number' || !Number.isInteger(conditions.latencyMs) || conditions.latencyMs < 0 || conditions.latencyMs > 10000)) fail('latencyMs must be an integer within 0–10000.')
    for (const key of ['downloadKbps', 'uploadKbps']) {
      const value = conditions[key]
      if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < 16 || value > 1000000)) fail(`${key} must be an integer within 16–1000000 kilobits per second.`)
    }
    if (conditions.offline !== undefined && typeof conditions.offline !== 'boolean') fail('offline must be true or false.')
    if (conditions.offline === true && plan.allowNetworkFailures !== true) fail('an offline network requires explicit allowNetworkFailures: true.')
  }
  if (!Array.isArray(plan.steps) || plan.steps.length < 1 || plan.steps.length > 50) fail('use 1–50 steps.')
  let assertions = 0; let screenshots = 0; let canvases = 0; let imageAssertions = 0
  for (const [index, raw] of (plan.steps as unknown[]).entries()) {
    const step = object(raw)
    const pointer = ['selector', 'targetRef', 'inputSelector', 'inputRef', 'point', 'text', 'frame', 'modifiers']
    const regionFields = ['canvasRegion', 'regionBounds']
    const extra: Record<string, string[]> = {
      navigate: ['url', 'dialog', 'discoverAfter'], reload: ['all', 'timeoutMs', 'dialog'], discover: ['frame'], inspect: ['selector', 'targetRef', 'text', 'frame', 'canvasRegion'],
      capture: ['name', 'selector', 'targetRef', 'text', 'frame', 'attribute'],
      frameSequence: ['sequence'], resizeViewport: ['viewport'],
      networkSummary: ['networkMatch', 'minRequests', 'maxRequests', 'maxBytes', 'minCacheHits', 'maxFailures'],
      sampleMetrics: ['selector', 'targetRef', 'frame', 'samples', 'since'],
      assertMeasurement: ['selector', 'targetRef', 'frame', 'expected', 'tolerance', 'unit'],
      click: [...pointer, 'relativePoint', 'viewportPoint', 'button', 'dialog', 'onlyIf', 'discoverAfter', ...regionFields],
      doubleClick: [...pointer, 'relativePoint', 'viewportPoint', 'button', 'dialog', 'discoverAfter', ...regionFields],
      hover: [...pointer, 'discoverAfter', ...regionFields, ...(step.canvasRegion !== undefined ? ['relativePoint'] : [])],
      drag: [...pointer.filter(field => field !== 'point'), 'button', 'path', 'durationMs', 'discoverAfter', ...regionFields],
      dragTo: ['selector', 'targetRef', 'text', 'frame', 'point', 'relativePoint', 'modifiers', 'dropSelector', 'dropRef', 'dropText', 'dropPoint', 'dropRelativePoint', 'durationMs', 'dialog', 'discoverAfter'],
      fill: ['selector', 'targetRef', 'text', 'frame', 'value', 'dialog', 'discoverAfter'],
      select: ['selector', 'targetRef', 'text', 'frame', 'value', 'dialog', 'discoverAfter'],
      press: ['selector', 'targetRef', 'text', 'frame', 'key', 'modifiers', 'dialog', 'scope', 'discoverAfter'],
      scroll: ['selector', 'targetRef', 'text', 'frame', 'pixels', 'discoverAfter'],
      wheel: [...pointer, 'deltaX', 'deltaY', 'repeat', 'intervalMs', 'discoverAfter', ...regionFields, ...(step.canvasRegion !== undefined ? ['relativePoint'] : [])],
      waitFor: [...conditionFields, 'all', 'any', 'timeoutMs'], assert: [...conditionFields, 'all', 'any', 'timeoutMs'], screenshot: ['region', 'selector', 'targetRef', 'text'],
      compareScreenshot: ['region', 'selector', 'targetRef', 'text', 'baseline', 'baselineStep', 'baselineImage', 'ignore', 'imageTolerance'],
      captureCanvas: ['selector', 'targetRef', 'relativeRegion', 'onUnavailable'],
      compareCanvas: ['selector', 'targetRef', 'baselineStep', 'ignore', 'imageTolerance', 'normalizeSize', 'onUnavailable'],
      assertImage: ['region', 'selector', 'targetRef', 'text', 'checks'],
      measure: ['name', 'from', 'to', 'maxMs', 'timeoutMs', 'rateOf', 'windowMs', 'minPerSecond', 'maxPerSecond'],
      metrics: ['collectGarbage', 'since', 'maxHeapGrowthMb', 'maxNodeGrowth'],
    }
    if (typeof step.action !== 'string' || !extra[step.action]) fail('unsupported action.')
    fields(step, ['action', 'label', ...extra[String(step.action)]!])
    if (step.label === undefined) step.label = `${step.action} step ${index + 1}`
    string(step.label, 200)
    if (step.discoverAfter !== undefined && typeof step.discoverAfter !== 'boolean') fail('discoverAfter must be true or false.')
    if (step.onlyIf !== undefined) {
      if (step.onlyIf !== 'visible' && step.onlyIf !== 'unchecked') fail('onlyIf is visible or unchecked.')
      if (step.modifiers !== undefined || step.dialog !== undefined || step.button !== undefined) fail('a guarded click uses the left button without modifiers or a native dialog expectation.')
    }
    if (step.action === 'captureCanvas' || step.action === 'compareCanvas') {
      if (++canvases > MAX_CANVAS_CAPTURES) fail('use at most four canvas captures and comparisons together.')
      target(step, true)
      if (step.onUnavailable !== undefined && step.onUnavailable !== 'continue') fail('onUnavailable must be continue.')
      if (step.relativeRegion !== undefined) {
        const crop = object(step.relativeRegion); fields(crop, ['x', 'y', 'width', 'height'])
        const { x, y, width, height } = crop
        if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number'
          || ![x, y, width, height].every(Number.isFinite) || x < 0 || x >= 1 || y < 0 || y >= 1
          || width <= 0 || height <= 0 || x + width > 1 || y + height > 1) {
          fail('relativeRegion must be a positive rectangle contained within the canvas content-box fractions 0–1.')
        }
      }
      if (step.action === 'compareCanvas') {
        if (typeof step.baselineStep !== 'number' || !Number.isInteger(step.baselineStep) || step.baselineStep < 1 || step.baselineStep > index
          || (plan.steps as Record<string, unknown>[])[step.baselineStep - 1]?.action !== 'captureCanvas') fail('baselineStep must name an earlier captureCanvas step.')
        if (step.normalizeSize !== undefined && typeof step.normalizeSize !== 'boolean') fail('normalizeSize must be true or false.')
        imageOptions(step)
        assertions++
      }
    }
    if (step.action === 'assertImage') {
      if (++imageAssertions > MAX_IMAGE_ASSERTIONS) fail('use at most eight assertImage steps.')
      if (step.region !== undefined) {
        region(step.region)
        if (step.selector !== undefined || step.targetRef !== undefined || step.text !== undefined) fail('crop to a region or to a target, not both.')
      }
      if (step.text !== undefined && step.selector === undefined && step.targetRef === undefined) fail('assertImage text filters a selector or targetRef.')
      if (!Array.isArray(step.checks) || step.checks.length < 1 || step.checks.length > 20) fail('assertImage needs 1–20 checks.')
      const rgb = (raw: unknown): void => {
        if (!Array.isArray(raw) || raw.length !== 3 || !raw.every(c => typeof c === 'number' && Number.isInteger(c) && c >= 0 && c <= 255)) {
          fail('color must be an [r, g, b] array of integers within 0–255.')
        }
      }
      for (const rawCheck of step.checks as unknown[]) {
        const c = object(rawCheck)
        if (c.kind === 'color') {
          fields(c, ['kind', 'label', 'x', 'y', 'radius', 'color', 'tolerance'])
          if (c.label !== undefined) string(c.label, 120)
          if (![c.x, c.y].every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 20000)) {
            fail('color check coordinates must be finite CSS pixels within 0–19999.')
          }
          if (c.radius !== undefined && (typeof c.radius !== 'number' || !Number.isInteger(c.radius) || c.radius < 0 || c.radius > 20)) {
            fail('color check radius must be an integer within 0–20 device pixels.')
          }
          rgb(c.color)
          if (c.tolerance !== undefined && (typeof c.tolerance !== 'number' || !Number.isInteger(c.tolerance) || c.tolerance < 0 || c.tolerance > 255)) {
            fail('color check tolerance must be an integer within 0–255.')
          }
        } else if (c.kind === 'line') {
          fields(c, ['kind', 'label', 'orientation', 'color', 'colorTolerance', 'position', 'positionTolerance', 'span', 'minCoverage', 'minThickness', 'maxThickness', 'searchRadius'])
          if (c.label !== undefined) string(c.label, 120)
          if (c.orientation !== 'horizontal' && c.orientation !== 'vertical') fail('line check orientation must be horizontal or vertical.')
          rgb(c.color)
          if (c.colorTolerance !== undefined && (typeof c.colorTolerance !== 'number' || !Number.isInteger(c.colorTolerance) || c.colorTolerance < 0 || c.colorTolerance > 255)) {
            fail('line check colorTolerance must be an integer within 0–255.')
          }
          if (typeof c.position !== 'number' || !Number.isFinite(c.position) || c.position < 0 || c.position >= 20000) {
            fail('line check position must be a finite CSS pixel within 0–19999.')
          }
          if (c.positionTolerance !== undefined && (typeof c.positionTolerance !== 'number' || !Number.isFinite(c.positionTolerance) || c.positionTolerance < 0 || c.positionTolerance > 20000)) {
            fail('line check positionTolerance must be a finite number within 0–20000.')
          }
          if (c.span !== undefined) {
            if (!Array.isArray(c.span) || c.span.length !== 2 || !c.span.every(v => typeof v === 'number' && Number.isFinite(v))
              || c.span[0] < 0 || c.span[0] >= c.span[1] || c.span[1] > 1) {
              fail('line check span must be [start, end] fractions with 0 <= start < end <= 1.')
            }
          }
          if (c.minCoverage !== undefined && (typeof c.minCoverage !== 'number' || !Number.isFinite(c.minCoverage) || c.minCoverage <= 0 || c.minCoverage > 1)) {
            fail('line check minCoverage must be a finite fraction within (0, 1].')
          }
          for (const key of ['minThickness', 'maxThickness'] as const) {
            if (c[key] !== undefined && (typeof c[key] !== 'number' || !Number.isFinite(c[key]) || c[key] <= 0 || c[key] > 20000)) {
              fail(`line check ${key} must be a finite number within (0, 20000].`)
            }
          }
          if (typeof c.minThickness === 'number' && typeof c.maxThickness === 'number' && c.minThickness > c.maxThickness) {
            fail('line check minThickness cannot exceed maxThickness.')
          }
          if (c.searchRadius !== undefined && (typeof c.searchRadius !== 'number' || !Number.isFinite(c.searchRadius) || c.searchRadius < 0 || c.searchRadius > 20000)) {
            fail('line check searchRadius must be a finite number within 0–20000.')
          }
        } else if (c.kind === 'lineAngle' || c.kind === 'lineSpacing') {
          const common = ['kind', 'label', 'color', 'colorTolerance', 'minCoverage', 'maxThickness']
          const within = (value: unknown, min: number, max: number): value is number =>
            typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
          if (c.label !== undefined) string(c.label, 120)
          rgb(c.color)
          if (c.colorTolerance !== undefined && (!within(c.colorTolerance, 0, 255) || !Number.isInteger(c.colorTolerance))) {
            fail('guide colorTolerance must be an integer within 0–255.')
          }
          if (c.minCoverage !== undefined && (!within(c.minCoverage, 0, 1) || c.minCoverage === 0)) {
            fail('guide minCoverage must be a finite fraction within (0, 1].')
          }
          if (c.maxThickness !== undefined && (!within(c.maxThickness, 0, 20000) || c.maxThickness === 0)) {
            fail('guide maxThickness must be a finite number within (0, 20000] CSS px.')
          }
          if (c.kind === 'lineAngle') {
            fields(c, [...common, 'region', 'angle', 'angleTolerance'])
            region(c.region)
            if (!within(c.angle, 0, 180) || c.angle === 180 || !within(c.angleTolerance, 0, 45)) {
              fail('lineAngle needs angle within [0, 180) and angleTolerance within 0–45 degrees.')
            }
          } else {
            fields(c, [...common, 'regions', 'spacing', 'spacingTolerance', 'parallelTolerance'])
            const regions = c.regions
            if (!Array.isArray(regions) || regions.length !== 2) fail('lineSpacing needs two search regions.')
            for (const area of regions as unknown[]) region(area)
            if (!within(c.spacing, 0, 20000) || c.spacing === 0 || !within(c.spacingTolerance, 0, 20000)
              || !within(c.parallelTolerance, 0, 45)) {
              fail('lineSpacing needs positive spacing up to 20000 CSS px, spacingTolerance within 0–20000 CSS px, and parallelTolerance within 0–45 degrees.')
            }
          }
        } else {
          fail('assertImage check kind must be color, line, lineAngle or lineSpacing.')
        }
      }
      assertions++
    }
    if (step.action === 'resizeViewport') viewport(step.viewport)
    if (step.action === 'frameSequence') {
      const spec = object(step.sequence); fields(spec, ['viewport', 'epoch', 'since', 'minFrames', 'order', 'wrapAt', 'maxRepeats', 'maxSkipped', 'maxStallMs', 'maxLatencyMs'])
      if (!frameAlias(spec.viewport) || !frameAlias(spec.epoch)) fail('sequence viewport and epoch must be 1–64 letters, digits, underscores or hyphens; use fixture aliases.')
      if (typeof spec.since !== 'number' || !Number.isInteger(spec.since) || spec.since < 1 || spec.since > index) fail('sequence since must name an earlier step.')
      if (spec.order !== undefined && !['any', 'ascending', 'descending'].includes(String(spec.order))) fail('invalid sequence order.')
      for (const name of ['minFrames', 'wrapAt', 'maxRepeats', 'maxSkipped', 'maxStallMs', 'maxLatencyMs']) if (spec[name] !== undefined
        && (typeof spec[name] !== 'number' || !Number.isInteger(spec[name]) || Number(spec[name]) < (name === 'minFrames' ? 1 : 0) || Number(spec[name]) > 10_000_000)) fail('sequence limits must be bounded nonnegative integers; minFrames must be positive.')
      if ((spec.wrapAt !== undefined || spec.maxSkipped !== undefined) && !['ascending', 'descending'].includes(String(spec.order))) fail('wrapAt and maxSkipped need an explicit directional order.')
      assertions++
    }
    if (step.action === 'networkSummary') {
      const match = object(step.networkMatch); fields(match, ['urlPattern', 'method']); requestMatch(match)
      for (const key of ['minRequests', 'maxRequests', 'maxBytes', 'minCacheHits', 'maxFailures']) if (step[key] !== undefined) {
        if (typeof step[key] !== 'number' || !Number.isSafeInteger(step[key]) || Number(step[key]) < 0 || Number(step[key]) > 1e12) fail('network limits must be bounded nonnegative integers.')
      }
      if (['minRequests', 'maxRequests', 'maxBytes', 'minCacheHits', 'maxFailures'].some(key => step[key] !== undefined)) assertions++
    }
    if (step.action === 'assertMeasurement') {
      target(step, true)
      if (!['mm', 'mm2', 'deg', 'HU'].includes(String(step.unit)) || typeof step.expected !== 'number' || !Number.isFinite(step.expected) || Math.abs(step.expected) > 1e12
        || step.tolerance !== undefined && (typeof step.tolerance !== 'number' || !Number.isFinite(step.tolerance) || step.tolerance < 0 || step.tolerance > 1e12)) fail('measurement needs an expected number, canonical unit and optional nonnegative tolerance.')
      assertions++
    }
    if (step.action === 'sampleMetrics') {
      target(step, true)
      if (!Array.isArray(step.samples) || step.samples.length < 1 || step.samples.length > 10) fail('sampleMetrics needs 1–10 public numeric attributes.')
      const names = new Set<string>()
      for (const raw of step.samples as unknown[]) {
        const sample = object(raw); fields(sample, ['name', 'attribute', 'unit', 'max', 'maxGrowth']); attribute(sample.attribute)
        if (!frameAlias(sample.name) || names.has(sample.name)) fail('metric names must be unique bounded aliases.')
        names.add(sample.name as string); string(sample.unit, 32)
        for (const key of ['max', 'maxGrowth']) if (sample[key] !== undefined && (typeof sample[key] !== 'number' || !Number.isFinite(sample[key]) || Number(sample[key]) < 0 || Number(sample[key]) > 1e12)) fail('metric limits must be finite numbers within 0–1e12.')
        if (sample.maxGrowth !== undefined && step.since === undefined) fail('metric growth needs an earlier sampleMetrics step.')
      }
      if (step.since !== undefined) {
        const earlier = (plan.steps as Record<string, unknown>[])[Number(step.since) - 1]
        if (typeof step.since !== 'number' || !Number.isInteger(step.since) || step.since < 1 || step.since > index || earlier?.action !== 'sampleMetrics') fail('sampleMetrics since must name an earlier sampleMetrics step.')
      }
      if ((step.samples as Record<string, unknown>[]).some(sample => sample.max !== undefined || sample.maxGrowth !== undefined)) assertions++
    }
    if (step.action === 'capture') {
      target(step, true); attribute(step.attribute)
      if (typeof step.name !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(step.name)) fail('capture name must be 1–64 letters, digits, underscores or hyphens, starting with a letter.')
      if (captures.has(step.name as string)) fail('capture names must be unique.')
      if (captures.size >= 20) fail('use at most 20 captures.')
      captures.add(step.name as string)
    }
    if (step.scope !== undefined) {
      if (step.action !== 'press' || step.scope !== 'page') fail('scope "page" is only for press.')
      if ([step.selector, step.targetRef, step.text, step.frame].some(x => x !== undefined)) fail('a page-level press takes no target, text or frame.')
    }
    target(step, ['click', 'doubleClick', 'hover', 'drag', 'dragTo', 'fill', 'select', 'wheel', 'inspect'].includes(String(step.action)) || step.action === 'press' && step.scope === undefined)
    if (step.inputSelector !== undefined) string(step.inputSelector, 512)
    if (step.inputRef !== undefined) target({ targetRef: step.inputRef }, true)
    if (step.inputSelector !== undefined && step.inputRef !== undefined) fail('use one inputSelector or inputRef.')
    const point = (raw: unknown): void => {
      const p = object(raw); fields(p, ['x', 'y'])
      if (![p.x, p.y].every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 20000)) fail('coordinates must be finite CSS pixels within 0–19999.')
    }
    const fractionPoint = (raw: unknown, field: string): void => {
      const p = object(raw); fields(p, ['x', 'y'])
      if (![p.x, p.y].every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 1)) {
        fail(`${field} needs finite x and y fractions from 0 up to, but excluding, 1.`)
      }
    }
    if (step.point !== undefined) point(step.point)
    if (step.viewportPoint !== undefined) {
      if (step.point !== undefined) fail('use one point or viewportPoint.')
      fractionPoint(step.viewportPoint, 'viewportPoint')
    }
    if (step.relativePoint !== undefined) {
      if (step.point !== undefined || step.viewportPoint !== undefined) fail('relativePoint cannot be combined with point or viewportPoint.')
      fractionPoint(step.relativePoint, 'relativePoint')
    }
    if (step.action !== 'drag' && (step.inputSelector !== undefined || step.inputRef !== undefined)
      && step.point === undefined && step.viewportPoint === undefined && step.relativePoint === undefined) fail('pointer input surface requires a point.')
    if (step.canvasRegion !== undefined) {
      if (typeof step.canvasRegion !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(step.canvasRegion)) fail('canvasRegion must be 1–64 letters, digits, underscores or hyphens.')
      if (step.selector === undefined && step.targetRef === undefined) fail('canvasRegion needs a selector or targetRef for the canvas.')
      for (const field of ['point', 'viewportPoint', 'inputSelector', 'inputRef', 'text', 'frame', 'onlyIf']) {
        if (step[field] !== undefined) fail(`canvasRegion cannot be combined with ${field}: the canvas in the top frame is the input surface.`)
      }
    }
    if (step.regionBounds !== undefined) {
      if (step.canvasRegion === undefined) fail('regionBounds requires canvasRegion.')
      const bounds = object(step.regionBounds); fields(bounds, ['x', 'y', 'width', 'height', 'tolerance'])
      if (![bounds.x, bounds.y, bounds.width, bounds.height].every(value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) < 100000)
        || Number(bounds.width) <= 0 || Number(bounds.height) <= 0) fail('regionBounds needs finite CSS-pixel x, y and a positive width and height.')
      if (bounds.tolerance !== undefined && (typeof bounds.tolerance !== 'number' || !Number.isFinite(bounds.tolerance) || bounds.tolerance < 0 || bounds.tolerance > 50)) fail('regionBounds tolerance must be within 0–50 CSS pixels.')
    }
    if (step.modifiers !== undefined && (!Array.isArray(step.modifiers) || step.modifiers.length > 4 || new Set(step.modifiers).size !== step.modifiers.length || step.modifiers.some(m => !['Alt', 'Control', 'Meta', 'Shift'].includes(String(m))))) fail('invalid modifiers.')
    if (step.button !== undefined && !['left', 'middle', 'right'].includes(String(step.button))) fail('unsupported pointer button.')
    if (step.dialog !== undefined) {
      const dialog = object(step.dialog); fields(dialog, ['accept', 'message'])
      if (typeof dialog.accept !== 'boolean') fail('dialog.accept must be true or false.')
      if (dialog.message !== undefined) string(dialog.message, 500)
    }
    if (step.action === 'navigate') { string(step.url, 8192); parseSafeHttpUrl(step.url as string) }
    if (step.action === 'drag') {
      if (!Array.isArray(step.path) || step.path.length < 2 || step.path.length > 100) fail('drag requires 2–100 path points.')
      for (const [pathIndex, rawPoint] of (step.path as unknown[]).entries()) {
        // A region drag starts inside the region and may then move left or up from it, within the canvas.
        if (step.canvasRegion === undefined || pathIndex === 0) { point(rawPoint); continue }
        const p = object(rawPoint); fields(p, ['x', 'y'])
        if (![p.x, p.y].every(value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) < 20000)) fail('region drag points after the first must be finite CSS pixels within ±19999 of the region.')
      }
    }
    if (step.action === 'dragTo') {
      if (step.dropSelector !== undefined) string(step.dropSelector, 512)
      if (step.dropRef !== undefined && (typeof step.dropRef !== 'string' || !/^[a-f0-9]{32}-t\d{1,3}$/.test(step.dropRef))) fail('invalid drop target reference.')
      if ((step.dropSelector === undefined) === (step.dropRef === undefined)) fail('dragTo needs exactly one dropSelector or dropRef.')
      if (step.dropText !== undefined) string(step.dropText, 2000)
      if (step.dropPoint !== undefined) point(step.dropPoint)
      if (step.dropRelativePoint !== undefined) {
        if (step.dropPoint !== undefined) fail('use one dropPoint or dropRelativePoint.')
        fractionPoint(step.dropRelativePoint, 'dropRelativePoint')
      }
    }
    if ((step.action === 'drag' || step.action === 'dragTo') && step.durationMs !== undefined && (typeof step.durationMs !== 'number' || !Number.isInteger(step.durationMs) || step.durationMs < 100 || step.durationMs > 5000)) fail('drag duration must be within 100–5000 milliseconds.')
    if (step.action === 'fill' || step.action === 'select') string(step.value, 8192, true)
    if (step.action === 'press') {
      if (typeof step.key !== 'string' || !TEST_KEYS.includes(step.key as typeof TEST_KEYS[number]) && !TEST_CHARACTER_KEY.test(step.key)) fail('unsupported key.')
      const modifiers = (step.modifiers ?? []) as string[]
      if ((modifiers.includes('Control') || modifiers.includes('Meta')) && RESERVED_CHORDS.includes(String(step.key) as typeof RESERVED_CHORDS[number])) fail('this chord is a browser shortcut (close, new tab, find, reload, DevTools or zoom); use the matching test action instead.')
    }
    if (step.action === 'wheel') {
      for (const delta of [step.deltaX, step.deltaY]) if (delta !== undefined && (typeof delta !== 'number' || !Number.isInteger(delta) || Math.abs(delta) > 1000)) fail('wheel deltas must be integers within ±1000 CSS pixels.')
      if (!step.deltaX && !step.deltaY) fail('wheel needs a nonzero deltaX or deltaY.')
      if (step.repeat !== undefined && (typeof step.repeat !== 'number' || !Number.isInteger(step.repeat) || step.repeat < 1 || step.repeat > 20)) fail('wheel repeat must be within 1–20 events.')
      if (step.intervalMs !== undefined && (typeof step.intervalMs !== 'number' || !Number.isInteger(step.intervalMs) || step.intervalMs < 0 || step.intervalMs > 1000)) fail('wheel intervalMs must be within 0–1000 milliseconds.')
    }
    if (step.action === 'scroll' && (typeof step.pixels !== 'number' || !Number.isInteger(step.pixels) || Math.abs(step.pixels) > 2000)) fail('scroll must be within 2000 pixels.')
    if ((step.action === 'screenshot' || step.action === 'compareScreenshot') && ++screenshots > MAX_TEST_IMAGES) fail('use at most five screenshots and comparisons together.')
    if (step.action === 'measure') {
      string(step.name, 100)
      const glob = (raw: Record<string, unknown>): void => {
        string(raw.consoleMessage, 2000)
        if (raw.level !== undefined && !CONSOLE_LEVELS.includes(raw.level as ConsoleLevel)) fail('level must be one of debug, info, warning, error.')
      }
      if (step.rateOf !== undefined) {
        if (step.from !== undefined || step.to !== undefined || step.maxMs !== undefined || step.timeoutMs !== undefined) fail('a rate measure takes rateOf, windowMs and its limits only.')
        const rate = object(step.rateOf); fields(rate, ['consoleMessage', 'level']); glob(rate)
        if (typeof step.windowMs !== 'number' || !Number.isInteger(step.windowMs) || step.windowMs < 100 || step.windowMs > 30000) fail('windowMs must be an integer within 100–30000.')
        for (const limit of [step.minPerSecond, step.maxPerSecond]) if (limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0 || limit > 100000)) fail('rate limits must be within 0–100000 per second.')
        if (step.minPerSecond !== undefined || step.maxPerSecond !== undefined) assertions++
      } else {
        if (step.windowMs !== undefined || step.minPerSecond !== undefined || step.maxPerSecond !== undefined) fail('windowMs and rate limits are for rateOf.')
        const from = object(step.from); fields(from, ['step', 'at', 'consoleMessage', 'level'])
        if ((from.step === undefined) === (from.consoleMessage === undefined)) fail('from needs exactly one earlier step or consoleMessage.')
        if (from.step !== undefined) {
          if (typeof from.step !== 'number' || !Number.isInteger(from.step) || from.step < 1 || from.step > index) fail('from.step must name an earlier step by its 1-based number.')
          if (from.at !== undefined && from.at !== 'start' && from.at !== 'end') fail('from.at is start or end.')
          if (from.level !== undefined) fail('level is for a consoleMessage start.')
        } else { glob(from); if (from.at !== undefined) fail('at is for a step start.') }
        const to = object(step.to); fields(to, conditionFields); condition(to, index, 'measure')
        timeout(step.timeoutMs, 60000)
        if (step.maxMs !== undefined) {
          if (typeof step.maxMs !== 'number' || !Number.isInteger(step.maxMs) || step.maxMs < 1 || step.maxMs > 600000) fail('maxMs must be an integer within 1–600000.')
          assertions++
        }
      }
    }
    if (step.action === 'metrics') {
      if (step.collectGarbage !== undefined && typeof step.collectGarbage !== 'boolean') fail('collectGarbage must be true or false.')
      if (step.since !== undefined) {
        const earlier = (plan.steps as Record<string, unknown>[])[Number(step.since) - 1]
        if (typeof step.since !== 'number' || !Number.isInteger(step.since) || step.since < 1 || step.since > index || earlier?.action !== 'metrics') fail('since must name an earlier metrics step by its 1-based number.')
      }
      if (step.maxHeapGrowthMb !== undefined && (typeof step.maxHeapGrowthMb !== 'number' || !Number.isFinite(step.maxHeapGrowthMb) || step.maxHeapGrowthMb < 0 || step.maxHeapGrowthMb > 100000)) fail('maxHeapGrowthMb must be within 0–100000.')
      if (step.maxNodeGrowth !== undefined && (typeof step.maxNodeGrowth !== 'number' || !Number.isInteger(step.maxNodeGrowth) || step.maxNodeGrowth < 0 || step.maxNodeGrowth > 10000000)) fail('maxNodeGrowth must be an integer within 0–10000000.')
      if ((step.maxHeapGrowthMb !== undefined || step.maxNodeGrowth !== undefined)) { if (step.since === undefined) fail('growth limits need since, an earlier metrics step.'); assertions++ }
    }
    if (step.action === 'compareScreenshot') {
      if (step.baselineStep !== undefined) {
        if (step.baseline !== undefined || step.baselineImage !== undefined) fail('use baselineStep or a baseline file, not both.')
        const earlier = (plan.steps as Record<string, unknown>[])[Number(step.baselineStep) - 1]
        if (typeof step.baselineStep !== 'number' || !Number.isInteger(step.baselineStep) || step.baselineStep < 1 || step.baselineStep > index || !['screenshot', 'compareScreenshot'].includes(String(earlier?.action))) fail('baselineStep must name an earlier screenshot or comparison.')
      } else {
        validateBaselinePath(step.baseline, baselinePlatform)
        if (step.baselineImage === undefined) fail('the reference image was not attached. Run the plan with the session browser helper, which reads the baseline file.')
        if (typeof step.baselineImage !== 'string' || !step.baselineImage || step.baselineImage.length > MAX_BASELINE_BASE64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(step.baselineImage)) fail('the reference image must be a PNG of at most 2 MiB.')
      }
      imageOptions(step)
      assertions++
    }
    if (step.region !== undefined && (step.action === 'screenshot' || step.action === 'compareScreenshot')) {
      region(step.region)
      if (step.selector !== undefined || step.targetRef !== undefined || step.text !== undefined) fail('crop to a region or to a target, not both.')
    }
    if ((step.action === 'screenshot' || step.action === 'compareScreenshot') && step.text !== undefined && step.selector === undefined && step.targetRef === undefined) fail('screenshot text filters a selector or targetRef.')
    if (['waitFor', 'assert', 'reload'].includes(String(step.action))) {
      timeout(step.timeoutMs, 60000)
      if (step.all !== undefined && step.any !== undefined) fail('use all or any, not both.')
      if (step.all !== undefined) {
        if (conditionFields.some(key => step[key] !== undefined)) fail('all cannot be combined with a single condition.')
        if (!Array.isArray(step.all) || step.all.length < 1 || step.all.length > 10) fail('use 1–10 readiness conditions.')
        for (const rawCondition of step.all as unknown[]) { const c = object(rawCondition); fields(c, conditionFields); condition(c, index, 'all') }
      } else if (step.any !== undefined) {
        if (conditionFields.some(key => step[key] !== undefined)) fail('any cannot be combined with a single condition.')
        if (!Array.isArray(step.any) || step.any.length < 1 || step.any.length > 10) fail('use 1–10 alternative conditions.')
        for (const rawCondition of step.any as unknown[]) { const c = object(rawCondition); fields(c, conditionFields); condition(c, index, 'any') }
      } else if (step.action !== 'reload') condition(step, index)
      const stableWindow = Math.max(0, ...[step, ...(Array.isArray(step.all) ? step.all as Record<string, unknown>[] : []), ...(Array.isArray(step.any) ? step.any as Record<string, unknown>[] : [])]
        .filter(c => c.condition === 'stable' || c.condition === 'visualStable').map(c => Number(c.stableMs ?? (c.condition === 'visualStable' ? 750 : 500))))
      if (stableWindow && stableWindow >= Number(step.timeoutMs ?? (step.action === 'assert' ? 5000 : 30000))) fail('the stable window must be shorter than the step timeout.')
      if (step.action === 'assert') assertions++
    }
  }
  if (!assertions) fail('include at least one assertion of the expected result.')
  // Reference images are counted by their own limit, not the plan's.
  if (Buffer.byteLength(JSON.stringify(value, (key, field) => key === 'baselineImage' ? undefined : field)) > MAX_TEST_BYTES) fail('plan exceeds 128 KiB.')
  return plan as unknown as BrowserTestPlan
}
