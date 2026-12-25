import type { ReopenShortcut } from '../main/desktop-config.js'
import { isMac } from './platform.js'

/** What Ctrl/Cmd+W and Ctrl/Cmd+T act on, from where the key was pressed. */
export type TabShortcutOwner = 'session' | 'tools' | 'terminal'

/**
 * A key pressed inside the workspace tools belongs to the tool tabs, never to the Copilot session beside them: closing a
 * running session because the browser's address field had focus loses work. A tool terminal keeps the key for its shell.
 */
export function tabShortcutOwner(target: unknown): TabShortcutOwner {
  const element = target as { closest?: (selector: string) => unknown } | null
  if (typeof element?.closest !== 'function') return 'session'
  if (!element.closest('.workspace-tools')) return 'session'
  return element.closest('.tool-terminal-panel') ? 'terminal' : 'tools'
}

export function isNewTabKey(event: Pick<KeyboardEvent, 'key' | 'shiftKey'>): boolean {
  return event.key.toLowerCase() === 't' && !event.shiftKey
}

export function isReopenKey(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'
  | 'target' | 'defaultPrevented' | 'repeat' | 'isComposing'>, binding: ReopenShortcut = 't', mac = isMac): boolean {
  if (binding === 'off' || event.key.toLowerCase() !== binding || !event.shiftKey || event.altKey
    || event.defaultPrevented || event.repeat || event.isComposing) return false
  if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return false
  const target = event.target as Element | null
  return tabShortcutOwner(target) === 'session' && !target?.closest?.('.xterm')
}
