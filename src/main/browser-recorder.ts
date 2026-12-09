// Drives one workflow recording over CDP: installs the recorder in an isolated world of every enrolled page and frame,
// receives its actions through a binding only that world has, and removes everything again when the recording ends.
import { randomBytes } from 'node:crypto'
import { CREDENTIAL_PATTERN_SOURCE } from './browser-read-credentials.js'
import { sanitizedText } from './browser-privacy.js'
import { COLLECTION_WORDS, IDENTIFIER_TOKEN_SOURCE, SENSITIVE_ELEMENT_SOURCE, recordingUrl, selectorValueSafe } from './browser-record-privacy.js'
import { browserRecorderSource } from './browser-recorder-script.js'
import { RecordingLog, checkPageAction, type RecordingOptions, type RecordingPage } from './browser-recording.js'

type Params = Record<string, any> // CDP's JSON events have domain-specific structures.

/** How the recorder reaches a page's debugger: the reader's own connection, which stays attached for capture. */
export interface RecorderTransport {
  /** Attaches the page's debugger if needed; rejects when it cannot be (native DevTools owns it, the page closed). */
  attach(pageId: number): Promise<void>
  /** The page's attached frame sessions (out-of-process iframes). */
  sessions(pageId: number): string[]
  send(pageId: number, method: string, params?: Params, sessionId?: string): Promise<Params>
  /** Takes a hold on Runtime for a debugger session, which stays enabled while anyone holds it. */
  runtime(pageId: number, sessionId?: string): Promise<RuntimeRelease>
}

/** Releases one hold taken with RuntimeHolds.take: a no-op once released, or once its debugger connection is gone. */
export type RuntimeRelease = () => Promise<void>

/** Runtime holds on one page's debugger sessions ('' is the page's own): Runtime is enabled for the first holder of a
 * session and disabled after the last, so a recorder still tearing down never disables it under a newer one. Each hold
 * belongs to the connection it was taken on: when the session or the page's debugger goes away its holds are dropped,
 * and a release from before then can never touch a hold taken after it. */
export class RuntimeHolds {
  private readonly sessions = new Map<string, { holders: Set<symbol>; enabled: Promise<unknown> }>()
  constructor(private readonly send: (method: 'Runtime.enable' | 'Runtime.disable', sessionId: string | undefined) => Promise<unknown>) {}
  async take(sessionId: string | undefined): Promise<RuntimeRelease> {
    const key = sessionKey(sessionId)
    let session = this.sessions.get(key)
    if (!session) {
      const enabled = this.send('Runtime.enable', sessionId)
      session = { holders: new Set(), enabled }
      this.sessions.set(key, session)
      // A failed enable ends the session's holds: every holder waiting on it fails too.
      const current = session
      enabled.catch(() => { if (this.sessions.get(key) === current) this.sessions.delete(key) })
    }
    const current = session, hold = Symbol('runtime hold')
    current.holders.add(hold)
    try { await current.enabled } catch (error) { current.holders.delete(hold); throw error }
    return async () => {
      if (!current.holders.delete(hold) || this.sessions.get(key) !== current || current.holders.size > 0) return
      this.sessions.delete(key)
      await this.send('Runtime.disable', sessionId)
    }
  }
  count(sessionId: string | undefined): number { return this.sessions.get(sessionKey(sessionId))?.holders.size ?? 0 }
  /** The session went away, and Runtime with it. */
  forget(sessionId: string | undefined): void { this.sessions.delete(sessionKey(sessionId)) }
  /** The page's debugger disconnected: every session's Runtime is gone. */
  clear(): void { this.sessions.clear() }
}

/** Bounds on what a page's world can send. */
const MAX_PAYLOAD = 64 * 1024
const HOLD_MS = 500
const MAX_HELD = 50
const FLUSH_MS = 150

interface WorldContext { sessionId: string | undefined; contextId: number; frameId: string }
interface PageState {
  generation: number
  mainFrameId: string | null
  /** Sessions ('' for the page itself) the recorder was installed in, with their new-document script identifiers. */
  installed: Map<string, string | null>
  /** This recorder's Runtime holds, by session (see RecorderTransport.runtime). */
  runtime: Map<string, RuntimeRelease>
  /** The page's own reinstall after its debugger came back, while it runs. */
  resuming: Promise<boolean> | null
  /** The install in progress on each session: an attempt the debugger outlived (it detached, and the recorder may have
   * installed again on the new connection) touches none of these maps. */
  attempts: Map<string, symbol>
  contexts: Map<string, WorldContext>
  held: { params: Params; sessionId: string | undefined; at: number }[]
  heldTimer: ReturnType<typeof setTimeout> | null
  /** When the page's debugger disconnected, until it is attached again. */
  gapSince: number | null
}

