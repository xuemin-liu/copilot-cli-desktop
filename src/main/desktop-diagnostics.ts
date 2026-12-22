import type { CopilotResolution, DesktopSessionTab } from './types.js'

const marker = '[REDACTED]'
const assignment = /\b(?:[A-Z][A-Z0-9_]*_)?(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_?KEY|ACCESS_?KEY)\s*[:=]\s*/
const flag = /(?:^|\s)--?(?:api[-_]?key|access[-_]?token|token|secret|password|passwd|private[-_]?key|access[-_]?key)(?:=|\s+)/
const quotedStart = new RegExp('(?:' + assignment.source + '|' + flag.source + ')([\'"])', 'gim')
const assignmentValue = new RegExp('(' + assignment.source + ')([^\\s,;&]+)', 'gi')
const flagValue = new RegExp('(' + flag.source + ')(\\S+)', 'gim')

// Mask quoted spans before consuming unquoted suffixes. Match each key independently so
// an adjacent assignment or an ambiguous backslash cannot hide the next key from the scan.
function maskQuotedValues(value: string): string {
  let result = ''
  let end = 0
  for (const match of value.matchAll(quotedStart)) {
    const quote = match[1]!
    const start = match.index + match[0].length - 1
    let close = start + 1
    while (close < value.length && value[close] !== quote) {
      close += value[close] === '\\' ? 2 : 1
    }
    // Every opening quote is unescaped, so each scan stops by the next opener of its kind.
    // A shell single quote can close after a literal backslash. Keep the following flag
    // separate even if its opening quote looked like the end of the previous secret.
    if (start === end - 1 && value[match.index - 1] === quote && value[match.index - 2] === '\\') {
      result += match[0].slice(0, -1) + marker
    } else if (start >= end) {
      result += value.slice(end, start) + marker
    }
    if (close >= value.length) {
      const lineEnd = value.indexOf('\n', start)
      end = Math.max(end, lineEnd < 0 ? value.length : lineEnd)
    } else {
      end = Math.max(end, close + 1)
    }
  }
  return result + value.slice(end)
}

// Only preserve punctuation after a complete marker through this rule's delimiter.
function maskValue(_match: string, prefix: string, value: string): string {
  const suffix = value.startsWith(marker) ? value.slice(marker.length) : ''
  return prefix + marker + (/^[.,;:!?&)\]}>'"\x60]*$/.test(suffix) ? suffix : '')
}

export function redactDiagnosticText(value: string): string {
  return maskQuotedValues(value)
    .replace(assignmentValue, maskValue)
    .replace(flagValue, maskValue)
    .replace(/("(?:apiKey|accessToken|token|secret|password|privateKey)"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED]"')
    .replace(/\b(authorization\s*[:=]\s*bearer\s+)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/\b(authorization\s*[:=]\s*basic\s+)[A-Za-z0-9+/=]+/gi, '$1[REDACTED]')
    .replace(/\b((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:api[_-]?key|access[_-]?token|token)=)[^&#\s]*/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^@\s/]+@/gi, '$1[REDACTED]@')
    // A patch can contain megabytes on a single line. Scan a possible URI scheme once, instead
    // of retrying its entire suffix at every letter. Preserve any punctuation preceding it.
    .replace(/(?<![a-z0-9+.-])([0-9+.-]*[a-z][a-z0-9+.-]*:\/\/)[^@\s/:]*:[^@\s/]*@/gi, '$1[REDACTED]@')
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
