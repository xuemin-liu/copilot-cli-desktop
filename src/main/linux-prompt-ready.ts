/**
 * What Desktop knows about a Linux session's prompt at one moment. WSL has no host session monitor, so a paste that the
 * person does not type themselves needs all of this before it may go into the prompt.
 */
export interface LinuxPromptState {
  tabRunning: boolean
  sessionRunning: boolean
  acceptsInput: boolean
  bracketedPaste: boolean
  /** A restart, resume or other change of the session is under way, or Desktop is closing. */
  transition: boolean
  /** Desktop holds the person's keys for something it is typing. */
  heldInput: boolean
  /** Desktop started a turn that has not ended: automation, a Desktop send, a meeting, or a reserved Git request. */
  desktopTurn: boolean
  screenIdle: boolean
  /** Linux Copilot only. */
  copilot: { bound: boolean; idlePrompt: boolean; dialogOpen: boolean; trustClear: boolean; approvalOutsidePrompt: boolean } | null
  /** Claude Code, Codex and Antigravity only. */
  other: { sameProcess: boolean; trustBlocked: boolean } | null
  draft: { beforeFirstEnter: boolean; approvalPending: boolean; explicitResumePending: boolean; panelMayBeOpen: boolean } | null
  /**
   * The session's prompt relay, when it has one. `idle` is what Linux last said about the CLI's turn, and is undefined
   * before the first answer. A status probe on its way says nothing about the turn.
   */
  relay: { own: boolean; connected: boolean; idle: boolean | undefined } | null
}

/** Whether a Linux session's prompt can take an unsent paste now. */
export function linuxPromptReady(state: LinuxPromptState): boolean {
  if (!state.tabRunning || !state.sessionRunning || !state.acceptsInput || !state.bracketedPaste) return false
  if (state.transition || state.heldInput || state.desktopTurn || !state.screenIdle) return false
  // Exactly one of the two describes the CLI.
  if ((state.copilot === null) === (state.other === null)) return false
  if (state.copilot && (!state.copilot.bound || !state.copilot.idlePrompt || state.copilot.dialogOpen
    || !state.copilot.trustClear || state.copilot.approvalOutsidePrompt)) return false
  if (state.other && (!state.other.sameProcess || state.other.trustBlocked)) return false
  const draft = state.draft
  if (!draft || draft.beforeFirstEnter || draft.approvalPending || draft.explicitResumePending || draft.panelMayBeOpen) return false
  return !state.relay || (state.relay.own && state.relay.connected && state.relay.idle !== false)
}

/**
 * Whether a tool tab in its own window may add text to this Linux session. Only a Git tab does: a terminal has no prompt
 * target in a WSL workspace, docked or not, because the Linux agent has no access to the Windows shell.
 */
export function linuxToolTarget(kind: string, tab: { wslDistro?: string; remote: boolean; sideChat?: true; invalidWslWorktree?: true },
  distribution: string | undefined): boolean {
  return kind === 'git' && !!tab.wslDistro && tab.wslDistro === distribution && !tab.remote && !tab.sideChat && !tab.invalidWslWorktree
}
