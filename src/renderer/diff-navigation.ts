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
export interface ChangePosition { index: number; scrollTop: number }

export const contextHeight = (height: number): number => Math.min(54, height / 4)

/** Several destinations can share one clamped scrollTop. A jump may generate a delayed scroll event or none at all. */
export function changeAtScroll(bounds: readonly ChangeBounds[], view: DiffViewport, previous: ChangePosition | null, resized: boolean): number {
  const { scrollTop, scrollHeight, clientHeight } = view
  if (!bounds.length || (!previous && !scrollTop)) return -1
  if (previous && !resized && previous.scrollTop === scrollTop) return previous.index
  if (previous && resized) {
    const selected = bounds[previous.index]
    if (selected && selected.top < scrollTop + clientHeight && selected.bottom > scrollTop) return previous.index
    if (!selected && !scrollTop) return -1
  }
  if (!scrollTop) return 0
  if (scrollTop + clientHeight >= scrollHeight - 1) return bounds.length - 1
  const anchor = scrollTop + contextHeight(clientHeight)
  // Find the first block that spans or follows the reading position, then compare the preceding gap.
  let low = 0
  let high = bounds.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (bounds[mid]!.bottom < anchor) low = mid + 1
    else high = mid
  }
  return low > 0 && (low === bounds.length || anchor - bounds[low - 1]!.bottom < bounds[low]!.top - anchor) ? low - 1 : low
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
