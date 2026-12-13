import type { PermissionPreset } from './permission-presets.js'
import type { SessionActivity } from './session-activity.js'
import type { SessionLifecycleStatus } from './types.js'
import { sessionCliLabel, type OtherCli } from './session-cli.js'

/**
 * A task the desktop composed (the Git panel's "Resolve with Copilot") is typed into the session and sent only when that
 * cannot disturb anything, the same moment `/rename` waits for. Otherwise the renderer pastes it into the prompt box and the
 * person presses Enter.
 * - `sent`: typed and submitted.
 * - `busy`: not now (mid-turn, a draft in the prompt box, a key just pressed, no bracketed paste); paste it instead.
 * - `refused`: the session cannot do the task at all; `message` says why.
 */
export type SessionTaskSend = { result: 'sent' } | { result: 'busy'; message: string } | { result: 'refused'; message: string }

export interface SessionTaskState {
  /** Set when the tab runs another CLI: it never takes a task. */
  cli?: OtherCli | undefined
  status: SessionLifecycleStatus
  activity: SessionActivity | null
  /** Before any turn there is no activity yet; the prompt's footer is on screen. */
  promptVisible: boolean
  preset: PermissionPreset | null
  sideChat: boolean
  remote: boolean
  /** The prompt box may hold something the person typed. */
  draft: boolean
  /** A key was pressed in the last moment. */
  recentInput: boolean
  /** Still on the resume picker, where typed text would pick something. */
  picker: boolean
  /** A command may have opened a dialog, which would take typed text and choose something on Enter. */
  dialog: boolean
  /** The desktop is already typing into this session (a `/rename`). */
  typing: boolean
  /** The terminal has bracketed paste on, so a multi-line task arrives as one paste instead of a line at a time. */
  bracketedPaste: boolean
}

const MAX_TASK_CHARS = 12_000
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

// Terminal-generated attributes, status, cursor, focus and colour replies cannot type a prompt or choose a session.
// Deliberately exclude mouse/navigation events, arbitrary OSC payloads, and any reply mixed with ordinary input.
const TERMINAL_REPLIES = /\x1b\[(?:[?>]?[\d;]*c|\??\d+;\d+R|\??[\d;]*\$y|\??\d+n|[IO])|\x1b\](?:(?:10|11);|4;\d+;)rgb:[\da-fA-F]{1,4}\/[\da-fA-F]{1,4}\/[\da-fA-F]{1,4}(?:\x07|\x1b\\)/g
export function isTerminalReply(data: string): boolean {
  return data.length > 0 && data.replace(TERMINAL_REPLIES, '') === ''
}

// A mouse report (SGR form): button code, column, row, then M (down or move) or m (up). In the code, 32 means the pointer
// moved and 64 means the wheel turned.
const MOUSE_REPORTS = /\x1b\[<(\d+);\d+;\d+[Mm]/g

/**
 * Input that cannot be the person answering a prompt: the terminal's own replies and focus reports, and mouse reports
 * for a pointer that only moved or a wheel that turned. A mouse button going down or up is not passive, because a
 * click can choose an option.
 */
export function isPassiveTerminalInput(data: string): boolean {
  if (data.length === 0) return false
  const rest = data.replace(MOUSE_REPORTS, (report: string, code: string) => (Number(code) & (32 | 64)) !== 0 ? '' : report)
  return rest === '' || isTerminalReply(rest)
}

/** Why the session can never take a task that edits files and runs Git, or null when it can. The renderer shows it on the
 * button; main checks it again before typing anything. A task that only asks for an answer (a meeting's review round) passes
 * `needsWrite: false`, so read-only sessions and side chats can take it. */
export function sessionTaskBlocker(session: Pick<SessionTaskState, 'status' | 'preset' | 'sideChat' | 'remote' | 'cli'>, needsWrite = true): string | null {
  // Tasks are typed into Copilot's prompt box and followed in its event log; another CLI's tab has neither.
  if (session.cli) return `Tasks go to Copilot sessions; this one runs ${sessionCliLabel(session.cli)}.`
  if (session.remote) return 'This session runs on another machine, so it cannot work in this folder.'
  if (needsWrite && session.sideChat) return 'A side chat cannot edit files or run Git. Use its main session.'
  if (needsWrite && session.preset === 'read-only') return 'This session is read-only, so it cannot edit files or run Git. Start a session that can.'
  if (session.status !== 'running' && session.status !== 'approval-needed') return 'This session is not running. Start or resume it first.'
  return null
}

export function sessionTaskDecision(state: SessionTaskState, needsWrite = true): SessionTaskSend {
  const blocker = sessionTaskBlocker(state, needsWrite)
  if (blocker) return { result: 'refused', message: blocker }
  const idle = state.activity === 'idle' || (state.activity === null && state.promptVisible)
  if (state.status === 'approval-needed' || !idle) return { result: 'busy', message: 'Copilot is busy.' }
  if (state.picker || state.dialog || state.typing || state.draft || state.recentInput) return { result: 'busy', message: 'The prompt box is in use.' }
  if (!state.bracketedPaste) return { result: 'busy', message: 'The task has several lines, and this terminal would send each one on its own.' }
  return { result: 'sent' }
}

/** The task as one bracketed paste: bounded, with control characters (and so any paste-end marker) removed. Enter follows separately. */
export function taskPasteSequence(text: string,maximumChars=MAX_TASK_CHARS): string {
  // Only main chooses a larger cap for already bounded meeting material or transfers. Ordinary composed tasks retain 12,000.
  const bounded = text.slice(0, Math.min(1_000_000,maximumChars)).replace(/\r\n?/g, '\n').replace(CONTROL_CHARS, '')
  return `\u001b[200~${bounded}\u001b[201~`
}

const TERMINAL_CONTROL = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|[\u0000- \u007f]/g
const DIALOG_HINTS = /esc(?:ape)?(?:to)?(?:close|cancel|back)|enter(?:to)?(?:select|open|confirm)|tonavigate|↑\/↓/i

/**
 * Whether a dialog (`/model`, `/help`, a picker) has drawn its key hints since the prompt's footer last did. A dialog takes typed
 * keys, and Enter chooses something in it, so nothing may be typed then. A missing footer proves nothing, since a command that
 * only prints (`/add-dir`) does not draw it again; a hint is the evidence. Only for right after a command, when one is possible.
 */
export function dialogOnScreen(output: string): boolean {
  const at = output.lastIndexOf('open sidebar')
  return DIALOG_HINTS.test(output.slice(at < 0 ? 0 : at).replace(TERMINAL_CONTROL, ''))
}

/** Tracks DECSET 2004 (bracketed paste) across output chunks, which may split the sequence anywhere. */
export class BracketedPasteTracker {
  private tail = ''
  on = false

  note(data: string): void {
    const text = this.tail + data
    const enabled = text.lastIndexOf('\u001b[?2004h')
    const disabled = text.lastIndexOf('\u001b[?2004l')
    if (enabled !== disabled) this.on = enabled > disabled
    this.tail = text.slice(-7)
  }
}
