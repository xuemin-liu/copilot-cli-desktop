import type { Terminal } from '@xterm/xterm'
import { sessionBrowserAllowed, type SessionToolsPolicy } from './session-tools-policy.js'

export const VOICE_RETRY_DELAYS = [1000, 2000, 4000] as const
export const VOICE_START_TIMEOUT = 90_000

export function supportsVoiceRetry(tab: SessionToolsPolicy & { status: string }, windows: boolean): boolean {
  return windows && tab.cli === 'codex' && tab.status === 'running' && sessionBrowserAllowed(tab)
}

export interface VoiceTerminal extends Pick<Terminal, 'buffer' | 'cols' | 'rows' | 'modes'> {
  registerMarker(offset: number): { line: number; isDisposed: boolean; dispose(): void } | undefined
}

const FAILURE = '■ Failed to start voice mode: voice transport could not connect'

/** Codex 0.180 on Windows has a borderless prompt. Accept only a bare command or
 * a genuinely empty prompt, including its dim hint. Never infer success from silence. */
export function voiceFrame(terminal: VoiceTerminal) {
  const { active: buffer } = terminal.buffer
  if (!terminal.modes.bracketedPasteMode || buffer.type !== 'normal' || terminal.modes.synchronizedOutputMode) return null
  const cursor = buffer.baseY + buffer.cursorY
  const prompt = buffer.getLine(cursor)
  const text = prompt?.translateToString(true).trimEnd() ?? ''
  const command = /^[›»] \/voice$/.test(text) && buffer.cursorX === 8
  let empty = buffer.cursorX === 2 && /^[›»]( |$)/.test(text)
  for (let x = 1; empty && x < terminal.cols; x++) {
    const cell = prompt?.getCell(x)
    if (cell?.getChars().trim() && !cell.isDim()) empty = false
  }

  const screen = Array.from({ length: terminal.rows }, (_, y) =>
    buffer.getLine(buffer.baseY + y)?.translateToString(true).trim() ?? '')
  const live = screen.some(row => /^voice\s+[●◌]\s+(listening|speaking|muted|heard)\b/.test(row))
  const connecting = screen.some(row => /^voice\s+.*(?:connecting|\/voice stop)/.test(row))
  const history = screen.slice(0, buffer.cursorY)
  const failures: number[] = []
  const stops: number[] = []
  for (const [y, row] of history.entries()) {
    if (row.startsWith('■ ') && history.slice(y, y + 6).join(' ').replace(/\s+/g, ' ').startsWith(FAILURE)) failures.push(y)
    if (/Voice conversation (?:started\.|ended|is still stopping\.)/.test(row)) stops.push(y)
  }
  const before = history.filter(Boolean)
  if (before.at(-1)?.replace(/\s+/g, ' ') === 'Local ctrl+x b cycle') before.pop()
  const marker = before.findLastIndex(line => line.startsWith('■ '))
  const failed = empty && !live && !connecting && marker >= 0 && before.slice(marker).join(' ') === FAILURE

  // Track how many old events are still on screen. An xterm marker follows the
  // prompt through scrolls, including a zero-scrollback PTY and a full renderer
  // buffer where baseY alone no longer changes. A clear can remove the marker;
  // in that case still require a count increase, never guess at a scroll.
  const mark = () => {
    const anchor = terminal.registerMarker(0)
    const y = buffer.cursorY
    const remaining = (events: number[]) => {
      if (!anchor || anchor.isDisposed) return events.length
      const scrolled = y - (anchor.line - buffer.baseY)
      return events.filter(row => row >= scrolled).length
    }
    return {
      get failures() { return remaining(failures) },
      get stops() { return remaining(stops) },
      dispose: () => anchor?.dispose(),
    }
  }
  return { command: command && !live && !connecting, failures: failures.length, stops: stops.length, failed, live, mark }
}

export type VoiceBaseline = ReturnType<NonNullable<ReturnType<typeof voiceFrame>>['mark']>
