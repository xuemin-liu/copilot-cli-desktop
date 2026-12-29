import type { NumberedDiffLine } from '../main/git-diff-lines.js'

export interface DiffChange {
  /** Inclusive indices into the rendered rows, even when another file section restarts numbering. */
  start: number
  end: number
  kind: 'addition' | 'deletion' | 'replacement'
  label: string
}

function range(side: string, first: number, last: number): string {
  return first === last ? `${side} line ${first}` : `${side} lines ${first}–${last}`
}

/** A whole-file hunk can contain many changes. Only count numbered rows we actually display. */
export function diffChanges(rows: readonly NumberedDiffLine[]): DiffChange[] {
  const changes: DiffChange[] = []
  let start = -1
  let end = -1
  let oldStart: number | null = null
  let newStart: number | null = null
  let oldEnd = 0
  let newEnd = 0
  const finish = (): void => {
    if (start < 0) return
    const removed = oldStart === null ? '' : range('old', oldStart, oldEnd)
    const added = newStart === null ? '' : range('new', newStart, newEnd)
    const kind = removed && added ? 'replacement' : removed ? 'deletion' : 'addition'
    changes.push({ start, end, kind, label: [kind, removed, added].filter(Boolean).join(', ') })
    start = -1
    oldStart = newStart = null
  }
  rows.forEach((row, index) => {
    if (row.kind === 'del' && row.oldLine !== null) {
      oldStart ??= row.oldLine
      oldEnd = row.oldLine
    } else if (row.kind === 'add' && row.newLine !== null) {
      newStart ??= row.newLine
      newEnd = row.newLine
    } else {
      // Git can insert "\ No newline at end of file" between the two sides of a replacement.
      if (!(row.kind === 'context' && row.position === null && row.text.startsWith('\\ '))) finish()
      return
    }
    if (start < 0) start = index
    end = index
  })
  finish()
  return changes
}

export interface ChangeBounds { top: number; bottom: number }
export interface DiffViewport { scrollTop: number; scrollHeight: number; clientHeight: number }
export interface ChangePosition { index: number; scrollTop: number; previous: number; next: number }

export const contextHeight = (height: number): number => Math.min(54, height / 4)

export function selectedChange(count: number, index: number, scrollTop: number): ChangePosition {
  return { index, scrollTop, previous: index === 0 ? count - 1 : index - 1, next: (index + 1) % count }
}

/** Several destinations can share one clamped scrollTop. A jump may generate a delayed scroll event or none at all. */
export function changeAtScroll(bounds: readonly ChangeBounds[], view: DiffViewport, previous: ChangePosition | null, resized: boolean): ChangePosition {
  const { scrollTop, scrollHeight, clientHeight } = view
  const count = bounds.length
  if (!count) return { index: -1, scrollTop, previous: -1, next: -1 }
  // With no visible edit, step from the gap so neither neighbor is skipped.
  const gap = (below: number): ChangePosition => ({
    index: -1, scrollTop, previous: below === 0 ? count - 1 : below - 1, next: below === count ? 0 : below,
  })
  const visible = (index: number): boolean => {
    const block = bounds[index]
    return !!block && block.top < scrollTop + clientHeight && block.bottom > scrollTop
  }
  if (!previous && !scrollTop) return gap(0)
  if (previous && !resized && previous.scrollTop === scrollTop) return previous
  if (previous && resized) {
    if (visible(previous.index)) return selectedChange(count, previous.index, scrollTop)
    if (previous.index < 0 && !scrollTop) return gap(0)
  }
  if (!scrollTop && visible(0)) return selectedChange(count, 0, scrollTop)
  if (scrollTop + clientHeight >= scrollHeight - 1 && visible(count - 1)) return selectedChange(count, count - 1, scrollTop)
  const anchor = scrollTop + contextHeight(clientHeight)
  // Find the first block that spans or follows the reading position. Compare only visible candidates.
  let low = 0
  let high = count
  while (low < high) {
    const mid = (low + high) >>> 1
    if (bounds[mid]!.bottom < anchor) low = mid + 1
    else high = mid
  }
  const before = visible(low - 1)
  const after = visible(low)
  if (!before && !after) return gap(low)
  const nearerBefore = before && (!after || anchor - bounds[low - 1]!.bottom < bounds[low]!.top - anchor)
  return selectedChange(count, nearerBefore ? low - 1 : low, scrollTop)
}

export interface ChangeMarker extends ChangeBounds { first: number; last: number }

/** Quantize to non-overlapping pointer targets. A dense group cycles through all its changes on repeated clicks. */
export function changeMarkers(bounds: readonly ChangeBounds[], { clientHeight, scrollHeight }: DiffViewport): ChangeMarker[] {
  if (!clientHeight || !scrollHeight) return []
  const slots = Math.max(1, Math.floor(clientHeight / 8))
  const slot = (y: number): number => Math.max(0, Math.min(slots - 1, Math.floor(y / scrollHeight * slots)))
  const markers: ChangeMarker[] = []
  bounds.forEach(({ top, bottom }, index) => {
    const start = slot(top)
    const finish = Math.max(start + 1, slot(bottom))
    const y = start * clientHeight / slots
    const end = finish * clientHeight / slots
    const last = markers.at(-1)
    if (last?.top === y) {
      last.last = index
      last.bottom = end
    } else {
      markers.push({ first: index, last: index, top: y, bottom: end })
    }
  })
  return markers
}

export function markerTarget({ first, last }: ChangeMarker, current: number): number {
  return current >= first && current < last ? current + 1 : first
}
