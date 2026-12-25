import { createContext, useCallback, useContext, useEffect, useState, type JSX, type ReactNode } from 'react'

const Unsent = createContext<{ texts: ReadonlyMap<string, string>; update(tabId: string, text: string | null): void } | null>(null)

/** Shows text the person typed into a session that was held back and not passed on. */
export function useShowUnsent(): ((tabId: string, text: string) => void) | undefined {
  return useContext(Unsent)?.update
}

/** This is the only copy of the text, so it lives above the panels, which can move to a window or close before the text arrives.
 * It stays until it is dismissed or its session tab closes. */
export function UnsentInputs({ tabs, children }: { tabs: readonly { id: string }[]; children: ReactNode }): JSX.Element {
  const [texts, setTexts] = useState<ReadonlyMap<string, string>>(() => new Map())
  const update = useCallback((tabId: string, text: string | null): void => setTexts(current => {
    const next = new Map(current)
    const earlier = current.get(tabId)
    if (text) next.set(tabId, earlier ? `${earlier}\n${text}` : text)
    else next.delete(tabId)
    return next
  }), [])
  useEffect(() => {
    for (const id of texts.keys()) if (!tabs.some(tab => tab.id === id)) update(id, null)
  }, [texts, tabs, update])
  return <Unsent.Provider value={{ texts, update }}>{children}</Unsent.Provider>
}

export function UnsentInput({ tabId }: { tabId: string }): JSX.Element | null {
  const unsent = useContext(Unsent)
  const text = unsent?.texts.get(tabId)
  return unsent && text ? <UnsentText key={text} text={text} dismiss={() => unsent.update(tabId, null)} /> : null
}

export function UnsentText({ text, dismiss }: { text: string; dismiss(): void }): JSX.Element {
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
  </aside>
}
