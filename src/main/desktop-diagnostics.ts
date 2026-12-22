import type { CopilotResolution, DesktopSessionTab } from './types.js'

const marker = '[REDACTED]'
const assignment = /\b(?:[A-Z][A-Z0-9_]*_)?(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_?KEY|ACCESS_?KEY)\s*[:=]\s*/
const flag = /(?:^|[\s,;|&])--?(?:api[-_]?key|access[-_]?token|token|secret|password|passwd|private[-_]?key|access[-_]?key)(?:=|\s+)/
const quotedStart = new RegExp('(?:' + assignment.source + '|' + flag.source + ')([\'"])', 'gim')
const assignmentValue = new RegExp('(' + assignment.source + ')([^\\s,;&]+)', 'gi')
const flagValue = new RegExp('(' + flag.source + ')(\\S+)', 'gim')

// Identify fields on the original text. Replacing a quoted value and its suffix first
// could consume the key of an adjacent secret, leaving its contents unrecognizable.
function maskFields(value: string): string {
  const spans: { start: number; end: number }[] = []
  for (const match of value.matchAll(quotedStart)) {
    const quote = match[1]!
    const start = match.index + match[0].length - 1
    let close = start + 1
    // Each opening quote is unescaped, so the scan stops by the next opener of its kind.
    while (close < value.length && value[close] !== quote) {
      close += value[close] === '\\' ? 2 : 1
    }
    if (close >= value.length) {
      const lineEnd = value.indexOf('\n', start)
      spans.push({ start, end: lineEnd < 0 ? value.length : lineEnd })
    } else {
      spans.push({ start, end: close + 1 })
    }
  }
  for (const field of [
    /("(?:apiKey|accessToken|token|secret|password|privateKey)"\s*:\s*")(?:[^"\\]|\\[\s\S])*/gi,
    /\b(authorization\s*[:=]\s*bearer\s+)[^\s,;]+/gi,
    /\b(authorization\s*[:=]\s*basic\s+)[A-Za-z0-9+/=]+/gi,
    /\b((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi,
    /([?&](?:api[_-]?key|access[_-]?token|token)=)[^&#\s]*/gi,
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
    if (span.start >= end) result += value.slice(end, span.start) + marker
    end = Math.max(end, span.end)
  }
  return result + value.slice(end)
}

// Only preserve punctuation after a complete marker through this rule's delimiter.
function maskValue(_match: string, prefix: string, value: string): string {
  const suffix = value.startsWith(marker) ? value.slice(marker.length) : ''
  return prefix + marker + (/^[.,;:!?&)\]}>'"\x60]*$/.test(suffix) ? suffix : '')
}

export function redactDiagnosticText(value: string): string {
  return maskFields(value)
    .replace(assignmentValue, maskValue)
    .replace(flagValue, maskValue)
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
