import { WebContentsView } from 'electron'
import { TOOLBAR_END_EDIT_SCRIPT, TOOLBAR_FOCUS_ADDRESS_SCRIPT, TOOLBAR_HTML, parseToolbarCommand, toolbarUpdateScript,
  type ToolbarCommand, type ToolbarState } from './browser-popout-toolbar-page.js'

export { BROWSER_POPOUT_TOOLBAR_HEIGHT, toolbarHeight, type ToolbarCommand, type ToolbarRecording, type ToolbarState } from './browser-popout-toolbar-page.js'

export interface BrowserPopoutToolbar {
  readonly view: WebContentsView
  /**
   * Show the page's state; the latest one is kept and shown once the toolbar has loaded. An unchanged state is not sent
   * again unless forced (a refusal repeated for a new submit).
   */
  update(state: ToolbarState, force?: boolean): void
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
  contents.on('did-finish-load', () => { ready = true; shown = ''; flush() })
  void contents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(TOOLBAR_HTML)}`).catch(error => {
    if (!contents.isDestroyed()) onError(`Could not load browser window controls: ${String(error)}`)
  })
  return {
    view,
    update(state, force = false) { latest = state; if (force) shown = ''; flush() },
    focusAddress() { if (!contents.isDestroyed()) { contents.focus(); run(TOOLBAR_FOCUS_ADDRESS_SCRIPT) } },
    endEdit() { run(TOOLBAR_END_EDIT_SCRIPT); shown = ''; flush() },
  }
}