/** Recording ids (`r123456`): unique in this run of the desktop, and not guessable from one another's order alone. */
let recordingCounter = 100_000 + Math.floor(Math.random() * 800_000)
function nextRecordingId(): string {
  if (++recordingCounter > 999_999) recordingCounter = 100_000
  return `r${recordingCounter}`
}

const sessionKey = (sessionId: string | undefined): string => sessionId ?? ''
/** Whether the recorder is installed in a page itself on its current debugger connection, with no attempt in progress. */
const rootInstalled = (state: PageState): boolean => state.installed.has('') && !state.attempts.has('')
const contextKey = (sessionId: string | undefined, contextId: number): string => `${sessionId ?? ''}:${contextId}`
const errorText = (error: unknown): string => sanitizedText(error instanceof Error ? error.message : String(error)).slice(0, 200)

export class BrowserRecorder {
  readonly log: RecordingLog
  private readonly binding = `__cdr_${randomBytes(12).toString('hex')}`
  private readonly world = `copilot-desktop-recorder-${randomBytes(8).toString('hex')}`
  private readonly guard = `__cdr_guard_${randomBytes(12).toString('hex')}`
  private readonly pages = new Map<number, PageState>()
  /** Pages that left the recording; they are never enrolled again in it. */
  private readonly ended = new Set<number>()
  private generations = 0
  private finished = false

  constructor(private readonly transport: RecorderTransport, options: RecordingOptions, now = Date.now(), id = nextRecordingId()) {
    this.log = new RecordingLog(id, options, now)
  }

  get active(): boolean { return !this.finished }
  enrolled(pageId: number): boolean { return this.pages.has(pageId) }
  /** Whether any page is still being recorded. */
  get recordingAny(): boolean { return this.pages.size > 0 }
  /** Whether the page was ever part of this recording (it may have closed or left since). */
  includes(pageId: number): boolean { return this.pages.has(pageId) || this.ended.has(pageId) || this.log.hasPage(pageId) }

  private source(generation: number): string {
    return browserRecorderSource({ binding: this.binding, guard: this.guard, generation, includeText: this.log.options.includeText, labels: this.log.options.labels,
      credential: CREDENTIAL_PATTERN_SOURCE, sensitive: SENSITIVE_ELEMENT_SOURCE, identifier: IDENTIFIER_TOKEN_SOURCE, collection: COLLECTION_WORDS }, selectorValueSafe)
  }

  private note(pageId: number, type: 'gap' | 'unsupported', reason: string, time = Date.now()): void {
    this.log.add({ type, time: Math.min(time, Date.now()), pageId, reason })
  }

  /** Starts on the pages the owner may use. Refused when none of them can be recorded. */
  async start(pages: RecordingPage[]): Promise<void> {
    const results = await Promise.allSettled(pages.map(page => this.enroll(page.id, page, false)))
    // The caller reports cancellation if the recording was discarded during enrollment.
    if (this.finished) return
    if (!results.some(result => result.status === 'fulfilled')) {
      const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      await this.discard()
      throw new Error(failure ? `This browser page cannot be recorded: ${errorText(failure.reason)}` : 'Open a browser page to record.')
    }
    // A debugger may have disconnected during frame setup. An in-flight reconnect can also be superseded while we wait.
    const awaited = new Set<Promise<boolean>>()
    while (!this.finished) {
      const states = [...this.pages.values()]
      if (states.some(rootInstalled)) return
      const reconnects = states.map(state => state.resuming)
        .filter((promise): promise is Promise<boolean> => promise !== null && !awaited.has(promise))
      if (!reconnects.length) {
        await this.discard()
        throw new Error(states.length
          ? "This browser page cannot be recorded: the browser's debugger disconnected before capture started"
          : 'No browser page remained available when recording started.')
      }
      for (const promise of reconnects) awaited.add(promise)
      await Promise.allSettled(reconnects)
    }
  }

