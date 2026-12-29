import { diffArgs, WHOLE_FILE_CONTEXT } from './git-commands.js'
import { MAX_RENDERED_LINES, numberHunkLine, parseDiffHunk, type DiffHunk, type NumberedDiffLine } from './git-diff-lines.js'
import { looksSensitivePath } from './git-prompt.js'
import { gitSucceeded, type GitRunner } from './git-runner.js'
import type { GitDiffView, GitEntryView, GitNotesDiff, GitNotesWithheldReason } from './git-types.js'

const MAX_INSPECTION_BYTES = 8 * 1024 * 1024
const MAX_LINE_BYTES = 512 * 1024

class InspectionFailure extends Error {
  constructor(readonly reason: GitNotesWithheldReason) { super(reason) }
}

function mismatch(): never { throw new InspectionFailure('snapshot-mismatch') }
function tooLarge(): never { throw new InspectionFailure('whole-file-truncated') }

/** Use the display's coordinates, but never recover from malformed or missing rows when verifying a snapshot. */
class DiffReader {
  private hunk: DiffHunk | null = null
  private oldSeen = false
  private newSeen = false
  private canMarkEnd = false
  order = -1

  constructor(private readonly whole: boolean) {}

  read(text: string): NumberedDiffLine | null {
    if (++this.order >= WHOLE_FILE_CONTEXT - 1 || Buffer.byteLength(text) > MAX_LINE_BYTES) tooLarge()
    if (this.canMarkEnd && text === '\\ No newline at end of file') {
      this.canMarkEnd = false
      return null
    }
    if (/^(?:diff --(?:cc|combined) |@{3,} )/.test(text)) throw new InspectionFailure('combined-diff')
    const hunk = this.hunk
    if (hunk && (hunk.oldLeft || hunk.newLeft)) {
      // diff.suppressBlankEmpty omits the single space on an empty context row.
      if (text.startsWith('+')) {
        if (!hunk.newLeft) mismatch()
      } else if (text.startsWith('-')) {
        if (!hunk.oldLeft) mismatch()
      } else if ((text !== '' && !text.startsWith(' ')) || !hunk.oldLeft || !hunk.newLeft) mismatch()
      this.canMarkEnd = true
      return numberHunkLine(hunk, text)
    }
    this.canMarkEnd = false
    if (text.startsWith('@@')) {
      const next = parseDiffHunk(text)
      if (!next || !Object.values(next).every(Number.isSafeInteger) || (!next.oldLeft && !next.newLeft)) mismatch()
      if (this.whole) {
        // The scan limit is smaller than Git's context argument. A complete side has just
        // one contiguous range. --no-renames can give us a deletion and an addition in either order.
        if (hunk) mismatch()
        // A copy and its modified source can both contribute new lines. A side and line alone cannot identify the file.
        if ((next.oldLeft && this.oldSeen) || (next.newLeft && this.newSeen)) throw new InspectionFailure('ambiguous-lines')
        if (next.oldNext !== (next.oldLeft ? 1 : 0) || next.newNext !== (next.newLeft ? 1 : 0)) tooLarge()
        this.oldSeen ||= next.oldLeft > 0
        this.newSeen ||= next.newLeft > 0
      }
      this.hunk = next
      return null
    }
    if (text.startsWith('diff --git ')) this.hunk = null
    // Attributes can make one half of a rename binary. Compare its marker exactly like the other headers.
    else if (hunk || !/^(?:index |--- |\+\+\+ |(?:old|new|new file|deleted file) mode |Binary files .+ differ$)/.test(text)) mismatch()
    return { text, kind: 'meta', oldLine: null, newLine: null, position: null }
  }

  finish(): void {
    if (this.hunk?.oldLeft || this.hunk?.newLeft) mismatch()
  }
}

/** Compare every selected row, including changes past the renderer limit. Omit only hunk
 * headers (which necessarily differ) and Git's unnumbered final-newline markers. */
function* selectedRows(text: string) {
  const reader = new DiffReader(false)
  for (let start = 0; start < text.length;) {
    const end = text.indexOf('\n', start)
    const line = end === -1 ? text.slice(start) : text.slice(start, end)
    const row = reader.read(line.endsWith('\r') ? line.slice(0, -1) : line)
    if (row) yield { row, order: reader.order }
    if (end === -1) break
    start = end + 1
  }
  reader.finish()
  return undefined
}

class PrivateKeyStream {
  private inside = false
  private readonly begin = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g
  private readonly end = /-----END [A-Z ]*PRIVATE KEY-----/g

  read(text: string): boolean {
    if (!text.includes('-----')) return this.inside
    let redact = this.inside
    // A line can end one block and begin another. A missing END protects the rest of this side.
    let offset = 0
    while (offset < text.length) {
      const marker = this.inside ? this.end : this.begin
      marker.lastIndex = offset
      if (!marker.test(text)) break
      offset = marker.lastIndex
      this.inside = !this.inside
      redact ||= this.inside
    }
    return redact
  }
}

