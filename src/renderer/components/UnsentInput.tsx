import { useEffect, useState, type JSX } from 'react'
import type { DesktopSessionTab } from '../../main/types.js'
import { errorMessage } from '../errors.js'

/** What the person typed into this session that was held back and not passed on. Main keeps it, so every window that shows the
 * session shows it, until it is dismissed or the session tab closes. */
export function UnsentInput({ tab }: { tab: Pick<DesktopSessionTab, 'id' | 'unsentInput'> }): JSX.Element | null {
  const { id, unsentInput: revision } = tab
  const [read, setRead] = useState<{ revision: number; text: string } | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (revision === undefined) { setRead(null); setError(''); return }
    let current = true
    window.copilotDesktop.unsentInput(id).then(
      text => { if (current) { setRead({ revision, text }); setError('') } },
      (cause: unknown) => { if (current) setError(errorMessage(cause)) },
    )
    return () => { current = false }
  }, [id, revision])
  if (revision === undefined) return null
  return <UnsentText key={read?.revision} text={read?.text ?? ''} error={error}
    dismiss={() => void window.copilotDesktop.dismissUnsentInput(id, read?.revision ?? revision).catch((cause: unknown) => setError(errorMessage(cause)))} />
}

export function UnsentText({ text, error = '', dismiss }: { text: string; error?: string; dismiss(): void }): JSX.Element {
  const [copied, setCopied] = useState('')
  return <aside className="imported-context unsent-input" aria-label="Text that was not sent">
    <div className="imported-context-actions">
      <strong>What you typed was not sent</strong>
      <button type="button" onClick={() => void window.copilotDesktop.copyText(text)
        .then(() => setCopied('Copied.'), () => setCopied('Could not copy. Select the text instead.'))}>Copy</button>
      <button type="button" onClick={dismiss}>Dismiss</button>
    </div>
    <p role="status">{copied || 'You typed this while Desktop was adding a request for notes. Copy what you still need.'}</p>
    <textarea readOnly rows={3} aria-label="Unsent text" value={text} />
    {error && <p role="alert">{error}</p>}
  </aside>
}
