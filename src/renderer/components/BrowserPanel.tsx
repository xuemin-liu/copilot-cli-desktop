import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import { flushSync } from 'react-dom'
import type { BrowserCertificateWarning, BrowserDebugState, BrowserViewMode } from '../../main/browser-debug-types.js'
import { certificateCanProceed, certificateProblem } from '../../main/browser-certificates.js'
import { errorMessage } from '../errors.js'
import { BrowserActivity } from './BrowserActivity.js'
import { BrowserRecordingPanel, RecordButton, type RecordingOptions } from './BrowserRecording.js'
import { BrowserToolbar } from './BrowserToolbar.js'
import { ConsoleErrorsIcon, PickElementIcon, ScreenshotIcon } from './Icons.js'
import { attachClipboardImage, insertIntoPrompt } from '../prompt-insert.js'
import { formatBrowserContext } from '../../main/browser-context-format.js'
import { MAX_PICKED_ELEMENTS, composeElementSelection, pickedElementLabel } from '../../main/browser-pick-compose.js'
import { overridesStatus } from '../../main/browser-overrides-status.js'
import { isShortcutModifier } from '../platform.js'

const EMPTY_BROWSER: BrowserDebugState = {
  activePageId: 0, pages: [], zoomFactor: 1, view: 'page',
  recordingConsole: true, recordingNetwork: true, preserveConsole: true, preserveNetwork: true,
  url: '', loading: false, canGoBack: false, canGoForward: false,
  devtools: false, error: null, console: [], network: [], sitePermissions: [], history: [],
}
const BROWSER_VIEWS = {
  page: 'Page', console: 'Console', network: 'Network', devtools: 'DevTools / Overrides', activity: 'Activity',
} satisfies Record<BrowserViewMode, string>
const BROWSER_VIEW_NAMES = Object.keys(BROWSER_VIEWS) as BrowserViewMode[]

/** A popup window's error, named after its page here: the main process keeps titles out of the error itself. */
function shownError(state: BrowserDebugState): string | null {
  const page = state.errorPageId === undefined ? undefined : state.pages.find(entry => entry.id === state.errorPageId)
  return page ? `⧉ ${page.title}: ${state.error}` : state.error
}

/** Drawn by the app rather than the page, so no website or assistant can answer it. Proceed stays behind Advanced. */
function CertificateWarning({ warning, popup, banner, answer }: { warning: BrowserCertificateWarning; popup?: string | undefined; banner: boolean; answer: (kind: 'proceed' | 'back') => void }): JSX.Element {
  return <section className={banner ? 'browser-certificate browser-certificate-banner' : 'browser-certificate'} role="alert" aria-label="Certificate warning">
    <h2>⚠ Your connection to {warning.host} is not private</h2>
    {popup && <p>In the popup window “{popup}”.</p>}
    <p>{certificateProblem(warning.error, warning.host)} Someone could be reading or changing what you send to this site.</p>
    <p className="browser-certificate-code">{warning.error}</p>
    <div><button type="button" onClick={() => answer('back')}>Go back</button></div>
    <details>
      <summary>Advanced</summary>
      <dl>
        <dt>Issued to</dt><dd>{warning.subject || 'Not stated'}</dd>
        <dt>Issued by</dt><dd>{warning.issuer || 'Not stated'}</dd>
        <dt>Fingerprint</dt><dd>{warning.fingerprint}</dd>
      </dl>
      {certificateCanProceed(warning.error) ? <>
        <p>Only continue if you trust this site and expect this certificate. The browser will accept this certificate for {warning.host} until the app quits, including during session browser tests.</p>
        <button type="button" className="browser-certificate-proceed" onClick={() => answer('proceed')}>Proceed to {warning.host} (unsafe)</button>
      </> : <p>This error can't be bypassed, so the browser won't open this site.</p>}
    </details>
  </section>
}

const MASKED = ' (form fields, credential-marked elements, frames and canvases are masked)'
const WL_CLIPBOARD = ' Antigravity asks for wl-clipboard in the distribution to read it.'

