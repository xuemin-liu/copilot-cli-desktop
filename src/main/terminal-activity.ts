import headless from '@xterm/headless'
import { UnicodeGraphemesAddon } from './copilot-unicode.js'
import type { SessionCli } from './session-cli.js'
import type { ScreenActivity } from './types.js'
import { startupTrustPromptOnScreen } from './bundled-skills.js'
import { isPassiveTerminalInput } from './session-task.js'

const divider = /^[─━]{4,}$/
const graphemes = new Intl.Segmenter()
const interrupt = /\b(?:esc|ctrl\+c) (?:to )?(?:interrupt|stop)\b/i
const menu = /\b(?:enter (?:to )?(?:select|confirm)|esc (?:to )?(?:cancel|back|close)|navigate · enter)\b/i
const shortcuts = /\? for shortcuts/i
const codexProgress = /^[•◦●○◉◌] .{1,120}\([^)]{0,100}esc to interrupt\)(?: · .{1,120})?$/i
const codexReducedMotion = /^(?![└›»↳] ).{1,120} \((?:\d+h )?(?:\d+m )?\d+s [•·] esc to interrupt\)(?: · .{1,120})?$/i
const copilotModelSlug = /(?:^| )(?:auto|[a-z0-9]+(?:[-./:][a-z0-9._:/-]*[a-z0-9]|\d(?:[a-z0-9._:/-]*[a-z0-9])?))(?: \((?:none|minimal|low|medium|high|xhigh|max|fast)\))?(?: \(\d+(?:\.\d+)?x\))?$/i
// The model at the right edge of the footer, as newer versions name it: `Claude Sonnet 5.5 · Medium`, also clipped (`· M…`).
// Only a known family counts, so status words are never taken for a model.
const copilotModelName = /(?:^| )(?:claude|gpt|gemini|grok|o\d)(?:(?=[^…]*\d)(?:[ -][\w.]+){0,5}(?: · (?:none|minimal|low|medium|high|xhigh|extra high|max|fast))?|(?:[ -][\w.]+){0,5}(?: ·(?: [a-z ]{0,10})?)?…)$/i
const copilotApprovalLabels = ['manual approval', 'assisted approval', 'allow all'] as const
const copilotClippedHintTargets = [
  '/ commands · ? help · tab next tab',
  '/ commands · tab next tab',
  '/ commands · ctrl+y view/edit plan',
  '@ files · # issues · ctrl+y view/edit plan',
  '@ files/sessions · # issues · ctrl+y view/edit plan',
] as const

function isCopilotModelOnly(value: string): boolean {
  const lower = value.trim().toLowerCase()
  return lower !== '' && lower.replace(copilotModelSlug, '') === ''
}

function isCopilotKnownApproval(value: string, allowClipped: boolean): boolean {
  const lower = value.trim().toLowerCase()
  return copilotApprovalLabels.some(label => label === lower || (allowClipped && lower.length >= 5 && label.startsWith(lower)))
}

function isCopilotClippedHint(value: string): boolean {
  const cleaned = value.replace(/\s*…$/, '').trim()
  if (cleaned === '') return true
  if (cleaned.startsWith('ctrl+y') && 'ctrl+y view/edit plan'.startsWith(cleaned)) return true
  return copilotClippedHintTargets.some(target => target.startsWith(cleaned))
}

function matchesCopilotClippedIdle(rest: string): boolean {
  const lower = rest.trim().toLowerCase()
  if (isCopilotClippedHint(lower)) return true
  const withoutModel = lower.replace(copilotModelSlug, '').trim()
  return withoutModel !== lower && isCopilotClippedHint(withoutModel)
}

// A split redraw or narrow pane can cut off the interrupt hint. It is
// neither an indented tool continuation nor evidence of an idle prompt.
const clippedInterrupt = /\besc to i\w{0,7}(?:…|\.{3})?$/i
function hasCodexInterrupt(row: string): boolean {
  return interrupt.test(row) || clippedInterrupt.test(row)
}

