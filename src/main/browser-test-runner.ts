import { CREDENTIAL_PATTERN_SOURCE } from './browser-read-credentials.js'
import { redactBrowserValue } from './browser-read-privacy.js'
import { randomUUID } from 'node:crypto'
import { testStopMessage, type BrowserTestPlan, type BrowserTestReport, type BrowserTestStep, type TestDelivery, type TestStepConsole, type TestStop } from './browser-test-plan.js'
import type { ConsoleErrorRecord } from './browser-test-console.js'

export interface TestObservation { passed: boolean; skipped?: boolean; delivery?: TestDelivery; reason?: string; detail?: string; data?: Record<string, unknown>; screenshot?: BrowserTestReport['screenshots'][number]
  /** Returned by canvas inspection only when its unavailability did not interrupt the run. */
  canvasUnavailable?: true
  /** Evidence images kept whether the step passes or fails, such as a comparison's capture and diff. */
  screenshots?: BrowserTestReport['screenshots'] }
/** The plan's fill and select values, longest first. */
/** Steps whose outcome is an assertion: assert, compareScreenshot, compareCanvas, assertImage, and measure or metrics steps with a limit. */
export function assertionStep(step: BrowserTestStep): boolean {
  return step.action === 'assert' || step.action === 'compareScreenshot' || step.action === 'compareCanvas'
    || step.action === 'assertImage' || step.action === 'frameSequence' || step.action === 'assertMeasurement'
    || step.action === 'networkSummary' && [step.minRequests, step.maxRequests, step.maxBytes, step.minCacheHits, step.maxFailures].some(value => value !== undefined)
    || step.action === 'sampleMetrics' && Boolean(step.samples?.some(sample => sample.max !== undefined || sample.maxGrowth !== undefined))
    || step.action === 'measure' && (step.maxMs !== undefined || step.minPerSecond !== undefined || step.maxPerSecond !== undefined)
    || step.action === 'metrics' && (step.maxHeapGrowthMb !== undefined || step.maxNodeGrowth !== undefined)
}
export type InspectionStatus = 'timed-out' | 'stale' | 'page-navigated' | 'unavailable'
export const INPUT_ACK_TIMEOUT = 'Browser input acknowledgement timed out.'
/**
 * Whether an error raised after a step's input was acknowledged is only an inspection result: a read that timed out, or found
 * the document, context or target replaced (`page-navigated` when the top document was replaced within its origin). Errors a
 * step raises as its own check are marked `contract` and are never inspection results.
 */