/** The session whose prompt takes the screenshot. A Linux CLI reads the Windows clipboard itself after Alt+V, so for
 * WSL the wording says what Desktop sent and never that the image arrived. */
export interface ScreenshotTarget { wsl: boolean; antigravity: boolean }

export function screenshotTitle(target: ScreenshotTarget): string {
  const title = 'Attach a screenshot of the page to the prompt (form fields, credentials, frames and canvases are masked)'
  return target.wsl ? title + '. The Linux CLI reads it from the Windows clipboard.' + (target.antigravity ? WL_CLIPBOARD : '') : title
}

export function screenshotNotice(target: ScreenshotTarget, redacted: boolean): string {
  const masked = redacted ? MASKED : ''
  return target.wsl
    ? `Screenshot placed on the Windows clipboard and Alt+V sent${masked}. Wait until the image appears in the prompt, then press Enter.${target.antigravity ? WL_CLIPBOARD : ''}`
    : `Screenshot placed on the clipboard and attached with Alt+V${masked}. Review the prompt, then press Enter.`
}

export function deliverBrowserPrompt(options: {
  independent: boolean
  currentTarget: string | null
  /** The session in front when the person asked, for content that arrives later. It goes to no other. */
  requestedTarget?: string | null | undefined
  tabId: string
  detail: { text: string } | { image: true }
  done: string
  attachImage?: (destination: string) => boolean
  insertText?: (destination: string, text: string) => boolean
}): { ok: true; notice: string } | { ok: false; error: string } {
  if (options.independent && !options.currentTarget) {
    return { ok: false, error: 'Open or resume a session in this window to attach browser context.' }
  }
  if (options.independent && options.requestedTarget !== undefined && options.requestedTarget !== options.currentTarget) {
    return { ok: false, error: 'The session in front changed before this was ready. Nothing was added. Try again.' }
  }
  const destination = options.independent ? options.currentTarget! : options.tabId
  const delivered = 'image' in options.detail
    ? (options.attachImage ?? attachClipboardImage)(destination)
    : (options.insertText ?? insertIntoPrompt)(destination, options.detail.text)
  if (!delivered) {
    return { ok: false, error: 'Open or focus the session terminal in this window to attach browser context.' }
  }
  return { ok: true, notice: options.done }
}

