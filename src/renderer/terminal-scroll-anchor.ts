import type { IBuffer, IBufferCell, IBufferLine, IMarker, Terminal } from '@xterm/xterm'

/**
 * Keeps a scrolled-up terminal on the text the person was reading.
 *
 * Some CLIs (Codex on every resize) clear the history with `CSI 3 J` and print the conversation again. xterm then puts
 * the view on line 0, but still treats the person as scrolled up, so the new output does not carry the view along and it
 * ends at the top. A resize alone can also shift the view to other text. This reacts to the output, not to the CLI.
 */

/**
 * How long the output must rest before a reprint counts as finished, when it never reaches the old amount of text.
 * Measured for a 400-line conversation on Windows and in WSL: at most 64 ms between two chunks, 91 ms for all of it.
 */
export const REPRINT_QUIET_MS = 400
/** The longest a cleared history is waited for, counted from the last clear. */
export const REPRINT_LIMIT_MS = 5000
/** `CSI 2 J` and the `CSI 3 J` after it can arrive in two chunks. */
const ERASED_SCREEN_MS = 1000
/** Enough text to tell a place apart, short enough that one changed row below does not lose it. */
const KEY_LENGTH = 80
/** Of the time spent, at most one part in this many plus one goes to searching a long history. */
const SCAN_REST = 4

/** A place in the text, independent of wrapping, padding, gutters and rules: only letters and digits count. */
export interface ScrollAnchor {
  /** The old view, row by row: the text from that row on, and how much text there is from its start to the end. */
  keys: { row: number; text: string; after: number }[]
  /** All text there was. */
  total: number
  /** From the start of the history through the first key, so later output need not match. */
  prefix: string
  /** A pattern that repeats through the whole history, including the initial gap before the first letter or digit. */
  period: { length: number; leadingRows: number } | null
}

const letters = (row: string): string => row.replace(/[^\p{L}\p{N}]+/gu, '')

/** `rows`: the whole history, a string per row. `top`: the first row of the view, `height` rows tall. */
export function scrollAnchor(rows: readonly string[], top: number, height: number): ScrollAnchor {
  const texts = rows.map(letters)
  let total = 0
  const starts = texts.map(text => { const start = total; total += text.length; return start })
  const keys: ScrollAnchor['keys'] = []
  for (let row = top; row < Math.min(top + height, texts.length); row += 1) {
    if (!texts[row]) continue
    let text = ''
    for (let next = row; next < texts.length && text.length < KEY_LENGTH; next += 1) text += texts[next]
    keys.push({ row: row - top, text: text.slice(0, KEY_LENGTH), after: total - starts[row]! })
  }
  // Join just this part. Slicing a joined history can keep all the text below the view alive too.
  const first = keys[0]
  const prefix = first ? texts.slice(0, top + first.row).join('') + first.text : ''
  return { keys, total, prefix, period: repeatingPeriod(texts, prefix) }
}

// Check the whole history only if the prefix already repeats. A distinct prompt can still be coming.
function repeatingPeriod(texts: readonly string[], prefix: string): ScrollAnchor['period'] {
  if (prefix.length <= KEY_LENGTH) return null
  const length = prefix.indexOf(prefix.slice(0, KEY_LENGTH), 1)
  if (length <= 0 || !prefix.startsWith(prefix.slice(length))) return null
  const all = texts.join('')
  // A block repeated only at the end must not turn the entire intervening history into a period.
  if (all.length < 2 * length || !all.startsWith(all.slice(length))) return null
  return { length, leadingRows: texts.findIndex(Boolean) }
}

/** A full, unique sample is needed to tell a shifted history from another copy of a repeated block. */
function uniqueStart(text: string, within: string): number {
  if (text.length < KEY_LENGTH) return -1
  const sample = text.slice(0, KEY_LENGTH)
  const at = within.indexOf(sample)
  return at >= 0 && within.indexOf(sample, at + 1) < 0 ? at : -1
}