  /** Adds a page to the recording and installs the recorder in it and its frames. A later page that cannot be recorded
   * is noted as unsupported; a page at the start rejects, so a recording never starts with nothing in it. */
  async enroll(pageId: number, page: RecordingPage, announce: boolean): Promise<void> {
    if (this.finished || this.ended.has(pageId) || this.pages.has(pageId)) return
    const state: PageState = { generation: ++this.generations, mainFrameId: null, installed: new Map(), runtime: new Map(), resuming: null, attempts: new Map(), contexts: new Map(), held: [], heldTimer: null, gapSince: null }
    this.pages.set(pageId, state)
    this.log.addPage(page)
    // A new page starts blank: its first navigation carries its address.
    if (announce) this.log.add({ type: 'page-open', time: Date.now(), pageId, ...(page.opener !== null ? { opener: page.opener } : {}), kind: page.kind })
    try {
      await this.transport.attach(pageId)
      let installed = await this.install(pageId, undefined)
      // The debugger disconnected mid-install. A starting page counts only once a reconnect has installed the recorder
      // again, so Record never reports success with nothing capturing; a page opened later resumes when it reconnects.
      if (!installed && !announce && !this.finished && this.pages.get(pageId) === state) {
        if (!rootInstalled(state)) installed = (await state.resuming?.catch(() => false)) ?? false
        if (!installed && !rootInstalled(state)) throw new Error("the browser's debugger disconnected before capture started")
      }
      for (const sessionId of this.transport.sessions(pageId)) await this.install(pageId, sessionId).catch(() => {})
    } catch (error) {
      if (this.pages.get(pageId) === state) this.note(pageId, 'unsupported', `Page ${pageId} could not be recorded: ${errorText(error)}`)
      if (!announce) { this.pages.delete(pageId); throw error }
    }
  }

  /** Installs the recorder in one session: the binding exists before the script runs, and the world's contexts are reported. */
  /** Installs the recorder in a page or frame session; false when there was nothing to do or its connection went away. */
  private async install(pageId: number, sessionId: string | undefined): Promise<boolean> {
    const state = this.pages.get(pageId)
    const key = sessionKey(sessionId)
    if (!state || this.finished || state.installed.has(key)) return false
    state.installed.set(key, null)
    const attempt = Symbol('install')
    state.attempts.set(key, attempt)
    const current = (): boolean => state.attempts.get(key) === attempt
    let release: RuntimeRelease | undefined
    try {
      release = await this.transport.runtime(pageId, sessionId)
      // The connection this attempt began on is gone: its hold went with it.
      if (!current()) { await release(); return false }
      state.runtime.set(key, release)
      await this.transport.send(pageId, 'Runtime.addBinding', { name: this.binding, executionContextName: this.world }, sessionId)
      if (!sessionId) {
        const tree = await this.transport.send(pageId, 'Page.getFrameTree', {}).catch(() => null)
        state.mainFrameId = typeof tree?.frameTree?.frame?.id === 'string' ? tree.frameTree.frame.id : null
      }
      const result = await this.transport.send(pageId, 'Page.addScriptToEvaluateOnNewDocument', { source: this.source(state.generation), worldName: this.world, runImmediately: true }, sessionId)
      if (!current()) { await release(); return false }
      state.attempts.delete(key)
      if (this.pages.get(pageId) !== state || this.finished) { await this.uninstall(pageId, state, sessionId, typeof result.identifier === 'string' ? result.identifier : null); return false }
      state.installed.set(key, typeof result.identifier === 'string' ? result.identifier : null)
      return true
    } catch (error) {
      // Only this attempt's own state and hold: a reinstall on a new connection keeps its own.
      const own = current()
      if (own) {
        state.attempts.delete(key)
        if (state.installed.get(key) === null) state.installed.delete(key)
        if (state.runtime.get(key) === release) state.runtime.delete(key)
      }
      await release?.().catch(() => null)
      if (own) throw error
      return false
    }
  }

  private async releaseRuntime(state: PageState, key: string): Promise<void> {
    const release = state.runtime.get(key)
    state.runtime.delete(key)
    await release?.().catch(() => null)
  }

  private async uninstall(pageId: number, state: PageState, sessionId: string | undefined, identifier: string | null): Promise<void> {
    const send = (method: string, params: Params = {}): Promise<unknown> => this.transport.send(pageId, method, params, sessionId).catch(() => null)
    if (identifier) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
    await send('Runtime.removeBinding', { name: this.binding })
    await this.releaseRuntime(state, sessionKey(sessionId))
  }

