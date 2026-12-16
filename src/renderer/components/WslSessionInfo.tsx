import { Info } from 'lucide-react'
import { useId, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { sessionCliLabel, type SessionCli } from '../../main/session-cli.js'
import { isSideChatOtherCli } from '../../main/side-chat.js'
import { BrowserIcon, DesktopControlIcon, GitBranchIcon, SideChatIcon } from './Icons.js'

/** Explain the local counterpart of this CLI's toolbar, without offering actions the Linux session can't use. */
export function WslSessionInfo({ distro, cli, detached = false }: {
  distro: string
  cli: SessionCli
  detached?: boolean
}): JSX.Element {
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    const trigger = button.current
    if (!open || !trigger) return
    // ProjectDock can hide the entire session column without unmounting it. Close the top-layer popover too.
    const observer = new ResizeObserver(([entry]) => {
      if (!entry?.contentRect.width || !entry.contentRect.height) panel.current?.hidePopover()
    })
    observer.observe(trigger)
    return () => observer.disconnect()
  }, [open])

  return <>
    <button type="button" ref={button} className="wsl-info-toggle" popoverTarget={id}
      aria-label={`WSL · ${distro} toolbar features`} aria-expanded={open} title={`Toolbar features in WSL · ${distro}`}>
      WSL<span> · {distro}</span><Info aria-hidden="true" size={14} />
    </button>
    <div ref={panel} id={id} className="wsl-toolbar-info" popover="auto" role="region" tabIndex={0}
      aria-labelledby={id + '-heading'} onToggle={event => setOpen(event.newState === 'open')}>
      <h3 id={id + '-heading'}>{sessionCliLabel(cli)} in {distro}</h3>
      {!detached && <p><strong>Show tabs</strong> and <strong>Hide tabs</strong> affect only the tools panel.
        In a narrow window, it fills the session area.</p>}
      <div className="wsl-toolbar-actions">
        {!detached && <span><GitBranchIcon /> Git</span>}
        <span>{detached ? 'Show browser' : <><BrowserIcon /> Browser</>}</span>
        <span><span aria-hidden="true">↻</span> Restart</span>
      </div>
      <h4>Unavailable in WSL</h4>
      <p>These features rely on Windows files or helpers. Use a supported CLI in a local Windows project.</p>
      <ul>
        <li><strong>Chat</strong> with reviewers</li>
        <li>Desktop <strong>Skills</strong> menu</li>
        {cli === 'copilot' && <>
          <li><DesktopControlIcon /> Desktop control (requires permission in Settings)</li>
          <li><span aria-hidden="true">⟳</span> Keep going and scheduled prompts</li>
        </>}
        {!detached && (cli === 'copilot' || isSideChatOtherCli(cli)) && <li><SideChatIcon /> Fork into side chat</li>}
        {cli === 'codex' && <li><strong>Allow terminal</strong> gives Codex access to local terminals. In WSL it shows <strong>Terminal off</strong>.</li>}
      </ul>
      {cli === 'copilot' && <p>With shell access, type <strong>join meeting K7QF</strong> using the host’s meeting ID.</p>}
    </div>
  </>
}
