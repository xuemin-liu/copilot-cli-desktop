import type { SessionCli } from '../main/session-cli.js'
import { classifyScreen, divider, titledRule } from '../main/terminal-controls.js'

const prompts = { copilot: /^❯(?:\s|$)/, claude: /^❯(?:\s|$)/, codex: /^[›»](?:\s|$)/, antigravity: /^>(?:\s|$)/ }
const choices = /(?:^[❯›»>]\s+\d+[.)] |enter (?:to )?(?:confirm|select|submit|accept)|↑\/↓|esc (?:to )?(?:back|close)|tab to (?:confirm|select)|choose an option|edit last queued message)/i
const interaction = /^(?:[╭┌][─━]*\s*(?:question|permission|approval)|(?:[•●✗×!⚠]\s*)?(?:(?:api |connection |authentication )?error\b|failed to\b|permission (?:denied|required|request)|trust (?:this|the)|do you (?:want|trust)|would you like to (?:run|allow)|allow |approve |waiting for (?:input|approval)|(?:queued follow-up inputs|messages to be submitted)|↳ |(?:[❯›>] )?\d+[.)] (?:yes|no|allow|deny)\b))/i

const command = /^[❯›»>]\s*[/@]/
const needsInput = (line: string) => choices.test(line) || interaction.test(line)

/** The only use of terminal rows here is to decide which pixels may be
 * covered. Preserve blank rows and the actual top of a multiline draft. */
export function conversationScreen(cli: SessionCli, rows: string[]) {
  const lines = rows.map(row => row.trim())
  const bottom = lines.findLastIndex(line => divider.test(line))
  const rule = lines.slice(0, Math.max(0, bottom)).findLastIndex((line, index) =>
    divider.test(line) || (cli === 'claude' && titledRule.test(rows[index]!)))
  const boxed = rule >= 0 && bottom > rule + 1 && prompts[cli].test(lines[rule + 1]!)
    && lines.slice(bottom + 1).filter(Boolean).length <= 3
  const prompt = boxed ? rule + 1 : lines.findLastIndex(line => prompts[cli].test(line))
  if (prompt < 0 || (!boxed && cli !== 'codex')) return null
  const top = boxed ? rule : prompt
  const footer = lines.slice(boxed ? bottom + 1 : prompt + 1).filter(Boolean)
  if (!footer.length || footer.length > 4 || footer.some(needsInput)) return null
  if (lines.slice(Math.max(0, top - 12), top).some(needsInput)) return null
  if (command.test(lines[prompt]!)) return null
  const controls = rows.slice()
  if (boxed) controls[rule] = '────'
  const activity = classifyScreen(cli, controls)
  return activity === 'idle' || activity === 'working' ? { top, activity } : null
}

/** A resize can wrap the rules or truncate the footer. Only use this
 * estimate to shrink an existing reader while waiting for a complete frame. */
export function resizeComposer(cli: SessionCli, rows: string[], cursor: number, top: number) {
  const lines = rows.map(row => row.trim())
  if (classifyScreen(cli, rows) === 'approval-needed') return null
  // Ignore the home cursor and old prompt markers near the top of a reprint.
  const start = Math.max(Math.ceil(top / 2), top - 12)
  const prompt = lines.findLastIndex(line => prompts[cli].test(line))
  // A long draft can reflow much further up. Its border (possibly just
  // the last few dashes of a wrapped rule) still identifies the input.
  const border = rows[prompt - 1] ?? ''
  if (prompt >= start || /^[─━]+$/.test(border.trim()) || (cli === 'claude' && titledRule.test(border))) {
    if (command.test(lines[prompt]!) || lines.slice(Math.max(0, prompt - 13)).some(needsInput)) return null
    top = Math.min(top, prompt - 1)
  }
  if (cursor >= start) top = Math.min(top, cursor - 1)
  // Without a composer, an error or choice could be old text streaming
  // past during a Codex history reprint. Confirm it briefly.
  const uncertain = lines.filter(Boolean).slice(-10).some(needsInput)
  return { top, uncertain }
}

export interface ResizeHold {
  since: number
  hintSince: number | null
  until: number
}

export const RESIZE_SETTLE_MS = 1000
export const RESIZE_MAX_HOLD_MS = 4000
const RESIZE_LATE_CLEAR_MS = 150
const RESIZE_HINT_MS = 150

/** A late clear still needs time to repaint. Repeated resizes can extend
 * the wait, but only a recognized composer can reset the four-second limit. */
export function resizeHold(now: number, resizedAt: number, previous: ResizeHold | null, uncertain: boolean): ResizeHold | null {
  const settle = resizedAt + RESIZE_SETTLE_MS
  if (!previous && now >= settle) return null
  const since = previous?.since ?? now
  const hintSince = uncertain ? previous?.hintSince ?? now : null
  const until = Math.min(Math.max(settle, since + RESIZE_LATE_CLEAR_MS), since + RESIZE_MAX_HOLD_MS, hintSince === null ? Infinity : hintSince + RESIZE_HINT_MS)
  return now < until ? { since, hintSince, until } : null
}

export function conversationNoticeSlot(tabId: string): string {
  return 'conversation-notice-' + tabId
}
