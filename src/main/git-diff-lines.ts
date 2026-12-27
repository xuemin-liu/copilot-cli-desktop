import type { GitDiffView } from './git-types.js'

/** Compare the exact view shown to the person, even if Git reused its entry ID. */
export function diffFingerprintText(diff: GitDiffView): string {
  return `${diff.kind}\0${diff.truncated ? '1' : '0'}\0${diff.text}`
}

export const MAX_RENDERED_LINES = 4_000

export type DiffLineKind = 'meta' | 'hunk' | 'add' | 'del' | 'context'

/** Classify one line of a unified diff for colouring. */
export function diffLineKind(line: string): DiffLineKind {
  if (line.startsWith('@@')) return 'hunk'
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git') || line.startsWith('index ') || line.startsWith('new file') || line.startsWith('deleted file') || line.startsWith('similarity ') || line.startsWith('rename ') || line.startsWith('old mode') || line.startsWith('new mode')) return 'meta'
  if (line.startsWith('+')) return 'add'
  if (line.startsWith('-')) return 'del'
  return 'context'
}

export interface NumberedDiffLine {
  text: string
  kind: DiffLineKind
  /** Line number in the old file (deleted and context lines), or null. */
  oldLine: number | null
  /** Line number in the new file (added and context lines), or null. */
  newLine: number | null
  /** Where the line sits in the new file, the same however much context the diff carries: its new line number, or for a
   * deleted line, half a line before the new line that follows it. Null for lines without a number. */
  position: number | null
}

/** Give each diff line its file line numbers from the hunk headers. Inside a hunk, a line is content classified by its
 * first character for as long as the header's counts say the hunk continues (so `+++i;` is an added line, not a file
 * header); `\ No newline at end of file` markers carry no number. Headers, metadata and lines outside any hunk carry
 * none either. */
export function numberDiffLines(lines: readonly string[]): NumberedDiffLine[] {
  let oldNext = 0
  let newNext = 0
  let oldLeft = 0
  let newLeft = 0
  return lines.map(text => {
    if (oldLeft === 0 && newLeft === 0) {
      const kind = diffLineKind(text)
      if (kind === 'hunk') {
        const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text)
        if (header) {
          oldNext = Number(header[1]); oldLeft = header[2] === undefined ? 1 : Number(header[2])
          newNext = Number(header[3]); newLeft = header[4] === undefined ? 1 : Number(header[4])
        }
      }
      return { text, kind, oldLine: null, newLine: null, position: null }
    }
    if (text.startsWith('\\')) return { text, kind: 'context', oldLine: null, newLine: null, position: null }
    if (text.startsWith('+') && newLeft > 0) { newLeft -= 1; return { text, kind: 'add', oldLine: null, newLine: newNext, position: newNext++ } }
    if (text.startsWith('-') && oldLeft > 0) { oldLeft -= 1; return { text, kind: 'del', oldLine: oldNext++, newLine: null, position: newNext - 0.5 } }
    oldLeft = Math.max(0, oldLeft - 1)
    newLeft = Math.max(0, newLeft - 1)
    return { text, kind: 'context', oldLine: oldNext++, newLine: newNext, position: newNext++ }
  })
}

/** The added and deleted lines of a diff with their line numbers, as one string: equal for two diffs of the same change
 * whatever context they carry, so switching to the whole file does not look like the change moved. */
export function diffChangeSignature(text: string): string {
  return numberDiffLines(text.replace(/\r\n/g, '\n').split('\n'))
    .filter(line => line.kind === 'add' || line.kind === 'del')
    .map(line => `${line.oldLine ?? ''}:${line.newLine ?? ''}:${line.text}`)
    .join('\n')
}

const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g

function markStreamKeyLines(stream: Array<{ key: string; content: string; pairedKey?: string }>, target: Set<string>): void {
  if (stream.length === 0) return
  const joined = stream.map(entry => entry.content).join('\n')
  let line = 0
  let at = joined.indexOf('\n')
  const lineOf = (offset: number): number => {
    while (at !== -1 && at < offset) {
      line++
      at = joined.indexOf('\n', at + 1)
    }
    return line
  }
  for (const match of joined.matchAll(PRIVATE_KEY_BLOCK)) {
    const start = lineOf(match.index ?? 0)
    const end = lineOf((match.index ?? 0) + Math.max(0, match[0].length - 1))
    for (let index = start; index <= end && index < stream.length; index++) {
      const item = stream[index]!
      target.add(item.key)
      if (item.pairedKey) target.add(item.pairedKey)
    }
  }
}

/**
 * Independently classify the old-file stream (context + deleted lines) and new-file stream (context + added lines) for
 * multiline private-key blocks, returning `old:<line>` and `new:<line>` keys. Classifying each side independently ensures
 * a replaced key (shared BEGIN, `-END` before `+new payload`/`+END`) redacts both sides completely, and projecting by
 * `(side, line)` aligns whole-file classification with hunk diffs.
 */
export function classifyPrivateKeyLines(diffText: string): Set<string> {
  const lines = numberDiffLines(diffText.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n'))
  const oldStream: Array<{ key: string; content: string; pairedKey?: string }> = []
  const newStream: Array<{ key: string; content: string; pairedKey?: string }> = []
  for (const line of lines) {
    if (line.oldLine !== null) {
      oldStream.push({
        key: `old:${line.oldLine}`,
        content: line.text.slice(1),
        ...(line.newLine !== null ? { pairedKey: `new:${line.newLine}` } : {}),
      })
    }
    if (line.newLine !== null) {
      newStream.push({
        key: `new:${line.newLine}`,
        content: line.text.slice(1),
        ...(line.oldLine !== null ? { pairedKey: `old:${line.oldLine}` } : {}),
      })
    }
  }
  const redacted = new Set<string>()
  markStreamKeyLines(oldStream, redacted)
  markStreamKeyLines(newStream, redacted)
  return redacted
}
