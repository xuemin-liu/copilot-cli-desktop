import type { ToolTab, ToolTabKind } from '../main/tool-tabs.js'
import type { TerminalExcerpt } from '../main/terminal-quote.js'
import type { WorktreeSession } from './components/GitWorktreeList.js'

/** What a window showing one tool tab gets from main: the tab, and the workspace facts its panel needs. */
export interface ToolWindowState {
  profileId: string
  tab: ToolTab
  folder: string | null
  wsl?: boolean
  general: boolean
  worktreeSessions: WorktreeSession[]
  /** The owning session's worktree, for a session's own Git tab. */
  sessionWorktreePath: string | null
  /** The session the tab belongs to, or null for a workspace tab. */
  ownerTitle: string | null
  promptTarget: { id: string; title: string; cwd: string | null; taskBlocker: string | null; gitNotesReady?: boolean
    /** Identifies the current launch and conversation for this terminal window only. */
    terminalRecipient?: string
    /** A Linux session of a CLI other than Copilot: it gets no resolve bar. */
    manualOnly?: boolean
    /** A Linux Codex that did not accept Desktop's session tools. */
    gitNotesRefused?: boolean } | null
}

export interface ToolPromptInsert {
  tabId: string
  text: string
  repoId?: string
  resolve?: true
  terminal?: { recipient: string; excerpt: TerminalExcerpt }
}
export type ToolPromptResult = { result: 'pasted' } | { result: 'cancelled' } | { result: 'refused'; message: string }

/** Tab kinds that can open in a window of their own from the tools panel (a browser page has its own). */
export const WINDOWED_TOOL_KINDS: readonly ToolTabKind[] = ['git', 'file', 'local', 'wsl', 'ssh']
export const canOpenToolWindow = (kind: ToolTabKind): boolean => WINDOWED_TOOL_KINDS.includes(kind)

export const TOOL_WINDOW_PROMPT_UNAVAILABLE = 'Open a session in this workspace first'
