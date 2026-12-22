import type { CopilotResolution, DesktopSessionTab } from './types.js'

const marker = '[REDACTED]'
const assignment = /\b(?:[A-Z][A-Z0-9_]*_)?(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_?KEY|ACCESS_?KEY)\s*[:=]\s*/gi
const flag = /(?<=^|[\s,;|&])--?(?:api[-_]?key|access[-_]?token|token|secret|password|passwd|private[-_]?key|access[-_]?key)(?:=|\s+)/gi
const query = /[?&](?:api[_-]?key|access[_-]?token|token)=/gi

// Identify fields on the original text. Replacing a quoted value and its suffix first
// could consume the key of an adjacent secret, leaving its contents unrecognizable.
function maskFields(value: string): string {
  const spans: { start: number; end: number }[] = []
  for (const [key, delimiter] of [[assignment, /[\s,;&]/], [flag, /\s/], [query, /[&#\s]/]] as const) {
    let scanned = 0
    for (const match of value.matchAll(key)) {
      const start = match.index + match[0].length
      const quote = value[start]
      let end = start
      if (quote === '"' || quote === "'") {
        end++
        // Each opener is unescaped, so a quoted scan stops by the next opener of its kind.
        while (end < value.length && value[end] !== quote) end += value[end] === '\\' ? 2 : 1
        if (end >= value.length) {
          const lineEnd = value.indexOf('\n', start)
          spans.push({ start, end: lineEnd < 0 ? value.length : lineEnd })
          continue
        }
        end++
      } else if (value.startsWith(marker, start)) {
        end += marker.length
      }
      // Nested assignments can share one long suffix. Scan it once per delimiter.
      if (end < scanned) continue
      // A quoted value or exact marker can have closing punctuation. Mask everything
      // else attached to it and never exempt a credential just because it starts with a marker.
      let limit = end
      while (limit < value.length && !delimiter.test(value[limit]!)) limit++
      scanned = limit
      if (end === start || !/^[.,;:!?&)\]}>'"\x60]*$/.test(value.slice(end, limit))) end = limit
      if (end > start || key === query) spans.push({ start, end })
    }
  }
  for (const field of [
    /("(?:apiKey|accessToken|token|secret|password|privateKey)"\s*:\s*")(?:[^"\\]|\\[\s\S])*/gi,
    /\b(authorization\s*[:=]\s*bearer\s+)[^\s,;]+/gi,
    /\b(authorization\s*[:=]\s*basic\s+)[A-Za-z0-9+/=]+/gi,
    /\b((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi,
    /(https?:\/\/)[^@\s/]+(?=@)/gi,
    // A patch can contain megabytes on a single line. Scan a possible URI scheme once, instead
    // of retrying its entire suffix at every letter. Preserve any punctuation preceding it.
    /(?<![a-z0-9+.-])([0-9+.-]*[a-z][a-z0-9+.-]*:\/\/)[^@\s/:]*:[^@\s/]*(?=@)/gi,
  ]) {
    for (const match of value.matchAll(field)) {
      spans.push({ start: match.index + match[1]!.length, end: match.index + match[0].length })
    }
  }
  // A literal backslash before a closing quote can also look like an escape. Mask
  // the union of overlapping values rather than trusting either interpretation.
  let result = ''
  let end = 0
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    if (span.end <= end) continue
    if (span.start >= end) result += value.slice(end, span.start) + marker
    end = span.end
  }
  return result + value.slice(end)
}

export function redactDiagnosticText(value: string): string {
  // Overlapping masks can remove a delimiter (for example a comma in URL credentials).
  // Confirm the result is stable before it is persisted. Bound the work on hostile input.
  for (let pass = 0; pass < 3; pass++) {
    const masked = redactPass(value)
    if (masked === value) return masked
    value = masked
  }
  return marker
}

function redactPass(value: string): string {
  return maskFields(value)
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED]')
    .replace(/\bgh[opsur]_[A-Za-z0-9]{16,}\b/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]')
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
}

export interface DiagnosticsInput {
  desktopVersion: string
  resolution: CopilotResolution | null
  activeWorkspace: string | null
  tabs: readonly Pick<DesktopSessionTab, 'title' | 'status' | 'processId'>[]
  recentLogs: readonly string[]
  error: string | null
}

export function formatDesktopDiagnostics(input: DiagnosticsInput, generatedAt = new Date()): string {
  const lines = [
    'Copilot CLI Desktop diagnostics',
    `Generated: ${generatedAt.toISOString()}`,
    `Desktop version: ${input.desktopVersion}`,
    `Copilot CLI resolution: ${input.resolution
      ? `${input.resolution.kind} (${input.resolution.command}) version ${input.resolution.version ?? 'unknown'}`
      : 'not attempted yet'}`,
    ...(input.resolution?.error ? [`Resolution error: ${input.resolution.error}`] : []),
    `Active workspace: ${input.activeWorkspace ?? 'not selected'}`,
    `Error: ${input.error ?? 'none'}`,
    '',
    'Session tabs:',
    ...(input.tabs.length > 0
      ? input.tabs.map((tab) => `  - ${tab.title}: ${tab.status} (pid ${tab.processId ?? 'n/a'})`)
      : ['  (none)']),
    '',
    'Recent output:',
    ...(input.recentLogs.length > 0 ? input.recentLogs : ['(none)']),
  ]
  return `${redactDiagnosticText(lines.join('\n'))}\n`
}
