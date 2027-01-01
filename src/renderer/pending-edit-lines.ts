export interface EditLine {
  kind: 'Removed' | 'Added'
  number: number
  text: string
  ending: 'LF' | 'CRLF' | 'No newline'
}

function split(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

function line(kind: EditLine['kind'], index: number, value: string): EditLine {
  const ending = value.endsWith('\r\n') ? 'CRLF' : value.endsWith('\n') ? 'LF' : 'No newline'
  return { kind, number: index + 1, text: value.replace(/\r?\n$/, ''), ending }
}

/** Compare complete snapshots, including line endings. The input limit
 * bounds the longest-common-subsequence table to about 8 MiB. */
export function changedLines(before: string, after: string): EditLine[] {
  const a = split(before), b = split(after)
  const width = b.length + 1
  const lengths = new Uint16Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const index = i * width + j
      lengths[index] = a[i] === b[j] ? 1 + lengths[index + width + 1]!
        : Math.max(lengths[index + width]!, lengths[index + 1]!)
    }
  }
  const changes: EditLine[] = []
  let i = 0, j = 0
  while (i < a.length || j < b.length) {
    const index = i * width + j
    if (a[i] === b[j]) { i++; j++ }
    else if (j === b.length || (i < a.length && lengths[index + width]! >= lengths[index + 1]!)) {
      changes.push(line('Removed', i, a[i]!))
      i++
    } else {
      changes.push(line('Added', j, b[j]!))
      j++
    }
  }
  return changes
}