export function inspectionStatus(error: unknown, navigated: boolean): Exclude<InspectionStatus, 'unavailable'> | null {
  if (!(error instanceof Error) || (error as { contract?: boolean }).contract || error.message === INPUT_ACK_TIMEOUT) return null
  if (navigated && /stale|replaced|document changed|unavailable|timed out|still loading|Execution context|Cannot find context/i.test(error.message)) return 'page-navigated'
  if (/^Browser inspection timed out/.test(error.message)) return 'timed-out'
  if (/^(Control or snapshot is stale or unavailable|Target was replaced during the action|Target document changed during the action|Frame is unavailable in the selected page|Page is still loading)/.test(error.message)) return 'stale'
  return null
}
/** Guaranteed non-null inspection status for a non-stop, non-dialog follow-up discovery failure. */
export function discoverAfterInspectionStatus(error: unknown, navigated: boolean): InspectionStatus {
  const known = inspectionStatus(error, navigated)
  if (known) return known
  const message = error instanceof Error ? error.message : ''
  if (navigated) return 'page-navigated'
  if (/timed out|expired/i.test(message)) return 'timed-out'
  if (/stale|replaced|document changed|Execution context|Cannot find context|Frame is unavailable|destroyed/i.test(message)) return 'stale'
  return 'unavailable'
}
/** A waitFor or assert that can match a popup: its own condition, or one of its alternatives. */
export function popupStep(step: BrowserTestStep): boolean {
  return (step.action === 'waitFor' || step.action === 'assert') && (step.condition === 'popupOpened' || Boolean(step.any?.some(condition => condition.condition === 'popupOpened')))
}
/** Steps that only read the page: they never deliver input. */
export const OBSERVATION_ACTIONS: readonly string[] = ['discover', 'inspect', 'capture', 'captureCanvas', 'screenshot', 'waitFor', 'measure', 'metrics', 'networkSummary', 'sampleMetrics']
interface RedactionIndex {
  readonly shortTerms: readonly string[]
  readonly byHead4: ReadonlyMap<string, readonly string[]>
}
const preexpandedIndex = new WeakMap<readonly string[], RedactionIndex>()
const URL_QUERY_DUMMY = 'https://example.test/?q='
const JSON_ESCAPABLE = /[\\"\u0000-\u001f\uD800-\uDFFF]/

function percentHex(byte: number): string {
  return `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
}

function whatwgSpecialQueryEncode(value: string): string {
  const bytes = Buffer.from(value, 'utf8')
  let out = ''
  for (const byte of bytes) {
    if (byte <= 0x20 || byte >= 0x7f || byte === 0x22 || byte === 0x23 || byte === 0x27 || byte === 0x3c || byte === 0x3e) {
      out += percentHex(byte)
    } else {
      out += String.fromCharCode(byte)
    }
  }
  return out
}

function whatwgPathEncode(value: string): string {
  const bytes = Buffer.from(value, 'utf8')
  let out = ''
  for (const byte of bytes) {
    if (byte <= 0x20 || byte >= 0x7f || byte === 0x22 || byte === 0x23 || byte === 0x3c || byte === 0x3e
      || byte === 0x3f || byte === 0x5e || byte === 0x60 || byte === 0x7b || byte === 0x7d) {
      out += percentHex(byte)
    } else {
      out += String.fromCharCode(byte)
    }
  }
  return out
}

export function inputRedactionVariants(value: string): string[] {
  if (!value) return []
  if (!/[^A-Za-z0-9\-_.]/.test(value)) return [value]
  const variants = new Set<string>()
  const addVariant = (candidate: string): void => {
    if (!candidate) return
    variants.add(candidate)
    if (JSON_ESCAPABLE.test(candidate)) {
      const escaped = JSON.stringify(candidate).slice(1, -1)
      if (escaped) variants.add(escaped)
    }
  }
  const addPercent = (encoded: string): void => {
    if (!encoded) return
    addVariant(encoded)
    const lower = encoded.replace(/%[0-9A-F]{2}/g, match => match.toLowerCase())
    if (lower !== encoded) addVariant(lower)
  }
  const addForm = (raw: string): void => {
    const form = new URLSearchParams([['', raw]]).toString().slice(1)
    if (!form) return
    if (!/^\++$/.test(form)) addPercent(form)
    addPercent(form.replaceAll('+', '%20'))
  }
  const addPathVariants = (raw: string): void => {
    addPercent(whatwgPathEncode(raw))
    if (raw.includes('\\')) {
      const slashPath = raw.replaceAll('\\', '/')
      if (!/^\/+$/.test(slashPath)) addPercent(whatwgPathEncode(slashPath))
    }
  }
  const addVariantsFor = (raw: string): void => {
    if (!raw) return
    addVariant(raw)
    try {
      const comp = encodeURIComponent(raw)
      addPercent(comp)
      if (comp.includes("'")) addPercent(comp.replaceAll("'", '%27'))
      const compPlus = comp.replaceAll('%20', '+')
      if (!/^\++$/.test(compPlus)) {
        addPercent(compPlus)
        if (compPlus.includes("'")) addPercent(compPlus.replaceAll("'", '%27'))
      }
      addPercent(comp.replace(/[!'()*]/g, ch => percentHex(ch.charCodeAt(0))))
    } catch { /* lone UTF-16 surrogates */ }
    addForm(raw)
    try {
      const uri = encodeURI(raw)
      addPercent(uri)
      if (uri.includes("'")) addPercent(uri.replaceAll("'", '%27'))
      if (/[#?]/.test(uri)) addPercent(whatwgPathEncode(uri))
    } catch { /* lone UTF-16 surrogates */ }
    addPercent(whatwgSpecialQueryEncode(raw))
    addPathVariants(raw)
    // WHATWG URL setters strip ASCII tabs, CR, and LF before path/query encoding.
    const urlStripped = raw.replace(/[\t\r\n]/g, '')
    if (urlStripped !== raw && urlStripped.length >= Math.min(4, raw.length) && !/^\s+$/.test(urlStripped)) {
      addPathVariants(urlStripped)
      addPercent(whatwgSpecialQueryEncode(urlStripped))
      addForm(urlStripped)
    }
    const minLen = Math.min(4, raw.length)
    const addParsedQueryVariants = (queryText: string): string | null => {
      try {
        const parsedUrl = new URL(`${URL_QUERY_DUMMY}${queryText}`)
        const serialized = parsedUrl.href.slice(URL_QUERY_DUMMY.length)
        if (serialized.length >= minLen) addPercent(serialized)
        // When sanitizedUrl rewrites a sensitive sibling query parameter via searchParams.set(),
        // the browser reserializes all parsed query parameters as application/x-www-form-urlencoded
        // (treating raw `+` as space -> `+`, stripping tabs/newlines, etc.).
        const reserialized = new URLSearchParams(parsedUrl.search).toString().slice(2)
        if (reserialized.length >= minLen && !/^\++$/.test(reserialized) && reserialized.trim().length > 0) {
          if (parsedUrl.hash) {
            addPercent(`${reserialized}#[redacted]`)
            addPercent(`${reserialized.replaceAll('+', '%20')}#[redacted]`)
          } else {
            addPercent(reserialized)
            addPercent(reserialized.replaceAll('+', '%20'))
          }
        }
        return serialized
      } catch { return null }
    }
    const serialized = addParsedQueryVariants(raw)
    // Capture-time sanitizedText runs sanitizedUrl AFTER JSON.stringify has escaped backslashes
    // in a JSON-logged URL (e.g. `ACME\Alice%20Smith` -> `ACME\\Alice%20Smith`), so a sensitive
    // sibling query param reserializes both backslashes as `%5C%5C`.
    if (serialized && JSON_ESCAPABLE.test(serialized)) {
      const jsonSerialized = JSON.stringify(serialized).slice(1, -1)
      if (jsonSerialized && jsonSerialized !== serialized) addParsedQueryVariants(jsonSerialized)
    }
    if (JSON_ESCAPABLE.test(raw)) {
      const jsonRaw = JSON.stringify(raw).slice(1, -1)
      if (jsonRaw && jsonRaw !== raw && jsonRaw !== serialized) addParsedQueryVariants(jsonRaw)
    }
    // Capture-time URL sanitization rewrites `#...` to `#[redacted]`, which breaks a full match
    // and sits after the prefix so prefixAtEnd cannot see it. Match `<encodedBeforeHash>#[redacted]`.
    const hashIndex = raw.indexOf('#')
    if (hashIndex > 0) {
      const beforeHash = raw.slice(0, hashIndex)
      const minPrefix = Math.min(4, raw.length)
      const addHashBoundary = (encoded: string): void => {
        if (!encoded || !encoded.trim() || /^\++$/.test(encoded) || /^\/+$/.test(encoded)) return
        if (encoded.length >= minPrefix) addPercent(`${encoded}#[redacted]`)
      }
      const addHashPath = (text: string): void => {
        addHashBoundary(whatwgPathEncode(text))
        if (text.includes('\\')) {
          const slashBefore = text.replaceAll('\\', '/')
          if (!/^\/+$/.test(slashBefore)) addHashBoundary(whatwgPathEncode(slashBefore))
        }
      }
      addHashBoundary(beforeHash)
      addHashBoundary(whatwgSpecialQueryEncode(beforeHash))
      addHashPath(beforeHash)
      const strippedBefore = beforeHash.replace(/[\t\r\n]/g, '')
      if (strippedBefore !== beforeHash && strippedBefore.length >= minPrefix && !/^\s+$/.test(strippedBefore)) {
        addHashPath(strippedBefore)
        addHashBoundary(whatwgSpecialQueryEncode(strippedBefore))
      }
      try {
        const uriBefore = encodeURI(beforeHash)
        addHashBoundary(uriBefore)
        if (uriBefore.includes("'")) addHashBoundary(uriBefore.replaceAll("'", '%27'))
      } catch { /* lone UTF-16 surrogates */ }
      const formBefore = new URLSearchParams([['', beforeHash]]).toString().slice(1)
      if (formBefore) {
        addHashBoundary(formBefore)
        addHashBoundary(formBefore.replaceAll('+', '%20'))
      }
      try {
        const serializedBefore = new URL(`${URL_QUERY_DUMMY}${beforeHash}`).href.slice(URL_QUERY_DUMMY.length)
        addHashBoundary(serializedBefore)
      } catch { /* ignore invalid URL construction */ }
    }
  }
  addVariantsFor(value)
  const lf = value.replace(/\r\n?/g, '\n')
  if (lf !== value && !/^\s+$/.test(lf)) addVariantsFor(lf)
  const crlf = value.replace(/\r\n?|\n/g, '\r\n')
  if (crlf !== value) addForm(crlf)
  return [...variants]
}

