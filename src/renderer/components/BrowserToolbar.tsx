import type { ComponentPropsWithRef, FormEventHandler, JSX, ReactNode } from 'react'

type ButtonName = 'back' | 'forward' | 'reload' | 'go' | 'devtools' | 'move' | 'more'
type ButtonProps = Pick<ComponentPropsWithRef<'button'>, 'id' | 'form' | 'type' | 'ref' | 'onClick'>

export const MAX_BROWSER_ADDRESS = 8192
export const BROWSER_TOOLBAR_DEVTOOLS = {
  open: { label: 'DevTools / Overrides', title: 'DevTools / Overrides (F12)', glyph: '{ }' },
  close: { label: 'Return to Page', title: 'Return to Page', glyph: '▣' },
}

export function BrowserToolbar({ id, formAction, onSubmit, address, history, canGoBack, canGoForward, canReload,
  loading, certificateBypass, toolsOpen, returnToPageTitle, placement, controlsId, controlsOpen, buttons, status,
}: {
  id?: string
  formAction?: string
  onSubmit?: FormEventHandler<HTMLFormElement>
  address: ComponentPropsWithRef<'input'>
  history?: readonly string[]
  canGoBack: boolean
  canGoForward: boolean
  canReload: boolean
  loading?: boolean
  certificateBypass?: boolean | undefined
  toolsOpen: boolean
  returnToPageTitle?: string | undefined
  placement?: 'panel' | 'window' | undefined
  controlsId: string
  controlsOpen: boolean
  buttons: Partial<Record<ButtonName, ButtonProps>>
  status?: ReactNode
}): JSX.Element {
  const move = placement === 'window' ? 'Return to panel' : 'Open in window'
  const devtools = toolsOpen ? BROWSER_TOOLBAR_DEVTOOLS.close : BROWSER_TOOLBAR_DEVTOOLS.open
  return <div className="browser-toolbar-container">
    <form id={id} className="browser-toolbar" data-loading={loading || undefined} action={formAction} autoComplete="off" onSubmit={onSubmit}>
      <button type="button" title="Back" aria-label="Browser back" disabled={!canGoBack} {...buttons.back}>←</button>
      <button type="button" title="Forward" aria-label="Browser forward" disabled={!canGoForward} {...buttons.forward}>→</button>
      <button type="button" title="Reload (Shift+click or Ctrl+Shift+R: hard reload that bypasses the cache)" aria-label="Reload browser"
        aria-keyshortcuts="Control+Shift+R" disabled={!canReload} {...buttons.reload}>↻</button>
      <span className="browser-not-secure" role="img" aria-label="Not secure" hidden={!certificateBypass}
        title="Not secure. You proceeded past a certificate warning for this site. The warning comes back when the app restarts.">
        <span aria-hidden="true">⚠</span><span className="browser-not-secure-text" aria-hidden="true"> Not secure</span>
      </span>
      <input aria-label="Web app URL" type="text" inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false}
        maxLength={MAX_BROWSER_ADDRESS} placeholder="localhost:3000 or example.com" {...address} />
      <button type="submit" className="browser-go" aria-label="Go" title="Go to address" {...buttons.go}>↵</button>
      {address.list && <datalist id={address.list}>{history?.slice(0, 50).map(url => <option key={url} value={url} />)}</datalist>}
      {status}
      <button type="button" className="browser-tools-toggle" aria-label={devtools.label} aria-keyshortcuts="F12"
        title={(toolsOpen ? returnToPageTitle : undefined) ?? devtools.title} aria-pressed={toolsOpen}
        {...buttons.devtools}>{devtools.glyph}</button>
      {placement && <button type="button" aria-label={move} title={move} {...buttons.move}>{placement === 'window' ? '↙' : '↗'}</button>}
      <button type="button" aria-label="More browser controls" title="More browser controls" aria-expanded={controlsOpen}
        aria-controls={controlsId} {...buttons.more}>⋯</button>
    </form>
  </div>
}