/** Keep at most the selected diff, one pending line and the rendered redactions. */
class NotesInspection {
  private readonly reader = new DiffReader(true)
  private readonly oldKeys = new PrivateKeyStream()
  private readonly newKeys = new PrivateKeyStream()
  private readonly redacted: string[] = []
  private readonly selected: ReturnType<typeof selectedRows> | undefined
  private pending = ''
  private bytes = 0
  private expected: { row: NumberedDiffLine; order: number } | undefined

  constructor(changes?: string) {
    if (changes !== undefined) {
      this.selected = selectedRows(changes)
      this.expected = this.selected.next().value
    }
  }

  private line(text: string): void {
    const row = this.reader.read(text)
    if (!row) return
    const { oldLine, newLine } = row
    // Both streams must advance even if the first one redacts shared context.
    const oldSecret = oldLine !== null && this.oldKeys.read(text.slice(1))
    const newSecret = newLine !== null && this.newKeys.read(text.slice(1))
    let order = this.reader.order
    if (this.selected) {
      const expected = this.expected
      const aligned = expected && expected.row.oldLine === oldLine && expected.row.newLine === newLine
      if (!aligned && row.kind === 'context') return
      if (!aligned || expected.row.text !== text) mismatch()
      order = expected.order
      this.expected = this.selected.next().value
    }
    if (order < MAX_RENDERED_LINES && (oldSecret || newSecret)) {
      if (oldLine !== null) this.redacted.push('old:' + oldLine)
      if (newLine !== null) this.redacted.push('new:' + newLine)
    }
  }

  write(chunk: string): void {
    this.bytes += Buffer.byteLength(chunk)
    if (this.bytes > MAX_INSPECTION_BYTES) tooLarge()
    let start = 0
    for (let end = chunk.indexOf('\n'); end >= 0; end = chunk.indexOf('\n', start)) {
      const line = this.pending + chunk.slice(start, end)
      this.pending = ''
      this.line(line.endsWith('\r') ? line.slice(0, -1) : line)
      start = end + 1
    }
    this.pending += chunk.slice(start)
    if (this.pending.length > MAX_LINE_BYTES + 1) tooLarge()
  }

  finish(): string[] {
    if (this.pending) this.line(this.pending)
    this.reader.finish()
    if (this.expected || !this.bytes) mismatch()
    return this.redacted
  }
}

interface InspectionSource {
  entry: Pick<GitEntryView, 'kind' | 'originalPath'>
  runner: Pick<GitRunner, 'run'>
  root: string
  signal: AbortSignal
  /** Reads the whole file with its changes, where that is not the one of the working tree or the index. */
  wholeArgs?: string[]
}

export async function inspectNotesDiff(
  view: GitDiffView, { entry, runner, root, signal, wholeArgs }: InspectionSource, staged: boolean, wholeFile: boolean,
): Promise<GitNotesDiff> {
  const withhold = (withheldReason: GitNotesWithheldReason | null): GitNotesDiff => ({ ...view, withheldReason, redactedKeys: [] })
  if (looksSensitivePath(view.path) || (entry.originalPath && looksSensitivePath(entry.originalPath))) return withhold('sensitive-path')
  if (entry.kind === 'unmerged' || /^(?:diff --(?:cc|combined) |@{3,} )/m.test(view.text)) return withhold('combined-diff')
  if (view.kind !== 'text') return withhold(null)
  if (view.truncated) return withhold(wholeFile && entry.kind !== 'untracked' ? 'whole-file-truncated' : 'diff-truncated')

  try {
    const complete = wholeFile || entry.kind === 'untracked'
    const scan = new NotesInspection(complete ? undefined : view.text)
    if (complete) {
      scan.write(view.text)
    } else {
      const stop = new AbortController()
      const result = await runner.run({
        cwd: root, args: wholeArgs ?? diffArgs({ path: view.path, alsoPath: entry.originalPath, staged, wholeFile: true }),
        signal: AbortSignal.any([signal, stop.signal]), captureStdout: false, maxStdoutBytes: MAX_INSPECTION_BYTES,
        onOutput(stream, text) {
          if (stream !== 'stdout' || stop.signal.aborted) return
          // GitRunner isolates listener errors. Record failures here even if Git already exited successfully.
          try { scan.write(text) } catch (error) { stop.abort(error) }
        },
      })
      if (signal.aborted) throw new Error('Cancelled')
      if (stop.signal.aborted) throw stop.signal.reason
      if (result.stdoutTruncated) tooLarge()
      if (!gitSucceeded(result)) return withhold('unavailable')
    }
    return { ...view, withheldReason: null, redactedKeys: scan.finish() }
  } catch (error) {
    if (signal.aborted) throw error
    return withhold(error instanceof InspectionFailure ? error.reason : 'unavailable')
  }
}
