import type { ToolTab, ToolTabKind } from '../main/tool-tabs.js'
import type { WorktreeSession } from './components/GitWorktreeList.js'

/** What a window showing one tool tab gets from main: the tab, and the workspace facts its panel needs. */
export interface ToolWindowState {
  profileId: string
  tab: ToolTab
  folder: string | null
  general: boolean
  worktreeSessions: WorktreeSession[]
  /** The owning session's worktree, for a session's own Git tab. */
  sessionWorktreePath: string | null
  /** The session the tab belongs to, or null for a workspace tab. */
  ownerTitle: string | null
}

/** Tab kinds that can open in a window of their own from the tools panel (a browser page has its own). */
export const WINDOWED_TOOL_KINDS: readonly ToolTabKind[] = ['git', 'file', 'local', 'wsl', 'ssh']
export const canOpenToolWindow = (kind: ToolTabKind): boolean => WINDOWED_TOOL_KINDS.includes(kind)

/** Shown on the controls that send something to a session, which a tab in its own window cannot do. */
export const TOOL_WINDOW_PROMPT_UNAVAILABLE = 'Return this tab to the panel to send it to a session'