function alignedStart(text: string, texts: readonly string[], { keys, prefix, total, period }: ScrollAnchor, placed: boolean): number | null {
  const first = keys[0]
  if (!first) return null
  const start = total - first.after
  // A whole period scrolling off can bring the same prefix back. Only a unique alignment may move a placed copy.
  if (text.length >= total && text.startsWith(prefix)) {
    // The leading sample may repeat even when the full prefix includes distinct text between copies.
    if (!placed || (!period && text.indexOf(prefix, 1) < 0)) return start
  }
  if (!placed && period && text.length >= total - period.length && text.length >= KEY_LENGTH) {
    const shift = prefix.indexOf(text.slice(0, KEY_LENGTH), total - text.length)
    // A split final line can shorten the text without shifting the start. A new leading blank row, however,
    // can be the last row of a period whose letters and digits have all scrolled off.
    const partial = shift < period.length || (shift === period.length && texts.findIndex(Boolean) > period.leadingRows)
    if (shift > 0 && partial && shift <= start && text.startsWith(prefix.slice(shift))) return start - shift
  }
  // A full scrollback can drop the oldest rows or, on widening, show older ones again.
  // Require all the text from the later start through the reader's first key to match.
  const dropped = uniqueStart(text, prefix)
  // A reprint can also show an older copy that was already missing from the saved prefix.
  if (dropped > 0 && dropped <= start && text.startsWith(prefix.slice(dropped)) && uniqueStart(text, text) === 0) {
    return start - dropped
  }
  // A unique start also identifies a reprint with a shorter prompt at the same width.
  const added = uniqueStart(prefix, text)
  if (added >= 0 && text.startsWith(prefix, added)) return start + added

  // An edit above a repeated run can change both starts. Straddle the first copy with a full key
  // and require a unique match there and an exact match all the way to the reader's copy.
  const firstCopy = prefix.indexOf(first.text)
  const boundary = firstCopy - Math.floor(KEY_LENGTH / 2)
  if (firstCopy < start && boundary >= 0) {
    const context = prefix.slice(boundary)
    const match = uniqueStart(context, text)
    if (match >= 0 && text.startsWith(context, match)) return match + start - boundary
  }
  return null
}

/** The row to put at the top of the view, or null when the text is not there. `total`: all text there is now. */
export function findScrollAnchor(rows: readonly string[], anchor: ScrollAnchor, placed = false): { row: number | null; total: number; verified: boolean } {
  const texts = rows.map(letters)
  const text = texts.join('')
  const aligned = alignedStart(text, texts, anchor, placed)
  for (const key of anchor.keys) {
    let found = aligned
    if (found === null) {
      // Without a reliable start, take the copy about as far from the end as before.
      const expected = Math.max(0, text.length - key.after)
      const before = text.lastIndexOf(key.text, expected)
      const after = text.indexOf(key.text, expected)
      if (before < 0 && after < 0) continue
      found = before < 0 || (after >= 0 && after - expected < expected - before) ? after : before
    }
    let row = 0
    for (let end = 0; row < texts.length; row += 1) {
      end += texts[row]!.length
      if (end > found) break
    }
    // A key that occurs once so far can have a second copy in a later chunk.
    return { row: Math.max(0, row - key.row), total: text.length, verified: aligned !== null }
  }
  return { row: null, total: text.length, verified: false }
}

/** The last cell before a wrapped double-width character can be empty. A real space still counts. */
function wrapWidth(buffer: IBuffer, row: number, cell: IBufferCell): number {
  const line = buffer.getLine(row)!
  const end = line.getCell(line.length - 1, cell)
  const pad = end?.getWidth() === 1 && !end.getCode() && buffer.getLine(row + 1)?.getCell(0, cell)?.getWidth() === 2
  return line.length - (pad ? 1 : 0)
}

function cellOffset(buffer: IBuffer, first: number, row: number): number {
  const cell = buffer.getNullCell()
  let offset = 0
  for (let i = first; i < row; i += 1) offset += wrapWidth(buffer, i, cell)
  return offset
}

function rowAtOffset(buffer: IBuffer, first: number, offset: number): number {
  let row = first
  const cell = buffer.getNullCell()
  while (offset > 0 && buffer.getLine(row + 1)?.isWrapped) {
    const used = wrapWidth(buffer, row, cell)
    if (offset < used) break
    offset -= used
    row += 1
  }
  return row
}

function lastWidth(line: IBufferLine, cell: IBufferCell): number {
  let width = line.length
  while (width > 0) {
    const last = line.getCell(width - 1, cell)
    if (last?.getCode() || last?.getWidth() === 0) break
    width -= 1
  }
  return width
}

