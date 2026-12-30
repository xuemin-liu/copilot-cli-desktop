export interface TerminalLinkTarget {
  type: 'url' | 'path'
  text: string
  /** Where in the file a path link points. */
  line?: number
  column?: number
}

export interface DetectedLink extends TerminalLinkTarget {
  start: number
  end: number
}

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`]+/g
const FILE_URL_PATTERN = /\bfile:\/\/[^\s<>"'`]+/gi
const QUOTED_PATH_PATTERN = /"([^"\r\n]{1,4096})"|'([^'\r\n]{1,4096})'/g
const BACKTICK_PATH_PATTERN = /`([^`\r\n]{1,4096})`/g
// Matches an absolute Windows/UNC path or an explicit relative path (./, ../),
// an absolute macOS/Linux path of two or more names ("/usr/bin/git", not a
// lone "/tmp" or the "/or" of "and/or"), or a bare relative path that has at
// least one separator and a file extension (the common shape of paths CLI
// tools print, e.g. "dist\app.js"). The bare form may only begin where a path
// begins, which is neither inside a name nor after a separator: without that, on a long run of name characters with no separator
// (base64, hex, a minified line) the match is retried from every character and
// each try reads to the end of the run, which takes a second at 40,000
// characters.
const PATH_PATTERN = /(?:[A-Za-z]:[\\/]|\\\\[\p{L}\p{N}_.-]+[\\/]|\.{1,2}[\\/])[^\s<>"'`|]+|(?<![\p{L}\p{N}_.-])\/[\p{L}\p{N}_.@+-]+(?:\/[\p{L}\p{N}_.@+-]+)+\/?(?::\d+(?::\d+)?|\(\d+(?:,\d+)?\))?|(?<![\p{L}\p{N}_.\\/-])(?:[\p{L}\p{N}_.-]+[\\/])+[\p{L}\p{N}_.-]+\.[A-Za-z0-9]{1,10}(?::\d+(?::\d+)?|\(\d+(?:,\d+)?\))?/gu
// Prefix of a bare relative path whose filename continues across single spaces
// (e.g. "docs/my file.md"). Always anchored before a non-path boundary and only
// tried when followed by a space, keeping long lines linear-time.
const BARE_SPACED_PREFIX_PATTERN = /(?<![\p{L}\p{N}_.\\/-])(?:[\p{L}\p{N}_.-]+[\\/])+[\p{L}\p{N}_.-]+(?= )/gu
// Trailing "path:line" or "path:line:column" location suffix many CLIs print
// (e.g. tsc, eslint) — the number(s) are not part of the filesystem path, but
// say where in the file the link points. tsc also prints "path(line,column)".
const LOCATION_SUFFIX = /(?::(\d+)(?::(\d+))?|\((\d+)(?:,(\d+))?\))$/
const WHOLE_PATH_PATTERN = new RegExp(`^(?:${PATH_PATTERN.source})$`, 'u')
const EXPLICIT_PATH_PREFIX = /^(?:[A-Za-z]:[\\/]|\\\\[\p{L}\p{N}_.-]+[\\/]|\.{1,2}[\\/]|\/[^\s/])/u
const LOCAL_FILE_URI_PREFIX = /^file:\/\/(?:(\/)|localhost(?=\/))/i
const UNSAFE_DECODED_PATH = /[\x00-\x1f\x7f]|^[\\/]{2}|^[\\/]\?\?[\\/]/
// File extension with at least one ASCII letter (e.g. ".md", ".mp4", ".7z"),
// excluding all-digit numeric suffixes like ".0" or "3.12".
const EXTENSION_WITH_LETTER = /\.(?=[A-Za-z0-9]{1,10}$)[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*$/
const HASH_LINE_FRAGMENT = /#L([1-9]\d*)(?:-L?[1-9]\d*)?$/i
const EMBEDDED_ROOT_OR_URL = /\s(?:https?:\/\/|file:\/\/|[A-Za-z]:[\\/]|\\\\|\.{1,2}[\\/]|\/)/i
const START_OF_ROOT_OR_URL = /^(?:https?:\/\/|file:\/\/|[A-Za-z]:[\\/]|\\\\|\.{1,2}[\\/]|\/|--?[A-Za-z])/i
const PRIOR_ALPHA_EXTENSION = /\.(?=[A-Za-z0-9]{1,10}\s)[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*\s/
const CLI_FLAG_TOKEN = /\s--?[A-Za-z]/
const BIN_EXECUTABLE_PREFIX = /(?:^|[\\/])\.?s?bin[\\/][^\\/]+$/i
// Pure-lexical trade-off for unquoted spaced paths: without filesystem access,
// standalone lowercase prose connectors must stop lookahead so extensionless
// paths ("/usr/bin/git and notepad.exe", "./scripts/build to create bundle.js")
// and slash-pairs ("and/or use app.js", "read/write in config.json") do not
// merge with surrounding prose. Filenames literally containing these words
// still open via quotes, backticks, file:// URIs, or OSC 8 links.
const PROSE_CONNECTORS = new Set([
  'and', 'or', 'to', 'for', 'in', 'from', 'via', 'by', 'of', 'on', 'at', 'as',
  'is', 'are', 'was', 'were', 'has', 'have', 'into', 'onto', 'that', 'then', 'when', 'while',
  'use', 'see', 'open', 'edit', 'run', 'create', 'with',
])
const PROSE_SLASH_PAIRS = new Set(['and/or', 'or/and', 'yes/no', 'true/false', 'read/write'])

function decodePercentSafe(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    // Decode valid UTF-8 percent-encoded runs while preserving literal '%' characters (e.g. "100%%20done.md").
    return text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
      try {
        return decodeURIComponent(run)
      } catch {
        let out = ''
        for (let index = 0; index < run.length;) {
          let decoded: string | null = null
          for (let bytes = 4; bytes >= 1; bytes--) {
            const end = index + bytes * 3
            if (end > run.length) continue
            try {
              decoded = decodeURIComponent(run.slice(index, end))
              index = end
              break
            } catch { /* Try a shorter UTF-8 byte sequence. */ }
          }
          if (decoded !== null) out += decoded
          else {
            out += run.slice(index, index + 3)
            index += 3
          }
        }
        return out
      }
    })
  }
}