export function expandRedactionInputs(inputs: readonly string[]): readonly string[] {
  const unique = new Set<string>()
  for (const input of inputs) {
    for (const variant of inputRedactionVariants(input)) unique.add(variant)
  }
  const expanded = Object.freeze([...unique].sort((a, b) => b.length - a.length))
  const shortTerms: string[] = []
  const byHead4 = new Map<string, string[]>()
  for (const term of expanded) {
    if (term.length < 4) {
      shortTerms.push(term)
    } else {
      const head4 = term.slice(0, 4)
      let bucket = byHead4.get(head4)
      if (!bucket) { bucket = []; byHead4.set(head4, bucket) }
      bucket.push(term)
    }
  }
  preexpandedIndex.set(expanded, { shortTerms, byHead4 })
  return expanded
}

export function testInputs(plan: BrowserTestPlan): string[] {
  return plan.steps.filter(step => step.action === 'fill' || step.action === 'select').map(step => step.value!).filter(Boolean).sort((a, b) => b.length - a.length)
}
function mergeOverlapping(ranges: Array<[number, number]>): Array<[number, number]> {
  if (ranges.length <= 1) return ranges
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  const merged: Array<[number, number]> = [ranges[0]!]
  for (let i = 1; i < ranges.length; i++) {
    const [start, end] = ranges[i]!
    const prev = merged[merged.length - 1]!
    if (start < prev[1]) {
      if (end > prev[1]) prev[1] = end
    } else {
      merged.push([start, end])
    }
  }
  return merged
}

