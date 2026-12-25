import type { PermissionPreset } from './permission-presets.js'
import type { SessionActivity } from './session-activity.js'
import type { ScreenActivity, SessionLifecycleStatus } from './types.js'
import { sessionCliLabel, type OtherCli } from './session-cli.js'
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

export interface WslNoteAskAutoSendState {
  wsl: boolean
  cli?: OtherCli | undefined
  sideChat: boolean
  remote: boolean
  detached: boolean
  reviewer: boolean
  tempReviewer: boolean
  activeOwner: boolean
  tabStatus: SessionLifecycleStatus | null
  sessionStatus: SessionLifecycleStatus
  acceptsInput: boolean
  bracketedPaste: boolean
  hasRecipient: boolean
  sameRecipient: boolean
  idleCopilotPrompt: 'empty' | 'draft' | null
  trustBlocked: boolean
  draftEmpty: boolean
  draftQuiet: boolean
  beforeFirstEnter: boolean
  panelMayBeOpen: boolean
  approvalPending: boolean
  awaitingConversation: boolean
  dialogOpen: boolean
  inputTransitionPending: boolean
  heldInput: boolean
  reservedTurn: boolean
  bridgeReady: boolean
}

/** Narrow entry gate for auto-submitting a user-confirmed AI diff note question to an idle docked WSL Copilot CLI. */
export function wslNoteAskAutoSendReady(state: WslNoteAskAutoSendState): boolean {
  return state.wsl
    && !state.cli
    && !state.sideChat
    && !state.remote
    && !state.detached
    && !state.reviewer
    && !state.tempReviewer
    && state.activeOwner
    && state.tabStatus === 'running'
    && state.sessionStatus === 'running'
    && state.acceptsInput
    && state.bracketedPaste
    && state.hasRecipient
    && state.sameRecipient
    && state.idleCopilotPrompt === 'empty'
    && !state.trustBlocked
    && state.draftEmpty
    && state.draftQuiet
    && !state.beforeFirstEnter
    && !state.panelMayBeOpen
    && !state.approvalPending
    && !state.awaitingConversation
    && !state.dialogOpen
    && !state.inputTransitionPending
    && !state.heldInput
    && !state.reservedTurn
    && state.bridgeReady
}

export interface WslNoteAskEnterState {
  holding: boolean
  hasRecipient: boolean
  sameRecipient: boolean
  activeOwner: boolean
  tabStatus: SessionLifecycleStatus | null
  sessionStatus: SessionLifecycleStatus
  acceptsInput: boolean
  bracketedPaste: boolean
  inputTransitionPending: boolean
  trustBlocked: boolean
  dialogOpen: boolean
  screenActivity: ScreenActivity | null
  idleCopilotPrompt: 'empty' | 'draft' | null
  canEnter: boolean
}

export type WslNoteAskEnterAction = 'enter' | 'manual' | 'abort-clear' | 'abort-no-clear'

/** Exhaustive T+settle decision for WSL user-confirmed AI diff note submission. */
export function wslNoteAskEnterDecision(state: WslNoteAskEnterState): WslNoteAskEnterAction {
  const safeLive = state.holding
    && state.hasRecipient
    && state.sameRecipient
    && state.activeOwner
    && state.tabStatus === 'running'
    && state.sessionStatus === 'running'
    && state.acceptsInput
    && state.bracketedPaste
    && !state.inputTransitionPending
    && !state.trustBlocked
    && !state.dialogOpen
    && state.screenActivity !== 'working'
    && state.screenActivity !== 'approval-needed'
  if (!safeLive) return 'abort-no-clear'
  if (state.idleCopilotPrompt === 'draft') {
    return state.canEnter ? 'enter' : 'abort-clear'
  }
  if (state.idleCopilotPrompt === null && state.canEnter) {
    return 'manual'
  }
  // Covers 'empty' after settle timeout (paste never echoed) and null + !canEnter.
  return 'abort-no-clear'
}

export type WslNoteAskSubmitOutcome =
  | { result: 'sent' }
  | { result: 'pasted' }
  | { result: 'paste' }
  | { result: 'refused'; message: string }

export interface WslNoteAskSubmitController {
  readReady(): WslNoteAskAutoSendState
  canPaste(): boolean
  invalidateIntent(): void
  beginHold(): void
  holding(): boolean
  scheduleStage(action: () => void, delayMs: number): void
  writePaste(sequence: string): void
  readEnterState(): WslNoteAskEnterState
  onSubmitted(): void
  writeEnter(): void
  releaseHeld(): void
  writeCtrlC(): void
  discardHeld(): void
  onAborted(): Promise<void> | void
  initialDelayMs?: number | undefined
  settleStepMs?: number | undefined
  maxSettleMs?: number | undefined
  now?: (() => number) | undefined
}

/**
 * Awaited WSL bracketed-paste -> bounded settle -> Enter controller for user-confirmed AI diff note questions.
 * Each settle retry is scheduled via `scheduleStage` so `heldInputStages` tracks the active timer across the full window.
 */
