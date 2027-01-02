import { randomBytes } from 'node:crypto'
import { open, readFile, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http'
import { join } from 'node:path'
import { BaseWindow, BrowserWindow, ClipboardItem, Menu, WebContentsView, clipboard, dialog, screen, session as electronSession } from 'electron'
import type { BrowserWindowConstructorOptions, OnBeforeRequestListenerDetails, OnHeadersReceivedListenerDetails, OnSendHeadersListenerDetails, Session, WebContents } from 'electron'
import { browserControlPath, validateBrowserScreenshotPath } from '../cli/browser-control.js'
import { executeBrowserTest, parseTestForm, testBaselinePaths } from '../cli/browser-test-client.js'
import { isFormType, isJsonType, parseFormFields, readBody } from './form-body.js'
import { constantTimeTokenEqual } from '../cli/runtime-core.js'
import { writeFileAtomic } from './atomic-file.js'
import { parseSafeHttpUrl } from './external-targets.js'
import { parseBrowserAddress } from './browser-url.js'
import type { BrowserBounds, BrowserDebugState, BrowserNetworkEntry, BrowserViewMode } from './browser-debug-types.js'
import { restorableUrl, sanitizedHeaders, sanitizedText, sanitizedUrl } from './browser-privacy.js'
import { readableUrl } from './browser-read-privacy.js'
import { BrowserReader, type BrowserCursor } from './browser-reader.js'
import { browserTestLabel } from './browser-test-activity.js'
import { BROWSER_READ_COMMANDS, browserReadMethod, validateBrowserReadCommand } from '../cli/browser-read-command.js'
import { MAX_BASELINE_BYTES, MAX_TEST_BYTES, MAX_TEST_IMAGES, MAX_TEST_REQUEST_BYTES } from './browser-test-plan.js'
import { replaceDevtoolsPreferencesScript, type DevtoolsPreferences } from './browser-devtools-settings.js'

/** A plan sent as form data, with its test inputs. */
// The plan's text, its inputs, and up to one reference PNG per allowed comparison.
const MAX_TEST_FORM_BYTES = 2 * MAX_TEST_BYTES + 64 * 1024 + MAX_TEST_IMAGES * (MAX_BASELINE_BYTES + 8 * 1024)

/** Save a screenshot in a new file and answer with its metadata and path, as `browser.ps1 screenshot -OutputPath` does. */
async function saveScreenshot(value: unknown, path: string): Promise<unknown> {
  const result = value as { imageBase64?: unknown } | null
  if (typeof result?.imageBase64 !== 'string') return value
  const { imageBase64, ...metadata } = result
  const file = await open(path, 'wx')
  try { await file.writeFile(Buffer.from(imageBase64, 'base64')) } finally { await file.close() }
  return { ...metadata, path }
}
import { SITE_PERMISSIONS, SitePermissions, sitePermissionTarget, type AskSitePermission } from './browser-permissions.js'
import { CertificateExceptions, certificateCanProceed, certificateHost, type CertificateFailure } from './browser-certificates.js'
import { BrowserZoom, nextZoomFactor, zoomSite } from './browser-zoom.js'
import { contextMenuItems, type ContextMenuId, type ContextMenuInput } from './browser-context-menu.js'
import { BrowserHistory } from './browser-history.js'
import { BROWSER_POPOUT_TOOLBAR_HEIGHT, createBrowserPopoutToolbar, toolbarHeight, type BrowserPopoutToolbar, type ToolbarCommand, type ToolbarRecording, type ToolbarReview } from './browser-popout-toolbar.js'
import { OVERRIDES_SCRIPT, POPUP_OVERRIDES_LOADED_SCRIPT, POPUP_OVERRIDES_READY_SCRIPT, overridesFromDevtools, overridesFromPreferences, popupOverrideResponseScript, type OverridesSetting } from './browser-overrides.js'
import { ConsoleBuffer } from './browser-console-buffer.js'
import { BrowserRecorder } from './browser-recorder.js'
import type { RecordedAction, RecordingLog, RecordingPage } from './browser-recording.js'
import { recordingUrl } from './browser-record-privacy.js'
import type { ConsoleMessage } from './browser-test-console.js'

const MAX_ENTRIES = 300
const MAX_PAGES = 32
const POPUP_OVERRIDES_DRAIN_MS = 2000
/** A popup response waiting on its override files fails only when the folder stops loading, however large it is. */
const POPUP_OVERRIDES_STALL_MS = 15000
const POPUP_OVERRIDES_ACTIVATION_MS = 15000
/** DevTools reports no progress while it lists the folder, so this only stops a folder that never finishes listing. */
const POPUP_OVERRIDES_LISTING_MS = 5 * 60_000
const browsersBySession = new WeakMap<Session, Set<BrowserDebug>>()
const certificateExceptionsBySession = new WeakMap<Session, CertificateExceptions>()

/** A session's certificate exceptions: browsers on the shared browser profile share them, as in one Chrome profile. */
function certificateExceptions(session: Session): CertificateExceptions {
  let exceptions = certificateExceptionsBySession.get(session)
  if (!exceptions) certificateExceptionsBySession.set(session, exceptions = new CertificateExceptions())
  return exceptions
}

/** The address a page shows: while its capture-enabling blank document is up, the address it is loading. */
function shownUrl(page: BrowserPage): string {
  if (page.certificateWarning) return page.certificateWarning.url
  const url = page.contents.isDestroyed() ? '' : page.contents.getURL()
  return page.priming && url === 'about:blank' ? page.lastUrl : url || page.lastUrl
}

interface BrowserPage {
  contents: WebContents
  view: WebContentsView
  tools: WebContentsView | null
  /** Where the DevTools view is mounted: a panel window (`owner`), the page's own window (`window`), or nowhere. */
  toolsHost: 'owner' | 'window' | null
  /** The BrowserWindow whose contentView currently owns `tools` when `toolsHost === 'owner'`. */
  toolsWindow: BrowserWindow | null
  /** The BrowserWindow whose contentView currently owns `view` when docked (or parked hidden). */
  dockWindow: BrowserWindow | null
  /** Explicit docked host window when hosted in a session document window (Multiple documents mode). */
  hostWindow: BrowserWindow | null
  /** Explicit docked bounds within `hostWindow` (null while hidden). */
  hostBounds: BrowserBounds | null
  /** Per-page find state so Find in one window never interferes with another window. */
  findQuery: string
  findResult: { matches: number; active: number } | null
  /** Whether the page's view is attached to a panel window (`dockWindow !== null`). */
  attached: boolean
  loading: boolean
  error: string | null
  lastUrl: string
  /** The blank document that enables capture on a never-loaded page is showing; report lastUrl instead. */
  priming: boolean
  devtools: boolean
  viewMode?: BrowserViewMode
  panel: 'console' | 'network' | 'sources' | null
  /** Local Overrides as this page's running DevTools last reported it. */
  overrides: OverridesSetting | null
  /** The page's own window, when it opened as a popup window or was popped out of the panel. */
  window: BaseWindow | null
  /** The controls of that window. */
  chrome: WindowChrome | null
  /** The page that opened it, selected again when a popup window closes. */
  opener: number | null
  /** When someone last clicked, tapped or typed in the page (0 once a popup window used it). */
  activatedAt: number
  /** The certificate refused for the navigation in progress, until the navigation reports how it ended. */
  certificateFailure: CertificateFailure | null
  /** The refused certificate the user is being asked about; the panel shows this warning in place of the page. */
  certificateWarning: CertificateFailure | null
  /** The error of the last failed load, which the next navigation to another document replaces. */
  loadFailure: string | null
}

/** A page window's toolbar and layout: the page fills it below the toolbar, with its DevTools docked below the page. */
interface WindowChrome {
  readonly window: BaseWindow
  readonly toolbar: BrowserPopoutToolbar
  controlsOpen: boolean
  height: number
  /** An address the toolbar refused, shown until the next accepted one. */
  addressError: string | null
  /** A Record or Stop from this window still under way: further ones are ignored until it settles. */
  pending: 'starting' | 'stopping' | null
  /** What the last Record, Stop or review action came to, until the next one, a navigation from the toolbar, or a change
   * of the recording state or owner it was about (`noticeContext`). */
  notice: string | null
  noticeContext: string | null
  /** The review of the recording this window's own Stop ended, while it waits for its owner; once it no longer applies
   * (closed, shared or discarded anywhere, the page acting for another owner, a new run of the owner) it is gone. */
  review: WindowReviewState | null
  /** A Save JSON or Add to prompt from this window's review still under way. */
  reviewBusy: boolean
  /** The review a "stopped from another surface" notice is about: the notice goes once that review stops waiting. */
  noticeReview: { owner: string; id: string } | null
  fit(): void
  /** Remove what the window added to its page, once. */
  dispose(): void
}

/**
 * Recording from a page window's toolbar, for browsers whose recordings have an owner to review them (project browsers).
 * Each call names the window's page; the owner and the pages recorded are the same as for that page's panel.
 */
export interface WindowRecordControl {
  state(pageId: number): ToolbarRecording
  /** Whom the window records for: a notice about one no longer applies to another. */
  context(pageId: number): string
  start(pageId: number): Promise<void>
  /** Stops the run the page records for: whose it was (its `context` then), the review it waits in, and whether this call
   * made the stop or joined one another surface made. */
  stop(pageId: number): Promise<{ owner: string; reviewId: string; initiated: boolean }>
  /** That review while the page still records for `owner` and the review waits. */
  review(pageId: number, owner: string, reviewId: string): WindowReview | null
  rename(pageId: number, owner: string, reviewId: string, name: string): void
  /** Close, Discard, Save JSON or Add to prompt; resolves with what the window says after it. `still` says whether the
   * window still shows that review. */
  act(pageId: number, owner: string, reviewId: string, action: WindowReviewAction, labels: boolean, window: BaseWindow, still: () => boolean): Promise<string | null>
}
export type WindowReviewAction = 'review-prompt' | 'review-save' | 'review-close' | 'review-discard'
export interface WindowReview {
  id: string
  name: string
  meta: string
  labelsAvailable: boolean
  canShare: boolean
  lines(labels: boolean): readonly string[]
}
interface WindowReviewState {
  readonly owner: string
  readonly id: string
  labels: boolean
  /** The timeline for one labels choice, kept while it is shown. */
  lines: { labels: boolean; value: readonly string[] } | null
}
const STOPPED_ELSEWHERE = 'Recording stopped from another surface; review it in the Browser panel.'

/** DevTools takes this share of a page window below its toolbar, as Chrome docks it at the bottom. */
const WINDOW_DEVTOOLS_SHARE = 0.45

/** Input that lets a page open a popup window, and how long it lasts: Chromium's transient user activation. */
const ACTIVATING_INPUT = new Set(['mouseDown', 'mouseUp', 'rawKeyDown', 'keyDown', 'char', 'touchEnd', 'gestureTap'])
const ACTIVATION_MS = 5000

/** Own browser session, with native Chromium DevTools, scoped reading and CLI telemetry.
 * Capture uses Electron events, so opening DevTools cannot detach a CDP collector. */
/** The workflow recording running in this browser: whose it is, which pages it may cover, and the page last selected. */
interface ActiveRecording {
  recorder: BrowserRecorder; owner: string; eligible: (pageId: number) => boolean; selected: number | null
  /** The stop under way: a second Stop (from the panel or a page window) waits for it instead of stopping again. */
  stopping?: Promise<RecordingLog> | undefined
}

export class BrowserDebug {
  private readonly pages = new Map<number, BrowserPage>()
  private activePageId = 0
  private recording: ActiveRecording | null = null
  private preferencesWork: Promise<void> | null = null
  private preparingPreferences = false
  private storage!: Session
  private readonly projectMode: boolean
  private readonly changed: () => void
  private readonly onNewTab: ((pageId: number) => void) | undefined
  private readonly panelAllowsPage: (pageId: number) => boolean
  private readonly pageUsesMainHost: (pageId: number) => boolean
  private readonly allowedPanelPages: ((pageId: number) => ReadonlySet<number> | null) | undefined
  private readonly onPopup: ((id: number, openerId: number) => void) | undefined
  private readonly canCreatePage: () => string | null
  private readonly pendingClose = new Map<number, Promise<boolean>>()
  private server: Server | null = null
  private serverStart: Promise<void> | null = null
  private readonly token = randomBytes(32).toString('hex')
  private readonly endpointPath: string
  private readonly reportError: (message: string) => void
  /** Console history; state.console is its entries array, kept in step after every clear. */
  private readonly consoleBuffer = new ConsoleBuffer(id => this.pages.has(id))
  private readonly consoleWatchers = new Map<number, Set<(message: ConsoleMessage) => void>>()
  private certificateSequence = 0
  private bounds: BrowserBounds | null = null
  private readonly started = new Map<string, number>()
  private disposed = false
  private settingsWrite = Promise.resolve()
  private readonly reader: BrowserReader
  private readonly sitePermissions: SitePermissions
  private readonly askPermission: AskSitePermission
  private readonly customApprovePermission: ((description: string) => Promise<boolean>) | undefined
  private readonly zoom: BrowserZoom
  private readonly unsubscribeZoom: () => void
  /** The Chromium partition this browser's pages use; with the shared browser profile, other browsers use it too. */
  readonly partition: string
  /** The partition its DevTools runs in when this session keeps Local Overrides to itself; null for the shared ones. */
  readonly devtoolsPartition: string | null
  private readonly tabId: string
  private readonly notifyShortcut: (name: 'find' | 'find-close', pageId?: number) => void
  /** Returns whether the app took the shortcut; one it leaves goes on to the window (its menu, if it has one). */
  private readonly appShortcut: ((name: 'git-toggle' | 'close-window', pageId: number) => boolean) | undefined
  private readonly showMenu: (menu: Menu, window: BaseWindow) => void
  /** Asks whether to leave a popup window whose page holds unsaved changes (its beforeunload guard). */
  private readonly confirmLeave: (window: BaseWindow) => Promise<boolean>
  /** Whether a page asking for a window gets one: only while the browser is in its own window. Beside the terminal,
   * popups stay tabs. */
  private readonly popupWindows: () => boolean
  private readonly onReturnToPanel: ((pageId: number) => void | Promise<void>) | undefined
  private readonly recordControl: WindowRecordControl | undefined
  /** The user focused a page, in the panel or in its own window. */
  private readonly onPageFocus: ((pageId: number) => void) | undefined
  private readonly history: BrowserHistory
  private overridesRead: Promise<void> | null = null
  private overridesReadAt = 0
  private savedOverrides: OverridesSetting | null = null
  private savedOverridesAt = 0
  private state: BrowserDebugState = {
    activePageId: 0, pages: [], zoomFactor: 1, view: 'page',
    recordingConsole: true, recordingNetwork: true, preserveConsole: true, preserveNetwork: true,
    url: '', loading: false, canGoBack: false, canGoForward: false,
    devtools: false, error: null, console: this.consoleBuffer.entries, network: [], sitePermissions: [], history: [],
  }

  constructor(private owner: BrowserWindow, private readonly settingsPath: string,
    options: { endpointPath?: string; partition?: string; devtoolsPartition?: string; reportError?: (message: string) => void; approveInteraction?: (description: string) => Promise<boolean>; approvePermission?: (description: string) => Promise<boolean>; tabId?: string; history?: BrowserHistory; sitePermissions?: SitePermissions; zoom?: BrowserZoom; notify?: (name: 'find' | 'find-close', pageId?: number) => void; onAppShortcut?: (name: 'git-toggle' | 'close-window', pageId: number) => boolean; showMenu?: (menu: Menu, window: BaseWindow) => void; confirmLeave?: (window: BaseWindow) => Promise<boolean>; popupWindows?: () => boolean; projectMode?: boolean; panelAllowsPage?: (pageId: number) => boolean; pageUsesMainHost?: (pageId: number) => boolean; allowedPanelPages?: (pageId: number) => ReadonlySet<number> | null; changed?: () => void; testActivityChanged?: () => void; canCreatePage?: () => string | null; onNewTab?: (pageId: number) => void; onPopup?: (id: number, openerId: number) => void; onReturnToPanel?: (pageId: number) => void | Promise<void>; onPageFocus?: (pageId: number) => void; recordControl?: WindowRecordControl } = {}) {
    this.projectMode = options.projectMode === true
    this.changed = () => {
      if (!this.disposed) queueMicrotask(() => {
        // Page windows show their own page's state; the panel shows the rest.
        for (const page of this.pages.values()) this.syncWindow(page)
        options.changed?.()
      })
    }
    this.onReturnToPanel = options.onReturnToPanel
    this.recordControl = options.recordControl
    this.onPageFocus = options.onPageFocus
    this.panelAllowsPage = options.panelAllowsPage ?? (() => true)
    this.pageUsesMainHost = options.pageUsesMainHost ?? (() => true)
    this.allowedPanelPages = options.allowedPanelPages
    this.onPopup = options.onPopup
    this.onNewTab = options.onNewTab
    this.canCreatePage = options.canCreatePage ?? (() => null)
    this.popupWindows = options.popupWindows ?? (() => false)
    this.appShortcut = options.onAppShortcut
    this.history = options.history ?? new BrowserHistory()
    this.zoom = options.zoom ?? new BrowserZoom()
    this.partition = options.partition ?? `browser-debug:${randomBytes(16).toString('hex')}`
    this.devtoolsPartition = options.devtoolsPartition ?? null
    this.showMenu = options.showMenu ?? ((menu, window) => { if (!window.isDestroyed()) menu.popup({ window }) })
    this.confirmLeave = options.confirmLeave ?? (async window => {
      if (window.isDestroyed()) return false
      const { response } = await dialog.showMessageBox(window, { type: 'question', title: 'Leave site?', message: 'Leave site?',
        detail: 'Changes you made may not be saved.', buttons: ['Leave', 'Cancel'], defaultId: 0, cancelId: 1, noLink: true })
      return response === 0
    })
    this.tabId = options.tabId ?? ''
    this.notifyShortcut = options.notify ?? ((name, _pageId) => { if (!this.owner.isDestroyed() && this.tabId) this.owner.webContents.send('desktop:browser-shortcut', this.tabId, name) })
    this.endpointPath = options.endpointPath ?? browserControlPath()
    this.reportError = options.reportError ?? (message => console.warn(message))
    this.sitePermissions = options.sitePermissions ?? new SitePermissions()
    this.customApprovePermission = options.approvePermission
    this.askPermission = (origin, permission, signal) => this.askPermissionForPage(undefined, origin, permission, signal)
    this.reader = new BrowserReader({ pages: () => [...this.pages.values()].map(page => page.contents),
      // A stop can be part of a selection change. Let it finish before taking snapshots, and
      // bypass changed() so a transient indicator never reconciles or saves browser tabs.
      testActivityChanged: () => queueMicrotask(() => {
        if (this.disposed) return
        this.syncWindows()
        options.testActivityChanged?.()
      }),
      panelAllowsPage: this.panelAllowsPage,
      opener: id => this.pages.get(id)?.opener ?? null,
      active: () => this.activePageId, select: id => { this.selectPage(id) }, owner: id => {
        const page = this.pages.get(id)
        return page ? this.pageHostWindow(page) : this.owner
      },
      recording: () => this.state.recordingNetwork, visible: id => this.pageVisible(id),
      backgroundReady: id => {
        const page = this.pages.get(id)
        if (!page || page.certificateWarning || (!page.window && (!page.attached || !page.dockWindow || page.dockWindow.isDestroyed()))) return false
        const { width, height } = page.view.getBounds()
        return width > 0 && height > 0
      },
      evidence: (pageId, startedAt, after) => {
        const slice = after === undefined ? null : this.consoleBuffer.slice(pageId, after)
        return { console: slice ? slice.entries : this.state.console.filter(entry => entry.pageId === pageId && entry.timestamp >= startedAt).slice(-100),
          capture: { recordingConsole: this.state.recordingConsole, recordingNetwork: this.state.recordingNetwork,
            ...(slice ? { consoleMessages: slice.total, consoleTruncated: slice.truncated, consoleComplete: slice.complete } : {}),
            limitations: ['Console evidence keeps at most 100 entries from this run, errors first, and repeats of one message once with a count. Each page keeps at most 300 console entries and all pages 1000; network activity keeps at most 300. consoleComplete is false when recording was off, or entries were evicted or cleared, during the run. Arbitrary application text can contain sensitive data.'] } }
      },
      console: {
        mark: () => this.consoleBuffer.mark(),
        slice: (pageId, after, through, max) => this.consoleBuffer.slice(pageId, after, through, max),
        watch: (pageId, listener) => {
          const listeners = this.consoleWatchers.get(pageId) ?? new Set()
          listeners.add(listener); this.consoleWatchers.set(pageId, listeners)
          return () => { listeners.delete(listener); if (!listeners.size) this.consoleWatchers.delete(pageId) }
        },
      },
      ...(options.approveInteraction ? { approve: options.approveInteraction } : {}) })
    const view = new WebContentsView({ webPreferences: {
      partition: this.partition, sandbox: true, contextIsolation: true,
      nodeIntegration: false, devTools: true,
    } })
    this.storage = view.webContents.session
    this.addPage(view, true)
    BrowserDebug.browsersOn(view.webContents.session).add(this)
    // Another browser changing a site's zoom changes it here too, as in one Chrome profile.
    this.unsubscribeZoom = this.zoom.subscribe((site, factor) => {
      for (const page of this.pages.values()) {
        if (page.contents.isDestroyed() || zoomSite(page.contents.getURL()) !== site || page.contents.getZoomFactor() === factor) continue
        page.contents.setZoomFactor(factor)
        this.syncWindow(page)
      }
    })
  }

  /**
   * The browsers using a Chromium session, installing that session's hooks the first time. With the shared browser
   * profile several browsers use one session, and Electron keeps one permission handler and one listener per
   * webRequest event per session, so each hook is offered to every browser and each acts only on its own pages.
   */
  private static browsersOn(session: Session): Set<BrowserDebug> {
    const known = browsersBySession.get(session)
    if (known) return known
    const browsers = new Set<BrowserDebug>()
    browsersBySession.set(session, browsers)
    const owning = (contents: WebContents | null): BrowserDebug | undefined => contents ? [...browsers].find(browser => browser.pages.has(contents.id)) : undefined
    // Only a few permissions can be granted, only to http(s) main frames of these browsers' pages, and only after the user answered a native prompt.
    session.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
      const target = sitePermissionTarget(permission, details.requestingUrl ?? requestingOrigin, details.isMainFrame)
      const browser = owning(contents)
      return Boolean(target && browser && browser.sitePermissions.allowed(target.origin, target.permission))
    })
    session.setPermissionRequestHandler((contents, permission, callback, details) => {
      const target = sitePermissionTarget(permission, details.requestingUrl, details.isMainFrame)
      const browser = owning(contents)
      if (!target || !browser || browser.disposed) { callback(false); return }
      const closed = new AbortController()
      const abort = (): void => closed.abort()
      contents.once('destroyed', abort)
      void browser.sitePermissions.request(target.origin, target.permission, closed.signal,
        (origin, perm, signal) => browser.reader.testingHidden(contents.id) ? Promise.resolve(null) : browser.askPermissionForPage(contents.id, origin, perm, signal))
        .finally(() => { contents.off('destroyed', abort) }).then(callback, () => callback(false))
    })
    session.on('will-download', event => event.preventDefault())
    // Request ids are unique within a session, so each browser records only requests from its own pages.
    const request = session.webRequest
    const filter = { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }
    request.onBeforeRequest(filter, (details, callback) => { for (const browser of browsers) browser.requestStarted(details); callback({}) })
    request.onSendHeaders(filter, details => { for (const browser of browsers) browser.requestHeadersSent(details) })
    request.onHeadersReceived(filter, (details, callback) => { for (const browser of browsers) browser.responseHeadersReceived(details); callback({}) })
    request.onBeforeRedirect(filter, details => { for (const browser of browsers) browser.networkEntry(details.id)?.redirects.push(sanitizedUrl(details.redirectURL)) })
    request.onCompleted(filter, details => { for (const browser of browsers) browser.requestFinished(details.id, details.statusCode, null) })
    request.onErrorOccurred(filter, details => { for (const browser of browsers) browser.requestFinished(details.id, null, details.error) })
    return browsers
  }

  get pageCount(): number { return this.pages.size }
  get ready(): Promise<void> { return this.preferencesWork ?? Promise.resolve() }
  initializePreferences(values: DevtoolsPreferences, complete: (values: DevtoolsPreferences) => void): void {
    const page = this.firstTab
    if (!page) throw new Error('Browser page closed')
    this.preparingPreferences = true
    this.preferencesWork = (async () => {
      page.priming = true
      if (!page.contents.getURL()) await page.contents.loadURL('about:blank')
      if (this.disposed || page.contents.isDestroyed()) throw new Error('Browser closed while opening')
      const tools = this.ensureDevtools(page)
      const current = await tools.executeJavaScript(replaceDevtoolsPreferencesScript(values)) as DevtoolsPreferences
      if (this.disposed || page.contents.isDestroyed()) throw new Error('Browser closed while opening')
      complete(current)
    })().catch(error => {
      page.error = `Could not apply shared browser settings: ${sanitizedText(String(error))}. Close this project's Browser tabs and open a new one to retry.`
      throw error
    }).finally(() => { page.priming = false; this.preparingPreferences = false; if (!this.disposed) { this.layout(); this.changed() } })
    void this.preferencesWork.catch(() => {})
  }
  pageList(): BrowserDebugState['pages'] {
    return [...this.pages].filter(([, page]) => !page.contents.isDestroyed()).map(([id, page]) => ({ id,
      title: page.contents.getTitle().slice(0, 160) || 'New browser', url: shownUrl(page),
      ...(page.window ? { window: true } : {}), ...(page.error ? { error: page.error } : {}) }))
  }
  /** Live navigable URL of a page (retaining query parameters and fragments) for same-session moves. */
  liveUrl(id: number): string {
    const page = this.pages.get(id)
    return page ? shownUrl(page) : ''
  }
  /** CLI status page entries for merging across project and global browser groups. */
  statusPages(allowsPage?: (id: number) => boolean): Array<{ id: number; url: string; window?: true }> {
    return this.pageList()
      .filter(page => allowsPage?.(page.id) !== false)
      .map(page => ({ id: page.id, url: sanitizedUrl(page.url), ...(page.window ? { window: true } : {}) }))
  }
  /** CLI `tabs` entries for merging across project and global browser groups. */
  readableTabs(cursor: BrowserCursor): Array<{ id: number; url: string; active: boolean; loading: boolean; openerId?: number }> {
    cursor.validate()
    if (this.disposed) throw new Error('Browser session has closed.')
    const activeId = cursor.active()
    const pages = [...this.pages.values()]
      .map(page => page.contents)
      .filter(contents => !contents.isDestroyed() && cursor.allowsPage?.(contents.id) !== false)
    return pages.map(contents => {
      const opener = this.openerOf(contents.id)
      return { id: contents.id, url: readableUrl(contents.getURL()), active: contents.id === activeId, loading: contents.isLoading(),
        ...(opener && pages.some(page => page.id === opener) ? { openerId: opener } : {}) }
    })
  }
  openerOf(id: number): number | null { return this.pages.get(id)?.opener ?? null }
  hasPage(id: number): boolean { return this.pages.has(id) && !this.pages.get(id)!.contents.isDestroyed() }
  /** Read UI selection without refreshing reader state or validating a command cursor. */
  get uiPageId(): number { return this.activePageId }
  selectUiPage(id: number): void { if (this.activePageId !== id) { this.selectPage(id); this.recordSelection(id); this.changed() } }
  createPage(): number {
    const limit = this.canCreatePage(); if (limit) throw new Error(limit)
    const page = this.addPage(new WebContentsView({ webPreferences: { session: this.storage, sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: true } }), false)
    return page.contents.id
  }
  private async askPermissionForPage(pageId: number | undefined, origin: string, permission: keyof typeof SITE_PERMISSIONS, signal: AbortSignal): Promise<boolean | null> {
    const description = `${origin} wants to ${SITE_PERMISSIONS[permission]}.\n\nBlock keeps it off. Either answer is remembered for every session's browser until you remove it under Site permissions. Camera, microphone, location, screen capture and other permissions are always blocked.`
    if (this.disposed || signal.aborted) return null
    if (this.customApprovePermission) return this.customApprovePermission(description)
    const page = pageId !== undefined ? this.pages.get(pageId) : undefined
    const owner = page ? this.pageHostWindow(page) : this.owner
    if (owner.isDestroyed()) return null
    if (owner.isMinimized()) owner.restore()
    if (!owner.isVisible()) owner.show()
    owner.focus()
    const { response } = await dialog.showMessageBox(owner, { type: 'question', title: 'Allow site permission?', message: this.projectMode ? 'A project browser page is asking for permission.' : 'A page in the session browser is asking for permission.',
      detail: description, buttons: ['Block', 'Allow'], defaultId: 0, cancelId: 0, noLink: true, signal })
    return signal.aborted ? null : response === 1
  }

  private pagePanelWindow(page: BrowserPage): BrowserWindow {
    return page.hostWindow && !page.hostWindow.isDestroyed() ? page.hostWindow : this.owner
  }

  private pageHostWindow(page: BrowserPage): BaseWindow {
    return page.window ?? this.pagePanelWindow(page)
  }

  private isMainHosted(page: BrowserPage): boolean {
    return page.hostWindow === null && this.pageUsesMainHost(page.contents.id)
  }

  private isPanelHostedVisible(page: BrowserPage): boolean {
    if (page.window) return false
    if (page.hostWindow) return !page.hostWindow.isDestroyed() && page.hostBounds !== null
    return this.pageUsesMainHost(page.contents.id) && this.activePageId === page.contents.id
  }

  private pageViewMode(page: BrowserPage): BrowserViewMode {
    return page.viewMode ?? (page.contents.id === this.activePageId && this.isMainHosted(page) ? this.state.view : 'page')
  }

  async closePage(id: number): Promise<boolean> {
    const existing = this.pendingClose.get(id); if (existing) return existing
    const page = this.pages.get(id); if (!page || page.contents.isDestroyed()) return true
    const operation = this.reader.closePage(id, () => this.confirmLeave(this.pageHostWindow(page)))
    this.pendingClose.set(id, operation)
    try { return await operation } finally { this.pendingClose.delete(id) }
  }
  private pageVisible(id: number): boolean {
    const page = this.pages.get(id)
    if (!page) return false
    if (page.window) return !page.window.isDestroyed() && page.view.getVisible()
    if (!page.attached || !page.dockWindow || page.dockWindow.isDestroyed()) return false
    const hasBounds = page.hostWindow ? page.hostBounds !== null : (this.isMainHosted(page) && id === this.activePageId && this.bounds !== null)
    return hasBounds && page.view.getVisible()
  }

  windowState(id: number): { window: boolean; ready: boolean } {
    const page = this.pages.get(id)
    if (!page || page.contents.isDestroyed()) throw new Error('Browser page closed')
    const host = this.pageHostWindow(page)
    return { window: page.window !== null, ready: this.pageVisible(id) && !host.isDestroyed() && host.isVisible() && !host.isMinimized() }
  }

  get readerBusy(): boolean { return this.reader.isBusy }

  get testActivity() { return this.reader.testActivity }

  get windowMoveBusy(): boolean {
    return this.recording !== null || this.pendingClose.size > 0 || this.reader.windowMoveBusy
      || [...this.pages.values()].some(page => page.chrome?.reviewBusy)
  }

  popOutPage(id: number): void {
    const page = this.pages.get(id); if (!page) throw new Error('Browser page closed')
    if (page.window) {
      if (page.window.isMinimized()) page.window.restore()
      page.window.show(); page.window.focus(); return
    }
    // The panel's DevTools for this page closes with it, as Return leaves it: the window opens its own on request.
    if (this.reader.testingPage(id)) this.reader.stopTest({ reason: 'page-hidden' })
    this.reader.cancelPick(id)
    this.leavePanelTools(page)
    page.hostWindow = null
    page.hostBounds = null
    this.detach(page)
    page.window = new BaseWindow({ width: 1000, height: 750, minWidth: 280, minHeight: 180, backgroundColor: '#171b22', title: page.contents.getTitle() || 'Browser' })
    page.window.setMenu(null)
    this.showInWindow(page, page.window)
    this.recordPage(id, { type: 'window', change: 'popped-out' })
    this.layout(); this.changed()
  }
  returnPage(id: number): void {
    const page = this.pages.get(id); if (!page?.window) return
    if (this.reader.testingPage(id)) this.reader.stopTest({ reason: 'page-hidden' })
    const window = page.window
    this.mountTools(page, null)
    page.chrome?.dispose()
    window.contentView.removeChildView(page.view)
    this.detach(page)
    page.window = null
    window.destroy()
    this.recordPage(id, { type: 'window', change: 'returned' })
    this.layout(); this.changed()
  }
  private controlState(pageId: number): BrowserDebugState {
    const page = this.pages.get(pageId)
    if (!page) throw new Error('Page closed; run tabs, then select a page ID.')
    const { errorPageId: _errorPageId, ...snapshot } = this.buildSnapshot(pageId, null)
    return { ...snapshot, activePageId: pageId, url: shownUrl(page), loading: page.loading,
      canGoBack: page.contents.navigationHistory.canGoBack(), canGoForward: page.contents.navigationHistory.canGoForward(),
      zoomFactor: page.contents.getZoomFactor(), error: page.error, testing: this.reader.testState }
  }

  /** The toolbar and DevTools act on the selected page; every page belongs to this terminal. */
  get view(): WebContentsView { return this.activePage.view }

  private get activePage(): BrowserPage { return this.pages.get(this.activePageId)! }

  /** The first page shown as a tab: the one whose address is restored next time. */
  private get firstTab(): BrowserPage | undefined {
    for (const page of this.pages.values()) if (!page.window) return page
    return undefined
  }

  /** `popup`: the opener's page opened this one itself (window.open or a link with a target), not a person. */
  private addPage(view: WebContentsView, activate: boolean, window: BaseWindow | null = null, opener: number | null = null, popup = false): BrowserPage {
    const contents = view.webContents
    const storage = contents.session
    const page: BrowserPage = { contents, view, tools: null, toolsHost: null, toolsWindow: null, dockWindow: null, hostWindow: null, hostBounds: null, findQuery: '', findResult: null, attached: false, loading: false, error: null, lastUrl: '', priming: false, devtools: false, panel: null, overrides: null, window, chrome: null, opener, activatedAt: 0, certificateFailure: null, certificateWarning: null, loadFailure: null }
    this.pages.set(contents.id, page)
    if (opener !== null) this.onPopup?.(contents.id, opener)
    this.reader.add(contents, popup && opener !== null ? opener : undefined)
    this.followRecording(contents.id)
    if (activate) {
      const previousPage = this.pages.get(this.activePageId)
      if (previousPage && this.isMainHosted(previousPage)) {
        this.endFind(true, this.activePageId)
        if (this.reader.testingPage(this.activePageId)) {
          this.reader.stopTest(popup && opener !== null ? { reason: 'popup-selected', pageId: contents.id, openerId: opener } : { reason: 'page-selected', pageId: contents.id })
        }
        this.reader.cancelPick(this.activePageId)
      }
      this.activePageId = contents.id; this.state.view = 'page'
    }
    if (window) this.showInWindow(page, window)
    contents.setWindowOpenHandler(details => {
      if (this.disposed || this.reader.testingHidden(page.contents.id)) return { action: 'deny' }
      try { if (details.url && details.url !== 'about:blank') parseSafeHttpUrl(details.url) }
      catch {
        page.error = 'This browser opens HTTP and HTTPS links only.'
        return { action: 'deny' }
      }
      if (this.pages.size >= MAX_PAGES || this.canCreatePage()) {
        page.error = this.canCreatePage() ?? 'Close a browser page before opening another (32 pages maximum).'
        return { action: 'deny' }
      }
      return {
        action: 'allow', outlivesOpener: true,
        overrideBrowserWindowOptions: { webPreferences: { session: storage,
          sandbox: true, contextIsolation: true, nodeIntegration: false,
          nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
          webviewTag: false, webSecurity: true, allowRunningInsecureContent: false, devTools: true,
        } },
        // Chromium handles the original request, referrer, POST body and opener relationship.
        // Using loadURL here would lose those semantics and replace the source page.
        createWindow: (options: BrowserWindowConstructorOptions) => {
          const { preload: _preload, partition: _partition, ...preferences } = options.webPreferences ?? {}
          // options also carries Chromium's pre-created webContents. Adopt it so
          // window.open's synchronous return and browsing context remain valid.
          const child = new WebContentsView({ ...options, webPreferences: {
            ...preferences, session: storage,
            sandbox: true, contextIsolation: true, nodeIntegration: false,
            nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
            webviewTag: false, webSecurity: true, allowRunningInsecureContent: false, devTools: true,
          } })
          // In the browser's own window, a sized window.open or a Shift+click asks for a window of its own, as in Chrome;
          // beside the terminal, and for other links, the page opens as a tab. Like Chrome's popup blocker, only a click or key press in the page buys a window, one per input; a page opening
          // windows on its own gets tabs instead. The browser keeps showing the page that opened a popup window.
          const activated = Date.now() - page.activatedAt < ACTIVATION_MS
          const window = details.disposition === 'new-window' && activated && (this.projectMode ? page.window !== null : this.popupWindows()) ? this.popupWindow(options, page) : null
          if (window) page.activatedAt = 0
          const childPage = this.addPage(child, !this.projectMode && details.disposition !== 'background-tab' && !window, window, page.contents.id, true)
          this.startPopupOverrides(page, childPage)
          this.layout()
          // Electron supplies no guest for browser-initiated background links.
          // In that case createWindow is also responsible for the original load.
          if (!(options as BrowserWindowConstructorOptions & { webContents?: WebContents }).webContents) {
            const post = details.postBody
            void child.webContents.loadURL(details.url || 'about:blank', {
              httpReferrer: details.referrer,
              ...(post ? { postData: post.data, extraHeaders: `content-type: ${post.contentType}${post.boundary ? `; boundary=${post.boundary}` : ''}` } : {}),
            }).catch(error => { childPage.error = sanitizedText(String(error)) })
          }
          return child.webContents
        },
      }
    })
    contents.on('input-event', (_event, input) => { if (ACTIVATING_INPUT.has(input.type)) page.activatedAt = Date.now() })
    // The page has no application menu, so give it Chrome's hard-reload shortcuts.
    contents.on('before-input-event', (event, input) => {
      // A popup window or a docked session document page takes its own keys even while another window shows another page.
      const docked = this.isPanelHostedVisible(page)
      if (input.type !== 'keyDown' || input.isAutoRepeat || input.alt || (!docked && !page.window)) return
      const key = input.key.toLowerCase()
      if (docked && key === 'escape' && this.reader.pickingPage(contents.id)) { event.preventDefault(); this.reader.cancelPick(contents.id); return }
      // The page has no application menu, so give it the browser shortcuts people expect.
      const command = input.control || input.meta
      const handled = ((): boolean => {
        if (this.projectMode && command && !input.shift && key === 'w') { void this.closePage(contents.id).catch(error => this.reportError(String(error))); return true }
        if (this.projectMode && command && !input.shift && key === 't') { this.onNewTab?.(contents.id); return true }
        if (page.window && this.windowShortcut(page, input)) return true
        if (!docked) return false
        if (command && (key === '=' || key === '+')) { this.actionForPage(contents.id, 'zoom-in'); return true }
        if (command && (key === '-' || key === '_')) { this.actionForPage(contents.id, 'zoom-out'); return true }
        if (command && key === '0') { this.actionForPage(contents.id, 'zoom-reset'); return true }
        if (command && !input.shift && key === 'f') { this.notifyShortcut('find', contents.id); return true }
        if (key === 'escape' && page.findQuery) { this.stopFindInPage(contents.id); this.notifyShortcut('find-close', contents.id); return true }
        // Ctrl+Shift+G belongs to the app (the Git panel). Find-next is Ctrl+G and F3; find-previous is Shift+F3.
        if (command && input.shift && key === 'g' && this.appShortcut) { this.appShortcut('git-toggle', contents.id); return true }
        // In the browser's own window, Ctrl/Cmd+W returns the browser to its session, as from the window's header.
        if (command && !input.shift && key === 'w' && this.appShortcut?.('close-window', contents.id)) return true
        if (page.findQuery && (key === 'f3' || (command && !input.shift && key === 'g'))) { this.findInPage(contents.id, page.findQuery, !input.shift, true); return true }
        if (key === 'f12' || (command && input.shift && key === 'i')) { this.actionForPage(contents.id, 'devtools'); return true }
        return false
      })()
      if (handled) { event.preventDefault(); return }
      const hard = (key === 'r' && input.shift && (input.control || input.meta)) || (key === 'f5' && (input.control || input.meta || input.shift))
      if (!hard) return
      event.preventDefault()
      page.error = null
      contents.reloadIgnoringCache()
    })
    contents.on('will-navigate', (event, url) => {
      try { parseSafeHttpUrl(url) } catch { event.preventDefault() }
    })
    contents.on('will-redirect', (event, url) => {
      try { parseSafeHttpUrl(url) } catch { event.preventDefault() }
    })
    contents.on('did-start-loading', () => { page.loading = true })
    contents.on('did-start-navigation', details => {
      if (!details.isMainFrame || details.isSameDocument) return
      if (page.chrome) page.chrome.addressError = null
      // A failed load's error belongs to that load: the new document reports its own failure, if any.
      if (page.loadFailure !== null && page.error === page.loadFailure) page.error = null
      page.loadFailure = null
      page.certificateFailure = null
      if (page.certificateWarning) { page.certificateWarning = null; this.layout() }
      if (page.findQuery) { this.endFind(false, contents.id); this.notifyShortcut('find-close', contents.id) }
      if (!this.state.preserveConsole) { this.consoleBuffer.clear(contents.id); this.state.console = this.consoleBuffer.entries }
      if (!this.state.preserveNetwork) {
        this.reader.clear(contents.id)
        for (const entry of this.state.network) if (entry.pageId === contents.id) this.started.delete(entry.id)
        this.state.network = this.state.network.filter(entry => entry.pageId !== contents.id)
      }
    })
    contents.on('did-stop-loading', () => { page.loading = false })
    contents.on('did-fail-load', (_event, code, description, _url, main) => {
      if (!main || code === -3) return
      page.error = page.loadFailure = sanitizedText(description)
      if (page.certificateFailure) {
        page.certificateWarning = page.certificateFailure
        if (this.reader.testingPage(contents.id)) this.reader.stopTest({ reason: 'page-hidden' })
        page.certificateFailure = null
        this.layout()
      }
    })
    // Chromium waits for this answer, and refuses when nothing answers. A certificate the user has not accepted is refused
    // at once, whatever loaded it: only the panel's warning can accept one, for the main document of a page.
    contents.on('certificate-error', (event, url, error, certificate, callback, isMainFrame) => {
      event.preventDefault()
      const code = error.replace(/^net::/, '')
      const allowed = certificateExceptions(contents.session).allows(url, code, certificate.fingerprint)
      const host = certificateHost(url)
      if (!allowed && isMainFrame && host && certificate.fingerprint) {
        page.certificateFailure = { id: ++this.certificateSequence, url, host, error: code, fingerprint: certificate.fingerprint,
          issuer: certificate.issuerName.slice(0, 200), subject: certificate.subjectName.slice(0, 200) }
      }
      // Answering a subresource's error during this event crashes Electron 45 (0xC0000005), so never answer inside it.
      setImmediate(() => callback(allowed))
    })
    contents.on('did-navigate', (_event, url) => {
      this.followRecording(contents.id)
      if (url && url !== 'about:blank') this.recordPage(contents.id, { type: 'navigate', url })
      this.rememberUrl(page, url)
      this.history.record(url)
      const zoom = this.zoom.get(url)
      if (contents.getZoomFactor() !== zoom) contents.setZoomFactor(zoom)
    })
    contents.on('found-in-page', (_event, result) => {
      if (page.findQuery && result.finalUpdate) page.findResult = { matches: result.matches, active: result.activeMatchOrdinal }
    })
    contents.on('context-menu', (_event, params) => {
      // Chromium asks for its menu only when the page did not cancel the event: the recorded right-click opened the browser's menu.
      if (this.recording?.recorder.enrolled(contents.id)) this.recording.recorder.log.nativeMenuOpened(contents.id, Date.now())
      if ((this.isPanelHostedVisible(page) || page.window) && !this.disposed) this.showContextMenu(page, params)
    })
    contents.on('focus', () => {
      if (this.disposed || !this.pages.has(contents.id)) return
      this.recordSelection(contents.id)
      this.onPageFocus?.(contents.id)
    })
    contents.on('console-message', details => {
      const message = { level: details.level, message: sanitizedText(details.message), source: sanitizedUrl(details.sourceId).slice(0, 2048), line: details.lineNumber }
      // A test run sees every message, even when recording is off or the entry is later evicted.
      for (const listener of this.consoleWatchers.get(contents.id) ?? []) listener(message)
      if (!this.state.recordingConsole) { this.consoleBuffer.drop(contents.id); return }
      this.consoleBuffer.add({ pageId: contents.id, timestamp: new Date().toISOString(), ...message })
    })
    const id = contents.id
    contents.on('devtools-closed', () => {
      if (page.toolsHost === 'window') { this.mountTools(page, null); page.chrome?.fit(); this.syncWindow(page) }
      page.devtools = false
      page.overrides = null
      if (['console', 'network', 'devtools'].includes(page.viewMode ?? 'page')) page.viewMode = 'page'
      if (id === this.activePageId && this.isMainHosted(page) && ['console', 'network', 'devtools'].includes(this.state.view)) this.state.view = 'page'
      if (this.pages.has(id)) this.layout()
    })
    contents.on('did-start-loading', this.changed)
    contents.on('did-stop-loading', this.changed)
    contents.on('page-title-updated', this.changed)
    contents.on('did-navigate', this.changed)
    contents.on('did-navigate-in-page', this.changed)
    contents.on('did-navigate-in-page', () => this.dropAddressError(page))
    contents.on('did-navigate-in-page', (_event, url, isMainFrame) => { if (isMainFrame) this.recordPage(contents.id, { type: 'navigate', url }) })
    this.changed()
    contents.once('destroyed', () => this.removePage(id, storage))
    return page
  }

  /** The window for a page that asked for one: sized and placed as it asked, but kept on the screen its opener is on. */
  private popupWindow(options: BrowserWindowConstructorOptions, opener: BrowserPage): BaseWindow {
    const width = options.width ?? 800
    // The page's viewport is the size it asked for, below the window's toolbar.
    const height = (options.height ?? 600) + BROWSER_POPOUT_TOOLBAR_HEIGHT
    const window = new BaseWindow({ width, height, useContentSize: true, minWidth: 200, minHeight: 150, show: false, backgroundColor: '#ffffff' })
    window.setMenu(null)
    // Removing the menu bar can leave the frame a few pixels off.
    window.setContentSize(width, height)
    // As Chrome does, the whole frame stays in the work area of the opener's display, wherever the page asked for it;
    // a window placed nowhere opens centred on its opener.
    const near = this.pageHostWindow(opener).getBounds()
    const area = screen.getDisplayMatching(near).workArea
    const frame = window.getBounds()
    const frameWidth = Math.min(frame.width, area.width)
    const frameHeight = Math.min(frame.height, area.height)
    const placed = typeof options.x === 'number' && typeof options.y === 'number'
    const x = placed ? options.x! : near.x + Math.round((near.width - frameWidth) / 2)
    const y = placed ? options.y! : near.y + Math.round((near.height - frameHeight) / 2)
    const left = Math.min(Math.max(x, area.x), area.x + area.width - frameWidth)
    const top = Math.min(Math.max(y, area.y), area.y + area.height - frameHeight)
    if (frameWidth < frame.width || frameHeight < frame.height) window.setBounds({ x: left, y: top, width: frameWidth, height: frameHeight })
    else {
      // Moving re-rounds the frame on a scaled display, so give a window that fits its viewport size back.
      window.setPosition(left, top)
      window.setContentSize(width, height)
    }
    return window
  }

  /** The page fills its window below the window's toolbar, follows its title and closes with it. */
  private showInWindow(page: BrowserPage, window: BaseWindow): void {
    const { contents, view } = page
    const toolbar = createBrowserPopoutToolbar(command => {
      if (page.window === window && !this.disposed && !contents.isDestroyed()) this.windowCommand(page, command)
    }, (event, input) => {
      if (page.window !== window || this.disposed || contents.isDestroyed()) return
      // Escape gives up the typed address, and with it the reason it was refused.
      if (input.type === 'keyDown' && input.key === 'Escape') {
        this.dropAddressError(page)
        this.setWindowControls(page, false)
      }
      if (this.windowShortcut(page, input)) event.preventDefault()
    }, this.reportError)
    const fit = (): void => {
      if (window.isDestroyed()) return
      const [width = 0, height = 0] = window.getContentSize()
      // Keep some page visible in a short window. The chrome can scroll if both extra rows don't fit.
      const top = Math.min(chrome.height, Math.max(0, height - 32))
      const rest = Math.max(0, height - top)
      toolbar.view.setBounds({ x: 0, y: 0, width, height: top })
      // Docked DevTools takes the bottom of the window, so the page's viewport shrinks while it is open, as in Chrome.
      const tools = page.toolsHost === 'window' ? page.tools : null
      const toolsHeight = tools ? Math.round(rest * WINDOW_DEVTOOLS_SHARE) : 0
      view.setBounds({ x: 0, y: top, width, height: rest - toolsHeight })
      if (tools) { tools.setBounds({ x: 0, y: top + rest - toolsHeight, width, height: toolsHeight }); tools.setVisible(true) }
    }
    // Closing the window asks the page first, so a beforeunload guard can keep unsaved edits; the window goes once the page
    // has closed (removePage). Closing the browser closes its pages without asking.
    let closing = false
    let asking = false
    // Electron keeps a guarded page open without telling anyone, so ask, as Chrome does, and close it on Leave.
    const preventedUnload = (): void => {
      if (this.projectMode || !closing || asking) return
      closing = false
      asking = true
      void this.confirmLeave(window).catch(() => false).then(leave => {
        asking = false
        if (leave && !contents.isDestroyed()) contents.close()
      })
    }
    const titled = (_event: Electron.Event, title: string): void => { if (!window.isDestroyed()) window.setTitle(title) }
    let disposed = false
    const chrome: WindowChrome = { window, toolbar, controlsOpen: false, height: BROWSER_POPOUT_TOOLBAR_HEIGHT,
      addressError: null, pending: null, notice: null, noticeContext: null, review: null, reviewBusy: false, noticeReview: null, fit, dispose: () => {
      if (disposed) return
      disposed = true
      // The page outlives a window it returns from, so it keeps none of this window's listeners.
      if (!contents.isDestroyed()) { contents.off('will-prevent-unload', preventedUnload); contents.off('page-title-updated', titled) }
      if (page.chrome === chrome) page.chrome = null
      if (!toolbar.view.webContents.isDestroyed()) toolbar.view.webContents.close()
    } }
    page.chrome = chrome
    // Leaving the toolbar gives up a typed address (the field shows the page's again), and with it why it was refused.
    toolbar.view.webContents.on('blur', () => {
      if (page.chrome !== chrome) return
      this.dropAddressError(page)
      this.setWindowControls(page, false)
      toolbar.endEdit()
    })
    window.contentView.addChildView(view)
    window.contentView.addChildView(toolbar.view)
    window.on('focus', () => { if (page.window === window && !this.disposed) this.onPageFocus?.(contents.id) })
    view.setVisible(true)
    fit()
    window.on('resize', fit)
    window.on('close', event => {
      if (contents.isDestroyed() || this.disposed) return
      event.preventDefault()
      if (this.projectMode) { void this.closePage(contents.id).catch(error => this.reportError(String(error))); return }
      if (asking) return
      closing = true
      contents.close({ waitForBeforeUnload: true })
    })
    contents.on('will-prevent-unload', preventedUnload)
    window.on('closed', () => {
      chrome.dispose()
      if (page.window === window && !contents.isDestroyed()) contents.close()
    })
    contents.on('page-title-updated', titled)
    this.syncWindow(page)
    window.show()
  }

  /** A command from a page window's toolbar, acting on that page only: the panel and its selection stay as they are. */
  private windowCommand(page: BrowserPage, command: ToolbarCommand): void {
    const { contents } = page
    if (command.type !== 'navigate') this.dropAddressError(page)
    const history = contents.navigationHistory
    switch (command.type) {
      case 'return':
        // Save JSON or Add to prompt from this window's review asks in this window and pastes for it: it stays until they settle.
        if (page.chrome?.reviewBusy) return
        if (this.onReturnToPanel) void Promise.resolve(this.onReturnToPanel(contents.id)).catch(error => this.reportError(String(error)))
        else {
          this.selectPage(contents.id); this.returnPage(contents.id)
          if (!this.owner.isDestroyed()) {
            if (this.owner.isMinimized()) this.owner.restore()
            this.owner.show(); this.owner.focus()
          }
        }
        return
      // The same reloads as the panel's button, for the page in this window.
      case 'reload': page.error = null; if (command.hard) contents.reloadIgnoringCache(); else contents.reload(); return
      case 'back': if (history.canGoBack()) history.goBack(); return
      case 'forward': if (history.canGoForward()) history.goForward(); return
      case 'devtools': this.setWindowControls(page, false); this.toggleWindowDevtools(page); return
      case 'more': this.setWindowControls(page, !page.chrome?.controlsOpen); return
      case 'zoom-reset': this.zoomPage(page, 'reset'); this.setWindowControls(page, false); return
      case 'navigate': if (page.chrome) page.chrome.notice = null; this.navigateWindow(page, command.address); return
      case 'record': case 'stop-recording': this.windowRecording(page, command.type === 'record'); return
      default: this.windowReview(page, command); return
    }
  }

  /** A command from a page window's review: only about the review that window shows, and only while it waits. */
  private windowReview(page: BrowserPage, command: Extract<ToolbarCommand, { id: string }>): void {
    const chrome = page.chrome
    const control = this.recordControl
    const review = chrome?.review
    if (!chrome || !control || !review || review.id !== command.id) return
    const pageId = page.contents.id
    const shown = (): WindowReview | null => {
      try { return control.review(pageId, review.owner, review.id) } catch { return null }
    }
    let current = shown()
    if (!current) { this.syncWindow(page); return }
    const fail = (error: unknown): void => {
      chrome.notice = sanitizedText(error instanceof Error ? error.message : String(error))
      chrome.noticeContext = this.windowNoticeContext(pageId)
    }
    const rename = (name: string): void => {
      if (!name.trim() || name === current!.name) return
      try { control.rename(pageId, review.owner, review.id, name) } catch (error) { fail(error) }
    }
    if (command.type === 'review-labels') {
      review.labels = command.labels && current.labelsAvailable
      this.syncWindow(page)
      return
    }
    if (command.type === 'review-rename') {
      if (command.name.trim() && command.name !== current.name) { chrome.notice = null; rename(command.name) }
      this.syncWindow(page)
      return
    }
    if (chrome.reviewBusy) return
    chrome.notice = null
    review.labels = command.labels && current.labelsAvailable
    // The name as the person left it: an action can overtake the rename its own click made.
    if (command.renamed) rename(command.name)
    current = shown()
    if (!current) { this.syncWindow(page); return }
    const slow = command.type === 'review-prompt' || command.type === 'review-save'
    chrome.reviewBusy = slow
    this.syncWindow(page)
    const still = (): boolean => page.chrome === chrome && !chrome.window.isDestroyed() && chrome.review === review
    const settle = (notice: string | null, error?: unknown): void => {
      if (page.chrome !== chrome) return
      chrome.reviewBusy = false
      if (error !== undefined) fail(error)
      else { chrome.notice = notice; chrome.noticeContext = this.windowNoticeContext(pageId) }
      this.syncWindow(page)
    }
    void Promise.resolve().then(() => control.act(pageId, review.owner, review.id, command.type, review.labels, chrome.window, still))
      .then(notice => settle(notice), error => settle(null, error))
  }

  /** Record or Stop from a page window: one at a time per window, with what it came to shown in that window. */
  private windowRecording(page: BrowserPage, start: boolean): void {
    const chrome = page.chrome
    const control = this.recordControl
    if (!chrome || !control || chrome.pending) return
    const pageId = page.contents.id
    chrome.controlsOpen = false
    chrome.pending = start ? 'starting' : 'stopping'
    chrome.notice = null
    // A review stays through a refused Record: the run that does start (startRecording) replaces it.
    this.syncWindow(page)
    const settle = (notice: string | null): void => {
      chrome.pending = null
      chrome.notice = notice
      chrome.noticeContext = this.windowNoticeContext(pageId)
      this.syncWindow(page)
    }
    void (start ? control.start(pageId).then(() => null) : control.stop(pageId)).then(stopped => {
      if (page.chrome !== chrome) return
      // The review this window's Stop created shows here, unless the window acts for another owner by now. A Stop that
      // joined one made elsewhere leaves the review to where it was made.
      // Either way, only while the window still acts for the owner it stopped and that review still waits.
      let review: WindowReview | null = null
      if (stopped) try { review = control.review(pageId, stopped.owner, stopped.reviewId) } catch {}
      if (review && stopped?.initiated) chrome.review = { owner: stopped.owner, id: stopped.reviewId, labels: review.labelsAvailable, lines: null }
      settle(review && !stopped?.initiated ? STOPPED_ELSEWHERE : null)
      if (review && stopped && !stopped.initiated) chrome.noticeReview = { owner: stopped.owner, id: stopped.reviewId }
      if (start && !page.contents.isDestroyed()) page.contents.focus()
    }, error => { if (page.chrome === chrome) settle(sanitizedText(error instanceof Error ? error.message : String(error))) })
  }

  /** Show every page window's state again: what its recording control offers can change with no browser event. */
  syncWindows(): void { for (const page of this.pages.values()) this.syncWindow(page) }

  /** The address field: the panel's address rules and loading, with a refused address kept for correcting. */
  private navigateWindow(page: BrowserPage, address: string): void {
    const chrome = page.chrome
    if (!chrome) return
    try { parseBrowserAddress(address) } catch (error) {
      chrome.addressError = sanitizedText(error instanceof Error ? error.message : String(error))
      this.syncWindow(page, true)
      return
    }
    this.dropAddressError(page)
    chrome.toolbar.endEdit()
    if (!page.contents.isDestroyed()) page.contents.focus()
    void this.loadUrl(page.contents.id, address)
      .catch(error => { if (!page.contents.isDestroyed()) page.error = page.loadFailure = sanitizedText(error instanceof Error ? error.message : String(error)) })
      // Loading a never-loaded page drops its blank first entry only once the load settles, so Back is read again then.
      .finally(() => { this.syncWindow(page); this.changed() })
  }

  /** Forget a refused address's reason once the typed address is given up or replaced. */
  private dropAddressError(page: BrowserPage): void {
    if (!page.chrome?.addressError) return
    page.chrome.addressError = null
    this.syncWindow(page)
  }

  private setWindowControls(page: BrowserPage, open: boolean): void {
    const chrome = page.chrome
    if (!chrome || chrome.controlsOpen === open) return
    chrome.controlsOpen = open
    this.syncWindow(page)
  }

  /**
   * Keys a page window takes wherever its focus is: in the page, its toolbar or its docked DevTools. Ctrl+L stays with
   * DevTools (its Clear console), as in Chrome.
   */
  private windowShortcut(page: BrowserPage, input: Electron.Input, fromDevtools = false): boolean {
    if (input.type !== 'keyDown' || input.isAutoRepeat || input.alt || !page.window) return false
    const key = input.key.toLowerCase()
    const command = input.control || input.meta
    if (command && input.shift && key === 'g') return this.appShortcut?.('git-toggle', page.contents.id) ?? false
    if (key === 'f12' || (command && input.shift && key === 'i')) { this.toggleWindowDevtools(page); return true }
    if (command && !input.shift && key === 'l' && !fromDevtools) { page.chrome?.toolbar.focusAddress(); return true }
    if (command && !fromDevtools) {
      if (key === '=' || key === '+') { this.zoomPage(page, 'in'); return true }
      if (key === '-' || key === '_') { this.zoomPage(page, 'out'); return true }
      if (key === '0') { this.zoomPage(page, 'reset'); return true }
    }
    if (command && !input.shift && key === 'w') { page.window.close(); return true }
    return false
  }

  /** Show a page window's state in its toolbar. */
  private syncWindow(page: BrowserPage, force = false): void {
    const chrome = page.chrome
    if (!chrome || page.contents.isDestroyed() || chrome.window.isDestroyed()) return
    const history = page.contents.navigationHistory
    const warning = page.certificateWarning
    const recording = chrome.pending ?? this.windowRecordingState(page.contents.id)
    // A notice is about the state it settled in: once the run starts, ends or changes hands elsewhere, it no longer applies.
    if (chrome.notice && !chrome.pending && !chrome.reviewBusy && this.windowNoticeContext(page.contents.id) !== chrome.noticeContext) chrome.notice = null
    // Pointing at a review elsewhere is over once that review is.
    if (chrome.notice !== STOPPED_ELSEWHERE) chrome.noticeReview = null
    else if (chrome.noticeReview && !this.windowReviewPending(page.contents.id, chrome.noticeReview)) { chrome.notice = null; chrome.noticeReview = null }
    const review = this.windowReviewShown(page, chrome)
    const height = toolbarHeight(chrome.controlsOpen, recording, review !== null, chrome.notice !== null)
    if (height !== chrome.height) { chrome.height = height; chrome.fit() }
    chrome.toolbar.review(review)
    const url = shownUrl(page)
    const test = this.testActivity
    chrome.toolbar.update({ url, canGoBack: history.canGoBack(), canGoForward: history.canGoForward(),
      testLabel: test?.pageId === page.contents.id ? browserTestLabel(test.session?.title()) : null,
      loading: page.loading, devtools: page.toolsHost === 'window', addressError: chrome.addressError,
      controlsOpen: chrome.controlsOpen, certificateBypass: !warning && certificateExceptions(page.contents.session).coversHost(url),
      zoomFactor: page.contents.getZoomFactor(), recording, notice: chrome.notice, moveBusy: chrome.reviewBusy,
      error: page.error ?? (warning ? `The certificate of ${warning.host} was refused (${warning.error}).` : null) }, force)
  }

  private windowReviewPending(pageId: number, review: { owner: string; id: string }): boolean {
    try { return this.recordControl?.review(pageId, review.owner, review.id) != null } catch { return false }
  }
  /** Whether a page window's review is saving or adding to a prompt: the page does not leave that window meanwhile. */
  windowReviewBusy(pageId: number): boolean {
    return this.pages.get(pageId)?.chrome?.reviewBusy === true
  }

  /** The review a page window shows now, or null: a review that no longer applies is dropped for good. */
  private windowReviewShown(page: BrowserPage, chrome: WindowChrome): ToolbarReview | null {
    const state = chrome.review
    if (!state || !this.recordControl) return null
    let review: WindowReview | null = null
    try { review = this.recordControl.review(page.contents.id, state.owner, state.id) } catch {}
    if (!review) { chrome.review = null; return null }
    const labels = state.labels && review.labelsAvailable
    if (state.lines?.labels !== labels) {
      let value: readonly string[] = []
      try { value = review.lines(labels) } catch {}
      state.lines = { labels, value }
    }
    return { id: review.id, name: review.name, meta: review.meta, labelsAvailable: review.labelsAvailable, labels,
      canShare: review.canShare, busy: chrome.reviewBusy, lines: state.lines.value }
  }

  private windowRecordingState(pageId: number): ToolbarRecording {
    if (!this.recordControl) return 'unavailable'
    try { return this.recordControl.state(pageId) } catch { return 'unavailable' }
  }
  private windowNoticeContext(pageId: number): string {
    let context = ''
    try { context = this.recordControl?.context(pageId) ?? '' } catch {}
    return `${this.windowRecordingState(pageId)}\u0000${context}`
  }

  private zoomPage(page: BrowserPage, direction: 'in' | 'out' | 'reset'): void {
    const { contents } = page
    const factor = nextZoomFactor(contents.getZoomFactor(), direction)
    contents.setZoomFactor(factor)
    this.zoom.set(contents.getURL(), factor)
    this.syncWindow(page)
  }

  /**
   * Mount a page's DevTools view in one place: a panel window (`owner`), the page's own window (`window`), or nowhere.
   * It leaves its old parent first, so the one view never has two.
   */
  private mountTools(page: BrowserPage, host: 'owner' | 'window' | null, targetWindow?: BrowserWindow): void {
    const tools = page.tools
    if (!tools) { page.toolsHost = null; page.toolsWindow = null; return }
    const destination = host === 'owner' ? (targetWindow ?? this.pagePanelWindow(page)) : null
    if (page.toolsHost === host && (host !== 'owner' || page.toolsWindow === destination)) return
    if (page.toolsHost === 'owner' && page.toolsWindow && !page.toolsWindow.isDestroyed()) page.toolsWindow.contentView.removeChildView(tools)
    else if (page.toolsHost === 'window' && page.window && !page.window.isDestroyed()) page.window.contentView.removeChildView(tools)
    page.toolsHost = null
    page.toolsWindow = null
    if (host === 'owner' && destination && !destination.isDestroyed()) {
      destination.contentView.addChildView(tools)
      page.toolsHost = host
      page.toolsWindow = destination
    } else if (host === 'window' && page.window && !page.window.isDestroyed()) {
      page.window.contentView.addChildView(tools)
      page.toolsHost = host
    }
    if (host !== 'window') tools.setVisible(false)
  }

  /** The panel stops showing this page's DevTools; the panel's selection stays. */
  private leavePanelTools(page: BrowserPage): void {
    page.viewMode = 'page'
    page.devtools = false
    if (this.activePageId === page.contents.id && this.isMainHosted(page) && ['console', 'network', 'devtools'].includes(this.state.view)) this.state.view = 'page'
  }

  /** Open or hide DevTools docked in a page's own window. Hiding keeps DevTools running, so Local Overrides stays on. */
  private toggleWindowDevtools(page: BrowserPage): void {
    if (page.toolsHost === 'window') this.hideWindowDevtools(page)
    else this.openWindowDevtools(page)
  }

  private hideWindowDevtools(page: BrowserPage): void {
    if (page.toolsHost !== 'window') return
    this.mountTools(page, null)
    page.chrome?.fit()
    this.syncWindow(page)
    // Back in the browser's window, hidden, as for any page whose DevTools the panel is not showing.
    this.layout()
    this.changed()
  }

  /** Open DevTools in the page's window, and inspect the element at a point when one is given. */
  private openWindowDevtools(page: BrowserPage, point?: { x: number; y: number }): void {
    const { contents } = page
    if (this.disposed || contents.isDestroyed() || !page.window || page.window.isDestroyed()) return
    const reused = page.tools !== null
    if (page.toolsHost !== 'window') {
      this.leavePanelTools(page)
      // The panel's last panel choice would otherwise be applied again over what the person picks in this window.
      page.panel = null
      const tools = this.ensureDevtools(page)
      if (!page.tools || tools.isDestroyed()) return
      this.mountTools(page, 'window')
      page.chrome?.fit()
      this.syncWindow(page)
      this.layout()
      this.changed()
    }
    if (!point) return
    const tools = page.tools?.webContents
    const inspect = (): void => { if (!this.disposed && !contents.isDestroyed() && page.toolsHost === 'window') contents.inspectElement(point.x, point.y) }
    if (reused && tools && !tools.isLoading()) inspect()
    else tools?.once('did-finish-load', () => setTimeout(inspect, 300))
  }

  /** Select a page. Only someone choosing it brings its popup window forward; the assistant selecting it does not. */
  private selectPage(id: number, focus = false): void {
    const page = this.pages.get(id)
    if (!page) throw new Error('Unknown browser page')
    if (id !== this.activePageId) {
      const previous = this.activePageId
      const previousPage = this.pages.get(previous)
      if (previousPage && this.isMainHosted(previousPage)) {
        this.endFind(true, previous)
        if (this.reader.testingPage(previous)) this.reader.stopTest({ reason: 'page-selected', pageId: id })
        this.reader.cancelPick(previous)
      }
    }
    this.activePageId = id
    this.showView(page.viewMode ?? 'page', id)
    if (focus && page.window && !page.window.isDestroyed()) {
      if (page.window.isMinimized()) page.window.restore()
      page.window.focus()
    }
  }

  /** Take a page's views out of its panel window; a popup window keeps its page and the DevTools docked in it. */
  private detach(page: BrowserPage): void {
    if (page.dockWindow && !page.dockWindow.isDestroyed() && !page.window) page.dockWindow.contentView.removeChildView(page.view)
    if (page.toolsHost === 'owner') this.mountTools(page, null)
    page.dockWindow = null
    page.attached = false
  }

  private requestStarted(details: OnBeforeRequestListenerDetails): void {
    if (!this.state.recordingNetwork || details.webContentsId === undefined || !this.pages.has(details.webContentsId)) return
    const id = String(details.id)
    const previous = this.state.network.find(entry => entry.id === id)
    if (previous) { previous.url = sanitizedUrl(details.url); return }
    this.started.set(id, Date.now())
    this.state.network.push({ id, pageId: details.webContentsId, timestamp: new Date().toISOString(), method: details.method,
      url: sanitizedUrl(details.url), resourceType: details.resourceType, status: null, durationMs: null, error: null,
      requestHeaders: {}, responseHeaders: {}, redirects: [] })
    if (this.state.network.length > MAX_ENTRIES) {
      const removed = this.state.network.shift()
      if (removed) this.started.delete(removed.id)
    }
  }

  /** Hold early responses until native DevTools is ready; enabling Fetch after a request starts misses its HTML. */
  private startPopupOverrides(opener: BrowserPage, popup: BrowserPage): void {
    const contents = popup.contents
    const debuggerClient = contents.debugger
    const pending = new Set<Promise<void>>()
    let phase: 'active' | 'draining' | 'disabling' | 'closed' = 'active'
    let drainTimer: ReturnType<typeof setTimeout> | undefined
    let finishDrain: (() => void) | undefined
    const handingOff = (): boolean => phase === 'disabling' || phase === 'closed'
    const intercepting = debuggerClient.sendCommand('Fetch.enable', { patterns: [
      { urlPattern: 'http://*/*', requestStage: 'Response' }, { urlPattern: 'https://*/*', requestStage: 'Response' },
    ] })
    const ready = Promise.all([intercepting, this.inheritPopupOverrides(opener, popup)]).then(([, applied]) => applied).catch(error => {
      if (!this.disposed && !contents.isDestroyed()) popup.error ??= `Could not activate popup overrides: ${sanitizedText(String(error))}`
      return false
    })
    const paused = (_event: Electron.Event, method: string, params: Record<string, unknown>): void => {
      if (method !== 'Fetch.requestPaused') return
      if (phase !== 'active') {
        // Native DevTools owns new responses now, but this temporary Fetch session must still release its pause.
        if (phase !== 'closed') void debuggerClient.sendCommand('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {})
        return
      }
      const response = (async () => {
        if (!await ready) {
          await debuggerClient.sendCommand('Fetch.continueRequest', { requestId: params.requestId })
          return
        }
        if (handingOff()) return
        const tools = popup.tools?.webContents
        if (!tools || !popup.overrides?.enabled) {
          await debuggerClient.sendCommand('Fetch.continueRequest', { requestId: params.requestId })
          return
        }
        let action = await tools.executeJavaScript(popupOverrideResponseScript(params)) as { method: string; params: Record<string, unknown> }
        let loaded = -1
        let progressAt = Date.now()
        while (action.method === 'wait') {
          if (handingOff()) return
          if (Number(action.params.loaded) > loaded) { loaded = Number(action.params.loaded); progressAt = Date.now() }
          else if (Date.now() - progressAt > POPUP_OVERRIDES_STALL_MS) throw new Error('Local Overrides folder stopped loading')
          await new Promise(accept => setTimeout(accept, 100))
          if (handingOff()) return
          action = await tools.executeJavaScript(popupOverrideResponseScript(params)) as typeof action
        }
        if (handingOff()) return
        if (action.method === 'Fetch.getResponseBody') {
          const body = await debuggerClient.sendCommand(action.method, action.params).catch(error => ({ error: String(error) }))
          if (handingOff()) return
          action = await tools.executeJavaScript(popupOverrideResponseScript(params, body)) as typeof action
        }
        if (handingOff()) return
        if (!['Fetch.fulfillRequest', 'Fetch.continueRequest'].includes(action.method)) throw new Error('Unexpected popup override response')
        if (action.params.requestId !== params.requestId) throw new Error('Popup override response belongs to another request')
        await debuggerClient.sendCommand(action.method, action.params)
      })().catch(error => {
        if (!handingOff() && !contents.isDestroyed()) {
          popup.error ??= `Could not apply Local Overrides to this popup: ${sanitizedText(String(error))}`
          void debuggerClient.sendCommand('Fetch.failRequest', { requestId: params.requestId, errorReason: 'Aborted' }).catch(() => {})
        }
      })
      pending.add(response)
      void response.finally(() => pending.delete(response))
    }
    debuggerClient.on('message', paused)
    const detached = (): void => {
      phase = 'closed'
      finishDrain?.()
      if (drainTimer) clearTimeout(drainTimer)
      debuggerClient.off('message', paused)
      contents.off('did-finish-load', cleanup)
      contents.off('destroyed', detached)
      contents.off('did-fail-load', failed)
    }
    let settling = false
    const cleanup = (): void => {
      if (phase !== 'active' || settling) return
      settling = true
      contents.off('did-finish-load', cleanup)
      contents.off('did-fail-load', failed)
      // Requests made after load still go through the wait above until native DevTools has the whole folder.
      void ready.then(applied => applied ? this.popupFolderLoaded(popup, () => phase !== 'active') : undefined)
        .catch(() => {}).finally(drain)
    }
    const drain = (): void => {
      if (phase !== 'active') return
      phase = 'draining'
      const deadline = new Promise<void>(accept => {
        finishDrain = accept
        drainTimer = setTimeout(accept, POPUP_OVERRIDES_DRAIN_MS)
      })
      // A header-only stream can outlive the document indefinitely. Preserve finite early responses, then release
      // outstanding pauses with Fetch.disable; detach the handler only after that command has finished.
      void Promise.race([Promise.allSettled([...pending]), deadline]).then(async () => {
        if (drainTimer) clearTimeout(drainTimer)
        finishDrain = undefined
        if (phase === 'closed' || contents.isDestroyed()) return
        phase = 'disabling'
        await debuggerClient.sendCommand('Fetch.disable').catch(() => {})
      }).finally(detached)
    }
    const failed = (_event: Electron.Event, _code: number, _description: string, _url: string, main: boolean): void => { if (main) cleanup() }
    contents.once('did-finish-load', cleanup)
    contents.once('destroyed', detached)
    contents.on('did-fail-load', failed)
    void ready.then(applied => {
      if (!applied) cleanup()
    })
  }

  /** Resolves once the popup's DevTools intercepts every file in its overrides folder, or the folder stops loading. */
  private async popupFolderLoaded(popup: BrowserPage, stopped: () => boolean): Promise<void> {
    let loaded = -1
    let progressAt = Date.now()
    for (;;) {
      const tools = popup.tools?.webContents
      if (stopped() || this.disposed || !tools || tools.isDestroyed() || !popup.overrides?.enabled) return
      const state = await tools.executeJavaScript(POPUP_OVERRIDES_LOADED_SCRIPT) as { done: boolean; loaded: number }
      if (state.done) return
      if (state.loaded > loaded) { loaded = state.loaded; progressAt = Date.now() }
      else if (Date.now() - progressAt > POPUP_OVERRIDES_STALL_MS) {
        if (!popup.contents.isDestroyed()) popup.error ??= 'Local Overrides folder stopped loading; later requests in this popup may not use their overrides.'
        return
      }
      await new Promise(accept => setTimeout(accept, 100))
    }
  }

  /** Electron's native auto-open-for-popups handler is a no-op. Keep its override engine alive without showing its UI. */
  private async inheritPopupOverrides(opener: BrowserPage, popup: BrowserPage): Promise<boolean> {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let closed: (() => void) | undefined
    let timedOut: ((stage: string) => void) | undefined
    const checkOpen = (): void => {
      if (stopped || this.disposed || popup.contents.isDestroyed()) throw new Error('Popup closed or overrides activation timed out')
    }
    // Each step has its own limit: the time DevTools spends listing the folder grows with the folder, the others do not.
    const startStage = (stage: string, ms = POPUP_OVERRIDES_ACTIVATION_MS): void => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => timedOut?.(stage), ms)
    }
    try {
      await Promise.race([
        (async () => {
          // Query the opener live: a toggle changed just before window.open must not use the footer's cached value.
          await this.readOverrides(opener)
          checkOpen()
          const setting = opener.overrides ?? this.savedOverrides
          if (!setting?.enabled || !setting.folder) return
          const tools = this.ensureDevtools(popup)
          this.layout()
          let stage = 'starting DevTools'
          for (;;) {
            checkOpen()
            if (!tools.isDestroyed() && tools.getURL().startsWith('devtools://devtools/')) {
              // Full frontend loading can wait on the held document; query the committed frame without that load barrier.
              const state = await tools.mainFrame.executeJavaScript(POPUP_OVERRIDES_READY_SCRIPT) as unknown
              checkOpen()
              const ready = overridesFromDevtools(state)
              if (ready) { popup.overrides = ready; return }
              const reported = typeof state === 'object' && state !== null
              const next = reported && 'listing' in state ? 'listing the overrides folder' : reported ? 'turning on overrides' : stage
              if (next !== stage) startStage(stage = next, next === 'listing the overrides folder' ? POPUP_OVERRIDES_LISTING_MS : undefined)
            }
            await new Promise(accept => setTimeout(accept, 25))
          }
        })(),
        new Promise<never>((_accept, reject) => {
          closed = () => { stopped = true; reject(new Error('Popup closed before overrides activated')) }
          popup.contents.once('destroyed', closed)
          timedOut = stage => { stopped = true; reject(new Error(`Local Overrides activation timed out while ${stage}`)) }
          startStage('starting DevTools')
        }),
      ])
      return true
    } catch (error) {
      if (!this.disposed && !popup.contents.isDestroyed()) popup.error = `Could not activate Local Overrides for this popup: ${sanitizedText(String(error))}`
      // Report the failure; the temporary interceptor releases the original response without replaying the request.
      return false
    } finally {
      if (timer) clearTimeout(timer)
      if (closed) popup.contents.off('destroyed', closed)
    }
  }

  private requestHeadersSent(details: OnSendHeadersListenerDetails): void {
    const entry = this.networkEntry(details.id)
    if (entry) entry.requestHeaders = sanitizedHeaders(details.requestHeaders)
  }

  private responseHeadersReceived(details: OnHeadersReceivedListenerDetails): void {
    const entry = this.networkEntry(details.id)
    if (!entry) return
    entry.status = details.statusCode
    entry.responseHeaders = sanitizedHeaders(details.responseHeaders ?? {})
  }

  /** A completed request carries its status; a failed one, its error. */
  private requestFinished(id: number, status: number | null, error: string | null): void {
    const entry = this.networkEntry(id)
    if (!entry) return
    if (status !== null) entry.status = status
    if (error !== null) entry.error = error
    this.finishRequest(entry)
  }

  private networkEntry(id: number): BrowserNetworkEntry | undefined {
    return this.state.network.find(entry => entry.id === String(id))
  }

  private finishRequest(entry: BrowserNetworkEntry): void {
    const start = this.started.get(entry.id)
    entry.durationMs = start === undefined ? null : Date.now() - start
    this.started.delete(entry.id)
  }

  private rememberUrl(page: BrowserPage, url: string): void {
    let saved: string | null
    try { saved = restorableUrl(url) } catch { return }
    page.lastUrl = url
    // Restore the primary page, not a transient popup or authentication child.
    if (page !== this.firstTab) return
    if (!saved) return
    this.settingsWrite = this.settingsWrite.catch(() => {}).then(() => writeFileAtomic(this.settingsPath, JSON.stringify({ url: saved })))
    void this.settingsWrite.catch(error => { page.error = `Could not save browser URL: ${String(error)}` })
  }

  private buildSnapshot(pageId: number, allowedPageIds?: ReadonlySet<number> | null): BrowserDebugState {
    const allowed = allowedPageIds === undefined ? (this.allowedPanelPages?.(pageId) ?? null) : allowedPageIds
    const candidate = (!allowed || allowed.has(pageId)) ? this.pages.get(pageId) : undefined
    const page = candidate && !candidate.contents.isDestroyed() ? candidate : undefined
    const effectivePageId = page ? pageId : 0
    const base: BrowserDebugState = {
      activePageId: effectivePageId,
      pages: [...this.pages]
        .filter(([id]) => !allowed || allowed.has(id))
        .map(([id, entry]) => ({
          id,
          title: entry.view.webContents.getTitle().slice(0, 160) || 'New page',
          url: shownUrl(entry),
          ...(entry.window ? { window: true } : {}),
          ...(entry.error ? { error: entry.error } : {}),
        })),
      zoomFactor: 1,
      view: page ? this.pageViewMode(page) : 'page',
      recordingConsole: this.state.recordingConsole,
      recordingNetwork: this.state.recordingNetwork,
      preserveConsole: this.state.preserveConsole,
      preserveNetwork: this.state.preserveNetwork,
      url: '',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      devtools: false,
      error: null,
      console: allowed ? this.state.console.filter(entry => allowed.has(entry.pageId)) : this.state.console,
      network: allowed ? this.state.network.filter(entry => allowed.has(entry.pageId)) : this.state.network,
      sitePermissions: this.sitePermissions.list(),
      history: this.history.list(),
      testing: this.reader.testStateFor(effectivePageId, allowed ?? undefined),
    }
    if (!page) return base
    const contents = page.contents
    const permits = (id: number): boolean => allowed ? allowed.has(id) : this.panelAllowsPage(id)
    base.url = shownUrl(page)
    base.loading = page.loading || this.preparingPreferences
    // A popup window has no error line of its own, and the browser keeps showing its opener: show its error here.
    const activeInPanel = permits(contents.id)
    const popups = [...this.pages.values()].filter(entry => entry.window && permits(entry.contents.id))
    const error = activeInPanel ? page.error : null
    const failed = error ? undefined : popups.filter(entry => entry.error).at(-1)
    base.error = error ?? failed?.error ?? null
    if (failed) base.errorPageId = failed.contents.id
    // A popup window has no panel of its own, so its warning shows here too.
    const warned = activeInPanel && page.certificateWarning ? page : popups.filter(entry => entry.certificateWarning).at(-1)
    if (warned?.certificateWarning) {
      const { url: _url, ...warning } = warned.certificateWarning
      base.certificateWarning = { ...warning, pageId: warned.contents.id }
    }
    if (activeInPanel && !page.certificateWarning && certificateExceptions(contents.session).coversHost(shownUrl(page))) base.certificateBypass = true
    base.devtools = page.devtools
    base.zoomFactor = contents.getZoomFactor()
    const dialog = this.reader.pendingDialogFor(effectivePageId, allowed ?? undefined)
    if (dialog) base.dialog = dialog
    if (page.findQuery) base.find = { query: page.findQuery, ...(page.findResult ?? { matches: 0, active: 0 }) }
    base.canGoBack = contents.navigationHistory.canGoBack()
    base.canGoForward = contents.navigationHistory.canGoForward()
    const setting = page.overrides ?? this.savedOverrides
    if (setting) base.overrides = { ...setting, devtools: page.overrides !== null, scope: this.devtoolsPartition ? this.projectMode ? 'project' : 'session' : 'shared' }
    this.refreshOverrides(page)
    return base
  }

  private refreshState(): void {
    if (this.disposed) return
    if (!this.pages.size) { this.state.pages = []; this.state.activePageId = 0; this.state.url = ''; return }
    const next = this.buildSnapshot(this.activePageId, null)
    this.state = { ...next, console: this.state.console, network: this.state.network }
  }

  /**
   * Keeps the Local Overrides status current without blocking a snapshot: the selected page's DevTools answers while it
   * runs, since only then do overrides apply to the page; before that, the saved preferences say what it will use.
   */
  private refreshOverrides(target?: BrowserPage): void {
    const page = target ?? this.activePage
    if (!page || this.overridesRead || Date.now() - this.overridesReadAt < 1000) return
    this.overridesRead = this.readOverrides(page).catch(() => {})
      .finally(() => { this.overridesRead = null; this.overridesReadAt = Date.now() })
  }

  private async readOverrides(page: BrowserPage): Promise<void> {
    const tools = page.tools?.webContents
    if (tools && !tools.isDestroyed() && !tools.isLoading() && tools.getURL().startsWith('devtools://devtools/')) {
      // A fixed, read-only query in the native DevTools frontend, never in the inspected page.
      page.overrides = overridesFromDevtools(await tools.executeJavaScript(OVERRIDES_SCRIPT).catch(() => null))
      if (page.overrides) return
    } else page.overrides = null
    if (Date.now() - this.savedOverridesAt < 3000) return
    // Chromium saves Preferences a few seconds after a change, which is soon enough for a page whose DevTools is not running.
    const preferences = async (directory: string | null): Promise<unknown> => {
      if (!directory) return undefined
      try { return JSON.parse(await readFile(join(directory, 'Preferences'), 'utf8')) as unknown } catch { return undefined }
    }
    const folders = this.devtoolsPartition ? electronSession.fromPartition(this.devtoolsPartition) : electronSession.defaultSession
    const [partition, defaults] = await Promise.all([preferences(page.contents.session.storagePath), preferences(folders.storagePath)])
    this.savedOverrides = overridesFromPreferences(partition, defaults)
    this.savedOverridesAt = Date.now()
  }

  get snapshot(): BrowserDebugState {
    this.refreshState()
    return structuredClone(this.state)
  }

  snapshotForPage(pageId: number, allowedPageIds?: ReadonlySet<number>): BrowserDebugState {
    if (this.disposed) throw new Error('Browser has closed')
    if (allowedPageIds && !allowedPageIds.has(pageId)) throw new Error('Unknown browser page')
    const page = this.pages.get(pageId)
    if (!page || page.contents.isDestroyed()) throw new Error('Browser page closed')
    return structuredClone(this.buildSnapshot(pageId, allowedPageIds))
  }

  async open(): Promise<BrowserDebugState> {
    if (this.disposed) throw new Error('Browser has closed')
    if (!this.projectMode) await this.startControl()
    let target: string | null = null
    // Scrub legacy settings even if manual navigation has already started.
    // Serialize with rememberUrl writes so cleanup cannot delete a newer setting.
    this.settingsWrite = this.settingsWrite.catch(() => {}).then(async () => {
      let raw: string
      try { raw = await readFile(this.settingsPath, 'utf8') }
      catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return
        throw error
      }
      let saved: { url?: unknown } | null = null
      try {
        saved = JSON.parse(raw) as { url?: unknown } | null
        if (typeof saved?.url === 'string') target = restorableUrl(saved.url)
      } catch { /* Invalid legacy URLs must not remain on disk or be replayed. */ }
      if (!target) await rm(this.settingsPath, { force: true })
      else if (saved?.url !== target) await writeFileAtomic(this.settingsPath, JSON.stringify({ url: target }))
    })
    try {
      await this.settingsWrite
      // A manually entered URL wins if navigation started during disk I/O.
      if (target && !this.activePage.lastUrl && !this.disposed && !this.view.webContents.getURL()) await this.navigate(target)
    } catch { /* An unavailable saved site leaves the URL field editable. */ }
    return this.snapshot
  }

  async navigate(url: string): Promise<BrowserDebugState> {
    return this.navigatePage(this.activePageId, url)
  }
  async loadUrl(id: number, url: string): Promise<void> {
    const target = parseBrowserAddress(url).href
    const page = this.pages.get(id)
    if (!page) throw new Error('Browser page closed')
    await this.ready
    if (this.disposed || page.contents.isDestroyed()) throw new Error('Browser page closed')
    page.error = null
    page.lastUrl = target
    try { await this.load(page, target) }
    catch (error) {
      // A refused certificate is answered in the page's warning, not reported as a failed address.
      if (!page.certificateWarning && !(error && typeof error === 'object' && 'code' in error && error.code === 'ERR_ABORTED')) {
        throw new Error(sanitizedText(error instanceof Error ? error.message : String(error)))
      }
    }
  }
  async navigatePage(id: number, url: string, allowedPageIds?: ReadonlySet<number>): Promise<BrowserDebugState> {
    await this.loadUrl(id, url)
    return this.snapshotForPage(id, allowedPageIds)
  }

  /**
   * Since Chromium 156 a page that has never loaded answers the reader's Network.enable only once its first document
   * commits, after that document's own scripts have started requests whose bodies are then lost. Such a page commits
   * about:blank first, with capture enabled before the address loads, and the blank entry then leaves its history.
   */
  private async load(page: BrowserPage, url: string): Promise<void> {
    const contents = page.contents
    const fresh = !contents.getURL()
    page.lastUrl = url
    if (fresh) {
      page.priming = true
      await contents.loadURL('about:blank').then(() => this.reader.capturing(contents)).catch(() => {})
    }
    try { await contents.loadURL(url) }
    finally {
      page.priming = false
      const history = contents.navigationHistory
      if (fresh && !contents.isDestroyed() && history.getActiveIndex() > 0 && history.getEntryAtIndex(0)?.url === 'about:blank') history.removeEntryAtIndex(0)
    }
  }

  // --- Workflow recording ---------------------------------------------------------------------------------------------

  /** The running recording and whose it is, if any. */
  get activeRecording(): { log: RecordingLog; owner: string; enrolled: (pageId: number) => boolean } | null {
    const record = this.recording
    return record ? { log: record.recorder.log, owner: record.owner, enrolled: pageId => record.recorder.enrolled(pageId) } : null
  }

  /** Starts recording the pages `eligible` allows (the owner's, as the session's browser control sees them). Popups and
   * pages added later join when they become eligible. Refused when nothing can be recorded. */
  async startRecording(options: { owner: string; eligible: (pageId: number) => boolean; includeText: boolean; labels: boolean; selectedPageId?: number }): Promise<RecordingLog> {
    if (this.disposed) throw new Error('This browser has closed.')
    if (this.recording) throw new Error(this.recording.owner === options.owner ? 'A recording is already running.' : "Another session is recording in this project's browser.")
    if (this.reader.picking) throw new Error('Finish selecting elements before recording.')
    if (this.reader.hasRunningTest) throw new Error('Wait for the browser test to finish before recording.')
    const recorder = new BrowserRecorder(this.reader.recorderTransport(), { includeText: options.includeText, labels: options.labels })
    const record: ActiveRecording = { recorder, owner: options.owner, eligible: options.eligible, selected: options.selectedPageId ?? (this.activePageId || null) }
    this.recording = record
    this.reader.setRecorder({
      attached: (pageId, sessionId) => recorder.attached(pageId, sessionId),
      detached: pageId => recorder.detached(pageId),
      sessionDetached: (pageId, sessionId) => recorder.sessionDetached(pageId, sessionId),
      frameLimit: pageId => recorder.frameLimit(pageId),
      message: (pageId, method, params, sessionId) => recorder.message(pageId, method, params, sessionId),
      recording: pageId => recorder.enrolled(pageId),
    })
    try {
      await recorder.start([...this.pages.keys()].filter(id => this.hasPage(id) && options.eligible(id)).map(id => this.recordingPage(id, false)))
    } catch (error) {
      // Other page windows may have shown the run while it started: show them it did not.
      if (this.recording === record) { this.recording = null; this.reader.setRecorder(null); this.changed() }
      throw error
    }
    if (this.recording !== record) { await recorder.discard(); throw new Error('The browser closed while the recording started.') }
    // What an earlier Record or Stop in any page window came to no longer applies once a run starts, wherever it started.
    // A window's review of this owner's earlier run gives way to the new run.
    for (const page of this.pages.values()) if (page.chrome) {
      page.chrome.notice = null
      if (page.chrome.review?.owner === options.owner) page.chrome.review = null
    }
    this.changed()
    return recorder.log
  }

  private ownRecording(owner: string): ActiveRecording {
    if (!this.recording || this.recording.owner !== owner) throw new Error('No recording is running for this session.')
    return this.recording
  }
  async pauseRecording(owner: string): Promise<void> { await this.ownRecording(owner).recorder.pause(); this.changed() }
  async resumeRecording(owner: string): Promise<void> { await this.ownRecording(owner).recorder.resume(); this.changed() }

  /** Stops the owner's recording after the pages sent what they still buffered. */
  async stopRecording(owner: string): Promise<RecordingLog> {
    const record = this.ownRecording(owner)
    record.stopping ??= (async () => {
      try { await record.recorder.stop() } catch (error) { record.stopping = undefined; throw error }
      if (this.recording === record) { this.recording = null; this.reader.setRecorder(null) }
      this.changed()
      return record.recorder.log
    })()
    return record.stopping
  }

  /** Ends the running recording without waiting for what the pages buffer: its owner is leaving, or the browser closes. */
  async discardRecording(owner?: string): Promise<RecordingLog | null> {
    const record = this.recording
    if (!record || (owner !== undefined && record.owner !== owner)) return null
    this.recording = null
    this.reader.setRecorder(null)
    await record.recorder.discard()
    this.changed()
    return record.recorder.log
  }

  /** Takes pages that are no longer the owner's out of the recording for good (a workspace page after the foreground
   * session changed). Called when ownership may have changed, before the page can send anything more. Returns the
   * owner when the recording has no page left: it can record nothing more, and the caller ends it for that owner. */
  sweepRecording(): string | null {
    const record = this.recording
    if (!record) return null
    for (const id of this.pages.keys()) {
      if (record.recorder.enrolled(id) && !record.eligible(id)) void record.recorder.leave(id, `Page ${id} left the recording: it is no longer this session's page.`).catch(() => {})
    }
    return record.recorder.recordingAny ? null : record.owner
  }

  /** A page as the recording first sees it, with its address when it has already loaded one. */
  private recordingPage(id: number, opened: boolean): RecordingPage {
    const page = this.pages.get(id)!
    const url = opened || page.contents.isDestroyed() ? '' : page.contents.getURL()
    return { id, opener: page.opener, kind: page.window ? 'window' : 'tab', ...(url ? { url: recordingUrl(url) } : {}) }
  }

  /** Enrolls a page that became the owner's after the recording started: a popup, or a tab the panel just added (the
   * project panel calls this once the tab is its owner's, before the tab's first navigation). */
  followRecording(id: number): void {
    const record = this.recording
    const page = this.pages.get(id)
    if (!record || !page || record.recorder.includes(id) || !this.hasPage(id) || !record.eligible(id)) return
    // A page that has not loaded anything is new to the user; one with an address was already there (it changed owner).
    const fresh = !page.contents.getURL() || page.contents.getURL() === 'about:blank'
    void record.recorder.enroll(id, this.recordingPage(id, fresh), true).catch(() => {})
    this.syncWindow(page)
  }

  /** Adds an action the main process saw (navigation, windows, the browser's own menu) to a recorded page. */
  private recordPage(id: number, action: Omit<RecordedAction, 'seq' | 'offsetMs' | 'pageId' | 'time'>): void {
    const record = this.recording
    if (!record?.recorder.enrolled(id)) return
    record.recorder.log.add({ ...action, time: Date.now(), pageId: id })
  }

  /** Notify an active recording that a page was selected in a document panel (without changing the launcher's activePageId). */
  recordPageSelection(id: number): void { this.recordSelection(id) }

  /** The user moved to another recorded page: a tab chosen in the panel, or a page window clicked into. */
  private recordSelection(id: number): void {
    const record = this.recording
    if (!record) return
    this.followRecording(id)
    if (record.selected === id || !record.recorder.enrolled(id)) return
    record.selected = id
    this.recordPage(id, { type: 'page-select' })
  }

  /** User-initiated only (desktop IPC). Resolves to prompt text for the clicked element, or null if cancelled. */
  async pickElement(onElement?: (text: string) => void): Promise<string | null> {
    return this.pickElementForPage(this.activePageId, onElement)
  }

  async pickElementForPage(pageId: number, onElement?: (text: string) => void): Promise<string | null> {
    if (this.disposed) throw new Error('Browser has closed')
    const page = this.pages.get(pageId)
    if (!page || page.contents.isDestroyed()) throw new Error('Browser page closed')
    if (this.pageViewMode(page) !== 'page') throw new Error('Show the Page view before selecting an element.')
    return this.reader.pick(onElement, pageId === this.activePageId && this.isMainHosted(page) ? undefined : pageId)
  }

  cancelPick(): void { this.reader.cancelPick() }

  cancelPickForPage(pageId: number): void { this.reader.cancelPick(pageId) }

  /** User-initiated only: the selected page's viewport, masked exactly like an assistant screenshot, placed on the clipboard
   * as an image so it can be attached to the prompt. Throws a readable reason when a safe screenshot is not possible. */
  async screenshotToClipboard(): Promise<{ redacted: boolean }> {
    return this.screenshotPageToClipboard(this.activePageId)
  }

  async screenshotPageToClipboard(pageId: number): Promise<{ redacted: boolean }> {
    if (this.disposed) throw new Error('Browser has closed')
    const result = await this.reader.read('screenshot', [String(pageId)]) as { state?: string; reason?: string; imageBase64?: string; redacted?: boolean }
    if (result.state !== 'available' || !result.imageBase64) throw new Error(result.reason ?? 'A screenshot is not available right now.')
    const png = Buffer.from(result.imageBase64, 'base64')
    if (png.length === 0) throw new Error('The screenshot could not be read.')
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })])
    return { redacted: Boolean(result.redacted) }
  }

  /** The user's answer to an alert, confirm or leave-page dialog. */
  async answerDialog(accept: boolean, pageId?: number): Promise<BrowserDebugState> {
    return this.answerDialogForPage(accept, pageId, this.activePageId)
  }

  async answerDialogForPage(accept: boolean, dialogPageId: number | undefined, callerPageId: number, allowedPageIds?: ReadonlySet<number>): Promise<BrowserDebugState> {
    if (this.disposed) throw new Error('Browser has closed')
    const allowed = allowedPageIds ?? this.allowedPanelPages?.(callerPageId) ?? undefined
    await this.reader.answerDialog(accept, dialogPageId, callerPageId, allowed)
    return this.snapshotForPage(callerPageId, allowed)
  }

  /**
   * The user's answer to a certificate warning, from the panel only: the CLI API cannot reach this. A warning that has
   * since been replaced is left alone, so a click never accepts a certificate its user was not shown. So is a Proceed
   * for an error that has no way past it, whatever sent the answer.
   */
  private answerCertificate(answer: 'proceed' | 'back', id: number, allowedPageIds?: ReadonlySet<number>): void {
    const page = [...this.pages.values()].find(entry => entry.certificateWarning?.id === id
      && (allowedPageIds ? allowedPageIds.has(entry.contents.id) : this.panelAllowsPage(entry.contents.id)))
    if (!page) return
    const failure = page.certificateWarning!
    if (answer === 'proceed' && !certificateCanProceed(failure.error)) return
    const contents = page.contents
    page.certificateWarning = null
    page.error = null
    if (answer === 'proceed') {
      certificateExceptions(contents.session).add(failure)
      // did-fail-load reports a failure here, including another certificate warning.
      void this.load(page, failure.url).catch(() => {})
    } else if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack()
    // With nowhere to go back to, a popup window closes and a tab goes blank.
    else if (page.window) contents.close()
    else {
      page.lastUrl = ''
      void contents.loadURL('about:blank').catch(() => {})
    }
    this.layout()
  }

  /** Find text in the selected page. `next` continues the current search instead of starting a new one. */
  find(text: string, forward = true, next = false): BrowserDebugState {
    return this.findInPage(this.activePageId, text, forward, next)
  }

  findInPage(pageId: number, text: string, forward = true, next = false, allowedPageIds?: ReadonlySet<number>): BrowserDebugState {
    if (this.disposed) throw new Error('Browser has closed')
    const page = this.pages.get(pageId)
    if (!page || page.contents.isDestroyed()) throw new Error('Browser page closed')
    if (!text) return this.stopFindInPage(pageId, allowedPageIds)
    const query = text.slice(0, 500)
    if (!next || query !== page.findQuery) page.findResult = { matches: 0, active: 0 }
    page.findQuery = query
    // A new search takes no options: Chromium drops the first result when they are passed on the first request.
    if (next) page.contents.findInPage(query, { forward, findNext: true })
    else page.contents.findInPage(query)
    return this.snapshotForPage(pageId, allowedPageIds)
  }

  stopFind(): BrowserDebugState {
    return this.stopFindInPage(this.activePageId)
  }

  stopFindInPage(pageId: number, allowedPageIds?: ReadonlySet<number>): BrowserDebugState {
    this.endFind(false, pageId)
    return this.snapshotForPage(pageId, allowedPageIds)
  }

  /** Ends the search on the given page, clearing its highlights. Called before the selection changes so a search never
   * outlives its page: the find bar would otherwise show the old page's results for the new page. */
  private endFind(notify = true, pageId = this.activePageId): void {
    const page = this.pages.get(pageId)
    if (!page?.findQuery) return
    page.findQuery = ''; page.findResult = null
    if (!page.contents.isDestroyed()) page.contents.stopFindInPage('clearSelection')
    if (notify) this.notifyShortcut('find-close', pageId)
  }

  private showContextMenu(page: BrowserPage, params: ContextMenuInput & { x: number; y: number }): void {
    const contents = page.contents
    const items = contextMenuItems(params, { canGoBack: contents.navigationHistory.canGoBack(), canGoForward: contents.navigationHistory.canGoForward() })
    const menu = Menu.buildFromTemplate(items.map(item => 'separator' in item ? { type: 'separator' as const }
      : { label: item.label, enabled: item.enabled, click: () => { this.recordPage(page.contents.id, { type: 'native-menu', item: item.label }); this.runContextAction(page, item.id, params) } }))
    this.showMenu(menu, this.pageHostWindow(page))
  }

  /** Runs one entry of the page's right-click menu. */
  private runContextAction(page: BrowserPage, id: ContextMenuId, params: ContextMenuInput & { x: number; y: number }): void {
    const contents = page.contents
    if (this.disposed || contents.isDestroyed()) return
    // The menu acts on the page it was opened on, which may be a popup window the browser is not showing.
    switch (id) {
      case 'back': if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack(); break
      case 'forward': if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward(); break
      case 'reload': page.error = null; contents.reload(); break
      case 'hard-reload': page.error = null; contents.reloadIgnoringCache(); break
      case 'cut': contents.cut(); break
      case 'copy': contents.copy(); break
      case 'paste': contents.paste(); break
      case 'select-all': contents.selectAll(); break
      case 'copy-link': if (/^https?:\/\//i.test(params.linkURL)) void clipboard.writeText(params.linkURL); break
      case 'copy-image-address': if (/^https?:\/\//i.test(params.srcURL)) void clipboard.writeText(params.srcURL); break
      case 'open-link': this.openInNewPage(page, params.linkURL); break
      case 'inspect': void this.inspectPage(page, params).catch(error => this.reportError(String(error))); break
    }
  }

  private async inspectPage(page: BrowserPage, point?: { x: number; y: number }): Promise<void> {
    const { contents } = page
    // A page in its own window is inspected there, whatever the panel shows.
    if (page.window) { this.openWindowDevtools(page, point); return }
    const hosted = page.hostWindow !== null
    if (this.disposed || contents.isDestroyed() || (hosted ? page.hostBounds === null : !this.panelAllowsPage(contents.id))) return
    const reused = page.tools !== null
    if (!hosted && this.activePageId !== contents.id) this.selectPage(contents.id)
    this.showView('devtools', contents.id)
    if (!point) return
    const tools = page.tools?.webContents
    const inspect = (): void => {
      const allowed = hosted ? page.hostWindow !== null && !page.hostWindow.isDestroyed() && page.hostBounds !== null
        : this.activePageId === contents.id && this.panelAllowsPage(contents.id)
      if (!contents.isDestroyed() && allowed) contents.inspectElement(point.x, point.y)
    }
    if (reused && tools && !tools.isLoading()) inspect()
    else tools?.once('did-finish-load', () => setTimeout(inspect, 300))
  }

  private openInNewPage(source: BrowserPage, url: string): void {
    try { parseSafeHttpUrl(url) } catch { source.error = 'This browser opens HTTP and HTTPS links only.'; return }
    if (this.pages.size >= MAX_PAGES || this.canCreatePage()) { source.error = 'Close a browser page before opening another (32 pages maximum).'; return }
    const page = this.addPage(new WebContentsView({ webPreferences: { session: source.contents.session,
      sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: true } }), !this.projectMode, null, source.contents.id)
    this.layout()
    void this.load(page, url).catch(error => { page.error = sanitizedText(String(error)) })
  }

  get picking(): boolean { return this.reader.picking }

  action(action: string): BrowserDebugState {
    return this.actionForPage(this.activePageId, action)
  }

  actionForPage(pageId: number, action: string, allowedPageIds?: ReadonlySet<number>): BrowserDebugState {
    if (this.preparingPreferences) throw new Error('The browser is still opening. Try again in a moment.')
    const allowed = allowedPageIds ?? this.allowedPanelPages?.(pageId) ?? undefined
    if (action === 'testing:on' || action === 'testing:off') {
      if (this.disposed) throw new Error('Browser has closed')
      // Keep the old enable action harmless for older callers; tests now start automatically.
      if (action === 'testing:off') {
        const runningPage = this.reader.testActivity?.pageId
        if (!allowed || runningPage === undefined || allowed.has(runningPage) || this.reader.testingPage(pageId)) {
          this.reader.stopTest({ reason: 'user-stopped' })
        }
      }
      return this.snapshotForPage(pageId, allowed)
    }
    const targetPage = this.pages.get(pageId)
    if (!targetPage || targetPage.contents.isDestroyed()) throw new Error('Browser page closed')
    if (action === 'new-page') {
      if (this.disposed) throw new Error('Browser has closed')
      const limit = this.canCreatePage(); if (limit) throw new Error(limit)
      if (this.pages.size >= MAX_PAGES) throw new Error('Close a browser page before opening another (32 pages maximum).')
      const created = this.addPage(new WebContentsView({ webPreferences: { session: targetPage.contents.session,
        sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: true } }), this.isMainHosted(targetPage), null, pageId)
      this.layout()
      const nextPageId = this.isMainHosted(targetPage) ? created.contents.id : pageId
      const nextAllowed = allowedPageIds
        ? (this.allowedPanelPages?.(nextPageId) ?? new Set([...allowedPageIds, created.contents.id]))
        : undefined
      return this.snapshotForPage(nextPageId, nextAllowed)
    }
    const setting = /^(record-console|record-network|preserve-console|preserve-network):(on|off)$/.exec(action)
    if (setting) {
      const enabled = setting[2] === 'on'
      switch (setting[1]) {
        case 'record-console': this.state.recordingConsole = enabled; break
        case 'record-network': this.state.recordingNetwork = enabled; break
        case 'preserve-console': this.state.preserveConsole = enabled; break
        case 'preserve-network': this.state.preserveNetwork = enabled; break
      }
      return this.snapshotForPage(pageId, allowed)
    }
    if (action.startsWith('view:')) {
      const view = action.slice(5)
      if (!['page', 'console', 'network', 'devtools', 'activity'].includes(view)) throw new Error('Unknown browser view')
      this.showView(view as BrowserViewMode, pageId)
      return this.snapshotForPage(pageId, allowed)
    }
    const forget = /^forget-permission:(\d+)$/.exec(action)
    if (forget) { this.sitePermissions.forget(Number(forget[1])); return this.snapshotForPage(pageId, allowed) }
    if (action === 'forget-permissions') { this.sitePermissions.clear(); return this.snapshotForPage(pageId, allowed) }
    const certificate = /^certificate-(proceed|back):(\d+)$/.exec(action)
    if (certificate) {
      if (this.disposed) throw new Error('Browser has closed')
      this.answerCertificate(certificate[1] as 'proceed' | 'back', Number(certificate[2]), allowed)
      return this.snapshotForPage(pageId, allowed)
    }
    const pageAction = /^(select-page|close-page):(\d+)$/.exec(action)
    if (pageAction) {
      const id = Number(pageAction[2])
      const page = this.pages.get(id)
      if (!page || (allowed && !allowed.has(id))) throw new Error('Unknown browser page')
      // The panel's tab strip: the user's choice, unlike the assistant's select command.
      if (pageAction[1] === 'select-page') {
        if (this.isMainHosted(targetPage)) this.selectPage(id, true)
        else if (page.window && !page.window.isDestroyed()) {
          if (page.window.isMinimized()) page.window.restore()
          page.window.focus()
        }
        this.recordSelection(id)
      }
      // A popup window can always close; the last tab stays.
      else if (this.projectMode) void this.closePage(id).catch(error => this.reportError(String(error)))
      else if (page.window || [...this.pages.values()].filter(entry => !entry.window).length > 1) page.view.webContents.close()
      if (pageAction[1] === 'close-page' && pageId === id) {
        if (this.pages.has(id) && !this.pages.get(id)!.contents.isDestroyed()) return this.snapshotForPage(id, allowed)
        const nextAllowed = (!allowed || allowed.has(this.activePageId)) && this.pages.has(this.activePageId)
          ? this.activePageId
          : [...this.pages.keys()].find(entryId => !allowed || allowed.has(entryId))
        return nextAllowed !== undefined ? this.snapshotForPage(nextAllowed, allowed) : structuredClone(this.buildSnapshot(0, allowed ?? new Set()))
      }
      return this.snapshotForPage(this.isMainHosted(targetPage) && pageAction[1] === 'select-page' ? id : pageId, allowed)
    }
    const contents = targetPage.contents
    switch (action) {
      case 'back': if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack(); break
      case 'forward': if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward(); break
      case 'reload': targetPage.error = null; contents.reload(); break
      // Re-fetch every resource instead of trusting the HTTP cache, like Ctrl+Shift+R in Chrome.
      case 'hard-reload': targetPage.error = null; contents.reloadIgnoringCache(); break
      case 'zoom-in': case 'zoom-out': case 'zoom-reset': this.zoomPage(targetPage, action.slice(5) as 'in' | 'out' | 'reset'); break
      case 'clear': this.consoleBuffer.clear(); this.state.console = this.consoleBuffer.entries; this.state.network = []; this.started.clear(); this.reader.clear(); break
      case 'clear-console': this.consoleBuffer.clear(); this.state.console = this.consoleBuffer.entries; break
      case 'clear-network': this.state.network = []; this.started.clear(); this.reader.clear(); break
      case 'devtools': this.showView(targetPage.devtools && this.pageViewMode(targetPage) !== 'page' ? 'page' : 'devtools', pageId); break
      default: throw new Error('Unknown browser action')
    }
    return this.snapshotForPage(pageId, allowed)
  }

  private showView(view: BrowserViewMode, pageId = this.activePageId): void {
    const page = this.pages.get(pageId)
    if (!page) return
    if (view !== 'page') this.reader.cancelPick(pageId)
    if (pageId === this.activePageId && this.isMainHosted(page)) this.state.view = view
    page.viewMode = view
    page.devtools = ['console', 'network', 'devtools'].includes(view)
    if (page.devtools) {
      page.panel = view === 'devtools' ? 'sources' : view as 'console' | 'network'
      // The panel asking for a page's DevTools takes them from its window: the last request wins.
      if (page.toolsHost === 'window') {
        this.mountTools(page, null)
        page.chrome?.fit()
        this.syncWindow(page)
      }
      this.ensureDevtools(page)
    }
    this.layout()
    if (view !== 'page') this.reader.pageHidden(true, pageId)
  }

  /** Create a page's native DevTools independently of which page or panel is visible. */
  private ensureDevtools(page: BrowserPage): WebContents {
    if (!page.tools) {
      // DevTools keeps its added folders (the Local Overrides folder) in its own view's session: the default one, shared by
      // every session, or this session's own partition.
      // Hidden DevTools still has to initialize Local Overrides before a popup's held response can load.
      page.tools = new WebContentsView({ webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false,
        ...(this.devtoolsPartition ? { partition: this.devtoolsPartition } : {}) } })
      page.tools.setVisible(false)
      if (page.attached && page.dockWindow) this.mountTools(page, 'owner', page.dockWindow)
      page.tools.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      // Docked in the page's window, DevTools takes the window's keys too: F12 hides it there instead of closing it.
      page.tools.webContents.on('before-input-event', (event, input) => {
        if (page.toolsHost === 'window' && !this.disposed && !page.contents.isDestroyed() && this.windowShortcut(page, input, true)) event.preventDefault()
      })
      page.tools.webContents.on('did-finish-load', () => this.selectDevtoolsPanel(page))
      page.contents.setDevToolsWebContents(page.tools.webContents)
      page.contents.openDevTools({ mode: 'detach', activate: false })
    } else if (!page.tools.webContents.isLoading()) {
      this.selectDevtoolsPanel(page)
    }
    return page.tools.webContents
  }

  private selectDevtoolsPanel(page: BrowserPage): void {
    const tools = page.tools?.webContents
    if (!tools || tools.isDestroyed() || !page.panel || this.disposed) return
    if (!tools.getURL().startsWith('devtools://devtools/')) return
    // Only execute a fixed panel name in the native DevTools frontend, never in
    // the inspected page. Chromium queues showPanel until its frontend is ready.
    const panel = page.panel
    void tools.executeJavaScript(`globalThis.DevToolsAPI.showPanel(${JSON.stringify(panel)})`).catch(error => {
      if (!this.disposed && !page.contents.isDestroyed() && page.panel === panel) {
        page.error = `Could not select DevTools panel: ${sanitizedText(String(error))}`
      }
    })
  }

  get hasDockedBounds(): boolean { return this.bounds !== null }

  setBounds(bounds: BrowserBounds | null): void {
    const hadBounds = this.bounds !== null
    this.bounds = bounds
    this.layout()
    if (!bounds && hadBounds) { this.reader.pageHidden(true); this.reader.cancelPick(this.activePageId) }
  }

  /**
   * Place or hide one page inside its own session document window (Multiple documents mode).
   * Hiding (`bounds === null`) keeps the view attached at its last non-zero size so background CLI tests keep working.
   */
  setPageBounds(pageId: number, hostWindow: BrowserWindow, bounds: BrowserBounds | null): void {
    if (this.disposed) return
    const page = this.pages.get(pageId)
    if (!page || page.contents.isDestroyed()) return
    if (bounds === null) {
      if (page.hostWindow !== hostWindow) return
      const hadBounds = page.hostBounds !== null
      page.hostBounds = null
      this.layout()
      if (hadBounds) { this.reader.pageHidden(true, pageId); this.reader.cancelPick(pageId) }
      return
    }
    if (hostWindow.isDestroyed()) return
    page.hostWindow = hostWindow
    page.hostBounds = bounds
    this.layout()
  }

  /** Hide one document-hosted page without detaching its view (used when its panel hides or switches tabs). */
  hidePageHost(pageId: number): void {
    const page = this.pages.get(pageId)
    if (!page || page.hostBounds === null) return
    page.hostBounds = null
    this.layout()
    this.reader.pageHidden(true, pageId)
    this.reader.cancelPick(pageId)
  }

  /** Detach one page from its document host window (used on promote or explicit host transfer). */
  clearPageHost(pageId: number): void {
    const page = this.pages.get(pageId)
    if (!page) return
    const wasVisible = page.hostBounds !== null || this.pageVisible(pageId)
    page.hostWindow = null
    page.hostBounds = null
    if (!page.window) this.detach(page)
    this.layout()
    if (wasVisible) { this.reader.pageHidden(true, pageId); this.reader.cancelPick(pageId) }
  }

  /**
   * Detach every page hosted in `window` before that document window is destroyed (or during mode switches).
   * When `parkForBackground` is true, already-sized pages are parked hidden in `this.owner` so unattended CLI tests
   * stay ready while the session runs headless.
   */
  detachHostWindow(window: BrowserWindow, parkForBackground = true): void {
    let changed = false
    for (const [id, page] of this.pages) {
      if (page.hostWindow !== window && page.dockWindow !== window && page.toolsWindow !== window) continue
      changed = true
      const hadBounds = page.hostBounds !== null
      const lastBounds = !page.window ? page.view.getBounds() : { x: 0, y: 0, width: 0, height: 0 }
      page.hostWindow = null
      page.hostBounds = null
      if (!page.window) this.detach(page)
      else if (page.toolsHost === 'owner' && page.toolsWindow === window) this.mountTools(page, null)
      if (parkForBackground && !this.disposed && !page.window && !this.owner.isDestroyed() && lastBounds.width > 0 && lastBounds.height > 0) {
        this.owner.contentView.addChildView(page.view)
        page.view.setVisible(false)
        page.view.setBounds(lastBounds)
        page.dockWindow = this.owner
        page.attached = true
      }
      if (hadBounds) { this.reader.pageHidden(true, id); this.reader.cancelPick(id) }
    }
    if (changed) this.layout()
  }

  /** Move the same page and DevTools when its terminal is popped out or docked. */
  setOwner(owner: BrowserWindow): void {
    if (this.owner === owner || this.disposed) return
    this.setBounds(null)
    for (const page of this.pages.values()) {
      if (page.dockWindow === this.owner || page.toolsWindow === this.owner) this.detach(page)
    }
    this.owner = owner
    this.reader.pageHidden(true)
  }

  private layout(): void {
    if (this.disposed) return
    const mainBounds = this.preparingPreferences ? null : this.bounds
    const mainAlive = !this.owner.isDestroyed()
    const scaleBounds = (win: BrowserWindow, b: BrowserBounds): { x: number; y: number; width: number; height: number } => {
      const zoom = win.webContents.getZoomFactor()
      const [ownerWidth = 0, ownerHeight = 0] = win.getContentSize()
      const x = Math.max(0, Math.min(ownerWidth, Math.round(b.x * zoom)))
      const y = Math.max(0, Math.min(ownerHeight, Math.round(b.y * zoom)))
      const width = Math.max(0, Math.min(ownerWidth - x, Math.round(b.width * zoom)))
      const height = Math.max(0, Math.min(ownerHeight - y, Math.round(b.height * zoom)))
      return { x, y, width, height }
    }
    for (const [id, page] of this.pages) {
      const viewMode = this.pageViewMode(page)
      if (page.window) {
        // A page window shows its page itself; its DevTools shows in the browser panel unless docked in that window.
        if (page.dockWindow) this.detach(page)
        if (page.tools && page.toolsHost !== 'window') {
          if (mainAlive && mainBounds && (page.toolsHost === null || (page.toolsHost === 'owner' && page.toolsWindow !== this.owner))) {
            this.mountTools(page, 'owner', this.owner)
          }
          page.tools.setVisible(Boolean(mainAlive && mainBounds && id === this.activePageId && page.devtools && ['console', 'network', 'devtools'].includes(viewMode)))
          if (mainAlive && mainBounds && id === this.activePageId) {
            page.tools.setBounds(scaleBounds(this.owner, mainBounds))
          }
        }
        continue
      }
      if (page.hostWindow) {
        if (page.hostWindow.isDestroyed()) {
          page.hostWindow = null; page.hostBounds = null; page.dockWindow = null; page.attached = false
          if (page.toolsHost === 'owner') { page.toolsHost = null; page.toolsWindow = null }
          continue
        }
        const target = page.hostWindow
        const b = this.preparingPreferences ? null : page.hostBounds
        if (page.dockWindow && page.dockWindow !== target) this.detach(page)
        if (!page.attached && b) {
          target.contentView.addChildView(page.view)
          page.dockWindow = target
          page.attached = true
        }
        if (page.attached && page.tools && (page.toolsHost === null || (page.toolsHost === 'owner' && page.toolsWindow !== target))) {
          this.mountTools(page, 'owner', target)
        }
        page.view.setVisible(Boolean(b && viewMode === 'page' && !page.certificateWarning))
        if (page.toolsHost !== 'window') page.tools?.setVisible(Boolean(b && page.devtools && ['console', 'network', 'devtools'].includes(viewMode)))
        if (b) {
          const rect = scaleBounds(target, b)
          page.view.setBounds(rect)
          if (page.toolsHost !== 'window') page.tools?.setBounds(rect)
        }
        continue
      }
      if (!this.pageUsesMainHost(id)) {
        // Session-owned page in Multiple documents mode without an open document host: keep hidden.
        page.view.setVisible(false)
        if (page.toolsHost !== 'window') page.tools?.setVisible(false)
        continue
      }
      if (!mainAlive) continue
      if (page.dockWindow && page.dockWindow !== this.owner) this.detach(page)
      if (!page.attached && mainBounds) {
        this.owner.contentView.addChildView(page.view)
        page.dockWindow = this.owner
        page.attached = true
      }
      if (page.attached && page.tools && (page.toolsHost === null || (page.toolsHost === 'owner' && page.toolsWindow !== this.owner))) {
        this.mountTools(page, 'owner', this.owner)
      }
      // A page with a certificate warning is hidden: the panel draws the warning in its place.
      page.view.setVisible(Boolean(mainBounds && id === this.activePageId && viewMode === 'page' && !page.certificateWarning))
      // DevTools in a page's window is sized and shown by that window alone.
      if (page.toolsHost !== 'window') page.tools?.setVisible(Boolean(mainBounds && id === this.activePageId && page.devtools && ['console', 'network', 'devtools'].includes(viewMode)))
      if (mainBounds && id === this.activePageId) {
        const rect = scaleBounds(this.owner, mainBounds)
        // Inspection replaces the visible surface while preserving the page's full
        // viewport, so opening Console/Network/DevTools doesn't resize the web app.
        page.view.setBounds(rect)
        if (page.toolsHost !== 'window') page.tools?.setBounds(rect)
      }
    }
  }

  private removePage(id: number, storage: Session): void {
    const page = this.pages.get(id)
    if (!page) return
    // Before any page replaces or follows it, so a run on this page reports the close.
    this.reader.pageClosed(id)
    this.reader.cancelPick(id)
    this.recording?.recorder.closed(id)
    const primary = page === this.firstTab
    page.hostWindow = null
    page.hostBounds = null
    this.detach(page)
    this.mountTools(page, null)
    page.chrome?.dispose()
    this.pages.delete(id)
    if (page.window && !page.window.isDestroyed()) page.window.destroy()
    const tools = page.tools?.webContents
    if (this.disposed) { if (tools && !tools.isDestroyed()) tools.close(); return }
    // The browser always keeps a tab, even while popup windows stay open.
    const firstTab = this.firstTab ?? (this.projectMode ? this.pages.values().next().value as BrowserPage | undefined : undefined)
    if (this.projectMode && !firstTab) {
      this.activePageId = 0
      if (tools && !tools.isDestroyed()) tools.close()
      this.changed()
      return
    }
    if (!firstTab) {
      this.addPage(new WebContentsView({ webPreferences: { session: storage,
        sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: true } }), this.activePageId === id)
    } else if (this.activePageId === id) {
      // A run on the closed page already stopped as closed; any other run on another host window stays undisturbed.
      const next = page.window && page.opener !== null && this.pages.has(page.opener) ? page.opener : firstTab.contents.id
      this.endFind(true, id)
      this.activePageId = next
      if (this.isMainHosted(this.pages.get(next)!)) this.showView(this.pages.get(next)!.viewMode ?? 'page', next)
    }
    if (primary && this.firstTab) this.rememberUrl(this.firstTab, this.firstTab.view.webContents.getURL())
    if (tools && !tools.isDestroyed()) tools.close()
    this.layout()
    this.changed()
  }

  private async startControl(): Promise<void> {
    if (this.serverStart) return this.serverStart
    this.serverStart = this.listen().catch(error => { this.serverStart = null; throw error })
    return this.serverStart
  }

  /**
   * A test sent by the macOS and Linux helper: the plan's text (read by `curl`), its `COPILOT_TEST_` inputs, and the new
   * report file to write. The files are reserved and written the way `copilot-desktop browser test` does it.
   */
  private async testFromForm(request: IncomingMessage, type: string, signal: AbortSignal): Promise<unknown> {
    const body = await readBody(request, MAX_TEST_FORM_BYTES)
    if (body === null) throw new Error('Test plan exceeds 128 KiB.')
    const fields = await parseFormFields(body, type, name => /^baseline-\d+$/.test(name))
    if (!fields) throw new Error('Invalid test request.')
    const { plan, output } = parseTestForm(fields)
    return executeBrowserTest(plan, output, output, value => this.reader.test(value, signal))
  }

  /**
   * A refused or failed test, plus the run state that tells the helper whether its reserved report
   * holds evidence: `executionStarted` means a step can have run.
   */
  private testFailure(error: unknown): Record<string, unknown> {
    const started = typeof error === 'object' && error !== null && (error as { executionStarted?: unknown }).executionStarted === true
    const runId = started ? (error as { runId?: unknown }).runId : undefined
    return {
      message: sanitizedText(error instanceof Error ? error.message : 'Test unavailable.'),
      ...(started ? { executionStarted: true } : {}),
      ...(typeof runId === 'string' && runId ? { runId } : {}),
    }
  }

  /** The session bridge owns its transport and token; it supplies a private page cursor. */
  serveControl(request: IncomingMessage, response: ServerResponse, context: { port: number; token: string; cursor?: BrowserCursor; extraPages?: () => Array<{ id: number; url: string; window?: true }> }): void {
    const dispatch = (): void => {
      const send = (status: number, body: unknown): void => {
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end(JSON.stringify(body))
      }
      const { port, token, cursor } = context
      cursor?.validate()
      // No CORS; reject browser-originated requests and DNS rebinding before authentication.
      if (request.headers.origin || request.headers.host !== `127.0.0.1:${port}`) { send(403, { message: 'Forbidden' }); return }
      const authorization = request.headers.authorization ?? ''
      if (!constantTimeTokenEqual(authorization, `Bearer ${token}`)) { send(401, { message: 'Unauthorized' }); return }
      if (request.url === '/test/baselines') {
        // The macOS and Linux helper sends a plan's text and gets back the reference paths it names, one per line, to upload
        // with the test. Nothing runs and no file is opened here.
        const type = request.headers['content-type']
        if (request.method !== 'POST' || !isFormType(type)) { send(405, { message: 'Baseline lists require a POST form.' }); return }
        void (async () => {
          const body = await readBody(request, MAX_TEST_BYTES + 64 * 1024)
          const fields = body === null ? null : await parseFormFields(body, type!)
          const text = fields?.get('plan')
          if (text === undefined) throw new Error(body === null ? 'Test plan exceeds 128 KiB.' : 'Invalid test request.')
          const paths = testBaselinePaths(text)
          response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          response.end(paths.join('\n'))
        })().catch(error => { if (!response.destroyed && !response.headersSent) send(400, { message: sanitizedText(error instanceof Error ? error.message : 'Invalid test request.') }) })
        return
      }
      if (request.url === '/test') {
        if (request.method !== 'POST') { send(405, { message: 'Tests require POST.' }); return }
        const type = request.headers['content-type']
        const cancelled = new AbortController()
        response.once('close', () => cancelled.abort())
        if (isFormType(type)) {
          void this.testFromForm(request, type!, cancelled.signal).then(result => { if (!response.destroyed) send(200, result) },
            error => { if (!response.destroyed && !response.headersSent) send(400, this.testFailure(error)) })
          return
        }
        if (!isJsonType(type)) { send(415, { message: 'Tests require JSON.' }); return }
        void (async () => {
          const chunks: Buffer[] = []; let bytes = 0
          for await (const chunk of request) {
            bytes += chunk.length
            // Reference images ride in the plan; validation still limits the plan without them to 128 KiB.
            if (bytes > MAX_TEST_REQUEST_BYTES) { send(413, { message: 'Test plan exceeds 128 KiB, or its baseline images exceed 2 MiB each.' }); return }
            chunks.push(Buffer.from(chunk))
          }
          let plan: unknown
          try { plan = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
          catch { send(400, { message: 'Invalid test JSON.' }); return }
          const result = await this.reader.test(plan, cancelled.signal)
          if (!response.destroyed) send(200, result)
        })().catch(error => { if (!response.destroyed && !response.headersSent) send(400, this.testFailure(error)) })
        return
      }
      if (request.url?.startsWith('/read/')) {
        const url = new URL(request.url, `http://127.0.0.1:${port}`)
        const command = url.pathname.slice(6)
        if (!BROWSER_READ_COMMANDS.some(value => value === command)) { send(404, { message: 'Unknown browser read route' }); return }
        if (request.method !== browserReadMethod(command)) { send(405, { message: 'Incorrect browser read method' }); return }
        const args = url.searchParams.getAll('arg')
        try { validateBrowserReadCommand(command, args) }
        catch (error) { send(400, { message: error instanceof Error ? error.message : 'Invalid browser read arguments' }); return }
        // The macOS and Linux helper cannot decode the image itself, so it names a new file for the desktop to save it in.
        const save = command === 'screenshot' ? url.searchParams.get('save') : null
        if (save !== null) {
          try { validateBrowserScreenshotPath(save) }
          catch (error) { send(400, { message: error instanceof Error ? error.message : 'Invalid screenshot path' }); return }
        }
        const cancelled = new AbortController()
        response.once('close', () => cancelled.abort())
        void this.reader.read(command, args, cancelled.signal).then(value => save === null ? value : saveScreenshot(value, save)).then(value => { if (!response.destroyed) send(200, value) }, error => {
          if (!response.destroyed) send(400, { message: sanitizedText(error instanceof Error ? error.message : 'Browser content unavailable') })
        })
        return
      }
      const pageId = cursor ? cursor.active() : this.activePageId
      if (cursor && (!this.pages.has(pageId) || cursor.allowsPage?.(pageId) === false)) { send(409, { message: 'Page closed; run tabs, then select a page ID.' }); return }
      if (request.method !== 'GET') { send(405, { message: 'Read-only browser API' }); return }
      this.sendActivity(request.url, pageId, cursor, send, context.extraPages)
    }
    if (context.cursor) this.reader.withCursor(context.cursor, dispatch)
    else dispatch()
  }

  /** The guest can supply a parsed test or a validated command, never a host file or HTTP route. */
  async wslCommand(cursor: BrowserCursor, command: string, args: string[], plan: unknown, signal: AbortSignal,
    extraPages?: () => Array<{ id: number; url: string; window?: true }>): Promise<unknown> {
    return this.reader.withCursor(cursor, async () => {
      if (command === 'test') {
        try {
          cursor.validate()
          signal.throwIfAborted()
          return await this.reader.test(plan, signal, 'linux')
        } catch (error) { return { testFailure: this.testFailure(error) } }
      }
      cursor.validate()
      signal.throwIfAborted()
      if (BROWSER_READ_COMMANDS.some(value => value === command)) {
        validateBrowserReadCommand(command, args)
        try { return await this.reader.read(command, args, signal) }
        catch (error) { throw new Error(sanitizedText(error instanceof Error ? error.message : 'Browser content unavailable')) }
      }
      const pageId = cursor.active()
      if (!this.pages.has(pageId) || cursor.allowsPage?.(pageId) === false) throw new Error('Page closed. Run tabs and select a page ID.')
      let result: unknown
      this.sendActivity('/' + [command, ...args].join('/'), pageId, cursor, (status, body) => {
        if (status !== 200) throw new Error('Browser activity unavailable. Check the command and request ID.')
        result = body
      }, extraPages)
      return result
    })
  }

  private sendActivity(url: string | undefined, pageId: number, cursor: BrowserCursor | undefined,
    send: (status: number, value: unknown) => void, extraPages?: () => Array<{ id: number; url: string; window?: true }>): void {
    if (url === '/status') {
      this.refreshState()
      const scoped = cursor ? this.controlState(pageId) : this.snapshot
      const { console, network, pages: _pages, dialog, sitePermissions: _sitePermissions, history: _history, find: _find, overrides: _overrides, certificateWarning: _certificateWarning, recording: _recording, ...state } = scoped
      const ownPages = this.statusPages(cursor?.allowsPage)
      const mergedPages = [...ownPages]
      for (const entry of extraPages?.() ?? []) if (!mergedPages.some(page => page.id === entry.id)) mergedPages.push(entry)
      send(200, { ...state, ...(dialog && cursor?.allowsPage?.(dialog.pageId) !== false ? { dialog } : {}), url: sanitizedUrl(state.url),
        // Chromium can synthesize titles from URLs without a scheme. Omit titles
        // from CLI metadata rather than exposing credentials in those strings.
        pages: mergedPages,
        consoleCount: console.filter(entry => entry.pageId === pageId).length,
        networkCount: network.filter(entry => entry.pageId === pageId).length })
    } else if (url === '/console') send(200, this.state.console.filter(entry => entry.pageId === pageId))
    else if (url === '/network') send(200, this.state.network.filter(entry => entry.pageId === pageId))
    else if (/^\/request\/\d+$/.test(url ?? '')) {
      const entry = this.state.network.find(entry => entry.id === url!.slice(9) && (!cursor || entry.pageId === pageId))
      send(entry ? 200 : 404, entry ?? { message: 'Request not found; activity retains the latest 300 requests.' })
    } else send(404, { message: 'Unknown browser route' })
  }

  private async listen(): Promise<void> {
    const server = createServer((request, response) => {
      this.serveControl(request, response, { port: (server.address() as { port: number }).port, token: this.token })
    })
    this.server = server
    try {
      await new Promise<void>((accept, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', accept) })
      const port = (server.address() as { port: number }).port
      await writeFileAtomic(this.endpointPath, JSON.stringify({ pid: process.pid, port, token: this.token }))
    } catch (error) { server.close(); this.server = null; throw error }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    const storage = this.storage
    // Before hiding the view below, which would otherwise be the reason a running test reports.
    this.reader.stopTest({ reason: 'disposed' })
    if (this.pages.size) this.setBounds(null)
    for (const page of this.pages.values()) { page.hostWindow = null; page.hostBounds = null; this.detach(page) }
    this.disposed = true
    // Site permissions and zoom belong to every session's browser; closing this one only stops following them.
    browsersBySession.get(storage)?.delete(this)
    this.unsubscribeZoom()
    const recording = this.recording
    this.recording = null
    this.reader.setRecorder(null)
    await recording?.recorder.discard().catch(() => {})
    this.reader.dispose()
    await this.serverStart?.catch(() => {})
    if (this.server) { this.server.closeAllConnections(); this.server.close(); this.server = null }
    try {
      const saved = JSON.parse(await readFile(this.endpointPath, 'utf8')) as { token?: string }
      if (saved.token === this.token) await rm(this.endpointPath, { force: true })
    } catch { /* Already removed or not published. */ }
    await this.settingsWrite.catch(() => {})
    try {
      storage.flushStorageData()
      await storage.cookies.flushStore()
    } catch (error) {
      this.reportError(`Could not flush browser storage: ${sanitizedText(String(error))}`)
    } finally {
      await Promise.all([...this.pages.values()].flatMap(page => [page.contents, page.tools?.webContents]).map(contents => {
        if (!contents || contents.isDestroyed()) return Promise.resolve()
        return new Promise<void>(resolve => { contents.once('destroyed', resolve); contents.close({ waitForBeforeUnload: false }) })
      }))
    }
  }
}
