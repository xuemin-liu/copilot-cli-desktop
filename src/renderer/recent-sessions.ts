import type { DesktopSessionTab } from '../main/types.js'

export function recentSessionIds(tabs: readonly Pick<DesktopSessionTab, 'id' | 'tempReviewer'>[], poppedOut: readonly string[] = []): string[] {
  return tabs.filter(tab => !tab.tempReviewer && !poppedOut.includes(tab.id)).map(tab => tab.id)
}

/** Only the foreground ID contributes a visit. Activity timestamps also change on background output. */
export function recordFocus(visits: readonly string[], open: readonly string[], current: string | null): string[] {
  const previous = visits.filter(id => open.includes(id) && id !== current)
  return current && open.includes(current) ? [current, ...previous] : previous
}

export interface RecentSelection {
  ids: string[]
  selected: string | undefined
}

export function initialSelection(visits: readonly string[], open: readonly string[], current: string | null, reverse: boolean): RecentSelection {
  const ids = [...new Set([...visits.filter(id => open.includes(id)), ...open])]
  const selected = (reverse ? [...ids].reverse() : ids).find(id => id !== current) ?? ids[0]
  return { ids, selected }
}

/** Freeze the opening order. If the selection closes, prefer its next surviving neighbour. */
export function pruneSelection(picker: RecentSelection, open: readonly string[]): RecentSelection {
  const ids = picker.ids.filter(id => open.includes(id))
  if (ids.length === picker.ids.length) return picker
  const index = picker.ids.findIndex(id => id === picker.selected)
  return { ids, selected: picker.ids.slice(index).find(id => open.includes(id)) ?? ids.at(-1) }
}

export function isRecentShortcut(event: KeyboardEvent): boolean {
  return event.key === 'Tab' && event.ctrlKey && !event.metaKey && !event.altKey && !event.getModifierState('AltGraph')
    && !event.isComposing && event.keyCode !== 229
}