export async function runWslNoteAskSubmit(
  text: string,
  controller: WslNoteAskSubmitController,
): Promise<WslNoteAskSubmitOutcome> {
  if (!wslNoteAskAutoSendReady(controller.readReady())) return { result: 'paste' }
  if (!controller.canPaste()) return { result: 'paste' }

  const initialDelayMs = controller.initialDelayMs ?? 300
  const settleStepMs = controller.settleStepMs ?? 50
  const maxSettleMs = controller.maxSettleMs ?? 300
  const now = controller.now ?? (() => Date.now())

  controller.invalidateIntent()
  controller.beginHold()
  const paste = taskPasteSequence(text)
  controller.writePaste(paste)

  return new Promise<WslNoteAskSubmitOutcome>((resolve) => {
    let settled = false
    let settleDeadline: number | null = null
    const tick = (): void => {
      if (settled) return
      const state = controller.readEnterState()
      const canSettle = state.holding
        && state.hasRecipient
        && state.sameRecipient
        && state.activeOwner
        && state.tabStatus === 'running'
        && state.sessionStatus === 'running'
        && state.acceptsInput
        && state.bracketedPaste
        && !state.inputTransitionPending
        && !state.trustBlocked
        && !state.dialogOpen
        && state.screenActivity !== 'working'
        && state.screenActivity !== 'approval-needed'
        && state.canEnter
        && state.idleCopilotPrompt !== 'draft'
      if (canSettle) {
        const currentNow = now()
        if (settleDeadline === null) settleDeadline = currentNow + maxSettleMs
        if (currentNow < settleDeadline) {
          controller.scheduleStage(tick, Math.min(settleStepMs, settleDeadline - currentNow))
          return
        }
      }

      const action = wslNoteAskEnterDecision(state)
      if (action === 'enter') {
        settled = true
        controller.onSubmitted()
        controller.writeEnter()
        controller.releaseHeld()
        resolve({ result: 'sent' })
        return
      }
      if (action === 'manual') {
        settled = true
        // Unverified frame (e.g. tall paste clipped the top divider): keep pasted draft, never replay held keys.
        if (controller.holding()) controller.discardHeld()
        resolve({ result: 'pasted' })
        return
      }
      if (action === 'abort-clear') {
        settled = true
        controller.writeCtrlC()
        controller.releaseHeld()
        void Promise.resolve().then(() => controller.onAborted()).catch(() => undefined).finally(() => {
          resolve({ result: 'refused', message: 'Authorization changed before the question was sent.' })
        })
        return
      }
      settled = true
      if (controller.holding()) controller.discardHeld()
      void Promise.resolve().then(() => controller.onAborted()).catch(() => undefined).finally(() => {
        resolve({ result: 'refused', message: 'The WSL session changed before the question could be sent. Please try again.' })
      })
    }
    controller.scheduleStage(tick, initialDelayMs)
  })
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
  awaitingConversation: boolean
  dialogOpen: boolean
  inputTransitionPending: boolean
  heldInput: boolean
  reservedTurn: boolean
  bridgeReady: boolean
}

/** Why a request for diff notes cannot be typed and sent now, or null when it can. A `/command` that may have left a panel
 * open does not count: the box is seen empty and in use before the paste, and seen holding the paste before Enter. */
export function notesRequestBlocker(state: NotesRequestState): NotesRequestPasteReason | null {
  if (state.turnRunning || state.tabStatus !== 'running' || state.sessionStatus !== 'running' || state.approvalPending
    || state.inputTransitionPending || state.heldInput || state.reservedTurn) return 'busy'
  if (!state.draftEmpty || state.composer?.state === 'text') return 'draft'
  if (state.composer?.state !== 'empty' || !state.acceptsInput || !state.bracketedPaste || !state.activeOwner || !state.sameRecipient
    || state.trustBlocked || !state.draftQuiet || state.beforeFirstEnter || state.awaitingConversation || state.dialogOpen
    || !state.bridgeReady) return 'unverified'
  return null
}

/** Whether Enter would still reach the session, conversation and window the paste went to. */
export function notesRequestUnchanged(state: NotesRequestState): boolean {
  return !state.turnRunning && state.tabStatus === 'running' && state.sessionStatus === 'running' && state.acceptsInput
    && state.bracketedPaste && state.activeOwner && state.sameRecipient && !state.trustBlocked && !state.approvalPending
    && !state.dialogOpen && !state.inputTransitionPending && !state.reservedTurn && state.bridgeReady
}

/** `typed` is what the person typed meanwhile, which was not passed on. */
export type NotesRequestSubmit =
  | { result: 'sent' }
  /** The text is in the box, but was not seen there in time: the person checks it and presses Enter. */
  | { result: 'pasted'; typed?: string }
  /** The session, its window or the open diff changed after the paste: nothing was submitted. */
  | { result: 'changed'; typed?: string }
  /** Nothing was typed. */
  | { result: 'paste'; reason: NotesRequestPasteReason }

export interface NotesRequestController {
  read(): NotesRequestState
  /** The diff the session would read now, against the one asked about. `missing` while the panel is loading it again. */
  diff(): 'same' | 'missing' | 'different'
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
  const reason = notesRequestBlocker(controller.read())
  if (reason) return { result: 'paste', reason }
  const now = controller.now ?? Date.now
  const sequence = taskPasteSequence(text)
  const pasted = sequence.slice('\u001b[200~'.length, -'\u001b[201~'.length)
  controller.beginHold()
  controller.writePaste(sequence)
  const deadline = now() + NOTES_REQUEST_SETTLE_MS
  return new Promise(resolve => {
    const check = (): void => {
      const state = controller.read()
      const diff = controller.diff()
      if (!controller.holding() || !notesRequestUnchanged(state) || diff === 'different') {
        const typed = controller.discardHeld()
        resolve({ result: 'changed', ...(typed && { typed }) })
      } else if (diff === 'same' && pasteLanded(state.composer, pasted)) {
        controller.writeEnter()
        controller.releaseHeld()
        resolve({ result: 'sent' })
      } else if (now() >= deadline) {
        const typed = controller.discardHeld()
        resolve({ result: 'pasted', ...(typed && { typed }) })
      } else controller.schedule(check, NOTES_REQUEST_STEP_MS)
    }
    controller.schedule(check, NOTES_REQUEST_STEP_MS)
  })
}
