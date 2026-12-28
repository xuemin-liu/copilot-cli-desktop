import type { SessionCli } from '../main/session-cli.js'
import { classifyScreen, divider, titledRule } from '../main/terminal-controls.js'

const prompts = { copilot: /^❯(?:\s|$)/, claude: /^❯(?:\s|$)/, codex: /^[›»](?:\s|$)/, antigravity: /^>(?:\s|$)/ }
const choices = /(?:^[❯›»>]\s+\d+[.)] |enter (?:to )?(?:confirm|select|submit|accept)|↑\/↓|esc (?:to )?(?:back|close)|tab to (?:confirm|select)|choose an option|edit last queued message)/i
const interaction = /^(?:[╭┌][─━]*\s*(?:question|permission|approval)|(?:[•●✗×!⚠]\s*)?(?:(?:api |connection |authentication )?error\b|failed to\b|permission (?:denied|required|request)|trust (?:this|the)|do you (?:want|trust)|would you like to (?:run|allow)|allow |approve |waiting for (?:input|approval)|(?:queued follow-up inputs|messages to be submitted)|↳ |(?:[❯›>] )?\d+[.)] (?:yes|no|allow|deny)\b))/i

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
  if (!footer.length || footer.length > 4 || footer.some(line => choices.test(line) || interaction.test(line))) return null
  if (lines.slice(Math.max(0, top - 12), top).some(line => choices.test(line) || interaction.test(line))) return null
  if (/^[❯›»>]\s*[/@]/.test(lines[prompt]!)) return null
  const controls = rows.slice()
  if (boxed) controls[rule] = '────'
  const activity = classifyScreen(cli, controls)
  return activity === 'idle' || activity === 'working' ? { top, activity } : null
}

export function conversationNoticeSlot(tabId: string): string {
  return 'conversation-notice-' + tabId
}
