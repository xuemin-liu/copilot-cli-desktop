import { createHash } from 'node:crypto'
import { MAX_RENDERED_LINES, type NumberedDiffLine } from './git-diff-lines.js'
import type { DiffNoteSide, GitDiffNote } from './git-diff-notes.js'
import { maskSecrets } from './git-prompt.js'

export const MAX_NOTE_QUOTE_CHARS = 600
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

/** Derived only from a complete, sanitized range. Never hash the raw value of a masked secret. */
export interface GitNoteFingerprint {
  length: number
  exact: string
  content: string
  changesOnly: boolean
  /** Masking or control removal can make unrelated lines identical. Never search for this text. */
  inPlaceOnly?: true
}

export type NoteLocation = 'outside' | 'changed' | 'ambiguous' | 'unavailable' | 'context' | 'missing'

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function withoutMarkers(text: string): string {
  return text.split('\n').map(line => line.slice(1)).join('\n')
}

function sanitized(text: string): string {
  return maskSecrets(text.replace(CONTROL_CHARS, '')).text
}

function fingerprint(text: string, length: number, inPlaceOnly = false): GitNoteFingerprint {
  return {
    length, exact: digest(text), content: digest(withoutMarkers(text)),
    changesOnly: !text.split('\n').some(line => !/^[+-]/.test(line)),
    ...(inPlaceOnly && { inPlaceOnly: true }),
  }
}

function completeQuote(note: GitDiffNote): boolean {
  return !!note.quote && note.quote.length < MAX_NOTE_QUOTE_CHARS &&
    note.quote.split('\n').length === note.endLine - note.startLine + 1
}

function identity(note: GitDiffNote): GitNoteFingerprint | undefined {
  if (note.redacted || !note.quote || note.anchor?.inPlaceOnly) return undefined
  const length = note.endLine - note.startLine + 1
  if (note.anchor) return note.anchor.length === length ? note.anchor : undefined
  // Version 1 notes may have been clipped, masked or collected across a gap in the hunks.
  if (!completeQuote(note) || note.quote.includes('[REDACTED')) return undefined
  return fingerprint(note.quote, length)
}

export function coversChangesOnly(note: GitDiffNote): boolean {
  return identity(note)?.changesOnly === true
}

export interface NoteRange {
  quote: string
  redacted: boolean
  anchor: GitNoteFingerprint | undefined
}

/** A numeric result is the only possible start. Null proves absence in the searched rows. */
type Match = number | null | 'ambiguous' | 'unavailable'

export class GitNoteRows {
  private readonly rows = { old: new Map<number, NumberedDiffLine>(), new: new Map<number, NumberedDiffLine>() }

  constructor(lines: readonly NumberedDiffLine[], private readonly redacted: ReadonlySet<string>, private readonly withheld: boolean) {
    for (const line of lines.slice(0, MAX_RENDERED_LINES)) {
      if (line.newLine !== null) this.rows.new.set(line.newLine, line)
      if (line.oldLine !== null) this.rows.old.set(line.oldLine, line)
    }
  }

  line(side: DiffNoteSide, number: number): NumberedDiffLine | undefined {
    const row = this.rows[side].get(number)
    // Shared context is always addressed as new, including in the CLI helper.
    return side === 'old' && row?.newLine !== null ? undefined : row
  }

