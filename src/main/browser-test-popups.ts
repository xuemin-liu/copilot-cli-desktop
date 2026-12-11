import { globMatches, type BrowserTestCondition, type BrowserTestStep, type BrowserTestStepResult } from './browser-test-plan.js'

/** A page's address as popupOpened matches and reports it: an HTTP(S) origin and path, never a query or fragment. */
export function popupAddress(url: string): string | null {
  try {
    const parsed = new URL(url)
    return /^https?:$/.test(parsed.protocol) ? `${parsed.origin}${parsed.pathname}` : null
  } catch { return null }
}

/** Steps that can open a popup: the ones that send input to the page. */
const INPUT_ACTIONS = ['navigate', 'reload', 'click', 'doubleClick', 'hover', 'drag', 'dragTo', 'fill', 'select', 'press', 'scroll', 'wheel']

/**
 * The step a popupOpened condition counts popups from, when it names none: the nearest earlier input step that ran (a
 * guarded click that was skipped sent nothing), so the popup its click opened is seen by the wait that follows. 0 is the run's start.
 */
export function defaultPopupSince(steps: readonly BrowserTestStep[], results: readonly BrowserTestStepResult[], stepNumber: number): number {
  for (let step = stepNumber - 1; step >= 1; step--) {
    if (INPUT_ACTIONS.includes(steps[step - 1]!.action) && results[step - 1]?.status !== 'skipped') return step
  }
  return 0
}

interface PopupRecord { seq: number; pageId: number; openerId: number; at: number; addresses: { address: string; at: number }[] }
export interface PopupMatch { pageId: number; openerId: number; origin: string | null }

/**
 * Popups the test page opened during one run, in order. Only pages a page opened itself (window.open or a link with a
 * target) are recorded; pages a person opens are not popups. Each keeps the HTTP(S) addresses it committed, so an expected
 * address matches the same way whether the popup was selected or stayed in the background.
 */
export class TestPopups {
  private records: PopupRecord[] = []
  private seq = 0
  /** Popup sequence numbers at the start of each step, by 1-based step number; 0 is the run's start. */
  private marks = new Map<number, number>()

  reset(): void { this.records = []; this.marks = new Map([[0, this.seq]]) }
  markStep(step: number): void { this.marks.set(step, this.seq) }
  add(pageId: number, openerId: number): void {
    if (this.records.length >= 20) return
    this.records.push({ seq: ++this.seq, pageId, openerId, at: Date.now(), addresses: [] })
  }
  committed(pageId: number, url: string): void {
    const record = this.records.find(record => record.pageId === pageId), address = popupAddress(url)
    if (record && address && record.addresses.length < 20 && record.addresses.at(-1)?.address !== address) record.addresses.push({ address, at: Date.now() })
  }
  has(pageId: number): boolean { return this.records.some(record => record.pageId === pageId) }

  /**
   * The first popup the opener created since step `since` started (0: the run's start) whose committed address matches. With
   * `before`, only popups created and addresses committed by then count: evidence that arrived after a deadline is too late.
   */
  match(condition: BrowserTestCondition, openerId: number, since: number, only?: number, before = Infinity): { passed: true; popup: PopupMatch } | { passed: false; reason: string } {
    const floor = this.marks.get(since) ?? Infinity
    const candidates = this.records.filter(record => record.openerId === openerId && record.seq > floor && record.at <= before && (only === undefined || record.pageId === only))
    const from = since ? `since step ${since} started` : 'during this run'
    if (!candidates.length) return { passed: false, reason: `No popup opened by the test page ${from}.` }
    const expected = typeof condition.expected === 'string' ? condition.expected : undefined
    for (const record of candidates) {
      const addresses = record.addresses.filter(entry => entry.at <= before).map(entry => entry.address)
      const address = expected === undefined ? addresses.at(-1) ?? null : addresses.find(address => globMatches(expected, address))
      if (expected === undefined || address) return { passed: true, popup: { pageId: record.pageId, openerId: record.openerId, origin: address ? new URL(address).origin : null } }
    }
    return { passed: false, reason: `A popup opened ${from}, but none of its committed addresses matches the expected one.` }
  }
}

/**
 * The popup alternatives of one handoff, checked poll by poll. Each keeps its last result across polls, so a mismatch recorded
 * earlier is still reported when another alternative matches later.
 */
export class PopupAlternatives {
  private readonly tried = new Map<number, string>()
  private last = 'No popup matched.'
  /** `alternatives` are the step itself, or its any list; only popupOpened entries are checked. */
  constructor(private readonly alternatives: readonly BrowserTestCondition[], private readonly any: boolean) {}

  /** One poll: the index of the first alternative that matches, or null. `check` matches one alternative. */
  poll(check: (condition: BrowserTestCondition) => ReturnType<TestPopups['match']>): { index: number; popup: PopupMatch } | null {
    for (const [index, condition] of this.alternatives.entries()) {
      if (condition.condition !== 'popupOpened' && this.any) continue
      const result = check(condition)
      if (result.passed) return { index, popup: result.popup }
      this.tried.set(index, result.reason)
      this.last = result.reason
    }
    return null
  }

  get reason(): string { return this.last }

  /**
   * Each alternative's state, as any reports it elsewhere: popup alternatives keep the reason they were last checked with, ones
   * never checked say why (an earlier one matched, or the branch ended first), and the left page's alternatives were not probed.
   */
  conditions(winner?: number): { condition: string; passed: boolean; reason?: string }[] | undefined {
    if (!this.any) return undefined
    return this.alternatives.map((alternative, at) => at === winner ? { condition: 'popupOpened', passed: true }
      : { condition: String(alternative.condition), passed: false, reason: this.tried.get(at)
        ?? (alternative.condition !== 'popupOpened' ? 'Not probed: the run continued in the popup.'
          : winner !== undefined ? 'Not evaluated: an earlier popup alternative matched.' : 'Not evaluated: the popup branch ended before it was checked.') })
  }
}
