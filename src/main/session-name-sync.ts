import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isValidSessionId } from './session-id.js'
import { isPrWorkflowSkillName } from './bundled-skills.js'

/**
 * Keeps a tab's title and its Copilot session's name in step. Copilot keeps the name only in
 * `<session-state>/<id>/workspace.yaml` (`name:`, and `user_named:` when someone chose it): a session started without
 * `--name` is named by Copilot from its first prompt, and `/rename <name>` inside the session changes it. There is no
 * event for either, so the file is read again when it changes.
 */
export interface CopilotSessionName { name: string; userNamed: boolean }

export const MAX_COPILOT_NAME_CHARS = 120

/** One top-level YAML scalar: plain, 'single-quoted' or "double-quoted". Block scalars (`|`, `>`) are not names Copilot writes. */
function yamlScalar(raw: string): string | null {
  const value = raw.trim()
  if (!value || value.startsWith('|') || value.startsWith('>')) return null
  if (value.startsWith("'")) {
    const end = /^'((?:[^']|'')*)'\s*(?:#.*)?$/.exec(value)
    return end ? end[1]!.replace(/''/g, "'") : null
  }
  if (value.startsWith('"')) {
    const end = /^("(?:[^"\\]|\\.)*")\s*(?:#.*)?$/.exec(value)
    if (!end) return null
    try { return JSON.parse(end[1]!) as string } catch { return end[1]!.slice(1, -1) }
  }
  return value.replace(/\s+#.*$/, '').trim() || null
}

/** One top-level scalar field of Copilot's workspace.yaml, or null when it is missing or not a plain scalar. */
export function workspaceField(text: string, key: string): string | null {
  const raw = text.split(/\r?\n/).find(line => line.startsWith(`${key}:`))?.slice(key.length + 1)
  return raw === undefined ? null : yamlScalar(raw)
}

/** The session name in Copilot's workspace.yaml, or null when it has none yet. */
export function parseWorkspaceName(text: string): CopilotSessionName | null {
  const name = workspaceField(text, 'name')
  if (!name) return null
  return { name, userNamed: workspaceField(text, 'user_named') === 'true' }
}

/** Reads a session's name; null when the file or the name is missing. `known` skips the read when the file is unchanged. */
export async function readCopilotSessionName(root: string, sessionId: string, known?: { mtimeMs: number; value: CopilotSessionName | null })
  : Promise<{ mtimeMs: number; value: CopilotSessionName | null }> {
  if (!isValidSessionId(sessionId)) return { mtimeMs: 0, value: null }
  const file = join(root, sessionId, 'workspace.yaml')
  let mtimeMs: number
  try { mtimeMs = (await stat(file)).mtimeMs } catch { return { mtimeMs: 0, value: null } }
  if (known && known.mtimeMs === mtimeMs) return known
  try {
    // Do not pair newly written contents with the timestamp of an older
    // command. Retry once if Copilot replaced the file during the read.
    for (let attempt = 0; attempt < 2; attempt++) {
      const value = parseWorkspaceName((await readFile(file, 'utf8')).slice(0, 64 * 1024))
      const after = (await stat(file)).mtimeMs
      if (after === mtimeMs) return { mtimeMs, value }
      mtimeMs = after
    }
  } catch { /* The session file may be disappearing. */ }
  return { mtimeMs: 0, value: null }
}

/** Copilot stores the bounded, single-line name that was actually typed. */
function nativeName(title: string): string {
  return title.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_COPILOT_NAME_CHARS)
}

export function renameCommand(title: string): string | null {
  const name = nativeName(title)
  return name ? `/rename ${name}` : null
}

