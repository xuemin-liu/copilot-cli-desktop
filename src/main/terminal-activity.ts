import headless from '@xterm/headless'
import { voiceFrame } from './codex-voice.js'
import { UnicodeGraphemesAddon } from './copilot-unicode.js'
import type { SessionCli } from './session-cli.js'
import type { ScreenActivity } from './types.js'
import { startupTrustPromptOnScreen } from './bundled-skills.js'
import { isPassiveTerminalInput } from './session-task.js'

const divider = /^[─━]{4,}$/
const dividerFragment = /^[─━]+$/
/** Claude writes a session's name into the rule above its composer. A name that leaves no room for dashes has only a space in
 * front. Prose can look the same, so the caller also checks the row's width and that the prompt is directly below. */
const titledRule = /^(?:[─━]+)? \S.* [─━]+$/
const claudePrompt = /^❯(?:\s|$)/
/** `✻ Simmering… (15s · ↓ 516 tokens)`, at first without the brackets. A finished turn leaves `✻ Simmered for 16s`.
 * A row padded to the full width can be joined with the tip or task below it, after at least two spaces. */
const claudeProgress = /^[·✢✳✶✻✽*●] \S[^…]*…(?:\s*$| \(| {2})/
/** What Claude starts in the first column: its progress row, replies, and what the person sent. `·` also separates the
 * details of the progress row, so a row that wraps there does not start a new one. */
const claudeMarker = (row: string) => /^[✢✳✶✻✽*●❯]/.test(row) || claudeProgress.test(row)
// ConPTY can wrap a padded prompt into its queue hint. Keep the hint on its own row in both screen readers.
// A narrow pane omits the label and shows only the shortcut.
const claudeQueueHint = /^  (?:⎿  Queued · )?ctrl\+x ctrl\+s to send now *$/
const startsClaudeRow = (row: string) => claudeMarker(row) || claudeQueueHint.test(row)
const claudeElapsed = /… \((?:.* · )?\d+[hms]\b/
/** The mode that starts Claude's footer. A narrow pane or a background shell leaves no other sign of an idle prompt. */
const claudeMode = /^(?:⏵⏵|⏸) (?:manual mode|accept edits|plan mode|auto mode|bypass permissions) on(?: |$)/i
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

function hasCodexModelOrContext(footer: string): boolean {
  return /\d+% (?:context )?left\b/i.test(footer) || /^(?:gpt-|o\d|codex)[^·]+ · /i.test(footer)
}

/** Tips and tasks can stand between the progress row and the composer, but they are indented. The last marker in the first
 * column decides, so a reply, a new prompt or a finished turn ends an earlier progress row. */
function claudeTurn(above: string[]): 'running' | 'unclear' | 'none' {
  const index = above.findLastIndex(claudeMarker)
  const row = above[index] ?? ''
  if (!claudeProgress.test(row)) return 'none'
  if (!row.startsWith('●') || claudeElapsed.test(row)) return 'running'
  // Reduced motion uses the same ● as a reply ending in an ellipsis. Before the timer appears,
  // a queued prompt with its send-now hint directly above the progress row confirms the turn.
  if (!claudeQueueHint.test(above[index - 1] ?? '')) return 'unclear'
  let prompt = index - 2
  while (above[prompt]?.startsWith('  ')) prompt-- // Claude indents continuations of a multiline prompt.
  return claudePrompt.test(above[prompt] ?? '') ? 'running' : 'unclear'
}

/** A narrow pane cuts off the end of the footer's hints, sometimes right after a separator. Only `← for agents` and
 * `↓ to manage` come after the interrupt hint, so any other last hint can hide it. */
function clipsClaudeInterrupt(footer: string[]): boolean {
  return footer.some(row => {
    const hint = /(?:^|·)([^·]*)(?:…|·)$/.exec(row)?.[1]?.trim()
    return hint !== undefined && ('esc to interrupt'.startsWith(hint.toLowerCase()) || (claudeMode.test(row) && !/^[←↓]/.test(hint)))
  })
}

// A draft can span several lines, including lines resembling UI hints.
function composerBox(lines: string[], prompt: RegExp) {
  const bottom = lines.findLastIndex(line => divider.test(line))
  const top = bottom > 0 ? lines.slice(0, bottom).findLastIndex(line => divider.test(line)) : -1
  return top >= 0 && bottom > top + 1 && prompt.test(lines[top + 1]!)
    && bottom >= lines.length - 4 && !lines.slice(bottom + 1).some(line => prompt.test(line))
    ? { top, bottom } : null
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
  const box = composerBox(lines, prompt)
  const index = box ? box.top + 1 : lines.findLastIndex(line => prompt.test(line))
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

  if (index < 0 || (!box && index < lines.length - 5)) return null
  const statusIndex = (box?.top ?? index) - 1
  const status = lines[statusIndex] ?? ''
  const footer = lines.slice((box?.bottom ?? index) + 1).join(' ')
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
    return shortcuts.test(footer) || hasCodexModelOrContext(footer) ? 'idle' : null
  }
  if (!box) return null
  // Claude drops `esc to interrupt` from its footer once a draft is typed during a turn.
  const turn = cli === 'claude' ? claudeTurn(nonempty.slice(0, box.top)) : 'none'
  if (turn === 'running') return 'working'
  if (interrupt.test(footer)) return 'working'
  if (cli === 'antigravity' && !/enter.*(?:confirm|select)/i.test(footer)
    && (/esc to cancel/i.test(footer) || /^[⠁-⣿✦●◉] (?:thinking|working|generating)\b.{0,80}esc to (?:cancel|interrupt|stop)\)?$/i.test(status))) return 'working'
  if (menu.test(footer) || /\b(?:loading|connecting|starting|reconnecting)\b/i.test(footer)) return null
  switch (cli) {
    case 'claude':
      if (turn === 'unclear' || clipsClaudeInterrupt(lines.slice(box.bottom + 1))) return null
      return shortcuts.test(footer) || /shift\+tab to cycle|← for agents/i.test(footer) || claudeMode.test(footer) ? 'idle' : null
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
const maxRows = 256
const validSize = ({ cols, rows }: Size) => cols >= 2 && rows >= 1 && cols <= 512 && rows <= maxRows

// xterm 6.0.0 retains the largest height while the alternate buffer is
// empty. Keep the trim threshold above all supported heights for taller
// panes, without allocating arbitrary scrollback. A full ring can still
// leave hidden rows after a resize, so check alignment separately.
function syncAlternateCapacity(term: headless.Terminal, capacity: number): void {
  const lines = (term as unknown as {
    _core: { _bufferService: { buffers: { alt: { lines: { length: number; maxLength: number } } } } }
  })._core._bufferService.buffers.alt.lines
  // A switch during suspension still fills the bounded viewport.
  if (!lines.length) lines.maxLength = Math.max(term.rows, Math.min(maxRows + 1, capacity))
}

// Reflow before the first oversized resize can leave xterm 6.0.0 with
// fewer lines than the viewport offset plus its height. A circular lookup
// then aliases the last row to an earlier one, even after a full erase.
// Replace the storage without resetting modes, margins or tab stops.
function realignNormal(term: headless.Terminal): boolean {
  const view = term.buffer.normal
  if (view.baseY + term.rows <= view.length) return false
  type Normal = { lines: { length: number }; ybase: number; ydisp: number; fillViewportRows(): void }
  const normal = (term as unknown as { _core: { _bufferService: { buffers: { normal: Normal } } } })._core._bufferService.buffers.normal
  normal.lines.length = 0
  normal.ybase = normal.ydisp = 0
  normal.fillViewportRows()
  if (view.baseY + term.rows > view.length) throw new Error('Incomplete terminal viewport')
  return true
}

// ConPTY can redraw with home + text + erase-to-end on each line, without
// clearing the display. Mark every cell in the passive copy so even a missed
// prefix keeps the frame ineligible. Writing markers as escape sequences
// would corrupt a split control sequence, the cursor and terminal modes.
const unseen = '\ufdd0'
function resetLines(term: headless.Terminal, buffer: headless.IBuffer, fill: 'unseen' | 'blank'): void {
  // @xterm/headless 6.0.0 exposes read-only lines. Isolate the internal
  // operations here. A changed API must fail closed in the observer.
  const cell = buffer.getNullCell() as headless.IBufferCell & {
    setFromCharData(data: [number, string, number, number]): void
    bg: number
  }
  if (fill === 'unseen') {
    cell.setFromCharData([0, unseen, 1, unseen.charCodeAt(0)])
    // Unknown cells might be protected. Selective ED/EL cannot prove that
    // they were cleared. Ordinary erases and printing still overwrite them.
    cell.bg |= 0x20000000 // xterm 6.0.0 BgFlags.PROTECTED
  }
  for (let i = 0; i < term.rows; i++) {
    const line = buffer.getLine(buffer.baseY + i) as headless.IBufferLine & {
      _line: {
        resize(cols: number, cell: headless.IBufferCell): void
        fill(cell: headless.IBufferCell): void
        isWrapped: boolean
      }
    }
    // Alternate lines can retain their old width after a shrink. Cells
    // beyond the viewport would never be replaced by erase-to-end.
    if (line.length > term.cols) line._line.resize(term.cols, cell)
    line._line.fill(cell)
    line._line.isWrapped = false
  }
}

type StopReason = 'closed' | 'output-overflow' | 'resize-overflow' | 'error'

// xterm 6.0.0 calls parse from its write timer, outside the try around
// term.write. A failed parse loses stream alignment. Stop this observer
// and ignore any continuation scheduled by xterm for the same write.
function guardParser(term: headless.Terminal, failed: () => void): void {
  type Parser = { parse(data: string | Uint8Array, resume?: boolean): void | Promise<boolean> }
  const input = (term as unknown as { _core: { _inputHandler: Parser } })._core._inputHandler
  const parse = input.parse.bind(input)
  let stopped = false
  const stop = () => {
    stopped = true
    failed()
    return false
  }
  input.parse = (data, resume) => {
    if (stopped) return
    try { return parse(data, resume)?.catch(stop) }
    catch { stop() }
  }
}

// Observe the pinned xterm 6.0.0 input handler without scanning raw
// bytes, which can contain split escapes and string controls. Public
// scroll events cannot report a scroll that only the renderer made.
function observeRecovery(term: headless.Terminal, printed: () => void, setTab: () => void,
  moveTab: () => void, backspace: () => void, mayScroll: () => void): void {
  type Input = {
    print(data: Uint32Array, start: number, end: number): void
    lineFeed(): boolean
    index(): boolean
    tabSet(): boolean
    tab(): boolean
    backspace(): boolean
    eraseInDisplay(params: { params: ArrayLike<number> }, selective?: boolean): boolean
  }
  const input = (term as unknown as { _core: { _inputHandler: Input } })._core._inputHandler
  const print = input.print.bind(input)
  const tabSet = input.tabSet.bind(input)
  const tab = input.tab.bind(input)
  const bs = input.backspace.bind(input)
  // LF, VT and FF use lineFeed. IND and NEL use index. Printing can
  // scroll via autowrap, including when a character is repeated.
  for (const method of ['lineFeed', 'index'] as const) {
    const advance = input[method].bind(input)
    input[method] = () => { mayScroll(); return advance() }
  }
  input.print = (data, start, end) => {
    if (end > start) {
      mayScroll()
      printed()
    }
    print(data, start, end)
  }
  input.tabSet = () => { setTab(); return tabSet() }
  input.tab = () => { moveTab(); return tab() }
  input.backspace = () => { backspace(); return bs() }
  // At the last cell ED 1 covers the entire display. xterm 6.0.0 also
  // tries to unwrap a nonexistent next line there, which can throw from
  // its asynchronous parser after a shrink. ED 2 avoids the extra lookup.
  const erase = input.eraseInDisplay.bind(input)
  input.eraseInDisplay = (params, selective) => {
    const screen = term.buffer.active
    const whole = params.params[0] === 1 && screen.cursorY === term.rows - 1 && screen.cursorX >= term.cols - 1
    return erase(whole ? { params: [2] } : params, selective)
  }
}

/** A passive copy of a single PTY. No scrollback, terminal replies or renderer
 * dependency. Writes are asynchronous, so resizes must join the same queue. */
export class TerminalActivity {
  private readonly term: headless.Terminal
  private readonly queue: (string | Size)[] = []
  private pending = 0
  private writing = false
  private disposed: StopReason | undefined
  private unsupported = false
  private observingRecovery = false
  private ptySize: Size
  private alternateCapacity: number
  private hiddenAlternateRows = false
  // Upper bound on hidden renderer rows the bounded observer cannot see.
  private unseenAlternateRows = 0
  private readonly stale = new Set<headless.IBuffer['type']>()
  // A row-by-row repaint proves visible cells only. The renderer may
  // still have different wrap flags or hidden alternate-screen columns.
  private readonly uncertainLayout = new Set<headless.IBuffer['type']>()
  private readonly staleCursor = new Set<headless.IBuffer['type']>()
  private readonly staleTabs = new Set<headless.IBuffer['type']>()
  // Absolute positioning aligns the cursor without proving a full repaint.
  private cursorAligned = false
  private redraw: 'waiting' | 'cleared' | 'homed' = 'waiting'
  private pendingResizes = 0
  private idleBeforeResize = false
  private timer: NodeJS.Timeout | undefined
  private sampleDue = false
  private pasting = false
  private submitted: false | 'turn' | 'redraw' = false
  private draft = false
  /** The keys typed since the last Enter, while they are plain text at the end of the line; null once that is not certain. */
  private typed: string | null = ''
  /** The Enter that set `submitted` sent a known local command, which starts no turn. */
  private localCommand = false
  /** The screen was drawn again after the last Enter. */
  private drawnSinceEnter = true
  private pendingAtEnter = 0
  /** Copilot hides its cursor while the terminal is not focused, as after a click in the Git panel, and leaves it anywhere. */
  private cursorHidden = false
  private value: ScreenActivity | null = null

  constructor(private readonly cli: SessionCli, size: Size, private readonly changed: () => void) {
    this.ptySize = size
    this.alternateCapacity = size.rows
    this.term = new headless.Terminal({ ...(validSize(size) ? size : { cols: 80, rows: 24 }),
      allowProposedApi: true, scrollback: 0, convertEol: false, logLevel: 'off' })
    // ConPTY overwrites a previous divider with a space-padded row. Match
    // Copilot's emoji widths during the repaint so no old cells survive.
    // Claude's rule has to end in the last column with an emoji in the name.
    if (cli === 'copilot' || cli === 'claude') this.term.loadAddon(new UnicodeGraphemesAddon())
    try { guardParser(this.term, () => this.dispose('error')) }
    catch { this.dispose('error'); return }
    let restoringNormal = false
    this.term.buffer.onBufferChange(buffer => {
      const restored = restoringNormal && buffer.type === 'normal'
      restoringNormal = false
      // Leaving the alternate buffer clears its history, but xterm can
      // retain the saved absolute row across visits.
      if (buffer.type === 'normal') {
        this.hiddenAlternateRows = false
        this.unseenAlternateRows = 0
        this.alternateCapacity = this.ptySize.rows
        if (this.observingRecovery) {
          this.staleCursor.add('alternate')
          try { syncAlternateCapacity(this.term, this.alternateCapacity) } catch { this.dispose('error') }
        }
      }
      if (this.disposed || this.unsupported || !this.stale.size) return
      // xterm copies the outgoing cursor, except that ?1049l restores
      // the saved normal cursor. A bad save is handled by restore below.
      if (!this.awaitingRedraw && (restored || this.redraw === 'homed')) return
      this.invalidate(buffer.type)
    })
    this.term.parser.registerCsiHandler({ final: 'J' }, params => {
      if (params[0] === 2 && !this.unsupported) {
        this.uncertainLayout.delete(this.term.buffer.active.type)
        if (this.awaitingRedraw && this.redraw !== 'homed') this.redraw = 'cleared'
      }
      return false
    })
    const position = (params: (number | number[])[]) => {
      if (this.unsupported || !this.awaitingRedraw || params.length > 2 || params.some(Array.isArray)) return false
      this.cursorAligned = true
      if (this.redraw !== 'homed' && params.every(p => p === 0 || p === 1)) {
        try {
          // Until home, wrapping at the bounded width can leave the cursor
          // elsewhere. Only a full display erase is independent of it.
          if (this.redraw !== 'cleared') {
            this.uncertainLayout.add(this.term.buffer.active.type)
            resetLines(this.term, this.term.buffer.active, 'unseen')
          }
          this.redraw = 'homed'
        } catch { this.dispose('error') }
      }
      return false
    }
    for (const final of ['H', 'f']) this.term.parser.registerCsiHandler({ final }, position)
    // Home aligns only the current cursor. Restoring a position saved
    // at the wrong width can put a later erase on a different cell.
    const save = () => {
      const type = this.term.buffer.active.type
      if (this.unsupported || (this.awaitingRedraw && this.redraw !== 'homed')) this.staleCursor.add(type)
      else this.staleCursor.delete(type)
      return false
    }
    const restore = (type = this.term.buffer.active.type) => {
      if (this.staleCursor.has(type)) this.invalidate(type)
      return false
    }
    this.term.parser.registerEscHandler({ final: '7' }, save)
    this.term.parser.registerEscHandler({ final: '8' }, () => restore())
    this.term.parser.registerCsiHandler({ final: 's' }, save)
    this.term.parser.registerCsiHandler({ final: 'u' }, () => restore())
    for (const final of ['h', 'l']) {
      this.term.parser.registerCsiHandler({ prefix: '?', final }, params => {
        if (params.includes(25)) this.cursorHidden = final === 'l'
        restoringNormal = final === 'l' && params.includes(1049) && this.term.buffer.active.type === 'alternate'
        if (params.includes(1048) || params.includes(1049)) {
          // One callback precedes the whole mode list. A buffer switch
          // in that list can change which cursor a later mode uses.
          if (this.observingRecovery && params.filter(p => p === 47 || p === 1047 || p === 1048 || p === 1049).length > 1) {
            this.invalidateBuffers()
          } else if (final === 'h') save()
          else restore(params.includes(1049) ? 'normal' : this.term.buffer.active.type)
        }
        return false
      })
    }
    if (!validSize(size)) this.resize(size)
  }

  get activity(): ScreenActivity | null { return this.value }

  /** The debounced activity can still describe a menu that just disappeared. */
  get copilotApprovalVisible(): boolean {
    return this.cli === 'copilot' && this.complete && classifyScreen('copilot', this.logicalTail()) === 'approval-needed'
  }

  get diagnostic() {
    if (this.disposed) return this.disposed
    if (this.unsupported) return 'unsupported-size'
    if (this.writing || this.queue.length) return 'updating'
    if (this.term.modes.synchronizedOutputMode) return 'synchronized-output'
    if (this.awaitingRedraw) return 'awaiting-redraw'
    if (this.submitted) return 'submitted'
    return this.value ?? 'unclassified'
  }

  private get awaitingRedraw(): boolean { return this.stale.has(this.term.buffer.active.type) }

  private get complete(): boolean {
    return !this.disposed && !this.writing && !this.queue.length && !this.awaitingRedraw && !this.term.modes.synchronizedOutputMode
  }

  /** A box can be empty while its footer still says Loading. Only use this for keys, never to authorize a paste. */
  get emptyCopilotInput(): boolean {
    return this.copilotInputFrame?.empty ?? this.submitted === 'redraw'
  }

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
    if (this.cli !== 'copilot' || !this.complete) return null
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
    // A long task list can push Claude's progress row out of `above`.
    if (this.cli === 'claude' && claudeTurn(transcript) !== 'none') return null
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

  get codexVoiceFrame() {
    return this.cli === 'codex' && this.complete ? voiceFrame(this.term) : null
  }

  /** Only a complete, current frame can identify the selected option in a startup dialog. */
  currentRows(): string[] | null {
    if (!this.complete) return null
    const screen = this.term.buffer.active
    return Array.from({ length: this.term.rows }, (_, i) => screen.getLine(screen.baseY + i)?.translateToString(true) ?? '')
  }

  private publish(value: ScreenActivity | null): void {
    if (this.value === value) return
    this.value = value
    this.changed()
  }

  /** Only a known non-submitting Copilot Enter may recover on a redraw alone. */
  input(data: string, local = false, wait: 'turn' | 'redraw' | 'receipt' = 'turn'): void {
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
        const idle = this.value === 'idle' || (this.value === null && (!this.submitted || this.typed?.trim() !== '')
          && this.complete && classifyScreen(this.cli, this.logicalTail()) === 'idle')
        // Even when the first idle frame has not arrived, a relay must confirm an empty Enter.
        const trackedEnter = wait !== 'turn' && data === '\r' && this.cli === 'copilot'
        if (idle || trackedEnter || this.submitted === 'redraw' || this.idleBeforeResize || (this.value === null && this.draft) || this.awaitingRedraw) {
          const command = local || LOCAL_COMMANDS.has(this.typed?.trim() ?? '')
          // An earlier Enter still waiting for its turn is not explained by this command.
          this.localCommand = command && (!this.submitted || this.localCommand)
          this.submitted = trackedEnter && wait === 'redraw' && this.submitted !== 'turn' ? 'redraw' : 'turn'
          this.publish(null)
        } else if (this.submitted && this.typed?.trim() !== '') this.localCommand = false
        this.idleBeforeResize = false
        this.typed = ''
        this.drawnSinceEnter = false
        this.pendingAtEnter = this.pending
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
    if (this.pending > 512 * 1024) return this.dispose('output-overflow')
    const last = this.queue.at(-1)
    if (typeof last === 'string') this.queue[this.queue.length - 1] = last + chunk
    else this.queue.push(chunk)
    this.drain()
  }

  resize(size: Size): void {
    if (this.disposed) return
    if (this.queue.length >= 128) return this.dispose('resize-overflow')
    this.pendingResizes++
    this.queue.push(size)
    if (!validSize(size)) this.suspend()
    else if (this.observingRecovery && this.writing && (size.cols !== this.term.cols || size.rows !== this.term.rows)) {
      // Enter can arrive before the resize drains, including after a
      // history recall with no printable input. Keep that evidence private.
      this.idleBeforeResize ||= this.value === 'idle'
      this.publish(null)
    }
    this.drain()
  }

  private suspend(): void {
    this.unsupported = true
    // xterm can repopulate stops on either buffer during a skipped
    // resize, even if no tab controls appear in the output.
    this.staleTabs.add('normal')
    this.staleTabs.add('alternate')
    if (!this.observingRecovery) {
      try {
        this.watchRecovery()
        this.observingRecovery = true
      } catch { return this.dispose('error') }
    }
    this.invalidateBuffers()
  }

  private invalidateBuffers(): void {
    this.stale.add('normal')
    this.stale.add('alternate')
    this.uncertainLayout.add('normal')
    this.uncertainLayout.add('alternate')
    this.staleCursor.add('normal')
    this.staleCursor.add('alternate')
    this.cursorAligned = false
    this.redraw = 'waiting'
    this.publish(null)
  }

  private invalidate(type: headless.IBuffer['type']): void {
    this.stale.add(type)
    this.cursorAligned = false
    this.redraw = 'waiting'
    this.publish(null)
  }

  private watchRecovery(): void {
    // xterm saves the absolute row, then subtracts the current scrollback
    // length on restore. Even the alternate buffer can accumulate history
    // if it grew while inactive. ED 3 raises no scroll event in a buffer
    // that has no history to clear.
    const scrolled = () => {
      this.staleCursor.add(this.term.buffer.active.type)
    }
    this.term.onScroll(scrolled)
    for (const prefix of ['', '?']) this.term.parser.registerCsiHandler({ prefix, final: 'J' }, params => {
      if (params[0] === 3) scrolled()
      // xterm 6.0.0 clears the next wrap flag by absolute row on ED 1.
      // Different scrollback lengths can leave different wraps behind.
      if (params[0] === 1 && this.term.buffer.active.cursorX >= this.term.cols - 1) {
        this.uncertainLayout.add(this.term.buffer.active.type)
      }
      return false
    })
    // Tab stops set or removed at an uncertain cursor can outlive even a
    // full erase. A tab-dependent move then requires a fresh home and paint.
    const editTab = () => {
      if (this.unsupported || (this.awaitingRedraw && this.redraw !== 'homed')) this.staleTabs.add(this.term.buffer.active.type)
    }
    const moveTab = () => {
      const type = this.term.buffer.active.type
      if (this.staleTabs.has(type)) this.invalidate(type)
      return false
    }
    this.term.parser.registerCsiHandler({ final: 'g' }, params => {
      if (params[0] === 3 && !this.unsupported) this.staleTabs.delete(this.term.buffer.active.type)
      else if (params[0] === 0) editTab()
      return false
    })
    for (const final of ['I', 'Z']) this.term.parser.registerCsiHandler({ final }, moveTab)
    // Insertions can push text into a longer alternate line even after
    // a full clear. A subsequent deletion can pull that text back in.
    const shiftRight = () => {
      if (this.term.buffer.active.type === 'alternate') this.uncertainLayout.add('alternate')
      return false
    }
    const shiftLeft = () => {
      if (this.term.buffer.active.type === 'alternate' && this.uncertainLayout.has('alternate')) this.invalidate('alternate')
      return false
    }
    for (const id of [{ final: '@' }, { intermediates: ' ', final: 'A' }]) {
      this.term.parser.registerCsiHandler(id, shiftRight)
    }
    for (const id of [{ final: 'P' }, { intermediates: ' ', final: '@' }]) {
      this.term.parser.registerCsiHandler(id, shiftLeft)
    }
    // DECIC and DECDC pass a pending wrap position to xterm unchanged.
    // It takes the position modulo the backing width, which can differ
    // from the visible width on the alternate screen even after ED 2.
    for (const final of ['}', '~']) {
      this.term.parser.registerCsiHandler({ intermediates: "'", final }, () => {
        const buffer = this.term.buffer.active
        if (buffer.type === 'alternate' && buffer.cursorX >= this.term.cols) this.invalidate('alternate')
        return final === '}' ? shiftRight() : shiftLeft()
      })
    }
    observeRecovery(this.term, () => {
      if (this.term.modes.insertMode) shiftRight()
      // An erase after printing at an unsynchronized cursor can leave
      // just the bounded copy blank. Require another clear.
      if (this.redraw === 'cleared') this.redraw = 'waiting'
    }, editTab, moveTab, () => {
      const { type, cursorX } = this.term.buffer.active
      if (!cursorX && this.term.modes.reverseWraparoundMode && this.uncertainLayout.has(type)) this.invalidate(type)
    }, () => {
      // An alternate screen can inherit an unaligned cursor even at a
      // supported size. Account for possible history before a later home
      // in this same write makes the visible cursor trustworthy again.
      const spare = this.alternateCapacity - this.ptySize.rows
      if (spare > 0 && this.term.buffer.active.type === 'alternate'
        && (!validSize(this.ptySize) || (this.awaitingRedraw && !this.cursorAligned))) {
        this.unseenAlternateRows = Math.max(this.unseenAlternateRows, spare)
      }
    })
  }

  private trackPtySize(next: Size): void {
    const previous = this.ptySize
    this.ptySize = next
    if (this.term.buffer.active.type === 'normal') {
      this.alternateCapacity = Math.max(this.alternateCapacity, next.rows)
    } else if (next.rows !== previous.rows || next.cols !== previous.cols) {
      // A skipped growth can retain history in the renderer that the
      // observer later pulls into view at a different cursor position.
      // Capture the offset before the two resize sequences diverge.
      if (validSize(previous) && !validSize(next)) {
        const offset = this.term.buffer.alternate.baseY
        // A full bounded line list may have discarded further history.
        const bound = offset + previous.rows >= maxRows + 1 ? this.alternateCapacity - previous.rows : offset
        this.unseenAlternateRows = Math.max(this.unseenAlternateRows, offset, bound)
      }
      // Shrinking by one row can leave earlier scrolls hidden. Only
      // credit the capacity removed, including across successive trims.
      const trimmed = Math.max(0, this.alternateCapacity - next.rows)
      this.unseenAlternateRows = Math.max(0, this.unseenAlternateRows - trimmed)
      this.alternateCapacity = next.rows
    }
  }

  private beforeResize({ cols, rows }: Size): void {
    if (!this.observingRecovery || (cols === this.term.cols && rows === this.term.rows)) return
    for (const type of this.uncertainLayout) this.stale.add(type)
    // ED 2 leaves scrollback intact. The renderer can pull those rows
    // back on height growth or reflow, moving even a freshly homed cursor.
    const normal = this.term.buffer.normal
    this.staleCursor.add('normal')
    this.staleCursor.add('alternate')
    if (rows > this.term.rows) {
      this.stale.add('normal')
      this.stale.add('alternate')
    }
    if (cols > this.term.cols && !this.stale.has('normal')) {
      for (let i = 0; i < this.term.rows; i++) {
        if (normal.getLine(normal.baseY + i)?.isWrapped) {
          this.stale.add('normal')
          break
        }
      }
    }
    if (cols < this.term.cols) {
      this.stale.add('normal')
      // Reflowing rows full of coverage markers can leave xterm 6.0.0
      // with a nonzero baseY even with zero scrollback. Discard these
      // untrusted rows before reflow. The next home starts coverage anew.
      resetLines(this.term, normal, 'blank')
      this.uncertainLayout.add('alternate')
      this.stale.add('alternate')
    }
    if (this.awaitingRedraw) this.invalidate(this.term.buffer.active.type)
  }

  private fullyRedrawn(): boolean {
    if (this.redraw !== 'homed' || this.pendingResizes) return false
    const buffer = this.term.buffer.active
    if (this.hiddenAlternateRows && buffer.type === 'alternate') return false
    for (let i = 0; i < this.term.rows; i++) {
      if (buffer.getLine(buffer.baseY + i)?.translateToString().includes(unseen) !== false) return false
    }
    return true
  }

  private drain(): void {
    if (this.writing || this.disposed) return
    try {
      while (this.queue.length) {
        const next = this.queue.shift()!
        if (typeof next !== 'string') {
          // Keep parsing at the last bounded size while suspended. Only
          // the newest queued resize can start a fresh observation.
          this.pendingResizes--
          // Track the PTY in write order. Leaving the alternate screen
          // recreates its line list at this height, even while suspended.
          this.trackPtySize(next)
          if (!validSize(next)) syncAlternateCapacity(this.term, this.alternateCapacity)
          else {
            this.beforeResize(next)
            // Reflow updates saved rows in both buffers. On an incomplete
            // screen even the coverage markers can change those positions.
            for (const type of this.stale) this.staleCursor.add(type)
            if (this.unsupported && !this.pendingResizes) {
              // xterm resets both buffers' scroll margins on a real resize.
              // Returning to the retained dimensions would otherwise skip it.
              if (this.term.cols === next.cols && this.term.rows === next.rows) {
                this.term.resize(next.cols, next.rows === 1 ? 2 : next.rows - 1)
              }
            }
            this.term.resize(next.cols, next.rows)
            if (this.observingRecovery) {
              if (realignNormal(this.term)) {
                this.staleCursor.add('normal')
                this.stale.add('normal')
                if (this.term.buffer.active.type === 'normal') this.invalidate('normal')
              }
              syncAlternateCapacity(this.term, this.alternateCapacity)
              // With hidden rows after resize, xterm can alias visible
              // lines to the same storage. Even ED 2 cannot fix that.
              this.hiddenAlternateRows = this.unseenAlternateRows > 0 || this.term.buffer.alternate.baseY > 0
              if (this.hiddenAlternateRows) this.invalidate('alternate')
            }
            if (!this.pendingResizes && this.awaitingRedraw) {
              this.unsupported = false
              this.cursorAligned = false
              this.redraw = 'waiting'
            }
          }
          continue
        }
        this.writing = true
        this.term.write(next, () => {
          if (this.disposed) return
          this.pending -= next.length
          this.writing = false
          if (next.length > this.pendingAtEnter) this.drawnSinceEnter = true
          this.pendingAtEnter = Math.max(0, this.pendingAtEnter - next.length)
          if (this.sampleDue) this.sample()
          this.schedule()
          this.drain()
        })
        return
      }
      this.schedule()
    } catch { this.dispose('error') }
  }

  /** The rows with text from `start` up to `end`, each joined with the rows the terminal wrapped it onto. */
  private logicalRows(rows: string[], start: number, end: number): string[] {
    const screen = this.term.buffer.active
    const joined: string[] = []
    for (let i = start; i < end; i++) {
      if (i > start && screen.getLine(screen.baseY + i)?.isWrapped
        // ConPTY also marks the row below a row padded to the full width as wrapped. Claude indents the text it wraps itself.
        && !(this.cli === 'claude' && startsClaudeRow(rows[i]!))) joined.push((joined.pop() ?? '') + rows[i]!)
      else joined.push(rows[i]!)
    }
    return joined.filter(row => row.trim())
  }

  private titledRuleAt(row: number): boolean {
    const screen = this.term.buffer.active
    const line = screen.getLine(row)
    return !!line && titledRule.test(line.translateToString(true)) && this.endColumn(line) === this.term.cols
      && claudePrompt.test(screen.getLine(row + 1)?.translateToString(true) ?? '')
  }

  private logicalTail(splitRules = this.cli === 'codex' || this.cli === 'claude'): string[] {
    const screen = this.term.buffer.active
    const rows: string[] = []
    let split = false
    let rules = 0
    // Only the rule above the composer can hold a name, so the one below it has been collected by then.
    const titled = (row: number) => splitRules && this.cli === 'claude' && rules === 1 && this.titledRuleAt(row)
    const plainRule = '─'.repeat(this.term.cols)
    // The Copilot composer can occupy half a tall terminal. Its top border
    // and the status just above it must survive classification. So must a
    // tall Claude draft, or the tasks below Claude's progress row.
    const limit = this.cli === 'copilot' || this.cli === 'claude' ? this.term.rows : 15
    for (let i = screen.baseY + this.term.rows - 1; i >= screen.baseY && rows.length < limit; i--) {
      const line = screen.getLine(i)
      if (!line) break
      let text = line.translateToString(true)
      if (titled(i)) {
        text = plainRule
        split = true
      }
      while (i > screen.baseY && screen.getLine(i)?.isWrapped) {
        if (splitRules && this.cli === 'claude' && startsClaudeRow(screen.getLine(i)!.translateToString(true))) {
          split = true
          break
        }
        const previous = titled(i - 1) ? plainRule : screen.getLine(i - 1)?.translateToString(false) ?? ''
        // ConPTY can wrap directly into or out of a full-width rule.
        // Keep reflowed pieces of the same rule together, even a single cell.
        if (splitRules && rules < 2 && (
          (divider.test(previous) && !dividerFragment.test(text)) ||
          (text.length >= this.term.cols && divider.test(text) && !dividerFragment.test(previous))
        )) {
          split = true
          break
        }
        i--
        text = previous + text
      }
      // Once both borders have been collected, leave transcript wraps alone.
      if (splitRules && rules < 2 && divider.test(text.trim())) rules++
      if (text.trim()) rows.unshift(text)
    }
    if (split) {
      // A lone separator in the transcript must not turn the following text
      // into an unboxed prompt. Require the same complete box as classifyScreen.
      const lines = rows.map(row => row.trim().replace(/\s+/g, ' '))
      const box = composerBox(lines, this.cli === 'claude' ? claudePrompt : /^[›»](?:\s|$)/)
      if (!box) return this.logicalTail(false)
      if (this.cli === 'claude') return rows
      // The model and hints can themselves wrap into one logical row. Only
      // check the position of a shortcut hint when it is the sole idle cue.
      const footer = lines.slice(box.bottom + 1)
      if (footer.some(line => shortcuts.test(line)) && !footer.some(hasCodexModelOrContext)
        && !/^(?:← for agents · )?\? for shortcuts/i.test(footer.at(-1)!)
        && classifyScreen('codex', rows) === 'idle') return this.logicalTail(false)
    }
    return rows
  }

  private schedule(): void {
    if (this.timer || this.disposed) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.disposed) return
      // Continuous output may never empty the queue. Sample at the next
      // write boundary, without publishing idle from an intermediate frame.
      if (this.writing) this.sampleDue = true
      else this.sample()
    }, 80)
    this.timer.unref()
  }

  private sample(): void {
    this.sampleDue = false
    try {
      if (this.unsupported || this.term.modes.synchronizedOutputMode) return this.publish(null)
      // Keep the submission guard through the first classification, even
      // when a history recall produces no printable input before Enter.
      if (this.awaitingRedraw && !this.fullyRedrawn()) return this.publish(null)
      const result = classifyScreen(this.cli, this.logicalTail())
      // A complete working frame can prove a turn between queued writes.
      // Keep the last badge through a queued idle repaint, but never grant
      // new readiness until the whole queue has drained.
      if (this.queue.length && result === 'idle') return
      this.idleBeforeResize = false
      if (!this.queue.length) this.stale.delete(this.term.buffer.active.type)
      if (this.drawnSinceEnter && (result === 'working' || result === 'approval-needed'
        || (this.submitted === 'redraw' && result === 'idle'))) this.submitted = false
      this.publish(this.submitted && result === 'idle' ? null : result)
    } catch { this.dispose('error') }
  }

  dispose(reason: StopReason = 'closed'): void {
    if (this.disposed) return
    this.disposed = reason
    clearTimeout(this.timer)
    this.queue.length = 0
    this.term.dispose()
    this.publish(null)
  }
}
