// No imports beyond pure modules: the renderer bundles this file for the session header's skills picker.
import type { SessionCli } from './session-cli.js'
import { sessionCliLabel } from './session-cli.js'

/** The pull request and review meeting skills the desktop installs for every CLI. The picker and the installer share it. */
export const PR_WORKFLOW_SKILL_NAMES = ['review-pr', 'fix-pr', 'review-and-fix-pr', 'review-meeting', 'deliver-pr'] as const
export type PrWorkflowSkillName = (typeof PR_WORKFLOW_SKILL_NAMES)[number]

export function isPrWorkflowSkillName(value: unknown): value is PrWorkflowSkillName {
  return PR_WORKFLOW_SKILL_NAMES.some(name => name === value)
}

export interface BundledSkillInfo {
  /** What the skill does, in plain words. */
  summary: string
  /** What the person adds after the invocation, and an example of it. */
  argument: { hint: string; example: string }
}

/** Keyed by the registry type: a skill added to `PR_WORKFLOW_SKILL_NAMES` does not compile until it has picker text. */
export const BUNDLED_SKILL_INFO: Record<PrWorkflowSkillName, BundledSkillInfo> = {
  'review-pr': {
    summary: 'Review a pull request and post findings or an approval for its exact head commit on the PR.',
    argument: { hint: 'the pull request URL or number', example: 'https://github.com/owner/repo/pull/12' },
  },
  'fix-pr': {
    summary: 'Work through review comments on your pull request: fix what is valid, test, push and reply until approved.',
    argument: { hint: 'the pull request URL or number', example: 'https://github.com/owner/repo/pull/12' },
  },
  'review-and-fix-pr': {
    summary: 'Start hidden reviewer sessions on a pull request and fix their findings in this session until they all approve.',
    argument: { hint: 'the pull request URL or number', example: 'https://github.com/owner/repo/pull/12' },
  },
  'review-meeting': {
    summary: 'Host a review meeting with hidden reviewers about a plan or your local changes, round by round until agreed.',
    argument: { hint: 'what to review (a plan, or "my uncommitted changes")', example: 'review my plan for the settings migration' },
  },
  'deliver-pr': {
    summary: 'Take one task from a reviewed plan to a merged pull request: plan meeting, implementation, PR review and merge.',
    argument: { hint: 'the task to deliver', example: 'add a dark mode toggle to the settings page' },
  },
}

/** CLIs whose skill invocation counts only at the very start of the prompt. */
export const SLASH_AT_START_CLIS: readonly SessionCli[] = ['claude', 'antigravity']

/** How a skill is invoked in the CLI's prompt: `$name` mentions for Codex CLI, `/name` for the others. Ends in a space,
 * never a line break, so the person adds their input and presses Enter themselves. */
export function skillInvocation(cli: SessionCli | undefined, name: PrWorkflowSkillName): string {
  return `${(cli ?? 'copilot') === 'codex' ? '$' : '/'}${name} `
}

export function skillUsageExample(cli: SessionCli | undefined, name: PrWorkflowSkillName): string {
  return `${skillInvocation(cli, name)}${BUNDLED_SKILL_INFO[name].argument.example}`
}

/** Where the picker shows for a tab: not at all for sessions that never run these skills here. */
export function bundledSkillsPickerShown(tab: { remote: boolean; sideChat?: boolean | undefined; tempReviewer?: unknown; reviewer?: unknown }): boolean {
  return !tab.remote && !tab.sideChat && !tab.tempReviewer && !tab.reviewer
}

/** Why the picker's items are disabled, from what the renderer knows, or null. Main checks everything again on insert. */
export function bundledSkillsUnavailableReason(tab: { cli?: SessionCli | undefined; status: string; sessionPermissionPreset?: string | null | undefined }): string | null {
  if (!tab.cli && tab.sessionPermissionPreset === 'read-only') return 'This session is read-only (Restricted), so it cannot run skills.'
  if (tab.status === 'starting') return 'This session is starting. Wait for its prompt.'
  if (tab.status === 'approval-needed') return 'This session is waiting for an approval. Answer it first.'
  if (tab.status !== 'running') return 'This session is not running. Start or resume it to insert a skill.'
  return null
}

export interface SkillInsertState {
  cli: SessionCli | undefined
  remote: boolean
  sideChat: boolean
  reviewer: boolean
  status: string
  preset: string | null
  /** Desktop could not install its skills for this CLI at the last launch that tried. */
  provisioningFailed: boolean
  /** A restart, conversation switch or shutdown is under way. */
  transitionPending: boolean
  /** The desktop itself is typing into this session. */
  typing: boolean
  /** Copilot: a command's dialog may be open. */
  dialog: boolean
  /** Copilot: still on the resume picker. */
  picker: boolean
  /** Other CLIs: a startup trust screen may still be showing. */
  trustScreen: boolean
  /** Other CLIs: the last thing sent was a bare `/command`, which may have opened a panel that has the keys. */
  panel: boolean
  /** The prompt box may hold text the person typed. */
  draft: boolean
}

export type SkillInsertDecision = { ok: true; text: string } | { ok: false; reason: string }

