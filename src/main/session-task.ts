import type { PermissionPreset } from './permission-presets.js'
import type { SessionActivity } from './session-activity.js'
import type { SessionLifecycleStatus } from './types.js'
import { sessionCliLabel, type OtherCli } from './session-cli.js'
import type { PerCliConfig } from './agent-cli-settings.js'
import type { Composer } from './terminal-activity.js'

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

/** Why a session cannot be asked to change files, or undefined when it can. */
export function fixBlocker(tab: { cli?: OtherCli | undefined; sessionPermissionPreset?: PermissionPreset | null | undefined
  otherCliConfig?: PerCliConfig | undefined; sideChat?: boolean | undefined; reviewer?: unknown; tempReviewer?: unknown }): string | undefined {
  const { approval, sandbox } = tab.otherCliConfig ?? {}
  const readsOnly = tab.sideChat || tab.reviewer || tab.tempReviewer ||
    (tab.cli ? approval === 'plan' || (tab.cli === 'codex' && sandbox === 'read-only' && approval !== 'allow-all') : tab.sessionPermissionPreset === 'read-only')
  return readsOnly ? 'This session can only read files. Switch to a session that can edit them to ask for a fix.' : undefined
}

export const MAX_TASK_CHARS = 12_000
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

/** Enough of a pasted task to recognise it when the CLI shows only its end. */
const MIN_PASTE_EVIDENCE = 60

/**
 * Whether the prompt box shows exactly the text just pasted into a box that was empty: the CLI's own marker for a long paste,
 * with the size it reports, or the text itself. A box too small for the text shows its end.
 */