function lineCells(buffer: IBuffer, first: number, end = buffer.length): number {
  let last = first
  while (last + 1 < end && buffer.getLine(last + 1)?.isWrapped) last += 1
  return cellOffset(buffer, first, last) + lastWidth(buffer.getLine(last)!, buffer.getNullCell())
}

/** Count rows without translating the line. Only inspect glyph widths at possible new wrap points. */
function narrowedRows(buffer: IBuffer, first: number, last: number, cols: number, cell: IBufferCell): number {
  let rows = 1
  let remaining = cols
  for (let row = first; row <= last; row += 1) {
    const line = buffer.getLine(row)!
    const width = row === last ? lastWidth(line, cell) : wrapWidth(buffer, row, cell)
    while (remaining < width) {
      if (remaining && line.getCell(remaining - 1, cell)?.getWidth() === 2) remaining -= 1
      rows += 1
      remaining += cols
    }
    remaining -= width
  }
  return Math.max(rows, last - first + 1)
}

/**
 * On overflow xterm 6 reports inserts for retained rows but trims markers for *all* the inserts.
 * Count logical lines back from the bottom instead. An insertion straddling row zero can overwrite
 * the last few wrap flags in the circular buffer, so measure that short suffix in physical rows.
 */
function beforeNarrowing(terminal: Terminal, first: number, offset: number, cols: number, rows: number) {
  const buffer = terminal.buffer.active
  const cursor = buffer.baseY + buffer.cursorY
  const tail = Math.min(buffer.length - cursor - 1, Math.max(0, rows - buffer.cursorY - 1))
  const end = cursor + 1 + tail
  if (first < 0 || first >= end) return null

  // At worst one insertion, for a logical line at or before the reader, crosses the start.
  // Each new row fits at least cols - 1 cells, even with wide glyphs.
  let longest = 1
  for (let i = 0, length = 0; i < buffer.length; i += 1) {
    if (i > first && !buffer.getLine(i)?.isWrapped) break
    length = buffer.getLine(i)?.isWrapped ? length + 1 : 1
    longest = Math.max(longest, length)
  }
  const bound = Math.ceil(longest * terminal.cols / (cols - 1)) - longest
  const capacity = (terminal.options.scrollback ?? 1000) + rows
  const blanks = cursor < buffer.length - 1 ? Math.max(0, rows - terminal.rows) : 0
  const room = Math.max(0, capacity - end - blanks)
  const cell = buffer.getNullCell()
  let suffix = 0
  let start = end
  let physical: number | null = null
  while (start > first && (start > cursor || suffix < bound)) {
    const last = start - 1
    let row = last
    while (row > first && buffer.getLine(row)?.isWrapped) row -= 1
    // xterm works upwards. Newly inserted rows below the original cursor may already have moved it.
    const inserted = suffix - (end - last - 1)
    const current = cursor + Math.min(inserted, room)
    const fixed = !terminal.options.reflowCursorLine && row <= current && current <= last
    // Keep the reader's own line out of the suffix. Its leading rows may be clipped.
    if (row === first && !fixed) break
    if (row === first) {
      // The cursor can move up between resizes. A shorter screen then drops rows below it.
      physical = Math.min(last, rowAtOffset(buffer, first, offset)) - first
    }
    suffix += fixed ? last - row + 1 : narrowedRows(buffer, row, last, cols, cell)
    start = row
  }
  let lines = 0
  for (let i = first; i < start; i += 1) if (i === first || !buffer.getLine(i)?.isWrapped) lines += 1
  return { suffix, lines, tail, capacity, physical, cells: offset > 0 ? lineCells(buffer, first) : 0 }
}

function afterNarrowing(buffer: IBuffer, prior: NonNullable<ReturnType<typeof beforeNarrowing>>, offset: number) {
  const added = buffer.length - buffer.baseY - buffer.cursorY - 1 - prior.tail
  const end = buffer.length - added - prior.suffix
  let first = end
  for (let lines = prior.lines; lines > 0 && first >= 0; lines -= 1) {
    first -= 1
    while (first > 0 && buffer.getLine(first)?.isWrapped) first -= 1
  }
  if (prior.physical !== null) {
    // xterm truncates the cursor line in place, even without overflow.
    offset = cellOffset(buffer, Math.max(0, first), Math.min(buffer.length - 1, first + prior.physical))
  } else if (first < 0) {
    offset = 0
  } else if (first === 0 && offset && buffer.getLine(0)?.isWrapped) {
    // The start of the line may be gone while the reader's continuation is still present.
    offset = Math.max(0, offset - Math.max(0, prior.cells - lineCells(buffer, 0, end)))
  }
  return { first: Math.max(0, first), offset }
}

