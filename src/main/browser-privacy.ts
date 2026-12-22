import { parseSafeHttpUrl } from './external-targets.js'
import { MAX_TELEMETRY_TEXT, SENSITIVE_QUERY, sanitizedUrl } from './browser-url-sanitize.js'

export { MAX_TELEMETRY_TEXT, sanitizedUrl }

const SENSITIVE_NAME = /auth|token|secret|api[-_]?key|cookie|csrf|xsrf|session|credential|password/i
const WHOLE_LINE_HEADER = /^(?:(?:proxy-)?authorization|set-cookie|cookie)$/i
const STRUCTURED_IDENT = '[\\p{ID_Start}$_][\\p{ID_Continue}$_-]*'
const STRUCTURED_KEY = `(?:"(?:[^"\\r\\n\\\\]|\\\\.)*"|'(?:[^'\\r\\n\\\\]|\\\\.)*'|${STRUCTURED_IDENT}|0|[1-9]\\d*)`
const STRUCTURED_AFTER_QUOTE = new RegExp(
  `\\s*(?:[}\\])]|,(?:\\s*(?:${STRUCTURED_KEY}\\s*:|[}\\])])|[ \\t]*(?:\\r|\\n|$)))`,
  'yu',
)
const STRUCTURED_AFTER_ARRAY_QUOTE = /\s*(?:\]|,(?:\s*(?:["'{\[]|null|true|false|-?\d|\])|[ \t]*(?:\r|\n|$)))/yu
const STRUCTURED_QUOTE_END = new RegExp(
  `(?:\\s*(?:[}\\])]|,(?:\\s*(?:${STRUCTURED_KEY}\\s*:|[}\\])])|[ \\t]*(?:\\r|\\n|$)))|[ \\t]*(?:\\r|\\n|$))`,
  'yu',
)
const STRUCTURED_TRUNCATED_TAIL = new RegExp(
  `\\s*,\\s*(?:"(?:[^"\\r\\n\\\\]|\\\\.)*"?|'(?:[^'\\r\\n\\\\]|\\\\.)*'?|${STRUCTURED_IDENT}|0|[1-9]\\d*)?\\s*$`,
  'yu',
)
const STRUCTURED_OBJECT_START = new RegExp(`\\{\\s*(?:\\}|["']|${STRUCTURED_KEY}\\s*:)`, 'yu')
const STRUCTURED_ARRAY_START = /\[\s*(?:\]|["'{\[]|null\b|true\b|false\b|undefined\b|-?\d)/yu

interface StringSpan {
  open: number
  close: number
}

/**
 * Find single-line JSON/JS string value literals (`"..."` or `'...'` following `:` or `[`
 * and terminated by a structured object/array delimiter) in O(N) time so embedded headers
 * stop at their enclosing string's closing quote without mistaking quotes inside raw headers.
 */
function findStructuredStringSpans(text: string): StringSpan[] {
  const spans: StringSpan[] = []
  let prevNonWs = ''
  let noDoubleOnLine = false
  let noSingleOnLine = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '\r' || ch === '\n') {
      noDoubleOnLine = false
      noSingleOnLine = false
      continue
    }
    if ((ch === '"' || ch === "'") && (prevNonWs === ':' || prevNonWs === '[' || prevNonWs === ',')) {
      if ((ch === '"' && noDoubleOnLine) || (ch === "'" && noSingleOnLine)) {
        prevNonWs = ch
        continue
      }
      let j = i + 1
      let found = -1
      while (j < text.length && text[j] !== '\r' && text[j] !== '\n') {
        const inner = text[j]!
        if (inner === '\\') {
          j++
          if (j < text.length && text[j] !== '\r' && text[j] !== '\n') j++
          continue
        }
        if (inner === ch) {
          found = j
          break
        }
        j++
      }
      if (found === -1) {
        if (ch === '"') noDoubleOnLine = true
        else noSingleOnLine = true
        prevNonWs = ch
        continue
      }
      const after = prevNonWs === ':' ? STRUCTURED_AFTER_QUOTE : STRUCTURED_AFTER_ARRAY_QUOTE
      after.lastIndex = found + 1
      if (after.test(text)) {
        spans.push({ open: i, close: found })
        prevNonWs = ch
        i = found
        continue
      }
    }
    if (ch !== ' ' && ch !== '\t') prevNonWs = ch
  }
  return spans
}

/** Scan a balanced `{...}` or `[...]` structured literal (single- or multi-line); returns its end index or -1.
 * When `truncated` is true and a recognizable structured object/array reaches `limit` cleanly, returns `limit`. */
function scanStructuredComposite(
  text: string,
  start: number,
  limit: number,
  truncated: boolean,
  budget: { remaining: number },
): number {
  const stack: Array<'}' | ']'> = []
  let end = start
  while (end < limit) {
    if (budget.remaining <= 0) return -1
    budget.remaining--
    const ch = text[end++]!
    if (ch === '"' || ch === "'") {
      while (end < limit) {
        if (budget.remaining <= 0) return -1
        budget.remaining--
        const inner = text[end++]!
        if (inner === '\\') {
          if (end < limit) {
            end++
            budget.remaining--
          }
        } else if (inner === ch) break
      }
    } else if (ch === '{') {
      stack.push('}')
    } else if (ch === '[') {
      stack.push(']')
    } else if (ch === '}' || ch === ']') {
      if (stack.pop() !== ch) return -1
      if (stack.length === 0) return end
    } else if (ch === ';') {
      return -1
    }
  }
  if (truncated && end === limit && stack.length > 0) {
    const startPattern = text[start] === '{' ? STRUCTURED_OBJECT_START : STRUCTURED_ARRAY_START
    startPattern.lastIndex = start
    if (startPattern.test(text)) return limit
  }
  return -1
}

function matchesStructuredBoundary(text: string, index: number, truncated: boolean): boolean {
  STRUCTURED_QUOTE_END.lastIndex = index
  if (STRUCTURED_QUOTE_END.test(text)) return true
  if (truncated) {
    STRUCTURED_TRUNCATED_TAIL.lastIndex = index
    if (STRUCTURED_TRUNCATED_TAIL.test(text)) return true
  }
  return false
}

/** Best-effort filtering of recognizable credentials; arbitrary prose is not safe. */
export function sanitizedText(value: string): string {
  const truncated = value.length > MAX_TELEMETRY_TEXT
  const bounded = value.slice(0, MAX_TELEMETRY_TEXT)
  const text = bounded.replace(/(?:https?|wss?):\/\/[^\s<>"']+/gi, (url: string, offset: number) =>
    truncated && offset + url.length === bounded.length ? '[redacted truncated URL]' : sanitizedUrl(url))
    .replace(/\bBearer\s+[\w.+\/~=-]+/gi, 'Bearer [redacted]')
  // Start only at a token boundary, consume the key once, then test its name.
  // Matching a keyword inside an unanchored greedy key retries every suffix.
  const fields = /(?<![\w-])(["']?)([\w-]+)(["']?)\s*([:=])(\s*)/g
  const nextColonHeader = /(?:(["'])([\w-]+)\1[ \t]*:|((?:(?:proxy-)?authorization|set-cookie|cookie))[ \t]*:|([\w-]+)[ \t]*:(?:[ \t]|$|\r|\n))/yi
  const structuredScalar = /(?:null|true|false|undefined|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y
  const stringSpans = findStructuredStringSpans(text)
  const compositeBudget = { remaining: text.length + 1 }
  let spanIndex = 0
  const chunks: string[] = []
  let copied = 0
  let match: RegExpExecArray | null
  while ((match = fields.exec(text))) {
    const openQuote = match[1]!
    const name = match[2]!
    const closeQuote = match[3]!
    const separator = match[4]!
    const whitespace = match[5]!
    if (!SENSITIVE_NAME.test(name)) continue
    const start = fields.lastIndex
    const keyStart = match.index + openQuote.length
    while (spanIndex < stringSpans.length && stringSpans[spanIndex]!.close <= keyStart) spanIndex++
    const activeSpan = spanIndex < stringSpans.length && stringSpans[spanIndex]!.open < keyStart && keyStart < stringSpans[spanIndex]!.close
      ? stringSpans[spanIndex]! : null
    if (activeSpan && start >= activeSpan.close) continue
    const limit = activeSpan ? activeSpan.close : text.length
    const isQuotedKey = openQuote !== '' && closeQuote === openQuote
    const isQueryParam = separator === '=' && match.index > 0 && (text[match.index - 1] === '?' || text[match.index - 1] === '&')
    const isWholeLineHeader = WHOLE_LINE_HEADER.test(name) && !isQueryParam
    if (/[\r\n]/.test(whitespace)) {
      nextColonHeader.lastIndex = start
      const nextHeader = nextColonHeader.exec(text)
      if (nextHeader) {
        const nextName = nextHeader[2] ?? nextHeader[3] ?? nextHeader[4] ?? ''
        if ((isWholeLineHeader && separator === ':') || SENSITIVE_NAME.test(nextName)) continue
      }
    }
    let end = start
    const quote = text[start]
    if (quote === '"' || quote === "'") {
      end++
      // Escapes and an unfinished quoted value consume through the bounded end.
      while (end < limit) {
        const character = text[end++]
        if (character === '\\') end = Math.min(limit, end + 1)
        else if (character === quote) break
      }
      if (isWholeLineHeader && !isQuotedKey && separator === ':' && end < limit && text[end] !== '\r' && text[end] !== '\n') {
        STRUCTURED_QUOTE_END.lastIndex = end
        if (activeSpan || !STRUCTURED_QUOTE_END.test(text)) {
          while (end < limit && text[end] !== '\r' && text[end] !== '\n') end++
        }
      }
    } else if (isWholeLineHeader) {
      let structuredEnd = -1
      if (!activeSpan && separator === ':') {
        structuredScalar.lastIndex = start
        const scalar = structuredScalar.exec(text)
        if (scalar) {
          if (matchesStructuredBoundary(text, structuredScalar.lastIndex, truncated)) {
            structuredEnd = structuredScalar.lastIndex
          }
        } else if (quote === '{' || quote === '[') {
          const budgetBefore = compositeBudget.remaining
          const compositeEnd = scanStructuredComposite(text, start, limit, truncated, compositeBudget)
          if (compositeEnd !== -1 && (compositeEnd === limit || matchesStructuredBoundary(text, compositeEnd, truncated))) {
            structuredEnd = compositeEnd
            compositeBudget.remaining = budgetBefore
          }
        }
      }
      if (structuredEnd !== -1) {
        end = structuredEnd
      } else {
        while (end < limit && text[end] !== '\r' && text[end] !== '\n') end++
      }
    } else {
      while (end < limit && !/[\s,;&}]/.test(text[end]!)) end++
    }
    chunks.push(text.slice(copied, start), '[redacted]')
    copied = end
    fields.lastIndex = end
  }
  chunks.push(text.slice(copied))
  return chunks.join('').slice(0, MAX_TELEMETRY_TEXT)
}

export function sanitizedHeaders<T extends string | string[]>(headers: Record<string, T>): Record<string, T> {
  const urlValue = (value: string): string => {
    try {
      // Header URLs can use every relative-reference form, including ../ and //.
      const absolute = new URL(value, 'https://redaction.invalid').href
      const redacted = sanitizedUrl(absolute)
      return /^[a-z][a-z\d+.-]*:/i.test(value) || value.startsWith('//')
        ? redacted : redacted.replace('https://redaction.invalid', '')
    } catch { return '[redacted URL]' }
  }
  const sanitize = (name: string, value: string): string => {
    // URL-bearing header syntax must remain complete for safe parsing.
    if (value.length > MAX_TELEMETRY_TEXT && /^(location|content-location|referer|link|refresh)$/i.test(name)) return '[redacted oversized URL header]'
    if (/^(location|content-location|referer)$/i.test(name)) return urlValue(value)
    if (/^link$/i.test(name)) return value.replace(/<([^<>]+)>/g, (_match, url: string) => `<${urlValue(url)}>`)
    if (/^refresh$/i.test(name)) return value.replace(/(url\s*=\s*)(["']?)(.+?)\2$/i,
      (_match, prefix: string, quote: string, url: string) => `${prefix}${quote}${urlValue(url)}${quote}`)
    return sanitizedText(value)
  }
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name,
    SENSITIVE_NAME.test(name) ? (Array.isArray(value) ? ['[redacted]'] : '[redacted]')
      : Array.isArray(value) ? value.map(item => sanitize(name, item)) : sanitize(name, value),
  ])) as Record<string, T>
}

/** Only successful top-level ordinary pages are candidates for next-launch restore. */
export function restorableUrl(value: string): string | null {
  const url = parseSafeHttpUrl(value)
  if (url.hash || [...url.searchParams.keys()].some(name => SENSITIVE_QUERY.test(name))) return null
  url.search = ''
  return url.href
}
