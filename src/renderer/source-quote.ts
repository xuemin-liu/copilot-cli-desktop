import type { SourcePoint, SourceSelection } from '../main/source-selection.js'

/** A DOM Range is already ordered, even for a backward drag. Count text within one row only.
 * The gutter is empty, blank rows have a BR, and soft wraps have no DOM representation. */
export function sourceSelection(body: HTMLElement | null): SourceSelection | null {
  const rows = body?.querySelector('.file-source-rows')
  const selection = window.getSelection()
  if (!rows || selection?.rangeCount !== 1 || selection.isCollapsed) return null
  const range = selection.getRangeAt(0)
  const point = (node: Node, offset: number, end: boolean): SourcePoint | null => {
    if (!rows.contains(node)) return null
    const atBoundary = node === rows
    const row = atBoundary ? rows.children[offset - (end ? 1 : 0)]
      : (node instanceof Element ? node : node.parentElement)?.closest('.file-line')
    const line = Number(row?.querySelector('.file-ln')?.getAttribute('data-line'))
    if (!row || !line) return null
    if (atBoundary) return { line, column: end ? row.textContent.length : 0 }
    const prefix = document.createRange()
    prefix.setStart(row, 0)
    prefix.setEnd(node, offset)
    return { line, column: prefix.toString().length }
  }
  const start = point(range.startContainer, range.startOffset, false)
  const end = point(range.endContainer, range.endOffset, true)
  return start && end && (start.line < end.line || start.column < end.column) ? { start, end } : null
}