export function pasteLanded(composer: Composer | null, pasted: string,
  { requireClipEvidence = false, visibleRows, canWrap }: {
    requireClipEvidence?: boolean; visibleRows?: readonly string[]; canWrap?: (row: number, spaces: number) => boolean
  } = {}): boolean {
  if (composer?.state !== 'text' || !composer.cursorAtEnd) return false
  const text = pasted.replace(/\r\n?/g, '\n').replace(CONTROL_CHARS, '')
  const breaks = text.split('\n').length - 1
  if (requireClipEvidence && composer.text.startsWith('[Paste')) {
    const marker = /^\[Paste#\d+-(\d+)lines\]$/.exec(composer.text)
    return !!marker && breaks >= 10 && Number(marker[1]) === breaks + 1
  }
  const lines = /^\[Past(?:e|edtext)#\d+(?:[+-](\d+)lines?)?\]$/i.exec(composer.text)
  if (lines) return lines[1] === undefined || Number(lines[1]) === breaks || Number(lines[1]) === breaks + 1
  const chars = /^\[PastedContent(\d+)chars\]$/i.exec(composer.text)
  if (chars) return Number(chars[1]) === text.length || Number(chars[1]) === [...text].length
  // A WSL delivery identifier occupies its own logical line. Compare the
  // actual displayed rows in order, allowing the CLI to wrap a line and
  // trim trailing blanks, never to remove spaces inside a filename.
  const whole = text.replace(/\s+/g, '')
  if (!whole || (composer.text !== whole && ((requireClipEvidence && !composer.clipped)
    || composer.text.length < MIN_PASTE_EVIDENCE || !whole.endsWith(composer.text)))) return false
  if (visibleRows) {
    // For a height-limited box, locate the displayed suffix in the original
    // text before comparing the spaces and line boundaries within it.
    let start = 0
    if (composer.text !== whole) {
      let hidden = whole.length - composer.text.length
      while (hidden > 0 && start < text.length) if (!/\s/.test(text[start++]!)) hidden--
      while (start < text.length && /\s/.test(text[start]!)) start++
    }
    let rest = text.slice(start).replace(/\t/g, '    ').replace(/ +$/gm, '')
    let continuation = false
    for (const [index, row] of visibleRows.entries()) {
      const shown = (continuation || (start && index === 0) ? row.trimStart() : row).trimEnd()
      if (!rest.startsWith(shown)) return false
      rest = rest.slice(shown.length)
      continuation = !!rest && !rest.startsWith('\n')
      if (continuation) {
        const spaces = /^ */.exec(rest)![0].length
        if (!canWrap?.(index, spaces)) return false
        rest = rest.slice(spaces)
      } else if (rest) rest = rest.slice(1)
      else if (index !== visibleRows.length - 1) return false
    }
    return rest === '' && text !== ''
  }
  return true
}

/** The whole text of held keys, for the person to copy: without cursor keys, terminal replies and other controls. */
export function heldKeysText(held: readonly string[]): string {
  // An Alt shortcut arrives as one input of its own.
  const input = held.filter(data => !/^\x1b[^\x1b]$/.test(data)).join('')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1bO[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\r\n?/g, '\n')
  let text: string[] = []
  for (const char of input) {
    if (char === '\x7f' || char === '\b') text.pop()
    else if (char === '\x03') text = []
    else if (char >= ' ' || char === '\n' || char === '\t') text.push(char)
  }
  return text.join('').trimEnd()
}

export type NotesRequestPasteReason = 'busy' | 'draft' | 'unverified'

export interface NotesRequestState {
  /** From the session's own log for host Copilot, and from the screen for other sessions. */
  turnRunning: boolean
  tabStatus: SessionLifecycleStatus | null
  sessionStatus: SessionLifecycleStatus
  acceptsInput: boolean
  bracketedPaste: boolean
  activeOwner: boolean
  sameRecipient: boolean
  composer: Composer | null
  trustBlocked: boolean
  draftEmpty: boolean
  draftQuiet: boolean
  beforeFirstEnter: boolean
  approvalPending: boolean
  /** The paste may still be repainting approval-like text. Never authorizes Enter. */
  approvalEchoPending?: boolean
  awaitingConversation: boolean
  dialogOpen: boolean
  inputTransitionPending: boolean
  heldInput: boolean
  reservedTurn: boolean
  bridgeReady: boolean
  /** Only a WSL inline question that needed extra verification carries this through Enter. */
  wslProof?: 'idle' | 'active' | 'unavailable' | 'changed' | 'expired'
}

/** Keep the existing paste reason priority, but retain every failed check without retaining the composer text. */
export function notesRequestChecks(state: NotesRequestState) {
  const checks: [keyof NotesRequestState, NotesRequestPasteReason, boolean][] = [
    ['turnRunning', 'busy', !state.turnRunning],
    ['tabStatus', 'busy', state.tabStatus === 'running'],
    ['sessionStatus', 'busy', state.sessionStatus === 'running'],
    ['approvalPending', 'busy', !state.approvalPending],
    ['inputTransitionPending', 'busy', !state.inputTransitionPending],
    ['heldInput', 'busy', !state.heldInput],
    ['reservedTurn', 'busy', !state.reservedTurn],
    ['draftEmpty', 'draft', state.draftEmpty],
    ['composer', state.composer?.state === 'text' ? 'draft' : 'unverified', state.composer?.state === 'empty'],
    ['acceptsInput', 'unverified', state.acceptsInput],
    ['bracketedPaste', 'unverified', state.bracketedPaste],
    ['activeOwner', 'unverified', state.activeOwner],
    ['sameRecipient', 'unverified', state.sameRecipient],
    ['trustBlocked', 'unverified', !state.trustBlocked],
    ['draftQuiet', 'unverified', state.draftQuiet],
    ['beforeFirstEnter', 'unverified', !state.beforeFirstEnter],
    ['awaitingConversation', 'unverified', !state.awaitingConversation],
    ['dialogOpen', 'unverified', !state.dialogOpen],
    ['bridgeReady', 'unverified', state.bridgeReady],
    ['wslProof', 'unverified', state.wslProof === undefined || state.wslProof === 'idle'],
  ]
  const failed = checks.filter(([, , passed]) => !passed)
  return { reason: failed[0]?.[1] ?? null, failed: failed.map(([name]) => name) }
}

export function notesRequestBlocker(state: NotesRequestState): NotesRequestPasteReason | null {
  return notesRequestChecks(state).reason
}

function notesRecipientUnchanged(state: NotesRequestState): boolean {
  return !state.turnRunning && state.acceptsInput && state.bracketedPaste && state.activeOwner && state.sameRecipient
    && !state.trustBlocked && !state.dialogOpen && !state.inputTransitionPending && !state.reservedTurn && state.bridgeReady
    && (state.wslProof === undefined || state.wslProof === 'idle')
}

/** Whether Enter would still reach the session, conversation and window the paste went to. */
export function notesRequestUnchanged(state: NotesRequestState): boolean {
  return state.tabStatus === 'running' && state.sessionStatus === 'running' && !state.approvalPending && notesRecipientUnchanged(state)
}

/** `typed` is what the person typed meanwhile, which was not passed on. */
export type NotesRequestSubmit =
  | { result: 'sent'; typed?: string }
  /** The text is in the box, but was not seen there in time: the person checks it and presses Enter. */
  | { result: 'pasted'; typed?: string }
  /** The session or its window changed after the paste, or the request ended: nothing was submitted. */
  | { result: 'changed'; typed?: string }
  /** Nothing was typed. */
  | { result: 'paste'; reason: NotesRequestPasteReason }

export interface NotesRequestController {
  read(pasted?: string): NotesRequestState
  beforePaste?(state: NotesRequestState, checks: ReturnType<typeof notesRequestChecks>): void
  /** Whether the request still stands for the diff that was asked about. */
  diff(): 'same' | 'different'
  /** Hold back the person's keys until the outcome is known. */
  beginHold(): void
  holding(): boolean
  schedule(action: () => void, delayMs: number): void
  writePaste(sequence: string): void
  writeEnter(): void
  releaseHeld(): void
  /** Stop holding without passing the keys on: they were meant for a box that did not hold this text. Returns their text, also
   * after something else ended the hold, such as a conversation switch. */
  discardHeld(): string
  now?(): number
}

const NOTES_REQUEST_STEP_MS = 50
/** How long the box may take to show the paste. A Copilot that has just started needed 3.5 s in the app, and more on a busy computer. */
const NOTES_REQUEST_SETTLE_MS = 15_000

/**
 * Types a request for diff notes and presses Enter only once the box is seen holding it. It never clears the box: whatever is
 * there after a doubtful paste is the person's to look at.
 */
export async function runNotesRequestSubmit(text: string, controller: NotesRequestController): Promise<NotesRequestSubmit> {
  const state = controller.read()
  const checks = notesRequestChecks(state)
  controller.beforePaste?.(state, checks)
  if (checks.reason) return { result: 'paste', reason: checks.reason }
  const now = controller.now ?? Date.now
  const sequence = taskPasteSequence(text)
  const pasted = sequence.slice('\u001b[200~'.length, -'\u001b[201~'.length)
  controller.beginHold()
  return new Promise(resolve => {
    const deadline = now() + NOTES_REQUEST_SETTLE_MS
    const finishWithHeldInput = (result: 'changed' | 'pasted' | 'sent'): void => {
      const typed = controller.discardHeld()
      resolve({ result, ...(typed && { typed }) })
    }
    const check = (): void => {
      let sent = false
      try {
        const state = controller.read(controller.holding() ? pasted : undefined)
        const ready = notesRequestUnchanged(state)
        // A split repaint can set the approval badge before the paste can be verified. Only wait, under the same deadline.
        const waiting = state.approvalEchoPending && state.tabStatus === 'approval-needed' && state.sessionStatus === 'approval-needed'
          && notesRecipientUnchanged(state)
        if (!controller.holding() || (!ready && !waiting) || controller.diff() === 'different') {
          finishWithHeldInput('changed')
        } else if (ready && pasteLanded(state.composer, pasted)) {
          controller.writeEnter()
          sent = true
          controller.releaseHeld()
          resolve({ result: 'sent' })
        } else if (now() >= deadline) finishWithHeldInput('pasted')
        else controller.schedule(check, NOTES_REQUEST_STEP_MS)
      } catch {
        // A PTY may close during a write. Retain unconfirmed questions and never retry after Enter succeeded.
        finishWithHeldInput(sent ? 'sent' : 'changed')
      }
    }
    try {
      controller.writePaste(sequence)
      controller.schedule(check, NOTES_REQUEST_STEP_MS)
    } catch {
      finishWithHeldInput('changed')
    }
  })
}
