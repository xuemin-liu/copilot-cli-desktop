import type { ToolWindowBounds } from './tool-window-placement.js'

/**
 * Windows that show one tool tab (Git, File or a terminal) on its own, out of the workspace panel. The registry is the
 * main process's record of which window renders a detached tab: requests and pushed events for that tab go to it.
 *
 * Closing a window by its frame docks the tab back into the panel; nothing the tab runs is stopped. A window this
 * registry closes itself (the tab returned or closed) is forgotten first, so its `closed` event docks nothing.
 */

/** The few BrowserWindow members the registry uses, so it can be tested without Electron. */
export interface ToolWindowLike {
  readonly webContents: { readonly id: number }
  isDestroyed(): boolean
  isMinimized(): boolean
  isVisible(): boolean
  restore(): void
  show(): void
  focus(): void
  destroy(): void
  on(event: 'close', listener: (event: { preventDefault(): void }) => void): unknown
  on(event: 'closed', listener: () => void): unknown
}

export interface ToolWindowEntry<W extends ToolWindowLike = ToolWindowLike> {
  readonly profileId: string
  readonly tabId: string
  readonly kind: string
  readonly window: W
}

export interface ToolWindowDeps<W extends ToolWindowLike> {
  /** Make and start loading the window. Throws when it cannot be made. */
  create(profileId: string, tab: { id: string; kind: string; windowBounds?: ToolWindowBounds }, atCursor: boolean): W
  /** The window went away without the registry closing it (frame close, crash, failed load): dock the tab. */
  docked(profileId: string, tabId: string, failure?: unknown): void
  /** Asked before a frame close goes ahead; false keeps the window open. Not asked while the app quits. */
  beforeClose?(entry: ToolWindowEntry<W>): boolean | Promise<boolean>
  shuttingDown(): boolean
  error?(error: unknown): void
}

export class ToolWindows<W extends ToolWindowLike = ToolWindowLike> {
  private readonly entries = new Map<string, ToolWindowEntry<W> & { failure?: unknown; closing: boolean; asking: boolean }>()
  constructor(private readonly deps: ToolWindowDeps<W>) {}

  /** Open the tab's window, or bring forward the one it has. Throws when the window cannot be made; nothing is registered then. */
  open(profileId: string, tab: { id: string; kind: string; windowBounds?: ToolWindowBounds }, atCursor = false): W {
    const existing = this.entries.get(tab.id)
    if (existing && !existing.window.isDestroyed()) { this.focus(tab.id); return existing.window }
    const window = this.deps.create(profileId, tab, atCursor)
    const entry = { profileId, tabId: tab.id, kind: tab.kind, window, closing: false, asking: false } as ToolWindowEntry<W> & { failure?: unknown; closing: boolean; asking: boolean }
    this.entries.set(tab.id, entry)
    window.on('close', event => {
      if (entry.closing || this.deps.shuttingDown() || this.entries.get(tab.id) !== entry || !this.deps.beforeClose) return
      event.preventDefault()
      if (entry.asking) return
      entry.asking = true
      void Promise.resolve().then(() => this.deps.beforeClose!(entry)).then(allowed => {
        entry.asking = false
        if (!allowed || this.entries.get(tab.id) !== entry || window.isDestroyed()) return
        entry.closing = true
        window.destroy()
      }, error => {
        entry.asking = false
        this.deps.error?.(error)
      })
    })
    window.on('closed', () => {
      if (this.entries.get(tab.id) !== entry) return
      this.entries.delete(tab.id)
      if (!this.deps.shuttingDown()) this.deps.docked(profileId, tab.id, entry.failure)
    })
    return window
  }

  /** The window could not load: drop it and dock the tab, reporting why. */
  fail(tabId: string, failure: unknown): void {
    const entry = this.entries.get(tabId)
    if (!entry) return
    entry.failure = failure
    entry.closing = true
    if (!entry.window.isDestroyed()) entry.window.destroy()
    else { this.entries.delete(tabId); this.deps.docked(entry.profileId, tabId, failure) }
  }

  /** Close the tab's window without docking anything: the caller has already moved or removed the tab. */
  close(tabId: string): void {
    const entry = this.entries.get(tabId)
    if (!entry) return
    this.entries.delete(tabId)
    entry.closing = true
    if (!entry.window.isDestroyed()) entry.window.destroy()
  }

  focus(tabId: string): boolean {
    const window = this.entries.get(tabId)?.window
    if (!window || window.isDestroyed()) return false
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    return true
  }

  window(tabId: string): W | null {
    const window = this.entries.get(tabId)?.window
    return window && !window.isDestroyed() ? window : null
  }

  /** The tab a renderer shows, when it is one of these windows. */
  forSender(sender: { id: number } | null | undefined): ToolWindowEntry<W> | undefined {
    if (!sender) return undefined
    for (const entry of this.entries.values()) if (!entry.window.isDestroyed() && entry.window.webContents.id === sender.id) return entry
    return undefined
  }

  list(): ToolWindowEntry<W>[] { return [...this.entries.values()].filter(entry => !entry.window.isDestroyed()) }

  /** Close every window of a workspace (it was removed), or every window (the app stops). */
  closeAll(profileId?: string): void {
    for (const entry of [...this.entries.values()]) if (profileId === undefined || entry.profileId === profileId) this.close(entry.tabId)
  }
}