  /** Runs one of the world controller's methods in every live world of the page (or of every page). */
  private async call(method: 'pause()' | 'resume()' | 'stop(false)' | 'stop(true)', only?: { pageId: number; state: PageState }): Promise<void> {
    const expression = `globalThis[${JSON.stringify(this.guard)}]?.${method}`
    const calls: Promise<unknown>[] = []
    for (const [id, state] of only ? [[only.pageId, only.state] as const] : this.pages) {
      for (const context of state.contexts.values()) {
        calls.push(this.transport.send(id, 'Runtime.evaluate', { expression, contextId: context.contextId, returnByValue: true }, context.sessionId).catch(() => null))
      }
    }
    await Promise.all(calls)
  }

  pause(now = Date.now()): Promise<void> { this.log.pause(now); return this.call('pause()') }
  resume(now = Date.now()): Promise<void> { this.log.resume(now); return this.call('resume()') }

  /** Asks every world for what it still buffers, waits for it, then removes the recorder everywhere. */
  async stop(): Promise<void> {
    if (this.finished) return
    const at = Date.now()
    await this.call('stop(false)')
    await new Promise(resolve => setTimeout(resolve, FLUSH_MS))
    this.log.stop(at)
    await this.cleanup()
  }

  /** Ends the recording without keeping what the pages still buffer (the owner left, or the browser closed). */
  async discard(): Promise<void> {
    if (this.finished) return
    this.log.stop(Date.now())
    await this.call('stop(true)')
    await this.cleanup()
  }

  private async cleanup(): Promise<void> {
    this.finished = true
    const work: Promise<void>[] = []
    for (const [pageId, state] of this.pages) {
      if (state.heldTimer) clearTimeout(state.heldTimer)
      for (const [key, identifier] of state.installed) work.push(this.uninstall(pageId, state, key || undefined, identifier))
    }
    await Promise.all(work)
    this.pages.clear()
  }

  /** A page stopped being one the owner may use. Its generation is retired first, so nothing it still sends is kept;
   * then its worlds drop their buffers and stop. It does not rejoin this recording. */
  async leave(pageId: number, reason: string): Promise<void> {
    const state = this.pages.get(pageId)
    if (!state) return
    // Out of the recording at once: nothing more from or about this page joins the log while its world is torn down.
    state.generation = -1
    this.pages.delete(pageId)
    this.ended.add(pageId)
    if (state.heldTimer) { clearTimeout(state.heldTimer); state.heldTimer = null }
    state.held = []
    this.note(pageId, 'gap', reason)
    await this.call('stop(true)', { pageId, state })
    await Promise.all([...state.installed].map(([key, identifier]) => this.uninstall(pageId, state, key || undefined, identifier)))
  }

  /** The page closed. */
  closed(pageId: number): void {
    const state = this.pages.get(pageId)
    if (!state) return
    if (state.heldTimer) clearTimeout(state.heldTimer)
    this.pages.delete(pageId)
    this.ended.add(pageId)
    this.log.add({ type: 'page-close', time: Date.now(), pageId })
  }

  // --- Hooks from the reader -------------------------------------------------------------------------------------------

  /** The page's debugger (no session) or one of its frame sessions is attached and enabled. */
  attached(pageId: number, sessionId?: string): void {
    const state = this.pages.get(pageId)
    if (!state || this.finished) return
    if (!sessionId && state.gapSince !== null) {
      state.gapSince = null
      const resuming = this.install(pageId, undefined)
      state.resuming = resuming
      void resuming.then(installed => { if (installed) this.note(pageId, 'gap', `Capture on page ${pageId} resumed.`) })
        .catch(error => this.note(pageId, 'unsupported', `Page ${pageId} could not be recorded again: ${errorText(error)}`))
        .finally(() => { if (state.resuming === resuming) state.resuming = null })
      return
    }
    if (sessionId) void this.install(pageId, sessionId).catch(error => this.note(pageId, 'unsupported', `A frame on page ${pageId} could not be recorded: ${errorText(error)}`))
  }

  /** The page's debugger disconnected: its bindings and scripts are gone until it is attached again. */
  detached(pageId: number): void {
    const state = this.pages.get(pageId)
    if (!state || this.finished || state.gapSince !== null) return
    state.gapSince = Date.now()
    // The reader's Runtime holds for this debugger connection are gone with it.
    state.installed.clear(); state.runtime.clear(); state.attempts.clear(); state.contexts.clear()
    this.note(pageId, 'gap', `Capture on page ${pageId} was interrupted: the browser's debugger disconnected.`)
  }

