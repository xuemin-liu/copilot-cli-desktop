/** One-based logical lines and zero-based UTF-16 offsets, as in a DOM Range. */
export interface SourcePoint { line: number; column: number }
export interface SourceSelection { start: SourcePoint; end: SourcePoint }
export interface FileQuote {
  target: { id: string; processId: number | null; lastSessionId: string | null }
  root: string
  path: string
  revision: string
  selection: SourceSelection
  excerpt: string
}

export function sourceLines(text: string): string[] {
  return text.replace(/\r\n?/g, '\n').split('\n')
}

export function selectedSource(lines: string[], { start, end }: SourceSelection): string {
  const valid = (p: SourcePoint) => p && Number.isInteger(p.line) && p.line >= 1 && p.line <= lines.length
    && Number.isInteger(p.column) && p.column >= 0 && p.column <= lines[p.line - 1]!.length
  if (!valid(start) || !valid(end) || start.line > end.line) return ''
  if (start.line === end.line) return lines[start.line - 1]!.slice(start.column, end.column)
  return [lines[start.line - 1]!.slice(start.column), ...lines.slice(start.line, end.line - 1),
    lines[end.line - 1]!.slice(0, end.column)].join('\n')
}
