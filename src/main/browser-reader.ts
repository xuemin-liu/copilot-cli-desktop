import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { dialog, nativeImage } from 'electron'
import type { BaseWindow, WebContents } from 'electron'
import { browserPrivateElements, browserReadScript } from './browser-read-script.js'
import { CREDENTIAL_PATTERN_SOURCE } from './browser-read-credentials.js'
import { SENSITIVE_ELEMENT_SOURCE } from './browser-record-privacy.js'
import { RuntimeHolds, type RuntimeRelease } from './browser-recorder.js'
import { cropAndMask, maskAndCrop, sameScreenshotLayout, screenshotCrop, type Rectangle } from './browser-screenshot-mask.js'
import type { ScreenshotMaskGeometry, ScreenshotLayout } from './browser-screenshot-mask.js'
import { MAX_RESPONSE_BYTES, capturableBody, readableResponse, readableUrl, redactBrowserValue } from './browser-read-privacy.js'
import { bodyScrollportLayout, browserTestScript, measureBodyScrollport } from './browser-test-script.js'
import { browserPickScript } from './browser-pick-script.js'
import { formatPickedElement } from './browser-pick-format.js'
import { canRunInBackground, testStopMessage, validateBrowserTestPlan } from './browser-test-plan.js'
import type { BrowserTestCondition, BrowserTestState, BrowserTestStep, BrowserTestStepResult, TestDelivery, TestStop } from './browser-test-plan.js'
import { defaultPopupSince, PopupAlternatives, TestPopups } from './browser-test-popups.js'
import { BrowserTestNetwork } from './browser-test-network.js'
import { capturedActivePage } from './browser-active-page.js'
import { BrowserTestActivity, type TestSession } from './browser-test-activity.js'
import { discoverAfterInspectionStatus, INPUT_ACK_TIMEOUT, inspectionStatus, redactTestEvidence, runBrowserTest, type TestObservation } from './browser-test-runner.js'
import { TestConsoleWatch, type ConsoleSource } from './browser-test-console.js'
import { bitmapRed, compareCapture, type TestCapture } from './browser-test-compare.js'
import { compareBitmaps, everyPixelIgnored, ignorePixels, pngSize } from './browser-image-compare.js'
import { MAX_IMAGE_MEASURE_PIXELS, measureImageGeometry } from './browser-image-measure.js'
import { canvasCoverEvidence, compareCanvasPresentation, MAX_CANVAS_PIXELS, MAX_CANVAS_VIEWPORT_PIXELS, uniformCanvas, type CanvasCapture, type CanvasCover } from './browser-canvas-compare.js'
import { testKey, type KeyInfo } from './browser-test-keys.js'
import { canvasRegionMessage, PAGE_NOT_PAINTING, regionCanvasPoint, regionPathOutside, sameRegionBounds, type ResolvedRegion } from './browser-canvas-region.js'
import { sanitizedText } from './browser-privacy.js'
import { BrowserTestViewport } from './browser-test-viewport.js'
import type { TestViewport } from './browser-test-viewport.js'

const MAX_RESPONSES = 100
const MAX_BODY_CACHE = 4 * 1024 * 1024
const MAX_FRAMES = 64
const MAX_MULTI_PICKS = 10
const PICK_IDLE_MS = 120_000
const CLICK_INPUT_TIMEOUT_MS = 10_000
const RECORDING_REFUSAL = 'The user is recording in this page; try again after the recording stops.'
type Params = Record<string, any> // CDP's JSON events have domain-specific structures.
interface CommandAcknowledgement { dispatched?(): void; acknowledged(): void }
interface ClickInput {
  phase: 'before-press' | 'press-pending' | 'press-acknowledged' | 'release-pending' | 'release-acknowledged'
  press?: number
  safetyRelease?: 'unconfirmed' | 'acknowledged'
}
type GeneratedCoverHost = { kinds: NonNullable<CanvasCover['pseudo']>[]; protected: boolean }
type GeneratedCover = { code: 'covered-canvas'; cover: CanvasCover; hostIndex: number }
  | { code: 'generated-bounds-unavailable'; cover: CanvasCover }
const CONTINUABLE_CANVAS_CODES = new Set(['covered-canvas', 'privacy-mask', 'uniform-baseline', 'size-changed', 'insufficient-coverage', 'missing-baseline'])
async function abortable<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation
  let abort: (() => void) | undefined
  try {
    return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
      abort = () => reject(new Error('Test stopped.'))
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })])
  } finally { if (abort) signal.removeEventListener('abort', abort) }
}
interface Frame { id: string; parentId?: string; url: string; name?: string; securityOrigin?: string }
interface FrameTree { frame: Frame; childFrames?: FrameTree[] }
interface ResponseRecord {
  id: string; pageId: number; frameId: string; url: string; status: number; mimeType: string; timestamp: string
  state: string; reason?: string; redacted: boolean; truncated: boolean; data?: unknown
}
/** How a delivered step names its input in a report. */
const ACTION_NOUNS: Record<string, string> = { click: 'Click', doubleClick: 'Double-click', hover: 'Hover', drag: 'Drag', dragTo: 'Drop', fill: 'Text', select: 'Selection',
  press: 'Key press', scroll: 'Scroll', wheel: 'Wheel input', navigate: 'Navigation', reload: 'Reload' }
/** A JavaScript dialog (alert, confirm, prompt, beforeunload) that is holding the page until someone answers it. */
export interface PendingDialog { type: string; message: string; sessionId?: string }
/** What restarted a visualStable window. */
interface VisualChange { kind: string; differentPixels?: number; diffRatio?: number; diffBounds?: Rectangle }
interface VisualSample { bitmap: Buffer; size: { width: number; height: number }; area: Rectangle; since: number; lastAt: number; longest: number; captures: number; lastChange: VisualChange }
/** One metrics step's reading of the page. */
interface TestPageMetrics { jsHeapUsedMb: number; jsHeapTotalMb: number; nodes: number; documents: number; listeners: number; garbageCollected: boolean }
interface DialogRule { spec?: NonNullable<BrowserTestStep['dialog']>; handled: { type: string; message: string; accepted: boolean } | null }
interface PageReader {
  /** Chromium closed the target: the debugger detached because the page is going away. */
  targetClosed?: boolean
  testNetwork: BrowserTestNetwork | null
  dialog: PendingDialog | null; dialogRule: DialogRule | null
  /** Set while a test drag intercepts HTML5 drag-and-drop, so no OS drag follows the real cursor. */
  dragIntercepted: ((data: Params) => void) | null
  contents: WebContents; sessions: Map<string, string>; contexts: Map<string, number>; ready: Promise<void> | null
  /** Active watchers notified when a frame or session navigates or detaches; empty while idle. */
  frameWatchers: Set<(frameId: string | null, sessionId?: string) => void>
  capture: 'starting' | 'ready' | 'unavailable'
  requests: Map<string, { requestId: string; sessionId?: string; resourceType: string; response: ResponseRecord }>
  /** How many recorders use Runtime on each debugger session ('' is the page's own). The reader owns enabling it, so a
   * recorder still tearing down can never disable Runtime under a newer one. */
  runtimeUsers: RuntimeHolds
}
/** How a workflow recording follows the reader's debugger connections. */
export interface ReaderRecorderHooks {
  attached(pageId: number, sessionId?: string): void
  detached(pageId: number): void
  sessionDetached(pageId: number, sessionId: string): void
  frameLimit(pageId: number): void
  /** Returns true for the recorder's own events. */
  message(pageId: number, method: string, params: Params, sessionId?: string): boolean
  /** Whether the user is recording this page: the assistant's page actions and tests are refused there. */
  recording(pageId: number): boolean
}
export interface BrowserCursor {
  testSession?: TestSession
  active(): number
  allowsPage?(id: number): boolean
  select(id: number): void
  validate(): void
}
export interface BrowserReaderOptions {
  testActivityChanged?: () => void
  pages: () => WebContents[]
  active: () => number
  select: (id: number) => void
  opener?: (pageId: number) => number | null
  /** The window that shows a page: its own popup window, or the one the browser is in. */
  owner: (pageId: number) => BaseWindow
  recording: () => boolean
  visible: (id: number) => boolean
  backgroundReady?: (id: number) => boolean
  panelAllowsPage?: ((pageId: number) => boolean) | undefined
  /** Main-process dependency used by isolated fixtures. Never accepted from HTTP. */
  approve?: (description: string) => Promise<boolean>
  /** Console evidence for a run; `after` is the console sequence number when the run started. */
  evidence?: (pageId: number, startedAt: string, after?: number) => Record<string, unknown>
  /** The browser's console stream, for per-step slices, the error latch and consoleMessage. */
  console?: ConsoleSource
}

/** A fixed-function broker. The private transport never accepts CDP commands,
 * JavaScript, cookies, storage, headers, fetch URLs or arbitrary file paths. */
export class BrowserReader {
  private readonly readers = new Map<number, PageReader>()
  private readonly responses = new Map<string, ResponseRecord>()
  private sequence = 0
  private busy = false
  private disposed = false
  private testPageId: number | null = null
  private readonly activity = new BrowserTestActivity(() => this.options.testActivityChanged?.())
  private testOrigin: string | null = null
  private testBlocked = false
  private testUnexpectedDialog: string | null = null
  private testAbort: AbortController | null = null
  private testDelivery: TestDelivery = 'not-attempted'
  /** Why the open run stopped: the first reason recorded while it was open. */
  private testStop: TestStop | null = null
  /** Popups the test page opened during the run. */
  private readonly testPopups = new TestPopups()
  private testPlanSteps: BrowserTestStep[] = []
  private testRunSteps: BrowserTestStepResult[] = []
  /** Set once the current step's input is fully acknowledged; later errors are inspections, not delivery failures. */
  private testDelivered = false
  /** A check the step must pass after its input was delivered, while it runs: a stop then leaves the step unverified. */
  private testPendingCheck: string | null = null
  /** Finishes delivery by releasing held modifiers. Clicks record their target release separately. */
  private markDelivered: () => Promise<void> = async () => {}
  /** The test page's top document was replaced within its origin during the current step. */
  private stepNavigated = false
  private testConsole: TestConsoleWatch | null = null
  /** When each step of the current run started and ended, by 1-based step number, for measure steps. */
  private stepTimes = new Map<number, { start: number; end?: number }>()
  /** Readings of the current run's metrics steps, by 1-based step number. */
  private stepMetrics = new Map<number, TestPageMetrics>()
  private testInputUncertain = false
  private testDiagnostics: Params = {}
  /** The canvas region a pointer step resolved before any input: its pinned canvas reference and its bounds then. */
  private regionRun: { reference: string; frameId: string; baseline: ResolvedRegion } | null = null
  private picker: { pageId: number; choose: (backendNodeId: number | null) => void; next: () => Promise<number | null> } | null = null
  private pickPageId: number | null = null
  private pickAbort: AbortController | null = null
  private progressPageId: number | null = null
  private recorder: ReaderRecorderHooks | null = null
  private testProgress: Omit<BrowserTestState, 'enabled'> = { running: false, step: 0, total: 0, label: '', report: null }

  private readonly closeGuards = new Map<number, { confirm(): Promise<boolean>; cancelled(): void; failed(error: unknown): void }>()
  async closePage(id: number, confirm: () => Promise<boolean>): Promise<boolean> {
    const page = this.readers.get(id)
    if (!page || page.contents.isDestroyed()) return true
    // A never-navigated or crashed WebContents has no live renderer document to enable CDP on or edits to guard.
    if ((!page.contents.getURL() && !page.contents.isLoading()) || page.contents.isCrashed()) {
      return new Promise<boolean>(resolve => {
        if (page.contents.isDestroyed()) { resolve(true); return }
        page.contents.once('destroyed', () => resolve(true))
        page.contents.close({ waitForBeforeUnload: false })
      })
    }
    return new Promise<boolean>((resolve, reject) => {
      let settled = false
      let beforeUnloadShown = false
      let decision: Promise<boolean> | undefined
      const ask = (): Promise<boolean> => {
        beforeUnloadShown = true
        return (decision ??= confirm())
      }
      const prevented = (): void => {
        void ask().then(leave => {
          if (settled || page.contents.isDestroyed()) return
          if (leave) page.contents.close({ waitForBeforeUnload: false })
          else finish(false)
        }).catch(failed)
      }
      const cleanup = (): void => {
        this.closeGuards.delete(id)
        page.contents.off('destroyed', destroyed)
        page.contents.off('will-prevent-unload', prevented)
      }
      const finish = (value: boolean): void => {
        if (settled) return; settled = true
        cleanup(); resolve(value)
      }
      const destroyed = (): void => finish(true)
      const failed = (error: unknown): void => {
        if (settled) return
        if (page.contents.isDestroyed()) { finish(true); return }
        if (beforeUnloadShown && decision) {
          void decision.then(leave => {
            if (settled || page.contents.isDestroyed()) { finish(true); return }
            if (!leave) finish(false)
            else page.contents.close({ waitForBeforeUnload: false })
          }, () => finish(false))
          return
        }
        settled = true; cleanup(); reject(error)
      }
      const fallbackElectronClose = (): void => {
        if (settled) return
        if (page.contents.isDestroyed()) { finish(true); return }
        if (beforeUnloadShown) return
        page.contents.off('will-prevent-unload', prevented)
        page.contents.once('will-prevent-unload', prevented)
        page.contents.close({ waitForBeforeUnload: true })
      }
      this.closeGuards.set(id, { confirm: ask, cancelled: () => finish(false), failed })
      page.contents.once('destroyed', destroyed)
      void (async () => {
        await this.attach(page)
        if (settled || page.contents.isDestroyed()) { finish(true); return }
        if (page.dialog) {
          const openDialog = page.dialog
          page.dialog = null
          if (openDialog.type === 'beforeunload') {
            const leave = await ask().catch(() => false)
            if (settled || page.contents.isDestroyed()) { finish(true); return }
            await this.command(page, 'Page.handleJavaScriptDialog', { accept: leave }, openDialog.sessionId).catch(() => {})
            if (!leave) { finish(false); return }
            page.contents.close({ waitForBeforeUnload: false })
            return
          }
          await this.command(page, 'Page.handleJavaScriptDialog', { accept: false }, openDialog.sessionId).catch(() => {})
        }
        if (settled || page.contents.isDestroyed()) { finish(true); return }
        await this.command(page, 'Page.close')
      })().catch(() => {
        fallbackElectronClose()
      })
    })
  }
  private readonly cursor = new AsyncLocalStorage<BrowserCursor>()
  withCursor<T>(cursor: BrowserCursor, action: () => T): T { return this.cursor.run(cursor, action) }
  private availablePages(): WebContents[] {
    const cursor = this.cursor.getStore()
    cursor?.validate()
    return this.options.pages().filter(page => cursor?.allowsPage?.(page.id) !== false)
  }
  private activeId(): number { this.cursor.getStore()?.validate(); return this.cursor.getStore()?.active() ?? this.options.active() }
  private selectId(id: number): void { const cursor = this.cursor.getStore(); if (cursor) { cursor.validate(); cursor.select(id) } else this.options.select(id) }
  constructor(private readonly options: BrowserReaderOptions) {}

  private shown(id: number): boolean {
    if (!this.options.visible(id)) return false
    const owner = this.options.owner(id)
    return !owner.isDestroyed() && !owner.isMinimized() && owner.isVisible()
  }

  get testActivity() { return this.activity.current }
  testingPage(id: number): boolean { return this.testPageId === id }
  testingHidden(id: number): boolean { return this.testingPage(id) && !this.shown(id) }

  pageHidden(checkVisibility = false, pageId?: number): void {
    if (this.testProgress.visibilityRequired === false) return
    if (pageId !== undefined && this.testPageId !== pageId) return
    if (checkVisibility && this.testPageId !== null && this.shown(this.testPageId)) return
    this.stopTest({ reason: 'page-hidden' })
  }

  get hasRunningTest(): boolean { return this.testProgress.running }

  private ready(id: number, visibilityRequired: boolean): boolean {
    if (this.options.backgroundReady?.(id) === false) return false
    return !visibilityRequired || this.shown(id)
  }

  get testState(): BrowserTestState { return this.testStateFor() }

  testStateFor(pageId?: number, allowedPageIds?: ReadonlySet<number>): BrowserTestState {
    const id = pageId ?? this.activeId(), page = this.readers.get(id)
    const backgroundReady = Boolean(page && !page.contents.isDestroyed() && this.httpOrigin(page.contents.getURL()) && this.ready(id, false))
    const enabled = backgroundReady && this.shown(id)
    if (this.progressPageId !== null && this.progressPageId !== id) {
      // A run that stopped on a popup or another page stays readable: a session's status reads it wherever the session's
      // page went, and the panel shows it on the page the run handed over to, never on an unrelated page.
      const report = this.testProgress.running ? null : this.testProgress.report
      const cursor = this.cursor.getStore()
      const progressAllowed = cursor
        ? cursor.allowsPage?.(this.progressPageId) !== false
        : allowedPageIds
          ? allowedPageIds.has(this.progressPageId)
          : this.options.panelAllowsPage?.(this.progressPageId) !== false
      const handed = report && (report.stop || report.continuation) && progressAllowed && (cursor
        ? true
        : (report.continuation?.pageId === id || report.stop?.pageId === id))
      if (!handed) return { enabled, backgroundReady, running: false, step: 0, total: 0, label: '', report: null }
      return structuredClone({ enabled, backgroundReady, ...this.testProgress, running: false, step: 0, total: 0, label: '', currentAction: null })
    }
    return structuredClone({ enabled, backgroundReady, ...this.testProgress })
  }

  /** A page is closing: a run on it stops as closed. */
  pageClosed(pageId: number): void { if (this.testPageId === pageId) this.stopTest({ reason: 'page-closed' }) }

  /** Stops the open run, if any. The first reason given while it is open is the one its report gives. */
  stopTest(stop?: TestStop): void {
    // A popup some other page opened is, for this run, just another page selected.
    if (stop?.reason === 'popup-selected' && stop.openerId !== this.testPageId) stop = { reason: 'page-selected', ...(stop.pageId !== undefined ? { pageId: stop.pageId } : {}) }
    if (stop && this.testAbort && !this.testAbort.signal.aborted && !this.testStop) this.testStop = stop
    this.activity.clear()
    this.testAbort?.abort()
    this.testPageId = null
    this.testOrigin = null
    this.testBlocked = false
  }

  private httpOrigin(url: string): string | null {
    try { const parsed = new URL(url); return /^https?:$/.test(parsed.protocol) ? parsed.origin : null } catch { return null }
  }

  private checkTestOrigin(url: string): void {
    if (!this.testOrigin || this.httpOrigin(url) !== this.testOrigin) throw new Error('Test destination is outside this run’s origin. Open the intended site and start a new test there.')
  }

  /** visualStable captures for the current run step, keyed by condition. */
  private visualSamples: { scope: string; samples: Map<string, VisualSample> } | null = null
  /** Only successful actual captures, never diff images; bounded by MAX_TEST_IMAGES. */
  private testCaptures = new Map<number, TestCapture>()
  private readonly canvasCaptures = new Map<number, CanvasCapture>()
  private captureEpoch = 0
  private notifyFrameChange(page: PageReader, frameId: string | null, sessionId?: string): void {
    for (const watcher of page.frameWatchers) watcher(frameId, sessionId)
  }
  private testViewport: BrowserTestViewport | null = null
  private frameMarks = new Map<number, number>()
  /** The frame-event mark when the test page's top document was last replaced: frameCommitted reads nothing older. */
  private frameDocumentMark = 0
  private resourceSamples = new Map<number, { epoch: number; source: string; values: Record<string, number>; definitions: NonNullable<BrowserTestStep['samples']> }>()

  async test(value: unknown, signal: AbortSignal, baselinePlatform: NodeJS.Platform = process.platform): Promise<unknown> {
    const plan = validateBrowserTestPlan(value, baselinePlatform)
    const page = this.page()
    if (this.recorder?.recording(page.contents.id)) throw new Error(RECORDING_REFUSAL)
    const origin = this.httpOrigin(page.contents.getURL())
    if (!origin) throw new Error('Open an HTTP or HTTPS page before starting a test.')
    const visibilityRequired = !canRunInBackground(plan)
    if (!this.ready(page.contents.id, visibilityRequired)) throw new Error(`Show browser page ${page.contents.id} before starting a test.`)
    const owner = this.options.owner(page.contents.id)
    const throttled = page.contents.getBackgroundThrottling()
    if (this.busy) throw new Error('Another browser inspection or test is in progress.')
    if (this.progressPageId !== page.contents.id) this.testProgress = { running: false, step: 0, total: 0, label: '', report: null }
    this.progressPageId = page.contents.id
    this.testPageId = page.contents.id
    this.testOrigin = origin
    this.testBlocked = false
    this.testUnexpectedDialog = null
    this.testStop = null
    this.testPopups.reset()
    this.testPlanSteps = plan.steps; this.testRunSteps = []
    this.busy = true
    this.testAbort = new AbortController()
    // Keep the last completed report so polling cannot resize the viewport when
    // a new run starts. The running-step indicator describes the current test.
    this.testProgress = { running: true, visibilityRequired, step: 0, total: plan.steps.length, label: '', report: this.testProgress.report, lastCompletedAction: this.testProgress.lastCompletedAction ?? null }
    const hidden = (): void => this.pageHidden()
    // Debugger events can run outside the request's async context. A revoked cursor returns null.
    const cursor = this.cursor.getStore()
    const sessionPage = capturedActivePage(cursor, () => this.options.active())
    const active = (): boolean => !this.disposed && !page.contents.isDestroyed() && this.testPageId === page.contents.id
      && sessionPage() === page.contents.id && cursor?.allowsPage?.(page.contents.id) !== false
    const endActivity = this.activity.start(page.contents.id, signal, active, cursor?.testSession)
    let executionStarted = false
    try {
      if (visibilityRequired) {
        owner.on('minimize', hidden)
        owner.on('hide', hidden)
      } else if (throttled) {
        // Keep Chromium's two-frame settle and application timers running without focusing the view.
        page.contents.setBackgroundThrottling(false)
      }
      const frames = await this.frames(page, this.testAbort.signal)
      if (plan.viewport || plan.steps.some(step => step.action === 'resizeViewport')) {
        if (page.contents.getZoomFactor() !== 1) throw new Error('Viewport tests require browser zoom 100%.')
        this.testViewport = new BrowserTestViewport((method, params) => this.command(page, method, params, undefined, 3000), async () => {
          const top = (await this.frames(page))[0]!
          return await this.evaluate(page, top.id, 'viewport', {}, true) as TestViewport
        }, () => { if (!page.contents.isDestroyed() && page.contents.debugger.isAttached()) page.contents.debugger.detach() })
        await this.testViewport.initialize()
        if (plan.viewport) await abortable(this.testViewport.apply(plan.viewport), AbortSignal.any([signal, this.testAbort.signal]))
      }
      page.testNetwork = new BrowserTestNetwork(plan.networkFailures ?? [], origin,
        new Set(frames.filter(frame => this.httpOrigin(frame.url) === origin).map(frame => frame.id)),
        (method, params, session) => this.command(page, method, params, session, 3000), () => active() && !signal.aborted && !this.testAbort?.signal.aborted,
        plan.networkConditions)
      await page.testNetwork.start()
      executionStarted = true
      const consoleStart = this.options.console?.mark()
      this.testConsole = this.options.console ? new TestConsoleWatch(plan, page.contents.id, this.options.console) : null
      this.frameDocumentMark = 0
      const pageId = page.contents.id
      const report = await runBrowserTest(plan, page.contents.id, { active,
        ...(this.testConsole ? { console: this.testConsole } : {}),
        execute: (step, stop) => this.testStep(page, step, stop),
        progress: (step, total, label) => { Object.assign(this.testProgress, { step, total, label }); this.stepTimes.set(step, { start: Date.now() }); this.frameMarks.set(step, this.testConsole?.frames.mark() ?? 0); this.testPopups.markStep(step) },
        stopReason: () => {
          if (this.testStop) return this.testStop
          if (signal.aborted) return { reason: 'client-disconnected' }
          // No stop was recorded: read which of the run's conditions no longer holds.
          if (this.disposed) return { reason: 'disposed' }
          if (page.contents.isDestroyed()) return { reason: 'page-closed' }
          const selected = sessionPage()
          if (selected === null || cursor?.allowsPage?.(pageId) === false) return { reason: 'client-disconnected' }
          if (selected !== pageId) return { reason: 'page-selected', pageId: selected }
          return { reason: 'unknown' }
        },
        popupBranch: (step, stepNumber, deadline) => this.popupBranch(pageId, step, stepNumber, deadline, signal),
        unexpectedDialog: () => this.testUnexpectedDialog,
        checkpoint: (report, currentAction) => {
          this.testRunSteps = report.steps
          // A checkpoint without a current action follows a finished step.
          const finished = this.stepTimes.get(report.steps.length)
          if (!currentAction && finished && finished.end === undefined) finished.end = Date.now()
          const { screenshots: _screenshots, ...summary } = report
          this.testProgress.journal = structuredClone(summary)
          this.testProgress.runId = report.runId!
          this.testProgress.currentAction = currentAction
          const completed = report.steps.findLast(step => step.outcome === 'delivered' || step.delivery === 'delivered')
          if (completed) this.testProgress.lastCompletedAction = structuredClone(completed)
        },
      }, AbortSignal.any([signal, this.testAbort.signal]))
      endActivity()
      report.origin = origin
      if (this.testBlocked && report.status === 'failed' && !report.stop) report.stop = { reason: 'navigation-blocked' }
      report.testingEnabled = active() && this.testState.enabled
      await this.testViewport?.stop()
      if (this.testViewport?.evidence().cleanupFailed) report.status = 'failed'
      await page.testNetwork.stop()
      // If the transport cannot remove interception, detaching Chromium's
      // debugger removes Fetch interception rather than leaving a live rule.
      if (!page.testNetwork.cleanedUp() && !page.contents.isDestroyed() && page.contents.debugger.isAttached()) page.contents.debugger.detach()
      report.evidence = redactTestEvidence(plan, { network: page.testNetwork.evidence(), ...this.options.evidence?.(page.contents.id, report.startedAt, consoleStart),
        ...(this.testViewport ? { viewport: this.testViewport.evidence() } : {}),
        ...(plan.failOnConsoleError ? { consoleErrors: { failOnConsoleError: true, ignorePatterns: plan.consoleErrorIgnore?.length ?? 0,
          observed: 'every console message of the test page, including same-origin frames, while the run is open, recorded or not. Messages arrive asynchronously and are attributed to the step during which they arrive; workers and messages after the last step are not observed.' } } : {}),
        visibilityRequired, screenshotComparison: 'compareScreenshot steps compare pixels with a reference PNG; other screenshots require separate visual inspection' }) as Params
      const { screenshots: _screenshots, ...summary } = report
      this.testProgress.report = summary
      this.testProgress.journal = summary
      return report
    } catch (error) {
      // A helper keeps its reserved report only when a step can have run; a request rejected before
      // the run began leaves no evidence, so it must not look like an interrupted run.
      if (executionStarted && typeof error === 'object' && error !== null) {
        Object.assign(error, { executionStarted: true, ...(this.testProgress.runId ? { runId: this.testProgress.runId } : {}) })
      }
      throw error
    } finally {
      endActivity()
      owner.off('minimize', hidden)
      owner.off('hide', hidden)
      if (!visibilityRequired && throttled && !page.contents.isDestroyed()) page.contents.setBackgroundThrottling(true)
      await this.testViewport?.stop(); this.testViewport = null
      for (const [frameId] of page.contexts) {
        if (!page.contents.isDestroyed()) await this.evaluate(page, frameId, 'clearCaptures', {}, true).catch(() => {})
      }
      this.testCaptures.clear()
      this.canvasCaptures.clear()
      this.frameMarks.clear(); this.resourceSamples.clear()
      await page.testNetwork?.stop()
      if (page.testNetwork && !page.testNetwork.cleanedUp() && !page.contents.isDestroyed() && page.contents.debugger.isAttached()) page.contents.debugger.detach()
      page.testNetwork = null
      this.testConsole?.dispose(); this.testConsole = null; this.visualSamples = null; this.stepTimes.clear(); this.stepMetrics.clear()
      this.busy = false; this.testProgress.running = false; this.testProgress.currentAction = null; this.testAbort = null
      delete this.testProgress.visibilityRequired
      this.testPageId = null; this.testOrigin = null
    }
  }

