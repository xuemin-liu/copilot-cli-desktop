import type { MenuItemConstructorOptions } from 'electron'

/** A native menu a page asks for. It draws over the browser view, which an HTML menu cannot. */
export type ItemMenuEntry = { id: string; label: string; enabled: boolean } | { separator: true }
export interface ItemMenuPosition { x: number; y: number }

interface MenuWindow {
  isDestroyed(): boolean
  once(event: 'closed', listener: () => void): unknown
  removeListener(event: 'closed', listener: () => void): unknown
}
interface PopupMenu<Window> {
  popup(options: { window: Window; x?: number; y?: number; callback: () => void }): void
  closePopup(window: Window): void
}

const MAX_ENTRIES = 30
const MAX_TEXT = 100
/** On some systems the menu reports that it closed before it reports the click that closed it. */
const CLICK_AFTER_CLOSE_MS = 250

/** Only these fields are kept, so a page cannot ask for a role, a submenu or a shortcut. */
export function parseItemMenu(value: unknown): ItemMenuEntry[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ENTRIES) throw new Error('Invalid menu')
  const ids = new Set<string>()
  return value.map((entry: unknown): ItemMenuEntry => {
    if (!entry || typeof entry !== 'object') throw new Error('Invalid menu')
    if ('separator' in entry) return { separator: true }
    const { id, label, enabled } = entry as Record<string, unknown>
    if (typeof id !== 'string' || !id || id.length > MAX_TEXT || ids.has(id)
      || typeof label !== 'string' || !label || label.length > MAX_TEXT || typeof enabled !== 'boolean') throw new Error('Invalid menu')
    ids.add(id)
    return { id, label, enabled }
  })
}

/** A page's CSS position as window coordinates. Electron refuses fractions. */
export function menuPosition(value: unknown, zoom: number): ItemMenuPosition | null {
  if (value === null || value === undefined) return null
  const { x, y } = value as Partial<ItemMenuPosition>
  if (typeof x !== 'number' || typeof y !== 'number') throw new Error('Invalid menu position')
  const at = { x: Math.round(x * zoom), y: Math.round(y * zoom) }
  if (!Number.isSafeInteger(at.x) || !Number.isSafeInteger(at.y) || Math.abs(at.x) > 100_000 || Math.abs(at.y) > 100_000) {
    throw new Error('Invalid menu position')
  }
  return at
}

const openMenus = new WeakMap<object, () => void>()

/** Shows the menu and answers with the chosen id, or null when it closed without a choice. Without a position it opens at the pointer. */
export function showItemMenu<Window extends MenuWindow>(entries: readonly ItemMenuEntry[], window: Window, position: ItemMenuPosition | null,
  build: (template: MenuItemConstructorOptions[]) => PopupMenu<Window>): Promise<string | null> {
  openMenus.get(window)?.()
  if (window.isDestroyed()) return Promise.resolve(null)
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined
    const settle = (id: string | null): void => {
      clearTimeout(timer)
      window.removeListener('closed', closed)
      if (openMenus.get(window) === replace) openMenus.delete(window)
      resolve(id)
    }
    const closed = (): void => settle(null)
    const menu = build(entries.map((entry): MenuItemConstructorOptions => 'separator' in entry ? { type: 'separator' }
      : { label: entry.label, enabled: entry.enabled, click: () => settle(entry.id) }))
    const replace = (): void => {
      settle(null)
      menu.closePopup(window)
    }
    openMenus.set(window, replace)
    window.once('closed', closed)
    try {
      menu.popup({ window, ...(position ?? {}), callback: () => { timer = setTimeout(closed, CLICK_AFTER_CLOSE_MS) } })
    } catch (error) {
      reject(error)
      settle(null)
    }
  })
}