export function BrowserPanel({
  tabId, obscured, active, unloaded = false, sessionTitle = 'Browser', independent = false, promptTargetId = null, promptWsl = false, promptAntigravity = false, dock,
}: {
  tabId: string; obscured: boolean; active: boolean; unloaded?: boolean; sessionTitle?: string; independent?: boolean
  promptTargetId?: string | null; promptWsl?: boolean; promptAntigravity?: boolean; dock?: { openInWindow: () => void; settings: JSX.Element }
}): JSX.Element {
  const [state, setState] = useState(EMPTY_BROWSER)
  const [addressDraft, setAddressDraft] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const [selection, setSelection] = useState<string[]>([])
  const [note, setNote] = useState('')
  const [capturing, setCapturing] = useState(false)
  const [recordingOptions, setRecordingOptions] = useState<RecordingOptions>({ labels: true, includeText: false })
  const [findOpen, setFindOpen] = useState(false)
  const [findText, setFindText] = useState('')
  const findInput = useRef<HTMLInputElement>(null)
  const [controlsOpen, setControlsOpen] = useState(false)
  const controlsButton = useRef<HTMLButtonElement>(null)
  const controls = useRef<HTMLDivElement>(null)
  const controlsId = `browser-controls-${tabId}`
  const [notice, setNotice] = useState<string | null>(null)
  const [hiddenNotice, setHiddenNotice] = useState<string | null>(null)
  const initialized = useRef<Promise<BrowserDebugState> | null>(null)
  const [ready, setReady] = useState(false)
  const lastBounds = useRef<string>('null')
  const fitViewport = useRef<(() => Promise<void>) | null>(null)
  const surfaceVisible = active && !obscured
  // The recording bar and review panel sit above the page, so the page view is placed again when they change.
  const recordingLayout = `${state.recording?.active?.status ?? ''}|${state.recording?.review?.id ?? ''}|${state.recording?.busy ?? ''}`
  const wasVisible = useRef(false)
  const screenshotTarget = { wsl: promptWsl, antigravity: promptAntigravity }
  const latest = useRef({ state, picking, sessionTitle, screenshotTarget })
  latest.current = { state, picking, sessionTitle, screenshotTarget }
  const promptDestination = useRef(promptTargetId)
  useLayoutEffect(() => {
    promptDestination.current = promptTargetId
    return () => { promptDestination.current = null }
  }, [promptTargetId])
  const viewport = useRef<HTMLDivElement>(null)
  const urlInput = useRef<HTMLInputElement>(null)
  const goButton = useRef<HTMLButtonElement>(null)
  const addressRevision = useRef(0)
  const pendingAddressRevision = useRef<number | null>(null)
  const lastAddress = useRef({ pageId: 0, url: '' })
  const discardAddressDraft = (): void => {
    addressRevision.current++
    pendingAddressRevision.current = null
    setAddressDraft(null)
  }
  // Only desktop:browser-state reports this session's recording; other replies keep the last one it reported.
  const recordingState = useRef<BrowserDebugState['recording']>(undefined)
  const accept = (next: BrowserDebugState, withRecording = false): void => {
    if (withRecording) recordingState.current = next.recording
    else { const { recording: _recording, ...rest } = next; next = recordingState.current ? { ...rest, recording: recordingState.current } : rest }
    if (independent) next = { ...next, console: next.console.filter(entry => entry.pageId === next.activePageId), network: next.network.filter(entry => entry.pageId === next.activePageId) }
    setState(next)
    const previous = lastAddress.current
    lastAddress.current = { pageId: next.activePageId, url: next.url }
    const focused = document.activeElement
    const editing = document.hasFocus() && (focused === urlInput.current || focused === goButton.current)
    // A new page or a later navigation replaces an abandoned draft. Focus changes alone keep it available.
    if (previous.pageId !== next.activePageId || (previous.url !== next.url && !editing && pendingAddressRevision.current === null)) {
      discardAddressDraft()
    }
  }
  const refreshRecording = (): void => { void window.copilotDesktop.browserState(tabId).then(next => accept(next, true), error => setError(errorMessage(error))) }
  const run = (promise: Promise<BrowserDebugState>, focusAddress = false): void => {
    setError(null)
    void promise.then(next => {
      accept(next)
      if (focusAddress) urlInput.current?.focus()
    }).catch(error => setError(errorMessage(error)))
  }
  const submitAddress = (): void => {
    closeControls()
    const revision = ++addressRevision.current
    pendingAddressRevision.current = revision
    const address = urlInput.current?.value.trim() ?? ''
    setError(null)
    void window.copilotDesktop.browserNavigate(tabId, address).then(next => {
      accept(next)
      // A completed submission shows the committed address, unless the person edited or submitted it again.
      if (addressRevision.current === revision) setAddressDraft(null)
    }).catch(error => {
      if (pendingAddressRevision.current === revision) setError(errorMessage(error))
    }).finally(() => {
      if (pendingAddressRevision.current === revision) pendingAddressRevision.current = null
    })
  }
  const navigateCurrentPage = (action: 'back' | 'forward' | 'reload' | 'hard-reload'): void => {
    discardAddressDraft()
    run(window.copilotDesktop.browserAction(tabId, action))
  }
  useEffect(() => {
    // Unload frees the main-process BrowserDebug while retaining this panel's fields.
    // Resume must open its replacement to restore the saved page and CLI endpoint.
    if (unloaded) { initialized.current = null; setReady(false); return }
    if (!active) return
    setError(null)
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async (): Promise<void> => {
      try { const next = await window.copilotDesktop.browserState(tabId); if (!disposed) accept(next, true) }
      catch (error) { if (!disposed) setError(errorMessage(error)) }
      if (!disposed) timer = setTimeout(() => { void poll() }, 1000)
    }
    // Opening belongs to the session lifetime, polling to the visible tool lifetime.
    if (!initialized.current) {
      const opening = window.copilotDesktop.browserOpen(tabId)
      initialized.current = opening
      void opening.catch(() => { if (initialized.current === opening) initialized.current = null })
    }
    void initialized.current.then(() => { if (!disposed) { setReady(true); void poll() } })
      .catch(error => { if (!disposed) setError(errorMessage(error)) })
    return () => { disposed = true; clearTimeout(timer) }
  }, [tabId, active, unloaded])
  useEffect(() => { if (!active) setControlsOpen(false) }, [active])
  useLayoutEffect(() => {
    if (wasVisible.current && !surfaceVisible) {
      const current = latest.current
      const stopped = [current.state.testing?.running && current.state.testing.visibilityRequired !== false ? 'Testing stopped' : '', current.picking ? 'Element picking stopped' : ''].filter(Boolean)
      if (stopped.length) setHiddenNotice(`${current.sessionTitle}: ${stopped.join('; ')} because the browser was hidden.`)
    }
    wasVisible.current = surfaceVisible
  }, [surfaceVisible])
  useLayoutEffect(() => {
    const element = viewport.current
    if (!element) return
    let disposed = false
    const updateBounds = async (force = false): Promise<void> => {
      const b = element.getBoundingClientRect()
      const bounds = ready && surfaceVisible && b.width > 0 && b.height > 0 ? { x: b.x, y: b.y, width: b.width, height: b.height } : null
      const signature = JSON.stringify(bounds)
      if (disposed || (!force && signature === lastBounds.current)) return
      lastBounds.current = signature
      try { await window.copilotDesktop.browserBounds(tabId, bounds) }
      catch (error) {
        if (!disposed && surfaceVisible) { lastBounds.current = ''; setError(errorMessage(error)) }
        if (force) throw error
      }
    }
    fitViewport.current = () => updateBounds(true)
    const resize = (): void => { void updateBounds() }
    const observer = new ResizeObserver(resize)
    observer.observe(element)
    window.addEventListener('resize', resize)
    resize()
    return () => { disposed = true; fitViewport.current = null; observer.disconnect(); window.removeEventListener('resize', resize) }
  }, [tabId, surfaceVisible, ready, error, state.error, state.certificateWarning?.id, recordingLayout])
  useLayoutEffect(() => () => {
    if (lastBounds.current !== 'null') {
      lastBounds.current = 'null'
      void window.copilotDesktop.browserBounds(tabId, null).catch(() => {})
    }
  }, [tabId])
  useEffect(() => window.copilotDesktop.onBrowserPicked((id, text) => {
    if (id === tabId) setSelection(list => list.length >= MAX_PICKED_ELEMENTS ? list : [...list, text])
  }), [tabId])
  const toPrompt = (detail: { text: string } | { image: true }, done: string, requestedTarget?: string | null): boolean => {
    const outcome = deliverBrowserPrompt({
      independent: Boolean(independent),
      currentTarget: promptDestination.current ?? null,
      requestedTarget,
      tabId,
      detail,
      done,
    })
    if (!outcome.ok) {
      setNotice(null)
      setError(outcome.error)
      return false
    }
    setError(null)
    setNotice(outcome.notice)
    return true
  }
  const selectElements = (): void => {
    setError(null); setNotice(null); setPicking(true); setSelecting(true)
    void window.copilotDesktop.browserPickMany(tabId).catch(error => setError(errorMessage(error))).finally(() => { setPicking(false); setSelecting(false) })
  }
  const addSelection = (): void => {
    void window.copilotDesktop.browserPickCancel(tabId).catch(() => {})
    if (toPrompt({ text: composeElementSelection(selection, note) }, 'Elements added to the prompt box. Review them and press Enter to send.')) {
      setSelection([])
      setNote('')
    }
  }
  const pickElement = (several = false): void => {
    if (picking) { void window.copilotDesktop.browserPickCancel(tabId).catch(() => {}); return }
    if (several) { selectElements(); return }
    setError(null); setNotice(null); setPicking(true)
    const requestedTarget = promptDestination.current ?? null
    void window.copilotDesktop.browserPick(tabId).then(text => {
      if (text) toPrompt({ text }, 'Element added to the prompt box. Review it and press Enter to send.', requestedTarget)
    }).catch(error => setError(errorMessage(error))).finally(() => setPicking(false))
  }
  const closeControls = (): void => {
    if (controls.current?.contains(document.activeElement)) controlsButton.current?.focus()
    setControlsOpen(false)
  }
  const showView = (view: BrowserViewMode): void => {
    closeControls()
    run(window.copilotDesktop.browserAction(tabId, `view:${view}`))
  }
  const addScreenshot = (): void => {
    setError(null); setNotice(null); setCapturing(true)
    const requestedTarget = promptDestination.current ?? null
    const capture = async (): Promise<{ redacted: boolean }> => {
      if (controlsOpen) {
        // The disclosure temporarily takes up page space. Capture the restored viewport.
        flushSync(closeControls)
        await fitViewport.current?.()
      }
      return window.copilotDesktop.browserScreenshot(tabId)
    }
    void capture().then(result => {
      toPrompt({ image: true }, screenshotNotice(latest.current.screenshotTarget, result.redacted), requestedTarget)
    }).catch(error => setError(errorMessage(error))).finally(() => setCapturing(false))
  }
  const addConsole = (): void => {
    setError(null)
    const text = formatBrowserContext({ url: state.url, pageId: state.activePageId, console: state.console, network: state.network })
    if (!text) { setNotice('This page has no console messages or failed requests yet.'); return }
    toPrompt({ text }, 'Console errors and failed requests added to the prompt box. Review them and press Enter to send.')
  }
  const openFind = (): void => {
    setFindOpen(true)
    setTimeout(() => { findInput.current?.focus(); findInput.current?.select() }, 0)
  }
  const closeFind = (): void => {
    setFindOpen(false)
    void window.copilotDesktop.browserFindStop(tabId).then(accept).catch(() => {})
  }
  useEffect(() => window.copilotDesktop.onBrowserShortcut((id, name) => {
    if (id !== tabId || !active || obscured) return
    if (name === 'find') openFind()
    else { setFindOpen(false) }
  }), [tabId, active, obscured]) // eslint-disable-line react-hooks/exhaustive-deps
  const find = (text: string, forward: boolean, next: boolean): void => {
    if (!text) { void window.copilotDesktop.browserFindStop(tabId).then(accept).catch(() => {}); return }
    run(window.copilotDesktop.browserFind(tabId, text, forward, next))
  }
  const report = (promise: Promise<void>): void => { setError(null); void promise.catch(error => setError(errorMessage(error))) }
  const overrides = overridesStatus(state.overrides)
  const activePage = state.pages.find(page => page.id === state.activePageId)
  const certificate = state.certificateWarning
  // The native page covers the viewport in other views, and a popup window's warning is not about the selected page.
  const certificateInPage = certificate?.pageId === state.activePageId && state.view === 'page'
  // key: each warning starts with Advanced closed, so a click meant for an earlier warning cannot land on Proceed.
  const certificateNotice = certificate && <CertificateWarning key={certificate.id} warning={certificate} banner={!certificateInPage}
    popup={certificate.pageId === state.activePageId ? undefined : state.pages.find(page => page.id === certificate.pageId)?.title ?? 'Another page'}
    answer={kind => run(window.copilotDesktop.browserAction(tabId, `certificate-${kind}:${certificate.id}`))} />
  const pageError = certificate?.pageId === (state.errorPageId ?? state.activePageId) ? null : state.error && shownError(state)
  const testingMessage = state.testing?.running ? `Step ${state.testing.step}/${state.testing.total}: ${state.testing.label}` : ''
  const showingPage = state.view === 'page'
  return <aside className="browser-panel" aria-label="Debug browser" style={{ display: active ? undefined : 'none' }}
    onKeyDown={event => {
      if (isShortcutModifier(event) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f') { event.preventDefault(); openFind() }
      if ((controlsOpen || picking) && event.key === 'Escape' && (controls.current?.contains(event.target as Node) || event.target === controlsButton.current)) {
        event.preventDefault()
        if (picking) void window.copilotDesktop.browserPickCancel(tabId).catch(error => setError(errorMessage(error)))
        closeControls()
      }
    }}>
    {hiddenNotice && <p className="browser-notice" role="status">{hiddenNotice} <button type="button" aria-label="Dismiss browser interruption notice" onClick={() => setHiddenNotice(null)}>Dismiss</button></p>}
    <BrowserToolbar onSubmit={event => { event.preventDefault(); submitAddress() }}
      address={{ ref: urlInput, list: `browser-history-${tabId}`, value: addressDraft ?? state.url, onChange: event => {
        addressRevision.current++
        setAddressDraft(event.target.value)
      } }} history={state.history}
      canGoBack={state.canGoBack} canGoForward={state.canGoForward} canReload={Boolean(state.url)} loading={state.loading}
      certificateBypass={state.certificateBypass} toolsOpen={!showingPage} returnToPageTitle={`Return to Page from ${BROWSER_VIEWS[state.view]}`}
      placement={dock ? 'panel' : undefined} controlsId={controlsId} controlsOpen={controlsOpen} buttons={{
        back: { onClick: () => navigateCurrentPage('back') },
        forward: { onClick: () => navigateCurrentPage('forward') },
        reload: { onClick: event => navigateCurrentPage(event.shiftKey || event.ctrlKey || event.metaKey ? 'hard-reload' : 'reload') },
        go: { ref: goButton },
        devtools: { onClick: () => showView(showingPage ? 'devtools' : 'page') },
        ...(dock && { move: { onClick: dock.openInWindow } }),
        more: { ref: controlsButton, onClick: () => setControlsOpen(open => !open) },
      }} />
    <div id={controlsId} ref={controls} className="browser-controls" hidden={!controlsOpen}>
      <div className="browser-tabs" role="group" aria-label="Browser views">
        {BROWSER_VIEW_NAMES.map(name => <button type="button" key={name} aria-pressed={state.view === name} onClick={() => showView(name)}>
          {BROWSER_VIEWS[name]}{name === 'activity' && ` (${state.console.length + state.network.length})`}
        </button>)}
      </div>
      <div className="browser-context-actions" role="group" aria-label="Browser prompt context and zoom">
        <button type="button" className="browser-pick" title="Select an element on the page and add it to the prompt (Esc cancels). Shift+click to select several elements and add a comment." aria-label="Select element to add to the prompt"
          aria-pressed={picking} disabled={!state.url || (!showingPage && !picking) || Boolean(state.recording?.active)} onClick={event => { closeControls(); pickElement(event.shiftKey) }}><PickElementIcon /> Select element</button>
        <RecordButton tabId={tabId} recording={state.recording} options={recordingOptions} setOptions={setRecordingOptions}
          disabled={!state.url || !showingPage || picking || Boolean(state.testing?.running)} onError={setError}
          onStarted={() => { closeControls(); setNotice(null); refreshRecording() }} />
        <button type="button" className="browser-pick" title={screenshotTitle(screenshotTarget)} aria-label="Attach screenshot to the prompt"
          disabled={!state.url || !showingPage || capturing} onClick={addScreenshot}><ScreenshotIcon /> Attach screenshot</button>
        <button type="button" className="browser-pick" title="Add this page's console errors and failed requests to the prompt" aria-label="Add console errors to the prompt"
          disabled={!state.url} onClick={() => { closeControls(); addConsole() }}><ConsoleErrorsIcon /> Add console errors</button>
        <button type="button" className="browser-zoom" aria-label={`Browser zoom ${Math.round(state.zoomFactor * 100)}%, select to reset`} title="Page zoom: Ctrl+= zooms in, Ctrl+- zooms out, Ctrl+0 or this button resets"
          onClick={() => run(window.copilotDesktop.browserAction(tabId, 'zoom-reset'))}>Zoom {Math.round(state.zoomFactor * 100)}%</button>
      </div>
      {dock?.settings}
    </div>
    {!independent && <div className="browser-pages" role="tablist" aria-label="Browser pages">
      {state.pages.map(page => <div className="browser-page" key={page.id}>
        <button type="button" role="tab" aria-selected={state.activePageId === page.id} title={[page.url, page.window && 'Open in its own window', page.error].filter(Boolean).join('\n')}
          onClick={() => run(window.copilotDesktop.browserAction(tabId, `select-page:${page.id}`))}>{page.error && <span className="browser-page-error" aria-label="Error">⚠ </span>}{page.window && <span className="browser-page-window" aria-label="In its own window">⧉ </span>}{page.title}</button>
        <button type="button" aria-label={`Close browser page ${page.title}`} disabled={!page.window && state.pages.filter(entry => !entry.window).length <= 1}
          onClick={() => run(window.copilotDesktop.browserAction(tabId, `close-page:${page.id}`))}>×</button>
      </div>)}
      <button type="button" className="browser-new-page" aria-label="New browser page" title="New page" disabled={state.pages.length >= 32}
        onClick={() => run(window.copilotDesktop.browserAction(tabId, 'new-page'), true)}>+</button>
    </div>}
    {independent && state.view !== 'page' && <p className="browser-capture-scope">Showing this page. Capture, preserve and clear controls affect all project browser pages.</p>}
    {state.dialog && <div className="browser-dialog" role="alertdialog" aria-label="Page dialog">
      <p><strong>{state.dialog.type === 'beforeunload' ? 'Leave this page?' : state.dialog.pageId === state.activePageId ? 'This page says'
        : `“${state.pages.find(page => page.id === state.dialog?.pageId)?.title ?? 'Another page'}” says`}</strong> {state.dialog.message || (state.dialog.type === 'beforeunload' ? 'Changes you made may not be saved.' : '')}</p>
      <div>
        <button type="button" autoFocus onClick={() => run(window.copilotDesktop.browserDialog(tabId, true, state.dialog!.pageId))}>{state.dialog.type === 'beforeunload' ? 'Leave' : 'OK'}</button>
        {state.dialog.type !== 'alert' && <button type="button" onClick={() => run(window.copilotDesktop.browserDialog(tabId, false, state.dialog!.pageId))}>{state.dialog.type === 'beforeunload' ? 'Stay' : 'Cancel'}</button>}
      </div>
    </div>}
    {findOpen && <div className="browser-find" role="search" aria-label="Find in page">
      <input ref={findInput} type="text" aria-label="Find in page" placeholder="Find in page" maxLength={500} value={findText}
        onChange={event => { setFindText(event.target.value); find(event.target.value, true, false) }}
        onKeyDown={event => {
          if (event.key === 'Enter') { event.preventDefault(); find(findText, !event.shiftKey, true) }
          else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeFind() }
        }} />
      <output aria-live="polite">{state.find ? (state.find.matches ? `${state.find.active} of ${state.find.matches}` : 'No matches') : ''}</output>
      <button type="button" aria-label="Previous match" disabled={!state.find?.matches} onClick={() => find(findText, false, true)}>↑</button>
      <button type="button" aria-label="Next match" disabled={!state.find?.matches} onClick={() => find(findText, true, true)}>↓</button>
      <button type="button" aria-label="Close find" onClick={closeFind}>×</button>
    </div>}
    {(error || pageError) && <p className="browser-error" role="alert">{error || pageError}</p>}
    {!certificateInPage && certificateNotice}
    {(selecting || selection.length > 0) && <div className="browser-selection" role="group" aria-label="Selected elements">
      <p>{selecting ? `Click elements in the page (${selection.length} of ${MAX_PICKED_ELEMENTS}). Press Esc when you are done.` : `${selection.length} element${selection.length === 1 ? '' : 's'} selected.`}</p>
      {selection.length > 0 && <ul>{selection.map((block, index) => <li key={index}><span>{pickedElementLabel(block)}</span>
        <button type="button" aria-label={`Remove ${pickedElementLabel(block)} from the selection`} onClick={() => setSelection(list => list.filter((_item, position) => position !== index))}>×</button></li>)}</ul>}
      <input type="text" aria-label="Comment about the selected elements" placeholder="Comment (optional)" maxLength={500} value={note} onChange={event => setNote(event.target.value)} />
      <div>
        <button type="button" disabled={selection.length === 0 && !note.trim()} onClick={addSelection}>Add to prompt</button>
        <button type="button" onClick={() => { void window.copilotDesktop.browserPickCancel(tabId).catch(() => {}); setSelection([]); setNote('') }}>Clear</button>
      </div>
    </div>}
    <BrowserRecordingPanel tabId={tabId} recording={state.recording} onError={setError} onNotice={setNotice} onChanged={refreshRecording}
      promptTarget={() => promptDestination.current ?? null} />
    {!error && !state.error && (picking && !selecting ? <p className="browser-notice" role="status">Click an element in the page. Press Esc to cancel.</p>
      : notice && <p className="browser-notice" role="status">{notice}</p>)}
    <div className={`browser-viewport${state.view === 'page' && activePage?.window ? ' browser-viewport-detached' : ''}`} ref={viewport}>
      {certificateInPage && certificateNotice}
      {state.view === 'page' && !certificateInPage && (activePage?.window
        ? <p className="browser-hint">This page is open in its own window.{' '}
            <button type="button" onClick={() => run(window.copilotDesktop.browserAction(tabId, `select-page:${activePage.id}`))}>Show window</button></p>
        : !state.url && <p className="browser-hint">Enter your web app URL above.</p>)}
      {state.view === 'activity' && <BrowserActivity state={state} tabId={tabId} run={run} report={report} />}
    </div>
    <footer className="browser-footer"><div className="browser-footer-status">
      <span role="status" title={testingMessage}>{testingMessage || (state.loading ? 'Loading…' : independent ? 'Browser control follows tab ownership.' : 'This session’s browser activity is available to Copilot CLI.')}</span>
      {state.testing?.running && <button type="button" onClick={() => run(window.copilotDesktop.browserAction(tabId, 'testing:off'))}>Stop test</button>}
    </div>
      {state.testing?.report && <details className="browser-test-report"><summary>{state.testing.report.pageId !== state.activePageId ? `Last test on page ${state.testing.report.pageId}` : 'Last test'}: {state.testing.report.status}</summary>
        <p>{state.testing.report.description}</p><p>Expected: {state.testing.report.expected}</p>
        <ol>{state.testing.report.steps.map((step, index) => <li key={index}>{step.outcome?.replaceAll('-', ' ') ?? step.status}: {step.label}{step.reason ? ` — ${step.reason}` : ''}</li>)}</ol>
      </details>}
      <div className="browser-footer-details">
        <details className="browser-permissions"><summary>Site permissions ({state.sitePermissions.length})</summary>
          {state.sitePermissions.length === 0
            ? <p>Pages are asked before they can copy to or read from your clipboard or show notifications. Your answers appear here and apply to every session's browser until you forget them; camera, microphone, location and other permissions are always blocked.</p>
            : <><ul>{state.sitePermissions.map(entry => <li key={entry.id}>
                <span><strong>{entry.decision === 'allow' ? 'Allowed' : 'Blocked'}</strong> {entry.origin}: {entry.label}</span>
                <button type="button" aria-label={`Forget ${entry.decision === 'allow' ? 'allowed' : 'blocked'} permission for ${entry.origin}: ${entry.label}`}
                  onClick={() => run(window.copilotDesktop.browserAction(tabId, `forget-permission:${entry.id}`))}>Forget</button></li>)}</ul>
                <button type="button" onClick={() => run(window.copilotDesktop.browserAction(tabId, 'forget-permissions'))}>Forget all</button></>}
        </details>
        <details className="browser-overrides"><summary><span className={`browser-overrides-${overrides.tone}`}>{overrides.text}</span></summary>
          <p>Open DevTools / Overrides → Sources → Overrides, select your existing Chrome overrides folder, and enable Local Overrides. Overrides apply to a page while its DevTools runs, shown or hidden. Save local edits and reload the page to test them.</p>
          {overrides.tone !== 'on' && <button type="button" onClick={() => run(window.copilotDesktop.browserAction(tabId, 'view:devtools'))}>Open DevTools / Overrides</button>}
        </details>
      </div>
    </footer>
  </aside>
}
