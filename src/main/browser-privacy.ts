import { parseSafeHttpUrl } from './external-targets.js'
import { MAX_TELEMETRY_TEXT, SENSITIVE_QUERY, sanitizedUrl } from './browser-url-sanitize.js'

export { MAX_TELEMETRY_TEXT, sanitizedUrl }

const SENSITIVE_NAME = /auth|token|secret|api[-_]?key|cookie|csrf|xsrf|session|credential|password/i
const WHOLE_LINE_HEADER = /^(?:(?:proxy-)?authorization|set-cookie|cookie)$/i
const STRUCTURED_KEY = '(?:"(?:[^"\\r\\n\\\\]|\\\\.)*"|\'(?:[^\'\\r\\n\\\\]|\\\\.)*\'|[\\w-]+)'
const STRUCTURED_AFTER_QUOTE = new RegExp(
  `[ \\t]*(?:[}\\])]|,(?:[ \\t]*(?:${STRUCTURED_KEY}[ \\t]*:|[}\\]\\)])|[ \\t]*(?:\\r|\\n|$)))`,
  'y',
)
const STRUCTURED_QUOTE_END = new RegExp(
  `[ \\t]*(?:[}\\])]|,(?:[ \\t]*(?:${STRUCTURED_KEY}[ \\t]*:|[}\\]\\)])|[ \\t]*(?:\\r|\\n|$))|(?:\\r|\\n|$))`,
  'y',
)

/** Scan a single-line balanced `{...}` or `[...]` literal; returns the end index if balanced, else -1. */
function scanInlineComposite(text: string, start: number): number {
  let depth = 0
  let end = start
  while (end < text.length && text[end] !== '\r' && text[end] !== '\n') {
    const ch = text[end++]!
    if (ch === '"' || ch === "'") {
      while (end < text.length && text[end] !== '\r' && text[end] !== '\n') {
        const inner = text[end++]!
        if (inner === '\\') {
          if (end < text.length && text[end] !== '\r' && text[end] !== '\n') end++
        } else if (inner === ch) break
      }
    } else if (ch === '{' || ch === '[') {
      depth++
    } else if (ch === '}' || ch === ']') {
      depth--
      if (depth === 0) return end
      if (depth < 0) return -1
    }
  }
  return -1
}

/**
 * Scan the remainder of a whole-line header value through `\r`/`\n`, stopping before an unmatched
 * enclosing string quote that terminates a JSON/JS string property (e.g. `"Cookie: a=1","Authorization":`).
 */
function scanWholeLineHeaderValue(text: string, start: number): number {
  let end = start
  let inQuote: '"' | "'" | null = null
  while (end < text.length && text[end] !== '\r' && text[end] !== '\n') {
    const ch = text[end]!
    if (ch === '\\') {
      end++
      if (end < text.length && text[end] !== '\r' && text[end] !== '\n') end++
      continue
    }
    if (inQuote !== null) {
      end++
      if (ch === inQuote) inQuote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      STRUCTURED_AFTER_QUOTE.lastIndex = end + 1
      if (STRUCTURED_AFTER_QUOTE.test(text)) return end
      inQuote = ch
    }
    end++
  }
  return end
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
      while (end < text.length) {
        const character = text[end++]
        if (character === '\\') end = Math.min(text.length, end + 1)
        else if (character === quote) break
      }
      if (isWholeLineHeader && !isQuotedKey && separator === ':' && end < text.length && text[end] !== '\r' && text[end] !== '\n') {
        STRUCTURED_QUOTE_END.lastIndex = end
        if (!STRUCTURED_QUOTE_END.test(text)) {
          end = scanWholeLineHeaderValue(text, end)
        }
      }
    } else if (isWholeLineHeader) {
      let structuredEnd = -1
      if (separator === ':') {
        structuredScalar.lastIndex = start
        const scalar = structuredScalar.exec(text)
        if (scalar) {
          STRUCTURED_QUOTE_END.lastIndex = structuredScalar.lastIndex
          if (STRUCTURED_QUOTE_END.test(text)) structuredEnd = structuredScalar.lastIndex
        } else if (quote === '{' || quote === '[') {
          const compositeEnd = scanInlineComposite(text, start)
          if (compositeEnd !== -1) {
            STRUCTURED_QUOTE_END.lastIndex = compositeEnd
            if (STRUCTURED_QUOTE_END.test(text)) structuredEnd = compositeEnd
          }
        }
      }
      end = structuredEnd !== -1 ? structuredEnd : scanWholeLineHeaderValue(text, start)
    } else {
      while (end < text.length && !/[\s,;&}]/.test(text[end]!)) end++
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