  range(side: DiffNoteSide, start: number, end: number): NoteRange | null {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || end - start >= MAX_RENDERED_LINES) return null
    const lines: string[] = []
    let redacted = this.withheld
    for (let i = start; i <= end; i++) {
      const row = this.line(side, i)
      if (!row) return null
      if (this.redacted.has(side + ':' + i)) redacted = true
      lines.push(row.text)
    }
    if (redacted) return { quote: '', redacted: true, anchor: undefined }
    const raw = lines.join('\n')
    const text = sanitized(raw)
    return {
      quote: text.slice(0, MAX_NOTE_QUOTE_CHARS), redacted: false,
      anchor: text ? fingerprint(text, lines.length, raw !== text) : undefined,
    }
  }

  matches(note: GitDiffNote): boolean {
    const current = this.range(note.side, note.startLine, note.endLine)
    if (!current) return false
    if (note.redacted || current.redacted) return note.redacted && current.redacted
    // Older notes have only the bounded, sanitized quote. Require every line in place.
    if (!note.anchor) return completeQuote(note) && note.quote === current.quote
    return note.anchor.length === note.endLine - note.startLine + 1 &&
      note.anchor.inPlaceOnly === current.anchor?.inPlaceOnly && note.anchor.exact === current.anchor?.exact
  }

  /** Marker-free matches are only for explaining a change of status. They never authorize a move. */
  find(note: GitDiffNote, contentOnly = false): Match {
    const saved = identity(note)
    if (!saved) return 'ambiguous'
    const rows = this.rows[note.side]
    const first = note.quote.split('\n', 1)[0]!
    const prefix = contentOnly ? first.slice(1) : first
    let found: number | null = null
    // Bound repeated long-prefix probes on generated files. Lack of proof never permits relocation.
    let budget = 4 * 1024 * 1024
    for (const [start, row] of rows) {
      if (!(contentOnly ? row.text.slice(1) : row.text).startsWith(prefix)) continue
      const lines: string[] = []
      for (let i = start; i < start + saved.length; i++) {
        const current = contentOnly ? rows.get(i) : this.line(note.side, i)
        if (!current || this.redacted.has(note.side + ':' + i)) break
        budget -= current.text.length + 1
        if (budget < 0) return 'unavailable'
        lines.push(contentOnly ? current.text.slice(1) : current.text)
      }
      if (lines.length !== saved.length || digest(lines.join('\n')) !== (contentOnly ? saved.content : saved.exact)) continue
      if (found !== null) return 'ambiguous'
      found = start
    }
    return found
  }

  /** An incomplete quote may veto adding a duplicate, but can never identify a new anchor. */
  possibleOverlap(note: GitDiffNote, start: number, end: number): boolean {
    if (note.side !== 'new' || note.redacted || !note.quote) return false
    const length = note.endLine - note.startLine + 1
    const prefix = withoutMarkers(note.quote)
    const first = prefix.split('\n', 1)[0]!
    const clean = note.anchor?.inPlaceOnly || note.quote.includes('[REDACTED')
    const content = (line: string) => (clean ? sanitized(line) : line).slice(1)
    // Legacy ranges can span very large gaps. Only probe actual starts in rendered rows.
    for (const [i, row] of this.rows.new) {
      if (i > end) break
      if (i + length <= start) continue
      let text = content(row.text)
      if (!text.startsWith(first)) continue
      for (let j = i + 1; j < i + length && text.length < prefix.length; j++) {
        const next = this.line('new', j)
        if (!next) break
        text += '\n' + content(next.text)
      }
      // A complete short quote (especially a blank line) must not veto every longer line.
      if (text === prefix || (note.quote.length >= MAX_NOTE_QUOTE_CHARS && text.startsWith(prefix)) ||
        prefix.startsWith(text + '\n')) return true
    }
    return false
  }
}

/** A short diff contains all changed rows. It may omit any amount of unchanged context. */
export class GitNoteEvidence {
  constructor(readonly shown: GitNoteRows, readonly allChanges: boolean, readonly whole?: GitNoteRows) {}

  find(note: GitDiffNote): Match {
    if (this.allChanges && coversChangesOnly(note)) return this.shown.find(note)
    return this.whole ? this.whole.find(note) : 'unavailable'
  }

  unresolved(note: GitDiffNote, match: Match): NoteLocation {
    if (match === 'unavailable') return 'unavailable'
    if (match !== null) return 'ambiguous'
    if (!this.whole) return 'unavailable'
    const content = this.whole.find(note, true)
    if (content === 'unavailable') return 'unavailable'
    if (content !== null) return 'context'
    return this.whole.range(note.side, note.startLine, note.endLine) ? 'changed' : 'missing'
  }
}

interface InspectedRows {
  numberedLines: readonly NumberedDiffLine[]
  redactedKeys: ReadonlySet<string>
}

/** Both inspected reads must agree on every displayed row, including the context
 * where a conversation may be anchored and the redaction state of each side. */
export function agreesWithWhole(shown: InspectedRows, whole: InspectedRows): boolean {
  const selected = shown.numberedLines.filter(row => row.oldLine !== null || row.newLine !== null)
  const sameVisibility = (key: string) => shown.redactedKeys.has(key) === whole.redactedKeys.has(key)
  let index = 0
  for (const row of whole.numberedLines) {
    if (row.oldLine === null && row.newLine === null) continue
    const expected = selected[index]
    if (!expected || row.oldLine !== expected.oldLine || row.newLine !== expected.newLine) {
      if (row.kind !== 'context') return false
      continue
    }
    if (row.text !== expected.text ||
      (row.oldLine !== null && !sameVisibility('old:' + row.oldLine)) ||
      (row.newLine !== null && !sameVisibility('new:' + row.newLine))) return false
    index++
  }
  return index === selected.length
}
