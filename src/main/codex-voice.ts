import type { Terminal } from '@xterm/xterm'
import { sessionBrowserAllowed, type SessionToolsPolicy } from './session-tools-policy.js'

export const VOICE_RETRY_DELAYS = [1000, 2000, 4000] as const
export const VOICE_START_TIMEOUT = 90_000

export function supportsVoiceRetry(tab: SessionToolsPolicy & { status: string }, windows: boolean): boolean {
  return windows && tab.cli === 'codex' && tab.status === 'running' && sessionBrowserAllowed(tab)
}

const FAILURE = '■ Failed to start voice mode: voice transport could not connect'

/** Codex 0.180 on Windows has a borderless prompt. Accept only a bare command or
 * a genuinely empty prompt, including its dim hint. Never infer success from silence. */
export function voiceFrame(terminal: Pick<Terminal, 'buffer' | 'cols' | 'rows' | 'modes'>) {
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

  // Ignore viewport scrolling. Include nearby scrollback for the baseline, but
  // require the diagnostic itself on the live screen just above the prompt.
  const rows: string[] = []
  const first = Math.max(0, buffer.baseY - 32)
  for (let i = first; i < buffer.baseY + terminal.rows; i++) {
    rows.push(buffer.getLine(i)?.translateToString(true).trim() ?? '')
  }
  const screen = rows.slice(buffer.baseY - first)
  const live = screen.some(row => /^voice\s+[●◌]\s+(listening|speaking|muted|heard)\b/.test(row))
  const connecting = screen.some(row => /^voice\s+.*(?:connecting|\/voice stop)/.test(row))
  const history = rows.slice(0, cursor - first).join(' ').replace(/\s+/g, ' ')
  const failures = history.split(FAILURE).length - 1
  const stops = history.match(/Voice conversation (?:started\.|ended|is still stopping\.)/g)?.length ?? 0
  const before = screen.slice(0, buffer.cursorY).filter(Boolean)
  if (before.at(-1)?.replace(/\s+/g, ' ') === 'Local ctrl+x b cycle') before.pop()
  const marker = before.findLastIndex(line => line.startsWith('■ '))
  const failed = empty && !live && !connecting && marker >= 0 && before.slice(marker).join(' ') === FAILURE
  return { command: command && !live && !connecting, failures, failed, live, stops }
}
