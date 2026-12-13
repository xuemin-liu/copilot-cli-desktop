import { createContext, useContext, useEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import { transferPrompt, type SessionTransfer } from '../../main/session-transfer-format.js'
import type { DesktopSessionTab, DesktopState } from '../../main/types.js'
import { errorMessage } from '../errors.js'
import { focusPrompt } from '../prompt-insert.js'

const Imports = createContext<{
  previews: ReadonlyMap<string, SessionTransfer>
  update(id: string, data: SessionTransfer | null): void
} | null>(null)

export function useShowImport() {
  return useContext(Imports)?.update
}

/** Lives above the tools dock and the terminals. Switching workspaces keeps a preview,
 * closing a tab by any route drops it. No text is added to broadcast or saved state. */
export function ImportedSessions({ desktop, reveal, children }: {
  desktop: DesktopState
  reveal(tab: DesktopSessionTab): void
  children: ReactNode
}): JSX.Element {
  const [previews, setPreviews] = useState(new Map<string, SessionTransfer>())
  const opening = useRef<string | null>(null)
  function update(id: string, data: SessionTransfer | null): void {
    if (data) opening.current = id
    setPreviews(previous => {
      const next = new Map(previous)
      if (data) next.set(id, data)
      else next.delete(id)
      return next
    })
  }
  useEffect(() => {
    if (!previews.size) return
    const open = new Map(desktop.tabs.map(tab => [tab.id, tab]))
    const id = opening.current
    if (id && previews.has(id)) {
      opening.current = null
      const tab = open.get(id)
      if (tab && desktop.activeTabId === id) reveal(tab)
    }
    for (const key of previews.keys()) if (!open.has(key)) update(key, null)
  }, [previews, desktop.tabs, desktop.activeTabId, reveal])
  return <Imports.Provider value={{ previews, update }}>{children}</Imports.Provider>
}

export function ImportedContext({ tab, poppedOut }: { tab: DesktopSessionTab; poppedOut: boolean }): JSX.Element | null {
  const imports = useContext(Imports)
  const data = imports?.previews.get(tab.id)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  if (!imports || !data) return null

  const act = async (action: 'paste' | 'copy' | 'dismiss'): Promise<void> => {
    if (pending) return
    if (action === 'paste' && !window.confirm('Is the empty CLI prompt visible? Close any trust screen, approval or dialog first. Paste the imported context without sending it?')) return
    setPending(true)
    setError('')
    try {
      if (action === 'copy') {
        await window.copilotDesktop.copyText(transferPrompt(data))
        setCopied(true)
      } else {
        if (action === 'paste') await window.copilotDesktop.pasteSessionTransfer(tab.id, data, true)
        else await window.copilotDesktop.dismissSessionTransfer(tab.id)
        imports.update(tab.id, null)
        if (!poppedOut) focusPrompt(tab.id)
      }
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setPending(false) }
  }

  return <aside className="imported-context" aria-label="Imported context">
    <div className="imported-context-actions">
      <strong>Imported context</strong>
      <button type="button" className="primary-button" disabled={pending || poppedOut || tab.status !== 'running'}
        onClick={() => void act('paste')}>Paste into prompt</button>
      <button type="button" disabled={pending} onClick={() => void act('copy')}>Copy again</button>
      <button type="button" disabled={pending} onClick={() => void act('dismiss')}>Dismiss</button>
    </div>
    <p role="status">{copied && 'Copied. '}{poppedOut
      ? 'Return the tab to this window to paste here, or paste manually in the session window.'
      : 'This is a fresh conversation. Paste the context at the CLI prompt, add your request and review before sending.'}</p>
    <pre tabIndex={0} aria-label="Imported conversation">{data.text}</pre>
    {error && <p role="alert">{error}</p>}
  </aside>
}
