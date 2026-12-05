import { useCallback, useEffect, useState } from 'react'
import type { JSX } from 'react'
import { GitPanel } from './GitPanel.js'
import { FilePanel } from './FilePanel.js'
import { ToolTerminalPanel } from './ToolTerminalPanel.js'
import { OperationError } from './OperationError.js'
import { isTerminalKind } from '../../main/tool-tabs.js'
import { isShortcutModifier } from '../platform.js'
import { errorMessage } from '../errors.js'
import { flushGitDrafts } from '../git-drafts.js'
import { TOOL_WINDOW_PROMPT_UNAVAILABLE, type ToolWindowState } from '../tool-window-state.js'

/**
 * A window that shows one Git, File or terminal tab of the workspace panel on its own. Return to panel (or Ctrl+W) puts the
 * tab back; closing the window does too. Sending things to a session's prompt is done from the panel.
 */
export function ToolWindow({ initial }: { initial: ToolWindowState }): JSX.Element {
  const [state, setState] = useState(initial)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const { profileId, tab } = state
  useEffect(() => window.copilotDesktop.onToolWindowChanged(next => { if (next.tab.id === tab.id) setState(next) }), [tab.id])
  useEffect(() => window.copilotDesktop.onToolWindowNotice(setNotice), [])
  // Main asks before this window closes: a Git tab's drafts go first, then it is told. A failed send is not acknowledged,
  // so main says the last edit may be lost.
  useEffect(() => window.copilotDesktop.onToolWindowFlush(requestId => {
    void flushGitDrafts(tab.id).then(() => window.copilotDesktop.toolWindowFlushed(requestId)).catch(() => undefined)
  }), [tab.id])
  const act = useCallback((type: 'return' | 'close'): void => {
    void (async () => {
      if (tab.kind === 'git') await flushGitDrafts(tab.id)
      await window.copilotDesktop.toolsAction(profileId, { type, id: tab.id })
    })().catch(cause => setError(errorMessage(cause)))
  }, [profileId, tab.id, tab.kind])
  useEffect(() => {
    const keydown = (event: KeyboardEvent): void => {
      // A terminal keeps the key for its shell (delete word, vim and tmux windows), as it does in the panel.
      if (event.target instanceof Element && event.target.closest('.tool-terminal-panel')) return
      if (isShortcutModifier(event) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'w') {
        event.preventDefault(); event.stopPropagation()
        act('return')
      }
    }
    window.addEventListener('keydown', keydown, true)
    return () => window.removeEventListener('keydown', keydown, true)
  }, [act])
  const title = tab.label || tab.title
  return <main className="tool-window" aria-label={`${title} window`}>
    <header className="tool-window-header">
      <span className="tool-window-title" title={title}>{title}</span>
      <span className="tool-window-owner">{state.ownerTitle ? `Session: ${state.ownerTitle}` : 'Workspace'}</span>
      <button type="button" onClick={() => act('return')} title={isTerminalKind(tab.kind) ? 'Put this tab back in the workspace panel' : 'Put this tab back in the workspace panel (Ctrl+W)'}>Return to panel</button>
    </header>
    {notice && <OperationError message={notice} onDismiss={() => setNotice(null)} />}
    {error && <OperationError message={error} onDismiss={() => setError(null)} />}
    <div className="tool-window-body">
      {tab.kind === 'git' && <GitPanel embedded active profileId={profileId} folder={state.folder ?? undefined}
        selectionKey={tab.gitSelectionKey ?? profileId} promptTarget={null} promptUnavailable={TOOL_WINDOW_PROMPT_UNAVAILABLE}
        sessionWorktreePath={state.sessionWorktreePath} worktreeSessions={state.worktreeSessions} toolTabId={tab.id}
        onClose={() => act('close')} />}
      {tab.kind === 'file' && <FilePanel profileId={profileId} tab={tab} active onClose={() => act('close')} />}
      {isTerminalKind(tab.kind) && <div className="tool-terminal-host"><ToolTerminalPanel profileId={profileId} tab={tab} active
        promptTargetId={null} promptUnavailable={TOOL_WINDOW_PROMPT_UNAVAILABLE} /></div>}
    </div>
  </main>
}
