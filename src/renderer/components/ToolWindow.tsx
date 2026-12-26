import { useCallback, useEffect, useState } from 'react'
import type { JSX } from 'react'
import { GitPanel } from './GitPanel.js'
import { FilePanel } from './FilePanel.js'
import { ToolTerminalPanel } from './ToolTerminalPanel.js'
import { OperationError } from './OperationError.js'
import { isTerminalKind, toolWindowTabTitle } from '../../main/tool-tabs.js'
import { isShortcutModifier, isWindows } from '../platform.js'
import { errorMessage } from '../errors.js'
import { flushGitDrafts } from '../git-drafts.js'
import { flushTerminalHandoff } from '../tool-terminal-handoff.js'
import { TOOL_WINDOW_PROMPT_UNAVAILABLE, type ToolWindowState } from '../tool-window-state.js'

/**
 * A window that shows one Git, File or terminal tab of the workspace panel on its own. Return to panel (or Ctrl+W) puts the
 * tab back; closing the window does too.
 */
export function ToolWindow({ initial }: { initial: ToolWindowState }): JSX.Element {
  const [state, setState] = useState(initial)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const { profileId, tab } = state
  useEffect(() => window.copilotDesktop.onToolWindowChanged(next => { if (next.tab.id === tab.id) setState(next) }), [tab.id])
  useEffect(() => window.copilotDesktop.onToolWindowNotice(setNotice), [])
  // Main asks before a frame close so Git drafts and terminal scrollback can move back to the panel.
  useEffect(() => window.copilotDesktop.onToolWindowFlush(requestId => {
    const flush = tab.kind === 'git' ? flushGitDrafts(tab.id) : flushTerminalHandoff(tab.id)
    void flush.then(() => window.copilotDesktop.toolWindowFlushed(requestId)).catch(() => undefined)
  }), [tab.id, tab.kind])
  const act = useCallback((type: 'return' | 'close'): void => {
    void (async () => {
      if (tab.kind === 'git') await flushGitDrafts(tab.id)
      if (type === 'return' && isTerminalKind(tab.kind)) await flushTerminalHandoff(tab.id)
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
  const title = toolWindowTabTitle(tab, isWindows)
  const insert = async (tabId: string, text: string, repoId?: string): Promise<boolean> => {
    const result = await window.copilotDesktop.insertToolPrompt({ tabId, text, ...(repoId ? { repoId } : {}) })
    if (result.result === 'refused') throw new Error(result.message)
    return result.result === 'pasted'
  }
  return <main className="tool-window" aria-label={`${title} window`}>
    <header className="tool-window-header">
      <span className="tool-window-title" title={title}>{title}</span>
      <span className="tool-window-owner">{state.ownerTitle ? `Session: ${state.ownerTitle}` : 'Workspace'}</span>
      <button type="button" onClick={() => act('return')} title={isTerminalKind(tab.kind) ? 'Put this tab back in the workspace panel' : 'Put this tab back in the workspace panel (Ctrl+W)'}>Return to panel</button>
    </header>
    {notice && <OperationError message={notice} onDismiss={() => setNotice(null)} />}
    {error && <OperationError message={error} onDismiss={() => setError(null)} />}
    <div className="tool-window-body">
      {tab.kind === 'git' && <GitPanel embedded active detached profileId={profileId} folder={state.folder ?? undefined} wsl={!!state.wsl}
        selectionKey={tab.gitSelectionKey ?? profileId} promptTarget={state.promptTarget} promptUnavailable={TOOL_WINDOW_PROMPT_UNAVAILABLE}
        insert={insert} sendTask={async (repoId, tabId, text) => {
          const result = await window.copilotDesktop.insertToolPrompt({ repoId, tabId, text, resolve: true })
          if (result.result === 'pasted') return { result: 'pasted', message: 'Review the task before submitting.' }
          if (result.result === 'cancelled') return { result: 'cancelled' }
          return { result: 'refused', message: result.message }
        }}
        sessionWorktreePath={state.sessionWorktreePath} worktreeSessions={state.worktreeSessions} toolTabId={tab.id}
        onClose={() => act('close')} />}
      {tab.kind === 'file' && <FilePanel profileId={profileId} tab={tab} active onClose={() => act('close')} />}
      {isTerminalKind(tab.kind) && <div className="tool-terminal-host"><ToolTerminalPanel profileId={profileId} tab={tab} active
        promptTargetId={state.promptTarget?.id ?? null} promptUnavailable={TOOL_WINDOW_PROMPT_UNAVAILABLE} insert={insert} /></div>}
    </div>
  </main>
}