/** Only inspect the controls adjacent to the last composer. In particular, Codex
 * keeps its idle footer visible while a separate row shows the active turn. */
export function classifyScreen(cli: SessionCli, rows: string[]): ScreenActivity | null {
  const nonempty = rows.filter(line => line.trim())
  const lines = nonempty.map(line => {
    const text = line.trim().replace(/\s+/g, ' ')
    // Codex uses either chevron for the composer and menu selections.
    return cli === 'codex' ? text.replace(/^»(?= |$)/, '›') : text
  })
  const prompt = { codex: /^›(?: |$)/, claude: /^❯(?: |$)/, antigravity: /^>(?: |$)/, copilot: /^❯(?: |$)/ }[cli]
  // A draft can span several lines, including lines resembling UI hints.
  const bottom = lines.findLastIndex(line => divider.test(line))
  const top = bottom > 0 ? lines.slice(0, bottom).findLastIndex(line => divider.test(line)) : -1
  const boxed = top >= 0 && bottom > top + 1 && prompt.test(lines[top + 1]!)
    && bottom >= lines.length - 4 && !lines.slice(bottom + 1).some(line => prompt.test(line))
  const index = boxed ? top + 1 : lines.findLastIndex(line => prompt.test(line))
  const tail = lines.slice(-10)
  const last = lines.at(-1) ?? ''
  if (tail.some(line => /^is this a project you trust/i.test(line)
    || (/^(?:do you trust|trust )/i.test(line) && startupTrustPromptOnScreen(line)))) return null

  // A permission menu needs a question and actual choices. A standalone
  // question in the conversation, or in a draft, is not an approval.
  const question = tail.findLastIndex(line => /^(?:would you like to (?:run|allow)|do you want to (?:proceed|allow|make|run|create)|allow |approve |permission (?:request|required))/i.test(line))
  if (question >= 0) {
    const options = tail.slice(question + 1)
    const choice = /^(?:[❯›>] )?(?:\d+[.)] )?(?:yes|allow|approve)\b/i
    const decline = /^(?:[❯›>] )?(?:\d+[.)] )?(?:no|deny|reject)\b/i
    if (options.some(line => choice.test(line)) && options.some(line => decline.test(line))
      && (menu.test(last) || decline.test(last))) return 'approval-needed'
  }

  if (index < 0 || (!boxed && index < lines.length - 5)) return null
  const statusIndex = (boxed ? top : index) - 1
  const status = lines[statusIndex] ?? ''
  const footer = lines.slice((boxed ? bottom : index) + 1).join(' ')
  if (cli === 'codex') {
    // The queued-input panel sits between the progress row and the composer.
    const queueRow = /^(?:↳ |(?:• )?(?:Queued follow-up inputs|Messages to be submitted at end of turn)|.{0,32}edit last queued message$)/i
    let progressIndex = statusIndex
    while (progressIndex >= 0 && queueRow.test(lines[progressIndex]!)) progressIndex--
    // Only cross a Codex detail block (└ and up to two indented continuations).
    // A tool result can use the same tree glyph without a progress row.
    let header = progressIndex
    for (let i = progressIndex; i >= Math.max(1, progressIndex - 2); i--) {
      if (lines[i]!.startsWith('└ ')) {
        header = i - 1
        break
      }
      if (!/^ {2,}/.test(nonempty[i]!) || /^[•◦●○◉◌›↳]/.test(lines[i]!) || hasCodexInterrupt(lines[i]!)) break
    }
    const progress = lines[header] ?? ''
    if (codexProgress.test(progress) || codexReducedMotion.test(progress)) return 'working'
    if (hasCodexInterrupt(progress)) return null
    if (progressIndex !== statusIndex) return null
    if (menu.test(footer) || /^(?:loading|connecting|starting|reconnecting)\b/i.test(footer) || interrupt.test(footer)) return null
    return shortcuts.test(footer) || /\d+% (?:context )?left\b/i.test(footer)
      || /^(?:gpt-|o\d|codex)[^·]+ · /i.test(footer) ? 'idle' : null
  }
  if (!boxed) return null
  if (interrupt.test(footer)) return 'working'
  if (cli === 'antigravity' && !/enter.*(?:confirm|select)/i.test(footer)
    && (/esc to cancel/i.test(footer) || /^[⠁-⣿✦●◉] (?:thinking|working|generating)\b.{0,80}esc to (?:cancel|interrupt|stop)\)?$/i.test(status))) return 'working'
  if (menu.test(footer) || /\b(?:loading|connecting|starting|reconnecting)\b/i.test(footer)) return null
  switch (cli) {
    case 'claude':
      return shortcuts.test(footer) || /shift\+tab to cycle|← for agents/i.test(footer) ? 'idle' : null
    case 'antigravity':
      return shortcuts.test(footer) || /^(?:auto|accept edits|plan) · .+/i.test(footer)
        // A narrow pane drops the mode, and a draft drops the shortcuts hint.
        || /^gemini [\w. -]+ · (?:minimal|low|medium|high)$/i.test(footer) ? 'idle' : null
    case 'copilot': {
      // Beside the Git panel Copilot drops `open sidebar`, clips hints (with `…` in 1.0.129+),
      // omits hints in Plan/Autopilot drafts, drops approval at <=42 cols, and cycles ○/◎/◉/● while working.
      if (/^[○◎◉●◯◌◦•⠁-⣿] Working\b.*\besc esc edit prompt\b/i.test(footer)) return 'working'
      if (/\b(?:thinking|working|esc to cancel|ctrl\+c again to exit)\b/i.test(footer)) return null
      if (/^(?:← )?open sidebar · .*\/ commands · \? help/i.test(footer)
        || /^(?:(?:← )?open sidebar · )?(?:Interactive|Plan|Autopilot) · [\w -]+ · (?:\/ commands|@ files(?:\/sessions)? · # issues)(?: |$)/i.test(footer)) {
        return 'idle'
      }
      const mode = footer.replace(copilotModelName, '').trim()
      if (mode !== footer) {
        // Too narrow for anything but the mode and the model.
        if (/^(?:(?:← )?open sidebar · )?(?:Interactive|Plan|Autopilot)$/i.test(mode)) return 'idle'
        const named = /^(?:(?:← )?open sidebar · )?(?:Interactive|Plan|Autopilot) · ([\w -]+?)(?: ·(?: (.*))?)?$/i.exec(mode)
        if (named && isCopilotKnownApproval(named[1]!, named[2] !== undefined)
          && isCopilotClippedHint((named[2] ?? '').toLowerCase())) return 'idle'
      }
      const withSep = /^(?:(?:← )?open sidebar · )?(?:Interactive|Plan|Autopilot) · ([\w -]+) ·(?: (.*))?$/i.exec(footer)
      if (withSep) {
        return isCopilotKnownApproval(withSep[1]!, true) && matchesCopilotClippedIdle(withSep[2] ?? '') ? 'idle' : null
      }
      const noSepApproval = /^(?:(?:← )?open sidebar · )?(?:Interactive|Plan|Autopilot) · (Manual Approval|Assisted Approval|Allow All)(?: (.*))?$/i.exec(footer)
      if (noSepApproval) {
        const rest = noSepApproval[2] ?? ''
        return rest === '' || isCopilotModelOnly(rest) ? 'idle' : null
      }
      const modeModelOnly = /^(?:(?:← )?open sidebar · )?(?:Interactive|Plan|Autopilot) (.+)$/i.exec(footer)
      return modeModelOnly && isCopilotModelOnly(modeModelOnly[1]!) ? 'idle' : null
    }
  }
}