/** Whether a skill can be put in the session's prompt now, and the exact text to put there. Never submits. */
export function skillInsertDecision(state: SkillInsertState, name: PrWorkflowSkillName): SkillInsertDecision {
  const label = sessionCliLabel(state.cli)
  if (state.remote || state.sideChat || state.reviewer) return { ok: false, reason: 'This session cannot run Desktop’s bundled skills.' }
  if (!state.cli && state.preset === 'read-only') return { ok: false, reason: 'This session is read-only (Restricted), so it cannot run skills.' }
  if (state.status === 'approval-needed') return { ok: false, reason: 'This session is waiting for an approval. Answer it first.' }
  if (state.status !== 'running') return { ok: false, reason: 'This session is not running. Start or resume it to insert a skill.' }
  if (state.provisioningFailed) return { ok: false, reason: `Desktop could not install its skills for ${label} at launch; see the app log.` }
  if (state.transitionPending) return { ok: false, reason: 'This session is changing. Wait for it to finish.' }
  if (state.typing) return { ok: false, reason: 'Desktop is typing into this session. Try again in a moment.' }
  if (!state.cli && (state.picker || state.dialog)) return { ok: false, reason: 'A dialog or picker is open in this session. Close it first.' }
  if (state.cli && state.trustScreen) return { ok: false, reason: `${label} is asking whether to trust this folder. Answer it in the terminal first.` }
  if (state.cli && state.panel) return { ok: false, reason: `A /command may have opened a panel in ${label}. Press Esc in the terminal to close it, then try again.` }
  const invocation = skillInvocation(state.cli, name)
  if (state.draft && state.cli && SLASH_AT_START_CLIS.includes(state.cli)) {
    return { ok: false, reason: `Send or clear the text in this prompt first (Ctrl+C clears it): ${label} recognises ${invocation.trim()} only at the start of a prompt.` }
  }
  return { ok: true, text: state.draft ? ` ${invocation}` : invocation }
}

// eslint-disable-next-line no-control-regex
const TERMINAL_CONTROL = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[@-_]|[\u0000-\u001f\u007f]/g
const TRUST_PROMPT = /do\s*you\s*trust|trust\s*(?:this|the)\s*(?:folder|directory|workspace|project)/i
const MAX_TAIL = 4096
const TRUST_SETTLE_MS = 250

/** The text a terminal shows for some output, with control sequences taken out and whitespace collapsed. */
export function visibleTerminalText(output: string): string {
  return output.replace(TERMINAL_CONTROL, ' ').replace(/\s+/g, ' ').trim()
}

export function startupTrustPromptOnScreen(output: string): boolean {
  return TRUST_PROMPT.test(visibleTerminalText(output))
}

/**
 * Follows a CLI's "Do you trust this folder?" screen from its output and the person's keys, so a skill is never pasted into
 * it. Once the prompt shows, the screen counts as up until an Enter is followed by output that has had a moment to settle
 * and shows something the dialog did not: the composer, a banner, anything new. An Enter alone proves nothing (the CLI may
 * not have handled it yet), nor does a control-only fragment or a redraw of the dialog, even one split over several
 * chunks. A terminal that repaints the old dialog text above the new prompt (as ConPTY does) still shows the new prompt.
 * With no prompt shown, an Enter that draws nothing blocks nothing.
 *
 * Only startup is watched: once that screen has been answered, or the person has typed and sent a prompt without one showing,
 * later output (an answer that talks about trusting a folder, say) is never taken for it. A bare Enter proves no composer: it
 * may have gone to a loading screen, with the trust screen still to come.
 */
export class TrustScreenTracker {
  private active = false
  private entered = false
  /** Raw output of the dialog as drawn before the Enter that answers it; bounded. */
  private dialog = ''
  /** Raw output before the prompt was found, or since the last Enter after it; bounded. */
  private tail = ''
  private lastOutputAt = 0
  private startupOver = false
  /** Characters typed since the last Enter; Backspace takes one off, so this can only undercount. */
  private typedChars = 0

  constructor(private readonly settleMs = TRUST_SETTLE_MS) {}

  noteOutput(chunk: string, now = Date.now()): void {
    // Output that settled with something new means the screen moved on: forget it, and stop watching.
    if (this.active && !this.blocked(now)) this.reset()
    if (this.startupOver) return
    this.lastOutputAt = now
    if (this.active && !this.entered) {
      this.dialog = `${this.dialog}${chunk}`.slice(-MAX_TAIL)
      return
    }
    this.tail = `${this.tail}${chunk}`.slice(-MAX_TAIL)
    if (!this.active && startupTrustPromptOnScreen(this.tail)) {
      this.active = true
      this.dialog = this.tail
      this.tail = ''
    }
  }

  private reset(): void {
    this.startupOver = true
    this.active = false
    this.entered = false
    this.dialog = ''
    this.tail = ''
  }

  noteInput(data: string): void {
    // Keys only: escape sequences (arrows, paste brackets, focus reports) type nothing.
    const keys = data.replace(/\x1b(?:\[[0-9;?<>]*[ -/]*[@-~]|O.|.)?/gs, '')
    for (const key of keys) {
      if (key === '\r') this.noteEnter()
      else if (key === '\x7f' || key === '\b') this.typedChars = Math.max(0, this.typedChars - 1)
      else if (key === '\x03' || key === '\x15') this.typedChars = 0
      else if (key > ' ') this.typedChars++
    }
  }

  private noteEnter(): void {
    const typed = this.typedChars > 0
    this.typedChars = 0
    if (this.active) {
      this.entered = true
      this.tail = ''
      return
    }
    // A prompt typed and sent with no trust screen up: the composer had it, so the session is past startup. A bare Enter may
    // have gone to a loading screen, with the trust screen still to come: keep watching.
    if (typed && !this.startupOver) {
      this.startupOver = true
      this.tail = ''
    }
  }

  /** Whether the trust screen may still be up at `now`. */
  blocked(now = Date.now()): boolean {
    if (!this.active) return false
    if (!this.entered) return true
    const words = visibleTerminalText(this.tail).split(' ').filter(Boolean)
    if (words.length === 0) return true
    const shown = new Set(visibleTerminalText(this.dialog).split(' '))
    // Only the dialog drawn again: still up.
    if (words.every(word => shown.has(word))) return true
    return now - this.lastOutputAt < this.settleMs
  }
}