/** Replaces every supplied input value (raw, URL/form-encoded, and JSON-escaped) in text, and the
 * longest start of one (4 characters or more) left at the end by an earlier cut, such as the capture
 * limit. Run it before any further cutting. */
export function redactInputs(text: string, inputs: readonly string[]): string {
  if (!text || inputs.length === 0) return text
  const index = preexpandedIndex.get(inputs) ?? preexpandedIndex.get(expandRedactionInputs(inputs))!
  // Compute full matches and trailing prefixes against the original text before mutating so a shorter
  // overlapping encoded match (e.g. "alice+smith") cannot mask a longer truncated prefix ("alice+smith@private").
  const ranges: Array<[number, number]> = []
  const lastEndByTerm = new Map<string, number>()
  const prefixCandidates: Array<{ term: string; firstHead: number }> = []

  for (const input of index.shortTerms) {
    let from = 0
    for (;;) {
      const idx = text.indexOf(input, from)
      if (idx < 0) break
      const end = idx + input.length
      ranges.push([idx, end])
      from = end
    }
  }

  for (const [head4, bucket] of index.byHead4) {
    const firstHead = text.indexOf(head4)
    if (firstHead < 0) continue
    for (const input of bucket) {
      let from = firstHead
      let matched = false
      for (;;) {
        const idx = text.indexOf(input, from)
        if (idx < 0) break
        const end = idx + input.length
        ranges.push([idx, end])
        from = end
        matched = true
      }
      if (matched) lastEndByTerm.set(input, from)
      if (input.length >= 5) prefixCandidates.push({ term: input, firstHead })
    }
  }

  const merged = mergeOverlapping(ranges)
  let longest = 0
  for (const { term: input, firstHead } of prefixCandidates) {
    const needed = Math.max(longest + 1, 4)
    const afterSelf = lastEndByTerm.get(input) ?? 0
    const startBound = Math.max(firstHead, afterSelf, text.length - (input.length - 1))
    const length = findTrailingPrefix(input, text, startBound, needed)
    if (length >= needed) longest = length
  }
  if (longest > 0) merged.push([text.length - longest, text.length])
  if (merged.length === 0) return text
  // Merge any recognized credential span on the original text that overlaps an input match so
  // replacing an input (e.g. `o+Z` inside a Basic token) never splits a credential and leaves its tail visible.
  const inputRanges = mergeOverlapping(merged)
  const credentialRegex = new RegExp(CREDENTIAL_PATTERN_SOURCE, 'gi')
  let match: RegExpExecArray | null
  while ((match = credentialRegex.exec(text))) {
    const cStart = match.index
    const cEnd = cStart + match[0].length
    if (cEnd === cStart) { credentialRegex.lastIndex++; continue }
    if (inputRanges.some(([start, end]) => cStart < end && start < cEnd)) {
      inputRanges.push([cStart, cEnd])
    }
  }
  const finalRanges = mergeOverlapping(inputRanges)
  let out = ''
  let cursor = 0
  for (const [start, end] of finalRanges) {
    out += `${text.slice(cursor, start)}[redacted]`
    cursor = end
  }
  return out + text.slice(cursor)
}

function matchesTail(input: string, text: string, pos: number, alreadyMatched: number): boolean {
  const len = text.length - pos
  if (len <= alreadyMatched) return true
  if (text.charCodeAt(text.length - 1) !== input.charCodeAt(len - 1)) return false
  if (text.charCodeAt(pos + alreadyMatched) !== input.charCodeAt(alreadyMatched)) return false
  return input.startsWith(text.slice(pos))
}

