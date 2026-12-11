import { WebContentsView } from 'electron'
import { TOOLBAR_END_EDIT_SCRIPT, TOOLBAR_FOCUS_ADDRESS_SCRIPT, TOOLBAR_HTML, parseToolbarCommand, toolbarReviewScript, toolbarUpdateScript,
  type ToolbarCommand, type ToolbarReview, type ToolbarState } from './browser-popout-toolbar-page.js'

export { BROWSER_POPOUT_TOOLBAR_HEIGHT, toolbarHeight, type ToolbarCommand, type ToolbarRecording, type ToolbarReview, type ToolbarState } from './browser-popout-toolbar-page.js'

/** Whether two reviews show the same: the timeline is compared by identity (its lines are cached per review and labels
 * choice), so an unchanged review costs no JSON on every page event. */
function sameReview(a: ToolbarReview | null, b: ToolbarReview | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.id === b.id && a.name === b.name && a.meta === b.meta && a.labelsAvailable === b.labelsAvailable && a.labels === b.labels
    && a.canShare === b.canShare && a.busy === b.busy && a.lines === b.lines
}

export interface BrowserPopoutToolbar {
  readonly view: WebContentsView
  /**
   * Show the page's state; the latest one is kept and shown once the toolbar has loaded. An unchanged state is not sent
   * again unless forced (a refusal repeated for a new submit).
   */
  update(state: ToolbarState, force?: boolean): void
  /** Show the recording review (or none); sent only when it changes, and again after the toolbar loads. */
  review(review: ToolbarReview | null): void
  focusAddress(): void
  /** After an accepted address: stop editing so the address the page reaches shows. */
  endEdit(): void
}

/** App-owned chrome, isolated from the remote page and without a preload or IPC bridge. */
export function createBrowserPopoutToolbar(onCommand: (command: ToolbarCommand) => void,
  onKey: (event: Electron.Event, input: Electron.Input) => void, onError: (message: string) => void): BrowserPopoutToolbar {
  const view = new WebContentsView({ webPreferences: {
    partition: 'browser-popout-toolbar', sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false,
  } })
  view.setBackgroundColor('#171b22')
  const contents = view.webContents
  contents.session.setPermissionCheckHandler(() => false)
  contents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  let ready = false
  let latest: ToolbarState | null = null
  let shown = ''
  let latestReview: ToolbarReview | null = null
  // Undefined until the loaded toolbar has been sent a review.
  let shownReview: ToolbarReview | null | undefined
  const run = (script: string): void => {
    if (ready && !contents.isDestroyed()) void contents.executeJavaScript(script).catch(() => {})
  }
  const flush = (): void => {
    if (!latest || !ready || contents.isDestroyed()) return
    const script = toolbarUpdateScript(latest)
    if (script === shown) return
    shown = script
    run(script)
  }
  const flushReview = (): void => {
    if (!ready || contents.isDestroyed() || (shownReview !== undefined && sameReview(shownReview, latestReview))) return
    shownReview = latestReview
    run(toolbarReviewScript(latestReview))
  }
  // Commands arrive as navigations of the toolbar's own forms; no navigation is allowed.
  const command = (url: string): void => {
    const parsed = parseToolbarCommand(url)
    if (parsed) onCommand(parsed)
  }
  // Shift/Ctrl+click submits a form into a new window or tab, so the reload arrives here then.
  contents.setWindowOpenHandler(({ url }) => { command(url); return { action: 'deny' } })
  contents.on('will-navigate', (event, url) => { event.preventDefault(); command(url) })
  contents.on('will-redirect', event => event.preventDefault())
  contents.on('before-input-event', onKey)
  contents.on('did-finish-load', () => { ready = true; shown = ''; shownReview = undefined; flush(); flushReview() })
  void contents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(TOOLBAR_HTML)}`).catch(error => {
    if (!contents.isDestroyed()) onError(`Could not load browser window controls: ${String(error)}`)
  })
  return {
    view,
    update(state, force = false) { latest = state; if (force) shown = ''; flush() },
    review(review) { latestReview = review; flushReview() },
    focusAddress() { if (!contents.isDestroyed()) { contents.focus(); run(TOOLBAR_FOCUS_ADDRESS_SCRIPT) } },
    endEdit() { run(TOOLBAR_END_EDIT_SCRIPT); shown = ''; flush() },
  }
}