export interface ScrollAnchorEnvironment {
  /** Receives the person's gestures. */
  target: EventTarget | undefined
  requestFrame: (callback: () => void) => number
  cancelFrame: (id: number) => void
  now: () => number
}

const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn'])
const ZOOM_KEYS = new Set(['=', '+', '-', '_', '0'])

export function installScrollAnchor(terminal: Terminal, environment: Partial<ScrollAnchorEnvironment> = {}): { dispose: () => void; reset: () => void } {
  const { target = terminal.element, requestFrame = callback => requestAnimationFrame(callback),
    cancelFrame = id => cancelAnimationFrame(id), now = () => performance.now() } = environment
  /** The place to return to once a cleared history is printed again. */
  let anchor: ScrollAnchor | null = null
  let quietTimer: ReturnType<typeof setTimeout> | undefined
  let limitTimer: ReturnType<typeof setTimeout> | undefined
  let scanFrame: number | null = null
  let nextScan = 0
  /** Leave this tentative copy to xterm until a better match arrives or the reprint settles. */
  let placed = false
  /** The last screen as it was before `CSI 2 J` blanked it, for a `CSI 3 J` that follows. */
  let erasedScreen: string[] | null = null
  let erasedTimer: ReturnType<typeof setTimeout> | undefined
  /** The line at the top of the view across a resize, and how far into that (wrapped) line the view starts. */
  let held: { marker: IMarker; offset: number; frame: number } | null = null
  /** xterm still thinks the person is scrolled up, and only a real scroll tells it otherwise: wait for a history. */
  let followNext = false

  const normal = (): boolean => terminal.buffer.active.type === 'normal'
  const rowText = (row: number): string => terminal.buffer.active.getLine(row)?.translateToString(true) ?? ''
  const screen = (): string[] => Array.from({ length: terminal.rows }, (_, row) => rowText(terminal.buffer.active.baseY + row))
  const history = (): string[] => Array.from({ length: terminal.buffer.active.length }, (_, row) => rowText(row))

  /**
   * xterm's browser scroll adds a relative distance to the scroll bar's pixel position, which can be out of step with
   * the buffer (after a height change it is). A second call then starts from a position that is right.
   */
  const scrollTo = (row: number): void => {
    for (let attempt = 0; attempt < 2 && terminal.buffer.active.viewportY !== row; attempt += 1) terminal.scrollToLine(row)
  }

  const releaseHeld = (): void => {
    if (!held) return
    cancelFrame(held.frame)
    held.marker.dispose()
    held = null
  }
  const heldRow = (): number | null => held && held.marker.line >= 0 && normal()
    ? rowAtOffset(terminal.buffer.active, held.marker.line, held.offset)
    : null
  const topRow = (): number => heldRow() ?? terminal.buffer.active.viewportY
  const scrolledUp = (): boolean => normal() && topRow() < terminal.buffer.active.baseY

  const forgetErasedScreen = (): void => {
    clearTimeout(erasedTimer)
    erasedScreen = null
  }
  const endSearch = (): void => {
    anchor = null
    placed = false
    clearTimeout(quietTimer)
    clearTimeout(limitTimer)
    if (scanFrame !== null) cancelFrame(scanFrame)
    scanFrame = null
  }
  const follow = (): void => {
    const { baseY } = terminal.buffer.active
    followNext = baseY === 0
    if (baseY > 0) scrollTo(baseY)
  }

  /** Moves the view to the text if it is there. A view at the very end would start to follow, so stay just above it. */
  const search = (last: boolean): boolean => {
    if (!anchor) return true
    const started = now()
    const { row, total, verified } = findScrollAnchor(history(), anchor, placed)
    const { baseY } = terminal.buffer.active
    // Filling the buffer alone says nothing about whether the reader's copy has arrived.
    const full = baseY >= (terminal.options.scrollback ?? 1000)
    const caughtUp = total >= anchor.total
    const canHold = row !== null && row < baseY && (caughtUp || (full && verified))
    if (row !== null && (!placed || verified)) {
      scrollTo(Math.min(row, last ? baseY : baseY - 1))
      placed = canHold
    }
    const ended = now()
    nextScan = ended + (ended - started) * SCAN_REST
    // Even an aligned block can be an older copy that was already gone when we took the anchor.
    // Keep looking until the old amount of text returns or the reprint settles.
    if (canHold && verified && caughtUp) endSearch()
    // If streaming has since evicted every key, keep the oldest text instead of following live output.
    return row !== null || placed
  }
  const scan = (): void => {
    scanFrame = null
    if (!anchor) return
    if (now() < nextScan) scanFrame = requestFrame(scan)
    else search(false)
  }
  const settle = (): void => {
    const wanted = anchor
    if (!wanted) return
    const { baseY } = terminal.buffer.active
    if (!normal()) { endSearch(); return }
    if (baseY > 0 && search(true)) { endSearch(); return }
    endSearch()
    // Old messages the CLI no longer prints were above what is left; anything else is new content.
    if (baseY > 0 && findScrollAnchor(history(), wanted).total < (wanted.keys[0]?.after ?? 0)) scrollTo(0)
    else follow()
  }

  /** The person took over, or the terminal belongs to something else now. */
  const release = (): void => {
    if (anchor && normal() && terminal.buffer.active.baseY === 0) followNext = true
    endSearch()
    releaseHeld()
    forgetErasedScreen()
  }

  const erase = terminal.parser.registerCsiHandler({ final: 'J' }, params => {
    const mode = typeof params[0] === 'number' ? params[0] : 0
    const buffer = terminal.buffer.active
    if (!normal()) return false
    if (mode === 3) {
      if (!anchor && scrolledUp()) {
        const rows = history()
        // Only while the screen is still blank: anything printed since is what is there now.
        if (erasedScreen && !screen().some(letters)) rows.splice(buffer.baseY, terminal.rows, ...erasedScreen)
        anchor = scrollAnchor(rows, topRow(), terminal.rows)
        nextScan = 0
        releaseHeld()
      }
      forgetErasedScreen()
      if (anchor) {
        placed = false
        clearTimeout(quietTimer)
        clearTimeout(limitTimer)
        limitTimer = setTimeout(settle, REPRINT_LIMIT_MS)
      }
    } else if ((mode === 2 || (mode === 0 && buffer.cursorX === 0 && buffer.cursorY === 0)) && !anchor && !erasedScreen && scrolledUp()) {
      erasedScreen = screen()
      erasedTimer = setTimeout(forgetErasedScreen, ERASED_SCREEN_MS)
    }
    return false
  })

  const parsed = terminal.onWriteParsed(() => {
    if (!anchor && !erasedScreen && !followNext) return
    if (!normal()) { endSearch(); forgetErasedScreen(); return }
    if (erasedScreen && screen().some(letters)) forgetErasedScreen()
    const { baseY, viewportY } = terminal.buffer.active
    if (baseY === 0) return
    if (followNext) follow()
    if (!anchor) return
    // Typing, a paste or an inserted prompt went to the end.
    if (viewportY === baseY) { endSearch(); return }
    clearTimeout(quietTimer)
    quietTimer = setTimeout(settle, REPRINT_QUIET_MS)
    scanFrame ??= requestFrame(scan)
  })

  const originalResize = terminal.resize
  const resize = (cols: number, rows: number): void => {
    const buffer = terminal.buffer.active
    const changes = cols !== terminal.cols || rows !== terminal.rows
    // xterm 6 disables reflow for older Windows PTYs. Track the physical row in those modes.
    const options = terminal.options
    const pty = options.windowsPty
    const reflows = pty?.buildNumber
      ? pty.backend === 'conpty' && pty.buildNumber >= 21376
      : !('windowsMode' in options && options.windowsMode)
    if (changes && !anchor && held?.marker.line !== undefined && held.marker.line < 0) releaseHeld()
    if (changes && !anchor && !held && scrolledUp()) {
      // On the first row of the wrapped line: xterm drops the later ones when the line fits again.
      let first = buffer.viewportY
      while (reflows && first > 0 && buffer.getLine(first)?.isWrapped) first -= 1
      const marker = terminal.registerMarker(first - buffer.baseY - buffer.cursorY)
      if (marker) held = { marker, offset: cellOffset(buffer, first, buffer.viewportY), frame: 0 }
    }
    const width = Math.max(2, cols)
    const height = Math.max(1, rows)
    const narrowsWithReflow = reflows && width < terminal.cols
    if (held && normal() && !narrowsWithReflow && height < terminal.rows && Number.isInteger(cols) && Number.isInteger(rows)) {
      // xterm drops rows below the cursor first, then trims excess history even without reflow.
      // Move the marker before that trim can dispose it, even on the cursor line.
      const end = Math.min(buffer.length, buffer.baseY + Math.max(buffer.cursorY + 1, height))
      const trim = end - (options.scrollback ?? 1000) - height
      const first = held.marker.line
      if (first >= 0 && first < trim) {
        const marker = terminal.registerMarker(trim - buffer.baseY - buffer.cursorY)
        if (marker) {
          held.offset = rowAtOffset(buffer, first, held.offset) < trim ? 0 : held.offset - cellOffset(buffer, first, trim)
          held.marker.dispose()
          held.marker = marker
        } else releaseHeld()
      }
    }
    const prior = held && normal() && narrowsWithReflow
      ? beforeNarrowing(terminal, held.marker.line, held.offset, width, height)
      : null
    // xterm also leaves the cursor line in physical rows on widening. Its old cell offset
    // no longer describes the same row, especially when undoing a narrowing before the frame.
    let promptRow: number | null = null
    if (held && held.offset && normal() && reflows && !options.reflowCursorLine && width > terminal.cols) {
      let first = buffer.baseY + buffer.cursorY
      while (first > held.marker.line && buffer.getLine(first)?.isWrapped) first -= 1
      if (first === held.marker.line) promptRow = rowAtOffset(buffer, first, held.offset) - first
    }
    originalResize.call(terminal, cols, rows)
    if (!changes || !held) return
    if (prior && normal() && terminal.cols === width && (buffer.length === prior.capacity || prior.physical !== null)) {
      const { first, offset } = afterNarrowing(buffer, prior, held.offset)
      if (held.marker.line !== first) {
        held.marker.dispose()
        const marker = terminal.registerMarker(first - buffer.baseY - buffer.cursorY)
        if (!marker) { releaseHeld(); return }
        held.marker = marker
      }
      held.offset = offset
    } else if (promptRow !== null && held.marker.line >= 0 && normal()) {
      const first = held.marker.line
      held.offset = cellOffset(buffer, first, Math.min(buffer.length - 1, first + promptRow))
    }
    const place = (): void => {
      const row = heldRow()
      if (row !== null && normal()) scrollTo(Math.min(row, terminal.buffer.active.baseY))
    }
    place()
    // The scroll area learns its new size with the next frame.
    cancelFrame(held.frame)
    held.frame = requestFrame(() => { place(); releaseHeld() })
  }
  terminal.resize = resize

  const onWheel = (event: Event): void => { if (!(event as WheelEvent).ctrlKey) release() }
  const onPress = (event: Event): void => {
    if ((event.target as Partial<Element> | null)?.closest?.('.scrollbar')) release()
  }
  const onKey = (event: Event): void => {
    const { key, ctrlKey, metaKey } = event as KeyboardEvent
    if (!MODIFIERS.has(key) && !((ctrlKey || metaKey) && ZOOM_KEYS.has(key))) release()
  }
  target?.addEventListener('wheel', onWheel, { capture: true, passive: true })
  target?.addEventListener('pointerdown', onPress, true)
  target?.addEventListener('keydown', onKey, true)

  return {
    reset: release,
    dispose: () => {
      endSearch()
      releaseHeld()
      forgetErasedScreen()
      followNext = false
      erase.dispose()
      parsed.dispose()
      if (terminal.resize === resize) terminal.resize = originalResize
      target?.removeEventListener('wheel', onWheel, true)
      target?.removeEventListener('pointerdown', onPress, true)
      target?.removeEventListener('keydown', onKey, true)
    },
  }
}