/** Finds the longest trailing proper prefix of `input` at the end of `text.slice(startBound)` with
 * length >= `needed`, skipping KMP table allocation via doubling prefix probes and unique-hit checks. */
function findTrailingPrefix(input: string, text: string, startBound: number, needed: number): number {
  const n = text.length
  let upper = n - startBound
  if (upper < needed) return 0
  let p = needed
  for (;;) {
    const prefix = input.slice(0, p)
    const pos = text.indexOf(prefix, n - upper)
    if (pos < 0 || n - pos < p) {
      upper = p - 1
      break
    }
    const nextPos = text.indexOf(prefix, pos + 1)
    if (nextPos < 0 || n - nextPos < p) {
      if (matchesTail(input, text, pos, p)) return n - pos
      upper = p - 1
      break
    }
    upper = n - pos
    p = Math.min(upper, p * 2)
  }
  if (upper < needed) return 0
  const prefix = input.slice(0, needed)
  const candPos = text.indexOf(prefix, n - upper)
  if (candPos < 0 || n - candPos < needed) return 0
  const nextPos = text.indexOf(prefix, candPos + 1)
  if (nextPos < 0 || n - nextPos < needed) {
    return matchesTail(input, text, candPos, needed) ? n - candPos : 0
  }
  const len = prefixAtEnd(input, text.slice(candPos))
  return len >= needed ? len : 0
}
/** The longest proper prefix of `input` that `text` ends with, in linear time: the page controls the
 * text, so a quadratic search could stall the main process. One prefix-function (KMP) pass over
 * bounded input, a separator plan values never contain, and the end of the text. */
