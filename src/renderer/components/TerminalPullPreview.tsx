import { useEffect, useId, useRef, type JSX } from 'react'
import { createPortal } from 'react-dom'
import type { TerminalPullPreview as PullResult } from '../../main/terminal-pr-preview-types.js'

export const TERMINAL_PULL_PREVIEW_MODAL = 'terminal-pull-preview-modal'
export const terminalPullActionSlot = (tabId: string): string => `terminal-pull-action-${tabId}`

export type PullPreviewView = { links: string[] } | { url: string; result: PullResult | null }

export function TerminalPullPreview({ view, onSelect, onClose, changeFocus }: { view: PullPreviewView; onSelect: (url: string) => void; onClose: () => void; changeFocus: (action: () => void) => void }): JSX.Element {
  const titleId = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const node = dialog.current!
    changeFocus(() => node.showModal())
    return () => changeFocus(() => node.close())
  }, [])
  useEffect(() => { changeFocus(() => close.current?.focus()) }, [view])
  return createPortal(<dialog ref={dialog} className="input-dialog terminal-pull-dialog" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); onClose() }}>
    <h2 id={titleId}>Preview GitHub PR</h2>
    {'links' in view ? <>
      {view.links.length ? <div className="terminal-pull-targets" aria-label="Visible GitHub PR links">
        {view.links.map(url => <button key={url} type="button" onClick={() => onSelect(url)}>{url}</button>)}
      </div> : <p>No GitHub PR links in the visible terminal output.</p>}
    </> : <>
      <p className="terminal-pull-url">{view.url}</p>
      {view.result === null ? <p role="status">Loading PR details…</p> : view.result.kind === 'ready' ? <>
        <h3>{view.result.title}</h3>
        <dl className="terminal-pull-details">
          <dt>State</dt><dd>{view.result.state}</dd>
          <dt>Current PR head</dt><dd><code>{view.result.head}</code></dd>
          <dt>Checks</dt><dd>{view.result.checks === 'unknown' ? 'Unknown' : view.result.checks}</dd>
        </dl>
      </> : <p role="status">{view.result.kind === 'signed-out' ? 'Sign in to GitHub CLI to view PR details.' : view.result.kind === 'cancelled' ? 'Preview cancelled.' : 'PR details unavailable.'}</p>}
      <button type="button" onClick={() => { void window.copilotDesktop.openExternalUrl(view.url).catch(() => undefined) }}>Open on GitHub</button>
    </>}
    <div className="input-dialog-actions"><button type="button" ref={close} onClick={onClose}>Close</button></div>
  </dialog>, document.body)
}