  /** `popupOpener` is the page that opened this one itself (window.open or a link with a target); absent for pages a person opened. */
  add(contents: WebContents, popupOpener?: number): void {
    // A popup the test page opens while its run is open: recorded before activating it can stop the run.
    if (popupOpener !== undefined && this.testAbort && !this.testAbort.signal.aborted && this.testPageId === popupOpener) {
      this.testPopups.add(contents.id, popupOpener)
      contents.on('did-navigate', (_event, url) => this.testPopups.committed(contents.id, url))
    }
    const page: PageReader = { testNetwork: null, dialog: null, dialogRule: null, dragIntercepted: null, contents, sessions: new Map(), contexts: new Map(), frameWatchers: new Set(), requests: new Map(), ready: null, capture: 'starting', runtimeUsers: new RuntimeHolds((method, sessionId) => this.command(page, method, {}, sessionId)) }
    this.readers.set(contents.id, page)
    contents.debugger.on('detach', (_event: unknown, reason: string) => {
      this.activity.clear(contents.id)
      // The page is closing: a run on it stops as closed, even before Electron reports the page destroyed.
      if (reason === 'target closed') { page.targetClosed = true; this.pageClosed(contents.id) }
      this.recorder?.detached(contents.id)
      page.testNetwork?.detached()
      page.ready = null; page.capture = 'unavailable'; page.sessions.clear(); page.contexts.clear(); page.runtimeUsers.clear()
      this.notifyFrameChange(page, null)
      for (const pending of page.requests.values()) { pending.response.state = 'unavailable'; pending.response.reason = 'Debugger disconnected before the body was captured.' }
      page.requests.clear()
    })
    contents.debugger.on('message', (_event, method, params: Params, sessionId) => {
      void this.message(page, method, params, sessionId || undefined).catch(() => {})
    })
    contents.on('did-start-navigation', details => {
      if (!details.isSameDocument && this.testPageId === contents.id) this.captureEpoch++
      if (details.isMainFrame && !details.isSameDocument) {
        page.contexts.clear()
        this.notifyFrameChange(page, null)
        if (this.testPageId === contents.id) this.canvasCaptures.clear()
      }
    })
    // Main-page navigation must obey the origin grant. Embedded pages may load
    // other origins; the separate frame and focus guards still reject their input.
    const restrictNavigation = (event: { preventDefault: () => void; isMainFrame: boolean }, url: string): void => {
      if (!event.isMainFrame || !this.testAbort || this.testPageId !== contents.id || this.httpOrigin(url) === this.testOrigin) return
      event.preventDefault(); this.testBlocked = true
    }
    contents.on('will-frame-navigate', event => restrictNavigation(event, event.url))
    contents.on('will-redirect', (event, url) => restrictNavigation(event, url))
    contents.on('did-navigate', (_event, url) => {
      // The top document is replaced here, not when its navigation starts: until then the outgoing document can still log
      // events, and they must not count for the new one. A frame's own navigation leaves the top document's evidence alone.
      this.notifyFrameChange(page, null)
      if (this.testPageId === contents.id) this.frameDocumentMark = this.testConsole?.frames.mark() ?? 0
      if (this.testPageId !== contents.id) return
      const target = this.httpOrigin(url)
      if (target !== this.testOrigin) this.stopTest(target ? { reason: 'left-origin', origin: target } : { reason: 'left-origin', nonHttp: true })
      else this.stepNavigated = true
    })
    contents.on('did-finish-load', () => { void this.attach(page).catch(() => {}) })
    contents.once('destroyed', () => {
      if (this.testPageId === contents.id) this.stopTest({ reason: 'page-closed' })
      this.readers.delete(contents.id)
      this.clear(contents.id)
    })
    // Attach before the first request to retain response bodies without replaying it.
    void this.attach(page).catch(() => {})
  }

  /** Follows a workflow recording, or stops following one (null). */
  setRecorder(hooks: ReaderRecorderHooks | null): void {
    this.recorder = hooks
    if (hooks) this.cancelPick()
  }
  get recordingActive(): boolean { return this.recorder !== null }

  /** The recorder's way to a page's debugger: the reader's own connection and its frame sessions. */
  recorderTransport(): { attach(pageId: number): Promise<void>; sessions(pageId: number): string[]; send(pageId: number, method: string, params?: Params, sessionId?: string): Promise<Params>; runtime(pageId: number, sessionId?: string): Promise<RuntimeRelease> } {
    const page = (id: number): PageReader => {
      const page = this.readers.get(id)
      if (!page || page.contents.isDestroyed()) throw new Error('This browser page has closed.')
      return page
    }
    return {
      attach: async id => this.attach(page(id)),
      sessions: id => [...(this.readers.get(id)?.sessions.values() ?? [])],
      send: async (id, method, params = {}, sessionId) => this.command(page(id), method, params, sessionId),
      runtime: async (id, sessionId) => page(id).runtimeUsers.take(sessionId),
    }
  }

  /** Resolves once a page's capture is enabled; rejects when it cannot be. */
  async capturing(contents: WebContents): Promise<void> {
    const page = this.readers.get(contents.id)
    if (!page) throw new Error('Page is unavailable in this session.')
    await this.attach(page)
  }

  private async command(page: PageReader, method: string, params: Params = {}, sessionId?: string, timeoutMs = 10000, signal?: AbortSignal,
    acknowledgement?: CommandAcknowledgement): Promise<Params> {
    const cursor = this.cursor.getStore()
    const validate = (): void => {
      cursor?.validate()
      if (cursor?.allowsPage?.(page.contents.id) === false) throw new Error('Page is unavailable in this session.')
    }
    validate()
    if (signal?.aborted) throw new Error('Test stopped.')
    const delivery = Boolean(this.testProgress.currentAction && this.testAbort && !this.testDelivered && (method.startsWith('Input.') && method !== 'Input.setInterceptDrags' || method === 'Page.reload' || method === 'Page.navigate'))
    if (delivery) this.recordTestDelivery('uncertain')
    const clickInput = this.testProgress.currentAction && this.testDiagnostics.clickInput && method.startsWith('Input.')
    const timedOut = clickInput ? INPUT_ACK_TIMEOUT : 'Browser inspection timed out. Content may not be loaded.'
    let timer: ReturnType<typeof setTimeout> | undefined
    let replied = false
    try {
      acknowledgement?.dispatched?.()
      const result = await abortable(Promise.race([
        page.contents.debugger.sendCommand(method, params, sessionId) as Promise<Params>,
        new Promise<never>((_accept, reject) => { timer = setTimeout(() => reject(new Error(timedOut)), timeoutMs) }),
      ]), signal)
      replied = true
      if (delivery) this.recordTestDelivery(this.testInputUncertain ? 'uncertain' : 'partial')
      acknowledgement?.acknowledged()
      validate()
      return result
    } catch (error) { if (delivery && (!acknowledgement || !replied)) this.testInputUncertain = true; throw error }
    finally { if (timer) clearTimeout(timer) }
  }

  private recordTestDelivery(delivery: TestDelivery): void {
    this.testDelivery = delivery
    if (this.testProgress.currentAction) this.testProgress.currentAction.delivery = delivery
  }