// Mouse reports (Copilot runs with --mouse=on), focus reports, and the terminal's answers to the CLI's own queries are input
// that never touches the prompt box. The answers arrive when a terminal attaches: colour replies (OSC 4/10/11, ended by BEL
// or ST), cursor position (CPR), device attributes (DA) and status (DSR, DECRPM) reports.
const NON_TEXT_INPUT = /\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[[IO]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[\??\d+;\d+R|\x1b\[[?>]?[\d;]*c|\x1b\[\??[\d;]*\$y|\x1b\[\??\d+n/g

// Keys that put nothing in the prompt box: Esc, and moving the caret or the view (Left, Right, Home, End, PageUp, PageDown).
const NO_TEXT_KEYS = /^(?:\x1b(?:\[(?:1;\d+)?[CDHF]|O[CDHF]|\[[1456789](?:;\d+)?~)|\x1b)+$/
// These move the caret without changing an already typed name. Exclude Esc, paging and history navigation.
const CARET_KEYS = /^(?:\x1b(?:\[(?:1;\d+)?[CDHF]|O[CDHF]|\[[1478](?:;\d+)?~))+$/

function renameAfterMovement(before: string | null, keys: string, previous?: string): string | undefined {
  const move = keys.indexOf('\x1b')
  if (move < 0 || !CARET_KEYS.test(keys.slice(move))) return
  if (before === null) return move === 0 ? previous : undefined
  const line = (before + keys.slice(0, move)).trimStart()
  if (/^\/rename\s/i.test(line) && !/[\x00-\x1f\x7f]/.test(line)) return nativeName(line.slice('/rename'.length)) || undefined
}

// Up and Down: these recall an earlier prompt into the box.
const RECALL_KEYS = /^(?:\x1b(?:\[[AB]|O[AB]))+$/
/** Submissions kept while the session has not recorded them. */
const MAX_UNRECORDED = 32
/** A prompt's text as typed and as the session records it, compared whole: line endings and surrounding space aside. */
const recordedText = (text: string): string => text.replace(/\r\n?/g, '\n').trim()

/** Copilot commands that change the session and leave the prompt box in place. Anything else may open a panel. */
const KEEPS_PROMPT = /^\/(?:new|clear|(?:cwd|cd)\s+\S.*)$/
// Built-in controls that can complete without a root user message. Keep skills,
// agent prompts and commands that start a new conversation out of this set.
const PANEL_COMMANDS = new Set([
  '/add-dir', '/agent', '/allow-all', '/bug', '/cd', '/compact', '/config', '/context', '/copy', '/cwd',
  '/diff', '/env', '/experimental', '/export', '/feedback', '/find', '/help', '/ide', '/instructions',
  '/list-dirs', '/lsp', '/mcp', '/model', '/permissions', '/plugin', '/reset-allowed-tools', '/resume',
  '/search', '/session', '/sessions', '/settings', '/share', '/skills', '/status', '/tasks', '/terminal-setup',
  '/theme', '/usage', '/user', '/version', '/vim', '/yolo',
  '/changelog', '/login', '/logout', '/rename', '/rewind', '/undo', '/statusline', '/footer',
])

export type TitleInput = { kind: 'rename'; name: string } | { kind: 'uncertain' } | { kind: 'switch' } | { kind: 'panel' }

/**
 * What the prompt box holds, as far as the keys pressed can tell. The desktop types into the session only while it is empty,
 * since a draft would be sent to the model with the typed text appended. A key that adds nothing leaves it as it was, and text
 * typed and then deleted leaves it empty. A recalled prompt is apart: it is only history, so Ctrl+C loses nothing the person
 * wrote. Whatever cannot be followed for certain (an edit after moving the caret, a key not known here) counts as a draft
 * until Enter or Ctrl+C.
 */
export class PromptDraft {
  private content: 'empty' | 'recalled' | 'typed'
  /** Characters in the box when it holds `typed` text; null once that can no longer be followed for certain. */
  private typedChars: number | null = 0
  private contextText: string | null = ''
  private caretRename: string | undefined
  private uncertainCommandAt = -Infinity

  /** An unknown command may have renamed the session. Let its result settle
   * before taking the baseline for a new title, never match it to an arbitrary name. */
  historyTitleDelayMs(now = Date.now()): number { return Math.max(0, Math.min(2_000, this.uncertainCommandAt + 2_000 - now)) }
  canNameFromHistory(now = Date.now()): boolean { return this.historyTitleDelayMs(now) === 0 }
  private lastInputAt = 0
  private lastSubmitAt = 0
  private inputRevision = 0

  /** A confirmation or disk read must not outlive the draft it was for. */
  get revision(): number { return this.inputRevision }

  get canQuote(): boolean {
    return !this.pickerShowing && !this.answeringApproval && !this.commandSubmitted && !this.panelOpen
      && !this.recalled && !this.caretMoved && this.lineStart !== 'unknown' && this.contextText !== null
      && (this.empty ? this.contextText === '' : this.canAttachContext)
      && Date.now() - this.lastSubmitAt >= 2_000
  }
  private sessionPanel = false
  // A selection, including a typed filter, can return to the same chat
  // without a binding change. Ignore picker hints from before that Enter.
  private selectionOutput: string | undefined
  get sessionSelectionOutput(): string | undefined { return this.sessionPanelOpen ? this.selectionOutput : undefined }
  noteSessionPanelOutput(chunk: string): void {
    if (this.sessionSelectionOutput !== undefined) this.selectionOutput = (this.selectionOutput + chunk).slice(-4096)
  }
  get remainingQuietMs(): number { return Math.min(2_000, Math.max(0, this.lastInputAt + 2_000 - Date.now())) }
  get sessionPanelOpen(): boolean { return this.sessionPanel && this.panelOpen }
  private pickerShowing: boolean
  private commandSubmitted = false
  private resumePending: 'possible' | 'explicit' | null = null

  /** A resume picker or command can redraw another conversation before the store binding changes. */
  get awaitingConversation(): boolean { return this.resumePending !== null }
  get explicitResumePending(): boolean { return this.resumePending === 'explicit' }
  conversationIdentified(): void { this.resumePending = null; this.sessionPanel = false }

  /** Only built-in controls can open a panel without starting a turn. Unknown slash
   * commands may be project skills, even if an earlier panel is still being tracked. */
  get panelCommand(): string | null {
    const entry = this.unrecorded.at(-1)
    if (!this.panelOpen || !entry || entry.id !== this.commandEntry || !entry.text) return null
    const name = entry.text.split(/\s/, 1)[0]!.toLowerCase()
    return PANEL_COMMANDS.has(name) ? entry.text : null
  }
  /** A picker may accept a typed name. Never classify a recall or a new slash command as a choice. */
  modelSelection(input: string): boolean {
    return this.panelCommand === '/model' && this.contextText !== null && input.endsWith('\r')
      && /^[\w.-]+$/.test((this.contextText + input.slice(0, -1)).trim())
  }
  /** Tab completion can leave a command whose final name we never saw. */
  private completionPrefix: string | null = null
  get completingCommand(): boolean { return this.completionPrefix !== null }

  /** Only an observed single command matching the prefix can replace the unknown input. */
  confirmCompletion(text: string): void {
    if (!this.completionPrefix || !text.startsWith(this.completionPrefix) || !/^\/[\w-]+$/.test(text)) return
    this.contextText = text
    this.completionPrefix = null
  }

  /** A later ordinary submission can be checked against the Linux log without
   * assuming it was a picker choice just because a previous command opened a panel. */
  manualLine(input: string): string | undefined {
    if (this.contextText === null || !input.endsWith('\r')) return
    const line = (this.contextText + input.slice(0, -1)).trim()
    return !line || /^[!\/]/.test(line) || /[\x00-\x1f\x7f]/.test(line) ? undefined : line
  }
  /**
   * A `/command` other than a bundled skill went in (or text not known that may have been one), which may have opened a panel
   * that has the keys, with or without arguments. Kept apart from `commandSubmitted`: an Enter inside the panel (a setting
   * toggled, an item opened), or text and an Enter (a search, a note), leaves it up, so only Esc or Ctrl+C clears it, or the
   * person confirming that the prompt is showing.
   */
  private panelOpen = false
  /** `panelOpen` was set only by commands known to leave the prompt box in place. */
  private panelRuledOut = false
  /** The first key typed into the empty box since the last Enter: `/` or something else; `unknown` after a recall, or a `/`
   * typed after the caret moved (it may have gone to the start). Survives caret moves, which leave `contextText` unknown. */
  private lineStart: 'none' | 'slash' | 'other' | 'unknown' = 'none'
  private caretMoved = false
  /**
   * What each submission not yet recorded by the session said, oldest first; null where that is not known. The session records
   * prompts in the order they were sent, so a record belongs to the oldest of these that may have its text, and the ones before
   * it got none (a command that opened a dialog, say). A command still waiting here behind an identical one, or behind one whose
   * text is not known, is not proven by that one's record.
   */
  private unrecorded: Array<{ id: number; text: string | null }> = []
  private submissions = 0
  /** Submissions dropped from `unrecorded` at its cap: each stands for any text, ahead of every entry left. */
  private droppedUnrecorded = 0
  /** The entry of the Enter that set `commandSubmitted`; null when that Enter added none. Only its own record proves it. */
  private commandEntry: number | null = null
  /** Something other than moving through a dialog went in since the last Enter: text, a paste, Tab, a caret key. */
  private typedSinceEnter = false
  /** Up or Down went in while the flag was set and a dialog's hints were shown, so it was taken as the dialog's. */
  private recallUnderHints = false
  /** How far those keys would have moved back through the prompt history (Ups less Downs, never below none): any Up may have
   * put an earlier prompt in the box, but Down alone recalls nothing from an empty one. */
  private recallDepth = 0
  /** The session asked for an approval: the next Enter answers it. */
  private answeringApproval = false

  /** `awaitingFirstEnter`: the session may open on a screen of its own (the resume picker), where typed text would pick
   * something; it counts as a draft until the first Enter. */
  constructor({ awaitingFirstEnter = false }: { awaitingFirstEnter?: boolean } = {}, private readonly onTitleInvalidated?: (input: TitleInput) => void) {
    this.content = awaitingFirstEnter ? 'typed' : 'empty'
    this.typedChars = awaitingFirstEnter ? null : 0
    this.pickerShowing = awaitingFirstEnter
  }

  private noteRename(name: string | undefined, now: number): void {
    if (!name) this.uncertainCommandAt = now
    this.onTitleInvalidated?.(name ? { kind: 'rename', name } : { kind: 'uncertain' })
  }

  /** Still before the first Enter of a session that opened on the resume picker. */
  get beforeFirstEnter(): boolean { return this.pickerShowing }

  /** When a dialog's hints are on screen, an arrow key moves its selection. Returns a known submission,
   * null for an unknown submission or abort, and undefined for other input. */
  note(data: string, now = Date.now(), dialogShown = false): string | null | undefined {
    const text = data.replace(NON_TEXT_INPUT, '')
    if (!text) return
    let submission: string | null | undefined = /^\x1b+$/.test(text) ? null : undefined
    const before = this.contextText
    this.completionPrefix = text === '\t' && before && /^\/[\w-]+$/.test(before) ? before : null
    // Only the acknowledgement tracker can use this name. Draft and context checks
    // still treat the caret position as unknown, and edits or recall drop the name.
    const previousName = this.caretRename
    this.caretRename = undefined
    this.noteContextText(text)
    this.lastInputAt = now
    this.inputRevision++
    const last = text.at(-1)
    // Alt+Enter (`ESC CR`) adds a line to the draft rather than sending it.
    if ((last === '\r' && !text.endsWith('\x1b\r')) || last === '\x03') {
      this.lastSubmitAt = now
      const prefix = text.slice(0, -1)
      // An Up taken as a dialog's or an approval's may have recalled a prompt instead, whatever the screen says now: its Enter
      // may send it.
      const mayHaveRecalled = this.mayHaveRecalled
      // Keys that only move the caret leave the text unknown, but not an empty box: an Enter there sends nothing.
      const sentNothing = this.content === 'empty' && !prefix && !mayHaveRecalled
      // The first Enter after navigating a visible session picker selects
      // a row. Keep normal recall tracking for every other consumer. The
      // title still waits for a fresh idle prompt and the original binding.
      const pickerNavigation = this.sessionPanelOpen && this.selectionOutput === undefined
        && this.recallUnderHints && dialogShown && text === '\r'
      if (this.sessionPanelOpen && last === '\r') this.selectionOutput ??= ''
      this.content = 'empty'
      this.typedChars = 0
      // Keys typed with the Enter in one chunk must not leave the next prompt untracked.
      this.contextText = ''
      // An Enter on the session picker, or that answers an approval, chooses something there: no prompt. So does one where a
      // command's dialog shows its hints, when only keys that move through a dialog went in since the command. Anything typed
      // may have gone to the prompt instead, as hints can be stale: that counts as sent, which can only keep a flag set.
      const inDialog = this.commandSubmitted && dialogShown && !this.typedSinceEnter && sentNothing
      // The approval is read from the screen's text, which ordinary output can match: typed text may have gone to the prompt.
      const answersApproval = this.answeringApproval && !this.typedSinceEnter && sentNothing
      const toDialog = this.pickerShowing || inDialog || answersApproval
      this.answeringApproval = false
      this.typedSinceEnter = false
      this.recallDepth = 0
      this.commandEntry = null
      // What it submitted is not known when the caret moved: that may have been a command too.
      this.commandSubmitted = last === '\r' && !text.startsWith('\x1b[200~[meeting ') && (before === null || (before + text).trimStart().startsWith('/'))
      const sentText = sentNothing ? '' : before === null ? null : (before + prefix).replace(/\x1b\[20[01]~/g, '').trim()
      // Text whose caret moved is not known, but its first key is: it was a command only if that was "/" (or a recall).
      const mayBeCommand = sentText === null
        ? this.lineStart !== 'other'
        : sentText.startsWith('/') && !isPrWorkflowSkillName(sentText.slice(1).split(/\s/)[0] ?? '')
      // Edits or recall can hide a /rename until Copilot confirms it on disk.
      // A single input chunk can also include editing keys just before Enter.
      if (last === '\r') {
        const edited = /[\x00-\x1f\x7f]/.test(prefix.replace(/\x1b\[20[01]~/g, ''))
        if (edited || (mayBeCommand && sentText === null && !pickerNavigation)) {
          this.noteRename(prefix ? renameAfterMovement(before, prefix, previousName) : previousName, now)
        } else if (sentText && /^\/rename(?:\s|$)/i.test(sentText)) {
          this.noteRename(nativeName(sentText.slice('/rename'.length)), now)
        }
      }
      if (last === '\r' && mayBeCommand && !pickerNavigation && (sentText === null || /^\/(?:resume|continue|sessions?|history)\b/i.test(sentText))) {
        this.selectionOutput = undefined
        // Unknown text (e.g. a history recall) must never downgrade a known switch.
        if (sentText !== null) {
          this.sessionPanel = !/\s/.test(sentText)
          this.onTitleInvalidated?.({ kind: this.sessionPanel ? 'panel' : 'switch' })
          this.resumePending = 'explicit'
        } else this.resumePending ??= 'possible'
      }
      this.panelRuledOut = !this.panelStillPossible && (!mayBeCommand || (sentText !== null && KEEPS_PROMPT.test(sentText)))
      if (last === '\x03') { this.promptConfirmed(); submission = null }
      else if (mayBeCommand) this.panelOpen = true
      // Anything else leaves a panel as it was: an Enter, or text and an Enter, may have gone to the panel itself.
      this.lineStart = 'none'
      this.caretMoved = false
      if (last === '\r' && !toDialog) {
        const submitted = sentNothing ? '' : before !== null && !/[\x00-\x1f\x7f]/.test(prefix) ? recordedText(before + prefix) : null
        // An empty box sends nothing to record.
        if (submitted !== '') {
          submission = this.panelOpen ? null : submitted
          const id = ++this.submissions
          this.unrecorded.push({ id, text: submitted })
          if (this.commandSubmitted) this.commandEntry = id
        }
        // A dropped entry may still be recorded later: each one counted here takes the next record, so that record cannot be
        // taken for a newer submission's.
        if (this.unrecorded.length > MAX_UNRECORDED) {
          this.unrecorded.shift()
          this.droppedUnrecorded++
        }
      }
      this.recallUnderHints = false
    } else {
      if (!NO_TEXT_KEYS.test(text) && !RECALL_KEYS.test(text)) this.typedSinceEnter = true
      if (this.onTitleInvalidated) this.caretRename = renameAfterMovement(before, text, previousName)
      this.noteLineStart(text)
      this.noteContent(text, dialogShown)
      if (this.content === 'empty') { this.lineStart = 'none'; this.caretMoved = false }
    }
    if (last === '\r') this.pickerShowing = false
    return submission
  }

  /**
   * The first key stays known only while nothing could have changed the start of the line: keys typed at its end, and
   * Backspace there while the count of characters is known (deleting them all empties the box, which starts afresh). Once
   * the caret moved, a "/" typed or anything deleted may have put one at the start or exposed one; so may Ctrl+U or Ctrl+W
   * (which can clear the line), or Backspace when the count is lost.
   */
  private noteLineStart(text: string): void {
    if (/^\x1b+$/.test(text) || this.lineStart === 'unknown') return
    if (RECALL_KEYS.test(text)) { if (this.lineStart === 'none') this.lineStart = 'unknown'; return }
    if (NO_TEXT_KEYS.test(text)) { if (this.lineStart !== 'none') this.caretMoved = true; return }
    const typed = text.replace(/\x1b\[20[01]~/g, '')
    if (this.lineStart === 'none') {
      const first = /[^\s\x00-\x1f\x7f]/.exec(typed.replace(/\x1b\[[\d;]*[~A-Za-z]/g, ''))?.[0]
      if (!first) return
      this.lineStart = first === '/' ? 'slash' : 'other'
    }
    const deletes = /[\x7f\b]|\x1b\[3~/.test(typed)
    // Any control key (Ctrl+A, Ctrl+D, Ctrl+U, Ctrl+W...) may move the caret or delete at the start: the start is unknown.
    const controlKey = /[\x00-\x07\x0b-\x1a\x1c-\x1f]/.test(typed)
    if (controlKey || (deletes && (this.caretMoved || this.typedChars === null)) || (this.caretMoved && typed.includes('/'))) {
      this.lineStart = 'unknown'
      return
    }
    // An escape sequence other than Delete (an arrow in a paste, say) may move the caret.
    if (/\x1b/.test(typed.replace(/\x1b\[3~/g, ''))) this.caretMoved = true
  }

  private noteContent(text: string, dialogShown: boolean): void {
    if (NO_TEXT_KEYS.test(text)) {
      // With text in the box the caret may have moved, so a later Backspace may not delete what it seems to.
      if (this.content === 'typed') this.typedChars = null
      // Esc closes a dialog, and is what the person is told to press. It dismisses an approval too: the next Enter sends a prompt.
      if (/^\x1b+$/.test(text)) { this.clearCommand(); this.endApproval() }
      return
    }
    if (RECALL_KEYS.test(text)) {
      // They move an approval's selection while it waits, and leave the prompt box as it was.
      // The approval may be ordinary output read as one, though, so how far they would have gone back through history is kept.
      if (this.answeringApproval) { this.countRecall(text); return }
      // In a dialog these move its selection, and clearing the box would close it.
      if ((this.commandSubmitted || this.panelOpen) && dialogShown) {
        this.recallUnderHints = true
        this.countRecall(text)
        return
      }
      if (this.commandSubmitted) { this.content = 'typed'; this.typedChars = null; return } // Which of the two is not known.
      if (this.content === 'empty') this.content = 'recalled'
      else if (this.content === 'typed') this.typedChars = null
      return
    }
    // An edit of a recalled prompt is the person's own text now, of a length not known here. Only keys typed one by one and deleted
    // one by one can prove the box empty: a paste may hold several lines, and Ctrl+U clears only the line the caret is on.
    let chars = this.content === 'recalled' ? null : this.typedChars
    for (const char of text) {
      if (chars === null) break
      if (char === '\x7f' || char === '\b') chars = Math.max(0, chars - 1)
      else if (char >= ' ') chars++
      else chars = null
    }
    this.typedChars = chars
    this.content = chars === 0 ? 'empty' : 'typed'
  }

  get empty(): boolean { return this.content === 'empty' }
  /** Up under a possible dialog can recall history even before the PTY echoes it. */
  get mayHaveRecalled(): boolean { return this.recallDepth > 0 }

  /** It holds only a prompt recalled from history, with nothing the person wrote: Ctrl+C clears it and loses nothing. */
  get recalled(): boolean { return this.content === 'recalled' }

  /** It may hold what the person wrote: never typed over, and never cleared for them. */
  get typed(): boolean { return this.content === 'typed' }

  /** A command went in last, which may have opened a dialog that takes the keys meant for the prompt. */
  get afterCommand(): boolean { return this.commandSubmitted }

  /** A delayed command retry needs an exact submission, not just evidence of a slash command. */
  lastCommandWas(command: string): boolean {
    const entry = this.unrecorded.at(-1)
    return this.commandSubmitted && entry?.id === this.commandEntry && entry?.text === command
  }

  /** A `/command` (or text not known that may have been one) went in that may have opened a panel that has the keys, and no
   * Esc or Ctrl+C has gone in since. */
  get panelMayBeOpen(): boolean { return this.panelOpen }

  /** The same, unless every command since the prompt was last known to be showing is one that never opens a panel. For a caller
   * that also sees the empty prompt box on the screen. */
  get panelStillPossible(): boolean { return this.panelOpen && !this.panelRuledOut }

  /** The person confirmed the CLI's prompt is showing, so no panel is open. */
  promptConfirmed(): void { this.panelOpen = false; this.sessionPanel = false; this.selectionOutput = undefined }

  /** The desktop typed that command itself, and it is known to open no dialog. */
  commandOpensNoDialog(): void { this.clearCommand() }

  /**
   * The session recorded a prompt with this text, the person's or the desktop's. It belongs to the oldest unrecorded submission
   * that may have that text: one with that text, or one whose text is not known. When that is the entry of the Enter that set
   * the flag, and its text is known, the command started a turn rather than opening a dialog, and the flag is cleared. An Enter
   * that set the flag without an entry (taken as a dialog's) is proven by no record. This proves only that the command opened no
   * dialog, not that nothing showed a dialog's hints since: an Up or Down taken as a dialog's then may have gone to the prompt
   * box, so the box counts as holding unknown text.
   */
  promptRecorded(content: string): void {
    const recorded = recordedText(content)
    if (recorded && this.droppedUnrecorded > 0) { this.droppedUnrecorded--; return }
    const at = recorded ? this.unrecorded.findIndex((submitted) => submitted.text === null || submitted.text === recorded) : -1
    if (at < 0) return
    const entry = this.unrecorded[at]!
    this.unrecorded.splice(0, at + 1)
    if (entry.text === null || entry.id !== this.commandEntry || !this.commandSubmitted) return
    const recalled = this.recallUnderHints
    this.clearCommand()
    if (recalled) { this.content = 'typed'; this.typedChars = null }
  }

  private clearCommand(): void {
    this.commandSubmitted = false
    this.promptConfirmed()
    this.commandEntry = null
    this.recallUnderHints = false
  }

  /** Only attach to a known ordinary prompt with the caret at its end. Commands, history/picker navigation and
   * unrecognized editing sequences must keep their native Enter behavior. */
  get canAttachContext(): boolean {
    const text = this.contextText?.trimStart()
    return !this.pickerShowing && !!text && !text.startsWith('/') && !text.startsWith('!')
  }

  /** Approval input can clear the CLI's badge before its Enter arrives. Keep that entire response free of context, and its
   * Enter, which answers the approval, from counting as a prompt sent. */
  suppressContext(): void { this.caretRename = undefined; this.contextText = null; this.answeringApproval = true }

  get approvalPending(): boolean { return this.answeringApproval }

  /** Question controls edit the dialog, leaving any underlying composer draft untouched. */
  noteDialogKey(): void {
    this.lastInputAt = Date.now()
    this.inputRevision++
  }

  /** A single key answered the approval and the CLI shows an empty prompt. Clear only
   * its input. An empty prompt says nothing about which conversation is active. */
  clearApprovalInput(): void {
    if (!this.answeringApproval) return
    this.answeringApproval = false
    this.confirmEmptyInput()
  }

  /** Reset local tracking only after verifying an empty composer. Never write to the terminal. */
  confirmEmptyInput(): void {
    this.caretRename = undefined
    this.completionPrefix = null
    this.content = 'empty'
    this.typedChars = 0
    this.contextText = ''
    this.typedSinceEnter = false
    this.lineStart = 'none'
    this.caretMoved = false
    this.recallDepth = 0
    this.recallUnderHints = false
    this.inputRevision++
  }

  /** The turn that asked for an approval ended without it being answered here: the next Enter sends a prompt again. */
  approvalEnded(): void { this.endApproval() }

  /** With the approval gone and the box known to be empty, what is typed next is followed again. */
  private endApproval(): void {
    if (this.answeringApproval && this.content === 'empty' && this.recallDepth === 0 && this.contextText === null) this.contextText = ''
    this.answeringApproval = false
  }

  private countRecall(text: string): void {
    for (const [, key] of text.matchAll(/\x1b[[O]([AB])/g)) this.recallDepth = key === 'A' ? this.recallDepth + 1 : Math.max(0, this.recallDepth - 1)
  }

  private noteContextText(text: string): void {
    if (text === '\x1b' && this.empty && this.contextText === '') return
    if (text === '\r' || text === '\x03') { this.contextText = ''; return }
    if (this.contextText === null) return
    if (text.startsWith('\x1b[200~') && text.endsWith('\x1b[201~')) {
      const pasted = text.slice(6, -6).replace(/\r\n?/g, '\n')
      this.contextText = /[\x00-\x08\x0b-\x1f\x7f]/.test(pasted) ? null : this.contextText + pasted
    } else if (text === '\x1b\r') this.contextText += '\n'
    else {
      for (const char of text) {
        if (char === '\x7f' || char === '\b') this.contextText = Array.from(this.contextText).slice(0, -1).join('')
        else if (char === '\x15') this.contextText = this.contextText.slice(0, this.contextText.lastIndexOf('\n') + 1)
        else if (char === '\x17') this.contextText = this.contextText.replace(/\S+\s*$/, '')
        else if (char >= ' ' || char === '\n') this.contextText += char
        else { this.contextText = null; break }
      }
    }
    if (this.contextText !== null && this.contextText.length > 12_000) this.contextText = null
  }

  /** No input for a while: a prompt just sent has had time to show up as Copilot's turn. */
  quiet(now = Date.now(), ms = 2_000): boolean { return now - this.lastInputAt >= ms }
}

/**
 * What a tab's title and its Copilot session's name call for. `copilot` undefined means the name has not been read yet.
 * Only a rename made in the desktop (`renamePending`) is typed into the session; a tab saved by an older release whose
 * title differs from its Copilot name is left alone rather than have `/rename` appear in it unasked.
 */
export function nameSyncAction(
  tab: { title: string; autoTitle?: boolean; renamePending?: boolean; remote: boolean; lastSessionId: string | null },
  copilot: CopilotSessionName | null | undefined,
  outstanding: Iterable<string> = [],
): { kind: 'none' } | { kind: 'adopt'; title: string } | { kind: 'rename'; title: string } | { kind: 'confirmed' } {
  if (tab.remote || !tab.lastSessionId || copilot === undefined) return { kind: 'none' }
  if (tab.autoTitle) return copilot && copilot.name !== tab.title ? { kind: 'adopt', title: copilot.name.slice(0, MAX_COPILOT_NAME_CHARS) } : { kind: 'none' }
  if (!tab.renamePending) return { kind: 'none' }
  const title = nativeName(tab.title)
  // A previous command can still replace a matching value on disk.
  if (copilot?.name === title) {
    for (const other of outstanding) if (other !== title) return { kind: 'rename', title }
    return { kind: 'confirmed' }
  }
  return { kind: 'rename', title }
}