/** What the prompt box shows on the current screen. `text` has no whitespace, so the CLI's own line wrapping does not matter.
 * `cursorAtEnd` is false only when a visible cursor is somewhere else. */
export type Composer = { state: 'empty' } | { state: 'text'; text: string; cursorAtEnd: boolean; clipped?: true }

/** Commands that only show or change something in the CLI. Everything else that starts with `/` may start a turn. */
const LOCAL_COMMANDS = new Set(['/usage', '/clear', '/help', '/model', '/status'])
/** Signs of a running turn in rows joined without the space or the line break where a narrow pane split them: the hint, or
 * the elapsed time before it when the hint itself is cut off. `Ctrl+C to stop` is not one: servers print it. */
const splitProgress = /(?:esc|ctrl\+c)\s*to\s*interrupt|esc\s*to\s*stop|\((?:\d+[hms]\s*)+[•·]/i
function showsRunningTurn(rows: string[]): boolean {
  return rows.some(row => clippedInterrupt.test(row)) || splitProgress.test(rows.map(row => row.trim()).join(''))
}
/** Antigravity's first row of a draft too tall for its box. */
const overflowRow = /^↑ \d+ more lines?$/

type Size = { cols: number; rows: number }
const validSize = ({ cols, rows }: Size) => cols >= 2 && rows >= 1 && cols <= 512 && rows <= 256

/** A passive copy of a single PTY. No scrollback, terminal replies or renderer
 * dependency. Writes are asynchronous, so resizes must join the same queue. */
export class TerminalActivity {
  private readonly term: headless.Terminal
  private readonly queue: (string | Size)[] = []
  private pending = 0
  private writing = false
  private disposed = false
  private timer: NodeJS.Timeout | undefined
  private pasting = false
  private submitted = false
  private draft = false
  /** The keys typed since the last Enter, while they are plain text at the end of the line; null once that is not certain. */
  private typed: string | null = ''
  /** The Enter that set `submitted` sent a known local command, which starts no turn. */
  private localCommand = false
  /** The screen was drawn again after the last Enter. */
  private drawnSinceEnter = true
  /** Copilot hides its cursor while the terminal is not focused, as after a click in the Git panel, and leaves it anywhere. */
  private cursorHidden = false
  private value: ScreenActivity | null = null

  constructor(private readonly cli: SessionCli, size: Size, private readonly changed: () => void) {
    this.term = new headless.Terminal({ ...(validSize(size) ? size : { cols: 80, rows: 24 }),
      allowProposedApi: true, scrollback: 0, convertEol: false, logLevel: 'off' })
    // ConPTY overwrites a previous divider with a space-padded row. Match
    // Copilot's emoji widths during the repaint so no old cells survive.
    if (cli === 'copilot') this.term.loadAddon(new UnicodeGraphemesAddon())
    if (!validSize(size)) this.dispose()
    for (const final of ['h', 'l']) {
      this.term.parser.registerCsiHandler({ prefix: '?', final }, params => {
        if (params.includes(25)) this.cursorHidden = final === 'l'
        return false
      })
    }
  }

  get activity(): ScreenActivity | null { return this.value }

  /** The debounced activity can still describe a menu that just disappeared. */
  get copilotApprovalVisible(): boolean {
    return this.cli === 'copilot' && !this.disposed && !this.writing && !this.queue.length
      && !this.term.modes.synchronizedOutputMode && classifyScreen('copilot', this.logicalTail()) === 'approval-needed'
  }

  /** An Enter can arrive before the debounced activity update. Check the same logical lines on a complete frame. */
  get idleCopilotPrompt(): 'empty' | 'draft' | null {
    return this.value === 'idle' ? this.copilotFrame() : null
  }

  /** Keep the transcript, composer and current controls separate, even on
   * narrow terminals where the sidebar hint is omitted. */
  get copilotInputFrame() {
    if (this.cli !== 'copilot') return null
    const rows = this.currentRows()
    if (!rows) return null
    const bottom = rows.findLastIndex(row => divider.test(row.trim()))
    const top = rows.slice(0, bottom).findLastIndex(row => divider.test(row.trim()))
    if (top < 0 || bottom < top + 2 || !/^❯(?:\s|$)/.test(rows[top + 1]!.trimStart())) return null
    const controls = this.logicalRows(rows, bottom + 1, rows.length).join(' ').trim().toLowerCase()
    const body = rows.slice(top + 1, bottom)
    body[0] = body[0]!.trimStart().replace(/^❯ ?/, '')
    for (let i = 1; i < body.length; i++) {
      if (!this.term.buffer.active.getLine(this.term.buffer.active.baseY + top + 1 + i)?.isWrapped) {
        body[i] = body[i]!.replace(/^  /, '')
      }
    }
    // Copilot 1.0.105 wraps text five cells short of the terminal width.
    // Count terminal cells, including wide characters, rather than UTF-16
    // units. Only inspect these cells when checking a multi-row paste.
    const canWrap = (index: number, spaces: number) => {
      const screen = this.term.buffer.active
      const row = screen.baseY + top + index + 1
      const current = screen.getLine(row), next = screen.getLine(row + 1)
      if (!current || !next || !body[index]?.trim() || !body[index + 1]?.trim()) return false
      if (next.isWrapped) return true
      const used = this.endColumn(current) - 2
      const available = this.term.cols - 5
      if (!spaces) return used >= available - 1
      let word = 0
      for (let x = 2; x < this.term.cols; x++) {
        const cell = next.getCell(x)
        if (!cell || (cell.getWidth() && !cell.getChars().trim())) break
        word++
      }
      return used + spaces + word >= available
    }
    return { empty: bottom === top + 2 && rows[top + 1]!.trim() === '❯', controls, body, canWrap,
      outside: this.logicalRows(rows, 0, top).join('\n') }
  }

  get copilotQuestionStep(): string | null {
    if (this.cli !== 'copilot') return null
    const rows = this.currentRows()?.map(row => row.trim()).filter(Boolean)
    if (!rows) return null
    // Copilot 1.0.105 asks inside a box, without the ordinary composer.
    // Require the bottom of the live dialog, so an example in the transcript
    // or a quoted question above an ordinary composer is never an answer.
    const top = rows.findLastIndex(row => /^[╭┌][─━]/.test(row))
    if (top >= 0 && /^[╰└][─━]+[╯┘]$/.test(rows.at(-1)!)) {
      const body = rows.slice(top + 1, -1)
      if (body.every(row => /^[│┃].*[│┃]$/.test(row))) {
        const lines = body.map(row => row.slice(1, -1).trim()).filter(line => line && !/^[─━]+$/.test(line))
        const title = rows[top]!.slice(1, -1).replace(/[─━]/g, '').trim() || lines.shift()
        if (title === 'Question' && lines.length >= 2) {
          const question = lines[0]!
          // The hints wrap inside the border. "Other" keeps the selection
          // controls in front of the multiline editor's submit hints.
          const hint = lines.slice(1).join(' ').toLowerCase()
          if (/(?:^| )↑\/↓ to select · enter to confirm · esc to cancel$/.test(hint)) return 'choices:' + question
          if (/(?:^| )enter to add new line · ctrl\+enter to submit(?: · ctrl\+s to submit \(fallback\))?(?: · ctrl\+g to edit in editor)?(?: · esc to cancel)?$/.test(hint)) return 'text:' + question
        }
      }
    }
    const controls = this.copilotInputFrame?.controls
    if (!controls) return null
    const match = /^(?:[↑↓/]+ (?:to )?navigate · )?enter (?:to )?(select|confirm|submit) · esc (?:to )?(?:cancel|back|close)$/.exec(controls)
    return match?.[1] ?? null
  }

  /** The caller verified that this Enter did not start a turn and a new frame has settled. */
  confirmEmptyCopilotPrompt(): void {
    if (!this.submitted || this.timer || this.copilotFrame() !== 'empty') return
    this.submitted = false
    this.publish('idle')
  }

  private copilotFrame(): 'empty' | 'draft' | null {
    if (this.cli !== 'copilot' || this.disposed || this.writing || this.queue.length
      || this.term.modes.synchronizedOutputMode) return null
    const lines = this.logicalTail().map(row => row.trim())
    if (classifyScreen('copilot', lines) !== 'idle') return null
    const bottom = lines.findLastIndex(line => divider.test(line))
    return lines[bottom - 1] === '❯' && divider.test(lines[bottom - 2] ?? '') ? 'empty' : 'draft'
  }

  /**
   * The prompt box on the whole visible screen, for a caller that types into it and checks what arrived. Null unless a complete
   * frame shows a box with nothing else holding the keys (a turn, an approval, a menu, a trust screen). After an Enter it stays
   * null until a turn has been seen, because the old box can be drawn again first; only a known local command is let through.
   */
  get composer(): Composer | null { return this.readComposer(false) }

  /** WSL automatic sends check the Linux log and current Copilot controls
   * at both stages. The empty prompt's cursor can still be in the footer. */
  get wslPasteComposer(): Composer | null {
    return this.cli === 'copilot' && this.value === 'idle' ? this.readComposer(true) : null
  }

  private readComposer(wslPaste: boolean): Composer | null {
    if (this.submitted && !(this.localCommand && this.drawnSinceEnter)) return null
    if (this.value === 'working' || this.value === 'approval-needed') return null
    const rows = this.currentRows()
    if (!rows) return null
    const bottom = rows.findLastIndex(row => divider.test(row.trim()))
    const top = bottom > 0 ? rows.slice(0, bottom).findLastIndex(row => divider.test(row.trim())) : -1
    const glyph = { codex: /^[›»](?:\s|$)/, claude: /^❯(?:\s|$)/, antigravity: /^>(?:\s|$)/, copilot: /^❯(?:\s|$)/ }[this.cli]
    if (top < 0 || bottom < top + 2 || !glyph.test(rows[top + 1]!)) return null
    // The box itself can be taller than the rows `classifyScreen` reads, so it judges the controls around an empty one.
    const transcript = this.logicalRows(rows, 0, top)
    const above = transcript.slice(-6)
    const footer = this.logicalRows(rows, bottom + 1, rows.length)
    // The badge above is up to 80 ms old and reads whole rows only. Details and queued input can stand between a progress row and
    // the box, so look everywhere: taking old text for a running turn only means that the person presses Enter.
    // Copilot can quote interrupt instructions or elapsed times in an answer.
    // Under the WSL log guard, keep actual progress controls above the box
    // blocking without interpreting all transcript prose as live progress.
    const progress = wslPaste
      ? above.some(row => clippedInterrupt.test(row.trim()) || /(?:esc|ctrl\+c) (?:to )?(?:interrupt|stop)\)?$/i.test(row.trim()))
      : showsRunningTurn(transcript)
    if (progress || showsRunningTurn(footer) || (this.cli === 'codex' && above.slice(-3).some(hasCodexInterrupt))) return null
    const controls = (below: string[]) => classifyScreen(this.cli, [...above, rows[top]!, rows[top + 1]![0]!, rows[bottom]!, ...below])
    const idle = controls(footer) === 'idle'

    const screen = this.term.buffer.active
    const first = rows[top + 1]!.slice(1).trim()
    if (bottom === top + 2 && !overflowRow.test(first) && this.placeholderOnly(top + 1)) {
      return idle && (wslPaste || this.cursorHidden || (screen.cursorY === top + 1 && screen.cursorX === 2)) ? { state: 'empty' } : null
    }

    // With a paste in the box, Claude replaces its hints and Codex drops its footer.
    const pasteFooter = this.cli === 'claude' ? /^paste again to expand$/i.test(footer.join(' ').trim())
      : this.cli === 'codex' && footer.length === 0
    if (!idle && !(pasteFooter && controls(['? for shortcuts']) === 'idle')) return null
    const body = rows.slice(top + 1, bottom)
    body[0] = ' ' + body[0]!.slice(1)
    const last = body.findLastIndex(row => row.trim())
    if (last < 0) return null
    const lastRow = top + 1 + last
    const line = screen.getLine(screen.baseY + lastRow)
    return {
      state: 'text',
      // Copilot 1.0.105 shows only the tail at its height limit, without
      // the overflow indicator that Antigravity uses.
      ...(this.cli === 'copilot' && body.length === Math.max(3, Math.floor((this.term.rows - 4) / 2))
        ? { clipped: true as const } : {}),
      text: body.slice(overflowRow.test(first) ? 1 : 0).join('').replace(/\s+/g, ''),
      cursorAtEnd: this.cursorHidden || (screen.cursorY === lastRow && !!line && screen.cursorX >= this.endColumn(line)),
    }
  }

  /** The cursor and wrapping both use terminal columns, including wide and combined glyphs. */
  private endColumn(line: headless.IBufferLine): number {
    for (let x = line.length - 1; x >= 0; x--) {
      const cell = line.getCell(x)
      if (!cell?.getChars().trim()) continue
      const end = x + cell.getWidth()
      if (this.cli !== 'copilot') return end
      // Copilot counts an Indic conjunct as one grapheme. The add-on's
      // Unicode 15 tables can still split it across several narrow cells.
      const text = line.translateToString(true, 0, end)
      if (!/\p{M}/u.test(text)) return end
      let column = 0, offset = 0, width = 0
      for (const { segment } of graphemes.segment(text)) {
        let span = 0
        const next = offset + segment.length
        while (column < end && offset < next) {
          const part = line.getCell(column)
          if (!part?.getChars()) return end
          span = Math.max(span, part.getWidth())
          offset += part.getChars().length
          column += Math.max(1, part.getWidth())
        }
        if (offset !== next) return end
        width += span
      }
      return column === end ? width : end
    }
    return 0
  }

  /** Whether the prompt row holds nothing but the CLI's own hint, told apart from typed text by its colour. */
  private placeholderOnly(row: number): boolean {
    const screen = this.term.buffer.active
    const line = screen.getLine(screen.baseY + row)
    if (!line) return false
    for (let x = 1; x < this.term.cols; x++) {
      const cell = line.getCell(x)
      if (!cell?.getChars().trim()) continue
      const hint = this.cli === 'antigravity' ? cell.isFgPalette() && cell.getFgColor() === 8
        : this.cli !== 'copilot' && Boolean(cell.isDim())
      if (!hint) return false
    }
    return true
  }

  /** A structured log says a turn is running: the Enter that `submitted` waits on has been taken. */
  turnStarted(): void { this.submitted = false }

  /** Only a complete, current frame can identify the selected option in a startup dialog. */
  currentRows(): string[] | null {
    if (this.disposed || this.writing || this.queue.length || this.term.modes.synchronizedOutputMode) return null
    const screen = this.term.buffer.active
    return Array.from({ length: this.term.rows }, (_, i) => screen.getLine(screen.baseY + i)?.translateToString(true) ?? '')
  }

  private publish(value: ScreenActivity | null): void {
    if (this.value === value) return
    this.value = value
    this.changed()
  }

  /** `local`: Desktop types one of its own commands, which starts no turn. */
  input(data: string, local = false): void {
    if (this.disposed || isPassiveTerminalInput(data)) return
    for (const [key] of data.matchAll(/\x1b\[20[01]~|\x1b\r|\x1b\[[0-?]*[ -/]*[@-~]|\r|[^\x1b\r]+/g)) {
      this.noteTyped(key)
      if (key === '\x1b[200~') this.pasting = true
      else if (key === '\x1b[201~') this.pasting = false
      else if (key === '\x1b\r') continue
      else if (this.pasting) this.draft = true
      else if (key !== '\r' && key !== '\x1b[13u' && key !== '\x1b[13;1u') {
        if (!key.startsWith('\x1b') && /[^\x00-\x1f\x7f]/.test(key)) this.draft = true
      } else {
        // The old prompt can be echoed or repainted after Enter. Wait for
        // actual turn controls before trusting that same idle layout again.
        if (this.value === 'idle' || (this.value === null && this.draft)) {
          const command = local || LOCAL_COMMANDS.has(this.typed?.trim() ?? '')
          // An earlier Enter still waiting for its turn is not explained by this command.
          this.localCommand = command && (!this.submitted || this.localCommand)
          this.submitted = true
          this.publish(null)
        } else if (this.submitted && this.typed?.trim() !== '') this.localCommand = false
        this.typed = ''
        this.drawnSinceEnter = false
        this.draft = false
      }
    }
  }

  private noteTyped(key: string): void {
    if (this.typed === null) { if (key === '\x03') this.typed = ''; return }
    if (key === '\r' || key === '\x1b' || key === '\x1b[13u' || key === '\x1b[13;1u') return
    if (this.pasting || key.startsWith('\x1b')) { this.typed = null; return }
    for (const char of key) {
      if (char === '\x7f' || char === '\b') this.typed = this.typed.slice(0, -1)
      else if (char === '\x03') this.typed = ''
      else if (char >= ' ') this.typed += char
      else { this.typed = null; return }
    }
  }

  output(chunk: string): void {
    if (!chunk || this.disposed) return
    this.pending += chunk.length
    // Dropping bytes would make subsequent differential repaints unreliable.
    if (this.pending > 512 * 1024) return this.dispose()
    const last = this.queue.at(-1)
    if (typeof last === 'string') this.queue[this.queue.length - 1] = last + chunk
    else this.queue.push(chunk)
    this.drain()
  }

  resize(size: Size): void {
    if (this.disposed) return
    if (!validSize(size) || this.queue.length >= 128) return this.dispose()
    this.queue.push(size)
    this.drain()
  }

  private drain(): void {
    if (this.writing || this.disposed) return
    try {
      while (this.queue.length) {
        const next = this.queue.shift()!
        if (typeof next !== 'string') {
          this.term.resize(next.cols, next.rows)
          continue
        }
        this.writing = true
        this.term.write(next, () => {
          if (this.disposed) return
          this.pending -= next.length
          this.writing = false
          this.drawnSinceEnter = true
          this.schedule()
          this.drain()
        })
        return
      }
      this.schedule()
    } catch { this.dispose() }
  }

  /** The rows with text from `start` up to `end`, each joined with the rows the terminal wrapped it onto. */
  private logicalRows(rows: string[], start: number, end: number): string[] {
    const screen = this.term.buffer.active
    const joined: string[] = []
    for (let i = start; i < end; i++) {
      if (i > start && screen.getLine(screen.baseY + i)?.isWrapped) joined.push((joined.pop() ?? '') + rows[i]!)
      else joined.push(rows[i]!)
    }
    return joined.filter(row => row.trim())
  }

  private logicalTail(): string[] {
    const screen = this.term.buffer.active
    const rows: string[] = []
    // The Copilot composer can occupy half a tall terminal. Its top border
    // and the status just above it must survive classification.
    const limit = this.cli === 'copilot' ? this.term.rows : 15
    for (let i = screen.baseY + this.term.rows - 1; i >= screen.baseY && rows.length < limit; i--) {
      const line = screen.getLine(i)
      if (!line) break
      let text = line.translateToString(true)
      while (i > screen.baseY && screen.getLine(i)?.isWrapped) {
        text = (screen.getLine(--i)?.translateToString(false) ?? '') + text
      }
      if (text.trim()) rows.unshift(text)
    }
    return rows
  }

  private schedule(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.disposed) return
      try {
        if (this.term.modes.synchronizedOutputMode) return this.publish(null)
        const result = classifyScreen(this.cli, this.logicalTail())
        if (result === 'working' || result === 'approval-needed') this.submitted = false
        this.publish(this.submitted && result === 'idle' ? null : result)
      } catch { this.dispose() }
    }, 80)
    this.timer.unref()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    clearTimeout(this.timer)
    this.queue.length = 0
    this.term.dispose()
    this.publish(null)
  }
}