  sessionDetached(pageId: number, sessionId: string): void {
    const state = this.pages.get(pageId)
    if (!state) return
    state.installed.delete(sessionKey(sessionId))
    state.runtime.delete(sessionKey(sessionId))
    state.attempts.delete(sessionKey(sessionId))
    for (const [key, context] of state.contexts) if (context.sessionId === sessionId) state.contexts.delete(key)
  }

  /** An embedded frame was not attached because the page has too many. */
  frameLimit(pageId: number): void {
    if (this.pages.has(pageId)) this.note(pageId, 'unsupported', `An embedded frame on page ${pageId} was not recorded: too many frames.`)
  }

  /** A CDP event for the page. Returns true when it was the recorder's own and needs no other handling. */
  message(pageId: number, method: string, params: Params, sessionId?: string): boolean {
    const state = this.pages.get(pageId)
    if (method === 'Runtime.bindingCalled') {
      if (params.name !== this.binding) return false
      if (state && !this.finished) this.called(pageId, state, params, sessionId)
      return true
    }
    if (!state) return false
    if (method === 'Runtime.executionContextCreated') {
      const context = params.context as Params | undefined
      if (context?.name !== this.world || typeof context.id !== 'number') return false
      state.contexts.set(contextKey(sessionId, context.id), { sessionId, contextId: context.id, frameId: String(context.auxData?.frameId ?? '') })
      // A document that loads during a pause starts recording; tell it the recording is paused.
      if (this.log.paused) void this.transport.send(pageId, 'Runtime.evaluate', { expression: `globalThis[${JSON.stringify(this.guard)}]?.pause()`, contextId: context.id }, sessionId).catch(() => {})
      this.release(pageId, state)
      return true
    }
    if (method === 'Runtime.executionContextDestroyed') {
      state.contexts.delete(contextKey(sessionId, Number(params.executionContextId)))
      return false
    }
    if (method === 'Runtime.executionContextsCleared') {
      for (const [key, context] of state.contexts) if (context.sessionId === sessionId) state.contexts.delete(key)
      return false
    }
    if (method === 'Page.javascriptDialogOpening') {
      const type = ['alert', 'confirm', 'prompt', 'beforeunload'].includes(params.type) ? params.type : 'JavaScript'
      this.note(pageId, 'unsupported', `A ${type} dialog opened; its answer is not recorded.`)
    }
    return false
  }

  private called(pageId: number, state: PageState, params: Params, sessionId: string | undefined): void {
    const context = state.contexts.get(contextKey(sessionId, Number(params.executionContextId)))
    if (!context) {
      // The world's context is reported before its first call; hold a call that overtook it, briefly.
      if (state.held.length >= MAX_HELD) return
      state.held.push({ params, sessionId, at: Date.now() })
      state.heldTimer ??= setTimeout(() => {
        state.heldTimer = null
        if (state.held.length) this.note(pageId, 'gap', `${state.held.length} action${state.held.length === 1 ? '' : 's'} on page ${pageId} could not be placed in a frame and were dropped.`)
        state.held = []
      }, HOLD_MS)
      return
    }
    if (typeof params.payload !== 'string' || params.payload.length > MAX_PAYLOAD) return
    let message: Params
    try { message = JSON.parse(params.payload) } catch { return }
    if (!message || message.g !== state.generation || state.generation < 0) return
    const action = checkPageAction(message.a, text => sanitizedText(text))
    if (!action) return
    const { menu, ...rest } = action
    const main = !context.sessionId && (state.mainFrameId === null || context.frameId === state.mainFrameId)
    const frameUrl = !main && typeof message.f === 'string' ? recordingUrl(message.f) : undefined
    this.log.add({ ...rest, pageId, frame: main ? 'main' : this.log.frameName(`${context.sessionId ?? ''}:${context.frameId}`), ...(frameUrl ? { frameUrl } : {}) },
      menu === 'cancelled' || menu === 'pending' ? menu : undefined)
  }

  private release(pageId: number, state: PageState): void {
    if (!state.held.length) return
    const held = state.held
    state.held = []
    for (const call of held) this.called(pageId, state, call.params, call.sessionId)
    if (!state.held.length && state.heldTimer) { clearTimeout(state.heldTimer); state.heldTimer = null }
  }
}
