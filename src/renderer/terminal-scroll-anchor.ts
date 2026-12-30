import type { IMarker, Terminal } from '@xterm/xterm'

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
  const heldRow = (): number | null => {
    if (!held || held.marker.line < 0) return null
    let row = held.marker.line
    for (let left = Math.floor(held.offset / terminal.cols); left > 0 && terminal.buffer.active.getLine(row + 1)?.isWrapped; left -= 1) row += 1
    return row
  }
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
    if (changes && !anchor && held?.marker.line !== undefined && held.marker.line < 0) releaseHeld()
    if (changes && !anchor && !held && scrolledUp()) {
      // On the first row of the wrapped line: xterm drops the later ones when the line fits again.
      let first = buffer.viewportY
      while (first > 0 && buffer.getLine(first)?.isWrapped) first -= 1
      const marker = terminal.registerMarker(first - buffer.baseY - buffer.cursorY)
      if (marker) held = { marker, offset: (buffer.viewportY - first) * terminal.cols, frame: 0 }
    }
    originalResize.call(terminal, cols, rows)
    if (!changes || !held) return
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
