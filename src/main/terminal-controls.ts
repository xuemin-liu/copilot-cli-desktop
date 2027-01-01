// Shared by the passive activity monitor and the renderer. No terminal or Node dependencies.
import { startupTrustPromptOnScreen } from './bundled-skills.js'
import type { SessionCli } from './session-cli.js'
import type { ScreenActivity } from './types.js'

export const divider = /^[─━]{4,}$/
/** Claude writes a session's name into the rule above its composer. A name that leaves no room for dashes has only a space in
 * front. Prose can look the same, so the caller also checks the row's width and that the prompt is directly below. */
export const titledRule = /^(?:[─━]+)? \S.* [─━]+$/
export const claudePrompt = /^❯(?:\s|$)/
/** `✻ Simmering… (15s · ↓ 516 tokens)`, at first without the brackets. A finished turn leaves `✻ Simmered for 16s`.
 * A row padded to the full width can be joined with the tip or task below it, after at least two spaces. */
const claudeProgress = /^[·✢✳✶✻✽*●] \S[^…]*…(?:\s*$| \(| {2})/
/** What Claude starts in the first column: its progress row, replies, and what the person sent. `·` also separates the
 * details of the progress row, so a row that wraps there does not start a new one. */
const claudeMarker = (row: string) => /^[✢✳✶✻✽*●❯]/.test(row) || claudeProgress.test(row)
// ConPTY can wrap a padded prompt into its queue hint. Keep the hint on its own row in both screen readers.
// A narrow pane omits the label and shows only the shortcut.
const claudeQueueHint = /^  (?:⎿  Queued · )?ctrl\+x ctrl\+s to send now *$/
export const startsClaudeRow = (row: string) => claudeMarker(row) || claudeQueueHint.test(row)
const claudeElapsed = /… \((?:.* · )?\d+[hms]\b/
/** The mode that starts Claude's footer. A narrow pane or a background shell leaves no other sign of an idle prompt. */
const claudeMode = /^(?:⏵⏵|⏸) (?:manual mode|accept edits|plan mode|auto mode|don['’]t ask|bypass permissions) on(?: |$)/i
export const interrupt = /\b(?:esc|ctrl\+c) (?:to )?(?:interrupt|stop)\b/i
export const menu = /\b(?:enter (?:to )?(?:select|confirm)|esc (?:to )?(?:cancel|back|close)|navigate · enter)\b/i
export const shortcuts = /\? for shortcuts/i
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
export const clippedInterrupt = /\besc to i\w{0,7}(?:…|\.{3})?$/i
export function hasCodexInterrupt(row: string): boolean {
  return interrupt.test(row) || clippedInterrupt.test(row)
}

export function hasCodexModelOrContext(footer: string): boolean {
  return /\d+% (?:context )?left\b/i.test(footer) || /^(?:gpt-|o\d|codex)[^·]+ · /i.test(footer)
}

/** Tips and tasks can stand between the progress row and the composer, but they are indented. The last marker in the first
 * column decides, so a reply, a new prompt or a finished turn ends an earlier progress row. */
export function claudeTurn(above: string[]): 'running' | 'unclear' | 'none' {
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
export function composerBox(lines: string[], prompt: RegExp) {
  const bottom = lines.findLastIndex(line => divider.test(line))
  const top = bottom > 0 ? lines.slice(0, bottom).findLastIndex(line => divider.test(line)) : -1
  return top >= 0 && bottom > top + 1 && prompt.test(lines[top + 1]!)
    && bottom >= lines.length - 4 && !lines.slice(bottom + 1).some(line => prompt.test(line))
    ? { top, bottom } : null
}

export function hasTrustPrompt(lines: readonly string[]): boolean {
  return lines.slice(-10).some(line => /^is this a project you trust/i.test(line)
    || (/^(?:do you trust|trust )/i.test(line) && startupTrustPromptOnScreen(line)))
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
  if (hasTrustPrompt(tail)) return null

  // A permission menu needs a question and actual choices. A standalone
  // question in the conversation, or in a draft, is not an approval.
  const question = tail.findLastIndex(line => /^(?:would you like to (?:run|allow)|do you want to (?:proceed|allow|make|run|create)|accept this file edit|allow |approve |permission (?:request|required))/i.test(line))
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
      return shortcuts.test(footer) || /^(?:auto|accept[- ]edits|plan) · .+/i.test(footer)
        // A narrow pane drops the mode, and a draft drops the shortcuts hint.
        // Antigravity supports Gemini, Claude, and Orchestrator models, effort levels
        // including the older minimal effort, and optional trailing usageIndicators (v1.5.28+).
        || /^(?:(?:gemini|claude) [\w. -]+ · (?:minimal|none|low|medium|high|xhigh|max)|orchestrator \([\w. -]+\))(?: (?:[▁-█] )?\d+%(?:\([^)]+\))?| resets \S+)?$/i.test(footer) ? 'idle' : null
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
