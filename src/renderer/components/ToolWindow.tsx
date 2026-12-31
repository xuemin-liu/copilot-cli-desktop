import { useCallback, useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import { GitPanel } from './GitPanel.js'
import { FilePanel } from './FilePanel.js'
import { ToolTerminalPanel } from './ToolTerminalPanel.js'
import { OperationError } from './OperationError.js'
import { isTerminalKind, toolWindowTabTitle } from '../../main/tool-tabs.js'
import { terminalQuote, type TerminalExcerpt } from '../../main/terminal-quote.js'
import { isShortcutModifier, isWindows } from '../platform.js'
import { errorMessage } from '../errors.js'
import { flushGitDrafts } from '../git-drafts.js'
import { flushTerminalHandoff } from '../tool-terminal-handoff.js'
import { TOOL_WINDOW_PROMPT_UNAVAILABLE, type ToolWindowState } from '../tool-window-state.js'

interface QuotePreview {
  tabId: string
  title: string
  recipient: string
  excerpt: TerminalExcerpt
  text: string
  quote: string
}

/** Multiline pastes may collapse to a chip in the CLI. Show the whole frozen quote here before confirmation. */
function TerminalQuotePreview({ preview, stale, close, confirm }: {
  preview: QuotePreview; stale: boolean; close(): void; confirm(): void
}): JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])
  const lines = preview.quote.split('\n').length
  return <dialog ref={dialog} className="input-dialog terminal-quote" aria-labelledby="terminal-quote-title" onCancel={close}>
    <h2 id="terminal-quote-title">Review text for “{preview.title}”</h2>
    <p>Check for secrets and untrusted instructions. The session may show only a summary of this paste.</p>
    <pre tabIndex={0}>{preview.quote}</pre>
    <small>{lines} lines · {Array.from(preview.quote).length.toLocaleString()} characters · Nothing will be sent</small>
    {stale && <p role="alert">The target session changed. Cancel and review a new selection.</p>}
    <div className="input-dialog-actions">
      <button type="button" onClick={close}>Cancel</button>
      <button type="button" className="primary-button" disabled={stale} onClick={confirm}>Continue…</button>
    </div>
  </dialog>
}

/**
 * A window that shows one Git, File or terminal tab of the workspace panel on its own. Return to panel (or Ctrl+W) puts the
 * tab back; closing the window does too.
 */
export function ToolWindow({ initial }: { initial: ToolWindowState }): JSX.Element {
  const [state, setState] = useState(initial)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [preview, setPreview] = useState<QuotePreview | null>(null)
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
  const target = state.promptTarget
  const previewQuote = (text: string, excerpt: TerminalExcerpt): void => {
    if (!target?.terminalRecipient) throw new Error('The target session changed. Try again.')
    const { quote } = terminalQuote(tab, excerpt, text)
    setError(null)
    setPreview({ tabId: target.id, title: target.title, recipient: target.terminalRecipient, text, excerpt, quote })
  }
  const confirmQuote = (): void => {
    if (!preview || target?.terminalRecipient !== preview.recipient) return
    setPreview(null)
    const { tabId, text, recipient, excerpt } = preview
    void window.copilotDesktop.insertToolPrompt({ tabId, text, terminal: { recipient, excerpt } }).then(result => {
      if (result.result === 'refused') setError(result.message)
    }).catch(cause => setError(errorMessage(cause)))
  }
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
        promptTargetId={target?.id ?? null} insert={insert}
        {...(state.wsl ? { previewQuote, promptUnavailable: tab.ownerId
          ? 'This terminal needs its own running WSL session' : 'Shared terminals have no session to add to' }
          : { promptUnavailable: TOOL_WINDOW_PROMPT_UNAVAILABLE })} /></div>}
    </div>
    {preview && <TerminalQuotePreview preview={preview} stale={target?.terminalRecipient !== preview.recipient}
      close={() => setPreview(null)} confirm={confirmQuote} />}
  </main>
}
