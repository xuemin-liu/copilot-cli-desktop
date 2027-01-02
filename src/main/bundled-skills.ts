// No imports beyond pure modules: the renderer bundles this file for the session header's skills picker.
import type { SessionCli } from './session-cli.js'
import { sessionCliLabel } from './session-cli.js'

/** The bundled skills the desktop installs for every CLI. The picker and the installer share this list. */
export const PR_WORKFLOW_SKILL_NAMES = ['review-pr', 'fix-pr', 'review-and-fix-pr', 'review-meeting', 'review-and-fix-local', 'host-meeting', 'co-work', 'deliver-pr', 'work-issue', 'report-desktop-issue', 'create-desktop-skill-pack', 'desktop-settings'] as const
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
    summary: 'Host a review meeting and have Desktop start your configured hidden reviewers.',
    argument: { hint: 'what to review (a plan, or "my uncommitted changes")', example: 'review my plan for the settings migration' },
  },
  'review-and-fix-local': {
    summary: 'Review local staged and unstaged changes privately. Apply only the working-tree fixes you authorize.',
    argument: { hint: 'scope, selected new files and allowed fixes', example: 'review my changes and fix confirmed bugs in src/login.ts' },
  },
  'host-meeting': {
    summary: 'Start a meeting and share its ID so attendees can join from their own sessions.',
    argument: { hint: 'the topic or material to discuss', example: 'discuss my plan for the settings migration' },
  },
  'co-work': {
    summary: 'Start a meeting where manually invited attendees can implement work and share handoffs.',
    argument: { hint: 'the shared goal and who should work on each part', example: 'coordinate the settings migration across the app and tests' },
  },
  'deliver-pr': {
    summary: 'Review the plan, implement the task, review and merge its pull request, then clean up the merged task branches when safe.',
    argument: { hint: 'the task to deliver', example: 'add a dark mode toggle to the settings page' },
  },
  'work-issue': {
    summary: 'Claim an open repository issue atomically before coding, mark it in progress and open a linked fix PR.',
    argument: { hint: 'an issue number, URL or request to pick an open issue', example: 'work on issue #42' },
  },
  'create-desktop-skill-pack': {
    summary: 'Bundle standalone project skills into a Desktop skill pack to share with teammates.',
    argument: { hint: 'the project and skills to include', example: 'package exa-search and exa-review for my team' },
  },
  'report-desktop-issue': {
    summary: 'Draft a Desktop bug report or feature request, or file it publicly on GitHub when you ask.',
    argument: { hint: 'whether to file or draft, and what to report', example: 'file an issue about the Skills menu closing when I switch sessions' },
  },
  'desktop-settings': {
    summary: 'Search, read, and open Copilot CLI Desktop settings from your session prompt.',
    argument: { hint: 'the setting or topic to inspect or open', example: 'show my close-to-tray and notification settings' },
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
export function bundledSkillsPickerShown(tab: { wslDistro?: string; remote: boolean; sideChat?: boolean | undefined; tempReviewer?: unknown; reviewer?: unknown }): boolean {
  return !tab.remote && !tab.sideChat && !tab.tempReviewer && !tab.reviewer
}

/**
 * `windows`: whether Desktop runs on Windows. The renderer has no `process`, so each caller says. A Copilot session
 * hosts a verified local review through its meeting helper, which has those commands on Windows only.
 */
export function bundledSkillProblem(tab: { cli?: SessionCli | undefined; wslDistro?: string; wslSkills?: PrWorkflowSkillName[] }, name: PrWorkflowSkillName, windows: boolean): string | null {
  if (name === 'review-and-fix-local' && !tab.wslDistro && (!tab.cli || tab.cli === 'copilot') && !windows) {
    return 'On this system, verified local review needs a local Claude Code, Codex or Antigravity session with Desktop meeting tools.'
  }
  if (!tab.wslDistro || tab.wslSkills?.includes(name)) return null
  return tab.wslSkills?.length
    ? 'Desktop left an existing or unwritable Linux skill untouched. Check this skill in your Linux CLI home and restart the tab.'
    : 'Desktop could not install the Linux skills. Check that your Linux CLI home is writable and uses Linux storage without links, then restart the tab.'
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
  /** Other CLIs: the person has not confirmed that this process reached its prompt. */
  startupUnconfirmed: boolean
  /** Other CLIs: a `/command` went in that may have opened a panel that has the keys, with no Esc or Ctrl+C since. */
  panel: boolean
  /** The prompt box may hold text the person typed. */
  draft: boolean
}

/**
 * `overridable`: the refusal rests only on what Desktop cannot see on another CLI's screen (a trust screen or a panel that
 * may be up). The person can see it: they may confirm that the prompt is showing and insert anyway.
 */
export type SkillInsertDecision = { ok: true; text: string } | { ok: false; reason: string; overridable?: true }

/** The person looked at the terminal and confirmed its prompt is showing: the guesses about its screen are set aside. */
export interface SkillInsertOptions { promptConfirmed?: boolean }

/** Whether a skill can be put in the session's prompt now, and the exact text to put there. Never submits. */
export function skillInsertDecision(state: SkillInsertState, name: PrWorkflowSkillName, options: SkillInsertOptions = {}): SkillInsertDecision {
  const label = sessionCliLabel(state.cli)
  if (state.remote || state.sideChat || state.reviewer) return { ok: false, reason: 'This session cannot run Desktop’s bundled skills.' }
  if (!state.cli && state.preset === 'read-only') return { ok: false, reason: 'This session is read-only (Restricted), so it cannot run skills.' }
  if (state.status === 'approval-needed') return { ok: false, reason: 'This session is waiting for an approval. Answer it first.' }
  if (state.status !== 'running') return { ok: false, reason: 'This session is not running. Start or resume it to insert a skill.' }
  if (state.provisioningFailed) return { ok: false, reason: `Desktop could not install its skills for ${label} at launch; see the app log.` }
  if (state.transitionPending) return { ok: false, reason: 'This session is changing. Wait for it to finish.' }
  if (state.typing) return { ok: false, reason: 'Desktop is typing into this session. Try again in a moment.' }
  if (!state.cli && (state.picker || state.dialog)) return { ok: false, reason: 'A dialog or picker is open in this session. Close it first.' }
  const invocation = skillInvocation(state.cli, name)
  // Checked before asking for a confirmation, so the person is never asked and then refused anyway.
  if (state.draft && state.cli && SLASH_AT_START_CLIS.includes(state.cli)) {
    return { ok: false, reason: `Send or clear the text in this prompt first (Ctrl+C clears it): ${label} recognises ${invocation.trim()} only at the start of a prompt.` }
  }
  // Desktop cannot fully see a session's screen: a trust screen, a panel, an approval or a loading screen may have the keys.
  // So every insert waits for the person to confirm the prompt is showing; the reason names what may be in the way.
  // Copilot's screen is read only in part (its startup folder-trust screen is not), so it asks too.
  if (!options.promptConfirmed) {
    const reason = state.trustScreen
      ? `${label} may be asking whether to trust this folder. Answer it in the terminal first, or, if its prompt is showing, choose Insert.`
      : state.startupUnconfirmed
        ? `${label} may still be starting. If its prompt is showing, choose Insert.`
        // Esc is offered only for an open panel: in a session with a turn running, it would stop the turn.
        : state.panel
          ? `A /command may have opened a panel in ${label}. If one is open, close it with Esc first; if its prompt is showing, choose Insert.`
          : `Check that the ${label} prompt is showing (not a trust screen, an approval, a panel or a dialog), then choose Insert.`
    return { ok: false, overridable: true, reason }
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
 * it. Once the prompt shows, the screen counts as up until a selection is followed by output that has had a moment to settle
 * and shows something the dialog did not: the composer, a banner, anything new. An Enter alone proves nothing (the CLI may
 * not have handled it yet), nor does a control-only fragment or a redraw of the dialog, even one split over several
 * chunks. A terminal that repaints the old dialog text above the new prompt (as ConPTY does) still shows the new prompt.
 * With no prompt shown, an Enter that draws nothing blocks nothing.
 *
 * Keys alone never end the watch: whatever was typed may have gone to a loading screen, with the trust screen still to come.
 * Once a trust screen has been answered, later output (an answer that talks about trusting a folder, say) is never taken
 * for it. Until then, a possible trust screen blocks insertion until a selection is followed by settled new output.
 * The person who can see the screen may still override the refusal.
 */
export class TrustScreenTracker {
  private active = false
  private selected = false
  /** Raw output of the dialog as drawn before the selection that answers it; bounded. */
  private dialog = ''
  /** Raw output before the prompt was found, or since the last selection after it; bounded. */
  private tail = ''
  private lastOutputAt = 0
  private startupOver = false
  private confirmed = false

  constructor(private readonly settleMs = TRUST_SETTLE_MS) {}

  noteOutput(chunk: string, now = Date.now()): void {
    // Output that settled with something new means the screen moved on: forget it, and stop watching.
    if (this.active && !this.blocked(now)) this.reset()
    if (this.startupOver) return
    this.lastOutputAt = now
    if (this.active && !this.selected) {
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

  /** The person confirmed the CLI's prompt is showing: past startup, so nothing more is watched. */
  promptConfirmed(): void {
    this.reset()
    this.confirmed = true
  }

  /**
   * Whether the person has confirmed this process reached its prompt. Nothing Desktop sees proves it: after a trust screen is
   * answered, a CLI may go on loading, and keys sent then are dropped. So the first insert asks, once per process.
   */
  get startupConfirmed(): boolean { return this.confirmed }

  private reset(): void {
    this.startupOver = true
    this.active = false
    this.selected = false
    this.dialog = ''
    this.tail = ''
  }

  /** After selection the next screen can accept keys even while its output is still settling. */
  get awaitingChoice(): boolean { return this.active && !this.selected }

  noteInput(data: string, now = Date.now()): void {
    if (data.includes('\r')) this.noteSelection(now)
  }

  /** Some menus accept a number without Enter. Still require new, settled output after the selection. */
  noteSelection(now = Date.now()): void {
    if (!this.active) return
    // New output may have settled before this key without another redraw to end the watch.
    if (!this.blocked(now)) return this.reset()
    this.selected = true
    this.tail = ''
  }

  /** Whether the trust screen may still be up at `now`. */
  blocked(now = Date.now()): boolean {
    if (!this.active) return false
    if (!this.selected) return true
    const words = visibleTerminalText(this.tail).split(' ').filter(Boolean)
    if (words.length === 0) return true
    const shown = new Set(visibleTerminalText(this.dialog).split(' '))
    // Only the dialog drawn again: still up.
    if (words.every(word => shown.has(word))) return true
    return now - this.lastOutputAt < this.settleMs
  }
}