function isSpacedRelativeBacktickPath(text: string): boolean {
  if (/^\s|\s$|[\t\r\n;=&<>|"'`*?]|^[^\s\\/]*\s/.test(text)) return false
  if (!/^[^\s\\/]+[\\/]/.test(text)) return false
  if (!EXTENSION_WITH_LETTER.test(text)) return false
  if (CLI_FLAG_TOKEN.test(text) || PRIOR_ALPHA_EXTENSION.test(text) || EMBEDDED_ROOT_OR_URL.test(text)) return false
  return true
}

function isBacktickPath(text: string): boolean {
  if (/[<>"'`|*?\r\n]/.test(text)) return false
  // Inline code holds ratios and versions too.
  if (!EXPLICIT_PATH_PREFIX.test(text) && isNumbersOnly(text)) return false
  // Inline code also contains commands. Spaced paths need either an explicit root
  // (C:\, ./, ../) or a non-spaced first directory segment ending in a file extension,
  // so "node dist/app.js" still links only "dist/app.js".
  if (/\s/.test(text)) {
    return EXPLICIT_PATH_PREFIX.test(text) || isSpacedRelativeBacktickPath(text)
  }
  return WHOLE_PATH_PATTERN.test(text)
}

function splitLocation(candidate: string): { text: string; line?: number; column?: number } {
  const match = LOCATION_SUFFIX.exec(candidate)
  if (!match) return { text: candidate }
  const line = Number(match[1] ?? match[3]), column = Number(match[2] ?? match[4])
  return { text: candidate.slice(0, match.index), ...(line > 0 ? { line, ...(column > 0 ? { column } : {}) } : {}) }
}

const MAX_OSC8_SEQUENCE_CHARS = 16_384

/** Format a parsed link destination for the hover preview overlay. */
export function formatTerminalLinkPreview(link: TerminalLinkTarget): string {
  if (link.type === 'url') return link.text
  return `${link.text}${link.line ? `:${link.line}${link.column ? `:${link.column}` : ''}` : ''}`
}

/**
 * Parse a local `file://` URI (empty authority or `localhost` only) into a local filesystem path target.
 * Remote hosts, UNC shares, Windows `\??\` device paths, and control characters return `null`.
 */
function parseLocalFileUri(uri: string): TerminalLinkTarget | null {
  const raw = uri.split(/[?#]/, 1)[0] ?? ''
  const prefix = LOCAL_FILE_URI_PREFIX.exec(raw)
  if (!prefix) return null
  const rawPath = prefix[1] ? raw.slice('file://'.length) : raw.slice('file://localhost'.length)
  if (/^\/[\\/]/.test(rawPath)) return null

  const { text: encodedPath, ...location } = splitLocation(rawPath)
  let text = decodePercentSafe(encodedPath)
  if (!text.trim() || UNSAFE_DECODED_PATH.test(text) || /^\/[\\/]/.test(text)) return null
  // Normalize Windows drive URIs ("/C:/..." or percent-encoded "/C%3A/...") after decoding.
  if (/^\/[A-Za-z]:[\\/]/.test(text)) text = text.slice(1)
  if (/^\/[A-Za-z]:$/.test(text) || UNSAFE_DECODED_PATH.test(text)) return null
  if (/^[a-z][a-z\d+.-]*:/i.test(text) && !/^[a-z]:[\\/]/i.test(text)) return null

  const fragmentLine = /#L([1-9]\d*)(?:-L?[1-9]\d*)?$/i.exec(uri)
  return { type: 'path', text, ...(fragmentLine ? { line: Number(fragmentLine[1]) } : {}), ...location }
}

/**
 * Interpret the OSC 8 destination independently of its displayed label.
 */
export function parseTerminalHyperlink(uri: string): TerminalLinkTarget | null {
  if (uri.length > 8_192 || /[\x00-\x1f\x7f]/.test(uri)) return null
  if (/^https?:\/\//i.test(uri)) return { type: 'url', text: uri }
  if (/^file:\/\//i.test(uri)) return parseLocalFileUri(uri)

  const { text: encodedPath, ...location } = splitLocation(uri.split(/[?#]/, 1)[0] ?? '')
  const text = decodePercentSafe(encodedPath)
  if (!text.trim() || UNSAFE_DECODED_PATH.test(text)) return null
  if (/^[a-z][a-z\d+.-]*:/i.test(text) && !/^[a-z]:[\\/]/i.test(text)) return null

  const fragmentLine = /#L([1-9]\d*)(?:-L?[1-9]\d*)?$/i.exec(uri)
  return { type: 'path', text, ...(fragmentLine ? { line: Number(fragmentLine[1]) } : {}), ...location }
}

/** Whether an OSC 8 payload (`<params>;<uri>`) should pass through to xterm. Closing sequences always pass through. */
export function isSupportedOsc8Payload(data: string): boolean {
  const separator = data.indexOf(';')
  if (separator === -1) return false
  const uri = data.slice(separator + 1)
  return uri === '' || parseTerminalHyperlink(uri) !== null
}

/** Inert destination used only to retain rejected hyperlink cell provenance. */
export const REJECTED_OSC8_URI = 'desktop-rejected-osc8:'

/**
 * Strip unsupported OSC 8 hyperlink openers before xterm registers them, replacing each with an OSC 8 close sequence so
 * any prior link ends cleanly while the visible label stays plain text for the text link scanner.
 */
export class Osc8LinkFilter {
  private pending = ''
  private discarding = false
  constructor(private readonly preserveRejected = false) {}

  private rejectedOpener(): string {
    return `\u001b]8;;${this.preserveRejected ? REJECTED_OSC8_URI : ''}\u001b\\`
  }

  filter(chunk: string): string {
    const text = this.pending + chunk
    this.pending = ''
    let output = ''
    let index = 0
    const opener = /\u001b\]8;|\u009d8;/g

    while (index < text.length) {
      if (this.discarding) {
        const terminated = findOscTerminator(text, index)
        if (terminated === null) {
          // A trailing ESC may be the first byte of ST (`\x1b\\`).
          if (text.endsWith('\u001b')) this.pending = '\u001b'
          return output
        }
        this.discarding = false
        output += this.rejectedOpener()
        index = terminated.next
        continue
      }

      opener.lastIndex = index
      const match = opener.exec(text)
      if (!match) {
        const tail = trailingOsc8PrefixLength(text, index)
        output += text.slice(index, text.length - tail)
        if (tail > 0) this.pending = text.slice(text.length - tail)
        return output
      }

      const start = match.index
      output += text.slice(index, start)
      const payloadStart = start + match[0].length
      const terminated = findOscTerminator(text, payloadStart)
      if (terminated === null) {
        if (text.length - start <= MAX_OSC8_SEQUENCE_CHARS) {
          this.pending = text.slice(start)
        } else {
          this.discarding = true
          if (text.endsWith('\u001b')) this.pending = '\u001b'
        }
        return output
      }

      if (terminated.aborted) {
        // An unclosed OSC interrupted by CAN/SUB or another escape: leave the aborted bytes as-is and continue from the interrupt.
        output += text.slice(start, terminated.next)
        index = terminated.next
        continue
      }

      const payload = text.slice(payloadStart, terminated.payloadEnd)
      output += isSupportedOsc8Payload(payload) && (!this.preserveRejected || terminated.next - start <= MAX_OSC8_SEQUENCE_CHARS)
        ? text.slice(start, terminated.next) : this.rejectedOpener()
      index = terminated.next
    }

    return output
  }

  reset(): void {
    this.pending = ''
    this.discarding = false
  }
}

function findOscTerminator(text: string, from: number): { payloadEnd: number; next: number; aborted: boolean } | null {
  for (let pos = from; pos < text.length; pos++) {
    const code = text.charCodeAt(pos)
    if (code === 0x07 || code === 0x9c) return { payloadEnd: pos, next: pos + 1, aborted: false }
    if (code === 0x18 || code === 0x1a) return { payloadEnd: pos, next: pos, aborted: true }
    if (code === 0x1b) {
      if (pos + 1 >= text.length) return null
      if (text.charCodeAt(pos + 1) === 0x5c) return { payloadEnd: pos, next: pos + 2, aborted: false }
      return { payloadEnd: pos, next: pos, aborted: true }
    }
  }
  return null
}

function trailingOsc8PrefixLength(text: string, from: number): number {
  const remaining = text.length - from
  for (const prefix of ['\u001b]8', '\u001b]', '\u001b', '\u009d8', '\u009d']) {
    if (remaining >= prefix.length && text.endsWith(prefix)) return prefix.length
  }
  return 0
}

/** A ratio, a version or a date written with slashes ("3.5/4.0", "v1.2/3.4", "10/11/2026.5"): every part is a number. */
function isNumbersOnly(text: string): boolean {
  return text.split(/[\\/]/).every((part) => /^v?\d[\d.]*$/i.test(part))
}

function trimTrailingPunctuation(text: string): string {
  // Counted once and kept up to date while trimming. Counting again for every closing bracket made a link followed by
  // thousands of brackets take seconds.
  const count: Record<string, number> = { '(': 0, ')': 0, '[': 0, ']': 0 }
  for (const char of text) if (char in count) count[char]!++
  let end = text.length
  while (end > 0) {
    const char = text[end - 1]
    if (char === undefined) break
    if (char === ')' || char === ']') {
      // Only trim a closing delimiter that has no matching opener in the
      // scanned text (e.g. the sentence-parenthesis around a URL, not the
      // URL's own balanced "(mathematics)" or an IPv6 host's "[::1]").
      const opener = char === ')' ? '(' : '['
      if (count[char]! > count[opener]!) {
        count[char]!--
        end--
        continue
      }
      break
    }
    if (/[.,;:!?'"]/.test(char)) {
      end--
      continue
    }
    break
  }
  return text.slice(0, end)
}

interface TextSpan {
  start: number
  end: number
}

function overlapsRange(ranges: readonly TextSpan[], start: number, end: number): boolean {
  return ranges.some((existing) => start < existing.end && end > existing.start)
}

function isBlocked(links: readonly DetectedLink[], blocked: readonly TextSpan[], start: number, end: number): boolean {
  return overlapsRange(links, start, end) || overlapsRange(blocked, start, end)
}

function pushIfClear(links: DetectedLink[], blocked: readonly TextSpan[], candidate: DetectedLink): void {
  if (candidate.text.length === 0) return
  if (isBlocked(links, blocked, candidate.start, candidate.end)) return
  links.push(candidate)
}

function hasUnbalancedDelimiters(text: string): boolean {
  let parens = 0
  let brackets = 0
  for (const char of text) {
    if (char === '(') parens++
    else if (char === ')') { if (--parens < 0) return true }
    else if (char === '[') brackets++
    else if (char === ']') { if (--brackets < 0) return true }
  }
  return parens !== 0 || brackets !== 0
}

/**
 * Extend an unquoted path prefix across single spaces until the first token ending in a file extension
 * (plus an optional `:line[:col]`, `(line,col)`, or `#L<line>` location suffix). Bounded in word count
 * and length so long lines stay O(n).
 */
function extendSpacedPath(
  line: string,
  start: number,
  initialEnd: number,
  options: {
    allowSeparators: boolean
    expectedSeparator?: '/' | '\\'
    allowHashLine?: boolean
    maxSpaces: number
    maxLength: number
  },
): { candidate: string; end: number } | null {
  let pos = initialEnd
  let spaces = 0
  let seenDeferredWith = false
  let seenSeparatorAfterWith = false
  const limit = Math.min(line.length, start + options.maxLength)

  while (spaces < options.maxSpaces && pos < limit) {
    // Only single spaces join words in an unquoted filename; multi-space runs are column padding.
    if (line[pos] !== ' ' || pos + 1 >= limit || /\s/.test(line[pos + 1]!)) break
    const tokenStart = pos + 1
    let tokenEnd = tokenStart
    while (tokenEnd < limit && !/[\s<>"'`|]/.test(line[tokenEnd]!)) tokenEnd++
    // Never accept a token sliced mid-word by the maxLength bound.
    if (tokenEnd === limit && tokenEnd < line.length && !/[\s<>"'`|]/.test(line[tokenEnd]!)) break
    const stoppedAtDelimiter = tokenEnd < line.length && /[<>"'`|]/.test(line[tokenEnd]!)
    const rawToken = line.slice(tokenStart, tokenEnd)
    if (!rawToken || START_OF_ROOT_OR_URL.test(rawToken) || /[*?]/.test(rawToken)) break

    const trimmedToken = trimTrailingPunctuation(rawToken)
    if (!trimmedToken) break
    const hashLine = options.allowHashLine ? HASH_LINE_FRAGMENT.exec(trimmedToken) : null
    const tokenWithoutHash = hashLine ? trimmedToken.slice(0, hashLine.index) : trimmedToken
    const { text: tokenBase, line: tokenLine } = splitLocation(tokenWithoutHash)
    if (!tokenBase || /[*?;,:]/.test(tokenBase) || hasUnbalancedDelimiters(tokenBase)) break
    if (!options.allowSeparators && /[\\/]/.test(tokenBase)) break
    if (options.allowSeparators && options.expectedSeparator) {
      const disallowedSeparator = options.expectedSeparator === '\\' ? '/' : '\\'
      if (tokenBase.includes(disallowedSeparator)) break
    }

    if (options.allowSeparators && /[\\/]/.test(tokenBase) && seenDeferredWith) {
      seenSeparatorAfterWith = true
    }

    if (EXTENSION_WITH_LETTER.test(tokenBase)) {
      if (seenDeferredWith && !seenSeparatorAfterWith) break
      const end = tokenStart + trimmedToken.length
      return { candidate: line.slice(start, end), end }
    }

    // Do not cross closing delimiters, sentence punctuation, or location suffixes on a non-extension word.
    if (stoppedAtDelimiter || trimmedToken.length < rawToken.length || tokenLine !== undefined || hashLine !== null) break

    const lower = tokenBase.toLowerCase()
    if (lower === 'with' && options.allowSeparators && !seenDeferredWith) {
      seenDeferredWith = true
    } else if (PROSE_CONNECTORS.has(lower)) {
      break
    }

    pos = tokenEnd
    spaces++
  }

  return null
}

export function scanLineForLinks(line: string): DetectedLink[] {
  const links: DetectedLink[] = []
  const blocked: TextSpan[] = []

  // Pass 1: HTTP(S) URLs.
  for (const match of line.matchAll(URL_PATTERN)) {
    const text = trimTrailingPunctuation(match[0])
    if (text.length > 0) pushIfClear(links, blocked, { type: 'url', text, start: match.index, end: match.index + text.length })
  }

  // Pass 2 & 3: Quoted paths, then backtick paths.
  // Quoted paths are checked before the bare pattern so a path containing
  // spaces (e.g. "C:\Program Files\Git\bin\git.exe") is treated as one link
  // instead of splitting at the first space.
  // Scan quotes separately so rejecting a backtick command doesn't consume
  // an embedded quoted filename, such as `node "./folder name/app.js"`.
  // Intercept `file://` before plain-text `file://` so quoted/backtick URIs
  // with literal spaces stay intact and rejected remote/UNC spans are reserved.
  for (const pattern of [QUOTED_PATH_PATTERN, BACKTICK_PATH_PATTERN]) {
    for (const match of line.matchAll(pattern)) {
      const inner = match[1] ?? match[2] ?? ''
      const start = match.index
      const end = start + match[0].length
      if (/^file:\/\//i.test(inner)) {
        if (isBlocked(links, blocked, start, end)) continue
        const parsed = parseLocalFileUri(inner)
        if (parsed) pushIfClear(links, blocked, { ...parsed, start, end })
        else blocked.push({ start, end })
        continue
      }
      if (!/[\\/]/.test(inner)) continue
      const { text, ...location } = splitLocation(inner)
      if (text.length < 3) continue
      if (pattern === BACKTICK_PATH_PATTERN && !isBacktickPath(text)) continue
      pushIfClear(links, blocked, { type: 'path', text, start, end, ...location })
    }
  }

  // Pass 4: Plain-text `file://` URIs (local only; remote/UNC spans are reserved).
  for (const match of line.matchAll(FILE_URL_PATTERN)) {
    const start = match.index
    const rawEnd = start + match[0].length
    if (isBlocked(links, blocked, start, rawEnd)) continue
    let candidate = trimTrailingPunctuation(match[0])
    let end = start + candidate.length
    let parsed = parseLocalFileUri(candidate)
    if (!parsed) {
      blocked.push({ start, end: rawEnd })
      continue
    }
    if (
      candidate.length === match[0].length
      && !/[?#]/.test(candidate)
      && parsed.line === undefined
      && !EXTENSION_WITH_LETTER.test(parsed.text)
    ) {
      const extended = extendSpacedPath(line, start, end, {
        allowSeparators: true,
        expectedSeparator: '/',
        allowHashLine: true,
        maxSpaces: 6,
        maxLength: 256,
      })
      if (extended) {
        const extendedParsed = parseLocalFileUri(extended.candidate)
        if (extendedParsed) {
          candidate = extended.candidate
          end = extended.end
          parsed = extendedParsed
        }
      }
    }
    pushIfClear(links, blocked, { ...parsed, start, end })
  }

  // Pass 5: Explicit-root and non-spaced bare relative paths (with bounded space continuation).
  for (const match of line.matchAll(PATH_PATTERN)) {
    const start = match.index
    const rawEnd = start + match[0].length
    if (isBlocked(links, blocked, start, rawEnd)) continue
    let candidate = trimTrailingPunctuation(match[0])
    let { text, ...location } = splitLocation(candidate)
    if (candidate.length === match[0].length && location.line === undefined && !EXTENSION_WITH_LETTER.test(text)) {
      const explicit = EXPLICIT_PATH_PREFIX.test(text)
      if (explicit || (!isNumbersOnly(text) && !PROSE_SLASH_PAIRS.has(text.toLowerCase()))) {
        const expectedSeparator = text.includes('\\') ? '\\' : '/'
        const extended = extendSpacedPath(
          line,
          start,
          start + candidate.length,
          explicit
            ? { allowSeparators: !BIN_EXECUTABLE_PREFIX.test(text), expectedSeparator, maxSpaces: 6, maxLength: 256 }
            : { allowSeparators: false, maxSpaces: 4, maxLength: 160 },
        )
        if (extended) {
          candidate = extended.candidate
          ;({ text, ...location } = splitLocation(candidate))
        }
      }
    }
    const end = start + (location.line === undefined ? text.length : candidate.length)
    if (text.length < 3) continue
    // Only the bare form can be made of numbers alone; a path with a root (C:\, ./, /usr) is a path whatever its names.
    if (!EXPLICIT_PATH_PREFIX.test(text) && isNumbersOnly(text)) continue
    pushIfClear(links, blocked, { type: 'path', text, start, end, ...location })
  }

  // Pass 6: Bare relative paths whose filename contains spaces (e.g. "docs/my file.md").
  // Separators are forbidden after the first space so adjacent paths and slash-pairs stay intact.
  for (const match of line.matchAll(BARE_SPACED_PREFIX_PATTERN)) {
    const start = match.index
    const prefix = match[0]
    const prefixEnd = start + prefix.length
    if (isBlocked(links, blocked, start, prefixEnd)) continue
    if (EXTENSION_WITH_LETTER.test(prefix) || isNumbersOnly(prefix) || PROSE_SLASH_PAIRS.has(prefix.toLowerCase())) continue
    const extended = extendSpacedPath(line, start, prefixEnd, { allowSeparators: false, maxSpaces: 4, maxLength: 160 })
    if (!extended) continue
    const { text, ...location } = splitLocation(extended.candidate)
    const end = start + (location.line === undefined ? text.length : extended.candidate.length)
    if (text.length < 3 || isNumbersOnly(text)) continue
    pushIfClear(links, blocked, { type: 'path', text, start, end, ...location })
  }

  return links.sort((left, right) => left.start - right.start)
}

/**
 * The subset of xterm's `IBufferLine` this module needs. Kept minimal (and
 * declared here rather than imported from `@xterm/xterm`) so the coordinate
 * math below can be unit-tested with plain mock objects.
 */
export interface BufferLineLike {
  isWrapped: boolean
  getCell(column: number): { getChars(): string; getWidth(): number } | undefined
}

export interface LineCellRef {
  row: number
  column: number
  /** Display columns this cell occupies (2 for a wide/CJK character, 1 otherwise). */
  width: number
}

/**
 * xterm soft-wraps long lines across multiple physical rows, and a link can
 * span that wrap boundary. Reassemble the full logical line containing
 * `clickedRow` (walking backward/forward over `isWrapped` rows) and record,
 * for every character in the resulting string, which buffer cell it came
 * from — so a string-index match can be mapped back to screen coordinates.
 */
export const LOGICAL_LINE_ROWS = 200

export function buildLogicalLine(
  getLine: (row: number) => BufferLineLike | undefined,
  cols: number,
  clickedRow: number,
): { text: string; cells: LineCellRef[] } {
  // At most this many rows are read, with the row asked about inside them. Counting from the first row of the line
  // instead left every row past the 200th without links, on a line that long.
  let firstRow = clickedRow
  while (firstRow > 0 && clickedRow - firstRow < LOGICAL_LINE_ROWS / 2 && getLine(firstRow)?.isWrapped) firstRow--
  let text = ''
  const cells: LineCellRef[] = []
  let row = firstRow
  // A bound, not an expected depth: guards against an unexpected isWrapped
  // cycle turning this into an infinite loop.
  for (let guard = 0; guard < LOGICAL_LINE_ROWS; guard++) {
    const line = getLine(row)
    if (!line) break
    const next = getLine(row + 1)
    const wrapsBeforeWideCell = next?.isWrapped && next.getCell(0)?.getWidth() === 2
    for (let column = 0; column < cols; column++) {
      const cell = line.getCell(column)
      if (!cell) continue
      const width = cell.getWidth()
      // A width-0 cell is the second half of the previous (wide) cell.
      if (width === 0) continue
      const content = cell.getChars()
      // xterm leaves one empty column when a wide cell cannot fit before a soft wrap.
      if (wrapsBeforeWideCell && column === cols - 1 && width === 1 && content === '') continue
      const chars = content || ' '
      // A cell can hold more than one UTF-16 unit (a combining-mark grapheme);
      // every unit still occupies the same on-screen cell, so each shares
      // this entry's column/width for range math to stay correct either way.
      for (let index = 0; index < chars.length; index++) cells.push({ row, column, width })
      text += chars
    }
    if (next?.isWrapped) {
      row += 1
      continue
    }
    break
  }
  return { text, cells }
}

/** A link found at one terminal row. `cells` are all of its cells, also those on other rows. */
export interface RowLink extends TerminalLinkTarget {
  cells: LineCellRef[]
  /** Set when the CLI, not xterm, broke the link over rows. */
  joined?: {
    /** Every continuation reads like the rest of an address, not merely like text after a full row. */
    certain: boolean
    /** Shorter readings for the asked row, tried in turn when the whole path does not exist. */
    shorter: TerminalLinkTarget[]
  }
}

interface ScreenRow {
  /** The row's own text: without its border, indent, scroll bar and Copilot's "3 lines" label. */
  cells: Array<LineCellRef & { chars: string }>
  border: string
  start: number
  end: number
  first: string
  firstEnd: number
  last: string
  lastStart: number
  /** Text runs up to the terminal's last column. */
  full: boolean
}

const JOINED_ROWS = 20
const BLOCK_ROWS = 12
/** How far before the terminal's edge a CLI ends its longest rows: margins, a scroll bar and Copilot's "17 lines" label. */
const EDGE_COLUMNS = 14
const MAX_PATH_TRIES = 4
const MAX_PATH_CHARS = 4_096
const BORDER_CHAR = /^[\u2502\u2503\u2551\u2588\u258c\u258e\u258f\u2590]$/
const BULLET_CHAR = /^[\u2022\u25cf]$/
const LIST_MARKER = /^(?:[-*+\u2022\u25cf]|\d+[.)])$/
const STARTS_NEW_LINK = /^(?:https?:\/\/|file:\/\/|[A-Za-z]:[\\/]|\.{1,2}[\\/])/i
/**
 * Columns a CLI leaves free after a full row, as measured in recordings from 80 to 200 columns. An address is joined only
 * at exactly these: it cannot be checked, and a whole one is often followed by another line of output. Rows that end
 * elsewhere (Copilot's header and replies, Claude Code's output) come with a hyperlink that has the whole address.
 */
const FREE_IN_BORDER = 6, FREE_IN_PROMPT = 1
/** The border of a command in Codex, which fills its rows to the last column. Copilot's is one column to the left. */
const CODEX_BORDER = /^2\D/
/** A commit, or a date: the start of a log line, not the rest of an address. */
const LOG_LINE = /^(?:[0-9a-f]{40}|(?=[0-9a-f]*\d)[0-9a-f]{7,12}(?= )|\d{4}-\d{2}-\d{2}\S*)(?: |$)/
const ADDRESS_CHAR = /[\\/?=&%#_~\d]/

/** How sure it is that a row's last word goes on in the next row. */
const SEPARATE = 0, PATH_ONLY = 1, AT_EDGE = 2, ADDRESS = 3

function readScreenRow(line: BufferLineLike | undefined, cols: number, row: number): ScreenRow | null {
  if (!line) return null
  const all: ScreenRow['cells'] = []
  for (let column = 0; column < cols; column++) {
    const cell = line.getCell(column)
    const width = cell?.getWidth() ?? 0
    // Claude Code prints a no-break space after its "\u23bf" marker.
    if (cell && width > 0) all.push({ row, column, width, chars: cell.getChars().trim() || ' ' })
  }
  let from = 0
  let to = all.length
  let border = ''
  for (; from < to; from++) {
    const { chars, column } = all[from]!
    if (BORDER_CHAR.test(chars)) border += `${column}${chars}`
    else if (chars !== ' ') break
  }
  const trimEnd = (): void => { while (to > from && all[to - 1]!.chars === ' ') to-- }
  const full = all.at(-1)?.chars !== ' '
  trimEnd()
  const rightBorder = to > from && BORDER_CHAR.test(all[to - 1]!.chars)
  if (rightBorder) {
    to--
    trimEnd()
  }
  // Copilot's command header: "$ Shell cat /home/me/fi 3 lines".
  const label = /^\$ .*\S(\s+\d+ lines?)$/.exec(all.slice(from, to).map(cell => cell.chars).join(''))
  if (label) to -= label[1]!.length
  if (from >= to) return null
  const cells = all.slice(from, to)
  const gap = cells.findIndex(cell => cell.chars === ' ')
  const firstWord = gap === -1 ? cells : cells.slice(0, gap)
  const lastWord = cells.slice(cells.findLastIndex(cell => cell.chars === ' ') + 1)
  const endOf = (cell: LineCellRef): number => cell.column + cell.width
  return {
    cells, border, start: cells[0]!.column, end: endOf(cells.at(-1)!),
    first: firstWord.map(cell => cell.chars).join(''), firstEnd: endOf(firstWord.at(-1)!),
    last: lastWord.map(cell => cell.chars).join(''), lastStart: lastWord[0]!.column,
    full: full && !rightBorder,
  }
}

/**
 * The links that touch one row, with those a CLI broke over several rows put back together.
 *
 * Copilot, Claude Code, Codex and Antigravity wrap their own text: xterm sees separate lines, each with its indent and
 * border. They move a word that fits to the next row and break only a word longer than a full row (Codex also breaks a
 * shorter path after "/" or "-"). So rows belong together only where such a break is the one explanation of the layout.
 * A path can be checked when it is opened, and carries shorter readings for that. An address cannot, so it needs more.
 */
export function findLinksAtRow(getLine: (row: number) => BufferLineLike | undefined, cols: number, row: number): RowLink[] {
  const logical = buildLogicalLine(getLine, cols, row)
  // A link of another row of the line is left out: xterm would take its columns as used on this row and drop links here.
  const plain: RowLink[] = scanLineForLinks(logical.text)
    .map(({ start, end, ...target }) => ({ ...target, cells: logical.cells.slice(start, end) }))
    .filter(link => link.cells.some(cell => cell.row === row))

  const rows = new Map<number, ScreenRow | null>()
  const at = (index: number): ScreenRow | null => {
    let read = rows.get(index)
    if (read === undefined) rows.set(index, read = index < 0 ? null : readScreenRow(getLine(index), cols, index))
    return read
  }
  /** xterm's own wrap, which starts the next row in the first column. */
  const softWrapped = (index: number): boolean => {
    const above = at(index)
    const next = at(index + 1)
    return Boolean(getLine(index + 1)?.isWrapped && above && next && next.start === 0 && next.border === ''
      && (above.full || next.cells[0]!.width === 2))
  }
  const continues = (index: number): number => {
    const above = at(index)
    const below = at(index + 1)
    if (!above || !below || STARTS_NEW_LINK.test(below.first) || LIST_MARKER.test(below.first)) return SEPARATE
    // Codex puts its border under a bullet: "• You ran ..." and then "  │ the rest".
    if (above.border !== below.border && !(above.border === '' && BULLET_CHAR.test(above.cells[0]!.chars))) return SEPARATE
    if (below.start < above.start || below.start > above.lastStart) return SEPARATE
    // Codex and Antigravity break after "-" and "/": the row then stops short by up to the piece that did not fit.
    // In a command, Codex also breaks after "?", and never before a digit.
    const codex = CODEX_BORDER.test(below.border)
    const breaksAfter = codex ? /[-/?]$/.test(above.last) && !/^\d/.test(below.first) : /[-/]$/.test(above.last)
    const piece = breaksAfter ? (codex ? /^.*?(?:[-/?](?!\d)|$)/ : /^[^-/]*[-/]?/).exec(below.first)![0].length : 0
    if (cols - above.end > EDGE_COLUMNS + piece) return SEPARATE
    const fitsOneRow = (above.end - above.lastStart) + (below.firstEnd - below.start) <= above.end - below.start
    if (fitsOneRow && !breaksAfter) return SEPARATE
    let atEdge = true
    let edgeSeen = false
    for (const step of [-1, 1]) {
      for (let distance = 1; distance <= BLOCK_ROWS; distance++) {
        const near = index + step * distance
        const other = at(near)
        if (!other || other.border !== below.border || (near !== index + 1 && other.start !== below.start)) break
        // Claude Code's prompt box ends some rows one column early.
        if (other.end > above.end + Math.max(1, piece)) return SEPARATE
        if (other.end > above.end + piece) atEdge = false
        if (other.end === above.end) edgeSeen = true
      }
    }
    if (fitsOneRow) return PATH_ONLY
    const address = ADDRESS_CHAR.test(below.first)
    if (!atEdge && !address) return SEPARATE
    const free = cols - above.end
    const full = codex ? free < Math.max(1, piece) : above.border !== '' ? free === FREE_IN_BORDER && atEdge : free <= FREE_IN_PROMPT
    if (!full) return PATH_ONLY
    // Codex has only the command itself in these rows, never a line of output.
    if (!codex && LOG_LINE.test(below.cells.map(cell => cell.chars).join(''))) return PATH_ONLY
    if (address) return ADDRESS
    return edgeSeen && !/[.,;:!?)\]]$/.test(above.last) ? AT_EDGE : PATH_ONLY
  }

  /** Links over a break the CLI made, reading rows together wherever they are at least this sure. */
  const joinedLinks = (type: RowLink['type'], sure: number): RowLink[] => {
    let from = row
    let to = row
    while (row - from < JOINED_ROWS && (softWrapped(from - 1) || continues(from - 1) >= sure)) from--
    while (to - row < JOINED_ROWS && (softWrapped(to) || continues(to) >= sure)) to++
    if (from === to) return []
    let text = ''
    const cells: LineCellRef[] = []
    const breaks: Array<{ at: number; certain: boolean }> = []
    for (let index = from; index <= to; index++) {
      const read = at(index)!
      if (index > from && !softWrapped(index - 1)) {
        const level = continues(index - 1)
        // Not sure enough for an address, so the row after it starts something else.
        if (level === PATH_ONLY && /https?:\/\/\S*$/i.test(text)) {
          text += ' '
          cells.push(cells.at(-1)!)
        } else breaks.push({ at: text.length, certain: level === ADDRESS })
      }
      for (const { chars, ...ref } of read.cells) {
        for (let unit = 0; unit < chars.length; unit++) cells.push(ref)
        text += chars
      }
    }
    return scanLineForLinks(text).flatMap(({ start, end, ...target }) => {
      const crossed = breaks.filter(point => point.at > start && point.at < end)
      const own = cells.slice(start, end)
      if (target.type !== type || crossed.length === 0 || target.text.length > MAX_PATH_CHARS || !own.some(cell => cell.row === row)) return []
      const shorter: TerminalLinkTarget[] = []
      if (type === 'path') {
        const cuts = [start, ...crossed.map(point => point.at), end]
        for (let size = cuts.length - 2; size > 1; size--) {
          for (let first = 0; first + size < cuts.length; first++) {
            const cutFrom = cuts[first]!
            const cutTo = cuts[first + size]!
            if (!cells.slice(cutFrom, cutTo).some(cell => cell.row === row)) continue
            // Only a parent folder of the path: opening it would hide that the file is missing.
            if (cutTo < end && /[\\/]/.test(text.slice(cutTo - 1, cutTo + 1))) continue
            const part = scanLineForLinks(text.slice(cutFrom, cutTo)).find(link => link.type === 'path')
            if (part) shorter.push(toTarget(part))
          }
        }
      }
      return [{ ...target, cells: own, joined: { certain: crossed.every(point => point.certain), shorter } }]
    })
  }

  const key = (cell: LineCellRef): string => `${cell.row}:${cell.column}`
  const joined: RowLink[] = []
  let rest = plain
  for (const link of [...joinedLinks('url', AT_EDGE), ...joinedLinks('path', PATH_ONLY)]) {
    const own = new Set(link.cells.map(key))
    if (joined.some(other => other.cells.some(cell => own.has(key(cell))))) continue
    const replaced = rest.filter(part => part.cells.some(cell => own.has(key(cell))))
    rest = rest.filter(part => !replaced.includes(part))
    // What this row opens by itself is always the last try.
    const alone = link.type === 'path' ? replaced.find(part => part.type === 'path' && part.cells.some(cell => cell.row === row && own.has(key(cell)))) : undefined
    const shorter = link.joined!.shorter.slice(0, MAX_PATH_TRIES - (alone ? 2 : 1))
    if (alone) shorter.push(toTarget(alone))
    joined.push({ ...link, joined: { certain: link.joined!.certain, shorter } })
  }
  return [...rest, ...joined]
}

function toTarget({ type, text, line, column }: TerminalLinkTarget): TerminalLinkTarget {
  return { type, text, ...(line === undefined ? {} : { line }), ...(column === undefined ? {} : { column }) }
}

/**
 * Whether an OSC 8 link is a CLI's own cut-off reading of an address it broke over rows. Copilot turns each row of its
 * command output into links after wrapping it, so the first row's target ends where the row does. Anything that could
 * be a link somebody wrote is left alone: the target must be the visible text, and only the rest of that address may follow.
 */
export function isCutOffHyperlink(
  links: readonly RowLink[],
  row: number,
  hyperlink: { target: string; start: number; end: number },
  targetAt: (row: number, column: number) => string | undefined,
): boolean {
  const { target, start, end } = hyperlink
  const whole = links.find(link => link.type === 'url' && link.joined?.certain && link.cells[0]?.row === row && link.cells[0].column === start)
  if (!whole || whole.text === target || !whole.text.startsWith(target)) return false
  const last = whole.cells[target.length - 1]
  if (!last || last.row !== row || last.column + last.width !== end) return false
  const onRow = whole.cells.filter(cell => cell.row === row).length
  if (!/^[.,;:!?'")\]]*$/.test(whole.text.slice(target.length, onRow))) return false
  const visible = new Map<number, string>()
  whole.cells.forEach((cell, index) => visible.set(cell.row, (visible.get(cell.row) ?? '') + whole.text[index]))
  return whole.cells.every(cell => {
    if (cell.row === row) return true
    const other = targetAt(cell.row, cell.column)
    return other === undefined || other === visible.get(cell.row)
  })
}