  // Sent together, in order: a page with no document yet answers none of them until its first load starts, and
  // Page.enable must already be queued then, or a dialog that page opens while loading bypasses the pane and the page hangs.
  private async enable(page: PageReader, sessionId?: string): Promise<void> {
    await Promise.all([
      this.command(page, 'Network.enable', { maxTotalBufferSize: MAX_BODY_CACHE, maxResourceBufferSize: MAX_RESPONSE_BYTES, maxPostDataSize: 0 }, sessionId),
      this.command(page, 'Page.enable', {}, sessionId),
      this.command(page, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
        filter: [{ type: 'iframe', exclude: false }, { exclude: true }] }, sessionId),
    ])
  }

  private async attach(page: PageReader): Promise<void> {
    if (this.disposed || page.contents.isDestroyed()) throw new Error('This browser page has closed.')
    if (page.ready) return page.ready
    page.capture = 'starting'
    page.ready = (async () => {
      if (!page.contents.debugger.isAttached()) page.contents.debugger.attach('1.3')
      await this.enable(page)
      page.capture = 'ready'
      this.recorder?.attached(page.contents.id)
    })().catch(() => { page.ready = null; page.capture = 'unavailable'; throw new Error('Browser inspection is unavailable. If native DevTools owns the debugger, close DevTools and retry; earlier response bodies may be unavailable.') })
    return page.ready
  }

  private async message(page: PageReader, method: string, params: Params, sessionId?: string): Promise<void> {
    if (this.disposed) return
    // A recording turns the Runtime domain on; a page's console and errors already reach the browser another way.
    if (method === 'Runtime.consoleAPICalled' || method === 'Runtime.exceptionThrown') return
    if (this.recorder?.message(page.contents.id, method, params, sessionId)) return
    await page.testNetwork?.message(method, params, sessionId)
    if (method === 'Target.attachedToTarget' && params.targetInfo?.type === 'iframe') {
      if (page.sessions.size >= MAX_FRAMES) { this.recorder?.frameLimit(page.contents.id); await this.command(page, 'Target.detachFromTarget', { sessionId: String(params.sessionId) }); return }
      page.sessions.set(String(params.targetInfo.targetId), String(params.sessionId))
      await this.enable(page, String(params.sessionId))
      this.recorder?.attached(page.contents.id, String(params.sessionId))
      return
    }
    if (method === 'Target.detachedFromTarget') {
      const detached = String(params.sessionId)
      const detachedFrames: string[] = []
      for (const [frameId, session] of page.sessions) if (session === detached) {
        page.sessions.delete(frameId); page.contexts.delete(frameId); detachedFrames.push(frameId)
      }
      for (const frameId of detachedFrames) this.notifyFrameChange(page, frameId)
      this.notifyFrameChange(page, null, detached)
      page.runtimeUsers.forget(detached)
      this.recorder?.sessionDetached(page.contents.id, detached)
      return
    }
    if (method === 'Overlay.inspectNodeRequested' && !sessionId && this.picker?.pageId === page.contents.id) {
      this.picker.choose(Number.isInteger(params.backendNodeId) ? Number(params.backendNodeId) : null); return
    }
    // Chromium reports Esc in its inspect overlay this way, and the keystroke never reaches the page.
    if (method === 'Overlay.inspectModeCanceled' && !sessionId && this.picker?.pageId === page.contents.id) { this.picker.choose(null); return }
    if (method === 'Input.dragIntercepted') { if (params.data) page.dragIntercepted?.(params.data as Params); return }
    if (method === 'Page.javascriptDialogOpening') { await this.dialogOpened(page, params, sessionId); return }
    if (method === 'Page.javascriptDialogClosed') { if (page.dialog?.sessionId === sessionId) page.dialog = null; return }
    if (method === 'Page.frameDetached') {
      const frameId = typeof params.frameId === 'string' ? params.frameId : null
      if (frameId) {
        page.contexts.delete(frameId)
        this.notifyFrameChange(page, frameId)
      }
    }
    if (method === 'Page.frameNavigated') {
      const frameId = typeof params.frame?.id === 'string' ? params.frame.id : null
      if (frameId) {
        page.contexts.delete(frameId)
        this.notifyFrameChange(page, frameId)
      } else {
        page.contexts.clear()
        this.notifyFrameChange(page, null)
      }
    }
    if (method === 'Runtime.executionContextsCleared') {
      if (sessionId) {
        for (const [frameId, session] of page.sessions) if (session === sessionId) page.contexts.delete(frameId)
        this.notifyFrameChange(page, null, sessionId)
      } else {
        for (const frameId of [...page.contexts.keys()]) if (!page.sessions.has(frameId)) page.contexts.delete(frameId)
        this.notifyFrameChange(page, null, '')
      }
    }
    const key = `${sessionId ?? ''}:${String(params.requestId)}`
    if (method === 'Network.responseReceived' && this.options.recording()) {
      const response = params.response as Params
      if (!response || !/^https?:\/\//.test(String(response.url))) return
      const record: ResponseRecord = { id: `b${page.contents.id}-${++this.sequence}`, pageId: page.contents.id,
        frameId: String(params.frameId ?? ''), url: readableUrl(String(response.url)), status: Number(response.status),
        mimeType: String(response.mimeType), timestamp: new Date().toISOString(), state: 'loading', redacted: false, truncated: false }
      this.responses.set(record.id, record)
      const resourceType = String(params.type ?? '')
      if (capturableBody(record.mimeType, resourceType)) {
        page.requests.set(key, { requestId: String(params.requestId), ...(sessionId ? { sessionId } : {}), resourceType, response: record })
      } else Object.assign(record, readableResponse('', record.mimeType, resourceType))
      this.trim()
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      const pending = page.requests.get(key)
      page.requests.delete(key)
      if (!pending || !this.responses.has(pending.response.id)) return
      const record = pending.response
      if (method === 'Network.loadingFailed') { record.state = 'unavailable'; record.reason = 'Request failed or was cancelled.'; return }
      if (!this.options.recording()) { record.state = 'unavailable'; record.reason = 'Capture was paused before the response completed.'; return }
      if (Number(params.encodedDataLength) > MAX_RESPONSE_BYTES) { record.state = 'unavailable'; record.reason = 'Response exceeds capture limit.'; record.truncated = true; return }
      // Avoid even retrieving other bodies (login HTML, page scripts, binary attachments).
      if (!capturableBody(record.mimeType, pending.resourceType)) {
        Object.assign(record, readableResponse('', record.mimeType, pending.resourceType)); return
      }
      try {
        const body = await this.command(page, 'Network.getResponseBody', { requestId: pending.requestId }, pending.sessionId)
        if (this.disposed || !this.responses.has(record.id)) return
        if (!this.options.recording()) { record.state = 'unavailable'; record.reason = 'Capture was paused before the body was retained.'; return }
        const raw = body.base64Encoded ? Buffer.from(String(body.body), 'base64').toString('utf8') : String(body.body)
        Object.assign(record, readableResponse(raw, record.mimeType, pending.resourceType))
        this.trim()
      } catch { record.state = 'unavailable'; record.reason = 'Body was not retained by Chromium, was too large, or the debugger disconnected. No request was replayed.' }
    }
  }

  /** While a test runs, a dialog is answered by the step that expected it, or dismissed and reported. Otherwise it waits for the user. */
  private async dialogOpened(page: PageReader, params: Params, sessionId?: string): Promise<void> {
    const type = String(params.type ?? 'alert')
    const raw = String(params.message ?? '')
    const message = sanitizedText(raw).slice(0, 500)
    const close = type === 'beforeunload' ? this.closeGuards.get(page.contents.id) : undefined
    if (close) {
      try {
      const accept = await close.confirm().catch(() => false)
      if (page.contents.isDestroyed()) return
      await this.command(page, 'Page.handleJavaScriptDialog', { accept }, sessionId)
      if (!accept) {
        // The renderer must finish cancelling before another close can be sent.
        await this.command(page, 'Runtime.evaluate', { expression: 'void 0', returnByValue: true }, sessionId)
        close.cancelled()
      }
      } catch (error) { close.failed(error) }
      return
    }
    const testing = this.testAbort !== null && this.testPageId === page.contents.id
    const rule = page.dialogRule
    if (!testing && !rule) {
      page.dialog = { type, message, ...(sessionId ? { sessionId } : {}) }
      return
    }
    const spec = rule?.spec
    const matches = Boolean(spec && (!spec.message || raw.includes(spec.message)))
    if (!spec) this.testUnexpectedDialog = `The page opened a ${type} dialog (“${message}”) that no step expected, so it was dismissed. Add a dialog field to the step that triggers it.`
    else if (!matches) this.testUnexpectedDialog = `The page opened a ${type} dialog (“${message}”) whose text does not contain the expected message, so it was dismissed.`
    const accept = Boolean(spec && matches && spec.accept)
    if (rule && spec && matches) rule.handled = { type, message, accepted: accept }
    await this.command(page, 'Page.handleJavaScriptDialog', { accept }, sessionId)
  }

  /** The selected page when a dialog holds it, else another page a dialog holds: no waiting dialog stays out of sight. */
  private dialogPage(pageId?: number, allowedPageIds?: ReadonlySet<number>): PageReader | undefined {
    const pages = this.availablePages().filter(page => this.cursor.getStore()
      || (allowedPageIds ? allowedPageIds.has(page.id) : this.options.panelAllowsPage?.(page.id) !== false))
    const preferred = this.readers.get(pageId ?? this.activeId())
    if (preferred?.dialog && pages.includes(preferred.contents)) return preferred
    return [...this.readers.values()].find(page => page.dialog && pages.includes(page.contents))
  }

  /** The dialog waiting for the user, and the page it holds. */
  get pendingDialog(): { type: string; message: string; pageId: number } | null {
    return this.pendingDialogFor()
  }

  pendingDialogFor(pageId?: number, allowedPageIds?: ReadonlySet<number>): { type: string; message: string; pageId: number } | null {
    const page = this.dialogPage(pageId, allowedPageIds)
    return page?.dialog ? { type: page.dialog.type, message: page.dialog.message, pageId: page.contents.id } : null
  }

  get isBusy(): boolean { return this.busy }

  get windowMoveBusy(): boolean {
    return this.busy || this.testProgress.running || this.picking || [...this.readers.values()].some(page => page.dialog !== null)
  }

  async answerDialog(accept: boolean, pageId?: number, callerPageId?: number, allowedPageIds?: ReadonlySet<number>): Promise<void> {
    const page = this.dialogPage(callerPageId, allowedPageIds)
    if (!page?.dialog) throw new Error('No page dialog is waiting.')
    if (pageId !== undefined && pageId !== page.contents.id) throw new Error('The displayed dialog changed.')
    const dialog = page.dialog
    page.dialog = null
    await this.command(page, 'Page.handleJavaScriptDialog', { accept }, dialog.sessionId)
  }

  private trim(): void {
    let bytes = 0
    for (const record of this.responses.values()) bytes += JSON.stringify(record).length * 2
    while (this.responses.size > MAX_RESPONSES || bytes > MAX_BODY_CACHE) {
      const id = this.responses.keys().next().value
      if (!id) break
      bytes -= JSON.stringify(this.responses.get(id)).length * 2
      this.responses.delete(id)
      for (const page of this.readers.values()) for (const [key, pending] of page.requests) if (pending.response.id === id) page.requests.delete(key)
    }
  }

  clear(pageId?: number): void {
    for (const [id, record] of this.responses) if (pageId === undefined || record.pageId === pageId) this.responses.delete(id)
    for (const [id, page] of this.readers) if (pageId === undefined || id === pageId) page.requests.clear()
  }

  private page(id?: string): PageReader {
    if (id !== undefined && !/^[1-9]\d*$/.test(id)) throw new Error('Invalid browser page ID.')
    const page = this.readers.get(id === undefined ? this.activeId() : Number(id))
    if (!page || page.contents.isDestroyed() || !this.availablePages().includes(page.contents)) throw new Error('Page is unavailable in this session.')
    return page
  }

  private assertNoDialog(page: PageReader): void {
    if (page.dialog) throw new Error(`A page dialog is waiting for the user: ${page.dialog.type} “${page.dialog.message}”. Ask them to answer it in the browser pane, then retry.`)
  }

  private async frames(page: PageReader, signal?: AbortSignal): Promise<Frame[]> {
    this.assertNoDialog(page)
    await abortable(this.attach(page), signal)
    const result = await this.command(page, 'Page.getFrameTree', {}, undefined, 10000, signal)
    const frames: Frame[] = []
    const walk = (tree: FrameTree): void => {
      if (frames.length >= MAX_FRAMES) return
      frames.push(tree.frame)
      for (const child of tree.childFrames ?? []) walk(child)
    }
    if (result.frameTree) walk(result.frameTree as FrameTree)
    // OOPIFs have their own CDP session. Include their frame trees as well.
    for (const session of new Set(page.sessions.values())) {
      try {
        const child = await this.command(page, 'Page.getFrameTree', {}, session, 10000, signal)
        const start = frames.length
        if (child.frameTree) walk(child.frameTree as FrameTree)
        for (const frame of frames.slice(start)) page.sessions.set(frame.id, session)
      } catch (error) { if (signal?.aborted) throw error /* A child may have navigated or detached. */ }
    }
    return [...new Map(frames.map(frame => [frame.id, frame])).values()]
  }

  private async isolatedContext(page: PageReader, frameId: string, signal?: AbortSignal): Promise<number> {
    let contextId = page.contexts.get(frameId)
    if (!contextId) {
      const world = await this.command(page, 'Page.createIsolatedWorld', { frameId, worldName: 'desktop-browser-reader', grantUniveralAccess: false }, page.sessions.get(frameId), 10000, signal)
      contextId = Number(world.executionContextId)
      page.contexts.set(frameId, contextId)
    }
    return contextId
  }

  private async evaluateWithTopLayer(page: PageReader, sessionId: string | undefined, contextId: number, options: {
    groupPrefix: string
    includeNode: (node: Params) => boolean
    functionDeclaration: string
    resolveError: string
    /** Sample in the last renderer call, after the top layer is known, and leave cleanup off the path to any dispatch. */
    evidenceLast?: boolean
  }, signal?: AbortSignal): Promise<{ changed: boolean; evidence: Params | null }> {
    const objectGroup = `${options.groupPrefix}-${randomBytes(16).toString('hex')}`
    const resolved = new Map<number, string | null>()
    const read = async (inspect: boolean, retry = true): Promise<{ ids: number[]; evidence: Params | null }> => {
      const { nodeIds } = await this.command(page, 'DOM.getTopLayerElements', {}, sessionId, 10000, signal) as { nodeIds?: number[] }
      if (!Array.isArray(nodeIds)) throw new Error('The browser returned an invalid top-layer element list.')
      const ids: number[] = [], elements: { objectId: string }[] = []
      try {
        for (const nodeId of nodeIds) {
          let objectId = resolved.get(nodeId)
          if (objectId === undefined) {
            const { node } = await this.command(page, 'DOM.describeNode', { nodeId, depth: 0 }, sessionId, 10000, signal)
            objectId = null
            if (node && options.includeNode(node)) {
              const { object } = await this.command(page, 'DOM.resolveNode', { nodeId, executionContextId: contextId, objectGroup }, sessionId, 10000, signal)
              // Chromium returns a null remote object when this world cannot access a node from another origin.
              if (!(object?.subtype === 'null' && object.value === null)) {
                const remoteId: unknown = object?.objectId
                if (typeof remoteId !== 'string' || !remoteId) throw new Error(options.resolveError)
                objectId = remoteId
              }
            }
            resolved.set(nodeId, objectId)
          }
          if (objectId) { ids.push(nodeId); elements.push({ objectId }) }
        }
      } catch (error) {
        // A disappearing node (such as a removed iframe's backdrop) can invalidate IDs after enumeration.
        if (retry && !signal?.aborted && error instanceof Error && /(?:Could not find node with given id|No node with given id found)$/.test(error.message)) {
          return read(inspect, false)
        }
        throw error
      }
      const result = await this.command(page, 'Runtime.callFunctionOn', {
        executionContextId: contextId, arguments: [{ value: inspect }, { value: ids }, ...elements],
        functionDeclaration: options.functionDeclaration,
        returnByValue: true, userGesture: false,
      }, sessionId, 10000, signal)
      if (result.exceptionDetails || !result.result?.value) throw new Error('The inspected document is unavailable.')
      return result.result.value
    }
    let before: Awaited<ReturnType<typeof read>>, after: Awaited<ReturnType<typeof read>>
    try {
      await this.command(page, 'DOM.enable', {}, sessionId, 10000, signal)
      // The DOM agent needs a bound document before it can return frontend node IDs.
      await this.command(page, 'DOM.getDocument', { depth: 0 }, sessionId, 10000, signal)
      before = await read(!options.evidenceLast)
      after = await read(!!options.evidenceLast)
    } finally {
      // Both cleanup commands are sent now, back to back (command() sends synchronously), so CDP's per-session FIFO
      // order puts this DOM.disable ahead of any later DOM.enable even when the caller does not wait for it.
      const cleanup = Promise.all([
        this.command(page, 'Runtime.releaseObjectGroup', { objectGroup }, sessionId, 1000).catch(() => {}),
        this.command(page, 'DOM.disable', {}, sessionId, 1000).catch(() => {}),
      ])
      if (!options.evidenceLast) await cleanup
    }
    const changed = before.ids.length !== after.ids.length || before.ids.some((id, index) => id !== after.ids[index])
    return { changed, evidence: options.evidenceLast ? after.evidence : before.evidence }
  }

  private async evaluateInspect(page: PageReader, sessionId: string | undefined, contextId: number, expression: string, signal?: AbortSignal): Promise<Params> {
    let outcome: { changed: boolean; evidence: Params | null }
    try {
      outcome = await this.evaluateWithTopLayer(page, sessionId, contextId, {
        groupPrefix: 'desktop-inspect',
        // Backdrops and other non-dialog top-layer elements cannot be the active HTML modal.
        includeNode: node => node.localName === 'dialog',
        resolveError: 'The browser could not resolve a top-layer dialog.',
        // The session can include several documents. Match HTML dialogs: fullscreen elements can also match :modal.
        functionDeclaration: `function (inspect, nodeIds, ...dialogs) {
          const ids = [];
          let modal = null;
          for (const [index, node] of dialogs.entries()) {
            if (node.ownerDocument === document && node.isConnected && node.namespaceURI === 'http://www.w3.org/1999/xhtml'
              && node.matches('dialog:modal')) {
              ids.push(nodeIds[index]);
              modal = node;
            }
          }
          return { ids, evidence: inspect ? ${expression} : null };
        }`,
      }, signal)
    } catch (error) {
      if (signal?.aborted) throw error
      throw new Error('The browser could not inspect the modal top layer. Read the frame again.', { cause: error })
    }
    if (outcome.changed) throw new Error('The modal top layer changed during inspection. Read the frame again.')
    if (!outcome.evidence) throw new Error('The inspected document is unavailable.')
    return outcome.evidence
  }

  /**
   * input: a canvas-region input point. Its lookup may run after a press, so only a failure to read the top layer itself becomes
   * top-layer-unavailable; timeouts, lost contexts and a gone document keep messages the runner classifies (press delivered,
   * page navigated) instead of being collapsed into a retry-the-inspection code.
   */
  private async evaluateCanvasBounds(page: PageReader, sessionId: string | undefined, contextId: number, expression: string, signal?: AbortSignal,
    input = false, preserveTimeout = false): Promise<Params> {
    let outcome: { changed: boolean; evidence: Params | null }
    try {
      outcome = await this.evaluateWithTopLayer(page, sessionId, contextId, {
        groupPrefix: 'desktop-canvas-top-layer',
        evidenceLast: true,
        includeNode: node => node.nodeType === 1 && !node.pseudoType,
        resolveError: 'The browser could not resolve a top-layer element.',
        functionDeclaration: `function (inspect, nodeIds, ...nodes) {
          const ids = [];
          const topLayer = [];
          for (const [index, node] of nodes.entries()) {
            if (node.ownerDocument === document && node.isConnected) {
              ids.push(nodeIds[index]);
              topLayer.push(node);
            }
          }
          return { ids, evidence: inspect ? ${expression} : null };
        }`,
      }, signal)
    } catch (error) {
      if (signal?.aborted || preserveTimeout && inspectionStatus(error, false) === 'timed-out') throw error
      if (input) {
        const message = error instanceof Error ? error.message : ''
        if (message === 'The inspected document is unavailable.') throw new Error('Control or snapshot is stale or unavailable. Read the frame again.', { cause: error })
        if (!/^The browser (?:could not resolve a top-layer element|returned an invalid top-layer element list)\./.test(message)) throw error
      }
      return { code: 'top-layer-unavailable' }
    }
    if (outcome.changed) return { code: 'canvas-moved' }
    if (!outcome.evidence) return { code: 'top-layer-unavailable' }
    return outcome.evidence
  }

  private async readBodyScrollport(page: PageReader, sessionId: string | undefined, contextId: number, token: string,
    input: boolean, preserveTimeout: boolean, signal?: AbortSignal): Promise<boolean> {
    try {
      // IntersectionObserver reports the actual scrollport, including any scrollbar it currently shows.
      const result = await this.command(page, 'Runtime.evaluate', { contextId, returnByValue: true, awaitPromise: true, userGesture: false,
        expression: `(${measureBodyScrollport.toString()})(${JSON.stringify(token)},(${bodyScrollportLayout.toString()}))`,
      }, sessionId, 10000, signal)
      return !result.exceptionDetails
    } catch (error) {
      if (signal?.aborted || input || preserveTimeout && inspectionStatus(error, false) === 'timed-out') throw error
      return false
    }
  }

  private async evaluate(page: PageReader, frameId: string, operation: string, args: Params, testing = false, signal?: AbortSignal,
    preserveTimeout = false): Promise<any> {
    this.assertNoDialog(page)
    const sessionId = page.sessions.get(frameId)
    const contextId = await this.isolatedContext(page, frameId, signal)
    const inspect = testing && operation === 'inspectElement'
    // Canvas-region input points share the top-layer context of region resolution, so both stop their ancestor walks alike.
    const canvasBounds = testing && (operation === 'canvasBounds' || operation === 'canvasRegion' || operation === 'target' && !!args.canvasPoint)
    const bodyScrollportToken = canvasBounds && operation !== 'canvasBounds' ? randomBytes(16).toString('hex') : undefined
    const extraArguments = inspect ? ',modal' : canvasBounds ? `,null,topLayer,(${bodyScrollportLayout.toString()})` : ''
    const expressionFor = (values: Params): string => `(${(testing ? browserTestScript : browserReadScript).toString()})(${JSON.stringify(operation)},${JSON.stringify({ ...values, deadline: Date.now() + 8000 })},(${browserPrivateElements.toString()})(${JSON.stringify(CREDENTIAL_PATTERN_SOURCE)})${extraArguments})`
    const expression = expressionFor({ ...args, bodyScrollportToken })
    if (inspect) return this.evaluateInspect(page, sessionId, contextId, expression, signal)
    if (canvasBounds) {
      const input = operation === 'target'
      let result = await this.evaluateCanvasBounds(page, sessionId, contextId, expression, signal, input, preserveTimeout)
      if (result.code === 'body-scrollport-needed' && bodyScrollportToken) {
        const observed = await this.readBodyScrollport(page, sessionId, contextId, bodyScrollportToken, input, preserveTimeout, signal)
        result = await this.evaluateCanvasBounds(page, sessionId, contextId,
          expressionFor({ ...args, useBodyScrollport: observed, bodyScrollportToken: observed ? bodyScrollportToken : undefined }), signal, input, preserveTimeout)
      }
      if (operation !== 'target' || !result.code || result.error) return result
      return result.code === 'canvas-moved'
        ? { code: 'stale-geometry', error: 'The top layer changed during the action. Inspect the canvas region again.' }
        : { code: result.code, error: canvasRegionMessage(String(result.code), String(args.region?.name ?? '')) }
    }
    const timeoutMs = testing && operation === 'settle' && args.action === 'fill' ? 4000
      : operation === 'mask' || testing && operation === 'settle' ? 1500
      : testing && (operation === 'invalidate' || operation === 'clearImageTarget') ? 1000 : 10000
    const result = await this.command(page, 'Runtime.evaluate', {
      expression, contextId, returnByValue: true, awaitPromise: operation === 'mask' || testing && operation === 'settle', userGesture: false,
    }, sessionId, timeoutMs, signal)
    if (result.exceptionDetails) throw new Error('Control or snapshot is stale or unavailable. Read the frame again.')
    return result.result?.value
  }

  private async runDiscoverAfter(
    page: PageReader,
    step: BrowserTestStep,
    result: TestObservation,
    signal: AbortSignal,
    stepCaptureEpoch: number,
    stepFrameChanged: (frameId: string) => boolean,
    initialContexts: Map<string, number>,
  ): Promise<TestObservation> {
    if (result.data?.inspection && typeof result.data.inspection === 'object') {
      return {
        ...result,
        detail: [result.detail, 'Follow-up discovery was not run.'].filter(Boolean).join(' '),
        data: { ...result.data, inspection: { ...(result.data.inspection as Params), discoverAfter: 'not-run' } },
      }
    }
    const checkRunState = (): void => {
      if (this.testUnexpectedDialog) throw new Error(this.testUnexpectedDialog)
      if (signal.aborted || this.disposed || page.contents.isDestroyed() || this.activeId() !== page.contents.id || this.testPageId !== page.contents.id) {
        throw new Error('Test stopped or the selected page changed.')
      }
      if (this.testBlocked) throw new Error('Test navigation outside the enabled origin was blocked.')
      this.checkTestOrigin(page.contents.getURL())
    }
    let targetFrameId: string | undefined = step.frame
    let isTopFrame = step.frame === undefined
    let frameVanished = false
    let discoverInvoked = false
    let settleWatcher: ((frameId: string | null, sessionId?: string) => void) | null = null
    try {
      checkRunState()
      const frames = await this.frames(page, signal)
      checkRunState()
      const frame = frames.find(candidate => candidate.id === (step.frame ?? frames[0]?.id))
      if (!frame) {
        frameVanished = true
        throw new Error('Frame is unavailable in the selected page.')
      }
      targetFrameId = frame.id
      isTopFrame = frame.id === frames[0]?.id
      const targetSession = page.sessions.get(frame.id) ?? ''
      let targetChangedAfterSettle = false
      settleWatcher = (changedFrameId, changedSessionId) => {
        if (changedFrameId === frame.id || changedFrameId === null && (changedSessionId === undefined || changedSessionId === targetSession)) {
          targetChangedAfterSettle = true
        }
      }
      page.frameWatchers.add(settleWatcher)
      const settleToken = randomBytes(16).toString('hex')
      const settled = await this.evaluate(page, frame.id, 'settle', { settleToken }, true, signal) as Params
      checkRunState()
      const settledContextId = page.contexts.get(frame.id)
      if (!settled?.painted) {
        const contextChanged = initialContexts.has(frame.id) && settledContextId !== initialContexts.get(frame.id)
        const refsInvalidated = this.stepNavigated || stepFrameChanged(frame.id) || contextChanged || (!isTopFrame && this.captureEpoch !== stepCaptureEpoch)
        return {
          ...result,
          passed: true,
          detail: [result.detail || `${ACTION_NOUNS[step.action] ?? 'Input'} delivered.`, 'Follow-up discovery skipped because the page did not paint within 500 ms.'].filter(Boolean).join(' '),
          data: {
            ...result.data,
            inspection: {
              status: 'timed-out',
              phase: 'after delivery (discoverAfter)',
              reason: 'Page did not paint within 500 ms before follow-up discovery.',
              refsInvalidated,
            },
          },
        }
      }
      const documentChanged = (): boolean => targetChangedAfterSettle
        || settledContextId === undefined || page.contexts.get(frame.id) !== settledContextId
      if (documentChanged()) throw new Error('Target document changed during follow-up discovery. Read the frame again.')
      discoverInvoked = true
      const discovery = await this.discoverTargets(page, frame.id, signal, settleToken)
      checkRunState()
      if (documentChanged()) throw new Error('Target document changed during follow-up discovery. Read the frame again.')
      // Recheck live document/generation identity in the settled world so a slow navigation that started
      // before settle and committed while discovery was in flight cannot return the outgoing document's refs,
      // while unrelated child-frame navigations leave the target frame's world intact.
      const verified = await this.evaluate(page, frame.id, 'verifyDiscovery', { generation: discovery.generation }, true, signal) as Params
      checkRunState()
      if (verified?.error || documentChanged()) throw new Error(String(verified?.error ?? 'Target document changed during follow-up discovery. Read the frame again.'))
      return { ...result, data: { ...result.data, discovery } }
    } catch (error) {
      checkRunState()
      const navigated = this.stepNavigated && step.action !== 'navigate'
      const status = discoverAfterInspectionStatus(error, navigated)
      if (discoverInvoked && targetFrameId && !frameVanished && page.contexts.has(targetFrameId)) {
        await this.evaluate(page, targetFrameId, 'invalidate', {}, true, signal).catch(() => {})
        checkRunState()
      }
      const contextChanged = targetFrameId !== undefined && initialContexts.has(targetFrameId) && page.contexts.get(targetFrameId) !== initialContexts.get(targetFrameId)
      const targetCommitChanged = targetFrameId !== undefined && stepFrameChanged(targetFrameId)
      const refsInvalidated = discoverInvoked || this.stepNavigated || targetCommitChanged || frameVanished || contextChanged || (!isTopFrame && this.captureEpoch !== stepCaptureEpoch)
      const reason = error instanceof Error ? error.message : 'Follow-up discovery failed.'
      const suffix = status === 'timed-out' ? 'Follow-up discovery timed out.'
        : status === 'page-navigated' ? 'The page then navigated within its origin, so follow-up discovery was not completed.'
          : status === 'stale' ? 'Follow-up discovery found the target frame or document replaced.'
            : 'Follow-up discovery was unavailable.'
      return {
        ...result,
        passed: true,
        detail: [result.detail || `${ACTION_NOUNS[step.action] ?? 'Input'} delivered.`, suffix].filter(Boolean).join(' '),
        data: { ...result.data, inspection: { status, phase: 'after delivery (discoverAfter)', reason, refsInvalidated } },
      }
    } finally {
      if (settleWatcher) page.frameWatchers.delete(settleWatcher)
    }
  }

  /** Resolves the step's canvas region in the top frame. `reference` pins the canvas: a replaced canvas reports canvas-replaced. */
  private async resolveCanvasRegion(page: PageReader, frameId: string, step: BrowserTestStep, reference: string | undefined, requireReference: boolean,
    signal: AbortSignal, { list = false, preserveTimeout = false, discardFailure = false } = {}): Promise<Params> {
    const token = randomBytes(16).toString('hex')
    const result = await this.evaluate(page, frameId, 'canvasRegion', {
      ...step, reference, requireReference, allowedOrigin: this.testOrigin, list, regionToken: token,
    }, true, signal, preserveTimeout) as Params
    if (result?.error) throw new Error(String(result.error))
    // The top layer changed while it was read: whatever the region was then, it is not current.
    if (result?.code === 'canvas-moved') return { code: 'stale-geometry' }
    const { regionToken, ...observation } = result ?? {}
    if (observation.code && discardFailure) return { code: observation.code }
    if (regionToken === undefined) {
      switch (observation.code) {
        case 'page-not-painting':
        case 'ambiguous-canvas':
        case 'hidden-canvas':
        case 'canvas-replaced':
        case 'top-layer-unavailable':
          return { code: observation.code }
        case 'unsupported-canvas':
          return { code: observation.code, ...(observation.protected === true ? { protected: true } : {}) }
      }
    }
    const unverified = regionToken === token
      ? await this.canvasRenderingUnverified(page, frameId, token, signal, preserveTimeout)
      : 'The canvas could not be verified.'
    return unverified ? { code: 'unsupported-canvas', reason: unverified } : observation
  }

  /**
   * Why the rendering of the canvas the last region resolution found cannot be trusted, or null. Chromium, not the page,
   * reports slot assignment (including slots in closed shadow roots, whose wrappers the page cannot inspect) and the rendered
   * quad, which must be one upright, axis-aligned rectangle.
   */
  private async canvasRenderingUnverified(page: PageReader, frameId: string, token: string, signal: AbortSignal, preserveTimeout: boolean): Promise<string | null> {
    const sessionId = page.sessions.get(frameId)
    const objectGroup = `desktop-canvas-ancestry-${token}`
    try {
      const contextId = await this.isolatedContext(page, frameId, signal)
      const handle = await this.command(page, 'Runtime.evaluate', { contextId, objectGroup, returnByValue: false,
        expression: `(() => {
          const entry = globalThis.__desktopRegionCanvas;
          if (entry?.token !== ${JSON.stringify(token)}) return null;
          delete globalThis.__desktopRegionCanvas;
          return entry.canvas;
        })()` }, sessionId, 10000, signal)
      const objectId: unknown = handle.result?.objectId
      if (typeof objectId !== 'string' || !objectId || handle.exceptionDetails) return 'The canvas could not be verified.'
      // Every ancestor the page walked to through its DOM parent (it saw no assigned slot) must be unslotted for Chromium too.
      const chain = await this.command(page, 'Runtime.callFunctionOn', { objectId, objectGroup, returnByValue: false,
        functionDeclaration: `function () {
          const chain = [];
          for (let node = this; node;) {
            if (node.assignedSlot) { node = node.assignedSlot; continue }
            chain.push(node);
            const root = node.getRootNode();
            node = node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
          }
          return chain;
        }` }, sessionId, 10000, signal)
      const chainId: unknown = chain.result?.objectId
      if (typeof chainId !== 'string' || chain.exceptionDetails) return 'The canvas ancestry could not be verified.'
      const { result: entries } = await this.command(page, 'Runtime.getProperties', { objectId: chainId, ownProperties: true }, sessionId, 10000, signal) as { result?: Params[] }
      const elements = (entries ?? []).filter(entry => /^\d+$/.test(String(entry.name)) && typeof entry.value?.objectId === 'string').map(entry => String(entry.value.objectId))
      if (!elements.length) return 'The canvas ancestry could not be verified.'
      const described = await Promise.all(elements.map(id => this.command(page, 'DOM.describeNode', { objectId: id, depth: 0 }, sessionId, 10000, signal) as Promise<{ node?: Params }>))
      if (described.some(({ node }) => !node || node.assignedSlot)) return 'The canvas is rendered through a slot in a closed shadow root, whose wrappers cannot be checked.'
      const { quads } = await this.command(page, 'DOM.getContentQuads', { objectId }, sessionId, 10000, signal) as { quads?: number[][] }
      if (!Array.isArray(quads) || quads.length !== 1) return 'The canvas is not rendered as one rectangle.'
      const [x1, y1, x2, y2, x3, y3, x4, y4] = quads[0]!
      // Corners come in the element's own order (top-left, top-right, bottom-right, bottom-left), so any rotation shows.
      const upright = [x1, y1, x2, y2, x3, y3, x4, y4].every(value => Number.isFinite(value))
        && x2! > x1! && x3! > x4! && y4! > y1! && y3! > y2!
        && Math.abs(y2! - y1!) < 0.5 && Math.abs(y3! - y4!) < 0.5 && Math.abs(x4! - x1!) < 0.5 && Math.abs(x3! - x2!) < 0.5
      return upright ? null : 'The canvas is rendered rotated, mirrored or skewed.'
    } catch (error) {
      if (signal.aborted || preserveTimeout && inspectionStatus(error, false) === 'timed-out') throw error
      return 'The canvas rendering could not be verified.'
    } finally {
      void this.command(page, 'Runtime.releaseObjectGroup', { objectGroup }, sessionId, 1000).catch(() => {})
    }
  }

  /**
   * Fails the step with a canvas-region code; data.canvasRegion carries the code and what was observed. A failure the page
   * script described (an input point's) keeps that message, so the runner still recognizes a press that was already sent.
   */
  private regionFailure(step: BrowserTestStep, result: Params, extra: Params = {}): never {
    const { code, reason, error, ...observed } = result
    this.testDiagnostics.canvasRegion = { ...this.testDiagnostics.canvasRegion, name: step.canvasRegion, ...observed, ...extra, code }
    throw new Error(typeof error === 'string' && error ? error : canvasRegionMessage(String(code), step.canvasRegion, typeof reason === 'string' ? reason : undefined))
  }

  /**
   * Before any input of a canvas-region pointer step (modifier keys included): the page must be shown and painting, the region
   * must resolve on exactly one public canvas in the top frame of the enabled origin, match regionBounds when given, and the
   * first input point must be on that canvas, inside the viewport and uncovered. The canvas is pinned for the rest of the step.
   */
  private async canvasRegionPreflight(page: PageReader, step: BrowserTestStep, signal: AbortSignal): Promise<void> {
    const ensure = (): void => {
      if (this.testUnexpectedDialog) throw new Error(this.testUnexpectedDialog)
      if (signal.aborted || this.disposed || page.contents.isDestroyed() || this.activeId() !== page.contents.id || this.testPageId !== page.contents.id) throw new Error('Test stopped or the selected page changed.')
      if (!this.shown(page.contents.id)) throw new Error('Show the selected page to run test interactions.')
      if (this.testBlocked) throw new Error('Test navigation outside the enabled origin was blocked.')
      this.checkTestOrigin(page.contents.getURL())
    }
    ensure()
    const frames = await this.frames(page, signal)
    const top = frames[0]
    if (!top || top.parentId || top.securityOrigin !== this.testOrigin || this.httpOrigin(top.url) !== this.testOrigin) throw new Error('Test input frame is outside the enabled origin.')
    ensure()
    // A hidden page throttles the probe's own 500 ms timer, so its answer can arrive after the evaluation timeout: no frame either way.
    const painted = await (this.evaluate(page, top.id, 'settle', {}, true, signal) as Promise<Params>)
      .then(result => !!result?.painted, error => { if (signal.aborted || !/timed out/i.test(String((error as Error)?.message))) throw error; return false })
    if (!painted) {
      this.testDiagnostics.painting = { code: 'page-not-painting' }
      this.regionFailure(step, { code: 'page-not-painting' }, { phase: 'before input' })
    }
    ensure()
    const reference = randomBytes(16).toString('hex')
    const region = await this.resolveCanvasRegion(page, top.id, step, reference, false, signal)
    ensure()
    if (region.code) this.regionFailure(step, region, { phase: 'before input' })
    const baseline: ResolvedRegion = { name: String(region.name), bounds: region.bounds, content: region.content }
    this.testDiagnostics.canvasRegion = { name: baseline.name, bounds: baseline.bounds, content: baseline.content, viewportWidth: region.viewportWidth,
      viewportHeight: region.viewportHeight, devicePixelRatio: region.devicePixelRatio, hit: region.hit }
    if (step.regionBounds) {
      const { tolerance = 0.5, ...expected } = step.regionBounds
      if (!sameRegionBounds(baseline.bounds, expected, tolerance)) this.regionFailure(step, { code: 'stale-geometry' }, { phase: 'before input', expected, tolerance })
    }
    if (step.action === 'drag') {
      const outside = regionPathOutside(baseline, step.path!)
      if (outside !== null) this.regionFailure(step, { code: 'region-path-outside' }, { phase: 'before input', pathPoint: outside + 1 })
    }
    const first = regionCanvasPoint(baseline, step, step.action === 'drag' ? step.path![0] : undefined)
    const point = await this.evaluate(page, top.id, 'target', { ...step, reference, requireReference: true, allowedOrigin: this.testOrigin,
      canvasPoint: first, offset: null, relativeOffset: null, scroll: false, dragPoint: step.action === 'drag' ? 'path point 1' : undefined }, true, signal) as Params
    ensure()
    if (point?.code) this.regionFailure(step, point, { phase: 'before input' })
    if (point?.error) throw new Error(String(point.error))
    this.regionRun = { reference, frameId: top.id, baseline }
  }

  private async testStep(page: PageReader, step: BrowserTestStep, signal: AbortSignal): Promise<TestObservation> {
    this.testDelivery = 'not-attempted'; this.testInputUncertain = false; this.testDiagnostics = {}; this.testDelivered = false; this.testPendingCheck = null; this.stepNavigated = false
    const clickInput: ClickInput | undefined = step.action === 'click' || step.action === 'doubleClick' ? { phase: 'before-press' } : undefined
    if (clickInput) this.testDiagnostics.clickInput = clickInput
    this.regionRun = null
    const stepCaptureEpoch = this.captureEpoch
    const initialContexts = step.discoverAfter ? new Map(page.contexts) : null
    const initialSessions = step.discoverAfter ? new Map(page.sessions) : null
    let stepMainChanged = false
    const stepChangedFrames = step.discoverAfter ? new Set<string>() : null
    const stepChangedSessions = step.discoverAfter ? new Set<string>() : null
    const stepWatcher: ((frameId: string | null, sessionId?: string) => void) | null = step.discoverAfter ? (frameId, sessionId) => {
      if (frameId === null && sessionId === undefined) stepMainChanged = true
      else if (frameId === null) stepChangedSessions!.add(sessionId!)
      else stepChangedFrames!.add(frameId)
    } : null
    if (stepWatcher) page.frameWatchers.add(stepWatcher)
    const stepFrameChanged = (frameId: string): boolean => {
      if (stepMainChanged || stepChangedFrames?.has(frameId)) return true
      const session = initialSessions?.get(frameId) ?? page.sessions.get(frameId) ?? ''
      return Boolean(stepChangedSessions?.has(session))
    }
    const rule: DialogRule = { ...(step.dialog ? { spec: step.dialog } : {}), handled: null }
    page.dialogRule = rule
    const held: { key: string; code: number; bit: number }[] = []
    const modifiers = { Alt: { key: 'Alt', code: 18, bit: 1 }, Control: { key: 'Control', code: 17, bit: 2 }, Meta: { key: 'Meta', code: 91, bit: 4 }, Shift: { key: 'Shift', code: 16, bit: 8 } }
    let cleanupFailed = false
    const release = async (): Promise<void> => {
      while (held.length) {
        const key = held.pop()!
        if (!page.contents.isDestroyed()) await this.command(page, 'Input.dispatchKeyEvent', { type: 'keyUp', key: key.key, windowsVirtualKeyCode: key.code, modifiers: held.reduce((mask, key) => mask | key.bit, 0) }, undefined, 1000).catch(() => { cleanupFailed = true })
      }
      if (cleanupFailed) {
        if (clickInput && this.testDelivered) {
          this.testDiagnostics.modifierCleanup = { status: 'uncertain' }
          this.testPendingCheck = 'modifier release was not confirmed'
          throw new Error(`${ACTION_NOUNS[step.action]} delivered. Modifier release could not be confirmed.`)
        }
        throw Object.assign(new Error('Modifier release could not be confirmed; input delivery is uncertain. Inspect the journal before retrying.'), { delivery: 'uncertain', data: this.testDiagnostics })
      }
    }
    this.markDelivered = async () => {
      await release()
      this.testDelivered = true
      this.recordTestDelivery('delivered')
    }
    try {
      // A canvas region is resolved and checked before any input, modifier keys included.
      if (step.canvasRegion !== undefined && step.action !== 'inspect') await this.canvasRegionPreflight(page, step, signal)
      if (step.modifiers?.length && !this.shown(page.contents.id)) throw new Error('Show the selected page to run test interactions.')
      for (const modifier of step.modifiers ?? []) {
        const key = modifiers[modifier]; held.push(key)
        await this.command(page, 'Input.dispatchKeyEvent', { type: 'keyDown', key: key.key, windowsVirtualKeyCode: key.code, modifiers: held.reduce((mask, key) => mask | key.bit, 0) }, undefined, 10000, signal)
      }
      let result: TestObservation
      try { result = await this.testStepAction(page, step, signal) }
      catch (error) {
        // After the boundary, a read that timed out or found the page replaced is an inspection result: the input was delivered.
        // A stop, a dialog the step did not expect, and the step's own checks (a drop not accepted, readiness) stay failures.
        const status = this.testDelivered && !this.testUnexpectedDialog && !signal.aborted && !cleanupFailed ? inspectionStatus(error, this.stepNavigated && !['navigate', 'reload'].includes(step.action)) : null
        if (!status) throw error
        const reason = error instanceof Error ? error.message : 'Inspection failed.'
        result = { passed: true, detail: `${ACTION_NOUNS[step.action] ?? 'Input'} delivered. ${status === 'timed-out' ? 'Inspection timed out.' : status === 'page-navigated' ? 'The page then navigated within its origin, so it was not inspected.' : 'Inspection found the target replaced or unavailable.'}`,
          data: { inspection: { status, phase: 'after delivery', reason } } }
      }
      if (step.dialog && !rule.handled && !this.testUnexpectedDialog) {
        // The dialog may open a moment after the action, from a timer or a promise.
        const end = Date.now() + 1500
        while (!rule.handled && !this.testUnexpectedDialog && Date.now() < end && !signal.aborted) await new Promise(resolve => setTimeout(resolve, 50))
      }
      if (this.testUnexpectedDialog) throw new Error(this.testUnexpectedDialog)
      if (step.dialog && !rule.handled) throw new Error('The step was expected to open a page dialog, but none opened within 1.5 seconds.')
      page.dialogRule = null
      if (step.discoverAfter && !result.skipped) {
        result = await this.runDiscoverAfter(page, step, result, signal, stepCaptureEpoch, stepFrameChanged, initialContexts!)
      }
      const observation = result.skipped || ['assert', 'waitFor', 'discover', 'inspect', 'capture', 'captureCanvas', 'compareCanvas', 'screenshot', 'compareScreenshot', 'assertImage', 'measure', 'metrics', 'frameSequence', 'networkSummary', 'sampleMetrics', 'assertMeasurement'].includes(step.action)
      const navigation = this.stepNavigated && !['navigate', 'reload'].includes(step.action) && !observation ? { navigation: { occurred: true, sameOrigin: true } } : {}
      const output = { ...result, delivery: observation ? 'not-attempted' as const : result.passed ? 'delivered' as const : this.testDelivery,
        data: { ...this.testDiagnostics, ...navigation, ...result.data } }
      return rule.handled ? { ...output, detail: [result.detail, `${rule.handled.type} dialog “${rule.handled.message}” was ${rule.handled.accepted ? 'accepted' : 'dismissed'}.`].filter(Boolean).join(' ') } : output
    } catch (error) {
      await this.settleClosing(page)
      const navigation = this.stepNavigated && !['navigate', 'reload'].includes(step.action) ? { navigation: { occurred: true, sameOrigin: true } } : {}
      const carried = error as { delivery?: TestDelivery }
      throw Object.assign(new Error(this.testUnexpectedDialog ?? (error instanceof Error ? error.message : 'Test step failed.')),
        { delivery: carried.delivery === 'uncertain' ? 'uncertain' : this.testDelivery, data: { ...this.testDiagnostics, ...navigation }, unverified: this.unverifiedCheck(step, rule.handled !== null) })
    } finally {
      if (stepWatcher) page.frameWatchers.delete(stepWatcher)
      // The safety net for paths that never reached the boundary: held modifiers are always released.
      const pending = held.length > 0
      await release().catch(() => {})
      page.dialogRule = null
      this.markDelivered = async () => {}
      if (pending && cleanupFailed) {
        if (clickInput && this.testDelivered) throw Object.assign(new Error(`${ACTION_NOUNS[step.action]} delivered. Modifier release could not be confirmed.`), {
          delivery: 'delivered', unverified: this.testPendingCheck, data: this.testDiagnostics,
        })
        throw Object.assign(new Error('Modifier release could not be confirmed; input delivery is uncertain. Inspect the journal before retrying.'), { delivery: 'uncertain', data: this.testDiagnostics })
      }
    }
  }

  /**
   * visualStable: captures the element or region on each of the runner's polls, the way test screenshots are taken, and
   * passes once the pixels have stayed within the tolerance for the window. Only the latest capture is kept, per run step and
   * condition. A replaced element, a moved or resized one, a new size or an unavailable capture starts the window again.
   */
  private async visualStable(page: PageReader, top: string, step: BrowserTestStep, key: string, signal: AbortSignal): Promise<TestObservation> {
    const scope = this.testProgress.currentAction?.id ?? 'manual'
    if (this.visualSamples?.scope !== scope) this.visualSamples = { scope, samples: new Map() }
    const samples = this.visualSamples.samples
    const windowMs = step.stableMs ?? 750
    const previous = samples.get(key)
    const now = Date.now()
    const round = (value: number): number => Math.round(value * 10) / 10
    let area = step.region
    let replaced = false
    if (!area) {
      const target = await this.evaluate(page, top, 'probe', { ...step, stableScope: scope, stableKey: key }, true, signal) as Params
      if (target?.error) throw new Error(String(target.error))
      if (target.count !== 1) { samples.delete(key); return { passed: false, reason: target.count ? 'Selector matches multiple visible elements.' : 'Expected element is not visible.' } }
      area = target.bounds as Rectangle; replaced = target.replaced === true
    }
    const image = await this.run('screenshot', [String(page.contents.id)], signal, true, area) as Params
    if (image.state !== 'available') { samples.delete(key); return { passed: false, reason: `The element could not be captured: ${String(image.reason ?? 'capture unavailable')}` } }
    const decoded = nativeImage.createFromBuffer(Buffer.from(String(image.imageBase64), 'base64'))
    const size = decoded.getSize(); const bitmap = decoded.toBitmap()
    const scale = { x: size.width / area.width, y: size.height / area.height }
    // With every pixel ignored nothing can be observed: refuse on every poll, before any sample exists, so no still time
    // accumulates and the reason does not depend on which poll the timeout lands on.
    const ignored = ignorePixels(step.ignore ?? [], size, scale)
    if (everyPixelIgnored(ignored, size)) {
      samples.delete(key)
      return { passed: false, reason: 'Every pixel of the area is inside an ignore rectangle, so nothing is compared. Make the ignore rectangles smaller than the area.' }
    }
    const channel = step.imageTolerance?.channel ?? 0; const maxDiffRatio = step.imageTolerance?.maxDiffRatio ?? 0
    const stretch = previous ? now - previous.since : 0
    // A still stretch ends at the last capture that matched, not at the one that saw the change.
    const longest = Math.max(previous?.longest ?? 0, previous ? previous.lastAt - previous.since : 0)
    const restart = (change: VisualChange): TestObservation => {
      samples.set(key, { bitmap, size, area: area!, since: now, lastAt: now, longest, captures: (previous?.captures ?? 0) + 1, lastChange: change })
      const detail = change.kind === 'pixels' ? `${change.differentPixels} pixels (${round((change.diffRatio ?? 0) * 100)}%) changed${change.diffBounds ? ` within x ${change.diffBounds.x}, y ${change.diffBounds.y}, ${change.diffBounds.width}×${change.diffBounds.height} CSS pixels` : ''}` : change.kind
      return { passed: false, data: { visualStable: { stableMs: windowMs, captures: (previous?.captures ?? 0) + 1, longestStillMs: longest, lastChange: change } },
        reason: previous ? `The image is still changing: ${detail}. The longest still stretch was ${longest} of ${windowMs} ms.` : `Waiting for the image to stay unchanged for ${windowMs} ms.` }
    }
    if (!previous) return restart({ kind: 'first capture' })
    if (replaced) return restart({ kind: 'the element was replaced' })
    if ((['x', 'y', 'width', 'height'] as const).some(name => Math.abs(previous.area[name] - area![name]) > 0.5)) return restart({ kind: 'the element moved or was resized' })
    if (previous.size.width !== size.width || previous.size.height !== size.height) return restart({ kind: 'the capture size changed' })
    const result = compareBitmaps(bitmap, previous.bitmap, size, channel, ignored)
    if (result.diffRatio > maxDiffRatio) {
      const bounds = result.diffBounds
      return restart({ kind: 'pixels', differentPixels: result.differentPixels, diffRatio: Math.round(result.diffRatio * 1e6) / 1e6,
        ...(bounds ? { diffBounds: { x: round(bounds.x / scale.x), y: round(bounds.y / scale.y), width: round(bounds.width / scale.x), height: round(bounds.height / scale.y) } } : {}) })
    }
    // Compared with the previous capture, so a slow drift within the tolerance counts as still.
    samples.set(key, { ...previous, bitmap, lastAt: now, captures: previous.captures + 1, longest: Math.max(longest, stretch) })
    const data = { visualStable: { stableMs: windowMs, captures: previous.captures + 1, stillForMs: stretch, tolerance: { channel, maxDiffRatio }, ...(previous.lastChange.kind !== 'first capture' ? { lastChange: previous.lastChange } : {}) } }
    return stretch >= windowMs ? { passed: true, data } : { passed: false, data, reason: `The image has been unchanged for ${stretch} of ${windowMs} ms.` }
  }

  private async generatedCanvasCover(page: PageReader, frameId: string, reference: string, area: Rectangle,
    generated: GeneratedCoverHost[], signal: AbortSignal): Promise<GeneratedCover | undefined> {
    if (!generated.length) return undefined
    const missing: GeneratedCover = { code: 'generated-bounds-unavailable', cover: { source: 'generated-box' } }
    const sessionId = page.sessions.get(frameId)
    const objectGroup = `desktop-canvas-${reference}`
    try {
      const contextId = await this.isolatedContext(page, frameId, signal)
      const { result } = await this.command(page, 'Runtime.evaluate', {
        expression: `globalThis.__desktopTestCanvas?.key === ${JSON.stringify(reference)} ? globalThis.__desktopTestCanvas.hosts : null`,
        contextId, objectGroup,
      }, sessionId, 10000, signal)
      if (!result?.objectId) return missing
      const properties = await this.command(page, 'Runtime.getProperties', { objectId: result.objectId, ownProperties: true }, sessionId, 10000, signal)
      const hosts = new Map<string, string>(properties.result.map((property: Params) => [property.name, property.value?.objectId]))
      const inspectHost = async (index: number, candidate: GeneratedCoverHost): Promise<GeneratedCover | undefined> => {
        const objectId = hosts.get(String(index))
        if (!objectId) return missing
        const { node } = await this.command(page, 'DOM.describeNode', { objectId, depth: 0 }, sessionId, 10000, signal)
        let cover: GeneratedCover | undefined
        for (const kind of candidate.kinds) {
          const pseudo = node?.pseudoElements?.find((element: Params) => element.pseudoType === kind)
          if (!pseudo?.backendNodeId) return missing
          const { model } = await this.command(page, 'DOM.getBoxModel', { backendNodeId: pseudo.backendNodeId }, sessionId, 10000, signal)
          const border = model?.border as number[] | undefined
          if (border?.length !== 8 || !border.every(Number.isFinite)) return missing
          const xs = [border[0]!, border[2]!, border[4]!, border[6]!], ys = [border[1]!, border[3]!, border[5]!, border[7]!]
          const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys)
          if (!cover && right > left && bottom > top && left < area.x + area.width && right > area.x && top < area.y + area.height && bottom > area.y) {
            cover = { code: 'covered-canvas', hostIndex: index, cover: { source: 'generated-box', ...(candidate.protected ? { protected: true }
              : { pseudo: kind, bounds: { x: left, y: top, width: right - left, height: bottom - top } }) } }
          }
        }
        return cover
      }
      let firstCover: GeneratedCover | undefined
      for (let start = 0; start < generated.length; start += 8) {
        const batch = await Promise.allSettled(generated.slice(start, start + 8).map((candidate, index) => inspectHost(start + index, candidate)))
        for (const item of batch) {
          if (item.status === 'rejected') throw item.reason
          if (item.value?.code === 'generated-bounds-unavailable') return missing
          firstCover ??= item.value
        }
      }
      return firstCover
    } catch (error) {
      if (signal.aborted) throw error
      return missing
    } finally {
      await this.command(page, 'Runtime.releaseObjectGroup', { objectGroup }, sessionId, 1000).catch(() => {})
    }
  }

  private async testCanvas(page: PageReader, step: BrowserTestStep, signal: AbortSignal): Promise<TestObservation> {
    const epoch = this.captureEpoch
    const comparing = step.action === 'compareCanvas'
    const baseline = comparing ? this.canvasCaptures.get(step.baselineStep!) : undefined
    const relativeRegion = comparing ? baseline?.relativeRegion : step.relativeRegion
    const regionEvidence = relativeRegion ? { relativeRegion } : {}
    const replaced = (): TestObservation => ({ passed: false, reason: 'The canvas document changed while capturing.',
      data: { canvas: { state: 'unavailable', code: 'canvas-replaced', ...regionEvidence } } })
    const unavailable = (code: string, reason: string, cover?: CanvasCover, area?: Rectangle, phase: 'before' | 'after' = 'before'): TestObservation => ({
      passed: false, reason, ...(CONTINUABLE_CANVAS_CODES.has(code) ? { canvasUnavailable: true } : {}),
      data: { canvas: { state: 'unavailable', code, ...regionEvidence }, ...(cover ? { canvasCover: canvasCoverEvidence(cover, area, phase) } : {}) },
    })
    if (comparing && !baseline) return unavailable('missing-baseline', 'The canvas baseline is unavailable in this run and document.')
    const top = (await this.frames(page, signal))[0]?.id
    if (this.captureEpoch !== epoch) return replaced()
    if (!top) return unavailable('missing-frame', 'The viewer document is unavailable.')
    const reference = randomBytes(16).toString('hex')
    const bounds = (requireReference: boolean, geometryOnly = false, hostIndex?: number): Promise<Params> => this.evaluate(page, top, 'canvasBounds', {
      selector: step.selector, targetRef: step.targetRef, reference, requireReference, relativeRegion, geometryOnly, hostIndex,
    }, true, signal) as Promise<Params>
    const before = await bounds(false)
    if (this.captureEpoch !== epoch) return replaced()
    if (before.error || before.code || !Number.isFinite(before.area?.width)) {
      return unavailable(String(before.code ?? 'invalid-canvas'), 'Capture requires one visible, supported and unobscured canvas.', before.cover, before.area)
    }
    const area = before.area as Rectangle, content = before.content as Rectangle
    const estimatedPixels = (width: number, height: number): number => Math.ceil(width * before.devicePixelRatio) * Math.ceil(height * before.devicePixelRatio)
    if (estimatedPixels(area.width, area.height) > MAX_CANVAS_PIXELS || estimatedPixels(before.viewportWidth, before.viewportHeight) > MAX_CANVAS_VIEWPORT_PIXELS) {
      return unavailable('capture-limit', 'The canvas or viewport exceeds the presentation capture budget.')
    }
    const geometryChanged = (first: Rectangle, next: Rectangle | undefined): boolean => !next
      || (['x', 'y', 'width', 'height'] as const).some(key => Math.abs(first[key] - next[key]) >= 0.5)
    const checkGeometry = (probe: Params, phase: 'before' | 'after', cover?: CanvasCover): TestObservation | undefined => {
      const reason = 'The canvas or its geometry changed while capturing.'
      if (probe.error || (probe.code && probe.code !== 'covered-canvas')) {
        return unavailable(String(probe.code ?? 'canvas-moved'), reason, cover, area, phase)
      }
      if (geometryChanged(area, probe.area) || geometryChanged(content, probe.content)
        || Math.abs(probe.viewportWidth - before.viewportWidth) >= 0.5 || Math.abs(probe.viewportHeight - before.viewportHeight) >= 0.5
        || Math.abs(probe.devicePixelRatio - before.devicePixelRatio) >= 0.001) {
        return unavailable('canvas-moved', reason, cover, area, phase)
      }
    }
    const inspectGenerated = async (probe: Params, phase: 'before' | 'after'): Promise<TestObservation | undefined> => {
      if (!probe.generated.length) return undefined
      const generated = await this.generatedCanvasCover(page, top, reference, area, probe.generated, signal)
      if (this.captureEpoch !== epoch) return replaced()
      const reason = 'The canvas may be obscured by generated content.'
      if (generated?.code === 'generated-bounds-unavailable') return unavailable(generated.code, reason, generated.cover, area, phase)
      // CDP measurement and cleanup yield to the page. Verify the same canvas and recheck the
      // selected host's privacy before accepting the pixels or reporting any cover geometry.
      const checked = await bounds(true, true, generated?.hostIndex)
      if (this.captureEpoch !== epoch) return replaced()
      const cover = generated && (checked.hostProtected === false ? generated.cover : { source: 'generated-box' as const, protected: true as const })
      return checkGeometry(checked, phase, cover) ?? (generated ? unavailable(generated.code, reason, cover, area, phase) : undefined)
    }
    const generatedBefore = await inspectGenerated(before, 'before')
    if (generatedBefore) return generatedBefore
    const image = await this.run('screenshot', [String(page.contents.id)], signal, true, area, relativeRegion ? 'region' : 'full') as Params
    if (this.captureEpoch !== epoch) return replaced()
    const after = await bounds(true)
    if (this.captureEpoch !== epoch) return replaced()
    const changed = checkGeometry(after, 'after', after.cover)
    if (changed) return changed
    const imageUnavailable = (): TestObservation => unavailable(String(image.code ?? 'capture-unavailable'),
      String(image.reason ?? 'The presented canvas is unavailable.'), after.cover, after.area, 'after')
    if (image.state !== 'available' && image.code !== 'privacy-mask') return imageUnavailable()
    if (after.code === 'covered-canvas') {
      return unavailable(after.code, 'The canvas became obscured while capturing.', after.cover, after.area, 'after')
    }
    const generatedAfter = await inspectGenerated(after, 'after')
    if (generatedAfter) return generatedAfter
    if (image.state !== 'available') return imageUnavailable()
    const captured: CanvasCapture = { bitmap: image.bitmap, size: image.size, css: { width: area.width, height: area.height },
      contentCss: { width: content.width, height: content.height }, ...regionEvidence }
    if (!baseline) {
      if (uniformCanvas(captured.bitmap)) return unavailable('uniform-baseline', 'The canvas baseline is uniform. Verify that the reference series has rendered first.')
      this.canvasCaptures.set(this.testProgress.step, captured)
      return { passed: true, data: { canvas: { state: 'captured', size: captured.size, uniform: false, ...regionEvidence } } }
    }
    const result = compareCanvasPresentation(captured, baseline, step)
    if (result.state === 'unavailable') return unavailable(result.code, `Canvas comparison unavailable (${result.code}).`)
    return { passed: result.state === 'match', ...(result.state === 'mismatch' ? { reason: 'The presented canvas differs from the captured reference.' } : {}),
      data: { canvas: { ...result, ...regionEvidence } } }
  }

  /** Waits ms unless the run stops first. */
  private async pause(ms: number, signal: AbortSignal): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const abort = (): void => { clearTimeout(timer); reject(new Error('Test stopped.')) }
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
  }

  /**
   * measure: an interval from an earlier step or console message to a condition, or the rate of a console message over a
   * window. Conditions are polled, so an interval is reported with the earliest it could have been (atLeastMs); console
   * messages are timed by when they arrived in the desktop.
   */
  private async measure(page: PageReader, step: BrowserTestStep, signal: AbortSignal): Promise<TestObservation> {
    const name = step.name!
    if (step.rateOf) {
      if (!this.testConsole) return { passed: false, reason: 'Console messages are unavailable for this page.' }
      // Counted from the running total, so a busy page or a long run never loses messages in the window.
      const before = this.testConsole.matchCount(step.rateOf.consoleMessage, step.rateOf.level)
      const start = Date.now()
      await this.pause(step.windowMs!, signal)
      const end = Date.now()
      const count = this.testConsole.matchCount(step.rateOf.consoleMessage, step.rateOf.level) - before
      const perSecond = Math.round(count / ((end - start) / 1000) * 100) / 100
      const measurement = { name, kind: 'rate', count, windowMs: end - start, perSecond,
        ...(step.minPerSecond !== undefined ? { minPerSecond: step.minPerSecond } : {}), ...(step.maxPerSecond !== undefined ? { maxPerSecond: step.maxPerSecond } : {}) }
      const passed = (step.minPerSecond === undefined || perSecond >= step.minPerSecond) && (step.maxPerSecond === undefined || perSecond <= step.maxPerSecond)
      return { passed, data: { measurement }, detail: `${name}: ${count} matching messages in ${end - start} ms, ${perSecond} per second.`,
        ...(passed ? {} : { reason: `${name}: ${count} matching messages in ${end - start} ms is ${perSecond} per second; expected ${[step.minPerSecond !== undefined ? `at least ${step.minPerSecond}` : '', step.maxPerSecond !== undefined ? `at most ${step.maxPerSecond}` : ''].filter(Boolean).join(' and ')} per second.` }) }
    }
    const from = step.from!; const to = step.to!
    const fromTime = from.step !== undefined ? from.at === 'start' ? this.stepTimes.get(from.step)?.start : this.stepTimes.get(from.step)?.end
      : this.testConsole?.firstArrival(from.consoleMessage!, from.level)
    const fromText = from.step !== undefined ? `the ${from.at ?? 'end'} of step ${from.step}` : `the first console message matching "${from.consoleMessage}"`
    if (fromTime === undefined) return { passed: false, reason: `${name}: the start, ${fromText}, has not happened.` }
    const deadline = Date.now() + (step.timeoutMs ?? 30000)
    let end: number | undefined; let earliest = fromTime; let reason = 'The end condition was not met before the timeout.'
    if (to.condition === 'consoleMessage') {
      if (!this.testConsole) return { passed: false, reason: 'Console messages are unavailable for this page.' }
      while (end === undefined) {
        const arrival = this.testConsole.firstArrivalSince(String(to.expected), to.level, fromTime)
        // Too many matches since the start to know which came first: say so rather than report a later one.
        if (!arrival.complete) return { passed: false, data: { measurement: { name, kind: 'interval', from: fromText, to: to.condition, incomplete: true } },
          reason: `${name}: more than 5000 messages matching the end pattern arrived after the start, so the first of them is no longer known. Use a more specific pattern.` }
        end = arrival.time
        if (end !== undefined) { earliest = end; break }
        if (Date.now() >= deadline) break
        await this.pause(50, signal)
      }
    } else {
      while (end === undefined) {
        const polled = Date.now()
        const result = await this.testStepAction(page, { action: 'waitFor', label: step.label, ...to }, signal, 'measure')
        if (result.passed) { end = Date.now(); break }
        // The condition was false when this poll began, so it became true no earlier than that.
        earliest = Math.max(earliest, polled); reason = result.reason ?? reason
        if (Date.now() >= deadline) break
        await this.pause(100, signal)
      }
    }
    if (end === undefined) return { passed: false, reason: `${name}: ${reason}`, data: { measurement: { name, kind: 'interval', from: fromText, to: to.condition, timedOut: true } } }
    const ms = end - fromTime; const atLeastMs = Math.max(0, earliest - fromTime)
    const measurement = { name, kind: 'interval', ms, atLeastMs, from: fromText, to: to.condition, ...(step.maxMs !== undefined ? { maxMs: step.maxMs } : {}) }
    const range = atLeastMs === ms ? `${ms} ms` : `${ms} ms (at least ${atLeastMs} ms)`
    if (step.maxMs !== undefined && ms > step.maxMs) return { passed: false, data: { measurement }, reason: `${name} took ${range}; the limit is ${step.maxMs} ms.` }
    return { passed: true, data: { measurement }, detail: `${name} took ${range}.` }
  }

  /** metrics: the page's JavaScript heap and DOM counts, after a garbage collection unless turned off, and growth since an earlier reading. */
  private async metrics(page: PageReader, step: BrowserTestStep, signal: AbortSignal): Promise<TestObservation> {
    if (step.collectGarbage !== false) await this.command(page, 'HeapProfiler.collectGarbage', {}, undefined, 30000, signal)
    await this.command(page, 'Performance.enable', {}, undefined, 10000, signal)
    let values: { name: string; value: number }[]
    try { values = (await this.command(page, 'Performance.getMetrics', {}, undefined, 10000, signal)).metrics ?? [] }
    finally { await this.command(page, 'Performance.disable', {}, undefined, 10000).catch(() => {}) }
    const value = (name: string): number => Number(values.find(metric => metric.name === name)?.value ?? 0)
    const mb = (bytes: number): number => Math.round(bytes / 1048576 * 100) / 100
    const reading: TestPageMetrics = { jsHeapUsedMb: mb(value('JSHeapUsedSize')), jsHeapTotalMb: mb(value('JSHeapTotalSize')), nodes: value('Nodes'),
      documents: value('Documents'), listeners: value('JSEventListeners'), garbageCollected: step.collectGarbage !== false }
    this.stepMetrics.set(this.testProgress.step, reading)
    const base = step.since !== undefined ? this.stepMetrics.get(step.since) : undefined
    const growth = base ? { heapMb: Math.round((reading.jsHeapUsedMb - base.jsHeapUsedMb) * 100) / 100, nodes: reading.nodes - base.nodes } : undefined
    const metrics = { ...reading, ...(growth ? { since: step.since, growth } : {}),
      ...(step.maxHeapGrowthMb !== undefined ? { maxHeapGrowthMb: step.maxHeapGrowthMb } : {}), ...(step.maxNodeGrowth !== undefined ? { maxNodeGrowth: step.maxNodeGrowth } : {}) }
    const failures = [growth && step.maxHeapGrowthMb !== undefined && growth.heapMb > step.maxHeapGrowthMb ? `the heap grew by ${growth.heapMb} MB, more than ${step.maxHeapGrowthMb} MB` : '',
      growth && step.maxNodeGrowth !== undefined && growth.nodes > step.maxNodeGrowth ? `the DOM grew by ${growth.nodes} nodes, more than ${step.maxNodeGrowth}` : ''].filter(Boolean)
    if (failures.length) return { passed: false, data: { metrics }, reason: `Since step ${step.since}, ${failures.join(' and ')}.` }
    return { passed: true, data: { metrics }, detail: `Heap ${reading.jsHeapUsedMb} MB, ${reading.nodes} DOM nodes${growth ? `; ${growth.heapMb >= 0 ? '+' : ''}${growth.heapMb} MB and ${growth.nodes >= 0 ? '+' : ''}${growth.nodes} nodes since step ${step.since}` : ''}.` }
  }

  /** Reads one frameCommitted condition from the events of this run's current document, after its `since` step if it names one. Synchronous. */
  private frameCommitted(condition: BrowserTestCondition): TestObservation {
    if (!this.testConsole) return { passed: false, reason: 'Console instrumentation is unavailable.' }
    const spec = condition.commit!, since = spec.since === undefined ? 0 : this.frameMarks.get(spec.since)
    if (since === undefined) return { passed: false, reason: 'Frame commit start is unavailable.' }
    return this.testConsole.frames.committed(spec, Math.max(since, this.frameDocumentMark))
  }
  /** popupOpened while the run is open: popups the test page created since the condition's step. */
  private popupCondition(condition: BrowserTestCondition, stepNumber: number): TestObservation {
    const since = condition.since ?? defaultPopupSince(this.testPlanSteps, this.testRunSteps, stepNumber)
    const result = this.testPopups.match(condition, this.testPageId ?? -1, since)
    return result.passed ? { passed: true, data: { popup: result.popup } } : { passed: false, reason: result.reason }
  }

  /**
   * A step that failed while its page is being closed: a command in flight can be rejected before Electron reports the page
   * destroyed. Wait briefly for the close to settle, so the run stops as page-closed instead of failing the step. A close that a
   * beforeunload prompt cancels leaves the page open, and the failure stands.
   */
  private async settleClosing(page: PageReader): Promise<void> {
    const id = page.contents.id
    if (this.testPageId !== id || !(this.closeGuards.has(id) || page.targetClosed || page.contents.isDestroyed())) return
    const end = Date.now() + 500
    while (!page.contents.isDestroyed() && !page.targetClosed && this.closeGuards.has(id) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20))
    if (page.contents.isDestroyed() || page.targetClosed) this.pageClosed(id)
  }

  /** What a step that threw after delivery still owed: a required check it had not passed, or an unexpected dialog. */
  private unverifiedCheck(step: BrowserTestStep, dialogHandled: boolean): string | undefined {
    if (this.testUnexpectedDialog) return `the page opened a dialog the step did not expect (${this.testUnexpectedDialog})`
    if (this.testPendingCheck) return this.testPendingCheck
    if (step.dialog && !dialogHandled) return 'the page dialog the step expects was not verified'
    return undefined
  }

  /**
   * A popupOpened step judged after the run stopped because the popup it waits for was selected. Reads only the popup records,
   * never the stopped page, and waits within the step's deadline for an expected address to commit. Null when the run did not stop
   * on a popup this run's test page opened.
   */
  private async popupBranch(openerId: number, step: BrowserTestStep, stepNumber: number, deadline: number, request: AbortSignal): Promise<TestObservation | null> {
    const stop = this.testStop
    if (stop?.reason !== 'popup-selected' || stop.openerId !== openerId || stop.pageId === undefined || !this.testPopups.has(stop.pageId)) return null
    const alternatives = new PopupAlternatives(step.any ?? [step], Boolean(step.any))
    const failed = (why: string): TestObservation => ({ passed: false, reason: why, ...(step.any ? { data: { conditions: alternatives.conditions() } } : {}) })
    while (true) {
      // The run continues in the popup, so it must still be open: its recorded addresses alone are not enough.
      if (!this.readers.get(stop.pageId) || this.readers.get(stop.pageId)!.contents.isDestroyed()) return failed(`Popup page ${stop.pageId} was closed, so the test cannot continue in it.`)
      const winner = alternatives.poll(condition => this.testPopups.match(condition, openerId, condition.since ?? defaultPopupSince(this.testPlanSteps, this.testRunSteps, stepNumber), stop.pageId, deadline))
      if (winner) return { passed: true, data: { ...(step.any ? { matched: { index: winner.index, condition: 'popupOpened' }, conditions: alternatives.conditions(winner.index) } : {}), popup: winner.popup } }
      // The popup can no longer commit an address once it is closed; a client that disconnected is not waiting for the answer.
      if (request.aborted) return failed(testStopMessage({ reason: 'client-disconnected' }))
      if (this.disposed) return failed(testStopMessage({ reason: 'disposed' }))
      if (Date.now() >= deadline) return failed(alternatives.reason)
      await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))))
    }
  }

  /**
   * any: the first alternative to hold ends the wait. Page-wide alternatives are read first, from what the run has recorded; the
   * others are probed together, and the probes still running when one holds, or when the step ends, are cancelled.
   */
  private async anyCondition(page: PageReader, step: BrowserTestStep, signal: AbortSignal, check: () => void): Promise<TestObservation> {
    const alternatives = step.any!
    const results: (TestObservation | undefined)[] = []
    const summary = (): Params[] => alternatives.map((condition, index) => ({ condition: condition.condition, passed: results[index]?.passed ?? false,
      ...(results[index] && !results[index]!.passed && results[index]!.reason ? { reason: results[index]!.reason } : {}) }))
    const won = (index: number): TestObservation => ({ passed: true, data: { matched: { index, condition: alternatives[index]!.condition }, conditions: summary(),
      ...(results[index]!.data?.popup ? { popup: results[index]!.data!.popup } : {}) } })
    const branch = (condition: BrowserTestCondition): BrowserTestStep => ({ action: step.action, label: step.label, ...condition })
    const recorded = ['popupOpened', 'consoleMessage', 'requestComplete', 'frameCommitted']
    const readRecorded = async (): Promise<number | null> => {
      for (const [index, condition] of alternatives.entries()) {
        if (!recorded.includes(String(condition.condition))) continue
        results[index] = await this.testStepAction(page, branch(condition), signal, `any:${index + 1}`)
        if (results[index]!.passed) return index
      }
      return null
    }
    const first = await readRecorded()
    if (first !== null) return won(first)
    const probed = [...alternatives.entries()].filter(([, condition]) => !recorded.includes(String(condition.condition)))
    if (probed.length) {
      const branches = new AbortController()
      const probeSignal = AbortSignal.any([signal, branches.signal])
      let settled = false
      // A recorded alternative (a console message, a request, a frame, a popup) can arrive while the DOM branch prepares its frames
      // or slow probes run: keep reading it, so neither can keep it from winning. When it wins, the DOM branch is cancelled.
      const recordedWinner = probed.length < alternatives.length ? (async (): Promise<number | null> => {
        while (!settled && !probeSignal.aborted) {
          await new Promise(resolve => setTimeout(resolve, 100))
          if (settled || probeSignal.aborted) return null
          const index = await readRecorded().catch(() => null)
          if (index !== null) return index
        }
        return null
      })() : new Promise<null>(() => {})
      const probes = async (): Promise<number | null> => {
        // Create each frame's isolated world before probing at once: two probes creating it together would make two worlds, and the
        // run's references live in one.
        const frames = await this.frames(page, probeSignal)
        check()
        for (const frameId of new Set(probed.map(([, condition]) => condition.frame ?? frames[0]?.id))) {
          // A frame that detaches meanwhile fails only the alternatives in it, when they are probed.
          if (frameId && frames.some(frame => frame.id === frameId)) await this.isolatedContext(page, frameId, probeSignal).catch((error: unknown) => { if (probeSignal.aborted) throw error })
        }
        return await new Promise<number | null>(resolve => {
          let pending = probed.length
          for (const [index, condition] of probed) {
            void this.testStepAction(page, branch(condition), probeSignal, `any:${index + 1}`)
              .catch((error: unknown): TestObservation => ({ passed: false, reason: `unavailable: ${error instanceof Error ? error.message : 'the condition could not be read.'}` }))
              .then(result => { if (settled) return; results[index] ??= result; if (result.passed) resolve(index); if (--pending === 0) resolve(null) })
          }
        })
      }
      try {
        // The DOM branch's own errors (the step stopped, the page changed) still end the step, unless a recorded alternative won first.
        const winner = await Promise.race([probes(), recordedWinner.then(index => index === null ? new Promise<never>(() => {}) : index)])
        settled = true
        if (winner !== null && results[winner]?.passed) return won(winner)
      } finally { settled = true; branches.abort() }
    }
    check()
    return { passed: false, reason: results.find(result => result && !result.passed)?.reason ?? 'None of the alternative conditions holds.', data: { conditions: summary() } }
  }

  private async testStepAction(page: PageReader, step: BrowserTestStep, signal: AbortSignal, conditionKey = 'c1'): Promise<TestObservation> {
    if (step.action === 'measure') return this.measure(page, step, signal)
    if (step.action === 'metrics') return this.metrics(page, step, signal)
    const modifiers = (step.modifiers ?? []).reduce((mask, key) => mask | ({ Alt: 1, Control: 2, Meta: 4, Shift: 8 }[key]), 0)
    const button = step.button ?? 'left'
    const buttons = { left: 1, middle: 4, right: 2 }[button]
    const check = (): void => {
      if (this.testUnexpectedDialog) throw new Error(this.testUnexpectedDialog)
      if (signal.aborted || this.disposed || page.contents.isDestroyed() || this.activeId() !== page.contents.id || this.testPageId !== page.contents.id) throw new Error('Test stopped or the selected page changed.')
      if (!this.ready(page.contents.id, this.testProgress.visibilityRequired !== false)) throw new Error('Show the selected page to run test interactions.')
      if (this.testBlocked) throw new Error('Test navigation outside the enabled origin was blocked.')
      this.checkTestOrigin(page.contents.getURL())
    }
    check()
    if (step.action === 'resizeViewport') {
      if (!this.testViewport) throw new Error('Viewport controller is unavailable.')
      await abortable(this.testViewport.apply(step.viewport!), signal)
      check(); return { passed: true, data: { viewport: step.viewport } }
    }
    if (step.action === 'frameSequence') {
      if (!this.testConsole) return { passed: false, reason: 'Console instrumentation is unavailable.' }
      const since = step.sequence!.since, mark = this.frameMarks.get(since), start = this.stepTimes.get(since)?.start
      if (mark === undefined || start === undefined) return { passed: false, reason: 'Frame sequence start is unavailable.' }
      return this.testConsole.frames.analyze(step.sequence!, mark, start)
    }
    if (step.action === 'networkSummary') {
      const summary = page.testNetwork!.summary(step.networkMatch!)
      const limited = [step.minRequests, step.maxRequests, step.maxBytes, step.minCacheHits, step.maxFailures].some(value => value !== undefined)
      const failures = [limited && !summary.complete ? 'Network evidence is incomplete or requests are still loading.' : '',
        summary.requests < (step.minRequests ?? 0) ? 'Too few requests.' : '', summary.requests > (step.maxRequests ?? Infinity) ? 'Too many requests.' : '',
        step.maxBytes !== undefined && (summary.unknownByteCounts > 0 || summary.encodedBytes > step.maxBytes) ? 'Transferred bytes exceed the limit or are unknown.' : '',
        summary.cacheHits < (step.minCacheHits ?? 0) ? 'Too few cache hits.' : '', summary.failures > (step.maxFailures ?? Infinity) ? 'Too many failed requests.' : ''].filter(Boolean)
      return { passed: !failures.length, reason: failures.join(' '), data: { networkSummary: summary } }
    }
    if (['waitFor', 'assert'].includes(step.action) && step.all) {
      const results: { passed: boolean; reason?: string; data?: Record<string, unknown> }[] = []
      for (const [index, condition] of step.all.entries()) if (condition.condition !== 'frameCommitted') results[index] = await this.testStepAction(page, { action: step.action, label: step.label, ...condition }, signal, `c${index + 1}`)
      // Frame conditions are read last and together, with no await between them: linked viewports are judged on one event state.
      for (const [index, condition] of step.all.entries()) if (condition.condition === 'frameCommitted') results[index] = this.frameCommitted(condition)
      return { passed: results.every(result => result.passed), reason: results.find(result => !result.passed)?.reason ?? 'Combined readiness conditions are not all satisfied.',
        data: { conditions: results.map(result => ({ passed: result.passed, reason: result.reason, ...(result.data?.frameCommitted ? { frameCommitted: result.data.frameCommitted } : {}) })) } }
    }
    if (['waitFor', 'assert'].includes(step.action) && step.any) return this.anyCondition(page, step, signal, check)
    if (['waitFor', 'assert'].includes(step.action) && step.condition === 'popupOpened') return this.popupCondition(step, this.testProgress.step)
    if (['waitFor', 'assert'].includes(step.action) && step.condition === 'frameCommitted') return this.frameCommitted(step)
    if (['waitFor', 'assert'].includes(step.action) && step.condition === 'consoleMessage') return {
      passed: this.testConsole?.matched(String(step.expected), step.level) ?? false, reason: `No ${step.level ? `${step.level} ` : ''}console message from this run matches the pattern.` }
    if (['waitFor', 'assert'].includes(step.action) && step.condition === 'requestComplete') return {
      passed: (page.testNetwork?.completed(step.request!) ?? 0) >= (step.request!.minCount ?? 1),
      reason: step.request!.minCount ? `${page.testNetwork?.completed(step.request!) ?? 0} of ${step.request!.minCount} matching requests from this run have completed with the expected state/status.`
        : 'No matching request from this run has completed with the expected state/status.',
      ...(step.request!.minCount ? { data: { requests: { matched: page.testNetwork?.completed(step.request!) ?? 0, minCount: step.request!.minCount } } } : {}) }
    if (step.action === 'reload') {
      Object.assign(this.testDiagnostics, { navigation: 'pending', loading: page.contents.isLoading(), testingEnabled: this.testState.enabled,
        applicationReadiness: step.all ? 'waiting' : 'not requested' })
      const before = await this.frames(page, signal)
      for (const frame of before) {
        try { await this.evaluate(page, frame.id, 'invalidate', {}, true, signal) }
        catch (error) { if (signal.aborted || frame.id === before[0]?.id) throw error /* An unavailable child cannot retain usable references. */ }
      }
      let loaded = false; let failed = false
      const complete = (): void => { loaded = true }
      const failure = (_event: unknown, code: number, _description: string, _url: string, main: boolean): void => { if (main && code !== -3) failed = true }
      page.contents.on('did-finish-load', complete)
      page.contents.on('did-fail-load', failure)
      const end = Date.now() + (step.timeoutMs ?? 30000)
      try {
        await this.command(page, 'Page.reload', {}, undefined, 10000, signal)
        while (!loaded && !(page.dialogRule?.handled?.type === 'beforeunload' && !page.dialogRule.handled.accepted)) {
          check()
          if (failed) { this.testDiagnostics.navigation = 'failed'; throw new Error('Reload navigation failed.') }
          if (Date.now() >= end) throw new Error('Reload navigation timed out.')
          await abortable(new Promise<void>(resolve => setTimeout(resolve, 50)), signal)
        }
        const cancelled = !loaded
        this.testDiagnostics.navigation = cancelled ? 'cancelled' : 'completed'
        if (!cancelled) await this.markDelivered()
        if (!cancelled && step.all) {
          this.testPendingCheck = 'application readiness was not confirmed'
          // Readiness is the step's own check: a probe that times out here fails the step, it is not an inspection result.
          const contract = (error: unknown): never => { throw Object.assign(error instanceof Error ? error : new Error('Application readiness could not be checked.'), { contract: true }) }
          while (!(await this.testStepAction(page, { action: 'waitFor', label: 'Reload application readiness', all: step.all }, signal, 'readiness').catch(contract)).passed) {
            check()
            if (Date.now() >= end) { this.testDiagnostics.applicationReadiness = 'timed out'; throw Object.assign(new Error('Reload completed but application readiness timed out.'), { contract: true }) }
            await abortable(new Promise<void>(resolve => setTimeout(resolve, 100)), signal)
          }
          this.testPendingCheck = null
        }
        check()
        const summary = { navigation: cancelled ? 'cancelled' : 'completed', loading: page.contents.isLoading(), testingEnabled: this.testState.enabled,
          applicationReadiness: cancelled ? 'not checked; reload cancelled' : step.all ? 'satisfied' : 'not requested; navigation completion alone is not application readiness' }
        Object.assign(this.testDiagnostics, summary)
        const frames = await this.frames(page, signal)
        return { passed: true, data: { ...summary, discovery: await this.discoverTargets(page, frames[0]!.id, signal) } }
      } finally {
        this.testDiagnostics.loading = !page.contents.isDestroyed() && page.contents.isLoading()
        this.testDiagnostics.testingEnabled = this.testState.enabled
        page.contents.removeListener('did-finish-load', complete)
        page.contents.removeListener('did-fail-load', failure)
      }
    }
    if (step.action === 'navigate') {
      this.checkTestOrigin(step.url!)
      this.testDelivery = 'uncertain'
      if (this.testProgress.currentAction) this.testProgress.currentAction.delivery = 'uncertain'
      await new Promise<void>((resolve, reject) => {
        const abort = (): void => { if (!page.contents.isDestroyed()) page.contents.stop(); reject(new Error('Test navigation stopped.')) }
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
        else void page.contents.loadURL(step.url!).then(resolve, () => reject(new Error('Test navigation failed.')))
          .finally(() => signal.removeEventListener('abort', abort))
      })
      await this.markDelivered()
      check(); return { passed: true }
    }
    if (step.action === 'captureCanvas' || step.action === 'compareCanvas') {
      const result = await this.testCanvas(page, step, signal)
      check()
      return result
    }
    if (step.action === 'screenshot' || step.action === 'compareScreenshot') {
      // An element crop reads its bounds in the top frame before and after the capture.
      const targeted = step.selector !== undefined || step.targetRef !== undefined
      const top = targeted ? (await this.frames(page, signal))[0]?.id : undefined
      const bounds = async (): Promise<Rectangle> => {
        const result = await this.evaluate(page, top!, 'bounds', { selector: step.selector, targetRef: step.targetRef, text: step.text, action: 'screenshot' }, true, signal) as Params
        if (!result || result.error) throw new Error(String(result?.error ?? 'Screenshot target is unavailable.'))
        return { x: Number(result.x), y: Number(result.y), width: Number(result.width), height: Number(result.height) }
      }
      if (targeted && !top) throw new Error('Frame is unavailable in the selected page.')
      const region = targeted ? await bounds() : step.region
      const image = await this.run('screenshot', [String(page.contents.id)], signal, true, region) as Params
      check()
      if (image.state !== 'available') return { passed: false, reason: String(image.reason ?? 'Screenshot is unavailable.') }
      if (targeted) {
        const after = await bounds()
        if ((['x', 'y', 'width', 'height'] as const).some(key => Math.abs(after[key] - region![key]) >= 0.5)) return { passed: false,
          reason: 'Screenshot target moved or resized during capture; no image was kept. Wait for it to settle (for example with a stable condition) and retry.' }
      }
      const capture: TestCapture = { imageBase64: String(image.imageBase64), redacted: Boolean(image.redacted),
        viewport: image.viewport as { width: number; height: number }, masks: image.masks as Rectangle[], ...(region ? { region: image.region as Rectangle } : {}) }
      if (step.action === 'compareScreenshot') {
        const baseline = step.baselineStep === undefined ? undefined : this.testCaptures.get(step.baselineStep)
        if (step.baselineStep !== undefined && !baseline) throw new Error('baselineStep capture is unavailable in this run.')
        const result = compareCapture(step, capture, baseline)
        if (result.passed) this.testCaptures.set(this.testProgress.step, { ...capture,
          imageBase64: result.screenshots![0]!.imageBase64!, masks: [...(capture.masks ?? []), ...(baseline?.masks ?? [])] })
        return result
      }
      this.testCaptures.set(this.testProgress.step, capture)
      return { passed: true, ...(region ? { data: { region: image.region, pixels: image.pixels } } : {}),
        screenshot: { step: 0, imageBase64: image.imageBase64, redacted: Boolean(image.redacted), ...(region ? { region: image.region } : {}) } }
    }
    if (step.action === 'assertImage') {
      // A same-origin navigation can leave the outgoing document live while the next one loads:
      // recheck the epoch after every await so its pixels or bounds never decide the step.
      const epochBefore = this.captureEpoch
      const navigated = { passed: false, reason: 'Page navigated or reloaded during image capture; retry after it settles.' }
      const targeted = step.selector !== undefined || step.targetRef !== undefined
      const top = targeted ? (await this.frames(page, signal))[0]?.id : undefined
      check()
      if (this.captureEpoch !== epochBefore) return navigated
      if (targeted && !top) throw new Error('Frame is unavailable in the selected page.')
      const targetKey = targeted ? randomBytes(16).toString('hex') : undefined
      const bounds = async (requireReference: boolean, clearReference: boolean): Promise<Rectangle> => {
        const result = await this.evaluate(page, top!, 'bounds', {
          selector: step.selector, targetRef: step.targetRef, text: step.text, action: 'assertImage',
          reference: targetKey, requireReference, clearReference,
        }, true, signal) as Params
        if (!result || result.error) throw new Error(String(result?.error ?? 'Image assertion target is unavailable.'))
        return { x: Number(result.x), y: Number(result.y), width: Number(result.width), height: Number(result.height) }
      }
      let pinned = false
      try {
        const region = targeted ? await bounds(false, false) : step.region
        if (targeted) {
          pinned = true
          check()
          if (this.captureEpoch !== epochBefore) return navigated
        }
        const image = await this.run('screenshot', [String(page.contents.id)], signal, true, region, 'image-measure') as Params
        check()
        if (this.captureEpoch !== epochBefore) return navigated
        if (image.state !== 'available') return { passed: false, reason: String(image.reason ?? 'Image capture is unavailable.') }
        if (targeted) {
          let after: Rectangle
          try { after = await bounds(true, true) }
          catch (error) {
            check()
            if (this.captureEpoch !== epochBefore) return navigated
            return { passed: false, reason: error instanceof Error ? error.message : 'Image assertion target changed during capture.' }
          }
          pinned = false
          check()
          if (this.captureEpoch !== epochBefore) return navigated
          if ((['x', 'y', 'width', 'height'] as const).some(key => Math.abs(after[key] - region![key]) >= 0.5)) {
            return { passed: false, reason: 'Image assertion target moved or resized during capture. Wait for it to settle (for example with a stable condition) and retry.' }
          }
        }
        const measured = measureImageGeometry({
          bitmap: image.bitmap as Buffer,
          size: image.size as { width: number; height: number },
          redIndex: bitmapRed(),
          cssArea: image.cssArea as Rectangle,
          cropOffset: { x: (image.pixels as Rectangle).x, y: (image.pixels as Rectangle).y },
          scale: image.scale as { x: number; y: number },
          imageSize: image.imageSize as { width: number; height: number },
          masks: image.masks as Rectangle[],
          checks: step.checks!,
        })
        return {
          passed: measured.passed,
          ...(measured.reason ? { reason: measured.reason } : {}),
          data: { image: { ...measured.image, redacted: Boolean(image.redacted) } },
        }
      } finally {
        if (pinned && top && !page.contents.isDestroyed() && page.contexts.has(top)) {
          await this.evaluate(page, top, 'clearImageTarget', {}, true).catch(() => {})
        }
      }
    }
    const frames = await this.frames(page, signal)
    check()
    const frame = frames.find(frame => frame.id === (step.frame ?? frames[0]?.id))
    if (!frame) throw new Error('Frame is unavailable in the selected page.')
    if (step.action === 'discover') return { passed: true, data: { discovery: await this.discoverTargets(page, frame.id, signal) } }
    const interaction = !['waitFor', 'assert', 'inspect'].includes(step.action)
    if (interaction && (frame.securityOrigin !== this.testOrigin || this.httpOrigin(frame.url) !== this.testOrigin)) throw new Error('Test input frame is outside the enabled origin.')
    let reference: string | undefined
    const evaluate = async (operation: string, args: Params = {}): Promise<Params> => {
      check()
      const result = await this.evaluate(page, frame.id, operation, { ...step, reference, requireReference: reference !== undefined,
        runScope: `${this.testProgress.runId}:${this.captureEpoch}`, stepNumber: this.testProgress.step,
        ...(interaction ? { allowedOrigin: this.testOrigin } : {}), ...args }, true, signal) as Params
      check()
      if (result?.error && result.code && step.canvasRegion !== undefined) this.regionFailure(step, result)
      if (result?.error) throw new Error(String(result.error))
      return result
    }
    // Canvas regions are read only in the top frame of the origin the run is bound to.
    const regionFrame = !frame.parentId && frame.securityOrigin === this.testOrigin && this.httpOrigin(frame.url) === this.testOrigin
    if (step.action === 'inspect') {
      if (step.canvasRegion !== undefined) {
        if (!regionFrame) throw new Error('Canvas regions are inspected only in the top frame of the enabled origin.')
        const { error: _error, ...canvasRegion } = await this.resolveCanvasRegion(page, frame.id, step, undefined, false, signal)
        check()
        // An observation: an unavailable region is reported with its code, as an inspected hidden element is.
        return { passed: true, data: { canvasRegion: { name: step.canvasRegion, ...canvasRegion,
          ...(canvasRegion.code ? { reason: canvasRegionMessage(String(canvasRegion.code), step.canvasRegion, typeof canvasRegion.reason === 'string' ? canvasRegion.reason : undefined) } : {}) } } }
      }
      const { error: _error, ...element } = await evaluate('inspectElement')
      // In a child frame, viewport and hit are the frame's own: whether the embedding page covers the frame is not tested.
      const scope = frame?.parentId ? { scope: 'frame', embedding: 'not-tested' } : { scope: 'page' }
      const only = element.unique === true && Array.isArray(element.matches) ? element.matches[0] as Params | undefined : undefined
      let canvasRegions: Params | undefined
      if (regionFrame && only?.tag === 'canvas' && only.visible === true) {
        const listed = await this.resolveCanvasRegion(page, frame.id, step, undefined, false, signal, { list: true }).catch(() => null)
        check()
        if (Array.isArray(listed?.regions)) canvasRegions = { regions: listed!.regions, content: listed!.content }
        else if (listed?.code === 'invalid-regions') canvasRegions = { code: 'invalid-regions', reason: canvasRegionMessage('invalid-regions', undefined, listed.reason) }
      }
      return { passed: true, data: { element: { ...element, ...scope }, ...(canvasRegions ? { canvasRegions } : {}) } }
    }
    if (step.action === 'capture') {
      const result = await evaluate('capture')
      // Preserve the field name for credential filtering, before report input redaction.
      const filtered = redactBrowserValue({ [step.attribute!]: result.value })
      return { passed: true, data: { capture: { name: step.name, step: this.testProgress.step, attribute: step.attribute, selector: step.selector, targetRef: step.targetRef,
        value: (filtered.value as Params)[step.attribute!], redacted: filtered.redacted } } }
    }
    if (step.action === 'assertMeasurement') return await evaluate('assertMeasurement') as TestObservation
    if (step.action === 'sampleMetrics') {
      const result = await evaluate('sampleMetrics'), values = result.samples as Record<string, number>
      for (const sample of step.samples!) {
        const original = values[sample.name]!
        const clean = redactBrowserValue({ [sample.attribute]: original, [sample.name]: original }).value as Params
        if (clean[sample.attribute] !== original || clean[sample.name] !== original) throw new Error('Credential-marked metrics are unavailable.')
      }
      const source = JSON.stringify([step.selector, step.targetRef, frame.id])
      const baseline = step.since === undefined ? undefined : this.resourceSamples.get(step.since)
      if (step.since !== undefined && (!baseline || baseline.source !== source || baseline.epoch !== this.captureEpoch)) throw new Error('Metric baseline source or document changed.')
      const samples = step.samples!.map(sample => {
        const before = baseline?.definitions.find(other => other.name === sample.name)
        if (baseline && (!before || before.attribute !== sample.attribute || before.unit !== sample.unit)) throw new Error('Metric baseline field/unit does not match.')
        const value = values[sample.name]!, growth = baseline ? value - baseline.values[sample.name]! : undefined
        return { name: sample.name, attribute: sample.attribute, unit: sample.unit, value, ...(growth === undefined ? {} : { growth }),
          passed: value <= (sample.max ?? Infinity) && (growth ?? 0) <= (sample.maxGrowth ?? Infinity) }
      })
      this.resourceSamples.set(this.testProgress.step, { source, epoch: this.captureEpoch, values, definitions: step.samples! })
      return { passed: samples.every(sample => sample.passed), reason: 'A viewer-reported metric exceeded its limit.',
        data: { sampleMetrics: { samples, since: step.since, source: 'Viewer-reported public attributes; GPU bytes, if supplied, are estimates, not browser GPU accounting.' } } }
    }
    if ((step.action === 'waitFor' || step.action === 'assert') && step.condition === 'visualStable') return this.visualStable(page, frame.id, step, conditionKey, signal)
    if (step.action === 'waitFor' || step.action === 'assert') {
      // A stable condition keeps samples per run step and condition, across the runner's polls.
      const stableArgs = step.condition === 'stable' ? { stableScope: this.testProgress.currentAction?.id ?? 'manual', stableKey: conditionKey } : {}
      try { const result = await evaluate('probe', stableArgs); return { passed: Boolean(result.passed), ...(result.reason ? { reason: String(result.reason) } : {}) } }
      catch (error) { check(); if (page.contents.isLoading()) return { passed: false, reason: 'Page is still loading.' }; throw error }
    }
    check()
    reference = randomBytes(16).toString('hex')
    let prepared = false
    const regionRun = this.regionRun
    if (regionRun) {
      // The canvas pinned before any input is the only surface this step may hit.
      if (regionRun.frameId !== frame.id) throw new Error('Test input frame changed during the action.')
      reference = regionRun.reference; prepared = true
    }
    const notPainting = (): never => {
      this.testDiagnostics.painting = { code: 'page-not-painting' }
      if (regionRun) this.testDiagnostics.canvasRegion = { ...this.testDiagnostics.canvasRegion, code: 'page-not-painting' }
      throw new Error(PAGE_NOT_PAINTING)
    }
    // Before a press (or a further wheel event or press), the region must still be exactly what the step resolved.
    const regionCheck = async (phase: string, extra: Params = {}): Promise<void> => {
      if (!regionRun) return
      check()
      const live = await this.resolveCanvasRegion(page, frame.id, step, regionRun.reference, true, signal)
      check()
      if (live.code) this.regionFailure(step, live, { phase, ...extra, delivery: this.testDelivery })
      if (!sameRegionBounds(regionRun.baseline.bounds, live.bounds) || !sameRegionBounds(regionRun.baseline.content, live.content)) {
        this.regionFailure(step, { code: 'stale-geometry' }, { phase, ...extra, before: regionRun.baseline.bounds, after: live.bounds, delivery: this.testDelivery })
      }
    }
    // After delivery the region may legitimately have moved with the gesture.
    const regionAfter = async (): Promise<void> => {
      if (!regionRun) return
      const reportTimeout = step.action === 'click' || step.action === 'doubleClick'
      this.testDiagnostics.canvasRegion = { ...this.testDiagnostics.canvasRegion, after: null }
      if (!this.stepNavigated) {
        try {
          const live = await this.resolveCanvasRegion(page, frame.id, step, regionRun.reference, true, signal, { preserveTimeout: reportTimeout, discardFailure: true })
          if (!live.code) this.testDiagnostics.canvasRegion.after = live.bounds
        } catch (error) {
          if (reportTimeout && inspectionStatus(error, false) === 'timed-out') {
            check()
            throw error
          }
        }
      }
    }
    // A second target (dragTo's drop target) keeps its own reference, so replacing either element is detected.
    interface OtherTarget { args: Params; reference: string; prepared: boolean; relativePoint: BrowserTestStep['dropRelativePoint'] }
    if (step.onlyIf) {
      const guard = await evaluate('guardClick', { requireReference: false, offset: step.point, relativeOffset: step.relativePoint })
      if (guard.skip) return { passed: true, skipped: true, reason: String(guard.skip) }
      prepared = true
    }
    /**
     * dispatch: the final lookup before a press or event, given the exact viewport point that will be sent. On a region step it
     * checks the named region against the step's baseline, its clipping, and that this point is inside it and hits the canvas.
     */
    const targetPoint = async (requireFocus = false, offset: { x: number; y: number } | null | undefined = step.point, scroll = true, dragPoint?: string, other?: OtherTarget, dispatch?: { x: number; y: number; release?: boolean; acknowledgedHover?: boolean }): Promise<Params> => {
      const relativeOffset = (other ? other.relativePoint : step.relativePoint) ?? null
      // A region point is an offset from the canvas content box, fixed from the region resolved before any input.
      const canvasPoint = regionRun && !other ? regionCanvasPoint(regionRun.baseline, step, offset) : undefined
      const point = await evaluate('target', { ...(other ? { ...other.args, reference: other.reference } : step.targetRef ? {} : { selector: step.selector ?? 'html' }),
        requireReference: other ? other.prepared : prepared, ...(canvasPoint ? { canvasPoint, offset: null, relativeOffset: null, scroll: false } : { offset, relativeOffset, scroll }), dragPoint,
        ...(canvasPoint && dispatch ? dispatch.release ? { releaseAt: { x: dispatch.x, y: dispatch.y } }
          : { region: { name: step.canvasRegion, bounds: regionRun!.baseline.bounds },
            dispatch: { x: dispatch.x, y: dispatch.y, acknowledgedHover: dispatch.acknowledgedHover } } : {}) })
      if (other) other.prepared = true; else prepared = true
      let current = frame
      // Check every embedding frame for overlays. Coordinates from each frame's
      // own viewport are mapped into its parent, including out-of-process frames.
      while (current.parentId) {
        const parent = frames.find(frame => frame.id === current.parentId)
        if (!parent) throw new Error('Frame parent is unavailable.')
        const session = page.sessions.get(parent.id)
        check()
        const owner = await this.command(page, 'DOM.getFrameOwner', { frameId: current.id }, session, 10000, signal)
        await this.evaluate(page, parent.id, 'viewport', {}, true, signal)
        const node = await this.command(page, 'DOM.resolveNode', { backendNodeId: owner.backendNodeId, executionContextId: page.contexts.get(parent.id) }, session, 10000, signal)
        const objectId = node.object?.objectId
        if (!objectId) throw new Error('Frame position is unavailable.')
        try {
          const mapped = await this.command(page, 'Runtime.callFunctionOn', { objectId, returnByValue: true,
            functionDeclaration: `function(rx,ry,focused,dragPoint) {
              const win = this.ownerDocument.defaultView;
              if(focused&&this.getRootNode().activeElement!==this) return {error:'Input focus changed during the action.'};
              for (let el=this; el; el=el.parentElement) {
                const style=win.getComputedStyle(el);
                if(style.display==='none'||style.visibility==='hidden') return {error:'Embedding frame is hidden.'};
                if(style.transform!=='none') { const m=new win.DOMMatrixReadOnly(style.transform); if(!m.is2D||m.b||m.c||m.a<=0||m.d<=0) return {error:'Rotated or skewed frames cannot receive test input.'}; }
              }
              const r=this.getBoundingClientRect();
              const x=r.left+(this.clientLeft+rx*this.clientWidth)*r.width/this.offsetWidth;
              const y=r.top+(this.clientTop+ry*this.clientHeight)*r.height/this.offsetHeight;
              let hit=this.ownerDocument.elementFromPoint(x,y);
              while(hit?.shadowRoot) { const deep=hit.shadowRoot.elementFromPoint(x,y); if(!deep||deep===hit) break; hit=deep; }
              if(x<0||y<0||x>=win.innerWidth||y>=win.innerHeight||hit!==this) {
                const metadata=hit?JSON.stringify({tag:hit.localName,id:hit.id.slice(0,120),classes:[...hit.classList].slice(0,8).map(value=>value.slice(0,80)),role:hit.getAttribute('role')?.slice(0,80)??null}):'null';
                return {error:(dragPoint?'Drag '+dragPoint+' at embedding viewport ('+x+', '+y+'): ':'')+'Embedding frame is covered or outside the viewport.'+(dragPoint?' Hit element: '+metadata+'.':'')};
              }
              return {x,y,width:win.innerWidth,height:win.innerHeight};
            }`, arguments: [{ value: Number(point.x) / Number(point.width) }, { value: Number(point.y) / Number(point.height) }, { value: requireFocus }, { value: dragPoint ?? null }],
          }, session, 10000, signal)
          if (mapped.exceptionDetails || !mapped.result?.value) throw new Error('Frame position is unavailable.')
          if (mapped.result.value.error) throw new Error(String(mapped.result.value.error))
          Object.assign(point, mapped.result.value)
        } finally { await this.command(page, 'Runtime.releaseObject', { objectId }, session, 1000).catch(() => {}) }
        current = parent
      }
      check()
      this.testDiagnostics.pointer = { x: point.x, y: point.y, hit: point.hit, frame: frame.id, devicePixelRatio: point.devicePixelRatio,
        zoomFactor: page.contents.getZoomFactor(), coordinateSystem: canvasPoint ? 'Canvas region offsets mapped to top viewport CSS pixels' : step.viewportPoint
          ? 'Frame viewport fractions mapped to top viewport CSS pixels'
          : relativeOffset ? 'Element box fractions mapped to top viewport CSS pixels' : 'CSS pixels relative to target; mapped to top viewport' }
      return point
    }
    if (step.action === 'drag') {
      const path = step.path!
      // Scroll once, then freeze geometry: moving/replaced/covered surfaces must
      // never redirect a held pointer into a different control or document.
      const waypoint = (index: number): string => `path point ${index + 1}/${path.length}`
      let start = await targetPoint(false, path[0], true, waypoint(0))
      const stableUntil = Date.now() + 2000
      while (true) {
        check()
        await this.command(page, 'Input.dispatchMouseEvent', { type: 'mouseMoved', modifiers, x: start.x, y: start.y }, undefined, 10000, signal)
        if (!(await evaluate('settle')).painted) notPainting()
        const fresh = await targetPoint(false, path[0], false, waypoint(0))
        if (Math.abs(fresh.x - start.x) < 0.5 && Math.abs(fresh.y - start.y) < 0.5) { start = fresh; break }
        if (Date.now() >= stableUntil) throw new Error('Target did not stabilize before the drag.')
        start = fresh
      }
      const geometry = ['width', 'height', 'targetLeft', 'targetTop', 'targetWidth', 'targetHeight', 'inputLeft', 'inputTop', 'inputWidth', 'inputHeight']
      const mapped: Params[] = []
      const stable = (point: Params): void => {
        if (geometry.some(key => Math.abs(Number(point[key]) - Number(start[key])) >= 0.5)) throw new Error('Target geometry changed during the drag.')
      }
      for (const [index, offset] of path.entries()) { const point = await targetPoint(false, offset, false, waypoint(index)); stable(point); mapped.push(point) }
      let last = start; let completed = false; let pressed = false; let releasedOnTarget = false
      // A draggable element on the path would otherwise start an OS drag that follows the real cursor.
      let html5: Params | null = null
      const html5Started = (): void => { if (html5) throw new Error('The drag started an HTML5 drag-and-drop session from a draggable element. Use dragTo to drop it on another element.') }
      try {
        page.dragIntercepted = data => { html5 ??= data }
        await this.command(page, 'Input.setInterceptDrags', { enabled: true }, undefined, 10000, signal)
        check()
        // After every awaited waypoint check, the region check and then the final start lookup, which rechecks the region itself.
        await regionCheck('pre-press settling')
        const freshStart = await targetPoint(false, path[0], false, waypoint(0), undefined, start as { x: number; y: number }); stable(freshStart)
        if (Math.abs(freshStart.x - start.x) >= 0.5 || Math.abs(freshStart.y - start.y) >= 0.5) throw new Error('Frame position changed before the drag.')
        pressed = true
        await this.command(page, 'Input.dispatchMouseEvent', { type: 'mousePressed', button, buttons, modifiers, clickCount: 1, x: start.x, y: start.y }, undefined, 10000, signal)
        const segmentMs = (step.durationMs ?? 500) / (path.length - 1)
        const samples = Math.max(1, Math.ceil(segmentMs / 16))
        for (let segment = 1; segment < path.length; segment++) for (let sample = 1; sample <= samples; sample++) {
          await abortable(new Promise<void>(resolve => setTimeout(resolve, segmentMs / samples)), signal)
          check()
          const fraction = sample / samples
          const offset = { x: path[segment - 1]!.x + (path[segment]!.x - path[segment - 1]!.x) * fraction,
            y: path[segment - 1]!.y + (path[segment]!.y - path[segment - 1]!.y) * fraction }
          const point = await targetPoint(false, offset, false, `segment ${segment}/${path.length - 1}, sample ${sample}/${samples} toward ${waypoint(segment)}`); stable(point)
          if (Math.abs(point.x - (mapped[segment - 1]!.x + (mapped[segment]!.x - mapped[segment - 1]!.x) * fraction)) >= 0.5
            || Math.abs(point.y - (mapped[segment - 1]!.y + (mapped[segment]!.y - mapped[segment - 1]!.y) * fraction)) >= 0.5) throw new Error('Frame position changed during the drag.')
          check()
          await this.command(page, 'Input.dispatchMouseEvent', { type: 'mouseMoved', button, buttons, modifiers, x: point.x, y: point.y }, undefined, 10000, signal)
          last = point
          html5Started()
        }
        check(); stable(await targetPoint(false, path.at(-1), false, waypoint(path.length - 1), undefined, { x: last.x, y: last.y, release: true })); html5Started(); completed = true
      } finally {
        if (html5 && !page.contents.isDestroyed()) await this.command(page, 'Input.dispatchDragEvent', { type: 'dragCancel', x: last.x, y: last.y, data: html5, modifiers }, undefined, 1000).catch(() => {})
        if (pressed && !page.contents.isDestroyed()) {
          const stopped = !completed || signal.aborted || this.disposed || this.activeId() !== page.contents.id || this.testPageId !== page.contents.id
          const release = this.command(page, 'Input.dispatchMouseEvent', { type: 'mouseReleased', button, buttons: 0, modifiers, clickCount: 1,
            x: stopped ? -1 : last.x, y: stopped ? -1 : last.y }, undefined, 1000)
          if (stopped) await release.catch(() => {})
          else { await release; releasedOnTarget = true }
        }
        page.dragIntercepted = null
        if (!page.contents.isDestroyed()) await this.command(page, 'Input.setInterceptDrags', { enabled: false }, undefined, 1000).catch(() => {})
      }
      if (releasedOnTarget) { await this.markDelivered(); await regionAfter() }
      check(); return { passed: true }
    }
    if (step.action === 'dragTo') {
      // HTML5 drag-and-drop between two elements of this frame. Chromium's drag interception keeps the drag
      // inside this page: the page's own dragstart data is delivered unchanged to the drop target, and no OS
      // drag follows the real cursor. Both ends are hit-tested; the drop target again just before the drop.
      const drop = { args: { selector: step.dropSelector, targetRef: step.dropRef, text: step.dropText }, reference: randomBytes(16).toString('hex'),
        prepared: false, relativePoint: step.dropRelativePoint }
      const source = (scroll: boolean): Promise<Params> => targetPoint(false, step.point, scroll, 'source')
      const destination = (scroll: boolean): Promise<Params> => targetPoint(false, step.dropPoint ?? null, scroll, 'drop target', drop) // null, not undefined: no offset means the visible center, never the source's point
      const geometry = ['width', 'height', 'targetLeft', 'targetTop', 'targetWidth', 'targetHeight']
      const moved = (a: Params, b: Params): boolean => Math.abs(a.x - b.x) >= 0.5 || Math.abs(a.y - b.y) >= 0.5 || geometry.some(key => Math.abs(Number(a[key]) - Number(b[key])) >= 0.5)
      const pause = (ms: number): Promise<void> => abortable(new Promise<void>(resolve => setTimeout(resolve, ms)), signal)
      await source(true)
      let end = await destination(true)
      // Scrolling the drop target into view may move the source; it must still be reachable without scrolling.
      let start = await source(false)
      const stableUntil = Date.now() + 2000
      while (true) {
        check()
        await this.command(page, 'Input.dispatchMouseEvent', { type: 'mouseMoved', modifiers, x: start.x, y: start.y }, undefined, 10000, signal)
        if (!(await evaluate('settle')).painted) notPainting()
        const freshStart = await source(false), freshEnd = await destination(false)
        if (!moved(freshStart, start) && !moved(freshEnd, end)) { start = freshStart; end = freshEnd; break }
        if (Date.now() >= stableUntil) throw new Error('Drag source or drop target did not stabilize before the drag.')
        start = freshStart; end = freshEnd
      }
      const at = (fraction: number): { x: number; y: number } => ({ x: start.x + (end.x - start.x) * fraction, y: start.y + (end.y - start.y) * fraction })
      const distance = Math.hypot(end.x - start.x, end.y - start.y)
      const durationMs = step.durationMs ?? 500
      let data: Params | null = null
      let pressed = false; let dropped = false; let watching = false; let last: { x: number; y: number } = { x: start.x, y: start.y }
      const result: Params = { dragstartFired: false }
      this.testDiagnostics.dragAndDrop = result
      try {
        await evaluate('dragWatch', { dropReference: drop.reference }); watching = true
        page.dragIntercepted = value => { data ??= value }
        await this.command(page, 'Input.setInterceptDrags', { enabled: true }, undefined, 10000, signal)
        check()
        if (moved(await source(false), start)) throw new Error('Drag source moved before the drag.')
        pressed = true
        await this.command(page, 'Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, modifiers, clickCount: 1, x: start.x, y: start.y }, undefined, 10000, signal)
        // Chromium starts a drag once the held pointer passes a few pixels; move toward the drop target until it does.
        for (const pixels of [2, 4, 8, 12, 16]) {
          check()
          last = at(distance ? Math.min(1, pixels / distance) : 0)
          await this.command(page, 'Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, modifiers, x: last.x, y: last.y }, undefined, 10000, signal)
          await pause(16)
          if (data) break
        }
        const startBy = Date.now() + 1000
        while (!data && Date.now() < startBy) { check(); await pause(16) }
        if (!data) {
          const report = await evaluate('dragReport')
          Object.assign(result, report)
          throw new Error(report.dragstartFired ? 'The source fired dragstart but cancelled it, so no drag-and-drop session started.'
            : 'The source did not start an HTML5 drag: no dragstart fired. Check that the source is draggable, or use drag for pointer gestures.')
        }
        const dragData: Params = data
        if (Array.isArray(dragData.files) && dragData.files.length) throw new Error('File drags are not supported.')
        result.dragstartFired = true
        const travelled = distance ? Math.min(1, Math.hypot(last.x - start.x, last.y - start.y) / distance) : 1
        const samples = Math.max(2, Math.ceil(durationMs / 16))
        for (let sample = 1; sample <= samples; sample++) {
          await pause(durationMs / samples)
          check()
          last = at(travelled + (1 - travelled) * sample / samples)
          await this.command(page, 'Input.dispatchDragEvent', { type: sample === 1 ? 'dragEnter' : 'dragOver', x: last.x, y: last.y, data: dragData, modifiers }, undefined, 10000, signal)
        }
        check()
        if (moved(await destination(false), end)) throw new Error('Drop target moved during the drag.')
        await this.command(page, 'Input.dispatchDragEvent', { type: 'drop', x: end.x, y: end.y, data: dragData, modifiers }, undefined, 10000, signal)
        dropped = true
      } finally {
        if (data && !dropped && !page.contents.isDestroyed()) await this.command(page, 'Input.dispatchDragEvent', { type: 'dragCancel', x: last.x, y: last.y, data, modifiers }, undefined, 1000).catch(() => {})
        if (pressed && !page.contents.isDestroyed()) {
          const stopped = !dropped || signal.aborted || this.disposed || this.activeId() !== page.contents.id || this.testPageId !== page.contents.id
          await this.command(page, 'Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, modifiers, clickCount: 1,
            x: stopped ? -1 : end.x, y: stopped ? -1 : end.y }, undefined, 1000).catch(() => {})
        }
        page.dragIntercepted = null
        if (!page.contents.isDestroyed()) await this.command(page, 'Input.setInterceptDrags', { enabled: false }, undefined, 1000).catch(() => {})
        if (watching && !dropped) await this.evaluate(page, frame.id, 'dragReport', { reference, stop: true }, true).catch(() => {})
      }
      await this.markDelivered()
      this.testPendingCheck = 'whether the target received the drop was not verified'
      // dragend reaches the source after the drop is handled.
      const reportBy = Date.now() + 1000
      // The report is the drop's own check: if it cannot be read, the drop is not verified, so the step fails (delivery stays delivered).
      const read = (args: Params = {}): Promise<Params> => evaluate('dragReport', args).catch((error: unknown) => {
        throw Object.assign(new Error(`The drop was delivered, but whether the target received it could not be verified: ${error instanceof Error ? error.message : 'the drag report is unavailable.'}`), { contract: true })
      })
      let report = await read()
      while (!report.dragendFired && Date.now() < reportBy) { await pause(25); report = await read() }
      await read({ stop: true })
      Object.assign(result, report)
      check()
      if (!report.dropFired) throw Object.assign(new Error(report.dragoverAccepted ? 'The drop was delivered but no drop event fired.'
        : 'The drop target did not accept the drop: no dragover handler called preventDefault, so no drop event fired.'), { contract: true })
      if (report.dropOnTarget === false) throw Object.assign(new Error('The drop event reached an element outside the drop target.'), { contract: true })
      this.testPendingCheck = null
      return { passed: true, data: { dragAndDrop: result } }
    }
    // A key that opens a popup (Enter on a link or button) is activated on keyDown: the popup this page opened, selected while the
    // key was still being acknowledged, shows the key was delivered, so it is released and counted like a click's release.
    const openedPopup = (): boolean => this.testStop?.reason === 'popup-selected' && this.testStop.openerId === page.contents.id
    const keyPopup = (error: unknown): void => { if (!openedPopup()) throw error }
    if (step.action === 'press' && step.scope === 'page') {
      const focus = await evaluate('pageFocus')
      if (focus.inFrame) throw new Error('Keyboard focus is inside a frame. Press on an element in that frame instead of on the page.')
      this.testDiagnostics.keyboard = { scope: 'page', focus: focus.focus ?? 'document body' }
      const info = testKey(step.key!, modifiers)
      check()
      let released = false
      try { await this.command(page, 'Input.dispatchKeyEvent', { type: 'keyDown', ...info, modifiers }, undefined, 10000, signal).catch(keyPopup) }
      finally {
        if (!page.contents.isDestroyed()) {
          const release = this.command(page, 'Input.dispatchKeyEvent', { type: 'keyUp', key: info.key, code: info.code, windowsVirtualKeyCode: info.windowsVirtualKeyCode, modifiers }, undefined, 1000)
          if (!openedPopup() && (signal.aborted || this.disposed || this.activeId() !== page.contents.id || this.testPageId !== page.contents.id)) await release.catch(() => {})
          else { await release; released = true }
        }
      }
      if (released) await this.markDelivered()
      check(); return { passed: true, data: { keyboard: this.testDiagnostics.keyboard } }
    }
    let point = await targetPoint()
    if (step.action === 'scroll') {
      const passed = Boolean((await evaluate('scroll', { selector: step.selector ?? 'html' })).passed)
      if (passed) await this.markDelivered()
      return { passed }
    }
    if (step.action === 'select') {
      this.testDelivery = 'uncertain'; const result = await evaluate('select'); this.testDelivery = 'partial'
      if (result.passed) await this.markDelivered()
      return { passed: Boolean(result.passed) }
    }
    if (step.action === 'fill' || step.action === 'press') {
      await evaluate(step.action)
      /** Resolves true when the key's release was acknowledged on the page the test runs on. */
      const key = async (info: KeyInfo): Promise<boolean> => {
        check()
        if (step.action === 'fill') {
          await targetPoint(true)
          await evaluate('selectFill')
          // select() queues events. Let their handlers run before checking the frame, field and selection again.
          if (!(await evaluate('settle')).painted) notPainting()
        }
        await targetPoint(true)
        await evaluate(step.action === 'fill' ? 'checkSelection' : 'focused')
        let released = false
        try { await this.command(page, 'Input.dispatchKeyEvent', { type: 'keyDown', ...info, modifiers }, undefined, 10000, signal).catch(keyPopup) }
        finally {
          if (!page.contents.isDestroyed()) {
            const release = this.command(page, 'Input.dispatchKeyEvent', { type: 'keyUp', key: info.key, code: info.code, windowsVirtualKeyCode: info.windowsVirtualKeyCode, modifiers }, undefined, 1000)
            if (!openedPopup() && (signal.aborted || this.disposed || this.activeId() !== page.contents.id || this.testPageId !== page.contents.id)) await release.catch(() => {})
            else { await release; released = true }
          }
        }
        return released
      }
      let acknowledged: boolean
      if (step.action === 'fill') {
        acknowledged = await key(testKey('Backspace', 0))
        if (step.value) {
          check(); await targetPoint(true)
          if (!(await evaluate('verifyFill', { clearing: true })).passed) throw new Error('The field was not cleared. No replacement text was sent.')
          await this.command(page, 'Input.insertText', { text: step.value }, undefined, 10000, signal); acknowledged = true
        }
      } else {
        acknowledged = await key(testKey(step.key!, modifiers))
      }
      if (acknowledged) await this.markDelivered()
      if (step.action === 'fill') {
        this.testPendingCheck = 'the filled value was not verified'
        const verified = await evaluate('verifyFill').catch(() => null)
        if (!verified?.passed) throw Object.assign(new Error('Could not verify that the field contains the requested text.'), { contract: true })
        this.testPendingCheck = null
      }
      check(); return { passed: true }
    }
    check()
    if (![point.x, point.y].every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 20000)) throw new Error('Target is outside the viewport.')
    // Geometry failures report the phase in which the change was observed, never a cause:
    // timing alone cannot tell a mousedown handler from a timer or an animation.
    const geometry = ['x', 'y', 'targetLeft', 'targetTop', 'targetWidth', 'targetHeight', 'inputLeft', 'inputTop', 'inputWidth', 'inputHeight']
    const round = (value: unknown): number => Math.round(Number(value) * 100) / 100
    const bounds = (sample: Params): Params => ({ point: { x: round(sample.x), y: round(sample.y) },
      target: { left: round(sample.targetLeft), top: round(sample.targetTop), width: round(sample.targetWidth), height: round(sample.targetHeight) },
      input: { left: round(sample.inputLeft), top: round(sample.inputTop), width: round(sample.inputWidth), height: round(sample.inputHeight) } })
    const changed = (before: Params, after: Params, keys = geometry): string[] => keys.filter(key => Math.abs(Number(after[key]) - Number(before[key])) >= 0.5)
    const geometryFailure = (phase: string, before: Params, after: Params, keys: string[], extra: Params = {}): void => {
      this.testDiagnostics.geometry = { phase, ...extra, changed: keys, before: bounds(before), after: bounds(after), delivery: this.testDelivery,
        cause: 'not inferred; the phase says only when the change was observed' }
    }
    const pressless = step.action === 'hover' || step.action === 'wheel'
    const settling = pressless ? 'pointer settling' : 'pre-press settling'
    const first = point; let samples = 0
    let lastMoved = point
    let lastHoverPointer: Params | undefined
    const settlingGeometry = step.viewportPoint || step.relativePoint ? geometry : ['x', 'y']
    const stableUntil = Date.now() + 2000
    const backgroundPointer = (): boolean => this.testProgress.visibilityRequired === false && this.testingHidden(page.contents.id)
    try {
      while (true) {
        check()
        await this.command(page, 'Input.dispatchMouseEvent', { type: 'mouseMoved', modifiers, x: point.x, y: point.y }, undefined, 10000, signal)
        lastMoved = point
        if (regionRun && step.action === 'hover') lastHoverPointer = this.testDiagnostics.pointer
        // Hidden widgets can stop producing frames even with unthrottled timers.
        // Sample again after hover handlers run, with the same identity and hit tests.
        if (backgroundPointer()) await this.pause(50, signal)
        else if (!(await evaluate('settle')).painted && !backgroundPointer()) notPainting()
        // A page hidden while settling has already waited for the frame timeout.
        check()
        const fresh = await targetPoint(false, step.point, false); samples++
        if (!changed(point, fresh, settlingGeometry).length) { point = fresh; break }
        if (Date.now() >= stableUntil) {
          geometryFailure(settling, first, fresh, changed(first, fresh), { samples, windowMs: 2000 })
          throw new Error(`Target did not stabilize during ${settling}: it kept moving for 2 seconds of pointer movement over it.${pressless ? '' : ' No button press was sent.'} Changed: ${changed(first, fresh).join(', ') || 'point'}. See data.geometry; a stable condition before this step can wait for the layout to settle.`)
        }
        point = fresh
      }
      await regionCheck(settling)
      if (regionRun && step.action !== 'wheel') {
        // A hover has already moved the pointer. A press will use the new sample.
        const acknowledgedHover = step.action === 'hover'
        const dispatchPoint = acknowledgedHover ? lastMoved : point
        const final = await targetPoint(false, step.point, false, undefined, undefined, {
          x: dispatchPoint.x, y: dispatchPoint.y, acknowledgedHover,
        })
        const moved = changed(point, final, ['x', 'y'])
        if (moved.length) {
          geometryFailure(settling, point, final, moved)
          throw new Error(`Target moved during ${settling}. Changed: ${moved.join(', ')}.${pressless ? '' : ' No button press was sent.'}`)
        }
      }
    } finally {
      if (lastHoverPointer) this.testDiagnostics.pointer = lastHoverPointer
    }
    if (step.action === 'hover') { await this.markDelivered(); check(); return { passed: true } }
    if (step.action === 'wheel') {
      // Native wheel events at one point. Each is hit-tested first; a target that moved fails
      // rather than sending the rest of the wheel somewhere else.
      const events = step.repeat ?? 1
      const dispatchTimesMs: number[] = [], intervalsMs: number[] = []
      const wheel = { deltaX: step.deltaX ?? 0, deltaY: step.deltaY ?? 0, requested: events, sent: 0,
        ...(step.intervalMs === undefined ? {} : { intervalMs: step.intervalMs, dispatchTimesMs, intervalsMs }) }
      const wheelStart = performance.now()
      let lastDispatch: number | undefined
      this.testDiagnostics.wheel = wheel
      for (let event = 1; event <= events; event++) {
        check()
        if (step.intervalMs !== undefined && lastDispatch !== undefined) {
          const remaining = step.intervalMs - (performance.now() - lastDispatch)
          if (remaining > 0) await abortable(new Promise(resolve => setTimeout(resolve, remaining)), signal)
          check()
        }
        if (event > 1) await regionCheck('between wheel events', { eventsSent: wheel.sent })
        let fresh: Params
        try { fresh = await targetPoint(false, step.point, false, undefined, undefined, point as { x: number; y: number }) }
        catch (error) {
          // After the first event, a target that scrolled away or under another element shows up here.
          if (event === 1) throw error
          this.testDiagnostics.geometry = { phase: 'between wheel events', eventsSent: wheel.sent, before: bounds(point), delivery: this.testDelivery,
            cause: 'not inferred; the phase says only when the change was observed' }
          throw new Error(`Target moved or was covered between wheel events after ${wheel.sent} of ${events} were sent: ${error instanceof Error ? error.message : 'target unavailable'} Wheel on the scrolling container or canvas, not on an item that scrolls with it.`)
        }
        const moved = changed(point, fresh, ['x', 'y'])
        if (moved.length) {
          geometryFailure('between wheel events', point, fresh, moved, { eventsSent: wheel.sent })
          throw new Error(`Target moved between wheel events after ${wheel.sent} of ${events} were sent. Changed: ${moved.join(', ')}. Wheel on the scrolling container or canvas, not on an item that scrolls with it.`)
        }
        const dispatched = performance.now()
        dispatchTimesMs.push(Math.round((dispatched - wheelStart) * 100) / 100)
        if (lastDispatch !== undefined) intervalsMs.push(Math.round((dispatched - lastDispatch) * 100) / 100)
        lastDispatch = dispatched
        await this.command(page, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX: wheel.deltaX, deltaY: wheel.deltaY, modifiers }, undefined, 10000, signal)
        wheel.sent = event
        if (event === events) await this.markDelivered()
        if (step.intervalMs === undefined && !(await evaluate('settle')).painted) notPainting()
      }
      check(); return { passed: true, data: { wheel } }
    }
    const stable = (fresh: Params, phase: 'after press' | 'between double-click presses', press: number): void => {
      const keys = changed(point, fresh)
      if (!keys.length) return
      geometryFailure(phase, point, fresh, keys, { press, pressesSent: phase === 'after press' ? press : press - 1, released: phase === 'after press' ? 'away from the target' : 'on the target' })
      throw new Error(`Target moved or geometry changed ${phase === 'after press' ? `after press ${press}` : 'between double-click presses'} of the ${step.action === 'doubleClick' ? 'double-click' : 'click'}. Changed: ${keys.join(', ')}. See data.geometry for the bounds before and after; the cause is not inferred, and the step is never retried automatically.`)
    }
    const noun = step.action === 'doubleClick' ? 'double-click' : 'click'
    const clickInput = this.testDiagnostics.clickInput as ClickInput
    const presses = step.action === 'doubleClick' ? 2 : 1
    for (let count = 1; count <= presses; count++) {
      if (count === 2) {
        await regionCheck('between double-click presses', { pressesSent: 1 })
        stable(await targetPoint(false, step.point, false, undefined, undefined, point as { x: number; y: number }), 'between double-click presses', count)
      }
      check()
      let pressDispatched = false, releaseOnTarget = false
      let inspectionError: unknown = null
      try {
        try {
          await this.command(page, 'Input.dispatchMouseEvent', { type: 'mousePressed', button, buttons, modifiers, clickCount: count, x: point.x, y: point.y },
            undefined, CLICK_INPUT_TIMEOUT_MS, signal, {
              dispatched: () => { pressDispatched = true; clickInput.phase = 'press-pending'; clickInput.press = count },
              acknowledged: () => { clickInput.phase = 'press-acknowledged' },
            })
          let fresh: Params
          try { fresh = await targetPoint(false, step.point, false, undefined, undefined, { x: point.x, y: point.y, release: true }) }
          catch (error) { if (inspectionStatus(error, this.stepNavigated)) inspectionError = error; throw error }
          stable(fresh, 'after press', count); releaseOnTarget = true
        }
        finally {
          const destroyed = page.contents.isDestroyed()
          const stopped = destroyed || !releaseOnTarget || signal.aborted || this.disposed || this.activeId() !== page.contents.id || this.testPageId !== page.contents.id
          if (pressDispatched && stopped) {
            clickInput.safetyRelease = 'unconfirmed'
            if (!destroyed) {
              await this.command(page, 'Input.dispatchMouseEvent', { type: 'mouseReleased', button, buttons: 0, modifiers, clickCount: count, x: -1, y: -1 },
                undefined, 1000, undefined, { acknowledged: () => { clickInput.safetyRelease = 'acknowledged' } }).catch(() => {})
            }
            if (clickInput.safetyRelease === 'unconfirmed') this.recordTestDelivery('uncertain')
          } else if (pressDispatched) {
            // Wait for this bounded reply even if the run stops while the renderer handles the click.
            await this.command(page, 'Input.dispatchMouseEvent', { type: 'mouseReleased', button, buttons: 0, modifiers, clickCount: count, x: point.x, y: point.y },
              undefined, CLICK_INPUT_TIMEOUT_MS, undefined, {
                dispatched: () => { clickInput.phase = 'release-pending' },
                acknowledged: () => {
                  clickInput.phase = 'release-acknowledged'
                  if (count === presses) { this.testDelivered = true; this.recordTestDelivery('delivered') }
                },
              })
          }
        }
      } catch (error) {
        if (error !== inspectionError) throw error
        // The press reached the page; only reading the target afterwards failed. Say which part happened.
        const releaseAcknowledged = clickInput.safetyRelease === 'acknowledged'
        const status = inspectionStatus(error, this.stepNavigated)!
        this.testDiagnostics.inspection = { status, phase: 'after press', press: count, reason: error instanceof Error ? error.message : 'Inspection failed.',
          release: releaseAcknowledged ? 'sent away from the target' : 'not confirmed' }
        throw new Error(`Press ${count} of the ${noun} was delivered, but the after-press inspection ${status === 'timed-out' ? 'timed out' : status === 'page-navigated' ? 'found that the page navigated' : 'found the target replaced or unavailable'}, so ${releaseAcknowledged
          ? 'the release was sent away from the target' : 'the release could not be confirmed and delivery is uncertain'}. The ${noun} may still have taken effect: verify the application state before any retry.`)
      }
    }
    if (!this.testDelivered) {
      check()
      throw new Error(`The ${noun} did not complete. Inspect the journal before retrying.`)
    }
    await this.markDelivered()
    await regionAfter()
    check(); return { passed: true }
  }

  /** The user clicks an element with Chromium's own inspect overlay and receives prompt text
   * for it. Only the desktop window can start this; the assistant's control server cannot.
   * With `onElement` the overlay stays on and every click is reported (up to ten) until it is cancelled or idle. */
  async pick(onElement?: (text: string) => void, targetPageId?: number): Promise<string | null> {
    this.cursor.getStore()?.validate()
    if (this.disposed) throw new Error('Browser session has closed.')
    if (this.busy || this.pickAbort) throw new Error('Another browser inspection, test or element selection is in progress.')
    if (this.recorder) throw new Error('Stop the recording before selecting an element.')
    const page = targetPageId === undefined ? this.page() : this.page(String(targetPageId))
    if (!this.options.visible(page.contents.id)) throw new Error('Show the Page view before selecting an element.')
    const abort = new AbortController()
    const pageId = page.contents.id
    this.pickAbort = abort
    this.pickPageId = pageId
    this.busy = true
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await this.attach(page)
      await this.command(page, 'DOM.enable')
      await this.command(page, 'Overlay.enable')
      // Clicks queue up while an element is being described; cancellation jumps the queue.
      const queued: (number | null)[] = []
      let waiting: ((backendNodeId: number | null) => void) | null = null
      const choose = (backendNodeId: number | null): void => {
        if (backendNodeId === null) queued.length = 0
        if (waiting) { const resolve = waiting; waiting = null; resolve(backendNodeId) } else queued.push(backendNodeId)
      }
      const next = (): Promise<number | null> => queued.length ? Promise.resolve(queued.shift()!) : new Promise(resolve => { waiting = resolve })
      this.picker = { pageId, choose, next }
      abort.signal.addEventListener('abort', () => this.picker?.choose(null), { once: true })
      // Cancellation can arrive while Chromium is still being prepared; an already-aborted signal fires no event.
      if (abort.signal.aborted) return null
      const idle = (): void => { if (timer) clearTimeout(timer); timer = setTimeout(() => abort.abort(), PICK_IDLE_MS) }
      idle()
      await this.command(page, 'Overlay.setInspectMode', { mode: 'searchForNode', highlightConfig: {
        showInfo: true, contentColor: { r: 111, g: 168, b: 220, a: 0.45 }, paddingColor: { r: 147, g: 196, b: 125, a: 0.4 },
        borderColor: { r: 255, g: 229, b: 153, a: 0.6 }, marginColor: { r: 246, g: 178, b: 107, a: 0.4 } } })
      let count = 0
      while (true) {
        const backendNodeId = await next()
        const stillShown = targetPageId === undefined ? this.activeId() === pageId : this.options.visible(pageId)
        if (backendNodeId === null || abort.signal.aborted || this.disposed || page.contents.isDestroyed() || !stillShown) return null
        if (!onElement) return await this.describePicked(page, backendNodeId)
        // In a multi-selection one stale element must not end the others.
        const text = await this.describePicked(page, backendNodeId).catch(() => null)
        if (text === null) continue
        onElement(text)
        if (++count >= MAX_MULTI_PICKS) return null
        idle()
      }
    } finally {
      if (timer) clearTimeout(timer)
      this.picker = null; this.pickPageId = null; this.pickAbort = null; this.busy = false
      if (!page.contents.isDestroyed() && page.contents.debugger.isAttached()) {
        await this.command(page, 'Overlay.setInspectMode', { mode: 'none', highlightConfig: {} }, undefined, 1000).catch(() => {})
        await this.command(page, 'Overlay.hideHighlight', {}, undefined, 1000).catch(() => {})
        await this.command(page, 'Overlay.disable', {}, undefined, 1000).catch(() => {})
      }
    }
  }

  private async describePicked(page: PageReader, backendNodeId: number): Promise<string> {
    const node = await this.command(page, 'DOM.describeNode', { backendNodeId })
    const frames = await this.frames(page)
    const frameId = typeof node.node?.frameId === 'string' && frames.some(frame => frame.id === node.node.frameId) ? String(node.node.frameId) : frames[0]?.id
    if (!frameId) throw new Error('The selected element is no longer available.')
    const contextId = await this.isolatedContext(page, frameId)
    const resolved = await this.command(page, 'DOM.resolveNode', { backendNodeId, executionContextId: contextId }, page.sessions.get(frameId))
    const objectId = resolved.object?.objectId
    if (!objectId) throw new Error('The selected element is no longer available.')
    try {
      const result = await this.command(page, 'Runtime.callFunctionOn', { objectId, returnByValue: true, userGesture: false,
        functionDeclaration: browserPickScript.toString(), arguments: [{ value: CREDENTIAL_PATTERN_SOURCE }, { value: SENSITIVE_ELEMENT_SOURCE }] }, page.sessions.get(frameId))
      if (result.exceptionDetails || !result.result?.value) throw new Error('The selected element could not be described. Select it again.')
      return formatPickedElement(result.result.value)
    } finally { await this.command(page, 'Runtime.releaseObject', { objectId }, page.sessions.get(frameId), 1000).catch(() => {}) }
  }

  cancelPick(pageId?: number): void {
    if (pageId === undefined || this.pickPageId === pageId) this.pickAbort?.abort()
  }

  get picking(): boolean { return this.pickAbort !== null }

  pickingPage(pageId: number): boolean { return this.pickAbort !== null && this.pickPageId === pageId }

  async read(command: string, args: string[], signal?: AbortSignal): Promise<unknown> {
    this.cursor.getStore()?.validate()
    if (this.disposed) throw new Error('Browser session has closed.')
    if (this.busy) throw new Error('Another browser inspection or approval is in progress. Retry after it finishes.')
    // Clicking or scrolling for the assistant would be recorded as the user's own action.
    if ((command === 'activate' || command === 'scroll') && this.recorder?.recording(Number(args[0]))) throw new Error(RECORDING_REFUSAL)
    this.busy = true
    try { return await this.run(command, args, signal) }
    finally { this.busy = false }
  }

  private async discoverTargets(page: PageReader, frameId: string, signal?: AbortSignal, requireSettleToken?: string): Promise<Params> {
    const result = await this.evaluate(page, frameId, 'inspect', {
      generation: randomBytes(16).toString('hex'),
      ...(requireSettleToken !== undefined ? { requireSettleToken } : {}),
    }, true, signal) as Params
    if (result.error) throw new Error(String(result.error))
    return { pageId: page.contents.id, frameId, zoomFactor: page.contents.getZoomFactor(), ...redactBrowserValue(result).value as Params,
      targets: (redactBrowserValue(result.targets).value as Params[]).map(target => ({ ...target, pageId: page.contents.id, frameId })) }
  }

  private async run(command: string, args: string[], signal?: AbortSignal, testScreenshot = false, crop?: Rectangle, canvasCrop?: 'full' | 'region' | 'image-measure'): Promise<unknown> {
    if (command === 'test-targets') {
      const page = this.page()
      const frames = await this.frames(page, signal)
      const frame = frames.find(frame => frame.id === (args[0] ?? frames[0]?.id))
      if (!frame) throw new Error('Test frame is unavailable.')
      return this.discoverTargets(page, frame.id, signal)
    }
    if (command === 'tabs') {
      const pages = this.availablePages()
      return { tabs: pages.map(contents => {
        const opener = this.options.opener?.(contents.id)
        return { id: contents.id, url: readableUrl(contents.getURL()), active: contents.id === this.activeId(), loading: contents.isLoading(),
          ...(opener && pages.some(page => page.id === opener) ? { openerId: opener } : {}) }
      }), timestamp: new Date().toISOString() }
    }
    if (command === 'responses') {
      const pageId = this.page(args[0]).contents.id
      return { recording: this.options.recording(), limit: MAX_RESPONSES, timestamp: new Date().toISOString(),
        capture: [...this.readers].filter(([id]) => id === pageId).map(([id, page]) => ({ pageId: id, state: page.capture })),
        responses: [...this.responses.values()].filter(record => record.pageId === pageId).map(({ data: _data, ...metadata }) => metadata),
        limitations: ['Only captured JSON is exported; XHR/fetch replies sent as script or text count when they are JSON or JSONP. Earlier, cleared, oversized, non-JSON and unretained responses are unavailable; requests are never replayed.'] }
    }
    if (command === 'response') {
      const record = this.responses.get(args[0]!)
      if (!record || this.cursor.getStore() && record.pageId !== this.activeId()) return { state: 'unavailable', reason: 'Response not captured, no longer retained, or belongs to another page.' }
      return structuredClone(record)
    }
    const page = this.page(args[0])
    if (command === 'select') { this.selectId(page.contents.id); return { pageId: page.contents.id, state: 'selected' } }
    const frames = await this.frames(page, signal)
    if (command === 'frames') return { pageId: page.contents.id, frames: frames.map(frame => ({ id: frame.id,
      parentId: frame.parentId ?? null, url: readableUrl(frame.url) })), loading: page.contents.isLoading(), timestamp: new Date().toISOString(),
      limit: MAX_FRAMES, truncated: frames.length >= MAX_FRAMES }
    const frameId = args[1] ?? frames[0]?.id
    if (!frameId || !frames.some(frame => frame.id === frameId)) throw new Error('Frame is unavailable in this session page.')
    const metadata = { pageId: page.contents.id, frameId, url: readableUrl(frames.find(frame => frame.id === frameId)!.url),
      loading: page.contents.isLoading(), timestamp: new Date().toISOString() }
    if (command === 'snapshot') {
      const raw = await this.evaluate(page, frameId, 'snapshot', { snapshotId: randomBytes(16).toString('hex'), offset: Number(args[2] ?? 0) }) as Params
      // The text is derived from the same individually filtered DOM text nodes.
      const { text: _text, ...rest } = raw
      const filtered = redactBrowserValue(rest)
      const snapshot = filtered.value as Params
      const dom = Array.isArray(snapshot.dom) ? snapshot.dom as Params[] : []
      return { ...metadata, ...snapshot, state: raw.readyState === 'loading' ? 'loading' : 'available',
        text: dom.filter(node => node.tag === '#text').map(node => node.text).join('\n'),
        offset: Number(raw.offset), nextOffset: raw.nextOffset === null ? null : Number(raw.nextOffset),
        truncated: Boolean(raw.truncated || filtered.truncated), redacted: Boolean(raw.redacted || filtered.redacted) }
    }
    if (command === 'scroll') {
      const amount = Number(args[2])
      if (!Number.isInteger(amount) || Math.abs(amount) > 2000) throw new Error('Scroll amount must be between -2000 and 2000 pixels.')
      return { ...metadata, ...await this.evaluate(page, frameId, 'scroll', { amount, snapshotId: args[3], nodeId: args[4] }) }
    }
    if (command === 'activate') {
      if (!this.options.visible(page.contents.id)) throw new Error(`Show browser page ${page.contents.id} before requesting an interaction.`)
      const control = await this.evaluate(page, frameId, 'describe', { snapshotId: args[2], nodeId: args[3] }) as Params
      const filtered = redactBrowserValue(control).value as Params
      const label = String(filtered.name).replace(/[\s\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim().slice(0, 200)
      const destination = typeof filtered.href === 'string' ? `\nLink destination: ${readableUrl(filtered.href)}` : ''
      const description = `Activate ${String(filtered.tag)} “${label}” on ${metadata.url}${destination}\n\nThis control runs the web app's code and may change data or navigate. Approve only this specific action. Cancel keeps the page unchanged.`
      if (signal?.aborted || this.disposed) return { ...metadata, state: 'denied', reason: 'The interaction request was cancelled.' }
      const owner = this.options.owner(page.contents.id)
      if (owner.isMinimized()) owner.restore()
      if (!owner.isVisible()) owner.show()
      owner.focus()
      if (!owner.isFocused()) owner.flashFrame(true)
      const approved = this.options.approve ? await this.options.approve(description) : (await dialog.showMessageBox(owner, {
        type: 'question', title: 'Approve browser interaction', message: 'The assistant wants to activate a page control.',
        detail: description, buttons: ['Cancel', 'Approve this action'], defaultId: 0, cancelId: 0, noLink: true,
        ...(signal ? { signal } : {}),
      })).response === 1
      if (!approved || signal?.aborted || this.disposed) return { ...metadata, state: 'denied', reason: 'User did not approve the interaction, or the request was cancelled.' }
      if (!this.options.visible(page.contents.id)) throw new Error(`Show browser page ${page.contents.id} before requesting an interaction.`)
      return { ...metadata, ...await this.evaluate(page, frameId, 'activate', { snapshotId: args[2], nodeId: args[3] }) }
    }
    if (command === 'screenshot') {
      const owner = this.options.owner(page.contents.id)
      if (owner.isMinimized() || !owner.isVisible()) return { ...metadata, state: 'unavailable',
        reason: 'Restore and show this browser window before capturing a screenshot.' }
      if (!this.options.visible(page.contents.id)) return { ...metadata, state: 'unavailable',
        reason: 'Select this browser tab and show its Page view before capturing a screenshot. Hidden surfaces may contain stale pixels.' }
      // Screenshot is of the whole page viewport; frame content is masked and can
      // be inspected using its own filtered snapshot. Never capture shell/DevTools.
      const top = frames[0]!.id
      try {
        let mask: Params
        try { mask = await this.evaluate(page, top, 'mask', { includeCanvas: testScreenshot }) as Params }
        catch { return { ...metadata, state: 'unavailable', reason: 'Could not confirm the page is painting safely. Restore and show the window and retry.' } }
        if (mask.generatedContent) return { ...metadata, state: 'unavailable', reason: 'Private CSS generated content cannot be masked reliably for a screenshot.' }
        if (mask.truncated) return { ...metadata, state: 'unavailable', reason: 'Page is too large to mask completely for a screenshot.', truncated: true }
        if (!mask.painted) return { ...metadata, state: 'unavailable', reason: 'The page is not painting. Restore and show the window and retry.' }
        const unchanged = async (): Promise<boolean> => sameScreenshotLayout(mask as ScreenshotLayout,
          await this.evaluate(page, top, 'mask-state', { includeCanvas: testScreenshot }) as ScreenshotLayout)
        if (!await unchanged()) return { ...metadata, state: 'unavailable', reason: 'Page layout changed while preparing screenshot masks. Wait for it to settle and retry.' }
        let image
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            if (testScreenshot && this.testViewport?.current) {
              const result = await this.command(page, 'Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false }, undefined, 10000, signal)
              if (typeof result.data !== 'string' || result.data.length > 24 * 1024 * 1024) throw new Error('Viewport capture exceeds the bounded bitmap budget.')
              const encoded = Buffer.from(result.data, 'base64')
              if (canvasCrop === 'full' || canvasCrop === 'region') {
                const decodedSize = pngSize(encoded)
                if (!decodedSize || decodedSize.width * decodedSize.height > MAX_CANVAS_VIEWPORT_PIXELS) return { state: 'unavailable', code: 'capture-limit' }
              } else if (canvasCrop === 'image-measure') {
                const decodedSize = pngSize(encoded)
                if (!decodedSize || decodedSize.width * decodedSize.height > MAX_IMAGE_MEASURE_PIXELS) {
                  return { ...metadata, state: 'unavailable', reason: 'Captured viewport exceeds the 8,000,000-pixel image measurement limit.' }
                }
              }
              image = nativeImage.createFromBuffer(encoded)
            } else image = await page.contents.capturePage(undefined, { stayHidden: true, stayAwake: true })
            break
          }
          catch { if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 150)) }
        }
        if (!image) return { ...metadata, state: 'unavailable', reason: 'No rendered display surface is available. Show this browser page and retry.' }
        if (image.isEmpty()) return { ...metadata, state: 'unavailable', reason: 'Page has no rendered screenshot yet.' }
        if (!await unchanged()) return { ...metadata, state: 'unavailable', reason: 'Page layout changed during screenshot capture. Wait for it to settle and retry.' }
        // Paint confirmation and stable geometry are required as well as opaque
        // pixel masks: a mask for the current layout cannot protect an old frame.
        const size = image.getSize(1)
        const requested = testScreenshot ? this.testViewport?.current : undefined
        if (requested && (size.width !== Math.round(requested.width * requested.dpr) || size.height !== Math.round(requested.height * requested.dpr)
          || mask.viewport.width !== requested.width || mask.viewport.height !== requested.height)) return { ...metadata, state: 'unavailable', reason: 'Viewport capture dimensions differ from the configured CSS size/DPR; no image was exported.' }
        if (canvasCrop === 'image-measure') {
          const geometry = mask as ScreenshotMaskGeometry
          if (size.width * size.height > MAX_IMAGE_MEASURE_PIXELS) {
            return { ...metadata, state: 'unavailable', reason: 'Captured viewport exceeds the 8,000,000-pixel image measurement limit.' }
          }
          if (crop && (crop.width < 1 || crop.height < 1 || crop.x < 0 || crop.y < 0
            || crop.x + crop.width > geometry.viewport.width + 1e-6 || crop.y + crop.height > geometry.viewport.height + 1e-6)) {
            return { ...metadata, state: 'unavailable', reason: 'Image assertion target or region extends outside the visible viewport.' }
          }
          // Snap near-integer boundaries as measureImageGeometry does, so float roundoff never adds
          // a row or column outside the region that an edge check could then read.
          const cut = cropAndMask(image.toBitmap({ scaleFactor: 1 }), size, geometry, crop, 'snapped-outward')
          if (!cut) return { ...metadata, state: 'unavailable', reason: 'Image assertion region is outside the visible viewport.' }
          return {
            ...metadata, frameId: top, state: 'available',
            bitmap: cut.bitmap, size: cut.size, pixels: cut.pixels, masks: cut.masks,
            viewport: geometry.viewport, imageSize: size,
            cssArea: crop ?? { x: 0, y: 0, width: geometry.viewport.width, height: geometry.viewport.height },
            scale: { x: size.width / geometry.viewport.width, y: size.height / geometry.viewport.height },
            redacted: Boolean(mask.redacted),
          }
        }
        if (canvasCrop === 'full' || canvasCrop === 'region') {
          const geometry = mask as ScreenshotMaskGeometry
          // Regional fractions are validated against the full content box. Allow arithmetic roundoff
          // at the viewport edge, then clip to the actual image when calculating pixel bounds.
          const epsilon = canvasCrop === 'region' ? 4 * Number.EPSILON : 0
          if (!crop || crop.x < 0 || crop.y < 0 || crop.x + crop.width > geometry.viewport.width * (1 + epsilon)
            || crop.y + crop.height > geometry.viewport.height * (1 + epsilon)) {
            return { state: 'unavailable', code: 'clipped-canvas', reason: 'The canvas crop extends outside the captured viewport.' }
          }
          const rounding = canvasCrop === 'region' ? 'stable-interior' : 'interior'
          const pixels = screenshotCrop(size, geometry.viewport, crop, rounding)
          if (!pixels) return { state: 'unavailable', code: 'invalid-crop', reason: 'No full display pixel is inside the canvas crop.' }
          if (pixels.width * pixels.height > MAX_CANVAS_PIXELS || size.width * size.height > MAX_CANVAS_VIEWPORT_PIXELS) {
            return { state: 'unavailable', code: 'capture-limit', reason: 'The canvas or viewport exceeds the presentation capture budget.' }
          }
          const sx = size.width / geometry.viewport.width, sy = size.height / geometry.viewport.height
          // For a regional check an intersecting privacy mask is disqualifying even on its trimmed rim.
          const checked = canvasCrop === 'region' ? screenshotCrop(size, geometry.viewport, crop)! : pixels
          const overlapsMask = geometry.rectangles.some(rect => {
            return Math.floor(rect.x * sx) - 1 < checked.x + checked.width && Math.ceil((rect.x + rect.width) * sx) + 1 > checked.x
              && Math.floor(rect.y * sy) - 1 < checked.y + checked.height && Math.ceil((rect.y + rect.height) * sy) + 1 > checked.y
          })
          if (overlapsMask) return { state: 'unavailable', code: 'privacy-mask', reason: 'A privacy mask intersects the canvas comparison crop.' }
          const captured = maskAndCrop(image.toBitmap({ scaleFactor: 1 }), size, geometry, crop, rounding)
          return captured ? { state: 'available', size: captured.size, bitmap: captured.bitmap } : { state: 'unavailable', code: 'invalid-crop' }
        }
        // Crop only after every mask is painted into the full bitmap.
        const cut = maskAndCrop(image.toBitmap({ scaleFactor: 1 }), size, mask as ScreenshotMaskGeometry, crop)
        if (!cut) return { ...metadata, state: 'unavailable', reason: 'Screenshot region is outside the visible viewport.' }
        const pixels = cut.pixels
        const masked = nativeImage.createFromBitmap(cut.bitmap, { ...cut.size, scaleFactor: 1 })
        const png = requested ? masked.toPNG() : masked.resize({ width: Math.min(1600, cut.size.width) }).toPNG()
        if (png.length > 2 * 1024 * 1024) return { ...metadata, state: 'unavailable', reason: 'Screenshot exceeds the 2 MiB limit.', truncated: true }
        const viewport = (mask as ScreenshotMaskGeometry).viewport
        const region = crop && pixels ? { x: pixels.x * viewport.width / size.width, y: pixels.y * viewport.height / size.height,
          width: pixels.width * viewport.width / size.width, height: pixels.height * viewport.height / size.height } : undefined
        // Relative CSS rectangles include native mask padding and the resize filter footprint.
        const filterPad = 4 * Math.max(1, cut.size.width / 1600)
        const padX = filterPad * viewport.width / size.width, padY = filterPad * viewport.height / size.height
        const masks = (mask as ScreenshotMaskGeometry).rectangles.map(rect => ({
          x: rect.x - (region?.x ?? 0) - padX, y: rect.y - (region?.y ?? 0) - padY,
          width: rect.width + 2 * padX, height: rect.height + 2 * padY,
        }))
        return { ...metadata, frameId: top, state: 'available', mimeType: 'image/png', imageBase64: png.toString('base64'),
          redacted: Boolean(mask.redacted), size: image.getSize(), ...(testScreenshot ? { viewport, masks } : {}), ...(region ? { region, pixels } : {}), limitations: [testScreenshot
            ? 'Form controls, credential-marked elements and embedded frames are masked. Canvas pixels are included for the authorized test. Screenshot covers the viewport only.'
            : 'Form controls, credential-marked elements, embedded frames and canvases are masked. Screenshot covers the rendered viewport only.'] }
      } finally { await this.evaluate(page, top, 'unmask', {}).catch(() => {}) }
    }
    throw new Error('Unknown browser inspection command.')
  }

  dispose(): void {
    this.cancelPick()
    this.stopTest({ reason: 'disposed' })
    this.disposed = true
    this.clear()
    for (const page of this.readers.values()) if (!page.contents.isDestroyed() && page.contents.debugger.isAttached()) page.contents.debugger.detach()
    this.readers.clear()
  }
}