function prefixAtEnd(input: string, text: string): number {
  const max = Math.min(input.length - 1, text.length)
  if (max < 1) return 0
  const s = `${input.slice(0, max)}\u0000${text.slice(-max)}`
  const pi = new Int32Array(s.length)
  for (let i = 1; i < s.length; i++) {
    let k = pi[i - 1]!
    while (k > 0 && s[i] !== s[k]) k = pi[k - 1]!
    if (s[i] === s[k]) k++
    pi[i] = k
  }
  return pi[s.length - 1]!
}
export function redactTestEvidence(plan: BrowserTestPlan, value: unknown): any {
  const inputs = expandRedactionInputs(testInputs(plan))
  let inputRedacted = false
  // Inputs first: the credential filter below may cut text, and a cut value is no longer recognizable.
  const walk = (value: any): any => {
    if (typeof value === 'string') { const clean = redactInputs(value, inputs); if (clean !== value) inputRedacted = true; return clean }
    if (Array.isArray(value)) return value.map(walk)
    return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, value]) => [key, walk(value)])) : value
  }
  const filtered = redactBrowserValue(walk(value))
  return { ...filtered.value as Record<string, unknown>, redacted: filtered.redacted || inputRedacted, truncated: filtered.truncated }
}
export async function runBrowserTest(plan: BrowserTestPlan, pageId: number, executor: {
  active: () => boolean
  execute: (step: BrowserTestStep, signal: AbortSignal) => Promise<TestObservation>
  progress: (index: number, total: number, label: string) => void
  checkpoint?: (report: BrowserTestReport, current: { id: string; action: string; delivery: TestDelivery } | null) => void
  /** Why the run stopped, once it has: the reason recorded where it happened, or one derived from the page's state. */
  stopReason?: () => TestStop
  /** After a stop that selected a popup the test page opened: judges a popupOpened step without the stopped page.
   * Resolves null when the stop was not such a popup; never sends input. `deadline` is the step's end, in epoch ms. */
  popupBranch?: (step: BrowserTestStep, stepNumber: number, deadline: number) => Promise<TestObservation | null>
  /** A dialog the run did not expect, once the page opened one: it fails the step it arrived in, even after the run stopped. */
  unexpectedDialog?: () => string | null
  /** The test page's console: sequence marks, per-step slices, and errors latched by failOnConsoleError. */
  console?: { mark: () => number; slice: (after: number) => TestStepConsole; takeErrors: () => { errors: ConsoleErrorRecord[]; more: number } }
}, cancelled: AbortSignal): Promise<BrowserTestReport> {
  const started = Date.now(); const expired = new AbortController()
  const timer = setTimeout(() => expired.abort(), plan.timeoutMs ?? 120000)
  const signal = AbortSignal.any([cancelled, expired.signal])
  // Input values never appear in reports, including a value copied into a label.
  const inputs = expandRedactionInputs(testInputs(plan))
  const safe = (text: string): string => String(redactBrowserValue(redactInputs(text, inputs)).value)
  const clean = (value: unknown): any => typeof value === 'string' ? safe(value) : Array.isArray(value) ? value.map(clean)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, value]) => [key, clean(value)])) : value
  const report: BrowserTestReport = { runId: randomUUID(), completed: false, description: safe(plan.description), expected: safe(plan.expected), pageId,
    status: 'passed', startedAt: new Date(started).toISOString(), durationMs: 0, steps: [], screenshots: [] }
  const stopped = (): TestStop => expired.signal.aborted ? { reason: 'timed-out' } : executor.stopReason?.() ?? { reason: 'unknown' }
  const check = (): void => { if (signal.aborted || !executor.active()) throw new Error(testStopMessage(stopped())) }
  // A console error fails the step it arrived in at a safe boundary: a wait stops at its next
  // poll, and an action finishes delivering first. It is never retried.
  let latched: { errors: ConsoleErrorRecord[]; more: number } | null = null
  const latch = (): boolean => {
    const taken = executor.console?.takeErrors()
    if (taken?.errors.length) latched = latched ? { errors: [...latched.errors, ...taken.errors].slice(0, 20), more: latched.more + taken.more } : taken
    return latched !== null
  }
  // Measurements and metrics readings are also gathered in one list, pass or fail.
  const measured = (result: TestObservation | undefined): void => {
    const value = result?.data?.measurement ?? result?.data?.metrics ?? result?.data?.frameSequence ?? result?.data?.networkSummary ?? result?.data?.sampleMetrics
    if (value) (report.measurements ??= []).push(clean({ step: report.steps.length + 1, ...(result!.data!.metrics ? { kind: 'metrics' } : {}), ...value as Record<string, unknown> }))
  }
  const stepConsole = (after: number | undefined): { console?: TestStepConsole } => {
    if (after === undefined || !executor.console) return {}
    const slice = executor.console.slice(after)
    return slice.total || !slice.complete ? { console: clean(slice) } : {}
  }
  /** A wait or assertion is checked within its step's deadline: a check still running then fails the step, not the run. */
  const bounded = async (step: BrowserTestStep, end: number, lastReason?: string): Promise<TestObservation> => {
    if (step.action !== 'waitFor' && step.action !== 'assert') return executor.execute(step, signal)
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), Math.max(0, end - Date.now()))
    try { return await executor.execute(step, AbortSignal.any([signal, deadline.signal])) }
    catch (error) {
      if (deadline.signal.aborted && !signal.aborted) {
        // A final poll can race the deadline. Preserve the last completed probe's diagnosis.
        return { passed: false, reason: lastReason ?? 'The condition could not be checked before the step timeout.' }
      }
      throw error
    } finally { clearTimeout(timer) }
  }
  const skipRest = (from: number, reason?: string): void => {
    for (const [offset, skipped] of plan.steps.slice(from).entries()) report.steps.push({ id: `${report.runId}:${from + offset + 1}`, action: skipped.action, label: safe(skipped.label),
      status: 'skipped', outcome: 'skipped', delivery: 'not-attempted', durationMs: 0, ...(reason ? { reason: safe(reason) } : {}) })
  }
  /** Records a popupOpened step judged after the run stopped on the popup, then skips the rest. True when it applied. */
  /** `stepDeadline` is the step's own end: the one it was already running against, or a new one for a step not yet started.
   * The plan's deadline still caps it, and a plan that expires while waiting for the popup times out. */
  const popupHandoff = async (index: number, stop: TestStop, stepDeadline?: number): Promise<boolean> => {
    const step = plan.steps[index]
    if (!step || !popupStep(step) || stop.reason !== 'popup-selected' || !executor.popupBranch) return false
    const stepStart = Date.now(), id = `${report.runId}:${index + 1}`
    const planDeadline = started + (plan.timeoutMs ?? 120000)
    let observed = await executor.popupBranch(step, index + 1, Math.min(planDeadline, stepDeadline ?? stepStart + (step.timeoutMs ?? (step.action === 'waitFor' ? 30000 : 5000))))
    if (!observed) return false
    if (!observed.passed && Date.now() >= planDeadline) { observed = { ...observed, reason: testStopMessage({ reason: 'timed-out' }) }; report.stop = { reason: 'timed-out' } }
    // failOnConsoleError still holds while the popup is validated: an error the opener logged meanwhile fails this step.
    if (latch() && latched) {
      const { errors, more } = latched as { errors: ConsoleErrorRecord[]; more: number }
      report.steps.push({ id, action: step.action, label: safe(step.label), status: 'failed', outcome: assertionStep(step) ? 'assertion-failed' : 'failed', delivery: 'not-attempted',
        durationMs: Date.now() - stepStart, reason: safe(`Console error during this step: ${errors[0]!.message}${errors.length + more > 1 ? ` (and ${errors.length + more - 1} more)` : ''}`),
        data: clean({ ...observed.data, consoleErrors: { errors, more } }) })
      report.status = 'failed'
      skipRest(index + 1)
      executor.checkpoint?.(report, null)
      return true
    }
    const assertion = assertionStep(step)
    report.steps.push({ id, action: step.action, label: safe(step.label), status: observed.passed ? 'passed' : 'failed',
      outcome: observed.passed ? assertion ? 'assertion-passed' : 'observed' : assertion ? 'assertion-failed' : 'failed', delivery: 'not-attempted', durationMs: Date.now() - stepStart,
      ...(!observed.passed && observed.reason ? { reason: safe(observed.reason) } : {}), ...(observed.data ? { data: clean(observed.data) } : {}) })
    if (observed.passed) {
      report.continuation = { pageId: stop.pageId!, openerId: stop.openerId!, matchedStep: index + 1 }
      // Passed only when the popup branch ends the plan and an assertion held: no required step was left unrun.
      report.status = index === plan.steps.length - 1 && report.steps.some(result => result.outcome === 'assertion-passed') ? 'passed' : 'cancelled'
    } else report.status = 'failed'
    skipRest(index + 1, observed.passed ? `The test page opened popup page ${stop.pageId}; continue the test in page ${stop.pageId}.` : undefined)
    executor.checkpoint?.(report, null)
    return true
  }
  try {
    for (const [index, step] of plan.steps.entries()) {
      const stepStart = Date.now(); const label = safe(step.label)
      const id = `${report.runId}:${index + 1}`
      executor.progress(index + 1, plan.steps.length, label)
      executor.checkpoint?.(report, { id, action: step.action, delivery: 'not-attempted' })
      let result: TestObservation | undefined
      let imagesKept = false
      const consoleStart = executor.console?.mark()
      latched = null
      try {
        check()
        const end = stepStart + (step.timeoutMs ?? (step.action === 'waitFor' ? 30000 : 5000))
        result = await bounded(step, end)
        while (!result.passed && ['waitFor', 'assert'].includes(step.action) && Date.now() < end && !latch()) {
          check()
          await new Promise<void>((resolve, reject) => {
            const abort = (): void => { clearTimeout(wait); reject(new Error('Test stopped.')) }
            const wait = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, Math.min(150, Math.max(1, end - Date.now())))
            signal.addEventListener('abort', abort, { once: true })
            if (signal.aborted) abort()
          })
          check()
          if (Date.now() >= end) break
          result = await bounded(step, end, result.reason)
        }
        check()
        if (latch() && latched) {
          const { errors, more } = latched as { errors: ConsoleErrorRecord[]; more: number }
          throw Object.assign(new Error(`Console error during this step: ${errors[0]!.message}${errors.length + more > 1 ? ` (and ${errors.length + more - 1} more)` : ''}`),
            { delivery: result.delivery, data: { ...result.data, consoleErrors: { errors, more } } })
        }
        const continued = !result.passed && result.canvasUnavailable && step.onUnavailable === 'continue'
          && (step.action === 'captureCanvas' || step.action === 'compareCanvas') && (result.delivery ?? 'not-attempted') === 'not-attempted'
        if (!result.passed && !continued) throw Object.assign(new Error(result.reason ?? 'Expected condition was not met before the timeout.'), { delivery: result.delivery, data: result.data })
        if (continued) report.status = 'failed'
        if (result.screenshot) report.screenshots.push({ ...result.screenshot, step: index + 1 })
        for (const image of result.screenshots ?? []) report.screenshots.push({ ...image, step: index + 1 })
        imagesKept = true
        measured(result)
        const observation = OBSERVATION_ACTIONS.includes(step.action)
        const assertion = assertionStep(step)
        report.steps.push({ id, action: step.action, label, status: continued ? 'failed' : result.skipped ? 'skipped' : 'passed',
          outcome: continued ? (assertion ? 'assertion-failed' : 'failed') : result.skipped ? 'skipped' : assertion ? 'assertion-passed' : observation ? 'observed' : 'delivered',
          delivery: result.delivery ?? 'not-attempted', durationMs: Date.now() - stepStart,
          ...(continued ? { continued: true as const } : {}), ...((result.skipped || continued) && result.reason ? { reason: safe(result.reason) } : {}),
          ...(result.detail ? { detail: safe(result.detail) } : {}), ...(result.data ? { data: clean(result.data) } : {}), ...stepConsole(consoleStart) })
        executor.checkpoint?.(report, null)
      } catch (error) {
        const earlierPassed = report.status === 'passed'
        const cancelled = !expired.signal.aborted && (signal.aborted || !executor.active())
        report.status = cancelled ? 'cancelled' : 'failed'
        const stop = cancelled || expired.signal.aborted ? stopped() : undefined
        if (stop) report.stop = stop
        // A failed comparison keeps its capture and diff: they are the evidence of what differed.
        if (!imagesKept) { for (const image of result?.screenshots ?? []) report.screenshots.push({ ...image, step: index + 1 }); measured(result) }
        const failure = { delivery: result?.delivery, data: result?.data, ...error as { delivery?: TestDelivery; data?: Record<string, unknown> } }
        // An unexpected dialog the page opened before the stop fails the step it arrived in, whatever stopped the run afterwards.
        const dialogFailure = cancelled ? executor.unexpectedDialog?.() ?? null : null
        if (dialogFailure) {
          report.status = 'failed'
          report.steps.push({ id, action: step.action, label, status: 'failed', outcome: assertionStep(step) ? 'assertion-failed' : 'failed',
            delivery: failure.delivery ?? 'not-attempted', ...(failure.data ? { data: clean(failure.data) } : {}), durationMs: Date.now() - stepStart,
            reason: safe(`${dialogFailure} ${testStopMessage(stop!)}`), ...stepConsole(consoleStart) })
          skipRest(index + 1)
          executor.checkpoint?.(report, null)
          break
        }
        // A popup selected while its own wait was running: that wait is judged on the popup instead of being cancelled.
        if (cancelled && earlierPassed && stop && !latch() && await popupHandoff(index, stop, stepStart + (step.timeoutMs ?? (step.action === 'waitFor' ? 30000 : 5000)))) break
        // Input fully acknowledged before the run stopped stays a delivered action; the stop is the run's, not the step's.
        const deliveredBeforeStop = cancelled && failure.delivery === 'delivered' && !latch()
        // A dialog the step expects is its own check: stopped before it was seen, the step is delivered but not verified.
        // A step stopped before its own checks passed (an expected dialog, readiness, a drop's receipt) or after an unexpected dialog
        // is delivered but not verified: it fails, and the run never hands off. A step that returned passed has passed them all.
        const unverified = result?.passed ? undefined : (error as { unverified?: string }).unverified
        if (deliveredBeforeStop && unverified) {
          report.steps.push({ id, action: step.action, label, status: 'failed', outcome: 'failed', delivery: 'delivered',
            ...(failure.data ? { data: clean(failure.data) } : {}), durationMs: Date.now() - stepStart,
            reason: safe(`${testStopMessage(stop!)} The input was delivered, but ${unverified} before the stop.`), ...stepConsole(consoleStart) })
          skipRest(index + 1)
          executor.checkpoint?.(report, null)
          break
        }
        if (deliveredBeforeStop) {
          report.steps.push({ id, action: step.action, label, status: 'passed', outcome: 'delivered', delivery: 'delivered',
            ...(failure.data ? { data: clean(failure.data) } : {}), durationMs: Date.now() - stepStart, reason: safe(testStopMessage(stop!)), ...stepConsole(consoleStart) })
          executor.checkpoint?.(report, null)
          if (earlierPassed && await popupHandoff(index + 1, stop!)) break
          skipRest(index + 1)
          executor.checkpoint?.(report, null)
          break
        }
        const consoleFailure = latched && cancelled ? latched as { errors: ConsoleErrorRecord[]; more: number } : null
        if (consoleFailure) report.status = 'failed'
        report.steps.push({ id, action: step.action, label, status: 'failed',
          outcome: failure.delivery === 'uncertain' ? 'uncertain' : report.status === 'cancelled' ? 'cancelled' : assertionStep(step) ? 'assertion-failed' : 'failed',
          delivery: failure.delivery ?? 'not-attempted', ...(failure.data || consoleFailure ? { data: clean({ ...failure.data, ...(consoleFailure ? { consoleErrors: consoleFailure } : {}) }) } : {}), durationMs: Date.now() - stepStart,
          reason: safe(consoleFailure ? `Console error during this step: ${consoleFailure.errors[0]!.message}` : stop ? testStopMessage(stop) : error instanceof Error ? error.message : 'Step failed.'), ...stepConsole(consoleStart) })
        skipRest(index + 1)
        executor.checkpoint?.(report, null)
        break
      }
    }
  } finally { clearTimeout(timer); report.durationMs = Date.now() - started; report.completed = true }
  return report
}
